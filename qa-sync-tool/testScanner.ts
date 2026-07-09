import * as fs from 'fs';
import * as path from 'path';
import * as mammoth from 'mammoth';
import * as dotenv from 'dotenv';
import { GoogleGenerativeAI } from '@google/generative-ai';

dotenv.config();

export interface Requirement {
  id: string; // e.g. "R1"
  title: string;
  description: string;
  rawText: string;
}

export interface BlockStructure {
  type: 'requirement' | 'generic';
  requirementId?: string;
  requirementIds?: string[];
  code: string;
}

export interface TestCaseStructure {
  title: string;
  fullText: string;
  header: string;
  blocks: BlockStructure[];
  footer: string;
  startLine: number;
  endLine: number;
}

export type FileSegment =
  | { type: 'text'; content: string }
  | { type: 'testCase'; structure: TestCaseStructure };

export interface ParsedTest {
  title: string;
  requirementId: string | null;
  requirementIds: string[];
  fullText: string;
  startLine: number;
  endLine: number;
  filePath: string;
  hasHardcodedUrl: boolean;
  hasHardcodedLocator: boolean;
  hasHardcodedSecret: boolean;
  detectedUrls: string[];
  detectedLocators: string[];
  detectedSecrets: { selector: string; value: string }[];
  requirementBlocks: { id: string; code: string }[];
}

/**
 * Extracts raw text from .docx files using mammoth.
 */
async function readDocxContent(filePath: string): Promise<string> {
  try {
    const result = await mammoth.extractRawText({ path: filePath });
    return result.value;
  } catch (e: any) {
    console.error(`Error reading docx file ${filePath}:`, e.message || e);
    return '';
  }
}

export function getFilesRecursively(dir: string, filterFunc: (name: string, isDir: boolean) => boolean, skipDirs: string[] = []): string[] {
  const results: string[] = [];
  try {
    const list = fs.readdirSync(dir, { withFileTypes: true });
    for (const item of list) {
      const fullPath = path.join(dir, item.name);
      if (item.isDirectory()) {
        if (!skipDirs.includes(item.name)) {
          results.push(...getFilesRecursively(fullPath, filterFunc, skipDirs));
        }
      } else if (item.isFile() && filterFunc(item.name, false)) {
        results.push(fullPath);
      }
    }
  } catch (e) {
    // ignore read errors
  }
  return results;
}

function extractTextFromDoc(buffer: Buffer): string {
  // Try to decode both ascii and utf16le, and pick the one with most printable words
  let asciiText = '';
  for (let i = 0; i < buffer.length; i++) {
    const char = buffer[i];
    if ((char >= 32 && char <= 126) || char === 10 || char === 13 || char === 9) {
      asciiText += String.fromCharCode(char);
    } else {
      asciiText += ' ';
    }
  }

  let utf16Text = '';
  for (let i = 0; i < buffer.length - 1; i += 2) {
    const code = buffer.readUInt16LE(i);
    if ((code >= 32 && code <= 126) || code === 10 || code === 13 || code === 9) {
      utf16Text += String.fromCharCode(code);
    } else if (code >= 0x00A0 && code <= 0x00FF) {
      utf16Text += String.fromCharCode(code);
    } else {
      utf16Text += ' ';
    }
  }

  const countWords = (text: string) => (text.match(/\b[a-zA-Z]{3,}\b/g) || []).length;
  const asciiWordCount = countWords(asciiText);
  const utf16WordCount = countWords(utf16Text);

  const rawText = utf16WordCount > asciiWordCount ? utf16Text : asciiText;

  // Clean up excessive spaces and return
  return rawText.replace(/[ \t]+/g, ' ').replace(/\n\s*\n/g, '\n').trim();
}

/**
 * Automatically detects the requirement document in the project.
 * Strictly prefers Word (.docx or .doc) files. Only falls back to .md/.txt if NO Word is found.
 * Looks in project root and subdirectories recursively.
 */
export async function findRequirementDocument(projectRoot: string): Promise<{ filePath: string; content: string } | null> {
  const skipDirs = ['node_modules', 'dist', 'build', '.git', '.github', 'test-results', 'playwright-report', 'qa-sync-tool', 'scratch'];
  const candidates = getFilesRecursively(
    projectRoot,
    (name) => {
      const ext = path.extname(name).toLowerCase();
      const lowerName = name.toLowerCase();
      return lowerName === 'requirement.docs' || ext === '.docx' || ext === '.doc' || ext === '.md' || ext === '.txt';
    },
    skipDirs
  );

  // Sort: Word documents with "requirement" in name first, then any Word, then .md/.txt fallbacks
  candidates.sort((a, b) => {
    const aExt = path.extname(a).toLowerCase();
    const bExt = path.extname(b).toLowerCase();
    const aIsWord = aExt === '.docx' || aExt === '.doc';
    const bIsWord = bExt === '.docx' || bExt === '.doc';

    // Word always beats non-Word
    if (aIsWord && !bIsWord) return -1;
    if (!aIsWord && bIsWord) return 1;

    // Within same extension, files with "requirement" in name come first
    const aReq = a.toLowerCase().includes('requirement');
    const bReq = b.toLowerCase().includes('requirement');
    if (aReq && !bReq) return -1;
    if (!aReq && bReq) return 1;

    return a.localeCompare(b);
  });

  // If we found any Word file, drop all non-Word candidates entirely
  const hasWord = candidates.some(c => {
    const ext = path.extname(c).toLowerCase();
    return ext === '.docx' || ext === '.doc';
  });
  const finalCandidates = hasWord
    ? candidates.filter(c => {
      const ext = path.extname(c).toLowerCase();
      return ext === '.docx' || ext === '.doc';
    })
    : candidates;

  if (finalCandidates.length > 0) {
    const filePath = finalCandidates[0];
    const ext = path.extname(filePath).toLowerCase();
    let content = '';

    if (ext === '.docx') {
      content = await readDocxContent(filePath);
      console.log(`  ✓ Reading DOCX document line-by-line (mammoth extraction)...`);
    } else if (ext === '.doc') {
      const buffer = fs.readFileSync(filePath);
      content = extractTextFromDoc(buffer);
      console.log(`  ✓ Reading binary DOC document line-by-line (heuristic text extraction)...`);
    } else {
      content = fs.readFileSync(filePath, 'utf-8');
    }

    return {
      filePath,
      content,
    };
  }

  return null;
}

/**
 * Extracts requirements from the document content.
 * Looks for IDs matching R1, R2, TC-XXX, etc. and groups their titles and descriptions.
 *
 * FIX (root cause of false REMOVE deletions / brittle parsing):
 * Docx -> markdown extraction (mammoth/pandoc) frequently wraps headings in
 * "**bold**" markers and prefixes bullet lines with multi-codepoint emoji
 * (e.g. "🔹"). The old regex tried to swallow all of that in a single
 * optional prefix group, which is brittle the moment a heading mixes
 * markers in an unexpected order (e.g. "**## Search **&** Listing
 * Requirements**" could be partially matched and pollute results, or a
 * subtly different bullet style could silently fail to match at all).
 *
 * The fix: strip known markdown/emoji/bullet noise from a CLONED line
 * before testing it against a much simpler, stricter header pattern that
 * must match starting at position 0. The original line is preserved
 * untouched in `rawText` so nothing about the source document is lost.
 */
