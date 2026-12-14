import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { resultLossNotices } from "../src/degradations.js";
import { createEventBridge } from "../src/event-bridge.js";
import { PromptUsage } from "../src/prompt-usage.js";
import { assertWithinTurnLimit, measureTurn, turnInputLimitFor } from "../src/turn-budget.js";
import recording from "./fixtures/agy-1.5.24.json";
import { pbInference, pbTool } from "./fixtures/usage-witness.js";

const sessionId = "54321000-0000-4000-a000-000000000024";
const counters = ["input", "output", "cacheRead", "cacheWrite", "reasoning", "totalTokens"] as const;
const acpCounters = ["inputTokens", "outputTokens", "cachedReadTokens", "cachedWriteTokens", "thoughtTokens", "totalTokens"] as const;
const newBridge = () => createEventBridge({ push() {} }, { id: "gemini-4-hydrogen", provider: "pi-agy-tether", cost: {} } as any);
type Capture = typeof recording.cases[keyof typeof recording.cases];

// Encode the field-9 projection from the measured SQLite wire scalars; omit
// zero values (protobuf defaults). The witness ID/name and origins are recorded.
function usageHex([input, output, cacheRead, cacheWrite, reasoning]: number[]) {
  const fields: number[] = [];
  for (const [k, n] of [[2, input], [3, output], [4, cacheWrite], [5, cacheRead], [9, reasoning]]) {
    if (!n) continue;
    fields.push(k! << 3);
    let v = n;
    while (v >= 128) {
      fields.push((v % 128) | 128);
      v = Math.floor(v / 128);
    }
    fields.push(v);
  }
  return Buffer.from([0x4a, fields.length, ...fields]).toString("hex");
}

function replay(c: Capture, version: string) {
  const dir = mkdtempSync(join(tmpdir(), "agy-1.5.24-witness-"));
  mkdirSync(join(dir, "conversations"));
  const db = new DatabaseSync(join(dir, "conversations", `${sessionId}.db`));
  try {
    db.exec("CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB)");
    const insert = db.prepare("INSERT INTO steps VALUES(?, ?, ?)");
    insert.run(c.baselineIndex, 15, Buffer.alloc(0));
    const prompt = PromptUsage.begin(dir, sessionId, version);
    const pending = [...c.inferences];
    const flush = (through: number) => {
      while (pending[0] && pending[0].idx <= through) {
        const step = pending.shift()!;
        insert.run(step.idx, 15, pbInference(step.sourceIdx, step.execution, usageHex(step.counts), sessionId));
      }
    };
    let bridge = newBridge();
    const episodes = c.witnesses.map(w => {
      flush(w.toolIndex);
      insert.run(w.toolIndex, 132, pbTool(w.sourceIdx, w.execution, w.toolCallId, w.toolName, sessionId));
      if (w.used != null) bridge.handleUpdate({ sessionUpdate: "usage_update", used: w.used });
      bridge.applyUsage(prompt.handoff(bridge.contextTokens(), w));
      const usage = bridge.getOutput().usage;
      bridge = newBridge();
      return usage;
    });
    flush(c.inferences.at(-1)!.idx);
    for (const used of c.witnesses.length ? c.used.slice(-1) : c.used) {
      bridge.handleUpdate({ sessionUpdate: "usage_update", used });
    }
    bridge.applyResult({ stopReason: "end_turn", usage: c.terminal }, prompt.terminal(c.terminal, bridge.contextTokens()));
    return [...episodes, bridge.getOutput().usage];
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("recorded production Antigravity CLI 1.5.24", () => {
  it.each(Object.entries(recording.cases))("replays exact spend and witnesses for %s", (label, c) => {
    const episodes = replay(c, recording.version);
    for (const usage of episodes) expect(usage).toHaveProperty("availability", "reported");
    const expected = c.expectedEpisodes.map(e => [...e]);
    if (label === "search") {
      // With no Pi handoff, Pi keeps cumulative components but uses the latest
      // occupancy for totalTokens. The recorded ACP total is cumulative spend.
      expect(c.used.reduce((a, b) => a + b, 0)).toBe(c.terminal.totalTokens);
      expected[0]![5] = c.used.at(-1)!;
    }
    expect(episodes.map(u => counters.map(k => u[k]))).toEqual(expected);
    if (label !== "search") {
      expect(counters.map(k => episodes.reduce((sum, u) => sum + u[k]!, 0)))
        .toEqual(acpCounters.map(k => c.terminal[k]));
    }
  });

  it.each(["1.5.25", "1.5.24-dev"])("retains exact witness counters while flagging unmeasured version %s", version => {
    const episodes = replay(recording.cases.parallel3, version);
    expect(episodes.map(u => counters.map(k => u[k]))).toEqual(recording.cases.parallel3.expectedEpisodes);
    for (const usage of episodes)
      expect(usage).toMatchObject({ availability: "reported", transport: { versionVerified: false } });
  });

  it.each(recording.clip)("matches the recorded MCP clip decision at $rawBytes raw bytes", c => {
    const notices = [...resultLossNotices(recording.version, "read", { content: [{ type: "text", text: "x".repeat(c.rawBytes) }] })];
    expect(notices).toEqual(c.marker ? [{
      surface: "screen",
      message: `agy clipped read from ${c.rawBytes.toLocaleString("en-US")} to a 10,240-byte limit; Pi kept the full result.`,
    }] : []);
  });

  it("keeps unmeasured builds on the log-only clip path", () => {
    expect([...resultLossNotices("1.5.25", "read", { content: [{ type: "text", text: "x".repeat(10_241) }] })])
      .toEqual([{ surface: "log", message: "agy cannot verify intact delivery of read (unmeasured agy version); Pi kept the full result." }]);
  });

  it.each(recording.turn)("matches the recorded assembled $target-byte input boundary", c => {
    const blocks = [{ type: "text" as const, text: "x".repeat(c.textBytes) }];
    const assembly = { appDataDirPath: "/scratch" };
    expect(measureTurn(blocks, assembly)).toEqual({ textBytes: c.textBytes, framingBytes: c.framingBytes, totalBytes: c.target });
    expect(turnInputLimitFor(recording.version)).toEqual({ bytes: c.retainedBytes, observedVersion: recording.version });
    const run = () => assertWithinTurnLimit(blocks, assembly, recording.version);
    if (c.truncatedBytes) expect(run).toThrow(/observed in agy 1\.5\.24/);
    else expect(run).not.toThrow();
  });
});
