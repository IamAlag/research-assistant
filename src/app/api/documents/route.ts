/**
 * Documents API Route.
 *
 * GET /api/documents  — List all uploaded documents
 * DELETE /api/documents?id=xxx — Remove a document
 */

import { NextRequest, NextResponse } from 'next/server';
import { deleteDocumentChunks } from '@/lib/services/vector-store-provider';
import { getAllDocuments, getDocument, deleteDocument } from '@/lib/services/document-store';
import { requireUser } from '@/lib/api-guard';

export const dynamic = 'force-dynamic';

export async function GET() {
  const guard = await requireUser();
  if (guard.response) return guard.response;

  const documents = await getAllDocuments(guard.user.id);
  return NextResponse.json({ documents });
}

export async function DELETE(request: NextRequest) {
  const guard = await requireUser();
  if (guard.response) return guard.response;
  const userId = guard.user.id;

  const documentId = request.nextUrl.searchParams.get('id');

  if (!documentId) {
    return NextResponse.json({ error: 'Document ID is required' }, { status: 400 });
  }

  const doc = await getDocument(userId, documentId);
  if (!doc) {
    return NextResponse.json({ error: 'Document not found' }, { status: 404 });
  }

  try {
    await deleteDocumentChunks(userId, documentId);
    await deleteDocument(userId, documentId);

    return NextResponse.json({
      success: true,
      message: `Document "${doc.fileName}" removed successfully`,
    });
  } catch (error) {
    console.error('[Documents API] Delete error:', error);
    return NextResponse.json({ error: 'Failed to delete document' }, { status: 500 });
  }
}
