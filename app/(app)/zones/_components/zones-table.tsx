"use client";

/**
 * app/(app)/zones/_components/zones-table.tsx
 *
 * Client wrapper that feeds the amalgamated zones list into the reusable
 * DataTable. The page fetches zones from every logical backend
 * (standalone primary, primary+secondaries primary, or cluster) and
 * merges them - each row carries its source backend so the link target
 * and Sync rendering branch correctly.
 */

import Link from "next/link";
import { useCallback, useEffect, useId, useMemo, useState } from "react";
import { type ColumnDef } from "@tanstack/react-table";
import { Lock, Star, Unlock } from "lucide-react";
import { CountBadge } from "@/components/ui/badge";
import { gslbZoneChipLabel } from "@/lib/gslb/model";
import { DataTable } from "@/components/ui/data-table";
import { useDialog } from "@/components/ui/dialog";
import { mutate } from "@/lib/client/api-fetch";
import { tabClass, tabStripClass } from "@/components/ui/tabs";
import { SyncIndicator } from "@/components/ui/sync-indicator";
import { freshnessOf, freshnessOfDay } from "@/lib/freshness";
import { isReverseZone } from "@/lib/dns/zone-kind";
import { displayZoneName } from "@/lib/dns/zone-name";
import { type ZoneHorizon } from "@/lib/dns/zone-horizon";
import { ZoneHorizonBadge } from "@/components/domain/zone-horizon-badge";
import { isSettledSyncState, type SyncState } from "@/lib/pdns/serial-sync";

type ScopeFilter = "all" | "forward" | "reverse";
const SCOPE_STORAGE_KEY = "pda.zones.scope";

function isValidScope(s: unknown): s is ScopeFilter {
  return s === "all" || s === "forward" || s === "reverse";
}

type HorizonFilter = "all" | ZoneHorizon;
const HORIZON_STORAGE_KEY = "pda.zones.horizon";

function isValidHorizonFilter(s: unknown): s is HorizonFilter {
  return s === "all" || s === "public" || s === "internal";
}

/**
 * DNSSEC status cell: a green closed padlock when the zone is signed, a
 * muted open padlock when it isn't - quicker to scan down the column than
 * "on"/"off" text. Title + sr-only text keep it accessible.
 */
function DnssecCell({ on }: { on: boolean }) {
  return on ? (
    <span className="text-success inline-flex items-center gap-1 text-xs" title="DNSSEC signed">
      <Lock aria-hidden className="h-3.5 w-3.5" />
      <span className="sr-only">DNSSEC on</span>
    </span>
  ) : (
    <span
      className="text-muted-foreground inline-flex items-center gap-1 text-xs"
      title="DNSSEC off"
    >
      <Unlock aria-hidden className="h-3.5 w-3.5" />
      <span className="sr-only">DNSSEC off</span>
    </span>
  );
}

