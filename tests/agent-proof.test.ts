import { ANSWER_BEFORE_MS } from "../src/long-calls.js";
import { TEST_FAMILIES } from "./fixtures/families.js";
import { EventEmitter, getEventListeners } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { proofKey, recipePath } from "../src/agent-recipe.js";
import { CliProcess, retireAllCliProcesses, takeParkedCliProcess } from "../src/cli-process.js";
import { familyRow, setAgyCatalog } from "../src/cli-catalog.js";
import { agentProofPath, appDataDir } from "../src/data-dir.js";
import { encode } from "jpeg-js";
import { generateImage, imageArtifactRoot, registerImageTool } from "../src/image-tool.js";
import { historyHash } from "../src/pi-context.js";
import { streamViaAcp } from "../src/provider.js";
import { startHandoffBroker, stopHandoffBroker } from "../src/handoff-broker.js";
import { spawnAgy } from "../src/process-manager.js";
import { connect } from "node:net";
import { PAGE_BYTES, PAGE_TOOL, widestNoteBytes } from "../src/result-pages.js";
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {DatabaseSync} from 'node:sqlite';
import {pbInference,pbTool} from './fixtures/usage-witness.js';
import {PromptUsage} from '../src/prompt-usage.js';
import { cliStatus } from "../src/cli-status.js";
import { watchAgyMemory } from "../src/agy-memory.js";
import type { PromptBlock } from "../src/pi-context.js";
import { isRetryableAssistantError } from "@earendil-works/pi-ai/compat";
import { assertTetherPrompt } from "pi-tether-core/description";
import { guardResultImages, RESULT_FRAMING_FACT, TOOL_CATALOG_FACT } from "../src/degradations.js";
import capacity from "./fixtures/agy-capacity-notices.json";
import quota from "./fixtures/agy-quota-notice.json";

vi.mock("../src/agy-memory.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/agy-memory.js")>(),
  watchAgyMemory: vi.fn(),
}));
vi.mock("../src/process-manager.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/process-manager.js")>(),
  spawnAgy: vi.fn(),
}));

const hydrogen = "gemini-4-hydrogen";
const sonnet = "claude-sonnet-5-5";
const oss = "gpt-oss-120b-medium";
const markerPrompt = [{ type: "text", text: "Reply with the tether session marker only." }];
const preface = "You are an assistant running inside Pi.\n  Read these docs verbatim.  ";
const realPrompt: PromptBlock[] = [{ type: "text", text: "USER:" }, { type: "text", text: "Hello" }];
const fallbackLine = 'Agent "pi-local-explicit" not found, falling back to default\n';
let cwd: string;
let version: string;
let outcome: "ok" | "mismatch" | "fallback-on-open" | "fallback-on-prompt";
let prompts: PromptBlock[][];
let sessionNewParams: object[];
let recipe: string;
let live: CliProcess[];
let onStage: (() => void) | undefined;
let blockRealPrompt: boolean;
let stageFault: "refusal" | "cancelled" | "rpc" | undefined;
type PromptReply = (update: (update: object) => void, end: (result?: object) => void) => void;
let promptReply: PromptReply | undefined;
/** Send a frame from the fake agy, e.g. a permission request as agy 1.5.30 makes before a Pi tool call. */
let agyFrame: ((message: object) => void) | undefined;
let hiddenReply: ((kind: "marker" | "staged", normalText: string) => PromptReply | undefined) | undefined;
let permissions: object[];
let cancels: number;
let killOnPrompt: boolean;
let imageExit = false;
let imageUsage: { inputTokens: number; outputTokens: number; totalTokens: number } | undefined;
let imageFault: "missing" | "bad_jpeg" | "foreign_path" | "rewritten_prompt" | "auth_or_consent" | "quota" | "refusal" | "ambiguous" | undefined;
let imageArgsSeen: any[];
let searchQueries: boolean;
const tinyJpeg = encode({ data: Buffer.alloc(2 * 3 * 4), width: 2, height: 3 }).data;

const FAKE_SESSION = "0fa4e5e5-0000-4000-8000-00000000fa4e";
function fakeAgy(input: Parameters<typeof spawnAgy>[0]): ReturnType<typeof spawnAgy> {
  const loadedRecipe = readFileSync(recipePath(input.cwd, input.agentName), "utf8");
  recipe = loadedRecipe;
  const proc = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    exitCode: null, killed: false,
    kill() { proc.killed = true; proc.emit("exit", 0); proc.stdout.end(); proc.emit("close", 0); return true; },
  });
  let model = hydrogen;
  const configOptions = () => [
    { id: "model", currentValue: model, options: [hydrogen, sonnet, oss].map(value => ({ value, name: value })) },
    ...(model === oss ? [] : [{ id: "thought_level", currentValue: "high", options: [{ value: "high" }] }]),
  ];
  const frame = (message: object) => proc.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  agyFrame = frame;
  proc.stdin.on("data", (data) => {
    const { method, id, params, result } = JSON.parse(data.toString());
    if (id === "permission") { permissions.push(result); return; }
    if (method === "initialize") frame({ id, result: { agentInfo: { version } } });
    else if (method === "session/new") {
      sessionNewParams.push(params);
      if (outcome === "fallback-on-open") writeFileSync(input.logFile, fallbackLine);
      frame({ id, result: { sessionId: FAKE_SESSION, configOptions: configOptions() } });
    } else if (method === "session/prompt") {
      prompts.push(params.prompt);
      const isMarker = params.prompt.some((b: PromptBlock) => b.type === "text" && b.text === markerPrompt[0].text);
      if (!isMarker && killOnPrompt) {
        queueMicrotask(() => { proc.emit("exit", null, "SIGKILL"); proc.stdout.end(); proc.emit("close", null, "SIGKILL"); });
        return;
      }
      if (!isMarker && searchQueries) {
        const update = (update: object) => frame({ method: "session/update", params: { sessionId: FAKE_SESSION, update } });
        for (const id of ["search-1", "search-2"]) {
          update({sessionUpdate: "tool_call", name: "search_web", toolCallId: id, status: "in_progress", rawInput: {query: "official release", domain: "example.com"}});
          if (blockRealPrompt) return;
          update({sessionUpdate: "tool_call_update", toolCallId: id, status: "completed", rawOutput: "not for Pi"});
        }
      }
      const staged = params.prompt.some((b: PromptBlock) => b.type === "text" && b.text.includes("More context follows before the final request"));
      const reply = isMarker
        ? hiddenReply?.("marker", loadedRecipe.match(/Tether session marker: (\w+)/)![1]!)
        : staged ? hiddenReply?.("staged", "STAGED ACK") : promptReply;
      if (reply) {
        reply(
          update => frame({ method: "session/update", params: { sessionId: FAKE_SESSION, update } }),
          (result = { stopReason: "end_turn" }) => frame({ id, result }),
        );
        return;
      }
      if (!isMarker && blockRealPrompt) return;
      if (!isMarker && outcome === "fallback-on-prompt") writeFileSync(input.logFile, fallbackLine);
      const imagePrompt = params.prompt.find((b: PromptBlock) => b.type === "text" && b.text.startsWith("Call generate_image with these arguments: "))?.text;
      if (imagePrompt) {
        // agy exits on its own while the tether is still verifying the image file.
        if (imageExit) setImmediate(() => proc.emit("exit", 0, null));
        const args = JSON.parse(imagePrompt.slice("Call generate_image with these arguments: ".length));
        imageArgsSeen.push({ args, references: args.ImagePaths?.map((path: string) => readFileSync(path)) });
        const update = (update: object) => frame({ method: "session/update", params: { sessionId: FAKE_SESSION, update } });
        if (imageFault === "ambiguous") { frame({ id, error: { message: "connection lost" } }); return; }
        if (imageFault === "auth_or_consent" || imageFault === "quota" || imageFault === "refusal") {
          const text = {auth_or_consent: "Please sign in first", quota: "Image quota exceeded", refusal: "Image blocked by safety policy"}[imageFault];
          update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
        } else {
          if (imageFault === "foreign_path") args.ImagePaths = ["/private/reference.jpg"];
          if (imageFault === "rewritten_prompt") args.Prompt = `${args.Prompt}, but in red`;
          update({ sessionUpdate: "tool_call", toolCallId: "image-1", name: "generate_image", rawInput: args, status: "in_progress" });
          const brain = join(appDataDir(), "brain", FAKE_SESSION);
          mkdirSync(brain, { recursive: true });
          if (imageFault !== "missing") writeFileSync(join(brain, `${args.ImageName}_123.jpg`), imageFault === "bad_jpeg" ? Buffer.from([0xff, 0xd8, 0xff, 0xd9]) : tinyJpeg);
          update({ sessionUpdate: "tool_call_update", toolCallId: "image-1", name: "generate_image", rawInput: args, status: "completed" });
        }
        frame({ id, result: { stopReason: "end_turn", ...(imageUsage ? { usage: imageUsage } : {}) } });
        return;
      }
      if (staged) {
        frame({ id: "permission", method: "session/request_permission", params: { sessionId: FAKE_SESSION, toolCall: { title: "MCP Tool" } } });
        onStage?.();
        if (stageFault === "rpc") { frame({ id, error: { message: "stage rejected" } }); return; }
      }
      const text = isMarker && outcome !== "mismatch"
        ? loadedRecipe.match(/Tether session marker: (\w+)/)?.[1]
        : staged ? (stageFault === "refusal" ? "RESOURCE_EXHAUSTED (429)" : "STAGED ACK") : "OK";
      frame({ method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
      frame({ method: "session/update", params: { update: { sessionUpdate: "usage_update", used: staged ? 500 : 1000 } } });
      if (!staged || stageFault !== "refusal") frame({ id, result: { stopReason: staged && stageFault === "cancelled" ? "cancelled" : "end_turn" } });
    } else if (method === "session/set_config_option") {
      if (params.configId === "model") model = params.value;
      frame({ id, result: { configOptions: configOptions() } });
    } else if (method === "session/cancel") cancels++;
    else throw new Error(`Unexpected fake ACP method ${method}`);
  });
  return proc as unknown as ReturnType<typeof spawnAgy>;
}

async function open(modelId = hydrogen, extra: Partial<Parameters<typeof CliProcess.open>[0]> = {}) {
  const cli = await CliProcess.open({
    modelId, thinkingLevel: modelId === oss ? undefined : "high",
    systemPrompt: "You are an assistant running inside Pi.\nKeep this.\n<docs>\n  Read these docs verbatim.  \n</docs>",
    tools: [], signature: "fake", handoffSocket: "", ...extra,
  });
  live.push(cli);
  return cli;
}

function send(cli: CliProcess) {
  return new Promise<void>((resolve, reject) => {
    cli.attach({ onUpdate() {}, onHandoffCall() {}, onClose() {}, onPromptResult: () => resolve(), onFatal: (m) => reject(new Error(m)) });
    cli.sendPrompt(realPrompt);
  });
}

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "pat-proof-"));
  version = "1.5.12";
  outcome = "ok";
  prompts = [];
  sessionNewParams = [];
  live = [];
  onStage = undefined;
  blockRealPrompt = false;
  stageFault = undefined;
  promptReply = undefined;
  hiddenReply = undefined;
  permissions = [];
  cancels = 0;
  killOnPrompt = false;
  imageFault = undefined;
  imageArgsSeen = [];
  searchQueries = false;
  vi.mocked(spawnAgy).mockClear().mockImplementation(fakeAgy);
  vi.mocked(watchAgyMemory).mockClear().mockReturnValue({
    describeKill: signal => `agy was killed (signal ${signal}; last observed RSS unavailable)`,
  });
  setAgyCatalog([...TEST_FAMILIES, familyRow({ id: oss, name: oss, effortLevels: [] })]);
});

afterEach(async () => {
  await retireAllCliProcesses("test_finished");
  await Promise.all(live.map((cli) => cli.retire()));
  await stopHandoffBroker();
  vi.unstubAllEnvs();
  setAgyCatalog(TEST_FAMILIES);
  rmSync(cwd, { recursive: true, force: true });
});

it("removes its abort listener from Pi's signal when the episode ends", async () => {
  const controller = new AbortController();
  const output = await streamViaAcp({ id: hydrogen, provider: "pi-agy-tether" } as any,
    { messages: [{ role: "user", content: "Say OK." }] } as any, { cwd, signal: controller.signal }).result();
  expect(output.stopReason).toBe("stop");
  expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
});

it("opens a custom-agent session using only documented ACP parameters", async () => {
  await open();
  expect(sessionNewParams).toEqual([{ cwd: expect.any(String), mcpServers: [] }]);
});

