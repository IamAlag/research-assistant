import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { cleanText, buildSectionIndex, sectionAt, findPageBreaks, pageAt } from '@/lib/utils/text-cleaner';
import { fillTemplate, parseLLMJson } from '@/lib/services/llm-service';
import { processDocument } from '@/lib/services/document-processor';

describe('cleanText', () => {
  it('keeps page markers, which String.trim would strip', () => {
    expect(cleanText('\n\n\fPage one text\n\n\fPage two text')).toBe('\fPage one text\n\n\fPage two text');
  });

  it('joins hyphenated line breaks without swallowing page markers', () => {
    expect(cleanText('compre-\nhensive')).toBe('comprehensive');
    expect(cleanText('end of page-\n\fNext page')).toContain('\f');
  });

  it('removes control characters but keeps newlines and tabs', () => {
    expect(cleanText('a\u0000b\tc\nd')).toBe('ab\tc\nd');
  });
});

describe('position lookups', () => {
  it('maps offsets to the right page', () => {
    const text = '\fpage one\n\fpage two\n\fpage three';
    const breaks = findPageBreaks(text);
    expect(pageAt(breaks, text.indexOf('page one'), text.length, 3)).toBe(1);
    expect(pageAt(breaks, text.indexOf('page three'), text.length, 3)).toBe(3);
  });

  it('finds the nearest heading at or before an offset', () => {
    const text = '# Intro\nhello\n## Methods\nwe did things';
    const index = buildSectionIndex(text);
    expect(sectionAt(index, text.indexOf('hello'))).toBe('Intro');
    expect(sectionAt(index, text.indexOf('## Methods'))).toBe('Methods');
    expect(sectionAt(index, text.indexOf('we did'))).toBe('Methods');
  });
});

describe('fillTemplate', () => {
  it('replaces every occurrence of a placeholder', () => {
    expect(fillTemplate('{q} and again {q}', { q: 'x' })).toBe('x and again x');
  });

  it('inserts $-patterns literally (String.replace would expand them)', () => {
    expect(fillTemplate('Evidence: {evidence}', { evidence: "cost $& and $'" })).toBe("Evidence: cost $& and $'");
  });

  it('never re-scans inserted values', () => {
    expect(fillTemplate('{a} {b}', { a: '{b}', b: 'B' })).toBe('{b} B');
  });

  it('turns doubled braces into literal braces and leaves unknown keys', () => {
    expect(fillTemplate('{{"k": 1}} {unknown}', {})).toBe('{"k": 1} {unknown}');
  });
});

describe('parseLLMJson', () => {
  it('reads JSON inside a markdown code fence', () => {
    expect(parseLLMJson<{ a: number }>('```json\n{"a": 1}\n```')).toEqual({ a: 1 });
  });
});

describe('processDocument', () => {
  it('parses a PDF passed as a Node Buffer and assigns real page numbers', async () => {
    // Regression: pdf.js 1.10 misread Node Buffers ("bad XRef entry").
    const buffer = readFileSync(new URL('./fixtures/three-pages.pdf', import.meta.url));
    const { metadata, chunks } = await processDocument('three-pages.pdf', buffer);

    expect(metadata.pageCount).toBe(3);
    const pageOf = (phrase: string) => chunks.find((c) => c.content.includes(phrase))?.pageNumber;
    expect(pageOf('Photosynthesis')).toBe(1);
    expect(pageOf('Mitochondria')).toBe(2);
    expect(pageOf('Ribosomes')).toBe(3);
    // Page markers are bookkeeping only and never reach stored text.
    expect(chunks.every((c) => !c.content.includes('\f'))).toBe(true);
  });

  it('chunks markdown with section headings', async () => {
    const md = '# Notes\n\n## Superposition\nA qubit can be in a superposition.\n\n## Entanglement\nCorrelated outcomes.';
    const { metadata, chunks } = await processDocument('Notes.MD', Buffer.from(md));
    expect(metadata.title).toBe('Notes');
    expect(chunks.length).toBeGreaterThan(0);
  });
});
