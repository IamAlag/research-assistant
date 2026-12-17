/**
 * Persistence Service (optional Upstash Redis).
 *
 * Every key is scoped to one user, so workspaces are private by construction:
 * there is no query that can return another user's data.
 *
 *   ra:u:<uid>:documents              HASH    docId -> DocumentMetadata
 *   ra:u:<uid>:chunk-index            SET     docIds with stored chunks
 *   ra:u:<uid>:chunks:<docId>         STRING  { embedderId, chunks, vectors }
 *   ra:u:<uid>:conversations          HASH    conversationId -> ConversationSummary
 *   ra:u:<uid>:messages:<convId>      LIST    ChatMessage (oldest first, capped)
 *
 * Writes are per document / per message (HSET, SADD, RPUSH), so concurrent requests
 * on different serverless instances never overwrite each other.
 *
 * Read functions return null when Redis is not configured or unreachable, so
 * callers can fall back to in-memory state. Write functions throw, so failures
 * are reported to the user instead of silently losing data.
 */

import { Redis } from '@upstash/redis';

const PREFIX = 'ra:u';
const userKey = (userId: string, suffix: string) => `${PREFIX}:${userId}:${suffix}`;

/** Messages kept per conversation */
export const MAX_STORED_MESSAGES = 200;

const globalForRedis = globalThis as unknown as {
  __raRedisClient?: Redis | null;
  __raRedisConfigLogged?: boolean;
};

export function getRedisClient(): Redis | null {
  if (globalForRedis.__raRedisClient !== undefined) {
    return globalForRedis.__raRedisClient;
  }

  const url = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN;

  if (!url || !token) {
    if (!globalForRedis.__raRedisConfigLogged) {
      globalForRedis.__raRedisConfigLogged = true;
      console.warn('[Persistence] Upstash Redis not configured - using in-memory storage (lost on restart).');
    }
    globalForRedis.__raRedisClient = null;
    return null;
  }

  try {
    globalForRedis.__raRedisClient = new Redis({ url, token });
  } catch (error) {
    console.error('[Persistence] Failed to initialise Redis client:', error);
    globalForRedis.__raRedisClient = null;
  }
  return globalForRedis.__raRedisClient;
}

export function isPersistentStorageConfigured(): boolean {
  return getRedisClient() !== null;
}

function parseMaybeJson<T>(value: unknown): T | null {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'string') {
    try {
      return JSON.parse(value) as T;
    } catch {
      return null;
    }
  }
  return value as T;
}

async function readHashValues<T>(key: string): Promise<T[] | null> {
  const client = getRedisClient();
  if (!client) return null;
  try {
    const hash = await client.hgetall<Record<string, unknown>>(key);
    return hash ? Object.values(hash).map((v) => parseMaybeJson<T>(v)).filter((v): v is T => v !== null) : [];
  } catch (error) {
    console.warn(`[Persistence] Failed to read ${key}:`, error);
    return null;
  }
}

// ---------------------------------------------------------------------------
// Documents
// ---------------------------------------------------------------------------

export function loadAllDocuments<T>(userId: string): Promise<T[] | null> {
  return readHashValues<T>(userKey(userId, 'documents'));
}

export async function saveDocument<T extends { id: string }>(userId: string, doc: T): Promise<void> {
  await getRedisClient()?.hset(userKey(userId, 'documents'), { [doc.id]: doc });
}

export async function removeDocument(userId: string, documentId: string): Promise<void> {
  await getRedisClient()?.hdel(userKey(userId, 'documents'), documentId);
}

// ---------------------------------------------------------------------------
// Chunks (+ their embedding vectors)
// ---------------------------------------------------------------------------

export interface StoredChunks<T> {
  /** Which embedding model produced `vectors`; vectors from another model are recomputed. */
  embedderId: string;
  chunks: T[];
  /** Base64 of the concatenated Float32 vectors, one per chunk. */
  vectors?: string;
}