describe("native image tool over ACP", () => {
  it("records the agy conversation behind each image call in Pi's journal, ids only", async () => {
    let tool: any;
    const entries: [string, unknown][] = [];
    registerImageTool({ registerTool: (t: any) => { tool = t; }, appendEntry: (type: string, data: unknown) => entries.push([type, data]) } as any);
    const ctx = { model: { provider: "pi-agy-tether", id: hydrogen }, sessionManager: { getSessionId: () => "pi-image" } };
    const result = await tool.execute("call", { prompt: "A white image", aspectRatio: "1:1" }, undefined, undefined, ctx);
    expect(result.isError).not.toBe(true);
    // The model gets the verified image itself, not only its description.
    expect(result.content.map((block: any) => block.type)).toEqual(["text", "image"]);
    expect(result.content[1]).toEqual({ type: "image", data: tinyJpeg.toString("base64"), mimeType: "image/jpeg" });
    expect(entries).toEqual([["pi-agy-tether:conversation",
      { piSessionId: "pi-image", conversationId: FAKE_SESSION, agyVersion: expect.any(String), timestamp: expect.any(String) }]]);
  });

  it("copies a verified JPEG with the image block and edits only staged reference bytes", async () => {
    const created = await generateImage({ prompt: "A white image", aspectRatio: "1:1" }, "pi-1", hydrogen);
    expect(created.info).toMatchObject({ mimeType: "image/jpeg", model: hydrogen, imageModel: null, width: 2, height: 3, size: tinyJpeg.length });
    expect(Buffer.from(created.image.data, "base64")).toEqual(tinyJpeg);
    expect(recipe).toContain("\ntools: [generate_image]\n");
    const edited = await generateImage({ prompt: "Change the colors", inputImages: [created.info.path] }, "pi-1", hydrogen);
    expect(edited.info.path).not.toBe(created.info.path);
    expect(readFileSync(created.info.path)).toEqual(tinyJpeg);
    expect(imageArgsSeen[1].references).toEqual([tinyJpeg]);
    expect(imageArgsSeen[1].args.ImagePaths[0]).not.toBe(created.info.path);
    expect(imageArgsSeen[0].args.AspectRatio).toBe("1:1");
    expect(prompts.filter(prompt => prompt[0]?.type === "text" && prompt[0].text === markerPrompt[0].text)).toHaveLength(1);
  });

  it("rejects cross-session paths and in-root symlinks before spawning agy", async () => {
    const root = await imageArtifactRoot("pi-1");
    const other = join(await imageArtifactRoot("pi-2"), "other.jpg");
    writeFileSync(other, tinyJpeg);
    const link = join(root, "linked.jpg");
    symlinkSync(other, link);
    for (const input of [other, link])
      await expect(generateImage({ prompt: "Edit", inputImages: [input] }, "pi-1", hydrogen)).rejects.toMatchObject({ code: "invalid_input" });
    expect(spawnAgy).not.toHaveBeenCalled();
  });

  it("does not create a session artifact directory through a redirected parent", async () => {
    const elsewhere = mkdtempSync(join(cwd, "elsewhere-"));
    symlinkSync(elsewhere, join(process.env.PI_AGY_TETHER_HOME!, "artifacts"), "dir");
    await expect(generateImage({ prompt: "Generate" }, "pi-1", hydrogen)).rejects.toMatchObject({ code: "invalid_input" });
    expect(readdirSync(elsewhere)).toEqual([]);
    expect(spawnAgy).not.toHaveBeenCalled();
  });

  it.each([
    ["missing", "no_image"], ["bad_jpeg", "no_image"], ["foreign_path", "ambiguous"], ["rewritten_prompt", "ambiguous"],
    ["auth_or_consent", "auth_or_consent"], ["quota", "quota"], ["refusal", "refusal"], ["ambiguous", "ambiguous"],
  ] as const)("does not retry %s, reports %s", async (fault, code) => {
    imageFault = fault;
    await expect(generateImage({ prompt: "Generate" }, "pi-1", hydrogen)).rejects.toMatchObject({ code });
    expect(imageArgsSeen).toHaveLength(1);
    expect(readdirSync(await imageArtifactRoot("pi-1"))).toEqual([]);
  });
});

describe("opt-in native search over ACP", () => {
  const question = { messages: [{ role: "user", content: "Find the official release." }] };
  it("declares search_web and reports each search ID once, never as a Pi tool call", async () => {
    vi.stubEnv("PI_AGY_TETHER_NATIVE_SEARCH", "1");
    searchQueries = true;
    const recordNativeSearch = vi.fn();
    const announceNativeSearch = vi.fn();
    const output = await streamViaAcp({ id: hydrogen, provider: "pi-agy-tether" } as any, question, {
      cwd, search: { announce: announceNativeSearch, record: recordNativeSearch },
      prepareMcp: async () => ({ tools: [{ name: "read", description: "Read", inputSchema: {} }], handoffSocket: await startHandoffBroker() }),
    }).result();
    expect(recipe).toContain("\ntools: [search_web]\n");
    expect(recipe).toContain("'read': { eager: true }");
    expect(recipe).not.toMatch(/read_url_content|generate_image/);
    expect(announceNativeSearch).toHaveBeenCalledOnce();
    expect(recordNativeSearch.mock.calls.map(([entry]) => [entry.id, entry.query])).toEqual([
      ["search-1", "official release"], ["search-2", "official release"],
    ]);
    expect(JSON.stringify(output.content)).not.toMatch(/not for Pi|official release|toolCall/);
  });

  it("refuses native search in strict mode before the vendor is spawned", async () => {
    vi.stubEnv("PI_AGY_TETHER_NATIVE_SEARCH", "1");
    vi.stubEnv("PI_AGY_TETHER_STRICT", "1");
    const output = await streamViaAcp({ id: hydrogen, provider: "pi-agy-tether" } as any, question, { cwd }).result();
    expect(output.stopReason).toBe("error");
    expect(output.errorMessage).toMatch(/strict.*native search/i);
    expect(spawnAgy).not.toHaveBeenCalled();
  });

  it("sends ACP cancel and stops the process when Pi aborts inside native search", async () => {
    vi.stubEnv("PI_AGY_TETHER_NATIVE_SEARCH", "1");
    searchQueries = true; blockRealPrompt = true;
    const controller = new AbortController();
    const output = await streamViaAcp({ id: hydrogen, provider: "pi-agy-tether" } as any, question, {
      cwd, signal: controller.signal, search: { announce() {}, record() { queueMicrotask(() => controller.abort()); } },
    }).result();
    expect(output.stopReason).toBe("aborted");
    expect(cancels).toBe(1);
    const child = vi.mocked(spawnAgy).mock.results[0]?.value;
    expect(child.killed).toBe(true);
  });
});

