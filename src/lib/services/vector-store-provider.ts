/**
 * In-memory vector store, one private workspace per user.
 *
 * Layout: userId -> documentId -> { embedderId, entries[] }. Per-document grouping
 * makes filtering ("only these papers") and deletion cheap, and per-user grouping
 * means a search can only ever see the caller's own documents.
 *
 * With Redis configured, each request first syncs with the user's chunk index
 * (one SMEMBERS) and downloads only documents this instance hasn't loaded yet,
 * so documents uploaded through another serverless instance are searchable too.
 * Stored vectors are reused; vectors from a different embedder are recomputed.
 */

import {
  embedTexts,
  embedWith,
  hashEmbedder,
  dot,
  encodeVectors,
  decodeVectors,
  type Embedding,
} from './embedding-service';
import type { DocumentChunk } from '@/types/document';
import {
  isPersistentStorageConfigured,
  listChunkDocumentIds,
  loadChunks,
  saveChunks,
  removeChunks,
} from './persistence-service';

interface VectorEntry {
  chunk: DocumentChunk;
  embedding: Embedding;
}

interface DocumentVectors {
  embedderId: string;
  entries: VectorEntry[];
}

export interface SearchHit {
  document: DocumentChunk;
  score: number;
}

type Workspace = Map<string, DocumentVectors>;

const globalForVectors = globalThis as unknown as {
  __raWorkspaces?: Map<string, Workspace>;
  __raWorkspaceSyncs?: Map<string, Promise<void>>;
  __raQueryCache?: Map<string, Embedding>;
};

const workspaces = globalForVectors.__raWorkspaces ?? new Map<string, Workspace>();
globalForVectors.__raWorkspaces = workspaces;
const syncs = globalForVectors.__raWorkspaceSyncs ?? new Map<string, Promise<void>>();
globalForVectors.__raWorkspaceSyncs = syncs;
const queryCache = globalForVectors.__raQueryCache ?? new Map<string, Embedding>();
globalForVectors.__raQueryCache = queryCache;

const QUERY_CACHE_SIZE = 256;

function workspaceFor(userId: string): Workspace {
  let ws = workspaces.get(userId);
  if (!ws) {
    ws = new Map();
    workspaces.set(userId, ws);
  }
  return ws;
}

function sortChunks(chunks: DocumentChunk[]): DocumentChunk[] {
  return [...chunks].sort((a, b) => a.chunkIndex - b.chunkIndex);
}

async function embedDocument(chunks: DocumentChunk[]): Promise<DocumentVectors> {
  const { embedderId, vectors } = await embedTexts(chunks.map((c) => c.content));
  return { embedderId, entries: chunks.map((chunk, i) => ({ chunk, embedding: vectors[i] })) };
}

async function syncWorkspace(userId: string): Promise<void> {
  const persistedIds = await listChunkDocumentIds(userId);
  if (persistedIds === null) return; // Redis unavailable: keep serving local data

  const ws = workspaceFor(userId);
  const persistedSet = new Set(persistedIds);
  for (const docId of ws.keys()) {
    if (!persistedSet.has(docId)) ws.delete(docId);
  }

  const missing = persistedIds.filter((id) => !ws.has(id));
  if (missing.length === 0) return;

  const loaded = await loadChunks<DocumentChunk>(userId, missing);
  for (const [docId, stored] of loaded) {
    const chunks = sortChunks(stored.chunks);
    // Vectors are stored in chunk order, so decode against the stored order.
    const vectors = stored.vectors ? decodeVectors(stored.vectors, stored.chunks.length) : null;

    if (vectors) {
      const byId = new Map(stored.chunks.map((c, i) => [c.chunkId, vectors[i]]));
      ws.set(docId, {
        embedderId: stored.embedderId,
        entries: chunks.map((chunk) => ({ chunk, embedding: byId.get(chunk.chunkId)! })),
      });
    } else {
      // Older records without vectors: embed now and store the result for next time.
      const docVectors = await embedDocument(chunks);
      ws.set(docId, docVectors);
      await saveChunks(userId, docId, {
        embedderId: docVectors.embedderId,
        chunks,
        vectors: encodeVectors(docVectors.entries.map((e) => e.embedding)),
      }).catch((error) => console.warn('[VectorStore] Could not store recomputed vectors:', error));
    }
  }
  console.log(`[VectorStore] Loaded ${loaded.size} document(s) for user ${userId}`);
}

/** Make sure this instance has all of the user's persisted documents. Concurrent callers share one sync. */
async function ensureSynced(userId: string): Promise<void> {
  if (!isPersistentStorageConfigured()) return;
  let pending = syncs.get(userId);
  if (!pending) {
    pending = syncWorkspace(userId).finally(() => syncs.delete(userId));
    syncs.set(userId, pending);
  }
  await pending;
}

async function queryEmbedding(embedderId: string, query: string): Promise<Embedding | null> {
  const key = `${embedderId}\u0000${query}`;
  const cached = queryCache.get(key);
  if (cached) return cached;

  const [vector] = (await embedWith(embedderId, [query])) ?? [];
  if (!vector) return null;

  if (queryCache.size >= QUERY_CACHE_SIZE) {
    queryCache.delete(queryCache.keys().next().value as string);
  }
  queryCache.set(key, vector);
  return vector;
}

/**
 * Score every candidate chunk against the query. Each document is scored with the
 * embedder that produced its vectors; if that embedder is unavailable right now,
 * the document is scored with the hashing embedder instead.
 */
