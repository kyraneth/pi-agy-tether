/**
 * Pi extension entry point for pi-agy-tether.
 *
 * Registers a custom provider that routes LLM calls through Google's official
 * `agy acp` server (ACP / JSON-RPC over stdio), and gives agy Pi's tools through
 * the handoff broker so Pi remains the only tool executor and history owner.
 */

import { CONVERSATION_ENTRY, conversationRecord } from "./src/conversation-record.js";
import { registerApiDispatch } from "pi-tether-core/register";
import { registerTetherUsage } from "pi-tether-core/usage";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { streamViaAcp } from "./src/provider.js";
import { agyFamilies, agyModels, setAgyCatalog } from "./src/cli-catalog.js";
import { probeStartup, startupCatalog, writeCachedFamilies } from "./src/model-discovery.js";
import { registerLoginCommand } from "./src/login-command.js";
import { cliStatusLine, recordStatus, signInLines, writeSignInRecord } from "./src/cli-status.js";
import { killAllProcesses, pinnedCliCheck, validateCliPresence } from "./src/process-manager.js";
import { memoryGuardDoctor } from "./src/agy-memory.js";
import { startHandoffBroker, stopHandoffBroker } from "./src/handoff-broker.js";
import { cleanupRuntimeDir } from "./src/runtime-dir.js";
import { checkpointLiveUsage, closeOpeningUsage, forgetPiSession, noteRunBoundary, noteToolFinished, noteToolStarted, retireAllCliProcesses, runSettled } from "./src/cli-process.js";
import { rewriteOverflowMessage } from "./src/overflow.js";
import { piContext } from "./src/pi-context.js";
import type { ToolDefinition } from "./src/mcp-config.js";
import { PROVIDER_ID } from "./src/event-bridge.js";
import { errorCode, journalResultNotice, logTransportFact, strictTransport, transportDoctor, type ResultLossNotice } from "./src/degradations.js";
import { RESULT_PAGE_ENTRY, type ResultPageEvent } from "./src/result-pages.js";
import { PROMPT_TERMINAL_ENTRY, type RecordUsageObservation } from "./src/prompt-usage.js";
import {
  NATIVE_SEARCH_ENTRY, NATIVE_SEARCH_NOTICE, NATIVE_SEARCH_NOTICE_ENTRY, nativeSearchEnabled, nativeSearchLabel,
  type NativeSearchQuery, type NativeSearchSurface,
} from "./src/native-search.js";

process.on("exit", checkpointLiveUsage);
process.on("exit", killAllProcesses);
process.on("exit", () => void stopHandoffBroker());
process.on("exit", cleanupRuntimeDir);
process.on("beforeExit", () => {
  void retireAllCliProcesses("beforeExit");
});

/** The broker socket is started once, on the first request that needs tools. */
let handoffSocket: string | undefined;
let handoffSocketAttempted = false;
async function ensureHandoffSocket(): Promise<string> {
  if (handoffSocket) return handoffSocket;
  if (handoffSocketAttempted)
    throw new Error("agy tether handoff broker failed to start earlier in this process");
  handoffSocketAttempted = true;
  handoffSocket = await startHandoffBroker();
  return handoffSocket;
}

/**
 * Shown when a session starts with no agy models. A headless run that names an
 * agy model fails in Pi's model lookup before any session starts, so it only
 * sees Pi's "Model … not found".
 */
const NO_MODELS_NOTICE = "offers no models: agy did not return its model list (the tether's agy home may not be signed in, or agy could not start). Run /agy-login, then choose a model in /model.";

/** Deliver actionable events in the UI, or to stderr without a UI. */
function notifyPi(ctx: { hasUI: boolean; ui: { notify: (message: string, type: "warning") => void } } | undefined, message: string): void {
  if (ctx?.hasUI) ctx.ui.notify(`pi-agy-tether: ${message}`, "warning");
  else console.warn(`[pi-agy-tether] ${message}`);
}

