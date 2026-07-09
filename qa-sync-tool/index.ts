import * as fs from 'fs';
import * as path from 'path';
import * as readline from 'readline';
import { chromium } from '@playwright/test';
import { findRequirementDocument, extractRequirements, findTestScripts, scanTestFiles, parseTestFileStructure, reconstructTestFile, FileSegment, resolveLocatorsPathForFile, normalizeRequirementId, findConfigFilePath, findLocatorsFilePath, getMissingLocators } from './testScanner';
import { analyzeCoverage, Suggestion } from './aiAnalyzer';

// Custom ANSI colors for sleek terminal output
const RESET = '\x1b[0m';
const BOLD = '\x1b[1m';
const GREEN = '\x1b[32m';
const RED = '\x1b[31m';
const YELLOW = '\x1b[33m';
const CYAN = '\x1b[36m';
const ORANGE = '\x1b[38;5;208m';
const DIM = '\x1b[2m';

/**
 * Prints a git-style colored diff between original and proposed code.
 * - Green  (+) lines = proposed / new code
 * - Red    (-) lines = original / removed code
 * If only one side is provided, prints that side with its appropriate prefix.
 */
function printDiff(original?: string, proposed?: string, maxLines = 60): void {
  const DIFF_HEADER = `\x1b[2m${'─'.repeat(56)}${RESET}`;
  if (original && proposed) {
    console.log(`${BOLD}  📄 Code Diff:${RESET}`);
    console.log(DIFF_HEADER);
    const origLines = original.trim().split('\n');
    const propLines = proposed.trim().split('\n');
    const printLines = (lines: string[], prefix: string, color: string, limit: number) => {
      const shown = lines.slice(0, limit);
      shown.forEach(l => console.log(`${color}${prefix} ${l}${RESET}`));
      if (lines.length > limit) {
        console.log(`${DIM}  ... ${lines.length - limit} more lines hidden${RESET}`);
      }
    };
    printLines(origLines, '-', RED, maxLines);
    console.log(DIFF_HEADER);
    printLines(propLines, '+', GREEN, maxLines);
    console.log(DIFF_HEADER);
  } else if (original) {
    console.log(`${BOLD}  🗑  Code to Remove:${RESET}`);
    console.log(DIFF_HEADER);
    const origLines = original.trim().split('\n').slice(0, maxLines);
    origLines.forEach(l => console.log(`${RED}- ${l}${RESET}`));
    if (original.trim().split('\n').length > maxLines) {
      console.log(`${DIM}  ... more lines hidden${RESET}`);
    }
    console.log(DIFF_HEADER);
  } else if (proposed) {
    console.log(`${BOLD}  ✨ New Code to Add:${RESET}`);
    console.log(DIFF_HEADER);
    const propLines = proposed.trim().split('\n').slice(0, maxLines);
    propLines.forEach(l => console.log(`${GREEN}+ ${l}${RESET}`));
    if (proposed.trim().split('\n').length > maxLines) {
      console.log(`${DIM}  ... more lines hidden${RESET}`);
    }
    console.log(DIFF_HEADER);
  }
}

function deduplicateSuggestions(suggestions: Suggestion[]): Suggestion[] {
  const seen = new Map<string, Suggestion>();
  for (const sug of suggestions) {
    const normalizedPath = sug.filePath ? path.normalize(sug.filePath).toLowerCase().replace(/\\/g, '/') : 'no_file';
    const key = `${sug.requirementId.toUpperCase()}::${normalizedPath}::${sug.action}`;

    if (!seen.has(key)) {
      seen.set(key, { ...sug });
    } else {
      const existing = seen.get(key)!;
      const lines = new Set<string>();
      if (existing.description) {
        existing.description.split('\n').forEach(l => lines.add(l.trim()));
      }
      if (sug.description) {
        sug.description.split('\n').forEach(l => lines.add(l.trim()));
      }
      existing.description = Array.from(lines).join('\n');

      if (!existing.proposedCode && sug.proposedCode) {
        existing.proposedCode = sug.proposedCode;
      }
      if (!existing.originalCode && sug.originalCode) {
        existing.originalCode = sug.originalCode;
      }

      if (sug.configUpdates && sug.configUpdates.length > 0) {
        existing.configUpdates = existing.configUpdates || [];
        for (const item of sug.configUpdates) {
          if (!existing.configUpdates.some(u => u.key === item.key)) {
            existing.configUpdates.push(item);
          }
        }
      }
      if (sug.locatorUpdates && sug.locatorUpdates.length > 0) {
        existing.locatorUpdates = existing.locatorUpdates || [];
        for (const item of sug.locatorUpdates) {
          if (!existing.locatorUpdates.some(u => u.key === item.key)) {
            existing.locatorUpdates.push(item);
          }
        }
      }
      if (sug.envUpdates && sug.envUpdates.length > 0) {
        existing.envUpdates = existing.envUpdates || [];
        for (const item of sug.envUpdates) {
          if (!existing.envUpdates.some(u => u.key === item.key)) {
            existing.envUpdates.push(item);
          }
        }
      }
    }
  }
  return Array.from(seen.values());
}

