// @vitest-environment jsdom

/**
 * Switching GSLB off and repeating an unconfirmed switch, from the record
 * table, against a stubbed API.
 */

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GslbContext } from "@/components/domain/gslb-rows";
import type { LuaGslbRecordView } from "@/lib/lua-gslb/types";

const refresh = vi.fn();
vi.mock("next/navigation", () => ({
  usePathname: () => "/zones/example.com.",
  useRouter: () => ({ replace: vi.fn(), push: vi.fn(), refresh }),
  useSearchParams: () => new URLSearchParams(),
}));

const { EditableRecordTable } = await import("./editable-record-table");
const { DialogProvider } = await import("@/components/ui/dialog");

const record: LuaGslbRecordView = {
  name: "www.example.com.",
  state: "active",
  ttl: 30,
  config: {
    check: { type: "tcp", port: 443 },
    groups: [["10.0.0.1"]],
    selector: "all",
    backupSelector: "all",
  },
  snapshot: [
    {
      type: "A",
      ttl: 300,
      records: [{ content: "192.0.2.1" }, { content: "192.0.2.2", disabled: true }],
    },
  ],
};

let container: HTMLDivElement;
let root: Root;
let requests: Array<{ url: string; method: string; body: Record<string, unknown> | null }>;
let answers: Array<{ status: number; body: unknown }>;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  requests = [];
  answers = [];
  refresh.mockClear();
  vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
    requests.push({
      url,
      method: init.method!,
      body:
        typeof init.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : null,
    });
    const next = answers.shift() ?? { status: 200, body: { ok: true, restored: true } };
    return Promise.resolve(new Response(JSON.stringify(next.body), { status: next.status }));
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  window.localStorage.clear();
});