export interface ZoneRow {
  id: string;
  name: string;
  kind: string;
  serial: number | null;
  dnssec: boolean;
  /**
   * Which audience this copy serves (#121). `internal` rows carry the INTERNAL
   * badge and de-duplicate separately from a public zone of the same name.
   */
  horizon: ZoneHorizon;
  /** The backend this row was read from. The view + edit link resolves
   *  to a concrete server slug regardless of whether the source was a
   *  cluster (any peer suffices). */
  backend: {
    kind: "server" | "cluster";
    /** Human-readable name for the table cell. */
    name: string;
    /** When kind = "cluster", the cluster slug - used for the link
     *  target so writes route through chooseWritePeer. When kind =
     *  "server", null. */
    clusterSlug: string | null;
    /** Concrete server slug - for kind=server, the row itself; for
     *  kind=cluster, any peer (reads identically across peers). */
    serverSlug: string;
  };
  /**
   * ISO timestamp of the latest known edit for this zone. Sourced
   * from the audit log when available; falls back to a `YYYYMMDDnn`
   * SOA-serial-derived date when audit is silent. Null when neither
   * source yields a date or the actor doesn't have `audit.read`.
   */
  lastEditIso: string | null;
  /**
   * Where `lastEditIso` came from - surfaced as a small "(SOA)" hint
   * when serial-derived so operators can tell apart "we logged this
   * recently" from "we inferred this from the serial."
   */
  lastEditSource: "audit" | "serial" | null;
  /**
   * Per-peer sync state. For a cluster the entries are the OTHER peers'
   * serials relative to the representative peer's read; for a primary
   * with Secondaries, the entries are the Secondaries.
   *
   * Empty when the source is a standalone primary - Sync cell renders
   * "-". The display is the same shape ("synced" / "desynced") for
   * both cluster and primary+secondary cases because the operator-
   * facing question is identical: are all peers serving the same view.
   */
  syncStates: ReadonlyArray<{
    slug: string;
    name: string;
    state: SyncState;
    serial: number | null;
  }>;
  /** Worst sync state across peers (drives the column's color). Null
   *  means "no peers to compare" → the Sync cell renders "-". */
  syncWorst: SyncState | null;
  /** True when this row is a read-only mirror (an unpinned secondary's zone
   *  that no primary serves). The row links to a read-only zone detail. */
  readOnly?: boolean;
  /** GSLB health (ADR-0024 §8). Null/absent: no GSLB records in this zone. */
  gslb?: { total: number; down: number; serversDown: number; unavailable: boolean } | null;
  /** Starred by the signed-in user; starred zones list first. */
  favorite?: boolean;
}

interface ZonesTableProps {
  zones: ZoneRow[];
  /**
   * Whether to render the "Last edit" column. When false the column
   * is omitted entirely (not just blanked) so the table stays
   * compact for actors without audit.read.
   */
  showLastEdit: boolean;
  /**
   * Whether the polled mirror-state column should render. Off when
   * `PDNS_BACKGROUND_POLLING=false` - there is no live primary↔secondary
   * verdict to display, so the column is dropped entirely.
   */
  showSync: boolean;
  /** Render the GSLB column - only when at least one GSLB backend is enabled. */
  showGslb?: boolean;
}

/** Detail URL for a zone row - cluster-backed zones carry ?cluster=, standalone
 *  ones carry ?server=. Shared by the name link and the clickable row. */
function zoneHref(row: ZoneRow): string {
  return row.backend.clusterSlug
    ? `/zones/${encodeURIComponent(row.id)}?cluster=${encodeURIComponent(row.backend.clusterSlug)}`
    : `/zones/${encodeURIComponent(row.id)}?server=${encodeURIComponent(row.backend.serverSlug)}`;
}

/** Identity of a zone row for the star overrides: backend + zone. */
function starKey(row: ZoneRow): string {
  return `${row.backend.kind}:${row.backend.clusterSlug ?? row.backend.serverSlug}:${row.id}`;
}

const isStarred = (row: ZoneRow): boolean => row.favorite === true;