describe("recorded agy capacity notices over ACP", () => {
  const model = { id: hydrogen, provider: "pi-agy-tether" } as any;
  const user = { role: "user", content: "Check the fixture." };
  const textChunk = (text: string) => ({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
  const chunks = (text: string) => (update: (update: object) => void) => {
    // The journal coalesces updates. Replay it split across arbitrary ACP frames.
    for (const character of text) update(textChunk(character));
  };
  const answer = (text: string, result?: object): NonNullable<typeof promptReply> => (update, end) => {
    chunks(text)(update);
    end(result);
  };
  const run = (messages: any[] = [user], notify = vi.fn()) => streamViaAcp(model, { messages }, {
    cwd, reasoning: "high", sessionId: "capacity", notify,
  });

  it.each(["reply", "marker", "staged"] as const)("reports the recorded quota exhaustion as a non-retryable Pi error (%s)", async phase => {
    version = "1.5.24";
    const reply = answer(quota.text, { stopReason: quota.rawStopReason });
    if (phase === "reply") promptReply = reply;
    else hiddenReply = kind => kind === phase ? reply : undefined;
    const stream = run(phase === "staged" ? history : [user]);
    const events = [];
    for await (const event of stream) events.push(event.type);
    expect(events).toEqual(["error"]);
    const result = await stream.result();
    expect(result).toMatchObject({
      stopReason: "error", rawStopReason: quota.rawStopReason, content: [],
      errorMessage: `agy [quota-exhausted]: ${quota.text.trim().slice(2)}`,
      diagnostics: [{ type: "quota-exhausted", details: { resetIn: quota.resetIn, retryable: false } }],
      usage: { input: null, output: null, totalTokens: 0, availability: "unavailable" },
    });
    expect(isRetryableAssistantError(result)).toBe(false);
    expect(prompts).toHaveLength(phase === "marker" ? 1 : 2);
    expect(takeParkedCliProcess("capacity")).toBeUndefined();
    expect(readFileSync(join(process.env.PI_AGY_TETHER_HOME!, "transport.log"), "utf8")).toContain(quota.text.trim());
  });

  it.each([
    ["503 then quota", capacity.recovered + quota.text],
    ["quota then 503", quota.text + capacity.recovered],
    ["quota then quota", quota.text + quota.binaryFrames[0]],
    ["quota then 404", quota.text + capacity.final.slice(capacity.final.lastIndexOf("\n⚠ NOT_FOUND"))],
  ])("fails without retry on a notice-only sequence: %s", async (_label, payload) => {
    version = "1.5.24";
    promptReply = answer(payload);
    const result = await run().result();
    expect(result).toMatchObject({ stopReason: "error", content: [], errorMessage: /\[quota-exhausted\]/,
      diagnostics: [{ type: "quota-exhausted", details: { resetIn: quota.resetIn } }],
    });
    expect(isRetryableAssistantError(result)).toBe(false);
    expect(cliStatus().lastRetirement).toEqual(["agy_quota_exhausted"]);
  });

  it.each(quota.binaryFrames)("recognizes the exact agy 1.5.24 binary frame %j", async text => {
    version = "1.5.24";
    promptReply = answer(text);
    const result = await run().result();
    expect(result).toMatchObject({ stopReason: "error", content: [], errorMessage: `agy [quota-exhausted]: ${text.trim().slice(2)}`,
      diagnostics: [{ type: "quota-exhausted", details: { retryable: false } }],
    });
    expect(isRetryableAssistantError(result)).toBe(false);
  });

  it.each(["500ms", "2d3h4m5s"])("keeps the complete reset duration %s", async resetIn => {
    version = "1.5.24";
    promptReply = answer(quota.text.replace(quota.resetIn, resetIn));
    const result = await run().result();
    expect(result).toMatchObject({ stopReason: "error", diagnostics: [{ type: "quota-exhausted", details: { resetIn } }] });
    expect(isRetryableAssistantError(result)).toBe(false);
  });

  it.each(["quota", "answer", "witnessed quote"] as const)("uses terminal-episode generation after a warm tool handoff: %s", async scenario => {
    version = "1.5.24";
    const text = scenario === "answer" ? quota.text + "This is the tool output, quoted verbatim above." : quota.text;
    let answerTool!: () => void;
    promptReply = (update, end) => {
      answerTool = () => answer(text, { stopReason: "end_turn", usage: { inputTokens: 500, outputTokens: 25, totalTokens: 525 } })(update, end);
    };
    const send = CliProcess.prototype.sendPrompt;
    const respond = vi.fn(() => queueMicrotask(answerTool));
    const spy = vi.spyOn(CliProcess.prototype, "sendPrompt").mockImplementation(function (this: CliProcess, blocks) {
      send.call(this, blocks);
      this.onHandoffCall({ name: "read", piCallId: "fixture-quota", arguments: {}, receivedAt: Date.now(), respond });
    });
    // The attribution owner has its own SQLite/ACP witness tests. Inject its
    // verified terminal counts here only to check the provider uses them.
    const verified = scenario === "witnessed quote" ? vi.spyOn(CliProcess.prototype, "terminalUsage").mockReturnValue({
      input: 100, output: 5, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 105, present: true,
    }) : undefined;
    try {
      const call = await run().result();
      expect(call.stopReason).toBe("toolUse");
      const result = await run([user, call, { role: "toolResult", toolName: "read", toolCallId: "fixture-quota", content: [{ type: "text", text: quota.text }] }]).result();
      expect(respond).toHaveBeenCalledExactlyOnceWith({ content: [{ type: "text", text: quota.text }] });
      expect(prompts).toHaveLength(2); // no new vendor request after the tool
      if (scenario === "quota") {
        expect(result).toMatchObject({ stopReason: "error", content: [], diagnostics: [{ type: "quota-exhausted" }],
          usage: { availability: "unavailable", totalTokens: 0 } });
        expect(isRetryableAssistantError(result)).toBe(false);
      } else {
        expect(result).toMatchObject({ stopReason: "stop", content: [{ type: "text", text }] });
      }
    } finally { spy.mockRestore(); verified?.mockRestore(); }
  });

  it("does not require a measured build or reset time for the exact quota warning", async () => {
    version = "2.0.0";
    promptReply = answer(quota.text.replace(` Resets in ${quota.resetIn}.`, ""));
    expect(await run().result()).toMatchObject({ stopReason: "error", diagnostics: [{
      type: "quota-exhausted", details: { retryable: false },
    }] });
  });

  it.each([
    ["embedded quote", "Here is how agy reports quota exhaustion:" + quota.text, undefined],
    ["leading quote", quota.text + "This is how agy reports quota exhaustion.", undefined],
    ["generated verbatim quote", quota.text, { inputTokens: 10, outputTokens: 25, totalTokens: 35 }],
    ["verbatim quote with separately reported thoughts", quota.text, { inputTokens: 10, outputTokens: 0, thoughtTokens: 8, totalTokens: 10 }],
    ["leading consecutive quotes", quota.text + capacity.recovered + "Those are examples.", undefined],
    ["leading quote then an incomplete frame", quota.text + "\n⚠ API error (attempt", undefined],
  ] as const)("preserves reply text verbatim for a %s", async (_label, text, usage) => {
    version = "1.5.24";
    promptReply = answer(text, { stopReason: "end_turn", usage });
    expect(await run().result()).toMatchObject({ stopReason: "stop", content: [{ type: "text", text }] });
  });

  it.each([
    ["input only", { inputTokens: 123 }, { input: 123, output: null, totalTokens: null }],
    ["output only", { outputTokens: 7 }, { input: null, output: 7, totalTokens: null }],
    ["total only", { totalTokens: 88 }, { input: null, output: null, totalTokens: 88 }],
    ["explicit zeros", { inputTokens: 0, outputTokens: 0, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 0, totalTokens: 0 },
      { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 0 }],
    ["no output, with cache and thoughts", { inputTokens: 10, cachedReadTokens: 3, cachedWriteTokens: 0, thoughtTokens: 2, totalTokens: 18 },
      { input: 10, output: null, cacheRead: 3, cacheWrite: 0, reasoning: 2, totalTokens: 18 }],
    ["no input, with cache and thoughts", { outputTokens: 5, cachedReadTokens: 3, cachedWriteTokens: 0, thoughtTokens: 2, totalTokens: 18 },
      { input: null, output: 5, cacheRead: 3, cacheWrite: 0, reasoning: 2, totalTokens: 18 }],
  ] as const)("keeps each counter agy reported on a partial terminal (%s), and an explicit 0 as 0", async (_label, usage, expected) => {
    version = "1.5.30";
    promptReply = answer("partial", { stopReason: "end_turn", usage });
    const result = await run().result();
    expect(result.stopReason).toBe("stop");
    const { totalTokens, ...counters } = expected as Record<string, number | null>;
    expect(result.usage).toMatchObject({ availability: "reported", ...counters, transport: { totalTokens, basis: "agy-acp-terminal" } });
    for (const key of ["input", "output", "cacheRead", "cacheWrite", "reasoning"] as const)
      if (!(key in expected)) expect((result.usage as any)[key], key).toBeNull();
  });

  it("answers the turn and logs the conversation as unmapped when Pi's journal cannot record it", async () => {
    const result = await streamViaAcp(model, { messages: [user] }, {
      cwd, sessionId: "journal-failure",
      recordConversation: () => { throw Object.assign(new Error("EISDIR: illegal operation on a directory, open '/private/path'"), { code: "EISDIR" }); },
    }).result();
    expect(result.stopReason).toBe("stop");
    const log = readFileSync(join(process.env.PI_AGY_TETHER_HOME!, "transport.log"), "utf8");
    expect(log).toMatch(/did not record which agy conversation serves this Pi session \(error code EISDIR\); it stays in the tether home as unmapped/);
    expect(log).not.toContain("/private/path");
  });

  it("keeps a terminal without a total as sent, flags it, and labels a partial price", async () => {
    version = "1.5.30";
    promptReply = answer("as sent", { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 5 } });
    const result = await run().result();
    expect(result.usage).toMatchObject({ input: 10, output: 5, cacheRead: null, transport: { totalTokens: null } });
    expect((result.usage as any).transport.reason).toMatch(/cacheRead, cacheWrite, reasoning, totalTokens not reported by agy; agy sent no total/);
  });

  it("keeps recovered retries out of streamed text and logs each occurrence without notifying", async () => {
    version = "1.5.24";
    const notify = vi.fn();
    const usage = { inputTokens: 100, outputTokens: 2, totalTokens: 102 };
    promptReply = answer(capacity.recovered.repeat(2) + "\nGround truth", { stopReason: "end_turn", usage });
    const stream = run([user], notify);
    const deltas = [];
    for await (const event of stream) if (event.type === "text_delta") deltas.push(event.delta);
    expect(deltas.join("")).toBe("\nGround truth");
    expect(await stream.result()).toMatchObject({ stopReason: "stop", content: [{ type: "text", text: "\nGround truth" }], usage: { input: 100, output: 2 } });
    expect(notify).not.toHaveBeenCalled();
    const log = readFileSync(join(process.env.PI_AGY_TETHER_HOME!, "transport.log"), "utf8");
    expect(log.split("No capacity available for model gemini-4-neon-high on the server")).toHaveLength(3);
  });

  it("turns the recorded 404 terminal into a plain error and retires the ACP session", async () => {
    version = "1.5.24";
    const first = await run().result();
    promptReply = answer(capacity.final);
    const failure = await run([user, first, { role: "user", content: "Spot the 404." }]).result();
    expect(failure).toMatchObject({ stopReason: "error", rawStopReason: "end_turn", content: [], errorMessage: /NOT_FOUND \(code 404\): Requested entity was not found\./, usage: { input: null, output: null, totalTokens: 0 } });
    expect(isRetryableAssistantError(failure)).toBe(false);
    expect(cliStatus().lastRetirement).toEqual(["agy_not_found"]);
    expect(takeParkedCliProcess("capacity")).toBeUndefined();
    promptReply = undefined;
    const recovered = await run([user, first, { role: "user", content: "Spot the 404." }, failure, { role: "user", content: "Continue." }]).result();
    expect(recovered.stopReason).toBe("stop");
    expect(spawnAgy).toHaveBeenCalledTimes(2);
    expect(prompts.at(-1)?.map(block => block.type === "text" && block.text)).toEqual(expect.arrayContaining(["Check the fixture.", "OK", "Continue."]));
    expect(JSON.stringify(prompts.at(-1))).not.toContain("NOT_FOUND");
  });

  it.each(["1.5.12", "1.5.23", "1.5.24"])("on %s lets Pi retry a notice-only 503 before tools, even with earlier tools in history", async build => {
    version = build;
    promptReply = answer(capacity.recovered, { stopReason: "end_turn", usage: { inputTokens: 100, outputTokens: 2, totalTokens: 102 } });
    const failure = await run([{ ...user }, { role: "toolResult", toolName: "read", toolCallId: "earlier", content: "retained" }, user]).result();
    expect(failure).toMatchObject({ stopReason: "error", content: [], errorMessage: /UNAVAILABLE \(code 503\): No capacity available/,
      usage: { input: 100, output: 2, totalTokens: 102, transport: { basis: "agy-acp-terminal" } } });
    expect(isRetryableAssistantError(failure)).toBe(true);
    expect(prompts).toHaveLength(2); // marker + one request, never a tether retry
  });

  it.each([true, false])("never lets Pi retry a 503 after a tool may have run (warm=%s)", async (warm) => {
    version = "1.5.24";
    let answerTool!: () => void;
    promptReply = (update, end) => { answerTool = () => answer(capacity.recovered)(update, end); };
    const send = CliProcess.prototype.sendPrompt;
    const respond = vi.fn(() => queueMicrotask(answerTool));
    const spy = vi.spyOn(CliProcess.prototype, "sendPrompt").mockImplementation(function (this: CliProcess, blocks) {
      send.call(this, blocks);
      this.onHandoffCall({ name: "read", piCallId: "fixture", arguments: {}, receivedAt: Date.now(), respond });
    });
    try {
      const call = await run().result();
      expect(call.stopReason).toBe("toolUse");
      if (!warm) {
        await takeParkedCliProcess("capacity")?.retire(["disconnected fixture"]);
        respond.mockClear();
        promptReply = answer(capacity.recovered);
        spy.mockRestore();
      }
      const result = await run([user, call, { role: "toolResult", toolName: "read", toolCallId: "fixture", content: "ground truth" }]).result();
      expect(result).toMatchObject({ stopReason: "error", content: [], usage: { input: null } });
      expect(result.errorMessage).toMatch(/^agy's turn failed while Pi ran its tools; agy's message is kept out of this field/);
      expect(result.errorMessage).not.toMatch(/UNAVAILABLE|503/);
      expect(isRetryableAssistantError(result)).toBe(false);
      expect(respond).toHaveBeenCalledTimes(warm ? 1 : 0);
    } finally { spy.mockRestore(); }
  });

  it.each([
    ["1.5.24", capacity.recovered.replace("code 503", "code 502")],
    ["1.5.24", capacity.recovered.trim()],
    ["1.5.24", "This is a quote:" + capacity.recovered],
    ["1.5.24", "\n⚠ API error (attempt"],
    ["2.0.0", capacity.recovered],
  ])("leaves unrecognized text intact on %s: %j", async (build, text) => {
    version = build;
    promptReply = answer(text);
    expect(await run().result()).toMatchObject({ stopReason: "stop", content: [{ type: "text", text }] });
  });

  const history = [{ role: "user", content: "a".repeat(100000) }, { role: "user", content: "b".repeat(100000) }];
  const afterTool = [user, { role: "assistant", provider: "pi-agy-tether", content: [{ type: "toolCall", name: "read", id: "cold", arguments: {} }] },
    { role: "toolResult", toolName: "read", toolCallId: "cold", content: "retained" }];

  it.each(["marker", "staged"] as const)("keeps a recovered 503 out of the %s acknowledgement", async phase => {
    version = "1.5.24";
    hiddenReply = (kind, normal) => kind === phase ? answer(capacity.recovered + normal) : undefined;
    expect(await run(phase === "staged" ? history : [user]).result()).toMatchObject({ stopReason: "stop", content: [{ type: "text", text: "OK" }] });
    expect(readFileSync(join(process.env.PI_AGY_TETHER_HOME!, "transport.log"), "utf8")).toContain("⚠ API error (attempt 1)");
  });

  it.each([
    ["marker", capacity.recovered, 1, true],
    ["marker", capacity.final, 1, false],
    ["staged", capacity.recovered, 2, true],
    ["staged", capacity.final, 2, false],
  ] as const)("refuses to proceed after a notice-only %s prompt (%j)", async (phase, text, count, retryable) => {
    version = "1.5.24";
    hiddenReply = kind => kind === phase ? answer(text) : undefined;
    const result = await run(phase === "staged" ? history : [user]).result();
    expect(result).toMatchObject({ stopReason: "error", rawStopReason: "end_turn", content: [], usage: { input: null, output: null },
      errorMessage: retryable ? /UNAVAILABLE \(code 503\)/ : /NOT_FOUND \(code 404\)/ });
    expect(isRetryableAssistantError(result)).toBe(retryable);
    expect(prompts).toHaveLength(count);
    expect(takeParkedCliProcess("capacity")).toBeUndefined();
    if (phase === "staged") expect(cliStatus().lastRetirement).toEqual([retryable ? "agy_unavailable" : "agy_not_found"]);
  });

  it.each(["marker", "staged"] as const)("does not retry after a tool when a cold %s prompt returns 503", async phase => {
    version = "1.5.24";
    hiddenReply = kind => kind === phase ? answer(capacity.recovered) : undefined;
    const result = await run(phase === "staged" ? [...history, ...afterTool] : afterTool).result();
    expect(result).toMatchObject({ stopReason: "error", content: [] });
    expect(result.errorMessage).toMatch(/^agy's turn failed while Pi ran its tools; agy's message is kept out of this field/);
    expect(result.errorMessage).not.toMatch(/UNAVAILABLE|503/);
    expect(isRetryableAssistantError(result)).toBe(false);
    expect(prompts).toHaveLength(phase === "staged" ? 2 : 1);
  });

  it("does not reinterpret a structural cancellation as a capacity failure", async () => {
    version = "1.5.24";
    promptReply = answer(capacity.recovered, { stopReason: "cancelled" });
    expect(await run().result()).toMatchObject({ stopReason: "aborted", content: [] });
  });
});

describe("versioned agent proof over ACP", () => {
  it("leaves an existing workspace recipe byte-for-byte untouched", async () => {
    const path = join(cwd, ".agents", "agents", "pi-local-explicit", "agent.md");
    mkdirSync(join(path, ".."), { recursive: true });
    const bytes = Buffer.from("Existing recipe — leave exactly as is.\n");
    writeFileSync(path, bytes, { mode: 0o640 });
    const before = statSync(path);
    const cli = await open();
    await send(cli);
    await cli.retire();
    expect(readFileSync(path)).toEqual(bytes);
    const after = statSync(path);
    expect([after.ino, after.mode, after.mtimeMs]).toEqual([before.ino, before.mode, before.mtimeMs]);
  });
  it("isolates interleaved recipes and never creates workspace agent directories", async () => {
    const handoffSocket = await startHandoffBroker();
    const [first, second] = await Promise.all([
      open(hydrogen, { handoffSocket, systemPrompt: "first", tools: [{ name: "one", description: "one", inputSchema: {} }] }),
      open(hydrogen, { handoffSocket, systemPrompt: "second", tools: [{ name: "two", description: "two", inputSchema: {} }] }),
    ]);
    const [one, two] = vi.mocked(spawnAgy).mock.calls.map(([input]) => recipePath(input.cwd, input.agentName));
    expect(one).not.toBe(two);
    expect(readFileSync(one, "utf8")).toContain("\nfirst\n");
    expect(readFileSync(one, "utf8")).toContain("'one': { eager: true }");
    expect(readFileSync(two, "utf8")).toContain("\nsecond\n");
    expect(readFileSync(two, "utf8")).toContain("'two': { eager: true }");
    await second.retire();
    expect(existsSync(two)).toBe(false);
    expect(existsSync(one)).toBe(true);
    await first.retire();
    expect(existsSync(one)).toBe(false);
    expect(existsSync(join(cwd, ".agents"))).toBe(false);
  });

  it("does not follow workspace symlinks even on spawn and handshake failure", async () => {
    const outside = join(cwd, "outside-workspace");
    const sentinel = join(outside, "agents", "pi-local-explicit", "agent.md");
    mkdirSync(join(sentinel, ".."), { recursive: true });
    writeFileSync(sentinel, "untouched");
    symlinkSync(outside, join(cwd, ".agents"), "dir");
    vi.mocked(spawnAgy).mockImplementationOnce(() => { throw new Error("spawn failed"); });
    await expect(open()).rejects.toThrow("spawn failed");
    outcome = "fallback-on-open";
    await expect(open()).rejects.toThrow(/falling back/);
    expect(readFileSync(sentinel, "utf8")).toBe("untouched");
    for (const [input] of vi.mocked(spawnAgy).mock.calls)
      expect(existsSync(recipePath(input.cwd, input.agentName))).toBe(false);
  });

  it("records the conversation agy created even when a later open check fails", async () => {
    outcome = "fallback-on-open";
    const owned: string[] = [];
    await expect(open(hydrogen, { onConversation: id => owned.push(id) })).rejects.toThrow(/falling back/);
    expect(owned).toEqual([FAKE_SESSION]);
  });

  it("skips proof after a pass and verifies a different binary version", async () => {
    await (await open()).retire();
    expect(prompts).toEqual([markerPrompt]);
    await (await open()).retire();
    expect(prompts).toEqual([markerPrompt]);
    version = "1.5.13";
    await open();
    expect(prompts).toEqual([markerPrompt, markerPrompt]);
  });

  it("does not reuse a pass proved with the old home-recipe format", async () => {
    // Format 5 recipes lived in the agy home; workspace discovery needs its own proof.
    const { createHash } = await import("node:crypto");
    const format5 = createHash("sha256").update(JSON.stringify([version, 5, hydrogen])).digest("hex");
    mkdirSync(join(agentProofPath(format5), ".."), { recursive: true });
    writeFileSync(agentProofPath(format5), "");
    expect(proofKey(version, hydrogen)).not.toBe(format5);
    await (await open()).retire();
    expect(prompts).toEqual([markerPrompt]);
  });

  it("never uses a passing Hydrogen proof to open Sonnet", async () => {
    await (await open()).retire();
    const hydrogenKey = proofKey(version, hydrogen)!;
    const sonnetKey = proofKey(version, sonnet)!;
    expect.soft(hydrogenKey).not.toBe(sonnetKey);
    outcome = "mismatch";
    await expect(open(sonnet)).rejects.toThrow(/did not echo/);
    expect(prompts).toEqual([markerPrompt, markerPrompt]);
    expect(existsSync(agentProofPath(sonnetKey))).toBe(false);
    expect(existsSync(agentProofPath(hydrogenKey))).toBe(true);
  });

  it("always verifies with the flag, and a failed forced proof invalidates the pass", async () => {
    await (await open()).retire();
    vi.stubEnv("PI_AGY_TETHER_VERIFY", "always");
    await (await open()).retire();
    expect(prompts).toEqual([markerPrompt, markerPrompt]);
    outcome = "mismatch";
    await expect(open()).rejects.toThrow(/did not echo/);
    vi.unstubAllEnvs();
    outcome = "ok";
    await open();
    expect(prompts).toEqual([markerPrompt, markerPrompt, markerPrompt, markerPrompt]);
  });

  it.each(["fallback-on-open", "fallback-on-prompt"] as const)("invalidates a cached pass on %s", async (when) => {
    await (await open()).retire();
    outcome = when;
    if (when === "fallback-on-open") {
      await expect(open()).rejects.toThrow(/falling back to default/);
      expect(prompts).toEqual([markerPrompt]);
    } else {
      const cli = await open();
      await expect(send(cli)).rejects.toThrow(/falling back to default/);
      await cli.retire();
      expect(prompts.at(-1)).not.toEqual(markerPrompt);
    }
    outcome = "ok";
    await open();
    expect(prompts.at(-1)).toEqual(markerPrompt);
  });

  it("opens and runs when the proof cache is read-only with no saved proof", async () => {
    const roHome = mkdtempSync(join(tmpdir(), "pat-ro-home-"));
    // agy needs its own home writable (it saves and renews its login there);
    // the tether's optional caches beside it may be read-only.
    mkdirSync(join(roHome, "agy-home"), { mode: 0o700 });
    chmodSync(roHome, 0o500);
    vi.stubEnv("PI_AGY_TETHER_HOME", roHome);
    try {
      const cli = await open();
      expect(prompts).toEqual([markerPrompt]);
      await send(cli);
      await cli.retire();
      expect(readdirSync(roHome)).toEqual(["agy-home"]);
    } finally {
      chmodSync(roHome, 0o700);
      rmSync(roHome, { recursive: true, force: true });
    }
  });

  it("skips the marker when a read-only proof cache already holds the proof", async () => {
    const roHome = mkdtempSync(join(tmpdir(), "pat-ro-home-"));
    const key = proofKey(version, hydrogen);
    expect(key).toBeDefined();
    writeFileSync(join(roHome, `agent-proof-${key}`), "");
    mkdirSync(join(roHome, "agy-home"), { mode: 0o700 });
    chmodSync(roHome, 0o500);
    vi.stubEnv("PI_AGY_TETHER_HOME", roHome);
    try {
      await (await open()).retire();
      expect(prompts).toEqual([]);
    } finally {
      chmodSync(roHome, 0o700);
      rmSync(roHome, { recursive: true, force: true });
    }
  });

  it("names the agy home when it cannot be created, without falling back", async () => {
    const roHome = mkdtempSync(join(tmpdir(), "pat-ro-home-"));
    chmodSync(roHome, 0o500);
    vi.stubEnv("PI_AGY_TETHER_HOME", roHome);
    try {
      await expect(open()).rejects.toThrow(/agy home .*agy-home.*must be writable.*PI_AGY_TETHER_HOME/s);
      expect(spawnAgy).not.toHaveBeenCalled();
    } finally {
      chmodSync(roHome, 0o700);
      rmSync(roHome, { recursive: true, force: true });
    }
  });

  it("refuses at the ACP boundary without sending any prompt or consuming the preface", async () => {
    await (await open()).retire();
    const cli = await open();
    prompts = [];
    expect(() => cli.sendPrompt([{ type: "text", text: "x".repeat(200000) }])).toThrow(/192000/);
    expect(prompts).toEqual([]);
    await send(cli);
    expect(prompts[0]).toEqual([{ type: "text", text: preface }, ...realPrompt]);
  });

  const model = { id: "gemini-4-hydrogen", provider: "pi-agy-tether", cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } } as any;
  const image = { type: "image" as const, data: "iVBORw0KGgo=", mimeType: "image/png" };

  it("refuses an outgoing GPT-OSS image block without a session/prompt frame", async () => {
    const cli = await open(oss);
    prompts = [];
    expect(() => cli.sendPrompt([image])).toThrow(/gpt-oss-120b-medium.*text-only/);
    expect(prompts).toEqual([]);
  });

  it("refuses image-bearing history on a cold GPT-OSS turn before opening ACP", async () => {
    const output = await streamViaAcp({ ...model, id: oss }, {
      messages: [
        { role: "user", content: [image], timestamp: 0 },
        { role: "user", content: "What is 2+2?", timestamp: 1 },
      ],
    }, { cwd }).result();
    expect(output.errorMessage).toMatch(/gpt-oss-120b-medium.*text-only/);
    expect(spawnAgy).not.toHaveBeenCalled();
    expect(prompts).toEqual([]);
  });

  it("retires a blocked GPT-OSS tool call without delivering its image result", async () => {
    blockRealPrompt = true;
    const respond = vi.fn();
    const original = CliProcess.prototype.sendPrompt;
    const send = vi.spyOn(CliProcess.prototype, "sendPrompt").mockImplementation(function (this: CliProcess, blocks) {
      original.call(this, blocks);
      this.onHandoffCall({ name: "capture", piCallId: "fake-call", arguments: {}, receivedAt: Date.now(), respond });
    });
    try {
      const run = (messages: any[]) => streamViaAcp({ ...model, id: oss }, { messages }, { cwd, sessionId: "oss" }).result();
      const user = { role: "user", content: "Use the capture tool", timestamp: 0 };
      const assistant = await run([user]);
      expect(assistant.stopReason).toBe("toolUse");
      const result = await run([user, assistant, {
        role: "toolResult", toolCallId: "fake-call", toolName: "capture",
        content: [image], timestamp: 1, isError: false,
      }]);
      expect(result.stopReason).toBe("error");
      expect(result.errorMessage).toMatch(/gpt-oss-120b-medium.*text-only/);
      expect(respond).toHaveBeenCalledExactlyOnceWith({
        content: [{ type: "text", text: "Pi tether retired the session before answering this tool call" }],
        isError: true,
      });
      expect(prompts).toHaveLength(2); // Marker and original user turn only.
      expect(takeParkedCliProcess("oss")).toBeUndefined();
    } finally {
      send.mockRestore();
    }
  });

  it.each([false, true])("handles the system role workaround with strict=%s", async (strict) => {
    vi.stubEnv("PI_AGY_TETHER_STRICT", strict ? "1" : "0");
    const notify = vi.fn();
    const user = { role: "user", content: "hello" };
    const system = "You are an assistant running inside Pi.\nKeep this.\n<docs>\n  Read these docs verbatim.  \n</docs>";
    const run = (messages: any[]) => streamViaAcp(model, { messages }, {
      cwd, sessionId: `system-role-${strict}`, notify,
      onPayload: () => ({ messages, system }),
    }).result();
    const output = await run([user]);
    if (strict) {
      expect(output.errorMessage).toMatch(/cannot preserve the Pi system role.*running inside Pi.*<docs>/);
      expect(spawnAgy).not.toHaveBeenCalled();
      expect(notify).not.toHaveBeenCalled();
    } else {
      expect(output.stopReason).toBe("stop");
      expect(prompts[1]?.[0]).toEqual({ type: "text", text: preface });
      expect(recipe).toContain("Keep this.");
      expect((await run([user, output, user])).stopReason).toBe("stop");
      expect(notify).not.toHaveBeenCalled();
      expect(readFileSync(join(process.env.PI_AGY_TETHER_HOME!, "transport.log"), "utf8"))
        .toContain("agy moved Pi system lines to the first user prompt");
    }
  });

  it.each([false, true])("handles explicit generation controls with strict=%s", async (strict) => {
    vi.stubEnv("PI_AGY_TETHER_STRICT", strict ? "1" : "0");
    const notify = vi.fn();
    const user = { role: "user", content: "hello" };
    const options = {
      cwd, sessionId: `controls-${strict}`, notify,
      temperature: 0,
    };
    const output = await streamViaAcp(model, { messages: [user] }, options).result();
    if (strict) {
      expect(output.errorMessage).toMatch(/cannot honor explicit generation controls: temperature/);
      expect(spawnAgy).not.toHaveBeenCalled();
      expect(notify).not.toHaveBeenCalled();
    } else {
      expect(output.stopReason).toBe("stop");
      const next = await streamViaAcp(model, { messages: [user, output, user] }, options).result();
      expect(next.stopReason).toBe("stop");
      expect(notify.mock.calls.flat()).toEqual(["agy ignored explicit generation controls: temperature."]);
      expect(readFileSync(join(process.env.PI_AGY_TETHER_HOME!, "transport.log"), "utf8"))
        .toContain("temperature, maxTokens, or toolChoice");
    }
  });

  it.each([false, true])("handles unverifiable declarations after onPayload with strict=%s", async (strict) => {
    vi.stubEnv("PI_AGY_TETHER_STRICT", strict ? "1" : "0");
    const notify = vi.fn();
    const context = { messages: [{ role: "user", content: "hello" }] };
    const options = {
      cwd, sessionId: `catalog-${strict}`, notify,
      onPayload: () => ({ ...context, tools: [{ name: "read", parameters: { type: "object" } }] }),
    };
    const output = await streamViaAcp(model, context, options).result();
    if (strict) {
      expect(output.errorMessage).toMatch(/cannot verify the exact Pi tool catalog/);
      expect(spawnAgy).not.toHaveBeenCalled();
      expect(notify).not.toHaveBeenCalled();
    } else {
      expect(output.stopReason).toBe("stop");
      const second = await streamViaAcp(model, { messages: [] }, { ...options, onPayload: undefined }).result();
      expect(second.stopReason).toBe("stop");
      expect(notify).not.toHaveBeenCalled();
      const log = readFileSync(join(process.env.PI_AGY_TETHER_HOME!, "transport.log"), "utf8");
      expect(log).toMatch(/cannot verify the exact Pi tool catalog/);
      expect(log).toMatch(/cannot verify an empty tool catalog/);
    }
  });

  it("reports the signal rather than a null exit code if agy is killed", async () => {
    killOnPrompt = true;
    const output = await streamViaAcp(model, {
      messages: [{ role: "user", content: "hello" }],
    }, { cwd }).result();
    expect(output.errorMessage).toBe("agy was killed (signal SIGKILL; last observed RSS unavailable)");
    expect(output.errorMessage).not.toContain("likely out of memory");
  });

  it("retires a memory-heavy parked process and replays one Pi transcript only after it exits", async () => {
    const notify = vi.fn();
    const user = { role: "user", content: "first user prompt", timestamp: 0 };
    const owned: string[] = [];
    const run = (messages: any[]) => streamViaAcp(model, { messages }, {
      cwd, sessionId: "memory", notify, recordConversation: id => owned.push(id),
    }).result();
    // Preserve the lifecycle of a real syscall: the replacement may only
    // spawn after the first child sends exit, not when SIGTERM was sent.
    let releaseExit!: () => void;
    vi.mocked(spawnAgy).mockImplementationOnce(input => {
      const proc = fakeAgy(input);
      Object.assign(proc, { pid: 1234, kill() { Object.assign(proc, { killed: true }); return true; } });
      releaseExit = () => { proc.emit("exit", 0, null); (proc.stdout as any).end(); proc.emit("close", 0, null); };
      return proc;
    });
    const first = await run([user]);
    const guard = vi.mocked(watchAgyMemory).mock.calls[0]![1];
    guard("fixture RSS boundary crossed");
    expect(notify.mock.calls.filter(([m]) => /memory guard retired.*replays Pi history/.test(m))).toHaveLength(1);
    const replacing = run([user, first, { role: "user", content: "second user prompt", timestamp: 1 }]);
    await new Promise<void>(resolve => setImmediate(resolve));
    const beforeExit = vi.mocked(spawnAgy).mock.calls.length;
    expect(owned).toEqual([FAKE_SESSION]);
    releaseExit();
    expect(beforeExit).toBe(1);
    expect((await replacing).stopReason).toBe("stop");
    expect(spawnAgy).toHaveBeenCalledTimes(2);
    const replay = JSON.stringify(prompts.at(-1));
    expect(replay.match(/first user prompt/g)).toHaveLength(1);
    expect(replay.match(/second user prompt/g)).toHaveLength(1);
  });

  it("interrupts an active prompt at the guard without retry, then accepts a new Pi request", async () => {
    const user = { role: "user", content: "first user prompt", timestamp: 0 };
    const run = (messages: any[]) => streamViaAcp(model, { messages }, { cwd, sessionId: "active-memory", notify() {} }).result();
    let promptSent!: () => void;
    const sent = new Promise<void>(resolve => { promptSent = resolve; });
    const original = CliProcess.prototype.sendPrompt;
    const spy = vi.spyOn(CliProcess.prototype, "sendPrompt").mockImplementationOnce(function (this: CliProcess, blocks) {
      original.call(this, blocks);
      promptSent();
    });
    blockRealPrompt = true;
    try {
      const failed = run([user]);
      await sent;
      vi.mocked(watchAgyMemory).mock.calls[0]![1]("fixture RSS boundary crossed");
      const first = await failed;
      expect(first.stopReason).toBe("error");
      expect(first.errorMessage).toMatch(/memory guard retired.*no prompt or tool was retried/);
      expect(spawnAgy).toHaveBeenCalledTimes(1);
      blockRealPrompt = false;
      expect((await run([user, first, { role: "user", content: "continue" }])).stopReason).toBe("stop");
      expect(spawnAgy).toHaveBeenCalledTimes(2);
    } finally { spy.mockRestore(); }
  });

  it.each([false, true])("handles a clipped UTF-8 result with strict=%s", async (strict) => {
    vi.stubEnv("PI_AGY_TETHER_STRICT", "0");
    blockRealPrompt = true;
    const respond = vi.fn();
    const notify = vi.fn();
    const original = CliProcess.prototype.sendPrompt;
    const send = vi.spyOn(CliProcess.prototype, "sendPrompt").mockImplementation(function (this: CliProcess, blocks) {
      original.call(this, blocks);
      this.onHandoffCall({ name: "read", piCallId: "read-call", arguments: {}, receivedAt: Date.now(), respond });
    });
    const cancel = new AbortController();
    try {
      const run = (messages: any[]) => streamViaAcp(model, { messages }, {
        cwd, sessionId: "clipped", notify, signal: cancel.signal,
      }).result();
      const user = { role: "user", content: "Read the fixture" };
      const assistant = await run([user]);
      expect(assistant.stopReason).toBe("toolUse");
      expect(notify).not.toHaveBeenCalled();
      vi.stubEnv("PI_AGY_TETHER_STRICT", strict ? "1" : "0");
      const toolResult = { role: "toolResult", toolCallId: "read-call", toolName: "read",
        content: [{ type: "text", text: `${"ø".repeat(15017)}\n` }], isError: false };
      if (!strict) respond.mockImplementation(() => cancel.abort());
      const result = await run([user, assistant, toolResult]);
      if (strict) {
        expect(result.errorMessage).toMatch(/cannot verify intact tool-result delivery.*Pi executed read and retained its result/);
        expect(respond).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ isError: true }));
        expect(notify).not.toHaveBeenCalled();
      } else {
        expect(respond).toHaveBeenCalledExactlyOnceWith({ content: toolResult.content });
        expect(notify.mock.calls.flat()).toEqual([
          "agy clipped read from 30,035 to a 10,240-byte limit; Pi kept the full result.",
        ]);
        expect(readFileSync(join(process.env.PI_AGY_TETHER_HOME!, "transport.log"), "utf8"))
          .toContain("adds Created At and Completed At timestamps");
      }
    } finally {
      send.mockRestore();
    }
  });

  it("logs generic delivery uncertainty without suppressing actual clips", async () => {
    blockRealPrompt = true;
    const notify = vi.fn();
    const recordResultNotice = vi.fn();
    let respond: ReturnType<typeof vi.fn>;
    const original = CliProcess.prototype.sendPrompt;
    const send = vi.spyOn(CliProcess.prototype, "sendPrompt").mockImplementation(function (this: CliProcess, blocks) {
      original.call(this, blocks);
      this.onHandoffCall({ name: "read", piCallId: "read-call", arguments: {}, receivedAt: Date.now(), respond });
    });
    async function deliver(content: object[], isError = false, sessionId = "unverified") {
      const cancel = new AbortController();
      respond = vi.fn(() => cancel.abort());
      const run = (messages: any[]) => streamViaAcp(model, { messages }, {
        cwd, sessionId, notify, recordResultNotice, signal: cancel.signal,
      }).result();
      const user = { role: "user", content: "Read the fixture" };
      const assistant = await run([user]);
      expect(assistant.stopReason).toBe("toolUse");
      await run([user, assistant, { role: "toolResult", toolName: "read", toolCallId: "read-call", content, isError }]);
      expect(respond).toHaveBeenCalledOnce();
    }
    const plain = [{ type: "text", text: "fixture" }];
    const multipart = [...plain, ...plain];
    const clipped = [{ type: "text", text: "x".repeat(30035) }];
    const generic = () => notify.mock.calls.flat().filter(message => message.startsWith("agy cannot verify intact delivery"));
    try {
      for (let i = 0; i < 3; i++) {
        await deliver(plain, true);
        await deliver([image]);
        await deliver(multipart);
        await deliver(clipped);
      }
      version = "unmeasured";
      for (let i = 0; i < 3; i++) await deliver(plain);
      expect(generic()).toEqual([]);
      const log = readFileSync(join(process.env.PI_AGY_TETHER_HOME!, "transport.log"), "utf8");
      expect(log).not.toContain("(image result)");
      // An 8-byte image is within the cap 1.5.12 inherits from the newest measured build: delivered, no image notice.
      expect(recordResultNotice.mock.calls.filter(([loss]) => loss.image)).toEqual([]);
      for (const cause of ["error result", "non-single-text result", "unmeasured agy version"]) {
        const message = `agy cannot verify intact delivery of read (${cause}); Pi kept the full result.`;
        expect(log).toContain(message);
        expect(recordResultNotice.mock.calls.filter(([loss]) => loss.message === message)).toHaveLength(3);
      }
      expect(notify.mock.calls.flat().filter(message => message.startsWith("agy clipped"))).toHaveLength(3);
    } finally {
      send.mockRestore();
    }
  });

  it.each(["1.5.30", "1.6.2"])("tells the model and Pi when agy %s would withhold an image result", async build => {
    blockRealPrompt = true;
    version = build;
    const measured = build === "1.5.30";
    const notify = vi.fn();
    const recordResultNotice = vi.fn();
    let respond: ReturnType<typeof vi.fn>;
    const original = CliProcess.prototype.sendPrompt;
    const send = vi.spyOn(CliProcess.prototype, "sendPrompt").mockImplementation(function (this: CliProcess, blocks) {
      original.call(this, blocks);
      this.onHandoffCall({ name: "read", piCallId: "read-call", arguments: {}, receivedAt: Date.now(), respond });
    });
    async function deliver(content: object[]) {
      const cancel = new AbortController();
      respond = vi.fn(() => cancel.abort());
      const run = (messages: any[]) => streamViaAcp(model, { messages }, {
        cwd, sessionId: "image-limit", notify, recordResultNotice, signal: cancel.signal,
      }).result();
      const user = { role: "user", content: "Read the render" };
      const assistant = await run([user]);
      expect(assistant.stopReason).toBe("toolUse");
      await run([user, assistant, { role: "toolResult", toolName: "read", toolCallId: "read-call", content, isError: false }]);
      expect(respond).toHaveBeenCalledOnce();
      return respond.mock.calls[0]![0];
    }
    const png = (bytes: number) => ({ type: "image", data: Buffer.alloc(bytes, 7).toString("base64"), mimeType: "image/png" });
    const label = { type: "text", text: "Read image file [image/png]" };
    try {
      const fits = [label, png(10_240)];
      expect(await deliver(fits)).toEqual({ content: fits });
      // Image facts only: an unmeasured build also logs its generic text-delivery fact.
      const imageNotices = () => recordResultNotice.mock.calls.map(([loss]) => loss).filter(loss => loss.image);
      expect(notify).not.toHaveBeenCalled();
      expect(imageNotices()).toEqual([]);

      const sent = await deliver([label, png(10_241)]);
      expect(sent.content.some((block: any) => block.type === "image")).toBe(false);
      expect(sent.content).toEqual([{ type: "text", text: expect.stringMatching(
        /^\[Image not delivered: this tool result contained an image of 10,241 bytes, but agy shows the model only images of up to 10,240 bytes\. You have not seen it\. Do not describe it or claim any visual inspection of it/) }, label]);
      const message = `agy ${build} cannot show the model read's 10,241-byte image (limit 10,240 bytes${measured ? "" : ", last measured on agy 1.6.1; unverified for 1.6.2"}); agy's answer with that result leaves it out and says the model has not seen it. Pi kept the full result.`;
      expect(notify.mock.calls.flat()).toEqual([message]);
      expect(imageNotices()).toEqual([{
        message, surface: "screen", tool: "read",
        image: { bytes: 10_241, mimeType: "image/png", agyVersion: build, delivery: "withheld", limitBytes: 10_240, limitMeasuredOn: measured ? "1.5.30" : "1.6.1", limitVerified: measured },
      }]);
      expect(readFileSync(join(process.env.PI_AGY_TETHER_HOME!, "transport.log"), "utf8")).not.toContain("10,241-byte image");
    } finally {
      send.mockRestore();
    }
  });

  it("refuses an oversized historical tool result before any marker or replay prompt", async () => {
    const user = { role: "user", content: "Read the fixture" };
    const assistant = { role: "assistant", provider: "other-provider", content: [{ type: "toolCall", id: "read-call", name: "read", arguments: { path: "fixture.txt" } }] };
    const toolResult = { role: "toolResult", toolCallId: "read-call", toolName: "read", content: [
      { type: "text", text: `HEAD\n${"ø".repeat(48000)}MID${"ø".repeat(48021)}\nTAIL` }, image,
    ] };
    const history = [user, assistant, toolResult, { role: "user", content: "OK — do not disclose this fixture marker" }];
    const before = JSON.stringify(history);
    const output = await streamViaAcp(model, { messages: history }, { cwd, sessionId: "cold-restart" }).result();
    expect(prompts).toEqual([]);
    expect(output.stopReason).toBe("error");
    expect(output.errorMessage).toMatch(/historical tool result.*No historical tool was replayed/i);
    expect(output.content).toEqual([]);
    expect(JSON.stringify(history)).toBe(before);
  });

  const oversizedHistory = [{ role: "user", content: "a".repeat(100000) }, { role: "user", content: "b".repeat(100000) }];
  const run = (messages: any[], signal?: AbortSignal) =>
    streamViaAcp(model, { messages }, { cwd, reasoning: "high", sessionId: "pi", signal });

  it("stages history without leaking text, usage or permission, then checkpoints the final result", async () => {
    await (await open()).retire();
    prompts = [];
    const stream = run(oversizedHistory);
    const events = [];
    for await (const event of stream) events.push(event);
    const output = await stream.result();
    expect(prompts).toHaveLength(2);
    expect(permissions).toEqual([{ outcome: { outcome: "cancelled" } }]);
    expect(events.filter(e => e.type === "text_delta").map(e => e.delta)).toEqual(["OK"]);
    expect(output.usage.totalTokens).toBe(1000);
    expect(output.content).toEqual([{ type: "text", text: "OK" }]);
    const cli = takeParkedCliProcess("pi");
    expect(cli?.piHistory).toEqual({ length: 3, hash: historyHash([...oversizedHistory, output]) });
  });

  it("rejects an MCP handoff while staging instead of queuing it for Pi", async () => {
    const cli = await open();
    const respond = vi.fn();
    onStage = () => cli.onHandoffCall({ name: "read", piCallId: "fake-call", arguments: {}, receivedAt: Date.now(), respond });
    await cli.sendStagedPrompt([{ type: "text", text: "More context follows before the final request" }]);
    expect(respond).toHaveBeenCalledWith(expect.objectContaining({ isError: true }));
    expect(cli.hasPendingHandoffs).toBe(false);
  });

  it.each(["refusal", "cancelled", "rpc", "abort"] as const)("does not send the final turn after staged %s", async (fault) => {
    await (await open()).retire();
    prompts = [];
    const controller = new AbortController();
    if (fault === "abort") onStage = () => controller.abort();
    else stageFault = fault;
    const output = await run(oversizedHistory, controller.signal).result();
    expect(output.stopReason).toBe(fault === "abort" ? "aborted" : "error");
    expect(prompts).toHaveLength(1);
    expect(takeParkedCliProcess("pi")).toBeUndefined();
    if (fault === "refusal" || fault === "abort") expect(cancels).toBe(1);
  });

  it("re-parks an unchanged warm transcript on pre-send refusal and reuses it on retry", async () => {
    await (await open()).retire();
    prompts = [];
    const first = { role: "user", content: "hello" };
    const output = await run([first]).result();
    // The message being sent is split across parts; an oversized earlier one is still refused before sending.
    const huge = await run([first, output, { role: "user", content: "x".repeat(200000) }, { role: "user", content: "and this" }]).result();
    expect(huge.errorMessage).toMatch(/192000 bytes.*message 1\/2 alone exceeds one turn/);
    expect(huge.content).toEqual([]);
    expect(prompts).toHaveLength(1);
    const retry = await run([first, output, huge, { role: "user", content: "small retry" }]).result();
    expect(retry.stopReason).toBe("stop");
    expect(prompts).toEqual([[{ type: "text", text: "USER:" }, { type: "text", text: "hello" }], [{ type: "text", text: "USER:" }, { type: "text", text: "small retry" }]]);
  });

  it("verifies the declared moved text and tether instructions at the ACP boundary", async () => {
    const retained = "Keep the café text and trailing spaces.  ";
    const original = `You are an assistant running inside Pi.\n${retained}\n<docs>\n  Read these docs verbatim.  \n</docs>`;
    const cli = await open(hydrogen, {
      systemPrompt: original,
      handoffSocket: await startHandoffBroker(),
      tools: [{ name: "read", description: "Read a fixture", inputSchema: {} }],
    });
    const marker = recipe.match(/^Tether session marker: (PI_AGY_TETHER_[a-f0-9]+)\./m)?.[1];
    expect(marker).toBeDefined();
    await send(cli);
    const first = prompts.at(-1)?.[0];
    assertTetherPrompt(new URL("../", import.meta.url), {
      original,
      stagedSystem: recipe.replace(/^---\n[\s\S]*?\n---\n/, ""),
      moved: {
        pieces: [
          { kind: "moved", text: "You are an assistant running inside Pi." },
          { kind: "retained", text: retained },
          { kind: "framing", text: "<docs>" },
          { kind: "moved", text: "  Read these docs verbatim.  " },
          { kind: "framing", text: "</docs>" },
        ],
        firstMessage: first?.type === "text" ? first.text : undefined,
      },
      tetherSuffix: `\n\nPi supplies and executes every tool. Call Pi tools through the \`pi\` MCP server only; do not use native task, resource, command or browser features.\nTether session marker: ${marker}. When asked to confirm which instructions are loaded, reply with exactly that marker and nothing else.\n`,
      // The recipe opts out of default components; these disclosures cover what
      // the client can add beyond the recipe/ACP fields we capture here.
      clientGuidanceSource: [RESULT_FRAMING_FACT, TOOL_CATALOG_FACT].join(" "),
    });
  });

  it("moves refused lines verbatim to the first real prompt, with or without a marker", async () => {
    const first = [{ type: "text", text: preface }, ...realPrompt];
    for (const expectedMarker of [true, false]) {
      prompts = [];
      const cli = await open();
      expect(recipe).toContain("Keep this.");
      expect(recipe).not.toContain("running inside Pi");
      expect(recipe).not.toContain("Read these docs");
      await send(cli);
      await send(cli);
      expect(prompts).toEqual([...(expectedMarker ? [markerPrompt] : []), first, realPrompt]);
      await cli.retire();
    }
  });
});

