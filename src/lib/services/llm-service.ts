/**
 * LLM Service.
 * 
 * Wraps the Groq-hosted Llama chat models with streaming support.
 * Provides both streaming and non-streaming interfaces.
 */

import { ChatGroq } from '@langchain/groq';
import { HumanMessage, SystemMessage } from '@langchain/core/messages';
import { getConfig } from '@/lib/config';

/** Fail fast on outages / bad keys instead of LangChain's default 6 retries with backoff. */
const MAX_RETRIES = 2;
const PLANNER_TIMEOUT_MS = 30_000;
const SYNTHESIZER_TIMEOUT_MS = 90_000;

/** Singleton LLM instances */
let plannerInstance: ChatGroq | null = null;
let synthesizerInstance: ChatGroq | null = null;

/**
 * Get or create the Planner LLM instance (Llama 8B for fast, structured tasks).
 */
function getPlannerLLM(): ChatGroq {
  if (!plannerInstance) {
    const config = getConfig();
    const apiKey = config.groq.apiKey;
    if (!apiKey) {
      throw new Error(
        'GROQ_API_KEY is not set. Get your Groq API key and ' +
        'add it to your .env.local file as GROQ_API_KEY=gsk_...'
      );
    }
    plannerInstance = new ChatGroq({
      apiKey,
      model: 'llama-3.1-8b-instant', // Extremely fast and low TPM cost for structured JSON steps
      temperature: 0.1,
      maxTokens: 1024,
      maxRetries: MAX_RETRIES,
    });
  }
  return plannerInstance;
}

/**
 * Get or create the Synthesizer LLM instance (Llama 70B for high-fidelity writing).
 */
function getSynthesizerLLM(): ChatGroq {
  if (!synthesizerInstance) {
    const config = getConfig();
    const apiKey = config.groq.apiKey;
    if (!apiKey) {
      throw new Error(
        'GROQ_API_KEY is not set. Get your Groq API key and ' +
        'add it to your .env.local file as GROQ_API_KEY=gsk_...'
      );
    }
    synthesizerInstance = new ChatGroq({
      apiKey,
      model: config.groq.chatModel || 'llama-3.3-70b-versatile', // High reasoning capability
      temperature: 0.3,
      maxTokens: 4096,
      streaming: true,
      maxRetries: MAX_RETRIES,
    });
  }
  return synthesizerInstance;
}

/**
 * Generate a non-streaming response from the LLM.
 * Used for planning and evaluation steps where we need the full response.
 */
export async function generateResponse(
  systemPrompt: string,
  userPrompt: string
): Promise<string> {
  const llm = getPlannerLLM();
  const response = await llm.invoke(
    [new SystemMessage(systemPrompt), new HumanMessage(userPrompt)],
    { timeout: PLANNER_TIMEOUT_MS }
  );
  return messageContentToString(response.content);
}

function messageContentToString(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === 'string' ? part : (part as { text?: string })?.text ?? ''))
      .join('');
  }
  return '';
}

/**
 * Generate a streaming response from the LLM.
 * Yields chunks of text as they are generated.
 */
export async function* generateStreamingResponse(
  systemPrompt: string,
  userPrompt: string
): AsyncGenerator<string> {
  const llm = getSynthesizerLLM();
  const stream = await llm.stream(
    [new SystemMessage(systemPrompt), new HumanMessage(userPrompt)],
    { timeout: SYNTHESIZER_TIMEOUT_MS }
  );

  for await (const chunk of stream) {
    const content = chunk.content;
    if (typeof content === 'string' && content.length > 0) {
      yield content;
    }
  }
}

/**
 * Fill {placeholders} in a prompt template in a single pass.
 *
 * - Every occurrence is replaced (String.replace with a string only replaces the first,
 *   which left a literal "{question}" in the report title).
 * - Values are inserted verbatim: with String.replace, "$&", "$'" etc. inside document
 *   text were interpreted as replacement patterns and corrupted the prompt.
 * - Inserted values are never re-scanned, so a document containing "{evidence}" is harmless.
 * - "{{" / "}}" become literal braces (used in the JSON examples).
 */
export function fillTemplate(template: string, values: Record<string, string>): string {
  return template.replace(/\{\{|\}\}|\{(\w+)\}/g, (match, key: string | undefined) => {
    if (match === '{{') return '{';
    if (match === '}}') return '}';
    return key !== undefined && Object.prototype.hasOwnProperty.call(values, key) ? values[key] : match;
  });
}

/**
 * Parse JSON from LLM response, handling common formatting issues.
 * LLMs sometimes wrap JSON in markdown code fences.
 */
export function parseLLMJson<T>(response: string): T {
  let cleaned = response.trim();

  // Strategy 1: Extract from ```json ... ``` code fence
  const fenceMatch = cleaned.match(/```(?:json)?\s*\n?([\s\S]*?)```/);
  if (fenceMatch) {
    cleaned = fenceMatch[1].trim();
  }

  // Strategy 2: If still not pure JSON, find the first { ... } or [ ... ] block
  if (!cleaned.startsWith('{') && !cleaned.startsWith('[')) {
    const objectMatch = cleaned.match(/(\{[\s\S]*\})/);
    const arrayMatch = cleaned.match(/(\[[\s\S]*\])/);
    if (objectMatch) {
      cleaned = objectMatch[1];
    } else if (arrayMatch) {
      cleaned = arrayMatch[1];
    }
  }

  try {
    return JSON.parse(cleaned) as T;
  } catch {
    console.error('[LLMService] Failed to parse JSON response:', cleaned.substring(0, 300));
    throw new Error('Failed to parse LLM response as JSON');
  }
}
