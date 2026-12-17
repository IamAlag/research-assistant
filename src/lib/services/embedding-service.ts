/**
 * Embedding Service.
 *
 * Two interchangeable embedders behind one interface:
 *
 * - "local-model" (default): all-MiniLM-L6-v2, a 384-dimension sentence-embedding
 *   model run on the server with transformers.js (ONNX). Understands meaning, so
 *   "car" matches "vehicle". Downloaded from the Hugging Face hub on first use
 *   (~23 MB, quantised) and cached on disk (/tmp on Vercel).
 * - "hash": a deterministic bag-of-words hashing embedding. No download, instant,
 *   but only matches shared words. Used for tests, with EMBEDDING_PROVIDER=hash,
 *   and automatically as a fallback if the model cannot be loaded.
 *
 * All vectors are L2-normalised Float32Arrays, so cosine similarity is a dot product.
 * Each embedder has an id; stored vectors remember which embedder made them, and
 * vectors from a different embedder are recomputed rather than compared.
 */

export type Embedding = Float32Array;

export interface Embedder {
  id: string;
  dimensions: number;
  embed(texts: string[]): Promise<Embedding[]>;
}

// ---------------------------------------------------------------------------
// Hashing embedder (fallback)
// ---------------------------------------------------------------------------

const HASH_DIMENSIONS = 768;
const TOKEN_PATTERN = /[\p{L}\p{N}]+/gu;

// Function words carry no topic signal but dilute bag-of-words vectors.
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

export function hashEmbedding(text: string): Embedding {
  const vector = new Float32Array(HASH_DIMENSIONS);
  for (const token of text.toLowerCase().match(TOKEN_PATTERN) || []) {
    if (STOPWORDS.has(token)) continue;
    const hash = hashToken(token);
    const index = hash % HASH_DIMENSIONS;
    const weight = 1 + (token.length % 7) / 10;
    vector[index] += weight;
    vector[(index + Math.floor(hash / HASH_DIMENSIONS)) % HASH_DIMENSIONS] += weight * 0.35;
  }
  return normalise(vector);
}

export const hashEmbedder: Embedder = {
  id: 'hash-768-v2',
  dimensions: HASH_DIMENSIONS,
  embed: async (texts) => texts.map(hashEmbedding),
};

// ---------------------------------------------------------------------------
// Local sentence-embedding model (transformers.js)
// ---------------------------------------------------------------------------

const MODEL_NAME = 'Xenova/all-MiniLM-L6-v2';
const MODEL_DIMENSIONS = 384;
const BATCH_SIZE = 16;
const RETRY_AFTER_FAILURE_MS = 10 * 60 * 1000;

type Extractor = (
  texts: string[],
  options: { pooling: 'mean'; normalize: boolean }
) => Promise<{ data: Float32Array; dims: number[] }>;

const globalForModel = globalThis as unknown as {
  __raExtractor?: Promise<Extractor>;
  __raModelFailedAt?: number;
};

async function loadExtractor(): Promise<Extractor> {
  const transformers = await import('@huggingface/transformers');
  transformers.env.allowLocalModels = false;
  if (process.env.VERCEL || process.env.TRANSFORMERS_CACHE_DIR) {
    // Serverless file systems are read-only except /tmp.
    transformers.env.cacheDir = process.env.TRANSFORMERS_CACHE_DIR || '/tmp/transformers-cache';
  }
  const started = Date.now();
  const extractor = await transformers.pipeline('feature-extraction', MODEL_NAME, { dtype: 'q8' });
  console.log(`[Embeddings] Loaded ${MODEL_NAME} in ${Date.now() - started}ms`);
  return extractor as unknown as Extractor;
}