describe("long Pi tool results through agy", () => {
  const model = { id: hydrogen, provider: "pi-agy-tether" } as any;
  const user = { role: "user", content: "Read big.txt.", timestamp: 1 };
  const options = { cwd: "", reasoning: "high", sessionId: "pages", prepareMcp: async () => ({
    tools: [{ name: "read", description: "Read a file", inputSchema: { type: "object", properties: { path: { type: "string" } } } }],
    handoffSocket: await startHandoffBroker(),
  }) } as any;

  /** What agy's MCP server does: one tools/call over the tether's handoff socket. */
  function mcpCall(name: string, args: object): Promise<any> {
    const [, , socketPath, session, secretPath] = (sessionNewParams.at(-1) as any).mcpServers[0].args;
    const secret = readFileSync(secretPath, "utf8").trim();
    return new Promise((resolve, reject) => {
      const socket = connect(socketPath, () => socket.write(`${JSON.stringify({ type: "call", session, secret, name, arguments: args })}\n`));
      let buffer = "";
      socket.setEncoding("utf8");
      socket.on("data", chunk => { buffer += chunk; });
      socket.on("end", () => resolve(JSON.parse(buffer)));
      socket.on("error", reject);
    });
  }

  it("puts the witnessed inference's counters on the first tool-use message", async () => {
    version = "1.5.30";
    options.cwd = cwd;
    const dir = join(appDataDir(), "conversations");
    mkdirSync(dir, { recursive: true, mode: 0o700 });   // the tether refuses a home others can read
    const db = new DatabaseSync(join(dir, `${FAKE_SESSION}.db`));
    try {
      db.exec("CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB)");
      const toolCallId = "acp-read-1";
      const rawInput = { ServerName: "pi", ToolName: "read", Arguments: { path: "a.txt" } };
      promptReply = (_update, end) => {
        void (async () => {
          // The fake answers on the same tick as the prompt write; real agy cannot.
          await new Promise(resolve => setImmediate(resolve));
          // agy's own records: the inference that asked for read (input 1277, output 131, thoughts 92), then its tool step.
          const counts = [16, ...[1277 & 127 | 128, 1277 >> 7], 24, 131 & 127 | 128, 131 >> 7, 72, 92];
          db.prepare("INSERT INTO steps VALUES(?,?,?)").run(1, 15, pbInference(1, 0, Buffer.from([74, counts.length, ...counts]).toString("hex"), FAKE_SESSION));
          db.prepare("INSERT INTO steps VALUES(?,?,?)").run(2, 132, pbTool(2, 0, toolCallId, "call_mcp_tool", FAKE_SESSION));
          const asked = permissions.length;
          agyFrame!({ id: "permission", method: "session/request_permission", params: { sessionId: FAKE_SESSION, toolCall: { name: "call_mcp_tool", toolCallId, rawInput } } });
          while (permissions.length === asked) await new Promise(resolve => setTimeout(resolve, 5));
          await mcpCall("read", { path: "a.txt" });
          end();
        })();
      };
      const first = await streamViaAcp(model, { messages: [user] }, options).result();
      expect(first.errorMessage).toBeUndefined();
      expect(first.stopReason).toBe("toolUse");
      expect(first.usage).toMatchObject({ input: 1277, output: 131, reasoning: 92, availability: "reported" });
      expect((first.usage as any).transport).toMatchObject({ basis: "agy-step-db", totalTokens: 1408 });
      const call = first.content.find((block: any) => block.type === "toolCall") as any;
      const toolResult = { role: "toolResult", toolCallId: call.id, toolName: "read", content: [{ type: "text", text: "a" }], isError: false, timestamp: 2 };
      await streamViaAcp(model, { messages: [user, first, toolResult] }, options).result();
    } finally { db.close(); }
  });

  it("delivers a long result as pages agy reads back whole, without a second Pi tool call", async () => {
    version = "1.5.30";
    options.cwd = cwd;
    const body = "line é ✓ 🦉\n".repeat(2_500);
    const delivered: string[] = [];
    const events: any[] = [];
    const shown: string[] = [];
    options.recordResultPage = (event: unknown) => events.push(event);
    options.notify = (message: string) => shown.push(message);
    promptReply = (update, end) => {
      void (async () => {
        let result = await mcpCall("read", { path: "big.txt" });
        delivered.push(result.content[0].text);
        const handle = /"handle":"([0-9a-f]+)"/.exec(result.content[0].text)?.[1];
        for (let page = 2; handle && !/End of result\.\]$/.test(result.content[0].text); page++) {
          result = await mcpCall(PAGE_TOOL, { handle, page });
          delivered.push(result.content[0].text);
        }
        update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "READ ALL" } });
        end();
      })();
    };
    const first = await streamViaAcp(model, { messages: [user] }, options).result();
    expect(first.stopReason).toBe("toolUse");
    const call = first.content.find((block: any) => block.type === "toolCall") as any;
    expect(call).toMatchObject({ name: "read", arguments: { path: "big.txt" } });
    const toolResult = { role: "toolResult", toolCallId: call.id, toolName: "read", content: [{ type: "text", text: body }], isError: false, timestamp: 2 };
    const second = await streamViaAcp(model, { messages: [user, first, toolResult] }, options).result();
    expect(second.content).toEqual([{ type: "text", text: "READ ALL" }]);
    expect(second.content.some((block: any) => block.type === "toolCall")).toBe(false);
    expect(delivered.length).toBeGreaterThan(2);
    for (const page of delivered) expect(Buffer.byteLength(page)).toBeLessThanOrEqual(PAGE_BYTES);
    expect(delivered.map(page => page.replace(/\n\n\[read result page \d+ of \d+ [^\]]*\]$/, "")).join("")).toBe(body);
    const bytes = Buffer.byteLength(body), pages = delivered.length;
    expect(events).toEqual([
      { event: "paged", toolCallId: call.id, tool: "read", bytes, pages },
      ...Array.from({ length: pages - 1 }, (_, i) => ({ event: "read", toolCallId: call.id, tool: "read", bytes, pages, page: i + 2 })),
    ]);
    expect(readFileSync(join(process.env.PI_AGY_TETHER_HOME!, "transport.log"), "utf8"))
      .toContain(`agy's answer with read's ${Buffer.byteLength(body)}-byte result is ${delivered.length} pages`);
    // Paged delivery is whole: no loss is reported for it.
    expect(shown).toEqual([]);
    delete options.notify;
  });

  /** One read handed to agy: the first response agy's MCP server receives, plus Pi's notices. */
  async function firstResponse(content: object[], isError = false, tool = "read", build = "1.5.30") {
    version = build;
    options.cwd = cwd;
    const prepareMcp = options.prepareMcp;
    if (tool !== "read") options.prepareMcp = async () => ({
      tools: [{ name: tool, description: "Read a file", inputSchema: { type: "object", properties: { path: { type: "string" } } } }],
      handoffSocket: await startHandoffBroker(),
    });
    const notices: any[] = [];
    const shown: string[] = [];
    options.recordResultNotice = (notice: unknown) => notices.push(notice);
    options.notify = (message: string) => shown.push(message);
    let response: any;
    promptReply = (update, end) => {
      void (async () => {
        response = await mcpCall(tool, { path: "render.png" });
        update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "DONE" } });
        end();
      })();
    };
    try {
      const first = await streamViaAcp(model, { messages: [user] }, options).result();
      expect(first.stopReason).toBe("toolUse");
      const call = first.content.find((block: any) => block.type === "toolCall") as any;
      const toolResult = { role: "toolResult", toolCallId: call.id, toolName: tool, content, isError, timestamp: 2 };
      const before = JSON.stringify(toolResult);
      await streamViaAcp(model, { messages: [user, first, toolResult] }, options).result();
      expect(JSON.stringify(toolResult)).toBe(before);
      const textBytes = Buffer.byteLength(response.content.filter((b: any) => b.type === "text").map((b: any) => b.text).join("\n"));
      return { response, textBytes, notices, shown };
    } finally {
      delete options.recordResultNotice;
      delete options.notify;
      options.prepareMcp = prepareMcp;
    }
  }
  const png = (bytes: number) => ({ type: "image", data: Buffer.alloc(bytes, 3).toString("base64"), mimeType: "image/png" });

  it("pages near-limit text with a withheld image so the warning arrives first, on page 1", async () => {
    const { response, textBytes, notices, shown } = await firstResponse([{ type: "text", text: "t".repeat(10_000) }, png(10_241)]);
    expect(response.content.map((b: any) => b.type)).toEqual(["text"]);
    expect(textBytes).toBeLessThanOrEqual(PAGE_BYTES);
    expect(response.content[0].text).toMatch(/^\[Image not delivered: this tool result contained an image of 10,241 bytes\b.* You have not seen it\./);
    expect(response.content[0].text).toMatch(/\[read result page 1 of 2 /);
    expect(notices.map(n => n.image?.delivery)).toEqual(["withheld"]);
    expect(shown).toHaveLength(1);
  });

  it("keeps many withheld images to one bounded line in the first response", async () => {
    const { response, textBytes, notices } = await firstResponse(Array.from({ length: 39 }, () => png(10_241)));
    expect(response.content).toHaveLength(1);
    expect(textBytes).toBeLessThan(400);
    expect(response.content[0].text).toContain("39 images");
    expect(notices).toHaveLength(39);
  });

  it("states the whole result as not delivered when a kept image stops paging", async () => {
    const small = png(10_240);
    const { response, textBytes, notices, shown } = await firstResponse(
      [{ type: "text", text: "t".repeat(10_000) }, png(10_241), small, png(11_429)], true);
    expect(response.isError).toBe(true);
    expect(response.content).toHaveLength(1);
    expect(textBytes).toBeLessThanOrEqual(PAGE_BYTES);
    expect(response.content[0].text).toMatch(/^\[Result not delivered: this tool result \(10,000 bytes of text and 3 images\) .* You have not seen any of it;/);
    expect(notices.filter(n => n.surface === "log").map(n => n.message)).toEqual([
      "agy cannot verify intact delivery of read (error result); Pi kept the full result.",
    ]);
    expect(notices.filter(n => n.surface === "screen").map(n => n.image?.bytes ?? "result")).toEqual([10_241, 11_429, "result"]);
    expect(shown.at(-1)).toMatch(/^agy's answer with read's result is a refusal: .* the refusal says the model has not seen it\./);
  });

  it("reports no text clip or offload for a result it refused to send", async () => {
    const { response, notices, shown } = await firstResponse([{ type: "text", text: "x".repeat(10_241) }, png(10_241), png(10_240)]);
    expect(response.content[0].text).toMatch(/^\[Result not delivered:/);
    expect(shown.some(message => /file link|clipped/.test(message))).toBe(false);
    expect(notices.some(n => /file link|clipped/.test(n.message))).toBe(false);
    expect(shown.at(-1)).toMatch(/^agy's answer with read's result is a refusal/);
  });

  it("refuses only above the page budget, counted in UTF-8 bytes", async () => {
    const withheld = png(10_241), fitting = png(10_240);
    const line = (guardResultImages("1.5.30", "read", { content: [withheld as any] }).result.content[0] as any).text;
    const room = PAGE_BYTES - Buffer.byteLength(line) - 1;   // outgoing text is the line, a line end, then the body
    const body = (bytes: number) => "é".repeat(Math.floor(bytes / 2)) + "a".repeat(bytes % 2);
    const atLimit = await firstResponse([{ type: "text", text: body(room) }, withheld, fitting]);
    expect(atLimit.textBytes).toBe(PAGE_BYTES);
    expect(atLimit.response.content.map((b: any) => b.type)).toEqual(["text", "text", "image"]);
    const over = await firstResponse([{ type: "text", text: body(room + 1) }, withheld, fitting]);
    expect(over.response.content[0].text).toMatch(/^\[Result not delivered:/);
  });

  it.each(["1.5.30", "1.6.0", "1.6.1", "1.6.2"])("on %s states long text beside a fitting image as not delivered, one byte over the page budget", async build => {
    const fitting = png(10_240);
    const body = (bytes: number) => "é".repeat(Math.floor(bytes / 2)) + "a".repeat(bytes % 2);
    const atLimit = await firstResponse([{ type: "text", text: body(PAGE_BYTES) }, fitting], false, "read", build);
    expect(atLimit.response.content.map((b: any) => b.type)).toEqual(["text", "image"]);
    expect(atLimit.notices.filter(n => n.surface === "screen")).toEqual([]);
    const over = await firstResponse([{ type: "text", text: body(PAGE_BYTES + 1) }, fitting], false, "read", build);
    expect(over.response.content).toEqual([{ type: "text", text: expect.stringMatching(
      /^\[Result not delivered: this tool result \(10,163 bytes of text and an image\) .* You have not seen any of it;/) }]);
    const message = "agy's answer with read's result is a refusal: it holds an image, so it could not be paged, and it is too large for one tool result, so the refusal says the model has not seen it. Pi kept the full result.";
    expect(over.shown).toEqual([message]);
    expect(over.notices.filter(n => n.surface === "screen")).toEqual([{ surface: "screen", tool: "read", message }]);
  });

  it("keeps the whole notice on page 1 when a tool's name would crowd it out", async () => {
    // A name whose page note still fits, but leaves less room than the notice needs.
    const content = [{ type: "text", text: "t".repeat(20_000) }, png(10_241)];
    const guarded = guardResultImages("1.5.30", "read", { content: content as any }).result;
    const keep = Buffer.byteLength((guarded.content[0] as any).text);
    const total = Buffer.byteLength(guarded.content.map((b: any) => b.text).join("\n"));
    const overhead = widestNoteBytes("", total);
    const tool = "r".repeat(Math.floor((PAGE_BYTES - overhead - keep + 2) / 2));
    const room = PAGE_BYTES - widestNoteBytes(tool, total);
    expect(room >= 0 && room < keep, `room ${room} for a ${keep}-byte notice`).toBe(true);
    const { response, textBytes } = await firstResponse(content, false, tool);
    expect(textBytes).toBeLessThanOrEqual(PAGE_BYTES);
    expect(response.content[0].text).toMatch(/^\[Image not delivered: [^\]]* You have not seen it\. Do not describe it or claim any visual inspection of it; say that you could not see it\.\]\n/);
    expect(response.content[0].text).toContain("[tool result page 1 of");
  });

  it("delivers a fitting image unchanged beside a short label", async () => {
    const content = [{ type: "text", text: "Read image file [image/png]" }, png(10_240)];
    const { response, notices } = await firstResponse(content);
    expect(response.content).toEqual(content);
    expect(notices).toEqual([]);
  });
});

function mcp(server:any, method:string, params:object={}) :Promise<any>{
  return new Promise((resolve,reject)=>{
    const child=spawn(server.command,server.args,{stdio:['pipe','pipe','inherit']});
    child.on('error',reject);child.on('exit',code=>reject(new Error(`MCP exited ${code} before response`)));
    createInterface({input:child.stdout}).once('line',line=>{child.stdin.end();resolve(JSON.parse(line).result)});
    child.stdin.write(JSON.stringify({jsonrpc:'2.0',id:1,method,params})+'\n');
  });
}
const defs=(...names:string[])=>names.map(name=>({name,inputSchema:{type:'object',properties:{}}}));
const invoke=(server:any,name:string,args:object)=>mcp(server,'tools/call',{name,arguments:args});
const lastServer=()=> (sessionNewParams.at(-1) as any).mcpServers[0];
const pArg=(r:any)=>JSON.parse(/with (\{.*?\}) for/.exec(r.content[0].text)![1]!);
const txt=(text:string)=>({type:'text' as const,text});
const long=(tail:string)=>({content:[txt('x'.repeat(15000)+tail)]});
const start=(cli:any)=>{blockRealPrompt=true;cli.sendPrompt(realPrompt)};
function make(cli:any,name:string,tail:string){
  const r=cli.pageResult.length===3?cli.pageResult(name,'original-'+name,long(tail)):cli.pageResult(name,long(tail));
  return pArg(r.first);
}
const scalar=(n:number):number[]=>n<128?[n]:[(n&127)|128,...scalar(n>>7)];
// Review reproduction: a page fetch's step must reach the turn totals once.
it.each([false,true])('page fetches keep spend whole (a later Pi tool call: %s)',async(second)=>{
 version='1.5.30';const handoffSocket=await startHandoffBroker();
 const cli=await open(hydrogen,{tools:defs('read'),handoffSocket});start(cli);
 const dir=join(cwd,'conversations');mkdirSync(dir);
 const db=new DatabaseSync(join(dir,FAKE_SESSION+'.db'));
 try {
 db.exec('CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB)');
 const insert=db.prepare('INSERT INTO steps VALUES(?,?,?)');
 const observed:number[]=[];
 (cli as any).promptUsage=PromptUsage.begin(cwd,FAKE_SESSION,version,e=>observed.push(...e.rows.map(r=>r.input!+r.output!)));
 const turns:number[]=[];
 cli.attach({onHandoffCall:(msg:any)=>{turns.push(cli.handoffUsage(msg.arguments.path==='catalog'?1408:2445,msg.piCallId).totalTokens);cli.deliverHandoffResult(msg.piCallId,{content:[txt('ok')]})},onUpdate(){},onPromptResult(){},onClose(){},onFatal(){},onResultPage(){}} as any);
 const infer=(idx:number,input:number,output:number,thought:number)=>{
  const data=[16,...scalar(input),24,...scalar(output),72,...scalar(thought)];
  insert.run(idx,15,pbInference(idx,(idx-1)/2,Buffer.from([74,data.length,...data]).toString('hex'),FAKE_SESSION));
 };
 const call=async(idx:number,name:string,args:object)=>{
  const toolCallId='id-'+idx;
  insert.run(idx,132,pbTool(idx,(idx-2)/2,toolCallId,'call_mcp_tool',FAKE_SESSION));
  expect(cli.decidePermission({sessionId:FAKE_SESSION,toolCall:{name:'call_mcp_tool',toolCallId,rawInput:{ToolName:name,ServerName:'pi',Arguments:args}}}).outcome).toBe('allowed');
  expect((await invoke(lastServer(),name,args)).isError).not.toBe(true);
 };
 infer(1,1277,131,92);await call(2,'read',{path:'catalog'});
 infer(3,2130,121,62);await call(4,PAGE_TOOL,make(cli,'read','tail'));
 if(second){infer(5,2379,66,24);await call(6,'read',{path:'receipt'})}
 infer(second?7:5,2476,59,48);
 const total=second?8639:6194;
 turns.push(cli.terminalUsage({inputTokens:second?8262:5883,outputTokens:second?377:311,totalTokens:total,cachedReadTokens:0,cachedWriteTokens:0,thoughtTokens:second?226:202},2535).totalTokens);
 console.log('step counters',observed,'turn counters',turns,'ACP terminal',total);
 expect(observed.reduce((a,b)=>a+b,0)).toEqual(total);
 expect(turns.reduce((a,b)=>a+b,0)).toEqual(total);
 }finally{db.close()}
});

describe("restart after an unread tool result, through the real open", () => {
  const flushIo = () => new Promise<void>(resolve => setImmediate(resolve));
  it.each(["1.5.12", "1.5.24", "1.5.30"])("on %s journals every marker turn's totals and refuses oversized history with how to go on", async build => {
    const handoffSocket = await startHandoffBroker();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] }); vi.stubEnv("PI_AGY_TETHER_VERIFY", "always");
    try {
      version = build;
      const observations: any[] = [], msg: any[] = [{ role: "user", content: "start" }];
      const tools = [{ name: "bash", inputSchema: { type: "object", properties: {} } }];
      const model: any = { id: hydrogen, provider: "pi-agy-tether", cost: { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 } };
      const run = () => streamViaAcp(model, { messages: [...msg], tools } as any, { cwd, sessionId: "fixture", reasoning: "high",
        prepareMcp: async () => ({ tools, handoffSocket }), recordUsageObservation: (o: any) => observations.push(o) } as any).result();
      let cli: any, end: any; const markerTotals: number[] = [];
      const orig = CliProcess.open;
      vi.spyOn(CliProcess, "open").mockImplementation(async input => cli = await orig.call(CliProcess, input));
      hiddenReply = (kind, normal) => kind === "marker" ? (update, done) => {
        update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: normal } });
        const totalTokens = markerTotals.length + 7; markerTotals.push(totalTokens);
        done({ stopReason: "end_turn", usage: { inputTokens: totalTokens - 1, outputTokens: 1, totalTokens } });
      } : undefined;
      promptReply = (_update, done) => { end = done; };
      const first = run(); await flushIo(); if (!cli) throw new Error((await first).errorMessage);
      const answers: any[] = [];
      cli.onHandoffCall({ name: "bash", piCallId: "A", arguments: { command: "build" }, receivedAt: Date.now(), respond: (x: any) => answers.push(x) });
      msg.push(await first); vi.advanceTimersByTime(ANSWER_BEFORE_MS); expect(answers[0].content[0].text).toContain("still running");
      end({ stopReason: "end_turn", usage: { inputTokens: 17, outputTokens: 1, totalTokens: 18 } }); await flushIo();
      msg.push({ role: "toolResult", toolCallId: "A", toolName: "bash", content: [{ type: "text", text: "x".repeat(192000) }] }, { role: "user", content: "steer" });
      const refused = await run(); const retry = await run();
      await retireAllCliProcesses("test");
      expect(refused.errorMessage).toMatch(/bash \(call A\).*\/compact.*\/tree/);
      expect(retry.errorMessage).toMatch(/\/compact.*\/tree/);
      expect(isRetryableAssistantError(refused)).toBe(false); expect(isRetryableAssistantError(retry)).toBe(false);
      const unattached = observations.filter(o => o.unattached).map(o => [o.purpose, o.acpTerminalUsage?.totalTokens]);
      expect(unattached).toEqual([["verify", markerTotals[0]], ["prompt", 18], ...markerTotals.slice(1).map(t => ["verify", t])]);
    } finally { vi.restoreAllMocks(); vi.useRealTimers(); }
  });
});

