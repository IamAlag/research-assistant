/**
 * Chat Memory Service.
 *
 * Per-session conversation history with a sliding window. Sessions live in
 * memory and are evicted least-recently-used once MAX_SESSIONS is reached, so a
 * long-running server no longer grows without bound.
 */

import type { ChatMessage } from '@/types/chat';

/** Maximum messages to keep per session */
const MAX_HISTORY_MESSAGES = 20;

/** Maximum sessions kept in memory */
const MAX_SESSIONS = 500;

/** Long answers (full reports) are truncated when replayed as history */
const MAX_HISTORY_CHARS_PER_MESSAGE = 1500;

interface Session {
  messages: ChatMessage[];
  documentIds: Set<string>;
  createdAt: string;
  updatedAt: string;
}

/** Map preserves insertion order, which we use as the LRU order. */
const sessions = new Map<string, Session>();

function touch(sessionId: string, session: Session): void {
  sessions.delete(sessionId);
  sessions.set(sessionId, session);
}

function getOrCreateSession(sessionId: string): Session {
  let session = sessions.get(sessionId);
  if (!session) {
    const now = new Date().toISOString();
    session = { messages: [], documentIds: new Set(), createdAt: now, updatedAt: now };
    if (sessions.size >= MAX_SESSIONS) {
      const oldest = sessions.keys().next().value;
      if (oldest !== undefined) sessions.delete(oldest);
    }
  }
  touch(sessionId, session);
  return session;
}

export function addMessage(sessionId: string, message: ChatMessage): void {
  const session = getOrCreateSession(sessionId);
  session.messages.push(message);
  session.updatedAt = new Date().toISOString();

  if (session.messages.length > MAX_HISTORY_MESSAGES) {
    const systemMessages = session.messages.filter((m) => m.role === 'system');
    const keep = Math.max(0, MAX_HISTORY_MESSAGES - systemMessages.length);
    const recent = keep > 0 ? session.messages.filter((m) => m.role !== 'system').slice(-keep) : [];
    session.messages = [...systemMessages, ...recent];
  }
}

export function getHistory(sessionId: string): ChatMessage[] {
  const session = sessions.get(sessionId);
  return session ? [...session.messages] : [];
}

/**
 * The last N user/assistant messages as a prompt-ready string.
 * Call this BEFORE adding the current question, otherwise it is duplicated.
 */
export function getFormattedHistory(sessionId: string, maxMessages: number = 6): string {
  return getHistory(sessionId)
    .filter((m) => m.role !== 'system')
    .slice(-maxMessages)
    .map((m) => {
      const content = m.content.length > MAX_HISTORY_CHARS_PER_MESSAGE
        ? m.content.slice(0, MAX_HISTORY_CHARS_PER_MESSAGE) + ' …[truncated]'
        : m.content;
      return `${m.role === 'user' ? 'User' : 'Assistant'}: ${content}`;
    })
    .join('\n\n');
}

export function addDocumentReference(sessionId: string, documentId: string): void {
  getOrCreateSession(sessionId).documentIds.add(documentId);
}

export function getReferencedDocuments(sessionId: string): string[] {
  const session = sessions.get(sessionId);
  return session ? Array.from(session.documentIds) : [];
}

export function clearSession(sessionId: string): void {
  sessions.delete(sessionId);
}
