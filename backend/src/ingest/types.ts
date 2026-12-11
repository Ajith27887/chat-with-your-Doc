// Shared types for the processing pipeline (Step 8).

// One page of a parsed document, as markdown. `page` is the 1-based physical
// page index for PDFs, and null for formats without pages (DOCX, TXT).
export type ParsedPage = { page: number | null; markdown: string };

export type ParseResult = {
  pages: ParsedPage[];
  // Number of pages in the file; null for formats without pages.
  pageCount: number | null;
  parseMethod: "llm" | "text";
  // What produced the text: the model(s) that served the transcription,
  // "unpdf" (a PDF's text layer), "mammoth" (DOCX), or null (TXT).
  parseModel: string | null;
  warnings: string[];
};

// Transcribes PDF pages [from, to] (1-based, inclusive) to markdown. Returns
// the pages it managed to transcribe, keyed by physical page number. Throws if
// the model can't be used at all.
//
// `model` is the model that actually served the call; `requestedModel` is
// the one asked for. They differ when a refusal fallback took over.
export type PdfLlmParser = (
  pdfBase64: string,
  range: { from: number; to: number; totalPages: number },
) => Promise<{ pages: Map<number, string>; model: string; requestedModel: string }>;

// One embedding per input text, in order.
export type Embedder = (texts: string[]) => Promise<number[][]>;

// A short plain-text summary of a document.
export type Summarizer = (title: string, markdown: string) => Promise<string>;

export type ProcessDeps = {
  pdfLlmParser: PdfLlmParser | null;
  embedder: Embedder;
  summarizer: Summarizer | null;
  // Recorded on the version as embedding_model.
  embeddingModel: string;
};

// Thrown by a model call that can't succeed if repeated (bad credentials, no
// credit, an invalid request), so the caller stops calling for this file.
export class ModelUnavailableError extends Error {}