describe("a step committed between two observers", () => {
  it("is recorded once by the next prompt, flagged as possibly the marker's, never skipped by both", async () => {
    version = "1.5.30"; vi.stubEnv("PI_AGY_TETHER_VERIFY", "always");
    const dir = join(appDataDir(), "conversations"); mkdirSync(dir, { recursive: true, mode: 0o700 });
    const db = new DatabaseSync(join(dir, FAKE_SESSION + ".db"));
    db.exec("CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB)");
    const step = (idx: number, n: number) => db.prepare("INSERT INTO steps VALUES(?,?,?)").run(idx, 15, pbInference(idx, idx - 1, Buffer.from([74, 4, 16, n - 1, 24, 1]).toString("hex"), FAKE_SESSION));
    const begin = PromptUsage.begin;
    // The marker's step is committed after its observer's last read, as the prompt's observer begins.
    const spy = vi.spyOn(PromptUsage, "begin").mockImplementation(function (...args: Parameters<typeof begin>) {
      if (spy.mock.calls.length === 2) step(1, 7);
      return begin.apply(PromptUsage, args);
    });
    try {
      hiddenReply = (_k, normal) => (update, done) => {
        update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: normal } });
        done({ stopReason: "end_turn" });
      };
      promptReply = (update, done) => {
        step(2, 18); update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "final" } });
        done({ stopReason: "end_turn", usage: { inputTokens: 17, outputTokens: 1, totalTokens: 18 } });
      };
      const observations: any[] = [];
      const record = (o: any) => observations.push(o);
      const cli = await open(hydrogen, { recordUsageObservation: record });
      let charge: any;
      await new Promise<void>((res, rej) => {
        cli.attach({ onUpdate() {}, onPromptResult: r => { charge = cli.terminalUsage(r.usage, 18); res(); }, onFatal: rej, onClose: rej, onHandoffCall: rej });
        cli.sendPrompt(realPrompt, record);
      });
      await cli.retire();
      expect(spy.mock.calls.length).toBeGreaterThanOrEqual(2);
      expect(observations.flatMap(o => o.rows.map((r: any) => r.idx)).sort()).toEqual([1, 2]);
      expect(charge.confidence.reason).toContain("hidden setup marker turn had no readable step");
    } finally { spy.mockRestore(); db.close(); }
  });
});

