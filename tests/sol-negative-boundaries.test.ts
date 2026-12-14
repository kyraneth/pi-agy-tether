import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { it, expect } from 'vitest';
import { PromptUsage } from '../src/prompt-usage.js';
import { pbInference, pbTool } from './fixtures/usage-witness.js';

// Synthetic usage metadata only; no vendor content or credentials.
const id = '54321000-0000-4000-a000-000000000001';
function cases(run: (p: PromptUsage, insert: (idx: number, input: number, output: number) => void, db: DatabaseSync) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'sol-usage-boundaries-'));
  mkdirSync(join(dir, 'conversations'));
  const db = new DatabaseSync(join(dir, 'conversations', `${id}.db`));
  try {
    db.exec('CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB)');
    const insert = (idx: number, input: number, output: number) => db.prepare('INSERT INTO steps VALUES(?, 15, ?)').run(idx, Buffer.from([0x4a, 4, 0x10, input, 0x18, output]));
    const prompt = PromptUsage.begin(dir, id, '1.5.23');
    // The known first handoff has a real witness; the fault cases that follow
    // still provide no witness and make exactly the original assertions.
    const add = db.prepare('INSERT INTO steps VALUES(?, ?, ?)');
    add.run(3, 15, pbInference(3, 1, '4a0410461805', id));
    add.run(4, 132, pbTool(4, 1, 'a', 'r', id));
    expect(prompt.handoff(75, { toolCallId: 'a', toolName: 'r' })).toMatchObject({ present: true, input: 70, output: 5 });
    run(prompt, insert, db);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
}

it('does not report zero for a fresh inference whose update and row are both late/missing', () => {
  cases((prompt, insert) => {
    // New inference at idx 5 really spent 45+5. Neither witness is visible yet.
    const second = prompt.handoff(undefined);
    insert(5, 45, 5);
    insert(7, 85, 5);
    const terminal = prompt.terminal({ inputTokens: 200, outputTokens: 15, totalTokens: 215 }, 90);
    expect({ second, terminal }).toMatchObject({ second: { present: false }, terminal: { present: false } });
  });
});

it('does not attribute a late missed row to a new inference merely because their totals match', () => {
  cases((prompt, insert, db) => {
    db.exec('ALTER TABLE steps RENAME TO inaccessible_steps');
    expect(prompt.handoff(undefined).present).toBe(false); // new inference, no usage update, DB unreadable
    db.exec('ALTER TABLE inaccessible_steps RENAME TO steps');
    insert(5, 80, 20); // now visible: missed inference, total 100
    // Actual current usage is 90+10, also total 100, but its row is not visible yet.
    expect(prompt.handoff(100).present).toBe(false);
  });
});

it('does not use a uniquely matching occupancy as the missed-step identity', () => {
  cases((prompt, insert) => {
    // Missing row and wrong usage_update for missed boundary, both individually handled by candidate.
    expect(prompt.handoff(50).present).toBe(false);
    insert(5, 55, 5); // missed handoff: actually 60
    insert(6, 40, 10); // current episode, earlier internal inference: 50 (only match)
    insert(7, 85, 5); // current episode, terminal inference: 90
    // Even complete six-counter reconciliation is blind to the wrong split.
    const final = prompt.terminal({ inputTokens: 250, outputTokens: 25, totalTokens: 275 }, 90);
    expect(final.present ? final.totalTokens : 140).toBe(140);
  });
});

it('does not assume a failed boundary caught up when only the earlier delayed row has arrived', () => {
  cases((prompt, insert) => {
    expect(prompt.handoff(50).present).toBe(false); // idx 5 (late)
    insert(5, 45, 5);
    expect(prompt.handoff(60).present).toBe(false); // idx 7 (also late), only idx 5 visible
    insert(7, 55, 5);
    insert(9, 85, 5);
    // Whole DB sum validates, but idx 7 belongs to the prior handoff, not terminal.
    const final = prompt.terminal({ inputTokens: 255, outputTokens: 20, totalTokens: 275 }, 90);
    expect(final.present ? final.totalTokens : 90).toBe(90);
  });
});