export function ZonesTable({ zones, showLastEdit, showSync, showGslb = false }: ZonesTableProps) {
  const { toast } = useDialog();
  // Stars toggled in this session, applied over the server-rendered flags so
  // the row moves at once; a failed save reverts it.
  const [starOverrides, setStarOverrides] = useState<ReadonlyMap<string, boolean>>(new Map());
  const setStar = useCallback((key: string, favorite: boolean) => {
    setStarOverrides((prev) => new Map(prev).set(key, favorite));
  }, []);
  const toggleStar = useCallback(
    async (row: ZoneRow) => {
      const key = starKey(row);
      const favorite = !isStarred(row);
      setStar(key, favorite);
      const result = await mutate(`/api/admin/pdns/zones/${encodeURIComponent(row.id)}/favorite`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ serverSlug: row.backend.serverSlug, favorite }),
      });
      if (!result.ok) {
        setStar(key, !favorite);
        toast({ kind: "error", title: "Couldn't update the star", description: result.error });
      }
    },
    [setStar, toast],
  );

  const columns = useMemo<Array<ColumnDef<ZoneRow, unknown>>>(() => {
    const cols: Array<ColumnDef<ZoneRow, unknown>> = [
      {
        accessorKey: "name",
        header: "Name",
        cell: (ctx) => {
          const row = ctx.row.original;
          return (
            <span className="inline-flex min-w-0 items-center gap-1.5">
              <StarButton row={row} onToggle={toggleStar} />
              <Link
                href={zoneHref(row)}
                prefetch={false}
                className="text-primary hover:text-primary-hover font-medium hover:underline"
              >
                {displayZoneName(ctx.getValue<string>())}
              </Link>
            </span>
          );
        },
      },
      {
        id: "backend",
        accessorFn: (row) => row.backend.name,
        header: "Backend",
        cell: (ctx) => {
          const row = ctx.row.original;
          const isCluster = row.backend.kind === "cluster";
          return (
            <span className="text-xs">
              {row.backend.name}
              {isCluster ? (
                <span className="bg-tag text-mono-xs text-tag-foreground ml-2 inline-flex h-5 items-center rounded-sm px-1.5 font-mono whitespace-nowrap">
                  cluster
                </span>
              ) : null}
              <ZoneHorizonBadge horizon={row.horizon} className="ml-2" />
              {row.readOnly ? (
                <span
                  className="bg-tag text-mono-xs text-tag-foreground ml-2 inline-flex h-5 items-center rounded-sm px-1.5 font-mono whitespace-nowrap"
                  title="Read-only mirror - unpinned secondary"
                >
                  read-only
                </span>
              ) : null}
            </span>
          );
        },
        meta: { className: "w-[18%]" },
      },
      {
        accessorKey: "kind",
        header: "Kind",
        cell: (ctx) => <span className="text-xs">{ctx.getValue<string>()}</span>,
        meta: { className: "w-[10%]" },
      },
      {
        accessorKey: "serial",
        header: "Serial",
        cell: (ctx) => {
          const value = ctx.getValue<number | null>();
          return <span className="font-mono text-xs">{value ?? "-"}</span>;
        },
        meta: { className: "w-[12%]" },
      },
      {
        accessorKey: "dnssec",
        header: "DNSSEC",
        cell: (ctx) => <DnssecCell on={ctx.getValue<boolean>()} />,
        meta: { className: "w-[8%]" },
      },
    ];

    if (showSync) {
      cols.push({
        id: "sync",
        // Numeric rank so `desc: true` orders desync first, in-sync
        // last. Standalone primaries (no peers, `syncWorst === null`)
        // sort below in-sync so a fleet of all-synced + standalones
        // shows standalones at the bottom of the section - operators
        // care about replicated state first.
        accessorFn: (row) => syncRank(row.syncWorst),
        sortingFn: "basic" as const,
        header: "Sync",
        cell: (ctx) => <SyncCell row={ctx.row.original} />,
        meta: { className: "w-[14%]" },
      });
    }

    if (showGslb) {
      cols.push({
        id: "gslb",
        // Down first when sorted descending, then healthy, then none.
        accessorFn: (row) =>
          !row.gslb || row.gslb.total === 0 ? -1 : row.gslb.unavailable ? 0.5 : row.gslb.down + 1,
        sortingFn: "basic" as const,
        header: "GSLB",
        cell: (ctx) => <GslbCell health={ctx.row.original.gslb ?? null} />,
        meta: { className: "w-[12%]" },
      });
    }

    if (showLastEdit) {
      cols.push({
        accessorKey: "lastEditIso",
        header: "Last edit",
        cell: (ctx) => {
          const row = ctx.row.original;
          const iso = row.lastEditIso;
          if (!iso) return <span className="text-muted-foreground text-xs">-</span>;
          const fromSerial = row.lastEditSource === "serial";
          const label = fromSerial ? freshnessOfDay(iso).label : freshnessOf(iso).label;
          const titleText = fromSerial
            ? `${iso} - inferred from SOA serial (no audit log entry for this or a later day)`
            : iso;
          return (
            <span className="text-muted-foreground text-xs" title={titleText}>
              {label}
            </span>
          );
        },
        meta: { className: "w-[14%]" },
      });
    }

    return cols;
  }, [showLastEdit, showSync, showGslb, toggleStar]);

  const starredZones = useMemo(
    () =>
      starOverrides.size === 0
        ? zones
        : zones.map((z) => {
            const override = starOverrides.get(starKey(z));
            return override === undefined ? z : { ...z, favorite: override };
          }),
    [zones, starOverrides],
  );

  // Forward / Reverse / All segmented filter above the table. Persisted to
  // localStorage so the choice sticks across navigations (same pattern as
  // the DataTable's own sort/pageSize persistence).
  const [scope, setScope] = useState<ScopeFilter>("all");
  useEffect(() => {
    if (typeof window === "undefined") return;
    try {
      const raw = window.localStorage.getItem(SCOPE_STORAGE_KEY);
      if (raw && isValidScope(raw)) setScope(raw);
    } catch {
      // Corrupt / blocked localStorage - keep the default.
    }
  }, []);
  useEffect(() => {
    if (typeof window === "undefined") return;
    try {
      window.localStorage.setItem(SCOPE_STORAGE_KEY, scope);
    } catch {
      // Quota / blocked - non-fatal.
    }
  }, [scope]);

  // Public / Internal filter. Same persistence as the scope tabs, but the
  // control only appears once the fleet actually has an internal zone -
  // otherwise it's a filter with nothing to filter.
  const [horizon, setHorizon] = useState<HorizonFilter>("all");
  const tableId = useId();
  useEffect(() => {
    if (typeof window === "undefined") return;
    try {
      const raw = window.localStorage.getItem(HORIZON_STORAGE_KEY);
      if (raw && isValidHorizonFilter(raw)) setHorizon(raw);
    } catch {
      // Corrupt / blocked localStorage - keep the default.
    }
  }, []);
  useEffect(() => {
    if (typeof window === "undefined") return;
    try {
      window.localStorage.setItem(HORIZON_STORAGE_KEY, horizon);
    } catch {
      // Quota / blocked - non-fatal.
    }
  }, [horizon]);

  const counts = useMemo(() => {
    let forward = 0;
    let reverse = 0;
    let internal = 0;
    for (const z of starredZones) {
      if (isReverseZone(z.name)) reverse++;
      else forward++;
      if (z.horizon === "internal") internal++;
    }
    return {
      all: starredZones.length,
      forward,
      reverse,
      internal,
      public: starredZones.length - internal,
    };
  }, [starredZones]);

  const filtered = useMemo(() => {
    return starredZones.filter((z) => {
      if (scope !== "all" && isReverseZone(z.name) !== (scope === "reverse")) return false;
      if (horizon !== "all" && z.horizon !== horizon) return false;
      return true;
    });
  }, [starredZones, scope, horizon]);

  return (
    <div className="space-y-3">
      {/* The tabs filter the table below; `tableId` ties them together for
          assistive technology via aria-controls. */}
      <div className="border-border flex flex-wrap items-stretch gap-x-8 border-b">
        <ScopeTabs scope={scope} counts={counts} onChange={setScope} controls={tableId} />
        {counts.internal > 0 ? (
          <HorizonTabs horizon={horizon} counts={counts} onChange={setHorizon} controls={tableId} />
        ) : null}
      </div>
      <div id={tableId}>
        <DataTable
          columns={columns}
          data={filtered}
          searchPlaceholder="Search zones"
          // Default order: desynced first (Sync desc), then name asc.
          // When every row is in-sync the Sync rank ties and Name asc
          // becomes the visible order - i.e. "show me anything that
          // needs attention first; otherwise alphabetical." With the Sync
          // column hidden (`PDNS_BACKGROUND_POLLING=false`), the initial
          // sort collapses to Name asc.
          initialSort={
            showSync
              ? [
                  { id: "sync", desc: true },
                  { id: "name", desc: false },
                ]
              : [{ id: "name", desc: false }]
          }
          sortParam="sort"
          pageSizeParam="pageSize"
          stateKey="zones"
          rowHref={zoneHref}
          pinFirst={isStarred}
          noDataMessage={emptyMessage(scope, horizon)}
        />
      </div>
    </div>
  );
}

