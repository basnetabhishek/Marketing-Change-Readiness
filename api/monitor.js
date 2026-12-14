import postgres from "postgres";

import { fetchPublicPage } from "./extract.js";
import { cronRequestAuthorized } from "../server/monitoring.js";
import { checkMonitoredSource } from "../server/monitoring-store.js";

const BATCH_SIZE = 5;

export async function monitorDueSources(sql, { fetchPage = fetchPublicPage, now = () => new Date() } = {}) {
  const sources = await sql`
    select id, user_id, company, product, title, mode, url, content_text, content_hash
    from public.sources
    where monitoring_enabled = true
      and source_type = 'webpage'
      and url is not null
    order by last_checked_at asc nulls first, created_at asc, id asc
    limit ${BATCH_SIZE}
  `;
  const results = [];

  for (const source of sources) {
    try {
      const checked = await checkMonitoredSource(sql, { sourceId: source.id, userId: source.user_id, requireMonitoring: true, fetchPage, now });
      results.push({ sourceId: source.id, status: checked.status, alertId: checked.alert?.id || null,
        severity: checked.alert?.severity || null, emailStatus: checked.alert?.email_status || "not_applicable" });
    } catch (error) {
      console.error("Monitoring persistence failed", { sourceId: source.id, message: String(error?.message || "Database error").slice(0, 300) });
      results.push({ sourceId: source.id, status: "error" });
    }
  }

  return results;
}

export default async function handler(req, res) {
  res.setHeader("cache-control", "no-store");
  if (req.method !== "GET") return res.status(405).json({ error: "Method not allowed." });
  if (!process.env.CRON_SECRET) return res.status(503).json({ error: "Scheduled monitoring is not configured." });
  if (!cronRequestAuthorized(req.headers.authorization)) return res.status(401).json({ error: "Unauthorized." });

  const databaseUrl = process.env.POSTGRES_URL_NON_POOLING || process.env.POSTGRES_URL || "";
  if (!databaseUrl) return res.status(503).json({ error: "The saved workspace database is not connected." });

  const sql = postgres(databaseUrl, { ssl: "require", max: 1, prepare: false, connect_timeout: 10, idle_timeout: 2 });
  try {
    const results = await monitorDueSources(sql);
    return res.status(200).json({ ok: true, checked: results.length, results });
  } catch (error) {
    console.error("Scheduled monitoring failed", error);
    return res.status(500).json({ error: "Scheduled monitoring could not complete." });
  } finally {
    await sql.end({ timeout: 2 });
  }
}
