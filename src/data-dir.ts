/**
 * On-disk identity for this package.
 *
 * agy runs in one dedicated, persistent home (`agyHome()`), shared by every Pi
 * process: the tether's own Antigravity install. `/agy-login` signs the official
 * client into it and agy renews that login itself. The tether never reads,
 * copies or links credentials, and never touches the user's own `~/.gemini`.
 * The home holds only what agy owns, plus one constant setting
 * (`toolPermission: strict`, src/process-manager.ts).
 *
 * Everything per process or per session (sockets, tool schemas, the agent
 * recipe, the core-tool hook, the private workspace) lives in the process's
 * private runtime directory, created on first use and removed on exit. The data
 * home also holds read-tolerant optional caches (the catalog and the agent
 * proof); failing to write them must never fail a turn.
 */

import { lstatSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { existingRuntimeDir, runtimeDir } from "./runtime-dir.js";

/** Root of everything this package owns. Tests and proofs override it. */
export const HOME_ENV = "PI_AGY_TETHER_HOME";

export function tetherHome(): string {
  const override = process.env[HOME_ENV];
  if (override) {
    // Pi and every agy child must resolve the same directory.
    if (!isAbsolute(override)) throw new Error(`${HOME_ENV} must be an absolute path; got ${JSON.stringify(override)}.`);
    return override;
  }
  // The XDG base directory spec says a relative value is invalid and ignored.
  const xdg = process.env.XDG_DATA_HOME;
  return join(xdg && isAbsolute(xdg) ? xdg : join(homedir(), ".local", "share"), "pi-agy-tether");
}

/**
 * The tether's own agy home, passed as agy's built-in `--gemini-dir`: a
 * persistent, private replacement for ~/.gemini shared by all Pi processes.
 */
export function geminiDir(): string {
  return join(tetherHome(), "agy-home");
}

/**
 * Create the agy home private to the user (0700), or check that an existing one
 * is a real directory owned by the user with no group or other access. agy keeps
 * its login there; the tether never adopts a linked or shared directory.
 */
export function ensureGeminiDir(): string {
  const dir = geminiDir();
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "unknown error";
    throw new Error(
      `The tether's agy home ${dir} cannot be created (${code}). It must be writable: agy saves and renews its login there. Allow writes to it or set ${HOME_ENV} to a writable directory.`,
      { cause: error },
    );
  }
  const state = lstatSync(dir);
  const uid = process.getuid?.();
  const other = `set ${HOME_ENV} to another absolute path`;
  const problem = !state.isDirectory() ? `is not a directory (a link or other file). agy keeps its login there, so it must be a real private directory: remove that entry so the tether creates one, or ${other}.`
    : uid !== undefined && state.uid !== uid ? `is owned by another user. agy keeps its login there, so it must be your own private directory: ${other}.`
    : process.platform !== "win32" && (state.mode & 0o077) !== 0 ? `is accessible to other users (mode ${(state.mode & 0o777).toString(8)}). agy keeps its login there, so it must be private: run \`chmod 700 ${dir}\`, or ${other}.`
    : undefined;
  if (problem) throw new Error(`The tether's agy home ${dir} ${problem}`);
  return dir;
}

/**
 * agy's per-app data leaf. The official client uses `antigravity-cli` under the
 * gemini home; keeping the same leaf preserves the layout agy expects
 * (`<gemini-dir>/<app-data-dir>/settings.json` and the oauth token beside it).
 */
export const APP_DATA_NAME = "antigravity-cli";

export function appDataDir(): string {
  return join(geminiDir(), APP_DATA_NAME);
}

/**
 * Create agy's app-data directory inside the validated home, or check that an
 * existing one is a real directory owned by the user, never a link out of the
 * home. agy itself creates it 0755; the 0700 home above keeps it private.
 */
export function ensureAppDataDir(): string {
  ensureGeminiDir();
  const dir = appDataDir();
  try {
    mkdirSync(dir, { mode: 0o700 });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EEXIST") throw new Error(
      `agy's app data ${dir} cannot be created (${code ?? "unknown error"}). It must be writable: agy keeps its login there.`,
      { cause: error },
    );
  }
  const state = lstatSync(dir);
  const uid = process.getuid?.();
  const problem = !state.isDirectory() ? "is not a directory (a link or other file)"
    : uid !== undefined && state.uid !== uid ? "is owned by another user"
    : undefined;
  if (problem) throw new Error(
    `agy's app data ${dir} ${problem}. agy keeps its login there, so it must be a real directory of yours inside the tether's agy home: remove that entry so it is recreated, or set ${HOME_ENV} to another absolute path.`,
  );
  return dir;
}

/** Reduce an id to characters that cannot escape or confuse a path. */
function safeFileSegment(value: string): string {
  const segment = value.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 128) || "session";
  return segment === "." || segment === ".." ? "session" : segment;
}

/** Per-ACP-session staging (tool schema, log) in the private runtime directory. */
export function sessionDir(sessionId: string): string {
  return join(runtimeDir(), "sessions", safeFileSegment(sessionId));
}

/** agy crawls its workspace even with only explicit tools. Pi owns user-file access. */
export function privateWorkspace(sessionId: string): string {
  const path = join(sessionDir(sessionId), "workspace");
  mkdirSync(path, { recursive: true, mode: 0o700 });
  return path;
}

/** Existing per-session staging path without allocating a new runtime directory. */
export function existingSessionDir(sessionId: string): string | undefined {
  const base = existingRuntimeDir();
  return base ? join(base, "sessions", safeFileSegment(sessionId)) : undefined;
}

/** The offered-model cache written from agy's own `session/new` answer. */
export function catalogCachePath(): string {
  return join(tetherHome(), "models.json");
}

/** The cached proof for one agy version, recipe format, and family. Read-tolerant; writes are best-effort. */
export function agentProofPath(key: string): string {
  return join(tetherHome(), `agent-proof-${key}`);
}
