# Marketing Change Readiness

[Open the live demo →](https://marketing-change-readiness.vercel.app)

**Python · JavaScript · Supabase · Retrieval evaluation · Evidence-constrained AI**

Find marketing claims that need review when a product offer changes. The application combines deterministic matching, optional AI review, and source quotes so a person can inspect each suggested change.

**Start with:** the demo, [retrieval evaluation](src/marketing_change_readiness/evaluation.py), and [evidence verification](server/ai-readiness.js). [Implementation map](UPGRADE_TREE.txt).

Marketing teams often leave stale claims behind when a price, promotion, or trial changes. A search for the literal old value misses formatting variants such as `79 dollars`, `25 percent`, or `one month`; broad search also creates noise from other products and plans.

The project pairs a deterministic candidate-retrieval core with an interactive operational dashboard and an optional evidence-constrained Smart Scan. It includes a labeled ten-asset corpus, three change events, an exact/keyword baseline, regex-based value normalization, product/plan scoping, bounded contextual AI verification, structured verification, and tests.

A lightweight five-view dashboard in `web/` provides an operational overview, evidence-source management, change-event creation, an evidence-backed review queue, and reusable scan history. Saved scans can be reopened or permanently deleted by their owner; deletion removes the related AI-generation record without removing evidence sources or monitoring alerts. The workspace begins empty: users can fetch a public landing-page URL, upload a marketing file, add an email draft, or paste other campaign copy. Visitors can then model price, promotion, trial duration, or introductory-APR period changes (duration only, not APR percentage rates). Weeks are treated as seven days and months as 30 days for deterministic duration matching; this is an approximation. Signed-in users can choose Smart Scan; browser-demo users retain the reproducible deterministic scan.

The public URL importer uses a small guarded Vercel function in `api/extract.js`; it accepts public HTML and text pages while rejecting private-network targets, non-web protocols, oversized responses, and excessive redirects. When Supabase is connected, accounts, sources, private file uploads, scan history, webpage snapshots, and monitoring alerts persist between visits. Database grants and row-level security restrict every record to its owner. Saved webpage sources can be checked on demand or enrolled in a daily Vercel Cron job; whitespace-only differences are ignored, meaningful visible-text changes are retained, and failures are shown without overwriting the last good evidence. Every changed page is automatically rescanned against the latest approved change event (or the latest scenario when no approved change exists), and the resulting evidence-backed alert appears in the dashboard. Without the cloud variables, the same app automatically remains a session-only browser demo. The Chase scenario is available only through the optional sample button.

## Saved workspace setup

The application expects one Supabase project for authentication, Postgres storage, and private document storage.

1. Connect a Supabase project to the Vercel project and enable it for Production and Preview.
2. Redeploy the application. The build applies pending migrations listed in `scripts/apply-cloud-migrations.mjs` in order and records each completed migration so later deployments do not repeat it.
3. Confirm that Vercel has `SUPABASE_URL`, `POSTGRES_URL`, and either `SUPABASE_ANON_KEY` or `SUPABASE_PUBLISHABLE_KEY` (the `NEXT_PUBLIC_` variants are also recognized).
4. Add a strong `CRON_SECRET` value in Vercel. Production schedules `/api/monitor` daily during the 08:00 UTC hour and checks up to five pages across the deployment, oldest checked first. This is a rolling queue, not a daily guarantee for every page; ten pages require roughly two runs.
5. Create a free GroqCloud API key from [Groq API Keys](https://console.groq.com/keys).
6. Add it to the Vercel project as a server-only environment variable named `GROQ_API_KEY` for Production and Preview, then redeploy. Never commit the key or prefix it with `NEXT_PUBLIC_`.

Both manual and scheduled checks commit snapshots, source updates, and alerts in one owner-scoped database transaction. Email delivery runs afterward and does not undo a saved check. The manual check requires the server-side Postgres connection already used by scheduled monitoring.

In-app monitoring alerts require no additional service. Optional email delivery is deliberately opt-in: connect Resend, set `RESEND_API_KEY` and a verified sender in `ALERT_EMAIL_FROM`, then users can turn on **Email alerts** in their own workspace. No email is sent merely because an account exists.

Never place a Supabase service-role key in the browser or commit it to the repository. Normal workspace requests use each signed-in user's access token so database policies remain active. Monitoring uses a server-side Postgres connection for atomic updates, explicitly filters every source by its owner, and uses the verified session user for manual checks.

## Test the live workflow

1. Sign in and add a public landing-page URL under **Sources**.
2. Select **Check now** to create the first timestamped snapshot.
3. Select **Enable monitoring** to include that page in the rolling automatic checks.
4. Save an approved change event for the same company and product.
5. When the visible page text changes, its status becomes **Changed**, the latest change is applied automatically, and a severity-based item appears under **Monitoring alerts**.
6. Open the alert to inspect the exact matched claim, or mark it reviewed when no action is required.
7. Choose **Smart Scan** for an additional contextual AI review of up to eight selected in-scope excerpts. It is not an embedding-based search across every saved source.

## How Smart Scan works

1. Product and plan rules exclude out-of-scope evidence before any model call.
2. The deterministic engine finds literal and normalized old-value matches.
3. The server loads up to 40 most recently saved in-scope sources. It prioritizes deterministic matches, then fills the remaining slots with the newest sources, up to eight total excerpts.
4. Groq's schema-constrained verifier performs contextual claim review on those selected excerpts and classifies each as affected, not affected, or uncertain. It must return an exact quote for any source it flags.
5. The server requires exactly one assessment per supplied source ID and validates flagged quotes against the excerpt actually sent. Missing, duplicate, unexpected, invalid or unsupported assessments trigger the deterministic fallback; deterministic matches are never removed by AI disagreement.
6. The generation ID, model, token usage, result, and error state are saved per user. AI-only failures return the deterministic safety net; invalid inputs and workspace/persistence failures return explicit errors.

Smart Scan uses Groq's production `openai/gpt-oss-20b` model and sends at most eight compact in-scope evidence excerpts. Source text is labeled as untrusted evidence, model output is schema-validated, and returned quotes are checked against the original saved text. The current production workflow does **not** generate embeddings or perform vector retrieval; the `source_embeddings` table is reserved for a future retrieval implementation and is not populated or queried by Smart Scan. Groq's free plan is rate-limited; when the limit is unavailable or exhausted, the app returns the deterministic safety net instead of blocking the scan.

Smart Scan reports its coverage: up to 40 sources receive deterministic scanning, up to eight receive AI review, and each AI excerpt is capped at 1,600 characters. If sources or text were omitted, the result is marked partial; the review-reduction metric is withheld for partial or fallback scans. A zero-candidate result does not establish that all marketing claims are unaffected.

## What the evaluation measures

- **Precision:** how many retrieved assets really need review.
- **Recall:** how many labeled affected assets were found.
- **Candidate count:** the average review queue per change.
- **Manual review reduction:** the share of the corpus excluded from review versus checking every asset.

The evaluation compares exact/keyword retrieval with scoped deterministic retrieval on ten labeled synthetic assets and three change events. It does not measure live LLM classification accuracy, semantic recall, hallucination rate, or production performance. The review-reduction metric is a candidate-queue reduction, not measured labor savings.

Metrics are micro-averaged across change events; candidate count and review reduction are event averages. Labels are in `src/marketing_change_readiness/datasets/labels.json`, separate from the retrieval logic.

### Optional live AI benchmark

The separate [synthetic AI fixture](tests-js/fixtures/ai-evaluation.json) covers indirect claims, unaffected thresholds, ambiguous copy, duration paraphrases, and prompt injection. Run `node scripts/evaluate-ai.mjs` with a server-side `GROQ_API_KEY` set to make live model calls and report classification accuracy, review precision/recall, evidence validation failures, latency, and usage. Failed cases are reported rather than omitted. This is an exploratory benchmark with hand-labeled synthetic claims, not a representative production evaluation. It is not part of the deployment build and no live AI scores are claimed here.

## Continuous integration

GitHub Actions runs the Python evaluator tests and the Node.js build/tests on pull requests and pushes to `main` or `fix/**`. The workflow does not receive production credentials or run the optional live Groq benchmark. The review queue preserves point-in-time results; changes to saved evidence require an explicit new scan.

## Run it

Python 3.10 or newer is required for the evaluator. The web build requires Node.js 22 or newer and npm.

```bash
python -m pip install -e .
python -m unittest discover -s tests -v
marketing-readiness-eval
npm ci
npm run build
```

`npm run build` runs web-data checks and JavaScript tests. When a Postgres connection variable is set, it also applies pending database migrations; without one, migrations are skipped.

For machine-readable results:

```bash
marketing-readiness-eval --json
```

Regenerate the dashboard report after changing the corpus or evaluator:

```bash
marketing-readiness-eval --output web/report.json
```

## Project shape

```text
src/marketing_change_readiness/
  datasets/       labeled assets, changes, and expected matches
  normalization.py  deterministic value parsing
  retrieval.py      baseline, scope rules, deterministic retrieval
  evaluation.py     metrics and comparison runner
tests/             normalization, scoping, retrieval, and metric tests
api/analyze.js     authenticated bounded retrieval and structured verification
server/ai-readiness.js  bounded source selection, evidence validation, and deterministic/AI merge rules
supabase/migrations/    private workspace, monitoring, embeddings, and AI-generation history
```

The Python `Retriever` callable boundary remains the reproducible evaluation interface. The production Smart Scan is additive: deterministic results stay independently testable, and AI failures cannot remove literal old-value matches.
