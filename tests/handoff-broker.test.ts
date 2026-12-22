import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { connect } from "node:net";
import {
  brokerSocketPath,
  registerHandoffTarget,
  startHandoffBroker,
  stopHandoffBroker,
  unregisterHandoffTarget,
} from "../src/handoff-broker.js";

async function invoke(payload: Record<string, unknown>): Promise<any> {
  const socketPath = brokerSocketPath()!;
  const secret = readFileSync(`${socketPath.replace(/handoff\.sock$/, "handoff.secret")}`, "utf8").trim();
  return await new Promise((resolve, reject) => {
    const socket = connect(socketPath, () => {
      socket.write(`${JSON.stringify({ ...payload, secret })}\n`);
    });
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString();
      const line = buffer.split("\n")[0];
      if (!line || !buffer.includes("\n")) return;
      socket.end();
      resolve(JSON.parse(line));
    });
    socket.on("error", reject);
  });
}

describe("handoff broker", () => {
  beforeEach(async () => {
    await stopHandoffBroker();
    await startHandoffBroker();
  });

  afterAll(async () => {
    await stopHandoffBroker();
  });

  it("creates a private socket and secret", () => {
    expect(brokerSocketPath()).toMatch(/handoff\.sock$/);
  });

  it("answers a tool call with the result Pi produced", async () => {
    registerHandoffTarget("sess-1", {
      onHandoffCall: (invocation) => {
        expect(invocation.name).toBe("read");
        expect(invocation.arguments).toEqual({ path: "seed.txt" });
        invocation.respond({ content: [{ type: "text", text: "seed=42" }] });
      },
    }, ["read"]);
    const result = await invoke({ type: "call", session: "sess-1", name: "read", arguments: { path: "seed.txt" } });
    expect(result).toEqual({ type: "result", content: [{ type: "text", text: "seed=42" }] });
  });

  it("starts agy's per-call clock when the MCP server received the call, never later than now", async () => {
    const seen: number[] = [];
    registerHandoffTarget("sess-1", {
      onHandoffCall: (invocation) => {
        seen.push(invocation.receivedAt);
        invocation.respond({ content: [{ type: "text", text: "ok" }] });
      },
    }, ["read"]);
    const received = Date.now() - 5_000;
    await invoke({ type: "call", session: "sess-1", name: "read", arguments: {}, receivedAt: received });
    const before = Date.now();
    await invoke({ type: "call", session: "sess-1", name: "read", arguments: {}, receivedAt: before + 60_000 });
    await invoke({ type: "call", session: "sess-1", name: "read", arguments: {} });
    expect(seen[0]).toBe(received);
    expect(seen[1]).toBeGreaterThanOrEqual(before);
    expect(seen[1]).toBeLessThanOrEqual(Date.now());
    expect(seen[2]).toBeGreaterThanOrEqual(before);
  });

  it("refuses an invocation for a session Pi is not attached to", async () => {
    unregisterHandoffTarget("sess-1");
    const result = await invoke({ type: "call", session: "sess-9", name: "read", arguments: {} });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/not attached/);
  });

  it("refuses an undeclared name on the correct authenticated session", async () => {
    let invoked = false;
    registerHandoffTarget("scope", {
      onHandoffCall: (invocation) => {
        invoked = true;
        invocation.respond({ content: [{ type: "text", text: "unexpected" }] });
      },
    }, ["read"]);
    const result = await invoke({ type: "call", session: "scope", name: "foreign", arguments: {} });
    expect(invoked).toBe(false);
    expect(result.isError).toBe(true);
  });

  it("survives a client that closes with its answer unread", async () => {
    // On a Unix socket, closing with unread data resets the peer: the
    // broker's side of this connection sees ECONNRESET.
    let answer: ((result: { content: { type: "text"; text: string }[] }) => void) | undefined;
    const called = new Promise<void>((resolve) => registerHandoffTarget("sess-1", {
      onHandoffCall: (invocation) => {
        if (invocation.arguments.hold) { answer = invocation.respond; resolve(); }
        else invocation.respond({ content: [{ type: "text", text: "still-serving" }] });
      },
    }, ["read"]));
    const socketPath = brokerSocketPath()!;
    const secret = readFileSync(`${socketPath.replace(/handoff\.sock$/, "handoff.secret")}`, "utf8").trim();
    const client = connect(socketPath, () => {
      client.pause();
      client.write(`${JSON.stringify({ type: "call", session: "sess-1", name: "read", arguments: { hold: true }, secret })}\n`);
    });
    const call = () => invoke({ type: "call", session: "sess-1", name: "read", arguments: {} });
    await called;
    answer!({ content: [{ type: "text", text: "never read" }] });
    // A round trip after the answer, so it is written before the client closes unread.
    expect(await call()).toEqual({ type: "result", content: [{ type: "text", text: "still-serving" }] });
    const closed = new Promise((resolve) => client.once("close", resolve));
    client.destroy();
    await closed;
    expect(await call()).toEqual({ type: "result", content: [{ type: "text", text: "still-serving" }] });
    expect(await call()).toEqual({ type: "result", content: [{ type: "text", text: "still-serving" }] });
  });

  it("refuses a call without the secret", async () => {
    const socketPath = brokerSocketPath()!;
    const result = await new Promise<any>((resolve, reject) => {
      const socket = connect(socketPath, () => {
        socket.write(`${JSON.stringify({ type: "call", session: "sess-1", name: "read", arguments: {}, secret: "wrong" })}\n`);
      });
      let buffer = "";
      socket.on("data", (chunk) => {
        buffer += chunk.toString();
        if (!buffer.includes("\n")) return;
        socket.end();
        resolve(JSON.parse(buffer.split("\n")[0]));
      });
      socket.on("error", reject);
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/Unauthorized/);
  });
});
