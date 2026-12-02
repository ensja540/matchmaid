// Rate insights: a monthly-at-most notice to a cleaner priced above what the
// cleaners getting the most enquiries in their own area charge.
//
//   "8 households contacted cleaners in Riccarton and nearby in the last 30
//    days. The cleaners getting the most enquiries there charge $38-$45/hr for
//    a regular clean. Your rate is $55/hr."
//
// Facts, not advice. It never says "lower your price": the search ranking
// deliberately does not reward being cheapest (see ranking.mjs), and telling
// cleaners to undercut each other would rebuild the race to the bottom from the
// other side. Every number in it has to be literally true, so:
//
//   - "getting the most enquiries", not "getting booked": there are almost no
//     bookings on record yet, and enquiries are what we can actually count.
//   - demand is searches only once search logging has a full window of data;
//     until then it is households who sent an enquiry, and says so.
//   - no notice at all when the area is too thin for a range to mean anything.
//
// Shared by /api/tasks/rate-insights (the cron). Dry run unless send is true.
import { query } from './db.js';
import { emailEnabled, sendRateInsightEmail } from './email.js';
import { sendPush, logNotification, notifyChannel } from './push.mjs';

export const RATE_INSIGHT_KIND = 'rate_insight';

// Every threshold in one place.
export const RATE_INSIGHTS = {
  service: 'regular', //      compare like with like: the regular-clean fee
  enquiryWindowDays: 60, //   whose enquiries count towards "most enquiries"
  minAreaEnquiries: 3, //     fewer enquiries in the area = no range, no notice
  minPeers: 2, //             the range must come from at least this many cleaners
  topShare: 0.5, //           "most enquiries" = the top half of cleaners by enquiries
  aboveBy: 0.1, //            only notify when 10%+ above the top of that range
  everyDays: 30, //           at most one notice per cleaner per this many days
  demandDays: 30, //          household-enquiry window for the demand line
  searchDays: 7, //           search window, once search logging covers it
};

// --- Search log -------------------------------------------------------------
// One row per /api/match search, so "people are looking in your area" can be
// counted rather than guessed. The visitor field is the browser's per-tab random
// seed (see browse.js RANK_SEED) - not an identity, only used to count one
// person's repeated clicks once per day.
let schemaReady = null;
export function ensureSearchLog() {
  schemaReady ??= (async () => {
    await query(`create table if not exists search_log (
      id bigserial primary key,
      created_at timestamptz not null default now(),
      country char(2) not null,
      region text,
      suburbs text[] not null,
      service text,
      visitor text)`);
    await query('create index if not exists search_log_created on search_log (created_at)');
  })().catch((err) => { schemaReady = null; throw err; });
  return schemaReady;
}

// Fire and forget: a search must never fail or slow down because logging did.
export function logSearch({ country, region, suburbs, service, visitor }) {
  ensureSearchLog()
    .then(() => query(
      'insert into search_log (country, region, suburbs, service, visitor) values ($1, $2, $3, $4, $5)',
      [country, region || null, suburbs.slice(0, 500), service || null, visitor ? String(visitor).slice(0, 64) : null]
    ))
    .catch((err) => console.error('search_log insert failed:', err.message));
}