async function callWithRetry<T>(fn: () => Promise<T>, maxRetries = 3, delayMs = 1000): Promise<T> {
  let attempt = 0;
  while (true) {
    try {
      return await fn();
    } catch (error: any) {
      attempt++;
      const is404 = error.status === 404 ||
        (error.message && (error.message.includes('404') || error.message.toLowerCase().includes('not found') || error.message.toLowerCase().includes('not supported')));
      if (is404) {
        throw error;
      }
      const msgLower = (error.message || '').toLowerCase();
      const isQuotaLimit = error.status === 429 ||
        msgLower.includes('quota') ||
        msgLower.includes('freetier') ||
        msgLower.includes('billing') ||
        msgLower.includes('limit: 20') ||
        msgLower.includes('limit: 0') ||
        msgLower.includes('too many requests');
      if (isQuotaLimit) {
        throw error;
      }
      if (attempt >= maxRetries) {
        throw error;
      }
      await new Promise(resolve => setTimeout(resolve, delayMs));
      delayMs *= 2;
    }
  }
}

async function extractRequirementsWithGemini(apiKey: string, content: string): Promise<Requirement[]> {
  const genAI = new GoogleGenerativeAI(apiKey);

  const systemInstruction = [
    "You are an expert QA requirements detection engine.",
    "Your sole responsibility is to extract EVERY individual requirement from a Requirement Document regardless of its structure, format, layout, or writing style.",
    "",
    "═══ SUPPORTED DOCUMENT FORMATS ═══",
    "You MUST handle ALL of the following document formats, including mixed combinations:",
    "  1. Roman numeral sections  : I. Title, II. Title, III. Title ...",
    "  2. Numbered lists          : 1. Title, 2. Title, 1) Title ...",
    "  3. Alphabetic lists        : A. Title, B. Title, a. Title ...",
    "  4. Bullet points           : • item, - item, * item",
    "  5. Explicit IDs            : FR-01, R1, TC-01, TS-01, REQ-01 with title and description",
    "  6. Table rows              : | ID | Title | Description | (parse each row as one requirement)",
    "  7. Heading + body          : A standalone heading line followed by descriptive paragraphs",
    "  8. Pure prose              : Paragraphs with no numbering or IDs — each paragraph = one requirement",
    "",
    "═══ GROUPING & GRANULARITY RULES ═══",
    "- Do NOT split a single numbered/Roman numeral section into multiple requirements.",
    "- Treat each numbered or Roman numeral section as a SINGLE, COMPLETE, UNIFIED requirement.",
    "- The requirement TITLE must be the heading/section name only (short phrase, not the full body text).",
    "- The requirement DESCRIPTION must include ALL sub-bullets, goals, steps, acceptance criteria, and 'Expected Result' verbatim from that section.",
    "- If a section has an 'Expected Result' subsection, include it verbatim inside the description field and also copy it to the description as the expected outcome.",
    "- Sub-bullets within a section belong to the parent requirement's description — do NOT extract them as separate requirements.",
    "- If explicit IDs (like FR-01) exist in the document, each ID = exactly one requirement.",
    "",
    "═══ EXTRACTION RULES ═══",
    "- Read the ENTIRE Requirement Document from top to bottom before starting extraction.",
    "- Distinguish document titles, category headings, and section headings from actual requirements.",
    "  * Section headings (ALL-CAPS, ends-with-colon, administrative titles like 'Table of Contents') are NOT requirements.",
    "  * Only extract content that describes testable system behaviour.",
    "- Correctly identify where each requirement STARTS and ENDS.",
    "- Preserve structural hierarchy: if a heading is under a category (e.g. 'Homepage Brand Identity' under 'Navigation'), include the category in the description for context.",
    "- Extract the complete requirement text WITHOUT skipping, merging, splitting, or modifying any content.",
    "- Preserve ALL details: goals, business rules, steps, acceptance criteria, expected results, button names, labels, field names, URLs, validations, execution order.",
    "- Handle MIXED formats within the same document seamlessly.",
    "- NEVER skip, merge, split, or duplicate requirements.",
    "- NEVER infer, assume, or recreate missing requirements. The document is the ONLY source of truth.",
    "- NEVER invent, restore, or recreate deleted content. If text is absent from the document, it is absent from your output.",
    "",
    "═══ REQUIREMENT ID HANDLING ═══",
    "- If the document has explicit IDs (FR-01, R1, TS-1, TC-123), extract that exact ID for each requirement.",
    "- If no explicit ID exists but the document uses sequential numbering (Roman numerals I, II, III or numbers 1, 2, 3 or alphabets A, B, C), generate IDs in the format 'FR-XX' where XX is the zero-padded sequence number (e.g. FR-01, FR-02, FR-03...). This must match the document order exactly.",
    "- If there is absolutely no ID or numbering, generate 'TEMP-1', 'TEMP-2'... sequentially.",
    "- NEVER assign the same ID to two different requirements.",
    "",
    "═══ DETERMINISM ═══",
    "- Given identical input, always produce identical output.",
    "- Do not re-order requirements. Preserve the document's natural reading order.",
    "- Do not change requirement IDs between runs unless the document itself changed.",
    "",
    "═══ VALIDATION CHECKLIST ═══",
    "Before outputting results, verify:",
    "  ✓ Every requirement in the document is extracted exactly once.",
    "  ✓ No requirement from the document is missing.",
    "  ✓ No invented or inferred requirement is included.",
    "  ✓ Titles are short heading phrases, not full paragraph text.",
    "  ✓ Descriptions include ALL sub-bullets, expected results, and acceptance criteria.",
    "  ✓ IDs are unique and follow the document's own numbering or generated FR-XX sequence."
  ].join("\n");

  const prompt = [
    `Extract ALL requirements from the following Requirement Document.`,
    `Follow all rules in the system instruction exactly.`,
    `Do NOT invent, restore, or skip any requirements.`,
    `The document content follows:`,
    ``,
    content
  ].join("\n");

  const schema: any = {
    type: "object",
    properties: {
      requirements: {
        type: "array",
        description: "Complete list of ALL extracted requirements from the document, in document order.",
        items: {
          type: "object",
          properties: {
            id: {
              type: "string",
              description: "Unique requirement ID. Use the document's own ID (FR-01, R1), or generate FR-XX (zero-padded, sequential) if none exists, or TEMP-X if no structure at all."
            },
            title: {
              type: "string",
              description: "Short heading phrase for this requirement (e.g. 'Homepage Brand Identity'). Must be the section/heading text, NOT the full body."
            },
            description: {
              type: "string",
              description: "Complete requirement body: all sub-bullets, goals, steps, acceptance criteria, and Expected Result text, verbatim from the document."
            },
            rawText: {
              type: "string",
              description: "Exact raw text block from the document for this requirement, preserving all original content including newlines."
            }
          },
          required: ["id", "title", "description", "rawText"]
        }
      }
    },
    required: ["requirements"]
  };

  const modelsToTry = [
    'gemini-2.5-flash',
    'gemini-2.0-flash'
  ];

  let lastError: any = null;
  for (const modelName of modelsToTry) {
    try {
      const model = genAI.getGenerativeModel({
        model: modelName,
        systemInstruction,
        generationConfig: {
          temperature: 0.0,
          responseMimeType: "application/json",
          responseSchema: schema
        }
      });

      const responseText = await callWithRetry(async () => {
        const result = await model.generateContent(prompt);
        return result.response.text();
      }, 3, 1000);

      const parsed = JSON.parse(responseText);
      if (parsed && Array.isArray(parsed.requirements) && parsed.requirements.length > 0) {
        return parsed.requirements;
      }
    } catch (e: any) {
      lastError = e;
      const is404 = (e.status === 404) || (e.message && e.message.toLowerCase().includes('not found')) || (e.message && e.message.toLowerCase().includes('not supported'));
      if (is404) {
        continue;
      }
      break; // Stop trying other models for non-404 errors (like 429, 400, 403)
    }
  }

  throw lastError || new Error("Failed to extract requirements with Gemini API.");
}

