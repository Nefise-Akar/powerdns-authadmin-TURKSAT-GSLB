// @vitest-environment jsdom

/**
 * GSLB in the record tables: one tagged row per managed name, ordinary edits
 * locked with a reason, the unavailability notice, and nothing at all changing
 * for a zone without GSLB data.
 */

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GslbContext } from "@/components/domain/gslb-rows";
import type { LuaGslbRecordView } from "@/lib/lua-gslb/types";

vi.mock("next/navigation", () => ({
  usePathname: () => "/zones/example.com.",
  useRouter: () => ({ replace: vi.fn(), push: vi.fn(), refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

const { EditableRecordTable } = await import("./editable-record-table");
const { RecordTable } = await import("@/components/domain/record-table");
const { DialogProvider } = await import("@/components/ui/dialog");

const record: LuaGslbRecordView = {
  name: "www.example.com.",
  state: "enabling",
  ttl: 30,
  config: {
    check: { type: "tcp", port: 443 },
    groups: [["10.0.0.1"], ["10.1.0.1"]],
    selector: "random",
    backupSelector: "all",
  },
  snapshot: [],
};

const rrsets = [
  {
    name: "www.example.com.",
    type: "LUA",
    ttl: 30,
    records: [{ content: 'A "ifportup()"' }],
    comment: "",
  },
  { name: "www.example.com.", type: "TXT", ttl: 60, records: [{ content: '"t"' }], comment: "" },
  {
    name: "mail.example.com.",
    type: "A",
    ttl: 60,
    records: [{ content: "192.0.2.5" }],
    comment: "",
  },
];

const context = (overrides: Partial<GslbContext> = {}): GslbContext => ({
  records: [record],
  capability: { available: true, reason: null },
  canManage: true,
  zoneKind: "Master",
  addressHashes: {},
  ...overrides,
});

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  window.localStorage.clear();
});

function renderEditable(gslb: GslbContext | null) {
  act(() =>
    root.render(
      <DialogProvider>
        <EditableRecordTable
          zoneName="example.com."
          rrsets={rrsets}
          serverSlug="main"
          zoneIdEncoded="example.com."
          canCreate
          canUpdate
          canDelete
          canUpdateApexNs
          luaRecordsEnabled
          luaRecordUpdatesLocked={false}
          defaultTtl={{ ttl: 3600, source: "builtin" }}
          autoPtr={{ enabled: false, source: "builtin" }}
          reverseDnsLinks={false}
          gslb={gslb}
        />
      </DialogProvider>,
    ),
  );
}

/** The desktop row whose text includes every one of `parts`. */
function row(...parts: string[]): HTMLTableRowElement | undefined {
  return [...container.querySelectorAll<HTMLTableRowElement>("tbody tr")].find((tr) =>
    parts.every((part) => tr.textContent?.includes(part)),
  );
}

const button = (scope: ParentNode, label: string) =>
  [...scope.querySelectorAll("button")].find((b) => b.textContent?.trim() === label);

describe("editable record table with GSLB", () => {
  it("shows one tagged summary row with locked Edit and Delete", () => {
    renderEditable(context());
    const managed = row("GSLB", "TCP 443")!;
    expect(managed.textContent).toContain("Random");
    expect(managed.textContent).toContain("Primary: 10.0.0.1");
    expect(managed.textContent).toContain("Backup 1: 10.1.0.1");
    expect(managed.textContent).toContain("Switch-on not confirmed");
    expect(container.textContent).not.toContain("ifportup");

    const edit = button(managed, "Edit")!;
    expect(edit.getAttribute("aria-disabled")).toBe("true");
    const reason = document.getElementById(edit.getAttribute("aria-describedby")!)!;
    expect(reason.textContent).toContain("managed by GSLB");
    expect(button(managed, "Delete")!.getAttribute("aria-disabled")).toBe("true");
    // Reachable by keyboard: Enter / E open its settings.
    expect(managed.tabIndex).toBe(0);
  });

  it("opens no ordinary editor for a GSLB row from the keyboard", () => {
    renderEditable(context({ canManage: false, capability: null }));
    const managed = row("GSLB", "TCP 443")!;
    expect(managed.tabIndex).toBe(-1);
    act(() => {
      for (const key of ["Enter", "e", "Delete"]) {
        managed.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
      }
    });
    expect(document.querySelector("[role=dialog]")).toBeNull();
  });

  it("leaves other types at the name and other names editable", () => {
    renderEditable(context());
    for (const parts of [["TXT"], ["mail", "192.0.2.5"]]) {
      expect(button(row(...parts)!, "Edit")!.getAttribute("aria-disabled")).toBeNull();
    }
  });

  it("is unchanged without GSLB data", () => {
    renderEditable(null);
    expect(container.textContent).toContain("ifportup");
    expect(row("LUA")).toBeDefined();
    expect(container.textContent).not.toContain("GSLB");
    expect(container.querySelector("[aria-disabled=true]")).toBeNull();
  });

  it("warns when the backend can't take GSLB and the zone uses it", () => {
    renderEditable(context({ capability: { available: false, reason: "ns1 runs 4.9." } }));
    const alert = container.querySelector("[role=note]")!;
    expect(alert.textContent).toContain("GSLB is unavailable");
    expect(alert.textContent).toContain("ns1 runs 4.9.");
  });

  it("says it in one line when the zone has no GSLB records", () => {
    renderEditable(
      context({ records: [], capability: { available: false, reason: "ns1 runs 4.9." } }),
    );
    expect(container.querySelector("[role=note]")).toBeNull();
    expect(container.textContent).toContain("GSLB unavailable: ns1 runs 4.9.");
  });

  it("tells nobody who couldn't use it", () => {
    renderEditable(context({ canManage: false, capability: null }));
    expect(container.textContent).not.toContain("unavailable");
  });
});

describe("read-only record table with GSLB", () => {
  it("shows the tag and summary without actions", () => {
    act(() =>
      root.render(
        <RecordTable
          zoneName="example.com."
          rrsets={rrsets}
          serverSlug="main"
          reverseDnsLinks={false}
          gslb={context({ canManage: false, capability: null })}
        />,
      ),
    );
    const managed = row("GSLB", "TCP 443")!;
    expect(managed.querySelector("button")).toBeNull();
    expect(container.textContent).not.toContain("ifportup");
  });
});
