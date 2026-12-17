/**
 * Chat API Route.
 *
 * POST /api/chat  { message, conversationId?, documentIds? }
 *
 * 1. Authenticates the user and applies the chat rate limit.
 * 2. Loads (or creates) the conversation and its recent history.
 * 3. Runs the agent pipeline and streams its events as Server-Sent Events:
 *    conversation, thinking, content, citations, suggestions, error, done.
 * 4. Saves the question and the finished answer to the conversation.
 */

import { NextRequest, NextResponse } from 'next/server';
import { processQuestion } from '@/lib/services/agent-orchestrator';
import {
  appendToConversation,
  createConversation,
  formatHistory,
  getConversation,
  getMessages,
} from '@/lib/services/conversation-store';
import { enforceRateLimit, requireUser } from '@/lib/api-guard';
import { generateMessageId } from '@/lib/utils/id-generator';
import type { ChatMessage, Citation, StreamEvent, ThinkingStep } from '@/types/chat';

/** Maximum request duration for long reasoning chains */
export const maxDuration = 120;

const MAX_MESSAGE_LENGTH = 4000;
const MAX_SELECTED_DOCUMENTS = 50;
const HISTORY_MESSAGES = 6;

interface ChatRequestBody {
  message?: unknown;
  conversationId?: unknown;
  documentIds?: unknown;
}

export async function POST(request: NextRequest) {
  const guard = await requireUser();
  if (guard.response) return guard.response;
  const { user } = guard;

  let body: ChatRequestBody;
  try {
    body = (await request.json()) as ChatRequestBody;
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const message = typeof body.message === 'string' ? body.message.trim() : '';
  if (!message) {
    return NextResponse.json({ error: 'Message is required' }, { status: 400 });
  }
  if (message.length > MAX_MESSAGE_LENGTH) {
    return NextResponse.json({ error: `Message is too long (max ${MAX_MESSAGE_LENGTH} characters).` }, { status: 400 });
  }

  const documentIds = Array.isArray(body.documentIds)
    ? body.documentIds.filter((id): id is string => typeof id === 'string').slice(0, MAX_SELECTED_DOCUMENTS)
    : undefined;

  const limited = await enforceRateLimit(user, 'chat');
  if (limited) return limited;

  // Continue an existing conversation (only one the user owns) or start a new one.
  let conversation = typeof body.conversationId === 'string'
    ? await getConversation(user.id, body.conversationId)
    : undefined;
  if (typeof body.conversationId === 'string' && !conversation) {
    return NextResponse.json({ error: 'Conversation not found' }, { status: 404 });
  }

  // History is read BEFORE the new question is saved, so it is never duplicated in the prompt.
  const history = conversation
    ? formatHistory(await getMessages(user.id, conversation.id, HISTORY_MESSAGES), HISTORY_MESSAGES)
    : '';
  conversation ??= await createConversation(user.id, message);

  const userMessage: ChatMessage = {
    id: generateMessageId(),
    role: 'user',
    content: message,
    timestamp: new Date().toISOString(),
  };

  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      const send = (event: StreamEvent | { type: 'conversation'; data: { id: string; title: string } }) =>
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));

      // Collected so the finished answer can be saved exactly as the user saw it.
      let content = '';
      let citations: Citation[] = [];
      let suggestions: string[] = [];
      const steps = new Map<string, ThinkingStep>();
      let failed = false;

      send({ type: 'conversation', data: { id: conversation.id, title: conversation.title } });

      try {
        for await (const event of processQuestion({ userId: user.id, question: message, history, documentIds })) {
          if (event.type === 'content') content += event.data as string;
          else if (event.type === 'citations') citations = event.data as Citation[];
          else if (event.type === 'suggestions') suggestions = event.data as string[];
          else if (event.type === 'thinking') {
            const step = event.data as ThinkingStep;
            steps.set(step.id, step);
          } else if (event.type === 'error') failed = true;
          send(event);
        }
      } catch (error) {
        failed = true;
        send({
          type: 'error',
          data: { message: error instanceof Error ? error.message : 'An unexpected error occurred' },
        });
      }

      try {
        const assistantMessage: ChatMessage = {
          id: generateMessageId(),
          role: 'assistant',
          content: content || (failed ? 'Sorry, something went wrong while answering this question.' : ''),
          timestamp: new Date().toISOString(),
          citations,
          thinkingSteps: Array.from(steps.values()),
          suggestedQuestions: suggestions,
        };
        await appendToConversation(user.id, conversation, [userMessage, assistantMessage]);
      } catch (error) {
        console.error('[Chat API] Could not save conversation:', error);
      } finally {
        controller.close();
      }
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    },
  });
}
