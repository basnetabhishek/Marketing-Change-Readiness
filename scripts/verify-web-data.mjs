import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import extractHandler, { extractReadableText, isPrivateAddress } from "../api/extract.js";
import { buildMonitoringAlert, compareSnapshot, cronRequestAuthorized } from "../server/monitoring.js";
import { mergeVerifiedCandidates, verifiedEvidence } from "../server/ai-readiness.js";
import { extractValues, parseAssets, scanAssets } from "../web/engine.js";

for (const target of [new URL("../web/app.js", import.meta.url), new URL("../web/engine.js", import.meta.url), new URL("../api/extract.js", import.meta.url), new URL("../api/monitor.js", import.meta.url), new URL("../api/analyze.js", import.meta.url), new URL("../server/monitoring.js", import.meta.url), new URL("../server/ai-readiness.js", import.meta.url)]) {
  const check = spawnSync(process.execPath, ["--check", fileURLToPath(target)], { encoding: "utf8" });
  if (check.status !== 0) throw new Error(`JavaScript syntax check failed:\n${check.stderr}`);
}

const report = JSON.parse(await readFile(new URL("../web/report.json", import.meta.url), "utf8"));
if (!report.corpus_size || !Array.isArray(report.strategies) || report.strategies.length < 2) {
  throw new Error("web/report.json is missing required evaluation data");
}
console.log(`Verified report for ${report.corpus_size} assets and ${report.strategies.length} strategies.`);

const assets = parseAssets("Acme | Pro | Email | Pro costs 79 dollars.\nRival | Pro | Page | Pro costs $79.");
const scan = scanAssets({ assets, product: "Acme", plan: "Pro", kind: "price", oldValue: "$79" });
if (scan.candidateCount !== 1 || scan.candidates[0].evidence !== "79 dollars") {
  throw new Error("Interactive scanner failed its deterministic retrieval check");
}
if (extractValues("one-month trial", "trial")[0]?.amount !== 30) {
  throw new Error("Interactive scanner failed duration normalization");
}
const aprAssets = [{ id: "apr-1", product: "Chase", plan: "Freedom Flex", title: "Offer", text: "0% intro APR for the first fifteen months." }];
const aprScan = scanAssets({ assets: aprAssets, product: "Chase", plan: "Freedom Flex", kind: "intro_apr", oldValue: "15 months" });
if (aprScan.candidateCount !== 1 || aprScan.candidates[0].evidence !== "fifteen months") {
  throw new Error("Interactive scanner failed intro APR normalization");
}
console.log("Verified interactive deterministic scanner.");

const extractedPage = extractReadableText('<title>Offer</title><script>bad()</script><main>Save <strong>25 percent</strong> today.<div hidden>15 months</div>&#x110000;</main>');
if (extractedPage.title !== "Offer" || extractedPage.text.includes("bad()") || extractedPage.text.includes("15 months") || !extractedPage.text.includes("25 percent") || !extractedPage.text.includes("&#x110000;")) {
  throw new Error("Webpage evidence extraction failed its inert-text check");
}
const hiddenVoid = extractReadableText('<img aria-hidden="true" src="icon.svg"><embed src="x"><input hidden><main>Our plan costs $79.</main>');
if (!hiddenVoid.text.includes("Our plan costs $79.")) throw new Error("Hidden void elements swallowed following visible evidence.");
for (const address of ["127.0.0.1", "10.0.0.1", "100.64.0.1", "169.254.169.254", "0:0:0:0:0:0:0:1", "fc00::1", "fe80::1", "::ffff:7f00:1"]) {
  if (!isPrivateAddress(address)) throw new Error(`Private address was not blocked: ${address}`);
}
if (isPrivateAddress("8.8.8.8") || isPrivateAddress("2606:4700:4700::1111")) {
  throw new Error("Public URL safety checks are not behaving as expected");
}

let handlerResult;
const mockResponse = {
  statusCode: 200,
  setHeader() {},
  status(code) { this.statusCode = code; return this; },
  json(payload) { handlerResult = { status: this.statusCode, payload }; return handlerResult; },
};
await extractHandler({ method: "POST", headers: { origin: "https://demo.test", host: "demo.test", "content-length": "30" }, body: { url: "file:///private.txt" }, socket: {} }, mockResponse);
if (handlerResult?.status !== 422 || !handlerResult.payload.error.includes("http")) {
  throw new Error("Webpage endpoint failed to reject a non-web URL");
}

