// "Recommended" ranking for cleaner search (/api/match).
//
// The old order was close to a price sort in practice: price was a fifth of the
// score and rating barely separated anyone, so the cheapest listing in a suburb
// collected most of the enquiries. That trains cleaners to undercut each other,
// which is the opposite of what Match Maid is for. This ranks on quality and fit
// instead, keeps price as a small "is this sensible for the area" check, and
// shares the top of the page between cleaners who are about equally good.
//
// Everything tunable is in RANKING below. Nothing else in this file should need
// editing to change how search behaves. Pure functions only - no database - so
// tools/ranking-test.mjs can exercise it directly.
import { createHash } from 'node:crypto';

// ============================================================================
//  CONFIG - every weight and threshold in one place.
// ============================================================================
//
// A component is a number from 0 (worst) to 1 (best). The score is
//
//   100 x ( sum of weight x component )         <- the blended base, 0..100
//       + new-cleaner boost + community bonus + promoted bonus
//       - busy penalty
//
// The weights are shares of the base and are normalised at run time, so they do
// not have to add to exactly 1 - but keeping them at 1 makes each one read as
// "this fraction of the score".
//
// Any of this can be overridden without a code change by setting the
// RANKING_CONFIG environment variable to JSON, deep-merged over these defaults:
//   RANKING_CONFIG='{"weights":{"price":0.03},"rotation":{"bandPoints":8}}'
export const DEFAULT_RANKING = {
  weights: {
    // --- Fit to THIS search ---------------------------------------------------
    serviceFit: 0.18, //  offers the clean type + extras that were ticked
    availabilityFit: 0.14, // free in the day/time slots the customer picked
    proximity: 0.1, //    how close their patch is to the searched area
    // --- Quality ---------------------------------------------------------------
    rating: 0.2, //       Bayesian-weighted star rating (see `rating`)
    volume: 0.1, //       reviews / completed cleans, log scale
    responsiveness: 0.12, // reply rate + reply speed on recent enquiries
    completeness: 0.07, // photo, bio, verification badges
    activity: 0.04, //    recently logged in / replied / edited their listing
    // --- Price: deliberately small ------------------------------------------
    price: 0.05, //       "reasonable for the area", NOT "cheapest wins"
  },

  // Bayesian average: every cleaner starts with `priorReviews` imaginary reviews
  // at the platform mean, so 2 x 5-star reviews cannot outrank 40 reviews at
  // 4.8. With 10, a cleaner's own reviews carry half the weight at 10 reviews
  // and ~80% at 40.
  rating: {
    priorReviews: 10,
    fallbackMean: 4.5, // used when the platform has no reviews to average yet
    // Star ratings bunch up between 4 and 5. Mapping 1..5 straight onto 0..1
    // would make 4.9 vs 4.5 worth almost nothing, so the scale starts here:
    // `floor` stars and below score 0, five stars scores 1.
    floor: 3.0,
  },

  // log(1 + n) / log(1 + saturateAt). The first few reviews count for a lot, the
  // hundredth for very little. n = the larger of reviews and completed cleans.
  volume: { saturateAt: 50 },

  responsiveness: {
    windowDays: 90, //   only recent enquiries count
    graceHours: 24, //   an enquiry younger than this, still unanswered, is not a miss yet
    rateShare: 0.6, //   reply RATE vs reply SPEED inside this component
    fastHours: 1, //     replying within this scores full speed marks
    slowHours: 48, //    replying after this scores zero for speed
    // Pulls the rate/speed toward a neutral value until there is enough data,
    // the same way the rating prior works. A cleaner with one ignored enquiry
    // is not a 0% responder.
    priorEnquiries: 3,
    priorRate: 0.8,
    priorSpeed: 0.5,
  },

  // 0.5 ^ (km / halfScoreKm): on top of the area = 1, halfScoreKm away = 0.5.
  proximity: { halfScoreKm: 8, unknown: 0.7 },

  // Parts add up to 1.
  completeness: { photo: 0.3, bio: 0.25, bioMinChars: 60, id: 0.25, police: 0.1, insurance: 0.1 },

  // Full marks if active in the last `freshDays`, sliding to 0 at `staleDays`.
  activity: { freshDays: 3, staleDays: 30, unknown: 0.3 },

  price: {
    // Compared with the median rate of the other cleaners in the same search for
    // the same clean type. Within +/- fairBand of it = full marks; at farBand
    // away = 0. Symmetric on purpose: being far CHEAPER than the area is not
    // rewarded either.
    fairBand: 0.15,
    farBand: 0.5,
    minPeers: 3, //      fewer cleaners than this in the search = no area median
    // Share given to "within the customer's budget" (the rate slider) vs
    // "sensible for the area". Neither ever rewards being the cheapest.
    budgetShare: 0.5,
  },

  // A time-limited lift so a new listing can get its first reviews. Tapers
  // linearly with BOTH reviews earned and days since joining, and is gone at
  // whichever runs out first.
  newCleaner: {
    enabled: true,
    maxBoost: 8, //            points on the 100-point score
    reviewsUntilGone: 5,
    days: 60,
  },

  // Spread visibility. Results are cut into bands of cleaners whose scores are
  // within `bandPoints` of the top of the band; each band is shuffled with a
  // seed of (day + visitor + search), so a visitor sees a stable order on
  // refresh, a different visitor sees a different one, and it all reshuffles
  // daily. A clearly better cleaner (more than bandPoints ahead) is never moved
  // below a clearly worse one.
  rotation: { enabled: true, bandPoints: 5 },

  // Optional: cleaners sitting on a pile of enquiries they have not actioned
  // (no reply, no status change) are marked busy and pushed down until they
  // clear some, so demand flows to cleaners with time. Off by default.
  busyCap: {
    enabled: process.env.BUSY_CAP === '1',
    maxUnactioned: 5, //  more than this many open + untouched = busy
    staleDays: 14, //     older untouched enquiries stop counting
    penalty: 15, //       points off the 100-point score
  },

  bonuses: {
    // Customers this cleaner brought to Match Maid who booked (existing scheme).
    communityMax: 6,
    communityAt: 3,
    // Paid "Promoted" listings. Small on purpose: enough to win inside a band,
    // never enough to jump a clearly better cleaner.
    promoted: 2,
  },

  // Match label on the card ("Strong match" / "Good match"): fit only, not
  // quality - it answers "does this cleaner do what I asked, when I asked".
  tiers: { great: 0.75, good: 0.5 },
};