/**
 * Extracts requirements from a plain-text document using purely local heuristics.
 *
 * Supports ALL requirement document formats:
 *   PATH A — Explicit IDs    : FR-01, R1, R-01, TC-01 with title + body
 *           — Table rows      : | ID | Title | Description | cells
 *   PATH B — Structured nums  : I. Title, 1. Title, A. Title headings (+ sub-bullets as description)
 *   PATH C — Pure prose       : blank-line-separated paragraphs → each = one TEMP requirement
 *   Mixed  : any combination handled automatically
 *
 * Key rules:
 *   - Section headings (ALL-CAPS, ends-with-colon) are excluded as standalone requirements.
 *   - 'Expected Result' subsections are merged verbatim into the parent requirement description.
 *   - Sub-bullets within a heading section belong to that heading's description.
 *   - Output is deterministic: identical input → identical output.
 */
export function localExtractRequirements(content: string): Requirement[] {
  const reqIdRegex = /\b(FR-\d+|R-?\d+|TC-\d+|TS-\d+)\b/i;
  const lines = content.split(/\r?\n/);
  const requirements: Requirement[] = [];

  // ── Helpers ────────────────────────────────────────────────────────────────

  const isTableRow = (line: string): boolean => {
    const t = line.trim();
    return t.startsWith('|') && t.endsWith('|') && t.length > 2;
  };
  const isTableSeparator = (line: string): boolean =>
    /^\|?\s*[-:|]+(\|\s*[-:|]+\s*)+\|?$/.test(line.trim());

  // Section headings (ALL-CAPS short lines, or lines ending with ':') are NOT requirements.
  const isSectionHeading = (title: string): boolean => {
    const t = title.trim();
    if (t === t.toUpperCase() && t.length > 2 && t.length < 80 && /[A-Z]/.test(t)) return true;
    if (t.endsWith(':') && t.split(' ').length < 8) return true;
    return false;
  };

  // Strip markdown bold, emoji, bullet prefixes from a line.
  const stripBullet = (line: string): string =>
    line
      .replace(/\*\*/g, '')
      .replace(/^[\s\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u2022•\-*#]+/u, '')
      .trim();

  // ── Format detection ───────────────────────────────────────────────────────
  let hasExplicitIds      = false;
  let hasRomanHeadings    = false;
  let hasArabicDotHead    = false;
  let hasArabicParenHead  = false;
  let hasAlphaUpperHead   = false;
  let hasAlphaLowerHead   = false;
  let hasTableWithIds     = false;

  const romanHeaderRegex   = /^([IVXLCDM]{1,10})\.\s+(.+)$/;   // uppercase only
  const arabicDotRegex     = /^(\d{1,3})\.\s+(.+)$/;
  const arabicParenRegex   = /^(\d{1,3})\)\s+(.+)$/;
  const alphaUpperDotRegex = /^([A-Z])\.\s+(.+)$/;
  const alphaLowerDotRegex = /^([a-z])\.\s+(.+)$/;

  for (const line of lines) {
    const t = line.trim();
    if (reqIdRegex.test(t))         hasExplicitIds    = true;
    if (romanHeaderRegex.test(t))   hasRomanHeadings  = true;
    if (arabicDotRegex.test(t))     hasArabicDotHead  = true;
    if (arabicParenRegex.test(t))   hasArabicParenHead = true;
    if (alphaUpperDotRegex.test(t)) hasAlphaUpperHead = true;
    if (alphaLowerDotRegex.test(t)) hasAlphaLowerHead = true;
    if (isTableRow(line) && reqIdRegex.test(line)) hasTableWithIds = true;
  }

  const hasStructuredHeadings = hasRomanHeadings || hasArabicDotHead ||
    hasArabicParenHead || hasAlphaUpperHead || hasAlphaLowerHead;

  // ── PATH A: Explicit IDs (FR-01, R1, R-01, TC-01…) + ID-keyed table rows ──
  if (hasExplicitIds || hasTableWithIds) {
    // Insert line-break before each ID occurrence to make one-line-per-requirement easier to parse.
    const processedContent = content.replace(
      /(?<=.)\s*(?=[\[\(\{\s]*\b(R-?\d+|FR-\d+|TS-\d+|TC-[A-Z0-9-]+)\b)/gi, '\n'
    );
    const processedLines = processedContent.split(/\r?\n/);

    const cleanLine = (line: string): string =>
      line
        .replace(/\*\*/g, '')
        .replace(/^[\s\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\-*\u2022#]+/u, '')
        .trim();

    // Matches: * [FR-01] - Title  |  FR-01: Title  |  (FR-01) Title
    const reqHeaderRegex =
      /^\s*[\-*•#\s]*[\[\(\{\s]*\b(R-?\d+|FR-\d+|TS-\d+|TC-[A-Z0-9-]+)\b\s*[\]\)\}\s]*[:\-]?\s*(.+)$/i;
    let currentReq: Requirement | null = null;

    for (const rawLine of processedLines) {
      if (isTableSeparator(rawLine)) continue;

      // Table row with requirement ID in first cell
      if (isTableRow(rawLine)) {
        const cells = rawLine.split('|').map((c: string) => c.trim()).filter(Boolean);
        if (cells.length >= 2 && reqIdRegex.test(cells[0])) {
          if (currentReq) requirements.push(currentReq);
          const idMatch = cells[0].match(/\b(R-?\d+|FR-\d+|TS-\d+|TC-[A-Z0-9-]+)\b/i);
          const id    = idMatch ? idMatch[1].toUpperCase() : cells[0].toUpperCase();
          const title = cells[1] || '';
          const desc  = cells.slice(2).join(' — ').trim();
          requirements.push({ id, title, description: desc, rawText: rawLine });
          currentReq = null;
        } else if (currentReq) {
          currentReq.rawText += '\n' + rawLine;
        }
        continue;
      }

      const cleaned = cleanLine(rawLine);
      const match   = cleaned.match(reqHeaderRegex);

      if (match) {
        if (currentReq) requirements.push(currentReq);
        currentReq = {
          id: match[1].toUpperCase(),
          title: match[2].trim(),
          description: '',
          rawText: rawLine
        };
      } else if (currentReq) {
        if (cleaned) {
          // Absorb 'Expected Result' subsections into parent description
          const expMatch = cleaned.match(/^expected\s+result[s]?[:\-]?\s*(.*)/i);
          if (expMatch) {
            const expText = expMatch[1].trim();
            currentReq.description += (currentReq.description ? '\n' : '') +
              'Expected Result: ' + expText;
          } else {
            currentReq.description += (currentReq.description ? '\n' : '') + cleaned;
          }
        }
        currentReq.rawText += '\n' + rawLine;
      }
    }
    if (currentReq) requirements.push(currentReq);

  // ── PATH B: Structured numbering (roman / arabic / alpha) ──────────────────
  } else if (hasStructuredHeadings) {
    let currentReq: Requirement | null = null;
    let seqIndex = 1;

    const activePatterns: RegExp[] = [];
    if (hasRomanHeadings)   activePatterns.push(romanHeaderRegex);
    if (hasArabicDotHead)   activePatterns.push(arabicDotRegex);
    if (hasArabicParenHead) activePatterns.push(arabicParenRegex);
    if (hasAlphaUpperHead)  activePatterns.push(alphaUpperDotRegex);
    if (hasAlphaLowerHead)  activePatterns.push(alphaLowerDotRegex);

    const matchesAnyHeader = (line: string): RegExpMatchArray | null => {
      for (const rx of activePatterns) {
        const m = line.match(rx);
        if (m) return m;
      }
      return null;
    };

    for (const rawLine of lines) {
      const trimmed = rawLine.trim();

      if (isTableSeparator(rawLine) || isTableRow(rawLine)) {
        if (currentReq) currentReq.rawText += '\n' + rawLine;
        continue;
      }

      const match = matchesAnyHeader(trimmed);
      if (match) {
        const title = match[2].trim();

        // Indented numbered lines are sub-items of the current requirement.
        const isIndented = rawLine.length > 0 && /^\s/.test(rawLine);
        if (isIndented && currentReq && currentReq.description) {
          const c = stripBullet(trimmed);
          if (c) currentReq.description += (currentReq.description ? '\n' : '') + c;
          currentReq.rawText += '\n' + rawLine;
          continue;
        }

        // Section headings are skipped as standalone requirements.
        if (isSectionHeading(title)) {
          continue;
        }

        if (currentReq) requirements.push(currentReq);
        const paddedIndex = seqIndex.toString().padStart(2, '0');
        seqIndex++;
        currentReq = { id: `FR-${paddedIndex}`, title, description: '', rawText: rawLine };
      } else if (currentReq) {
        const cleaned = stripBullet(trimmed);
        if (cleaned) {
          const expMatch = cleaned.match(/^expected\s+result[s]?[:\-]?\s*(.*)/i);
          if (expMatch) {
            const expText = expMatch[1].trim();
            currentReq.description += (currentReq.description ? '\n' : '') +
              'Expected Result: ' + expText;
          } else {
            currentReq.description += (currentReq.description ? '\n' : '') + cleaned;
          }
        }
        currentReq.rawText += '\n' + rawLine;
      }
    }
    if (currentReq) requirements.push(currentReq);

  // ── PATH C: Pure prose / paragraph mode (no IDs, no numbering) ────────────
  } else {
    let seqIndex = 1;

    const paragraphBlocks: string[][] = [];
    let currentBlock: string[] = [];
    for (const rawLine of lines) {
      if (rawLine.trim() === '') {
        if (currentBlock.length > 0) { paragraphBlocks.push(currentBlock); currentBlock = []; }
      } else {
        currentBlock.push(rawLine);
      }
    }
    if (currentBlock.length > 0) paragraphBlocks.push(currentBlock);

    for (const block of paragraphBlocks) {
      if (block.every((l: string) => isTableRow(l) || isTableSeparator(l))) continue;

      const firstLine        = block[0]?.trim() ?? '';
      const isMarkdownHead   = firstLine.startsWith('#');
      const isShortTitleLine =
        firstLine.length > 3 &&
        /^[A-Z]/.test(firstLine) &&
        firstLine.length < 80 &&
        !/^[\-*•]/.test(firstLine) &&
        ((firstLine === firstLine.toUpperCase() && /[A-Z]/.test(firstLine)) || block.length > 1);

      if (isMarkdownHead || isShortTitleLine) {
        const cleanTitle = firstLine.replace(/^[#\*\s]+|[#\*\s]+$/g, '');
        if (isSectionHeading(cleanTitle)) continue;

        const bodyLines = block.slice(1);
        const description = bodyLines
          .map((l: string) => stripBullet(l.trim()))
          .filter((l: string) => l.length > 0)
          .join('\n');
        requirements.push({
          id: `TEMP-${seqIndex++}`,
          title: cleanTitle,
          description,
          rawText: block.join('\n')
        });
      } else {
        const nonEmptyLines = block
          .map((l: string) => stripBullet(l.trim()))
          .filter((l: string) => l.length > 0 && !isTableRow(l) && !isTableSeparator(l));
        if (nonEmptyLines.length > 0) {
          const id = `TEMP-${seqIndex++}`;
          requirements.push({
            id,
            title: 'Requirement ' + id,
            description: nonEmptyLines.join('\n'),
            rawText: block.join('\n')
          });
        }
      }
    }
  }

  return requirements;
}




async function revalidateRequirementsWithAI(
  apiKey: string,
  content: string,
  localReqs: Requirement[]
): Promise<Requirement[]> {
  const genAI = new GoogleGenerativeAI(apiKey);

  const systemInstruction = [
    "You are an expert QA requirements diff engine.",
    "Your task: given a raw Requirement Document and a locally-parsed requirements list, produce the FINAL CORRECTED list that exactly matches the raw document — nothing more, nothing less.",
    "",
    "═══ YOUR RESPONSIBILITIES ═══",
    "1. ADD: If the raw document contains a requirement, section, or bullet that the local parser missed, add it.",
    "2. UPDATE: If a requirement's title, description, or any word was changed/added/removed in the raw document compared to the local list, update it to exactly match the raw document text.",
    "3. REMOVE: If a requirement or any of its lines are no longer present in the raw document, remove them from the output. NEVER retain content that is absent from the raw document.",
    "4. PRESERVE IDs: Keep the same IDs as the local list if the requirement still exists. Only renumber if the sequence changed due to additions or removals.",
    "5. ORDER: Output requirements in the same order they appear in the raw document.",
    "",
    "═══ CRITICAL ANTI-HALLUCINATION RULES ═══",
    "- NEVER invent requirements that are not present in the raw document.",
    "- NEVER restore deleted requirements from the local list that are absent from the raw document.",
    "- NEVER recreate text that has been removed from the raw document.",
    "- NEVER assume a requirement still exists because it existed before. Only the raw document is truth.",
    "- If a bullet point, sentence, or line was removed from a requirement in the raw document, it must NOT appear in the description of the output.",
    "- Do not merge multiple requirements into one, and do not split one into many.",
    "",
    "═══ FORMAT HANDLING ═══",
    "Handle all document formats: Roman numerals, numbered lists, alphabetic lists, bullet points, tables, paragraphs, mixed formats, and documents with or without explicit IDs.",
    "For 'Expected Result' subsections: include their text verbatim in the parent requirement's description field.",
    "",
    "═══ DETERMINISM ═══",
    "Given identical inputs, always produce identical outputs.",
    "Do not reorder, renumber, or restructure requirements unless the raw document itself changed."
  ].join("\n");

  const prompt = [
    `═══ RAW REQUIREMENT DOCUMENT (source of truth) ═══`,
    content,
    ``,
    `═══ LOCAL PARSER OUTPUT (may be incomplete or stale) ═══`,
    JSON.stringify(localReqs, null, 2),
    ``,
    `═══ TASK ═══`,
    `Produce the final corrected requirements list that EXACTLY matches the raw document.`,
    `Every requirement present in the raw document must appear in the output.`,
    `Every requirement NOT present in the raw document must be ABSENT from the output.`,
    `If a line was removed from a requirement description, it must NOT appear in the output.`,
    `Do NOT invent, restore, or recreate any content not found verbatim in the raw document.`
  ].join('\n');

  const schema: any = {
    type: "object",
    properties: {
      requirements: {
        type: "array",
        description: "Final corrected list of requirements matching the raw document exactly, in document order.",
        items: {
          type: "object",
          properties: {
            id:          { type: "string",  description: "Requirement ID (from document or generated FR-XX)." },
            title:       { type: "string",  description: "Short heading phrase for this requirement." },
            description: { type: "string",  description: "Complete body text verbatim from the document: all bullets, steps, acceptance criteria, Expected Result." },
            rawText:     { type: "string",  description: "Exact raw text block from the document for this requirement." }
          },
          required: ["id", "title", "description", "rawText"]
        }
      }
    },
    required: ["requirements"]
  };

  const modelsToTry = [
    'gemini-2.5-flash',
    'gemini-2.0-flash'
  ];

  let lastError: any = null;
  for (const modelName of modelsToTry) {
    try {
      const model = genAI.getGenerativeModel({
        model: modelName,
        systemInstruction,
        generationConfig: {
          temperature: 0.0,
          responseMimeType: "application/json",
          responseSchema: schema
        }
      });

      const responseText = await callWithRetry(async () => {
        const result = await model.generateContent(prompt);
        return result.response.text();
      }, 3, 1000);

      const parsed = JSON.parse(responseText);
      if (parsed && Array.isArray(parsed.requirements) && parsed.requirements.length > 0) {
        return parsed.requirements;
      }
    } catch (e: any) {
      lastError = e;
      const is404 = (e.status === 404) || (e.message && e.message.toLowerCase().includes('not found')) || (e.message && e.message.toLowerCase().includes('not supported'));
      if (is404) {
        continue;
      }
      break; // Stop trying other models for non-404 errors (like 429, 400, 403)
    }
  }

  throw lastError || new Error("Failed to re-validate requirements with Gemini API.");
}

export async function extractRequirements(content: string): Promise<Requirement[]> {
  const localRequirements = localExtractRequirements(content);
  const geminiKey = process.env.GEMINI_API_KEY;

  if (geminiKey && geminiKey.trim() !== '') {
    try {
      console.log("  → Validating and refining requirements with Gemini AI...");
      const validatedReqs = await revalidateRequirementsWithAI(geminiKey, content, localRequirements);
      if (validatedReqs && validatedReqs.length > 0) {
        const uniqueIds = new Set<string>();
        const validRequirements: Requirement[] = [];
        for (const req of validatedReqs) {
          if (!req.id || !req.title) continue;
          const normId = normalizeRequirementId(req.id);
          if (!uniqueIds.has(normId)) {
            uniqueIds.add(normId);
            validRequirements.push({
              id: normId,
              title: req.title.trim(),
              description: req.description.trim(),
              rawText: req.rawText
            });
          }
        }
        if (validRequirements.length > 0) {
          console.log(`  ✓ Successfully validated and extracted ${validRequirements.length} requirements.`);
          return validRequirements;
        }
      }
    } catch (error: any) {
      console.warn(`  ⚠️ AI requirement re-validation failed: ${error.message || error}. Falling back to best-effort local parser.`);
    }
  }

  return localRequirements;
}


/**
 * Finds all Playwright test files recursively in the project.
 */
export function findTestScripts(projectRoot: string): string[] {
  const skipDirs = ['node_modules', 'dist', 'build', '.git', '.github', 'test-results', 'playwright-report', 'qa-sync-tool', 'scratch'];
  return getFilesRecursively(
    projectRoot,
    (name) => name.endsWith('.spec.ts'),
    skipDirs
  );
}

/**
 * Scans test spec files and extracts individual test cases, titles, and mappings.
 * Uses a brace-matching parser to correctly identify multi-line test blocks.
 */
export function scanTestFiles(filePaths: string[]): ParsedTest[] {
  const parsedTests: ParsedTest[] = [];

  for (const filePath of filePaths) {
    const content = fs.readFileSync(filePath, 'utf-8');
    const testsInFile = parseSpecFileContent(content, filePath);
    parsedTests.push(...testsInFile);
  }

  return parsedTests;
}

export function parseTestBodyToBlocks(bodyContent: string): BlockStructure[] {
  // Fix Issue 9: R-?\d+ covers both R01 and R-01 (hyphenated) forms
  const reqCommentRegex = /(\/\/\s*[^\w\s]*\s*(?:R-?\d+|FR-\d+|TS-\d+|TC\-[A-Z0-9\-]+)\b.*|\/\*\s*[^\w\s]*\s*(?:R-?\d+|FR-\d+|TS-\d+|TC\-[A-Z0-9\-]+)\b[\s\S]*?\*\/)/gi;
  const parts = bodyContent.split(reqCommentRegex);
  const blocks: BlockStructure[] = [];

  if (parts[0] !== undefined && parts[0].trim() !== '') {
    blocks.push({
      type: 'generic',
      code: parts[0]
    });
  }

  for (let i = 1; i < parts.length; i += 2) {
    const comment = parts[i];
    const code = parts[i + 1] || '';

    const ids: string[] = [];
    // Fix Issue 9: R-?\d+ covers R-01 (hyphenated) as well as R01
    const regex = /\b(R-?\d+|FR-\d+|TS-\d+|TC-[A-Z0-9-]+)\b/gi;
    let m;
    while ((m = regex.exec(comment)) !== null) {
      ids.push(m[1].toUpperCase());
    }

    blocks.push({
      type: ids.length > 0 ? 'requirement' : 'generic',
      requirementId: ids[0],
      requirementIds: ids,
      code: comment + code
    });
  }

  return blocks;
}

export function parseTestFileStructure(content: string, filePath: string): FileSegment[] {
  const segments: FileSegment[] = [];
  const testStartRegex = /\b(test|test\.(?:only|skip))\s*\(/g;

  let match;
  let lastIdx = 0;

  interface TestCaseRange {
    matchIndex: number;
    blockEndIdx: number;
    title: string;
    bodyStartIdx: number;
    closingBraceIdx: number;
  }

  const ranges: TestCaseRange[] = [];

  while ((match = testStartRegex.exec(content)) !== null) {
    const matchIndex = match.index;
    const { title, titleEndIdx } = parseTestTitle(content, matchIndex + match[0].length);
    if (title === null) continue;

    let bodyStartIdx = -1;
    const arrowIdx = content.indexOf('=>', titleEndIdx);
    if (arrowIdx !== -1) {
      bodyStartIdx = content.indexOf('{', arrowIdx);
    } else {
      bodyStartIdx = content.indexOf('{', titleEndIdx);
    }
    if (bodyStartIdx === -1) continue;

    const blockEndIdx = findMatchingClosingBrace(content, bodyStartIdx);
    if (blockEndIdx === -1) continue;

    let closingBraceIdx = -1;
    for (let i = blockEndIdx - 1; i >= bodyStartIdx; i--) {
      if (content[i] === '}') {
        closingBraceIdx = i;
        break;
      }
    }
    if (closingBraceIdx === -1) continue;

    ranges.push({
      matchIndex,
      blockEndIdx,
      title,
      bodyStartIdx,
      closingBraceIdx
    });

    testStartRegex.lastIndex = blockEndIdx;
  }

  for (const range of ranges) {
    if (range.matchIndex > lastIdx) {
      segments.push({
        type: 'text',
        content: content.substring(lastIdx, range.matchIndex)
      });
    }

    const testFullText = content.substring(range.matchIndex, range.blockEndIdx);
    const header = content.substring(range.matchIndex, range.bodyStartIdx + 1);
    const footer = content.substring(range.closingBraceIdx, range.blockEndIdx);
    const bodyContent = content.substring(range.bodyStartIdx + 1, range.closingBraceIdx);
    const blocks = parseTestBodyToBlocks(bodyContent);

    const startLine = content.substring(0, range.matchIndex).split('\n').length;
    const endLine = content.substring(0, range.blockEndIdx).split('\n').length;

    segments.push({
      type: 'testCase',
      structure: {
        title: range.title,
        fullText: testFullText,
        header,
        blocks,
        footer,
        startLine,
        endLine
      }
    });

    lastIdx = range.blockEndIdx;
  }

  if (lastIdx < content.length) {
    segments.push({
      type: 'text',
      content: content.substring(lastIdx)
    });
  }

  return segments;
}

export function reconstructTestFile(segments: FileSegment[]): string {
  let fileContent = '';
  for (const seg of segments) {
    if (seg.type === 'text') {
      fileContent += seg.content;
    } else if (seg.type === 'testCase') {
      const tc = seg.structure;
      let body = '';
      for (const b of tc.blocks) {
        const blockCode = b.code.trim();
        if (blockCode === '') continue;

        if (body !== '') {
          body = body.trimEnd() + '\n  ' + blockCode;
        } else {
          body = '\n  ' + blockCode;
        }
      }
      if (body !== '') {
        body = body.trimEnd() + '\n';
      }
      fileContent += tc.header + body + tc.footer;
    }
  }
  return fileContent;
}

/**
 * Parses spec file content to extract test cases with precise locations and requirement mapping.
 */
export function parseSpecFileContent(content: string, filePath: string): ParsedTest[] {
  const parsedTests: ParsedTest[] = [];
  const segments = parseTestFileStructure(content, filePath);

  for (const seg of segments) {
    if (seg.type === 'testCase') {
      const tc = seg.structure;
      const precedingComment = extractPrecedingComment(content, content.indexOf(tc.header));

      let requirementId = extractRequirementId(tc.title) || extractRequirementId(precedingComment);
      const requirementIdsSet = new Set<string>();
      const reqBlocks: { id: string; code: string }[] = [];

      for (const block of tc.blocks) {
        if (block.type === 'requirement') {
          const ids = block.requirementIds || (block.requirementId ? [block.requirementId] : []);
          for (const rid of ids) {
            requirementIdsSet.add(rid);
            reqBlocks.push({ id: rid, code: block.code });
          }
        }
      }

      // Also parse multiple IDs from title and preceding comment!
      const titleAndPreCommentIds = extractAllRequirementIds(tc.title, precedingComment, '');
      for (const rid of titleAndPreCommentIds) {
        requirementIdsSet.add(rid);
      }

      const requirementIds = Array.from(requirementIdsSet);
      if (requirementIds.length > 0 && !requirementId) {
        requirementId = requirementIds[0];
      }

      // If there are no internal requirement comment blocks, but we have a requirementId,
      // map the entire body of the test case as the requirement block!
      if (reqBlocks.length === 0 && requirementId) {
        const genericCode = tc.blocks.map(b => b.code).join('');
        reqBlocks.push({ id: requirementId, code: genericCode });
        tc.blocks = [{
          type: 'requirement',
          requirementId,
          code: genericCode
        }];
      }

      const detectedUrls = detectHardcodedUrls(tc.fullText);
      const detectedLocators = detectHardcodedLocators(tc.fullText);
      const detectedSecrets = detectHardcodedSecrets(tc.fullText);

      parsedTests.push({
        title: tc.title,
        requirementId,
        requirementIds,
        fullText: tc.fullText,
        startLine: tc.startLine,
        endLine: tc.endLine,
        filePath,
        hasHardcodedUrl: detectedUrls.length > 0,
        hasHardcodedLocator: detectedLocators.length > 0,
        hasHardcodedSecret: detectedSecrets.length > 0,
        detectedUrls,
        detectedLocators,
        detectedSecrets,
        requirementBlocks: reqBlocks
      });
    }
  }

  return parsedTests;
}

/**
 * Normalizes requirement IDs by stripping leading zeros in the numeric suffix,
 * e.g., "FR-01" -> "FR-1", "R02" -> "R2", "TS-09" -> "TS-9".
 */
export function normalizeRequirementId(id: string): string {
  return id.toUpperCase().replace(/([A-Z]+-?)0*([1-9]\d*)/g, '$1$2');
}

/**
 * Helper to extract requirement ID (e.g., "R1", "R-01", "R12") from a string.
 * Fix Issue 7: R-?\d+ now covers both R01 and hyphenated R-01 forms.
 */
function extractRequirementId(text: string): string | null {
  const match = text.match(/\b(R-?\d+|FR-\d+|TS-\d+|TC\-[A-Z0-9\-]+)\b/i);
  return match ? match[1].toUpperCase() : null;
}

/**
 * Extracts comments directly above the test definition index.
 */
function extractPrecedingComment(content: string, testStartIdx: number): string {
  const beforeText = content.substring(0, testStartIdx);
  const lines = beforeText.split(/\r?\n/);
  let comments = '';

  // Read backwards from the last line
  for (let i = lines.length - 2; i >= 0; i--) {
    const line = lines[i].trim();
    if (line.startsWith('//')) {
      comments = line.replace(/^\/\/\s*/, '') + '\n' + comments;
    } else if (line.endsWith('*/')) {
      // Basic block comment search backwards
      let blockComment = '';
      for (let j = i; j >= 0; j--) {
        const bline = lines[j].trim();
        blockComment = bline + '\n' + blockComment;
        if (bline.startsWith('/*')) {
          comments = blockComment.replace(/\/\*|\*\//g, '') + '\n' + comments;
          break;
        }
      }
      break;
    } else if (line !== '') {
      // Stopped seeing comments
      break;
    }
  }
  return comments.trim();
}

/**
 * Parses the string argument inside test('title', ...)
 */
function parseTestTitle(content: string, startIdx: number): { title: string | null; titleEndIdx: number } {
  // Find first quote character
  let quoteChar = '';
  let titleStart = -1;

  for (let i = startIdx; i < content.length; i++) {
    const char = content[i];
    if (char === "'" || char === '"' || char === '`') {
      quoteChar = char;
      titleStart = i + 1;
      break;
    }
    // If we hit non-whitespace or opening parens before quote, invalid
    if (char !== ' ' && char !== '\t' && char !== '\r' && char !== '\n') {
      // Not a string literal title (maybe a variable, skip)
      return { title: null, titleEndIdx: startIdx };
    }
  }

  if (titleStart === -1) return { title: null, titleEndIdx: startIdx };

  // Find closing quote that is followed by the function signature.
  // Fix Issue 8: also matches Playwright's tagged test form:
  //   test('name', { tag: '@smoke' }, async ({ page }) => {
  // The optional non-capturing group (?:\{[\s\S]*?\}\s*,\s*)? allows for an
  // options object between the title and the async arrow function.
  let titleEnd = -1;
  const remaining = content.substring(titleStart);
  const closingRegex = new RegExp(
    `^([\\s\\S]*?)${quoteChar}` +
    `(\\s*,\\s*(?:\\{[\\s\\S]*?\\}\\s*,\\s*)?(?:async\\s*)?\\((?:[\\s\\S]*?)\\)\\s*=>\\s*\\{)`
  );
  const match = remaining.match(closingRegex);
  if (match) {
    titleEnd = titleStart + match[1].length;
  }

  if (titleEnd === -1) return { title: null, titleEndIdx: startIdx };

  return {
    title: content.substring(titleStart, titleEnd),
    titleEndIdx: titleEnd + 1,
  };
}

/**
 * Counts braces starting at opening brace index to find the closing end of the test statement:
 * e.g., test('...', async () => { ... }); -> matches the last ');' or ')'
 */
function findMatchingClosingBrace(content: string, bodyStartIdx: number): number {
  let braceCount = 1;
  let inString: string | null = null;
  // Fix Issue 12: track template literal nesting depth so ${...} braces inside
  // backtick strings are not counted against the outer brace counter.
  let templateDepth = 0;
  let isEscaped = false;

  for (let i = bodyStartIdx + 1; i < content.length; i++) {
    const char = content[i];

    if (isEscaped) {
      isEscaped = false;
      continue;
    }

    if (char === '\\') {
      isEscaped = true;
      continue;
    }

    // Skip single-line comments (only when not inside a string)
    if (!inString && char === '/' && content[i + 1] === '/') {
      const eol = content.indexOf('\n', i + 2);
      if (eol !== -1) {
        i = eol;
      } else {
        break; // end of file
      }
      continue;
    }

    // Skip block comments (only when not inside a string)
    if (!inString && char === '/' && content[i + 1] === '*') {
      const endBlock = content.indexOf('*/', i + 2);
      if (endBlock !== -1) {
        i = endBlock + 1;
      } else {
        break; // end of file
      }
      continue;
    }

    // Inside a non-template string
    if (inString && inString !== '`') {
      if (char === inString) {
        inString = null;
      }
      continue;
    }

    // Inside a template literal: handle ${...} interpolation braces
    if (inString === '`') {
      if (char === '`') {
        // closing backtick — but only at depth 0
        if (templateDepth === 0) {
          inString = null;
        }
      } else if (char === '$' && content[i + 1] === '{') {
        // entering ${...} interpolation — track nesting depth
        templateDepth++;
        i++; // skip the '{'
      } else if (char === '{' && templateDepth > 0) {
        templateDepth++;
      } else if (char === '}' && templateDepth > 0) {
        templateDepth--;
      }
      continue;
    }

    // Start a new string
    if (char === "'" || char === '"' || char === '`') {
      inString = char;
      templateDepth = 0;
      continue;
    }

    if (char === '{') {
      braceCount++;
    } else if (char === '}') {
      braceCount--;
      if (braceCount === 0) {
        // Find the matching closing parenthesis ')' of the test call
        let afterBraceIdx = i + 1;
        while (afterBraceIdx < content.length) {
          const nextChar = content[afterBraceIdx];
          if (nextChar === ')') {
            // Include optional semicolon
            if (content[afterBraceIdx + 1] === ';') {
              return afterBraceIdx + 2;
            }
            return afterBraceIdx + 1;
          }
          if (nextChar !== ' ' && nextChar !== '\t' && nextChar !== '\r' && nextChar !== '\n') {
            break;
          }
          afterBraceIdx++;
        }
        return i + 1;
      }
    }
  }

  return -1;
}

/**
 * Detects hardcoded URLs in page.goto() calls.
 */
export function detectHardcodedUrls(text: string): string[] {
  const urls: string[] = [];
  const regex = /page\.goto\(\s*(['"`])(.*?)\1\s*\)/g;
  let match;
  while ((match = regex.exec(text)) !== null) {
    const url = match[2];
    if (match[1] === '`' && url.includes('${')) {
      continue;
    }
    urls.push(url);
  }
  return urls;
}

/**
 * Detects hardcoded selectors in Playwright locator/action methods.
 */
export function detectHardcodedLocators(text: string): string[] {
  const locators: string[] = [];
  const methods = ['locator', 'fill', 'click', 'check', 'uncheck', 'selectOption', 'hover', 'focus', 'dblclick', 'dragTo'];
  for (const method of methods) {
    const regex = new RegExp(`page\\.${method}\\(\\s*(['"\`])(.*?)\\1`, 'g');
    let match;
    while ((match = regex.exec(text)) !== null) {
      const locator = match[2];
      if (match[1] === '`' && locator.includes('${')) {
        continue;
      }
      // Simple check to see if it is not referencing a variable (e.g. not beginning with locators. or config.)
      if (!locator.startsWith('locators.') && !locator.startsWith('config.')) {
        locators.push(locator);
      }
    }
  }
  return locators;
}

/**
 * Detects hardcoded credentials/secrets passed into page.fill() calls.
 */
export function detectHardcodedSecrets(text: string): { selector: string; value: string }[] {
  const secrets: { selector: string; value: string }[] = [];
  const regex = /page\.fill\(\s*(['"`])(.*?)\1\s*,\s*(['"`])(.*?)\3\s*\)/g;
  let match;
  while ((match = regex.exec(text)) !== null) {
    const selector = match[2];
    const value = match[4];

    if (match[3] === '`' && value.includes('${')) {
      continue;
    }

    const lowerSel = selector.toLowerCase();
    const isSensitiveSelector =
      lowerSel.includes('password') ||
      lowerSel.includes('pass') ||
      lowerSel.includes('secret') ||
      lowerSel.includes('token') ||
      lowerSel.includes('key') ||
      lowerSel.includes('email') ||
      lowerSel.includes('user') ||
      lowerSel.includes('login') ||
      lowerSel.includes('cred');

    const isSensitiveValue = !value.startsWith('process.env.') && value.length > 0;

    if (isSensitiveSelector && isSensitiveValue) {
      secrets.push({ selector, value });
    }
  }
  return secrets;
}

/**
 * Extracts all requirement IDs from test title, preceding comments, and internal code comments.
 */
export function extractAllRequirementIds(title: string, precedingComment: string, fullText: string): string[] {
  const ids = new Set<string>();

  function findIds(text: string) {
    const regex = /\b(R\d+|FR-\d+|TS-\d+|TC\-[A-Z0-9\-]+)\b/gi;
    let match;
    while ((match = regex.exec(text)) !== null) {
      ids.add(match[1].toUpperCase());
    }
  }

  findIds(title);
  findIds(precedingComment);

  const commentRegex = /\/\*[\s\S]*?\*\/|\/\/.*/g;
  let commentMatch;
  while ((commentMatch = commentRegex.exec(fullText)) !== null) {
    findIds(commentMatch[0]);
  }

  return Array.from(ids);
}

export interface ResolvedLocators {
  path: string;
  varName: string;
  fileName: string;
}

export function resolveLocatorsPathForFile(filePath: string, projectRoot: string): ResolvedLocators {
  const defaultPath = path.join(projectRoot, 'locators.ts');
  const defaultVarName = 'locators';

  // 1. Try to read the file itself
  if (fs.existsSync(filePath)) {
    const content = fs.readFileSync(filePath, 'utf-8');
    const match = findLocatorsImport(content);
    if (match) {
      const absPath = path.resolve(path.dirname(filePath), match.importPath + '.ts');
      const absPathJs = absPath.replace(/\.ts$/, '.js');
      if (fs.existsSync(absPath) || fs.existsSync(absPathJs)) {
        return { path: absPath, varName: match.varName, fileName: path.basename(absPath) };
      }
    }
  }

  // 2. Try to read other existing spec files recursively to see their import
  const specFiles = getFilesRecursively(
    projectRoot,
    (name) => name.endsWith('.spec.ts'),
    ['node_modules', 'dist', 'build', '.git', '.github', 'test-results', 'playwright-report', 'qa-sync-tool']
  );
  for (const fullPath of specFiles) {
    const content = fs.readFileSync(fullPath, 'utf-8');
    const match = findLocatorsImport(content);
    if (match) {
      const absPath = path.resolve(path.dirname(fullPath), match.importPath + '.ts');
      const absPathJs = absPath.replace(/\.ts$/, '.js');
      if (fs.existsSync(absPath) || fs.existsSync(absPathJs)) {
        return { path: absPath, varName: match.varName, fileName: path.basename(absPath) };
      }
    }
  }

  // 3. Fallback to existing files matching *locators.ts recursively
  try {
    const locatorFiles = getFilesRecursively(
      projectRoot,
      (name) => name.toLowerCase().endsWith('locators.ts') || name.toLowerCase().endsWith('locators.js'),
      ['node_modules', 'dist', 'build', '.git', '.github', 'test-results', 'playwright-report', 'qa-sync-tool']
    );
    if (locatorFiles.length > 0) {
      const locatorPath = locatorFiles[0];
      const fileName = path.basename(locatorPath);
      // Fix Issue 10: read the actual exported const/let name from the file so we
      // don't incorrectly derive "Locators" from "Locators.ts" when the real
      // export is e.g. "theSouledStoreLocators".
      let varName = path.basename(fileName, path.extname(fileName));
      try {
        const fileText = fs.readFileSync(locatorPath, 'utf-8');
        const exportMatch = fileText.match(/export\s+(?:const|let)\s+(\w+)\s*[=:]/);
        if (exportMatch) varName = exportMatch[1];
      } catch (_) { /* keep file-name fallback */ }
      return { path: locatorPath, varName, fileName };
    }
  } catch (e) { }

  return { path: defaultPath, varName: defaultVarName, fileName: 'locators.ts' };
}

function findLocatorsImport(content: string): { varName: string; importPath: string } | null {
  // Matches e.g. import { appleLocators } from '../appleLocators'
  const regex = /import\s+\{\s*(\w*locators\w*)\s*\}\s+from\s+(['"])(.*?)\2/i;
  const match = content.match(regex);
  if (match) {
    return { varName: match[1], importPath: match[3] };
  }
  return null;
}

export function findConfigFilePath(projectRoot: string): string | null {
  const files = getFilesRecursively(
    projectRoot,
    (name) => (name.toLowerCase() === 'config.ts' || name.toLowerCase() === 'config.js') && name.toLowerCase() !== 'playwright.config.ts',
    ['node_modules', 'dist', 'build', '.git', '.github', 'test-results', 'playwright-report', 'qa-sync-tool']
  );
  return files.length > 0 ? files[0] : null;
}

export function findLocatorsFilePath(projectRoot: string): string | null {
  const files = getFilesRecursively(
    projectRoot,
    (name) => name.toLowerCase().endsWith('locators.ts') || name.toLowerCase().endsWith('locators.js'),
    ['node_modules', 'dist', 'build', '.git', '.github', 'test-results', 'playwright-report', 'qa-sync-tool']
  );
  return files.length > 0 ? files[0] : null;
}

export function getMissingLocators(projectRoot: string, specFiles: string[]): { key: string; file: string; locatorsPath: string }[] {
  const missing: { key: string; file: string; locatorsPath: string }[] = [];
  
  for (const sf of specFiles) {
    if (!fs.existsSync(sf)) continue;
    const rawContent = fs.readFileSync(sf, 'utf-8');

    // Strip single-line and block comments so we don't pick up commented-out locators
    const strippedContent = rawContent
      .replace(/\/\/[^\n]*/g, '')
      .replace(/\/\*[\s\S]*?\*\//g, '');

    const resolved = resolveLocatorsPathForFile(sf, projectRoot);
    if (!resolved || !fs.existsSync(resolved.path)) continue;
    
    const locContent = fs.readFileSync(resolved.path, 'utf-8');
    const varName = resolved.varName;
    
    // Regex matching: varName.parent.child — only inside real code, not strings
    const regex = new RegExp(`\\b${varName}\\.(\\w+)\\.(\\w+)\\b`, 'g');
    let match;
    while ((match = regex.exec(strippedContent)) !== null) {
      const [_, parent, child] = match;
      const key = `${parent}.${child}`;
      
      const parentRegex = new RegExp(`\\b${parent}\\s*:\\s*\\{[\\s\\S]*?\\b${child}\\s*:`, 'm');
      if (!parentRegex.test(locContent)) {
        if (!missing.some(m => m.key === key && m.locatorsPath === resolved.path)) {
          missing.push({ key, file: sf, locatorsPath: resolved.path });
        }
      }
    }
  }
  return missing;
}

/**
 * Computes a simple hash of the requirements document content for change detection.
 */
export function computeRdHash(content: string): string {
  let hash = 0;
  const str = content.replace(/\s+/g, ' ').trim(); // normalize whitespace
  for (let i = 0; i < str.length; i++) {
    const char = str.charCodeAt(i);
    hash = ((hash << 5) - hash) + char;
    hash = hash & hash; // convert to 32bit int
  }
  return Math.abs(hash).toString(16);
}

/**
 * Scans all relevant project files (spec, locators, config) for the AI's full context.
 * Returns a map of filename -> content for cross-file impact analysis.
 */
export function scanAllProjectFiles(projectRoot: string): { filePath: string; content: string }[] {
  const results: { filePath: string; content: string }[] = [];
  const skipDirs = ['node_modules', 'dist', 'build', '.git', '.github', 'test-results', 'playwright-report', 'qa-sync-tool', 'scratch'];
  
  const relevantFiles = getFilesRecursively(
    projectRoot,
    (name) => {
      const ext = path.extname(name).toLowerCase();
      const lower = name.toLowerCase();
      return (ext === '.ts' || ext === '.js' || ext === '.json') &&
        !lower.includes('.spec.') &&
        lower !== 'playwright.config.ts' &&
        lower !== 'package.json' &&
        lower !== 'tsconfig.json';
    },
    skipDirs
  );

  for (const filePath of relevantFiles) {
    try {
      const content = fs.readFileSync(filePath, 'utf-8');
      results.push({ filePath, content });
    } catch (e) { /* ignore */ }
  }

  return results;
}