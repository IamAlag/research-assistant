/**
 * Conversation Store: saved chat history per user.
 *
 * Each conversation has a summary (title, timestamps, message count) and an
 * append-only message list. Stored in Redis when configured (survives restarts and
 * is shared by all serverless instances), otherwise in memory.
 */

import type { ChatMessage, ConversationSummary } from '@/types/chat';
import {
  isPersistentStorageConfigured,
  loadConversationSummaries,
  saveConversationSummary,
  appendMessages,
  loadMessages,
  removeConversation,
  MAX_STORED_MESSAGES,
} from './persistence-service';

export type { ConversationSummary };

interface MemoryConversation {
  summary: ConversationSummary;
  messages: ChatMessage[];
}

/** History replayed into prompts: long answers are truncated to save tokens. */
const MAX_HISTORY_CHARS_PER_MESSAGE = 1500;
const MAX_TITLE_LENGTH = 60;

const globalForConversations = globalThis as unknown as {
  __raConversations?: Map<string, Map<string, MemoryConversation>>;
};
const memory = globalForConversations.__raConversations ?? new Map<string, Map<string, MemoryConversation>>();
globalForConversations.__raConversations = memory;

function memoryFor(userId: string): Map<string, MemoryConversation> {
  let m = memory.get(userId);
  if (!m) {
    m = new Map();
    memory.set(userId, m);
  }
  return m;
}

export function titleFromMessage(message: string): string {
  const clean = message.replace(/\s+/g, ' ').trim();
  return clean.length > MAX_TITLE_LENGTH ? clean.slice(0, MAX_TITLE_LENGTH - 1).trimEnd() + '…' : clean || 'New conversation';
}

function newConversationId(): string {
  return `conv_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
}

export async function listConversations(userId: string): Promise<ConversationSummary[]> {
  const persisted = await loadConversationSummaries<ConversationSummary>(userId);
  const list = persisted ?? Array.from(memoryFor(userId).values()).map((c) => c.summary);
  return list.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export async function getConversation(userId: string, id: string): Promise<ConversationSummary | undefined> {
  if (isPersistentStorageConfigured()) {
    return (await listConversations(userId)).find((c) => c.id === id);
  }
  return memoryFor(userId).get(id)?.summary;
}

export async function createConversation(userId: string, firstMessage: string): Promise<ConversationSummary> {
  const now = new Date().toISOString();
  const summary: ConversationSummary = {
    id: newConversationId(),
    title: titleFromMessage(firstMessage),
    createdAt: now,
    updatedAt: now,
    messageCount: 0,
  };
  await saveConversationSummary(userId, summary);
  memoryFor(userId).set(summary.id, { summary, messages: [] });
  return summary;
}

export async function getMessages(userId: string, conversationId: string, last?: number): Promise<ChatMessage[]> {
  const persisted = await loadMessages<ChatMessage>(userId, conversationId, last);
  if (persisted !== null) return persisted;
  const messages = memoryFor(userId).get(conversationId)?.messages ?? [];
  return last ? messages.slice(-last) : [...messages];
}

export async function appendToConversation(
  userId: string,
  summary: ConversationSummary,
  messages: ChatMessage[]
): Promise<ConversationSummary> {
  const updated: ConversationSummary = {
    ...summary,
    updatedAt: new Date().toISOString(),
    messageCount: Math.min(MAX_STORED_MESSAGES, summary.messageCount + messages.length),
  };

  await appendMessages(userId, summary.id, messages);
  await saveConversationSummary(userId, updated);

  const local = memoryFor(userId).get(summary.id) ?? { summary: updated, messages: [] };
  local.summary = updated;
  local.messages = [...local.messages, ...messages].slice(-MAX_STORED_MESSAGES);
  memoryFor(userId).set(summary.id, local);
  return updated;
}

export async function deleteConversation(userId: string, conversationId: string): Promise<void> {
  await removeConversation(userId, conversationId);
  memoryFor(userId).delete(conversationId);
}

/** Recent user/assistant turns as prompt text. */
export function formatHistory(messages: ChatMessage[], maxMessages: number = 6): string {
  return messages
    .filter((m) => m.role !== 'system')
    .slice(-maxMessages)
    .map((m) => {
      // The "Documents Analyzed" header is for the reader, not worth tokens in the prompt.
      const body = m.content.replace(/^📚 \*\*Documents Analyzed:\*\*[\s\S]*?\n---\n\n/u, '');
      const content =
        body.length > MAX_HISTORY_CHARS_PER_MESSAGE
          ? body.slice(0, MAX_HISTORY_CHARS_PER_MESSAGE) + ' …[truncated]'
          : body;
      return `${m.role === 'user' ? 'User' : 'Assistant'}: ${content}`;
    })
    .join('\n\n');
}
