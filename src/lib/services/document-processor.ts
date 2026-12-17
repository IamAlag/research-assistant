/**
 * Document Processing Service.
 * 
 * Handles the full document ingestion pipeline:
 * 1. Text extraction (PDF, TXT, Markdown)
 * 2. Text cleaning (artifact removal, normalization)
 * 3. Intelligent chunking (heading-aware, with overlap)
 * 4. Metadata enrichment (page numbers, sections, token counts)
 * 
 * Design decision: We use RecursiveCharacterTextSplitter with heading-aware
 * separators instead of semantic chunking. Research shows this approach is
 * competitive with semantic chunking for most document types, without the
 * latency cost of per-sentence embedding calls.
 */

import { RecursiveCharacterTextSplitter } from '@langchain/textsplitters';
import { Document } from '@langchain/core/documents';
import { getConfig } from '@/lib/config';
import { cleanText, buildSectionIndex, sectionAt, findPageBreaks, pageAt, PAGE_BREAK } from '@/lib/utils/text-cleaner';
import { estimateTokenCount } from '@/lib/utils/token-counter';
import { validateFile, validateExtractedText, getFileExtension } from '@/lib/utils/file-validator';
import { generateDocumentId, generateChunkId } from '@/lib/utils/id-generator';
import type { DocumentMetadata, DocumentChunk, SupportedFileType } from '@/types/document';

/**
 * Some PDF.js bundles expect DOMMatrix-like globals that are not available in
 * the Vercel Node runtime. A minimal polyfill is enough for text extraction.
 */
function ensurePdfCompatibilityGlobals(): void {
  const globalScope = globalThis as unknown as {
    DOMMatrix?: typeof DOMMatrix;
    DOMMatrixReadOnly?: typeof DOMMatrix;
  };

  if (typeof globalScope.DOMMatrix === 'undefined') {
    class SimpleDOMMatrix {
      a = 1;
      b = 0;
      c = 0;
      d = 1;
      e = 0;
      f = 0;

      constructor() {
        // Intentionally minimal: PDF text extraction only needs the symbol to exist.
      }

      multiplySelf(): this {
        return this;
      }

      translateSelf(): this {
        return this;
      }

      scaleSelf(): this {
        return this;
      }

      invertSelf(): this {
        return this;
      }
    }

    globalScope.DOMMatrix = SimpleDOMMatrix as unknown as typeof DOMMatrix;
  }

  if (typeof globalScope.DOMMatrixReadOnly === 'undefined') {
    globalScope.DOMMatrixReadOnly = globalScope.DOMMatrix;
  }
}

/**
 * Process an uploaded file through the full ingestion pipeline.
 * Returns the document metadata and enriched chunks ready for embedding.
 */
export async function processDocument(
  fileName: string,
  fileBuffer: Buffer
): Promise<{ metadata: DocumentMetadata; chunks: DocumentChunk[] }> {
  const config = getConfig();
  const startTime = Date.now();

  // Step 1: Validate file
  const validation = validateFile(fileName, fileBuffer.length, config.rag.maxFileSizeMB);
  if (!validation.valid || !validation.fileType) {
    throw new Error(validation.error || 'File validation failed');
  }

  const fileType = validation.fileType;
  const documentId = generateDocumentId();

  // Step 2: Extract text
  const { text, pageCount } = await extractText(fileBuffer, fileType);

  // Step 3: Validate extracted text
  const textValidation = validateExtractedText(text);
  if (!textValidation.valid) {
    throw new Error(textValidation.error || 'Text extraction failed');
  }

  // Step 4: Clean text
  const cleanedText = cleanText(text);

  // Step 5: Extract title
  const title = extractTitle(cleanedText, fileName);

  // Step 6: Chunk the text with heading-aware splitting
  const chunks = await chunkDocument(
    cleanedText,
    documentId,
    fileName,
    pageCount,
    config.rag.chunkSize,
    // The splitter throws if overlap >= chunk size, so clamp a misconfigured env value.
    Math.min(config.rag.chunkOverlap, Math.floor(config.rag.chunkSize / 2))
  );

  // Step 7: Build metadata
  const totalTokens = chunks.reduce((sum, c) => sum + c.tokenCount, 0);
  const metadata: DocumentMetadata = {
    id: documentId,
    fileName,
    fileType,
    fileSize: fileBuffer.length,
    pageCount,
    chunkCount: chunks.length,
    totalTokens,
    uploadedAt: new Date().toISOString(),
    title,
  };

  const processingTime = Date.now() - startTime;
  console.log(
    `[DocumentProcessor] Processed "${fileName}": ${pageCount} pages, ${chunks.length} chunks, ` +
    `${totalTokens} tokens in ${processingTime}ms`
  );

  return { metadata, chunks };
}

/**
 * Extract raw text from a file buffer based on its type.
 */
async function extractText(
  buffer: Buffer,
  fileType: SupportedFileType
): Promise<{ text: string; pageCount: number }> {
  switch (fileType) {
    case 'pdf':
      return extractPdfText(buffer);
    case 'txt':
    case 'md':
      return {
        text: buffer.toString('utf-8'),
        pageCount: 1,
      };
    default:
      throw new Error(`Unsupported file type: ${fileType}`);
  }
}

/**
 * Same as pdf-parse's built-in page renderer, but prefixes each page with a
 * form feed so chunks can be mapped to their real page number later.
 */