describe("setup marker doubt across an empty staging turn", () => {
  it.each(["late", "early"])("%s marker step: the doubt reaches the prompt only while no hidden turn saw a step", async kind => {
    version = "1.5.30"; vi.stubEnv("PI_AGY_TETHER_VERIFY", "always");
    const dir = join(appDataDir(), "conversations"); mkdirSync(dir, { recursive: true, mode: 0o700 });
    const db = new DatabaseSync(join(dir, FAKE_SESSION + ".db"));
    db.exec("CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB)");
    const step = (idx: number, n: number) => db.prepare("INSERT INTO steps VALUES(?,?,?)").run(idx, 15, pbInference(idx, idx - 1, Buffer.from([74, 4, 16, n - 1, 24, 1]).toString("hex"), FAKE_SESSION));
    const stats = (t: number) => ({ inputTokens: t - 1, outputTokens: 1, totalTokens: t });
    try {
      hiddenReply = (marker, normal) => (update, done) => {
        if (marker === "marker" && kind === "early") step(1, 7);
        if (marker === "staged" && kind === "early") step(2, 8);
        update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: normal } });
        done({ stopReason: "end_turn", usage: stats(marker === "marker" ? 7 : 8) });
      };
      promptReply = (update, done) => {
        if (kind === "late") { step(1, 7); step(2, 8); }
        step(3, 18); update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "final" } });
        done({ stopReason: "end_turn", usage: stats(18) });
      };
      const observations: any[] = [];
      const record = (o: any) => observations.push(o);
      const cli = await open(hydrogen, { recordUsageObservation: record });
      await cli.sendStagedPrompt([{ type: "text", text: "More context follows before the final request" }], undefined, record);
      await new Promise<void>((res, rej) => {
        cli.attach({ onUpdate() {}, onPromptResult: () => res(), onFatal: rej, onClose: rej, onHandoffCall: rej });
        cli.sendPrompt(realPrompt, record);
      });
      await cli.retire();
      const doubted = (purpose: string) => observations.filter(o => o.purpose === purpose).some(o => (o.confidence?.reason ?? "").includes("hidden setup marker turn had no readable step"));
      expect(doubted("prompt")).toBe(kind === "late");
      expect(observations.flatMap(o => o.rows.map((r: any) => r.idx)).sort()).toEqual([1, 2, 3]);
    } finally { db.close(); }
  });
});

