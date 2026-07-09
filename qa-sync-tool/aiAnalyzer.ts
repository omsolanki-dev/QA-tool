import { GoogleGenerativeAI } from '@google/generative-ai';
import * as dotenv from 'dotenv';
import * as fs from 'fs';
import * as path from 'path';
import { Requirement, ParsedTest, resolveLocatorsPathForFile, parseTestFileStructure, normalizeRequirementId, extractAllRequirementIds, findConfigFilePath, findLocatorsFilePath, scanAllProjectFiles } from './testScanner';

dotenv.config();

export interface Suggestion {
  requirementId: string;
  action: 'ADD' | 'MODIFY' | 'REMOVE' | 'NONE';
  title: string;
  description: string;
  filePath?: string;
  testTitle?: string;
  originalCode?: string;
  proposedCode?: string;
  startLine?: number;
  endLine?: number;
  configUpdates?: { key: string; value: string }[];
  locatorUpdates?: { key: string; value: string }[];
  envUpdates?: { key: string; value: string }[];
  // Structured analysis fields from per-requirement block output
  requirementText?: string;
  implementationSummary?: string;
  differencesFound?: string;
  impactAnalysis?: string;
  codeChangesRequired?: 'Yes' | 'No';
  // Minimal-patch fields extracted from PROPOSED_CODE by the parser
  patchDiff?: string;   // unified diff block (PATCH_DIFF section)
  whyNeeded?: string;   // one-sentence reason (WHY_NEEDED section)
}

interface ValidationResult {
  passed: boolean;
  reason?: string;
}

async function validateCoverageWithGemini(
  apiKey: string,
  req: Requirement,
  testCode: string
): Promise<ValidationResult> {
  const genAI = new GoogleGenerativeAI(apiKey);
  const model = genAI.getGenerativeModel({
    model: 'gemini-2.5-flash',
    generationConfig: { temperature: 0.0 }
  });

  const prompt = [
    `ROLE: You are an expert QA validation engine.`,
    `TASK: Verify if the provided Playwright test code explicitly covers and satisfies the specific requirement below.`,
    ``,
    `REQUIREMENT:`,
    `ID: ${req.id}`,
    `Title: ${req.title}`,
    `Description: ${req.description}`,
    ``,
    `TEST CODE:`,
    testCode,
    ``,
    `CRITICAL CRITERIA:`,
    `1. The test code must contain a specific, executable Playwright action or assertion (e.g. expect(...), page.locator(), click(), fill()) that validates the core behavior described by this specific requirement.`,
    `2. Do NOT apply generic rules. Do NOT require unrelated assertions or validations. Only determine what is actually needed to satisfy this specific requirement.`,
    `3. If the test code just navigates or performs setup but does not assert or interact with this specific feature, it is FAILED.`,
    `4. If the test body is empty, contains only comments, or is a placeholder/TODO, it is FAILED.`,
    ``,
    `RESPONSE FORMAT (You MUST follow this format exactly. Do not output markdown code blocks):`,
    `If covered, reply with:`,
    `PASSED`,
    ``,
    `If NOT covered, reply with:`,
    `FAILED: <Reason explaining why the current implementation is insufficient, which requirement is not covered, and what executable validation/assertion/action is missing>`,
  ].join('\n');

  try {
    const result = await model.generateContent(prompt);
    const text = result.response.text().trim();
    if (text.startsWith('PASSED')) {
      return { passed: true };
    } else {
      const reason = text.replace(/^FAILED:\s*/i, '').trim();
      return { passed: false, reason: reason || 'Required action or assertion is missing.' };
    }
  } catch (e: any) {
    // Fallback to basic heuristics if the API call fails
    const codeLower = testCode.toLowerCase();
    if (isTestBodyEmptyOrTodo(testCode)) {
      return { passed: false, reason: 'Test body is empty, placeholder, or only contains TODOs' };
    }
    if (!codeLower.includes('expect(')) {
      return { passed: false, reason: 'Test does not contain any expect(...) assertions' };
    }
    return { passed: true };
  }
}

