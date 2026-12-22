/**
 * Spawning and guarding the official `agy acp` process.
 *
 * The tether never launches the user's own configuration: every invocation,
 * including `/agy-login`, passes the tether's dedicated `--gemini-dir`
 * (src/data-dir.ts), its `--app-data-dir` leaf and auto-update off, on the
 * executable from PI_AGY_TETHER_CLI, a pinned copy, or PATH. Model work
 * also gets a private log file and a private per-session workspace.
 */

import spawn from "cross-spawn";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  accessSync,
  chmodSync,
  constants,
  mkdirSync,
  linkSync,
  lstatSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ChildProcess } from "node:child_process";
import { APP_DATA_NAME, appDataDir, ensureAppDataDir, geminiDir, sessionDir, tetherHome } from "./data-dir.js";
import { recordStatus } from "./cli-status.js";

/** Executable override for tests and the isolated proof. */
export const CLI_ENV = "PI_AGY_TETHER_CLI";

export function cliPathKey(env: NodeJS.ProcessEnv): string {
  if (process.platform !== "win32") return "PATH";
  return (
    Object.keys(env)
      .reverse()
      .find((key) => key.toUpperCase() === "PATH") ?? "Path"
  );
}

/**
 * A pinned agy: `agy-cli.json` in the tether's data directory names one
 * executable, so the tether keeps running the build that was checked even when
 * another install of agy updates itself. Written by whoever places the copy;
 * the tether only reads it. Fields besides `path` describe the copy.
 */
export const PINNED_CLI_FILE = "agy-cli.json";

export interface PinnedCli {
  path: string;
  version?: string;
  sha256?: string;
  source?: string;
}

export function pinnedCliPath(): string {
  return join(tetherHome(), PINNED_CLI_FILE);
}

/** The pin, if there is one. A pin that cannot be used stops here: the tether never falls back to another agy. */
export function pinnedCli(): PinnedCli | undefined {
  const file = pinnedCliPath();
  // Only a file that is not there at all means "no pin": a link whose target
  // is gone is a broken pin, not permission to run another agy.
  try {
    lstatSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error(`The pinned agy file ${file} cannot be checked (${(error as NodeJS.ErrnoException).code ?? "error"}). Fix it or remove it to use agy on PATH.`);
  }
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    throw new Error(`The pinned agy file ${file} cannot be read (${(error as NodeJS.ErrnoException).code ?? "error"}). Fix it or remove it to use agy on PATH.`);
  }
  let pin: unknown;
  try { pin = JSON.parse(text); } catch { pin = undefined; }
  const path = (pin as { path?: unknown } | undefined)?.path;
  if (!pin || typeof pin !== "object" || typeof path !== "string" || !isAbsolute(path))
    throw new Error(`The pinned agy file ${file} must be a JSON object whose "path" is an absolute path to agy. Fix it or remove it to use agy on PATH.`);
  const field = (key: string) => {
    const value = (pin as Record<string, unknown>)[key];
    return typeof value === "string" ? value : undefined;
  };
  return { path, version: field("version"), sha256: field("sha256"), source: field("source") };
}

/** Where the executable comes from: the environment variable, the pin, or PATH. */
export type CliSource = "env" | "pinned" | "path";

/** Resolve the executable the child receives, without running it. */
export function resolveCli(env: NodeJS.ProcessEnv = process.env): string {
  return resolveCliWithSource(env).path;
}

export function resolveCliWithSource(env: NodeJS.ProcessEnv = process.env): { path: string; source: CliSource } {
  const override = env[CLI_ENV];
  if (override) {
    const problem = executableProblem(override);
    if (problem) throw new Error(`${CLI_ENV} names ${override}, which is not an executable file (${problem}).`);
    return { path: realpathSync(override), source: "env" };
  }
  const pin = pinnedCli();
  if (pin) {
    const problem = executableProblem(pin.path);
    if (problem) throw new Error(`The pinned agy ${pin.path} (named in ${pinnedCliPath()}) is not an executable file (${problem}). Place it again or remove the pin to use agy on PATH.`);
    return { path: realpathSync(pin.path), source: "pinned" };
  }
  return { path: resolveOnPath(env), source: "path" };
}

