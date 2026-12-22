import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TEST_FAMILIES } from "./fixtures/families.js";

// The registered extension: Pi's agent_end for a session settles that session's parked agy prompt.
const settled: string[] = [];
vi.mock("../src/cli-process.js", async (original) => ({
  ...await original<typeof import("../src/cli-process.js")>(),
  runSettled: (id: string) => { settled.push(id); },
}));
vi.mock("../src/model-discovery.js", async (original) => ({
  ...await original<typeof import("../src/model-discovery.js")>(),
  startupCatalog: async () => ({ families: TEST_FAMILIES, image: true }),
}));

let home: string;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), "agy-index-run-end-")); vi.stubEnv("PI_AGY_TETHER_HOME", home); });
afterEach(() => { vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }); });

it("settles the session's parked prompt when Pi's run has settled, not at agent_end", async () => {
  const { default: extension } = await import("../index.js");
  const handlers = new Map<string, Function[]>();
  await extension({
    on(name: string, handler: Function) { handlers.set(name, [...(handlers.get(name) ?? []), handler]); },
    registerProvider() {}, registerCommand() {}, registerEntryRenderer() {}, appendEntry() {},
  } as unknown as ExtensionAPI);
  const ctx = { hasUI: false, ui: { notify: vi.fn() }, sessionManager: { getSessionId: () => "pi-session-1", getEntries: () => [] } };
  for (const end of handlers.get("agent_end") ?? []) await end({ type: "agent_end", messages: [] }, ctx);
  expect(settled).toEqual([]);
  for (const end of handlers.get("agent_settled") ?? []) await end({ type: "agent_settled", aborted: false }, ctx);
  expect(settled).toEqual(["pi-session-1"]);
});