export const RANKING = mergeDeep(DEFAULT_RANKING, parseEnvConfig(process.env.RANKING_CONFIG));

// ============================================================================
//  Components
// ============================================================================
const clamp01 = (x) => Math.max(0, Math.min(1, Number.isFinite(x) ? x : 0));

export function bayesianRating(avg, count, globalMean, cfg = RANKING) {
  const m = cfg.rating.priorReviews;
  const n = Math.max(0, Number(count) || 0);
  const r = Number(avg) || 0;
  const C = Number(globalMean) || cfg.rating.fallbackMean;
  return n > 0 ? (n * r + m * C) / (n + m) : C;
}

export function ratingComponent(avg, count, globalMean, cfg = RANKING) {
  const b = bayesianRating(avg, count, globalMean, cfg);
  return clamp01((b - cfg.rating.floor) / (5 - cfg.rating.floor));
}

export function volumeComponent(reviews, completed, cfg = RANKING) {
  const n = Math.max(Number(reviews) || 0, Number(completed) || 0);
  return clamp01(Math.log1p(n) / Math.log1p(cfg.volume.saturateAt));
}

// Hours to a 0..1 speed score, on a log scale between fastHours and slowHours.
export function speedFromHours(h, cfg = RANKING) {
  const { fastHours, slowHours } = cfg.responsiveness;
  if (h == null || !Number.isFinite(h)) return null;
  if (h <= fastHours) return 1;
  if (h >= slowHours) return 0;
  return 1 - Math.log(h / fastHours) / Math.log(slowHours / fastHours);
}