/** IDs of the user's documents with stored chunks, or null if Redis is unavailable. */
export async function listChunkDocumentIds(userId: string): Promise<string[] | null> {
  const client = getRedisClient();
  if (!client) return null;
  try {
    return (await client.smembers(userKey(userId, 'chunk-index'))).map(String);
  } catch (error) {
    console.warn('[Persistence] Failed to list chunk index:', error);
    return null;
  }
}

export async function loadChunks<T>(userId: string, documentIds: string[]): Promise<Map<string, StoredChunks<T>>> {
  const result = new Map<string, StoredChunks<T>>();
  const client = getRedisClient();
  if (!client || documentIds.length === 0) return result;

  try {
    const values = await client.mget<unknown[]>(...documentIds.map((id) => userKey(userId, `chunks:${id}`)));
    values.forEach((value, i) => {
      const stored = parseMaybeJson<StoredChunks<T>>(value);
      if (stored && Array.isArray(stored.chunks)) result.set(documentIds[i], stored);
    });
  } catch (error) {
    console.warn('[Persistence] Failed to load chunks:', error);
  }
  return result;
}

export async function saveChunks<T>(userId: string, documentId: string, stored: StoredChunks<T>): Promise<void> {
  const client = getRedisClient();
  if (!client) return;
  const pipeline = client.pipeline();
  pipeline.set(userKey(userId, `chunks:${documentId}`), stored);
  pipeline.sadd(userKey(userId, 'chunk-index'), documentId);
  await pipeline.exec();
}

export async function removeChunks(userId: string, documentId: string): Promise<void> {
  const client = getRedisClient();
  if (!client) return;
  const pipeline = client.pipeline();
  pipeline.srem(userKey(userId, 'chunk-index'), documentId);
  pipeline.del(userKey(userId, `chunks:${documentId}`));
  await pipeline.exec();
}

// ---------------------------------------------------------------------------
// Conversations
// ---------------------------------------------------------------------------

export function loadConversationSummaries<T>(userId: string): Promise<T[] | null> {
  return readHashValues<T>(userKey(userId, 'conversations'));
}

export async function saveConversationSummary<T extends { id: string }>(userId: string, summary: T): Promise<void> {
  await getRedisClient()?.hset(userKey(userId, 'conversations'), { [summary.id]: summary });
}

export async function appendMessages<T>(userId: string, conversationId: string, messages: T[]): Promise<void> {
  const client = getRedisClient();
  if (!client || messages.length === 0) return;
  const key = userKey(userId, `messages:${conversationId}`);
  const pipeline = client.pipeline();
  pipeline.rpush(key, ...messages.map((m) => JSON.stringify(m)));
  pipeline.ltrim(key, -MAX_STORED_MESSAGES, -1);
  await pipeline.exec();
}

export async function loadMessages<T>(userId: string, conversationId: string, last?: number): Promise<T[] | null> {
  const client = getRedisClient();
  if (!client) return null;
  try {
    const start = last ? -last : 0;
    const values = await client.lrange(userKey(userId, `messages:${conversationId}`), start, -1);
    return values.map((v) => parseMaybeJson<T>(v)).filter((v): v is T => v !== null);
  } catch (error) {
    console.warn('[Persistence] Failed to load messages:', error);
    return null;
  }
}

export async function removeConversation(userId: string, conversationId: string): Promise<void> {
  const client = getRedisClient();
  if (!client) return;
  const pipeline = client.pipeline();
  pipeline.hdel(userKey(userId, 'conversations'), conversationId);
  pipeline.del(userKey(userId, `messages:${conversationId}`));
  await pipeline.exec();
}

// ---------------------------------------------------------------------------
// Diagnostics
// ---------------------------------------------------------------------------

/** Write, read back and delete a short-lived key. Never touches real data. */
export async function pingPersistence(): Promise<{ ok: boolean; error?: string }> {
  const client = getRedisClient();
  if (!client) return { ok: false, error: 'Redis is not configured' };

  const key = `ra:debug:${Date.now()}`;
  try {
    await client.set(key, { ok: true }, { ex: 60 });
    const roundTrip = await client.get<{ ok: boolean }>(key);
    await client.del(key);
    return { ok: Boolean(roundTrip?.ok) };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'Unknown error' };
  }
}
