import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  guardResultImages,
  imageLimitFor, journalResultNotice, outgoingTextBytes, RESULT_NOTICE_ENTRY, resultLossNotices, transportDoctor, undeliveredResult,
} from "../src/degradations.js";
import { PAGE_BYTES, ResultPages } from "../src/result-pages.js";

const image = (bytes: number, mimeType = "image/jpeg") =>
  ({ type: "image" as const, data: Buffer.alloc(bytes, 1).toString("base64"), mimeType });
const label = { type: "text" as const, text: "Read image file [image/jpeg]" };
const text = (block: unknown) => (block as { text: string }).text;

describe("images in tool results", () => {
  it("passes text-only results through untouched", () => {
    const result = { content: [{ type: "text" as const, text: "plain" }] };
    expect(guardResultImages("1.5.30", "read", result).result).toBe(result);
    expect(guardResultImages("1.5.30", "read", result).notices).toEqual([]);
  });

  it("keeps images agy 1.5.30 delivers: up to 10,240 decoded bytes", () => {
    const result = { content: [label, image(10_240), image(1)] };
    expect(guardResultImages("1.5.30", "read", result)).toEqual({ result, notices: [] });
  });

  it("removes a withheld image and puts one plain line first", () => {
    const { result, notices } = guardResultImages("1.5.30", "read", { content: [label, image(330_096)], isError: false });
    expect(result.isError).toBe(false);
    expect(result.content).toEqual([{ type: "text", text:
      "[Image not delivered: this tool result contained an image of 330,096 bytes, but agy shows the model only images of up to 10,240 bytes. " +
      "You have not seen it. Do not describe it or claim any visual inspection of it; say that you could not see it.]" }, label]);
    expect(notices).toEqual([{
      surface: "screen", tool: "read",
      message: "agy 1.5.30 cannot show the model read's 330,096-byte image (limit 10,240 bytes); agy's answer with that result leaves it out and says the model has not seen it. Pi kept the full result.",
      image: { bytes: 330_096, mimeType: "image/jpeg", agyVersion: "1.5.30", delivery: "withheld", limitBytes: 10_240, limitMeasuredOn: "1.5.30", limitVerified: true },
    }]);
  });

  it("keeps fitting images and the error flag beside withheld ones, with a fact per withheld image", () => {
    const small = image(10_240, "image/png");
    const { result, notices } = guardResultImages("1.5.30", "read", { content: [label, image(10_241), small, image(11_429)], isError: true });
    expect(result.isError).toBe(true);
    expect(result.content.slice(1)).toEqual([label, small]);
    expect(text(result.content[0])).toMatch(/^\[Image not delivered: this tool result contained 2 images \(10,241, 11,429 bytes\), .* You have not seen them\./);
    expect(notices.map(notice => notice.image?.bytes)).toEqual([10_241, 11_429]);
  });

  it("keeps the line bounded however many images are withheld", () => {
    const { result, notices } = guardResultImages("1.5.30", "read", { content: Array.from({ length: 39 }, () => image(10_241)) });
    expect(result.content).toHaveLength(1);
    expect(text(result.content[0])).toContain("39 images (399,399 bytes in total)");
    expect(outgoingTextBytes(result)).toBeLessThan(400);
    expect(notices).toHaveLength(39);
  });

  it.each(["1.5.12", "1.6.0", "1.6.1", "1.6.2", "2.0.0", "unknown"])("on %s removes over-cap images under the newest measured cap, and says whether that cap was measured on it", version => {
    const a = image(100), b = image(10_241);
    const { result, notices } = guardResultImages(version, "read", { content: [a, label, b] });
    expect(result.content.slice(1)).toEqual([a, label]);
    expect(text(result.content[0])).toMatch(/^\[Image not delivered: this tool result contained an image of 10,241 bytes, but agy shows the model only images of up to 10,240 bytes\. You have not seen it\./);
    const measured = version === "1.6.0" || version === "1.6.1";
    expect(notices.map(n => n.image)).toEqual([{ bytes: 10_241, mimeType: "image/jpeg", agyVersion: version, delivery: "withheld",
      limitBytes: 10_240, limitMeasuredOn: measured ? version : "1.6.1", limitVerified: measured }]);
    expect(notices[0]!.message).toBe(`agy ${version} cannot show the model read's 10,241-byte image (limit 10,240 bytes${measured ? "" : `, last measured on agy 1.6.1; unverified for ${version}`}); agy's answer with that result leaves it out and says the model has not seen it. Pi kept the full result.`);
  });

  it("names every measured version in /agy-doctor's image line", () => {
    expect(transportDoctor()).toContain("agy 1.5.30, 1.6.0 and 1.6.1 show the model images in tool results only up to 10,240 bytes; a larger image is removed");
  });

  it("inherits the newest measured cap by version order, not table order", () => {
    expect(imageLimitFor("9.9.9", new Map([["1.10.0", 7], ["1.9.0", 5]]))).toEqual({ bytes: 7, measuredOn: "1.10.0", verified: false });
    expect(imageLimitFor("1.9.0", new Map([["1.10.0", 7], ["1.9.0", 5]]))).toEqual({ bytes: 5, measuredOn: "1.9.0", verified: true });
  });

  it("states a whole result as not delivered within the page budget", () => {
    const original = { content: [{ type: "text" as const, text: "x".repeat(50_000) }, image(10_241), image(9)], isError: true };
    const refused = undeliveredResult(original);
    expect(refused.isError).toBe(true);
    expect(refused.content).toHaveLength(1);
    expect(text(refused.content[0])).toMatch(/^\[Result not delivered: this tool result \(50,000 bytes of text and 2 images\) .* You have not seen any of it;/);
    expect(outgoingTextBytes(refused)).toBeLessThan(PAGE_BYTES);
  });

  it("keeps free-form metadata out of the model-facing line", () => {
    const mime = `image/png; description="${"d".repeat(10_240)}"`;
    const { result, notices } = guardResultImages("1.5.30", "x".repeat(10_240), { content: [image(10_241, mime)] });
    expect(outgoingTextBytes(result)).toBeLessThan(400);
    expect(text(result.content[0])).not.toMatch(/xxxx|dddd|1\.5\.30/);
    expect(notices[0]!.image!.mimeType).toBe(mime);
  });

  it("keeps the whole notice on page 1 even when the tool name would crowd it out", () => {
    const pages = new ResultPages();
    const guarded = guardResultImages("1.5.30", "read", { content: [{ type: "text", text: "t".repeat(20_000) }, image(10_241)] }).result;
    const warning = text(guarded.content[0]);
    const keep = Buffer.byteLength(warning);
    const named = pages.page("read", "c1", guarded as any, keep)!;
    expect(text(named.first.content[0]).startsWith(warning)).toBe(true);
    expect(text(named.first.content[0])).toContain("[read result page 1 of");
    const huge = "r".repeat(10_000);
    const generic = pages.page(huge, "c2", guarded as any, keep)!;
    const first = text(generic.first.content[0]);
    expect(Buffer.byteLength(first)).toBeLessThanOrEqual(PAGE_BYTES);
    expect(first.startsWith(warning)).toBe(true);
    expect(first).toContain("[tool result page 1 of");
    expect(first).not.toContain("rrrr");
  });

  it("no longer reports image results as a generic logged uncertainty", () => {
    expect([...resultLossNotices("1.5.30", "read", { content: [label, image(330_096)] })]).toEqual([]);
  });
});

describe("result notices in Pi's journal", () => {
  let home: string;
  beforeEach(() => { home = mkdtempSync(join(tmpdir(), "agy-notice-")); vi.stubEnv("PI_AGY_TETHER_HOME", home); });
  afterEach(() => { vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }); });
  const notice = { surface: "screen" as const, tool: "read", message: "m",
    image: { bytes: 10_241, mimeType: "image/png", agyVersion: "1.5.30", delivery: "withheld" as const, limitBytes: 10_240, limitMeasuredOn: "1.5.30", limitVerified: true } };

  it("appends the notice with its session and no image data", () => {
    const append = vi.fn();
    journalResultNotice(append, "s1", notice);
    expect(append).toHaveBeenCalledExactlyOnceWith(RESULT_NOTICE_ENTRY, { ...notice, sessionId: "s1" });
  });

  it("logs a failed write by error code only and does not throw", () => {
    const append = vi.fn(() => { throw Object.assign(new Error("PRIVATE-DETAIL"), { code: "ENOSPC" }); });
    expect(() => journalResultNotice(append, "s1", notice)).not.toThrow();
    const log = readFileSync(join(home, "transport.log"), "utf8");
    expect(log).toContain("error code ENOSPC");
    expect(log).not.toContain("PRIVATE-DETAIL");
  });
});