async function main() {
  let projectRoot = process.cwd();
  if (path.basename(projectRoot) === 'qa-sync-tool') {
    projectRoot = path.dirname(projectRoot);
  }

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout
  });

  const askQuestion = (query: string): Promise<string> => {
    return new Promise((resolve) => rl.question(query, (ans) => resolve(ans.trim().toLowerCase())));
  };

  let shouldRunAnalysis = true;

  while (shouldRunAnalysis) {
    console.log(`\n${BOLD}${CYAN}🔍 Playwright QA Sync Tool${RESET}`);
    console.log(`${DIM}---------------------------------------------${RESET}`);

    // 1. Find Requirement Document
    console.log(`\n1. Scanning for Requirement Document...`);
    const rdFile = await findRequirementDocument(projectRoot);
    if (!rdFile) {
      console.error(`${RED}❌ Error: No requirement document (.md, .txt, .docx, requirement.docs) found in project root or subdirectories.${RESET}`);
      process.exit(1);
    }

    const relativeRdPath = path.relative(projectRoot, rdFile.filePath);
    console.log(`${GREEN}  ✓ Found Requirement Document: ${BOLD}${relativeRdPath}${RESET}`);

    const requirements = await extractRequirements(rdFile.content);
    console.log(`  ✓ Extracted ${BOLD}${requirements.length}${RESET} requirements.`);
    if (requirements.length === 0) {
      console.log(`${YELLOW}  ⚠️ Warning: No requirements found matching pattern (e.g., "R1: Title" or "[R2] Title").${RESET}`);
    }

    // Hash tracking is disabled — always perform a full analysis every run
    const rdChanged = true;

    // 2. Find Test Scripts
    console.log(`\n2. Scanning for Playwright Test Scripts...`);
    const specFiles = findTestScripts(projectRoot);
    console.log(`  ✓ Found ${BOLD}${specFiles.length}${RESET} test files (.spec.ts) in the project.`);

    // Auto-heal import paths for config/locators if they were relocated
    const filesToHeal = [...specFiles];
    const pwConfig = path.join(projectRoot, 'playwright.config.ts');
    if (fs.existsSync(pwConfig)) {
      filesToHeal.push(pwConfig);
    }
    healSpecImports(projectRoot, filesToHeal);

    const parsedTests = scanTestFiles(specFiles);
    console.log(`  ✓ Extracted ${BOLD}${parsedTests.length}${RESET} test cases.`);

    // 3. Compare RD with Test Scripts (AI / Fallback)
    console.log(`\n3. Analyzing Test Coverage against Requirements...`);
    let missingLocators = getMissingLocators(projectRoot, specFiles);

    // Auto-discover missing locators if requested
    if (missingLocators.length > 0) {
      console.log(`\n${BOLD}${YELLOW}⚠️  Missing locators detected: ${RESET}`);
      missingLocators.forEach(m => console.log(`   - ${m.key} (referenced in ${path.basename(m.file)})`));

      const answer = await askQuestion(`\nDo you want to inspect the live site and auto-discover these selectors? (Y/N) → `);
      if (answer === 'y') {
        console.log(`\n🔍 Starting live DOM inspection for: ${missingLocators.map(m => m.key).join(', ')}...`);
        const discovered = await discoverMissingLocatorsOnLiveSite(missingLocators.map(m => m.key), projectRoot);
        if (discovered.size > 0) {
          console.log(`\n${GREEN}${BOLD}✅ Discovered selectors:${RESET}`);
          const updates: { key: string; value: string }[] = [];
          for (const [key, val] of discovered.entries()) {
            console.log(`   - ${key} -> '${val}'`);
            updates.push({ key, value: val });
          }

          const locatorsFile = findLocatorsFilePath(projectRoot);
          if (locatorsFile) {
            updateLocatorsFile(locatorsFile, updates);
            // Refresh list of missing locators
            missingLocators = getMissingLocators(projectRoot, specFiles);
          }
        } else {
          console.log(`\n${RED}❌ Failed to auto-discover selectors for the missing keys.${RESET}`);
        }
      }
    }

    const rawSuggestions = await analyzeCoverage(requirements, parsedTests, specFiles.length > 0, rdFile?.content, projectRoot, missingLocators, rdChanged);
    const suggestions = deduplicateSuggestions(rawSuggestions);

    // 4. Show Suggestions
    console.log(`\n${BOLD}═══════════════════════════════════════════════════════${RESET}`);
    console.log(`${BOLD}         REQUIREMENT ANALYSIS REPORT${RESET}`);
    console.log(`${BOLD}═══════════════════════════════════════════════════════${RESET}\n`);

    let changeNeeded = false;

    for (const sug of suggestions) {
      const hasUpdates = (sug.locatorUpdates && sug.locatorUpdates.length > 0) ||
        (sug.configUpdates && sug.configUpdates.length > 0) ||
        (sug.envUpdates && sug.envUpdates.length > 0);

      if (sug.action !== 'NONE' || hasUpdates) changeNeeded = true;

      // REVIEW items (action=NONE but differences found) also count as change-needed
      // so the "all in sync" message is suppressed when the AI found differences.
      const hasDetectedDiff = sug.differencesFound &&
        sug.differencesFound.trim().toLowerCase() !== 'no differences detected.' &&
        sug.differencesFound.trim().toLowerCase() !== 'none' &&
        sug.differencesFound.trim() !== '';
      const isReview = sug.action === 'NONE' && hasDetectedDiff;
      if (isReview) changeNeeded = true;

      // ── Header ──────────────────────────────────────────────────────
      const actionColor = sug.action === 'ADD'    ? CYAN
                        : sug.action === 'MODIFY' ? YELLOW
                        : sug.action === 'REMOVE' ? RED
                        : isReview                ? ORANGE
                        : GREEN;
      const actionLabel = sug.action === 'NONE' ? (isReview ? 'REVIEW' : 'IN_SYNC') : sug.action;
      console.log(`${BOLD}${actionColor}▸ ${sug.requirementId}${RESET}  ${BOLD}${sug.title}${RESET}  ${BOLD}${actionColor}[${actionLabel}]${RESET}`);

      if (actionLabel !== 'IN_SYNC') {
        console.log(`${DIM}${'─'.repeat(60)}${RESET}`);
        // If the suggestion has structured block fields (new format), use them
        if (sug.requirementText || sug.differencesFound || sug.impactAnalysis) {
          // REQUIREMENT
          if (sug.requirementText) {
            console.log(`${BOLD}📋 Requirement:${RESET}`);
            sug.requirementText.split('\n').forEach(l => console.log("   " + l));
          }

          // IMPLEMENTATION
          if (sug.implementationSummary) {
            console.log(`\n${BOLD}🧪 Test Implementation:${RESET}`);
            sug.implementationSummary.split('\n').forEach(l => console.log("   " + l));
          }

          // DIFFERENCES
          const noDiff = !sug.differencesFound ||
            sug.differencesFound.trim().toLowerCase() === 'no differences detected.' ||
            sug.differencesFound.trim().toLowerCase() === 'none';
          console.log(`\n${BOLD}🔍 Differences Detected:${RESET}`);
          if (noDiff) {
            console.log(`   ${GREEN}No differences detected.${RESET}`);
          } else {
            sug.differencesFound!.split('\n').forEach(l => console.log(`   ${YELLOW}${l}${RESET}`));
          }

          // IMPACT ANALYSIS
          if (sug.impactAnalysis) {
            console.log(`\n${BOLD}⚡ Impact Analysis:${RESET}`);
            sug.impactAnalysis.split('\n').forEach(l => console.log("   " + l));
          }

          // RECOMMENDATION + CODE CHANGES
          const codeChanges = sug.codeChangesRequired || (sug.action !== 'NONE' ? 'Yes' : 'No');
          const recColor = actionLabel === 'REVIEW' ? ORANGE : actionColor;
          console.log(`\n${BOLD}✅ Recommendation:${RESET}  ${BOLD}${recColor}${actionLabel}${RESET}   ${BOLD}Code Changes Required: ${codeChanges === 'Yes' ? RED + 'Yes' : GREEN + 'No'}${RESET}`);

          // REASON (from description's Reason section or full description for legacy)
          const reasonMatch = sug.description.match(/• Reason:\n([\s\S]+?)(?=\n•|$)/);
          if (reasonMatch) {
            console.log(`\n${BOLD}💬 Reason:${RESET}`);
            reasonMatch[1].trim().split('\n').forEach(l => console.log("   " + l.replace(/^\s+/, '')));
          }

        } else {
          // Legacy flat-section format: just show the description
          const formattedDesc = sug.description
            ? sug.description.split('\n').map(line => '   ' + line).join('\n')
            : '   No description provided.';
          console.log(formattedDesc);
        }
        console.log(`${DIM}${'─'.repeat(60)}${RESET}\n`);
      }

      // Configuration Updates
      if (hasUpdates) {
        console.log(`\n${BOLD}  ⚙️  Configuration Updates:${RESET}`);
        sug.locatorUpdates?.forEach(u => console.log(`    ${GREEN}+ Locator: ${u.key} → '${u.value}'${RESET}`));
        sug.configUpdates?.forEach(u => console.log(`    ${GREEN}+ Config:  ${u.key} → '${u.value}'${RESET}`));
        sug.envUpdates?.forEach(u => console.log(`    ${GREEN}+ Env:     ${u.key} → '${u.value}'${RESET}`));
      }

      // Code Diff — show unified diff if the AI provided a PATCH_DIFF section,
      // otherwise fall back to the raw computed diff via printDiff.
      if (sug.action === 'MODIFY') {
        if (sug.patchDiff) {
          console.log(`\n${BOLD}📝 Unified Diff (minimal patch):${RESET}`);
          for (const dl of sug.patchDiff.split('\n')) {
            if (dl.startsWith('+'))       console.log(`${GREEN}${dl}${RESET}`);
            else if (dl.startsWith('-'))  console.log(`${RED}${dl}${RESET}`);
            else if (dl.startsWith('@@')) console.log(`${CYAN}${dl}${RESET}`);
            else                          console.log(`${DIM}${dl}${RESET}`);
          }
          if (sug.whyNeeded) {
            console.log(`\n${BOLD}💡 Why needed:${RESET} ${YELLOW}${sug.whyNeeded}${RESET}`);
          }
        } else {
          printDiff(sug.originalCode, sug.proposedCode);
        }
      } else if (sug.action === 'REMOVE') {
        printDiff(sug.originalCode, undefined);
      } else if (sug.action === 'ADD') {
        printDiff(undefined, sug.proposedCode);
      }

      console.log(`\n${DIM}${'─'.repeat(60)}${RESET}\n`);
    }

    if (!changeNeeded) {
      console.log(`${GREEN}${BOLD}✓ All test scripts are in sync with your Requirement Document.${RESET}`);
      console.log(`${DIM}  No differences detected. No code changes are required.${RESET}\n`);
      console.log(`${BOLD}🧪 Running Playwright tests to verify the suite...${RESET}\n`);
      try {
        const { execSync } = require('child_process');
        execSync('npx playwright test --headed', { stdio: 'inherit', cwd: projectRoot });
        console.log(`\n${GREEN}${BOLD}✅ Verification Successful: All tests passed!${RESET}\n`);
      } catch (error: any) {
        console.log(`\n${RED}${BOLD}❌ Verification Failed: Some tests failed or an error occurred during execution.${RESET}\n`);
      }
      shouldRunAnalysis = false;
      break;
    }

    // ── Per-suggestion approval ─────────────────────────────────────────────
    // Build the list of actionable suggestions in apply order:
    //   1. Project-level locator/config/env updates
    //   2. ADD (new tests)
    //   3. MODIFY (patch existing tests)
    //   4. REMOVE (delete orphaned tests)
    const newSuggestions      = suggestions.filter(s => s.action === 'ADD');
    const modifiedSuggestions = suggestions.filter(s => s.action === 'MODIFY');
    const deletedSuggestions  = suggestions.filter(s => s.action === 'REMOVE');
    const projectSuggestions  = suggestions.filter(s => s.action === 'NONE' && (
      (s.locatorUpdates && s.locatorUpdates.length > 0) ||
      (s.configUpdates  && s.configUpdates.length  > 0) ||
      (s.envUpdates     && s.envUpdates.length     > 0)
    ));

    // ── Show summary of proposed actions ───────────────────────────────────
    const validRequirementIds = requirements.map(r => normalizeRequirementId(r.id));
    let changed = false;

    if (!changeNeeded) {
      // no action items — handled below
    } else {
      console.log(`\n${BOLD}PROPOSED ACTIONS SUMMARY:${RESET}`);
      console.log("-".repeat(60));
      if (newSuggestions.length > 0)
        console.log(`✨ Add new tests:       ${CYAN}${newSuggestions.map(s => s.requirementId).join(', ')}${RESET}`);
      if (modifiedSuggestions.length > 0)
        console.log(`⚙️  Patch existing tests: ${YELLOW}${modifiedSuggestions.map(s => s.requirementId).join(', ')}${RESET}`);
      if (deletedSuggestions.length > 0)
        console.log(`🗑  Remove orphan tests:  ${RED}${deletedSuggestions.map(s => s.requirementId).join(', ')}${RESET}`);
      if (projectSuggestions.length > 0)
        console.log(`🔧 Project-level updates: locators / config / env`);
      console.log("-".repeat(60));

      // ── Ask whether to review suggestions individually or apply all ────
      const bulkChoice = await askQuestion(
        `\nApply all changes at once (A), review each individually (R), or skip (N)? → `
      );

      if (bulkChoice === 'a') {
        // Apply everything without individual confirmation
        for (const batch of [projectSuggestions, newSuggestions, modifiedSuggestions, deletedSuggestions]) {
          if (batch.length > 0) {
            applyChanges(projectRoot, batch, specFiles, validRequirementIds);
            changed = true;
          }
        }

      } else if (bulkChoice === 'r') {
        // Per-suggestion review: show each change and ask Y / N / S(kip all)
        const orderedSuggestions = [
          ...projectSuggestions,
          ...newSuggestions,
          ...modifiedSuggestions,
          ...deletedSuggestions,
        ];
        let skipAll = false;

        for (const sug of orderedSuggestions) {
          if (skipAll) break;

          const actionLabel = sug.action === 'ADD' ? 'NEW TEST'
            : sug.action === 'MODIFY' ? 'PATCH'
            : sug.action === 'REMOVE' ? 'REMOVE'
            : 'PROJECT UPDATE';

          console.log(`\n${BOLD}${'═'.repeat(60)}${RESET}`);
          console.log(`${BOLD}▸ ${sug.requirementId}  [${actionLabel}]  ${sug.title}${RESET}`);

          // Show the relevant diff again compactly
          if (sug.patchDiff) {
            console.log(`${BOLD}📝 Patch:${RESET}`);
            for (const dl of sug.patchDiff.split('\n')) {
              if (dl.startsWith('+'))       console.log(`${GREEN}${dl}${RESET}`);
              else if (dl.startsWith('-'))  console.log(`${RED}${dl}${RESET}`);
              else if (dl.startsWith('@@')) console.log(`${CYAN}${dl}${RESET}`);
              else                          console.log(`${DIM}${dl}${RESET}`);
            }
            if (sug.whyNeeded)
              console.log(`${BOLD}💡 Why:${RESET} ${YELLOW}${sug.whyNeeded}${RESET}`);
          } else if (sug.action === 'ADD') {
            printDiff(undefined, sug.proposedCode);
          } else if (sug.action === 'MODIFY') {
            printDiff(sug.originalCode, sug.proposedCode);
          } else if (sug.action === 'REMOVE') {
            printDiff(sug.originalCode, undefined);
          }

          if (sug.locatorUpdates?.length) {
            console.log(`${BOLD}🔑 Locator updates:${RESET}`);
            sug.locatorUpdates.forEach(u => console.log(`   ${GREEN}+ ${u.key}: '${u.value}'${RESET}`));
          }

          const perChoice = await askQuestion(
            `Apply this change? (Y = yes, N = skip this one, S = skip all remaining) → `
          );

          if (perChoice === 'y') {
            applyChanges(projectRoot, [sug], specFiles, validRequirementIds);
            changed = true;
            console.log(`${GREEN}✓ Applied.${RESET}`);
          } else if (perChoice === 's') {
            skipAll = true;
            console.log(`${YELLOW}Skipping all remaining changes.${RESET}`);
          } else {
            console.log(`${DIM}Skipped.${RESET}`);
          }
        }
      } else {
        console.log(`\n${YELLOW}No changes were applied.${RESET}\n`);
      }
    }

    if (changed) {
      console.log(`\n${GREEN}${BOLD}✓ Successfully applied changes to test scripts!${RESET}\n`);
    }

    console.log(`${BOLD}🧪 Running Playwright tests...${RESET}\n`);
    try {
      const { execSync } = require('child_process');
      execSync('npx playwright test', { stdio: 'inherit', cwd: projectRoot });
      console.log(`\n${GREEN}${BOLD}✅ Verification Successful: All tests passed!${RESET}\n`);
    } catch (error: any) {
      console.log(`\n${RED}${BOLD}❌ Verification Failed: Some tests failed or an error occurred during execution.${RESET}\n`);
    }
    shouldRunAnalysis = false;
  }

  rl.close();
}

