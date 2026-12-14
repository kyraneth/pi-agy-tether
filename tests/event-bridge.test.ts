import { describe, expect, it } from "vitest";
import { acpUsage, createEventBridge, mapStopReason } from "../src/event-bridge.js";
import recording from "./fixtures/agy-1.5.16-usage.json";

const model = {
  id: "gemini-4-argon",
  provider: "pi-agy-tether",
  api: "pi-agy-tether",
  cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 0 },
} as any;

function fakeStream() {
  const events: any[] = [];
  return { events, push: (event: any) => events.push(event) };
}

describe("acpUsage", () => {
  it("removes the cached component from Pi's input count", () => {
    // ACP inputTokens already includes cache reads and writes.
    expect(
      acpUsage({ inputTokens: 1000, outputTokens: 50, cachedReadTokens: 800, cachedWriteTokens: 100, totalTokens: 1050 }),
    ).toMatchObject({ input: 100, output: 50, cacheRead: 800, cacheWrite: 100, totalTokens: 1050, present: true });
  });

  it.each([
    [4993, 4414, 5, 9412],
    [2139, 7358, 5, 9502],
    [4810, 3832, 108, 8750],
  ])("preserves uncached input %i when the measured agy terminal reports cache separately", (inputTokens, cachedReadTokens, outputTokens, totalTokens) => {
    expect(acpUsage({ inputTokens, cachedReadTokens, outputTokens, totalTokens })).toMatchObject({
      input: inputTokens, cacheRead: cachedReadTokens, totalTokens,
    });
  });

  it("counts thoughts as output and reports them as reasoning", () => {
    expect(acpUsage({ inputTokens: 10, outputTokens: 5, thoughtTokens: 7, totalTokens: 22 })).toMatchObject({
      output: 12,
      reasoning: 7,
    });
  });

  it("never reports negative input", () => {
    expect(acpUsage({ inputTokens: 10, outputTokens: 0, cachedReadTokens: 20, totalTokens: 10 }).input).toBe(0);
  });

  it("keeps input and output as sent when agy sends no total, and says the convention is unknown", () => {
    const usage = acpUsage({ inputTokens: 10, outputTokens: 5, cachedReadTokens: 3, thoughtTokens: 2 });
    expect(usage).toMatchObject({ input: 10, output: 5, cacheRead: 3, reasoning: 2, present: true });
    expect(usage.missing).toEqual(["cacheWrite", "totalTokens"]);
    expect(usage.notes).toEqual([expect.stringMatching(/no total.*kept as sent/)]);
    // The same counters with a total keep the verified arithmetic.
    expect(acpUsage({ inputTokens: 10, outputTokens: 5, cachedReadTokens: 3, thoughtTokens: 2, totalTokens: 18 }))
      .toMatchObject({ input: 10, output: 5, totalTokens: 18 });
    expect(acpUsage({ inputTokens: 10, outputTokens: 5, cachedReadTokens: 3, thoughtTokens: 2, totalTokens: 18 }).notes).toBeUndefined();
  });

  it("marks absent usage as not present", () => {
    expect(acpUsage(undefined).present).toBe(false);
    expect(acpUsage({}).present).toBe(false);
  });
});

describe("mapStopReason", () => {
  it("maps agy's terminals to Pi's", () => {
    expect(mapStopReason("end_turn")).toBe("stop");
    expect(mapStopReason(undefined)).toBe("stop");
    expect(mapStopReason("max_tokens")).toBe("length");
    expect(mapStopReason("max_output_tokens")).toBe("length");
    expect(mapStopReason("cancelled")).toBe("aborted");
  });
});

