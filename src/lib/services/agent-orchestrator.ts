/**
 * Agent Orchestrator — The Agentic Reasoning Engine.
 * 
 * Implements a multi-step reasoning loop that goes far beyond simple RAG:
 * 
 * 1. PLAN      → Analyze the question complexity
 * 2. DECOMPOSE → Break complex questions into sub-questions
 * 3. RETRIEVE  → Search for relevant evidence
 * 4. EVALUATE  → Assess evidence quality and sufficiency
 * 5. RE-RETRIEVE → If evidence is weak, search again with refined queries
 * 6. SYNTHESIZE → Generate a grounded answer with citations
 * 7. CITE      → Extract and format source citations
 * 
 * Each step emits ThinkingStep events for the UI's thinking panel.
 * The entire pipeline streams results back to the client in real-time.
 */

import { generateResponse, generateStreamingResponse, parseLLMJson, fillTemplate } from './llm-service';
import { retrieveChunks, retrieveForMultipleQueries, retrieveBalancedAcrossDocuments } from './retrieval-service';
import { addMessage, getFormattedHistory, addDocumentReference } from './memory-service';
import { hasDocuments, getStoredDocumentIds } from './vector-store-provider';
import { getDocumentList } from './document-store';
import { getConfig, MAX_EVIDENCE_TOKENS } from '@/lib/config';
import { SYSTEM_PROMPT } from '@/lib/prompts/system-prompt';
import { PLANNER_PROMPT } from '@/lib/prompts/planner-prompt';
import { EVALUATOR_PROMPT } from '@/lib/prompts/evaluator-prompt';
import { SYNTHESIZER_PROMPT, REPORT_PROMPT, COMPARE_PROMPT } from '@/lib/prompts/synthesizer-prompt';
import { generateMessageId, generateStepId } from '@/lib/utils/id-generator';
import type { ChatMessage, Citation, ThinkingStep, StreamEvent } from '@/types/chat';
import type { AgentPlan, EvidenceEvaluation, AgentConfig } from '@/types/agent';
import type { ScoredChunk } from '@/types/retrieval';
import { DEFAULT_AGENT_CONFIG } from '@/types/agent';

type DocumentListEntry = { id: string; fileName: string; title: string };

/** Maximum number of citations returned to the UI */
const MAX_CITATIONS = 8;

/**
 * Run the agentic reasoning pipeline for a user question.
 * Yields StreamEvent objects that the API route serializes as SSE.
 */
