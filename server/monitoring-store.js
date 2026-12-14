import { buildMonitoringAlert, compareSnapshot, sendMonitoringAlertEmail } from "./monitoring.js";

export async function checkMonitoredSource(sql, { sourceId, userId, requireMonitoring = false, fetchPage, now = () => new Date(), sendEmail = sendMonitoringAlertEmail }) {
  // Direct database operations always bind the source to the authenticated owner
  // (manual) or the owner selected by the authorized cron (scheduled).
  const [original] = await sql`
    select * from public.sources
    where id = ${sourceId} and user_id = ${userId}
      and source_type = 'webpage' and url is not null
      and (not ${requireMonitoring} or monitoring_enabled)
  `;
  if (!original) return { status: "not_found" };
  const checkedAt = now().toISOString();
  let page, fetchError;
  try { page = await fetchPage(original.url); }
  catch (error) { fetchError = String(error?.message || "The webpage could not be checked.").slice(0, 500); }

  const saved = await sql.begin(async transaction => {
    const [source] = await transaction`
      select * from public.sources
      where id = ${sourceId} and user_id = ${userId}
        and source_type = 'webpage' and url is not null
        and (not ${requireMonitoring} or monitoring_enabled)
      for update
    `;
    if (!source) return { status: "not_found" };
    // A competing check may have changed the baseline during the fetch.
    if (source.url !== original.url || source.content_hash !== original.content_hash ||
        String(source.last_checked_at) !== String(original.last_checked_at)) return { status: "stale" };

    if (fetchError) {
      const [snapshot] = await transaction`
        insert into public.source_snapshots
          (source_id, user_id, fetch_status, changed, error_message, fetched_at)
        values (${source.id}, ${userId}, 'error', false, ${fetchError}, ${checkedAt})
        returning *
      `;
      const [updatedSource] = await transaction`
        update public.sources set last_checked_at = ${checkedAt}, monitor_error = ${fetchError}, status = 'Check failed'
        where id = ${source.id} and user_id = ${userId} returning *
      `;
      return { status: "error", error: fetchError, source: updatedSource, snapshot, alert: null };
    }

    const comparison = compareSnapshot(source.content_text, page.text, source.content_hash || "");
    const status = comparison.changed ? "changed" : "unchanged";
    const [snapshot] = await transaction`
      insert into public.source_snapshots
        (source_id, user_id, fetch_status, changed, content_hash, content_text, final_url, fetched_at)
      values (${source.id}, ${userId}, ${status}, ${comparison.changed}, ${comparison.currentHash}, ${page.text}, ${page.finalUrl}, ${checkedAt})
      returning *
    `;
    const [updatedSource] = await transaction`
      update public.sources set content_text = ${page.text}, url = ${page.finalUrl},
        content_hash = ${comparison.currentHash}, last_checked_at = ${checkedAt},
        last_changed_at = case when ${comparison.changed} then ${checkedAt}::timestamptz else last_changed_at end,
        monitor_error = null, status = ${comparison.changed ? "Changed" : "Ready"}
      where id = ${source.id} and user_id = ${userId} returning *
    `;
    let alert = null;
    if (comparison.changed) {
      const [preference] = await transaction`
        select email_enabled from public.monitoring_preferences where user_id = ${userId}
      `;
      const [change] = await transaction`
        select * from public.change_events
        where user_id = ${userId} and company = ${source.company} and product = ${source.product}
        order by (status = 'approved') desc, created_at desc, id asc limit 1
      `;
      const row = buildMonitoringAlert({ source: updatedSource, change: change || null,
        snapshotId: snapshot.id, createdAt: checkedAt, emailEnabled: Boolean(preference?.email_enabled) });
      [alert] = await transaction`
        insert into public.monitoring_alerts
          (user_id, source_id, snapshot_id, change_event_id, status, severity, title, detail, evidence, result, email_status, created_at)
        values (${userId}, ${row.source_id}, ${row.snapshot_id}, ${row.change_event_id}, ${row.status}, ${row.severity},
          ${row.title}, ${row.detail}, ${row.evidence}, ${transaction.json(row.result)}, ${row.email_status}, ${row.created_at})
        returning *
      `;
    }
    return { status, source: updatedSource, snapshot, alert };
  });

  // Email is deliberately outside the database transaction: failure must not
  // roll back the snapshot or incorrectly label the webpage check as failed.
  if (saved.alert?.email_status === "pending") {
    let emailStatus;
    try {
      const [account] = await sql`select email from auth.users where id = ${userId} limit 1`;
      emailStatus = (await sendEmail({ to: account?.email, alert: saved.alert })).status;
    } catch (error) {
      console.error("Monitoring alert email failed", { sourceId, message: String(error?.message || "Email failed").slice(0, 300) });
      emailStatus = "failed";
    }
    try {
      const [updated] = await sql`
        update public.monitoring_alerts set email_status = ${emailStatus}
        where id = ${saved.alert.id} and user_id = ${userId} returning *
      `;
      if (updated) saved.alert = updated;
    } catch {
      console.error("Could not persist monitoring email status", { sourceId });
      // The transaction has already committed. Keep the persisted pending status.
    }
  }
  return saved;
}