describe("image tool usage", () => {
  it.each(["success", "missing", "marker-mismatch", "exit-during-verify"])("%s: journals every terminal it received, and a successful result carries its own once", async kind => {
    version = "1.5.30"; vi.stubEnv("PI_AGY_TETHER_VERIFY", "always");
    const dir = join(appDataDir(), "conversations"); mkdirSync(dir, { recursive: true, mode: 0o700 });
    const db = new DatabaseSync(join(dir, FAKE_SESSION + ".db"));
    db.exec("CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB)");
    const step = (idx: number, n: number) => db.prepare("INSERT INTO steps VALUES(?,?,?)").run(idx, 15, pbInference(idx, idx - 1, Buffer.from([74, 4, 16, n - 1, 24, 1]).toString("hex"), FAKE_SESSION));
    let tool: any; const entries: any[] = []; const observations: any[] = []; const recorderFor: string[] = [];
    registerImageTool({ registerTool: (t: any) => { tool = t; }, appendEntry: (type: string, data: unknown) => entries.push([type, data]) } as any,
      modelId => { recorderFor.push(modelId); return o => observations.push(o); });
    try {
      hiddenReply = (_k, normal) => (update, done) => {
        step(1, 7);
        update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: kind === "marker-mismatch" ? "wrong marker" : normal } });
        done({ stopReason: "end_turn", usage: { inputTokens: 6, outputTokens: 1, totalTokens: 7 } });
      };
      if (kind === "missing") imageFault = "missing";
      imageExit = kind === "exit-during-verify";
      imageUsage = { inputTokens: 17, outputTokens: 1, totalTokens: 18 };
      const ctx = { model: { provider: "pi-agy-tether", id: hydrogen }, sessionManager: { getSessionId: () => "pi-image" } };
      const result = await tool.execute("call", { prompt: "A white image", aspectRatio: "1:1" }, undefined, undefined, ctx);
      expect(recorderFor).toEqual([hydrogen]);
      const ok = kind === "success" || kind === "exit-during-verify";
      expect(!!result.isError).toBe(!ok);
      const unattached = observations.filter(o => o.unattached).map(o => [o.purpose, o.acpTerminalUsage?.totalTokens]);
      expect(unattached).toContainEqual(["verify", 7]);
      if (ok) {
        expect(result.usage.totalTokens).toBe(18);
        // Carried by the tool result, so never journaled again as an unattached terminal.
        expect(unattached.filter(([purpose]) => purpose === "prompt")).toEqual([]);
      }
      if (kind === "missing") expect(unattached).toContainEqual(["prompt", 18]);
    } finally { db.close(); imageFault = undefined; imageUsage = undefined; imageExit = false; }
  });
});