/** Why a path cannot be run as agy: it must be a regular file this user may execute. */
function executableProblem(path: string): string | undefined {
  try {
    if (!statSync(path).isFile()) return "not a regular file";
    accessSync(path, constants.X_OK);
    return undefined;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code ?? "error";
  }
}

/**
 * Start agy and, once the child has actually started, record which executable
 * it was: status shows what ran, never an attempt that failed to start.
 */
function launch(args: string[], options: Parameters<typeof spawn>[2]): ChildProcess {
  const cli = resolveCliWithSource();
  const proc = spawn(cli.path, args, options);
  proc.once("spawn", () => recordStatus({ binary: cli.path, binarySource: cli.source }));
  return proc;
}

function resolveOnPath(env: NodeJS.ProcessEnv): string {
  const windows = process.platform === "win32";
  const extensions = windows
    ? (env.PATHEXT || ".EXE;.CMD;.BAT;.COM").split(";")
    : [""];
  const directories = [
    ...(windows ? [process.cwd()] : []),
    ...(env[cliPathKey(env)] ?? "").split(windows ? ";" : delimiter),
  ];
  for (const extension of extensions) {
    for (const rawDirectory of directories) {
      const directory = /^".*"$/.test(rawDirectory)
        ? rawDirectory.slice(1, -1)
        : rawDirectory;
      const candidate = join(directory, `agy${extension}`);
      try {
        if (!windows) accessSync(candidate, constants.X_OK);
        if (statSync(candidate).isFile()) return realpathSync(candidate);
      } catch {
        // Missing, non-executable or inaccessible: try the next PATH entry.
      }
    }
  }
  throw new Error(
    `agy CLI not found on PATH. Install Google's Antigravity CLI or set ${CLI_ENV}.`,
  );
}

/** Startup validation: fail loudly at load time, not on the first turn. */
export function validateCliPresence(): { path: string; source: CliSource } {
  return resolveCliWithSource();
}

/** For `/agy-doctor`: whether the pinned file is still the one recorded when it was placed. */
export async function pinnedCliCheck(): Promise<string> {
  let pin: PinnedCli | undefined;
  try {
    pin = pinnedCli();
  } catch (error) {
    return `pinned agy: ${error instanceof Error ? error.message : String(error)}`;
  }
  if (!pin) return `pinned agy: none (${pinnedCliPath()} absent); agy comes from ${process.env[CLI_ENV] ? CLI_ENV : "PATH"}`;
  const head = `pinned agy${process.env[CLI_ENV] ? ` (inactive: ${CLI_ENV} takes precedence)` : ""}: ${pin.path}${pin.version ? `, version ${pin.version} as recorded` : ""}${pin.source ? `, copied from ${pin.source}` : ""}`;
  if (!pin.sha256) return `${head}; no sha256 recorded, so the file is not checked`;
  try {
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(pin.path)) hash.update(chunk as Buffer);
    const actual = hash.digest("hex");
    return actual === pin.sha256.toLowerCase()
      ? `${head}; sha256 matches the record (${actual.slice(0, 16)}…)`
      : `${head}; sha256 DIFFERS from the record: ${actual} now, ${pin.sha256} recorded. The file changed after it was placed.`;
  } catch (error) {
    return `${head}; it cannot be read to check (${(error as NodeJS.ErrnoException).code ?? "error"})`;
  }
}

/**
 * The child environment. API-key routes are removed so the tether runs on the
 * linked subscription login it was asked to use, and agy's own updater stays
 * off (the tether never updates the official client behind the user's back).
 */
