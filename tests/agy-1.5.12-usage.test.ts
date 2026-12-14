import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { createEventBridge } from "../src/event-bridge.js";
import { PromptUsage } from "../src/prompt-usage.js";
import recording from "./fixtures/agy-1.5.12-usage.json";
import { pbInference, pbTool } from "./fixtures/usage-witness.js";

const sessionId = "54321000-0000-4000-a000-000000000001";
const cases = recording.cases;
const model = { id: "gemini-4-hydrogen", provider: "pi-agy-tether", cost: {} } as any;
const counters = {
  input: "inputTokens", output: "outputTokens", cacheWrite: "cachedWriteTokens",
  cacheRead: "cachedReadTokens", reasoning: "thoughtTokens", totalTokens: "totalTokens",
} as const;

function replay(version: string, c: typeof cases["1"], handoffs: number) {
  const dir = mkdtempSync(join(tmpdir(), "agy-1.5.12-usage-"));
  mkdirSync(join(dir, "conversations"));
  const db = new DatabaseSync(join(dir, "conversations", `${sessionId}.db`));
  try {
    db.exec("CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB)");
    const insert = db.prepare("INSERT INTO steps VALUES(?, ?, ?)");
    insert.run(c.baselineIndex, 15, Buffer.alloc(0)); // Old step must not contribute.
    const prompt = PromptUsage.begin(dir, sessionId, version);
    let bridge = createEventBridge({ push() {} }, model);
    const episodes: ReturnType<typeof bridge.getOutput>["usage"][] = [];
    for (const [i, step] of c.steps.entries()) {
      const execution = i + 1;
      insert.run(step.idx, 15, pbInference(step.idx, execution, step.metadataHex, sessionId));
      bridge.handleUpdate(c.updates[i]!.params.update);
      if (i < handoffs) {
        const toolCallId = `recorded_${i}`;
        const toolName = "mcp_pi_read";
        insert.run(step.idx + 1, 132, pbTool(step.idx + 1, execution, toolCallId, toolName, sessionId));
        bridge.applyUsage(prompt.handoff(bridge.contextTokens(), { toolCallId, toolName }));
        bridge.pushToolCall({ id: String(i), name: "read", arguments: {} });
        episodes.push(bridge.getOutput().usage);
        bridge = createEventBridge({ push() {} }, model);
      }
    }
    const terminal = c.terminal.result;
    bridge.applyResult(terminal, prompt.terminal(terminal.usage, bridge.contextTokens()));
    episodes.push(bridge.getOutput().usage);
    return episodes;
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

it.each(["zero", "1", "2", "3"] as const)("reports every episode and reconciles the recorded 1.5.12 terminal (%s)", label => {
  const c = cases[label];
  const episodes = replay("1.5.12", c, label === "zero" ? 0 : Number(label));
  expect(episodes).toHaveLength(c.steps.length);
  for (const [i, usage] of episodes.entries()) {
    expect(usage).toMatchObject({ availability: "reported", ...c.steps[i]!.counts });
    expect(usage.totalTokens).toBe(c.updates[i]!.params.update.used);
  }
  for (const [key, acp] of Object.entries(counters)) {
    const sum = episodes.reduce((n, usage) => n + (usage as unknown as Record<string, number>)[key]!, 0);
    expect(sum).toBe(c.terminal.result.usage[acp]);
  }
});

it("reports all spend but keeps latest occupancy for a recorded native-search prompt without Pi handoffs", () => {
  const c = cases.search;
  const [usage] = replay("1.5.12", c, 0);
  expect(usage).toMatchObject({ availability: "reported", totalTokens: c.updates.at(-1)!.params.update.used });
  for (const [key, acp] of Object.entries(counters)) {
    if (key !== "totalTokens") expect(usage).toHaveProperty(key, c.terminal.result.usage[acp]);
  }
});

it.each(["1.5.11", "1.5.13", "1.5.15", "1.5.17", "1.5.12-dev", ""])(
  "retains observed DB data with confidence on unverified version %j", version => {
    const episodes = replay(version, cases["1"], 1);
    expect(episodes).toHaveLength(2);
    for (const [i, usage] of episodes.entries()) expect(usage).toMatchObject({
        availability: "reported", ...cases["1"].steps[i]!.counts,
        transport: { basis: "agy-step-db", versionVerified: false, reason: expect.stringMatching(/not been verified/) },
      });
  },
);