function cleanProposedCode(code: string): string {
  let currentCode = code.trim();

  // ── Rule F15: Strip Markdown code fences ─────────────────────────────────
  // The AI sometimes wraps output in ```typescript ... ``` blocks.
  // These are never valid TypeScript and must be removed before writing.
  currentCode = currentCode
    .replace(/^```(?:typescript|ts|javascript|js)?\s*\n?/gim, '')
    .replace(/\n?```\s*$/gim, '')
    .trim();

  // ── Rule F16: Remove LOW_CONFIDENCE locator references ───────────────────
  // Any line that references a locator whose value is a LOW_CONFIDENCE
  // placeholder string will throw a Playwright runtime error. Replace those
  // lines with a comment so the file remains syntactically valid.
  if (currentCode.includes('LOW_CONFIDENCE')) {
    currentCode = currentCode
      .split('\n')
      .map(line =>
        line.includes('LOW_CONFIDENCE')
          ? `// SKIPPED: locator is LOW_CONFIDENCE — add a valid selector to Locators.ts before enabling this assertion`
          : line
      )
      .join('\n');
  }

  let prevCode = '';

  while (currentCode !== prevCode) {
    prevCode = currentCode;

    // Extract leading comments
    let leadingComments = '';
    const commentRegex = /^(\s*(\/\/.*|\/\*[\s\S]*?\*\/))+/;
    const commentMatch = currentCode.match(commentRegex);
    if (commentMatch) {
      leadingComments = commentMatch[0] + '\n';
      currentCode = currentCode.substring(commentMatch[0].length).trim();
    }

    const testWrapperRegex = /^test(?:\.(?:only|skip|fixme|fail))?\s*\(\s*(['"`])([\s\S]*?)\1\s*,\s*(?:async\s*)?\((?:[\s\S]*?)\)\s*=>\s*\{([\s\S]*)\}\s*\);?\s*$/;
    const match = currentCode.match(testWrapperRegex);
    if (match) {
      currentCode = (leadingComments + match[3].trim()).trim();
    } else {
      // Restore the code if it doesn't match the wrapper pattern after removing comments
      currentCode = (leadingComments + currentCode).trim();
      break;
    }
  }

  // Normalize indentation: re-indent every non-empty line to a consistent 2-space base.
  // This fixes mixed indentation (0, 2, 4 spaces) produced by the AI.
  const lines = currentCode.split('\n');
  const nonEmptyLines = lines.filter(l => l.trim() !== '');
  if (nonEmptyLines.length > 0) {
    // Detect minimum leading whitespace of non-empty lines as the current base indent
    const minIndent = Math.min(...nonEmptyLines.map(l => l.match(/^(\s*)/)?.[1].length ?? 0));
    currentCode = lines
      .map(l => {
        if (l.trim() === '') return '';
        const stripped = l.substring(minIndent);
        return stripped;
      })
      .join('\n')
      .trimEnd();
  }

  return currentCode;
}

function ensureRequirementComment(code: string, requirementId: string, oldRequirementId?: string): string {
  let cleaned = code;
  if (oldRequirementId) {
    const commentRegex = new RegExp(`(//|/\\*)\\s*([^\\w\\s]*\\s*)${oldRequirementId}\\b`, 'gi');
    cleaned = cleaned.replace(commentRegex, `$1 $2${requirementId}`);
  }

  const idRegex = new RegExp(`\\b${requirementId}\\b`, 'i');
  const hasLeadingComment = /^\s*(\/\/|\/\*)/.test(cleaned);

  if (hasLeadingComment) {
    const firstLine = cleaned.split('\n')[0];
    if (!idRegex.test(firstLine)) {
      cleaned = `// ${requirementId}\n` + cleaned;
    }
  } else {
    cleaned = `// ${requirementId}\n` + cleaned;
  }

  return cleaned;
}

/**
 * Applies suggestions to the files on disk, following strict rules.
 */
function applyChanges(projectRoot: string, suggestions: Suggestion[], specFiles: string[], validRequirementIds: string[]) {
  // Detect actual tests directory from existing spec files, or fall back to 'tests/'
  const testsDir = specFiles.length > 0
    ? path.dirname(specFiles[0])
    : path.join(projectRoot, 'tests');
  if (!fs.existsSync(testsDir)) {
    fs.mkdirSync(testsDir, { recursive: true });
  }

  // Update configuration and environment files first
  const configUpdates: { key: string; value: string }[] = [];
  const envUpdates: { key: string; value: string }[] = [];

  for (const sug of suggestions) {
    if (sug.configUpdates) configUpdates.push(...sug.configUpdates);
    if (sug.envUpdates) envUpdates.push(...sug.envUpdates);
  }

  if (configUpdates.length > 0) {
    const configPath = findConfigFilePath(projectRoot) || path.join(projectRoot, 'config.ts');
    updateConfigFile(configPath, configUpdates);
  }
  if (envUpdates.length > 0) {
    updateEnvFile(path.join(projectRoot, '.env'), envUpdates);
  }

  // Determine a default spec file for ADD actions if no spec files exist
  let defaultSpecPath = specFiles.length > 0 ? specFiles[0] : path.join(testsDir, 'playwright.spec.ts');

  // Update locator files dynamically based on which spec file the updates belong to
  const locatorUpdatesByFile = new Map<string, { key: string; value: string }[]>();
  for (const sug of suggestions) {
    if (sug.locatorUpdates && sug.locatorUpdates.length > 0) {
      const specFilePath = sug.filePath ? path.resolve(projectRoot, sug.filePath) : defaultSpecPath;
      const resolved = resolveLocatorsPathForFile(specFilePath, projectRoot);
      const updates = locatorUpdatesByFile.get(resolved.path) || [];
      updates.push(...sug.locatorUpdates);
      locatorUpdatesByFile.set(resolved.path, updates);
    }
  }

  for (const [locPath, updates] of locatorUpdatesByFile.entries()) {
    updateLocatorsFile(locPath, updates);
  }

  // Group suggestions by target file
  const fileSuggestionsMap = new Map<string, Suggestion[]>();
  for (const sug of suggestions) {
    if (sug.action === 'NONE') continue;

    let targetFile = sug.filePath ? path.resolve(projectRoot, sug.filePath) : defaultSpecPath;
    const list = fileSuggestionsMap.get(targetFile) || [];
    list.push(sug);
    fileSuggestionsMap.set(targetFile, list);
  }

  for (const [filePath, fileSugs] of fileSuggestionsMap.entries()) {
    const fileExists = fs.existsSync(filePath);
    let segments: FileSegment[] = [];

    if (fileExists) {
      const content = fs.readFileSync(filePath, 'utf-8');
      segments = parseTestFileStructure(content, filePath);
    } else {
      // Build a complete, self-contained spec file template with all necessary imports
      const configPath = findConfigFilePath(projectRoot);
      const resolved = resolveLocatorsPathForFile(filePath, projectRoot);
      const relConfig = configPath ? path.relative(path.dirname(filePath), configPath).replace(/\\/g, '/').replace(/\.ts$/, '') : '../config/config';
      const relLocators = resolved ? path.relative(path.dirname(filePath), resolved.path).replace(/\\/g, '/').replace(/\.ts$/, '') : '../config/Locators';
      const importConfigPath = relConfig.startsWith('.') ? relConfig : './' + relConfig;
      const importLocatorsPath = relLocators.startsWith('.') ? relLocators : './' + relLocators;
      const locatorVarName = resolved?.varName || 'theSouledStoreLocators';
      const describeTitle = path.basename(filePath, '.spec.ts').replace(/[-_]/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
      const headerText = `import { config } from '${importConfigPath}';
import { ${locatorVarName} } from '${importLocatorsPath}';
import { test, expect, Page } from '@playwright/test';

async function dismissMembershipPopup(page: Page) {
  const dismissBtn = page.locator(${locatorVarName}.cart.popupDismissBtn);
  try {
    await dismissBtn.waitFor({ state: 'visible', timeout: 2000 });
    await dismissBtn.click();
    await dismissBtn.waitFor({ state: 'hidden', timeout: 2000 });
  } catch (e) { /* Popup did not appear */ }
}

`;
      segments = [
        { type: 'text', content: headerText }
      ];
    }

    const normalizeCode = (c: string) => c.replace(/\s+/g, ' ').trim();

    // 1. Process REMOVE
    for (const sug of fileSugs) {
      if (sug.action === 'REMOVE') {
        const normSugId = normalizeRequirementId(sug.requirementId);
        let matchedCaseIndex = segments.findIndex(seg =>
          seg.type === 'testCase' && (
            seg.structure.title === sug.testTitle ||
            seg.structure.blocks.some(b => {
              const bIds = (b.requirementIds || (b.requirementId ? [b.requirementId] : [])).map(normalizeRequirementId);
              return bIds.includes(normSugId) ||
                (sug.originalCode && normalizeCode(b.code) === normalizeCode(sug.originalCode)) ||
                (sug.originalCode && b.requirementId &&
                  normalizeCode(sug.originalCode).includes(normalizeRequirementId(b.requirementId)) &&
                  !validRequirementIds.includes(normalizeRequirementId(b.requirementId)));
            })
          )
        );

        if (matchedCaseIndex !== -1) {
          const tcSeg = segments[matchedCaseIndex] as { type: 'testCase'; structure: any };
          const tc = tcSeg.structure;

          const remainingBlocks = tc.blocks.filter((b: any) => {
            const bIds = (b.requirementIds || (b.requirementId ? [b.requirementId] : [])).map(normalizeRequirementId);
            return !(
              bIds.includes(normSugId) ||
              (sug.originalCode && normalizeCode(b.code) === normalizeCode(sug.originalCode)) ||
              (sug.originalCode && b.requirementId &&
                normalizeCode(sug.originalCode).includes(normalizeRequirementId(b.requirementId)) &&
                !validRequirementIds.includes(normalizeRequirementId(b.requirementId)))
            );
          });

          const hasRemainingRequirement = remainingBlocks.some((b: any) => b.type === 'requirement');

          if (!hasRemainingRequirement) {
            segments.splice(matchedCaseIndex, 1);
            console.log(`  ${RED}- Removed entire deprecated test: "${sug.testTitle || tc.title}" from ${path.basename(filePath)}${RESET}`);
          } else {
            tc.blocks = remainingBlocks;
            console.log(`  ${RED}- Removed deprecated block ${sug.requirementId} from test: "${tc.title}" in ${path.basename(filePath)}${RESET}`);
          }
        }
      }
    }

    // 2. Process MODIFY
    for (const sug of fileSugs) {
      if (sug.action === 'MODIFY' && sug.proposedCode) {
        const cleanedProposed = cleanProposedCode(sug.proposedCode);
        const normSugId = normalizeRequirementId(sug.requirementId);
        let matchedCase = segments.find(seg =>
          seg.type === 'testCase' && (
            seg.structure.title === sug.testTitle ||
            seg.structure.blocks.some(b => {
              const bIds = (b.requirementIds || (b.requirementId ? [b.requirementId] : [])).map(normalizeRequirementId);
              return bIds.includes(normSugId) ||
                (sug.originalCode && normalizeCode(b.code) === normalizeCode(sug.originalCode)) ||
                (sug.originalCode && b.requirementId &&
                  normalizeCode(sug.originalCode).includes(normalizeRequirementId(b.requirementId)) &&
                  !validRequirementIds.includes(normalizeRequirementId(b.requirementId)));
            })
          )
        );

        if (matchedCase && matchedCase.type === 'testCase') {
          const tc = matchedCase.structure;
          const blockIndex = tc.blocks.findIndex((b: any) => {
            const bIds = (b.requirementIds || (b.requirementId ? [b.requirementId] : [])).map(normalizeRequirementId);
            return bIds.includes(normSugId) ||
              (sug.originalCode && normalizeCode(b.code) === normalizeCode(sug.originalCode)) ||
              (sug.originalCode && b.requirementId &&
                normalizeCode(sug.originalCode).includes(normalizeRequirementId(b.requirementId)) &&
                !validRequirementIds.includes(normalizeRequirementId(b.requirementId)));
          });
          if (blockIndex !== -1) {
            const matchedBlock = tc.blocks[blockIndex];
            const oldId = (matchedBlock.requirementId !== sug.requirementId) ? matchedBlock.requirementId : undefined;
            tc.blocks[blockIndex].code = ensureRequirementComment(cleanedProposed, sug.requirementId, oldId);
            tc.blocks[blockIndex].requirementId = sug.requirementId;
            tc.blocks[blockIndex].requirementIds = [sug.requirementId];
            console.log(`  ${YELLOW}* Modified block ${sug.requirementId} in test: "${tc.title}" in ${path.basename(filePath)}${RESET}`);
          } else {
            const blockCode = ensureRequirementComment(cleanedProposed, sug.requirementId);
            tc.blocks.push({
              type: 'requirement',
              requirementId: sug.requirementId,
              requirementIds: [sug.requirementId],
              code: blockCode
            });
            console.log(`  ${GREEN}+ Added block ${sug.requirementId} to test: "${tc.title}" in ${path.basename(filePath)}${RESET}`);
          }
        }
      }
    }

    // 3. Process ADD
    for (const sug of fileSugs) {
      if (sug.action === 'ADD' && sug.proposedCode) {
        const cleanedProposed = ensureRequirementComment(cleanProposedCode(sug.proposedCode), sug.requirementId);
        const normSugId = normalizeRequirementId(sug.requirementId);
        // Only match an existing test if the suggestion explicitly names it.
        // Without a testTitle we must ALWAYS create a new standalone test — never inject into a random block.
        let matchedCase = sug.testTitle
          ? segments.find(seg => seg.type === 'testCase' && seg.structure.title === sug.testTitle)
          : undefined;
        if (matchedCase && matchedCase.type === 'testCase') {
          const tc = matchedCase.structure;
          const hasBlock = tc.blocks.some((b: any) => {
            const bIds = (b.requirementIds || (b.requirementId ? [b.requirementId] : [])).map(normalizeRequirementId);
            return bIds.includes(normSugId);
          });
          if (!hasBlock) {
            tc.blocks.push({
              type: 'requirement',
              requirementId: sug.requirementId,
              requirementIds: [sug.requirementId],
              code: cleanedProposed
            });
            console.log(`  ${GREEN}+ Added block ${sug.requirementId} to test: "${tc.title}" in ${path.basename(filePath)}${RESET}`);
          }
        } else {
          // Format with correct spacing and indentation
          const escapedTitle = sug.title.replace(/'/g, "\\'");
          const header = `\n  test('${sug.requirementId}: ${escapedTitle}', async ({ page }) => {\n`;
          const footer = `\n  });\n`;
          const newCase = {
            title: `${sug.requirementId}: ${sug.title}`,
            fullText: header + cleanedProposed + footer,
            header,
            blocks: [{
              type: 'requirement' as const,
              requirementId: sug.requirementId,
              code: cleanedProposed
            }],
            footer,
            startLine: 1,
            endLine: 5
          };

          // Find the last testCase segment and insert the new test right after it.
          // IMPORTANT: the trailing text segment contains the describe block closing "});"
          // We must inject BEFORE the closing brace of the describe, not after it.
          let lastTestSegIdx = -1;
          for (let i = segments.length - 1; i >= 0; i--) {
            if (segments[i].type === 'testCase') {
              lastTestSegIdx = i;
              break;
            }
          }

          if (lastTestSegIdx !== -1) {
            // Check if the next segment after the last test is a trailing text containing describe's closing "});"
            const nextIdx = lastTestSegIdx + 1;
            if (nextIdx < segments.length && segments[nextIdx].type === 'text') {
              const trailingText = (segments[nextIdx] as { type: 'text'; content: string }).content;
              // If the trailing text contains the describe closing, split it to insert before the close
              const descCloseMatch = trailingText.match(/^([\s\S]*?)(\n?\s*\}\s*\)\s*;?\s*)$/);
              if (descCloseMatch) {
                const before = descCloseMatch[1]; // content before describe close
                const close = descCloseMatch[2];  // the closing "});" part
                // Replace trailing text with: before + new test + closing
                segments.splice(nextIdx, 1,
                  { type: 'text', content: before },
                  { type: 'testCase', structure: newCase },
                  { type: 'text', content: close }
                );
              } else {
                // No describe close pattern found — insert after last test
                segments.splice(lastTestSegIdx + 1, 0, { type: 'testCase', structure: newCase });
              }
            } else {
              segments.splice(lastTestSegIdx + 1, 0, { type: 'testCase', structure: newCase });
            }
          } else {
            // No existing test cases — just push (file has only imports/header text)
            segments.push({ type: 'testCase', structure: newCase });
          }
          console.log(`  ${GREEN}+ Created new test case for ${sug.requirementId} in ${path.basename(filePath)}${RESET}`);
        }
      }
    }

    let fileContent = reconstructTestFile(segments);

    let imports = '';
    if (fileContent.includes('config.') && !fileContent.includes('import { config }')) {
      const configPath = findConfigFilePath(projectRoot) || path.join(projectRoot, 'config.ts');
      const relativeConfigPath = path.relative(path.dirname(filePath), configPath);
      let importConfigPath = relativeConfigPath.replace(/\\/g, '/');
      if (importConfigPath.endsWith('.ts')) {
        importConfigPath = importConfigPath.substring(0, importConfigPath.length - 3);
      }
      if (!importConfigPath.startsWith('.') && !importConfigPath.startsWith('/')) {
        importConfigPath = './' + importConfigPath;
      }
      imports += `import { config } from '${importConfigPath}';\n`;
    }

    // Resolve locators for this specific file
    const resolvedLocators = resolveLocatorsPathForFile(filePath, projectRoot);
    const locatorVarName = resolvedLocators.varName;

    // Check if the file mentions the locator variable name (e.g. appleLocators, locators, etc.)
    const locatorVarNameRegex = new RegExp(`\\b${locatorVarName}\\b`);
    if (locatorVarNameRegex.test(fileContent) && !fileContent.includes(`import { ${locatorVarName} }`)) {
      const relativeLocatorsPath = path.relative(path.dirname(filePath), resolvedLocators.path);
      let importLocatorsPath = relativeLocatorsPath.replace(/\\/g, '/');
      if (importLocatorsPath.endsWith('.ts')) {
        importLocatorsPath = importLocatorsPath.substring(0, importLocatorsPath.length - 3);
      }
      if (!importLocatorsPath.startsWith('.') && !importLocatorsPath.startsWith('/')) {
        importLocatorsPath = './' + importLocatorsPath;
      }
      imports += `import { ${locatorVarName} } from '${importLocatorsPath}';\n`;
    }

    if (imports) {
      fileContent = imports + fileContent;
    }

    fileContent = fileContent.replace(/\n{3,}/g, '\n\n');

    fs.writeFileSync(filePath, fileContent, 'utf-8');
  }
}

function updateConfigFile(filePath: string, updates: { key: string; value: string }[]) {
  let content = '';
  if (fs.existsSync(filePath)) {
    content = fs.readFileSync(filePath, 'utf-8');
  } else {
    content = `export const config = {\n  baseURL: process.env.BASE_URL || 'http://localhost:3000',\n};\n`;
  }

  let updatedCount = 0;
  for (const item of updates) {
    const escapedKey = item.key.includes('.') || item.key.includes('-') ? `'${item.key}'` : item.key;
    const keyRegex = new RegExp(`(\\b${escapedKey.replace(/[-\/\\^$*+?.()|[\]{}]/g, '\\$&')}\\s*:\\s*)(['"\`])[\\s\\S]*?\\2`, 'g');
    if (keyRegex.test(content)) {
      content = content.replace(keyRegex, `$1'${item.value}'`);
      console.log(`  ${CYAN}⚙️ Updated config: ${item.key} -> '${item.value}'${RESET}`);
      updatedCount++;
    } else {
      const lastBrace = content.lastIndexOf('};');
      if (lastBrace !== -1) {
        const beforeStr = content.substring(0, lastBrace).trimEnd();
        let prefix = '';
        if (beforeStr && !beforeStr.endsWith(',') && !beforeStr.endsWith('{')) {
          prefix = ',\n';
        }
        content = content.substring(0, lastBrace) + prefix + `  ${escapedKey}: '${item.value}',\n` + content.substring(lastBrace);
        console.log(`  ${GREEN}✨ Added new config: ${item.key} -> '${item.value}'${RESET}`);
        updatedCount++;
      }
    }
  }

  if (updatedCount > 0) {
    fs.writeFileSync(filePath, content, 'utf-8');
  }
}

function updateLocatorsFile(filePath: string, updates: { key: string; value: string }[]) {
  let content = '';
  if (fs.existsSync(filePath)) {
    content = fs.readFileSync(filePath, 'utf-8');
  } else {
    content = `export const locators = {\n};\n`;
  }

  const originalContent = content;
  let updatedCount = 0;

  for (const item of updates) {
    const parts = item.key.split('.');
    const escapedVal = item.value.replace(/\\/g, '\\\\');

    if (parts.length === 2) {
      const [parent, child] = parts;

      const parentDeclRegex = new RegExp(`\\b${parent}\\s*:\\s*\\{`);
      const parentDeclMatch = content.match(parentDeclRegex);

      if (parentDeclMatch && parentDeclMatch.index !== undefined) {
        const blockOpenIdx = content.indexOf('{', parentDeclMatch.index + parentDeclMatch[0].length - 1);
        if (blockOpenIdx === -1) continue;

        let depth = 1;
        let i = blockOpenIdx + 1;
        while (i < content.length && depth > 0) {
          if (content[i] === '{') depth++;
          else if (content[i] === '}') depth--;
          i++;
        }
        const blockCloseIdx = i - 1;
        const blockBody = content.substring(blockOpenIdx + 1, blockCloseIdx);
        const childKeyRegex = new RegExp(`\\b${child}\\s*:`);

        if (childKeyRegex.test(blockBody)) {
          const childUpdateRegex = new RegExp(`(\\b${child}\\s*:\\s*)(['"\`])([^'"\`]*)\\2(\\s*,?)`);
          const newBlockBody = blockBody.replace(childUpdateRegex, `$1'${escapedVal}'$4`);
          content = content.substring(0, blockOpenIdx + 1) + newBlockBody + content.substring(blockCloseIdx);
          console.log(`  ${CYAN}\u2699\ufe0f  Updated locator: ${item.key} -> '${item.value}'${RESET}`);
        } else {
          const trimmedBody = blockBody.trimEnd();
          const needsComma = trimmedBody.length > 0 &&
            !trimmedBody.endsWith(',') &&
            !trimmedBody.endsWith('{');
          const newEntry = (needsComma ? ',' : '') + '\n    ' + child + `: '${escapedVal}',`;
          const newBlockBody = trimmedBody + newEntry + '\n  ';
          content = content.substring(0, blockOpenIdx + 1) + newBlockBody + content.substring(blockCloseIdx);
          console.log(`  ${GREEN}\u2728 Added new locator: ${item.key} -> '${item.value}'${RESET}`);
        }
        updatedCount++;
      } else {
        const lastBraceIdx = findOutermostClosingBrace(content);
        if (lastBraceIdx !== -1) {
          const before = content.substring(0, lastBraceIdx).trimEnd();
          const needsComma = before.length > 0 && !before.endsWith(',') && !before.endsWith('{');
          const newBlock = (needsComma ? ',' : '') + '\n  ' + parent + ': {\n    ' + child + `: '${escapedVal}',\n  }`;
          content = before + newBlock + '\n' + content.substring(lastBraceIdx);
          console.log(`  ${GREEN}\u2728 Created parent block and added locator: ${item.key} -> '${item.value}'${RESET}`);
          updatedCount++;
        }
      }
    } else {
      const escapedKey = item.key.includes('.') || item.key.includes('-') ? `'${item.key}'` : item.key;
      const topKeyRaw = escapedKey.replace(/[-\/\\^$*+?.()|[\]{}]/g, '\\$&');
      const topKeyRegex = new RegExp(`(\\b${topKeyRaw}\\s*:\\s*)(['"\`])[^'"\`]*\\2(\\s*,?)`);

      if (topKeyRegex.test(content)) {
        content = content.replace(topKeyRegex, `$1'${escapedVal}'$3`);
        console.log(`  ${CYAN}\u2699\ufe0f  Updated top-level locator: ${item.key} -> '${item.value}'${RESET}`);
        updatedCount++;
      } else {
        const lastBraceIdx = findOutermostClosingBrace(content);
        if (lastBraceIdx !== -1) {
          const before = content.substring(0, lastBraceIdx).trimEnd();
          const needsComma = before.length > 0 && !before.endsWith(',') && !before.endsWith('{');
          content = before + (needsComma ? ',' : '') + '\n  ' + escapedKey + `: '${escapedVal}',` + '\n' + content.substring(lastBraceIdx);
          console.log(`  ${GREEN}\u2728 Added top-level locator: ${item.key} -> '${item.value}'${RESET}`);
          updatedCount++;
        }
      }
    }
  }

  if (updatedCount > 0) {
    content = content.replace(/\n{3,}/g, '\n\n');
    fs.writeFileSync(filePath, content, 'utf-8');

    try {
      const { execSync } = require('child_process');
      // Fix Issue 3: walk up from the locator file directory to find the nearest
      // tsconfig.json rather than always running tsc inside the config/ subdirectory,
      // which has no tsconfig and caused spurious rollbacks.
      let tscRoot = path.dirname(filePath);
      let maxUp = 6;
      while (maxUp-- > 0 && tscRoot !== path.dirname(tscRoot)) {
        if (fs.existsSync(path.join(tscRoot, 'tsconfig.json'))) break;
        tscRoot = path.dirname(tscRoot);
      }
      execSync(`npx tsc --noEmit --skipLibCheck`, { stdio: 'pipe', cwd: tscRoot });
    } catch (tscError: any) {
      const errOut = ((tscError.stdout || tscError.stderr || '').toString()).substring(0, 600);
      console.warn(`  ${YELLOW}\u26a0\ufe0f TypeScript validation failed for ${path.basename(filePath)} \u2014 rolling back locator changes.${RESET}`);
      if (errOut) console.warn(`  ${DIM}${errOut}${RESET}`);
      fs.writeFileSync(filePath, originalContent, 'utf-8');
    }
  }
}

/**
 * Finds the index of the outermost closing brace `}` (the one that closes the
 * top-level exported object), scanning backwards from end of file.
 */
function findOutermostClosingBrace(content: string): number {
  for (let i = content.length - 1; i >= 0; i--) {
    if (content[i] === '}') {
      const suffix = content.substring(i).replace(/\s/g, '');
      if (suffix.startsWith('};') || suffix === '}') {
        return i;
      }
    }
  }
  return content.lastIndexOf('}');
}

function updateEnvFile(filePath: string, updates: { key: string; value: string }[]) {
  let content = '';
  if (fs.existsSync(filePath)) {
    content = fs.readFileSync(filePath, 'utf-8');
  }

  let added = 0;
  for (const item of updates) {
    if (!content.includes(`${item.key}=`)) {
      content += `${item.key}="${item.value}"\n`;
      added++;
    }
  }
  if (added > 0) {
    fs.writeFileSync(filePath, content, 'utf-8');
    console.log(`  ${CYAN}⚙️ Updated environment variables: .env (${added} entries)${RESET}`);
  }
}

function healSpecImports(projectRoot: string, specFiles: string[]) {
  const configPath = findConfigFilePath(projectRoot);
  if (!configPath) return;

  for (const filePath of specFiles) {
    if (!fs.existsSync(filePath)) continue;
    let content = fs.readFileSync(filePath, 'utf-8');
    let changed = false;

    // 1. Heal config imports
    // Matches: import { config } from '...'
    const configImportRegex = /(import\s+\{\s*config\s*\}\s+from\s+)(['"])(.*?)\2(;?)/g;
    content = content.replace(configImportRegex, (match, prefix, quote, importPath, suffix) => {
      const correctRelative = path.relative(path.dirname(filePath), configPath);
      let importConfigPath = correctRelative.replace(/\\/g, '/');
      if (importConfigPath.endsWith('.ts')) {
        importConfigPath = importConfigPath.substring(0, importConfigPath.length - 3);
      }
      if (!importConfigPath.startsWith('.') && !importConfigPath.startsWith('/')) {
        importConfigPath = './' + importConfigPath;
      }
      if (importPath !== importConfigPath) {
        changed = true;
        console.log(`  🔧 Healing config import in ${path.basename(filePath)}: from "${importPath}" to "${importConfigPath}"`);
        return `${prefix}${quote}${importConfigPath}${quote}${suffix}`;
      }
      return match;
    });

    // 2. Heal locator imports
    // Matches: import { LocatorsVarName } from '...'
    const resolvedLocators = resolveLocatorsPathForFile(filePath, projectRoot);
    const locatorImportRegex = /(import\s+\{\s*(\w*locators\w*)\s*\}\s+from\s+)(['"])(.*?)\3(;?)/gi;
    content = content.replace(locatorImportRegex, (match, prefix, varName, quote, importPath, suffix) => {
      const correctRelative = path.relative(path.dirname(filePath), resolvedLocators.path);
      let importLocatorsPath = correctRelative.replace(/\\/g, '/');
      if (importLocatorsPath.endsWith('.ts')) {
        importLocatorsPath = importLocatorsPath.substring(0, importLocatorsPath.length - 3);
      }
      if (!importLocatorsPath.startsWith('.') && !importLocatorsPath.startsWith('/')) {
        importLocatorsPath = './' + importLocatorsPath;
      }
      if (importPath !== importLocatorsPath) {
        changed = true;
        console.log(`  🔧 Healing locator import in ${path.basename(filePath)}: from "${importPath}" to "${importLocatorsPath}"`);
        return `${prefix}${quote}${importLocatorsPath}${quote}${suffix}`;
      }
      return match;
    });

    if (changed) {
      fs.writeFileSync(filePath, content, 'utf-8');
    }
  }
}

/**
 * Automator that spins up a live Playwright instance to discover missing CSS selectors on the site.
 * Fix Issue 1: accepts projectRoot and reads baseURL from config.ts instead of using a
 * hardcoded domain, making the function project-agnostic.
 */
async function discoverMissingLocatorsOnLiveSite(keys: string[], projectRoot: string): Promise<Map<string, string>> {
  const discovered = new Map<string, string>();
  let browser;
  try {
    // Resolve baseURL from the project's config.ts
    let baseUrl = 'http://localhost:3000';
    try {
      const configPath = findConfigFilePath(projectRoot);
      if (configPath && fs.existsSync(configPath)) {
        const configContent = fs.readFileSync(configPath, 'utf-8');
        const urlMatch = configContent.match(/baseURL:\s*(['"`])(.*?)\1/);
        if (urlMatch) baseUrl = urlMatch[2];
      }
    } catch (_) { /* keep default */ }

    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage();

    // Navigate to the project's own base URL (not hardcoded to thesouledstore.com)
    await page.goto(baseUrl);

    for (const key of keys) {
      // PDP Product main image / thumbnails
      if (key.includes('mainProductImage') || key.includes('mainImage') || key.includes('galleryImages') ||
        key.includes('galleryThumbnails') || key.includes('thumbnails')) {
        try {
          await page.waitForSelector('input#search', { timeout: 6000 });
          const searchBox = page.locator('input#search');
          await searchBox.fill('T-shirt');
          await searchBox.press('Enter');

          await page.waitForSelector('a[href*="/product/"]', { timeout: 6000 });
          await page.locator('a[href*="/product/"]').first().click();
          await page.waitForTimeout(3000);

          if (key.includes('mainProductImage') || key.includes('mainImage') || key.includes('galleryImages')) {
            const mainImgSelector = await page.evaluate(() => {
              const generateRobustSelector = (el: any) => {
                if (el.id && !/\d{4,}/.test(el.id)) return `#${el.id}`;
                if (el.getAttribute('data-testid')) return `[data-testid="${el.getAttribute('data-testid')}"]`;
                if (el.getAttribute('alt')) return `img[alt="${el.getAttribute('alt')}"]`;
                const classes = el.className.split(' ').filter((c: any) => c && !c.startsWith('gm-') && !c.startsWith('customFade') && !/^[0-9_-]+$/.test(c) && !/[a-f0-9]{8,}/.test(c));
                if (classes.includes('minProd')) return 'img.minProd:visible';
                if (classes.length > 0) return `img.${classes.join('.')}:visible`;
                return 'LOW CONFIDENCE: img.minProd';
              };

              const imgs = Array.from((globalThis as any).document.querySelectorAll('img'));
              const validImgs = imgs.map((img: any) => {
                const rect = img.getBoundingClientRect();
                return { el: img, area: rect.width * rect.height, class: img.className };
              }).filter((info: any) => info.area > 50000 && info.class.includes('minProd'));

              if (validImgs.length > 0) {
                validImgs.sort((a: any, b: any) => b.area - a.area);
                return generateRobustSelector(validImgs[0].el);
              }
              return null;
            });
            if (mainImgSelector) discovered.set(key, mainImgSelector);
          }

          if (key.includes('galleryThumbnails') || key.includes('thumbnails')) {
            const thumbSelector = await page.evaluate(() => {
              const doc = (globalThis as any).document;
              const dots = doc.querySelector('.VueCarousel-dot');
              if (dots) return '.VueCarousel-dot:visible';
              const slickDots = doc.querySelector('.slick-dots li');
              if (slickDots) return '.slick-dots li:visible';
              const mdImg = doc.querySelector('img.minProd');
              if (mdImg) return 'img.minProd:visible';
              return 'LOW CONFIDENCE: .VueCarousel-dot';
            });
            if (thumbSelector) discovered.set(key, thumbSelector);
          }
        } catch (e) { /* ignore */ }
      }
    }
  } catch (err: any) {
    console.warn(`   ⚠️ Live DOM inspection failed: ${err.message || err}`);
  } finally {
    if (browser) {
      await browser.close();
    }
  }
  return discovered;
}

main().catch((err) => {
  console.error('\n❌ An unexpected error occurred:', err);
  process.exit(1);
});