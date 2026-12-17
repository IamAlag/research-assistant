/**
 * Per-user rate limiting.
 *
 * Every chat question makes several Groq calls on the owner's API key, so limits
 * protect both the quota and the bill. Uses Upstash's sliding-window limiter when
 * Redis is configured (shared across all serverless instances); otherwise a
 * fixed-window counter in memory (per instance: fine for local development).
 */

import { Ratelimit } from '@upstash/ratelimit';
import { getRedisClient } from './persistence-service';
import { safeParseInt } from '@/lib/config';

export type RateLimitBucket = 'chat' | 'upload';

interface BucketConfig {
  limit: number;
  windowSeconds: number;
}

export function getBucketConfig(bucket: RateLimitBucket): BucketConfig {
  return bucket === 'chat'
    ? { limit: safeParseInt(process.env.RATE_LIMIT_CHAT_PER_10_MIN, 30), windowSeconds: 600 }
    : { limit: safeParseInt(process.env.RATE_LIMIT_UPLOADS_PER_HOUR, 30), windowSeconds: 3600 };
}

export interface RateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetAt: number;
}

const globalForLimits = globalThis as unknown as {
  __raLimiters?: Map<RateLimitBucket, Ratelimit>;
  __raMemoryWindows?: Map<string, { count: number; resetAt: number }>;
};

function getUpstashLimiter(bucket: RateLimitBucket): Ratelimit | null {
  const redis = getRedisClient();
  if (!redis) return null;

  globalForLimits.__raLimiters ??= new Map();
  let limiter = globalForLimits.__raLimiters.get(bucket);
  if (!limiter) {
    const { limit, windowSeconds } = getBucketConfig(bucket);
    limiter = new Ratelimit({
      redis,
      limiter: Ratelimit.slidingWindow(limit, `${windowSeconds} s`),
      prefix: `research-assistant:ratelimit:${bucket}`,
    });
    globalForLimits.__raLimiters.set(bucket, limiter);
  }
  return limiter;
}

/** In-memory fixed window. Exported for tests. */
export function checkMemoryLimit(key: string, config: BucketConfig, now: number = Date.now()): RateLimitResult {
  globalForLimits.__raMemoryWindows ??= new Map();
  const windows = globalForLimits.__raMemoryWindows;

  let window = windows.get(key);
  if (!window || window.resetAt <= now) {
    window = { count: 0, resetAt: now + config.windowSeconds * 1000 };
    windows.set(key, window);
  }

  if (window.count >= config.limit) {
    return { allowed: false, limit: config.limit, remaining: 0, resetAt: window.resetAt };
  }
  window.count++;
  return { allowed: true, limit: config.limit, remaining: config.limit - window.count, resetAt: window.resetAt };
}

export async function checkRateLimit(userId: string, bucket: RateLimitBucket): Promise<RateLimitResult> {
  const config = getBucketConfig(bucket);
  if (config.limit <= 0) {
    return { allowed: true, limit: 0, remaining: 0, resetAt: Date.now() };
  }

  const limiter = getUpstashLimiter(bucket);
  if (limiter) {
    try {
      const result = await limiter.limit(userId);
      return { allowed: result.success, limit: result.limit, remaining: result.remaining, resetAt: result.reset };
    } catch (error) {
      // Fail open: a Redis hiccup should not lock everyone out.
      console.warn('[RateLimiter] Upstash check failed, falling back to memory:', error);
    }
  }
  return checkMemoryLimit(`${bucket}:${userId}`, config);
}