const localModelEmbedder: Embedder = {
  id: 'minilm-l6-v2-q8',
  dimensions: MODEL_DIMENSIONS,
  async embed(texts) {
    globalForModel.__raExtractor ??= loadExtractor();
    const extractor = await globalForModel.__raExtractor;

    const vectors: Embedding[] = [];
    for (let i = 0; i < texts.length; i += BATCH_SIZE) {
      const batch = texts.slice(i, i + BATCH_SIZE);
      const output = await extractor(batch, { pooling: 'mean', normalize: true });
      for (let j = 0; j < batch.length; j++) {
        vectors.push(output.data.slice(j * MODEL_DIMENSIONS, (j + 1) * MODEL_DIMENSIONS));
      }
    }
    return vectors;
  },
};

// ---------------------------------------------------------------------------
// Selection
// ---------------------------------------------------------------------------

function preferredEmbedder(): Embedder {
  return (process.env.EMBEDDING_PROVIDER || 'local-model').toLowerCase() === 'hash'
    ? hashEmbedder
    : localModelEmbedder;
}

/**
 * Embed texts with the preferred embedder, falling back to hashing if the model
 * cannot be loaded (no network, cold-start timeout). Returns the embedder used,
 * so callers can record which model produced the vectors.
 */
export async function embedTexts(texts: string[]): Promise<{ embedderId: string; vectors: Embedding[] }> {
  const preferred = preferredEmbedder();
  const recentlyFailed =
    globalForModel.__raModelFailedAt !== undefined &&
    Date.now() - globalForModel.__raModelFailedAt < RETRY_AFTER_FAILURE_MS;

  if (preferred !== hashEmbedder && !recentlyFailed) {
    try {
      return { embedderId: preferred.id, vectors: await preferred.embed(texts) };
    } catch (error) {
      console.error('[Embeddings] Model unavailable, using hashing fallback:', error);
      globalForModel.__raModelFailedAt = Date.now();
      globalForModel.__raExtractor = undefined;
    }
  }
  return { embedderId: hashEmbedder.id, vectors: await hashEmbedder.embed(texts) };
}

/** Embed with a specific embedder (used to match a query to stored vectors). */
export async function embedWith(embedderId: string, texts: string[]): Promise<Embedding[] | null> {
  if (embedderId === hashEmbedder.id) return hashEmbedder.embed(texts);
  if (embedderId === localModelEmbedder.id) {
    try {
      return await localModelEmbedder.embed(texts);
    } catch {
      return null;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Vector helpers
// ---------------------------------------------------------------------------

function normalise(vector: Float32Array): Float32Array {
  let sumSquares = 0;
  for (let i = 0; i < vector.length; i++) sumSquares += vector[i] * vector[i];
  if (sumSquares > 0) {
    const inv = 1 / Math.sqrt(sumSquares);
    for (let i = 0; i < vector.length; i++) vector[i] *= inv;
  }
  return vector;
}

/** Cosine similarity for two L2-normalised vectors of the same length. */
export function dot(a: Embedding, b: Embedding): number {
  const n = Math.min(a.length, b.length);
  let sum = 0;
  for (let i = 0; i < n; i++) sum += a[i] * b[i];
  return sum;
}

/** Pack vectors into one base64 string for storage. */
export function encodeVectors(vectors: Embedding[]): string {
  if (vectors.length === 0) return '';
  const dims = vectors[0].length;
  const packed = new Float32Array(vectors.length * dims);
  vectors.forEach((v, i) => packed.set(v, i * dims));
  return Buffer.from(packed.buffer).toString('base64');
}

export function decodeVectors(encoded: string, count: number): Embedding[] | null {
  if (!encoded || count === 0) return null;
  const bytes = Buffer.from(encoded, 'base64');
  const copy = new Uint8Array(bytes); // aligned copy: Float32Array needs a 4-byte-aligned offset
  const all = new Float32Array(copy.buffer, 0, Math.floor(copy.byteLength / 4));
  if (all.length % count !== 0) return null;
  const dims = all.length / count;
  return Array.from({ length: count }, (_, i) => all.slice(i * dims, (i + 1) * dims));
}
