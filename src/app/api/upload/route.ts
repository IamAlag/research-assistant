/**
 * Document Upload API Route.
 *
 * POST /api/upload
 *
 * Accepts multipart form data with one or more files (PDF, TXT, MD).
 * Processes each file through the document pipeline and stores
 * the resulting chunks in the vector store.
 */

import { NextRequest, NextResponse } from 'next/server';
import { processDocument } from '@/lib/services/document-processor';
import { addChunksToStore, deleteDocumentChunks } from '@/lib/services/vector-store-provider';
import { addDocument } from '@/lib/services/document-store';
import { getConfig, MAX_BATCH_SIZE } from '@/lib/config';
import type { UploadResult } from '@/types/document';
import { enforceRateLimit, requireUser } from '@/lib/api-guard';

/** Maximum request duration for large files */
export const maxDuration = 120;

export async function POST(request: NextRequest) {
  const guard = await requireUser();
  if (guard.response) return guard.response;
  const userId = guard.user.id;

  const limited = await enforceRateLimit(guard.user, 'upload');
  if (limited) return limited;

  let formData: FormData;
  try {
    formData = await request.formData();
  } catch (error) {
    console.error('[Upload API] Could not read form data:', error);
    return NextResponse.json({ error: 'Invalid upload request' }, { status: 400 });
  }

  const files = formData.getAll('files');
  if (files.length === 0) {
    return NextResponse.json({ error: 'No files provided' }, { status: 400 });
  }
  if (files.length > MAX_BATCH_SIZE) {
    return NextResponse.json(
      { error: `Too many files. Upload at most ${MAX_BATCH_SIZE} at a time.` },
      { status: 400 }
    );
  }

  const maxBytes = getConfig().rag.maxFileSizeMB * 1024 * 1024;
  const results: UploadResult[] = [];

  for (const file of files) {
    if (!(file instanceof File)) {
      results.push({ success: false, document: null, error: 'Invalid file entry', processingTimeMs: 0 });
      continue;
    }

    const startTime = Date.now();

    // Reject oversized files before reading them into memory.
    if (file.size > maxBytes) {
      results.push({
        success: false,
        document: null,
        error: `File too large (${(file.size / 1024 / 1024).toFixed(1)}MB). Maximum: ${maxBytes / 1024 / 1024}MB`,
        processingTimeMs: 0,
      });
      continue;
    }

    let storedDocumentId: string | null = null;
    try {
      const buffer = Buffer.from(await file.arrayBuffer());
      const { metadata, chunks } = await processDocument(file.name, buffer);

      await addChunksToStore(userId, chunks);
      storedDocumentId = metadata.id;
      await addDocument(userId, metadata);

      results.push({ success: true, document: metadata, processingTimeMs: Date.now() - startTime });
    } catch (error) {
      console.error(`[Upload API] Failed to process "${file.name}":`, error);
      // Roll back chunks so a failed upload never leaves searchable orphans.
      if (storedDocumentId) {
        await deleteDocumentChunks(userId, storedDocumentId).catch(() => undefined);
      }
      results.push({
        success: false,
        document: null,
        error: error instanceof Error ? error.message : 'Processing failed',
        processingTimeMs: Date.now() - startTime,
      });
    }
  }

  const successCount = results.filter((r) => r.success).length;
  return NextResponse.json({
    results,
    summary: { total: results.length, successful: successCount, failed: results.length - successCount },
  });
}