describe("createEventBridge", () => {
  it("streams text blocks and ignores vendor transport updates", () => {
    const stream = fakeStream();
    const bridge = createEventBridge(stream as any, model);
    bridge.handleUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hel" } });
    bridge.handleUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "lo" } });
    // Tool/plan/command updates are agy's own surface, never Pi content.
    bridge.handleUpdate({ sessionUpdate: "tool_call", title: "run command" });
    bridge.handleUpdate({ sessionUpdate: "available_commands_update", availableCommands: [] });
    bridge.finalizeBlocks();

    const output = bridge.getOutput();
    expect(output.content).toEqual([{ type: "text", text: "Hello" }]);
    expect(stream.events.map((e) => e.type)).toEqual([
      "start",
      "text_start",
      "text_delta",
      "text_delta",
      "text_end",
    ]);
  });

  it("keeps thinking and text blocks separate", () => {
    const bridge = createEventBridge(fakeStream() as any, model);
    bridge.handleUpdate({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "plan" } });
    bridge.handleUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } });
    bridge.finalizeBlocks();
    expect(bridge.getOutput().content).toEqual([
      { type: "thinking", thinking: "plan" },
      { type: "text", text: "done" },
    ]);
  });

  it("materializes a Pi tool call only from a broker handoff", () => {
    const bridge = createEventBridge(fakeStream() as any, model);
    bridge.pushToolCall({ id: "call-1", name: "read", arguments: { path: "seed.txt" } });
    const output = bridge.getOutput();
    expect(output.stopReason).toBe("toolUse");
    expect(output.content).toEqual([
      { type: "toolCall", id: "call-1", name: "read", arguments: { path: "seed.txt" } },
    ]);
  });

  it("keeps toolUse after the prompt terminal arrives", () => {
    const bridge = createEventBridge(fakeStream() as any, model);
    bridge.pushToolCall({ id: "call-1", name: "read", arguments: {} });
    // agy reports end_turn for the pause it took while Pi ran the tool.
    bridge.applyResult({ stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 2 } });
    expect(bridge.getOutput().stopReason).toBe("toolUse");
    expect(bridge.getOutput().rawStopReason).toBe("end_turn");
  });

  it("journals counters agy did not send as not reported, never as 0", () => {
    expect(acpUsage({ inputTokens: 10, outputTokens: 5 }).missing).toEqual(["cacheRead", "cacheWrite", "reasoning", "totalTokens"]);
    expect(acpUsage({ inputTokens: 10, outputTokens: 5, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 0, totalTokens: 15 }).missing)
      .toBeUndefined();
    const bridge = createEventBridge(fakeStream() as any, model);
    bridge.handleUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hi" } });
    bridge.applyResult({ stopReason: "end_turn", usage: { inputTokens: 1445, outputTokens: 6, cachedReadTokens: 0 } });
    const usage = bridge.getOutput().usage as any;
    // Sent as 0 stays 0; absent is null and flagged.
    expect(usage).toMatchObject({ availability: "reported", input: 1445, output: 6, cacheRead: 0, cacheWrite: null, reasoning: null });
    expect(usage.transport.reason).toMatch(/not reported/);
  });

  it("converts only when the total proves the convention; a missing input or output keeps the other as sent", () => {
    const full = { inputTokens: 10, outputTokens: 5, cachedReadTokens: 3, cachedWriteTokens: 0, thoughtTokens: 2, totalTokens: 18 };
    expect(acpUsage(full)).toMatchObject({ input: 10, output: 5, totalTokens: 18 });
    expect(acpUsage(full).notes).toBeUndefined();
    const { outputTokens: _o, ...noOutput } = full;
    expect(acpUsage(noOutput)).toMatchObject({ input: 10, cacheRead: 3, reasoning: 2, totalTokens: 18, missing: ["output"] });
    expect(acpUsage(noOutput).notes).toEqual([expect.stringMatching(/kept as sent/)]);
    const { inputTokens: _i, ...noInput } = full;
    expect(acpUsage(noInput)).toMatchObject({ output: 5, cacheRead: 3, reasoning: 2, totalTokens: 18, missing: ["input"] });
    // A missing operand counted as 0 can match a total by coincidence; that is not evidence.
    expect(acpUsage({ inputTokens: 16, cachedReadTokens: 3, thoughtTokens: 2, totalTokens: 18 }))
      .toMatchObject({ input: 16, missing: ["output", "cacheWrite"], notes: [expect.stringMatching(/kept as sent/)] });
    expect(acpUsage({ outputTokens: 16, cachedReadTokens: 3, thoughtTokens: 2, totalTokens: 18 }))
      .toMatchObject({ output: 16, missing: ["input", "cacheWrite"], notes: [expect.stringMatching(/kept as sent/)] });
    // Both conventions fit when nonzero cache equals thoughts, with different splits: no evidence.
    expect(acpUsage({ inputTokens: 10, outputTokens: 5, cachedReadTokens: 3, cachedWriteTokens: 0, thoughtTokens: 3, totalTokens: 18 }))
      .toMatchObject({ input: 10, output: 5, notes: [expect.stringMatching(/kept as sent/)] });
    // A zero/zero tie gives the same split either way.
    const zeros = acpUsage({ inputTokens: 10, outputTokens: 5, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 0, totalTokens: 15 });
    expect(zeros).toMatchObject({ input: 10, output: 5 });
    expect(zeros.notes).toBeUndefined();
    // A total that matches neither convention is not evidence for either.
    expect(acpUsage({ ...full, totalTokens: 99 })).toMatchObject({ input: 10, output: 5, notes: [expect.stringMatching(/kept as sent/)] });
  });

  it("leaves the price unavailable when agy reported no priced counter", () => {
    for (const usage of [{ totalTokens: 88 }, { thoughtTokens: 2 }]) {
      const bridge = createEventBridge(fakeStream() as any, model);
      bridge.handleUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hi" } });
      bridge.applyResult({ stopReason: "end_turn", usage });
      expect((bridge.getOutput().usage as any).cost.total, JSON.stringify(usage)).toBeNull();
    }
  });

  it("labels a price computed with unreported counters as a partial estimate", () => {
    const priced = (usage: object) => {
      const bridge = createEventBridge(fakeStream() as any, model);
      bridge.handleUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hi" } });
      bridge.applyResult({ stopReason: "end_turn", usage });
      return bridge.getOutput().usage as any;
    };
    expect(priced({ inputTokens: 1445, outputTokens: 6, totalTokens: 1451 }).transport.reason).toMatch(/price is a partial estimate/);
    expect(priced({ inputTokens: 1445, outputTokens: 6, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 0, totalTokens: 1451 }).transport.reason ?? "")
      .not.toMatch(/partial estimate/);
  });

  it("applies usage and stop reason to the assistant message", () => {
    const bridge = createEventBridge(fakeStream() as any, model);
    bridge.handleUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hi" } });
    bridge.applyResult({
      stopReason: "max_tokens",
      usage: { inputTokens: 1445, outputTokens: 6, thoughtTokens: 4, totalTokens: 1455 },
    });
    const output = bridge.getOutput();
    expect(output.stopReason).toBe("length");
    expect(output.usage).toMatchObject({ input: 1445, output: 10, reasoning: 4, totalTokens: 1455 });
    expect(output.usage.cost.total).toBeCloseTo((1445 * 2 + 10 * 10) / 1e6, 10);
  });

  it("records per-step totalTokens from usage_update on toolUse turns and keeps the last step context on end_turn", () => {
    const stream = fakeStream();
    const bridge = createEventBridge(stream as any, model);
    bridge.handleUpdate({ sessionUpdate: "usage_update", used: 0, size: 1_048_576 });
    expect(bridge.started()).toBe(false);
    bridge.handleUpdate({ sessionUpdate: "usage_update", used: 31_803, size: 1_048_576 });
    // An initial/zero update never clobbers a positive step count.
    bridge.handleUpdate({ sessionUpdate: "usage_update", used: 0, size: 1_048_576 });
    bridge.pushToolCall({ id: "call-1", name: "read", arguments: { path: "seed.txt" } });
    expect(bridge.getOutput().usage).toMatchObject({
      availability: "unavailable", input: null, output: null, cacheRead: null, cacheWrite: null,
      totalTokens: 31_803, cost: { basis: "unavailable", total: null },
    });
  });

  it("does not turn a recorded 1.5.16 occupancy frame into free spend", () => {
    const bridge = createEventBridge(fakeStream() as any, model);
    bridge.handleUpdate(recording.frames[0].params!.update);
    bridge.pushToolCall({ id: "first", name: "read", arguments: {} });
    expect(bridge.getOutput().usage).toMatchObject({
      input: null, output: null, totalTokens: recording.frames[0].params!.update.used,
      availability: "unavailable", cost: { total: null },
    });
  });

  const terminal = {
    stopReason: "end_turn",
    usage: {
      inputTokens: 7061,
      outputTokens: 247,
      cachedReadTokens: 87891,
      cachedWriteTokens: 0,
      thoughtTokens: 134,
      totalTokens: 95199,
    },
  };

  it("prices cumulative agy usage once without billing thoughts twice", () => {
    const bridge = createEventBridge(fakeStream() as any, model);
    bridge.handleUpdate({ sessionUpdate: "usage_update", used: 31_882, size: 1_048_576 });
    bridge.applyResult(terminal);
    const usage = bridge.getOutput().usage;
    expect(usage).toMatchObject({
      input: 7061,
      output: 247,
      cacheRead: 87891,
      cacheWrite: 0,
      reasoning: 134,
      totalTokens: 31_882,
    });
    expect(usage.cost.total).toBeCloseTo((7061 * 2 + 247 * 10 + 87891 * 0.1) / 1e6, 14);
    expect(usage.cost).toMatchObject({ basis: "list-price-estimate", totalFromProvider: false });
  });

  it("does not invent a price for unlisted models", () => {
    const bridge = createEventBridge(fakeStream() as any, {
      ...model,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    });
    bridge.applyResult(terminal);
    expect(bridge.getOutput().usage.totalTokens).toBe(95_199);
    expect(bridge.getOutput().usage.cost).toMatchObject({ basis: "unavailable", total: null });
  });
});