async function scoreEntries(
  ws: Workspace,
  query: string,
  documentFilter?: string[]
): Promise<Array<{ entry: VectorEntry; score: number }>> {
  const docIds = documentFilter && documentFilter.length > 0 ? documentFilter : Array.from(ws.keys());
  const scored: Array<{ entry: VectorEntry; score: number }> = [];

  for (const docId of docIds) {
    const doc = ws.get(docId);
    if (!doc || doc.entries.length === 0) continue;

    let q = await queryEmbedding(doc.embedderId, query);
    let entries = doc.entries;
    if (!q) {
      q = await queryEmbedding(hashEmbedder.id, query);
      const fallback = await hashEmbedder.embed(doc.entries.map((e) => e.chunk.content));
      entries = doc.entries.map((e, i) => ({ chunk: e.chunk, embedding: fallback[i] }));
    }
    for (const entry of entries) {
      scored.push({ entry, score: dot(q!, entry.embedding) });
    }
  }
  return scored;
}

/** Keep the k best items without sorting the whole array. */
function topKByScore<T extends { score: number }>(items: T[], k: number): T[] {
  if (items.length <= k * 4) {
    return items.sort((a, b) => b.score - a.score).slice(0, k);
  }
  const best: T[] = [];
  for (const item of items) {
    if (best.length < k) {
      best.push(item);
      if (best.length === k) best.sort((a, b) => b.score - a.score);
    } else if (item.score > best[k - 1].score) {
      let i = k - 1;
      while (i > 0 && best[i - 1].score < item.score) {
        best[i] = best[i - 1];
        i--;
      }
      best[i] = item;
    }
  }
  return best.sort((a, b) => b.score - a.score);
}

/**
 * Add one document's chunks to the user's workspace. Persists chunks and vectors
 * (if configured) before making them searchable, so a failed write is reported.
 */
export async function addChunksToStore(userId: string, chunks: DocumentChunk[]): Promise<void> {
  if (chunks.length === 0) return;
  const documentId = chunks[0].documentId;
  const ordered = sortChunks(chunks);
  const docVectors = await embedDocument(ordered);

  await saveChunks(userId, documentId, {
    embedderId: docVectors.embedderId,
    chunks: ordered,
    vectors: encodeVectors(docVectors.entries.map((e) => e.embedding)),
  });
  workspaceFor(userId).set(documentId, docVectors);

  console.log(
    `[VectorStore] Added ${chunks.length} chunks from "${chunks[0].documentName}" ` +
    `(embedder ${docVectors.embedderId})`
  );
}

export async function similaritySearch(
  userId: string,
  query: string,
  topK: number = 8,
  documentFilter?: string[]
): Promise<SearchHit[]> {
  await ensureSynced(userId);
  const scored = await scoreEntries(workspaceFor(userId), query, documentFilter);
  return topKByScore(scored, topK).map(({ entry, score }) => ({ document: entry.chunk, score }));
}

/**
 * Maximal Marginal Relevance: balances relevance against redundancy.
 * score = lambda * sim(q, d) - (1 - lambda) * max(sim(d, selected))
 */
export async function mmrSearch(
  userId: string,
  query: string,
  topK: number = 8,
  lambda: number = 0.7,
  documentFilter?: string[]
): Promise<SearchHit[]> {
  await ensureSynced(userId);
  const scored = await scoreEntries(workspaceFor(userId), query, documentFilter);
  if (scored.length === 0) return [];

  const candidates = topKByScore(scored, Math.min(topK * 3, scored.length));
  const maxSimToSelected = new Float32Array(candidates.length);
  const used = new Uint8Array(candidates.length);
  const selected: SearchHit[] = [];

  while (selected.length < topK && selected.length < candidates.length) {
    let bestIdx = -1;
    let bestScore = -Infinity;
    for (let i = 0; i < candidates.length; i++) {
      if (used[i]) continue;
      const mmr = lambda * candidates[i].score - (1 - lambda) * maxSimToSelected[i];
      if (mmr > bestScore) {
        bestScore = mmr;
        bestIdx = i;
      }
    }

    used[bestIdx] = 1;
    const picked = candidates[bestIdx];
    selected.push({ document: picked.entry.chunk, score: picked.score });

    // Similarity between chunks is only meaningful for vectors from the same embedder.
    for (let i = 0; i < candidates.length; i++) {
      if (used[i] || candidates[i].entry.embedding.length !== picked.entry.embedding.length) continue;
      const sim = dot(candidates[i].entry.embedding, picked.entry.embedding);
      if (sim > maxSimToSelected[i]) maxSimToSelected[i] = sim;
    }
  }
  return selected;
}

export async function deleteDocumentChunks(userId: string, documentId: string): Promise<void> {
  await removeChunks(userId, documentId);
  workspaceFor(userId).delete(documentId);
}

export async function getStoredDocumentIds(userId: string): Promise<string[]> {
  await ensureSynced(userId);
  return Array.from(workspaceFor(userId).keys());
}

export async function hasDocuments(userId: string): Promise<boolean> {
  await ensureSynced(userId);
  for (const doc of workspaceFor(userId).values()) {
    if (doc.entries.length > 0) return true;
  }
  return false;
}

/** First few chunks of a document, in reading order. */
export function getIntroductoryChunks(userId: string, documentId: string, count: number = 3): DocumentChunk[] {
  return (workspaceFor(userId).get(documentId)?.entries ?? []).slice(0, count).map((e) => e.chunk);
}
