/**
 * Text cleaning and position-lookup utilities.
 *
 * PDF text uses a form feed (\f) at the start of every page, inserted by the
 * document processor. cleanText() preserves those markers so chunk page numbers
 * can be computed exactly instead of estimated.
 */

export const PAGE_BREAK = '\f';

/**
 * Clean extracted text by removing artifacts and normalizing formatting.
 * Keeps newlines, tabs and page-break markers (\f).
 */
export function cleanText(text: string): string {
  let cleaned = text;

  // Normalize line endings first so later rules only need to handle \n
  cleaned = cleaned.replace(/\r\n?/g, '\n');

  // Remove null bytes and control characters (except \t, \n and the \f page marker)
  cleaned = cleaned.replace(/[\x00-\x08\x0B\x0E-\x1F\x7F]/g, '');

  // Normalize Unicode whitespace characters to standard spaces (zero-width space removed)
  cleaned = cleaned.replace(/\u200B/g, '');
  cleaned = cleaned.replace(/[\u00A0\u2000-\u200A\u2028\u2029\u202F\u205F\u3000]/g, ' ');

  // Fix hyphenated line breaks (common in PDFs): "compre-\nhensive" → "comprehensive".
  // Only spaces/tabs around the newline, so page markers are never swallowed.
  cleaned = cleaned.replace(/(\p{L})-[ \t]*\n[ \t]*(\p{Ll})/gu, '$1$2');

  // Collapse runs of spaces/tabs
  cleaned = cleaned.replace(/[ \t]{2,}/g, ' ');

  // Trim spaces/tabs from each line (String.trim would also strip \f)
  cleaned = cleaned.replace(/^[ \t]+|[ \t]+$/gm, '');

  // Collapse 3+ newlines into 2 (preserve paragraph boundaries)
  cleaned = cleaned.replace(/\n{3,}/g, '\n\n');

  return cleaned.replace(/^\s+|\s+$/g, (ws) => ws.replace(/[^\f]/g, ''));
}

const MARKDOWN_HEADING = /^#{1,6}\s+(.+)$/;
const CAPS_HEADING = /^[A-Z][A-Z\s]{10,}$/;

/** Precomputed heading positions so section lookups are O(log n) per chunk. */
export interface SectionIndex {
  offsets: number[];
  headings: string[];
}

export function buildSectionIndex(text: string): SectionIndex {
  const offsets: number[] = [];
  const headings: string[] = [];
  let lineStart = 0;

  for (const rawLine of text.split('\n')) {
    const line = rawLine.replace(/\f/g, '').trim();
    const md = line.match(MARKDOWN_HEADING);
    if (md) {
      offsets.push(lineStart);
      headings.push(md[1].trim());
    } else if (CAPS_HEADING.test(line)) {
      offsets.push(lineStart);
      headings.push(line);
    }
    lineStart += rawLine.length + 1;
  }
  return { offsets, headings };
}

/** Number of entries in a sorted array that are <= value. */
function countAtOrBelow(sorted: number[], value: number): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sorted[mid] <= value) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** The nearest heading at or before the offset. */
export function sectionAt(index: SectionIndex, offset: number): string {
  const i = countAtOrBelow(index.offsets, offset) - 1;
  return i >= 0 ? index.headings[i] : 'Introduction';
}

/** Offsets of every page-break marker in the text. */
export function findPageBreaks(text: string): number[] {
  const positions: number[] = [];
  let i = text.indexOf(PAGE_BREAK);
  while (i !== -1) {
    positions.push(i);
    i = text.indexOf(PAGE_BREAK, i + 1);
  }
  return positions;
}

/**
 * Page number for a character offset. Uses the \f page markers when present
 * (each page starts with one), otherwise estimates from the position ratio.
 */
export function pageAt(
  pageBreaks: number[],
  offset: number,
  textLength: number,
  totalPages: number
): number {
  if (pageBreaks.length > 0) {
    const page = countAtOrBelow(pageBreaks, offset);
    return Math.min(Math.max(1, page), Math.max(1, totalPages));
  }
  if (totalPages <= 1 || textLength === 0) return 1;
  return Math.max(1, Math.min(Math.ceil((offset / textLength) * totalPages), totalPages));
}