describe("setup marker usage across the first prompt's start", () => {
  it.each(["normal", "late-before-baseline", "locked-baseline", "late-after-baseline", "late-after-baseline-no-acp"])("%s: records each step once, attributes it when the order proves it, flags it otherwise", async kind => {
    version = "1.5.30"; vi.stubEnv("PI_AGY_TETHER_VERIFY", "always");
    const dir = join(appDataDir(), "conversations"); mkdirSync(dir, { recursive: true, mode: 0o700 });
    const db = new DatabaseSync(join(dir, FAKE_SESSION + ".db"));
    db.exec("CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB)");
    const step = (idx: number, n: number) => db.prepare("INSERT INTO steps VALUES(?,?,?)").run(idx, 15, pbInference(idx, idx - 1, Buffer.from([74, 4, 16, n - 1, 24, 1]).toString("hex"), FAKE_SESSION));
    const stats = (t: number) => ({ inputTokens: t - 1, outputTokens: 1, totalTokens: t });
    const late = kind.startsWith("late-");
    try {
      hiddenReply = (_k, normal) => (update, done) => {
        if (!late) step(1, 7);
        update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: normal } });
        done({ stopReason: "end_turn", usage: stats(7) });
      };
      promptReply = (update, done) => {
        if (kind === "locked-baseline") db.exec("COMMIT");
        if (kind.startsWith("late-after")) step(1, 7);
        step(2, 18); update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "final" } });
        done({ stopReason: "end_turn", usage: kind.includes("no-acp") ? undefined : stats(18) });
      };
      const observations: any[] = [];
      const cli = await open(hydrogen, { recordUsageObservation: (o: any) => observations.push(o) });
      if (kind === "locked-baseline") db.exec("BEGIN EXCLUSIVE");
      if (kind === "late-before-baseline") step(1, 7);
      let charge: any;
      await new Promise<void>((res, rej) => {
        cli.attach({ onUpdate() {}, onPromptResult: r => { charge = cli.terminalUsage(r.usage, 18); res(); }, onFatal: rej, onClose: rej, onHandoffCall: rej });
        cli.sendPrompt(realPrompt, (o: any) => observations.push(o));
      });
      await cli.retire();
      const rows = observations.flatMap(o => o.rows.map((r: any) => [o.purpose, r.idx]));
      // Each step is recorded exactly once, whichever turn it is attributed to.
      expect(rows.map(([, idx]: any) => idx).sort()).toEqual([1, 2]);
      const proven = kind === "normal" || kind === "late-before-baseline";
      if (proven) {
        expect(rows).toEqual([["verify", 1], ["prompt", 2]]);
        expect(charge.totalTokens).toBe(18);
        // A marker whose step was readable passes no doubt on to the prompt.
        expect(observations.map(o => o.confidence?.reason ?? "").filter(r => r.includes("no readable step"))).toEqual([]);
      } else {
        const reasons = observations.filter(o => o.purpose === "prompt").map(o => o.confidence.reason ?? "");
        expect(reasons.length).toBeGreaterThan(0);
        expect(reasons.every(r => r.includes("hidden setup marker turn had no readable step"))).toBe(true);
        if (charge) expect(charge.confidence.reason).toContain("hidden setup marker turn had no readable step");
      }
    } finally { db.close(); }
  });
});