// --- Who gets a notice --------------------------------------------------------
// notAdminSql: the server's admin-listing filter for alias `cp`, so the admin's
// test listing never shapes anyone's range.
// Read-only: a dry run creates nothing, even before the first search is logged.
export async function findRateInsights({ notAdminSql = 'true', cfg = RATE_INSIGHTS } = {}) {
  const rateOf = (cr) => {
    const v = Number(cr && typeof cr === 'object' ? cr[cfg.service] : null);
    return Number.isFinite(v) && v > 0 ? v : null;
  };

  // Active cleaners, their regular rate and the suburbs they cover.
  const { rows: cleaners } = await query(
    `select cp.id, cp.user_id, cp.clean_rates, u.email, u.country,
            coalesce(nullif(cp.business_name, ''), u.full_name) as name,
            array_agg(csa.suburb_id) as suburb_ids,
            not u.nudge_opt_out and u.status = 'active' and u.removed_at is null as reachable,
            exists (select 1 from notification_log n
                     where n.user_id = u.id and n.kind = $1 and n.status = 'sent'
                       and n.created_at > now() - make_interval(days => $2)) as recently_told
       from cleaner_profiles cp
       join users u on u.id = cp.user_id
       join cleaner_service_areas csa on csa.cleaner_id = cp.id
      where cp.listing_status = 'active' and ${notAdminSql}
      group by cp.id, u.id`,
    [RATE_INSIGHT_KIND, cfg.everyDays]
  );

  // Enquiries per (cleaner, suburb) in the window, and who sent them.
  const { rows: enq } = await query(
    `select cleaner_id, suburb_id, client_id, created_at from enquiries
      where created_at > now() - make_interval(days => $1) and suburb_id is not null`,
    [Math.max(cfg.enquiryWindowDays, cfg.demandDays)]
  );
  const enqWindowStart = Date.now() - cfg.enquiryWindowDays * 86400000;
  const demandStart = Date.now() - cfg.demandDays * 86400000;

  // Has search logging been running for a whole window yet?
  const { rows: [t] } = await query("select to_regclass('public.search_log') is not null as ok");
  const log = t.ok ? (await query('select min(created_at) as first from search_log')).rows[0] : {};
  const searchesUsable = !!log.first && new Date(log.first) <= new Date(Date.now() - cfg.searchDays * 86400000);

  const { rows: subs } = await query('select id, name from suburbs where id = any($1)', [
    [...new Set(cleaners.flatMap((c) => c.suburb_ids))],
  ]);
  const subName = new Map(subs.map((s) => [s.id, s.name]));

  const out = [];
  for (const me of cleaners) {
    const myRate = rateOf(me.clean_rates);
    if (myRate == null) continue;
    const area = new Set(me.suburb_ids);

    // Peers: other active cleaners covering any of the same suburbs, with how
    // many enquiries they got from inside this area.
    const counts = new Map();
    let areaEnquiries = 0;
    for (const e of enq) {
      if (!area.has(e.suburb_id) || new Date(e.created_at) < enqWindowStart) continue;
      areaEnquiries++;
      if (e.cleaner_id !== me.id) counts.set(e.cleaner_id, (counts.get(e.cleaner_id) || 0) + 1);
    }
    const peers = cleaners
      .filter((c) => c.id !== me.id && c.country === me.country && c.suburb_ids.some((s) => area.has(s)))
      .map((c) => ({ rate: rateOf(c.clean_rates), n: counts.get(c.id) || 0 }))
      .filter((p) => p.rate != null && p.n > 0)
      .sort((a, b) => b.n - a.n);
    const top = peers.slice(0, Math.max(cfg.minPeers, Math.ceil(peers.length * cfg.topShare)));

    const base = { userId: me.user_id, email: me.email, name: me.name, country: me.country, rate: myRate };
    if (areaEnquiries < cfg.minAreaEnquiries || top.length < cfg.minPeers) {
      out.push({ ...base, status: 'skip', reason: 'not enough enquiries in the area for a fair range' });
      continue;
    }
    const low = Math.round(Math.min(...top.map((p) => p.rate)));
    const high = Math.round(Math.max(...top.map((p) => p.rate)));
    if (myRate <= high * (1 + cfg.aboveBy)) {
      out.push({ ...base, low, high, status: 'skip', reason: 'priced within or below the range' });
      continue;
    }

    // Demand line: searches once logging covers the window, else households.
    let demand;
    if (searchesUsable) {
      const names = [...area].map((id) => subName.get(id)).filter(Boolean);
      const { rows: [s] } = await query(
        `select count(distinct (coalesce(visitor, id::text), created_at::date))::int as n
           from search_log
          where created_at > now() - make_interval(days => $1) and country = $2 and suburbs && $3::text[]`,
        [cfg.searchDays, me.country, names]
      );
      demand = { count: s.n, days: cfg.searchDays, unit: 'searches' };
    } else {
      const households = new Set(
        enq.filter((e) => area.has(e.suburb_id) && new Date(e.created_at) >= demandStart).map((e) => e.client_id)
      );
      demand = { count: households.size, days: cfg.demandDays, unit: 'households' };
    }

    // "Riccarton and nearby": the suburb in their patch with the most enquiries.
    const bySub = new Map();
    for (const e of enq) if (area.has(e.suburb_id)) bySub.set(e.suburb_id, (bySub.get(e.suburb_id) || 0) + 1);
    const busiest = [...bySub.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? me.suburb_ids[0];
    const areaLabel = `${subName.get(busiest) || 'your area'}${area.size > 1 ? ' and nearby' : ''}`;

    out.push({
      ...base, low, high, demand, areaLabel, peers: top.length,
      status: !me.reachable ? 'skip' : me.recently_told ? 'cooling' : 'due',
      reason: !me.reachable ? 'opted out or inactive' : me.recently_told ? `told in the last ${cfg.everyDays} days` : undefined,
    });
  }
  return out;
}

// --- Send -----------------------------------------------------------------------
export async function sendRateInsights({ send = false, notAdminSql, unsubUrlFor }) {
  const all = await findRateInsights({ notAdminSql });
  const due = all.filter((r) => r.status === 'due');
  const report = {
    dryRun: !send, checked: all.length, due: due.length, sent: 0, failed: [],
    notices: all,
  };
  if (!send || !due.length) return report;
  if (!emailEnabled()) return { ...report, error: 'RESEND_API_KEY is not set, so nothing would be delivered.' };

  for (const r of due) {
    const res = await sendRateInsightEmail({
      to: r.email, name: r.name, areaLabel: r.areaLabel, demand: r.demand,
      low: r.low, high: r.high, rate: Math.round(r.rate), service: RATE_INSIGHTS.service,
      unsubUrl: unsubUrlFor(r.userId), country: r.country,
    });
    const ok = !!(res && res.ok);
    // The log row is also the cadence record: "sent" here is what keeps this
    // cleaner from hearing it again for RATE_INSIGHTS.everyDays.
    await logNotification({ userId: r.userId, channel: 'email', kind: RATE_INSIGHT_KIND, status: ok ? 'sent' : 'failed', detail: ok ? null : res?.error });
    if (!ok) { report.failed.push(r.email); continue; }
    report.sent++;
    // A nudge on their phone too, if they use push. No numbers on the lock
    // screen - the payload rule in push.mjs is nothing a passer-by shouldn't see.
    if ((await notifyChannel(r.userId)) !== 'email') {
      await sendPush(r.userId, {
        title: 'Match Maid',
        body: 'New: what cleaners in your area are charging',
        url: '/maid',
        tag: RATE_INSIGHT_KIND,
      }, { kind: RATE_INSIGHT_KIND });
    }
  }
  return report;
}