export function responsivenessComponent({ enquiries, replied, medianReplyHours }, cfg = RANKING) {
  const c = cfg.responsiveness;
  const n = Math.max(0, Number(enquiries) || 0);
  const k = Math.min(n, Math.max(0, Number(replied) || 0));
  const rate = (k + c.priorEnquiries * c.priorRate) / (n + c.priorEnquiries);
  const raw = speedFromHours(medianReplyHours, cfg);
  const speed = raw == null ? c.priorSpeed : (k * raw + c.priorEnquiries * c.priorSpeed) / (k + c.priorEnquiries);
  return clamp01(c.rateShare * rate + (1 - c.rateShare) * speed);
}

export function proximityComponent(distanceKm, cfg = RANKING) {
  if (distanceKm == null || !Number.isFinite(distanceKm)) return cfg.proximity.unknown;
  return clamp01(Math.pow(0.5, Math.max(0, distanceKm) / cfg.proximity.halfScoreKm));
}

export function completenessComponent({ hasPhoto, bio, badges }, cfg = RANKING) {
  const c = cfg.completeness;
  const b = badges || {};
  return clamp01(
    (hasPhoto ? c.photo : 0) +
      (String(bio || '').trim().length >= c.bioMinChars ? c.bio : 0) +
      (b.id ? c.id : 0) + (b.police ? c.police : 0) + (b.insurance ? c.insurance : 0)
  );
}

export function activityComponent(lastActiveAt, now = new Date(), cfg = RANKING) {
  const { freshDays, staleDays, unknown } = cfg.activity;
  if (!lastActiveAt) return unknown;
  const days = (now - new Date(lastActiveAt)) / 86400000;
  if (days <= freshDays) return 1;
  if (days >= staleDays) return 0;
  return 1 - (days - freshDays) / (staleDays - freshDays);
}

// budgetFit: 0..1 from the caller (1 = their rate fits the customer's budget).
// areaMedian: median rate of the other cleaners in this search, or null.
export function priceComponent(rate, areaMedian, budgetFit, cfg = RANKING) {
  const c = cfg.price;
  const budget = budgetFit == null ? 1 : clamp01(budgetFit);
  if (rate == null || !areaMedian) return budget;
  const dev = Math.abs(rate / areaMedian - 1);
  const area = dev <= c.fairBand ? 1 : dev >= c.farBand ? 0 : 1 - (dev - c.fairBand) / (c.farBand - c.fairBand);
  return clamp01(c.budgetShare * budget + (1 - c.budgetShare) * area);
}

export function newCleanerBoost(reviews, listedAt, now = new Date(), cfg = RANKING) {
  const c = cfg.newCleaner;
  if (!c.enabled || !listedAt) return 0;
  const n = Number(reviews) || 0;
  const days = (now - new Date(listedAt)) / 86400000;
  if (n >= c.reviewsUntilGone || days >= c.days || days < 0) return 0;
  return c.maxBoost * (1 - n / c.reviewsUntilGone) * (1 - days / c.days);
}

export function median(nums) {
  const a = nums.filter((x) => Number.isFinite(x)).sort((x, y) => x - y);
  if (!a.length) return null;
  const mid = a.length >> 1;
  return a.length % 2 ? a[mid] : (a[mid - 1] + a[mid]) / 2;
}

// Great-circle distance in km.
export function haversineKm(a, b) {
  if (!a || !b || [a.lat, a.lng, b.lat, b.lng].some((v) => v == null || !Number.isFinite(Number(v)))) return null;
  const rad = (d) => (Number(d) * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat), dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(h));
}

