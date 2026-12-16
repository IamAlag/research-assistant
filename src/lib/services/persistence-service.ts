/**
 * Persistence Service (optional Upstash Redis).
 *
 * Storage layout (v2):
 * - research-assistant:documents:v2        HASH   docId -> DocumentMetadata
 * - research-assistant:chunk-index:v2      SET    docIds that have stored chunks
 * - research-assistant:chunks:v2:<docId>   STRING DocumentChunk[] for one document
 *
 * Why per-document keys instead of one big JSON blob:
 * - Writes are atomic per document (HSET / SADD), so two serverless instances
 *   uploading at the same time no longer overwrite each other's data.
 * - Each upload only sends that document's chunks, instead of re-sending every
 *   chunk (and every embedding) in the whole workspace.
 * - Embeddings are NOT stored: they are deterministic and cheap to recompute
 *   locally, and storing 768 floats per chunk quickly exceeded Redis request limits.
 *
 * Data written by the old v1 layout (two big JSON arrays) is migrated on first read.
 */

import { Redis } from '@upstash/redis';

const PREFIX = 'research-assistant';
const DOCUMENTS_KEY = `${PREFIX}:documents:v2`;
const CHUNK_INDEX_KEY = `${PREFIX}:chunk-index:v2`;
const chunkKey = (documentId: string) => `${PREFIX}:chunks:v2:${documentId}`;

const LEGACY_DOCUMENTS_KEY = `${PREFIX}:documents:v1`;
const LEGACY_VECTORS_KEY = `${PREFIX}:vectors:v1`;

const globalForRedis = globalThis as unknown as {
  __raRedisClient?: Redis | null;
  __raRedisConfigLogged?: boolean;
  __raLegacyDocsChecked?: boolean;
  __raLegacyChunksChecked?: boolean;
};

function getRedisConfig(): { url: string; token: string } | null {
  const url = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN;

  if (!url || !token) {
    if (!globalForRedis.__raRedisConfigLogged) {
      globalForRedis.__raRedisConfigLogged = true;
      console.warn(
        '[Persistence] Upstash Redis REST URL/token not set - using in-memory storage. ' +
        'Data will be lost on restart.'
      );
    }
    return null;
  }

  return { url, token };
}

