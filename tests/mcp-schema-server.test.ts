import { afterEach, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const serverPath = fileURLToPath(new URL("../src/mcp-schema-server.cjs", import.meta.url));
let dir: string | undefined;
let broker: Server | undefined;

afterEach(() => {
  broker?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe("schema-only MCP server", () => {
  it("tells Pi when it received agy's tool call", async () => {
    dir = mkdtempSync(join(tmpdir(), "schema-server-"));
    const tools = join(dir, "tools.json"), secret = join(dir, "secret"), socket = join(dir, "s.sock");
    writeFileSync(tools, JSON.stringify([{ name: "read", inputSchema: { type: "object" } }]));
    writeFileSync(secret, "s3cret");
    const forwarded = new Promise<any>((resolve) => {
      broker = createServer((conn) => {
        let buffer = "";
        conn.on("data", (chunk) => {
          buffer += chunk.toString();
          if (!buffer.includes("\n")) return;
          resolve(JSON.parse(buffer.split("\n")[0]!));
          conn.end(`${JSON.stringify({ type: "result", content: [{ type: "text", text: "ok" }] })}\n`);
        });
      }).listen(socket);
    });
    await new Promise((r) => broker!.once("listening", r));
    const child = spawn(process.execPath, [serverPath, tools, socket, "sess", secret], { stdio: ["pipe", "pipe", "ignore"] });
    const before = Date.now();
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "read", arguments: {} } })}\n`);
    const message = await forwarded;
    const after = Date.now();
    // Let the child read the broker's reply and exit on its own: killing it
    // while the reply is in flight resets the broker's connection.
    const reply = await new Promise<any>((resolve) => {
      let out = "";
      child.stdout.on("data", (chunk) => {
        out += chunk.toString();
        if (out.includes("\n")) resolve(JSON.parse(out.split("\n")[0]!));
      });
    });
    const exited = new Promise<number | null>((resolve) => child.once("exit", resolve));
    child.stdin.end();
    expect(await exited).toBe(0);
    expect(reply).toEqual({ jsonrpc: "2.0", id: 7, result: { content: [{ type: "text", text: "ok" }] } });
    expect(message.receivedAt).toBeGreaterThanOrEqual(before);
    expect(message.receivedAt).toBeLessThanOrEqual(after);
    expect(message).toMatchObject({ type: "call", session: "sess", name: "read", requestId: 7 });
  });
});