export function cliEnvironment(
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = { ...env };
  delete next.GEMINI_API_KEY;
  delete next.GOOGLE_API_KEY;
  next.AGY_CLI_DISABLE_AUTO_UPDATE = "true";
  return next;
}

/**
 * The one tether setting in the shared agy home. `toolPermission: strict` is
 * what makes agy ask before a Pi tool call runs, so the tether can answer that
 * request instead of the model executing it unobserved. It is the same for
 * every Pi process. The file is agy's, and agy itself does not create it in this
 * home: the tether creates it only when no entry exists (never replacing one),
 * and accepts an existing file only when it already sets strict. It never
 * rewrites an existing file; anything else stops with a diagnostic.
 */
export function preparePrivateConfig(): string {
  // Never follow a linked app-data directory out of the home.
  const dir = ensureAppDataDir();
  const settingsPath = join(dir, "settings.json");
  // Another process may create it between these steps; then its file is checked.
  if (!entryExists(settingsPath)) createExclusive(settingsPath, `${JSON.stringify({ toolPermission: "strict" }, null, 2)}\n`);
  checkSettings(settingsPath);
  return settingsPath;
}

function entryExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return false;
    throw settingsProblem(path, `cannot be inspected (${code ?? "unknown error"})`, error);
  }
}

