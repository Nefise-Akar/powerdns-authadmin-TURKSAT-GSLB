// @vitest-environment jsdom

/**
 * The GSLB dialog against a stubbed API: what is sent, how it is validated and
 * previewed, and how refusals are shown. The record table's ways into it are at
 * the end.
 */

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GslbContext } from "@/components/domain/gslb-rows";
import type { LuaGslbRecordView } from "@/lib/lua-gslb/types";
import type { GslbDialogTarget } from "./gslb/gslb-record-dialog";

const refresh = vi.fn();
vi.mock("next/navigation", () => ({
  usePathname: () => "/zones/example.com.",
  useRouter: () => ({ replace: vi.fn(), push: vi.fn(), refresh }),
  useSearchParams: () => new URLSearchParams(),
}));

const { GslbRecordDialog } = await import("./gslb/gslb-record-dialog");
const { EditableRecordTable } = await import("./editable-record-table");
const { DialogProvider } = await import("@/components/ui/dialog");

const rrsets = [
  {
    name: "www.example.com.",
    type: "A",
    ttl: 300,
    records: [{ content: "192.0.2.1" }, { content: "192.0.2.2", disabled: true }],
    comment: "",
  },
  {
    name: "www.example.com.",
    type: "AAAA",
    ttl: 300,
    records: [{ content: "2001:db8::10" }],
    comment: "",
  },
  {
    name: "ftp.example.com.",
    type: "CNAME",
    ttl: 300,
    records: [{ content: "www.example.com." }],
    comment: "",
  },
];

const record: LuaGslbRecordView = {
  name: "api.example.com.",
  state: "active",
  ttl: 60,
  config: {
    check: { type: "http", scheme: "https", host: "api.example.com", path: "/health" },
    groups: [["10.0.0.1"]],
    selector: "hashed",
    backupSelector: "all",
  },
  snapshot: [],
};

const context = (overrides: Partial<GslbContext> = {}): GslbContext => ({
  records: [record],
  capability: { available: true, reason: null },
  canManage: true,
  zoneKind: "Master",
  addressHashes: { "www.example.com.": [{ type: "A", hash: "aaa" }] },
  ...overrides,
});

