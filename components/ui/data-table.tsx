"use client";

/**
 * components/ui/data-table.tsx
 *
 * Reusable data table built on TanStack Table v8 - the library  §3
 * picks for every row-based view in the app. Adds the affordances every list
 * in PowerDNS-AuthAdmin needs:
 *
 *   - Click-to-sort on column headers, with direction indicators.
 *   - Global search filter (matches across every accessor by default; per-
 *     column filters land when a list needs them).
 *   - Client-side pagination with a page-size selector and numbered pages.
 *   - "Showing N–M of K" counter above and beneath the table.
 *
 * Look follows the Turksat table: 36px header and rows, `background` header
 * row, rows split by 1px borders (no zebra), `background` on hover (never
 * accent), an inset ring on the keyboard-focused row, a 12px arrow on the
 * sorted column only. Cells keep wrapping (the guide truncates to one line)
 * so long record data - TXT strings, keys - is never hidden.
 *
 * What's NOT shipped (and the reason): a sticky header. Current
 * markup nests the table inside `overflow-hidden` (for the rounded
 * border) + `overflow-x-auto` (for narrow viewports). Both create
 * scroll containing blocks that catch `position: sticky`, so a naive
 * `sticky top-0` on `<thead>` would stick to the inner div (which
 * has no scroll) instead of the page. Implementing it properly
 * requires either bounding the container with a max-height (adds an
 * inner scrollbar - operator-hostile for short lists) or moving the
 * rounded-corner styling off the wrapper so the table can scroll with
 * the page. Filed for revisit once the largest list (zones, possibly
 * 100s of rows) proves it needs it.
 *
 * What we don't yet need (and so don't ship): server-side pagination
 * (once we federate across multiple backends), virtualization (a
 * future RRset-editor concern at 50k+ rows), column visibility/reorder
 * (admin-table polish for later).
 *
 * Usage:
 *
 *   const columns: ColumnDef<Zone>[] = [
 *     { accessorKey: "name", header: "Name",
 *       cell: (ctx) => <Link href=…>{ctx.getValue<string>()}</Link> },
 *     { accessorKey: "kind", header: "Kind" },
 *   ];
 *   <DataTable columns={columns} data={zones}
 *              searchPlaceholder="Search zones"
 *              initialSort={[{ id: "name", desc: false }]} />
 */

import {
  flexRender,
  getCoreRowModel,
  getFilteredRowModel,
  getPaginationRowModel,
  getSortedRowModel,
  useReactTable,
  type ColumnDef,
  type PaginationState,
  type RowData,
  type RowModel,
  type SortingState,
  type Table as ReactTable,
} from "@tanstack/react-table";
import { ArrowDown, ArrowUp, ChevronLeft, ChevronRight, Search } from "lucide-react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Kbd } from "./badge";
import { buttonClass, iconButtonClass } from "./button";
import { parsePageSizeParam, parseSortParam, serializeSortParam } from "./data-table-url-sync";
import { pageItems } from "./page-items";
import { inputClass } from "./field";
import { SelectMenu } from "./select-menu";

// Per-column styling hook. TanStack v8.21 tightened `ColumnMeta` from a loose
// empty interface to one that rejects unknown properties, so the `className`
// we read off `columnDef.meta` must be declared via module augmentation.
declare module "@tanstack/react-table" {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  interface ColumnMeta<TData extends RowData, TValue> {
    className?: string;
  }
  interface TableMeta<TData extends RowData> {
    pinFirst?: (row: TData) => boolean;
  }
}

/**
 * The sorted row model with the rows `meta.pinFirst` accepts moved to the top,
 * each group keeping the user's sort. It sits before pagination, so pinned rows
 * lead page one. TanStack builds a row-model factory once per table, so the
 * predicate is read from `table.options.meta` on every call, not captured.
 */