/** Create `path` with `body` unless an entry already exists there (then do nothing). */
function createExclusive(path: string, body: string): void {
  const temporary = `${path}.pi-agy-tether-${process.pid}.tmp`;
  try {
    writeFileSync(temporary, body, { mode: 0o600, flag: "w" });
    try {
      linkSync(temporary, path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  } finally {
    rmSync(temporary, { force: true });
  }
}

function checkSettings(path: string): void {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    throw settingsProblem(path, `cannot be read (${(error as NodeJS.ErrnoException).code ?? "unknown error"})`, error);
  }
  let settings: unknown;
  try {
    settings = JSON.parse(text);
  } catch (error) {
    throw settingsProblem(path, "is not valid JSON", error);
  }
  if (!settings || typeof settings !== "object" || Array.isArray(settings))
    throw settingsProblem(path, "is not a JSON object");
  const current = (settings as Record<string, unknown>).toolPermission;
  if (current === "strict") return;
  throw settingsProblem(path, current === undefined
    ? "does not set toolPermission"
    : `sets toolPermission to ${JSON.stringify(current)}`);
}

function settingsProblem(path: string, problem: string, cause?: unknown): Error {
  return new Error(
    `agy's settings ${path} ${problem}. The tether needs "toolPermission": "strict" there so agy asks before each Pi tool call, and it never rewrites that file. Set that key yourself, or remove the file so the tether creates it with only that setting, then retry.`,
    cause === undefined ? undefined : { cause },
  );
}

/**
 * Block Antigravity's task and resource tools for one session. agy loads
 * workspace hooks from `<workspace>/.agents/hooks.json`
 * (https://antigravity.google/docs/hooks/), and every tether session runs in a
 * private workspace, so the hook stays per session and never lands in the
 * shared home where a session from another install or version would read it.
 */
export function writeWorkspaceHooks(workspace: string): string {
  const dir = join(workspace, ".agents");
  const settings = join(dir, "hooks.json");
  const script = fileURLToPath(new URL("./deny-core-tool.cjs", import.meta.url));
  const quote = (arg: string) => process.platform === "win32"
    ? `"${arg}"`
    : `'${arg.replaceAll("'", "'\\''")}'`;
  const config = `${JSON.stringify({
    "block-core-tools": {
      PreToolUse: [{
        matcher: "^(manage_task|list_resources|read_resource)$",
        hooks: [{ type: "command", command: `${quote(process.execPath)} ${quote(script)}` }],
      }],
    },
  }, null, 2)}\n`;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(settings, config, { mode: 0o600 });
  return settings;
}

export interface SpawnInput {
  cwd: string;
  agentName: string;
  sessionId: string;
  /** Absolute path agy writes its own diagnostics to. */
  logFile: string;
  signal?: AbortSignal;
}

export function spawnAgy(input: SpawnInput): ChildProcess {
  mkdirSync(sessionDir(input.sessionId), { recursive: true, mode: 0o700 });
  const args = [
    ...acpArgs(),
    "--log-file",
    input.logFile,
    "--agent",
    input.agentName,
    "--include-default-customizations=false",
  ];
  const proc = launch(args, {
    cwd: input.cwd,
    env: cliEnvironment(),
    stdio: ["pipe", "pipe", "pipe"],
    signal: input.signal,
  });
  // The child keeps its own diagnostics; the tether only scans the log.
  void chmodSync;
  return proc;
}

/** The private-home part of every `agy acp` invocation. */
function acpArgs(): string[] {
  return ["acp", "--app-data-dir", APP_DATA_NAME, "--gemini-dir", geminiDir()];
}

/**
 * Handshake-only process: the same private home and environment, no agent, no
 * session. Used to ask the build what it advertises before Pi registers models
 * (src/prompt-capabilities.ts).
 */
export function spawnAcpProbe(cwd: string): ChildProcess {
  // agy never starts in the home without the tether's strict settings file.
  preparePrivateConfig();
  return launch(acpArgs(), {
    cwd,
    env: cliEnvironment(),
    stdio: ["pipe", "pipe", "pipe"],
  });
}

/**
 * The vendor's terminal auth mode, aimed at the tether's agy home: agy saves
 * and later renews the login there itself. The user's own ~/.gemini is untouched.
 */
export function loginArgs(): string[] {
  const [acp, ...home] = acpArgs();
  return [acp, "--login", ...home];
}

export function spawnAgyLogin(cwd: string): ChildProcess {
  // agy never starts in the home without the tether's strict settings file.
  preparePrivateConfig();
  return launch(loginArgs(), {
    cwd,
    env: cliEnvironment(),
    stdio: ["pipe", "pipe", "pipe"],
  });
}

/** Bounded stderr capture for error messages; never returned as model output. */
export function captureStderr(proc: ChildProcess): () => string {
  let buffer = "";
  proc.stderr?.setEncoding("utf8");
  proc.stderr?.on("data", (chunk: string) => {
    buffer += chunk;
    if (buffer.length > 16_384) buffer = buffer.slice(-16_384);
  });
  return () => buffer.trim();
}

const stopping = new WeakSet<ChildProcess>();

export function forceKillProcess(proc: ChildProcess | undefined): void {
  if (!proc || proc.exitCode !== null || proc.signalCode || stopping.has(proc)) return;
  stopping.add(proc);
  // `killed` means a signal was sent (including by spawn's AbortSignal),
  // not that agy exited. The existing escalation still has to be armed.
  if (!proc.killed) {
    try {
      proc.kill("SIGTERM");
    } catch {
      /* already gone */
    }
  }
  const timer = setTimeout(() => {
    if (proc.exitCode !== null || proc.signalCode) return;
    try {
      proc.kill("SIGKILL");
    } catch {
      /* already gone */
    }
  }, 2_000);
  timer.unref?.();
}

const liveProcesses = new Set<ChildProcess>();
export function registerProcess(proc: ChildProcess): void {
  liveProcesses.add(proc);
  proc.once("exit", () => liveProcesses.delete(proc));
}
export async function stopProcess(proc: ChildProcess): Promise<void> {
  if (proc.exitCode !== null || proc.signalCode) return;
  // Observe exit before spawning a replacement or removing the runtime dir.
  const exited = proc.pid ? new Promise<void>(resolve => proc.once("exit", () => resolve())) : undefined;
  forceKillProcess(proc);
  await exited;
}

export async function killAllProcesses(): Promise<void> {
  await Promise.all([...liveProcesses].map(stopProcess));
}
