/**
 * The body-free ownership fact for one agy conversation: which Pi session it
 * served. agy keeps every conversation in the tether's persistent home and the
 * tether deletes none of them; this record lets an archiving tool map them to
 * Pi sessions later. It holds ids, the agy version and a time, never content.
 */

export const CONVERSATION_ENTRY = "pi-agy-tether:conversation";

export interface ConversationRecord {
  piSessionId: string;
  /** null when agy returned a session id that is not a conversation id; see `gaps`. */
  conversationId: string | null;
  /** null when agy reported no recognisable version; see `gaps`. */
  agyVersion: string | null;
  timestamp: string;
  gaps?: string[];
}

const CONVERSATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const AGY_VERSION = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;

/**
 * Vendor strings are kept only in their expected form; anything else is
 * recorded as a gap, never copied, so a caller cannot mistake it for an id.
 */
export function conversationRecord(piSessionId: string, conversationId: string, agyVersion: string): ConversationRecord {
  const id = CONVERSATION_ID.test(conversationId) ? conversationId : null;
  const version = AGY_VERSION.test(agyVersion) ? agyVersion : null;
  const gaps = [id ? null : "agy returned a session id that is not a conversation id; this Pi session's agy records are unmapped",
    version ? null : "agy reported no recognisable version"].filter((gap): gap is string => gap !== null);
  return { piSessionId, conversationId: id, agyVersion: version, timestamp: new Date().toISOString(), ...(gaps.length ? { gaps } : {}) };
}
