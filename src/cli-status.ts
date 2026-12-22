import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { geminiDir, tetherHome } from "./data-dir.js";

/**
 * What the last ACP session established, for the `agy-cli` status command.
 *
 * The handshake is observed live; the proof records whether the marker
 * was verified here or reused for this client version, recipe format, and family.
 */

export interface CliStatus {
  binary?: string;
  /** Where the last launched agy came from (startup's resolution until then). `env`: PI_AGY_TETHER_CLI; `pinned`: agy-cli.json; `path`: PATH. */
  binarySource?: "env" | "pinned" | "path";
  agentVersion?: string;
  agentName?: string;
  agentProof?: "marker" | "cached";
  offeredModels?: string[];
  configured?: { model: string; effort: string };
  /** true: agy accepted the agy home's login; false: it answered "Authentication required". */
  signedIn?: boolean;
  /** The subscription tier agy names in `session/new` (`_meta.antigravity.tier.name`). */
  plan?: string;
  lastRetirement?: string[];
  lastError?: string;
}

const status: CliStatus = {};

export function recordStatus(patch: Partial<CliStatus>): void {
  Object.assign(status, patch);
}

export function cliStatus(): CliStatus {
  return { ...status };
}

export function resetStatusForTests(): void {
  for (const key of Object.keys(status)) delete (status as any)[key];
}

/**
 * The account agy printed ("Logged in as ...") at the last `/agy-login` into the
 * agy home. agy's ACP does not name the account later, so the tether keeps this
 * one nonsecret statement, labelled as what agy said and when.
 */
export interface SignInRecord {
  account?: string;
  at: string;
}

export function signInRecordPath(): string {
  return join(tetherHome(), "agy-home-sign-in.json");
}

export function writeSignInRecord(account: string | undefined, at = new Date()): void {
  const path = signInRecordPath();
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(temporary, `${JSON.stringify({ account, at: at.toISOString() })}\n`, { mode: 0o600 });
    renameSync(temporary, path);
  } catch {
    /* status only: a missing record shows "not recorded" */
  }
}

export function readSignInRecord(): SignInRecord | undefined {
  try {
    const value = JSON.parse(readFileSync(signInRecordPath(), "utf8"));
    if (value && typeof value.at === "string")
      return { at: value.at, ...(typeof value.account === "string" ? { account: value.account } : {}) };
  } catch {
    /* absent or unreadable */
  }
  return undefined;
}

/** Which agy home the tether uses and what agy said about its login. */
export function signInLines(s: CliStatus = cliStatus(), record = readSignInRecord()): string[] {
  return [
    `agy home: ${geminiDir()}`,
    `login: ${s.signedIn === true ? "accepted by agy in this Pi process"
      : s.signedIn === false ? "agy reported authentication required; run /agy-login"
      : "not observed in this Pi process yet"}`,
    `plan reported by agy: ${s.plan ?? "not observed"}`,
    // `agy usage` reads only ~/.gemini, never the tether's home, so the tether never runs it.
    "allowance: unavailable (agy reports it only for ~/.gemini, not for this home)",
    `account agy reported at the last /agy-login: ${record
      ? `${record.account ?? "agy did not name an account"} (${record.at})`
      : "not recorded; run /agy-login to sign this home in"}`,
  ];
}

/** One human-readable block for `agy-cli`. */
export function cliStatusLine(s: CliStatus = cliStatus()): string {
  const lines = [
    `binary (last launch, or startup until one): ${s.binary ?? "unknown"}${s.binarySource ? ` (${{ env: "from PI_AGY_TETHER_CLI", pinned: "pinned copy", path: "found on PATH" }[s.binarySource]})` : ""}`,
    `agy acp: ${s.agentVersion ?? "not observed in this Pi process yet"}`,
    `agent: ${s.agentName ?? "not observed"}${s.agentProof ? ` (${s.agentProof === "marker" ? "marker verified" : "cached proof"})` : ""}`,
    `offered models: ${s.offeredModels?.length ? s.offeredModels.join(", ") : "not observed"}`,
    `configured: ${s.configured ? `${s.configured.model} / effort ${s.configured.effort}` : "not observed"}`,
    ...signInLines(s),
  ];
  if (s.lastRetirement?.length) lines.push(`last retirement: ${s.lastRetirement.join(", ")}`);
  if (s.lastError) lines.push(`last error: ${s.lastError}`);
  return lines.join("\n");
}