function StarButton({
  row,
  onToggle,
}: {
  row: ZoneRow;
  onToggle: (row: ZoneRow) => Promise<void>;
}) {
  const starred = isStarred(row);
  const name = displayZoneName(row.name);
  return (
    <button
      type="button"
      aria-pressed={starred}
      aria-label={starred ? `Unstar ${name}` : `Star ${name}`}
      title={starred ? "Starred - listed first. Click to unstar." : "Star to list first"}
      onClick={() => void onToggle(row)}
      className="text-muted-foreground hover:text-foreground focus-visible:shadow-focus-ring inline-flex size-6 shrink-0 items-center justify-center rounded-md focus-visible:outline-hidden"
    >
      <Star
        aria-hidden
        className={`size-4 ${starred ? "text-warning fill-current" : ""}`}
        strokeWidth={1.75}
      />
    </button>
  );
}

/** Empty-state copy that names whichever filters are actually narrowing the list. */
function emptyMessage(scope: ScopeFilter, horizon: HorizonFilter): string {
  const kind = scope === "forward" ? "forward " : scope === "reverse" ? "reverse " : "";
  const audience = horizon === "internal" ? "internal " : horizon === "public" ? "public " : "";
  return `No ${audience}${kind}zones across any backend yet.`;
}

function ScopeTabs({
  scope,
  counts,
  onChange,
  controls,
}: {
  scope: ScopeFilter;
  counts: { all: number; forward: number; reverse: number };
  onChange: (next: ScopeFilter) => void;
  controls: string;
}) {
  return (
    <SegmentedTabs
      ariaLabel="Zone scope filter"
      active={scope}
      onChange={onChange}
      controls={controls}
      tabs={[
        { id: "all", label: "All", count: counts.all },
        { id: "forward", label: "Forward", count: counts.forward },
        { id: "reverse", label: "Reverse", count: counts.reverse },
      ]}
    />
  );
}

