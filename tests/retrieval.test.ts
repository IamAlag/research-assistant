import { describe, expect, it } from 'vitest';
import { hashEmbedding, dot, encodeVectors, decodeVectors } from '@/lib/services/embedding-service';
import { addChunksToStore, deleteDocumentChunks, getStoredDocumentIds } from '@/lib/services/vector-store-provider';
import { retrieveChunks, retrieveBalancedAcrossDocuments } from '@/lib/services/retrieval-service';
import type { DocumentChunk } from '@/types/document';

function chunk(documentId: string, index: number, content: string): DocumentChunk {
  return {
    chunkId: `${documentId}_c${index}`,
    documentId,
    documentName: `${documentId}.txt`,
    content,
    pageNumber: 1,
    sectionHeading: 'Introduction',
    chunkIndex: index,
    tokenCount: Math.ceil(content.length / 4),
    startOffset: 0,
    endOffset: content.length,
  };
}

describe('hash embeddings', () => {
  it('rank the matching passage above unrelated ones, ignoring stopwords', () => {
    const q = hashEmbedding('What do mitochondria produce?');
    const match = hashEmbedding('Mitochondria produce ATP through cellular respiration.');
    const other = hashEmbedding('Ribosomes translate messenger RNA into proteins.');
    expect(dot(q, match)).toBeGreaterThan(0.3);
    expect(dot(q, match)).toBeGreaterThan(dot(q, other) * 2);
  });

  it('round-trip through base64 storage', () => {
    const vectors = [hashEmbedding('alpha beta'), hashEmbedding('gamma delta')];
    const decoded = decodeVectors(encodeVectors(vectors), 2)!;
    expect(decoded).toHaveLength(2);
    expect(Array.from(decoded[1])).toEqual(Array.from(vectors[1]));
  });
});

describe('vector store workspaces', () => {
  it('keeps each user\'s documents private', async () => {
    await addChunksToStore('alice', [chunk('doc_a', 0, 'Mitochondria produce ATP for the cell.')]);
    await addChunksToStore('bob', [chunk('doc_b', 0, 'Mitochondria are studied by Bob as well.')]);

    const alice = await retrieveChunks('alice', 'mitochondria ATP');
    expect(alice.chunks.map((c) => c.chunk.documentId)).toEqual(['doc_a']);
    expect(await getStoredDocumentIds('bob')).toEqual(['doc_b']);
  });

  it('only searches the selected documents', async () => {
    await addChunksToStore('carol', [chunk('doc_1', 0, 'Photosynthesis converts sunlight into energy.')]);
    await addChunksToStore('carol', [chunk('doc_2', 0, 'Photosynthesis happens in chloroplasts.')]);

    const result = await retrieveChunks('carol', 'photosynthesis', { documentFilter: ['doc_2'] });
    expect(result.chunks.every((c) => c.chunk.documentId === 'doc_2')).toBe(true);
  });

  it('covers every document in balanced retrieval and uses every sub-question', async () => {
    await addChunksToStore('dave', [chunk('d1', 0, 'Transformers use self-attention layers.')]);
    await addChunksToStore('dave', [chunk('d2', 0, 'Convolutional networks use learned filters.')]);

    const result = await retrieveBalancedAcrossDocuments('dave', ['self-attention', 'learned filters'], ['d1', 'd2']);
    expect(new Set(result.chunks.map((c) => c.chunk.documentId))).toEqual(new Set(['d1', 'd2']));
    expect(result.query).toBe('self-attention | learned filters');
  });

  it('falls back to the best weak matches instead of returning nothing', async () => {
    await addChunksToStore('erin', [chunk('e1', 0, 'Quantum entanglement correlates measurements.')]);
    const result = await retrieveChunks('erin', 'entanglement plus many unrelated words like banana tractor', {
      similarityThreshold: 0.99,
    });
    expect(result.chunks.length).toBeGreaterThan(0);
  });

  it('forgets deleted documents', async () => {
    await addChunksToStore('frank', [chunk('f1', 0, 'Some content to delete.')]);
    await deleteDocumentChunks('frank', 'f1');
    expect(await getStoredDocumentIds('frank')).toEqual([]);
  });
});