export default async function (pi: ExtensionAPI) {
  let notify: (message: string) => void = (message) => notifyPi(undefined, message);
  let recordResultNotice: ((notice: ResultLossNotice) => void) | undefined;
  let recordResultPage: ((event: ResultPageEvent) => void) | undefined;
  let recordConversation: ((conversationId: string, agyVersion: string) => void) | undefined;
  // Pi runs an extension's handlers in registration order, awaiting each.
  // Core's usage recording stops journaling at session_shutdown, so the
  // tether's own shutdown (retire agy, wait for its exit, journal the steps it
  // wrote) is registered first and finishes while this session can still
  // record them.
  let onSessionShutdown: ((event: { type: string }, ctx: ExtensionContext) => Promise<void>) | undefined;
  pi.on("session_shutdown", async (event: { type: string }, ctx) => { await onSessionShutdown?.(event, ctx); });
  const { captureStepRecorder } = registerTetherUsage(pi, PROVIDER_ID);
  let search: NativeSearchSurface | undefined;
  let refreshLoginCatalog: ((signal: AbortSignal) => Promise<string[]>) | undefined;
  const displayNativeSearch = nativeSearchEnabled() && !strictTransport();
  if (displayNativeSearch) {
    pi.registerEntryRenderer(NATIVE_SEARCH_NOTICE_ENTRY, () => new Text(NATIVE_SEARCH_NOTICE, 1, 0));
    pi.registerEntryRenderer<NativeSearchQuery>(NATIVE_SEARCH_ENTRY, (entry) => entry.data ? new Text(nativeSearchLabel(entry.data), 1, 0) : undefined);
  }
  // Set once agy has been asked for its list; a missing binary has its own error.
  let catalogAsked = false;
  let noModelsNoticed = false;
  pi.on("session_start", (_event, ctx) => {
    notify = (message) => notifyPi(ctx, message);
    if (!noModelsNoticed && catalogAsked && agyFamilies().length === 0) {
      noModelsNoticed = true;
      notify(NO_MODELS_NOTICE);
    }
    const sessionId = ctx.sessionManager.getSessionId();
    const entries = ctx.sessionManager.getEntries();
    if (displayNativeSearch) {
      let announced = entries.some(entry => entry.type === "custom" && entry.customType === NATIVE_SEARCH_NOTICE_ENTRY &&
        (entry.data as { sessionId?: string } | undefined)?.sessionId === sessionId);
      const surface: NativeSearchSurface = {
        announce() {
          if (search !== surface || announced) return;
          announced = true;
          pi.appendEntry(NATIVE_SEARCH_NOTICE_ENTRY, { sessionId, message: NATIVE_SEARCH_NOTICE });
          if (!ctx.hasUI) console.warn(NATIVE_SEARCH_NOTICE);
        },
        record(entry) {
          if (search !== surface) return;
          pi.appendEntry(NATIVE_SEARCH_ENTRY, entry);
          if (!ctx.hasUI) console.warn(nativeSearchLabel(entry));
        },
      };
      search = surface;
    }
    recordResultNotice = (notice) => journalResultNotice((type, data) => pi.appendEntry(type, data), sessionId, notice);
    recordResultPage = (event) => {
      try {
        pi.appendEntry(RESULT_PAGE_ENTRY, { ...event, sessionId });
      } catch (error) {
        logTransportFact(`Pi's journal did not record a ${event.event} result-page event for ${event.tool} (error code ${errorCode(error)}); the transport log keeps it.`, { repeat: true });
      }
    };
    recordConversation = (conversationId, agyVersion) =>
      pi.appendEntry(CONVERSATION_ENTRY, conversationRecord(sessionId, conversationId, agyVersion));
  });

  pi.registerCommand("agy-doctor", {
    description: "Show the agy home and sign-in, transport, memory guard and diagnostic log settings",
    handler: async (_args, ctx) => {
      ctx.ui.notify(`${signInLines().join("\n")}\n${await pinnedCliCheck()}\n${transportDoctor()}\n${memoryGuardDoctor()}`, "info");
    },
  });

  try {
    const cli = validateCliPresence();
    recordStatus({ binary: cli.path, binarySource: cli.source });

    // Pi needs the rows before it lists or resolves a model, and agy keeps no
    // catalog on disk, so the first start asks the build once and later starts
    // read what it answered (src/model-discovery.ts).
    const startup = await startupCatalog();
    setAgyCatalog(startup.families);
    catalogAsked = true;

    // One journal route for agy usage observations, shared by chat turns and the image tool.
    const usageRecorder = (modelId: string): RecordUsageObservation => {
      const recordStep = captureStepRecorder();
      const model = { id: modelId };
      return observation => {
        const { conversationId, baselineIdx, phase, purpose, confidence, rows, acpContextTokens, acpTerminalUsage } = observation;
        if (observation.unattached) {
          // An ACP terminal no Pi message carries: its cumulative counters, kept as evidence, never summed with steps.
          pi.appendEntry(PROMPT_TERMINAL_ENTRY, {
            conversationId, purpose, model: model.id, acpTerminalUsage: acpTerminalUsage ?? null,
            databaseReadable: observation.databaseReadable, agyVersion: confidence.agyVersion,
            versionVerified: confidence.versionVerified, reason: confidence.reason,
          });
          return;
        }
        for (const { origin, ...row } of rows) {
          const { input, output, cacheRead, cacheWrite } = row;
          const totalTokens = input === null || output === null || cacheRead === null || cacheWrite === null
            ? null : input + output + cacheRead + cacheWrite;
          const receipt = recordStep({
            ...row, model: model.id, totalTokens, basis: "agy-step-db", versionVerified: confidence.versionVerified,
            reason: [confidence.reason, purpose === "staged" ? "hidden turn staging Pi's history" : purpose === "verify" ? "hidden marker turn checking agy loaded the tether's agent" : null, baselineIdx === null && purpose !== "between" ? "prompt baseline unreadable" : null,
              origin?.stepIdx === row.idx && origin.conversationId === conversationId ? null : "step origin unconfirmed",
              totalTokens === null ? "step counters undecodable" : null].filter(Boolean).join("; ") || null,
            source: { conversationId }, unboundTurn: baselineIdx === null,
            reconciliation: { phase, purpose, baselineIdx, origin, agyVersion: confidence.agyVersion, acpContextTokens,
              ...(acpTerminalUsage ? { acpTerminalUsage } : {}), ...confidence.reconciliation },
          });
          // Core answers with a receipt instead of throwing. "rejected" wrote
          // nothing: fail this row so a later observation records it.
          // "unknown" may already be in Pi's journal (an append threw), so it is
          // never written again; the uncertainty is logged instead.
          if (receipt?.acceptance === "rejected")
            throw Object.assign(new Error("Pi's journal refused this agy usage step"), { code: "STEP_REJECTED" });
          if (receipt?.acceptance === "unknown")
            logTransportFact(`Pi's journal may or may not have recorded agy usage step ${row.idx} (${phase}); it is not written again, so it is never duplicated.`, { repeat: true });
        }
      };
    };

    const streamFn = (
      model: Parameters<typeof streamViaAcp>[0],
      context: Parameters<typeof streamViaAcp>[1],
      options?: Parameters<typeof streamViaAcp>[2],
    ) => {
      return streamViaAcp(model, context, {
        ...options,
        notify,
        recordResultNotice,
        recordResultPage,
        recordConversation,
        recordUsageObservation: usageRecorder(model.id),
        search,
        prepareMcp: async (effectiveContext) => {
          const toolDefs: ToolDefinition[] = piContext(effectiveContext).tools.map(
            (t: any) => ({
              name: t.name,
              description: t.description,
              inputSchema: t.parameters,
            }),
          );
          return {
            tools: toolDefs,
            handoffSocket: toolDefs.length ? await ensureHandoffSocket() : "",
          };
        },
      });
    };

    const providerConfig = (models: any[]) => ({
      baseUrl: "pi-agy-tether",
      apiKey: "unused",
      api: PROVIDER_ID,
      models,
      streamSimple: streamFn,
    });

    // Pi's provider catalog and its legacy api dispatch are separate registries;
    // print mode and nested agent loops take the second one.
    registerApiDispatch(PROVIDER_ID, streamFn);

    // Image input is Pi-visible model metadata, so it is declared from the
    // installed build's own ACP answer: text-only until that handshake says the
    // build accepts images.
    pi.registerProvider(PROVIDER_ID, providerConfig(agyModels({ images: startup.image })));
    refreshLoginCatalog = async signal => {
      await retireAllCliProcesses("agy-login");
      const { families, image } = await probeStartup(true, signal);
      signal.throwIfAborted();
      if (families.length) {
        setAgyCatalog(families);
        writeCachedFamilies(families);
        pi.registerProvider(PROVIDER_ID, providerConfig(agyModels({ images: image })));
      }
      return families.map(family => family.id);
    };
    if (startup.image === undefined) {
      void probeStartup(false).then(({ image }) => {
        if (image)
          pi.registerProvider(PROVIDER_ID, providerConfig(agyModels({ images: true })));
      });
    }

    // Pi's own overflow recovery needs its recognized prefix.
    (pi.on as any)("message_end", (event: any, ctx: any) =>
      rewriteOverflowMessage(
        event?.message ?? {},
        PROVIDER_ID,
        ctx?.model?.provider,
      ),
    );

    // Pi's cache refresher would send a real extra turn through agy; decline
    // refreshes for this provider only (other providers keep their decision).
    pi.on("cache_warming_decision", (_event, ctx) => {
      if (ctx.model?.provider === PROVIDER_ID) return { action: "stop" as const };
    });

    if (process.env.PI_AGY_TETHER_IMAGE_TOOL === "1") {
      const { registerImageTool } = await import("./src/image-tool.js");
      registerImageTool(pi, usageRecorder);
    }

    pi.registerCommand("agy-cli", {
      description:
        "Show the agy ACP session facts: client version, loaded agent marker, offered models, agy home and sign-in",
      handler: async (_args, ctx) => {
        ctx.ui.notify(cliStatusLine(), "info");
      },
    });

    pi.on("session_start", async (_event, ctx) => {
      await retireAllCliProcesses("session_start");
      noteRunBoundary(ctx.sessionManager.getSessionId());
    });
    // Pi's own evidence that a tool ran in the current run (retry decisions).
    pi.on("tool_execution_start", (_event, ctx) => noteToolStarted(ctx.sessionManager.getSessionId()));
    const retire = async (event: { type: string }) => {
      await retireAllCliProcesses(event.type);
    };
    pi.on("model_select", retire);
    // Pi routes its tool-less summarization request through the provider.
    // The changed request opens a fresh agy session; once Pi commits its
    // summary, discard all ACP state and import only the compacted projection.
    pi.on("session_compact", retire);
    // Once Pi's run has fully settled (no retry, compaction or continuation
    // follows), a prompt still waiting on one of its tool calls is never continued.
    pi.on("agent_settled", (_event, ctx) => runSettled(ctx.sessionManager.getSessionId()));
    // A call Pi finished is no longer described to agy as running.
    pi.on("tool_execution_end", (event: { toolCallId: string }, ctx) => noteToolFinished(ctx.sessionManager.getSessionId(), event.toolCallId));
    pi.on("session_tree", retire);
    onSessionShutdown = async (event: { type: string }, ctx) => {
      await retire(event);
      forgetPiSession(ctx.sessionManager.getSessionId());
      await killAllProcesses();
      // Every agy has exited (its last database write is done): journal what
      // an open still in progress received, while this Pi session is active.
      closeOpeningUsage();
      await stopHandoffBroker();
    };
  } catch (err) {
    notify(err instanceof Error ? err.message : String(err));
    console.error(`[pi-agy-tether] Failed to register provider:`, err);
  }

  registerLoginCommand(pi, async (account, signal) => {
    // Never carry an account/model observation from an earlier login forward.
    writeSignInRecord(account);
    recordStatus({ offeredModels: undefined, signedIn: undefined, plan: undefined });
    const offeredModels = await refreshLoginCatalog?.(signal) ?? [];
    recordStatus({ offeredModels });
    return [
      account ? `agy signed in as ${account}.` : "agy completed sign-in but did not report an account name.",
      `Offered models: ${offeredModels.length ? offeredModels.join(", ") : "not observed; see /agy-cli after starting an agy model"}`,
    ].join("\n");
  });
}