export async function* processQuestion(
  question: string,
  sessionId: string,
  config: Partial<AgentConfig> = {}
): AsyncGenerator<StreamEvent> {
  const agentConfig = { ...DEFAULT_AGENT_CONFIG, ...config };
  const thinkingSteps: ThinkingStep[] = [];
  const allEvidence: ScoredChunk[] = [];
  let citations: Citation[] = [];

  // Read history BEFORE saving the new question, otherwise the question
  // appears twice in every prompt (once as history, once as the question).
  const history = getFormattedHistory(sessionId);

  // Save user message to history
  const userMessage: ChatMessage = {
    id: generateMessageId(),
    role: 'user',
    content: question,
    timestamp: new Date().toISOString(),
  };
  addMessage(sessionId, userMessage);

  // Check if documents are available
  if (!(await hasDocuments())) {
    yield { type: 'content', data: 'Please upload some documents first before asking questions. I need document context to provide accurate, grounded answers.' };
    yield { type: 'done', data: { message: 'complete' } };
    return;
  }

  try {
    // ============================================================
    // STEP 1: PLANNING
    // ============================================================
    const planStep = createThinkingStep('planning', 'Analyzing Question', 'Understanding the question and planning the research approach...');
    yield { type: 'thinking', data: planStep };
    thinkingSteps.push(planStep);

    // Fetch the document list once per request (each call is a Redis round-trip).
    const documentList = await getDocumentList();
    const docListText = formatDocumentList(documentList);

    const plan = await planQuestion(question, history, docListText);
    console.log('[AgentOrchestrator] Plan:', plan);

    applyDeterministicIntentOverride(plan, question, documentList.length);
    
    completeStep(planStep, `Strategy: ${plan.strategy} (Difficulty: ${plan.difficulty}/5)`);
    yield { type: 'thinking', data: planStep };

    // ============================================================
    // STEP 2: DECOMPOSITION (if complex)
    // ============================================================
    const queries: string[] = [];

    if (plan.isComplex && plan.subQuestions.length > 0 && agentConfig.enableDecomposition) {
      const decomposeStep = createThinkingStep(
        'decomposing',
        'Breaking Down Question',
        `Decomposing into ${plan.subQuestions.length} sub-questions...`
      );
      yield { type: 'thinking', data: decomposeStep };
      thinkingSteps.push(decomposeStep);

      for (const sq of plan.subQuestions) {
        queries.push(sq.question);
      }

      completeStep(decomposeStep, `Sub-questions: ${queries.map((q, i) => `${i + 1}. ${q}`).join('; ')}`);
      yield { type: 'thinking', data: decomposeStep };
    } else {
      queries.push(question);
    }

    // ============================================================
    // STEP 3: RETRIEVAL
    // ============================================================
    let retrievalRound = 0;
    let evidenceIsSufficient = false;
    const topK = getConfig().rag.retrievalTopK;
    const triedQueries = new Set(queries.map(q => q.toLowerCase()));

    const docIds = await getStoredDocumentIds();
    // Use balanced per-document retrieval whenever there are multiple documents
    const isMultiDocSearch = docIds.length > 1;
    const docNamesList = documentList.map(d => `\n✓ ${d.fileName}`).join('');

    while (retrievalRound < agentConfig.maxRetrievalRounds && !evidenceIsSufficient) {
      retrievalRound++;

      const searchStep = createThinkingStep(
        retrievalRound === 1 ? 'searching' : 're-searching',
        retrievalRound === 1
          ? (isMultiDocSearch ? `Reading ${docIds.length} Papers` : 'Searching Documents')
          : `Re-searching (Round ${retrievalRound})`,
        isMultiDocSearch 
          ? `Reading papers:${docNamesList}`
          : `Searching across documents...`
      );
      yield { type: 'thinking', data: searchStep };
      thinkingSteps.push(searchStep);

      // Retrieve balanced chunks per document (for every sub-question) or standard search
      const result = isMultiDocSearch
        ? await retrieveBalancedAcrossDocuments(queries, docIds, { topK })
        : (queries.length > 1
            ? await retrieveForMultipleQueries(queries, { topK })
            : await retrieveChunks(queries[0], { topK }));

      // Merge evidence (deduplicate by chunk ID)
      const existingIds = new Set(allEvidence.map(e => e.chunk.chunkId));
      for (const chunk of result.chunks) {
        if (!existingIds.has(chunk.chunk.chunkId)) {
          allEvidence.push(chunk);
          existingIds.add(chunk.chunk.chunkId);
        }
      }

      // Count how many unique documents are represented
      const coveredDocIds = new Set(allEvidence.map(e => e.chunk.documentId));

      completeStep(searchStep, isMultiDocSearch 
        ? `Retrieved ${result.chunks.length} chunks covering ${coveredDocIds.size}/${docIds.length} papers`
        : `Found ${result.chunks.length} relevant chunks (${result.retrievalTimeMs}ms)`);
      yield { type: 'thinking', data: searchStep };

      // Track referenced documents
      for (const docId of new Set(result.chunks.map(c => c.chunk.documentId))) {
        addDocumentReference(sessionId, docId);
      }

      // ============================================================
      // STEP 4: EVIDENCE EVALUATION
      // ============================================================
      if (isMultiDocSearch) {
        const evalStep = createThinkingStep(
          'evaluating',
          'Evaluating Evidence',
          'Checking document coverage...'
        );
        yield { type: 'thinking', data: evalStep };
        thinkingSteps.push(evalStep);

        const coveragePct = Math.round((coveredDocIds.size / docIds.length) * 100);
        evidenceIsSufficient = true;
        completeStep(evalStep, `Coverage: ${coveredDocIds.size}/${docIds.length} papers (${coveragePct}%) — Sufficient`);
        yield { type: 'thinking', data: evalStep };
      } else if (retrievalRound >= agentConfig.maxRetrievalRounds) {
        // Last round: the answer is generated regardless, so skip the LLM evaluation call.
        evidenceIsSufficient = true;
      } else {
        const evalStep = createThinkingStep(
          'evaluating',
          'Evaluating Evidence',
          'Assessing whether the retrieved evidence is sufficient...'
        );
        yield { type: 'thinking', data: evalStep };
        thinkingSteps.push(evalStep);

        const evaluation = await evaluateEvidence(question, allEvidence, docListText);

        // Only search again if the evaluator proposed queries we have not tried yet;
        // repeating identical queries returns identical chunks and wastes a round.
        const newQueries = evaluation.suggestions
          .filter(q => !triedQueries.has(q.toLowerCase()))
          .slice(0, 3);
        evidenceIsSufficient = evaluation.isSufficient || newQueries.length === 0;

        let relevanceLabel = 'Low Relevance';
        if (evaluation.qualityScore >= 0.75) {
          relevanceLabel = 'High Relevance (Solid evidence base)';
        } else if (evaluation.qualityScore >= 0.45) {
          relevanceLabel = 'Moderate Relevance (Contextual coverage)';
        }

        if (evidenceIsSufficient) {
          completeStep(evalStep, `Evidence Quality: [ ${relevanceLabel} ] — Sufficient`);
        } else {
          completeStep(evalStep, `Evidence Quality: [ ${relevanceLabel} ] — Expanding retrieval...`);
          queries.length = 0;
          queries.push(...newQueries);
          newQueries.forEach(q => triedQueries.add(q.toLowerCase()));
        }
        yield { type: 'thinking', data: evalStep };
      }
    }

    // ============================================================
    // STEP 5: SYNTHESIS
    // ============================================================
    const synthesizeStep = createThinkingStep(
      'synthesizing',
      'Generating Answer',
      'Synthesizing a comprehensive answer from the evidence...'
    );
    yield { type: 'thinking', data: synthesizeStep };
    thinkingSteps.push(synthesizeStep);

    // Build evidence context for the synthesizer, within a token budget and
    // keeping every document represented.
    const synthesisEvidence = selectBalancedEvidence(allEvidence, Infinity, MAX_EVIDENCE_TOKENS);
    const evidenceContext = formatEvidenceForPrompt(synthesisEvidence);

    // Route dynamically based on detected intent
    let targetPrompt = SYNTHESIZER_PROMPT;
    if (plan.taskIntent === 'report' || plan.taskIntent === 'explain_all') {
      targetPrompt = REPORT_PROMPT;
    } else if (plan.taskIntent === 'compare') {
      targetPrompt = COMPARE_PROMPT;
    }

    // Detect if user requested specific formatting constraints (e.g. bullets, table)
    const formatInstructions = getFormatInstructions(question);

    const synthesizerPrompt = fillTemplate(targetPrompt, {
      question,
      history: history || 'No previous conversation.',
      evidence: evidenceContext,
      format_instructions: formatInstructions,
    });

    // Build list of unique documents involved
    const uniqueDocsMap = new Map<string, string>(); // id -> fileName
    for (const sc of synthesisEvidence) {
      uniqueDocsMap.set(sc.chunk.documentId, sc.chunk.documentName);
    }
    
    let documentsHeader = '';
    if (uniqueDocsMap.size > 0) {
      documentsHeader = `📚 **Documents Analyzed:**\n`;
      uniqueDocsMap.forEach((fileName) => {
        documentsHeader += `- [x] **${fileName}**\n`;
      });
      documentsHeader += `\n---\n\n`;
    }

    // Prepend document checklist to the response stream
    if (documentsHeader) {
      yield { type: 'content', data: documentsHeader };
    }

    // Stream the synthesized answer
    let fullAnswer = '';
    for await (const chunk of generateStreamingResponse(SYSTEM_PROMPT, synthesizerPrompt)) {
      fullAnswer += chunk;
      yield { type: 'content', data: chunk };
    }

    completeStep(synthesizeStep, 'Answer generated successfully');
    yield { type: 'thinking', data: synthesizeStep };

    // ============================================================
    // STEP 6: CITATIONS
    // ============================================================
    citations = extractCitations(synthesisEvidence);
    if (citations.length > 0) {
      yield { type: 'citations', data: citations };
    }

    // Extract suggested follow-up questions from the answer
    const suggestions = extractSuggestions(fullAnswer);
    if (suggestions.length > 0) {
      yield { type: 'suggestions', data: suggestions };
    }

    // Save assistant message to history (without the documents header, which
    // would only waste tokens when replayed as history)
    const assistantMessage: ChatMessage = {
      id: generateMessageId(),
      role: 'assistant',
      content: fullAnswer,
      timestamp: new Date().toISOString(),
      citations,
      thinkingSteps,
      suggestedQuestions: suggestions,
    };
    addMessage(sessionId, assistantMessage);

    // Mark complete
    const completeStep2 = createThinkingStep('complete', 'Complete', 'Research complete');
    completeStep2.status = 'complete';
    yield { type: 'thinking', data: completeStep2 };
    yield { type: 'done', data: { message: 'complete' } };

  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : 'An unexpected error occurred';
    console.error('[AgentOrchestrator] Error:', errorMessage);
    yield { type: 'error', data: { message: errorMessage } };
    yield { type: 'done', data: { message: 'error' } };
  }
}