function render(
  managed: LuaGslbRecordView = record,
  overrides: Partial<GslbContext> = {},
  extraA = false,
) {
  const gslb: GslbContext = {
    records: [managed],
    capability: { available: true, reason: null },
    canManage: true,
    zoneKind: "Master",
    addressHashes: {},
    ...overrides,
  };
  act(() =>
    root.render(
      <DialogProvider>
        <EditableRecordTable
          zoneName="example.com."
          rrsets={
            extraA
              ? [
                  {
                    name: "www.example.com.",
                    type: "A",
                    ttl: 5,
                    records: [{ content: "198.51.100.1" }],
                    comment: "",
                  },
                ]
              : []
          }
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

const rowButton = (label: string) =>
  [...container.querySelectorAll<HTMLButtonElement>("tbody button")].find(
    (b) => b.textContent?.trim() === label,
  );

const dialog = () => document.querySelector<HTMLElement>("[role=dialog]");

function dialogButton(label: string): HTMLButtonElement {
  const buttons = [...dialog()!.querySelectorAll("button")];
  const found = buttons.find((b) => b.textContent?.trim() === label);
  if (!found) throw new Error(`no button ${label}`);
  return found;
}

/** The themed checkbox is a button inside its label. */
function checkbox(label: string): HTMLButtonElement {
  const found = [...dialog()!.querySelectorAll("label")].find((l) => l.textContent === label);
  return found!.querySelector("button")!;
}

async function click(element: HTMLElement) {
  await act(async () => {
    element.click();
    await Promise.resolve();
  });
}

const query = (index: number) => new URL(requests[index]!.url, "http://panel").searchParams;

describe("switching off", () => {
  it("shows what comes back and sends one DELETE", async () => {
    render();
    await click(rowButton("Switch off GSLB")!);
    expect(dialog()!.textContent).toContain("A · TTL 300 · 192.0.2.1, 192.0.2.2 (disabled)");
    await click(dialogButton("Switch off GSLB"));
    expect(requests).toHaveLength(1);
    expect(requests[0]!.method).toBe("DELETE");
    expect(Object.fromEntries(query(0))).toEqual({
      serverSlug: "main",
      name: "www.example.com.",
    });
    expect(dialog()).toBeNull();
    expect(refresh).toHaveBeenCalled();
  });

  it("lists A before AAAA whatever order they were saved in", async () => {
    render({
      ...record,
      snapshot: [
        { type: "AAAA", ttl: 60, records: [{ content: "2001:db8::1" }] },
        ...record.snapshot,
      ],
    });
    await click(rowButton("Switch off GSLB")!);
    const items = [...dialog()!.querySelectorAll("li")].map((li) => li.textContent?.split(" ")[0]);
    expect(items).toEqual(["A", "AAAA"]);
  });

  it("says when there was nothing to restore", async () => {
    render({ ...record, snapshot: [] });
    await click(rowButton("Switch off GSLB")!);
    expect(dialog()!.textContent).toContain("only the GSLB record is removed");
  });

  it("asks before overwriting outside changes, then sends force", async () => {
    answers.push({ status: 409, body: { error: "x", details: { code: "changed_outside" } } });
    render(record, {}, true);
    await click(rowButton("Switch off GSLB")!);
    await click(dialogButton("Switch off GSLB"));
    expect(dialog()!.textContent).toContain("A 198.51.100.1");
    expect(dialogButton("Switch off GSLB").disabled).toBe(true);

    await click(checkbox("Overwrite them with the saved records"));
    await click(dialogButton("Switch off GSLB"));
    expect(query(1).get("force")).toBe("true");
  });

  it("can delete only the panel's entry", async () => {
    answers.push({ status: 404, body: { error: "gone", details: { code: "zone_not_found" } } });
    render();
    await click(rowButton("Switch off GSLB")!);
    await click(dialogButton("Switch off GSLB"));
    expect(dialog()!.textContent).toContain("delete only the panel's entry");

    await click(checkbox("Only delete the panel's entry; leave PowerDNS as it is"));
    await click(dialogButton("Delete entry only"));
    expect(query(1).get("forget")).toBe("true");
    expect(query(1).get("force")).toBeNull();
  });

  it("stays open with the message when the switch is not confirmed", async () => {
    answers.push({
      status: 502,
      body: { error: "PowerDNS did not confirm.", details: { code: "pdns_state_unknown" } },
    });
    render();
    await click(rowButton("Switch off GSLB")!);
    await click(dialogButton("Switch off GSLB"));
    expect(dialog()!.querySelector("[role=alert]")!.textContent).toContain("did not confirm");
    expect(refresh).toHaveBeenCalled();
  });
});

describe("unconfirmed rows", () => {
  it("repeats a switch-on with the stored settings", async () => {
    render({ ...record, state: "enabling" });
    await click(rowButton("Retry")!);
    expect(requests[0]).toMatchObject({
      method: "POST",
      body: { serverSlug: "main", name: "www.example.com.", ttl: 30, config: record.config },
    });
    expect(requests[0]!.body).not.toHaveProperty("allowFamilyDrop");
  });

  it("asks again before dropping a family on retry", async () => {
    answers.push({
      status: 409,
      body: { error: "x", details: { code: "family_drop", families: ["AAAA"] } },
    });
    render({ ...record, state: "updating", pending: { ttl: 90, config: record.config } });
    await click(rowButton("Retry")!);
    expect(dialog()!.textContent).toContain("had AAAA records");
    await click(dialogButton("Retry anyway"));
    expect(requests[1]).toMatchObject({
      method: "PATCH",
      body: { ttl: 90, allowFamilyDrop: true },
    });
  });

  it("offers only to finish a switch-off", () => {
    render({ ...record, state: "disabling" });
    expect(rowButton("Retry switch-off")).toBeDefined();
    expect(rowButton("Retry")).toBeUndefined();
    expect(rowButton("Switch off GSLB")).toBeUndefined();
  });

  it("keeps switch-off available when the backend can't take writes", () => {
    render(
      { ...record, state: "enabling" },
      { capability: { available: false, reason: "too old" } },
    );
    expect(rowButton("Retry")!.disabled).toBe(true);
    expect(rowButton("Switch off GSLB")!.disabled).toBe(false);
  });

  it("offers nothing to someone without the permissions", () => {
    render({ ...record, state: "enabling" }, { canManage: false, capability: null });
    expect(rowButton("Retry")).toBeUndefined();
    expect(rowButton("Switch off GSLB")).toBeUndefined();
    expect(rowButton("Edit")!.getAttribute("aria-disabled")).toBe("true");
  });
});
