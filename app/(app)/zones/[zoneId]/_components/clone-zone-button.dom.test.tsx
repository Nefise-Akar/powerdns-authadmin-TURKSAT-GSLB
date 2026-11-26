// @vitest-environment jsdom

/**
 * Cloning a zone with GSLB names says what those names got.
 */

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));

const toast = vi.fn();
vi.mock("@/components/ui/dialog", () => ({
  useDialog: () => ({ toast, prompt: () => Promise.resolve("copy.example") }),
}));

const { CloneZoneButton } = await import("./clone-zone-button");

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  toast.mockClear();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it("shows the GSLB note beside the success message", async () => {
  vi.stubGlobal("fetch", () =>
    Promise.resolve(
      new Response(JSON.stringify({ nextUrl: "/zones/copy", gslbNote: "GSLB was not copied." }), {
        status: 201,
      }),
    ),
  );
  act(() => root.render(<CloneZoneButton sourceName="example.com." serverSlug="main" />));
  await act(async () => {
    container.querySelector("button")!.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(toast).toHaveBeenCalledWith({ kind: "info", description: "GSLB was not copied." });
});