function pinnedSortedRowModel<TData extends RowData>() {
  const sorted = getSortedRowModel<TData>();
  return (table: ReactTable<TData>) => {
    const base = sorted(table);
    let last: {
      model: RowModel<TData>;
      pin: (row: TData) => boolean;
      out: RowModel<TData>;
    } | null = null;
    return () => {
      const model = base();
      const pin = table.options.meta?.pinFirst;
      if (!pin) return model;
      if (last?.model === model && last.pin === pin) return last.out;
      const pinned: typeof model.rows = [];
      const rest: typeof model.rows = [];
      for (const row of model.rows) (pin(row.original) ? pinned : rest).push(row);
      const out = { ...model, rows: [...pinned, ...rest] };
      last = { model, pin, out };
      return out;
    };
  };
}

export interface DataTableProps<TData> {
  columns: Array<ColumnDef<TData, unknown>>;
  data: TData[];
  /** Initial column sort. Leave empty to start unsorted (insertion order). */
  initialSort?: SortingState;
  /** Placeholder for the global search input. */
  searchPlaceholder?: string;
  /** Initial page size; user can change via the dropdown. */
  pageSize?: number;
  /** Page-size options shown in the selector. */
  pageSizeOptions?: number[];
  /** Render when there are zero rows AFTER filtering. */
  emptyMessage?: string;
  /** Override for the "no rows AT ALL" state - separate from "filter matched nothing". */
  noDataMessage?: string;
  /** Optional className for the root container. */
  className?: string;
  /** When true, hide the search box (useful for small datasets). */
  hideSearch?: boolean;
  /** When true, hide pagination (useful for fixed-size lists). */
  hidePagination?: boolean;
  /**
   * `auto` (default) lets the browser size columns to fit content - the
   * wider-is-better default for most lists. `fixed` switches to
   * `table-layout: fixed` so columns respect the widths declared via each
   * column's `meta.className` (`w-[…]`) and long unbroken content (TXT
   * records, base64 keys) wraps inside its cell instead of stretching
   * the table horizontally. Pair with `break-all` on the relevant cell
   * content for the wrapping to actually take effect.
   */
  layout?: "auto" | "fixed";
  /**
   * Sync the sort state to a URL search-param of this name. When set,
   * the table reads its initial sort from `?<sortParam>=<col>.<dir>`
   * (or `<col1>.<dir1>,<col2>.<dir2>` for multi-column) and writes
   * back on every sort change via `router.replace` (no history
   * entry, no scroll). Last-edit sort survives navigation.
   *
   * When omitted, sort stays local-state and `initialSort` applies.
   */
  sortParam?: string;
  /**
   * Sync the page-size choice to a URL search-param of this name.
   * Read on mount, written on every page-size change. Validated to
   * be a positive integer that appears in `pageSizeOptions` - values
   * outside the allowed set are ignored and the `pageSize` default
   * applies. operator's row-density choice survives
   * navigation.
   *
   * When omitted, page size stays local-state and `pageSize` applies.
   */
  pageSizeParam?: string;
  /**
   * Seed the search box from this URL search-param on mount (read once, not
   * written back), so a link can open the table already filtered - the
   * global search links a record hit as `?q=<name or value>`.
   */
  filterParam?: string;
  /**
   * When set, the table mirrors its sort + page-size state to
   * `localStorage` under `pda.table.<stateKey>`. Hydrates on mount.
   * URL params (when present) win over localStorage; localStorage
   * wins over `initialSort` / `pageSize` props. The user-facing
   * effect is "my row-density and sort choice stick across visits."
   *
   * Pick a stable key per table - e.g. "zones", "records:<zone>",
   * "users". Tables with no key persist nothing (default behavior).
   */
  stateKey?: string;
  /**
   * Render an inline detail row directly beneath a given row, spanning all
   * columns. Return `null`/`undefined` to render nothing - the caller owns
   * expansion state (e.g. return the panel only for expanded row ids). Used by
   * the PDNS-requests viewer to expand a request's full HTTP log in place.
   */
  renderRowDetail?: (row: TData) => React.ReactNode;
  /**
   * When set, the whole row (desktop) and card (mobile) become clickable,
   * navigating to `rowHref(row)`. Clicks that land on an inner link, button, or
   * form control are left alone, so per-row actions (Edit, Delete, …) and the
   * name link still work. Pair it with the same href the name cell links to.
   */
  rowHref?: (row: TData) => string;
  /**
   * Extra attributes for each desktop `<tr>` / mobile card. Lets a caller
   * make rows keyboard-reachable (`tabIndex`, `onKeyDown`, `aria-*`) or
   * mark one as being edited, without the table knowing the semantics.
   * `className` is appended to the table's own row classes.
   */
  getRowProps?: (row: TData) => RowProps;
  /**
   * Focus the search box when "/" is pressed anywhere on the page outside
   * a text field (the convention GitHub, Linear and friends share).
   * Enable it on the one primary list of a page only.
   */
  searchShortcut?: boolean;
  /**
   * Rows this accepts stay above the rest whatever the sort (e.g. starred
   * zones). Pass a stable function; the rows' own data should carry the flag
   * so a change re-renders the table.
   */
  pinFirst?: (row: TData) => boolean;
}

