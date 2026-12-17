/**
 * Shared guards for API routes: authentication and rate limiting.
 */

import { NextResponse } from 'next/server';
import { getCurrentUser, isAuthConfigured, type AppUser } from '@/auth';
import { checkRateLimit, type RateLimitBucket } from '@/lib/services/rate-limiter';

type GuardResult = { user: AppUser; response?: undefined } | { user?: undefined; response: NextResponse };

/** Resolve the current user or return a 401/503 response to send instead. */
export async function requireUser(): Promise<GuardResult> {
  const user = await getCurrentUser();
  if (user) return { user };

  if (!isAuthConfigured && process.env.NODE_ENV === 'production') {
    return {
      response: NextResponse.json(
        { error: 'Sign-in is not configured on this server (AUTH_GITHUB_ID / AUTH_GITHUB_SECRET).' },
        { status: 503 }
      ),
    };
  }
  return { response: NextResponse.json({ error: 'Please sign in.' }, { status: 401 }) };
}

/** Return a 429 response if the user is over the limit for this bucket, otherwise null. */
export async function enforceRateLimit(user: AppUser, bucket: RateLimitBucket): Promise<NextResponse | null> {
  const result = await checkRateLimit(user.id, bucket);
  if (result.allowed) return null;

  const retryAfter = Math.max(1, Math.ceil((result.resetAt - Date.now()) / 1000));
  return NextResponse.json(
    { error: `Too many requests. Try again in ${retryAfter} seconds.` },
    {
      status: 429,
      headers: {
        'Retry-After': String(retryAfter),
        'X-RateLimit-Limit': String(result.limit),
        'X-RateLimit-Remaining': '0',
      },
    }
  );
}
