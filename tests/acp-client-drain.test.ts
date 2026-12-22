import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";
import { AcpClient } from "../src/acp-client.js";

const tick = () => new Promise<void>(resolve => setImmediate(resolve));
function fake() {
  const proc: any = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
  const sent: any[] = [];
  proc.stdin.on("data", (chunk: Buffer) => sent.push(...chunk.toString().trim().split("\n").map(line => JSON.parse(line))));
  const handlers = { onUpdate: vi.fn(), onDiagnostic: vi.fn(), onPermissionRequest: vi.fn(() => ({ outcome: "allowed" as const })) };
  return { proc, sent, handlers, client: new AcpClient(proc, handlers) };
}
const line = (proc: any, frame: object) => proc.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n");

it("takes a response agy wrote before exiting, while its output drains", async () => {
  const { proc, client } = fake();
  const answer = client.request("session/prompt", {});
  proc.emit("exit", 0, null);
  await tick();
  line(proc, { id: 1, result: { stopReason: "cancelled", usage: { totalTokens: 18 } } });
  proc.stdout.end();
  await expect(answer).resolves.toMatchObject({ stopReason: "cancelled", usage: { totalTokens: 18 } });
});

it("releases a waiter agy never answered once its stdout has drained, even while stderr stays open", async () => {
  const { proc, client } = fake();
  const answer = client.request("session/prompt", {});
  // A descendant holding stderr keeps Node's process "close" from firing; stdout's end is enough.
  proc.emit("exit", 1, null); proc.stdout.end();
  await expect(answer).rejects.toThrow(/exited \(1\) before answering/);
});

it("after exit takes no new work and answers no client request, but still reads what agy wrote", async () => {
  const { proc, sent, handlers, client } = fake();
  const answer = client.request("session/prompt", {});
  await tick();
  proc.emit("exit", 0, null);
  await expect(client.request("session/new", {})).rejects.toThrow(/closed/);
  client.notify("session/cancel", {});
  line(proc, { method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk" } } });
  line(proc, { id: "p", method: "session/request_permission", params: {} });
  line(proc, { id: 1, result: { stopReason: "end_turn" } });
  proc.stdout.end();
  await expect(answer).resolves.toMatchObject({ stopReason: "end_turn" });
  expect(handlers.onUpdate).toHaveBeenCalledTimes(1);
  expect(handlers.onPermissionRequest).not.toHaveBeenCalled();
  expect(sent.map(frame => frame.method ?? "answer")).toEqual(["session/prompt"]);
});

it("when closing, takes only answers to requests already sent", async () => {
  const { proc, sent, handlers, client } = fake();
  const answer = client.request("session/prompt", {});
  await tick();
  client.close("retired");
  await expect(client.request("session/new", {})).rejects.toThrow(/closed/);
  line(proc, { method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk" } } });
  line(proc, { id: "p", method: "session/request_permission", params: {} });
  line(proc, { id: 1, result: { stopReason: "cancelled" } });
  await tick();
  expect(handlers.onUpdate).not.toHaveBeenCalled();
  expect(handlers.onPermissionRequest).not.toHaveBeenCalled();
  expect(sent.map(frame => frame.method ?? "answer")).toEqual(["session/prompt"]);
  await expect(answer).resolves.toMatchObject({ stopReason: "cancelled" });
  const late = client.request("x", {}).catch(error => error.message);
  proc.emit("exit", 0, null); proc.stdout.end();
  expect(await late).toMatch(/closed/);
});