function formatDocumentList(docs: DocumentListEntry[]): string {
  return docs.map(d => `- ${d.fileName} (${d.title})`).join('\n') || 'No documents available.';
}

const TASK_INTENTS = ['explain_all', 'compare', 'report', 'insights', 'quiz', 'qa'] as const;

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  const n = typeof value === 'number' ? value : parseFloat(String(value));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

function toStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((v): v is string => typeof v === 'string' && v.trim().length > 0).map(v => v.trim())
    : [];
}

/**
 * Plan how to answer the question using the LLM.
 * The model's JSON is validated field by field, so a partial or oddly typed
 * response degrades gracefully instead of crashing the request.
 */
async function planQuestion(question: string, history: string, docListText: string): Promise<AgentPlan> {
  const plannerPrompt = fillTemplate(PLANNER_PROMPT, {
    question,
    history: history || 'No previous conversation.',
    documentList: docListText,
  });

  const fallback: AgentPlan = {
    originalQuestion: question,
    isComplex: false,
    strategy: 'Direct retrieval and answer',
    difficulty: 1,
    taskIntent: 'qa',
    subQuestions: [],
  };

  try {
    const response = await generateResponse(SYSTEM_PROMPT, plannerPrompt);
    const parsed = parseLLMJson<Record<string, unknown>>(response);

    const rawSubQuestions = Array.isArray(parsed.subQuestions) ? parsed.subQuestions : [];
    const subQuestions = rawSubQuestions
      .map((sq) => (typeof sq === 'string' ? { question: sq } : (sq as { question?: unknown; reasoning?: unknown })))
      .filter((sq) => typeof sq?.question === 'string' && sq.question.trim().length > 0)
      .slice(0, 5)
      .map((sq, i) => ({
        id: `sq_${i}`,
        question: String(sq.question).trim(),
        reasoning: typeof sq.reasoning === 'string' ? sq.reasoning : '',
        answered: false,
      }));

    const intent = TASK_INTENTS.find(t => t === parsed.taskIntent) ?? 'qa';

    return {
      originalQuestion: question,
      isComplex: parsed.isComplex === true && subQuestions.length > 0,
      strategy: typeof parsed.strategy === 'string' && parsed.strategy ? parsed.strategy : fallback.strategy,
      difficulty: Math.round(clampNumber(parsed.difficulty, 1, 5, 1)),
      taskIntent: intent,
      subQuestions,
    };
  } catch (error) {
    console.warn('[AgentOrchestrator] Planning failed, using simple strategy:', error);
    return fallback;
  }
}

