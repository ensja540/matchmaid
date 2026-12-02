// The Recommended ranking (server/ranking.mjs). Pure functions - no server or
// database needed.
//
//   cd server && node ../tools/ranking-test.mjs
import {
  RANKING, scoreCleaner, rankWithRotation, rotationSeed, bayesianRating, newCleanerBoost,
} from 'file:///C:/Matchmaid/server/ranking.mjs';

let fails = 0;
const ck = (l, ok, d) => {
  if (!ok) fails++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${l}${!ok && d !== undefined ? '  -> ' + JSON.stringify(d).slice(0, 300) : ''}`);
};

const now = new Date('2026-12-02T00:00:00Z');
const daysAgo = (d) => new Date(now - d * 86400000);
// A solid, established, ordinary cleaner. Tests vary one thing at a time.
const base = {
  serviceFit: 1, availabilityFit: 1, budgetFit: 1, rate: 40, distanceKm: 3,
  avgRating: 4.7, reviewCount: 12, completedCleans: 12,
  enquiries: 10, replied: 9, medianReplyHours: 3,
  hasPhoto: true, bio: 'x'.repeat(80), badges: { id: true, police: true, insurance: false },
  lastActiveAt: daysAgo(1), listedAt: daysAgo(300),
  communityReferrals: 0, featured: false, unactioned: 0,
};
const ctx = { globalMean: 4.6, areaMedian: 40, now };
const score = (over, c = ctx, cfg) => scoreCleaner({ ...base, ...over }, c, cfg).score;

// --- Rating is Bayesian, not a raw average --------------------------------
ck('2 x 5-star reviews rank below 40 reviews at 4.8',
  bayesianRating(5, 2, 4.5) < bayesianRating(4.8, 40, 4.5),
  [bayesianRating(5, 2, 4.5), bayesianRating(4.8, 40, 4.5)]);
ck('no reviews = the platform mean', bayesianRating(0, 0, 4.4) === 4.4);
ck('one 1-star review leaves a new cleaner above 4.2, not at 1.0',
  bayesianRating(1, 1, 4.6) > 4.2, bayesianRating(1, 1, 4.6));

// --- Price cannot dominate ------------------------------------------------
const cheap = score({ rate: 25 }), fair = score({ rate: 40 });
ck('the cheapest cleaner does NOT outrank an otherwise identical one at the area median', cheap < fair, { cheap, fair });
const worstPrice = score({ rate: 400, budgetFit: 0 });
ck(`price can move the score by at most ~${Math.round(100 * RANKING.weights.price)} points`,
  fair - worstPrice <= 100 * RANKING.weights.price + 0.5, { fair, worstPrice });
ck('a better-rated, faster-replying cleaner beats a cheaper one',
  score({ rate: 45, avgRating: 4.9, reviewCount: 30, medianReplyHours: 0.5 }) > score({ rate: 30, avgRating: 4.3, medianReplyHours: 30 }));

// --- Each quality signal pushes the right way --------------------------------
ck('more reviews > fewer (same average)', score({ reviewCount: 40, completedCleans: 40 }) > score({ reviewCount: 3, completedCleans: 3 }));
ck('fast replier > slow replier', score({ medianReplyHours: 0.5 }) > score({ medianReplyHours: 40 }));
ck('replies to most enquiries > ignores most', score({ replied: 10 }) > score({ replied: 2 }));
ck('closer > further', score({ distanceKm: 1 }) > score({ distanceKm: 25 }));
ck('complete profile > bare one', score({}) > score({ hasPhoto: false, bio: '', badges: {} }));
ck('active this week > dormant for months', score({}) > score({ lastActiveAt: daysAgo(90) }));

// --- New-cleaner boost ------------------------------------------------------
const b0 = newCleanerBoost(0, daysAgo(0), now), b3 = newCleanerBoost(3, daysAgo(0), now), b5 = newCleanerBoost(5, daysAgo(0), now);
ck('boost is largest at 0 reviews, tapers with reviews, gone at the threshold', b0 > b3 && b3 > 0 && b5 === 0, [b0, b3, b5]);
ck('boost tapers with time and expires', newCleanerBoost(0, daysAgo(30), now) < b0 && newCleanerBoost(0, daysAgo(61), now) === 0);
const brandNew = scoreCleaner({ ...base, avgRating: 0, reviewCount: 0, completedCleans: 0, enquiries: 0, replied: 0, medianReplyHours: null, listedAt: daysAgo(2) }, ctx);
ck('a brand-new cleaner is flagged new and lands within reach of established ones',
  brandNew.isNew && score({}) - brandNew.score < 15, { newScore: brandNew.score, established: score({}) });

// --- Busy cap -----------------------------------------------------------------
const on = { ...RANKING, busyCap: { ...RANKING.busyCap, enabled: true } };
const off = { ...RANKING, busyCap: { ...RANKING.busyCap, enabled: false } };
ck('busy cap off: a pile of unactioned enquiries costs nothing extra', score({ unactioned: 20 }, ctx, off) === score({}, ctx, off));
const busy = scoreCleaner({ ...base, unactioned: 20 }, ctx, on);
ck('busy cap on: over the limit = busy + penalty', busy.busy && busy.score < score({}, ctx, on) - 10, busy);
ck('busy cap on: at the limit is not busy', !scoreCleaner({ ...base, unactioned: RANKING.busyCap.maxUnactioned }, ctx, on).busy);

// --- Rotation -------------------------------------------------------------------
const rows = [
  { id: 'a', score: 80 }, { id: 'b', score: 79 }, { id: 'c', score: 78 }, { id: 'd', score: 77 },
  { id: 'z', score: 60 },
];
const firsts = new Set();
for (let v = 0; v < 40; v++) firsts.add(rankWithRotation(rows, rotationSeed({ country: 'NZ', visitor: 'v' + v, search: 's', now }))[0].id);
ck('near-equal cleaners take turns at the top across visitors', firsts.size >= 3, [...firsts]);
const seed = rotationSeed({ country: 'NZ', visitor: 'same', search: 's', now });
ck('same visitor, same day, same search = same order',
  rankWithRotation(rows, seed).map((r) => r.id).join() === rankWithRotation(rows, seed).map((r) => r.id).join());
const days = new Set();
for (let d = 0; d < 20; d++) days.add(rankWithRotation(rows, rotationSeed({ country: 'NZ', visitor: 'same', search: 's', now: new Date(+now + d * 86400000) }))[0].id);
ck('...but it reshuffles from day to day', days.size >= 2, [...days]);
let alwaysLast = true;
for (let v = 0; v < 40; v++) alwaysLast &&= rankWithRotation(rows, 'x' + v).at(-1).id === 'z';
ck('a clearly worse cleaner (outside the band) never jumps the band above', alwaysLast);
const cap = [{ id: 'top', score: 95, atCapacity: true }, { id: 'ok', score: 50, atCapacity: false }];
ck('a cleaner at capacity stays below one with room',
  rankWithRotation(cap, 's', RANKING, (c) => Number(c.atCapacity))[0].id === 'ok');
ck('rotation off = plain best-first',
  rankWithRotation(rows, 's', { ...RANKING, rotation: { enabled: false } }).map((r) => r.id).join() === 'a,b,c,d,z');

console.log(fails ? `\n${fails} FAILED` : '\nAll passed');
process.exitCode = fails ? 1 : 0;
