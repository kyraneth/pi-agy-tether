import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI): void {
  pi.on("message_update", ({ assistantMessageEvent }) => {
    const marker = process.env.SMOKE_USAGE_EXIT_MARKER;
    if (marker && assistantMessageEvent.type === "text_delta" && assistantMessageEvent.delta === marker) {
      pi.appendEntry("test:exit-checkpoint-ready");
      // Run Node's synchronous exit handlers, not Pi's session shutdown or
      // Node's beforeExit. The ACP request is still in flight.
      process.exit(0);
    }
  });
}
