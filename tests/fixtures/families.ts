import { familyRow } from "../../src/cli-catalog.js";

/** A catalog as agy could offer it, for tests only; the tether registers none of its own. */
export const TEST_FAMILIES = [
  { id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen", effortLevels: ["low", "medium", "high", "xhigh"] as const },
  { id: "gemini-4-neon", name: "Gemini 4 Neon", effortLevels: ["low", "medium", "high", "xhigh"] as const },
  { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", effortLevels: ["low", "medium", "high"] as const },
].map(family => familyRow({ ...family, effortLevels: [...family.effortLevels] }));