let container: HTMLDivElement;
let root: Root;
let requests: Array<{ method: string; body: Record<string, unknown> }>;
let answers: Array<{ status: number; body: unknown }>;
const onClose = vi.fn();

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  requests = [];
  answers = [];
  refresh.mockClear();
  onClose.mockClear();
  vi.stubGlobal("fetch", (_url: string, init: RequestInit) => {
    requests.push({
      method: init.method!,
      body: JSON.parse(init.body as string) as Record<string, unknown>,
    });
    const next = answers.shift() ?? { status: 201, body: { ok: true } };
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

function open(target: GslbDialogTarget, gslb = context()) {
  act(() =>
    root.render(
      <DialogProvider>
        <GslbRecordDialog
          target={target}
          zoneName="example.com."
          rrsets={rrsets}
          context={gslb}
          zoneIdEncoded="example.com."
          serverSlug="main"
          onClose={onClose}
        />
      </DialogProvider>,
    ),
  );
}

const dialog = () => document.querySelector<HTMLElement>("[role=dialog]")!;

function field<Element extends HTMLInputElement | HTMLTextAreaElement>(name: string): Element {
  const found = dialog().querySelector<Element>(`[name="${name}"]`);
  if (!found) throw new Error(`no field ${name}`);
  return found;
}

/** Set a controlled field the way a user's input would. */
function type(element: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const prototype =
    element instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  act(() => {
    Reflect.set(prototype, "value", value, element);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function button(label: string): HTMLButtonElement {
  const found = [...dialog().querySelectorAll("button")].find(
    (b) => b.textContent?.trim() === label,
  );
  if (!found) throw new Error(`no button ${label}`);
  return found;
}

function labelled(label: string): HTMLElement {
  const found = [...dialog().querySelectorAll("label")].find((l) =>
    l.textContent?.startsWith(label),
  );
  if (!found) throw new Error(`no label ${label}`);
  return found.querySelector<HTMLElement>("input, button")!;
}

async function click(element: HTMLElement) {
  await act(async () => {
    element.click();
    await Promise.resolve();
  });
}

const alerts = () =>
  [...dialog().querySelectorAll("[role=alert]")].map((a) => a.textContent).join(" ");
const preview = () => dialog().querySelector("pre")?.textContent ?? "";

describe("converting a name", () => {
  const convert: GslbDialogTarget = { mode: "convert", name: "www.example.com." };

  it("prefills the enabled addresses with TTL 30 and says the records are kept", () => {
    open(convert);
    expect(field("name").value).toBe("www");
    expect(field("ttl").value).toBe("30");
    expect(field("group-0").value).toBe("192.0.2.1\n2001:db8::10");
    expect(dialog().querySelector("[role=note]")!.textContent).toContain("A 192.0.2.2 (disabled)");
  });

  it("sends the settings with the hashes taken when the dialog opened", async () => {
    open(convert);
    // The page changed underneath: the dialog still sends what the operator saw.
    open(convert, context({ addressHashes: { "www.example.com.": [{ type: "A", hash: "new" }] } }));
    await click(button("Switch on"));
    expect(requests).toEqual([
      {
        method: "POST",
        body: {
          serverSlug: "main",
          name: "www.example.com.",
          ttl: 30,
          config: {
            check: { type: "tcp", port: 443 },
            groups: [["192.0.2.1", "2001:db8::10"]],
            selector: "all",
            backupSelector: "all",
          },
          expected: [{ type: "A", hash: "aaa" }],
        },
      },
    ]);
    expect(onClose).toHaveBeenCalled();
    expect(refresh).toHaveBeenCalled();
  });

  it("takes fresh hashes after a reload that follows a conflict", async () => {
    answers.push({ status: 409, body: { error: "changed", details: { code: "rrset_changed" } } });
    open(convert);
    await click(button("Switch on"));
    expect(alerts()).toContain("The records changed");

    await click(button("Reload"));
    expect(refresh).toHaveBeenCalled();
    open(convert, context({ addressHashes: { "www.example.com.": [{ type: "A", hash: "new" }] } }));
    await click(button("Switch on"));
    expect(requests[1]!.body["expected"]).toEqual([{ type: "A", hash: "new" }]);
  });

  it("needs consent before a family stops answering", async () => {
    open(convert);
    type(field("group-0"), "192.0.2.1");
    expect(dialog().textContent).toContain("AAAA will stop being answered");
    await click(button("Switch on"));
    expect(requests).toEqual([]);
    // Said where focus goes, not only beside the tick box at the bottom.
    expect(alerts()).toContain('Tick "I understand" below: AAAA will stop being answered.');

    await click(labelled("I understand"));
    await click(button("Switch on"));
    expect(requests[0]!.body["allowFamilyDrop"]).toBe(true);
  });
});

describe("adding a record", () => {
  it("shows no errors until a field is left or the form is sent", async () => {
    open({ mode: "add" });
    expect(alerts()).toBe("");
    await click(button("Switch on"));
    expect(requests).toEqual([]);
    expect(alerts()).toContain("Enter a name");
    expect(alerts()).toContain("An address group must not be empty.");
    expect(field("name").getAttribute("aria-invalid")).toBe("true");
  });

  it("says nothing about the apex until a name is given", () => {
    const apex = { name: "example.com.", type: "A", ttl: 60, comment: "" };
    rrsets.push({ ...apex, records: [{ content: "192.0.2.80" }] });
    try {
      open({ mode: "add" });
      expect(dialog().querySelector("[role=note]")).toBeNull();
      expect(dialog().textContent).not.toContain("192.0.2.80");
      type(field("name"), "@");
      expect(dialog().querySelector("[role=note]")!.textContent).toContain("192.0.2.80");
    } finally {
      rrsets.pop();
    }
  });

  it("previews exactly what the generator writes", () => {
    open({ mode: "add" });
    expect(dialog().textContent).toContain("Complete the settings to see the record.");
    type(field("name"), "new");
    type(field("group-0"), "10.0.0.1");
    expect(preview()).toBe(
      "A \"ifportup(443, { {'10.0.0.1'} }, {selector='all', backupSelector='all'})\"",
    );
    expect(dialog().textContent).toContain("new.example.com.");
  });

  it("shows HTTP fields only for HTTP and defaults the host to the name", async () => {
    open({ mode: "add" });
    expect(dialog().querySelector('[name="path"]')).toBeNull();
    await click(labelled("HTTPS"));
    type(field("name"), "new");
    type(field("group-0"), "10.0.0.1");
    expect(field("path").value).toBe("/");
    expect(field("host").getAttribute("placeholder")).toBe("new.example.com");
    expect(field("port").value).toBe("");
    expect(preview()).toContain("ifurlup('https://new.example.com/'");
  });

  it("warns about the empty answer and that headers are not secret", async () => {
    open({ mode: "add" });
    expect(dialog().textContent).not.toContain("briefly get an empty answer");
    await click(labelled("Empty answer"));
    expect(dialog().textContent).toContain("briefly get an empty answer");
    await click(labelled("HTTP"));
    expect(dialog().textContent).toContain("Header values are not secret");
  });

  it("limits the groups to eight", async () => {
    open({ mode: "add" });
    for (let i = 0; i < 7; i++) await click(button("Add backup group"));
    expect(button("Add backup group").disabled).toBe(true);
    expect(field("group-7")).toBeDefined();
  });

  it("refuses names that are managed or not eligible", async () => {
    open({ mode: "add" });
    type(field("name"), "api");
    expect(dialog().textContent).toContain("GSLB is already on for this name.");
    type(field("name"), "ftp");
    expect(dialog().textContent).toContain("This name has a CNAME record.");
    await click(button("Switch on"));
    expect(requests).toEqual([]);
  });

  it("places the server's errors on their fields", async () => {
    answers.push({
      status: 400,
      body: {
        error: "Invalid GSLB settings.",
        details: {
          code: "invalid_config",
          errors: [{ path: "groups[0][0]", code: "forbidden_address", message: "Not allowed." }],
        },
      },
    });
    open({ mode: "add" });
    type(field("name"), "new");
    type(field("group-0"), "10.0.0.1");
    await click(button("Switch on"));
    expect(field("group-0").getAttribute("aria-invalid")).toBe("true");
    expect(alerts()).toContain("Line 1: Not allowed.");
    // Editing the form retires the server's verdict about the old values.
    type(field("group-0"), "10.0.0.2");
    expect(alerts()).toBe("");
  });

  it("stays open and refreshes when PowerDNS does not confirm", async () => {
    answers.push({
      status: 502,
      body: { error: "Not confirmed.", details: { code: "pdns_state_unknown" } },
    });
    open({ mode: "add" });
    type(field("name"), "new");
    type(field("group-0"), "10.0.0.1");
    await click(button("Switch on"));
    expect(alerts()).toContain("Not confirmed.");
    expect(onClose).not.toHaveBeenCalled();
    expect(refresh).toHaveBeenCalled();
  });
});

describe("editing", () => {
  it("shows the stored settings and sends a PATCH without hashes", async () => {
    answers.push({ status: 200, body: { ok: true } });
    open({ mode: "edit", record });
    expect(field("name").readOnly).toBe(true);
    expect(field("ttl").value).toBe("60");
    expect(field("host").value).toBe("");
    type(field("ttl"), "90");
    await click(button("Save changes"));
    expect(requests[0]).toMatchObject({
      method: "PATCH",
      body: { name: "api.example.com.", ttl: 90 },
    });
    expect(requests[0]!.body).not.toHaveProperty("expected");
  });

  it("starts from the pending settings of an unconfirmed update", () => {
    const updating: LuaGslbRecordView = {
      ...record,
      state: "updating",
      pending: { ttl: 120, config: record.config },
    };
    open({ mode: "edit", record: updating }, context({ records: [updating] }));
    expect(field("ttl").value).toBe("120");
  });

  it("sends an unconfirmed switch-on again with POST", async () => {
    const enabling: LuaGslbRecordView = { ...record, state: "enabling" };
    open({ mode: "edit", record: enabling }, context({ records: [enabling] }));
    await click(button("Save changes"));
    expect(requests[0]!.method).toBe("POST");
  });
});

describe("ways in from the record table", () => {
  function renderTable(gslb: GslbContext) {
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
  const tableButton = (label: string) =>
    [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (b) => (b.getAttribute("aria-label") ?? b.textContent?.trim()) === label,
    )!;
  /** The dialog is loaded on first use. */
  const opened = () =>
    vi.waitFor(async () => {
      await act(() => Promise.resolve());
      expect(document.querySelector("[role=dialog]")).not.toBeNull();
    });

  it("opens from the toolbar, a row and a GSLB row", async () => {
    for (const [label, title] of [
      ["Add GSLB record", "Add GSLB record"],
      ["Convert www.example.com. to GSLB", "Convert www to GSLB"],
      ["Edit GSLB settings for api.example.com.", "GSLB settings for api"],
    ] as const) {
      renderTable(context());
      await click(tableButton(label));
      await opened();
      expect(dialog().querySelector("h2")!.textContent).toBe(title);
      await click(button("Cancel"));
    }
  });

  it("explains why it cannot be used and offers nothing without permission", async () => {
    renderTable(context({ capability: { available: false, reason: "too old" } }));
    for (const label of ["Add GSLB record", "Convert www.example.com. to GSLB"]) {
      expect(tableButton(label).getAttribute("aria-disabled")).toBe("true");
      expect(tableButton(label).title).toBe("too old");
      await click(tableButton(label));
    }
    expect(document.querySelector("[role=dialog]")).toBeNull();

    renderTable(context({ canManage: false, capability: null }));
    expect(tableButton("Add GSLB record")).toBeUndefined();
    expect(tableButton("Convert www.example.com. to GSLB")).toBeUndefined();
  });
});
