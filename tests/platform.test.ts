import { describe, expect, it } from 'vitest';
import { checkMemoryLimit } from '@/lib/services/rate-limiter';
import {
  appendToConversation,
  createConversation,
  deleteConversation,
  formatHistory,
  getMessages,
  listConversations,
  titleFromMessage,
} from '@/lib/services/conversation-store';
import { isLoginAllowed, parseAllowlist } from '@/lib/auth-allowlist';
import type { ChatMessage } from '@/types/chat';

const message = (role: 'user' | 'assistant', content: string): ChatMessage => ({
  id: `${role}_${content.length}_${Math.random()}`,
  role,
  content,
  timestamp: new Date().toISOString(),
});

describe('rate limiter (in-memory)', () => {
  it('allows up to the limit, then blocks until the window resets', () => {
    const config = { limit: 2, windowSeconds: 60 };
    const now = 1_000_000;
    expect(checkMemoryLimit('t:user', config, now).allowed).toBe(true);
    expect(checkMemoryLimit('t:user', config, now).allowed).toBe(true);
    expect(checkMemoryLimit('t:user', config, now).allowed).toBe(false);
    expect(checkMemoryLimit('t:user', config, now + 61_000).allowed).toBe(true);
  });

  it('counts each user separately', () => {
    const config = { limit: 1, windowSeconds: 60 };
    expect(checkMemoryLimit('t:a', config).allowed).toBe(true);
    expect(checkMemoryLimit('t:b', config).allowed).toBe(true);
  });
});

describe('conversation store (in-memory)', () => {
  it('saves messages per user and lists newest first', async () => {
    const first = await createConversation('u1', 'What is attention?');
    await appendToConversation('u1', first, [message('user', 'What is attention?'), message('assistant', 'A mechanism.')]);
    await new Promise((resolve) => setTimeout(resolve, 5)); // distinct timestamps for ordering
    const second = await createConversation('u1', 'Second chat');

    const list = await listConversations('u1');
    expect(list.map((c) => c.id)).toEqual([second.id, first.id]);
    expect(list[1].messageCount).toBe(2);
    expect((await getMessages('u1', first.id)).map((m) => m.content)).toEqual(['What is attention?', 'A mechanism.']);
    expect(await listConversations('someone-else')).toEqual([]);
  });

  it('deletes conversations', async () => {
    const c = await createConversation('u2', 'temp');
    await deleteConversation('u2', c.id);
    expect(await listConversations('u2')).toEqual([]);
  });

  it('formats history without the documents header and truncates long answers', () => {
    const header = '📚 **Documents Analyzed:**\n- [x] **a.pdf**\n\n---\n\n';
    const history = formatHistory([message('user', 'Q1'), message('assistant', header + 'A'.repeat(3000))]);
    expect(history).toContain('User: Q1');
    expect(history).not.toContain('Documents Analyzed');
    expect(history).toContain('…[truncated]');
  });

  it('builds short titles from the first message', () => {
    expect(titleFromMessage('  hello   world ')).toBe('hello world');
    expect(titleFromMessage('x'.repeat(100))).toHaveLength(60);
  });
});

describe('sign-in allowlist', () => {
  it('allows everyone when no allowlist is set', () => {
    expect(isLoginAllowed('anyone', parseAllowlist(''))).toBe(true);
  });

  it('matches logins case-insensitively', () => {
    const list = parseAllowlist('IamAlag, friend ');
    expect(isLoginAllowed('iamalag', list)).toBe(true);
    expect(isLoginAllowed('Friend', list)).toBe(true);
    expect(isLoginAllowed('stranger', list)).toBe(false);
    expect(isLoginAllowed(undefined, list)).toBe(false);
  });
});
