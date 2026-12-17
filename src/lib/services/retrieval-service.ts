/**
 * Retrieval Service.
 *
 * Orchestrates the retrieval pipeline:
 * 1. Similarity search or MMR search
 * 2. Score thresholding
 * 3. Keyword-based re-ranking
 * 4. Result formatting with full chunk metadata
 */

import { similaritySearch, mmrSearch, getIntroductoryChunks } from './vector-store-provider';
import type { RetrievalConfig, RetrievalResult, ScoredChunk } from '@/types/retrieval';
import { DEFAULT_RETRIEVAL_CONFIG } from '@/types/retrieval';

const STOPWORDS = new Set([
  'the', 'and', 'for', 'are', 'was', 'were', 'with', 'that', 'this', 'from', 'what', 'which',
  'how', 'why', 'who', 'when', 'where', 'does', 'did', 'can', 'could', 'should', 'would',
  'about', 'into', 'their', 'there', 'they', 'them', 'these', 'those', 'have', 'has', 'had',
  'you', 'your', 'all', 'any', 'each', 'between', 'its', 'not', 'but', 'than', 'then',
  'please', 'explain', 'describe', 'tell', 'give', 'list', 'paper', 'papers', 'document', 'documents',
]);

const MIN_FALLBACK_SCORE = 0.05;
const FALLBACK_COUNT = 3;

function queryTerms(query: string): string[] {
  const terms = query.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  return Array.from(new Set(terms.filter((t) => t.length > 2 && !STOPWORDS.has(t))));
}

/**
 * Retrieve relevant chunks for a query using the configured strategy.
 */
export async function retrieveChunks(
  userId: string,
  query: string,
  config: Partial<RetrievalConfig> = {}
): Promise<RetrievalResult> {
  const startTime = Date.now();
  const mergedConfig: RetrievalConfig = { ...DEFAULT_RETRIEVAL_CONFIG, ...config };

  // Over-fetch when re-ranking, so the re-ranker can promote chunks that
  // narrowly missed the vector top-K.
  const fetchK = mergedConfig.useReranking ? mergedConfig.topK * 2 : mergedConfig.topK;

  const searchResults = mergedConfig.useMMR
    ? await mmrSearch(userId, query, fetchK, mergedConfig.mmrLambda, mergedConfig.documentFilter)
    : await similaritySearch(userId, query, fetchK, mergedConfig.documentFilter);

  let passing = searchResults.filter((result) => result.score >= mergedConfig.similarityThreshold);
  if (passing.length === 0) {
    // Nothing cleared the threshold: keep the best few weak matches rather than
    // answering with no evidence at all (the evaluator will flag them as weak).
    passing = searchResults.filter((result) => result.score > MIN_FALLBACK_SCORE).slice(0, FALLBACK_COUNT);
  }

  let scoredChunks: ScoredChunk[] = passing
    .map((result) => ({
      chunk: result.document,
      similarityScore: result.score,
      finalScore: result.score,
    }));

  if (mergedConfig.useReranking && scoredChunks.length > 1) {
    scoredChunks = reRankChunks(query, scoredChunks);
  }

  scoredChunks = scoredChunks.slice(0, mergedConfig.topK);

  const retrievalTimeMs = Date.now() - startTime;
  console.log(
    `[RetrievalService] "${query.substring(0, 50)}" → ${scoredChunks.length} chunks in ${retrievalTimeMs}ms`
  );

  return {
    chunks: scoredChunks,
    query,
    totalSearched: searchResults.length,
    retrievalTimeMs,
    wasReranked: mergedConfig.useReranking,
  };
}

/**
 * Re-rank chunks using keyword overlap and a short-chunk penalty.
 */
