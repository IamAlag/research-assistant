/**
 * Shared Document Store.
 *
 * Document metadata shared across API routes. Kept in memory (on globalThis so it
 * survives HMR) and mirrored to Redis when persistence is configured.
 */

import type { DocumentMetadata } from '@/types/document';
import { loadAllDocuments, saveDocument, removeDocument } from './persistence-service';

const globalForDocs = globalThis as unknown as {
  documentStore?: Map<string, DocumentMetadata>;
};

const documentStore = globalForDocs.documentStore ?? new Map<string, DocumentMetadata>();
globalForDocs.documentStore = documentStore;

/** Pull the latest metadata from Redis (one HGETALL). Keeps the local copy if Redis is unavailable. */
async function refreshDocumentStore(): Promise<void> {
  const persisted = await loadAllDocuments<DocumentMetadata>();
  if (persisted === null) return;

  documentStore.clear();
  for (const metadata of persisted) {
    documentStore.set(metadata.id, metadata);
  }
}

export async function addDocument(metadata: DocumentMetadata): Promise<void> {
  await saveDocument(metadata);
  documentStore.set(metadata.id, metadata);
}

export async function getDocument(id: string): Promise<DocumentMetadata | undefined> {
  await refreshDocumentStore();
  return documentStore.get(id);
}

/** All documents, newest first. */
export async function getAllDocuments(): Promise<DocumentMetadata[]> {
  await refreshDocumentStore();
  return Array.from(documentStore.values()).sort(
    (a, b) => new Date(b.uploadedAt).getTime() - new Date(a.uploadedAt).getTime()
  );
}

export async function deleteDocument(id: string): Promise<boolean> {
  await removeDocument(id);
  return documentStore.delete(id);
}

export async function getDocumentList(): Promise<Array<{ id: string; fileName: string; title: string }>> {
  const docs = await getAllDocuments();
  return docs.map((d) => ({ id: d.id, fileName: d.fileName, title: d.title }));
}
