/** The per-session call bookkeeping a hand-built CliProcess fixture needs (constructors are bypassed). */
export function callState() {
  return {
    buffered: [], pending: new Map(), waiting: new Map(), emitted: new Set(), deadlines: new Map(),
    pageWaiters: new Map(), late: new Map(), unread: new Map(), failedCalls: new Set(), callStarts: new Map(), finishedInPi: new Set(), releasedOutstanding: [],
  };
}
