import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TEST_FAMILIES } from "./fixtures/families.js";
import { PROMPT_TERMINAL_ENTRY } from "../src/prompt-usage.js";

// The registered extension hands the opt-in image tool the same usage journal route as chat turns.
const registered: unknown[][] = [];
vi.mock("../src/image-tool.js", async (original) => ({
  ...await original<typeof import("../src/image-tool.js")>(),
  registerImageTool: (...args: unknown[]) => { registered.push(args); },
}));
vi.mock("../src/model-discovery.js", async (original) => ({
  ...await original<typeof import("../src/model-discovery.js")>(),
  startupCatalog: async () => ({ families: TEST_FAMILIES, image: true }),
}));

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "agy-index-image-"));
  vi.stubEnv("PI_AGY_TETHER_HOME", home); vi.stubEnv("PI_AGY_TETHER_IMAGE_TOOL", "1");
});
afterEach(() => { vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }); });

it("gives the image tool a recorder that journals a terminal no tool result carries", async () => {
  const { default: extension } = await import("../index.js");
  const entries: unknown[][] = [];
  const pi = {
    on() {}, registerProvider() {}, registerCommand() {}, registerEntryRenderer() {},
    appendEntry(type: string, data: unknown) { entries.push([type, data]); },
  } as unknown as ExtensionAPI;
  await extension(pi);
  expect(registered).toHaveLength(1);
  const [api, recorderFor] = registered[0] as [unknown, (modelId: string) => (o: unknown) => void];
  expect(api).toBe(pi);
  recorderFor("gemini-4-hydrogen")({
    conversationId: "c", baselineIdx: 0, phase: "retired", purpose: "prompt", unattached: true, rows: [],
    databaseReadable: true, acpTerminalUsage: { totalTokens: 18 },
    confidence: { agyVersion: "1.5.30", versionVerified: false, reason: null },
  });
  expect(entries).toContainEqual([PROMPT_TERMINAL_ENTRY, expect.objectContaining({ model: "gemini-4-hydrogen", purpose: "prompt", acpTerminalUsage: { totalTokens: 18 } })]);
});
