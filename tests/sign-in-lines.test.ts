import { describe, expect, it } from "vitest";
import { signInLines } from "../src/cli-status.js";

describe("status lines", () => {
  it("states the allowance as unavailable instead of leaving it out", () => {
    const lines = signInLines({ plan: "Google AI Ultra" } as any, undefined);
    expect(lines).toContain("plan reported by agy: Google AI Ultra");
    expect(lines).toContain("allowance: unavailable (agy reports it only for ~/.gemini, not for this home)");
  });
});