async function generateTargetedPatch(
  apiKey: string,
  req: Requirement,
  test: ParsedTest,
  projectRoot: string
): Promise<{ proposedCode: string; patchDiff: string; whyNeeded: string; locatorUpdates?: { key: string; value: string }[] }> {
  const genAI = new GoogleGenerativeAI(apiKey);
  const model = genAI.getGenerativeModel({
    model: 'gemini-2.5-flash',
    generationConfig: { temperature: 0.0 }
  });

  // Read config and locators to inject context
  let configContent = '';
  try {
    const configPath = findConfigFilePath(projectRoot);
    if (configPath && fs.existsSync(configPath)) {
      configContent = fs.readFileSync(configPath, 'utf-8');
    }
  } catch (e) { }

  let allLocatorKeys = '';
  try {
    const resolved = resolveLocatorsPathForFile(test.filePath, projectRoot);
    if (resolved && fs.existsSync(resolved.path)) {
      const content = fs.readFileSync(resolved.path, 'utf-8');
      const flatKeys: string[] = [];
      const parentRegex = /(\w+)\s*:\s*\{/g;
      let parentMatch;
      while ((parentMatch = parentRegex.exec(content)) !== null) {
        const p = parentMatch[1];
        const startIdx = content.indexOf('{', parentMatch.index);
        const endIdx = content.indexOf('}', startIdx);
        const block = content.substring(startIdx, endIdx);
        const childRegex = /\b(\w+)\s*:/g;
        let childMatch;
        while ((childMatch = childRegex.exec(block)) !== null) {
          flatKeys.push(`${p}.${childMatch[1]}`);
        }
      }
      allLocatorKeys = flatKeys.map(k => `- theSouledStoreLocators.${k}`).join('\n');
    }
  } catch (e) { }

  const prompt = [
    `ROLE: You are a senior QA automation engineer.`,
    `TASK: Generate a MINIMAL PATCH to add missing coverage for requirement ${req.id} into the existing test case.`,
    ``,
    `REQUIREMENT:`,
    `ID: ${req.id}`,
    `Title: ${req.title}`,
    `Description: ${req.description}`,
    ``,
    `EXISTING TEST CODE:`,
    `File: ${path.basename(test.filePath)}`,
    `Code:`,
    test.fullText,
    ``,
    `ALL EXISTING LOCATOR KEYS (reuse these if possible, do not invent new ones):`,
    allLocatorKeys || 'None defined.',
    ``,
    `RULES:`,
    `1. Generate a MINIMAL PATCH only. Never regenerate the entire test case. Modify only the affected test block.`,
    `2. No Markdown fences (e.g. \`\`\`typescript) inside executable code.`,
    `3. Verify if every locator already exists. If not, add to LOCATOR_UPDATES.`,
    `4. No variable redeclarations (reuse existing variables like page, mainImage, etc.).`,
    `5. Output must use this exact format:`,
    ``,
    `PROPOSED_CODE:`,
    `<the minimal TypeScript code patch with the missing assertions/actions>`,
    ``,
    `PATCH_DIFF:`,
    `@@ -1,1 +1,1 @@`,
    `<unified diff showing the insertion>`,
    ``,
    `WHY_NEEDED:`,
    `Satisfy missing requirement ${req.id} in test.`,
    ``,
    `LOCATOR_UPDATES:`,
    `None`,
  ].join('\n');

  try {
    const result = await model.generateContent(prompt);
    const text = result.response.text();

    const extractField = (txt: string, field: string, nextFields: string[]) => {
      const idx = txt.indexOf(field + ':');
      if (idx === -1) return '';
      const start = idx + field.length + 1;
      let end = txt.length;
      for (const nf of nextFields) {
        const nidx = txt.indexOf(nf + ':', start);
        if (nidx !== -1 && nidx < end) {
          end = nidx;
        }
      }
      return txt.substring(start, end).trim();
    };

    let proposedCodeRaw = extractField(text, 'PROPOSED_CODE', ['PATCH_DIFF']);
    let patchDiff = extractField(text, 'PATCH_DIFF', ['WHY_NEEDED']);
    let whyNeeded = extractField(text, 'WHY_NEEDED', ['LOCATOR_UPDATES']);
    let locatorUpdatesRaw = extractField(text, 'LOCATOR_UPDATES', []);

    proposedCodeRaw = proposedCodeRaw.replace(/^```[a-z]*\n?/gim, '').replace(/\n?```$/gim, '').trim();

    const locatorUpdates: { key: string; value: string }[] = [];
    if (locatorUpdatesRaw && locatorUpdatesRaw.toLowerCase() !== 'none') {
      const lines = locatorUpdatesRaw.split('\n');
      for (const line of lines) {
        const parts = line.split(':');
        if (parts.length >= 2) {
          const key = parts[0].replace(/^-\s*/, '').trim();
          const value = parts.slice(1).join(':').trim();
          if (key && value) {
            locatorUpdates.push({ key, value });
          }
        }
      }
    }

    return {
      proposedCode: proposedCodeRaw,
      patchDiff,
      whyNeeded: whyNeeded || `Satisfy missing requirement ${req.id}`,
      locatorUpdates: locatorUpdates.length > 0 ? locatorUpdates : undefined
    };
  } catch (e: any) {
    console.warn(`    ⚠️ Targeted patch generation failed: ${e.message || e}`);
    return {
      proposedCode: `// TODO: Manual implementation required for ${req.id}`,
      patchDiff: `@@ -1,1 +1,1 @@\n+ // TODO: Manual implementation required for ${req.id}`,
      whyNeeded: `Targeted generation failed: ${e.message || e}`
    };
  }
}

/**
 * Compares requirements with tests and generates suggestions.
 * Uses Gemini AI if GEMINI_API_KEY is available, otherwise falls back to static matching.
 */
export async function analyzeCoverage(
  requirements: Requirement[],
  tests: ParsedTest[],
  testsFolderExists: boolean,
  rawRdContent?: string,
  projectRoot: string = process.cwd(),
  missingLocators: { key: string; file: string }[] = [],
  rdChanged: boolean = false
): Promise<Suggestion[]> {
  const geminiKey = process.env.GEMINI_API_KEY;

  if (!geminiKey || geminiKey.trim() === '') {
    throw new Error("No active AI provider API key (GEMINI_API_KEY) was found in your environment/.env file. Please configure GEMINI_API_KEY to perform coverage analysis.");
  }

  // 1. Log Parsed Requirements
  console.log(`\n======================================================`);
  console.log(`⚙️ DEBUG: REQUIREMENT ANALYSIS ENGINE VALIDATION LAYER`);
  console.log(`======================================================`);
  console.log(`\n📋 Parsed Requirements (${requirements.length}):`);
  requirements.forEach(r => console.log(`   - [${r.id}] ${r.title}`));

  // 2. Log Parsed Test Coverage
  console.log(`\n🧪 Parsed Test Coverage (${tests.length} tests found):`);
  tests.forEach(t => {
    console.log(`   - Test: "${t.title}" in ${path.basename(t.filePath)}`);
    console.log(`     Explicit mapped requirement IDs: ${t.requirementIds.join(', ') || 'none'}`);
  });

  console.log(`\n  → Using Gemini AI for analysis...`);
  const rawSuggestions = await analyzeWithGemini(geminiKey, requirements, tests, rawRdContent, projectRoot, missingLocators, rdChanged);

  // 3. Log AI Result (raw recommendations)
  console.log(`\n🤖 AI Result (raw recommendations before post-AI validation):`);
  rawSuggestions.forEach(sug => {
    console.log(`   - [${sug.requirementId}] Title: "${sug.title}" → Action: ${sug.action}`);
  });

  // 4. Run the post-AI validation layer
  console.log(`\n🔍 Running Post-AI Executable Code Validation...`);
  const validatedSuggestions: Suggestion[] = [];

  for (const sug of rawSuggestions) {
    const req = requirements.find(r => normalizeRequirementId(r.id) === normalizeRequirementId(sug.requirementId));
    if (!req) {
      validatedSuggestions.push(sug);
      continue;
    }

    // ── Find matched test using BOTH explicit tags AND title similarity ────
    // Priority 1: Explicit FR-XX requirement tag in test comments/code
    let matchedTest = tests.find(t =>
      t.requirementIds.map(normalizeRequirementId).includes(normalizeRequirementId(req.id)) ||
      t.requirementBlocks.some(b => normalizeRequirementId(b.id) === normalizeRequirementId(req.id))
    );

    // Priority 2: Title-based fuzzy matching (handles tests without explicit tags)
    if (!matchedTest) {
      const reqTitleNorm = req.title.toLowerCase().replace(/[^a-z0-9\s]/g, '').trim();
      const reqWords = reqTitleNorm.split(/\s+/).filter(w => w.length >= 4);
      let bestScore = 0;
      for (const t of tests) {
        const testTitleNorm = t.title.toLowerCase().replace(/[^a-z0-9\s]/g, '').trim();
        const testWords = testTitleNorm.split(/\s+/);
        const score = reqWords.filter(rw => testWords.some(tw => tw.includes(rw) || rw.includes(tw))).length;
        if (score > bestScore && score >= 2) {
          bestScore = score;
          matchedTest = t;
        }
      }
      // Exact title match as strongest fallback
      if (!matchedTest) {
        matchedTest = tests.find(t =>
          t.title.toLowerCase().replace(/[^a-z0-9\s]/g, '').trim() === reqTitleNorm
        );
      }
      if (matchedTest) {
        console.log(`   ℹ️  [${req.id}] Matched test by title: "${matchedTest.title}"`);
      }
    }

    if (sug.action === 'NONE') {
      // If the AI classified it as IN_SYNC/REVIEW (NONE), check if coverage is actually valid
      if (!matchedTest) {
        console.log(`   ⚠️ Validation FAILED for [${req.id}]: classified as IN_SYNC but no test covers this requirement. Overriding to ADD.`);
        const clone = { ...sug };
        clone.action = 'ADD';
        clone.codeChangesRequired = 'Yes';
        clone.differencesFound = `Validation override: No matching Playwright test maps to requirement ${req.id}. A new test must be created.`;
        clone.filePath = guessFilePath(req.id, req.title, tests.map(t => t.filePath));
        clone.proposedCode = `test('${req.title}', async ({ page }) => {\n  // [${req.id}]\n  // TODO: Implement test for: ${req.description || req.title}\n});`;
        validatedSuggestions.push(clone);
      } else {
        // Validate that the matched test actually has executable assertions for this requirement
        let valResult: { passed: boolean; reason: string } = { passed: true, reason: '' };
        let valAttempt = 0;
        const maxValRetries = 3;
        while (valAttempt < maxValRetries) {
          try {
            const rawVal = await validateCoverageWithGemini(geminiKey, req, matchedTest.fullText);
            valResult = { passed: rawVal.passed, reason: rawVal.reason ?? '' };
            break;
          } catch (valErr: any) {
            const is429 = valErr?.message?.includes('429') || valErr?.message?.includes('quota');
            valAttempt++;
            if (is429 && valAttempt < maxValRetries) {
              const waitMs = 65000 * valAttempt;
              console.warn(`   ⏳ Rate limit hit validating [${req.id}]. Waiting ${waitMs / 1000}s before retry ${valAttempt}/${maxValRetries}...`);
              await new Promise(r => setTimeout(r, waitMs));
            } else {
              console.warn(`   ⚠️ Could not validate [${req.id}] (${valErr.message || valErr}). Keeping AI classification.`);
              valResult = { passed: true, reason: 'Validation skipped due to API error' };
              break;
            }
          }
        }

        if (!valResult.passed) {
          console.log(`   ⚠️ Validation FAILED for [${req.id}] inside test "${matchedTest.title}": ${valResult.reason}. Overriding to MODIFY.`);
          const clone = { ...sug };
          clone.action = 'MODIFY';
          clone.codeChangesRequired = 'Yes';
          clone.differencesFound = `Validation override: ${valResult.reason}`;
          clone.filePath = matchedTest.filePath;
          clone.testTitle = matchedTest.title;
          clone.originalCode = matchedTest.fullText;
          clone.startLine = matchedTest.startLine;
          clone.endLine = matchedTest.endLine;

          let patchAttempt = 0;
          while (patchAttempt < maxValRetries) {
            try {
              console.log(`    → Requesting targeted patch generator for [${req.id}]...`);
              const patch = await generateTargetedPatch(geminiKey, req, matchedTest, projectRoot);
              clone.proposedCode = patch.proposedCode;
              clone.patchDiff = patch.patchDiff;
              clone.whyNeeded = patch.whyNeeded;
              clone.locatorUpdates = patch.locatorUpdates;
              break;
            } catch (patchErr: any) {
              const is429 = patchErr?.message?.includes('429') || patchErr?.message?.includes('quota');
              patchAttempt++;
              if (is429 && patchAttempt < maxValRetries) {
                const waitMs = 65000 * patchAttempt;
                console.warn(`   ⏳ Rate limit hit generating patch for [${req.id}]. Waiting ${waitMs / 1000}s before retry ${patchAttempt}/${maxValRetries}...`);
                await new Promise(r => setTimeout(r, waitMs));
              } else {
                console.warn(`   ⚠️ Could not generate patch for [${req.id}] (${patchErr.message || patchErr}). Leaving code empty.`);
                break;
              }
            }
          }

          validatedSuggestions.push(clone);
        } else {
          validatedSuggestions.push(sug);
        }
      }
    } else {
      // AI already classified as MODIFY/ADD/REMOVE — trust that classification.
      // If the AI provided a wrong/missing target file, fix it using the matched test.
      const clone = { ...sug };
      if (matchedTest && (!clone.filePath || clone.filePath === tests[0]?.filePath)) {
        clone.filePath = matchedTest.filePath;
        clone.testTitle = matchedTest.title;
        if (!clone.originalCode) clone.originalCode = matchedTest.fullText;
        if (!clone.startLine) clone.startLine = matchedTest.startLine;
        if (!clone.endLine) clone.endLine = matchedTest.endLine;
      }
      validatedSuggestions.push(clone);
    }
  }


  // 5. Log Final Validated Result
  console.log(`\n🔒 Final Validated Result:`);
  validatedSuggestions.forEach(sug => {
    console.log(`   - [${sug.requirementId}] Title: "${sug.title}" → Action: ${sug.action}`);
  });
  console.log(`======================================================\n`);

  return validatedSuggestions;
}

/**
 * Shared prompt builder using the user-specified prompt design.
 */
export function buildUserAnalysisPrompt(
  requirements: Requirement[],
  tests: ParsedTest[],
  rawRdContent?: string,
  projectRoot: string = process.cwd(),
  missingLocators: { key: string; file: string }[] = [],
  rdChanged: boolean = false,
  runNonce: string = Date.now().toString(36) + '-' + process.pid.toString(36)
): string {
  let configContent = '';
  try {
    const configPath = findConfigFilePath(projectRoot);
    if (configPath && fs.existsSync(configPath)) {
      configContent = fs.readFileSync(configPath, 'utf-8');
    }
  } catch (e) { }

  let appUrl = 'http://localhost:3000';
  const urlMatch = configContent.match(/baseURL:\s*(['"`])(.*?)\1/);
  if (urlMatch) {
    appUrl = urlMatch[2];
  }

  const requirementsText = rawRdContent || requirements.map(r => `${r.id}: ${r.title}\n${r.description}`).join('\n\n');

  const testNames = tests.map(t => t.title);
  const testsSummary = testNames.length > 0
    ? testNames.map(name => `- ${name}`).join('\n')
    : "No tests exist yet.";

  // Compile specCode from existing files (always fresh from disk)
  let specCode = '';
  const specFiles = Array.from(new Set(tests.map(t => t.filePath)));
  for (const sf of specFiles) {
    if (fs.existsSync(sf)) {
      specCode += `// File: ${path.basename(sf)}\n` + fs.readFileSync(sf, 'utf-8') + '\n\n';
    }
  }
  if (!specCode.trim()) {
    specCode = 'No tests exist yet.';
  }

  // ── Static pre-analysis: detect requirements with zero executable coverage ───────
  // This runs BEFORE calling Gemini. For each requirement, we check whether the
  // current spec code contains at least one expect() / .click() / .fill() / .goto()
  // that plausibly validates the requirement's key terms.
  // Requirements with NO such evidence are flagged as MANDATORY_MODIFY so that even
  // a stale/cached Gemini response cannot cause them to be classified as IN_SYNC.
  const specCodeLower = specCode.toLowerCase();
  const mandatoryModify: { id: string; reason: string }[] = [];

  for (const req of requirements) {
    // Extract the most meaningful words from the requirement title + description
    const reqWords = (req.title + ' ' + req.description)
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter(w => w.length >= 4)
      .filter(w => !['shall','must','will','that','this','with','from','when','then',
                     'have','been','into','upon','each','over','also','both','more',
                     'user','users','page'].includes(w));

    // Collect the unique meaningful terms — deduplicated
    const keyTerms = [...new Set(reqWords)].slice(0, 8);
    if (keyTerms.length === 0) continue;

    // Check if at least 2 key terms appear near an executable Playwright line
    // (expect/click/fill/toBeVisible/toHaveURL/locator)
    const playwrightLines = specCodeLower
      .split('\n')
      .filter(l => /expect|tobevisible|tohaveurl|tobeenabled|tohavetext|\.click|fill|locator/.test(l));

    const coverageHits = keyTerms.filter(term =>
      playwrightLines.some(l => l.includes(term))
    );

    // Heuristic: if fewer than 2 key terms appear in ANY executable line → uncovered
    if (coverageHits.length < 2 && keyTerms.length >= 3) {
      mandatoryModify.push({
        id: req.id,
        reason: `Static pre-analysis: key terms [${keyTerms.slice(0, 4).join(', ')}] ` +
                `not found in any executable Playwright line in the current spec code.`
      });
    }
  }

  const mandatoryModifySection = mandatoryModify.length > 0
    ? `\nMANDATORY_MODIFY (static pre-analysis — these requirements have NO executable coverage in the current code):\n` +
      `CRITICAL: You MUST classify ALL of the following as MODIFY or ADD. ` +
      `Classifying any of these as IN_SYNC is a critical error — the current spec code was verified to ` +
      `contain no executable Playwright assertion that covers them.\n` +
      mandatoryModify.map(m => `- ${m.id}: ${m.reason}`).join('\n') + '\n'
    : '';

  // ── Build a test→requirement mapping table ────────────────────────────────
  // When tests have no embedded requirement IDs (e.g. after IDs were removed from
  // test titles/comments), we compute the match by keyword overlap between each
  // test title and each requirement's ID+title. This mapping is injected into the
  // prompt so the AI has an explicit link table to work from.
  const testsHaveNoIds = tests.every(t => t.requirementIds.length === 0);
  let testReqMappingSection = '';
  if (testsHaveNoIds && tests.length > 0 && requirements.length > 0) {
    const mappingLines: string[] = [];
    const usedReqIds = new Set<string>();

    for (const t of tests) {
      const testTitleLower = t.title.toLowerCase().replace(/[^a-z0-9\s]/g, ' ');
      const testWords = testTitleLower.split(/\s+/).filter(w => w.length >= 3);

      let bestReqId = '';
      let bestScore = 0;

      for (const req of requirements) {
        const reqCombined = (req.id + ' ' + req.title).toLowerCase().replace(/[^a-z0-9\s]/g, ' ');
        let score = 0;
        for (const word of testWords) {
          if (reqCombined.includes(word)) score++;
        }
        if (score > bestScore) {
          bestScore = score;
          bestReqId = req.id;
        }
      }

      // Raise threshold to ≥2 to prevent single-word false links between tests and requirements.
      if (bestReqId && bestScore >= 2) {
        mappingLines.push(`- Test: "${t.title}"  →  Candidate Requirement: ${bestReqId}`);
        // Attach the mapped ID to the parsed test so the rest of the pipeline can use it.
        if (!t.requirementIds.includes(bestReqId)) {
          t.requirementIds.push(bestReqId);
          if (!t.requirementId) t.requirementId = bestReqId;
        }
        usedReqIds.add(bestReqId);
      } else {
        mappingLines.push(`- Test: "${t.title}"  →  Candidate Requirement: UNKNOWN (no confident keyword match)`);
      }
    }

    testReqMappingSection =
      `\nTEST → REQUIREMENT MAPPING (pre-computed by keyword similarity — candidate links only):\n` +
      `CRITICAL WARNING: This mapping shows the CLOSEST test candidate for each requirement.\n` +
      `A candidate mapping does NOT mean the requirement is covered.\n` +
      `You MUST verify executable coverage at the individual assertion level for EVERY requirement.\n` +
      `A requirement is covered ONLY if the test contains a specific expect(), page.locator(), .click(), .fill(), toHaveURL(), toBeVisible(), toHaveText(), or equivalent Playwright action/assertion that directly validates it.\n` +
      `NOTE: Requirement IDs were removed from test titles/comments. Use this mapping only to identify the candidate test — not to infer coverage.\n` +
      mappingLines.join('\n') + '\n';
  }

  // Compile locators as ragText context
  let locatorsSection = '';
  const uniqueLocators = new Map<string, { varName: string; fileName: string; content: string }>();
  for (const t of tests) {
    if (t.filePath) {
      try {
        const resolved = resolveLocatorsPathForFile(t.filePath, projectRoot);
        if (resolved && fs.existsSync(resolved.path)) {
          if (!uniqueLocators.has(resolved.path)) {
            const content = fs.readFileSync(resolved.path, 'utf-8');
            uniqueLocators.set(resolved.path, {
              varName: resolved.varName,
              fileName: resolved.fileName,
              content
            });
          }
        }
      } catch (e) { }
    }
  }
  if (uniqueLocators.size === 0) {
    try {
      const locatorPath = findLocatorsFilePath(projectRoot);
      if (locatorPath && fs.existsSync(locatorPath)) {
        locatorsSection = fs.readFileSync(locatorPath, 'utf-8');
      }
    } catch (e) { }
  } else {
    for (const locInfo of uniqueLocators.values()) {
      locatorsSection += `// File: ${locInfo.fileName} (var: ${locInfo.varName})\n${locInfo.content}\n\n`;
    }
  }
  const ragText = locatorsSection || 'No additional codebase context.';

  // Build list of ALL existing locator keys for the AI to validate against
  let allLocatorKeys = '';
  for (const locInfo of uniqueLocators.values()) {
    const keyMatches = locInfo.content.match(/\b(\w+)\s*:\s*\{[^}]*?\b(\w+)\s*:/gms) || [];
    const flatKeys: string[] = [];
    const parentRegex = /(\w+)\s*:\s*\{/g;
    const childRegex = /\b(\w+)\s*:/g;
    let parentMatch;
    while ((parentMatch = parentRegex.exec(locInfo.content)) !== null) {
      const parent = parentMatch[1];
      const blockStart = parentMatch.index + parentMatch[0].length;
      let braceDepth = 1;
      let i = blockStart;
      while (i < locInfo.content.length && braceDepth > 0) {
        if (locInfo.content[i] === '{') braceDepth++;
        else if (locInfo.content[i] === '}') braceDepth--;
        i++;
      }
      const blockContent = locInfo.content.substring(blockStart, i - 1);
      let childMatch;
      const childRe = /(\w+)\s*:/g;
      while ((childMatch = childRe.exec(blockContent)) !== null) {
        flatKeys.push(`${parent}.${childMatch[1]}`);
      }
    }
    if (flatKeys.length > 0) {
      allLocatorKeys += `// ${locInfo.fileName}\n${flatKeys.join('\n')}\n\n`;
    }
  }

  let emptyTodosList = '';
  for (const t of tests) {
    if (isTestBodyEmptyOrTodo(t.fullText)) {
      emptyTodosList += `- ${t.title} (covers requirement: ${t.requirementIds.join(', ')})\n`;
    }
  }

  // Build existing spec file names list for AI to use as file routing hints
  const existingSpecFileNames = specFiles.map(f => path.basename(f)).join(', ');

  // Project-wide files context for cross-file impact analysis (used when RD changes)
  let projectFilesContext = '';
  if (rdChanged) {
    const projectFiles = scanAllProjectFiles(projectRoot);
    projectFilesContext = "\nREQUIREMENT DOCUMENT CHANGE DETECTED — CROSS-FILE IMPACT CONTEXT:\n" +
      "The Requirements Document has changed since the last run. Analyze ALL the following project files for impact:\n" +
      projectFiles.map(f => `// File: ${path.relative(projectRoot, f.filePath)}\n${f.content.substring(0, 800)}...`).join('\n\n') + '\n';
  }

  let missingLocatorsSection = '';
  if (missingLocators && missingLocators.length > 0) {
    missingLocatorsSection = "\nCRITICAL: The following locators are referenced in the Playwright test code but are missing from the locators file. You MUST generate unique, accurate, and robust CSS/XPath selectors for them. ONLY use CSS class names that actually appear in the CODEBASE CONTEXT above — NEVER invent class names. List them in the LOCATOR_UPDATES section:\n" +
      missingLocators.map(m => `- ${m.key} (used in ${path.basename(m.file)})`).join('\n') + '\n';
  }

  return (
    // ── PER-RUN NONCE ────────────────────────────────────────────────────────────────
    // This nonce changes on every invocation of npm start.
    // It is injected as the very first token in the prompt so that the Gemini API
    // server-side response cache (which caches by prompt hash) is always invalidated.
    // Without this, temperature=0 causes Gemini to return the same cached response
    // even when the spec file content has changed.
    `RUN_ID: ${runNonce} | TIMESTAMP: ${new Date().toISOString()}\n` +
    `INSTRUCTION: Analyze the current project state as of this run only. ` +
    `Do not reuse any previous analysis result. The run ID above changes on every invocation.\n\n` +
    // ───────────────────────────────────────────────────────────────────
    "You are a senior QA engineer syncing Playwright test scripts with a requirements document.\n\n" +

    // ─────────────────────────────────────────────────────────────────
    // SECTION A: CONSISTENCY & ANTI-HALLUCINATION
    // ─────────────────────────────────────────────────────────────────
    "════════════════════════════════════════════════════════════════\n" +
    "SECTION A — STATELESS ANALYSIS RULES (CRITICAL)\n" +
    "════════════════════════════════════════════════════════════════\n" +
    "EVERY RUN IS A COMPLETELY FRESH ANALYSIS. There is NO state between runs.\n" +
    "\n" +
    "MANDATORY: You MUST read and analyze the EXACT CURRENT CONTENT of every file provided\n" +
    "in this prompt. The source of truth is ONLY:\n" +
    "  1. The REQUIREMENTS DOCUMENT text in this prompt\n" +
    "  2. The EXISTING TEST CODE text in this prompt\n" +
    "  3. The ADDITIONAL CONTEXT (locators, config) text in this prompt\n" +
    "\n" +
    "FORBIDDEN — The following are explicitly banned in every run:\n" +
    "  ✗ Reusing results, mappings, or classifications from any previous run\n" +
    "  ✗ Assuming a requirement is covered because it was covered in a previous run\n" +
    "  ✗ Treating a previously approved suggestion as permanently applied\n" +
    "  ✗ Reporting IN_SYNC for a requirement without finding the specific assertion in the CURRENT test code\n" +
    "  ✗ Using test titles or file names as evidence of coverage — only executable code counts\n" +
    "  ✗ Inferring that an assertion exists because a test exists for the same feature\n" +
    "\n" +
    "IF AN ASSERTION WAS REMOVED: If a Playwright assertion, action, or locator was previously\n" +
    "present but has since been removed from the test file, you MUST detect it as missing and\n" +
    "classify the requirement as MODIFY — exactly as if the test had never been written.\n" +
    "The approval of a suggestion in a previous run does NOT mean the requirement is permanently covered.\n" +
    "Coverage is determined solely by what is in the CURRENT test code in this prompt.\n" +
    "\n" +
    "ANTI-HALLUCINATION: Never invent suggestions. Never restore deleted requirements.\n" +
    "Never generate code for requirements not in the document.\n\n" +

    // ─────────────────────────────────────────────────────────────────
    // SECTION B: DUPLICATE PREVENTION
    // ─────────────────────────────────────────────────────────────────
    "════════════════════════════════════════════════════════════════\n" +
    "SECTION B — DUPLICATE REPORT PREVENTION\n" +
    "════════════════════════════════════════════════════════════════\n" +
    "- Each Requirement ID (FR-XX / TS-XX / TC-XX) must appear ONLY ONCE in your final response.\n" +
    "- Never report the same requirement more than once.\n" +
    "- Never print the same reason or code diff multiple times.\n" +
    "- Show exactly one Requirement ID, one Action, one Reason, one Code Diff, and one Suggested Update per requirement.\n" +
    "- Merge any duplicate observations for the same requirement into a single clear statement.\n\n" +

    // ─────────────────────────────────────────────────────────────────
    // SECTION C: PROVIDED CONTEXT (project data injected at runtime)
    // A live snapshot fingerprint is injected first so that the model
    // always reads the current file state and cannot reuse a cached
    // response from a previous run in which the spec content differed.
    // ─────────────────────────────────────────────────────────────────
    "════════════════════════════════════════════════════════════════\n" +
    "SECTION C — PROVIDED PROJECT CONTEXT\n" +
    "════════════════════════════════════════════════════════════════\n" +
    `CURRENT_RUN_SNAPSHOT (read this — it changes every time a spec file is modified):\n${(() => {
      const specFiles2 = Array.from(new Set(tests.map(t => t.filePath)));
      const lines: string[] = [];
      for (const sf of specFiles2) {
        try {
          const raw = fs.readFileSync(sf, 'utf-8');
          const lineCount = raw.split('\n').length;
          // djb2 hash of file content
          let h = 5381;
          for (let i = 0; i < raw.length; i++) { h = ((h << 5) + h) + raw.charCodeAt(i); h = h & h; }
          lines.push(`  ${path.basename(sf)}: ${lineCount} lines, hash=${Math.abs(h).toString(16)}`);
        } catch (_) { lines.push(`  ${path.basename(sf)}: unreadable`); }
      }
      if (lines.length === 0) lines.push('  (no spec files found)');
      return lines.join('\n');
    })()}\n\n` +
    `APPLICATION URL: ${appUrl}\n\n` +
    `CONFIG FILE CONTENT (use only properties/variables defined here):\n${configContent}\n\n` +
    `REQUIREMENTS DOCUMENT:\n${requirementsText}\n\n` +
    `EXISTING TEST NAMES:\n${testsSummary}\n\n` +
    testReqMappingSection +
    `EXISTING SPEC FILES IN THIS PROJECT: ${existingSpecFileNames}\n\n` +
    `EXISTING TEST CODE (analyze ONLY what is literally written here — this is the current state of the codebase):\n${specCode}\n\n` +
    `ADDITIONAL CONTEXT FROM CODEBASE (locators, helpers, config):\n${ragText}\n\n` +
    (allLocatorKeys ? `ALL EXISTING LOCATOR KEYS (reference only — NEVER use keys or class names not found here):\n${allLocatorKeys}\n\n` : '') +
    projectFilesContext +
    missingLocatorsSection +
    mandatoryModifySection +

    // ─────────────────────────────────────────────────────────────────
    // SECTION D: REQUIREMENT ANALYSIS RULES
    // ─────────────────────────────────────────────────────────────────
    "════════════════════════════════════════════════════════════════\n" +
    "SECTION D — CRITICAL REQUIREMENT DOCUMENT ANALYSIS RULES\n" +
    "════════════════════════════════════════════════════════════════\n" +
    "D1. Stage 1 – Requirement Mapping:\n" +
    "    - Map every individual requirement to its closest matching test (use the TEST→REQUIREMENT MAPPING table if available).\n" +
    "    - This mapping is a CANDIDATE link only. It does NOT mean the requirement is covered.\n" +
    "    - Every requirement is an independent functional requirement and must be analyzed on its own.\n" +
    "    - If no test exists for this specific requirement, classify as ADD.\n\n" +
    "D2. Stage 2 – Requirement Atomicity Analysis (MANDATORY — perform before any executable check):\n" +
    "    - Read the full requirement text and decompose it into individual atomic checks.\n" +
    "    - An atomic check is any single, independently verifiable statement, including:\n" +
    "      * A specific UI element that must be visible, enabled, or in a given state\n" +
    "      * A specific user action (click, fill, select, check, hover, drag)\n" +
    "      * A specific expected result (URL, page title, text content, element count, error message)\n" +
    "      * A specific validation (field value, element state, visibility, selection, badge count)\n" +
    "      * A specific interaction (button triggers modal, toggle changes state, form submits)\n" +
    "    - Number each atomic check: [A1], [A2], [A3], ... for this requirement.\n" +
    "    - Each atomic check is an independent verification point. Treat it separately from all others.\n" +
    "    - Do NOT group multiple atomic checks under a single verification unless one Playwright line\n" +
    "      explicitly validates all of them simultaneously.\n" +
    "    - Coverage is complete ONLY if every [A1], [A2], ... [AN] has its own Playwright action or assertion.\n" +
    "    - If any atomic check has no corresponding Playwright line, report it by its label (e.g. '[A3] missing')\n" +
    "      and classify as MODIFY.\n" +
    "    - FORBIDDEN: Using one assertion to satisfy multiple independent atomic checks unless it\n" +
    "      explicitly and demonstrably validates all of them.\n\n" +
    "D3. Stage 3 – Difference Detection (Mandatory, line-by-line):\n" +
    "    - Using the atomic checks from Stage 2, scan the matched test code line-by-line.\n" +
    "    - For each atomic check [A1]...[AN], find the specific Playwright line that covers it.\n" +
    "    - Report a difference for every atomic check that has no corresponding Playwright line.\n" +
    "    - A difference MUST be reported if:\n" +
    "      1. Any atomic check from the requirement is missing or not implemented in the test.\n" +
    "      2. A requirement line was explicitly removed from the RD but is still executed in the test.\n" +
    "    - FORBIDDEN: Reporting 'No differences detected' when:\n" +
    "      * The test has no explicit assertion for the expected result stated in the requirement.\n" +
    "      * The test covers a different variant or edge-case of the same feature but not this specific requirement.\n" +
    "      * The test file covers the same feature but does not contain the specific action/assertion for this requirement.\n" +
    "    - Do NOT report the following as differences (setup/prerequisites — not business requirements):\n" +
    "      * Opening the website / navigating to the base URL\n" +
    "      * Searching for a product\n" +
    "      * Navigating to a page (PDP, Cart, Wishlist, Category)\n" +
    "      * Selecting a product to reach the required page\n" +
    "      * Visual setup, dismissing popups/safeguards, or handling hydration delays\n" +
    "      * Minor non-functional wording variations or casing (e.g., 'Gift card' vs 'Gift Voucher' for the same element)\n" +
    "    - Never ignore real functional differences or infer/assume missing requirements.\n\n" +
    "D4. Stage 4 – Impact Analysis:\n" +
    "    - Analyze whether each detected difference changes the executable Playwright behavior.\n" +
    "    - Clearly state: does the existing test behavior satisfy this requirement or not?\n" +
    "    - If any atomic check [Ax] is absent from the test, the behavior does NOT satisfy the requirement.\n\n" +
    "D5. Stage 5 – Classification:\n" +
    "    - Use only these classification rules:\n" +
    "      * IN_SYNC: EVERY atomic check [A1]…[AN] has a corresponding explicit Playwright line in the test. Minor wording variation, prerequisite steps, or document typos are IN_SYNC.\n" +
    "      * REVIEW: Differences were detected (e.g. extra test steps from previously deleted requirement lines, or wording changes pointing to different elements/flows), but the executable Playwright behavior still satisfies every atomic check. Report every difference. State no code changes are required.\n" +
    "      * MODIFY: (a) One or more atomic checks [Ax] have no corresponding Playwright assertion/action, OR (b) a test exists for the feature area but does NOT contain Playwright logic covering every atomic check of this individual requirement. MODIFY is correct whenever any atomic check is uncovered — even if the overall scenario is related.\n" +
    "      * ADD: This specific requirement has no matching test block at all.\n" +
    "      * DELETED: Test exists but the requirement no longer exists in the document.\n\n" +
    "D6. Stage 6 – Code Generation (MINIMAL PATCH ONLY):\n" +
    "    ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n" +
    "    MANDATORY PRE-GENERATION CHECKLIST (run in order before writing any code):\n" +
    "    ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n" +
    "    STEP 0 — LOCATOR EXISTENCE CHECK (always first):\n" +
    "      - Look up every locator the patch will reference in the ALL EXISTING LOCATOR KEYS list.\n" +
    "      - If the locator EXISTS → use the existing key directly. Do NOT create a duplicate.\n" +
    "      - If the locator does NOT EXIST → emit a SEPARATE LOCATOR_UPDATES suggestion before\n" +
    "        the test patch so the locator is added first. Never use an undefined locator in test code.\n" +
    "    STEP 1 — PATCH SCOPE CHECK:\n" +
    "      - Identify only the SPECIFIC lines of the existing test body that need to change.\n" +
    "      - Do NOT regenerate the entire test function, describe block, imports, or helpers.\n" +
    "      - If only one assertion is missing, output only that one assertion.\n" +
    "    STEP 2 — ASSERTION SELECTION:\n" +
    "      - Choose the most precise official Playwright assertion for each atomic check:\n" +
    "          toBeVisible() / toHaveText() / toHaveURL() / toBeEnabled() / toHaveValue()\n" +
    "          toBeChecked() / toHaveCount() / toHaveAttribute() / toContainText()\n" +
    "      - Do NOT invent non-existent Playwright APIs.\n" +
    "      - Ensure every line compiles without TypeScript errors.\n" +
    "    STEP 3 — DUPLICATION CHECK:\n" +
    "      - Confirm the generated lines are NOT already present in the existing test code.\n" +
    "      - Do NOT duplicate imports, helper functions, describe blocks, variables, or test cases.\n" +
    "    STEP 4 — STYLE CHECK:\n" +
    "      - Match the indentation, spacing, quote style, and naming conventions of the existing file.\n" +
    "    STEP 5 — COMPILE VALIDATION:\n" +
    "      - Before outputting, mentally verify the TypeScript is syntactically correct.\n" +
    "      - Check that all variables referenced in the patch are already declared or declared in the patch.\n" +
    "      - Check that no duplicate variable declarations (let, const) are introduced.\n" +
    "    ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n" +
    "    OUTPUT RULES:\n" +
    "      - Generate code only for MODIFY and ADD.\n" +
    "      - For MODIFY: output ONLY the minimal missing lines — the exact Playwright assertion/action for\n" +
    "        each uncovered atomic check [Ax]. Do NOT include unchanged surrounding code.\n" +
    "      - For ADD: output a complete new test block. All helpers must already exist in the file.\n" +
    "      - Never generate code for REVIEW or IN_SYNC.\n" +
    "    ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n" +
    "    UNIFIED DIFF FORMAT (mandatory for all MODIFY patches):\n" +
    "      - Show the change as a unified diff block prefixed with PATCH_DIFF: before the code.\n" +
    "      - Use the standard unified diff format:\n" +
    "          @@ -<old_start>,<old_count> +<new_start>,<new_count> @@\n" +
    "           (context lines with a leading space)\n" +
    "          -<removed line>\n" +
    "          +<added line>\n" +
    "      - Include 2–3 lines of unchanged context above and below each change block.\n" +
    "      - Then include WHY_NEEDED: <one sentence explaining which atomic check this satisfies>.\n" +
    "      - The full content (compilable patch) goes under PROPOSED_CODE as usual.\n\n" +
    "D7. Critical Guidelines:\n" +
    "    - The Requirement Document is the only source of truth.\n" +
    "    - Never invent, restore, or assume missing requirements.\n" +
    "    - Never justify differences by saying they are implied, necessary, or prerequisites.\n" +
    "    - Always compare first, then reason.\n" +
    "    - Every detected difference must appear in the report before the classification is decided.\n" +
    "    - The final report must clearly separate:\n" +
    "      1. Requirement\n" +
    "      2. Atomic Checks [A1]...[AN]\n" +
    "      3. Current Test Implementation\n" +
    "      4. Differences Detected (per atomic check)\n" +
    "      5. Impact Analysis\n" +
    "      6. Classification\n" +
    "      7. Code Changes Required\n\n" +
    "D8. Stability Safeguards:\n" +
    "    - Do NOT suggest removing or modifying stability safeguards, try-catch blocks, custom loop logic, or helper functions/calls used for dismissing transient elements, popups, or overlays (such as `dismissMembershipPopup`). These are runtime stability measures and do not represent requirement mismatches.\n\n" +
    "D9. Accuracy Rules:\n" +
    "    - Never rely only on semantic similarity.\n" +
    "    - Never assume two requirements are equivalent because they look similar or belong to the same feature.\n" +
    "    - Every suggestion must be traceable: Requirement Change → Existing Code → Suggested Update.\n" +
    "    - If you cannot justify a code change from the REQUIREMENTS DOCUMENT, do not suggest one.\n" +
    "    - Accuracy is more important than the number of suggestions. Missing a real requirement change is an error; suggesting unnecessary code changes is also an error.\n\n" +
    "D10. Individual Executable Coverage Verification (MANDATORY for every requirement):\n" +
    "    - For each atomic check [Ax], you must find the SPECIFIC Playwright line that:\n" +
    "      * Asserts the expected result: expect(...).toBeVisible() / toHaveText() / toHaveURL() / toBeEnabled() / toHaveValue() / etc.\n" +
    "      * Performs the required action: .click() / .fill() / .selectOption() / .check() / .hover() / etc.\n" +
    "      * Validates the state described in the atomic check\n" +
    "    - If no such specific line exists in the test code, that atomic check is NOT covered.\n" +
    "    - In that case, classify as MODIFY and specify EXACTLY which atomic check [Ax] is missing and what action/assertion/locator is required.\n" +
    "    FORBIDDEN justifications for IN_SYNC:\n" +
    "      ✗ 'The test navigates to the same page' → NOT executable coverage\n" +
    "      ✗ 'The test file covers this feature' → NOT executable coverage\n" +
    "      ✗ 'The requirement is implied by another test step' → NOT executable coverage\n" +
    "      ✗ 'A semantically similar requirement is tested' → NOT executable coverage\n" +
    "      ✗ 'The test title or comment mentions this requirement' → NOT executable coverage\n" +
    "      ✗ 'The same feature area is tested' → NOT executable coverage\n" +
    "    REQUIRED for IN_SYNC: Every atomic check [A1]…[AN] must have a named expect() assertion or Playwright action directly validating it in the test body.\n\n" +
    "D11. Newly Added and Modified Requirement Detection:\n" +
    "    - Treat every requirement as a completely independent functional requirement.\n" +
    "    - A requirement is 'newly added' or 'modified' if any of its atomic checks has no matching executable assertion/action — even if a test file exists for the same feature area.\n" +
    "    - Similar meaning does NOT imply coverage. Each atomic check must be verified individually.\n" +
    "    - If a new requirement is related to an existing feature but any atomic check has no specific assertion, classify as:\n" +
    "      * ADD: if no test block at all covers this specific requirement\n" +
    "      * MODIFY: if a test block exists for the feature but lacks atomic check coverage\n" +
    "    - Never merge a newly added requirement with an adjacent requirement under the same feature.\n" +
    "    - Never mark a requirement as IN_SYNC because another similar requirement is covered.\n" +
    "    - Always report each requirement separately with its own atomic checks, classification, and code suggestion.\n\n" +

    // ─────────────────────────────────────────────────────────────────
    // SECTION E: EMPTY/STUB TEST WARNING (injected only when applicable)
    // ─────────────────────────────────────────────────────────────────
    (emptyTodosList
      ? "════════════════════════════════════════════════════════════════\n" +
        "SECTION E — EMPTY/TODO STUB TESTS (CRITICAL)\n" +
        "════════════════════════════════════════════════════════════════\n" +
        "The following tests are currently empty TODO stubs with no actual implementation.\n" +
        "You MUST classify them as MODIFIED (NOT IN_SYNC) and rewrite them under MODIFIED_TEST_CODE\n" +
        "with a complete, fully functional Playwright implementation:\n" +
        emptyTodosList + "\n"
      : "") +

    // ─────────────────────────────────────────────────────────────────
    // SECTION F: PLAYWRIGHT GUARD RAIL RULES
    // ─────────────────────────────────────────────────────────────────
    "════════════════════════════════════════════════════════════════\n" +
    "SECTION F — PLAYWRIGHT GUARD RAIL RULES FOR GENERATED/MODIFIED TESTS\n" +
    "════════════════════════════════════════════════════════════════\n" +
    "F1.  Auto-Waiting:\n" +
    "     - Always rely on Playwright's built-in auto-waiting.\n" +
    "     - Do NOT use page.waitForTimeout() or any hardcoded delays.\n" +
    "     - Use locator-based actions (.click(), .fill()) which automatically wait for actionability.\n\n" +
    "F2.  Locator Strictness:\n" +
    "     - Always use precise, robust locators defined in the codebase context (CSS selectors preferred).\n" +
    "     - Prefer standard CSS selectors over Playwright-specific helpers (e.g. getByRole, getByText).\n" +
    "     - Use .first() or .nth() when multiple elements match to avoid strict mode violations.\n" +
    "     - Avoid ambiguous selectors.\n\n" +
    "F3.  Actionability Checks:\n" +
    "     - Before performing actions, verify elements are visible and enabled when appropriate.\n" +
    "     - Prefer assertions like `await expect(locator).toBeVisible();` and `await expect(locator).toBeEnabled();` to block/wait naturally.\n\n" +
    "F4.  Assertion Guard Rails:\n" +
    "     - Always use Playwright's `expect(...)` assertions for validating state.\n" +
    "     - Prefer auto-retrying, web-first assertions: `await expect(locator).toBeVisible();`, `await expect(page).toHaveURL(/pattern/);`, `await expect(page).toHaveTitle(/pattern/i)`.\n" +
    "     - Do NOT use inline timeouts (e.g. `{ timeout: 15000 }`) inside expect assertions. The global timeout is set in playwright.config.ts.\n\n" +
    "F5.  Navigation Handling:\n" +
    "     - Always navigate using `await page.goto(url, { waitUntil: 'domcontentloaded' });`.\n" +
    "     - Do NOT assume navigation timing manually or add hard waits after navigation.\n\n" +
    "F6.  No Hard Waits:\n" +
    "     - `page.waitForTimeout()` is strictly forbidden in generated or modified test code.\n" +
    "     - Use retryable web-first assertions or `locator.waitFor()` if a specific element transition is needed.\n\n" +
    "F7.  Test Stability:\n" +
    "     - Avoid flaky patterns. Do not depend on timing-based logic. Use deterministic checks only.\n\n" +
    "F8.  Minimal & Safe Actions:\n" +
    "     - Do not perform unnecessary clicks or redundant steps. Only perform steps required by the requirement.\n\n" +
    "F9.  Isolation Awareness:\n" +
    "     - Each test must run independently and not assume or rely on shared state from other tests.\n\n" +
    "F10. Clean Error Handling:\n" +
    "     - For optional elements or transient popups (like dismissing membership popups), use safe try/catch handling or conditional visibility checks.\n" +
    "     - When generating a NEW test file or modifying a test, if you call local helper functions (such as `dismissMembershipPopup`), you MUST include their full implementation at the top of the generated code block (after imports) so the file is self-contained and does not throw ReferenceErrors.\n\n" +
    "F11. Specific Matchers:\n" +
    "     - To assert that a size option or interactive item is selected, check if either the element itself OR its parent element (such as an <li>) has a class matching 'active', 'selected', or 'current' (e.g. `await locator.evaluate(el => { const hasClass = (item: any) => /selected|active|current/i.test(item.className || ''); return hasClass(el) || (el.parentElement ? hasClass(el.parentElement) : false); })`). Do NOT use exact `classList.contains('selected')` as frameworks often use classes like `selectedSize`.\n" +
    "     - To verify page headings or view identifiers robustly, search for headings (h1, h2, [role='heading']) containing the keyword (e.g. `page.locator('h1, h2, [role=\"heading\"]').filter({ hasText: /Deals/i }).first()`) and check visibility, or check if the keyword is present in the page title.\n\n" +
    "F12. Test Structure Rules (MANDATORY):\n" +
    "     - NEVER place `test.setTimeout()` inside a `test(...)` body. Set it at describe level: `test.describe.configure({ timeout: 60000 })` or remove it entirely.\n" +
    "     - ALL new test files MUST wrap test cases inside a `test.describe('Description', () => { ... })` block.\n" +
    "     - Helper functions (like `dismissMembershipPopup`) MUST be defined at module scope (top level), NOT inside describe or test blocks.\n" +
    "     - Generated test imports MUST follow the exact import style of existing spec files (same import order: config → locators → playwright).\n\n" +
    "F13. Auto-Generate Missing Locators (MANDATORY — with deep pre-check):\n" +
    "     STEP 0 — DEEP DEPENDENCY PRE-CHECK (do this BEFORE anything else):\n" +
    "       Before generating any new locator, you MUST exhaustively audit every existing locator to confirm the required element is truly absent. Do the following checks in order:\n" +
    "         CHECK A — Scan ALL existing locator keys in the ALL EXISTING LOCATOR KEYS section. Search every parent group (nav, product, cart, search, wishlist, category, footer, etc.) and every child key for any locator that targets the same element or serves the same purpose — even if the key name is different.\n" +
    "         CHECK B — Scan the ADDITIONAL CONTEXT FROM CODEBASE (locators file content). Read every selector value, not just the key names. A locator may already exist with a different name (e.g. 'mainImage' vs 'productMainImage', 'thumbnailImages' vs 'galleryThumbnails'). If the selector targets the same element, treat it as ALREADY EXISTING.\n" +
    "         CHECK C — Scan the EXISTING TEST CODE. Look for any `page.locator(...)` or `theSouledStoreLocators.<group>.<key>` references related to the requirement's UI element. If the element is already located in existing tests under a different key, reuse that key.\n" +
    "         CHECK D — Check related or adjacent parent groups. A locator for a product page element might already be defined under `product`, `search`, `pdp`, or `category`. Do not generate a new one if it exists in any group.\n" +
    "       DECISION RULE: Only proceed to generate a new locator if ALL four checks confirm the element is truly absent. If any check finds an existing locator that covers the same element, REUSE it by referencing the existing key — do NOT create a duplicate.\n" +
    "       REUSE FORMAT: Use the existing key directly in the generated test code. Do NOT add it to LOCATOR_UPDATES (it already exists). If you reuse an existing key, note it as: 'Reusing existing: <parentObj>.<childKey>'.\n\n" +
    "     Only if the element is genuinely missing after all four checks, follow this generation pipeline:\n" +
    "       STEP 1 — ANALYZE THE REQUIREMENT: Read the requirement description carefully. Identify exactly what UI element is needed (e.g. 'Add to Cart button on the product page', 'wishlist icon in the nav bar').\n" +
    "       STEP 2 — INSPECT EXISTING LOCATOR STYLE: Look at the existing locators in the codebase context. Understand the naming convention (e.g. camelCase keys, parentObj.childKey structure) and selector style (CSS vs XPath, attribute vs class-based).\n" +
    "       STEP 3 — IDENTIFY THE PARENT OBJECT: Determine which parent group the new locator belongs to (e.g. `nav`, `product`, `cart`, `wishlist`) by matching the requirement's feature area to the existing locator groups.\n" +
    "       STEP 4 — GENERATE A ROBUST SELECTOR: Build the best possible CSS selector using this priority order:\n" +
    "         Priority 1: Stable HTML attributes — `[data-testid='...']`, `[aria-label='...']`, `[name='...']`, `[id='...']`, `[href='...']`, `[alt='...']`, `[title='...']`, `[role='...']`, `[placeholder='...']`\n" +
    "         Priority 2: Semantic HTML elements — `button`, `a`, `input`, `select`, `form`, `nav`, `header`\n" +
    "         Priority 3: Stable, non-dynamic CSS class names visible in the codebase context\n" +
    "         Priority 4: Structural CSS combinators — e.g. `.product-card button`, `.wishlist-section .remove-btn`\n" +
    "         NEVER USE: dynamically hashed classes, autogenerated IDs, positional XPath like `//div[3]`, or any attribute value not confirmed to exist\n" +
    "       STEP 5 — VALIDATE UNIQUENESS: The generated selector must uniquely identify exactly one element type on the target page. If it may match multiple elements, add a qualifier (e.g. `.nav-bar a[href=\"/wishlist\"]`, not just `a`).\n" +
    "       STEP 6 — NAME THE KEY: Name the locator key using camelCase, following the project's naming convention visible in the existing locators file. Example: `addToWishlistBtn`, `galleryThumbnails`, `removeFromWishlist`.\n" +
    "       STEP 7 — OUTPUT IT: Add the new locator to the LOCATOR_UPDATES section as `<parentObj>.<childKey>: <selector>`. Then use `theSouledStoreLocators.<parentObj>.<childKey>` (or the project's locator variable name) in the generated test code.\n" +
    "     - If NO reliable selector can be inferred from the requirement and codebase context, mark it as LOW_CONFIDENCE and explain why: `<parentObj>.<childKey>: LOW_CONFIDENCE — <reason>`.\n" +
    "     - FORBIDDEN: Placeholder selectors, TODO values, empty strings, or any selector that is made up and not inferable from the requirement or codebase.\n" +
    "     - FORBIDDEN: Creating a duplicate locator when an equivalent one already exists under a different key name.\n\n" +
    "F14. Playwright API Strictness Rules:\n" +
    "     - Before suggesting any code, verify it is valid Playwright TypeScript that will compile without errors.\n" +
    "     - Use only official Playwright APIs. Do not use APIs that do not exist.\n" +
    "     - If an assertion or method is uncertain, fall back to documented Playwright API.\n" +
    "     - NEVER use `expect(locator).toHaveCount({ gte: X })` — Playwright's `toHaveCount()` accepts only a number. Instead use `expect(await locator.count()).toBeGreaterThanOrEqual(X)` or `expect(locator.nth(X-1)).toBeVisible()`.\n\n" +

    "F15. No Markdown Inside Executable Code (MANDATORY):\n" +
    "     - NEVER wrap generated TypeScript inside Markdown code fences (```typescript, ```ts, ```, etc.).\n" +
    "     - The PROPOSED_CODE field must contain raw TypeScript only — no Markdown syntax of any kind.\n" +
    "     - Backtick-fenced code blocks written into a .ts file produce a syntax error. Do not use them.\n\n" +

    "F16. No Variable Redeclarations (MANDATORY):\n" +
    "     - Before declaring any variable (const, let), scan the EXISTING TEST CODE block currently in scope.\n" +
    "     - If a variable with the same name is already declared in the same test body, DO NOT redeclare it.\n" +
    "     - REUSE the existing variable directly. If the variable holds the wrong value, use a new name.\n" +
    "     - FORBIDDEN: `const productTitle = ...` when `productTitle` is already declared in the same test.\n" +
    "     - FORBIDDEN: `const mainImage = ...`, `const searchBox = ...`, `const firstProduct = ...` when\n" +
    "       these are already declared earlier in the same test body.\n\n" +

    "F17. LOW_CONFIDENCE Locators — Never Use in Test Code (MANDATORY):\n" +
    "     - If no reliable selector can be determined, mark the locator in LOCATOR_UPDATES as LOW_CONFIDENCE.\n" +
    "     - In the PROPOSED_CODE, DO NOT write any assertion or action that uses a LOW_CONFIDENCE locator.\n" +
    "     - Instead, leave a TODO comment: `// TODO: add selector to Locators.ts for <elementName> and enable this assertion`.\n" +
    "     - A LOW_CONFIDENCE value written as a Playwright selector causes a runtime error. Do not generate it.\n\n" +

    "F18. No Inference of Unsupported UI Behavior (MANDATORY):\n" +
    "     - If a requirement describes a UI feature (e.g. zoom preview, animation, drag-and-drop, tooltip) that:\n" +
    "         (a) has no matching locator in the locator file, AND\n" +
    "         (b) cannot be verified from the EXISTING TEST CODE or CODEBASE CONTEXT,\n" +
    "       then DO NOT generate a test assertion for it.\n" +
    "     - Instead, in the REASON field, explain: 'This feature cannot be verified from the available codebase context.\n" +
    "       Manual implementation is required once the selector is known.'\n" +
    "     - Classify as REVIEW (not MODIFY) if the only missing coverage is for an unverifiable UI feature.\n" +
    "     - FORBIDDEN: Using `// Assuming a zoom preview...` or similar speculative comments to justify invented assertions.\n\n" +

    // ─────────────────────────────────────────────────────────────────
    // SECTION G: LOCATOR & CONFIGURATION CHANGE HANDLING
    // ─────────────────────────────────────────────────────────────────
    "════════════════════════════════════════════════════════════════\n" +
    "SECTION G — LOCATOR & CONFIGURATION CHANGE HANDLING\n" +
    "════════════════════════════════════════════════════════════════\n" +
    "G1. Automatic Locator Generation (MANDATORY — deep pre-check required first):\n" +
    "    PRE-CHECK (MANDATORY before writing any test code or generating any locator):\n" +
    "    Before generating or suggesting any new locator, you MUST perform a complete dependency audit:\n" +
    "      CHECK A — Read ALL keys in ALL EXISTING LOCATOR KEYS. Search every parent group and every child key for any locator that targets the same element or serves the same purpose, even under a different name.\n" +
    "      CHECK B — Read every selector VALUE in the ADDITIONAL CONTEXT FROM CODEBASE (locators file). A locator may already exist with a semantically equivalent selector under a different key name (e.g. 'product.mainImage' may already target the same element as what the requirement calls 'main product image'). If the element is already targeted, REUSE the existing key.\n" +
    "      CHECK C — Read every locator reference in the EXISTING TEST CODE. If an existing test already uses `theSouledStoreLocators.<group>.<key>` to access the same element the new requirement needs, reuse that exact reference.\n" +
    "      CHECK D — Check adjacent parent groups. The needed locator may be defined under a parent group you did not check first (e.g. a product page image locator might be under `product`, `pdp`, or `search`).\n" +
    "    DECISION RULE: Only generate a new locator if ALL four checks confirm the element is truly absent from the entire locator file. Do NOT add a new locator key if an equivalent one already exists — that creates unmaintainable duplicates.\n" +
    "    REUSE RULE: If an existing locator covers the needed element, reference it directly in the generated test code. Do NOT include it in LOCATOR_UPDATES. Note in your description: 'Reusing existing locator: <parentObj>.<childKey>'.\n\n" +
    "    If a required locator is genuinely MISSING after all checks, generate it automatically following these steps:\n" +
    "      STEP 1 — Read the requirement to identify the exact UI element (e.g. 'wishlist heart icon on product card').\n" +
    "      STEP 2 — Inspect the existing locator file (ADDITIONAL CONTEXT FROM CODEBASE) to learn the naming convention and selector style used in this project.\n" +
    "      STEP 3 — Determine the correct parent group (e.g. `nav`, `product`, `cart`, `wishlist`, `search`) by matching the element's feature area to existing parent objects.\n" +
    "      STEP 4 — Generate the most robust, unique CSS selector possible using this priority:\n" +
    "               #1 Stable HTML attributes: [data-testid], [aria-label], [name], [id], [href], [alt], [title], [role], [placeholder]\n" +
    "               #2 Semantic HTML elements: button, a, input, select, nav, header, form\n" +
    "               #3 Non-dynamic, stable CSS class names confirmed to exist in the codebase context\n" +
    "               #4 Structural CSS combinators: e.g. `.product-card .wishlist-btn`, `.nav-bar a[href='/wishlist']`\n" +
    "               NEVER USE: hashed/dynamic classes, autogenerated IDs, positional XPath (//div[3]), or any value not inferable from the project\n" +
    "      STEP 5 — Ensure the selector is unique on its target page. Add qualifiers if needed.\n" +
    "      STEP 6 — Name the key in camelCase following the project's existing naming convention.\n" +
    "      STEP 7 — Output the locator in LOCATOR_UPDATES as `<parentObj>.<childKey>: <selector>` and use it in the generated test code as `theSouledStoreLocators.<parentObj>.<childKey>` (or the project's locator variable name).\n" +
    "    - If NO reliable selector can be inferred at all, output: `<parentObj>.<childKey>: LOW_CONFIDENCE — <brief reason>` and still use it in the test code so the test is complete.\n" +
    "    - FORBIDDEN: placeholder selectors, TODO values, empty strings, or made-up selectors not inferable from the project.\n" +
    "    - FORBIDDEN: adding a new locator key when an equivalent one already exists anywhere in the locator file.\n\n" +
    "G2. Locator File Placement:\n" +
    "    - Automatically identify the correct locator file in the project (see ADDITIONAL CONTEXT FROM CODEBASE).\n" +
    "    - Add new locators to the same parent object group that logically owns them (e.g. a 'wishlist heart icon on product card' belongs under the `product` group, a 'My Wishlist nav link' belongs under `nav`).\n" +
    "    - Follow the exact TypeScript object literal format used in the existing locator file.\n" +
    "    - All test files that need the new locator must reference it via the locator variable — never hardcode selectors inline in test code.\n\n" +
    "G3. Configuration & Environment Variable Changes:\n" +
    "    - If a requirement change requires a new config property, list it under CONFIG_UPDATES.\n" +
    "    - If a new environment variable is needed, list it under ENV_UPDATES.\n\n" +
    "G4. Requirement Traceability for All Project-Level Changes (MANDATORY):\n" +
    "    - Every project-level change you suggest — including locator additions, locator updates, config changes, environment variable changes, helper function additions, shared utility changes, or constant definitions — MUST be tagged with the exact Requirement ID that directly triggered it.\n" +
    "    - Format every entry in LOCATOR_UPDATES, CONFIG_UPDATES, and ENV_UPDATES as follows:\n" +
    "        [FR-XX] <parentObj>.<childKey>: <value>\n" +
    "      where [FR-XX] is the Requirement ID that directly caused this change to be needed.\n" +
    "    - NEVER associate a project-level update with an unrelated requirement.\n" +
    "    - NEVER attach all locator/config/env updates to the first requirement analyzed simply because it happens to be processed first.\n" +
    "    - If a single locator or config update is needed by multiple requirements, list it once and tag it with ALL relevant Requirement IDs, e.g. [FR-05, FR-12].\n" +
    "    - If you cannot trace a project-level change back to a specific requirement, do NOT suggest it.\n\n" +

    // ─────────────────────────────────────────────────────────────────
    // SECTION H: REQUIRED RESPONSE FORMAT
    // ─────────────────────────────────────────────────────────────────
    "════════════════════════════════════════════════════════════════\n" +
    "SECTION H — REQUIRED RESPONSE FORMAT\n" +
    "════════════════════════════════════════════════════════════════\n" +
    "For EVERY requirement in the document, output one block in the exact format below.\n" +
    "Do NOT skip any requirement. Do NOT merge multiple requirements into one block.\n" +
    "Every field is MANDATORY — write 'None' or 'No differences detected.' if empty.\n\n" +
    "--- <Requirement ID> ---\n" +
    "REQUIREMENT:\n" +
    "<exact text of the requirement from the Requirement Document, verbatim>\n\n" +
    "IMPLEMENTATION:\n" +
    "<what the existing Playwright test currently does — summarize the test title, file, key actions, and assertions>\n" +
    "<Write 'No test exists.' if there is no matching test.>\n\n" +
    "DIFFERENCES:\n" +
    "<List every detected difference as a bullet point, one per line. Include word changes, wording changes,>\n" +
    "<added/removed steps, changed expected results, changed validations, changed assertions, comments, etc.>\n" +
    "<Write 'No differences detected.' if the requirement and test match exactly.>\n\n" +
    "IMPACT ANALYSIS:\n" +
    "<Analyze whether the detected differences change the executable Playwright behavior.>\n" +
    "<State explicitly: does the existing test behavior satisfy this requirement or not?>\n\n" +
    "CLASSIFICATION: <one of: IN_SYNC | REVIEW | MODIFY | ADD | DELETED>\n" +
    "CODE_CHANGES_REQUIRED: <Yes | No>\n" +
    "REASON:\n" +
    "<Concise explanation of the classification decision.>\n\n" +
    "[Include the following only if CLASSIFICATION is MODIFY or ADD:]\n" +
    "TARGET_FILE: <e.g. cart.spec.ts>\n\n" +
    "LOCATOR_UPDATES:\n" +
    "[FR-XX] <parentObj>.<childKey>: <CSS or XPath selector>\n" +
    "(Write 'None' if no locator changes are needed.)\n\n" +
    "CONFIG_UPDATES:\n" +
    "[FR-XX] <Config Key>: <value>\n" +
    "(Write 'None' if no config changes are needed.)\n\n" +
    "ENV_UPDATES:\n" +
    "[FR-XX] <Env Key>: <value>\n" +
    "(Write 'None' if no env changes are needed.)\n\n" +
    "PROPOSED_CODE:\n" +
    "<MINIMAL PATCH only — for MODIFY: output ONLY the new/changed lines that are missing from the test body.\n" +
    "Do NOT paste the full test function, describe block, imports, or unchanged lines.\n" +
    "For ADD: output a complete new test block (test case only, no duplicate helpers/imports).\n" +
    "Write 'None' if no code changes are needed.>\n" +
    "\n" +
    "[If CLASSIFICATION is MODIFY, also include:]\n" +
    "PATCH_DIFF:\n" +
    "<unified diff showing only the changed lines with 2-3 lines of context; format:\n" +
    "  @@ -N,M +N,M @@\n" +
    "   (context)\n" +
    "  -removed_line\n" +
    "  +added_line>\n" +
    "WHY_NEEDED: <one sentence: which atomic check [Ax] this satisfies and why the current code fails it.>\n"
  );
}

/**
 * Helper to parse a requirement line containing an ID and an optional explanation/reason.
 */
function parseRequirementLine(line: string): { id: string; text: string; filePath?: string } | null {
  const match = line.match(/^[-*\s]*\b(R\d+|FR-\d+|TS-\d+|TC\-[A-Z0-9\-]+)\b(?:\s*\(([^)]+)\))?\s*[:\-]\s*(.+)$/i);
  if (match) {
    return {
      id: match[1].toUpperCase(),
      filePath: match[2] ? match[2].trim() : undefined,
      text: match[3].trim()
    };
  }
  const idOnlyMatch = line.match(/^[-*\s]*\b(R\d+|FR-\d+|TS-\d+|TC\-[A-Z0-9\-]+)\b(?:\s*\(([^)]+)\))?\s*$/i);
  if (idOnlyMatch) {
    return {
      id: idOnlyMatch[1].toUpperCase(),
      filePath: idOnlyMatch[2] ? idOnlyMatch[2].trim() : undefined,
      text: ''
    };
  }
  return null;
}

/**
 * Sanitizes unescaped quotes in test('title', ...) lines inside generated test code blocks.
 */
function escapeTestTitlesInCode(code: string): string {
  const regex = /\b(test(?:\.(?:only|skip|fixme|fail))?\s*\(\s*)(['"`])([\s\S]*?)\2(\s*,\s*(?:async\s*)?\((?:[\s\S]*?)\)\s*=>\s*\{)/g;
  return code.replace(regex, (match, p1, p2, p3, p4) => {
    const escapedTitle = p3.replace(new RegExp(`(?<!\\\\)${p2}`, 'g'), `\\${p2}`);
    return `${p1}${p2}${escapedTitle}${p2}${p4}`;
  });
}

/**
 * Parses a key-value section within a requirement block (LOCATOR_UPDATES, CONFIG_UPDATES, ENV_UPDATES).
 */
function parseBlockKeyValues(secText: string): { key: string; value: string; requirementId?: string }[] {
  const results: { key: string; value: string; requirementId?: string }[] = [];
  if (!secText || secText.trim().toLowerCase() === 'none') return results;
  const lines = secText.split('\n');
  for (const l of lines) {
    const trimmed = l.trim();
    if (!trimmed || trimmed.toLowerCase() === 'none' || trimmed.startsWith('<') || trimmed.startsWith('(')) continue;
    let requirementId: string | undefined;
    let rest = trimmed;
    const tagMatch = trimmed.match(/^\[([A-Z0-9,\s\-]+)\]\s*/i);
    if (tagMatch) {
      const firstId = tagMatch[1].split(',')[0].trim();
      const normId = firstId.match(/\b(R\d+|FR-\d+|TS-\d+|TC-[A-Z0-9\-]+)\b/i);
      requirementId = normId ? normId[1].toUpperCase() : undefined;
      rest = trimmed.substring(tagMatch[0].length);
    }
    const colonIdx = rest.indexOf(':');
    if (colonIdx !== -1) {
      const key = rest.substring(0, colonIdx).trim().replace(/\s*\(.*?\)/, '').trim();
      const value = rest.substring(colonIdx + 1).trim();
      if (key) results.push({ key, value, requirementId });
    }
  }
  return results;
}

/**
 * Extracts the value of a named field from a block of text.
 * Reads from the field label until the next known field label or end of text.
 */
function extractBlockField(blockText: string, fieldName: string, nextFields: string[]): string {
  const fieldPattern = new RegExp(`(?:^|\\n)${fieldName}:\\s*`, 'i');
  const match = fieldPattern.exec(blockText);
  if (!match) return '';
  const start = match.index + match[0].length;
  let end = blockText.length;
  for (const next of nextFields) {
    const nextPattern = new RegExp(`(?:^|\\n)${next}:`, 'i');
    const nextMatch = nextPattern.exec(blockText.substring(start));
    if (nextMatch) {
      const candidate = start + nextMatch.index;
      if (candidate < end) end = candidate;
    }
  }
  return blockText.substring(start, end).trim();
}

/**
 * Text parser to convert the per-requirement structured block format into Suggestion[] array.
 * Handles blocks of the form:
 *   --- FR-XX ---
 *   REQUIREMENT: ...
 *   IMPLEMENTATION: ...
 *   DIFFERENCES: ...
 *   IMPACT ANALYSIS: ...
 *   CLASSIFICATION: IN_SYNC | REVIEW | MODIFY | ADD | DELETED
 *   CODE_CHANGES_REQUIRED: Yes | No
 *   REASON: ...
 *   TARGET_FILE: ...
 *   LOCATOR_UPDATES: ...
 *   CONFIG_UPDATES: ...
 *   ENV_UPDATES: ...
 *   PROPOSED_CODE: ...
 */
function parseAndHydrateSuggestions(
  text: string,
  requirements: Requirement[],
  tests: ParsedTest[]
): Suggestion[] {
  const suggestions: Suggestion[] = [];
  const existingFiles = Array.from(new Set(tests.map(t => t.filePath)));

  const getReqTitle = (reqId: string): string => {
    const found = requirements.find(r => r.id.toUpperCase() === reqId.toUpperCase());
    return found ? found.title : `Requirement ${reqId}`;
  };

  // ── Parse per-requirement structured blocks: --- <any header> --- ────────
  // Match ANY --- text --- delimiter so the parser works regardless of whether
  // Gemini uses "--- FR-1 ---", "--- I. Homepage Brand Identity ---", or any other format.
  const blockSplitter = /(?:^|\n)---\s*([^\n\-][^\n]*?)\s*---/gi;
  const blockMatches: { id: string; start: number }[] = [];
  let bm: RegExpExecArray | null;
  while ((bm = blockSplitter.exec(text)) !== null) {
    const headerText = bm[1].trim();

    // 1. Try to extract an explicit requirement ID from the header text (FR-1, FR-01, R1, TS-1, TC-XX)
    const idMatch = headerText.match(/\b((?:FR|R|TS|TC)-?\d+[A-Z0-9\-]*)\b/i);
    if (idMatch) {
      blockMatches.push({ id: idMatch[1].toUpperCase(), start: bm.index + bm[0].length });
      continue;
    }

    // 2. Strip leading roman numerals or numbers (e.g. "I. ", "II. ", "1. ", "1) ") from header
    const strippedTitle = headerText
      .replace(/^[IVXLCDMivxlcdm]{1,10}\.\s+/, '')
      .replace(/^\d+[.)]\s+/, '')
      .trim()
      .toLowerCase();

    // 3. Match by title against the known requirements list
    const matchedReq = requirements.find(r => {
      const rTitle = r.title.toLowerCase();
      return rTitle === strippedTitle
        || strippedTitle.includes(rTitle)
        || rTitle.includes(strippedTitle);
    });
    if (matchedReq) {
      blockMatches.push({ id: matchedReq.id, start: bm.index + bm[0].length });
      continue;
    }

    // 4. Try matching header against requirement title using word overlap (fuzzy fallback)
    const headerWords = strippedTitle.split(/\s+/).filter(w => w.length >= 4);
    if (headerWords.length > 0) {
      let bestReq: Requirement | undefined;
      let bestScore = 0;
      for (const req of requirements) {
        const reqWords = req.title.toLowerCase().split(/\s+/);
        const score = headerWords.filter(hw => reqWords.some(rw => rw.includes(hw) || hw.includes(rw))).length;
        if (score > bestScore) { bestScore = score; bestReq = req; }
      }
      if (bestReq && bestScore >= 2) {
        blockMatches.push({ id: bestReq.id, start: bm.index + bm[0].length });
      }
    }
  }


  if (blockMatches.length > 0) {
    // New structured block format
    for (let bi = 0; bi < blockMatches.length; bi++) {
      const blockId = blockMatches[bi].id;
      const blockStart = blockMatches[bi].start;
      const blockEnd = bi + 1 < blockMatches.length ? blockMatches[bi + 1].start - blockMatches[bi + 1].id.length - 10 : text.length;
      const blockText = text.substring(blockStart, blockEnd);

      const allFields = ['REQUIREMENT', 'IMPLEMENTATION', 'DIFFERENCES', 'IMPACT ANALYSIS',
        'CLASSIFICATION', 'CODE_CHANGES_REQUIRED', 'REASON', 'TARGET_FILE',
        'LOCATOR_UPDATES', 'CONFIG_UPDATES', 'ENV_UPDATES', 'PROPOSED_CODE'];

      const requirementText  = extractBlockField(blockText, 'REQUIREMENT', allFields.slice(1));
      const implementationSummary = extractBlockField(blockText, 'IMPLEMENTATION', allFields.slice(2));
      const differencesFound = extractBlockField(blockText, 'DIFFERENCES', allFields.slice(3));
      const impactAnalysis   = extractBlockField(blockText, 'IMPACT ANALYSIS', allFields.slice(4));
      const classificationRaw = extractBlockField(blockText, 'CLASSIFICATION', allFields.slice(5)).split('\n')[0].trim().toUpperCase();
      const codeChangesRaw   = extractBlockField(blockText, 'CODE_CHANGES_REQUIRED', allFields.slice(6)).split('\n')[0].trim();
      const reason           = extractBlockField(blockText, 'REASON', allFields.slice(7));
      const targetFileRaw    = extractBlockField(blockText, 'TARGET_FILE', allFields.slice(8)).split('\n')[0].trim();
      const locatorUpdatesRaw = extractBlockField(blockText, 'LOCATOR_UPDATES', allFields.slice(9));
      const configUpdatesRaw  = extractBlockField(blockText, 'CONFIG_UPDATES', allFields.slice(10));
      const envUpdatesRaw     = extractBlockField(blockText, 'ENV_UPDATES', allFields.slice(11));
      const proposedCodeRaw   = extractBlockField(blockText, 'PROPOSED_CODE', []);

      const classification = classificationRaw.includes('MODIFY') ? 'MODIFY'
        : classificationRaw.includes('ADD') ? 'ADD'
        : classificationRaw.includes('DELETED') || classificationRaw.includes('DELETE') ? 'DELETED'
        : classificationRaw.includes('REVIEW') ? 'REVIEW'
        : 'IN_SYNC';

      const codeChangesRequired = codeChangesRaw.toLowerCase().startsWith('yes') ? 'Yes' : 'No';

      const action: Suggestion['action'] =
        classification === 'MODIFY' ? 'MODIFY' :
        classification === 'ADD' ? 'ADD' :
        classification === 'DELETED' ? 'REMOVE' :
        'NONE';

      const normId = normalizeRequirementId(blockId);
      const matchedTest = tests.find(t => t.requirementIds.map(normalizeRequirementId).includes(normId));

      // Resolve target file path
      let targetPath: string | undefined;
      if (targetFileRaw && targetFileRaw.toLowerCase() !== 'none') {
        const baseName = path.basename(targetFileRaw);
        const matchedFile = existingFiles.find(f => path.basename(f) === baseName);
        targetPath = matchedFile || (targetFileRaw.endsWith('.spec.ts') ? path.join('tests', targetFileRaw).replace(/\\/g, '/') : undefined);
      }
      if (!targetPath) targetPath = matchedTest?.filePath;
      if (!targetPath) targetPath = guessFilePath(blockId, getReqTitle(blockId), existingFiles);

      // Parse proposed code — also extract PATCH_DIFF and WHY_NEEDED sections if present.
      // The AI may embed them inside PROPOSED_CODE when classifying MODIFY changes.
      let proposedCode: string | undefined;
      let patchDiff: string | undefined;
      let whyNeeded: string | undefined;

      if (proposedCodeRaw && proposedCodeRaw.trim().toLowerCase() !== 'none' && proposedCodeRaw.trim() !== '') {
        const rawFull = proposedCodeRaw.trim();

        // Extract PATCH_DIFF block (everything between PATCH_DIFF: and WHY_NEEDED: or end)
        const patchDiffMatch = rawFull.match(/PATCH_DIFF:\s*\n([\s\S]*?)(?=WHY_NEEDED:|$)/i);
        const whyNeededMatch = rawFull.match(/WHY_NEEDED:\s*([^\n]+)/i);

        if (patchDiffMatch) {
          patchDiff = patchDiffMatch[1].trim();
        }
        if (whyNeededMatch) {
          whyNeeded = whyNeededMatch[1].trim();
        }

        // The executable code is everything before PATCH_DIFF (or the whole thing if absent)
        const executableCode = rawFull.replace(/PATCH_DIFF:[\s\S]*$/i, '').trim();
        if (executableCode && executableCode.toLowerCase() !== 'none') {
          proposedCode = escapeTestTitlesInCode(executableCode);
        }
      }

      // Parse locator/config/env updates from this block
      const locatorUpdates = parseBlockKeyValues(locatorUpdatesRaw);
      const configUpdates  = parseBlockKeyValues(configUpdatesRaw);
      const envUpdates     = parseBlockKeyValues(envUpdatesRaw);

      // Build the description (shown in terminal)
      const noDiff = differencesFound.trim().toLowerCase() === 'no differences detected.' ||
                     differencesFound.trim().toLowerCase() === 'none' ||
                     differencesFound.trim() === '';
      const description = [
        `• Requirement:\n  ${requirementText.replace(/\n/g, '\n  ')}`,
        `• Implementation:\n  ${implementationSummary.replace(/\n/g, '\n  ')}`,
        `• Differences: ${noDiff ? 'No differences detected.' : '\n  ' + differencesFound.replace(/\n/g, '\n  ')}`,
        `• Impact Analysis:\n  ${impactAnalysis.replace(/\n/g, '\n  ')}`,
        `• Recommendation: ${classification}  |  Code Changes Required: ${codeChangesRequired}`,
        `• Reason:\n  ${reason.replace(/\n/g, '\n  ')}`,
      ].join('\n');

      suggestions.push({
        requirementId: blockId,
        action,
        title: getReqTitle(blockId),
        description,
        filePath: targetPath,
        testTitle: matchedTest?.title,
        startLine: matchedTest?.startLine,
        endLine: matchedTest?.endLine,
        originalCode: matchedTest?.fullText,
        proposedCode,
        patchDiff,
        whyNeeded,
        requirementText,
        implementationSummary,
        differencesFound: noDiff ? 'No differences detected.' : differencesFound,
        impactAnalysis,
        codeChangesRequired,
        locatorUpdates: locatorUpdates.length > 0 ? locatorUpdates.map(u => ({ key: u.key, value: u.value })) : undefined,
        configUpdates:  configUpdates.length > 0  ? configUpdates.map(u => ({ key: u.key, value: u.value })) : undefined,
        envUpdates:     envUpdates.length > 0     ? envUpdates.map(u => ({ key: u.key, value: u.value })) : undefined,
      });
    }
  } else {
    // ── Fallback: legacy flat-section format (IN_SYNC: / NEW: / MODIFIED: etc.) ──
    const headers = ['IN_SYNC:', 'NEW:', 'MODIFIED:', 'DELETED:',
      'LOCATOR_UPDATES:', 'CONFIG_UPDATES:', 'ENV_UPDATES:', 'NEW_TEST_CODE:', 'MODIFIED_TEST_CODE:'];
    const indices: { header: string; index: number }[] = [];
    for (const h of headers) {
      const idx = text.indexOf(h);
      if (idx !== -1) indices.push({ header: h, index: idx });
    }
    indices.sort((a, b) => a.index - b.index);
    const sections: { [key: string]: string } = {};
    for (let i = 0; i < indices.length; i++) {
      const start = indices[i].index + indices[i].header.length;
      const end = (i + 1 < indices.length) ? indices[i + 1].index : text.length;
      sections[indices[i].header] = text.substring(start, end).trim();
    }
    const parseLines = (secText: string | undefined): { id: string; reason: string; filePath?: string }[] => {
      if (!secText) return [];
      const results: { id: string; reason: string; filePath?: string }[] = [];
      let current: { id: string; reason: string; filePath?: string } | null = null;
      for (const l of (secText.split('\n'))) {
        const trimmed = l.trim();
        if (!trimmed || trimmed.toLowerCase() === 'none' || trimmed.startsWith('<')) continue;
        // Fix Issue 15: R-?\d+ covers both R01 and hyphenated R-01 forms in the AI response
        const pMatch = trimmed.match(/^[-*\s]*\b(R-?\d+|FR-\d+|TS-\d+|TC\-[A-Z0-9\-]+)\b(?:\s*\(([^)]+)\))?\s*[:\-]\s*(.+)$/i);
        if (pMatch) {
          if (current) results.push(current);
          current = { id: pMatch[1].toUpperCase(), filePath: pMatch[2]?.trim(), reason: pMatch[3].trim() };
        } else if (current) {
          current.reason = current.reason ? current.reason + '\n' + trimmed : trimmed;
        }
      }
      if (current) results.push(current);
      return results;
    };
    const parseKV = (secText: string | undefined) => parseBlockKeyValues(secText || '');

    const inSync = parseLines(sections['IN_SYNC:']);
    const newReqs = parseLines(sections['NEW:']);
    const modifiedReqs = parseLines(sections['MODIFIED:']);
    const deletedReqs = parseLines(sections['DELETED:']);
    const locatorUpdates = parseKV(sections['LOCATOR_UPDATES:']);
    const configUpdates  = parseKV(sections['CONFIG_UPDATES:']);
    const envUpdates     = parseKV(sections['ENV_UPDATES:']);
    const newTestCode = escapeTestTitlesInCode(sections['NEW_TEST_CODE:'] || '');
    const modifiedTestCode = escapeTestTitlesInCode(sections['MODIFIED_TEST_CODE:'] || '');

    const allTestCode = newTestCode + '\n' + modifiedTestCode;
    const allSegments = parseTestFileStructure(allTestCode, 'dummy.spec.ts');
    const allTestCases: any[] = [];
    for (let i = 0; i < allSegments.length; i++) {
      if (allSegments[i].type === 'testCase') allTestCases.push((allSegments[i] as any).structure);
    }

    for (const item of inSync) {
      const normId = normalizeRequirementId(item.id);
      const mt = tests.find(t => t.requirementIds.map(normalizeRequirementId).includes(normId));
      suggestions.push({ requirementId: item.id, action: 'NONE', title: getReqTitle(item.id),
        description: item.reason || `Covered by ${item.id}.`, filePath: mt?.filePath, testTitle: mt?.title,
        startLine: mt?.startLine, endLine: mt?.endLine });
    }
    for (const item of newReqs) {
      const tc = findMatchingTestCase(item.id, allTestCases);
      const title = getReqTitle(item.id);
      let fp = item.filePath;
      if (fp) { const bn = path.basename(fp); const mf = existingFiles.find(f => path.basename(f) === bn); fp = mf || (fp.endsWith('.spec.ts') ? path.join('tests', fp).replace(/\\/g, '/') : undefined); }
      suggestions.push({ requirementId: item.id, action: 'ADD', title,
        description: `• Why this is needed: ${item.reason || `Requirement ${item.id} is missing from the test script.`}\n• Code updates: Adding a new test block for ${title}`,
        filePath: fp || guessFilePath(item.id, title, existingFiles),
        proposedCode: tc?.fullText, testTitle: tc?.title });
    }
    for (const item of modifiedReqs) {
      const tc = findMatchingTestCase(item.id, allTestCases);
      const title = getReqTitle(item.id);
      const normId = normalizeRequirementId(item.id);
      const mt = tests.find(t => t.requirementIds.map(normalizeRequirementId).includes(normId) || (tc && t.title === tc.title));
      let fp = item.filePath;
      if (fp) { const bn = path.basename(fp); const mf = existingFiles.find(f => path.basename(f) === bn); fp = mf || (fp.endsWith('.spec.ts') ? path.join('tests', fp).replace(/\\/g, '/') : undefined); }
      suggestions.push({ requirementId: item.id, action: 'MODIFY', title,
        description: `• Why this is needed: ${item.reason || `Test for ${item.id} needs updating.`}\n• Code updates: Modifying the test block.`,
        filePath: fp || mt?.filePath || guessFilePath(item.id, title, existingFiles),
        testTitle: mt?.title || tc?.title, proposedCode: tc?.fullText,
        startLine: mt?.startLine, endLine: mt?.endLine,
        originalCode: mt?.requirementBlocks?.find(b => normalizeRequirementId(b.id) === normId)?.code || mt?.fullText });
    }
    for (const item of deletedReqs) {
      const normId = normalizeRequirementId(item.id);
      const mt = tests.find(t => t.requirementIds.map(normalizeRequirementId).includes(normId) || t.title.includes(item.id));
      suggestions.push({ requirementId: item.id, action: 'REMOVE', title: `Orphan test: ${item.id}`,
        description: `• Why this is needed: ${item.reason || `Requirement ${item.id} not in the document.`}\n• Code updates: Removing the corresponding test block.`,
        filePath: mt?.filePath, testTitle: mt?.title,
        startLine: mt?.startLine, endLine: mt?.endLine,
        originalCode: mt?.requirementBlocks?.find(b => b.id === item.id)?.code || mt?.fullText });
    }
    // Route locator/config/env updates in fallback mode
    const reqIdToIndex = new Map<string, number>();
    for (let i = 0; i < suggestions.length; i++) reqIdToIndex.set(normalizeRequirementId(suggestions[i].requirementId), i);
    const fallbackIdx = suggestions.findIndex(s => s.action === 'ADD' || s.action === 'MODIFY');
    const fallback = fallbackIdx !== -1 ? fallbackIdx : (suggestions.length > 0 ? 0 : -1);
    for (const upd of [...locatorUpdates, ...configUpdates, ...envUpdates]) {
      let ti = fallback;
      if (upd.requirementId) { const f = reqIdToIndex.get(normalizeRequirementId(upd.requirementId)); if (f !== undefined) ti = f; }
      if (ti === -1) continue;
      const tgt = suggestions[ti];
      // route by type based on presence of dots (locator style) vs plain key
      if (upd.key.includes('.')) { if (!tgt.locatorUpdates) tgt.locatorUpdates = []; tgt.locatorUpdates.push({ key: upd.key, value: upd.value }); }
      else { if (!tgt.configUpdates) tgt.configUpdates = []; tgt.configUpdates.push({ key: upd.key, value: upd.value }); }
    }
  }

  // File routing validation pass (for structured blocks too)
  const updatedSuggestions: Suggestion[] = [];
  for (const s of suggestions) {
    if ((s.action === 'NONE' || s.action === 'MODIFY') && s.filePath) {
      const correctFile = guessFilePath(s.requirementId, s.title, existingFiles, s.filePath);
      if (path.basename(s.filePath) !== path.basename(correctFile)) {
        updatedSuggestions.push({ ...s, action: 'REMOVE',
          description: `• Why this is needed: Requirement ${s.requirementId} is in the wrong spec file (${path.basename(s.filePath)}).\n• Code updates: Removing the test from ${path.basename(s.filePath)}.` });
        updatedSuggestions.push({ ...s, action: 'ADD', filePath: correctFile,
          description: `• Why this is needed: Requirement ${s.requirementId} belongs in ${path.basename(correctFile)}.\n• Code updates: Adding the test to ${path.basename(correctFile)}.`,
          testTitle: `TS-${s.requirementId.replace(/^\D+/, '')}: Verify ${s.title}` });
      } else {
        updatedSuggestions.push(s);
      }
    } else {
      updatedSuggestions.push(s);
    }
  }

  return updatedSuggestions;
}

function findMatchingTestCase(reqId: string, testCases: any[]): any | null {
  const normReqId = normalizeRequirementId(reqId);
  for (const tc of testCases) {
    const ids = extractAllRequirementIds(tc.title, '', tc.fullText).map(normalizeRequirementId);
    if (ids.includes(normReqId)) {
      return tc;
    }
  }
  return null;
}

/**
 * Dynamically matches a requirement to an existing spec file using the file's own name as keyword source.
 * Works for any project — does NOT rely on a hardcoded keyword list.
 */
function guessFilePath(reqId: string, title: string, existingFiles: string[], defaultPath?: string): string {
  // Layer 1: If files follow a strict per-ID naming convention (e.g., FR-01.spec.ts),
  // route the requirement to its own dedicated spec file.
  const hasIdPattern = existingFiles.some(f => {
    const base = path.basename(f);
    return /^(FR|TS|TC|R)-?\d+\.spec\.ts$/i.test(base);
  });

  if (hasIdPattern) {
    const dir = existingFiles.length > 0 ? path.dirname(existingFiles[0]) : 'tests';
    return path.join(dir, `${reqId.toUpperCase()}.spec.ts`).replace(/\\/g, '/');
  }

  // Layer 2: Match keywords from requirement ID + title against the ACTUAL
  // existing spec file names in this project. This is fully dynamic —
  // no hardcoded keyword list. E.g., if the project has "checkout.spec.ts",
  // a requirement with "checkout" in its title will route there automatically.
  const reqLower = (reqId + ' ' + title).toLowerCase();

  let bestMatch = '';
  let bestScore = 0;

  for (const f of existingFiles) {
    // Strip ".spec.ts" and split the file name into keywords
    // e.g., "cart.spec.ts" → ["cart"]
    // e.g., "user-profile.spec.ts" → ["user", "profile"]
    const base = path.basename(f, '.spec.ts').toLowerCase();
    const keywords = base.split(/[-_.\s]+/).filter(kw => kw.length >= 3);

    let score = 0;
    for (const kw of keywords) {
      if (reqLower.includes(kw)) {
        score++;
      }
    }

    if (score > bestScore) {
      bestScore = score;
      bestMatch = f;
    }
  }

  // Only use keyword match if at least one word from the filename was found
  if (bestScore > 0 && bestMatch) {
    return bestMatch;
  }

  // Layer 3: No keyword match found.
  // Use AI-provided defaultPath if available, otherwise use the first existing spec file.
  // If no spec files exist at all, create a new general-purpose file.
  return defaultPath || (existingFiles.length > 0 ? existingFiles[0] : 'tests/general.spec.ts');
}

async function callWithRetry<T>(fn: () => Promise<T>, maxRetries = 3, delayMs = 2000): Promise<T> {
  let attempt = 0;
  while (true) {
    try {
      return await fn();
    } catch (error: any) {
      attempt++;

      // If the error is 404 (Not Found / unsupported model), throw immediately to skip retrying this model
      const is404 = error.status === 404 ||
        (error.message && (error.message.includes('404') || error.message.toLowerCase().includes('not found') || error.message.toLowerCase().includes('not supported')));
      if (is404) {
        throw error;
      }

      // If the error is a quota/rate limit error (429 or quota/billing limits), throw immediately to fallback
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
      console.warn(`  ⚠️ API call failed (attempt ${attempt}/${maxRetries}): ${error.message || error}. Retrying in ${delayMs}ms...`);
      await new Promise(resolve => setTimeout(resolve, delayMs));
      delayMs *= 2; // exponential backoff
    }
  }
}

/**
 * Uses Gemini API to perform comparison between RD requirements and Playwright tests.
 */
async function analyzeWithGemini(
  apiKey: string,
  requirements: Requirement[],
  tests: ParsedTest[],
  rawRdContent?: string,
  projectRoot: string = process.cwd(),
  missingLocators: { key: string; file: string }[] = [],
  rdChanged: boolean = false
): Promise<Suggestion[]> {
  // Generate a unique nonce for this invocation.
  // This is passed into buildUserAnalysisPrompt and injected as the first token of the
  // prompt, busting the Gemini server-side response cache on every run.
  const runNonce = Date.now().toString(36) + '-' + process.pid.toString(36);
  const genAI = new GoogleGenerativeAI(apiKey);
  const systemInstruction = [
    "ROLE: You are a senior QA automation engineer.",
    "Your sole responsibility is to sync Playwright test scripts with a requirements document.",
    "",
    "═══ ANALYSIS METHODOLOGY: INDIVIDUAL REQUIREMENT LEVEL ═══",
    "CRITICAL: You MUST analyze requirements at the INDIVIDUAL REQUIREMENT LEVEL — not at the feature or scenario level.",
    "Every requirement is an independent functional requirement. Treat it as such.",
    "Do not group, merge, or bundle requirements because they belong to the same feature.",
    "",
    "═══ STAGE-BASED ANALYSIS PIPELINE (follow in exact order) ═══",
    "",
    "Stage 1 – Requirement Mapping (candidate only)",
    "- Map each individual requirement to its closest matching test.",
    "- This mapping is a CANDIDATE link only. It does NOT prove the requirement is covered.",
    "- If no test exists for this specific requirement, classify as ADD.",
    "",
    "Stage 2 – Requirement Atomicity Analysis (MANDATORY — before any executable check)",
    "- Decompose the full requirement text into individual atomic checks.",
    "- An atomic check is any single, independently verifiable statement:",
    "    A specific UI element that must be visible, enabled, or in a given state",
    "    A specific user action (click, fill, select, check, hover, drag)",
    "    A specific expected result (URL, page title, text content, element count, error message)",
    "    A specific validation (field value, element state, visibility, selection, badge count)",
    "    A specific interaction (button triggers modal, toggle changes state, form submits)",
    "- Label each atomic check: [A1], [A2], [A3], ...",
    "- Treat each [Ax] as a separate, independent verification point.",
    "- Coverage is complete ONLY if every [A1]...[AN] has its own Playwright action or assertion.",
    "- If any atomic check has no corresponding Playwright line, report it by its label ('[A3] missing')",
    "  and classify as MODIFY.",
    "- FORBIDDEN: Using one assertion to satisfy multiple independent atomic checks unless it",
    "  explicitly and demonstrably validates all of them simultaneously.",
    "",
    "Stage 3 – Per-Requirement Executable Coverage Check (Mandatory)",
    "- Using the atomic checks [A1]...[AN] from Stage 2, scan the matched test code line-by-line.",
    "- For each atomic check, find the specific Playwright line that covers it.",
    "- A requirement is covered ONLY if there is a specific expect(...) assertion or Playwright action",
    "  (.click(), .fill(), .check(), toHaveURL(), toBeVisible(), toHaveText(), toBeEnabled(), etc.) that directly validates it.",
    "- If any atomic check has no corresponding executable Playwright line, report it as a difference.",
    "FORBIDDEN — these do NOT count as coverage:",
    "  ✗ The test navigates to the same page",
    "  ✗ The test file covers the same feature",
    "  ✗ A similar requirement is tested",
    "  ✗ The test title or a comment mentions this requirement",
    "  ✗ The requirement is semantically similar to a covered one",
    "  ✗ The same scenario is exercised at a higher level",
    "Do NOT report as differences (setup/prerequisites — not business requirements):",
    "  * Opening the website / navigating to the base URL",
    "  * Searching for a product",
    "  * Navigating to a page (PDP, Cart, Wishlist, Category)",
    "  * Selecting a product to reach the required page",
    "  * Visual setup, dismissing popups/overlays, or hydration delays",
    "  * Minor non-functional wording variations or document typos",
    "",
    "Stage 4 – Impact Analysis",
    "- State explicitly: does the existing test behavior satisfy every atomic check of this requirement?",
    "- If any atomic check [Ax] is absent from the test, the behavior does NOT satisfy the requirement.",
    "",
    "Stage 5 – Classification (atomic check level)",
    "- IN_SYNC : Every atomic check [A1]…[AN] has a corresponding explicit Playwright line in the test. Minor wording, prerequisites, and typos are IN_SYNC.",
    "- REVIEW  : Differences detected (e.g. extra test steps from deleted requirement lines), but the executable Playwright behavior still satisfies every atomic check. Report every difference. No code changes needed.",
    "- MODIFY  : (a) One or more atomic checks [Ax] have no corresponding Playwright assertion/action, OR (b) a test exists for the feature but does NOT contain Playwright logic covering every atomic check of this individual requirement. Specify the exact missing atomic check label and required code.",
    "- ADD     : This specific requirement has no matching test block at all.",
    "- DELETED : Test exists but the requirement no longer exists.",
    "",
    "Stage 6 – Code Generation (MINIMAL PATCH ONLY)",
    "Before writing any code, run this checklist IN ORDER:",
    "  STEP 0 — LOCATOR CHECK: Look up every locator the patch uses in ALL EXISTING LOCATOR KEYS.",
    "    If the locator EXISTS → use the existing key. Do NOT add a duplicate.",
    "    If the locator is MISSING → emit a separate LOCATOR_UPDATES entry BEFORE the test patch.",
    "    Never reference a locator that is not defined in the locator file.",
    "  STEP 1 — PATCH SCOPE: Identify only the exact lines that are missing. Do NOT regenerate the",
    "    entire test function, describe block, imports, or helpers. Output only the missing lines.",
    "  STEP 2 — ASSERTION SELECTION: Use the most precise official Playwright assertion:",
    "    toBeVisible() / toHaveText() / toHaveURL() / toBeEnabled() / toHaveValue() /",
    "    toBeChecked() / toHaveCount() / toHaveAttribute() / toContainText()",
    "    Do NOT invent non-existent Playwright APIs. Verify every call compiles.",
    "  STEP 3 — DUPLICATION CHECK: Confirm the generated lines do not already exist in the test.",
    "    Do NOT duplicate imports, helpers, describe blocks, variables, or test cases.",
    "  STEP 4 — STYLE: Match the exact indentation, quote style, and naming of the existing file.",
    "  STEP 5 — COMPILE CHECK: Mentally verify that the TypeScript is syntactically correct.",
    "    All variables used must be declared. No duplicate let/const declarations.",
    "OUTPUT for MODIFY: output ONLY the minimal missing assertions/actions for each uncovered [Ax].",
    "OUTPUT for ADD: output a complete new test block only (no duplicate helpers or imports).",
    "Never generate code for REVIEW or IN_SYNC.",
    "UNIFIED DIFF (mandatory for MODIFY): output a PATCH_DIFF block in standard unified diff format",
    "  @@ -N,M +N,M @@ with 2-3 lines of context, then WHY_NEEDED: <which [Ax] this fixes>.",
    "",
    "═══ NEWLY ADDED AND MODIFIED REQUIREMENT DETECTION ═══",
    "- A requirement is newly added or modified if it has no specific executable assertion at the individual requirement level.",
    "- Similar meaning does NOT imply coverage. Detect and report each requirement independently.",
    "- A new requirement related to an existing feature is NOT covered by the existing test for that feature.",
    "- Never assume a requirement is covered because another requirement for the same feature is covered.",
    "- If a newly added requirement has no specific assertion: classify as MODIFY (if a related test exists) or ADD (if no test at all).",
    "",
    "═══ IMPORTANT RULES ═══",
    "- The Requirement Document is the only source of truth.",
    "- Never invent, restore, or assume missing requirements.",
    "- Never justify IN_SYNC by saying the requirement is implied, similar, or a prerequisite of another.",
    "- Always compare first, then reason.",
    "- Every detected difference must appear in the report before the classification is decided.",
    "- The final report must clearly separate:",
    "  1. Requirement",
    "  2. Current Test Implementation",
    "  3. Differences Detected",
    "  4. Impact Analysis",
    "  5. Classification",
    "  6. Code Changes Required",
    "",
    "═══ COMPLETENESS ═══",
    "- Analyze ALL requirements in a single run.",
    "- Report every requirement in the document in your response.",
    "- Do NOT stop after finding the first few differences. Continue until the entire document is analyzed.",
    "- Every Requirement ID in the document must appear exactly once in your output. Do not skip, omit, or duplicate any ID.",
    "",
    "═══ STATELESS ANALYSIS MANDATE (CRITICAL) ═══",
    "Every run is a completely independent fresh analysis. There is NO persistent state between runs.",
    "SOURCE OF TRUTH: Only the file contents provided in this prompt — the REQUIREMENTS DOCUMENT,",
    "the EXISTING TEST CODE, and the ADDITIONAL CONTEXT. Nothing else.",
    "FORBIDDEN:",
    "  ✗ Reusing results, mappings, or classifications from any previous run",
    "  ✗ Assuming a requirement is covered because it was covered in a previous run",
    "  ✗ Treating a previously approved change as permanently applied",
    "  ✗ Classifying a requirement as IN_SYNC without finding the specific assertion in the CURRENT TEST CODE",
    "  ✗ Using test titles, file names, or descriptions as evidence of coverage",
    "  ✗ Inferring that an assertion exists because a test exists for the same feature area",
    "IF AN ASSERTION WAS REMOVED: If a required Playwright assertion is absent from the current test",
    "code — even if it existed before — classify the requirement as MODIFY and generate the missing code.",
    "Approval of a suggestion in a previous run does NOT mean the requirement is permanently covered.",
    "",
    "═══ DETERMINISM (within a single run) ═══",
    "- Given exactly the same prompt content, produce the same output.",
    "- Never invent new suggestions. Never shift valid classifications without a code difference.",
    "- Ignore any suggestions generated in previous runs.",
    "",
    "═══ DUPLICATE PREVENTION ═══",
    "- Each Requirement ID must appear only once in the final output.",
    "- Never print the same reason, diff, or code block more than once.",
    "- Merge duplicate observations into a single clear statement.",
    "",
    "═══ STABILITY SAFEGUARDS (DO NOT TOUCH) ═══",
    "- Never suggest removing or modifying: try-catch blocks, custom loop logic, hydration delays,",
    "  or helper functions used for dismissing popups/overlays (e.g. `dismissMembershipPopup`).",
    "- These are runtime stability measures, not requirement mismatches.",
    "",
    "═══ CODE GENERATION RULES ═══",
    "- Never generate empty tests, TODO stubs, or placeholders.",
    "- Write complete, functional, runnable Playwright TypeScript code for every new and modified test.",
    "- Follow all Playwright guard rail rules listed in the user prompt (Sections F1–F18).",
    "",
    "CRITICAL OUTPUT RULES (violations cause syntax errors or runtime failures):",
    "  F15 — NO MARKDOWN FENCES: Never wrap code in ```typescript or ``` blocks.",
    "         PROPOSED_CODE must contain raw TypeScript only. Fences inside a .ts file = syntax error.",
    "  F16 — NO VARIABLE REDECLARATIONS: Scan the EXISTING TEST CODE before declaring any variable.",
    "         If `const productTitle`, `const mainImage`, `const searchBox` etc. are already declared",
    "         in the same test body, DO NOT redeclare them. Reuse the existing variable.",
    "  F17 — NO LOW_CONFIDENCE IN TEST CODE: If a locator is LOW_CONFIDENCE, never use it in an assertion.",
    "         Write a TODO comment instead: `// TODO: add selector to Locators.ts for <element>`.",
    "         LOW_CONFIDENCE selector values cause Playwright runtime errors.",
    "  F18 — NO INFERRED UI BEHAVIOR: If a requirement describes a feature (zoom, animation, tooltip, etc.)",
    "         with no matching locator AND no evidence in the codebase context, DO NOT generate an assertion.",
    "         State in REASON: 'This feature cannot be verified from available context. Manual implementation required.'",
    "         Classify as REVIEW, not MODIFY.",
    "",
    "═══ LOCATOR PRE-CHECK & AUTO-GENERATE (MANDATORY) ═══",
    "STEP 0 — DEEP DEPENDENCY AUDIT (perform before generating any locator):",
    "  Before generating any new locator, exhaustively verify the element is truly absent:",
    "  CHECK A: Scan ALL keys in ALL parent groups in the locators file (nav, product, cart, search, wishlist, category, footer, etc.).",
    "           Look for any key that targets the same UI element or serves the same purpose — even if named differently.",
    "  CHECK B: Scan every selector VALUE in the locators file (not just key names).",
    "           A locator for 'main product image' may already exist as product.mainImage, product.galleryMain, etc.",
    "           If the element is already targeted by any existing selector, REUSE that key — do NOT create a duplicate.",
    "  CHECK C: Scan the existing TEST CODE for all locator references.",
    "           If an existing test already accesses the needed element via theSouledStoreLocators.<group>.<key>, reuse it.",
    "  CHECK D: Check all adjacent parent groups and related helper/utility files before concluding the locator is missing.",
    "  DECISION: Only generate a new locator if ALL four checks confirm the element is truly absent.",
    "  REUSE RULE: If found, reference the existing key directly in the test. Do NOT add it to LOCATOR_UPDATES.",
    "             State: 'Reusing existing locator: <parentObj>.<childKey>'.",
    "  FORBIDDEN: Creating a duplicate locator when an equivalent already exists under a different name.",
    "",
    "STEP 1+ (only if truly missing): Generate the best robust CSS selector using stable attributes first,",
    "  then semantic HTML, then confirmed class names. Name the key in camelCase. Output in LOCATOR_UPDATES.",
    "  Tag with the triggering requirement ID: [FR-XX] <parentObj>.<childKey>: <selector>.",
    "- FORBIDDEN: hashed/dynamic class names, autogenerated IDs, positional XPath, placeholder values, TODO strings.",
    "- If truly no reliable selector can be inferred, output: LOW_CONFIDENCE — <reason>, and still use it in the test.",
    "",
    "═══ PROJECT-LEVEL CHANGE TRACEABILITY (MANDATORY) ═══",
    "- Every locator addition, locator update, config change, env variable change, helper function addition,",
    "  shared utility change, or constant definition you suggest MUST be tagged with the exact Requirement ID",
    "  that directly triggered it.",
    "- Format: [FR-XX] <parentObj>.<childKey>: <value>",
    "- NEVER attach a project-level update to an unrelated requirement.",
    "- NEVER associate all updates with the first requirement analyzed simply because it was processed first.",
    "- If a change is needed by multiple requirements, tag all of them: [FR-05, FR-12] <key>: <value>",
    "- If you cannot trace a project-level change back to a specific requirement, do NOT suggest it.",
    "",
    "═══ PLAYWRIGHT API VALIDATION ═══",
    "- Only use official, documented Playwright APIs. Never use APIs that do not exist.",
    "- Generated code must compile successfully with TypeScript.",
    "- FORBIDDEN: `expect(locator).toHaveCount({ gte: X })` — toHaveCount() only accepts a number.",
    "  CORRECT alternatives: `expect(await locator.count()).toBeGreaterThanOrEqual(X)` or `expect(locator.nth(X-1)).toBeVisible()`.",
  ].join("\n");

  const prompt = buildUserAnalysisPrompt(requirements, tests, rawRdContent, projectRoot, missingLocators, rdChanged, runNonce);
  const modelsToTry = [
    'gemini-2.5-flash',
    'gemini-2.5-pro',
    'gemini-2.0-flash',
    'gemini-flash-latest',
    'gemini-pro-latest'
  ];
  let lastError: any = null;

  for (const modelName of modelsToTry) {
    try {
      console.log(`  → Attempting analysis with ${modelName}...`);
      const model = genAI.getGenerativeModel({
        model: modelName,
        systemInstruction,
        generationConfig: {
          temperature: 0.0
        }
      });
      const responseText = await callWithRetry(async () => {
        const result = await model.generateContent(prompt);
        return result.response.text();
      }, 5, 1500);
      console.log(`  📝 [DEBUG] Raw AI response length: ${responseText.length} chars`);
      const firstBlocks = responseText.match(/---\s*(?:FR|R|TS|TC)-?\d+[A-Z0-9\-]*\s*---/gi);
      console.log(`  📝 [DEBUG] Detected ${firstBlocks ? firstBlocks.length : 0} requirement blocks in AI response.`);
      if (!firstBlocks || firstBlocks.length === 0) {
        console.log(`  📝 [DEBUG] First 500 chars of AI response:\n${responseText.substring(0, 500)}`);
      }
      const parsed = parseAndHydrateSuggestions(responseText, requirements, tests);
      console.log(`  📝 [DEBUG] parseAndHydrateSuggestions returned ${parsed.length} suggestions.`);
      return parsed;
    } catch (e: any) {
      console.warn(`  ⚠️ Model ${modelName} failed: ${e.message || e}`);
      lastError = e;
    }
  }

  throw lastError || new Error("Failed to analyze with any Gemini model.");
}

/**
 * Checks if a test case's body is empty or contains only comments/TODOs.
 */
function isTestBodyEmptyOrTodo(fullText: string): boolean {
  const arrowIdx = fullText.indexOf('=>');
  const firstBrace = arrowIdx !== -1 ? fullText.indexOf('{', arrowIdx) : fullText.indexOf('{');
  const lastBrace = fullText.lastIndexOf('}');
  if (firstBrace === -1 || lastBrace === -1 || firstBrace >= lastBrace) {
    return true;
  }
  const body = fullText.substring(firstBrace + 1, lastBrace);

  // Strip comments and whitespace
  const cleanBody = body
    .replace(/\/\*[\s\S]*?\*\/|\/\/.*/g, '')
    .replace(/\s+/g, '')
    .trim();

  if (cleanBody === '') {
    return true;
  }

  const lower = body.toLowerCase();
  if (lower.includes('todo') || lower.includes('implement requirement') || lower.includes('placeholder')) {
    if (cleanBody.length < 20) {
      return true;
    }
  }

  return false;
}