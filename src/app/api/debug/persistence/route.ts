/**
 * Persistence diagnostics.
 *
 * Disabled in production unless ENABLE_DEBUG_ROUTES=true. The POST probe only
 * round-trips a temporary key; it never touches stored documents (the previous
 * version overwrote the real document list with a fake "debug.txt" entry).
 */

import { NextResponse } from 'next/server';
import { isPersistentStorageConfigured, pingPersistence } from '@/lib/services/persistence-service';

function debugRoutesEnabled(): boolean {
  return process.env.NODE_ENV !== 'production' || process.env.ENABLE_DEBUG_ROUTES === 'true';
}

function notFound() {
  return NextResponse.json({ error: 'Not found' }, { status: 404 });
}

export function GET() {
  if (!debugRoutesEnabled()) return notFound();

  return NextResponse.json({
    configured: isPersistentStorageConfigured(),
    env: {
      UPSTASH_REDIS_REST_URL: Boolean(process.env.UPSTASH_REDIS_REST_URL),
      UPSTASH_REDIS_REST_TOKEN: Boolean(process.env.UPSTASH_REDIS_REST_TOKEN),
      KV_REST_API_URL: Boolean(process.env.KV_REST_API_URL),
      KV_REST_API_TOKEN: Boolean(process.env.KV_REST_API_TOKEN),
    },
  });
}

export async function POST() {
  if (!debugRoutesEnabled()) return notFound();

  const result = await pingPersistence();
  return NextResponse.json(
    { configured: isPersistentStorageConfigured(), ...result },
    { status: result.ok ? 200 : 500 }
  );
}
