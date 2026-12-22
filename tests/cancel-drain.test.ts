// A cancelled prompt's terminal written just before agy exits is still journaled:
// a real local child over real pipes, the production ACP reader, provider and parked settlement.
// Adapted from the independent review of the long-calls change. No real agy or Pi turn.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AcpClient } from "../src/acp-client.js";
import { CliProcess, retireAllCliProcesses, settleEndedRun } from "../src/cli-process.js";
import { ANSWER_BEFORE_MS } from "../src/long-calls.js";
import { streamViaAcp } from "../src/provider.js";

const flush = () => new Promise<void>(resolve => setImmediate(resolve));
beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] }); });
afterEach(async () => { await retireAllCliProcesses("test"); vi.restoreAllMocks(); vi.useRealTimers(); });

// Answers session/cancel with a correlated terminal, then exits normally; ignores SIGTERM until then.
const CHILD = `
  process.on("SIGTERM", () => {});
  const rl = require("node:readline").createInterface({ input: process.stdin }); let id;
  rl.on("line", s => { const frame = JSON.parse(s);
    // Proves the child is up (its SIGTERM handler installed) before the test cancels.
    if (frame.method === "session/prompt") { id = frame.id; console.log(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "usage_update", used: 18 } } })); return; }
    if (frame.method === "session/cancel") {
      require("node:fs").writeSync(1, JSON.stringify({ jsonrpc: "2.0", id, result: { stopReason: "cancelled", usage: { inputTokens: 17, outputTokens: 1, totalTokens: 18 } } }) + "\\n");
      process.exit(0);
    }
  });`;

async function fixture() {
  const model: any = { id: "fixture", provider: "pi-agy-tether", cost: { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 } };
  const tools = [{ name: "bash", inputSchema: { type: "object", properties: {} } }];
  const piSession = randomUUID(); const observations: any[] = []; let cli: any; let ready!: Promise<unknown>;
  const dir = mkdtempSync(join(tmpdir(), "agy-cancel-drain-")); mkdirSync(join(dir, "conversations"));
  vi.spyOn(CliProcess, "open").mockImplementation(async input => {
    const proc: any = spawn(process.execPath, ["-e", CHILD]);
    ready = once(proc.stdout, "data");
    let instance: any;
    const client = new AcpClient(proc, { onUpdate: u => instance.routeUpdate(u), onDiagnostic() {}, onPermissionRequest: p => instance.decidePermission(p) });
    cli = instance = new (CliProcess as any)(proc, client, input, [], undefined, dir, "same", "same",
      { sessionKey: randomUUID(), offeredModels: [], agentVersion: "1.5.30", logFile: join(dir, "no-log"), getStderr: () => "", describeKill: (s: string) => "signal " + s });
    proc.once("exit", (c: any, s: any) => instance.handleExit(c, s));
    cli.sessionId = randomUUID(); cli.ensureConfigured = async () => {}; return cli;
  });
  const messages: any[] = [{ role: "user", content: "start" }];
  const first = streamViaAcp(model, { messages, tools } as any, { sessionId: piSession, prepareMcp: async () => ({ tools, handoffSocket: "fixture" }),
    recordUsageObservation: (o: any) => observations.push(o) } as any).result();
  await flush();
  return { get cli() { return cli; }, get ready() { return ready; }, first, piSession, observations };
}

it.each(["settled while parked", "cancelled directly"])("journals the terminal agy wrote before exiting: %s", async kind => {
  const f = await fixture();
  const proc = f.cli.proc; const closed = once(proc, "close");
  await f.ready;
  const answers: any[] = [];
  expect(f.cli.decidePermission({ sessionId: f.cli.sessionId, toolCall: { name: "call_mcp_tool", toolCallId: "A", rawInput: { ServerName: "pi", ToolName: "bash", Arguments: {} } } }).outcome).toBe("allowed");
  f.cli.onHandoffCall({ name: "bash", piCallId: "A", arguments: {}, receivedAt: Date.now(), respond: (r: any) => answers.push(r) });
  expect((await f.first).stopReason).toBe("toolUse");
  vi.advanceTimersByTime(ANSWER_BEFORE_MS);
  if (kind === "settled while parked") settleEndedRun(f.piSession); else { f.cli.cancel(); void f.cli.retire(["test"]); }
  await closed; await flush();
  expect(f.observations.filter(o => o.unattached).map(o => [o.purpose, o.acpTerminalUsage?.totalTokens])).toEqual([["prompt", 18]]);
});
