import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { PromptUsage } from '../src/prompt-usage.js';

const session = '54321000-0000-4000-a000-000000000001';
const readName = 'mcp_pi_read';
const witness = (toolCallId: string) => ({ toolCallId, toolName: readName });
// All test payload lengths and scalar values fit in a one-byte varint.
const scalar = (field: number, value: number) => [field << 3, value];
const bytes = (field: number, data: number[]) => {
  const tag = (field << 3) | 2;
  return [...(tag < 128 ? [tag] : [(tag & 127) | 128, tag >>> 7]), data.length, ...data];
};
const str = (field: number, text: string) => bytes(field, [...Buffer.from(text)]);
const origin = (idx: number, execution: number) =>
  bytes(20, [...scalar(2, idx), ...scalar(3, execution), ...str(4, session)]);
const spend = (input: number, output: number) => bytes(9, [...scalar(2, input), ...scalar(3, output)]);

function dbCase(run: (prompt: PromptUsage, insert: (idx: number, kind: number, data: number[]) => void) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'sol-agy85-closure2-'));
  mkdirSync(join(dir, 'conversations'));
  const db = new DatabaseSync(join(dir, 'conversations', `${session}.db`));
  try {
    db.exec('CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB)');
    const stmt = db.prepare('INSERT INTO steps VALUES(?, ?, ?)');
    run(PromptUsage.begin(dir, session, '1.5.23'), (idx, kind, data) => {
      stmt.run(idx, kind, Buffer.from(data));
    });
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
}

it('rejects a tool row of the wrong name even when the ID, execution, and occupancy agree', () => dbCase((p, insert) => {
  insert(3, 15, [...origin(3, 5), ...spend(65, 10)]);
  insert(4, 132, [...origin(4, 5), ...bytes(4, [...str(1, 'a'), ...str(2, 'mcp_pi_grep')])]);
  expect(p.handoff(75, witness('a')).present).toBe(false);
}));

it('rejects a tool row with a different source index even when its ID, name, and execution agree', () => dbCase((p, insert) => {
  insert(3, 15, [...origin(3, 5), ...spend(65, 10)]);
  insert(4, 132, [...origin(7, 5), ...bytes(4, [...str(1, 'a'), ...str(2, readName)])]);
  expect(p.handoff(75, witness('a')).present).toBe(false);
}));

it('cannot report complete terminal spend when a corrupt earlier row can mask missing terminal spend', () => dbCase((p, insert) => {
  insert(3, 15, origin(3, 5)); // 75 actual tokens, but usage metadata is unreadable.
  insert(4, 132, [...origin(4, 5), ...bytes(4, [...str(1, 'a'), ...str(2, readName)])]);
  expect(p.handoff(75, witness('a')).present).toBe(false);
  // Index 5 is a not-yet-visible internal inference with 30 input and 5 output.
  // The visible latest inference agrees with usage_update.used, but it does not prove interval completeness.
  insert(6, 15, [...origin(6, 7), ...spend(85, 5)]);
  const terminal = p.terminal({ inputTokens: 180, outputTokens: 20, totalTokens: 200 }, 90);
  expect(terminal).toMatchObject({ present: true, input: 85, output: 5, totalTokens: 90,
    confidence: { reason: expect.stringMatching(/did not reconcile/),
      reconciliation: { prompt: { agyStep: { totalTokens: 90 }, acp: { totalTokens: 200 }, unreadableOccupancy: 75 } } } });
}));

it('does not silently select one row when a duplicate ID is legible but its tool name is malformed', () => dbCase((p, insert) => {
  insert(3, 15, [...origin(3, 5), ...spend(65, 10)]);
  insert(4, 132, [...origin(4, 5), ...bytes(4, [...str(1, 'a'), ...str(2, readName)])]);
  insert(5, 132, [...origin(5, 5), ...bytes(4, [...str(1, 'a'), ...scalar(2, 1)])]);
  expect(p.handoff(75, witness('a')).present).toBe(false);
}));

it('keeps a legible duplicate ID when the rest of the protobuf is truncated', () => dbCase((p, insert) => {
  insert(3, 15, [...origin(3, 5), ...spend(65, 10)]);
  insert(4, 132, [...origin(4, 5), ...bytes(4, [...str(1, 'a'), ...str(2, readName)])]);
  insert(5, 132, [...origin(5, 5), ...bytes(4, [...str(1, 'a'), 0x12, 0x09, 0x61])]);
  expect(p.handoff(75, witness('a')).present).toBe(false);
}));

it.each([6, 7])('does not use a corrupt anchored row to hide a terminal gap (execution %s)', execution => dbCase((p, insert) => {
  insert(3, 15, origin(3, 5)); // Its counters are not readable, but the boundary is real.
  insert(4, 132, [...origin(4, 5), ...bytes(4, [...str(1, 'a'), ...str(2, readName)])]);
  // When the execution is consecutive, the total still has a hole. When it
  // skips, a misleading ACP occupancy must not hide that structural gap.
  expect(p.handoff(execution === 6 ? 75 : 110, witness('a')).present).toBe(false);
  insert(6, 15, [...origin(6, execution), ...spend(85, 5)]);
  expect(p.terminal({ inputTokens: 180, outputTokens: 20, totalTokens: 200 }, 90)).toMatchObject({
    present: true, totalTokens: 90, confidence: { reason: expect.stringMatching(/did not reconcile/) },
  });
}));
