import test from "node:test";
import assert from "node:assert/strict";
import { createAnalyzeHandler } from "../api/analyze.js";

const userId = "11111111-1111-4111-8111-111111111111";
const scanId = "22222222-2222-4222-8222-222222222222";
const sourceRows = [
  { id: "a", company: "Acme", product: "Pro", title: "Price", mode: "Webpage", content_text: "Acme Pro costs $79." },
  { id: "b", company: "Acme", product: "Pro", title: "Threshold", mode: "Email", content_text: "Acme Pro costs under $80." },
];
const assessments = [
  { sourceId: "a", impact: "affected", confidence: 0.9, evidenceQuote: "$79" },
  { sourceId: "b", impact: "affected", confidence: 0.8, evidenceQuote: "under $80" },
];
const validChange = { company: "Acme", product: "Pro", kind: "price", oldValue: "$79", newValue: "$99", status: "scenario" };

async function invoke({ change = validChange, rows = sourceRows, output = assessments, generationError, failWrite = false, signedIn = true } = {}) {
  const calls = [];
  const handler = createAnalyzeHandler({
    sessionFor: async () => signedIn ? { user: { id: userId }, token: "fake" } : null,
    request: async (path, token, options = {}) => {
      calls.push({ path, token, options });
      if (path.startsWith("sources?")) return { ok: true, data: rows };
      if (path.startsWith("ai_generations") && options.method === "PATCH" && failWrite) return { ok: false, status: 503, data: {} };
      return { ok: true, status: 200, data: {} };
    },
    generate: async () => {
      calls.push({ model: true });
      if (generationError) throw new Error("test provider unavailable");
      return { output: { candidates: output }, usage: {} };
    },
  });
  const response = { setHeader() {}, end(body) { this.body = JSON.parse(body); } };
  await handler({ method: "POST", headers: { origin: "https://demo.test", host: "demo.test", "x-forwarded-proto": "https" },
    body: { scanId, change } }, response);
  return { response, calls };
}

test("invalid input returns 400 before database or model calls", async () => {
  const { response, calls } = await invoke({ change: { ...validChange, oldValue: "unknown" } });
  assert.equal(response.statusCode, 400);
  assert.equal(calls.length, 0);
});

test("unauthenticated requests do not read evidence", async () => {
  const { response, calls } = await invoke({ signedIn: false });
  assert.equal(response.statusCode, 401);
  assert.equal(calls.length, 0);
});

test("complete AI review retains exact and contextual candidates", async () => {
  const { response } = await invoke();
  assert.equal(response.statusCode, 200);
  assert.equal(response.body.result.aiStatus, "complete");
  assert.equal(response.body.result.candidateCount, 2);
});

test("missing assessment and provider errors preserve deterministic evidence and report incomplete coverage", async () => {
  for (const options of [{ output: [assessments[0]] }, { generationError: true }]) {
    const { response, calls } = await invoke(options);
    assert.equal(response.statusCode, 200);
    assert.equal(response.body.result.scanMode, "deterministic_fallback");
    assert.equal(response.body.result.candidateCount, 1);
    assert.equal(response.body.result.reviewReduction, null);
    assert.equal(response.body.result.coverage.aiAssessed, 0);
    assert.ok(calls.some(call => call.options?.body?.status === "error"));
  }
});

test("bounded source and excerpt coverage is explicitly partial", async () => {
  const rows = [...sourceRows, ...Array.from({ length: 39 }, (_, i) => ({
    id: "extra-" + i, company: "Acme", product: "Pro", title: "Other", mode: "Email", content_text: "x".repeat(1601),
  }))];
  const output = [...assessments, ...rows.slice(2,8).map(row => ({ sourceId: row.id, impact: "not_affected", confidence: 0.5, evidenceQuote: "" }))];
  const { response } = await invoke({ rows, output });
  assert.equal(response.statusCode, 200);
  assert.equal(response.body.result.aiStatus, "partial");
  assert.equal(response.body.result.coverage.sourceLimitReached, true);
  assert.equal(response.body.result.coverage.aiAssessed, 8);
  assert.equal(response.body.result.coverage.aiTruncatedSources, 6);
  assert.equal(response.body.result.reviewReduction, null);
});

test("successful inference with failed persistence returns an explicit error", async () => {
  const { response } = await invoke({ failWrite: true });
  assert.equal(response.statusCode, 503);
  assert.match(response.body.error, /could not be saved/);
});