/** Attributes a caller may put on a row: standard HTML attributes plus `data-*` markers. */
export type RowProps = React.HTMLAttributes<HTMLElement> &
  Record<`data-${string}`, string | undefined>;

const DEFAULT_PAGE_SIZE_OPTIONS = [10, 25, 50, 100];
const MAX_URL_FILTER_LENGTH = 200;

/** A column with no header text is an "action" column (View, Edit, …). We size
 *  those to their content so spare table width lands on the data columns. */
function isUnlabeledColumn(def: { header?: unknown }): boolean {
  return def.header == null || def.header === "";
}

export function DataTable<TData>({
  columns,
  data,
  initialSort = [],
  searchPlaceholder = "Search…",
  pageSize = 10,
  pageSizeOptions = DEFAULT_PAGE_SIZE_OPTIONS,
  emptyMessage = "No matches.",
  noDataMessage = "No data.",
  className = "",
  hideSearch = false,
  hidePagination = false,
  sortParam,
  pageSizeParam,
  filterParam,
  stateKey,
  layout = "auto",
  renderRowDetail,
  rowHref,
  getRowProps,
  searchShortcut = false,
  pinFirst,
}: DataTableProps<TData>) {
  const router = useRouter();
  const searchRef = useRef<HTMLInputElement>(null);
  const pathname = usePathname();
  const searchParams = useSearchParams();

  // When sortParam is set, the URL is the source of truth and
  // initialSort is the fallback for "no param present". When unset,
  // initialSort owns the initial value and the table runs local.
  const urlSort = sortParam ? parseSortParam(searchParams.get(sortParam)) : null;
  const [sorting, setSorting] = useState<SortingState>(
    urlSort && urlSort.length > 0 ? urlSort : initialSort,
  );
  const [globalFilter, setGlobalFilter] = useState(() =>
    filterParam ? (searchParams.get(filterParam) ?? "").slice(0, MAX_URL_FILTER_LENGTH) : "",
  );
  // Same pattern as sort for page-size: URL is source of truth when
  // pageSizeParam is set, falling back to the `pageSize` prop when
  // the URL value is missing or invalid. The allowed set is the
  // user-visible options (DEFAULT_PAGE_SIZE_OPTIONS plus pageSize).
  const initialPageSize =
    pageSizeParam !== undefined
      ? (parsePageSizeParam(searchParams.get(pageSizeParam), [pageSize, ...pageSizeOptions]) ??
        pageSize)
      : pageSize;
  const [pagination, setPagination] = useState<PaginationState>({
    pageIndex: 0,
    pageSize: initialPageSize,
  });

  // localStorage hydration. Runs once on mount. Skipped on SSR
  // (typeof window is undefined). URL params, when present, always
  // win - `urlSort` / `pageSizeParam`-derived initial states are
  // already in the state above; we only restore when the URL is
  // silent on that axis.
  useEffect(() => {
    if (!stateKey || typeof window === "undefined") return;
    try {
      const raw = window.localStorage.getItem(`pda.table.${stateKey}`);
      if (!raw) return;
      const parsed = JSON.parse(raw) as { sorting?: SortingState; pageSize?: number };
      if (!urlSort && Array.isArray(parsed.sorting) && parsed.sorting.length > 0) {
        setSorting(parsed.sorting);
      }
      const urlPageSizeKnown =
        pageSizeParam !== undefined &&
        parsePageSizeParam(searchParams.get(pageSizeParam), [pageSize, ...pageSizeOptions]) !==
          null;
      if (
        !urlPageSizeKnown &&
        typeof parsed.pageSize === "number" &&
        [pageSize, ...pageSizeOptions].includes(parsed.pageSize)
      ) {
        setPagination((prev) => ({ ...prev, pageSize: parsed.pageSize! }));
      }
    } catch {
      // Corrupt localStorage → ignore and keep current state. No
      // amount of operator-visible scolding about JSON parse errors
      // is better than just letting them re-pick their preferences.
    }
    // Deliberately mount-only: re-running on every URL change would
    // re-hydrate over fresh user choices.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stateKey]);

  // Persist on every change to sort or page-size. Both axes go in
  // one row keyed off `stateKey`. pageIndex is intentionally NOT
  // persisted - it changes every Next/Prev click and shouldn't
  // outlive the page visit.
  useEffect(() => {
    if (!stateKey || typeof window === "undefined") return;
    try {
      window.localStorage.setItem(
        `pda.table.${stateKey}`,
        JSON.stringify({ sorting, pageSize: pagination.pageSize }),
      );
    } catch {
      // Storage quota exceeded / blocked. Lose persistence; don't
      // surface the error - non-essential UX nicety.
    }
  }, [stateKey, sorting, pagination.pageSize]);

  // Generic URL-param writer used for both sort and pageSize.
  // Compares against the current URL value so identical updates
  // don't trigger a `router.replace` feedback loop. Empty serialized
  // value removes the param entirely.
  const writeParamToUrl = useCallback(
    (name: string | undefined, serialized: string) => {
      if (!name) return;
      const current = searchParams.get(name) ?? "";
      if (serialized === current) return;
      const params = new URLSearchParams(searchParams.toString());
      if (serialized === "") params.delete(name);
      else params.set(name, serialized);
      const qs = params.toString();
      router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
    },
    [searchParams, router, pathname],
  );

  const table = useReactTable({
    data,
    columns,
    state: { sorting, globalFilter, pagination },
    onSortingChange: (updater) => {
      setSorting((prev) => {
        const next = typeof updater === "function" ? updater(prev) : updater;
        writeParamToUrl(sortParam, serializeSortParam(next));
        return next;
      });
      // jump to page 1 on every sort change. Without this
      // the operator on page 7 clicks a header and stays on page 7
      // of a now-reordered dataset - confusing, and the rows that
      // sorted to the top are invisible. Same default as the
      // global-filter input above, which also resets page-index on
      // input. Direct setState bypasses onPaginationChange so the
      // pageSize URL param doesn't get spuriously rewritten.
      setPagination((prev) => ({ ...prev, pageIndex: 0 }));
    },
    onGlobalFilterChange: setGlobalFilter,
    onPaginationChange: (updater) => {
      setPagination((prev) => {
        const next = typeof updater === "function" ? updater(prev) : updater;
        // Only sync page-size; pageIndex stays ephemeral (it
        // changes on every Next/Prev click and shouldn't pollute
        // the URL). Serialize empty when value matches the prop
        // default so sharing a link doesn't include a redundant
        // pageSize=25 when 25 is also the default.
        const serialized = next.pageSize === pageSize ? "" : String(next.pageSize);
        writeParamToUrl(pageSizeParam, serialized);
        return next;
      });
    },
    getCoreRowModel: getCoreRowModel(),
    getSortedRowModel: pinnedSortedRowModel<TData>(),
    meta: pinFirst ? { pinFirst } : {},
    getFilteredRowModel: getFilteredRowModel(),
    getPaginationRowModel: getPaginationRowModel(),
  });

  const rows = table.getRowModel().rows;
  const filteredCount = table.getFilteredRowModel().rows.length;
  const totalCount = data.length;
  const pageSizeOptionsResolved = useMemo(
    () => Array.from(new Set([pageSize, ...pageSizeOptions])).sort((a, b) => a - b),
    [pageSize, pageSizeOptions],
  );

  const showingFrom = rows.length === 0 ? 0 : pagination.pageIndex * pagination.pageSize + 1;
  const showingTo = pagination.pageIndex * pagination.pageSize + rows.length;

  // Leaf header cells, used to label fields in the mobile card view. A column
  // with no header text (action columns) gets no label - its cell renders
  // full-width at the foot of the card instead.
  const leafHeaders = table.getHeaderGroups().at(-1)?.headers ?? [];
  const headerLabel = (columnId: string): React.ReactNode | null => {
    const h = leafHeaders.find((hdr) => hdr.column.id === columnId);
    const def = h?.column.columnDef.header;
    if (!h || def == null || def === "") return null;
    return flexRender(def, h.getContext());
  };

  // "/" → jump to the search box. Ignored while typing in any field (so a
  // "/" inside a TXT record value stays a "/") and when a dialog is open.
  useEffect(() => {
    if (!searchShortcut || hideSearch) return;
    function onKey(e: KeyboardEvent) {
      if (e.key !== "/" || e.ctrlKey || e.metaKey || e.altKey) return;
      if (isTypingTarget(e.target)) return;
      if (document.querySelector("[role=dialog]")) return;
      e.preventDefault();
      searchRef.current?.focus();
      searchRef.current?.select();
    }
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [searchShortcut, hideSearch]);

  const clearSearch = () => {
    setGlobalFilter("");
    table.setPageIndex(0);
    searchRef.current?.focus();
  };

  // Row/card click → navigate, unless the click landed on an interactive
  // element (link, button, form control) so per-row actions keep working.
  const activateRow = (target: EventTarget | null, original: TData) => {
    if (!rowHref) return;
    const el = target as HTMLElement | null;
    if (el?.closest("a,button,input,select,textarea,label,[role=button]")) return;
    router.push(rowHref(original));
  };

  return (
    <div className={`space-y-3 ${className}`}>
      {!hideSearch ? (
        <div className="flex items-center gap-2">
          <div className="relative w-full max-w-64">
            <Search
              aria-hidden
              size={14}
              strokeWidth={2}
              className="text-muted-foreground pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2"
            />
            <input
              ref={searchRef}
              type="search"
              // Marks the page's primary list so the global search palette
              // leaves "/" to it (Ctrl/Cmd K still opens the palette).
              data-search-shortcut={searchShortcut ? "" : undefined}
              value={globalFilter}
              onChange={(e) => {
                setGlobalFilter(e.target.value);
                table.setPageIndex(0);
              }}
              onKeyDown={(e) => {
                // Esc clears the filter first; a second Esc (empty field)
                // hands focus back to the page so row shortcuts work again.
                if (e.key !== "Escape") return;
                if (globalFilter) {
                  e.preventDefault();
                  setGlobalFilter("");
                  table.setPageIndex(0);
                } else {
                  e.currentTarget.blur();
                }
              }}
              placeholder={searchPlaceholder}
              aria-label={searchPlaceholder.replace(/…$/, "")}
              aria-keyshortcuts={searchShortcut ? "/" : undefined}
              className={`${inputClass} pl-8 ${searchShortcut ? "pr-9" : ""}`}
            />
            {searchShortcut ? (
              <span
                aria-hidden
                className="pointer-events-none absolute top-1/2 right-1.5 -translate-y-1/2"
              >
                <Kbd>/</Kbd>
              </span>
            ) : null}
          </div>
          {globalFilter ? (
            <span className="text-meta text-muted-foreground tabular-nums">
              {filteredCount} match{filteredCount === 1 ? "" : "es"}
            </span>
          ) : null}
        </div>
      ) : null}

      {/* Pagination at the top of the table too - a long list shouldn't
          force the operator to scroll all the way down to flip pages or
          change the page size. The same controls render again at the
          bottom for the reverse flow. */}
      {!hidePagination && totalCount > 0 ? (
        <PaginationControls
          showingFrom={showingFrom}
          showingTo={showingTo}
          filteredCount={filteredCount}
          totalCount={totalCount}
          globalFilter={globalFilter}
          pagination={pagination}
          pageSizeOptionsResolved={pageSizeOptionsResolved}
          table={table}
        />
      ) : null}

      {/* Mobile (< md): a card per row. Avoids horizontal scrolling - each
          column becomes a labelled field, the first cell is the card title. */}
      <div className="space-y-3 md:hidden">
        {rows.length === 0 ? (
          <div className="border-border rounded-md border px-4 py-10 text-center">
            <EmptyState
              message={totalCount === 0 ? noDataMessage : emptyMessage}
              onClear={globalFilter ? clearSearch : undefined}
            />
          </div>
        ) : (
          rows.map((row) => {
            const cells = row.getVisibleCells();
            const detail = renderRowDetail?.(row.original);
            const extra = getRowProps?.(row.original) ?? {};
            return (
              <div
                key={row.id}
                {...extra}
                onClick={(e) => {
                  extra.onClick?.(e);
                  activateRow(e.target, row.original);
                }}
                className={`border-border bg-card focus-visible:shadow-focus-ring rounded-md border p-4 focus-visible:outline-hidden ${
                  rowHref ? "active:bg-background cursor-pointer" : ""
                } ${extra.className ?? ""}`}
              >
                {cells.map((cell, i) => {
                  const label = headerLabel(cell.column.id);
                  const content = flexRender(cell.column.columnDef.cell, cell.getContext());
                  // First cell → card title. Labelled cells → label/value row.
                  // Unlabelled cells (actions) → full-width.
                  if (i === 0) {
                    return (
                      <div key={cell.id} className="text-body-strong mb-2 break-words">
                        {content}
                      </div>
                    );
                  }
                  if (label == null) {
                    // An action cell with nothing to show for this row would
                    // otherwise leave its margin as a gap at the card's foot.
                    if (content == null || content === false) return null;
                    return (
                      <div key={cell.id} className="mt-3">
                        {content}
                      </div>
                    );
                  }
                  return (
                    <div
                      key={cell.id}
                      className="border-border text-body-sm flex justify-between gap-3 border-t py-1.5 first:border-t-0"
                    >
                      <span className="text-muted-foreground shrink-0">{label}</span>
                      <span className="min-w-0 text-right break-words">{content}</span>
                    </div>
                  );
                })}
                {detail != null ? <div className="mt-3">{detail}</div> : null}
              </div>
            );
          })
        )}
      </div>

      {/* Desktop (md+): the dense table. overflow-x-auto only kicks in when a
          table genuinely can't fit - the common case stays scroll-free. */}
      <div className="hidden md:block">
        <div className="overflow-x-auto">
          <table className={`text-body w-full ${layout === "fixed" ? "table-fixed" : ""}`}>
            <thead className="border-border bg-background text-label text-muted-foreground border-y text-left">
              {table.getHeaderGroups().map((headerGroup) => (
                <tr key={headerGroup.id}>
                  {headerGroup.headers.map((header) => {
                    const canSort = header.column.getCanSort();
                    const sortDir = header.column.getIsSorted();
                    const label = header.isPlaceholder
                      ? null
                      : flexRender(header.column.columnDef.header, header.getContext());
                    const sortIcon =
                      sortDir === "asc" ? (
                        <ArrowUp aria-hidden size={12} strokeWidth={2} />
                      ) : sortDir === "desc" ? (
                        <ArrowDown aria-hidden size={12} strokeWidth={2} />
                      ) : null;
                    return (
                      <th
                        key={header.id}
                        scope="col"
                        className={[
                          // Sortable headers carry their padding on the inner
                          // button so the whole cell stays the click target.
                          "h-9 font-medium",
                          canSort ? "px-0 first:pl-1" : "px-2 first:pl-3",
                          sortDir ? "text-foreground" : "",
                          // Action columns (no header text) shrink to content so
                          // the table's spare width spreads across the data
                          // columns instead of opening a gap before the actions.
                          layout === "auto" && isUnlabeledColumn(header.column.columnDef)
                            ? "w-px whitespace-nowrap"
                            : "",
                          header.column.columnDef.meta?.className ?? "",
                        ].join(" ")}
                        aria-sort={
                          sortDir === "asc"
                            ? "ascending"
                            : sortDir === "desc"
                              ? "descending"
                              : canSort
                                ? "none"
                                : undefined
                        }
                      >
                        {canSort ? (
                          // A real button so the sort is reachable from the
                          // keyboard - `aria-sort` on a click-only <th> advertised
                          // a control that didn't exist.
                          <button
                            type="button"
                            onClick={header.column.getToggleSortingHandler()}
                            className="hover:text-foreground focus-visible:shadow-focus-ring flex h-9 w-full items-center gap-1.5 rounded-sm px-2 text-left font-medium select-none focus-visible:outline-hidden"
                          >
                            {label}
                            {sortIcon}
                          </button>
                        ) : (
                          <span className="inline-flex items-center gap-1.5">{label}</span>
                        )}
                      </th>
                    );
                  })}
                </tr>
              ))}
            </thead>
            <tbody>
              {rows.length === 0 ? (
                <tr>
                  <td
                    colSpan={table.getAllColumns().length}
                    className="border-border border-b px-4 py-10 text-center"
                  >
                    <EmptyState
                      message={totalCount === 0 ? noDataMessage : emptyMessage}
                      onClear={globalFilter ? clearSearch : undefined}
                    />
                  </td>
                </tr>
              ) : (
                rows.map((row) => {
                  const detail = renderRowDetail?.(row.original);
                  const extra = getRowProps?.(row.original) ?? {};
                  return (
                    <Fragment key={row.id}>
                      <tr
                        {...extra}
                        onClick={(e) => {
                          extra.onClick?.(e);
                          activateRow(e.target, row.original);
                        }}
                        // Hover is `background` (accent means "selected", never
                        // "pointed at"); keyboard focus draws an inset 2px ring.
                        className={`border-border hover:bg-background border-b focus-visible:shadow-[inset_0_0_0_2px_var(--ring)] focus-visible:outline-hidden ${
                          rowHref ? "cursor-pointer" : ""
                        } ${extra.className ?? ""}`}
                      >
                        {row.getVisibleCells().map((cell) => (
                          <td
                            key={cell.id}
                            className={[
                              // 8 + 20 (body line) + 8 = the 36px row height.
                              "px-2 py-2 align-top first:pl-3",
                              layout === "auto" && isUnlabeledColumn(cell.column.columnDef)
                                ? "w-px whitespace-nowrap"
                                : "",
                              cell.column.columnDef.meta?.className ?? "",
                            ].join(" ")}
                          >
                            {flexRender(cell.column.columnDef.cell, cell.getContext())}
                          </td>
                        ))}
                      </tr>
                      {detail != null ? (
                        <tr>
                          <td
                            colSpan={row.getVisibleCells().length}
                            className="border-border bg-background border-b px-3 py-3"
                          >
                            {detail}
                          </td>
                        </tr>
                      ) : null}
                    </Fragment>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {!hidePagination && totalCount > 0 ? (
        <PaginationControls
          showingFrom={showingFrom}
          showingTo={showingTo}
          filteredCount={filteredCount}
          totalCount={totalCount}
          globalFilter={globalFilter}
          pagination={pagination}
          pageSizeOptionsResolved={pageSizeOptionsResolved}
          table={table}
        />
      ) : null}
    </div>
  );
}

/** True when a keystroke belongs to a text field, so global shortcuts stay out of the way. */
export function isTypingTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el) return false;
  if (el.isContentEditable) return true;
  const tag = el.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

/**
 * Pagination row - extracted so the same controls render at the top
 * AND the bottom of the table without duplicating markup. A long
 * list shouldn't force the operator to scroll to the bottom just to
 * advance a page, and a paged-down operator shouldn't have to scroll
 * back up to flip again.
 */
function PaginationControls<TData>({
  showingFrom,
  showingTo,
  filteredCount,
  totalCount,
  globalFilter,
  pagination,
  pageSizeOptionsResolved,
  table,
}: {
  showingFrom: number;
  showingTo: number;
  filteredCount: number;
  totalCount: number;
  globalFilter: string;
  pagination: { pageSize: number };
  pageSizeOptionsResolved: readonly number[];
  table: ReactTable<TData>;
}) {
  const current = table.getState().pagination.pageIndex + 1;
  const pageCount = Math.max(1, table.getPageCount());
  return (
    <div className="text-body-sm text-muted-foreground flex flex-wrap items-center justify-between gap-3">
      <span className="tabular-nums">
        Showing {showingFrom}–{showingTo} of {filteredCount}
        {globalFilter && filteredCount !== totalCount ? ` (filtered from ${totalCount})` : ""}
      </span>
      <div className="flex items-center gap-4">
        <label className="flex items-center gap-2">
          <span>Per page</span>
          <SelectMenu
            size="sm"
            value={String(pagination.pageSize)}
            onChange={(v) => table.setPageSize(Number(v))}
            options={pageSizeOptionsResolved.map((size) => ({
              value: String(size),
              label: String(size),
            }))}
            ariaLabel="Rows per page"
            className="w-18"
          />
        </label>
        <nav aria-label="Pagination" className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => table.previousPage()}
            disabled={!table.getCanPreviousPage()}
            aria-label="Previous page"
            className={iconButtonClass("sm")}
          >
            <ChevronLeft aria-hidden strokeWidth={2} />
          </button>
          {pageItems(current, pageCount).map((item, i) =>
            item === "gap" ? (
              <span key={`gap-${i}`} aria-hidden className="w-5 text-center">
                …
              </span>
            ) : (
              <button
                key={item}
                type="button"
                onClick={() => table.setPageIndex(item - 1)}
                aria-current={item === current ? "page" : undefined}
                aria-label={`Page ${item}`}
                className={`text-mono focus-visible:shadow-focus-ring inline-flex h-7 min-w-7 items-center justify-center rounded-md px-1 font-mono tabular-nums focus-visible:outline-hidden ${
                  item === current
                    ? "bg-accent text-accent-foreground font-semibold"
                    : "text-foreground hover:bg-muted"
                }`}
              >
                {item}
              </button>
            ),
          )}
          <button
            type="button"
            onClick={() => table.nextPage()}
            disabled={!table.getCanNextPage()}
            aria-label="Next page"
            className={iconButtonClass("sm")}
          >
            <ChevronRight aria-hidden strokeWidth={2} />
          </button>
        </nav>
      </div>
    </div>
  );
}

/** Zero rows: one sentence, plus the one way out when a search caused it. */
function EmptyState({ message, onClear }: { message: string; onClear?: () => void }) {
  return (
    <div className="flex flex-col items-center gap-2">
      <p className="text-body text-muted-foreground">{message}</p>
      {onClear ? (
        <button
          type="button"
          onClick={onClear}
          className={buttonClass({ variant: "link", size: "xs" })}
        >
          Clear search
        </button>
      ) : null}
    </div>
  );
}