/** Public / Internal split-horizon filter (#121). Rendered only when the fleet
 *  has at least one internal zone - see the call site. */
function HorizonTabs({
  horizon,
  counts,
  onChange,
  controls,
}: {
  horizon: HorizonFilter;
  counts: { all: number; public: number; internal: number };
  onChange: (next: HorizonFilter) => void;
  controls: string;
}) {
  return (
    <SegmentedTabs
      ariaLabel="Zone horizon filter"
      active={horizon}
      onChange={onChange}
      controls={controls}
      tabs={[
        { id: "all", label: "Any horizon", count: counts.all },
        { id: "public", label: "Public", count: counts.public },
        { id: "internal", label: "Internal", count: counts.internal },
      ]}
    />
  );
}

/**
 * Filter tabs over the table below. WAI-ARIA tabs keyboard model: the active
 * tab is the single Tab stop, ←/→ (wrapping) and Home/End move the selection
 * and apply it straight away, and every tab points at the table it filters via
 * `aria-controls`.
 */
function SegmentedTabs<T extends string>({
  ariaLabel,
  active,
  tabs,
  onChange,
  controls,
}: {
  ariaLabel: string;
  active: T;
  tabs: Array<{ id: T; label: string; count: number }>;
  onChange: (next: T) => void;
  /** Id of the element the tabs filter. */
  controls: string;
}) {
  function onKeyDown(e: React.KeyboardEvent<HTMLButtonElement>, index: number) {
    let next: number | null = null;
    if (e.key === "ArrowRight") next = (index + 1) % tabs.length;
    else if (e.key === "ArrowLeft") next = (index - 1 + tabs.length) % tabs.length;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = tabs.length - 1;
    if (next === null) return;
    e.preventDefault();
    const target = tabs[next];
    if (!target) return;
    onChange(target.id);
    // Focus follows the selection so the next arrow press continues from it.
    (e.currentTarget.parentElement?.children[next] as HTMLElement | undefined)?.focus();
  }

  return (
    <div role="tablist" aria-label={ariaLabel} className={tabStripClass}>
      {tabs.map((t, index) => {
        const isActive = t.id === active;
        return (
          <button
            key={t.id}
            role="tab"
            type="button"
            aria-selected={isActive}
            aria-controls={controls}
            tabIndex={isActive ? 0 : -1}
            onClick={() => onChange(t.id)}
            onKeyDown={(e) => onKeyDown(e, index)}
            className={tabClass(isActive)}
          >
            {t.label}
            <CountBadge count={t.count} active={isActive} />
          </button>
        );
      })}
    </div>
  );
}

