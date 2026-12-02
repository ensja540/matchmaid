// Low response rate notices.
//
// Search cards show "N% response rate" once a cleaner has had enough enquiries
// (see /api/match). When that number drops under the threshold, the cleaner is
// told - what it is, that customers see it and that it moves them down search,
// and that any reply (even a decline) counts.
//
// The rate here MUST be the rate on the card, so the numbers come from the
// server's own rankingSignals() - passed in rather than re-implemented, so the
// two cannot drift apart.
//
// It is the cleaner's public number, so this is a service notice: it does not
// honour nudge_opt_out (the same call as the under-floor notice). The cadence
// limit is what keeps it from nagging.
//
// Shared by /api/tasks/response-rate-notices (daily, in enquiry-chasers.yml).
// Dry run unless send is true.
import { query } from './db.js';
import { emailEnabled, sendLowResponseRateEmail } from './email.js';
import { sendPush, logNotification, notifyChannel } from './push.mjs';
import { RANKING } from './ranking.mjs';

export const LOW_RESPONSE_KIND = 'low_response_rate';

export const RESPONSE_NOTICES = {
  belowPct: 50, //       notify when the shown rate is under this
  minEnquiries: 3, //    same floor as the card: below it, no rate is shown at all
  everyDays: 14, //      at most one notice per cleaner per this many days
};

// rankingSignals: (cleanerIds) => Map<id, { enquiries, replied, unactioned }>
export async function findLowResponders({ rankingSignals, notAdminSql = 'true', cfg = RESPONSE_NOTICES }) {
  const { rows } = await query(
    `select cp.id, u.id as user_id, u.email, u.country,
            coalesce(nullif(cp.business_name, ''), u.full_name) as name,
            exists (select 1 from notification_log n
                     where n.user_id = u.id and n.kind = $1 and n.status = 'sent'
                       and n.created_at > now() - make_interval(days => $2)) as recently_told
       from cleaner_profiles cp
       join users u on u.id = cp.user_id
      where cp.listing_status = 'active' and u.status = 'active' and u.removed_at is null
        and ${notAdminSql}`,
    [LOW_RESPONSE_KIND, cfg.everyDays]
  );
  const signals = await rankingSignals(rows.map((r) => r.id));
  const out = [];
  for (const r of rows) {
    const s = signals.get(r.id);
    if (!s || s.enquiries < cfg.minEnquiries) continue;
    const rate = Math.round((100 * s.replied) / s.enquiries);
    if (rate >= cfg.belowPct) continue;
    out.push({
      userId: r.user_id, email: r.email, name: r.name, country: r.country,
      rate, replied: s.replied, enquiries: s.enquiries, waiting: s.unactioned || 0,
      status: r.recently_told ? 'cooling' : 'due',
    });
  }
  return out;
}

export async function sendLowResponseNotices({ send = false, rankingSignals, notAdminSql }) {
  const all = await findLowResponders({ rankingSignals, notAdminSql });
  const due = all.filter((r) => r.status === 'due');
  const report = { dryRun: !send, found: all.length, due: due.length, sent: 0, failed: [], cleaners: all };
  if (!send || !due.length) return report;
  if (!emailEnabled()) return { ...report, error: 'RESEND_API_KEY is not set, so nothing would be delivered.' };

  for (const r of due) {
    const res = await sendLowResponseRateEmail({
      to: r.email, name: r.name, rate: r.rate, replied: r.replied, enquiries: r.enquiries,
      days: RANKING.responsiveness.windowDays, waiting: r.waiting, country: r.country,
    });
    const ok = !!(res && res.ok);
    // The "sent" row is also the cadence record for RESPONSE_NOTICES.everyDays.
    await logNotification({ userId: r.userId, channel: 'email', kind: LOW_RESPONSE_KIND, status: ok ? 'sent' : 'failed', detail: ok ? null : res?.error });
    if (!ok) { report.failed.push(r.email); continue; }
    report.sent++;
    if ((await notifyChannel(r.userId)) !== 'email') {
      await sendPush(r.userId, {
        title: 'Match Maid',
        body: 'Your response rate has dropped - check your messages',
        url: '/maid',
        tag: LOW_RESPONSE_KIND,
      }, { kind: LOW_RESPONSE_KIND });
    }
  }
  return report;
}
