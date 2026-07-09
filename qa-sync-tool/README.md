# Playwright QA Sync Tool

A standalone TypeScript utility that keeps your Playwright E2E tests in perfect synchronization with a Requirements Document using Gemini AI.

It scans your project for requirements (Markdown, Text, or Word `.docx`), parses your existing test spec files, checks for gaps, proposes code/file changes, and verifies the suite automatically.

---

## 📂 Standalone Project Directory Layout

Place the `qa-sync-tool/` folder in the root directory of your Playwright project:

```text
my-playwright-project/
├── .env                           # Contains GEMINI_API_KEY
├── config.ts                      # Project target URLs and configurations
├── Locators.ts                    # CSS Selectors / Locators dictionary
├── Requirements.docx              # Your active Requirements Document
├── tests/                         # Playwright test specs directory
│   ├── bag.spec.ts
│   ├── footer.spec.ts
│   └── navigation.spec.ts
└── qa-sync-tool/                  # 🛠️ The Sync Tool Module
    ├── index.ts                   # CLI entry point / execution orchestrator
    ├── testScanner.ts             # File system scanner & brace code parser
    ├── aiAnalyzer.ts              # AI analyzer & response handler
    └── README.md                  # This guide
```

---

## 🛠️ Installation & Setup

### Step 1: Install Dependencies
Install the required dependencies in the **project root directory**:
```bash
npm install
```

### Step 2: Configure Environment Variables
Create a `.env` file in the **project root directory**:
```env
GEMINI_API_KEY="your-gemini-api-key"
```

---

## 🚀 How to Run the Tool

Run the tool using `npx ts-node` from the **project root directory**:

```bash
npx ts-node qa-sync-tool/index.ts
```

### What the tool does when run:
1. **Scans the Project**: Detects the requirements document (supporting `.docx`, `.md`, `.txt`) and all Playwright spec files (`tests/**/*.spec.ts`).
2. **AI Coverage Analysis**: Compares the list of requirements with existing test titles and code mapping comments.
3. **Presents Action Plan**: Groups suggestions into:
   - **NEW**: Requirements in the document that are missing from the test scripts.
   - **MODIFIED**: Mapped tests that have discrepancies or need updates.
   - **DELETED**: Orphan tests on disk that are no longer in the requirements document.
4. **Applies Changes (With Approval)**: Prompts for confirmation (Y/N) before applying deletions, modifications, or adding new tests to the correct spec files.
5. **Autoverification Run**: Automatically runs `npx playwright test --headed` using your workspace configuration once the suite is fully synchronized.

---

## 📝 Syntax & Code Mapping Guidelines

### 1. Requirements Document Format
The tool parses requirements matching standard ID prefixes (like `FR-XX` or `TS-XX`) followed by a title and descriptions:
```text
FR-01: Verify homepage loads successfully
The system should load the homepage successfully.

TS-01: Verify homepage loads successfully
1. Navigate to baseURL.
2. Validate title.
```

### 2. Test Mapping Comments
To map a Playwright test block to a requirement, ensure the test contains a comment mapping the IDs:
```typescript
test('TS-01: Verify homepage loads successfully', async ({ page }) => {
  // FR-01 / TS-01
  await page.goto(config.baseURL, { waitUntil: 'domcontentloaded' });
  await expect(page).toHaveTitle(/My Store/i);
});
```
*If a test case exists in the code but its ID does not exist in the requirement document, the tool classifies it as an **orphan** and suggests its removal.*
