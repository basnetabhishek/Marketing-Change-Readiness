import test from "node:test";
import assert from "node:assert/strict";
import { checkMonitoredSource } from "../server/monitoring-store.js";

const sourceId = "11111111-1111-4111-8111-111111111111";
const userId = "22222222-2222-4222-8222-222222222222";
const original = { id: sourceId, user_id: userId, company: "Acme", product: "Pro",
  title: "Offer", mode: "Webpage", source_type: "webpage", url: "https://example.com",
  content_text: "Pro costs $79.", content_hash: null, last_checked_at: null };
const change = { id: "33333333-3333-4333-8333-333333333333", company: "Acme", product: "Pro",
  kind: "price", old_value: "$79", new_value: "$99", status: "approved" };

function fakeDatabase({ ownerFound = true, stale = false, failAlert = false, emailEnabled = false } = {}) {
  const calls = [];
  let committed = false;
  let rolledBack = false;
  const tx = async (strings, ...params) => {
    const query = strings.join("?").replace(/\s+/g, " ").trim();
    calls.push({ query, params, transaction: true });
    if (query.startsWith("select * from public.sources")) return [stale ? { ...original, last_checked_at: "newer" } : original];
    if (query.startsWith("insert into public.source_snapshots")) return [{ id: "snapshot" }];
    if (query.startsWith("update public.sources")) return [{ ...original, content_text: "Pro still costs $79." }];
    if (query.startsWith("select email_enabled")) return [{ email_enabled: emailEnabled }];
    if (query.startsWith("select * from public.change_events")) return [change];
    if (query.startsWith("insert into public.monitoring_alerts")) {
      if (failAlert) throw new Error("alert insert failed");
      return [{ id: "alert", email_status: params[10], severity: "critical", snapshot_id: "snapshot" }];
    }
    throw new Error("Unexpected transactional query: " + query);
  };
  tx.json = value => value;
  const sql = async (strings, ...params) => {
    const query = strings.join("?").replace(/\s+/g, " ").trim();
    calls.push({ query, params, transaction: false });
    if (query.startsWith("select * from public.sources")) return ownerFound ? [original] : [];
    if (query.startsWith("select email from auth.users")) return [{ email: "test@example.com" }];
    if (query.startsWith("update public.monitoring_alerts")) return [{ id: "alert", email_status: params[0] }];
    throw new Error("Unexpected query: " + query);
  };
  sql.begin = async fn => {
    try { const result = await fn(tx); committed = true; return result; }
    catch (error) { rolledBack = true; throw error; }
  };
  return { sql, calls, get committed() { return committed; }, get rolledBack() { return rolledBack; } };
}

const fetchPage = async url => ({ finalUrl: url, text: "Pro still costs $79." });
const options = { sourceId, userId, fetchPage, now: () => new Date("2026-01-01T00:00:00Z") };

test("manual and scheduled checks bind source ownership and commit snapshot, source and alert together", async () => {
  const db = fakeDatabase();
  const result = await checkMonitoredSource(db.sql, options);
  assert.equal(result.status, "changed");
  assert.equal(result.alert.severity, "critical");
  assert.equal(db.committed, true);
  const writes = db.calls.filter(call => /^(insert|update)/.test(call.query));
  assert.equal(writes.length, 3);
  assert.ok(writes.every(call => call.transaction && call.params.includes(userId)));
  assert.ok(db.calls.filter(call => call.query.startsWith("select * from public.sources")).every(call => call.params.includes(userId)));
});

test("failed alert insertion rejects the entire transaction", async () => {
  const db = fakeDatabase({ failAlert: true });
  await assert.rejects(checkMonitoredSource(db.sql, options), /alert insert failed/);
  assert.equal(db.committed, false);
  assert.equal(db.rolledBack, true);
});

test("missing ownership stops before webpage fetch and stale checks never write", async () => {
  const missing = fakeDatabase({ ownerFound: false });
  const result = await checkMonitoredSource(missing.sql, { ...options, fetchPage: async () => { throw new Error("must not fetch"); } });
  assert.equal(result.status, "not_found");
  assert.equal(missing.calls.length, 1);
  const stale = fakeDatabase({ stale: true });
  assert.equal((await checkMonitoredSource(stale.sql, options)).status, "stale");
  assert.equal(stale.calls.some(call => /^(insert|update)/.test(call.query)), false);
});

test("fetch failure records an error without overwriting the content hash", async () => {
  const db = fakeDatabase();
  const result = await checkMonitoredSource(db.sql, { ...options, fetchPage: async () => { throw new Error("unavailable"); } });
  assert.equal(result.status, "error");
  assert.equal(result.error, "unavailable");
  assert.equal(db.committed, true);
  const update = db.calls.find(call => call.query.startsWith("update public.sources"));
  assert.doesNotMatch(update.query, /content_text|content_hash/);
});