async function renderPageWithMarker(pageData: {
  getTextContent: (opts: object) => Promise<{ items: Array<{ str: string; transform: number[] }> }>;
}): Promise<string> {
  const textContent = await pageData.getTextContent({
    normalizeWhitespace: false,
    disableCombineTextItems: false,
  });

  let lastY: number | undefined;
  let text = '';
  for (const item of textContent.items) {
    const y = item.transform[5];
    text += lastY === undefined || lastY === y ? item.str : '\n' + item.str;
    lastY = y;
  }
  return PAGE_BREAK + text;
}

/**
 * Extract text from a PDF buffer using pdf-parse.
 * Handles corrupted PDFs gracefully.
 */
async function extractPdfText(buffer: Buffer): Promise<{ text: string; pageCount: number }> {
  try {
    ensurePdfCompatibilityGlobals();

    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const pdf = require('pdf-parse/lib/pdf-parse.js');
    // Pass a plain Uint8Array copy, not a Node Buffer: pdf.js 1.10 (bundled by
    // pdf-parse) misreads Buffer input, failing with random "bad XRef entry" /
    // "Invalid number" errors on perfectly valid PDFs.
    const data = await pdf(new Uint8Array(buffer), {
      version: 'v1.10.100',
      pagerender: renderPageWithMarker,
    });

    return {
      text: data.text,
      pageCount: data.numpages || 1,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    throw new Error(`Failed to parse PDF: ${message}. The file may be corrupted or password-protected.`);
  }
}

/**
 * Extract a title from the document content.
 * Tries to find a heading; falls back to the filename.
 */
function extractTitle(text: string, fileName: string): string {
  // Try to find a Markdown heading
  const h1Match = text.match(/^#\s+(.+)$/m);
  if (h1Match) return h1Match[1].trim();

  // Try the first line if it looks like a title (< 100 chars, no period)
  const firstLine = text.split('\n').map(l => l.replace(/\f/g, '').trim()).find(l => l.length > 0);
  if (firstLine && firstLine.length < 100 && !firstLine.includes('.')) {
    return firstLine;
  }

  // Fall back to filename without extension (extension match is case-insensitive)
  const ext = getFileExtension(fileName);
  const baseName = ext ? fileName.slice(0, -ext.length) : fileName;
  return baseName.replace(/[-_]/g, ' ').trim() || fileName;
}

/**
 * Chunk a document using heading-aware recursive splitting.
 * 
 * The separator hierarchy prioritizes splitting at structural boundaries:
 * 1. Section headings (## , ### )
 * 2. Paragraph breaks (\n\n)
 * 3. Line breaks (\n)
 * 4. Sentence boundaries (. )
 * 5. Word boundaries ( )
 * 
 * Each chunk is enriched with metadata about its position, section, and token count.
 */
async function chunkDocument(
  text: string,
  documentId: string,
  documentName: string,
  totalPages: number,
  chunkSize: number,
  chunkOverlap: number
): Promise<DocumentChunk[]> {
  const splitter = new RecursiveCharacterTextSplitter({
    chunkSize,
    chunkOverlap,
    separators: [
      '\n## ',     // H2 headings
      '\n### ',    // H3 headings
      '\n#### ',   // H4 headings
      PAGE_BREAK,  // PDF page boundaries
      '\n\n',      // Paragraph breaks
      '\n',        // Line breaks
      '. ',        // Sentence boundaries
      '? ',        // Question marks
      '! ',        // Exclamation marks
      '; ',        // Semicolons
      ', ',        // Commas
      ' ',         // Words
      '',          // Characters (last resort)
    ],
    keepSeparator: true,
  });

  // Create a LangChain Document for splitting
  const doc = new Document({
    pageContent: text,
    metadata: { documentId, documentName },
  });

  const splitDocs = await splitter.splitDocuments([doc]);

  // Precompute heading and page positions once (previously every chunk rescanned
  // the whole text from the start, which was O(n^2) for large documents).
  const sectionIndex = buildSectionIndex(text);
  const pageBreaks = findPageBreaks(text);

  // Chunks come out in document order, so each search starts from the previous
  // chunk's position. This is both faster and correct for repeated passages
  // (indexOf from 0 always matched the first occurrence).
  let searchFrom = 0;

  const chunks: DocumentChunk[] = [];
  for (const splitDoc of splitDocs) {
    const rawContent = splitDoc.pageContent;
    let startOffset = text.indexOf(rawContent, searchFrom);
    if (startOffset === -1) startOffset = text.indexOf(rawContent);
    if (startOffset === -1) startOffset = searchFrom;
    searchFrom = startOffset + 1;

    // Page markers are only for bookkeeping; keep them out of stored text.
    const content = rawContent.replace(/\f/g, '\n').trim();
    if (content.length === 0) continue;

    const index = chunks.length;
    chunks.push({
      chunkId: generateChunkId(documentId, index),
      documentId,
      documentName,
      content,
      pageNumber: pageAt(pageBreaks, startOffset, text.length, totalPages),
      sectionHeading: sectionAt(sectionIndex, startOffset),
      chunkIndex: index,
      tokenCount: estimateTokenCount(content),
      startOffset,
      endOffset: startOffset + rawContent.length,
    });
  }

  return chunks;
}