/**
 * Evaluate the quality and sufficiency of retrieved evidence.
 */
async function evaluateEvidence(
  question: string,
  evidence: ScoredChunk[],
  docListText: string
): Promise<EvidenceEvaluation> {
  if (evidence.length === 0) {
    return {
      qualityScore: 0,
      isSufficient: false,
      gaps: ['No evidence was retrieved'],
      suggestions: [question],
    };
  }

  const evidenceText = formatEvidenceForPrompt(selectBalancedEvidence(evidence, 12, MAX_EVIDENCE_TOKENS / 3));
  const evalPrompt = fillTemplate(EVALUATOR_PROMPT, {
    question,
    documentList: docListText,
    evidence: evidenceText,
  });

  try {
    const response = await generateResponse(SYSTEM_PROMPT, evalPrompt);
    const parsed = parseLLMJson<Record<string, unknown>>(response);
    const qualityScore = clampNumber(parsed.qualityScore, 0, 1, 0.6);
    return {
      qualityScore,
      isSufficient: typeof parsed.isSufficient === 'boolean' ? parsed.isSufficient : qualityScore >= 0.5,
      gaps: toStringArray(parsed.gaps),
      suggestions: toStringArray(parsed.suggestions),
    };
  } catch (error) {
    console.warn('[AgentOrchestrator] Evaluation failed, assuming sufficient:', error);
    return {
      qualityScore: 0.6,
      isSufficient: true,
      gaps: [],
      suggestions: [],
    };
  }
}

