/**
 * GET    /api/conversations/:id — a conversation with its messages
 * DELETE /api/conversations/:id — delete a conversation
 *
 * Conversations are looked up inside the caller's own workspace, so another
 * user's conversation id simply returns 404.
 */

import { NextRequest, NextResponse } from 'next/server';
import { requireUser } from '@/lib/api-guard';
import { deleteConversation, getConversation, getMessages } from '@/lib/services/conversation-store';

export const dynamic = 'force-dynamic';

type Params = { params: Promise<{ id: string }> };

export async function GET(_request: NextRequest, { params }: Params) {
  const guard = await requireUser();
  if (guard.response) return guard.response;

  const { id } = await params;
  const conversation = await getConversation(guard.user.id, id);
  if (!conversation) {
    return NextResponse.json({ error: 'Conversation not found' }, { status: 404 });
  }

  const messages = await getMessages(guard.user.id, id);
  return NextResponse.json({ conversation, messages });
}

export async function DELETE(_request: NextRequest, { params }: Params) {
  const guard = await requireUser();
  if (guard.response) return guard.response;

  const { id } = await params;
  if (!(await getConversation(guard.user.id, id))) {
    return NextResponse.json({ error: 'Conversation not found' }, { status: 404 });
  }
  await deleteConversation(guard.user.id, id);
  return NextResponse.json({ success: true });
}
