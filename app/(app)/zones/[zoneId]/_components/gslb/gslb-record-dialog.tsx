"use client";

/**
 * app/(app)/zones/[zoneId]/_components/gslb/gslb-record-dialog.tsx
 *
 * Switch GSLB on for a name (new or converted from its A/AAAA records) or
 * change its settings (ADR-0026). The form is checked and previewed with the
 * same functions the server runs; the server has the last word.
 *
 * The ADR-0010 hashes are taken when the dialog opens and refreshed only when
 * the operator reloads after a conflict, so a change made meanwhile is caught
 * rather than silently adopted.
 */

import { useRouter } from "next/navigation";
import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { type GslbContext } from "@/components/domain/gslb-rows";
import { Alert } from "@/components/ui/alert";
import { buttonClass } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { useDialog } from "@/components/ui/dialog";
import { Field, inputClass } from "@/components/ui/field";
import { ScrollDialog } from "@/components/ui/scroll-dialog";
import { familiesOf, ineligibleReason } from "@/lib/lua-gslb/eligibility";
import { generateLuaGslbContents } from "@/lib/lua-gslb/generate";
import type {
  LuaGslbBackupSelector,
  LuaGslbRecordView,
  LuaGslbSelector,
} from "@/lib/lua-gslb/types";
import { GslbAddressGroups } from "./gslb-address-groups";
import { GslbAdvancedFields } from "./gslb-advanced-fields";
import { failureTitle, gslbRequest, gslbUrl, type GslbFailure } from "./gslb-api";
import { GslbCheckFields } from "./gslb-check-fields";
import { Choices } from "./gslb-choices";
import {
  checkDraft,
  configFromDraft,
  draftFromSettings,
  droppedByDraft,
  errorsByField,
  newDraft,
  ownerNameOf,
  type GslbDraft,
  type GslbField,
} from "./gslb-form";

export type GslbDialogTarget =
  | { mode: "add" }
  | { mode: "convert"; name: string }
  | { mode: "edit"; record: LuaGslbRecordView };

export interface DialogRRset {
  name: string;
  type: string;
  ttl: number;
  records: Array<{ content: string; disabled?: boolean }>;
}

interface Props {
  target: GslbDialogTarget;
  /** Canonical zone name. */
  zoneName: string;
  rrsets: DialogRRset[];
  context: GslbContext;
  zoneIdEncoded: string;
  serverSlug: string;
  onClose: () => void;
}

const ADVANCED_FIELDS: readonly GslbField[] = [
  "timeout",
  "interval",
  "minimumFailures",
  "failOnIncompleteCheck",
  "userAgent",
  "headers",
];

const relativeName = (owner: string, zoneName: string) =>
  owner === zoneName ? "@" : owner.slice(0, -(zoneName.length + 1));

function addressRRsets(rrsets: readonly DialogRRset[], owner: string): DialogRRset[] {
  return rrsets
    .filter((rr) => rr.name.toLowerCase() === owner && (rr.type === "A" || rr.type === "AAAA"))
    .sort((a, b) => a.type.localeCompare(b.type));
}

function initialDraft({ target, zoneName, rrsets }: Props): GslbDraft {
  if (target.mode === "add") return newDraft();
  if (target.mode === "convert") {
    const addresses = addressRRsets(rrsets, target.name).flatMap((rr) =>
      rr.records.filter((r) => !r.disabled).map((r) => r.content),
    );
    return newDraft(relativeName(target.name, zoneName), addresses);
  }
  const { record } = target;
  // An unconfirmed update is what the operator last asked for.
  const settings = record.pending ?? { ttl: record.ttl, config: record.config };
  return draftFromSettings(relativeName(record.name, zoneName), settings, record.name);
}