function reRankChunks(query: string, chunks: ScoredChunk[]): ScoredChunk[] {
  const terms = queryTerms(query);

  return chunks
    .map((sc) => {
      let keywordScore = 0;
      if (terms.length > 0) {
        const contentTerms = new Set(sc.chunk.content.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);
        let matchCount = 0;
        for (const term of terms) {
          if (contentTerms.has(term)) matchCount++;
        }
        keywordScore = matchCount / terms.length;
      }

      const lengthFactor = Math.min(1, sc.chunk.content.length / 100);
      const rerankerScore = keywordScore * 0.3 + lengthFactor * 0.1;
      const finalScore = sc.similarityScore * 0.6 + rerankerScore;

      return { ...sc, rerankerScore, finalScore };
    })
    .sort((a, b) => b.finalScore - a.finalScore);
}

/** Merge results, keeping the best score for each chunk. */
function mergeByChunk(groups: ScoredChunk[][]): ScoredChunk[] {
  const best = new Map<string, ScoredChunk>();
  for (const group of groups) {
    for (const sc of group) {
      const existing = best.get(sc.chunk.chunkId);
      if (!existing || sc.finalScore > existing.finalScore) {
        best.set(sc.chunk.chunkId, sc);
      }
    }
  }
  return Array.from(best.values()).sort((a, b) => b.finalScore - a.finalScore);
}

/**
 * Retrieve chunks for multiple queries (for sub-question decomposition).
 * Deduplicates results across queries.
 */
export async function retrieveForMultipleQueries(
  userId: string,
  queries: string[],
  config: Partial<RetrievalConfig> = {}
): Promise<RetrievalResult> {
  const startTime = Date.now();
  const results = await Promise.all(queries.map((q) => retrieveChunks(userId, q, config)));
  const mergedChunks = mergeByChunk(results.map((r) => r.chunks));

  return {
    chunks: mergedChunks,
    query: queries.join(' | '),
    totalSearched: mergedChunks.length,
    retrievalTimeMs: Date.now() - startTime,
    wasReranked: true,
  };
}

/**
 * Retrieve a balanced set of top chunks from each document separately, for
 * every query. This prevents a single document from dominating the context.
 */
export async function retrieveBalancedAcrossDocuments(
  userId: string,
  queries: string[],
  documentIds: string[],
  config: Partial<RetrievalConfig> = {}
): Promise<RetrievalResult> {
  const startTime = Date.now();
  const mergedConfig: RetrievalConfig = { ...DEFAULT_RETRIEVAL_CONFIG, ...config };

  // At least 3 chunks per document to guarantee coverage
  const chunksPerDoc = Math.max(3, Math.ceil(mergedConfig.topK / Math.max(1, documentIds.length)));
  const perDocument: ScoredChunk[][] = [];

  console.log(
    `[RetrievalService] BDR: ${documentIds.length} docs × ${queries.length} queries × ${chunksPerDoc} chunks`
  );

  for (const docId of documentIds) {
    const perQuery = await Promise.all(
      queries.map((query) =>
        retrieveChunks(userId, query, {
          ...mergedConfig,
          topK: chunksPerDoc,
          // Very low threshold so local embeddings don't drop an entire paper on broad queries
          similarityThreshold: 0.01,
          documentFilter: [docId],
          useReranking: true,
        })
      )
    );

    // Keep chunksPerDoc per document overall, so more sub-questions don't blow up the context.
    const docChunks = mergeByChunk(perQuery.map((r) => r.chunks)).slice(0, chunksPerDoc * Math.min(queries.length, 2));

    if (docChunks.length > 0) {
      perDocument.push(docChunks);
    } else {
      // Fallback: the opening chunks of the document
      perDocument.push(
        getIntroductoryChunks(userId, docId, chunksPerDoc).map((chunk) => ({
          chunk,
          similarityScore: 0.15,
          finalScore: 0.15,
        }))
      );
    }
  }

  const sortedChunks = perDocument.flat().sort((a, b) => b.finalScore - a.finalScore);

  return {
    chunks: sortedChunks,
    query: queries.join(' | '),
    totalSearched: sortedChunks.length,
    retrievalTimeMs: Date.now() - startTime,
    wasReranked: true,
  };
}
