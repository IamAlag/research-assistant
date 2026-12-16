/**
 * Embedding Service.
 *
 * Deterministic local "hashing trick" embeddings, so uploads and retrieval do not
 * depend on a second external API key. Vectors are L2-normalised Float32Arrays,
 * which means cosine similarity is just a dot product.
 *
 * There is deliberately no cache: computing one embedding takes microseconds, and
 * the old cache keyed on a 32-bit hash could return the wrong vector on a collision
 * while growing without bound.
 */

export type Embedding = Float32Array;

export const EMBEDDING_DIMENSIONS = 768;

// Unicode letters/digits, so accented and non-Latin text is not silently dropped.
const TOKEN_PATTERN = /[\p{L}\p{N}]+/gu;

// Function words carry no topic signal but dilute these bag-of-words vectors:
// "What do mitochondria produce?" scored only 0.25 against a passage about exactly
// that, below the 0.3 retrieval threshold, so single-document questions often got
// no evidence at all. Ignoring them lifts real matches to ~0.35-0.4.
const STOPWORDS = new Set(
  ('a an the and or but if of to in on at for by with from is are was were be been being ' +
   'do does did doing have has had what which who whom whose how why when where this that ' +
   'these those it its as can could would should will shall may might must about into than ' +
   'then there their they them you your i me my we our us he she his her not no so such').split(' ')
);

function hashToken(token: string): number {
  let hash = 2166136261;
  for (let i = 0; i < token.length; i++) {
    hash ^= token.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function createLocalEmbedding(text: string): Embedding {
  const vector = new Float32Array(EMBEDDING_DIMENSIONS);
  const tokens = text.toLowerCase().match(TOKEN_PATTERN) || [];

  for (const token of tokens) {
    if (STOPWORDS.has(token)) continue;
    const hash = hashToken(token);
    const index = hash % EMBEDDING_DIMENSIONS;
    const weight = 1 + (token.length % 7) / 10;
    vector[index] += weight;

    const secondIndex = (index + Math.floor(hash / EMBEDDING_DIMENSIONS)) % EMBEDDING_DIMENSIONS;
    vector[secondIndex] += weight * 0.35;
  }

  let sumSquares = 0;
  for (let i = 0; i < vector.length; i++) sumSquares += vector[i] * vector[i];
  if (sumSquares > 0) {
    const inv = 1 / Math.sqrt(sumSquares);
    for (let i = 0; i < vector.length; i++) vector[i] *= inv;
  }
  return vector;
}

export function embedQuery(text: string): Embedding {
  return createLocalEmbedding(text);
}

export function embedDocuments(texts: string[]): Embedding[] {
  return texts.map(createLocalEmbedding);
}

/** Cosine similarity for two L2-normalised vectors. */
export function dot(a: Embedding, b: Embedding): number {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += a[i] * b[i];
  return sum;
}