function getRedisClient(): Redis | null {
  if (globalForRedis.__raRedisClient !== undefined) {
    return globalForRedis.__raRedisClient;
  }

  const config = getRedisConfig();
  if (!config) {
    globalForRedis.__raRedisClient = null;
    return null;
  }

  try {
    globalForRedis.__raRedisClient = new Redis({ url: config.url, token: config.token });
    console.log('[Persistence] Redis client initialised for', new URL(config.url).host);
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

// ---------------------------------------------------------------------------
// Documents
// ---------------------------------------------------------------------------

async function migrateLegacyDocuments<T extends { id: string }>(client: Redis): Promise<T[]> {
  if (globalForRedis.__raLegacyDocsChecked) return [];
  globalForRedis.__raLegacyDocsChecked = true;

  const legacy = parseMaybeJson<T[]>(await client.get(LEGACY_DOCUMENTS_KEY));
  if (!Array.isArray(legacy) || legacy.length === 0) return [];

  const entries: Record<string, T> = {};
  for (const doc of legacy) entries[doc.id] = doc;
  await client.hset(DOCUMENTS_KEY, entries);
  console.log(`[Persistence] Migrated ${legacy.length} documents from v1 layout`);
  return legacy;
}

/**
 * Load all document metadata. Returns null when Redis is not configured or unreachable,
 * so callers can fall back to their in-memory copy.
 */
export async function loadAllDocuments<T extends { id: string }>(): Promise<T[] | null> {
  const client = getRedisClient();
  if (!client) return null;

  try {
    const hash = await client.hgetall<Record<string, unknown>>(DOCUMENTS_KEY);
    const docs = hash
      ? Object.values(hash).map((v) => parseMaybeJson<T>(v)).filter((d): d is T => d !== null)
      : [];
    if (docs.length > 0) return docs;
    return await migrateLegacyDocuments<T>(client);
  } catch (error) {
    console.warn('[Persistence] Failed to load documents:', error);
    return null;
  }
}

export async function saveDocument<T extends { id: string }>(doc: T): Promise<void> {
  const client = getRedisClient();
  if (!client) return;
  await client.hset(DOCUMENTS_KEY, { [doc.id]: doc });
}

export async function removeDocument(documentId: string): Promise<void> {
  const client = getRedisClient();
  if (!client) return;
  await client.hdel(DOCUMENTS_KEY, documentId);
}

// ---------------------------------------------------------------------------
// Chunks
// ---------------------------------------------------------------------------

async function migrateLegacyChunks(client: Redis): Promise<string[]> {
  if (globalForRedis.__raLegacyChunksChecked) return [];
  globalForRedis.__raLegacyChunksChecked = true;

  const legacy = parseMaybeJson<Array<{ chunk: { documentId: string } }>>(
    await client.get(LEGACY_VECTORS_KEY)
  );
  if (!Array.isArray(legacy) || legacy.length === 0) return [];

  const byDoc = new Map<string, unknown[]>();
  for (const entry of legacy) {
    if (!entry?.chunk?.documentId) continue;
    const list = byDoc.get(entry.chunk.documentId) ?? [];
    list.push(entry.chunk);
    byDoc.set(entry.chunk.documentId, list);
  }

  for (const [docId, chunks] of byDoc) {
    await saveChunks(docId, chunks);
  }
  console.log(`[Persistence] Migrated chunks for ${byDoc.size} documents from v1 layout`);
  return Array.from(byDoc.keys());
}

/** IDs of documents with stored chunks, or null if Redis is unavailable. */
export async function listChunkDocumentIds(): Promise<string[] | null> {
  const client = getRedisClient();
  if (!client) return null;

  try {
    const ids = await client.smembers(CHUNK_INDEX_KEY);
    if (ids.length > 0) return ids.map(String);
    return await migrateLegacyChunks(client);
  } catch (error) {
    console.warn('[Persistence] Failed to list chunk index:', error);
    return null;
  }
}

/** Load chunks for the given documents. Missing documents are omitted. */
export async function loadChunks<T>(documentIds: string[]): Promise<Map<string, T[]>> {
  const result = new Map<string, T[]>();
  const client = getRedisClient();
  if (!client || documentIds.length === 0) return result;

  try {
    const values = await client.mget<unknown[]>(...documentIds.map(chunkKey));
    values.forEach((value, i) => {
      const chunks = parseMaybeJson<T[]>(value);
      if (Array.isArray(chunks)) result.set(documentIds[i], chunks);
    });
  } catch (error) {
    console.warn('[Persistence] Failed to load chunks:', error);
  }
  return result;
}

export async function saveChunks<T>(documentId: string, chunks: T[]): Promise<void> {
  const client = getRedisClient();
  if (!client) return;
  const pipeline = client.pipeline();
  pipeline.set(chunkKey(documentId), chunks);
  pipeline.sadd(CHUNK_INDEX_KEY, documentId);
  await pipeline.exec();
}

export async function removeChunks(documentId: string): Promise<void> {
  const client = getRedisClient();
  if (!client) return;
  const pipeline = client.pipeline();
  pipeline.srem(CHUNK_INDEX_KEY, documentId);
  pipeline.del(chunkKey(documentId));
  await pipeline.exec();
}

// ---------------------------------------------------------------------------
// Diagnostics
// ---------------------------------------------------------------------------

/** Write, read back and delete a short-lived key. Never touches real data. */
export async function pingPersistence(): Promise<{ ok: boolean; error?: string }> {
  const client = getRedisClient();
  if (!client) return { ok: false, error: 'Redis is not configured' };

  const key = `${PREFIX}:debug:${Date.now()}`;
  try {
    await client.set(key, { ok: true }, { ex: 60 });
    const roundTrip = await client.get<{ ok: boolean }>(key);
    await client.del(key);
    return { ok: Boolean(roundTrip?.ok) };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'Unknown error' };
  }
}
