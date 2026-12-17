/**
 * Document metadata store, one private workspace per user.
 *
 * Kept in memory (on globalThis so it survives hot reload) and mirrored to Redis
 * when persistence is configured. Reads refresh from Redis (one HGETALL), so a
 * document uploaded through another serverless instance shows up immediately.
 */

import type { DocumentMetadata } from '@/types/document';
import { loadAllDocuments, saveDocument, removeDocument } from './persistence-service';

const globalForDocs = globalThis as unknown as {
  __raDocumentStores?: Map<string, Map<string, DocumentMetadata>>;
};

const stores = globalForDocs.__raDocumentStores ?? new Map<string, Map<string, DocumentMetadata>>();
globalForDocs.__raDocumentStores = stores;

function storeFor(userId: string): Map<string, DocumentMetadata> {
  let store = stores.get(userId);
  if (!store) {
    store = new Map();
    stores.set(userId, store);
  }
  return store;
}

async function refresh(userId: string): Promise<Map<string, DocumentMetadata>> {
  const store = storeFor(userId);
  const persisted = await loadAllDocuments<DocumentMetadata>(userId);
  if (persisted !== null) {
    store.clear();
    for (const doc of persisted) store.set(doc.id, doc);
  }
  return store;
}

export async function addDocument(userId: string, metadata: DocumentMetadata): Promise<void> {
  await saveDocument(userId, metadata);
  storeFor(userId).set(metadata.id, metadata);
}

export async function getDocument(userId: string, id: string): Promise<DocumentMetadata | undefined> {
  return (await refresh(userId)).get(id);
}

/** All of the user's documents, newest first. */
export async function getAllDocuments(userId: string): Promise<DocumentMetadata[]> {
  const store = await refresh(userId);
  return Array.from(store.values()).sort(
    (a, b) => new Date(b.uploadedAt).getTime() - new Date(a.uploadedAt).getTime()
  );
}

export async function deleteDocument(userId: string, id: string): Promise<boolean> {
  await removeDocument(userId, id);
  return storeFor(userId).delete(id);
}

export async function getDocumentList(
  userId: string
): Promise<Array<{ id: string; fileName: string; title: string }>> {
  const docs = await getAllDocuments(userId);
  return docs.map((d) => ({ id: d.id, fileName: d.fileName, title: d.title }));
}