// ============================================================================
//  The score
// ============================================================================
// `s` is everything known about one cleaner for one search; see /api/match for
// where each field comes from. Returns the 0..100 score, the component values
// (for tuning - see `explain` on /api/match), and the flags the card shows.
export function scoreCleaner(s, ctx, cfg = RANKING) {
  const now = ctx.now || new Date();
  const parts = {
    serviceFit: clamp01(s.serviceFit),
    availabilityFit: clamp01(s.availabilityFit),
    proximity: proximityComponent(s.distanceKm, cfg),
    rating: ratingComponent(s.avgRating, s.reviewCount, ctx.globalMean, cfg),
    volume: volumeComponent(s.reviewCount, s.completedCleans, cfg),
    responsiveness: responsivenessComponent(s, cfg),
    completeness: completenessComponent(s, cfg),
    activity: activityComponent(s.lastActiveAt, now, cfg),
    price: priceComponent(s.rate, ctx.areaMedian, s.budgetFit, cfg),
  };
  let wSum = 0, base = 0;
  for (const [k, w] of Object.entries(cfg.weights)) {
    if (!(k in parts) || !(w > 0)) continue;
    wSum += w;
    base += w * parts[k];
  }
  base = wSum ? (100 * base) / wSum : 0;

  const boost = newCleanerBoost(s.reviewCount, s.listedAt, now, cfg);
  const b = cfg.bonuses;
  const community = (Math.min(Number(s.communityReferrals) || 0, b.communityAt) / b.communityAt) * b.communityMax;
  const promoted = s.featured ? b.promoted : 0;
  const busy = !!(cfg.busyCap.enabled && (Number(s.unactioned) || 0) > cfg.busyCap.maxUnactioned);
  const penalty = busy ? cfg.busyCap.penalty : 0;

  const score = Math.max(0, Math.min(100, base + boost + community + promoted - penalty));
  const fit = 0.55 * parts.serviceFit + 0.45 * parts.availabilityFit;
  return {
    score: Math.round(score * 10) / 10,
    parts,
    adjustments: { base: Math.round(base * 10) / 10, newCleaner: boost, community, promoted, busy: -penalty },
    isNew: boost > 0,
    busy,
    tier: fit >= cfg.tiers.great ? 'great' : fit >= cfg.tiers.good ? 'good' : 'low',
  };
}

// ============================================================================
//  Shared visibility
// ============================================================================
// Order results best-first, then shuffle within bands of near-equal scores.
// `rows` need .id and .score; `groupKey` (optional) keeps groups apart - used
// so cleaners at capacity always stay below those with room.
export function rankWithRotation(rows, seed, cfg = RANKING, groupKey = () => 0) {
  const sorted = rows.slice().sort((a, b) => groupKey(a) - groupKey(b) || b.score - a.score || String(a.id).localeCompare(String(b.id)));
  if (!cfg.rotation.enabled || cfg.rotation.bandPoints <= 0) return sorted;
  const out = [];
  let i = 0;
  while (i < sorted.length) {
    const top = sorted[i];
    let j = i + 1;
    while (j < sorted.length && groupKey(sorted[j]) === groupKey(top) && top.score - sorted[j].score <= cfg.rotation.bandPoints) j++;
    const band = sorted.slice(i, j);
    band.sort((a, b) => hashUnit(seed + '|' + a.id) - hashUnit(seed + '|' + b.id));
    out.push(...band);
    i = j;
  }
  return out;
}

// The rotation seed: calendar day in the marketplace's own time zone, the
// visitor's per-session token, and what was searched. Same inputs, same order.
const TZ = { NZ: 'Pacific/Auckland', AU: 'Australia/Sydney' };
export function rotationSeed({ country, visitor, search, now = new Date() }) {
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: TZ[country] || TZ.NZ }).format(now);
  return `${day}|${String(visitor || '').slice(0, 64)}|${search}`;
}

function hashUnit(s) {
  return createHash('sha1').update(s).digest().readUInt32BE(0) / 0x100000000;
}

// ============================================================================
function parseEnvConfig(raw) {
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    console.error('RANKING_CONFIG is not valid JSON - using the defaults in server/ranking.mjs.');
    return {};
  }
}

function mergeDeep(base, over) {
  const out = { ...base };
  for (const [k, v] of Object.entries(over || {})) {
    out[k] = v && typeof v === 'object' && !Array.isArray(v) && base[k] && typeof base[k] === 'object'
      ? mergeDeep(base[k], v)
      : v;
  }
  return out;
}
