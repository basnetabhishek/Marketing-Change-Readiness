import { dataRequest, getSession, json, readJson, sameOriginRequest, storageRequest } from "../server/supabase.js";
import { fetchPublicPage } from "./extract.js";
import postgres from "postgres";
import { checkMonitoredSource } from "../server/monitoring-store.js";
import { alertFromRow, changeFromRow, decodeUpload, extractUploadText, snapshotFromRow, sourceFromRow, validateAlertReview, validateChange, validateHistoryDelete, validateMonitoring, validateSource } from "../server/workspace.js";

function databaseError(result) {
  return result.data?.message || result.data?.hint || "The workspace database request failed.";
}

function safeFileName(value) {
  return String(value || "file").replace(/[^a-zA-Z0-9._-]+/g, "-").slice(0, 180);
}

export default async function handler(req, res) {
  if (["POST", "DELETE"].includes(req.method) && !sameOriginRequest(req)) return json(res, 403, { error: "Cross-site request blocked." });
  let session;
  try { session = await getSession(req, res); }
  catch { return json(res, 503, { error: "Authentication service unavailable." }); }
  if (!session) return json(res, 401, { error: "Sign in to use the saved workspace." });

  try {
    if (req.method === "GET") {
      const [sourcesResult, historyResult, snapshotsResult, alertsResult, preferencesResult] = await Promise.all([
        dataRequest("sources?select=*&order=created_at.asc", session.token),
        dataRequest("change_events?select=*&order=created_at.desc&limit=100", session.token),
        dataRequest("source_snapshots?select=id,source_id,fetch_status,changed,final_url,error_message,fetched_at&order=fetched_at.desc&limit=100", session.token),
        dataRequest("monitoring_alerts?select=*&order=created_at.desc&limit=100", session.token),
        dataRequest("monitoring_preferences?select=email_enabled&limit=1", session.token),
      ]);
      if (!sourcesResult.ok) return json(res, sourcesResult.status, { error: databaseError(sourcesResult) });
      if (!historyResult.ok) return json(res, historyResult.status, { error: databaseError(historyResult) });
      if (!snapshotsResult.ok) return json(res, snapshotsResult.status, { error: databaseError(snapshotsResult) });
      if (!alertsResult.ok) return json(res, alertsResult.status, { error: databaseError(alertsResult) });
      if (!preferencesResult.ok) return json(res, preferencesResult.status, { error: databaseError(preferencesResult) });
      return json(res, 200, {
        sources: sourcesResult.data.map(sourceFromRow),
        history: historyResult.data.map(changeFromRow),
        monitoringHistory: snapshotsResult.data.map(snapshotFromRow),
        alerts: alertsResult.data.map(alertFromRow),
        preferences: {
          emailAlertsEnabled: Boolean(preferencesResult.data?.[0]?.email_enabled),
          emailAlertsAvailable: Boolean(process.env.RESEND_API_KEY && process.env.ALERT_EMAIL_FROM),
        },
      });
    }

    if (req.method === "DELETE") {
      const searchParams = new URL(req.url, "https://local.invalid").searchParams;
      const historyId = searchParams.get("historyId");
      if (historyId) {
        const id = validateHistoryDelete(historyId);
        const existing = await dataRequest(`change_events?id=eq.${encodeURIComponent(id)}&select=id`, session.token);
        if (!existing.ok) return json(res, existing.status, { error: databaseError(existing) });
        if (!existing.data?.[0]) return json(res, 404, { error: "Saved scan not found." });
        const generations = await dataRequest(`ai_generations?scan_id=eq.${encodeURIComponent(id)}`, session.token, { method: "DELETE" });
        if (!generations.ok) return json(res, generations.status, { error: databaseError(generations) });
        const deleted = await dataRequest(`change_events?id=eq.${encodeURIComponent(id)}`, session.token, { method: "DELETE" });
        if (!deleted.ok) return json(res, deleted.status, { error: databaseError(deleted) });
        return json(res, 200, { ok: true, historyId: id });
      }
      const id = searchParams.get("sourceId");
      if (!/^[0-9a-f-]{36}$/i.test(id || "")) return json(res, 400, { error: "Invalid source identifier." });
      const existing = await dataRequest(`sources?id=eq.${encodeURIComponent(id)}&select=file_path`, session.token);
      if (!existing.ok) return json(res, existing.status, { error: databaseError(existing) });
      const deleted = await dataRequest(`sources?id=eq.${encodeURIComponent(id)}`, session.token, { method: "DELETE" });
      if (!deleted.ok) return json(res, deleted.status, { error: databaseError(deleted) });
      const path = existing.data?.[0]?.file_path;
      if (path?.startsWith(`${session.user.id}/${id}/`)) {
        try {
          const cleanup = await storageRequest(path, session.token, { method: "DELETE" });
          if (!cleanup.ok) console.error("Evidence file cleanup failed", { sourceId: id, status: cleanup.status });
        } catch { console.error("Evidence file cleanup failed", { sourceId: id }); }
      }
      return json(res, 200, { ok: true });
    }

    if (req.method !== "POST") return json(res, 405, { error: "Method not allowed." });
    const body = await readJson(req);

    if (body.action === "setEmailAlerts") {
      const enabled = body.enabled === true;
      if (enabled && (!process.env.RESEND_API_KEY || !process.env.ALERT_EMAIL_FROM)) {
        return json(res, 409, { error: "Email delivery is not connected yet. In-app monitoring alerts remain active." });
      }
      const result = await dataRequest("monitoring_preferences?on_conflict=user_id", session.token, {
        method: "POST",
        body: { user_id: session.user.id, email_enabled: enabled, updated_at: new Date().toISOString() },
        prefer: "resolution=merge-duplicates,return=representation",
      });
      if (!result.ok) return json(res, result.status, { error: databaseError(result) });
      return json(res, 200, { preferences: {
        emailAlertsEnabled: Boolean(result.data?.[0]?.email_enabled),
        emailAlertsAvailable: Boolean(process.env.RESEND_API_KEY && process.env.ALERT_EMAIL_FROM),
      } });
    }

    if (body.action === "reviewAlert") {
      const alert = validateAlertReview(body);
      const result = await dataRequest(`monitoring_alerts?id=eq.${encodeURIComponent(alert.id)}`, session.token, {
        method: "PATCH",
        body: { status: "reviewed", reviewed_at: new Date().toISOString() },
        prefer: "return=representation",
      });
      if (!result.ok) return json(res, result.status, { error: databaseError(result) });
      if (!result.data?.[0]) return json(res, 404, { error: "Monitoring alert not found." });
      return json(res, 200, { alert: alertFromRow(result.data[0]) });
    }

    if (body.action === "setMonitoring") {
      const setting = validateMonitoring(body);
      const existing = await dataRequest(`sources?id=eq.${encodeURIComponent(setting.id)}&select=*`, session.token);
      if (!existing.ok) return json(res, existing.status, { error: databaseError(existing) });
      const source = existing.data?.[0];
      if (!source) return json(res, 404, { error: "Evidence source not found." });
      if (setting.enabled && (source.source_type !== "webpage" || !source.url)) {
        return json(res, 400, { error: "Automatic monitoring is available for public webpage sources." });
      }
      const result = await dataRequest(`sources?id=eq.${encodeURIComponent(setting.id)}`, session.token, {
        method: "PATCH", body: { monitoring_enabled: setting.enabled }, prefer: "return=representation",
      });
      if (!result.ok) return json(res, result.status, { error: databaseError(result) });
      return json(res, 200, { source: sourceFromRow(result.data[0]) });
    }

    if (body.action === "checkSource") {
      const setting = validateMonitoring(body);
      const databaseUrl = process.env.POSTGRES_URL_NON_POOLING || process.env.POSTGRES_URL || "";
      if (!databaseUrl) return json(res, 503, { error: "The monitoring database is not connected." });
      const sql = postgres(databaseUrl, { ssl: "require", max: 1, prepare: false, connect_timeout: 5, idle_timeout: 2 });
      try {
        const checked = await checkMonitoredSource(sql, {
          sourceId: setting.id, userId: session.user.id, fetchPage: fetchPublicPage,
        });
        if (checked.status === "not_found") return json(res, 404, { error: "A monitored webpage source was not found." });
        if (checked.status === "stale") return json(res, 409, { error: "Another check updated this source. Try again." });
        if (checked.status === "error") return json(res, 422, { error: checked.error });
        return json(res, 200, { source: sourceFromRow(checked.source), snapshot: snapshotFromRow(checked.snapshot),
          alert: checked.alert ? alertFromRow(checked.alert) : null });
      } catch (error) {
        console.error("Manual monitoring persistence failed", { sourceId: setting.id, message: String(error?.message || "Database error").slice(0, 300) });
        return json(res, 503, { error: "Unable to save the monitoring check. The last good evidence is unchanged unless another check updated it." });
      } finally {
        await sql.end({ timeout: 2 }).catch(() => null);
      }
    }

    if (body.action === "saveChange") {
      const row = validateChange(body, session.user.id);
      const result = await dataRequest("change_events", session.token, { method: "POST", body: row, prefer: "return=representation" });
      if (!result.ok) return json(res, result.status, { error: databaseError(result) });
      return json(res, 201, { item: changeFromRow(result.data[0]) });
    }

    if (body.action === "uploadSource") {
      const upload = decodeUpload(body.file);
      const extracted = await extractUploadText(upload.bytes, upload.fileName);
      const source = { ...body.source, text: extracted, fileName: upload.fileName, mimeType: upload.mimeType };
      const path = `${session.user.id}/${source.id}/${safeFileName(upload.fileName)}`;
      const row = validateSource({ ...source, filePath: path }, session.user.id);
      const uploaded = await storageRequest(path, session.token, { bytes: upload.bytes, contentType: upload.mimeType });
      if (!uploaded.ok) return json(res, uploaded.status, { error: uploaded.data?.message || "The evidence file could not be stored." });
      const result = await dataRequest("sources", session.token, { method: "POST", body: row, prefer: "return=representation" });
      if (!result.ok) {
        await storageRequest(path, session.token, { method: "DELETE" }).catch(() => null);
        return json(res, result.status, { error: databaseError(result) });
      }
      return json(res, 201, { source: sourceFromRow(result.data[0]) });
    }

    if (body.action === "saveSource") {
      const row = validateSource({ ...body.source, filePath: null, fileName: null, mimeType: null }, session.user.id);
      const result = await dataRequest("sources", session.token, { method: "POST", body: row, prefer: "return=representation" });
      if (!result.ok) return json(res, result.status, { error: databaseError(result) });
      return json(res, 201, { source: sourceFromRow(result.data[0]) });
    }

    return json(res, 400, { error: "Unknown workspace action." });
  } catch (error) {
    return json(res, error.statusCode || 400, { error: error.message || "Workspace request failed." });
  }
}
