// @vitest-environment jsdom

/**
 * components/ui/data-table-pin.dom.test.tsx
 *
 * `pinFirst` keeps the rows it accepts above the rest under the column sort,
 * on page one, and drops back to plain sorting once nothing is pinned.
 */

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type ColumnDef } from "@tanstack/react-table";

vi.mock("next/navigation", () => ({
  usePathname: () => "/zones",
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

const { DataTable } = await import("./data-table");

interface Row {
  name: string;
  starred: boolean;
}

const columns: Array<ColumnDef<Row, unknown>> = [{ accessorKey: "name", header: "Name" }];
const isStarred = (row: Row): boolean => row.starred;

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
});

function renderTable(data: Row[]) {
  act(() =>
    root.render(
      <DataTable
        columns={columns}
        data={data}
        initialSort={[{ id: "name", desc: false }]}
        pageSize={2}
        hideSearch
        pinFirst={isStarred}
      />,
    ),
  );
}

function shownNames(): string[] {
  return [...container.querySelectorAll("table tbody tr td")].map((td) => td.textContent ?? "");
}

describe("DataTable pinFirst", () => {
  const rows: Row[] = [
    { name: "alpha", starred: false },
    { name: "bravo", starred: false },
    { name: "zulu", starred: true },
  ];

  it("leads page one with the pinned rows, the rest in sort order", () => {
    renderTable(rows);
    expect(shownNames()).toEqual(["zulu", "alpha"]);
  });

  it("sorts plainly when nothing is pinned", () => {
    renderTable(rows.map((r) => ({ ...r, starred: false })));
    expect(shownNames()).toEqual(["alpha", "bravo"]);
  });
});