export function GslbRecordDialog(props: Props) {
  const { target, zoneName, rrsets, context, zoneIdEncoded, serverSlug, onClose } = props;
  const router = useRouter();
  const { toast } = useDialog();
  const formId = useId();
  const summaryRef = useRef<HTMLDivElement>(null);

  const [draft, setDraft] = useState(() => initialDraft(props));
  const [touched, setTouched] = useState<ReadonlySet<GslbField>>(new Set());
  const [submitted, setSubmitted] = useState(false);
  const [failedSubmits, setFailedSubmits] = useState(0);
  const [allowFamilyDrop, setAllowFamilyDrop] = useState(false);
  const [failure, setFailure] = useState<GslbFailure | null>(null);
  const [busy, setBusy] = useState(false);
  const [hashes, setHashes] = useState(context.addressHashes);
  const [reloadingFrom, setReloadingFrom] = useState<GslbContext | null>(null);
  const [advancedOpen, setAdvancedOpen] = useState(
    () =>
      draft.timeout !== "" ||
      draft.interval !== "" ||
      draft.minimumFailures !== "" ||
      draft.failOnIncompleteCheck ||
      draft.userAgent !== "" ||
      draft.headers.length > 0,
  );

  // New page data after "Reload": take the fresh hashes.
  useEffect(() => {
    if (!reloadingFrom || context === reloadingFrom) return;
    setHashes(context.addressHashes);
    setReloadingFrom(null);
    setFailure(null);
  }, [context, reloadingFrom]);

  useEffect(() => {
    if (failedSubmits > 0) summaryRef.current?.focus();
  }, [failedSubmits]);

  const editing = target.mode === "edit";
  // An empty name would otherwise read as the apex and show its records.
  const unnamed = !editing && draft.name.trim() === "";
  const ownerName = editing ? target.record.name : ownerNameOf(draft.name, zoneName);
  const stored = unnamed ? undefined : context.records.find((r) => r.name === ownerName);
  const record = stored ?? (editing ? target.record : undefined);
  // An unconfirmed switch-on is repeated with POST; everything else managed is changed.
  const method = editing && record?.state !== "enabling" ? "PATCH" : "POST";

  const live = unnamed ? [] : addressRRsets(rrsets, ownerName);
  const result = checkDraft(draft, ownerName);

  let nameError: string | undefined;
  if (unnamed) {
    nameError = "Enter a name (@ for the zone itself).";
  } else if (!editing && stored && stored.state !== "enabling") {
    nameError = "GSLB is already on for this name.";
  } else if (!editing) {
    nameError =
      ineligibleReason({
        zoneName,
        zoneKind: context.zoneKind,
        name: ownerName,
        rrsets,
        hostedZones: [],
        ownsLuaRRset: stored !== undefined,
      }) ?? undefined;
  }

  // What the name answers now, as the server will judge it.
  let current: Array<"A" | "AAAA">;
  if (record?.state === "enabling") current = record.snapshot.map((rr) => rr.type);
  else if (editing && record) {
    current = [record.config, record.pending?.config].flatMap((c) => (c ? familiesOf(c) : []));
  } else current = live.map((rr) => rr.type as "A" | "AAAA");
  const serverFamilies = failure?.code === "family_drop" ? failure.families : [];
  const dropped = [...new Set<string>([...droppedByDraft(current, draft), ...serverFamilies])];
  const needsFamilyConsent = dropped.length > 0 && !allowFamilyDrop;

  const serverErrors = failure?.errors ?? [];
  const errors = errorsByField(
    serverErrors.length > 0 ? serverErrors : result.ok ? [] : result.errors,
    draft,
  );
  if (nameError) errors.set("name", [nameError]);
  const visible = (field: GslbField) =>
    submitted || serverErrors.length > 0 || touched.has(field) || (field === "name" && draft.name);
  const errorOf = (field: GslbField) => (visible(field) ? errors.get(field)?.join(" ") : undefined);

  function change(patch: Partial<GslbDraft>) {
    setDraft((previous) => ({ ...previous, ...patch }));
    // The server's verdict was about the previous values.
    if (failure && failure.code !== "family_drop") setFailure(null);
  }
  const blur = (field: GslbField) => setTouched((previous) => new Set(previous).add(field));

  function revealAdvanced(byField: Map<GslbField, string[]>) {
    if (ADVANCED_FIELDS.some((field) => byField.has(field))) setAdvancedOpen(true);
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setSubmitted(true);
    if (!result.ok || nameError || needsFamilyConsent) {
      revealAdvanced(errors);
      setFailedSubmits((n) => n + 1);
      return;
    }
    setBusy(true);
    const response = await gslbRequest(gslbUrl(zoneIdEncoded), {
      method,
      body: {
        serverSlug,
        name: ownerName,
        ttl: result.settings.ttl,
        config: configFromDraft(draft),
        ...(allowFamilyDrop ? { allowFamilyDrop: true } : {}),
        ...(method === "POST" ? { expected: hashes[ownerName] ?? [] } : {}),
      },
    });
    setBusy(false);

    if (response.ok) {
      toast({
        kind: "success",
        description: editing
          ? "GSLB settings saved."
          : `GSLB switched on for ${relativeName(ownerName, zoneName)}.`,
      });
      onClose();
      router.refresh();
      return;
    }
    const { code } = response.failure;
    if (code === "already_enabled" || code === "not_enabled") {
      toast({ kind: "warn", description: response.failure.message });
      onClose();
      router.refresh();
      return;
    }
    setFailure(response.failure);
    revealAdvanced(errorsByField(response.failure.errors, draft));
    setFailedSubmits((n) => n + 1);
    // These leave something on the page out of date.
    if (code === "pdns_state_unknown" || code === "changed_outside" || code === "busy") {
      router.refresh();
    }
  }

  const summary = submitted || serverErrors.length > 0 ? [...errors.values()].flat() : [];
  // The tick box is at the far end of the form from where focus lands.
  if (submitted && needsFamilyConsent) {
    summary.push(`Tick "I understand" below: ${dropped.join(" and ")} will stop being answered.`);
  }
  let preview: string[] = [];
  if (result.ok) preview = generateLuaGslbContents(result.settings.config);

  const title = editing
    ? `GSLB settings for ${relativeName(ownerName, zoneName)}`
    : target.mode === "convert"
      ? `Convert ${relativeName(target.name, zoneName)} to GSLB`
      : "Add GSLB record";
  const fields = { draft, onChange: change, onBlur: blur, errorOf };

  return (
    <ScrollDialog
      open
      onClose={onClose}
      title={title}
      footer={
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" onClick={onClose} className={buttonClass()}>
            Cancel
          </button>
          <button
            type="submit"
            form={formId}
            disabled={busy}
            aria-busy={busy}
            className={buttonClass({ variant: "primary" })}
          >
            {editing ? "Save changes" : "Switch on"}
          </button>
        </div>
      }
    >
      <form
        id={formId}
        onSubmit={(e) => void submit(e)}
        noValidate
        className="mx-auto w-full max-w-2xl space-y-4"
      >
        <div ref={summaryRef} tabIndex={-1} className="space-y-2 focus-visible:outline-hidden">
          {failure && failure.code !== "family_drop" ? (
            <Alert variant="destructive" title={failureTitle(failure)} live>
              {failure.message}
              {failure.code === "rrset_changed" ? (
                <button
                  type="button"
                  onClick={() => {
                    setReloadingFrom(context);
                    router.refresh();
                  }}
                  className={buttonClass({ variant: "link", size: "xs", className: "ml-2" })}
                >
                  Reload
                </button>
              ) : null}
              {failure.code === "changed_outside" && live.length > 0 ? (
                <span className="block font-mono text-xs break-all">
                  {live
                    .flatMap((rr) => rr.records.map((r) => `${rr.type} ${r.content}`))
                    .join(", ")}
                </span>
              ) : null}
            </Alert>
          ) : null}
          {summary.length > 0 ? (
            <Alert variant="destructive" title="Check the settings" live>
              <ul className="list-disc pl-4">
                {summary.map((message, index) => (
                  <li key={index}>{message}</li>
                ))}
              </ul>
            </Alert>
          ) : null}
        </div>

        {!editing && live.length > 0 && !stored ? (
          <p role="note" className="border-border bg-background text-body rounded-md border p-3">
            The current records (
            {live
              .flatMap((rr) =>
                rr.records.map((r) => `${rr.type} ${r.content}${r.disabled ? " (disabled)" : ""}`),
              )
              .join(", ")}
            ) are saved and come back when GSLB is switched off.
          </p>
        ) : null}

        <div className="grid gap-3 sm:grid-cols-[1fr_8rem]">
          <Field
            label="Name"
            hint={editing ? undefined : "Relative to the zone, or @ for the zone itself."}
            error={errorOf("name")}
          >
            <input
              name="name"
              value={draft.name}
              readOnly={editing}
              autoComplete="off"
              spellCheck={false}
              data-dialog-focus={editing ? undefined : "true"}
              onChange={(e) => change({ name: e.target.value })}
              onBlur={() => blur("name")}
              className={`${inputClass} w-full font-mono ${editing ? "text-muted-foreground" : ""}`}
            />
            {unnamed ? null : (
              <p className="text-muted-foreground font-mono text-xs break-all">{ownerName}</p>
            )}
          </Field>
          <Field label="TTL (seconds)" hint="5-86400" error={errorOf("ttl")}>
            <input
              name="ttl"
              value={draft.ttl}
              inputMode="numeric"
              data-dialog-focus={editing ? "true" : undefined}
              onChange={(e) => change({ ttl: e.target.value })}
              onBlur={() => blur("ttl")}
              className={`${inputClass} w-full`}
            />
          </Field>
        </div>

        <GslbCheckFields {...fields} ownerName={ownerName} />
        <GslbAddressGroups {...fields} />

        <Choices<LuaGslbSelector>
          legend="Answer method"
          value={draft.selector}
          error={errorOf("selector")}
          options={[
            { value: "all", label: "Round robin", description: "returns every healthy address" },
            { value: "random", label: "Random", description: "returns one address at random" },
            {
              value: "hashed",
              label: "Persistent",
              description: "returns one address, the same for a given client (hashed)",
            },
          ]}
          onChange={(selector) => change({ selector })}
        />
        <Choices<LuaGslbBackupSelector>
          legend="If everything is down"
          value={draft.backupSelector}
          error={errorOf("backupSelector")}
          options={[
            { value: "all", label: "Answer with the primary group" },
            { value: "random", label: "Answer with one random primary address" },
            { value: "empty", label: "Empty answer" },
          ]}
          onChange={(backupSelector) => change({ backupSelector })}
        >
          {draft.backupSelector === "empty" ? (
            <Alert variant="warning">
              Until a check completes, after PowerDNS restarts, and on the first query of a name not
              asked for a long time, clients may briefly get an empty answer.
            </Alert>
          ) : null}
        </Choices>

        <details open={advancedOpen} onToggle={(e) => setAdvancedOpen(e.currentTarget.open)}>
          <summary className="text-primary cursor-pointer">Advanced</summary>
          <div className="mt-2">
            <GslbAdvancedFields {...fields} />
          </div>
        </details>

        <details>
          <summary className="text-primary cursor-pointer">
            Generated LUA record (read only)
          </summary>
          {preview.length > 0 ? (
            <pre className="bg-muted mt-2 overflow-x-auto rounded-sm p-2 text-xs whitespace-pre-wrap">
              {preview.join("\n")}
            </pre>
          ) : (
            <p className="text-muted-foreground mt-2 text-xs">
              Complete the settings to see the record.
            </p>
          )}
        </details>

        {dropped.length > 0 ? (
          <div className="space-y-2">
            <Alert variant="warning">
              {dropped.join(" and ")} will stop being answered for this name: the new settings have
              no such address.
            </Alert>
            <Checkbox
              checked={allowFamilyDrop}
              onChange={setAllowFamilyDrop}
              label="I understand"
            />
          </div>
        ) : null}
      </form>
    </ScrollDialog>
  );
}
