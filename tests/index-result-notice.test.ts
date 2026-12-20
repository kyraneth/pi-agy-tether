import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { RESULT_NOTICE_ENTRY, type ResultLossNotice } from "../src/degradations.js";
import { TEST_FAMILIES } from "./fixtures/families.js";

// The registered extension, with the transport replaced: this checks only that
// the notices the provider raises reach Pi's journal through pi.appendEntry.
const captured: { options?: any } = {};
vi.mock("../src/provider.js", async (original) => ({
  ...await original<typeof import("../src/provider.js")>(),
  streamViaAcp: vi.fn((_model: unknown, _context: unknown, options: unknown) => { captured.options = options; return {}; }),
}));
vi.mock("../src/model-discovery.js", async (original) => ({
  ...await original<typeof import("../src/model-discovery.js")>(),
  startupCatalog: async () => ({ families: TEST_FAMILIES, image: true }),
}));

let home: string;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), "agy-index-notice-")); vi.stubEnv("PI_AGY_TETHER_HOME", home); });
afterEach(() => { vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }); });

it("journals a provider's result notice in the Pi session through pi.appendEntry", async () => {
  const { default: extension } = await import("../index.js");
  const starts: Function[] = [];
  let provider: any;
  const appendEntry = vi.fn();
  await extension({
    on(name: string, handler: Function) { if (name === "session_start") starts.push(handler); },
    registerProvider(_id: string, config: unknown) { provider = config; },
    registerCommand() {}, registerEntryRenderer() {}, appendEntry,
  } as unknown as ExtensionAPI);
  const ctx = { hasUI: false, ui: { notify: vi.fn() }, sessionManager: { getSessionId: () => "pi-session-1", getEntries: () => [] } };
  for (const start of starts) await start({}, ctx);
  provider.streamSimple({ id: "gemini-4-neon", provider: "pi-agy-tether" }, { messages: [] }, {});
  const notice: ResultLossNotice = { surface: "screen", tool: "read", message: "m",
    image: { bytes: 10_241, mimeType: "image/png", agyVersion: "1.5.30", delivery: "withheld", limitBytes: 10_240, limitMeasuredOn: "1.5.30", limitVerified: true } };
  captured.options.recordResultNotice(notice);
  expect(appendEntry).toHaveBeenCalledWith(RESULT_NOTICE_ENTRY, { ...notice, sessionId: "pi-session-1" });
});
