/**
 * Pi tool calls that outlast agy's per-call limit.
 *
 * agy gives a Pi tool call 3 minutes. Its MCP documentation
 * (https://antigravity.google/docs/mcp, "MCP server timeouts") sets 180 s per
 * tool call. `timeoutSeconds` cannot raise it for a server declared on ACP
 * `session/new`, as the tether's is (google-antigravity/antigravity-cli#1701).
 * Measured on 1.5.30, counted from the moment the tether's MCP server receives
 * `tools/call` (1.6.0 and 1.6.1 time out the same call with the same
 * "timed out after 3m0s" error):
 * - agy cancels the call at 180.006 s and 179.984 s;
 * - MCP progress notifications every 30 s do not extend it;
 * - an answer at 178.1 s is accepted as the call's result.
 *
 * So a call Pi has not answered by ANSWER_BEFORE_MS gets an honest answer
 * instead of agy's false "failed". It says the tool is still running in Pi,
 * must not be run again, and that its result is fetched with the result-page
 * tool. Pi runs the tool once, and its real result reaches the model through
 * that handle.
 */

import type { HandoffResult } from "./handoff-broker.js";
import { PAGE_TOOL } from "./result-pages.js";

/** agy 1.5.30's per-call limit (documented 180 s; measured cancel at 179.98–180.01 s). */
export const AGY_CALL_LIMIT_MS = 180_000;

/** When an unanswered call gets its "still running" answer: an answer at 178.1 s was measured accepted. */
export const ANSWER_BEFORE_MS = 178_000;

function seconds(ms: number): string {
  return `${Math.max(0, Math.round(ms / 1000))} s`;
}

/**
 * Where Pi is with a call: running it; done with it (`pending`: Pi has its
 * outcome, success or error, and has not handed it over yet); or not started
 * (`queued`).
 */
export type PiCallState = "running" | "pending" | "queued";

/** The answer agy's call receives while its result has not reached the tether yet. */
export function stillRunningResult(tool: string, handle: string, elapsedMs: number, state: PiCallState): HandoffResult {
  const where = state === "running"
    ? `${tool} is still running in Pi (${seconds(elapsedMs)} so far). It has not failed.`
    : state === "pending"
    ? `${tool} is no longer running in Pi; Pi has its result (which may report success or an error) and has not handed it over yet.`
    : `${tool} has not started yet: Pi runs it after earlier tool calls if this turn continues. It has not failed.`;
  return {
    content: [{
      type: "text",
      text: `[${where} Do not call ${tool} again for this: it runs once. Its result is not ready yet. ` +
        `Waiting for it is part of this same call, not another tool action: call ${PAGE_TOOL} with ` +
        `{"handle":"${handle}","page":1} to wait for the result.]`,
    }],
  };
}

/** Answer to an identical repeat of a call whose result the model has not read: where that result is. */
export function repeatedCallResult(tool: string, handle: string, state: "ready" | PiCallState): HandoffResult {
  const where = state === "ready" ? "That call's result is ready"
    : state === "running" ? "That call is still running in Pi"
    : state === "pending" ? "That call is no longer running in Pi, and its result has not been handed over yet"
    : "That call has not started yet: Pi runs it after earlier tool calls if this turn continues";
  return {
    content: [{
      type: "text",
      text: `[This is the same ${tool} call you made earlier (handle ${handle}); it was not run again. ` +
        `${where}: read its result with ${PAGE_TOOL} {"handle":"${handle}","page":1}. To run ${tool} anew, read that result first, then call it again.]`,
    }],
  };
}