/** Map a worst-state across peers to a sortable rank. Higher = more
 *  desynced. Standalone primaries (no peers) get a rank below
 *  in-sync so they sit at the bottom of an "all green" list. */
function syncRank(state: ZoneRow["syncWorst"]): number {
  switch (state) {
    case "error":
      return 5;
    case "missing":
      return 4;
    case "lagging":
      return 3;
    case "ahead":
      return 2;
    case "in-sync":
    case "refresh-due":
      return 1;
    default:
      return 0;
  }
}

function SyncCell({ row }: { row: ZoneRow }) {
  // Standalone primary (no secondaries, not in a cluster) → no peers
  // to compare → render "-". Same convention the dashboard uses.
  if (row.syncStates.length === 0) {
    return <span className="text-muted-foreground text-xs">-</span>;
  }
  const worst = row.syncWorst;
  const isSynced = worst !== null && isSettledSyncState(worst);
  const tone: "success" | "warn" | "error" = isSynced
    ? "success"
    : worst === "ahead" || worst === "lagging"
      ? "warn"
      : "error";
  const textClass =
    tone === "success" ? "text-success" : tone === "warn" ? "text-warning" : "text-destructive";
  // The chip names the worst state rather than a blanket "desynced", so the
  // warn/error distinction the colour makes is also in the words: "lagging"
  // is a catch-up in flight, "missing" / "error" need an operator.
  const label = isSynced ? "synced" : (worst ?? "desynced");
  // Include the row's own backend in the count - `syncStates` enumerates the
  // OTHER peers (secondaries, or non-anchor cluster peers), so +1 surfaces
  // the total fleet size the operator is looking at.
  const total = row.syncStates.length + 1;
  const detail = row.syncStates
    .map((s) => `${s.name}: ${s.state}${s.serial !== null ? ` (serial ${s.serial})` : ""}`)
    .join("\n");
  return (
    <span title={detail}>
      <span
        className={`border-border bg-card text-caption inline-flex h-6 items-center gap-1.5 rounded-sm border pr-2 pl-1.5 ${textClass}`}
      >
        <SyncIndicator state={isSynced ? "synced" : "desynced"} size={14} tone={tone} />
        {label}
        <span className="text-muted-foreground tabular-nums">{total}</span>
        {/* The tooltip's per-peer breakdown, for readers who can't hover. */}
        <span className="sr-only">
          {" "}
          of {total} backends. {detail.replace(/\n/g, "; ")}
        </span>
      </span>
    </span>
  );
}

/**
 * GSLB health chip, same frame as the Sync chip: "n/n up" (green), "k down"
 * (red) or "status unavailable" (grey). A dot plus words, never color alone.
 */
function GslbCell({
  health,
}: {
  health: { total: number; down: number; serversDown: number; unavailable: boolean } | null;
}) {
  if (!health || health.total === 0) {
    return <span className="text-muted-foreground text-xs">-</span>;
  }
  const tone = health.unavailable ? "unknown" : health.down > 0 ? "down" : "up";
  const textClass =
    tone === "up" ? "text-success" : tone === "down" ? "text-destructive" : "text-muted-foreground";
  const dotClass =
    tone === "up" ? "bg-success" : tone === "down" ? "bg-destructive" : "bg-muted-foreground";
  return (
    <span
      title={
        tone === "unknown"
          ? `${health.total} GSLB record(s); PowerGSLB couldn't be read`
          : undefined
      }
      className={`border-border bg-card text-caption inline-flex h-6 items-center gap-1.5 rounded-sm border px-2 whitespace-nowrap ${textClass}`}
    >
      <span aria-hidden className={`h-1.5 w-1.5 rounded-full ${dotClass}`} />
      {gslbZoneChipLabel(health)}
    </span>
  );
}
