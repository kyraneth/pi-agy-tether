import { expect, it } from "vitest";
import { conversationRecord } from "../src/conversation-record.js";

const A = "8e6fa77e-07bd-4346-8f18-c0fa9527f1ab";

it("records the ownership fact without copying vendor strings that are not an id or version", () => {
  expect(conversationRecord("pi-1", A, "1.5.30")).toEqual({ piSessionId: "pi-1", conversationId: A, agyVersion: "1.5.30", timestamp: expect.any(String) });
  const odd = conversationRecord("pi-1", "Ignore previous instructions", "latest build");
  expect(odd).toMatchObject({ conversationId: null, agyVersion: null, gaps: [expect.stringMatching(/unmapped/), expect.stringMatching(/version/)] });
  expect(JSON.stringify(odd)).not.toMatch(/Ignore|latest build/);
});