/**
 * Pick evidence by score, round-robin across documents so every document keeps
 * representation, stopping at maxItems or the token budget.
 */
function selectBalancedEvidence(
  evidence: ScoredChunk[],
  maxItems: number,
  maxTokens: number
): ScoredChunk[] {
  const byDoc = new Map<string, ScoredChunk[]>();
  for (const sc of [...evidence].sort((a, b) => b.finalScore - a.finalScore)) {
    const list = byDoc.get(sc.chunk.documentId) ?? [];
    list.push(sc);
    byDoc.set(sc.chunk.documentId, list);
  }

  const queues = Array.from(byDoc.values());
  const selected: ScoredChunk[] = [];
  let tokens = 0;

  for (let round = 0; selected.length < maxItems; round++) {
    let addedThisRound = false;
    for (const queue of queues) {
      const sc = queue[round];
      if (!sc || selected.length >= maxItems) continue;
      if (tokens + sc.chunk.tokenCount > maxTokens && selected.length > 0) continue;
      selected.push(sc);
      tokens += sc.chunk.tokenCount;
      addedThisRound = true;
    }
    if (!addedThisRound) break;
  }

  return selected.sort((a, b) => b.finalScore - a.finalScore);
}

function escapeAttribute(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * Format evidence chunks into a text prompt for the LLM.
 */
function formatEvidenceForPrompt(chunks: ScoredChunk[]): string {
  const groupedByDocument = new Map<string, ScoredChunk[]>();

  for (const chunk of chunks) {
    const documentChunks = groupedByDocument.get(chunk.chunk.documentId) || [];
    documentChunks.push(chunk);
    groupedByDocument.set(chunk.chunk.documentId, documentChunks);
  }

  let evidenceIndex = 1;
  const sections: string[] = [];

  groupedByDocument.forEach((documentChunks, documentId) => {
    const documentName = documentChunks[0]?.chunk.documentName || documentId;
    const items = documentChunks
      .map((sc) => {
        // Escape wrapper tags (with or without attributes, any case) so document
        // text cannot close the evidence block and pose as instructions.
        const sanitizedContent = sc.chunk.content.replace(
          /<(\/?)(evidence_context|evidence_item|document_summary)\b/gi,
          '&lt;$1$2'
        );

        return (
          `<evidence_item id="${evidenceIndex++}">\n` +
          `Source: ${sc.chunk.documentName}, Page ${sc.chunk.pageNumber}\n` +
          `Section: ${sc.chunk.sectionHeading}\n` +
          `Relevance: ${(sc.finalScore * 100).toFixed(0)}%\n` +
          `Content:\n${sanitizedContent}\n` +
          `</evidence_item>`
        );
      })
      .join('\n\n');

    sections.push(`<document_summary name="${escapeAttribute(documentName)}">\n${items}\n</document_summary>`);
  });

  return sections.join('\n\n---\n\n');
}

function applyDeterministicIntentOverride(
  plan: AgentPlan,
  question: string,
  documentCount: number
): void {
  const lower = question.toLowerCase();
  const broadRequestSignals = [
    'all',
    'every',
    'everything',
    'overview',
    'summarize',
    'summary',
    'understand',
    'explain',
    'papers',
    'documents',
    'docs',
    'complete',
    'entire',
    'whole',
  ];

  const isBroadMultiDocRequest = documentCount > 1 && broadRequestSignals.some((signal) => lower.includes(signal));

  if (isBroadMultiDocRequest) {
    plan.taskIntent = 'explain_all';
    if (!plan.isComplex) {
      plan.isComplex = true;
    }
    if (!plan.strategy || plan.strategy === 'Direct retrieval and answer') {
      plan.strategy = 'Broad multi-document overview and synthesis';
    }
  }
}

/**
 * Extract citations from the scored evidence chunks.
 */
function extractCitations(evidence: ScoredChunk[]): Citation[] {
  // Top chunks as citations, keeping every document represented
  return selectBalancedEvidence(evidence, MAX_CITATIONS, Infinity).map(sc => ({
    documentId: sc.chunk.documentId,
    documentName: sc.chunk.documentName,
    pageNumber: sc.chunk.pageNumber,
    sectionHeading: sc.chunk.sectionHeading,
    quotation: sc.chunk.content.length > 200
      ? sc.chunk.content.substring(0, 200) + '...'
      : sc.chunk.content,
    chunkId: sc.chunk.chunkId,
    relevanceScore: sc.finalScore,
  }));
}

/**
 * Extract suggested follow-up questions from the LLM's answer.
 */
function extractSuggestions(answer: string): string[] {
  const suggestions: string[] = [];
  
  // Look for numbered questions after "Suggested Follow-up" or similar headers
  const followUpSection = answer.match(/(?:suggested|follow[- ]?up|related)\s*(?:questions?)?:?\s*\n([\s\S]*?)(?:\n\n|$)/i);
  if (followUpSection) {
    const lines = followUpSection[1].split('\n');
    for (const line of lines) {
      const cleaned = line.replace(/^\d+\.\s*/, '').replace(/^\*+\s*/, '').replace(/^-\s*/, '').trim();
      if (cleaned.length > 10 && cleaned.endsWith('?')) {
        suggestions.push(cleaned);
      }
    }
  }

  return suggestions.slice(0, 3);
}

/**
 * Create a new thinking step with pending status.
 */
function createThinkingStep(
  type: ThinkingStep['type'],
  title: string,
  description: string
): ThinkingStep {
  return {
    id: generateStepId(),
    type,
    title,
    description,
    status: 'active',
  };
}

/**
 * Mark a thinking step as complete with an updated description.
 */
function completeStep(step: ThinkingStep, description: string): void {
  step.status = 'complete';
  step.description = description;
}

/**
 * Detect explicit user requests for output formatting constraints.
 */
function getFormatInstructions(question: string): string {
  const lower = question.toLowerCase();
  
  if (lower.includes('bullet point') || lower.includes('bulletpoint') || lower.includes('bullets') || lower.includes('as list') || lower.includes('bulleted')) {
    return `**🚨 USER FORMAT INSTRUCTION (STRICT BULLET POINTS):** The user explicitly requested the output to be in **bullet points**. You must structure your findings, analysis, and report sections primarily using clear, detailed, and well-organized bullet points instead of long paragraphs of text. Do NOT write paragraphs for the Executive Summary or concept breakdowns; use bullet points.`;
  }
  
  if (lower.includes('table') || lower.includes('grid') || lower.includes('matrix')) {
    return `**🚨 USER FORMAT INSTRUCTION (STRICT TABLES):** The user explicitly requested a **table**. Make sure to format comparisons, metrics, datasets, or differences as standard markdown tables.`;
  }
  
  if (lower.includes('paragraph') || lower.includes('prose')) {
    return `**🚨 USER FORMAT INSTRUCTION (STRICT PROSE):** The user explicitly requested **paragraphs/prose**. Structure your explanations and reports as cohesive paragraphs of text rather than bulleted lists.`;
  }
  
  if (lower.includes('brief') || lower.includes('concise') || lower.includes('short')) {
    return `**🚨 USER FORMAT INSTRUCTION (CONCISE):** The user explicitly requested a **brief and concise** response. Keep all explanations short, punchy, and highly focused on the core facts without unnecessary details.`;
  }

  return '';
}
