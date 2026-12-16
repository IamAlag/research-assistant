/**
 * In-memory Vector Store.
 *
 * Chunks are grouped per document (Map<documentId, entries>), which makes
 * per-document filtering and deletion O(chunks in that document) instead of a
 * scan over everything. Embeddings are L2-normalised Float32Arrays, so cosine
 * similarity is a plain dot product.
 *
 * When Redis is configured, each request first syncs with the shared chunk index
 * (one SMEMBERS call) and only downloads documents this instance has not seen yet.
 * That keeps serverless instances consistent with each other: a document uploaded
 * through one instance becomes searchable on all of them.
 */

import { embedQuery, embedDocuments, dot, type Embedding } from './embedding-service';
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

export interface SearchHit {
  document: DocumentChunk;
  score: number;
}

const globalForVectors = globalThis as unknown as {
  __raVectorsByDoc?: Map<string, VectorEntry[]>;
  __raVectorSync?: Promise<void> | null;
};

const vectorsByDoc = globalForVectors.__raVectorsByDoc ?? new Map<string, VectorEntry[]>();
globalForVectors.__raVectorsByDoc = vectorsByDoc;

function buildEntries(unordered: DocumentChunk[]): VectorEntry[] {
  const chunks = [...unordered].sort((a, b) => a.chunkIndex - b.chunkIndex);
  const embeddings = embedDocuments(chunks.map((c) => c.content));
  return chunks.map((chunk, i) => ({ chunk, embedding: embeddings[i] }));
}

async function syncWithPersistence(): Promise<void> {
  const persistedIds = await listChunkDocumentIds();
  if (persistedIds === null) return; // Redis unavailable: keep serving local data

  const persistedSet = new Set(persistedIds);
  for (const docId of vectorsByDoc.keys()) {
    if (!persistedSet.has(docId)) vectorsByDoc.delete(docId);
  }

  const missing = persistedIds.filter((id) => !vectorsByDoc.has(id));
  if (missing.length === 0) return;

  const loaded = await loadChunks<DocumentChunk>(missing);
  for (const [docId, chunks] of loaded) {
    vectorsByDoc.set(docId, buildEntries(chunks));
  }
  console.log(`[VectorStore] Loaded ${loaded.size} document(s) from persistence`);
}

/** Make sure this instance has every persisted document. Concurrent callers share one sync. */
async function ensureSynced(): Promise<void> {
  if (!isPersistentStorageConfigured()) return;
  if (!globalForVectors.__raVectorSync) {
    globalForVectors.__raVectorSync = syncWithPersistence().finally(() => {
      globalForVectors.__raVectorSync = null;
    });
  }
  await globalForVectors.__raVectorSync;
}

function entriesFor(documentFilter?: string[]): VectorEntry[] {
  if (documentFilter && documentFilter.length > 0) {
    return documentFilter.flatMap((id) => vectorsByDoc.get(id) ?? []);
  }
  return Array.from(vectorsByDoc.values()).flat();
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
 * Add one document's chunks. Persists them (if configured) before making them
 * searchable, so a failed write is reported instead of silently lost.
 */
export async function addChunksToStore(chunks: DocumentChunk[]): Promise<void> {
  if (chunks.length === 0) return;
  const documentId = chunks[0].documentId;

  await saveChunks(documentId, chunks);
  vectorsByDoc.set(documentId, buildEntries(chunks));

  console.log(
    `[VectorStore] Added ${chunks.length} chunks from "${chunks[0].documentName}". ` +
    `Documents: ${vectorsByDoc.size}`
  );
}

export async function similaritySearch(
  query: string,
  topK: number = 8,
  documentFilter?: string[]
): Promise<SearchHit[]> {
  await ensureSynced();

  const entries = entriesFor(documentFilter);
  if (entries.length === 0) return [];

  const queryEmbedding = embedQuery(query);
  const scored = entries.map((entry) => ({
    document: entry.chunk,
    score: dot(queryEmbedding, entry.embedding),
  }));
  return topKByScore(scored, topK);
}

/**
 * Maximal Marginal Relevance search: balances relevance against redundancy.
 * score = lambda * sim(q, d) - (1 - lambda) * max(sim(d, selected))
 */
export async function mmrSearch(
  query: string,
  topK: number = 8,
  lambda: number = 0.7,
  documentFilter?: string[]
): Promise<SearchHit[]> {
  await ensureSynced();

  const entries = entriesFor(documentFilter);
  if (entries.length === 0) return [];

  const queryEmbedding = embedQuery(query);
  const candidates = topKByScore(
    entries.map((entry) => ({ entry, score: dot(queryEmbedding, entry.embedding) })),
    Math.min(topK * 3, entries.length)
  );

  // maxSimToSelected[i] is updated incrementally after each pick (O(k * n) instead of O(k^2 * n)).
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

    for (let i = 0; i < candidates.length; i++) {
      if (used[i]) continue;
      const sim = dot(candidates[i].entry.embedding, picked.entry.embedding);
      if (sim > maxSimToSelected[i]) maxSimToSelected[i] = sim;
    }
  }

  return selected;
}

export async function deleteDocumentChunks(documentId: string): Promise<void> {
  await removeChunks(documentId);
  vectorsByDoc.delete(documentId);
  console.log(`[VectorStore] Deleted chunks for "${documentId}". Documents: ${vectorsByDoc.size}`);
}

export async function getStoredDocumentIds(): Promise<string[]> {
  await ensureSynced();
  return Array.from(vectorsByDoc.keys());
}

export async function hasDocuments(): Promise<boolean> {
  await ensureSynced();
  for (const entries of vectorsByDoc.values()) {
    if (entries.length > 0) return true;
  }
  return false;
}

/** First few chunks of a document, in reading order (entries are stored in order). */
export function getIntroductoryChunks(documentId: string, count: number = 3): DocumentChunk[] {
  return (vectorsByDoc.get(documentId) ?? []).slice(0, count).map((e) => e.chunk);
}