const indexHtml = await readFile(new URL("../web/index.html", import.meta.url), "utf8");
const appJs = await readFile(new URL("../web/app.js", import.meta.url), "utf8");
for (const marker of ['value="webpage"', 'value="file"', 'value="email"', 'value="paste"', 'id="sources-empty"']) {
  if (!indexHtml.includes(marker)) throw new Error(`Source ingestion UI is missing ${marker}`);
}
if (!appJs.includes("let sources = []") || !appJs.includes('fetch("/api/extract"')) {
  throw new Error("The live workspace must start empty and support webpage extraction");
}
console.log("Verified empty-state source ingestion and webpage safety helpers.");

const migration = await readFile(new URL("../supabase/migrations/202608300001_saved_workspaces.sql", import.meta.url), "utf8");
const monitoringMigration = await readFile(new URL("../supabase/migrations/202608310001_scheduled_monitoring.sql", import.meta.url), "utf8");
const aiMigration = await readFile(new URL("../supabase/migrations/202609010001_ai_readiness.sql", import.meta.url), "utf8");
const alertsMigration = await readFile(new URL("../supabase/migrations/202609020001_monitoring_alerts.sql", import.meta.url), "utf8");
const historyDeletionMigration = await readFile(new URL("../supabase/migrations/202609020002_history_deletion.sql", import.meta.url), "utf8");
const vercelConfig = JSON.parse(await readFile(new URL("../vercel.json", import.meta.url), "utf8"));
if (!appJs.includes("refreshAuthState") || !indexHtml.includes('data-panel="history"')) {
  throw new Error("Saved workspace UI is incomplete");
}
if (!migration.includes("enable row level security") || !migration.includes("auth.uid()")) {
  throw new Error("Saved workspace ownership rules are missing");
}
console.log("Verified saved workspace interface and ownership migration.");

if (!appJs.includes("data-toggle-monitor") || !appJs.includes("data-check-source") || !indexHtml.includes("Last checked")) {
  throw new Error("Automatic monitoring controls are missing from the dashboard");
}
if (!monitoringMigration.includes("source_snapshots") || !monitoringMigration.includes("sources_update_own")) {
  throw new Error("Monitoring snapshot ownership rules are missing");
}
if (vercelConfig.crons?.[0]?.path !== "/api/monitor" || vercelConfig.crons?.[0]?.schedule !== "0 8 * * *") {
  throw new Error("The daily monitoring schedule is not configured");
}
if (!compareSnapshot("Price is $79", "Price is $99").changed || !cronRequestAuthorized("Bearer test", "test")) {
  throw new Error("Monitoring change detection or cron authorization failed");
}
const automaticAlert = buildMonitoringAlert({
  source: { id: "source", user_id: "user", company: "Chase", product: "Freedom Flex", title: "APR page", mode: "Webpage", url: "https://example.com", content_text: "0% intro APR for 15 months." },
  change: { id: "change", company: "Chase", product: "Freedom Flex", kind: "intro_apr", old_value: "15 months", new_value: "18 months", status: "approved" },
  snapshotId: "snapshot",
});
if (automaticAlert.severity !== "critical" || automaticAlert.evidence !== "15 months" || !alertsMigration.includes("monitoring_preferences")) {
  throw new Error("Changed-page automatic rescanning or alert ownership is incomplete");
}
if (!indexHtml.includes('id="alert-list"') || !appJs.includes("data-review-alert") || !appJs.includes("refreshMonitoringFeed")) {
  throw new Error("Monitoring alert center is missing from the dashboard");
}
if (!appJs.includes("data-delete-history") || !historyDeletionMigration.includes("ai_generations_delete_own")) {
  throw new Error("Account-scoped history deletion is incomplete");
}
console.log("Verified scheduled monitoring, snapshot ownership, and dashboard controls.");

if (!indexHtml.includes('value="smart"') || !indexHtml.includes('id="review-method"') || !appJs.includes("runSmartScan")) {
  throw new Error("Smart Scan controls or results are missing from the dashboard");
}
if (!aiMigration.includes("ai_generations") || !aiMigration.includes("source_embeddings") || !aiMigration.includes("auth.uid()")) {
  throw new Error("AI generation or embedding ownership rules are missing");
}
const smartResult = mergeVerifiedCandidates({
  deterministicCandidates: [],
  aiReviewSources: [{ id: "smart-1", text: "Save about a quarter.", title: "Ad" }],
  assessments: [{ sourceId: "smart-1", impact: "affected", confidence: 0.8, evidenceQuote: "about a quarter", explanation: "Equivalent claim.", recommendedAction: "Review." }],
  corpusSize: 2,
});
if (smartResult.candidateCount !== 1 || !verifiedEvidence("Save about a quarter.", "about a quarter")) {
  throw new Error("Smart Scan evidence validation failed");
}
console.log("Verified bounded contextual review, evidence-constrained AI results, and persisted generation history.");
