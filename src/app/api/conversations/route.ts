/**
 * GET /api/conversations — the signed-in user's saved conversations, newest first.
 */

import { NextResponse } from 'next/server';
import { requireUser } from '@/lib/api-guard';
import { listConversations } from '@/lib/services/conversation-store';

export const dynamic = 'force-dynamic';

export async function GET() {
  const guard = await requireUser();
  if (guard.response) return guard.response;

  return NextResponse.json({ conversations: await listConversations(guard.user.id) });
}
