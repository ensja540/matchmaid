// Match Maid mock server: serves the static landing page and a small API
// backed by the real Postgres database (maid/customer signup + login, and
// the core cleaner search).
// deploy: v44 site feedback widget -> /admin (2026-07-08).
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { randomBytes, timingSafeEqual, createHmac, createHash } from 'node:crypto';
import express from 'express';
import bcrypt from 'bcryptjs';
import { query } from './db.js';
import {
  emailEnabled, makeCode, sendVerificationEmail, sendEnquiryEmail,
  sendVerificationDecisionEmail, sendVerificationPendingEmail,
  sendNudgeEmail, sendPreLaunchUpdateEmail, sendNewMessageEmail,
  sendReviewRequestEmail, sendCleanerReviewEmail, sendUnansweredEnquiryEmail, sendTryAnotherCleanerEmail, sendPasswordResetEmail,
  sendUnreadReminderEmail, sendBookingNudgeEmail,
} from './email.js';
// The price floors live in their own module so the maintenance scripts can read
// the same numbers this file enforces - importing server.js would start a
// second HTTP server, which is why they used to be restated by hand.
import { COUNTRY_FLOORS, COUNTRY_FLOOR_WHY } from './floors.mjs';
import { notifyUnderpriced } from './underpriced.mjs';
import { sameMailbox, emailAffinity } from './email-identity.mjs';
import {
  pushEnabled, vapidPublicKey, CHANNELS, notifyChannel, saveSubscription, removeSubscription,
  deviceCount, sendPush, pushThenDecideEmail, logNotification, ensurePushSchema,
} from './push.mjs';
import {
  RANKING, scoreCleaner, rankWithRotation, rotationSeed, median, haversineKm,
} from './ranking.mjs';
import { logSearch, sendRateInsights } from './rate-insights.mjs';
import { sendLowResponseNotices } from './response-notices.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const publicDir = join(here, '..'); // project root holds index.html etc.

const app = express();
app.use(express.json({ limit: '8mb' })); // room for base64 photos + ID documents

// --- Australia on its own domain --------------------------------------------
// Dormant until AU_DOMAIN is set (e.g. AU_DOMAIN=matchmaid.com.au). Until then
// Australia lives at /au on the New Zealand domain and none of this runs.
//
// Why the move: Google treats .co.nz as hard-geotargeted to New Zealand, and
// Search Console's country setting is unavailable for a ccTLD. No amount of
// hreflang makes /au rank in Australia, so the Australian pages need an
// Australian domain to do anything at all.
const AU_DOMAIN = String(process.env.AU_DOMAIN || '').toLowerCase().replace(/^www\./, '');
const AU_ORIGIN = AU_DOMAIN ? `https://${AU_DOMAIN}` : '';
const NZ_ORIGIN = (process.env.APP_URL || 'https://matchmaid.co.nz').replace(/\/$/, '');
const bareHost = (req) => String(req.hostname || '').toLowerCase().replace(/^www\./, '');
const onAuDomain = (req) => !!AU_DOMAIN && bareHost(req) === AU_DOMAIN;

const AU_BASE = '/au';
const STAY_COOKIE = 'mm_stay';
// Only the pages that exist on BOTH sides get steered. Login, terms and privacy
// are shared - one copy each, no /au twin - so steering them would bounce an
// Australian visitor into a 404. The portals (/maid, /customer) are shared too:
// they sit behind a login, and the session carries the country that scopes
// their data, so there is nothing country-specific to serve.
const STEERABLE = /^\/(?:$|au(?:$|\/)|browse|for-customers|for-maids|cleaners)/;
// The pages the Australian tree actually contains. Assets, /api and the shared
// pages are NOT here: they live at the root on both hosts and must be served as
// asked rather than looked for under au/.
const AU_PAGE = /^\/(?:$|for-customers$|for-maids$|browse$|cleaners(?:$|\/))/;

// Pages that exist in BOTH countries, which is a smaller set than AU_PAGE.
// Note /cleaners$ and not /cleaners/ - the hub exists on both sides, but the
// pages under it do not pair up at all: New Zealand has suburbs (Ponsonby,
// Riccarton), Australia has cities (Sydney, Perth). Offering to "switch
// country" on /cleaners/ponsonby would be offering a 404.
const PAIRED_PAGE = /^\/(?:$|for-customers$|for-maids$|browse$|cleaners$)/;

const isAuPath = (p) => p === AU_BASE || p.startsWith(AU_BASE + '/');
// The path with any /au prefix taken off: the same page's address on whichever
// side it is being asked for.
const barePath = (p) => (p === AU_BASE ? '/' : isAuPath(p) ? p.slice(AU_BASE.length) : p);
// Where that page lives on each side, absolute only when it means crossing to
// the other host.
const nzHref = (bare, crossing) => (crossing ? NZ_ORIGIN + bare : bare);
const auHref = (bare, crossing) =>
  AU_ORIGIN
    ? (crossing ? AU_ORIGIN + bare : bare)
    : AU_BASE + (bare === '/' ? '' : bare) || AU_BASE;

function wantsToStay(req) {
  if (req.query?.stay === '1') return true;
  return /(?:^|;\s*)mm_stay=1/.test(String(req.headers.cookie || ''));
}

// --- Sending people to their own country's site -----------------------------
// GEO_STEER picks how:
//
//   banner   (default) - serve what was asked for, and let the page offer the
//                        other country. Nothing is ever hidden from anyone.
//   redirect           - bounce them automatically, the old behaviour.
//   off                - do nothing at all.
//
// The default is `banner`, and it is the default because redirecting on IP
// costs traffic three ways:
//
//   * Crawling. Google crawls from wherever it likes, and a page that redirects
//     the crawler is a page that does not get indexed as itself. Their own
//     guidance is to use hreflang and let people choose - which we already have
//     on every paired page.
//   * Sharing. A New Zealander who posts a matchmaid.com.au link, or an
//     Australian who posts a .co.nz one, currently sends every reader to a
//     different page than the one they meant. That kills referral traffic
//     quietly, and it is the cheapest traffic there is.
//   * Trust. Being moved somewhere you did not ask to go reads as broken.
//
// A banner keeps every URL reachable and shareable from anywhere while still
// putting the right country in front of the person who needs it.
//
// The /au -> new-domain redirects below are NOT steering and are not affected:
// a moved page is a moved page, and that one is a 301 for everyone.
//
// What this still deliberately does NOT do, in redirect mode:
//
//  * It never fires when Cloudflare cannot tell us where the visitor is.
//  * It never touches /api, /assets or any other non-page path. Redirecting an
//    XHR breaks the page that issued it rather than moving the reader.
//  * It always leaves an escape - ?stay=1 plus a cookie - so someone who
//    deliberately opened the other country's site is inconvenienced once rather
//    than trapped in a loop.
// Default: redirect. Jack's call, after I argued for the banner.
//
// Two of the three objections I raised do not survive contact with this
// direction of travel:
//
//   * Crawling. We never redirect when Cloudflare cannot place the visitor,
//     and Googlebot crawls from the United States - so it is never redirected,
//     and both sites stay fully crawlable. The risk was real for a blanket
//     rule; it is not real for this one.
//   * Sharing. Sending an Australian who was given a .co.nz link to the same
//     page on .com.au is closer to a feature than a bug. What genuinely broke
//     sharing was the OTHER direction - bouncing New Zealanders off the
//     Australian site - and that only costs anything while /au is the only
//     place the Australian pages live.
//
// What is left is the third: being moved somewhere you did not ask to go can
// read as broken. That is what ?stay=1 and the cookie are for.
const GEO_MODE = (() => {
  const m = String(process.env.GEO_STEER || '').toLowerCase();
  return ['banner', 'redirect', 'off'].includes(m) ? m : 'redirect';
})();

app.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  const path = req.path;
  if (!STEERABLE.test(path)) return next();
  if (GEO_MODE === 'off') return next();

  const auHost = onAuDomain(req);
  const bare = barePath(path);

  // Once Australia has its own domain, /au is the OLD address of every one of
  // those pages. A permanent redirect on both hosts, so there is one URL per
  // page and whatever authority /au picked up moves with it.
  if (isAuPath(path)) {
    if (auHost) return res.redirect(301, bare + reqQuery(req));
    if (AU_ORIGIN) return res.redirect(301, AU_ORIGIN + bare + reqQuery(req));
  }

  // Everything past here is the automatic bounce, which only `redirect` does.
  if (GEO_MODE !== 'redirect') return next();

  if (req.query?.stay === '1') {
    res.setHeader('Set-Cookie', `${STAY_COOKIE}=1; Path=/; Max-Age=2592000; SameSite=Lax`);
    return next();
  }
  if (wantsToStay(req)) return next();

  const cc = ipCountry(req);
  if (!cc) return next(); // cannot tell -> serve what was asked for

  // Which country's site this request is for. On the Australian domain that is
  // the host; on the New Zealand one it is whether the path sits under /au.
  const forAu = auHost || (!AU_ORIGIN && isAuPath(path));

  // Only bounce a page that exists on the other side. The suburb and city
  // pages match STEERABLE but do not pair up - New Zealand has Riccarton and
  // Auckland, Australia has Sydney and Perth - so steering them sent an
  // Australian who found /cleaners/riccarton in search to a 404 on .com.au, and
  // a New Zealander who found /cleaners/sydney to a 404 on .co.nz. The banner
  // has always refused unpaired pages (see /api/geo); the redirect did not, and
  // redirect is the default mode. Serve what was asked for instead: a page in
  // the wrong country's currency still beats nothing.
  if (!PAIRED_PAGE.test(bare)) return next();

  // Australia is not visible from New Zealand.
  if (forAu && cc === 'NZ') return res.redirect(302, nzHref(bare, auHost) + reqQuery(req));
  // An Australian visitor on the New Zealand site gets their own.
  if (!forAu && cc === 'AU') return res.redirect(302, auHref(bare, !!AU_ORIGIN) + reqQuery(req));
  return next();
});

const reqQuery = (req) => {
  const i = req.originalUrl.indexOf('?');
  return i === -1 ? '' : req.originalUrl.slice(i);
};

// Serve the Australian tree at the ROOT of the Australian domain. Runs after
// the steering above, so by the time a request gets here it belongs on this
// host.
app.use((req, res, next) => {
  if (!onAuDomain(req)) return next();
  if (AU_PAGE.test(req.path)) {
    req.url = '/au' + (req.path === '/' ? '/index.html' : req.path) + reqQuery(req);
  }
  next();
});

// The suburb-page hubs. Registered ahead of express.static on purpose: static
// sees a directory and 301s /cleaners -> /cleaners/, which is a second URL for
// one page (and, before the hub existed, a redirect straight into a 404 - which
// is what Search Console started reporting). Serving it here keeps /cleaners a
// plain 200, the same shape as /browse and /for-maids.
app.get('/cleaners', (_req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(join(publicDir, 'cleaners', 'index.html'));
});
app.get('/au', (_req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(join(publicDir, 'au', 'index.html'));
});
app.get('/au/cleaners', (_req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(join(publicDir, 'au', 'cleaners', 'index.html'));
});
// The quick-book link: /b/<CODE>, short enough to put in a Facebook bio, a
// Gumtree ad or a business card, and it lands on that cleaner's own listing
// with the Contact button in reach.
//
// Registered ahead of express.static for the same reason the hubs above are:
// this is a route, not a file, and static would 404 it first.
//
// It is the SAME code as the referral scheme. A visitor who books off this link
// and makes an account is a customer that cleaner brought, so the link carries
// ?ref= through to the signup form and the $10 follows automatically. One code
// per cleaner that does every job is a code they can actually remember.
//
// An unknown code drops the visitor on /browse rather than a 404: a mistyped
// code off a poster should still land them somewhere they can find a cleaner.
// The redirect is 302 - a code could be reassigned, and a browser that cached a
// 301 would send people to the wrong cleaner forever.
app.get('/b/:code', async (req, res) => {
  const code = String(req.params.code || '').trim().toUpperCase();
  res.setHeader('Cache-Control', 'no-store');
  try {
    const { rows } = await query(
      `select cp.id from cleaner_profiles cp
         join users u on u.id = cp.user_id
        where cp.referral_code = $1 and cp.listing_status = 'active' and u.status = 'active'`,
      [code]
    );
    if (!rows.length) return res.redirect(302, '/browse');
    res.redirect(302, `/browse?cleaner=${encodeURIComponent(rows[0].id)}&ref=${encodeURIComponent(code)}`);
  } catch (err) {
    console.error(err);
    res.redirect(302, '/browse');
  }
});

// `extensions: ['html']` lets /customer serve customer.html — clean URLs.
// `no-cache` = always revalidate, so browsers/Cloudflare never serve a stale
// page or script (this is what caused "only works on hard refresh").
app.use(
  express.static(publicDir, {
    extensions: ['html'],
    setHeaders(res) {
      res.setHeader('Cache-Control', 'no-cache');
    },
  })
);

// Deliberately touches nothing — no DB, no auth — so the keep-alive ping that
// stops Render's free tier idling out is as cheap as a request can be.
app.get('/healthz', (_req, res) => res.type('text').send('ok'));

// Where to send someone who wants to review Match Maid itself. Served rather
// than baked into the pages so it can be set once, in one env var, without a
// deploy - and so it is empty until there is a Google Business Profile, which
// is what stops the ask being shown at all.
app.get('/api/google-review-url', (_req, res) => {
  res.json({ url: process.env.GOOGLE_REVIEW_URL || '' });
});

// Where the visitor is, and where the other country's version of this page
// lives. Read by geo-banner.js to offer the swap without ever performing it.
//
// No database, no auth, and deliberately not cached: it is per-visitor by
// definition, and a cached answer would offer half of New Zealand the
// Australian site.
app.get('/api/geo', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const cc = ipCountry(req);
  const auHost = onAuDomain(req);
  const path = String(req.query.path || '/');
  // Only ever build a link to a page that exists on the other side. Anything
  // else - a portal, terms, a New Zealand suburb page - has one home, and
  // offering to "switch country" on it would be offering a 404.
  const bare = barePath(path.split('?')[0] || '/');
  const paired = PAIRED_PAGE.test(bare);
  const forAu = auHost || (!AU_ORIGIN && isAuPath(path));
  const site = forAu ? 'AU' : 'NZ';

  let other = null;
  // Someone who used ?stay=1 has already answered this question. Offering them
  // the swap again is the nagging the escape hatch exists to prevent.
  if (paired && cc && cc !== site && (cc === 'NZ' || cc === 'AU') && !wantsToStay(req)) {
    other = cc === 'AU'
      ? { country: 'AU', name: 'Australia', url: AU_ORIGIN ? AU_ORIGIN + bare : AU_BASE + (bare === '/' ? '' : bare) }
      : { country: 'NZ', name: 'New Zealand', url: (AU_ORIGIN || auHost) ? NZ_ORIGIN + bare : bare };
  }
  res.json({ country: cc, site, other });
});

// --- Geo gate on signup ----------------------------------------------------
// --- Countries --------------------------------------------------------------
// Match Maid runs two marketplaces off one codebase: New Zealand at the root,
// Australia under /au. They share tables and share nothing else - a Sydney
// customer must never see an Auckland cleaner, and the two must never be
// summed into one number on the admin board.
//
// That separation is not just tidiness. 122 New Zealand suburb names are also
// Australian suburb names - Sandringham, Northcote, Epsom, Newmarket and
// Balmoral are all Auckland AND Melbourne or Sydney - and several queries match
// suburbs by NAME rather than id. Every one of those is country-scoped below;
// miss one and an Auckland listing surfaces in a Melbourne search.
const COUNTRIES = {
  NZ: {
    code: 'NZ',
    name: 'New Zealand',
    adjective: 'New Zealand',
    currency: 'NZD',
    locale: 'en-NZ',
    timezone: 'Pacific/Auckland',
    base: '',                       // URL prefix: NZ lives at the root
    hreflang: 'en-NZ',
    // The adult minimum wage. See floors.mjs for why it is that and not a
    // round number, and for the copy that explains it to the cleaner.
    minHourlyRate: COUNTRY_FLOORS.NZ,
    minRateWhy: COUNTRY_FLOOR_WHY.NZ,
    cities: ['Christchurch City', 'Auckland'],
  },
  AU: {
    code: 'AU',
    name: 'Australia',
    adjective: 'Australian',
    currency: 'AUD',
    locale: 'en-AU',
    // One zone for reporting. Australia spans three, but an admin chart needs a
    // single "what day is it" and Sydney is where most of the supply will be.
    timezone: 'Australia/Sydney',
    base: '/au',
    hreflang: 'en-AU',
    // Higher than NZ's on purpose - see floors.mjs.
    minHourlyRate: COUNTRY_FLOORS.AU,
    minRateWhy: COUNTRY_FLOOR_WHY.AU,
    // The six metros Australia is open in. Enforced by the data as well - these
    // are the only cities with suburbs loaded - but named here so the check is
    // explicit rather than an accident of what got imported.
    cities: ['Sydney', 'Melbourne', 'Brisbane', 'Perth', 'Hobart', 'Darwin'],
  },
};
const DEFAULT_COUNTRY = 'NZ';
const isCountry = (c) => Object.prototype.hasOwnProperty.call(COUNTRIES, String(c || '').toUpperCase());

// Which marketplace a request is for. The client says so explicitly - the /au
// pages send country=AU on every call - because the alternative, inferring it
// from the caller's IP, would put a New Zealander who opened /au deliberately
// into the wrong pool.
function reqCountry(req) {
  const raw = req.query?.country ?? req.body?.country ?? '';
  const cc = String(raw).toUpperCase();
  if (isCountry(cc)) return cc;
  // On the Australian domain the country is implied by the host, so a call that
  // forgets to send it still gets Australian data rather than New Zealand's.
  if (typeof onAuDomain === 'function' && onAuDomain(req)) return 'AU';
  return DEFAULT_COUNTRY;
}

// Where the visitor actually is, per Cloudflare. Distinct from reqCountry:
// this is used to steer people to the right site and to gate signups, never to
// decide what data a request gets.
function ipCountry(req) {
  const cc = String(req.headers['cf-ipcountry'] || '').toUpperCase();
  if (!cc || cc === 'XX' || cc === 'T1') return null; // unknown / Tor
  return cc;
}

// Which marketplace a signed-in person belongs to. This, not the request, is
// what scopes anything saved against a user: a cleaner editing their areas
// belongs to one country already, and a stray country= on the query string must
// not be able to move them into the other one.
async function userCountry(userId) {
  if (!userId) return DEFAULT_COUNTRY;
  const { rows } = await query('select country from users where id = $1', [userId]);
  const cc = String(rows[0]?.country || '').toUpperCase();
  return isCountry(cc) ? cc : DEFAULT_COUNTRY;
}

// Accounts are only created from an IP in the country you are signing up in.
// Cloudflare sits in front of Render and stamps every request with the
// two-letter country in CF-IPCountry (needs "IP Geolocation" enabled in the
// Cloudflare dashboard under Network).
//
// Deliberately FAILS OPEN. If the header is missing - geolocation switched off,
// or someone reaching the Render origin directly rather than through Cloudflare
// - we let the signup through rather than locking every real user out. This is
// a spam speed bump, not a security control: any VPN defeats it in one click.
// Set GEO_BLOCK=off to disable (useful for testing from overseas).
function geoBlockReason(req, country = DEFAULT_COUNTRY) {
  if (String(process.env.GEO_BLOCK || '').toLowerCase() === 'off') return null;
  const want = COUNTRIES[country] || COUNTRIES[DEFAULT_COUNTRY];
  const cc = ipCountry(req);
  if (!cc) return null; // cannot tell -> allow
  if (cc === want.code) return null;
  const other = Object.values(COUNTRIES).find((c) => c.code === cc);
  // Someone in the OTHER country we operate in gets pointed at their own site
  // rather than a flat refusal - they are a real customer, just on the wrong
  // page. Everyone else gets the plain "not here yet".
  if (other) {
    return `This is the ${want.name} site. Match Maid ${other.name} is at matchmaid.co.nz${other.base} - create your account there.`;
  }
  return `Match Maid is only available in ${want.name}. If you are in ${want.code} and seeing this, turn off your VPN and try again.`;
}

// "maid" is the customer-facing word for a cleaner; the DB uses 'cleaner'.
const ROLE_MAP = { maid: 'cleaner', customer: 'client' };
// How each side is named to the person reading the error.
const SIDE_NAME = { cleaner: 'maid', client: 'hirer' };

// The clean types a customer picks exactly one of. Everything else in the
// catalogue is a flat-priced "extra". Must match DEMO.baseServiceSlugs.
const BASE_SERVICE_SLUGS = ['regular', 'deep', 'end-of-tenancy', 'airbnb'];

// The lowest hourly rate a cleaner may advertise. A floor protects the cleaners
// as much as the customers: a listing at a few dollars an hour drags the whole
// directory's perceived price down, sorts to the top of every cheapest-first
// search, and is usually a typo or a test value rather than an offer.
//
// Enforced on save. Listings already below it keep their price until the next
// time they save - rewriting someone's advertised rate underneath them would
// have them quoting a number they never chose.
// Kept for anything still reading a single global floor; the real, per-country
// value is COUNTRIES[cc].minHourlyRate and that is what the save path enforces.
const MIN_HOURLY_RATE = COUNTRY_FLOORS[DEFAULT_COUNTRY];

// The floor a listing is judged against follows the cleaner it belongs to, not
// the page being rendered: A$25 is under-priced for an Australian listing and
// $25 is fine for a New Zealand one, and one directory query serves both.
const FLOOR_FOR = (alias = 'u') =>
  `case ${alias}.country ` +
  Object.values(COUNTRIES).map((c) => `when '${c.code}' then ${c.minHourlyRate}`).join(' ') +
  ` else ${COUNTRIES[DEFAULT_COUNTRY].minHourlyRate} end`;

// A listing priced below the floor is not an offer, so it does not get shown.
// Taken down rather than rewritten: the price is theirs to set, so we hide the
// listing and ask them to fix it (see notify-underpriced.mjs) instead of
// quietly publishing a number they never chose. An unpriced listing is a
// different state, already handled elsewhere, and is left alone here.
// The same floor, for the times the answer is needed in JavaScript rather than
// in the middle of a query.
const floorFor = (cc) => COUNTRY_FLOORS[String(cc || '').toUpperCase()] ?? COUNTRY_FLOORS[DEFAULT_COUNTRY];

const atOrAboveFloor = (col, countryAlias = 'u') =>
  `(${col} is null or ${col} >= ${FLOOR_FOR(countryAlias)})`;

// What the public is shown a cleaner as. A trading name stands whole; a person
// is their first name only. Someone listing under their own name is putting it
// on a public directory beside the suburbs they work in, and their surname is
// not needed for a customer to choose them or to say hello.
const PUBLIC_NAME = (cp = 'cp', u = 'u') =>
  `case when nullif(${cp}.business_name, '') is not null then ${cp}.business_name
        else split_part(trim(${u}.full_name), ' ', 1) end`;

// Capacity throttle: once a cleaner has this many active (accepted, not yet
// completed) jobs, they're treated as "at capacity" and drop below cleaners
// with spare capacity in search — so no single listing can hoard every request.
// A finite individual has a real ceiling; this makes everyone behave like one.
const CAPACITY_LIMIT = Number(process.env.CAPACITY_LIMIT) || 10;

// How much a cleaner's listing rises for bringing customers who book, and how
// many of them it takes to get the whole lift. Six points on a hundred-point
// score: enough to settle a tie between two comparable listings, not enough to
// put a badly-matched cleaner above a well-matched one. Saturating at three
// stops the scheme turning into a leaderboard the biggest agency always wins.
// Both now live in RANKING.bonuses (server/ranking.mjs) with the rest of the
// search weights; the referral card reads the threshold from here.
const COMMUNITY_BOOST_AT = RANKING.bonuses.communityAt;

// --- Referrals --------------------------------------------------------------
// A cleaner earns $20 of credit toward future payments for every cleaner they
// refer who goes on to hold a paid plan for a month (see
// awardReferralIfQualified - it is no longer paid out on verification). The
// referral row is created at signup; the credit is stamped on when it qualifies.
//
// Every figure shown to a cleaner derives from this, so changing it here changes
// the banner, the referral card and the pre-launch email together. Credits
// already awarded keep the amount they were awarded at.
const REFERRAL_CREDIT_CENTS = 2000;

// The other half of the scheme: a cleaner earns $10 for every CUSTOMER they
// bring who goes on to book a clean. Smaller than the cleaner referral on
// purpose - a customer is worth less to the network than a cleaner, and pays us
// nothing directly - but it qualifies on a much shorter fuse, because a booking
// is a real clean in a real house rather than a subscription a month away.
//
// Both schemes pay into the same balance and use the same code. Which one a
// signup joins is decided by the role on the link, not by the code.
const CLIENT_REFERRAL_CREDIT_CENTS = 1000;
// Ambiguous characters (0/O, 1/I/L) removed so a code survives being read aloud.
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const makeReferralCode = () =>
  Array.from(randomBytes(6), (x) => CODE_ALPHABET[x % CODE_ALPHABET.length]).join('');

async function ensureReferralCode(cleanerId) {
  const { rows } = await query('select referral_code from cleaner_profiles where id = $1', [cleanerId]);
  if (rows[0]?.referral_code) return rows[0].referral_code;
  for (let i = 0; i < 10; i++) {
    const code = makeReferralCode();
    try {
      await query('update cleaner_profiles set referral_code = $2 where id = $1', [cleanerId, code]);
      return code;
    } catch (err) {
      if (err.code !== '23505') throw err; // collision — retry
    }
  }
  return null;
}

// Record who referred a brand-new cleaner. Silently does nothing on an unknown
// or self-referring code: a typo must never cost someone their signup.
async function linkReferral(newCleanerId, code) {
  const clean = String(code).trim().toUpperCase();
  if (!clean) return;
  const { rows } = await query('select id from cleaner_profiles where referral_code = $1', [clean]);
  const referrer = rows[0]?.id;
  if (!referrer || referrer === newCleanerId) return;
  try {
    await query(
      'insert into referrals (referrer_cleaner_id, referred_cleaner_id) values ($1, $2)',
      [referrer, newCleanerId]
    );
  } catch (err) {
    if (err.code !== '23505') throw err; // already referred — leave the first one
  }
}

// The customer side of the same code. Silently does nothing on an unknown code,
// exactly like the cleaner one: a typo must never cost someone their signup.
//
// Self-referral is blocked on the EMAIL, not the user id. The two sides are
// separate accounts - an (email, role) pair each - so a cleaner signing up as
// their own customer produces a different users row, and an id comparison would
// wave it straight through. The email is the only thing the two accounts of one
// person share, which makes it the only thing worth checking.
//
// Signing up as your own customer to bank $10 is the one cheat this scheme is
// wide open to otherwise, and it costs nothing to try.
async function linkClientReferral(newClientId, newUserEmail, code) {
  const clean = String(code).trim().toUpperCase();
  if (!clean) return;
  const { rows } = await query(
    `select cp.id, lower(u.email) as email
       from cleaner_profiles cp join users u on u.id = cp.user_id
      where cp.referral_code = $1`,
    [clean]
  );
  const referrer = rows[0];
  if (!referrer) return;
  // Normalised, not literal. A raw comparison is beaten by "vincent+1@", which
  // is the first thing anyone tries and lands in the same inbox.
  if (sameMailbox(referrer.email, newUserEmail)) return; // their own customer account
  try {
    await query(
      'insert into referrals (referrer_cleaner_id, referred_client_id) values ($1, $2)',
      [referrer.id, newClientId]
    );
  } catch (err) {
    if (err.code !== '23505') throw err; // already referred - the first one keeps them
  }
}

// Idempotent: the credit is only stamped when credited_at is still null, so
// nothing can pay twice however often this runs.
//
// The credit is earned when the person you referred has held a PAID plan for at
// least a month - not when they verify their ID, which is what it used to be.
//
// The distinction that matters: a paid month is revenue, an ID check is not. The
// old rule paid out on a signal anyone could produce in five minutes, which is
// fine as a growth hack and wrong as a commission.
//
// "A paid contract for a minimum period of one month" is read strictly:
//   - a real tier, not 'none'
//   - status 'active' or 'past_due' (past_due is a failed charge on a live
//     contract, not a cancellation - they are still on the hook for the month)
//   - trialing does NOT count; a trial is not a paid contract
//   - the paid period must have STARTED at least a month ago, and if they have
//     since cancelled, the cancellation must be at least a month after it began.
//     Signing up and cancelling inside the month earns nothing.
const REFERRAL_QUALIFY_SQL = `
  exists (
    select 1 from subscriptions sub
     where sub.cleaner_id = r.referred_cleaner_id
       and sub.tier <> 'none'
       and sub.status in ('active','past_due')
       and coalesce(sub.current_period_start, sub.created_at) <= now() - interval '1 month'
       and (sub.cancelled_at is null
            or sub.cancelled_at >= coalesce(sub.current_period_start, sub.created_at) + interval '1 month')
  )`;

// A customer referral qualifies the moment that customer has a clean in the
// diary - one enquiry of theirs with a date agreed on it. scheduled_on is the
// same column the pairings board reads as "booked", so the referral card and
// the scoreboard can never disagree about whether a booking happened.
//
// Any cleaner's booking counts, including the referrer's own. That is not a
// loophole left open, it is the main case: a cleaner bringing a customer they
// already clean for onto Match Maid is exactly the behaviour being paid for.
// It does mean the scheme is only as honest as the bookings are - two accounts
// and a fake date earn $10 - which is worth watching on the pairings board
// before paid plans make the credit worth anything.
const CLIENT_REFERRAL_QUALIFY_SQL = `
  r.referred_client_id is not null and exists (
    select 1 from enquiries e
     where e.client_id = r.referred_client_id
       and e.scheduled_on is not null
  )`;

// Award any referral this cleaner has earned. Safe to call repeatedly - the
// `credited_at is null` guard means a credit is only ever stamped once.
async function awardReferralIfQualified(cleanerId) {
  await query(
    `update referrals r set credit_cents = $2, credited_at = now()
      where r.referred_cleaner_id = $1 and r.credited_at is null and ${REFERRAL_QUALIFY_SQL}`,
    [cleanerId, REFERRAL_CREDIT_CENTS]
  );
}

// Credit the referral behind an enquiry that has just been booked, if there is
// one. Takes the enquiry rather than the client because both places that set a
// date have the enquiry id to hand and neither has the client id - and going
// via the enquiry means this can never be called for a booking that did not
// actually happen.
//
// Fire-and-forget at both call sites: a credit is not worth failing a booking
// over, and the nightly sweep picks up anything a hiccup here drops.
async function awardClientReferralForEnquiry(enquiryId) {
  await query(
    `update referrals r set credit_cents = $2, credited_at = now()
      where r.credited_at is null
        and r.referred_client_id = (select e.client_id from enquiries e where e.id = $1)
        and ${CLIENT_REFERRAL_QUALIFY_SQL}`,
    [enquiryId, CLIENT_REFERRAL_CREDIT_CENTS]
  );
}

// Sweep every uncredited referral. Nothing in the app creates a subscription
// yet, so today this awards nothing and that is correct - it starts paying out
// by itself the moment paid plans are real, rather than needing to be
// remembered and wired up then.
async function sweepReferralCredits() {
  const cleaners = await query(
    `update referrals r set credit_cents = $1, credited_at = now()
      where r.credited_at is null and r.referred_cleaner_id is not null and ${REFERRAL_QUALIFY_SQL}`,
    [REFERRAL_CREDIT_CENTS]
  );
  // The customer side is awarded on the booking itself as well as here. This is
  // the backstop: a booking made while the mail or the process hiccuped still
  // gets paid the next time the sweep runs.
  const clients = await query(
    `update referrals r set credit_cents = $1, credited_at = now()
      where r.credited_at is null and ${CLIENT_REFERRAL_QUALIFY_SQL}`,
    [CLIENT_REFERRAL_CREDIT_CENTS]
  );
  return { cleaners: cleaners.rowCount, clients: clients.rowCount };
}

// A removed account keeps every row it owns — enquiries, threads, reviews all
// stay put for the other party — but cannot be used until the owner reactivates.
// users.status is the single source of truth; the public directory filters on it.
const REMOVED = 'removed';
// Closing an account starts a cooling-off period before it can come back.
const REACTIVATE_COOLDOWN_MONTHS = 2;
function reactivateReadyDate(removedAt) {
  const d = new Date(removedAt);
  d.setMonth(d.getMonth() + REACTIVATE_COOLDOWN_MONTHS);
  return d;
}

// Call only once credentials are verified, so we never leak account state to a
// stranger. Returns an error body to send, or null to let the sign-in proceed.
async function gateRemoved(user, reactivate) {
  if (user.status !== REMOVED) return null;
  // The cooling-off period applies to cleaners only — customers can close and
  // rejoin freely. removed_at can be null for accounts closed before this
  // shipped, which also keeps the old immediate-reactivation behaviour.
  const { rows } = await query('select removed_at from users where id = $1', [user.id]);
  const removedAt = rows[0]?.removed_at ? new Date(rows[0].removed_at) : null;
  if (user.role === 'cleaner' && removedAt) {
    const readyAt = reactivateReadyDate(removedAt);
    if (Date.now() < readyAt.getTime()) {
      return {
        error: `This account was closed and is in a ${REACTIVATE_COOLDOWN_MONTHS}-month cooling-off period. You can reactivate it from ${readyAt.toLocaleDateString('en-NZ', { day: 'numeric', month: 'long', year: 'numeric' })}.`,
        cooldown: true,
        reactivateAfter: readyAt.toISOString(),
      };
    }
  }
  if (!reactivate)
    return {
      error: 'This profile was removed. Reactivate it to get your account and data back.',
      deactivated: true,
    };
  await query("update users set status = 'active', removed_at = null, updated_at = now() where id = $1", [user.id]);
  user.status = 'active';
  return null;
}

// First-touch attribution off the signup call. Client-supplied, so it is
// clamped rather than trusted: five short strings, lowercased where they are
// grouped on. Missing or unusable -> all nulls, which the dashboard reports as
// "unknown". Never defaulted to 'direct': an untagged campaign would then be
// silently credited to a channel it had nothing to do with.
function cleanAttribution(a) {
  const NONE = { source: null, medium: null, campaign: null, referrer: null, landing: null };
  if (!a || typeof a !== 'object') return NONE;
  const str = (v, max, lower) => {
    if (typeof v !== 'string') return null;
    const s = v.trim().slice(0, max);
    if (!s) return null;
    return lower ? s.toLowerCase() : s;
  };
  const source = str(a.source, 80, true);
  if (!source) return NONE; // medium/campaign are meaningless without it
  return {
    source,
    medium: str(a.medium, 80, true),
    campaign: str(a.campaign, 120, true),
    referrer: str(a.referrer, 300, false),
    landing: str(a.landing, 200, false),
  };
}

// Shared slot model (must match the front end).
// Days: 0=Mon … 6=Sun. Three slots per day.
const SLOT_START = { morning: '08:00', afternoon: '12:00', evening: '17:00' };
const SLOT_END = { morning: '12:00', afternoon: '17:00', evening: '21:00' };
const START_TO_SLOT = { '08:00': 'morning', '12:00': 'afternoon', '17:00': 'evening' };

// --- Auth: register ---------------------------------------------------------
app.post('/api/register', async (req, res) => {
  try {
    const { role, fullName, email, password, referralCode, attribution } = req.body ?? {};
    // Which marketplace they are joining. Sent by the page they signed up on,
    // and checked against where they actually are.
    const country = reqCountry(req);
    const geo = geoBlockReason(req, country);
    if (geo) return res.status(403).json({ error: geo });

    const dbRole = ROLE_MAP[role];
    if (!dbRole) return res.status(400).json({ error: 'Choose maid or customer.' });
    if (!fullName || !email || !password)
      return res.status(400).json({ error: 'Name, email and password are all required.' });

    const password_hash = await bcrypt.hash(password, 10);

    // Email confirmation is a hard gate — but only when email actually works.
    // With no provider configured the code could never arrive, so we skip the
    // gate entirely and sign them straight in (the pre-email behaviour).
    const gateOn = emailEnabled();
    const code = gateOn ? makeCode() : null;
    const acq = cleanAttribution(attribution);
    const { rows } = await query(
      `insert into users (email, role, full_name, password_hash, email_verified, verify_code, verify_expires,
                          acq_source, acq_medium, acq_campaign, acq_referrer, acq_landing, country)
       values ($1, $2, $3, $4, $5, $6, ${gateOn ? "now() + interval '15 minutes'" : 'null'}, $7, $8, $9, $10, $11, $12)
       returning id, role, full_name, email, country`,
      [email.toLowerCase().trim(), dbRole, fullName.trim(), password_hash, !gateOn, code,
       acq.source, acq.medium, acq.campaign, acq.referrer, acq.landing, country]
    );
    const user = rows[0];

    // Give them the matching empty profile so the rest of the app is coherent.
    if (dbRole === 'cleaner') {
      const cp = await query('insert into cleaner_profiles (user_id) values ($1) returning id', [user.id]);
      const cleanerId = cp.rows[0].id;
      await ensureReferralCode(cleanerId);
      // A bad or unknown code must never block a signup — it just earns nobody.
      if (referralCode) await linkReferral(cleanerId, referralCode);
    } else {
      const lp = await query(
        'insert into client_profiles (user_id) values ($1) returning id',
        [user.id]
      );
      // A customer can arrive on a cleaner's invite or quick-book link. Same
      // code as the cleaner scheme; the role they signed up in decides which
      // half of it they join.
      if (referralCode) await linkClientReferral(lp.rows[0].id, user.email, referralCode);
    }

    if (gateOn) {
      // Only hold the account for a code if the email actually went out. If the
      // send fails (e.g. the Resend domain isn't verified yet), don't strand
      // them at a code screen with no code — confirm and sign them straight in.
      const sent = await sendVerificationEmail({ to: user.email, name: user.full_name, code });
      if (sent && sent.ok) {
        return res.status(201).json({ needsVerification: true, userId: user.id, email: user.email });
      }
      await query(
        'update users set email_verified = true, verify_code = null, verify_expires = null where id = $1',
        [user.id]
      );
      return res.status(201).json({ user: publicUser({ ...user, email_verified: true }) });
    }
    res.status(201).json({ user: publicUser(user) });
  } catch (err) {
    // Unique is on (email, role), so this only fires for the side they asked
    // for. The same address is still free to register on the other side.
    if (err.code === '23505')
      return res.status(409).json({
        error: `That email already has a ${SIDE_NAME[ROLE_MAP[req.body?.role]] || 'Match Maid'} account. Log in instead.`,
      });
    console.error(err);
    res.status(500).json({ error: 'Something went wrong. Try again.' });
  }
});

// --- Auth: confirm email with a code ---------------------------------------
// Issue a fresh code + expiry to a user and email it. Shared by resend and by
// login when it meets an unverified account.
async function issueVerificationCode(user) {
  const code = makeCode();
  await query(
    "update users set verify_code = $2, verify_expires = now() + interval '15 minutes', updated_at = now() where id = $1",
    [user.id, code]
  );
  return sendVerificationEmail({ to: user.email, name: user.full_name, code });
}

app.post('/api/verify-email', async (req, res) => {
  try {
    const { userId, code } = req.body ?? {};
    if (!userId || !code) return res.status(400).json({ error: 'Enter the code we emailed you.' });
    const { rows } = await query(
      'select id, role, full_name, email, country, email_verified, verify_code, verify_expires from users where id = $1',
      [userId]
    );
    const user = rows[0];
    if (!user) return res.status(404).json({ error: 'Account not found.' });
    if (user.email_verified) return res.json({ user: publicUser(user) }); // already done — let them in
    if (!user.verify_code || !user.verify_expires || new Date(user.verify_expires) < new Date())
      return res.status(400).json({ error: 'That code has expired. Send a new one.', expired: true });
    if (String(code).trim() !== String(user.verify_code))
      return res.status(400).json({ error: "That code doesn't match. Check it and try again." });

    await query(
      'update users set email_verified = true, verify_code = null, verify_expires = null, updated_at = now() where id = $1',
      [user.id]
    );
    await ensureProfile(user.id, user.role);
    res.json({ user: publicUser(user) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not confirm your email. Try again.' });
  }
});

app.post('/api/resend-code', async (req, res) => {
  try {
    const { userId } = req.body ?? {};
    if (!userId) return res.status(400).json({ error: 'userId is required.' });
    const { rows } = await query('select id, full_name, email, email_verified from users where id = $1', [userId]);
    const user = rows[0];
    if (!user) return res.status(404).json({ error: 'Account not found.' });
    if (user.email_verified) return res.json({ ok: true, alreadyVerified: true });
    await issueVerificationCode(user);
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not resend the code. Try again.' });
  }
});

// --- Auth: login ------------------------------------------------------------
// The two sides are separate accounts. An account is an (email, role) pair, so
// we authenticate on email + role + password: a maid login never reaches the
// hirer portal, even from the same address. The same person may hold both, but
// they are two accounts with two passwords and two sets of data.
//
// A safety net for rows predating the split; registration already makes the
// profile. It only ever provisions the account's OWN side.
async function ensureProfile(userId, dbRole) {
  const table = dbRole === 'cleaner' ? 'cleaner_profiles' : 'client_profiles';
  const { rows } = await query(`select 1 from ${table} where user_id = $1`, [userId]);
  if (!rows.length) await query(`insert into ${table} (user_id) values ($1)`, [userId]);
}

app.post('/api/login', async (req, res) => {
  try {
    const { role, email, password, reactivate } = req.body ?? {};
    const dbRole = ROLE_MAP[role];
    if (!dbRole) return res.status(400).json({ error: 'Choose maid or customer.' });
    if (!email || !password)
      return res.status(400).json({ error: 'Email and password are required.' });

    const { rows } = await query(
      'select id, role, full_name, email, country, password_hash, status, email_verified from users where email = $1 and role = $2',
      [email.toLowerCase().trim(), dbRole]
    );
    let user = rows[0];
    // Wrong door, right account. The site header's "Log in" opens the CUSTOMER
    // login on every page, so a cleaner who signed up from the cleaner pages and
    // comes back through the header was told "Wrong email or password" - with
    // both correct - because no customer account exists for them. When this
    // side has no account at all, try the other side, and only on a matching
    // password sign them into the account they actually own (and its portal).
    // Someone who holds both accounts always gets the side they asked for.
    if (!user) {
      const other = await query(
        'select id, role, full_name, email, country, password_hash, status, email_verified from users where email = $1 and role <> $2',
        [email.toLowerCase().trim(), dbRole]
      );
      if (other.rows.length === 1) user = other.rows[0];
    }
    const ok = user && user.password_hash && (await bcrypt.compare(password, user.password_hash));
    // Deliberately the same message whether the address is unknown, the password
    // is wrong, or the account exists only on the other side: naming which would
    // tell a stranger that this person cleans for a living.
    if (!ok) return res.status(401).json({ error: 'Wrong email or password.' });

    const gate = await gateRemoved(user, reactivate);
    if (gate) return res.status(403).json(gate);

    // An account that signed up but never confirmed its email can't log in until
    // it does. Reissue a fresh code and hand the client the verify step — but
    // only if the code actually sends. If it can't (unverified domain), confirm
    // the account rather than lock the owner out of their own login.
    if (emailEnabled() && !user.email_verified) {
      const sent = await issueVerificationCode(user);
      if (sent && sent.ok) {
        return res.status(403).json({ needsVerification: true, userId: user.id, email: user.email });
      }
      await query(
        'update users set email_verified = true, verify_code = null, verify_expires = null where id = $1',
        [user.id]
      );
    }

    await ensureProfile(user.id, user.role);
    stampLogin(user.id);
    res.json({ user: publicUser(user) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Something went wrong. Try again.' });
  }
});

// --- Last login -------------------------------------------------------------
// One of the "recently active" signals in search ranking (see ranking.mjs).
// Only stamped on a real sign-in - a password or Google check - so it can't be
// nudged by anything that merely names a user id. Same lazy column pattern as
// the reset columns below: no separate migration to forget to run.
let activityColumnReady = null;
function ensureActivityColumn() {
  activityColumnReady ??= query('alter table users add column if not exists last_login_at timestamptz')
    .catch((err) => { activityColumnReady = null; throw err; });
  return activityColumnReady;
}
function stampLogin(userId) {
  ensureActivityColumn()
    .then(() => query('update users set last_login_at = now() where id = $1', [userId]))
    .catch((err) => console.error('last_login_at stamp failed:', err.message));
}

// --- Auth: forgot / reset password -----------------------------------------
// A link, not a code: the person may open the email on their phone having asked
// on a laptop, and a long random token in a link cannot be guessed the way six
// digits can. Only its hash is stored, so a database read does not hand anyone
// a working reset link. Valid for an hour, and spent on first use.
//
// The columns are ensured here, once per process, rather than by a separate
// migration script: a reset feature that 500s because nobody ran a script is
// exactly the kind of thing that gets noticed by a locked-out user first.
let resetColumnsReady = null;
function ensureResetColumns() {
  resetColumnsReady ??= (async () => {
    await query('alter table users add column if not exists reset_token_hash text');
    await query('alter table users add column if not exists reset_expires timestamptz');
  })().catch((err) => { resetColumnsReady = null; throw err; });
  return resetColumnsReady;
}
const RESET_TTL_MINUTES = 60;
const hashToken = (t) => createHash('sha256').update(String(t)).digest('hex');

app.post('/api/forgot-password', async (req, res) => {
  try {
    const { email, role } = req.body ?? {};
    const dbRole = ROLE_MAP[role];
    const addr = String(email || '').toLowerCase().trim();
    if (!addr) return res.status(400).json({ error: 'Enter the email you signed up with.' });
    await ensureResetColumns();

    // Same account choice as login: the side they asked for, or failing that
    // their only account, so a cleaner who came in through the customer door
    // still gets a link that works.
    const { rows } = await query(
      `select id, role, full_name, email, country, status, reset_expires from users
        where email = $1 order by (role = $2) desc`,
      [addr, dbRole || '']
    );
    const user = rows[0] && (rows[0].role === dbRole || rows.length === 1) ? rows[0] : null;

    // Not more than one email a minute per account, so the button cannot be
    // used to flood someone's inbox.
    const recent = user?.reset_expires
      && new Date(user.reset_expires).getTime() - Date.now() > (RESET_TTL_MINUTES - 1) * 60000;
    if (user && !recent) {
      const token = randomBytes(32).toString('hex');
      await query(
        `update users set reset_token_hash = $2,
                reset_expires = now() + interval '${RESET_TTL_MINUTES} minutes', updated_at = now()
          where id = $1`,
        [user.id, hashToken(token)]
      );
      const base = user.country === 'AU' && AU_ORIGIN ? AU_ORIGIN : NZ_ORIGIN;
      const side = user.role === 'cleaner' ? 'maid' : 'customer';
      const link = `${base}/login?role=${side}&reset=${token}${user.country === 'AU' ? '&country=AU' : ''}`;
      await sendPasswordResetEmail({
        to: user.email, name: user.full_name, link, minutes: RESET_TTL_MINUTES, country: user.country,
      });
    }
    // The same answer whether or not the address has an account: saying "no
    // account here" would tell a stranger who does and does not use the site.
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not send the reset email. Try again.' });
  }
});

app.post('/api/reset-password', async (req, res) => {
  try {
    const { token, password } = req.body ?? {};
    if (!token) return res.status(400).json({ error: 'This reset link is incomplete. Request a new one.' });
    if (!password || String(password).length < 8)
      return res.status(400).json({ error: 'Choose a password of at least 8 characters.' });
    await ensureResetColumns();

    const { rows } = await query(
      `select id, role, full_name, email, country, status from users
        where reset_token_hash = $1 and reset_expires > now()`,
      [hashToken(token)]
    );
    const user = rows[0];
    if (!user)
      return res.status(400).json({ error: 'This reset link has expired or has already been used. Request a new one.', expired: true });

    const hash = await bcrypt.hash(String(password), 10);
    // Opening the link proves they own the inbox, so it confirms the email too -
    // otherwise a reset would sign them straight into the code step.
    await query(
      `update users set password_hash = $2, reset_token_hash = null, reset_expires = null,
              email_verified = true, verify_code = null, verify_expires = null, updated_at = now()
        where id = $1`,
      [user.id, hash]
    );
    // A removed account still has to come back through the reactivate prompt,
    // so it gets the new password but not a session.
    if (user.status === REMOVED) return res.json({ ok: true, loginRequired: true });
    await ensureProfile(user.id, user.role);
    res.json({ ok: true, user: publicUser(user) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not reset your password. Try again.' });
  }
});

// --- Auth: Sign in with Google ---------------------------------------------
// The client sends the Google ID-token ("credential"); we verify it with
// Google's tokeninfo endpoint, then find-or-create the user by email AND role.
// Matching on email alone would hand a maid's account to whoever signed in from
// the hirer page with the same address.
// Requires GOOGLE_CLIENT_ID in the environment to be enforced (recommended).
app.post('/api/auth/google', async (req, res) => {
  try {
    const { credential, role, reactivate, attribution } = req.body ?? {};
    const dbRole = ROLE_MAP[role] || 'client';
    if (!credential) return res.status(400).json({ error: 'Missing Google credential.' });

    const info = await fetch(
      'https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(credential)
    ).then((r) => (r.ok ? r.json() : null));

    if (!info || !info.email || info.email_verified !== 'true')
      return res.status(401).json({ error: 'Google sign-in could not be verified.' });
    if (process.env.GOOGLE_CLIENT_ID && info.aud !== process.env.GOOGLE_CLIENT_ID)
      return res.status(401).json({ error: 'This Google sign-in is not configured for Match Maid.' });

    const email = String(info.email).toLowerCase().trim();
    let { rows } = await query(
      'select id, role, full_name, email, country, status from users where email = $1 and role = $2',
      [email, dbRole]
    );
    let user = rows[0];
    if (!user) {
      // Creating an account, so the NZ-only gate applies. Existing users fall
      // through to the else branch and can still sign in from anywhere - we
      // only block new signups, not travelling customers.
      const geo = geoBlockReason(req, reqCountry(req));
      if (geo) return res.status(403).json({ error: geo });
      // No account on THIS side yet. One on the other side is irrelevant: the
      // unique index is on (email, role), so this insert stands on its own.
      // No password login for Google accounts — store an unusable random hash.
      const hash = await bcrypt.hash('google-' + credential.slice(0, 24) + Date.now(), 10);
      // Google already verified this address, so the account is confirmed on
      // creation — no code step for Google sign-ups.
      // Only on creation: an existing user keeps whatever first touch they were
      // recorded with, so signing in again never rewrites their origin.
      const gacq = cleanAttribution(attribution);
      ({ rows } = await query(
        `insert into users (email, role, full_name, password_hash, email_verified,
                            acq_source, acq_medium, acq_campaign, acq_referrer, acq_landing, country)
         values ($1, $2, $3, $4, true, $5, $6, $7, $8, $9, $10) returning id, role, full_name, email, country`,
        [email, dbRole, info.name || email.split('@')[0], hash,
         gacq.source, gacq.medium, gacq.campaign, gacq.referrer, gacq.landing, reqCountry(req)]
      ));
      user = rows[0];
    } else {
      const gate = await gateRemoved(user, reactivate);
      if (gate) return res.status(403).json(gate);
    }
    await ensureProfile(user.id, user.role);
    stampLogin(user.id);
    res.json({ user: publicUser(user) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Google sign-in failed. Please try again.' });
  }
});

// A cleaner's referral code, credit balance, and who they've brought in.
app.get('/api/referrals', async (req, res) => {
  try {
    const userId = req.query.userId;
    if (!userId) return res.status(400).json({ error: 'userId is required.' });
    const cleanerId = await cleanerIdForUser(userId);
    if (!cleanerId) return res.status(404).json({ error: 'No cleaner profile for that user.' });

    const code = await ensureReferralCode(cleanerId);
    const { rows } = await query(
      `select r.credited_at, r.credit_cents,
              cp.id_verified,
              -- Whichever side of the scheme this row belongs to. A cleaner is
              -- named as they list; a customer gets a first name only, the same
              -- as everywhere else they appear in public.
              case when r.referred_cleaner_id is not null then 'cleaner' else 'customer' end as kind,
              case when r.referred_cleaner_id is not null
                   then coalesce(nullif(cp.business_name, ''), cu.full_name)
                   else split_part(trim(lu.full_name), ' ', 1) end as name,
              -- A referred customer has booked once any enquiry of theirs
              -- carries a date. Shown even before the credit is stamped so the
              -- card can say what is still owed rather than only what landed.
              exists (select 1 from enquiries e
                       where e.client_id = r.referred_client_id and e.scheduled_on is not null) as has_booked
         from referrals r
         left join cleaner_profiles cp on cp.id = r.referred_cleaner_id
         left join users cu on cu.id = cp.user_id
         left join client_profiles lp on lp.id = r.referred_client_id
         left join users lu on lu.id = lp.user_id
        where r.referrer_cleaner_id = $1
        order by r.created_at desc`,
      [cleanerId]
    );

    const creditCents = rows.reduce((a, r) => a + (r.credit_cents || 0), 0);
    const customers = rows.filter((r) => r.kind === 'customer');
    res.json({
      code,
      creditCents,
      creditDollars: creditCents / 100,
      perReferralDollars: REFERRAL_CREDIT_CENTS / 100,
      perCustomerDollars: CLIENT_REFERRAL_CREDIT_CENTS / 100,
      earned: rows.filter((r) => r.credited_at).length,
      pending: rows.filter((r) => !r.credited_at).length,
      // How far up the rankings the credited customer referrals have moved
      // them, so the promise on the card is reported back rather than claimed.
      customersBooked: customers.filter((r) => r.credited_at).length,
      boostAt: COMMUNITY_BOOST_AT,
      referrals: rows.map((r) => ({
        kind: r.kind,
        name: r.name,
        idVerified: !!r.id_verified,
        booked: !!r.has_booked,
        credited: !!r.credited_at,
        creditDollars: (r.credit_cents || 0) / 100,
      })),
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not load your referrals.' });
  }
});

// --- Account: pause / resume listing ----------------------------------------
// Pausing hides a cleaner from browse, search and match without touching their
// account, threads or reviews. listing_status already has a 'paused' value and
// every public query filters on 'active', so this is the whole mechanism.
// Resuming puts them back to 'active'; a cleaner who never published stays draft.
app.post('/api/profile/pause', async (req, res) => {
  try {
    const { userId, paused } = req.body ?? {};
    if (!userId || typeof paused !== 'boolean')
      return res.status(400).json({ error: 'userId and paused (true/false) are required.' });
    const cleanerId = await cleanerIdForUser(userId);
    if (!cleanerId) return res.status(404).json({ error: 'No cleaner profile for that user.' });

    const { rows } = await query(
      `update cleaner_profiles
          set listing_status = $2::listing_status, updated_at = now()
        where id = $1
      returning listing_status`,
      [cleanerId, paused ? 'paused' : 'active']
    );
    res.json({ ok: true, listingStatus: rows[0].listing_status });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not update your listing.' });
  }
});

// --- Account: remove profile (soft) -----------------------------------------
// Never a hard delete: enquiries, conversations, messages, bookings and reviews
// all reference the profile, and the other party should keep their history.
// Flipping users.status pulls the listing out of the directory immediately;
// signing back in with { reactivate: true } restores the account untouched.
app.post('/api/profile/remove', async (req, res) => {
  try {
    const { userId } = req.body ?? {};
    if (!userId) return res.status(400).json({ error: 'userId is required.' });
    const { rowCount } = await query(
      `update users set status = $2, removed_at = now(), updated_at = now() where id = $1 and status <> $2`,
      [userId, REMOVED]
    );
    if (!rowCount) return res.status(404).json({ error: 'No active account for that user.' });
    // Tell the client when they'll be able to reactivate, so the confirmation
    // message can be specific.
    res.json({ ok: true, reactivateAfter: reactivateReadyDate(new Date()).toISOString(), cooldownMonths: REACTIVATE_COOLDOWN_MONTHS });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not remove the profile.' });
  }
});

// --- Directory data (used later by the search screen) -----------------------
// Region comes back too: nationwide, suburb names repeat (Richmond, Bishopdale
// and Hillsborough all exist in more than one region), so the picker groups by
// region and callers should send the id rather than the bare name.
app.get('/api/suburbs', async (req, res) => {
  // lat/lng ride along so the radius picker can show "covers 34 suburbs" as the
  // circle is dragged, without a round trip per pixel. The server recomputes the
  // same set on save - this copy is only for display.
  //
  // Country-scoped: an Australian picker offering Auckland suburbs would let
  // someone attach themselves to the wrong marketplace in one click.
  const { rows } = await query(
    `select id, name, region, territorial_authority, lat, lng from suburbs
      where country = $1 order by region, name`,
    [reqCountry(req)]
  );
  res.json(rows.map((r) => ({ ...r, lat: r.lat == null ? null : Number(r.lat), lng: r.lng == null ? null : Number(r.lng) })));
});

// Suburbs whose centre falls inside a circle. Haversine in SQL: 1,688 rows is
// far too few to justify PostGIS.
const RADIUS_SQL = `6371 * acos(least(1,
  cos(radians($1)) * cos(radians(lat)) * cos(radians(lng) - radians($2))
  + sin(radians($1)) * sin(radians(lat))))`;
async function suburbsWithin(lat, lng, km, excluded = [], country = DEFAULT_COUNTRY) {
  const { rows } = await query(
    `select id from suburbs
      where country = $4 and lat is not null and ${RADIUS_SQL} <= $3`,
    [lat, lng, km, country]
  );
  const off = new Set(excluded.map(Number));
  return rows.map((r) => r.id).filter((id) => !off.has(id));
}

// Resolve a suburb to its id. Prefer an explicit id from the client: with the
// nationwide list a bare name is ambiguous (four Richmonds), and the old
// `where name = $1 limit 1` would silently attach someone to another region's
// suburb of the same name. Name lookup stays as a fallback for older callers.
async function resolveSuburbId(suburbId, name, country = DEFAULT_COUNTRY, region = null) {
  const id = Number(suburbId);
  if (Number.isInteger(id) && id > 0) {
    // An explicit id already carries its country; take it as given, but do not
    // let it silently cross marketplaces.
    const byId = await query('select id from suburbs where id = $1 and country = $2', [id, country]);
    if (byId.rows[0]) return byId.rows[0].id;
  }
  if (!name) return null;
  const byName = await query(
    `select id from suburbs where name = $1 and country = $2
       and ($3::text is null or region = $3) order by id limit 1`,
    [name, country, region]
  );
  return byName.rows[0]?.id ?? null;
}

// The region a browse-picker city sits in ("Christchurch" -> Canterbury).
//
// Browse searches by suburb NAME, and names repeat across regions: Christchurch
// (all) includes Richmond, Bishopdale, Burnside, Merivale and Redwood, every one
// of which is also a suburb of Nelson, Dunedin, Tauranga or Wellington. Matching
// on name alone put a Nelson cleaner covering Richmond into Christchurch
// results, and customers messaged people who could never reach them. (name,
// region) is unique, so the region pins each name to the one real place.
// Null for an unknown town - callers then fall back to the country alone.
function townRegion(country, town) {
  if (!town) return null;
  const c = (COVERAGE_CITIES[country] || []).find((x) => x.region && x.name === town);
  return c ? c.region : null;
}

app.get('/api/services', async (_req, res) => {
  const { rows } = await query('select id, name, slug from service_types order by name');
  res.json(rows);
});

// The hourly rates of every active cleaner covering a suburb + service, so the
// search slider can show where the actual supply of cleaners sits on the price
// scale. Just the numbers — the client buckets them into a histogram.
app.get('/api/cleaner-rates', async (req, res) => {
  try {
    const { suburb, suburbs, service, town } = req.query;
    // Accept a single suburb or a comma-separated list (a whole-city search).
    const subList = suburbs
      ? String(suburbs).split(',').map((s) => s.trim()).filter(Boolean)
      : suburb ? [suburb] : [];
    if (!subList.length || !service) return res.status(400).json({ error: 'Pick a suburb and a service.' });
    const country = reqCountry(req);
    const { rows } = await query(
      // distinct on the cleaner: covering several of the listed suburbs must not
      // count their rate more than once in the histogram.
      `select distinct cp.id, cp.hourly_rate as rate
         from cleaner_profiles cp
         join cleaner_service_areas csa on csa.cleaner_id = cp.id
         join suburbs s on s.id = csa.suburb_id
         join cleaner_services cs on cs.cleaner_id = cp.id
         join service_types st on st.id = cs.service_type_id
        where cp.listing_status = 'active' and ${notAdminListing('cp')} and s.country = $3
          and s.name = any($1) and st.slug = $2 and cp.hourly_rate is not null
          -- Same-named suburbs in other regions are other places; see townRegion().
          and ($4::text is null or s.region = $4)
          and ${atOrAboveFloor('cp.hourly_rate', 's')}`,
      [subList, service, country, townRegion(country, town)]
    );
    res.json({ rates: rows.map((r) => Number(r.rate)).filter((n) => Number.isFinite(n)) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not load rates.' });
  }
});

// What comparable cleaners charge, so a cleaner setting their price can see
// where it sits. Compared per clean type off clean_rates, NOT off hourly_rate:
// hourly_rate is the mid of a band across types, so it would measure a $45
// regular against someone else's regular/deep midpoint.
//
// The comparison set is the cleaners competing for the same work — active
// listings covering at least one suburb this cleaner covers — with the asking
// cleaner excluded, because a benchmark you are part of moves when you move.
// Before any service areas are saved (the setup wizard asks for price first)
// there is no local set to compare against, so it falls back to the whole
// country and says so.
const MIN_BENCHMARK_SAMPLE = 3; // below this an "average" is one opinion, not a market
app.get('/api/rate-benchmark', async (req, res) => {
  try {
    const cleanerId = await cleanerIdForUser(req.query.userId);
    if (!cleanerId) return res.status(404).json({ error: 'No cleaner profile for that user.' });

    const own = await query(
      `select s.id, s.country from cleaner_service_areas csa
         join suburbs s on s.id = csa.suburb_id where csa.cleaner_id = $1`,
      [cleanerId]
    );
    const areaIds = own.rows.map((r) => r.id);
    const country = own.rows[0]?.country || reqCountry(req);
    const local = areaIds.length > 0;

    const { rows } = await query(
      `select distinct cp.id, cp.clean_rates
         from cleaner_profiles cp
         join cleaner_service_areas csa on csa.cleaner_id = cp.id
         join suburbs s on s.id = csa.suburb_id
        where cp.listing_status = 'active' and ${notAdminListing('cp')} and s.country = $1
          and cp.id <> $2 and cp.clean_rates is not null
          ${local ? 'and s.id = any($3)' : ''}`,
      local ? [country, cleanerId, areaIds] : [country, cleanerId]
    );

    // One average per clean type. A cleaner who does not offer a type has no
    // fee for it and simply does not count towards that type's average.
    const rates = {};
    for (const r of rows) {
      const cr = r.clean_rates && typeof r.clean_rates === 'object' ? r.clean_rates : {};
      for (const slug of ['regular', 'deep', 'airbnb']) {
        const v = Number(cr[slug]);
        if (Number.isFinite(v) && v > 0) (rates[slug] ||= []).push(v);
      }
    }
    const benchmarks = {};
    for (const [slug, vals] of Object.entries(rates)) {
      if (vals.length < MIN_BENCHMARK_SAMPLE) continue;
      benchmarks[slug] = {
        average: Math.round(vals.reduce((a, b) => a + b, 0) / vals.length),
        count: vals.length,
      };
    }
    res.json({ scope: local ? 'area' : 'country', country, benchmarks });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not load rate benchmarks.' });
  }
});

// --- Cleaner availability -------------------------------------------------
// The maid's weekly grid of AM/Lunch/PM slots, stored in availability_rules.
async function cleanerIdForUser(userId) {
  const { rows } = await query('select id from cleaner_profiles where user_id = $1', [userId]);
  return rows[0]?.id ?? null;
}

app.get('/api/availability', async (req, res) => {
  try {
    const cleanerId = await cleanerIdForUser(req.query.userId);
    if (!cleanerId) return res.status(404).json({ error: 'No cleaner profile for that user.' });
    const { rows } = await query(
      `select day_of_week, to_char(start_time,'HH24:MI') as start
         from availability_rules where cleaner_id = $1`,
      [cleanerId]
    );
    const slots = rows
      .map((r) => ({ day: r.day_of_week, slot: START_TO_SLOT[r.start] }))
      .filter((s) => s.slot);

    // Dates the weekly pattern says they work but they have marked off. Only
    // from today forward - a month view has no use for last winter's day off,
    // and left unbounded the list would grow for ever.
    const ex = await query(
      `select to_char(exception_date, 'YYYY-MM-DD') as date, is_available, reason
         from availability_exceptions
        where cleaner_id = $1 and exception_date >= current_date - 1
        order by exception_date`,
      [cleanerId]
    );
    res.json({
      slots,
      exceptions: ex.rows.map((r) => ({ date: r.date, available: r.is_available, reason: r.reason || '' })),
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not load availability.' });
  }
});

// A single date marked off (or put back on). Kept separate from the weekly
// grid: one is "most Tuesdays", the other is "not this Tuesday", and saving the
// whole pattern to record a day off would be a strange way to say it.
app.post('/api/availability/exception', async (req, res) => {
  try {
    const { userId, date, off, reason } = req.body ?? {};
    if (!userId || !/^\d{4}-\d{2}-\d{2}$/.test(String(date || '')))
      return res.status(400).json({ error: 'userId and a YYYY-MM-DD date are required.' });
    const cleanerId = await cleanerIdForUser(userId);
    if (!cleanerId) return res.status(404).json({ error: 'No cleaner profile for that user.' });

    if (off) {
      await query(
        `insert into availability_exceptions (cleaner_id, exception_date, is_available, reason)
         values ($1, $2, false, $3)
         on conflict (cleaner_id, exception_date)
           do update set is_available = false, reason = excluded.reason`,
        [cleanerId, date, String(reason || '').slice(0, 120) || null]
      );
    } else {
      // Clearing an exception means "back to whatever the weekly pattern says",
      // which is a deletion rather than an is_available = true row.
      await query('delete from availability_exceptions where cleaner_id = $1 and exception_date = $2',
        [cleanerId, date]);
    }
    res.json({ ok: true, date, off: !!off });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not save that day.' });
  }
});

app.put('/api/availability', async (req, res) => {
  try {
    const { userId, slots } = req.body ?? {};
    if (!userId || !Array.isArray(slots))
      return res.status(400).json({ error: 'userId and slots[] are required.' });
    const cleanerId = await cleanerIdForUser(userId);
    if (!cleanerId) return res.status(404).json({ error: 'No cleaner profile for that user.' });

    // Replace the whole grid each save: simplest and matches the UI.
    await query('delete from availability_rules where cleaner_id = $1', [cleanerId]);
    let saved = 0;
    for (const s of slots) {
      const start = SLOT_START[s?.slot];
      if (start == null || s.day == null || s.day < 0 || s.day > 6) continue;
      await query(
        `insert into availability_rules (cleaner_id, day_of_week, start_time, end_time)
         values ($1, $2, $3, $4)`,
        [cleanerId, s.day, start, SLOT_END[s.slot]]
      );
      saved++;
    }
    res.json({ ok: true, saved });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not save availability.' });
  }
});

// --- Cleaner profile (load + save for real) --------------------------------
app.get('/api/profile', async (req, res) => {
  try {
    const userId = req.query.userId;
    if (!userId) return res.status(400).json({ error: 'userId is required.' });
    const { rows } = await query(
      `select cp.id, cp.business_name, cp.bio, cp.years_experience, cp.listing_status,
              cp.hourly_rate, cp.hourly_rate_min, cp.hourly_rate_max,
              cp.avg_rating, cp.review_count, cp.addons,
              cp.id_verified, cp.police_verified, cp.insurance_verified,
              cp.brings_products, cp.profile_photo_url, cp.service_surcharges,
              cp.residential_address, cp.clean_rates,
              cp.service_lat, cp.service_lng, cp.service_radius_km, cp.service_excluded,
              u.full_name, u.email, u.country
         from cleaner_profiles cp join users u on u.id = cp.user_id
        where cp.user_id = $1`,
      [userId]
    );
    if (!rows.length) return res.status(404).json({ error: 'No cleaner profile for that user.' });
    const cp = rows[0];
    const svc = await query(
      `select st.slug from cleaner_services cs join service_types st on st.id = cs.service_type_id where cs.cleaner_id = $1`,
      [cp.id]
    );
    // Ids as well as names: the maid's own editor sends ids back, so a suburb
    // whose name exists in several regions (Richmond, Bishopdale) resolves to
    // the exact one they picked rather than the first row that matches by name.
    const areas = await query(
      `select s.id, s.name, s.region from cleaner_service_areas csa join suburbs s on s.id = csa.suburb_id where csa.cleaner_id = $1`,
      [cp.id]
    );
    res.json({
      businessName: cp.business_name,
      bio: cp.bio,
      years: cp.years_experience,
      listingStatus: cp.listing_status,
      rateMin: cp.hourly_rate_min != null ? Number(cp.hourly_rate_min) : null,
      rateMax: cp.hourly_rate_max != null ? Number(cp.hourly_rate_max) : null,
      avgRating: Number(cp.avg_rating) || 0,
      reviews: cp.review_count || 0,
      badges: { id: cp.id_verified, police: cp.police_verified, insurance: cp.insurance_verified },
      bringsProducts: !!cp.brings_products,
      photo: cp.profile_photo_url || '',
      serviceSurcharges: Array.isArray(cp.service_surcharges) ? cp.service_surcharges : [],
      services: svc.rows.map((r) => r.slug),
      addons: Array.isArray(cp.addons) ? cp.addons : [],
      areas: areas.rows.map((r) => ({ id: r.id, name: r.name, region: r.region })),
      fullName: cp.full_name,
      email: cp.email,
      residentialAddress: cp.residential_address || '',
      cleanRates: cp.clean_rates && typeof cp.clean_rates === 'object' ? cp.clean_rates : {},
      // The service-area circle, so the map reopens where they left it.
      serviceCenter: cp.service_lat != null ? { lat: Number(cp.service_lat), lng: Number(cp.service_lng) } : null,
      serviceRadiusKm: cp.service_radius_km != null ? Number(cp.service_radius_km) : null,
      serviceExcluded: Array.isArray(cp.service_excluded) ? cp.service_excluded : [],
      // Their listing is priced below the floor, so it is not being shown. Told
      // here as well as by email, because the email can be missed and the
      // portal is where they would otherwise see "active" and believe it. The
      // floor comes back with it so the notice can name the number to beat
      // without the client hard-coding a price.
      underFloor: cp.hourly_rate_min != null && Number(cp.hourly_rate_min) < floorFor(cp.country),
      rateFloor: Math.ceil(floorFor(cp.country)),
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not load profile.' });
  }
});

app.put('/api/profile', async (req, res) => {
  try {
    const { userId, businessName, bio, years, rate, rateMin, rateMax, services, addons, areas, badges, listingStatus, bringsProducts, photo, serviceSurcharges, cleanRates, bondGuaranteed, endOfLease, productsOption, payments, residentialAddress, fullName, serviceCenter, serviceRadiusKm, serviceExcluded } = req.body ?? {};
    if (!userId) return res.status(400).json({ error: 'userId is required.' });
    const cleanerId = await cleanerIdForUser(userId);
    if (!cleanerId) return res.status(404).json({ error: 'No cleaner profile for that user.' });

    // The service-area circle. Validated here rather than trusted: a bad centre
    // or a 5,000km radius would quietly put the cleaner in every search in the
    // country. NZ's bounding box, and a radius capped at a plausible commute.
    let circle = null;
    if (serviceCenter && Number.isFinite(+serviceCenter.lat) && Number.isFinite(+serviceCenter.lng) && Number.isFinite(+serviceRadiusKm)) {
      const lat = +serviceCenter.lat, lng = +serviceCenter.lng;
      const km = Math.min(200, Math.max(1, +serviceRadiusKm));
      if (lat <= -33 && lat >= -48 && lng >= 165 && lng <= 180) circle = { lat, lng, km };
    }
    // Sent a circle that didn't validate? Stop here. Falling through would apply
    // the `areas` list the browser derived from that same bad circle, which is
    // how a stray drag turns into "all my suburbs vanished".
    if (serviceCenter && !circle) {
      return res.status(400).json({ error: 'That service area is outside New Zealand.' });
    }
    // Suburbs crossed off inside that circle. Capped: this is a hand-made list,
    // and anything longer is a bug or someone poking the endpoint.
    const excluded = Array.isArray(serviceExcluded)
      ? [...new Set(serviceExcluded.map(Number).filter(Number.isInteger))].slice(0, 500)
      : null;

    // Per-clean-type fee model: regular and deep, both hourly. End-of-lease and
    // its bond-back guarantee are capabilities of the deep clean, stored as
    // booleans in the same JSON (not fees), so they never pollute the rate band.
    let cleanRatesClean = null;
    const hourlyFeeVals = [];
    if (cleanRates && typeof cleanRates === 'object') {
      cleanRatesClean = {};
      // Rejected, not clamped. Quietly rounding someone's $5 up to $20 would
      // have them advertising a price they never agreed to, and they would find
      // out from a customer rather than from us.
      // The floor is per-country: A$20 an hour would be below the Australian
      // casual minimum wage, so it cannot be the floor for an Australian
      // listing the way it is for a New Zealand one.
      const { minHourlyRate: floor, minRateWhy } = COUNTRIES[await userCountry(userId)];
      // Rates are stored in whole dollars, so the lowest one anybody can
      // actually set is the floor rounded up. Quoting "$23.95" and then
      // rejecting $23.95 would be a puzzle rather than an error message.
      const askFor = Math.ceil(floor);
      const under = BASE_SERVICE_SLUGS
        .map((slug) => ({ slug, v: Math.max(0, Math.round(Number(cleanRates[slug]) || 0)) }))
        .filter((f) => f.v > 0 && f.v < floor);
      if (under.length) {
        return res.status(400).json({
          error: `The lowest hourly rate on Match Maid is $${askFor} \u2014 ${minRateWhy}. Please set at least $${askFor} for every clean you offer.`,
        });
      }
      for (const slug of BASE_SERVICE_SLUGS) {
        const v = Math.max(0, Math.round(Number(cleanRates[slug]) || 0));
        if (v > 0) { cleanRatesClean[slug] = v; hourlyFeeVals.push(v); }
      }
      if (endOfLease) cleanRatesClean.endOfLease = true;
      if (endOfLease && bondGuaranteed) cleanRatesClean.bondGuaranteed = true;
      if (['own', 'supplied', 'either'].includes(productsOption)) cleanRatesClean.productsOption = productsOption;
      if (Array.isArray(payments)) cleanRatesClean.payments = payments.filter((p) => ['bank', 'cash'].includes(p));
    }
    const feeVals = hourlyFeeVals;

    // Priced extras: keep only well-formed { slug, price } rows with a sane price.
    const cleanAddons = Array.isArray(addons)
      ? addons
          .filter((a) => a && typeof a.slug === 'string' && a.slug)
          .map((a) => ({ slug: a.slug, price: Math.max(0, Math.round(Number(a.price) || 0)) }))
          .slice(0, 30)
      : null;

    // Per-hour surcharge on specialist cleans. Only the base clean types can
    // carry one, and a zero is the same as not charging — drop it rather than
    // storing a noisy "+$0/hr" the customer would see.
    const cleanSurcharges = Array.isArray(serviceSurcharges)
      ? serviceSurcharges
          .filter((s) => s && BASE_SERVICE_SLUGS.includes(s.slug))
          .map((s) => ({ slug: s.slug, extra: Math.max(0, Math.round(Number(s.extra) || 0)) }))
          .filter((s) => s.extra > 0)
          .slice(0, BASE_SERVICE_SLUGS.length)
      : null;

    // The per-type fees define the headline rate band (min/max/mid) so search,
    // match and display keep working off the existing columns. Falls back to the
    // legacy single-rate / min-max inputs when no fees are sent.
    const single = rate != null && rate !== '' ? Number(rate) : null;
    let min, max, mid;
    if (feeVals.length) {
      min = Math.min(...feeVals);
      max = Math.max(...feeVals);
      mid = cleanRatesClean.regular != null ? cleanRatesClean.regular : Math.round((min + max) / 2);
    } else {
      min = single != null ? single : rateMin != null && rateMin !== '' ? Number(rateMin) : null;
      max = single != null ? single : rateMax != null && rateMax !== '' ? Number(rateMax) : null;
      mid = single != null ? single : min != null && max != null ? (min + max) / 2 : min ?? max ?? null;
    }

    // Note: verified badges are NOT set here — they're earned by submitting a
    // document (see /api/verification) and being approved, not self-claimed.
    // coalesce the rate: a partial save that doesn't resend it must not wipe it.
    await query(
      `update cleaner_profiles set
         business_name = $2, bio = $3, years_experience = $4,
         hourly_rate_min = coalesce($5, hourly_rate_min),
         hourly_rate_max = coalesce($6, hourly_rate_max),
         hourly_rate     = coalesce($7, hourly_rate),
         listing_status = coalesce($8, listing_status),
         addons = coalesce($9, addons),
         brings_products = coalesce($10, brings_products),
         profile_photo_url = case when $11::text is null then profile_photo_url
                                  when $11 = '' then null else $11 end,
         service_surcharges = coalesce($12, service_surcharges),
         residential_address = coalesce($13, residential_address),
         clean_rates = coalesce($14, clean_rates),
         service_lat = coalesce($15, service_lat),
         service_lng = coalesce($16, service_lng),
         service_radius_km = coalesce($17, service_radius_km),
         service_excluded = coalesce($18, service_excluded), updated_at = now()
       where id = $1`,
      [
        cleanerId, businessName ?? null, bio ?? null, Number.isFinite(+years) ? +years : null,
        min, max, mid, listingStatus ?? null,
        cleanAddons != null ? JSON.stringify(cleanAddons) : null,
        typeof bringsProducts === 'boolean' ? bringsProducts : null,
        photo === undefined ? null : photo, // '' clears the photo; null leaves it
        cleanSurcharges != null ? JSON.stringify(cleanSurcharges) : null,
        typeof residentialAddress === 'string' ? residentialAddress.slice(0, 300) : null,
        cleanRatesClean != null ? JSON.stringify(cleanRatesClean) : null,
        circle?.lat ?? null, circle?.lng ?? null, circle?.km ?? null,
        excluded != null ? JSON.stringify(excluded) : null,
      ]
    );

    // The legal name lives on the account (users.full_name); let the maid confirm
    // or correct it here so it matches their verification documents.
    if (typeof fullName === 'string' && fullName.trim()) {
      await query('update users set full_name = $2, updated_at = now() where id = $1', [userId, fullName.trim().slice(0, 120)]);
    }

    if (Array.isArray(services)) {
      await query('delete from cleaner_services where cleaner_id = $1', [cleanerId]);
      for (const slug of services) {
        await query(
          `insert into cleaner_services (cleaner_id, service_type_id)
           select $1, id from service_types where slug = $2 on conflict do nothing`,
          [cleanerId, slug]
        );
      }
    }
    // A circle defines the areas: resolve it here rather than trusting the list
    // the browser worked out, so the saved suburbs always match the saved circle.
    if (circle) {
      const ids = await suburbsWithin(circle.lat, circle.lng, circle.km, excluded ?? [], await userCountry(userId));
      await query('delete from cleaner_service_areas where cleaner_id = $1', [cleanerId]);
      if (ids.length) {
        await query(
          `insert into cleaner_service_areas (cleaner_id, suburb_id)
           select $1, unnest($2::int[]) on conflict do nothing`,
          [cleanerId, ids]
        );
      }
    } else if (Array.isArray(areas)) {
      await query('delete from cleaner_service_areas where cleaner_id = $1', [cleanerId]);
      // Areas may arrive as ids (current client) or names (older callers).
      for (const area of areas) {
        const areaId = await resolveSuburbId(
          typeof area === 'object' ? area?.id : area,
          typeof area === 'object' ? area?.name : area,
          await userCountry(userId)
        );
        if (!areaId) continue;
        await query(
          `insert into cleaner_service_areas (cleaner_id, suburb_id)
           values ($1, $2) on conflict do nothing`,
          [cleanerId, areaId]
        );
      }
    }
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not save profile.' });
  }
});

// --- Client profile (customer basics + home details) -----------------------
async function clientIdForUser(userId) {
  const { rows } = await query('select id from client_profiles where user_id = $1', [userId]);
  return rows[0]?.id ?? null;
}
async function ensureClientProfile(userId) {
  let id = await clientIdForUser(userId);
  if (!id) {
    const { rows } = await query('insert into client_profiles (user_id) values ($1) returning id', [userId]);
    id = rows[0].id;
  }
  return id;
}

app.get('/api/client-profile', async (req, res) => {
  try {
    const userId = req.query.userId;
    if (!userId) return res.status(400).json({ error: 'userId is required.' });
    const { rows } = await query(
      `select u.full_name, u.email, cp.phone, cp.address_line, cp.notes,
              cp.bedrooms, cp.bathrooms, cp.home_type, cp.has_stairs, cp.has_pets, cp.storeys, cp.profile_photo_url,
              cp.needs_products,
              s.name as suburb, s.id as suburb_id, s.region as suburb_region
         from users u
         left join client_profiles cp on cp.user_id = u.id
         left join suburbs s on s.id = cp.default_suburb_id
        where u.id = $1`,
      [userId]
    );
    if (!rows.length) return res.status(404).json({ error: 'No such user.' });
    const r = rows[0];
    // How other cleaners have found this household. The reason the review
    // exists at all: it is read here, when someone is deciding whether to go.
    const cp = await query('select id from client_profiles where user_id = $1', [userId]);
    const reputation = cp.rows[0] ? await clientReputation(cp.rows[0].id) : null;
    res.json({
      reputation,
      fullName: r.full_name,
      email: r.email,
      phone: r.phone || '',
      suburb: r.suburb || '',
      suburbId: r.suburb_id ?? null,
      suburbRegion: r.suburb_region || '',
      address: r.address_line || '',
      notes: r.notes || '',
      bedrooms: r.bedrooms || '3',
      bathrooms: r.bathrooms || '1',
      homeType: r.home_type || 'House',
      stairs: !!r.has_stairs,
      pets: !!r.has_pets,
      needsProducts: !!r.needs_products,
      storeys: r.storeys || 'Single storey',
      photo: r.profile_photo_url || '',
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not load profile.' });
  }
});

app.put('/api/client-profile', async (req, res) => {
  try {
    const { userId, fullName, email, phone, suburb, suburbId, address, notes, bedrooms, bathrooms, homeType, stairs, pets, needsProducts, storeys, photo } = req.body ?? {};
    if (!userId) return res.status(400).json({ error: 'userId is required.' });
    await ensureClientProfile(userId);
    await query(
      `update users set full_name = coalesce($2, full_name),
              email = coalesce($3, email), updated_at = now() where id = $1`,
      [userId, fullName ?? null, email ? email.toLowerCase().trim() : null]
    );
    const subId = await resolveSuburbId(suburbId, suburb, await userCountry(userId));
    const sub = { rows: subId ? [{ id: subId }] : [] };
    await query(
      `update client_profiles set
         default_suburb_id = coalesce($2, default_suburb_id),
         address_line = $3, notes = $4, phone = $5,
         bedrooms = $6, bathrooms = $7, home_type = $8, has_stairs = $9,
         has_pets = $10, storeys = $11,
         profile_photo_url = case when $12::text is null then profile_photo_url
                                  when $12 = '' then null else $12 end,
         needs_products = $13
       where user_id = $1`,
      [userId, sub.rows[0]?.id ?? null, address ?? null, notes ?? null, phone ?? null,
       bedrooms ?? null, bathrooms ?? null, homeType ?? null, !!stairs, !!pets, storeys ?? null,
       photo === undefined ? null : photo,
       !!needsProducts]
    );
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not save profile.' });
  }
});

// --- Verification: submit an identity/police/insurance document -------------
const VERIF_TYPES = ['id', 'police', 'insurance'];
const VERIF_COL = { id: 'id_verified', police: 'police_verified', insurance: 'insurance_verified' };

app.get('/api/verifications', async (req, res) => {
  try {
    const userId = req.query.userId;
    if (!userId) return res.status(400).json({ error: 'userId is required.' });
    const cleanerId = await cleanerIdForUser(userId);
    if (!cleanerId) return res.status(404).json({ error: 'No cleaner profile for that user.' });
    const prof = await query(
      'select id_verified, police_verified, insurance_verified from cleaner_profiles where id = $1',
      [cleanerId]
    );
    const subRows = await query(
      `select distinct on (type) type, status, extracted_text, selfie_url is not null as has_selfie
         from verifications where cleaner_id = $1 order by type, created_at desc`,
      [cleanerId]
    );
    const submitted = Object.fromEntries(subRows.rows.map((r) => [r.type, r.status]));
    const ocr = Object.fromEntries(subRows.rows.map((r) => [r.type, r.extracted_text]));
    const selfies = Object.fromEntries(subRows.rows.map((r) => [r.type, r.has_selfie]));
    const p = prof.rows[0] || {};
    const status = {};
    const read = {};
    for (const t of VERIF_TYPES) {
      if (p[VERIF_COL[t]]) status[t] = 'verified';
      else if (submitted[t] === 'pending') status[t] = 'pending';
      else if (submitted[t] === 'failed') status[t] = 'failed';
      else status[t] = 'none';
      if (ocr[t]) read[t] = String(ocr[t]).slice(0, 160);
    }
    // hasSelfie lets the maid portal show the ID check as half-done: document
    // in, selfie still missing.
    res.json({ ...status, read, hasSelfie: !!selfies.id });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not load verifications.' });
  }
});

app.post('/api/verification', async (req, res) => {
  try {
    const { userId, type, documentDataUrl, selfieDataUrl, extractedText } = req.body ?? {};
    if (!userId || !VERIF_TYPES.includes(type)) return res.status(400).json({ error: 'userId and a valid type are required.' });
    // The document and the selfie arrive as separate uploads, so either one on
    // its own is a valid submission - we just need at least one of them.
    if (!documentDataUrl && !selfieDataUrl) return res.status(400).json({ error: 'Please attach a document.' });
    if (selfieDataUrl && type !== 'id') return res.status(400).json({ error: 'A selfie only applies to ID verification.' });
    const cleanerId = await cleanerIdForUser(userId);
    if (!cleanerId) return res.status(404).json({ error: 'No cleaner profile for that user.' });
    // OCR text is scanned in the maid's browser (keeps this endpoint — and the
    // server — safe from malformed-image decode crashes) and stored to aid review.
    const text = typeof extractedText === 'string' ? extractedText.replace(/[ \t]+\n/g, '\n').trim().slice(0, 2000) || null : null;

    // Carry forward whichever half is not being replaced. Without this, the
    // delete-and-reinsert below would silently drop the selfie every time the
    // document was re-uploaded, and vice versa.
    const prev = await query(
      'select document_url, selfie_url, extracted_text from verifications where cleaner_id = $1 and type = $2 order by created_at desc limit 1',
      [cleanerId, type]
    );
    const kept = prev.rows[0] || {};
    const doc = documentDataUrl || kept.document_url || null;
    const selfie = type === 'id' ? (selfieDataUrl || kept.selfie_url || null) : null;
    if (!doc) return res.status(400).json({ error: 'Please attach your ID document as well.' });

    // ID proves identity only if a document AND a selfie can be compared. Until
    // both are in it is not review-ready: it stays out of the admin queue (which
    // takes only complete submissions) and the admin is not pinged.
    const reviewReady = type !== 'id' || !!selfie;

    // One active submission per type: clear old, insert fresh as pending.
    await query('delete from verifications where cleaner_id = $1 and type = $2', [cleanerId, type]);
    await query(
      `insert into verifications (cleaner_id, type, status, document_url, selfie_url, provider, extracted_text)
       values ($1, $2, 'pending', $3, $4, 'self-upload', $5)`,
      [cleanerId, type, doc, selfie, text || kept.extracted_text || null]
    );
    // Nudge the admin only once the submission is complete, so an ID that is
    // still missing its selfie does not ping a review that can't happen yet.
    // Fire-and-forget - never fails the upload.
    if (reviewReady) {
      const who = await query(
        'select u.email, u.full_name, u.country from cleaner_profiles cp join users u on u.id = cp.user_id where cp.id = $1',
        [cleanerId]
      );
      sendVerificationPendingEmail({
        to: ADMIN_NOTIFY_EMAIL,
        cleanerName: who.rows[0]?.full_name || '',
        cleanerEmail: who.rows[0]?.email || '',
        type,
        hasSelfie: !!selfie,
      }).catch((e) => console.error('[email] verification pending:', e));
    }

    res.json({
      ok: true,
      status: 'pending',
      read: text ? text.slice(0, 160) : '',
      hasSelfie: !!selfie,
      // Tells the maid the ID check is not finished until both are in.
      needsSelfie: type === 'id' && !selfie,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not submit document.' });
  }
});

// --- Admin: review uploaded verification documents --------------------------
// The address the admin SIGNS IN with. isAdmin compares it to the logged-in
// user's email and the dashboard filters test data on it, so it must keep
// matching the account that actually exists - changing it to a nicer-looking
// address locks the admin out of their own dashboard. Move it only by also
// changing the account's email.
const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || 'ensor.jack@gmail.com').toLowerCase();

// Where admin alerts are DELIVERED. Separate on purpose: these two were the same
// value, so "stop sending things to my personal address" and "keep me able to
// log in" were in direct conflict. Now the notification address can be the
// company one while the identity stays whatever the account was created with.
const ADMIN_NOTIFY_EMAIL = (process.env.ADMIN_NOTIFY_EMAIL || 'hello@matchmaid.co.nz').toLowerCase();

// The admin's own accounts are test data, not market signal. Left in they
// overstate every number on the dashboard - and materially, at this size: the
// admin's cleaner listing is active, ID-verified and covers 12 suburbs, so it
// was one of only three verified cleaners and a visible blob on the heatmap.
//
// A literal rather than a bound parameter because these fragments are spliced
// into queries whose placeholder numbering varies; the quote-doubling keeps it
// safe even though the value comes from our own env.
const ADMIN_EMAIL_SQL = `'${ADMIN_EMAIL.replace(/'/g, "''")}'`;
// Two things every admin figure has to be filtered by: it must exclude the
// admin's own test traffic, and it must belong to exactly one country.
//
// They live in the same helper on purpose. The country filter is easy to forget
// on any single query and impossible to spot afterwards - a total that quietly
// sums New Zealand and Australia looks like a perfectly ordinary number. Baking
// it into the predicate that every admin query already calls means a new query
// gets it by default, and a query that skips it is visibly skipping it.
//
// The country is interpolated rather than bound because these are composed into
// larger template strings whose parameter numbering varies. It is safe: the only
// values that reach here are keys of COUNTRIES, validated by reqCountry.
const countryLit = (cc) => `'${(COUNTRIES[cc] || COUNTRIES[DEFAULT_COUNTRY]).code}'`;

// For a query that already has the users table in scope.
const notAdmin = (alias = 'u', country = DEFAULT_COUNTRY) =>
  `lower(${alias}.email) <> ${ADMIN_EMAIL_SQL} and ${alias}.country = ${countryLit(country)}`;

// For one that only has cleaner_profiles - the row carries no email or country
// of its own, so both come from the user it belongs to.
const cpNotAdmin = (alias = 'cp', country = DEFAULT_COUNTRY) =>
  `exists (select 1 from users au where au.id = ${alias}.user_id
             and lower(au.email) <> ${ADMIN_EMAIL_SQL}
             and au.country = ${countryLit(country)})`;
// Public listings (search, the price histogram, the messages directory, the
// rate benchmark) leave the admin's own cleaner profile out too. It is a test
// listing, so a household should never find it and a real cleaner should never
// be benchmarked against it. No country clause: the queries it joins already
// carry their own. Defined as a function so the call sites above this line,
// which only run per request, read it after module load.
//
// SHOW_ADMIN_LISTING=1 lifts that, so the admin can find their own listing and
// message it from a customer account to test enquiry email and push end to end.
// Turn it back off afterwards: while it is on, real households can find it too.
function notAdminListing(alias = 'cp') {
  if (process.env.SHOW_ADMIN_LISTING === '1') return 'true';
  return `not exists (select 1 from users au where au.id = ${alias}.user_id
                       and lower(au.email) = ${ADMIN_EMAIL_SQL})`;
}
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
async function isAdmin(userId) {
  // Check the shape first. Postgres rejects anything that is not a uuid, so a
  // stray "undefined" in the query string used to throw and surface as a 500
  // (on every admin route) when the honest answer is simply "not authorised".
  if (!userId || !UUID_RE.test(String(userId))) return false;
  const { rows } = await query('select email from users where id = $1', [userId]);
  return !!rows[0] && String(rows[0].email).toLowerCase() === ADMIN_EMAIL;
}

// --- Feedback / suggestions (from the site-wide widget) --------------------
app.post('/api/feedback', async (req, res) => {
  try {
    const { userId, email, page, message } = req.body ?? {};
    const text = String(message || '').trim();
    if (!text) return res.status(400).json({ error: 'A message is required.' });
    await query(
      `insert into feedback (user_id, email, page, message)
       values ($1, $2, $3, $4)`,
      [userId || null, (email || '').slice(0, 200) || null, (page || '').slice(0, 300) || null, text.slice(0, 4000)]
    );
    res.status(201).json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not send your feedback. Please try again.' });
  }
});

// Signup counts per day, split by side. Days with no signups still come back
// (generate_series) so the chart shows real gaps rather than closing them up.
//
// Bucketed by NZ local date, not UTC: an 11pm Auckland signup belongs to that
// day, and plain ::date on a timestamptz would push it into tomorrow.
app.get('/api/admin/stats', async (req, res) => {
  try {
    if (!(await isAdmin(req.query.userId))) return res.status(403).json({ error: 'Not authorized.' });
    const days = Math.min(365, Math.max(1, Number(req.query.days) || 30));
    const country = reqCountry(req);

    const series = await query(
      `with span as (
         select generate_series(
           -- Six extra days before the window: the chart's rolling 7-day
           -- count needs a full week behind its first day (returned as lead).
           (now() at time zone '${COUNTRIES[country].timezone}')::date - ($1::int - 1 + 6),
           (now() at time zone '${COUNTRIES[country].timezone}')::date,
           interval '1 day'
         )::date as d
       )
       -- to_char, not the bare date: node-pg turns a DATE into a JS Date at
       -- local midnight, which JSON then shifts a day either way.
       select to_char(span.d, 'YYYY-MM-DD') as date,
              count(u.id) filter (where u.role = 'client')::int  as customers,
              count(u.id) filter (where u.role = 'cleaner')::int as cleaners
         from span
         left join users u
           on (u.created_at at time zone '${COUNTRIES[country].timezone}')::date = span.d
          and u.role in ('client','cleaner')
          and ${notAdmin("u", country)}
        group by span.d
        order by span.d`,
      [days]
    );

    // Everyone who already existed before the window opened. Without this the
    // cumulative line would start at zero every time the range changes, which
    // reads as "the network was empty a month ago" rather than "here is the
    // month". It is the running total that has to be true, not just its shape.
    const prior = await query(
      `select count(*) filter (where u.role = 'client')::int  as customers,
              count(*) filter (where u.role = 'cleaner')::int as cleaners
         from users u
        where u.role in ('client','cleaner')
          and ${notAdmin("u", country)}
          and (u.created_at at time zone '${COUNTRIES[country].timezone}')::date
              < (now() at time zone '${COUNTRIES[country].timezone}')::date - ($1::int - 1)`,
      [days]
    );

    // All-time totals, and how many of those are still active.
    const totals = await query(
      `select u.role,
              count(*)::int as total,
              count(*) filter (where u.status = 'active')::int as active
         from users u where u.role in ('client','cleaner') and ${notAdmin("u", country)} group by u.role`
    );
    const byRole = Object.fromEntries(totals.rows.map((r) => [r.role, r]));

    // Where the people who signed up in this window are based, ranked by town.
    // Signup itself carries no location - it comes from the profile set later:
    // a client's saved suburb, a cleaner's base address. Both are resolved
    // THROUGH the suburbs table to a territorial_authority, so the two sides
    // share one vocabulary - otherwise a cleaner's "Christchurch" and a client's
    // "Christchurch City" would rank as two different towns.
    //
    // Clients carry a suburb id directly. Cleaners store their base as the
    // "Suburb, Town" string homeAddress() built (or a lone "Town"), so match the
    // suburb-name part back to a row, preferring the one whose own town matches.
    // The trailing " City"/" District" is dropped for a friendlier label.
    const recent = `(u.created_at at time zone '${COUNTRIES[country].timezone}')::date
                    > (now() at time zone '${COUNTRIES[country].timezone}')::date - $1::int
                    and ${notAdmin("u", country)}`;
    const topTowns = await query(
      `with signups as (
         select 'client' as role, s.territorial_authority as ta
           from users u
           join client_profiles cp on cp.user_id = u.id
           join suburbs s on s.id = cp.default_suburb_id
          where u.role = 'client' and ${recent}
         union all
         select 'cleaner' as role, s.ta
           from users u
           join cleaner_profiles cp on cp.user_id = u.id
           join lateral (
             -- Match the suburb-name part; fall back to the town part against the
             -- territorial authority, so a lone-town base ("Christchurch", which
             -- is no suburb's name) still resolves to its TA ("Christchurch City").
             select sub.territorial_authority as ta
               from suburbs sub
              where sub.country = $2
                and lower(sub.name) = lower(trim(split_part(cp.residential_address, ',', 1)))
                 or lower(regexp_replace(sub.territorial_authority, '\\s+(City|District)$', '')) =
                    lower(trim(regexp_replace(cp.residential_address, '^.*,\\s*', '')))
              order by (lower(sub.name) = lower(trim(split_part(cp.residential_address, ',', 1)))) desc
              limit 1
           ) s on true
          where u.role = 'cleaner' and coalesce(cp.residential_address, '') <> '' and ${recent}
       )
       select regexp_replace(ta, '\\s+(City|District)$', '') as town,
              count(*) filter (where role = 'client')::int  as customers,
              count(*) filter (where role = 'cleaner')::int as cleaners,
              count(*)::int as total
         from signups
        where ta is not null and ta <> ''
        group by 1
        order by total desc, town
        limit 12`,
      [days, country]
    );

    // Advanced marketplace health, all in one round trip. A two-sided market
    // lives or dies on the balance between supply (cleaners, listed and
    // verified, and how much ground they cover) and demand (customers and the
    // enquiries they send), so the numbers are grouped that way.
    const adv = (await query(
      `select
         (select count(*) filter (where cp.listing_status = 'active') from cleaner_profiles cp where ${cpNotAdmin("cp", country)})::int as active_listings,
         (select count(*) filter (where cp.id_verified) from cleaner_profiles cp where ${cpNotAdmin("cp", country)})::int         as verified_id,
         (select count(*) filter (where cp.police_verified) from cleaner_profiles cp where ${cpNotAdmin("cp", country)})::int      as verified_police,
         (select count(*) filter (where cp.insurance_verified) from cleaner_profiles cp where ${cpNotAdmin("cp", country)})::int   as verified_insurance,
         (select count(distinct csa.suburb_id)
            from cleaner_service_areas csa
            join cleaner_profiles cp on cp.id = csa.cleaner_id
           where cp.listing_status = 'active' and ${cpNotAdmin("cp", country)})::int as suburbs_covered,
         (select count(*) from enquiries)::int                                            as enquiries_total,
         (select count(*) filter (where responded_at is not null) from enquiries)::int    as enquiries_responded,
         (select count(*) from enquiries where created_at > now() - ($1 || ' days')::interval)::int as enquiries_window,
         (select count(*) from bookings)::int                                             as bookings_total,
         (select count(*) filter (where status = 'published') from reviews)::int          as reviews_total,
         (select round(avg(overall), 2) from reviews where status = 'published')          as avg_rating,
         (select count(*) filter (where u.created_at > now() - interval '7 days')
            from users u where u.role in ('client','cleaner') and ${notAdmin("u", country)})::int as signups_this_week,
         (select count(*) filter (where u.created_at <= now() - interval '7 days'
                               and u.created_at >  now() - interval '14 days')
            from users u where u.role in ('client','cleaner') and ${notAdmin("u", country)})::int as signups_prev_week`,
      [String(days)]
    )).rows[0];

    // Onboarding funnel, both sides. Every stage repeats all the conditions of
    // the stages above it, so the counts can only fall - a funnel whose steps
    // are independent filters can rise between stages, which reads as nonsense.
    //
    // Removed accounts are excluded: someone who deleted their account is not a
    // drop-off at the stage they happened to reach, and leaving them in makes
    // every conversion below look worse than it is. That makes the top of the
    // funnel smaller than the "all time" tile, so the count is returned too and
    // the dashboard says so rather than looking like an off-by-one.
    const funnelRow = (await query(
      `select
         count(*) filter (where u.role = 'cleaner')::int as c_signed,
         count(*) filter (where u.role = 'cleaner' and u.email_verified)::int as c_confirmed,
         count(*) filter (where u.role = 'cleaner' and u.email_verified
                            and cp.hourly_rate_min is not null)::int as c_priced,
         count(*) filter (where u.role = 'cleaner' and u.email_verified
                            and cp.hourly_rate_min is not null
                            and cp.listing_status = 'active')::int as c_listed,
         count(*) filter (where u.role = 'cleaner' and u.email_verified
                            and cp.hourly_rate_min is not null
                            and cp.listing_status = 'active' and cp.id_verified)::int as c_verified,
         count(*) filter (where u.role = 'client')::int as k_signed,
         count(*) filter (where u.role = 'client' and u.email_verified)::int as k_confirmed,
         count(*) filter (where u.role = 'client' and u.email_verified
                            and lp.default_suburb_id is not null)::int as k_located,
         count(*) filter (where u.role = 'client' and u.email_verified
                            and lp.default_suburb_id is not null
                            and exists (select 1 from enquiries e where e.client_id = lp.id))::int as k_enquired
         from users u
         left join cleaner_profiles cp on cp.user_id = u.id
         left join client_profiles  lp on lp.user_id = u.id
        where u.role in ('client','cleaner') and u.removed_at is null and ${notAdmin("u", country)}`
    )).rows[0];

    // Where signups came from, over the same window as everything else.
    //
    // Attribution only started being recorded when the acq_* columns shipped, so
    // anyone older has NULL. They are grouped as 'unknown' and kept visible
    // rather than dropped: hiding them would make the attributed slice look like
    // the whole picture, and early on it is the smaller half.
    const sources = await query(
      `select coalesce(u.acq_source, 'unknown') as source,
              coalesce(u.acq_medium, '')        as medium,
              count(*) filter (where u.role = 'cleaner')::int as cleaners,
              count(*) filter (where u.role = 'client')::int  as customers,
              count(*)::int as total
         from users u
        where u.role in ('client','cleaner') and u.removed_at is null and ${recent}
        group by 1, 2
        order by total desc, source
        limit 20`,
      [days]
    );

    const removedRow = (await query(
      `select count(*) filter (where u.role = 'cleaner')::int as cleaners,
              count(*) filter (where u.role = 'client')::int  as customers
         from users u where u.role in ('client','cleaner') and u.removed_at is not null and ${notAdmin("u", country)}`
    )).rows[0];

    const totalCleaners = byRole.cleaner?.total ?? 0;
    const totalCustomers = byRole.client?.total ?? 0;
    const respRate = adv.enquiries_total ? Math.round((adv.enquiries_responded / adv.enquiries_total) * 100) : null;
    const wow = adv.signups_prev_week
      ? Math.round(((adv.signups_this_week - adv.signups_prev_week) / adv.signups_prev_week) * 100)
      : null;

    res.json({
      days,
      series: series.rows.slice(6),
      // The six days before the window, for the rolling 7-day line only.
      lead: series.rows.slice(0, 6),
      // The cumulative line starts here, not at zero.
      prior: prior.rows[0],
      totals: {
        customers: totalCustomers,
        cleaners: totalCleaners,
        customersActive: byRole.client?.active ?? 0,
        cleanersActive: byRole.cleaner?.active ?? 0,
      },
      topTowns: topTowns.rows,
      // Stage labels live here, next to the SQL that defines them, so the
      // dashboard can't drift from what is actually being counted.
      funnel: {
        cleaners: [
          { label: 'Account created', value: funnelRow.c_signed },
          { label: 'Email confirmed', value: funnelRow.c_confirmed },
          { label: 'Set a rate', value: funnelRow.c_priced },
          { label: 'Profile complete, live in search', value: funnelRow.c_listed },
          { label: 'ID verified', value: funnelRow.c_verified },
        ],
        customers: [
          { label: 'Account created', value: funnelRow.k_signed },
          { label: 'Email confirmed', value: funnelRow.k_confirmed },
          { label: 'Saved their suburb', value: funnelRow.k_located },
          { label: 'Sent an enquiry', value: funnelRow.k_enquired },
        ],
        removedCleaners: removedRow.cleaners,
        removedCustomers: removedRow.customers,
      },
      sources: sources.rows,
      advanced: {
        activeListings: adv.active_listings,
        verifiedId: adv.verified_id,
        verifiedPolice: adv.verified_police,
        verifiedInsurance: adv.verified_insurance,
        suburbsCovered: adv.suburbs_covered,
        enquiriesTotal: adv.enquiries_total,
        enquiriesWindow: adv.enquiries_window,
        enquiryResponseRate: respRate,     // % of enquiries a cleaner has replied to
        bookings: adv.bookings_total,
        reviews: adv.reviews_total,
        avgRating: adv.avg_rating != null ? Number(adv.avg_rating) : null,
        // Customers per active listing - the supply/demand balance at a glance.
        customersPerListing: adv.active_listings ? Math.round((totalCustomers / adv.active_listings) * 10) / 10 : null,
        signupsThisWeek: adv.signups_this_week,
        signupsPrevWeek: adv.signups_prev_week,
        signupsWowPct: wow,               // week-on-week growth, null if no prior week
      },
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not load stats.' });
  }
});

// How many active cleaners can service each suburb, for the coverage map.
//
// Framed as a radius around each city centre rather than the territorial
// authority. Christchurch City as a council excludes Rangiora, Rolleston,
// Lincoln and Kaiapoi, which are separate one-suburb TAs but plainly part of
// the market a Christchurch cleaner works - drawing the boundary at the council
// line would show those as absent rather than uncovered.
// A view with no radius covers the whole country. That is the one that answers
// "where are we not?", which is a different question from "how deep are we in
// the two cities we launched in" - and the answer is mostly "everywhere", so it
// is worth being able to see at a glance.
// `region` is also what pins a browse search to its city: see townRegion().
const COVERAGE_CITIES = {
  NZ: [
    { key: 'chch', name: 'Christchurch', region: 'Canterbury', lat: -43.5321, lng: 172.6362, radiusKm: 35 },
    { key: 'akl', name: 'Auckland', region: 'Auckland', lat: -36.8485, lng: 174.7633, radiusKm: 45 },
    { key: 'nz', name: 'All of NZ', lat: -41.0, lng: 173.5, radiusKm: null, zoom: 5 },
  ],
  // The six metros Australia is open in, plus a national view. Radii match the
  // built-up area, which is what the suburb import used.
  AU: [
    { key: 'syd', name: 'Sydney', region: 'New South Wales', lat: -33.8688, lng: 151.2093, radiusKm: 55 },
    { key: 'mel', name: 'Melbourne', region: 'Victoria', lat: -37.8136, lng: 144.9631, radiusKm: 50 },
    { key: 'bne', name: 'Brisbane', region: 'Queensland', lat: -27.4698, lng: 153.0251, radiusKm: 40 },
    { key: 'per', name: 'Perth', region: 'Western Australia', lat: -31.9505, lng: 115.8605, radiusKm: 40 },
    { key: 'hba', name: 'Hobart', region: 'Tasmania', lat: -42.8821, lng: 147.3272, radiusKm: 25 },
    { key: 'drw', name: 'Darwin', region: 'Northern Territory', lat: -12.4634, lng: 130.8456, radiusKm: 25 },
    { key: 'au', name: 'All of Australia', lat: -25.5, lng: 134.0, radiusKm: null, zoom: 4 },
  ],
};
app.get('/api/admin/coverage', async (req, res) => {
  try {
    if (!(await isAdmin(req.query.userId))) return res.status(403).json({ error: 'Not authorized.' });
    const country = reqCountry(req);
    const withinKm = `6371 * acos(least(1,
      cos(radians($1)) * cos(radians(s.lat)) * cos(radians(s.lng) - radians($2))
      + sin(radians($1)) * sin(radians(s.lat))))`;
    const cities = [];
    for (const c of COVERAGE_CITIES[country]) {
      const national = c.radiusKm == null;
      const { rows } = await query(
        `select s.id, s.name, s.territorial_authority as town, s.region, s.lat, s.lng,
                coalesce(a.n, 0)::int as cleaners
           from suburbs s
           left join lateral (
             select count(distinct csa.cleaner_id)::int as n
               from cleaner_service_areas csa
               join cleaner_profiles cp on cp.id = csa.cleaner_id
              where csa.suburb_id = s.id and cp.listing_status = 'active'
                and ${cpNotAdmin("cp", country)}
           ) a on true
          where s.country = $${national ? '1' : '4'} and s.lat is not null${national ? '' : ` and ${withinKm} <= $3`}
          order by coalesce(a.n, 0) desc, s.name`,
        national ? [country] : [c.lat, c.lng, c.radiusKm, country]
      );
      const suburbs = rows.map((r) => ({
        id: r.id, name: r.name, town: r.town, region: r.region,
        lat: Number(r.lat), lng: Number(r.lng), cleaners: r.cleaners,
      }));
      const counts = suburbs.map((s) => s.cleaners);
      // Nationally, "86 of 1688 suburbs" is a number nobody can hold. The
      // regions with any coverage at all is the readable version of the same
      // fact, and it is what says how far from nationwide we actually are.
      const byRegion = new Map();
      for (const s of suburbs) {
        const cur = byRegion.get(s.region) || { region: s.region, total: 0, covered: 0 };
        cur.total++;
        if (s.cleaners > 0) cur.covered++;
        byRegion.set(s.region, cur);
      }
      const regions = [...byRegion.values()].sort((a, b) => b.covered - a.covered || a.region.localeCompare(b.region));
      cities.push({
        key: c.key, name: c.name, center: { lat: c.lat, lng: c.lng }, radiusKm: c.radiusKm,
        zoom: c.zoom || null,
        national,
        suburbs,
        regions,
        stats: {
          total: suburbs.length,
          covered: counts.filter((n) => n > 0).length,
          uncovered: counts.filter((n) => n === 0).length,
          max: counts.length ? Math.max(...counts) : 0,
          regionsCovered: regions.filter((r) => r.covered > 0).length,
          regionsTotal: regions.length,
        },
      });
    }
    res.json({ cities });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not load coverage.' });
  }
});

// The cleaners behind one dot on the coverage map: everyone whose active
// listing covers this suburb, with the same exclusions as the count on the dot
// (so the list and the number always agree). Admin only - it names people and
// shows how they are doing, which no public view does.
app.get('/api/admin/coverage-suburb', async (req, res) => {
  try {
    if (!(await isAdmin(req.query.userId))) return res.status(403).json({ error: 'Not authorized.' });
    const suburbId = Number(req.query.suburbId);
    if (!Number.isInteger(suburbId)) return res.status(400).json({ error: 'suburbId is required.' });
    const country = reqCountry(req);
    const { rows } = await query(
      `select cp.id, u.full_name, nullif(cp.business_name, '') as business_name,
              cp.clean_rates, cp.hourly_rate_min, cp.avg_rating, cp.review_count,
              cp.id_verified, cp.police_verified, cp.insurance_verified,
              cp.created_at, bs.name as base_suburb,
              (select count(*) from cleaner_service_areas x where x.cleaner_id = cp.id)::int as area_count
         from cleaner_service_areas csa
         join cleaner_profiles cp on cp.id = csa.cleaner_id
         join users u on u.id = cp.user_id
         left join suburbs bs on bs.id = cp.base_suburb_id
        where csa.suburb_id = $1 and cp.listing_status = 'active'
          and ${cpNotAdmin('cp', country)}
        order by cp.review_count desc, u.full_name`,
      [suburbId]
    );
    const sig = await rankingSignals(rows.map((r) => r.id));
    res.json({
      cleaners: rows.map((r) => {
        const s = sig.get(r.id) || {};
        const regular = Number(r.clean_rates?.regular);
        return {
          id: r.id,
          name: r.full_name,
          business: r.business_name,
          rate: Number.isFinite(regular) && regular > 0 ? regular
            : r.hourly_rate_min != null ? Number(r.hourly_rate_min) : null,
          rating: Number(r.avg_rating) || 0,
          reviews: r.review_count,
          badges: { id: r.id_verified, police: r.police_verified, insurance: r.insurance_verified },
          baseSuburb: r.base_suburb,
          areaCount: r.area_count,
          joined: r.created_at,
          enquiries: s.enquiries || 0,
          responseRate: (s.enquiries || 0) >= 3 ? Math.round((100 * s.replied) / s.enquiries) : null,
          lastActive: s.lastActiveAt || null,
        };
      }),
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not load the cleaners for that suburb.' });
  }
});

// Everyone who has registered. A roster, not a metric - so unlike the stats
// endpoints this deliberately DOES include the admin's own accounts (flagged as
// such) and removed accounts: a list of who signed up that quietly omits people
// is worse than no list, because you cannot tell it is doing it.
app.get('/api/admin/users', async (req, res) => {
  try {
    if (!(await isAdmin(req.query.userId))) return res.status(403).json({ error: 'Not authorized.' });
    const { rows } = await query(
      `select u.id, u.email, u.full_name, u.role, u.created_at, u.email_verified,
              u.status, u.removed_at, u.acq_source, u.acq_medium,
              cp.business_name, cp.listing_status, cp.hourly_rate_min,
              cp.id_verified, cp.police_verified, cp.insurance_verified,
              (select count(*) from availability_rules ar where ar.cleaner_id = cp.id)::int as slots,
              (select count(*) from cleaner_service_areas csa where csa.cleaner_id = cp.id)::int as areas,
              s.name as suburb,
              (select count(*) from enquiries e where e.client_id = lp.id)::int as enquiries
         from users u
         left join cleaner_profiles cp on cp.user_id = u.id
         left join client_profiles  lp on lp.user_id = u.id
         left join suburbs s on s.id = lp.default_suburb_id
        where u.country = $1 and u.role in ('client','cleaner')
        order by u.created_at desc`,
      [reqCountry(req)]
    );
    res.json({
      adminEmail: ADMIN_EMAIL,
      users: rows.map((r) => ({
        id: r.id,
        email: r.email,
        name: r.full_name || '',
        business: r.business_name || '',
        role: r.role,
        joined: r.created_at,
        verified: r.email_verified,
        removed: !!r.removed_at,
        status: r.status,
        source: r.acq_source || null,
        medium: r.acq_medium || null,
        // Cleaner-side completeness, so the roster doubles as a to-do list.
        listing: r.listing_status || null,
        hasRate: r.hourly_rate_min != null,
        slots: r.slots ?? 0,
        areas: r.areas ?? 0,
        badges: { id: !!r.id_verified, police: !!r.police_verified, insurance: !!r.insurance_verified },
        // Customer-side.
        suburb: r.suburb || null,
        enquiries: r.enquiries ?? 0,
      })),
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not load the register.' });
  }
});

app.get('/api/admin/feedback', async (req, res) => {
  try {
    if (!(await isAdmin(req.query.userId))) return res.status(403).json({ error: 'Not authorized.' });
    const { rows } = await query(
      `select f.id, f.message, f.page, f.created_at,
              coalesce(u.email, f.email) as email, u.full_name, u.role
         from feedback f left join users u on u.id = f.user_id
        order by f.created_at desc limit 200`
    );
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not load feedback.' });
  }
});

app.get('/api/admin/verifications', async (req, res) => {
  try {
    if (!(await isAdmin(req.query.userId))) return res.status(403).json({ error: 'Not authorized.' });
    const country = reqCountry(req);
    const { rows } = await query(
      `select v.id, v.type, v.status, v.document_url, v.selfie_url, v.extracted_text,
              to_char(v.created_at, 'DD Mon YYYY, HH24:MI') as when,
              to_char(u.created_at, 'DD Mon YYYY') as joined,
              coalesce(cpf.business_name, u.full_name) as cleaner,
              u.full_name, u.email, u.phone,
              cpf.business_name, cpf.years_experience, cpf.residential_address,
              cpf.hourly_rate_min, cpf.hourly_rate_max,
              (select coalesce(array_agg(distinct s.name) filter (where s.name is not null), array[]::text[])
                 from cleaner_service_areas csa join suburbs s on s.id = csa.suburb_id
                where csa.cleaner_id = cpf.id) as areas
         from verifications v
         join cleaner_profiles cpf on cpf.id = v.cleaner_id
         join users u on u.id = cpf.user_id
        -- An ID needs both a document and a selfie to prove identity; one without
        -- a selfie is not review-ready, so keep it out of the queue entirely.
        where v.status = 'pending' and u.country = ${countryLit(country)}
          and (v.type <> 'id' or v.selfie_url is not null)
        order by v.created_at`
    );
    res.json(rows.map((r) => ({
      id: r.id, type: r.type, documentUrl: r.document_url, selfieUrl: r.selfie_url || null,
      extractedText: r.extracted_text || '',
      when: r.when, cleaner: r.cleaner, email: r.email,
      // Basic identity details so the reviewer can check the document against
      // who the cleaner says they are.
      fullName: r.full_name || '', businessName: r.business_name || '',
      phone: r.phone || '', joined: r.joined || '',
      residentialAddress: r.residential_address || '',
      years: r.years_experience != null ? r.years_experience : null,
      rateMin: r.hourly_rate_min != null ? Number(r.hourly_rate_min) : null,
      rateMax: r.hourly_rate_max != null ? Number(r.hourly_rate_max) : null,
      areas: Array.isArray(r.areas) ? r.areas : [],
    })));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not load review queue.' });
  }
});

app.post('/api/admin/verification-decision', async (req, res) => {
  try {
    const { userId, id, decision } = req.body ?? {};
    if (!(await isAdmin(userId))) return res.status(403).json({ error: 'Not authorized.' });
    if (!id || !['approve', 'reject'].includes(decision)) return res.status(400).json({ error: 'id and a valid decision are required.' });
    const v = await query('select cleaner_id, type, selfie_url from verifications where id = $1', [id]);
    if (!v.rows.length) return res.status(404).json({ error: 'No such verification.' });
    const { cleaner_id, type, selfie_url } = v.rows[0];
    // Never verify an ID on a document alone - physical identity needs the selfie
    // to check the face against. Belt-and-braces: the queue already hides these.
    if (decision === 'approve' && type === 'id' && !selfie_url) {
      return res.status(400).json({ error: 'This ID has no selfie, so identity can’t be confirmed. Ask the cleaner to add one.' });
    }
    if (decision === 'approve') {
      await query("update verifications set status = 'verified', verified_at = now() where id = $1", [id]);
      const col = VERIF_COL[type];
      if (col) await query(`update cleaner_profiles set ${col} = true where id = $1`, [cleaner_id]);
      // Verification no longer earns a referral credit - a paid month does (see
      // awardReferralIfQualified). Still worth checking here: this is a moment
      // we know something changed about the cleaner, and the call is a no-op
      // unless they genuinely qualify.
      await awardReferralIfQualified(cleaner_id);
    } else {
      await query("update verifications set status = 'failed' where id = $1", [id]);
    }

    // Tell the cleaner either way. Fire-and-forget: a failed send must never
    // undo a decision that is already recorded.
    const who = await query(
      'select u.email, u.full_name, u.country from cleaner_profiles cp join users u on u.id = cp.user_id where cp.id = $1',
      [cleaner_id]
    );
    const c = who.rows[0];
    if (c?.email) {
      sendVerificationDecisionEmail({
        to: c.email,
        name: c.full_name,
        type,
        approved: decision === 'approve',
        // Australia has a police check, not a criminal check.
        country: c.country,
      }).catch((e) => console.error('[email] verification decision:', e));
    }

    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not record the decision.' });
  }
});

// --- Admin: moderate customer reviews --------------------------------------
// Every review, newest first, whatever its status, so a hidden one can be
// restored. Names on both sides so the admin can see who said what about whom.
app.get('/api/admin/reviews', async (req, res) => {
  try {
    if (!(await isAdmin(req.query.userId))) return res.status(403).json({ error: 'Not authorized.' });
    const country = reqCountry(req);
    const { rows } = await query(
      `select r.id, r.overall, r.quality, r.value_for_money, r.timeliness,
              r.punctuality, r.communication, r.would_use_again, r.comment, r.status,
              to_char(r.created_at, 'DD Mon YYYY, HH24:MI') as when,
              coalesce(cpf.business_name, cu.full_name) as cleaner,
              clu.full_name as client
         from reviews r
         join cleaner_profiles cpf on cpf.id = r.cleaner_id
         join users cu on cu.id = cpf.user_id
         join client_profiles clp on clp.id = r.client_id
         join users clu on clu.id = clp.user_id
        where ${notAdmin('cu', country)}
        order by r.created_at desc limit 300`
    );
    res.json(rows.map((r) => ({
      id: r.id, overall: Number(r.overall), status: r.status,
      quality: Number(r.quality), value: Number(r.value_for_money),
      timeliness: Number(r.timeliness), punctuality: Number(r.punctuality),
      communication: Number(r.communication), wouldUseAgain: r.would_use_again,
      comment: r.comment || '', when: r.when, cleaner: r.cleaner, client: r.client,
    })));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not load reviews.' });
  }
});

// --- Pairings: who actually got matched with whom ---------------------------
// The marketplace's own scoreboard. Signups say people arrived; this says the
// thing they arrived for happened - a customer and a cleaner found each other,
// agreed a date and got a house cleaned.
//
// A "pairing" is the relationship, not the enquiry: the same two people booking
// a second clean is the same pairing getting stronger, and that repeat rate is
// the number worth watching. Every enquiry that ever passed between them is
// folded into one row.
//
// Kept for marketing as well as measurement, so each row carries the story and
// not just the count: who, where, how long it took them to agree a date, how
// many cleans have followed, and what the customer said afterwards.
const PAIRING_STAGES = `
    exists (select 1 from messages m
             where m.conversation_id = conv.id and m.sender_user_id = cpf.user_id
               and coalesce(m.kind, 'text') = 'text') as replied,
    -- Booked implies a date was agreed. Enquiries booked before the chat-first
    -- flow existed have no proposal to point at, so the booking itself counts.
    (e.scheduled_on is not null or e.proposed_date is not null
     or exists (select 1 from messages m
                 where m.conversation_id = conv.id and m.kind = 'date_proposal')) as dated,
    (e.scheduled_on is not null) as booked`;

app.get('/api/admin/pairings', async (req, res) => {
  try {
    if (!(await isAdmin(req.query.userId))) return res.status(403).json({ error: 'Not authorized.' });
    const country = reqCountry(req);

    const base = `
      from enquiries e
      join cleaner_profiles cpf on cpf.id = e.cleaner_id
      join users cu on cu.id = cpf.user_id
      join client_profiles clp on clp.id = e.client_id
      join users clu on clu.id = clp.user_id
      left join conversations conv on conv.enquiry_id = e.id`;
    // Both sides have to be someone other than the admin: a test enquiry the
    // admin sent to themselves is not a pairing, and counting it would put a
    // fake number on the one board meant to be trusted.
    // Both sides real, and both sides in the country being reported on. A
    // pairing spanning two marketplaces cannot happen, but summing the two
    // countries' boards into one number would describe no real market.
    const realPeople =
      `${notAdmin('cu', country)} and ${notAdmin('clu', country)}`;

    const funnel = await query(
      `with steps as (select e.id, e.status, ${PAIRING_STAGES} ${base} where ${realPeople})
       select count(*)::int as matched,
              count(*) filter (where replied)::int as talking,
              count(*) filter (where dated)::int as dated,
              count(*) filter (where booked)::int as booked,
              count(*) filter (where status = 'completed')::int as cleaned,
              count(*) filter (where status = 'declined')::int as declined
         from steps`
    );

    // What the admin's own test traffic accounts for, said out loud rather than
    // silently dropped - "0 pairings" reads very differently when you know
    // three conversations were excluded.
    const self = await query(
      `select count(*)::int as n ${base}
        where not (${realPeople})`
    );

    const pairs = await query(
      `with steps as (
         select e.*, conv.id as conv_id,
                coalesce(cpf.business_name, cu.full_name) as cleaner,
                clu.full_name as customer,
                coalesce(es.name, cls.name) as suburb,
                st.name as service,
                ${PAIRING_STAGES}
           ${base}
           left join suburbs es on es.id = e.suburb_id
           left join suburbs cls on cls.id = clp.default_suburb_id
           left join service_types st on st.id = e.service_type_id
          where ${realPeople}
       )
       select cleaner, customer,
              max(suburb) as suburb, max(service) as service,
              count(*)::int as enquiries,
              count(*) filter (where booked)::int as bookings,
              count(*) filter (where status = 'completed')::int as cleans,
              bool_or(booked) as has_booked,
              to_char(min(created_at), 'DD Mon YYYY') as first_matched,
              to_char(max(scheduled_on), 'DD Mon YYYY') as latest_clean,
              -- How long the two of them took to settle on a date. The headline
              -- health measure of the flow itself: days, not weeks, means the
              -- conversation is doing its job.
              min(extract(epoch from (responded_at - created_at)) / 86400)
                filter (where booked)::numeric(10,1) as days_to_book,
              (array_agg(client_id))[1] as client_id,
              (array_agg(cleaner_id))[1] as cleaner_id
         from steps
        group by cleaner, customer
        order by bool_or(booked) desc, count(*) filter (where booked) desc, min(created_at)
        limit 200`
    );

    // The quotable part. Attached per pairing rather than listed separately,
    // because "Ana in Riccarton has had four cleans from Emily and rated the
    // last one 5/5" is the sentence worth keeping, not the star on its own.
    const reviews = await query(
      `select r.cleaner_id, r.client_id, r.overall, r.comment,
              to_char(r.created_at, 'DD Mon YYYY') as when
         from reviews r where r.status = 'published' order by r.created_at desc`
    );
    const byPair = new Map();
    for (const r of reviews.rows) {
      const k = `${r.cleaner_id}|${r.client_id}`;
      if (!byPair.has(k)) byPair.set(k, r); // most recent wins
    }

    const f = funnel.rows[0];
    res.json({
      funnel: f,
      // Pairs who got as far as a booking, over pairs who ever spoke.
      selfExcluded: self.rows[0].n,
      pairings: pairs.rows.map((p) => {
        const r = byPair.get(`${p.cleaner_id}|${p.client_id}`);
        return {
          cleaner: p.cleaner,
          customer: p.customer,
          suburb: p.suburb || '',
          service: p.service || '',
          enquiries: p.enquiries,
          bookings: p.bookings,
          cleans: p.cleans,
          booked: p.has_booked,
          firstMatched: p.first_matched,
          latestClean: p.latest_clean || '',
          daysToBook: p.days_to_book == null ? null : Number(p.days_to_book),
          review: r ? { overall: Number(r.overall), comment: r.comment || '', when: r.when } : null,
        };
      }),
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not load pairings.' });
  }
});

// --- Admin: referrals, and the ones that do not look real -----------------
// The customer scheme pays $10 for a booking, and a booking is two rows this
// cleaner can create on their own. That is allowed on purpose - bringing a
// customer you already clean for is the behaviour being paid for - so this does
// not block anything. It describes.
//
// Every flag here is a PATTERN, not a verdict. Each one has an innocent
// explanation on its own: a cleaner's regular customer really might book the
// same day they sign up, really might only ever book with them, and really
// might live on the same domain if they work together. What is worth a look is
// several of them stacking on the same cleaner.
app.get('/api/admin/referrals', async (req, res) => {
  try {
    if (!(await isAdmin(req.query.userId))) return res.status(403).json({ error: 'Not authorized.' });
    const country = reqCountry(req);

    const { rows } = await query(
      `select r.id, r.created_at, r.credited_at, r.credit_cents,
              case when r.referred_cleaner_id is not null then 'cleaner' else 'customer' end as kind,
              ru.id as referrer_user_id, ru.email as referrer_email,
              coalesce(nullif(rp.business_name, ''), ru.full_name) as referrer,
              -- The referred party, whichever side they are.
              coalesce(lu.full_name, cu.full_name) as referee,
              coalesce(lu.email, cu.email) as referee_email,
              coalesce(lu.created_at, cu.created_at) as referee_joined,
              lp.id as client_id
         from referrals r
         join cleaner_profiles rp on rp.id = r.referrer_cleaner_id
         join users ru on ru.id = rp.user_id
         left join client_profiles lp on lp.id = r.referred_client_id
         left join users lu on lu.id = lp.user_id
         left join cleaner_profiles cp on cp.id = r.referred_cleaner_id
         left join users cu on cu.id = cp.user_id
        where ru.country = ${countryLit(country)}
        order by r.created_at desc
        limit 500`
    );
    if (!rows.length) return res.json({ referrals: [], cleaners: [], flagged: 0 });

    // Everything the customer-side flags are computed from, in one query rather
    // than one per referral.
    const clientIds = rows.map((r) => r.client_id).filter(Boolean);
    const statsBy = new Map();
    if (clientIds.length) {
      const { rows: stats } = await query(
        `select e.client_id,
                count(*)::int as enquiries,
                count(*) filter (where e.scheduled_on is not null)::int as booked,
                count(distinct e.cleaner_id)::int as cleaners_contacted,
                count(*) filter (where e.status = 'completed')::int as completed,
                count(*) filter (where e.scheduled_on is not null
                                   and e.scheduled_on < current_date
                                   and e.status <> 'completed')::int as passed_not_completed,
                -- How long after the account existed the first booking landed,
                -- and how much was said in the thread before it did.
                min(extract(epoch from (e.responded_at - lu.created_at)))
                  filter (where e.scheduled_on is not null) as secs_to_book,
                min((select count(*) from messages m
                      join conversations c on c.id = m.conversation_id
                     where c.enquiry_id = e.id and coalesce(m.kind,'text') = 'text'))
                  filter (where e.scheduled_on is not null)::int as words_at_booking
           from enquiries e
           join client_profiles lp on lp.id = e.client_id
           join users lu on lu.id = lp.user_id
          where e.client_id = any($1::uuid[])
          group by e.client_id`,
        [clientIds]
      );
      for (const s of stats) statsBy.set(s.client_id, s);
    }

    // Which cleaner each referred customer actually booked with - a customer who
    // only ever books the person who referred them is the shape a made-up
    // referral has, and also the shape a real regular customer has.
    const onlyReferrer = new Set();
    if (clientIds.length) {
      const { rows: sole } = await query(
        `select r.referred_client_id as client_id
           from referrals r
          where r.referred_client_id = any($1::uuid[])
            and not exists (
              select 1 from enquiries e
               where e.client_id = r.referred_client_id
                 and e.cleaner_id <> r.referrer_cleaner_id)`,
        [clientIds]
      );
      for (const s of sole) onlyReferrer.add(s.client_id);
    }

    const HOUR = 3600;
    const out = rows.map((r) => {
      const flags = [];
      if (r.kind === 'customer') {
        const st = statsBy.get(r.client_id) || {};
        const affinity = emailAffinity(r.referrer_email, r.referee_email);
        if (affinity === 'same') flags.push({ code: 'same-mailbox', weight: 4, why: 'Signed up on the same mailbox as the cleaner' });
        else if (affinity === 'close') flags.push({ code: 'lookalike-email', weight: 3, why: 'Address looks like a variant of the cleaner’s own' });
        else if (affinity === 'domain') flags.push({ code: 'same-domain', weight: 1, why: 'Same email domain as the cleaner' });

        const secs = st.secs_to_book == null ? null : Number(st.secs_to_book);
        if (secs != null && secs >= 0 && secs < HOUR) {
          flags.push({ code: 'instant-booking', weight: 3, why: 'Booked within an hour of the account being created' });
        } else if (secs != null && secs >= 0 && secs < 24 * HOUR) {
          flags.push({ code: 'same-day-booking', weight: 1, why: 'Booked the same day the account was created' });
        }

        if (st.booked && Number(st.words_at_booking) <= 1) {
          flags.push({ code: 'silent-booking', weight: 2, why: 'Booked with almost nothing said in the thread' });
        }
        if (Number(st.passed_not_completed) > 0) {
          flags.push({ code: 'never-happened', weight: 2, why: 'The booked date passed and the clean was never marked done' });
        }
        if (onlyReferrer.has(r.client_id) && Number(st.cleaners_contacted) <= 1) {
          flags.push({ code: 'only-referrer', weight: 1, why: 'Has never contacted any cleaner but the one who referred them' });
        }
      }
      const risk = flags.reduce((a, f) => a + f.weight, 0);
      return {
        id: r.id,
        kind: r.kind,
        referrer: r.referrer,
        referrerEmail: r.referrer_email,
        referee: r.referee,
        refereeEmail: r.referee_email,
        joined: r.referee_joined,
        credited: !!r.credited_at,
        creditDollars: (r.credit_cents || 0) / 100,
        flags,
        risk,
      };
    });

    // Rolled up per cleaner, because one odd-looking referral is noise and four
    // in a row from the same person is the thing actually worth opening.
    const byCleaner = new Map();
    for (const r of out) {
      if (!byCleaner.has(r.referrer)) {
        byCleaner.set(r.referrer, {
          referrer: r.referrer, email: r.referrerEmail,
          customers: 0, cleaners: 0, credited: 0, creditDollars: 0, risk: 0, flagged: 0,
        });
      }
      const c = byCleaner.get(r.referrer);
      if (r.kind === 'customer') c.customers += 1; else c.cleaners += 1;
      if (r.credited) { c.credited += 1; c.creditDollars += r.creditDollars; }
      c.risk += r.risk;
      if (r.risk >= 4) c.flagged += 1;
    }
    // A burst is its own signal: several referrals from one cleaner all landing
    // in a day is not how word of mouth behaves.
    for (const [name, c] of byCleaner) {
      const mine = out.filter((r) => r.referrer === name && r.kind === 'customer');
      const days = new Map();
      for (const r of mine) {
        const d = String(r.joined).slice(0, 10);
        days.set(d, (days.get(d) || 0) + 1);
      }
      c.burst = Math.max(0, ...days.values()) >= 3;
      if (c.burst) c.risk += 3;
    }

    res.json({
      referrals: out.sort((a, b) => b.risk - a.risk || new Date(b.joined) - new Date(a.joined)),
      cleaners: [...byCleaner.values()].sort((a, b) => b.risk - a.risk),
      flagged: out.filter((r) => r.risk >= 4).length,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not load referrals.' });
  }
});

// --- Admin: the threads themselves, and where each one has stalled ---------
// Pairings counts what worked. This is the raw material underneath it: the
// real conversations, ordered by whichever moved last, so an enquiry sitting
// unopened for three days shows up as itself rather than as a tick the funnel
// never earned.
//
// Reading a thread here deliberately does NOT mark it read. `read_at` is the
// cleaner's own signal - it is what "they have seen it" means everywhere else
// in the product, and an admin looking over their shoulder must not be able to
// forge it, or the column stops being worth reading.
//
// Test traffic is flagged rather than dropped. Pairings excludes the admin's
// own enquiries because they would inflate a scoreboard; here they are the
// threads you most often want to open, so they are labelled and left in.
app.get('/api/admin/conversations', async (req, res) => {
  try {
    if (!(await isAdmin(req.query.userId))) return res.status(403).json({ error: 'Not authorized.' });
    const country = reqCountry(req);

    const { rows: threads } = await query(
      `select c.id, c.created_at, c.last_message_at, c.last_notified_at,
              cu.id as cleaner_user_id, cu.email as cleaner_email,
              coalesce(nullif(cpf.business_name, ''), cu.full_name) as cleaner,
              clu.id as customer_user_id, clu.email as customer_email,
              clu.full_name as customer,
              coalesce(es.name, cls.name) as suburb,
              st.name as service,
              e.status as enquiry_status,
              (lower(cu.email) = ${ADMIN_EMAIL_SQL} or lower(clu.email) = ${ADMIN_EMAIL_SQL}) as is_self
         from conversations c
         join cleaner_profiles cpf on cpf.id = c.cleaner_id
         join users cu on cu.id = cpf.user_id
         join client_profiles clp on clp.id = c.client_id
         join users clu on clu.id = clp.user_id
         left join enquiries e on e.id = c.enquiry_id
         left join suburbs es on es.id = e.suburb_id
         left join suburbs cls on cls.id = clp.default_suburb_id
         left join service_types st on st.id = e.service_type_id
        where cu.country = ${countryLit(country)} and clu.country = ${countryLit(country)}
        order by coalesce(c.last_message_at, c.created_at) desc
        limit 200`
    );
    if (!threads.length) return res.json({ threads: [], totals: emptyThreadTotals() });

    // One query for every message in the page of threads, rather than one per
    // thread: the transcripts are what makes this view worth opening, and
    // fetching them in a loop would be 200 round trips to show 200 cards.
    const { rows: msgs } = await query(
      `select conversation_id, sender_user_id, coalesce(kind, 'text') as kind,
              body, sent_at, read_at
         from messages where conversation_id = any($1::uuid[])
        order by sent_at`,
      [threads.map((t) => t.id)]
    );
    const byThread = new Map();
    for (const m of msgs) {
      if (!byThread.has(m.conversation_id)) byThread.set(m.conversation_id, []);
      byThread.get(m.conversation_id).push(m);
    }

    const DAY = 86400000;
    const out = threads.map((t) => {
      const list = byThread.get(t.id) || [];
      const side = (m) => (String(m.sender_user_id) === String(t.cleaner_user_id) ? 'cleaner' : 'customer');
      // A cleaner who has only ever had the system post on their behalf has not
      // replied. Only their own words count, exactly as the pairings funnel
      // counts them, so the two boards can never disagree about who answered.
      const cleanerReplied = list.some((m) => side(m) === 'cleaner' && m.kind === 'text');
      const last = list[list.length - 1] || null;
      // Whose move it is. Nobody's, once the other side has read the last
      // message and simply not written back - that is a decision, not a queue.
      const awaiting = !last ? null : side(last) === 'customer' ? 'cleaner' : 'customer';
      const unreadByCleaner = list.filter((m) => side(m) === 'customer' && !m.read_at).length;
      const unreadByCustomer = list.filter((m) => side(m) === 'cleaner' && !m.read_at).length;
      const lastAt = last ? new Date(last.sent_at).getTime() : new Date(t.created_at).getTime();
      const waitingDays = awaiting ? Math.floor((Date.now() - lastAt) / DAY) : null;

      return {
        id: t.id,
        customer: t.customer,
        customerEmail: t.customer_email,
        cleaner: t.cleaner,
        cleanerEmail: t.cleaner_email,
        suburb: t.suburb || '',
        service: t.service || '',
        status: t.enquiry_status || '',
        isSelf: t.is_self,
        startedAt: t.created_at,
        lastMessageAt: t.last_message_at,
        // Null here does not mean "no email went out". It is stamped by the
        // reply notifier only; the very first enquiry email is sent down a
        // different path that records nothing, so on a one-message thread this
        // is null even when the cleaner was emailed. See notifyCleanerOfEnquiry.
        lastNotifiedAt: t.last_notified_at,
        cleanerReplied,
        awaiting,
        waitingDays,
        unreadByCleaner,
        unreadByCustomer,
        // The cleaner has never opened the thread at all - not the same as not
        // replying, and the more damning of the two.
        neverOpened: unreadByCleaner > 0 && !list.some((m) => side(m) === 'customer' && m.read_at),
        messages: list.map((m) => ({
          from: side(m),
          kind: m.kind,
          body: m.body || '',
          sentAt: m.sent_at,
          readAt: m.read_at,
        })),
      };
    });

    const real = out.filter((t) => !t.isSelf);
    res.json({
      threads: out,
      totals: {
        threads: real.length,
        awaitingCleaner: real.filter((t) => t.awaiting === 'cleaner').length,
        neverOpened: real.filter((t) => t.neverOpened).length,
        // Stuck: the cleaner has never written a word and the customer has been
        // waiting more than a day. The one number on this board worth chasing.
        stuck: real.filter((t) => !t.cleanerReplied && t.awaiting === 'cleaner' && t.waitingDays >= 1).length,
        selfTest: out.length - real.length,
      },
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not load conversations.' });
  }
});

const emptyThreadTotals = () => ({ threads: 0, awaitingCleaner: 0, neverOpened: 0, stuck: 0, selfTest: 0 });

// Hiding sets 'removed' so the review drops off the cleaner's profile and out
// of their rating; restoring returns it to 'published'. Either way the
// cleaner's headline average is recomputed from what remains published.
app.post('/api/admin/review-moderate', async (req, res) => {
  try {
    const { userId, id, action } = req.body ?? {};
    if (!(await isAdmin(userId))) return res.status(403).json({ error: 'Not authorized.' });
    if (!id || !['hide', 'restore'].includes(action))
      return res.status(400).json({ error: 'id and a valid action are required.' });
    const status = action === 'hide' ? 'removed' : 'published';
    const upd = await query('update reviews set status = $2 where id = $1 returning cleaner_id', [id, status]);
    if (!upd.rows.length) return res.status(404).json({ error: 'No such review.' });
    await refreshCleanerRating(upd.rows[0].cleaner_id);
    res.json({ ok: true, status });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not update the review.' });
  }
});

// --- Cleaner directory (for the messages picker) ---------------------------
app.get('/api/directory', async (_req, res) => {
  try {
    const { rows } = await query(
      `select cp.id, ${PUBLIC_NAME('cp', 'u')} as name,
              cp.hourly_rate_min, cp.hourly_rate_max, cp.avg_rating, cp.review_count,
              cp.id_verified, cp.police_verified, cp.insurance_verified, cp.brings_products,
              coalesce(array_agg(distinct s.name) filter (where s.name is not null), array[]::text[]) as areas
         from cleaner_profiles cp
         join users u on u.id = cp.user_id
         left join cleaner_service_areas csa on csa.cleaner_id = cp.id
         left join suburbs s on s.id = csa.suburb_id
        where cp.listing_status = 'active' and ${notAdminListing('cp')} and u.status = 'active'
          and ${atOrAboveFloor('cp.hourly_rate_min', 'u')}
        group by cp.id, u.id
        order by cp.avg_rating desc`
    );
    res.json(rows.map((r) => ({
      id: r.id,
      name: r.name,
      rateMin: r.hourly_rate_min != null ? Number(r.hourly_rate_min) : null,
      rateMax: r.hourly_rate_max != null ? Number(r.hourly_rate_max) : null,
      rating: Number(r.avg_rating) || 0,
      reviews: r.review_count,
      badges: { id: r.id_verified, police: r.police_verified, insurance: r.insurance_verified },
      bringsProducts: !!r.brings_products,
      areas: r.areas,
    })));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not load directory.' });
  }
});

// Public cleaner profile (opened by clicking a cleaner's name in results).
app.get('/api/cleaner-profile', async (req, res) => {
  try {
    const id = req.query.id;
    if (!id) return res.status(400).json({ error: 'id is required.' });
    const { rows } = await query(
      `select cp.id, ${PUBLIC_NAME('cp', 'u')} as name, cp.bio, cp.years_experience,
              nullif(cp.business_name, '') is not null as is_business,
              cp.hourly_rate_min, cp.hourly_rate_max, cp.avg_rating, cp.review_count, cp.addons,
              cp.id_verified, cp.police_verified, cp.insurance_verified, cp.brings_products,
              cp.clean_rates, cp.profile_photo_url
         from cleaner_profiles cp join users u on u.id = cp.user_id
        where cp.id = $1 and u.status = 'active'`,
      [id]
    );
    if (!rows.length) return res.status(404).json({ error: 'No such cleaner.' });
    const cp = rows[0];
    const svc = await query(
      `select st.name from cleaner_services cs join service_types st on st.id = cs.service_type_id where cs.cleaner_id = $1`,
      [id]
    );
    const areas = await query(
      `select s.name from cleaner_service_areas csa join suburbs s on s.id = csa.suburb_id where csa.cleaner_id = $1`,
      [id]
    );
    const av = await query(
      `select day_of_week, to_char(start_time,'HH24:MI') as start from availability_rules where cleaner_id = $1`,
      [id]
    );
    // Reply speed and rate, same numbers and same thresholds as the search card.
    const sig = (await rankingSignals([cp.id])).get(cp.id) || {};
    res.json({
      id: cp.id,
      name: cp.name,
      isBusiness: !!cp.is_business,
      responseHours: (sig.replied || 0) >= 2 && sig.medianReplyHours != null
        ? Math.round(sig.medianReplyHours * 10) / 10 : null,
      responseRate: (sig.enquiries || 0) >= 3 ? Math.round((100 * sig.replied) / sig.enquiries) : null,
      bio: cp.bio || '',
      years: cp.years_experience,
      rateMin: cp.hourly_rate_min != null ? Number(cp.hourly_rate_min) : null,
      rateMax: cp.hourly_rate_max != null ? Number(cp.hourly_rate_max) : null,
      rating: Number(cp.avg_rating) || 0,
      reviews: cp.review_count,
      badges: { id: cp.id_verified, police: cp.police_verified, insurance: cp.insurance_verified },
      bringsProducts: !!cp.brings_products,
      // The actual per-clean-type hourly fees, replacing the dead
      // service_surcharges the profile card used to list as "specialist cleans".
      // endOfLease rides in the same JSON as a capability, not a fee.
      cleanFees: (() => {
        const cr = cp.clean_rates && typeof cp.clean_rates === 'object' ? cp.clean_rates : {};
        return ['regular', 'deep', 'end-of-tenancy', 'airbnb']
          .map((slug) => ({ slug, price: Number(cr[slug]) }))
          .filter((f) => Number.isFinite(f.price) && f.price > 0);
      })(),
      endOfLease: !!(cp.clean_rates && cp.clean_rates.endOfLease),
      breakdown: await reviewBreakdown(cp.id),
      photo: cp.profile_photo_url || '',
      services: svc.rows.map((r) => r.name),
      addons: Array.isArray(cp.addons) ? cp.addons : [],
      areas: areas.rows.map((r) => r.name),
      availability: av.rows.map((r) => ({ day: r.day_of_week, slot: START_TO_SLOT[r.start] })).filter((x) => x.slot),
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not load profile.' });
  }
});

// --- Starred cleaners (a customer's saved / previous cleaners) --------------
app.get('/api/favourites', async (req, res) => {
  try {
    const userId = req.query.userId;
    if (!userId) return res.status(400).json({ error: 'userId is required.' });
    const { rows } = await query(
      `select cp.id, ${PUBLIC_NAME('cp', 'u')} as name,
              cp.hourly_rate_min, cp.hourly_rate_max, cp.avg_rating, cp.review_count,
              cp.id_verified, cp.police_verified, cp.insurance_verified, cp.profile_photo_url
         from client_favourites f
         join cleaner_profiles cp on cp.id = f.cleaner_id
         join users u on u.id = cp.user_id
        where f.client_user_id = $1 and u.status = 'active'
        order by f.created_at desc`,
      [userId]
    );
    res.json(
      rows.map((r) => ({
        id: r.id,
        name: r.name,
        rateMin: r.hourly_rate_min != null ? Number(r.hourly_rate_min) : null,
        rateMax: r.hourly_rate_max != null ? Number(r.hourly_rate_max) : null,
        rating: Number(r.avg_rating) || 0,
        reviews: r.review_count,
        badges: { id: r.id_verified, police: r.police_verified, insurance: r.insurance_verified },
        photo: r.profile_photo_url || '',
      }))
    );
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not load starred cleaners.' });
  }
});

app.post('/api/favourites', async (req, res) => {
  try {
    const { userId, cleanerId, starred } = req.body ?? {};
    if (!userId || !cleanerId) return res.status(400).json({ error: 'userId and cleanerId are required.' });
    if (starred === false) {
      await query('delete from client_favourites where client_user_id = $1 and cleaner_id = $2', [userId, cleanerId]);
    } else {
      await query(
        `insert into client_favourites (client_user_id, cleaner_id) values ($1, $2)
         on conflict (client_user_id, cleaner_id) do nothing`,
        [userId, cleanerId]
      );
    }
    res.json({ ok: true, starred: starred !== false });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not update your starred cleaners.' });
  }
});

// --- Enquiries + messaging (real, cross-device) ----------------------------
// Email the cleaner that a new enquiry arrived. Looks up the cleaner's address
// and the customer's name; a friendly service label and suburb dress it up.
async function notifyCleanerOfEnquiry({ cleanerId, clientUserId, serviceSlug, suburb, message, conversationId }) {
  const cleaner = await query(
    `select u.id, u.email, coalesce(nullif(cp.business_name, ''), u.full_name) as name
       from cleaner_profiles cp join users u on u.id = cp.user_id where cp.id = $1`,
    [cleanerId]
  );
  const cleanerUserId = cleaner.rows[0]?.id;
  const to = cleaner.rows[0]?.email;
  if (!cleanerUserId) return;

  // Lock screen first: it is the fast one. No customer name or message text in
  // the payload - see sendPush() for why.
  const where = String(suburb || '').trim();
  const { needEmail } = await pushThenDecideEmail(cleanerUserId, {
    title: 'Match Maid',
    body: where ? `New enquiry in ${where}, tap to reply` : 'New enquiry, tap to reply',
    url: conversationId ? `/maid?c=${encodeURIComponent(conversationId)}` : '/maid',
    tag: conversationId ? `conv-${conversationId}` : 'enquiry',
  }, { kind: 'enquiry', conversationId });
  if (!needEmail || !to) return;

  const client = await query('select full_name from users where id = $1', [clientUserId]);
  const svc = serviceSlug ? await query('select name from service_types where slug = $1', [serviceSlug]) : { rows: [] };
  const sent = await sendEnquiryEmail({
    to,
    country: await userCountry(clientUserId),
    cleanerName: cleaner.rows[0].name,
    clientName: client.rows[0]?.full_name || 'A customer',
    service: svc.rows[0]?.name || '',
    suburb: suburb || '',
    message: message || '',
  });
  await logNotification({
    userId: cleanerUserId, channel: 'email', kind: 'enquiry', conversationId,
    status: sent?.ok ? 'sent' : sent?.skipped ? 'skipped' : 'failed',
    detail: sent?.ok ? null : JSON.stringify(sent),
  });
}

// Messaging is open to every logged-in customer. It was admin-only while the
// cleaner network was being built; that phase is over.
//
// Open by DEFAULT rather than by environment variable: holding it open from a
// dashboard setting means the live behaviour of the product is invisible in the
// codebase, and one wrong env edit silently closes the marketplace.
// MESSAGING_OPEN=off remains as a kill switch for deliberately closing it,
// rather than as the thing that holds it open.
//
// Note this is a UI gate, not a security boundary: /api/contact has never been
// restricted, and a determined visitor could always have called it directly.
// What it governs is whether the button is offered, not who the server trusts.
async function canMessage(userId) {
  if (String(process.env.MESSAGING_OPEN || '').toLowerCase() === 'off') return isAdmin(userId);
  return !!userId;
}
app.get('/api/can-message', async (req, res) => {
  try {
    res.json({ allowed: await canMessage(req.query.userId) });
  } catch {
    res.json({ allowed: false });
  }
});

// Both sides of a conversation, with the names and addresses an email needs.
async function conversationParties(conversationId) {
  const { rows } = await query(
    `select cu.id  as client_user_id,  cu.email as client_email,  cu.full_name as client_name,
            mu.id  as cleaner_user_id, mu.email as cleaner_email,
            coalesce(nullif(cp.business_name, ''), mu.full_name) as cleaner_name
       from conversations c
       join client_profiles  lp on lp.id = c.client_id
       join users            cu on cu.id = lp.user_id
       join cleaner_profiles cp on cp.id = c.cleaner_id
       join users            mu on mu.id = cp.user_id
      where c.id = $1`,
    [conversationId]
  );
  return rows[0] || null;
}

// Email whoever did NOT send this message that it arrived.
//
// Only while there is nothing else waiting for them. A live back-and-forth
// would otherwise put an email in the inbox for every line, which is how a
// useful notification becomes one people filter away. So: one email, then
// silence until they open the thread (which marks it read), then the next
// message notifies again.
//
// Fire-and-forget everywhere it is called - a mail hiccup must never fail the
// message itself, which is already safely in the database by then.
// What counts as "someone said something to you": their own words, and the two
// date actions, which need answering just as much as a sentence does. The
// review prompt is excluded - it is a button the cleaner's own action posted,
// not a thing the other person is waiting on.
const NOTIFIABLE_KINDS = `coalesce(m.kind, 'text') in ('text', 'date_proposal', 'date_confirmed')`;

async function notifyNewMessage({ conversationId, senderUserId, kind }) {
  if (kind && kind !== 'text') return; // system prompts speak for themselves
  const p = await conversationParties(conversationId);
  if (!p) return;

  const toCleaner = String(senderUserId) === String(p.client_user_id);
  const recipientId = toCleaner ? p.cleaner_user_id : p.client_user_id;
  const to = toCleaner ? p.cleaner_email : p.client_email;
  if (!to || String(recipientId) === String(senderUserId)) return;

  const { rows } = await query(
    `select
       (select count(*)::int from messages m
         where m.conversation_id = c.id and m.sender_user_id <> $2
           and m.read_at is null and ${NOTIFIABLE_KINDS}) as unread,
       c.last_notified_at
       from conversations c where c.id = $1`,
    [conversationId, recipientId]
  );
  const unread = rows[0]?.unread ?? 0;
  const lastNotified = rows[0]?.last_notified_at || null;
  if (!unread) return;

  // Quiet during a burst, but not silent forever. Suppressing on unread alone
  // meant that whoever missed the first email never heard about the thread
  // again, however many times the other side followed up - so a nudge is
  // allowed once the previous one has had time to be seen and acted on.
  const NUDGE_AGAIN_AFTER_HOURS = 12;
  const stale = !lastNotified ||
    Date.now() - new Date(lastNotified).getTime() > NUDGE_AGAIN_AFTER_HOURS * 3600 * 1000;
  if (unread !== 1 && !stale) return;

  const { rows: last } = await query(
    `select body from messages
      where conversation_id = $1 and sender_user_id = $2
        and coalesce(kind, 'text') in ('text', 'date_proposal', 'date_confirmed')
      order by sent_at desc limit 1`,
    [conversationId, senderUserId]
  );

  // Tapping the alert opens this thread in whichever portal the recipient uses.
  const { needEmail, push } = await pushThenDecideEmail(recipientId, {
    title: 'Match Maid',
    body: 'You have a new message, tap to read it',
    url: `${toCleaner ? '/maid' : '/customer'}?c=${encodeURIComponent(conversationId)}`,
    tag: `conv-${conversationId}`,
  }, { kind: 'message', conversationId });

  let sent = null;
  if (needEmail) {
    sent = await sendNewMessageEmail({
      to,
      country: await userCountry(recipientId),
      toName: toCleaner ? p.cleaner_name : p.client_name,
      fromName: toCleaner ? p.client_name : p.cleaner_name,
      body: last[0]?.body || '',
      portal: toCleaner ? '/maid' : '/customer',
    });
    await logNotification({
      userId: recipientId, channel: 'email', kind: 'message', conversationId,
      status: sent?.ok ? 'sent' : sent?.skipped ? 'skipped' : 'failed',
      detail: sent?.ok ? null : JSON.stringify(sent),
    });
  }
  // Only stamp it if something actually went out - otherwise a skipped or
  // failed send would start the quiet period as though it had worked.
  if ((sent && sent.ok) || push.delivered > 0) {
    await query('update conversations set last_notified_at = now() where id = $1', [conversationId]);
  }
}

// --- Web push: subscriptions and preferences --------------------------------
// Same trust model as the rest of this API (a userId from the client), which is
// why push payloads never carry names or message text - see push.mjs.

// The public key, and whether push is switched on at all. The client asks
// before offering anything, so an unconfigured server never shows a prompt
// that cannot work.
app.get('/api/push/key', (_req, res) => {
  res.json({ enabled: pushEnabled(), publicKey: vapidPublicKey() });
});

app.post('/api/push/subscribe', async (req, res) => {
  const { userId, subscription } = req.body ?? {};
  if (!UUID_RE.test(String(userId || ''))) return res.status(400).json({ error: 'userId is required.' });
  try {
    const { rows } = await query('select 1 from users where id = $1 and removed_at is null', [userId]);
    if (!rows.length) return res.status(404).json({ error: 'No such account.' });
    await saveSubscription(userId, subscription, req.get('user-agent'));
    res.json({ ok: true, devices: await deviceCount(userId) });
  } catch (err) {
    if (err.message === 'bad subscription') return res.status(400).json({ error: 'That subscription is incomplete.' });
    console.error(err);
    res.status(500).json({ error: 'Could not save this device.' });
  }
});

app.post('/api/push/unsubscribe', async (req, res) => {
  const { userId, endpoint } = req.body ?? {};
  if (!UUID_RE.test(String(userId || '')) || !endpoint) return res.status(400).json({ error: 'userId and endpoint are required.' });
  try {
    await removeSubscription(userId, endpoint);
    res.json({ ok: true, devices: await deviceCount(userId) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not remove this device.' });
  }
});

// email / push / both. Push-only still emails whenever no device took the push.
app.get('/api/notify-prefs', async (req, res) => {
  const userId = String(req.query.userId || '');
  if (!UUID_RE.test(userId)) return res.status(400).json({ error: 'userId is required.' });
  try {
    res.json({ channel: await notifyChannel(userId), devices: await deviceCount(userId), pushEnabled: pushEnabled() });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not load your notification settings.' });
  }
});

app.post('/api/notify-prefs', async (req, res) => {
  const { userId, channel } = req.body ?? {};
  if (!UUID_RE.test(String(userId || ''))) return res.status(400).json({ error: 'userId is required.' });
  if (!CHANNELS.includes(channel)) return res.status(400).json({ error: `channel must be one of ${CHANNELS.join(', ')}.` });
  try {
    await ensurePushSchema();
    await query('update users set notify_channel = $2 where id = $1', [userId, channel]);
    res.json({ ok: true, channel });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not save your notification settings.' });
  }
});

// "Send me a test" from the settings card: proves the device end to end.
app.post('/api/push/test', async (req, res) => {
  const { userId } = req.body ?? {};
  if (!UUID_RE.test(String(userId || ''))) return res.status(400).json({ error: 'userId is required.' });
  if (!pushEnabled()) return res.status(503).json({ error: 'Push is not configured on this server.' });
  try {
    // Worded for the side they're on: cleaners hear about enquiries,
    // customers about replies.
    const { rows } = await query('select role from users where id = $1', [userId]);
    const isClient = rows[0]?.role === 'client';
    const r = await sendPush(userId, {
      title: 'Match Maid',
      body: isClient ? 'Alerts are on. Replies from cleaners will show up here.' : 'Alerts are on. New enquiries will show up here.',
      url: isClient ? '/customer' : '/maid',
      tag: 'test',
    }, { kind: 'test' });
    res.json(r);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not send a test alert.' });
  }
});

// Contact a cleaner: reuse the existing thread with them, or create an enquiry
// + conversation, then (optionally) post the first message.
app.post('/api/contact', async (req, res) => {
  try {
    const { clientUserId, cleanerId, message, serviceSlug, suburb, town } = req.body ?? {};
    if (!clientUserId || !cleanerId) return res.status(400).json({ error: 'clientUserId and cleanerId are required.' });
    const clientId = await ensureClientProfile(clientUserId);

    const existing = await query(
      'select id from conversations where client_id = $1 and cleaner_id = $2 order by created_at limit 1',
      [clientId, cleanerId]
    );
    let conversationId = existing.rows[0]?.id;
    const isNewConversation = !conversationId;
    if (!conversationId) {
      const svc = serviceSlug ? await query('select id from service_types where slug = $1', [serviceSlug]) : { rows: [] };
      const clientCountry = await userCountry(clientUserId);
      const subId = await resolveSuburbId(req.body?.suburbId, suburb, clientCountry, townRegion(clientCountry, town));
      const sub = { rows: subId ? [{ id: subId }] : [] };
      const enq = await query(
        `insert into enquiries (client_id, cleaner_id, service_type_id, suburb_id, message)
         values ($1, $2, $3, $4, $5) returning id`,
        [clientId, cleanerId, svc.rows[0]?.id ?? null, sub.rows[0]?.id ?? null, message ?? null]
      );
      const conv = await query(
        `insert into conversations (enquiry_id, client_id, cleaner_id, last_message_at)
         values ($1, $2, $3, now()) returning id`,
        [enq.rows[0].id, clientId, cleanerId]
      );
      conversationId = conv.rows[0].id;

      // Let the cleaner know a new enquiry landed. Fire-and-forget: an email
      // hiccup must never fail the enquiry itself.
      // Logged now (notification_log) rather than silently swallowed.
      notifyCleanerOfEnquiry({ cleanerId, clientUserId, serviceSlug, suburb, message, conversationId })
        .catch((e) => console.error('[notify] new enquiry:', e));
    }
    if (message) {
      await query('insert into messages (conversation_id, sender_user_id, body) values ($1, $2, $3)',
        [conversationId, clientUserId, message]);
      await query('update conversations set last_message_at = now() where id = $1', [conversationId]);
      // A brand-new enquiry already sent the cleaner an email above; this covers
      // messaging someone you have contacted before, which sent nothing at all.
      if (!isNewConversation) {
        notifyNewMessage({ conversationId, senderUserId: clientUserId }).catch((e) => console.error('[email] new message:', e));
      }
    }
    res.json({ conversationId });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not start the conversation.' });
  }
});

app.get('/api/conversations', async (req, res) => {
  try {
    const userId = req.query.userId;
    if (!userId) return res.status(400).json({ error: 'userId is required.' });
    const { rows } = await query(
      `select c.id, c.enquiry_id, c.cleaner_id, c.client_id, c.last_message_at,
              cpf.user_id as cleaner_user_id, clpf.user_id as client_user_id,
              cu.full_name as cleaner_person, nullif(cpf.business_name, '') as cleaner_business,
              clu.full_name as client_name,
              -- Where the other person is. For a cleaner this is the single most
              -- useful thing to see beside a customer's name: whether the job is
              -- even in their patch. Falls back to the suburb on the enquiry when
              -- the customer has not set one on their profile.
              coalesce(cls.name, es.name) as client_suburb,
              cleaners.name as cleaner_suburb,
              (select body from messages m where m.conversation_id = c.id order by sent_at desc limit 1) as last_body,
              (select to_char(sent_at, 'Dy HH24:MI') from messages m where m.conversation_id = c.id order by sent_at desc limit 1) as last_at,
              -- Unread means: sent by the other person and not yet read by the
              -- viewer. Opening the thread or replying clears it, so the badge
              -- empties itself the moment they act on it.
              (select count(*)::int from messages m
                where m.conversation_id = c.id and m.sender_user_id <> $1
                  and m.read_at is null and ${NOTIFIABLE_KINDS}) as unread
         from conversations c
         join cleaner_profiles cpf on cpf.id = c.cleaner_id
         join users cu on cu.id = cpf.user_id
         left join client_profiles clp2 on clp2.id = c.client_id
         left join suburbs cls on cls.id = clp2.default_suburb_id
         left join enquiries e on e.id = c.enquiry_id
         left join suburbs es on es.id = e.suburb_id
         -- The cleaner's own base, parsed out of the "Suburb, Town" string their
         -- profile stores; null when they have not set one. A LATERAL may only
         -- reference tables joined before it, so it sits after cpf.
         left join lateral (
           select sub.name from suburbs sub
            where sub.country = cu.country
              and lower(sub.name) = lower(trim(split_part(cpf.residential_address, ',', 1)))
            limit 1
         ) cleaners on true
         join client_profiles clpf on clpf.id = c.client_id
         join users clu on clu.id = clpf.user_id
        where cpf.user_id = $1 or clpf.user_id = $1
        order by c.last_message_at desc nulls last`,
      [userId]
    );
    res.json(rows.map((r) => {
      const viewerIsCleaner = r.cleaner_user_id === userId;
      return {
        id: r.id,
        // Person's name on top; their business (if any) shown underneath.
        with: viewerIsCleaner ? r.client_name : r.cleaner_person,
        withBusiness: viewerIsCleaner ? '' : r.cleaner_business || '',
        // Where they are, shown beside the name in the thread.
        withSuburb: (viewerIsCleaner ? r.client_suburb : r.cleaner_suburb) || '',
        cleanerId: r.cleaner_id,
        // The house profile is keyed on the enquiry, so Messages needs it to
        // open the same modal the Enquiries tab already has.
        enquiryId: r.enquiry_id,
        lastBody: r.last_body || 'New conversation',
        lastAt: r.last_at || '',
        unread: r.unread ?? 0,
      };
    }));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not load conversations.' });
  }
});

async function isParticipant(conversationId, userId) {
  const { rows } = await query(
    `select 1 from conversations c
       join cleaner_profiles cpf on cpf.id = c.cleaner_id
       join client_profiles clpf on clpf.id = c.client_id
      where c.id = $1 and (cpf.user_id = $2 or clpf.user_id = $2)`,
    [conversationId, userId]
  );
  return rows.length > 0;
}

app.get('/api/messages', async (req, res) => {
  try {
    const { conversationId, userId } = req.query;
    if (!conversationId || !userId) return res.status(400).json({ error: 'conversationId and userId are required.' });
    if (!(await isParticipant(conversationId, userId))) return res.status(403).json({ error: 'Not your conversation.' });
    const { rows } = await query(
      `select sender_user_id, body, kind, to_char(sent_at, 'Dy HH24:MI') as at
         from messages where conversation_id = $1 order by sent_at`,
      [conversationId]
    );
    // Opening the thread is reading it. read_at was in the schema and never
    // written, which left it useless - and it is what stops the new-message
    // email firing on every line of a live back-and-forth (see
    // notifyNewMessage): one email while there is something unread, then
    // nothing more until they have actually looked.
    query(
      `update messages set read_at = now()
        where conversation_id = $1 and sender_user_id <> $2 and read_at is null`,
      [conversationId, userId]
    ).catch((e) => console.error('[messages] mark read:', e));

    // The date is agreed in here, so the thread needs to know where the booking
    // has got to - nothing proposed, waiting on them, waiting on you, or booked.
    const enq = await query('select enquiry_id from conversations where id = $1', [conversationId]);
    const booking = enq.rows[0]?.enquiry_id
      ? (await loadBooking(enq.rows[0].enquiry_id, userId))?.view || null
      : null;

    res.json({
      messages: rows.map((m) => ({
        from: m.sender_user_id === userId ? 'me' : 'them',
        body: m.body,
        kind: m.kind || 'text',
        at: m.at,
      })),
      booking,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not load messages.' });
  }
});

app.post('/api/messages', async (req, res) => {
  try {
    const { conversationId, senderUserId, body } = req.body ?? {};
    if (!conversationId || !senderUserId || !body) return res.status(400).json({ error: 'conversationId, senderUserId and body are required.' });
    if (!(await isParticipant(conversationId, senderUserId))) return res.status(403).json({ error: 'Not your conversation.' });
    // Replying proves you read what you are replying to. Without this, someone
    // who answers from their inbox without opening the portal stays "unread"
    // forever, and the unread count that governs notifications never resets -
    // which is exactly how a live conversation went silent.
    await query(
      `update messages set read_at = now()
        where conversation_id = $1 and sender_user_id <> $2 and read_at is null`,
      [conversationId, senderUserId]
    );
    await query('insert into messages (conversation_id, sender_user_id, body) values ($1, $2, $3)', [conversationId, senderUserId, body]);
    await query('update conversations set last_message_at = now() where id = $1', [conversationId]);
    notifyNewMessage({ conversationId, senderUserId }).catch((e) => console.error('[email] new message:', e));
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not send message.' });
  }
});

// --- Agreeing a date -------------------------------------------------------
// The date is settled in the conversation, then recorded here. Either side can
// propose; the OTHER side confirms, and that confirmation is what accepts the
// enquiry. Proposing again replaces the standing proposal, so a back-and-forth
// ("not that Tuesday - the next one") never leaves two live dates.
//
// Every one of these writes a message into the thread as well, because the
// thread is where the two of them are actually talking: a date agreed in a
// panel nobody scrolls to is a date nobody sees.
async function loadBooking(enquiryId, userId) {
  const { rows } = await query(
    `select e.id, e.status, e.proposed_date, e.proposed_by, e.scheduled_on,
            to_char(e.proposed_date, 'Dy DD Mon') as proposed_label,
            to_char(e.scheduled_on, 'Dy DD Mon') as scheduled_label,
            cpf.user_id as cleaner_user_id, clpf.user_id as client_user_id,
            conv.id as conversation_id
       from enquiries e
       join cleaner_profiles cpf on cpf.id = e.cleaner_id
       join client_profiles clpf on clpf.id = e.client_id
       left join conversations conv on conv.enquiry_id = e.id
      where e.id = $1`,
    [enquiryId]
  );
  const r = rows[0];
  if (!r) return null;
  if (r.cleaner_user_id !== userId && r.client_user_id !== userId) return null;
  const iso = (d) => (d ? new Date(d).toISOString().slice(0, 10) : '');
  return {
    row: r,
    view: {
      enquiryId: r.id,
      status: r.status,
      role: r.cleaner_user_id === userId ? 'cleaner' : 'client',
      proposedDate: iso(r.proposed_date),
      proposedLabel: r.proposed_label || '',
      // Who is waiting on whom. You never confirm your own proposal - that
      // would just be picking a date unilaterally, which is the thing this
      // whole flow exists to stop.
      proposedByMe: !!r.proposed_by && r.proposed_by === userId,
      scheduledOn: iso(r.scheduled_on),
      scheduledLabel: r.scheduled_label || '',
      conversationId: r.conversation_id || null,
    },
  };
}

async function postThreadNote(conversationId, senderUserId, body, kind) {
  if (!conversationId) return;
  await query(
    'insert into messages (conversation_id, sender_user_id, body, kind) values ($1, $2, $3, $4)',
    [conversationId, senderUserId, body, kind]
  );
  await query('update conversations set last_message_at = now() where id = $1', [conversationId]);
}

app.post('/api/enquiry/propose-date', async (req, res) => {
  try {
    const { enquiryId, userId, date } = req.body ?? {};
    if (!enquiryId || !userId) return res.status(400).json({ error: 'enquiryId and userId are required.' });
    const scheduled = parseCleanDate(date);
    if (!scheduled) return res.status(400).json({ error: 'Pick a date within the next year.' });

    const found = await loadBooking(enquiryId, userId);
    if (!found) return res.status(403).json({ error: 'Not your enquiry.' });
    const { row, view } = found;
    if (['declined', 'closed', 'completed'].includes(row.status))
      return res.status(400).json({ error: 'This enquiry is closed.' });

    await query('update enquiries set proposed_date = $2::date, proposed_by = $3 where id = $1', [
      enquiryId,
      scheduled,
      userId,
    ]);
    const label = (await query("select to_char($1::date, 'Dy DD Mon') as l", [scheduled])).rows[0].l;
    await postThreadNote(
      row.conversation_id,
      userId,
      `Proposed ${label} for the clean. Confirm if that works.`,
      'date_proposal'
    );
    if (row.conversation_id) {
      notifyNewMessage({ conversationId: row.conversation_id, senderUserId: userId })
        .catch((e) => console.error('[email] date proposal:', e));
    }
    res.json({ ok: true, booking: { ...view, proposedDate: scheduled, proposedLabel: label, proposedByMe: true } });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not propose that date.' });
  }
});

app.post('/api/enquiry/confirm-date', async (req, res) => {
  try {
    const { enquiryId, userId } = req.body ?? {};
    if (!enquiryId || !userId) return res.status(400).json({ error: 'enquiryId and userId are required.' });

    const found = await loadBooking(enquiryId, userId);
    if (!found) return res.status(403).json({ error: 'Not your enquiry.' });
    const { row, view } = found;
    if (!row.proposed_date) return res.status(400).json({ error: 'There is no date to confirm yet.' });
    if (row.proposed_by === userId)
      return res.status(400).json({ error: 'Wait for them to confirm the date you proposed.' });
    if (['declined', 'closed', 'completed'].includes(row.status))
      return res.status(400).json({ error: 'This enquiry is closed.' });

    // Confirming is the accept. scheduled_on is set here and nowhere else, so
    // the review prompt keeps firing off exactly the same column it always has.
    const { rows } = await query(
      `update enquiries
          set status = 'accepted'::enquiry_status,
              scheduled_on = proposed_date,
              proposed_date = null,
              proposed_by = null,
              responded_at = now()
        where id = $1
      returning to_char(scheduled_on, 'Dy DD Mon') as l, to_char(scheduled_on, 'YYYY-MM-DD') as iso`,
      [enquiryId]
    );
    const { l: label, iso } = rows[0];
    // A booking is what a customer referral has been waiting for.
    awardClientReferralForEnquiry(enquiryId).catch((e) => console.error('[referral] confirm-date:', e));
    await postThreadNote(row.conversation_id, userId, `Confirmed - the clean is booked for ${label}.`, 'date_confirmed');
    if (row.conversation_id) {
      notifyNewMessage({ conversationId: row.conversation_id, senderUserId: userId })
        .catch((e) => console.error('[email] date confirmed:', e));
    }
    res.json({
      ok: true,
      booking: { ...view, status: 'accepted', proposedDate: '', proposedLabel: '', proposedByMe: false, scheduledOn: iso, scheduledLabel: label },
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not confirm that date.' });
  }
});

app.get('/api/enquiries', async (req, res) => {
  try {
    const userId = req.query.userId;
    if (!userId) return res.status(400).json({ error: 'userId is required.' });
    const { rows } = await query(
      `select e.id, e.status, e.message, to_char(e.created_at, 'Dy DD Mon') as when,
              to_char(e.scheduled_on, 'Dy DD Mon') as scheduled_when,
              to_char(e.proposed_date, 'Dy DD Mon') as proposed_when, e.proposed_by,
              st.name as service, s.name as suburb,
              clu.full_name as client_name,
              coalesce(cpf.business_name, cu.full_name) as cleaner_name,
              cpf.user_id as cleaner_user_id,
              conv.id as conversation_id
         from enquiries e
         join cleaner_profiles cpf on cpf.id = e.cleaner_id
         join users cu on cu.id = cpf.user_id
         join client_profiles clpf on clpf.id = e.client_id
         join users clu on clu.id = clpf.user_id
         left join service_types st on st.id = e.service_type_id
         left join suburbs s on s.id = e.suburb_id
         left join conversations conv on conv.enquiry_id = e.id
        where cpf.user_id = $1 or clpf.user_id = $1
        order by e.created_at desc`,
      [userId]
    );
    res.json(rows.map((r) => ({
      id: r.id,
      status: r.status,
      message: r.message || '',
      when: r.when,
      scheduledWhen: r.scheduled_when || '',
      // A standing date proposal, and whether the viewer is the one waiting on
      // an answer or the one who owes it.
      proposedWhen: r.proposed_when || '',
      proposedByMe: !!r.proposed_by && r.proposed_by === userId,
      service: r.service || 'Cleaning',
      suburb: r.suburb || '',
      role: r.cleaner_user_id === userId ? 'cleaner' : 'client',
      customer: r.client_name,
      cleaner: r.cleaner_name,
      conversationId: r.conversation_id,
    })));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not load enquiries.' });
  }
});

// Cleaner views the profile of a client who enquired — so they can vet them.
app.get('/api/client-view', async (req, res) => {
  try {
    const { enquiryId, userId } = req.query;
    if (!enquiryId || !userId) return res.status(400).json({ error: 'enquiryId and userId are required.' });
    const { rows } = await query(
      `select u.full_name, u.email, cp.phone, cp.address_line, cp.notes,
              cp.bedrooms, cp.bathrooms, cp.home_type, cp.has_stairs, cp.has_pets, cp.storeys, cp.profile_photo_url,
              s.name as suburb, cpf.user_id as cleaner_user_id
         from enquiries e
         join client_profiles cp on cp.id = e.client_id
         join users u on u.id = cp.user_id
         join cleaner_profiles cpf on cpf.id = e.cleaner_id
         left join suburbs s on s.id = cp.default_suburb_id
        where e.id = $1`,
      [enquiryId]
    );
    if (!rows.length) return res.status(404).json({ error: 'No such enquiry.' });
    const r = rows[0];
    if (r.cleaner_user_id !== userId) return res.status(403).json({ error: 'Not your enquiry.' });
    res.json({
      fullName: r.full_name,
      email: r.email,
      phone: r.phone || '',
      suburb: r.suburb || '',
      address: r.address_line || '',
      notes: r.notes || '',
      bedrooms: r.bedrooms || '',
      bathrooms: r.bathrooms || '',
      homeType: r.home_type || '',
      stairs: !!r.has_stairs,
      pets: !!r.has_pets,
      storeys: r.storeys || '',
      photo: r.profile_photo_url || '',
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not load client profile.' });
  }
});

// A calendar date, 'YYYY-MM-DD'. The round-trip through Date catches the days
// that don't exist ('2026-02-31' would otherwise slide through as 2 March).
function parseCleanDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const d = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== value) return null;
  const DAY = 86_400_000;
  const now = Date.now();
  // A day's grace for timezones: the server runs in UTC, the cleaner is in NZ.
  if (d.getTime() < now - DAY) return null;
  if (d.getTime() > now + 365 * DAY) return null;
  return value;
}

// Cleaner declines, closes or completes an enquiry. Accepting normally happens
// through confirm-date instead - see the date-agreement block above.
app.post('/api/enquiry-status', async (req, res) => {
  try {
    const { enquiryId, userId, status, scheduledOn } = req.body ?? {};
    const allowed = ['new', 'responded', 'accepted', 'declined', 'closed', 'completed'];
    if (!enquiryId || !userId || !allowed.includes(status))
      return res.status(400).json({ error: 'enquiryId, userId and a valid status are required.' });

    // Accepting fixes the date of the clean, and that date is what later fires
    // the review prompt. An accept without one would leave the enquiry with no
    // trigger at all, so it is refused rather than quietly stored as null.
    //
    // The ordinary route to accepted is now confirm-date; this path stays for
    // the cleaner who agreed a date by phone and is recording it after the
    // fact, and it will fall back to a standing proposal if one is waiting.
    let scheduled = null;
    if (status === 'accepted') {
      scheduled = parseCleanDate(scheduledOn);
      if (!scheduled) {
        const standing = await query(
          `select to_char(proposed_date, 'YYYY-MM-DD') as d from enquiries where id = $1`,
          [enquiryId]
        );
        scheduled = parseCleanDate(standing.rows[0]?.d || '');
      }
      if (!scheduled) return res.status(400).json({ error: 'Pick the date of the clean to accept.' });
    }

    const auth = await query(
      `select 1 from enquiries e join cleaner_profiles cpf on cpf.id = e.cleaner_id
        where e.id = $1 and cpf.user_id = $2`,
      [enquiryId, userId]
    );
    if (!auth.rows.length) return res.status(403).json({ error: 'Not your enquiry.' });
    await query(
      `update enquiries set status = $2::enquiry_status,
              scheduled_on = coalesce($3::date, scheduled_on),
              -- Any standing proposal is spent once a date is fixed, and is
              -- moot once the enquiry is declined or closed.
              proposed_date = case when $3::date is not null or $2::enquiry_status in ('declined','closed')
                                   then null else proposed_date end,
              proposed_by = case when $3::date is not null or $2::enquiry_status in ('declined','closed')
                                 then null else proposed_by end,
              responded_at = case when $2::enquiry_status <> 'new' then now() else responded_at end
        where id = $1`,
      [enquiryId, status, scheduled]
    );

    // The other door onto a booking: the cleaner setting the date themselves.
    // Guarded on a date actually being fixed, so declining an enquiry cannot
    // pay a referral.
    if (scheduled) {
      awardClientReferralForEnquiry(enquiryId).catch((e) => console.error('[referral] accept:', e));
    }
    // The cleaner can still end a clean early by hand; the daily task does it
    // for everyone who doesn't. Both land in the same place.
    if (status === 'completed') await postReviewRequest(enquiryId);
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not update enquiry.' });
  }
});

// --- Reviews ---------------------------------------------------------------
// Five categories, each out of 5 to one decimal. Their mean is the overall
// rating. "Would use again" is a yes/no deliberately kept out of that mean and
// reported separately as a percentage.
const REVIEW_DIMS = ['quality', 'value', 'timeliness', 'punctuality', 'communication'];
const DIM_COL = {
  quality: 'quality',
  value: 'value_for_money',
  timeliness: 'timeliness',
  punctuality: 'punctuality',
  communication: 'communication',
};

// Posts the system message the customer taps to review. Idempotent: marking a
// clean complete twice must not spam the thread.
async function postReviewRequest(enquiryId) {
  const { rows } = await query(
    `select c.id, cpf.user_id as cleaner_user_id, coalesce(cpf.review_count, 0)::int as review_count
       from conversations c join cleaner_profiles cpf on cpf.id = c.cleaner_id
      where c.enquiry_id = $1`,
    [enquiryId]
  );
  if (!rows.length) return;
  const { id: convId, cleaner_user_id, review_count } = rows[0];
  const dupe = await query("select 1 from messages where conversation_id = $1 and kind = 'review_request'", [convId]);
  if (dupe.rows.length) return;
  await query(
    `insert into messages (conversation_id, sender_user_id, body, kind)
     values ($1, $2, $3, 'review_request')`,
    [convId, cleaner_user_id, review_count > 0
      ? 'Your clean is complete. How did it go? Tap here to leave a review.'
      // A cleaner's first review is worth more than any later one: with none,
      // the next household has nothing to go on and tends to pick someone else.
      : 'Your clean is complete. How did it go? There are no reviews on this profile yet, so yours is '
        + 'extra important - it is what the next household will go on. Tap here to leave a review.']
  );
  await query('update conversations set last_message_at = now() where id = $1', [convId]);

  // And by email. The in-app prompt only reaches someone who opens the portal,
  // and most people will not - a review that never gets written is a cleaner
  // with no evidence they are any good. Fire-and-forget: a failed send must
  // never stop the prompt itself being posted.
  emailReviewRequest(enquiryId).catch((e) => console.error('[email] review request:', e));
}

async function emailReviewRequest(enquiryId) {
  const { rows } = await query(
    `select clu.email, clu.full_name as client_name,
            coalesce(cpf.business_name, cu.full_name) as cleaner_name,
            coalesce(cpf.review_count, 0)::int as review_count,
            to_char(e.scheduled_on, 'Dy DD Mon') as when
       from enquiries e
       join cleaner_profiles cpf on cpf.id = e.cleaner_id
       join users cu on cu.id = cpf.user_id
       join client_profiles clp on clp.id = e.client_id
       join users clu on clu.id = clp.user_id
      where e.id = $1`,
    [enquiryId]
  );
  const r = rows[0];
  if (!r?.email) return;
  await sendReviewRequestEmail({
    to: r.email, name: r.client_name, cleanerName: r.cleaner_name, when: r.when,
    country: r.country, newCleaner: r.review_count === 0,
  });
}

// --- Scheduled tasks -------------------------------------------------------
// Driven by .github/workflows/review-prompts.yml, never by a browser. Compared
// in constant time so the secret can't be recovered a character at a time.
function cronAuthorised(req) {
  const expected = Buffer.from(process.env.CRON_SECRET);
  const given = Buffer.from(req.get('x-cron-secret') || '');
  return given.length === expected.length && timingSafeEqual(given, expected);
}

// Posts the review prompt for every accepted clean whose date has arrived.
//
// `scheduled_on <= current_date` combined with the workflow's 07:00 UTC
// schedule lands the prompt on the evening of the clean itself, New Zealand
// time, while the customer still remembers how it went. Moving that cron
// earlier in the UTC day would fire it before the cleaner has been.
app.post('/api/tasks/post-review-prompts', async (req, res) => {
  if (!process.env.CRON_SECRET)
    return res.status(503).json({ error: 'CRON_SECRET is not set on this server.' });
  if (!cronAuthorised(req)) return res.status(403).json({ error: 'Forbidden.' });
  try {
    const { rows } = await query(
      `select e.id from enquiries e
         join conversations c on c.enquiry_id = e.id
        where e.status = 'accepted'
          and e.scheduled_on is not null
          and e.scheduled_on <= current_date
          and not exists (
            select 1 from messages m
             where m.conversation_id = c.id and m.kind = 'review_request')`
    );
    for (const { id } of rows) {
      await query("update enquiries set status = 'completed' where id = $1", [id]);
      await postReviewRequest(id);
    }
    console.log(`review prompts: posted ${rows.length}`);
    res.json({ prompted: rows.length });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not post review prompts.' });
  }
});

// Credits any referral whose referred cleaner has now held a paid plan for a
// month. Qualifying happens by the passage of time rather than by an event, so
// something has to come and look - a subscription that quietly ticks past a
// month raises nothing to hook onto.
app.post('/api/tasks/referral-credits', async (req, res) => {
  if (!process.env.CRON_SECRET)
    return res.status(503).json({ error: 'CRON_SECRET is not set on this server.' });
  if (!cronAuthorised(req)) return res.status(403).json({ error: 'Forbidden.' });
  try {
    const { cleaners, clients } = await sweepReferralCredits();
    console.log(`referral credits: awarded ${cleaners} cleaner, ${clients} customer`);
    res.json({
      credited: cleaners + clients,
      cleaners,
      clients,
      creditCents: REFERRAL_CREDIT_CENTS,
      clientCreditCents: CLIENT_REFERRAL_CREDIT_CENTS,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not sweep referral credits.' });
  }
});

// Chases cleaners who have an enquiry sitting unanswered.
//
// The gap this fills: the new-message notifier only ever fires when somebody
// SENDS something. A customer who writes once and then waits - which is what
// every first enquiry is - produces exactly one email, and if that one is
// missed the thread goes quiet forever with a real person on the other end of
// it. Nothing in the product ever looked at "nobody has replied" as a state.
//
// Escalating, then done. Days 1, 3 and 7 after the customer's last word, three
// sends, then silence: a reminder that never stops is one people filter, and
// filtering is worse than never having been reminded.
//
// What counts as answered is the cleaner's OWN words - a system note posted on
// their behalf is not a reply, and neither is opening the thread. Reading it
// and saying nothing is precisely the case worth chasing.
const CHASER_AFTER_DAYS = [1, 3, 7];

async function sweepEnquiryChasers({ send = false } = {}) {
  const { rows } = await query(
    `select c.id as conversation_id, c.chaser_count,
            mu.id as cleaner_user_id, mu.email as cleaner_email, mu.country,
            coalesce(nullif(cp.business_name, ''), mu.full_name) as cleaner_name,
            clu.full_name as client_name,
            st.name as service, s.name as suburb,
            last_in.body as message,
            extract(epoch from (now() - last_in.sent_at)) / 86400 as waiting_days
       from conversations c
       join cleaner_profiles cp on cp.id = c.cleaner_id
       join users mu on mu.id = cp.user_id
       join client_profiles lp on lp.id = c.client_id
       join users clu on clu.id = lp.user_id
       left join enquiries e on e.id = c.enquiry_id
       left join service_types st on st.id = e.service_type_id
       left join suburbs s on s.id = coalesce(e.suburb_id, lp.default_suburb_id)
       -- The customer's most recent message. No row means the customer has said
       -- nothing, so there is nothing to be waiting on.
       join lateral (
         select m.body, m.sent_at from messages m
          where m.conversation_id = c.id and m.sender_user_id = clu.id
            and coalesce(m.kind, 'text') = 'text'
          order by m.sent_at desc limit 1
       ) last_in on true
      where mu.status = 'active'
        and cp.listing_status = 'active'
        -- Still open. A declined or closed enquiry has been answered, by being
        -- declined, and a booked one plainly has.
        and coalesce(e.status, 'new') not in ('declined', 'closed', 'completed', 'accepted')
        -- The cleaner has never said anything of their own in this thread.
        and not exists (
          select 1 from messages m
           where m.conversation_id = c.id and m.sender_user_id = mu.id
             and coalesce(m.kind, 'text') = 'text')
        and c.chaser_count < $1`,
    [CHASER_AFTER_DAYS.length]
  );

  const due = rows.filter((r) => {
    const waited = Number(r.waiting_days) || 0;
    return waited >= CHASER_AFTER_DAYS[r.chaser_count];
  });

  const report = {
    unanswered: rows.length,
    due: due.length,
    sent: 0,
    failed: [],
    threads: due.map((r) => ({
      cleaner: r.cleaner_name,
      customer: r.client_name,
      waitingDays: Math.floor(Number(r.waiting_days) || 0),
      reminder: r.chaser_count + 1,
    })),
  };
  if (!send || !due.length) return { ...report, dryRun: !send };
  if (!emailEnabled()) {
    return { ...report, dryRun: false, error: 'RESEND_API_KEY is not set, so nothing would be delivered.' };
  }

  for (const r of due) {
    // Lock screen as well as inbox, per their alert settings. No names in the
    // push - see sendPush().
    const { needEmail, push } = await pushThenDecideEmail(r.cleaner_user_id, {
      title: 'Match Maid',
      body: r.suburb ? `A customer in ${r.suburb} is waiting on your reply` : 'A customer is waiting on your reply',
      url: `/maid?c=${encodeURIComponent(r.conversation_id)}`,
      tag: `conv-${r.conversation_id}`,
    }, { kind: 'enquiry_chaser', conversationId: r.conversation_id });
    let res = null;
    if (needEmail) {
      res = await sendUnansweredEnquiryEmail({
        to: r.cleaner_email,
        cleanerName: r.cleaner_name,
        clientName: r.client_name,
        service: r.service || '',
        suburb: r.suburb || '',
        message: r.message || '',
        waitingDays: Math.floor(Number(r.waiting_days) || 0),
        step: r.chaser_count,
        country: r.country,
      });
      await logNotification({
        userId: r.cleaner_user_id, channel: 'email', kind: 'enquiry_chaser', conversationId: r.conversation_id,
        status: res?.ok ? 'sent' : res?.skipped ? 'skipped' : 'failed',
        detail: res?.ok ? null : JSON.stringify(res),
      });
    }
    // Counted only once something has actually gone, so a failed send is
    // retried tomorrow rather than burning one of the three.
    if ((res && res.ok) || push.delivered > 0) {
      await query(
        'update conversations set chaser_count = chaser_count + 1, chaser_last_at = now() where id = $1',
        [r.conversation_id]
      );
      report.sent += 1;
    } else {
      report.failed.push({ cleaner: r.cleaner_name, res });
    }
  }
  return { ...report, dryRun: false };
}

// --- Lead rescue: don't let one slow cleaner kill the enquiry ------------------
// Customers message one cleaner at a time, so one who is busy, full or slow
// leaves the customer's intent sitting on a dead end. A few hours in (not days -
// by then they have booked someone off another site), the customer is shown
// three other cleaners who cover the same suburb: in their portal, on the
// conversation, and once by email.
//
// RESCUE_AFTER_HOURS is the one number to tune. The email waits for waking
// hours in the customer's own time zone; the portal panel shows whenever they
// look.
const RESCUE_AFTER_HOURS = 4;
const RESCUE_MAX_DAYS = 14;
const RESCUE_SHOW = 3;
const WAKING_HOURS = [8, 20]; // local time, [from, to)

function localHour(country, now = new Date()) {
  const tz = (COUNTRIES[country] || COUNTRIES[DEFAULT_COUNTRY]).timezone;
  return Number(new Intl.DateTimeFormat('en-NZ', { timeZone: tz, hour: 'numeric', hourCycle: 'h23' }).format(now));
}
const inWakingHours = (country) => {
  const h = localHour(country);
  return h >= WAKING_HOURS[0] && h < WAKING_HOURS[1];
};

// A cleaner's own page on the right country's site: browse opens their profile
// with the Contact button in reach.
function cleanerUrlFor(country, cleanerId) {
  const page = browseUrlFor({ country });
  return `${page}?cleaner=${encodeURIComponent(cleanerId)}`;
}

// Up to `limit` other cleaners for this customer's job: active, priced at or
// above the floor, covering the suburb and offering the clean type, not the
// cleaner they are waiting on, and nobody they have already messaged. Ordered by
// the same Recommended score search uses, minus anyone at capacity or busy.
async function alternativesFor({ clientId, cleanerId, suburbId, serviceTypeId, country, limit = RESCUE_SHOW }) {
  if (!suburbId) return [];
  const { rows } = await query(
    `select cp.id, ${PUBLIC_NAME('cp', 'u')} as name,
            cp.clean_rates, cp.hourly_rate_min, cp.avg_rating, cp.review_count,
            cp.id_verified, cp.police_verified, cp.insurance_verified,
            cp.profile_photo_url is not null and cp.profile_photo_url <> '' as has_photo,
            cp.bio, cp.created_at as listed_at,
            (cp.featured_until is not null and cp.featured_until > now()) as is_featured,
            (select count(*) from enquiries e2 where e2.cleaner_id = cp.id and e2.status = 'accepted'
               and (e2.scheduled_on is null or e2.scheduled_on >= current_date))::int as active_load
       from cleaner_profiles cp
       join users u on u.id = cp.user_id
       join cleaner_service_areas csa on csa.cleaner_id = cp.id and csa.suburb_id = $1
      where cp.listing_status = 'active' and u.status = 'active'
        and ${notAdminListing('cp')} and ${atOrAboveFloor('cp.hourly_rate_min', 'u')}
        and cp.id <> $2
        and ($3::int is null or exists (select 1 from cleaner_services cs
                                         where cs.cleaner_id = cp.id and cs.service_type_id = $3))
        and not exists (select 1 from conversations c2 where c2.client_id = $4 and c2.cleaner_id = cp.id)`,
    [suburbId, cleanerId, serviceTypeId || null, clientId]
  );
  if (!rows.length) return [];
  const [sig, globalMean, svc] = await Promise.all([
    rankingSignals(rows.map((r) => r.id)),
    platformMeanRating(),
    serviceTypeId ? query('select slug from service_types where id = $1', [serviceTypeId]) : null,
  ]);
  const slug = svc?.rows[0]?.slug;
  const rateKey = slug === 'end-of-tenancy' ? 'deep' : slug;
  const now = new Date();
  return rows
    .map((r) => {
      const s = sig.get(r.id) || {};
      const exact = Number(r.clean_rates?.[rateKey]);
      const rate = Number.isFinite(exact) && exact > 0 ? exact : r.hourly_rate_min != null ? Number(r.hourly_rate_min) : null;
      const scored = scoreCleaner({
        serviceFit: 1, availabilityFit: 0.6, budgetFit: null, rate: null, distanceKm: null,
        avgRating: Number(r.avg_rating) || 0, reviewCount: r.review_count, completedCleans: s.completed || 0,
        enquiries: s.enquiries || 0, replied: s.replied || 0, medianReplyHours: s.medianReplyHours,
        hasPhoto: r.has_photo, bio: r.bio,
        badges: { id: r.id_verified, police: r.police_verified, insurance: r.insurance_verified },
        lastActiveAt: s.lastActiveAt, listedAt: r.listed_at, featured: r.is_featured, unactioned: s.unactioned || 0,
      }, { globalMean, areaMedian: null, now });
      return {
        id: r.id, name: r.name, rate: rate != null ? Math.round(rate) : null,
        rating: Number(r.avg_rating) || 0, reviews: r.review_count,
        responseHours: (s.replied || 0) >= 2 && s.medianReplyHours != null ? s.medianReplyHours : null,
        // A cleaner who is full or sitting on a pile of enquiries is the
        // problem we are routing around, not the answer to it.
        skip: Number(r.active_load) >= CAPACITY_LIMIT || scored.busy
          || ((s.enquiries || 0) >= 3 && s.replied / s.enquiries < 0.5),
        score: scored.score,
      };
    })
    .filter((a) => !a.skip)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map(({ skip, score, ...a }) => a);
}

// "Usually replies within an hour" - same wording as the search cards.
function replyLabelFor(h) {
  if (h == null) return null;
  if (h <= 1) return 'Usually replies within an hour';
  if (h <= 4) return 'Usually replies within a few hours';
  if (h <= 24) return 'Usually replies within a day';
  return null;
}

// The customer's side of the cleaner's silence (or their "no"). One email per
// thread, RESCUE_AFTER_HOURS after the customer's last message with nothing
// back - or straight away once the cleaner declines - naming the alternatives.
//
// Not gated on the cleaner's listing being active, unlike the chaser: a cleaner
// who has paused since is even less likely to answer, which is more reason to
// tell the customer, not less.
//
// Skipped if they have already messaged someone else since - they've moved on
// without us. And capped at a fortnight, so the first run doesn't dig up threads
// that went quiet long ago and tell people something they settled weeks back.
async function sweepCustomerRedirects({ send = false } = {}) {
  const { rows } = await query(
    `select c.id as conversation_id, c.client_id, c.cleaner_id,
            clu.id as user_id, clu.email, clu.full_name, clu.country,
            coalesce(nullif(cp.business_name, ''), mu.full_name) as cleaner_name,
            st.slug as service, e.service_type_id, s.id as suburb_id, s.name as suburb,
            coalesce(e.status, 'new') = 'declined' as declined,
            extract(epoch from (now() - last_in.sent_at)) / 3600 as waiting_hours
       from conversations c
       join cleaner_profiles cp on cp.id = c.cleaner_id
       join users mu on mu.id = cp.user_id
       join client_profiles lp on lp.id = c.client_id
       join users clu on clu.id = lp.user_id
       left join enquiries e on e.id = c.enquiry_id
       left join service_types st on st.id = e.service_type_id
       left join suburbs s on s.id = coalesce(e.suburb_id, lp.default_suburb_id)
       join lateral (
         select m.sent_at from messages m
          where m.conversation_id = c.id and m.sender_user_id = clu.id
            and coalesce(m.kind, 'text') = 'text'
          order by m.sent_at desc limit 1
       ) last_in on true
      where clu.status = 'active' and clu.removed_at is null and not clu.nudge_opt_out
        and c.customer_redirected_at is null
        and last_in.sent_at > now() - make_interval(days => $2)
        and (
          -- They said no: no reason to make the customer wait out the clock.
          -- Recent declines only, so the first run doesn't send "can't take
          -- it" about a no the customer saw in their portal a week ago.
          (coalesce(e.status, 'new') = 'declined' and e.responded_at > now() - interval '2 days')
          or (
            coalesce(e.status, 'new') not in ('closed', 'completed', 'accepted')
            and last_in.sent_at < now() - make_interval(hours => $1)
            -- Same test as the chaser: the cleaner has said nothing of their own.
            and not exists (
              select 1 from messages m
               where m.conversation_id = c.id and m.sender_user_id = mu.id
                 and coalesce(m.kind, 'text') = 'text')
          )
        )
        -- Already talking to another cleaner since? Then they don't need telling.
        and not exists (
          select 1 from messages m
            join conversations c2 on c2.id = m.conversation_id
           where c2.client_id = c.client_id and c2.id <> c.id
             and m.sender_user_id = clu.id and m.sent_at > last_in.sent_at)`,
    [RESCUE_AFTER_HOURS, RESCUE_MAX_DAYS]
  );

  // Waking hours only: "haven't heard back?" at 3am reads as a nag, and the
  // next hourly run picks it up in the morning.
  const awake = rows.filter((r) => inWakingHours(r.country));
  const report = {
    due: awake.length,
    waitingForMorning: rows.length - awake.length,
    sent: 0,
    failed: [],
    threads: awake.map((r) => ({
      customer: r.full_name,
      cleaner: r.cleaner_name,
      declined: r.declined,
      waitingHours: Math.floor(Number(r.waiting_hours) || 0),
    })),
  };
  if (!send || !awake.length) return { ...report, dryRun: !send };
  if (!emailEnabled()) {
    return { ...report, dryRun: false, error: 'RESEND_API_KEY is not set, so nothing would be delivered.' };
  }

  for (const r of awake) {
    const alts = await alternativesFor({
      clientId: r.client_id, cleanerId: r.cleaner_id, suburbId: r.suburb_id,
      serviceTypeId: r.service_type_id, country: r.country,
    });
    const res = await sendTryAnotherCleanerEmail({
      to: r.email,
      name: r.full_name,
      cleanerName: r.cleaner_name,
      waitingHours: Number(r.waiting_hours) || 0,
      declined: r.declined,
      suburb: r.suburb,
      alternatives: alts.map((a) => ({
        ...a, replyLabel: replyLabelFor(a.responseHours), url: cleanerUrlFor(r.country, a.id),
      })),
      browseUrl: browseUrlFor(r),
      unsubUrl: unsubUrlFor(r.user_id),
      country: r.country,
    });
    // The portal shows the same three on the conversation (see
    // /api/conversation-alternatives); the alert just brings them back to it.
    if ((await notifyChannel(r.user_id)) !== 'email') {
      await sendPush(r.user_id, {
        title: 'Match Maid',
        body: r.declined ? 'Your cleaner can’t take this one - see others near you' : 'Haven’t heard back? See other cleaners near you',
        url: `/customer?c=${r.conversation_id}`,
        tag: `rescue-${r.conversation_id}`,
      }, { kind: 'lead_rescue', conversationId: r.conversation_id });
    }
    // Marked only once it has gone, so a failed send is retried next run.
    if (res && res.ok) {
      await query('update conversations set customer_redirected_at = now() where id = $1', [r.conversation_id]);
      report.sent += 1;
    } else {
      report.failed.push({ customer: r.full_name, res });
    }
  }
  return { ...report, dryRun: false };
}

// The portal's version of the rescue: shown on the conversation itself while the
// customer is looking at it, so they don't have to wait for the email. Same
// rules - RESCUE_AFTER_HOURS of silence, or a decline - and the same cleaners.
app.get('/api/conversation-alternatives', async (req, res) => {
  try {
    const { userId, conversationId } = req.query;
    if (!UUID_RE.test(String(conversationId || '')) || !UUID_RE.test(String(userId || '')))
      return res.status(400).json({ error: 'userId and conversationId are required.' });
    const convo = await clientOnConversation(conversationId, userId);
    if (!convo) return res.status(404).json({ error: 'Conversation not found.' });
    const { rows: [t] } = await query(
      `select e.status, e.suburb_id, e.service_type_id, s.name as suburb, u.country,
              coalesce(nullif(cp.business_name, ''), split_part(trim(mu.full_name), ' ', 1)) as cleaner_name,
              extract(epoch from (now() - (select max(m.sent_at) from messages m
                 where m.conversation_id = c.id and m.sender_user_id = u.id
                   and coalesce(m.kind, 'text') = 'text'))) / 3600 as waiting_hours,
              exists (select 1 from messages m where m.conversation_id = c.id
                       and m.sender_user_id = cp.user_id and coalesce(m.kind, 'text') = 'text') as cleaner_replied
         from conversations c
         join cleaner_profiles cp on cp.id = c.cleaner_id
         join users mu on mu.id = cp.user_id
         join client_profiles lp on lp.id = c.client_id
         join users u on u.id = lp.user_id
         left join enquiries e on e.id = c.enquiry_id
         left join suburbs s on s.id = coalesce(e.suburb_id, lp.default_suburb_id)
        where c.id = $1`,
      [conversationId]
    );
    const declined = t?.status === 'declined';
    const stalled = t && !t.cleaner_replied && !['accepted', 'closed'].includes(t.status)
      && Number(t.waiting_hours) >= RESCUE_AFTER_HOURS && Number(t.waiting_hours) < RESCUE_MAX_DAYS * 24;
    if (!t || !(declined || stalled)) return res.json({ show: false });
    const alts = await alternativesFor({
      clientId: convo.client_id, cleanerId: convo.cleaner_id, suburbId: t.suburb_id,
      serviceTypeId: t.service_type_id, country: t.country,
    });
    res.json({
      show: true, declined, suburb: t.suburb, cleanerName: t.cleaner_name,
      waitingHours: Math.floor(Number(t.waiting_hours) || 0),
      alternatives: alts.map((a) => ({ ...a, replyLabel: replyLabelFor(a.responseHours) })),
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not load other cleaners.' });
  }
});

// --- Booking nudges: talking, but nothing booked --------------------------------
// The cleaner has replied, a day has passed, and no date is agreed. Each side
// gets one nudge per conversation pointing at the booking bar: the customer
// "Ready to lock in a time?", the cleaner "Propose a time". If a date is already
// proposed, the side it is waiting on is asked to confirm it instead, and the
// side that proposed it is left alone - they have done their part.
//
// Skipped for anyone with unread messages in the thread: the unread reminder
// covers that, and two emails about one conversation is one too many.
const BOOKING_NUDGE_AFTER_HOURS = 24;
const BOOKING_NUDGE_MAX_DAYS = 14;

let bookingNudgeSchema = null;
function ensureBookingNudgeSchema() {
  bookingNudgeSchema ??= (async () => {
    await query('alter table conversations add column if not exists booking_nudged_client_at timestamptz');
    await query('alter table conversations add column if not exists booking_nudged_cleaner_at timestamptz');
  })().catch((err) => { bookingNudgeSchema = null; throw err; });
  return bookingNudgeSchema;
}

async function sweepBookingNudges({ send = false } = {}) {
  await ensureBookingNudgeSchema();
  const { rows } = await query(
    `with t as (
       select c.id as conversation_id, e.id as enquiry_id,
              to_char(e.proposed_date, 'Dy DD Mon') as proposed_label, e.proposed_by,
              cp.user_id as cleaner_user_id, lp.user_id as client_user_id,
              c.booking_nudged_client_at, c.booking_nudged_cleaner_at,
              (select min(m.sent_at) from messages m where m.conversation_id = c.id
                 and m.sender_user_id = cp.user_id and coalesce(m.kind, 'text') = 'text') as first_reply
         from conversations c
         join enquiries e on e.id = c.enquiry_id
         join cleaner_profiles cp on cp.id = c.cleaner_id
         join client_profiles lp on lp.id = c.client_id
        where e.status in ('new', 'responded') and e.scheduled_on is null
     ),
     sides as (
       select t.*, 'client' as side, t.client_user_id as user_id, t.cleaner_user_id as other_user_id,
              t.booking_nudged_client_at as nudged_at
         from t
       union all
       select t.*, 'cleaner', t.cleaner_user_id, t.client_user_id, t.booking_nudged_cleaner_at
         from t
     )
     select s.conversation_id, s.side, s.proposed_label,
            s.proposed_label is not null and s.proposed_by = s.other_user_id as proposed_by_them,
            s.proposed_label is not null and s.proposed_by = s.user_id as proposed_by_me,
            u.id as user_id, u.email, u.full_name, u.country,
            case when s.side = 'client'
                 then (select coalesce(nullif(cp2.business_name, ''), split_part(trim(o.full_name), ' ', 1))
                         from cleaner_profiles cp2 where cp2.user_id = o.id)
                 else split_part(trim(o.full_name), ' ', 1) end as other_name
       from sides s
       join users u on u.id = s.user_id
       join users o on o.id = s.other_user_id
      where s.first_reply is not null
        and s.first_reply < now() - make_interval(hours => $1)
        and s.first_reply > now() - make_interval(days => $2)
        and s.nudged_at is null
        and u.status = 'active' and u.removed_at is null and not u.nudge_opt_out
        and not exists (select 1 from messages m where m.conversation_id = s.conversation_id
                         and m.sender_user_id <> s.user_id and m.read_at is null)`,
    [BOOKING_NUDGE_AFTER_HOURS, BOOKING_NUDGE_MAX_DAYS]
  );
  // The side that proposed a date has done its part; waking hours only.
  const due = rows.filter((r) => !r.proposed_by_me && inWakingHours(r.country));
  const report = {
    due: due.length, sent: 0, failed: [],
    threads: due.map((r) => ({ to: r.side, name: r.full_name, proposed: r.proposed_label || null })),
  };
  if (!send || !due.length) return { ...report, dryRun: !send };
  if (!emailEnabled()) return { ...report, dryRun: false, error: 'RESEND_API_KEY is not set, so nothing would be delivered.' };

  for (const r of due) {
    const toCleaner = r.side === 'cleaner';
    const portal = `${toCleaner ? '/maid' : '/customer'}?c=${r.conversation_id}`;
    const res = await sendBookingNudgeEmail({
      to: r.email, name: r.full_name, otherName: r.other_name, toCleaner,
      proposedLabel: r.proposed_label, proposedByThem: r.proposed_by_them,
      portal, unsubUrl: unsubUrlFor(r.user_id), country: r.country,
    });
    await logNotification({
      userId: r.user_id, channel: 'email', kind: 'booking_nudge', conversationId: r.conversation_id,
      status: res?.ok ? 'sent' : 'failed', detail: res?.ok ? null : JSON.stringify(res),
    });
    if ((await notifyChannel(r.user_id)) !== 'email') {
      await sendPush(r.user_id, {
        title: 'Match Maid',
        body: r.proposed_by_them ? 'A date has been suggested - tap to confirm' : 'Ready to lock in a time? Tap to propose a date',
        url: portal,
        tag: `booking-${r.conversation_id}`,
      }, { kind: 'booking_nudge', conversationId: r.conversation_id });
    }
    if (res && res.ok) {
      const col = toCleaner ? 'booking_nudged_cleaner_at' : 'booking_nudged_client_at';
      await query(`update conversations set ${col} = now() where id = $1`, [r.conversation_id]);
      report.sent += 1;
    } else {
      report.failed.push({ to: r.side, name: r.full_name, res });
    }
  }
  return { ...report, dryRun: false };
}

// The time-sensitive sweeps, run hourly through the day (lead-rescue.yml): the
// rescue has to land within hours to be worth anything, which a once-a-morning
// run can't do. Dry run unless ?send=1.
app.post('/api/tasks/lead-rescue', async (req, res) => {
  if (!process.env.CRON_SECRET)
    return res.status(503).json({ error: 'CRON_SECRET is not set on this server.' });
  if (!cronAuthorised(req)) return res.status(403).json({ error: 'Forbidden.' });
  const send = String(req.query.send ?? req.body?.send ?? '') === '1';
  const out = {};
  // Separate tries: one failing must not hide the other's report.
  try {
    out.rescues = await sweepCustomerRedirects({ send });
    console.log(`lead rescue: ${out.rescues.due} due, ${out.rescues.sent} sent${out.rescues.dryRun ? ' (dry run)' : ''}`);
  } catch (err) { console.error('[lead rescue]', err); out.rescues = { error: 'Could not run lead rescue.' }; }
  try {
    out.bookingNudges = await sweepBookingNudges({ send });
    console.log(`booking nudges: ${out.bookingNudges.due} due, ${out.bookingNudges.sent} sent${out.bookingNudges.dryRun ? ' (dry run)' : ''}`);
  } catch (err) { console.error('[booking nudges]', err); out.bookingNudges = { error: 'Could not run booking nudges.' }; }
  res.json({ dryRun: !send, ...out });
});

// Reminds anyone - cleaner or customer - who has left messages unread for over
// a day. The new-message alert fires once, at send time; if that one is missed,
// the thread sits there with a real person waiting and nothing ever says so.
//
// Once per unread batch: the stamp is compared with the oldest unread message,
// so a reminder goes out, and the next one only after they have read the thread
// and something new has then sat unread for a day. Never a daily nag.
//
// Leaves out the cleaner who has never replied in a thread at all: that is the
// enquiry chaser's job above (days 1, 3 and 7, worded for a first enquiry), and
// two reminders about one enquiry on the same morning would be one too many.
//
// Capped at a fortnight so the first run doesn't dig up long-dead threads.
const UNREAD_REMIND_AFTER_HOURS = 24;
const UNREAD_REMIND_MAX_DAYS = 14;

// Created on first use rather than by a migrate script; see push.mjs for why.
let unreadReminderSchema = null;
function ensureUnreadReminderSchema() {
  unreadReminderSchema ??= (async () => {
    await query('alter table conversations add column if not exists unread_reminded_cleaner_at timestamptz');
    await query('alter table conversations add column if not exists unread_reminded_client_at timestamptz');
  })().catch((err) => { unreadReminderSchema = null; throw err; });
  return unreadReminderSchema;
}

async function sweepUnreadReminders({ send = false } = {}) {
  await ensureUnreadReminderSchema();
  const { rows } = await query(
    `with sides as (
       select c.id as conversation_id, 'cleaner' as side,
              mu.id as user_id, mu.email, mu.country, mu.status, mu.removed_at,
              mu.full_name as to_name, clu.full_name as from_name,
              c.unread_reminded_cleaner_at as reminded_at,
              exists (select 1 from messages m
                       where m.conversation_id = c.id and m.sender_user_id = mu.id
                         and coalesce(m.kind, 'text') = 'text') as has_replied
         from conversations c
         join cleaner_profiles cp on cp.id = c.cleaner_id
         join users mu on mu.id = cp.user_id
         join client_profiles lp on lp.id = c.client_id
         join users clu on clu.id = lp.user_id
       union all
       select c.id, 'client',
              clu.id, clu.email, clu.country, clu.status, clu.removed_at,
              clu.full_name, coalesce(nullif(cp.business_name, ''), mu.full_name),
              c.unread_reminded_client_at,
              true
         from conversations c
         join cleaner_profiles cp on cp.id = c.cleaner_id
         join users mu on mu.id = cp.user_id
         join client_profiles lp on lp.id = c.client_id
         join users clu on clu.id = lp.user_id
     )
     select s.*, u.unread, u.oldest, u.last_body,
            extract(epoch from (now() - u.oldest)) / 86400 as waiting_days
       from sides s
       join lateral (
         select count(*)::int as unread, min(m.sent_at) as oldest,
                (array_agg(m.body order by m.sent_at desc)
                   filter (where coalesce(m.kind, 'text') = 'text'))[1] as last_body
           from messages m
          where m.conversation_id = s.conversation_id
            and m.sender_user_id <> s.user_id
            and m.read_at is null and ${NOTIFIABLE_KINDS}
       ) u on u.unread > 0
      where s.status = 'active' and s.removed_at is null
        and s.has_replied
        and u.oldest < now() - make_interval(hours => $1)
        and u.oldest > now() - make_interval(days => $2)
        and (s.reminded_at is null or s.reminded_at < u.oldest)`,
    [UNREAD_REMIND_AFTER_HOURS, UNREAD_REMIND_MAX_DAYS]
  );

  const report = {
    due: rows.length,
    sent: 0,
    failed: [],
    threads: rows.map((r) => ({
      to: r.side,
      name: r.to_name,
      from: r.from_name,
      unread: r.unread,
      waitingDays: Math.floor(Number(r.waiting_days) || 0),
    })),
  };
  if (!send || !rows.length) return { ...report, dryRun: !send };

  for (const r of rows) {
    const toCleaner = r.side === 'cleaner';
    const portal = toCleaner ? '/maid' : '/customer';
    const c = encodeURIComponent(r.conversation_id);
    // No names or message text on the lock screen - see sendPush().
    const { needEmail, push } = await pushThenDecideEmail(r.user_id, {
      title: 'Match Maid',
      body: r.unread === 1
        ? 'You have an unread message waiting, tap to read it'
        : `You have ${r.unread} unread messages waiting, tap to read them`,
      url: `${portal}?c=${c}`,
      tag: `conv-${r.conversation_id}`,
    }, { kind: 'unread_reminder', conversationId: r.conversation_id });

    let res = null;
    if (needEmail && r.email) {
      res = await sendUnreadReminderEmail({
        to: r.email,
        toName: r.to_name,
        fromName: r.from_name,
        unread: r.unread,
        waitingDays: Math.floor(Number(r.waiting_days) || 0),
        body: r.last_body || '',
        portal: `${portal}?c=${c}`,
        country: r.country,
      });
      await logNotification({
        userId: r.user_id, channel: 'email', kind: 'unread_reminder', conversationId: r.conversation_id,
        status: res?.ok ? 'sent' : res?.skipped ? 'skipped' : 'failed',
        detail: res?.ok ? null : JSON.stringify(res),
      });
    }
    // Stamped only once something has actually gone, so a failed send is
    // retried tomorrow.
    if ((res && res.ok) || push.delivered > 0) {
      const col = toCleaner ? 'unread_reminded_cleaner_at' : 'unread_reminded_client_at';
      await query(`update conversations set ${col} = now() where id = $1`, [r.conversation_id]);
      report.sent += 1;
    } else {
      report.failed.push({ to: r.side, name: r.to_name, res, push });
    }
  }
  return { ...report, dryRun: false };
}

// Dry-run unless send=1, like every other task here: the safe call is the one
// that tells you what would happen.
app.post('/api/tasks/enquiry-chasers', async (req, res) => {
  if (!process.env.CRON_SECRET)
    return res.status(503).json({ error: 'CRON_SECRET is not set on this server.' });
  if (!cronAuthorised(req)) return res.status(403).json({ error: 'Forbidden.' });
  try {
    const send = String(req.query.send ?? req.body?.send ?? '') === '1';
    const report = await sweepEnquiryChasers({ send });
    console.log(`enquiry chasers: ${report.unanswered} unanswered, ${report.due} due, ${report.sent} sent${report.dryRun ? ' (dry run)' : ''}`);
    // The customer redirect ("haven't heard back?") moved to the hourly
    // /api/tasks/lead-rescue: hours matter there, and a 7am run is outside the
    // waking-hours window it sends in anyway.
    const customers = { movedTo: '/api/tasks/lead-rescue' };
    // Its own try: a failure here must not hide the report above.
    let unread;
    try {
      unread = await sweepUnreadReminders({ send });
      console.log(`unread reminders: ${unread.due} due, ${unread.sent} sent${unread.dryRun ? ' (dry run)' : ''}`);
    } catch (err) {
      console.error('[unread reminders]', err);
      unread = { error: 'Could not sweep unread messages.' };
    }
    res.json({ ...report, customers, unread });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not sweep the unanswered enquiries.' });
  }
});

// Tells any cleaner listed below their country's floor that their listing has
// come off the directory, and what to do about it.
//
// An endpoint as well as a script because Render's free tier has no shell, so a
// script alone could be written and never actually run. Same guard as the other
// tasks, and the same dry-run-by-default rule as the nudges below: nothing is
// sent unless the caller passes send=1, so the safe call is the informative one.
// Rate insights (server/rate-insights.mjs): tells a cleaner priced above what
// the most-enquired cleaners in their area charge, with how many people are
// looking there. Dry run unless ?send=1. Safe to schedule: each cleaner hears
// it at most once per RATE_INSIGHTS.everyDays, and opting out of nudges
// excludes them.
app.post('/api/tasks/rate-insights', async (req, res) => {
  if (!process.env.CRON_SECRET)
    return res.status(503).json({ error: 'CRON_SECRET is not set on this server.' });
  if (!cronAuthorised(req)) return res.status(403).json({ error: 'Forbidden.' });
  try {
    const send = String(req.query.send ?? req.body?.send ?? '') === '1';
    const report = await sendRateInsights({ send, notAdminSql: notAdminListing('cp'), unsubUrlFor });
    console.log(`rate insights: ${report.due} due, ${report.sent} sent${report.dryRun ? ' (dry run)' : ''}`);
    res.json(report);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not run rate insights.' });
  }
});

// Low response rate notices (server/response-notices.mjs): a cleaner whose
// response rate on search cards is under 50% is told, at most every 14 days.
// Dry run unless ?send=1. Runs daily from enquiry-chasers.yml.
app.post('/api/tasks/response-rate-notices', async (req, res) => {
  if (!process.env.CRON_SECRET)
    return res.status(503).json({ error: 'CRON_SECRET is not set on this server.' });
  if (!cronAuthorised(req)) return res.status(403).json({ error: 'Forbidden.' });
  try {
    const send = String(req.query.send ?? req.body?.send ?? '') === '1';
    const report = await sendLowResponseNotices({ send, rankingSignals, notAdminSql: notAdminListing('cp') });
    console.log(`response-rate notices: ${report.due} due, ${report.sent} sent${report.dryRun ? ' (dry run)' : ''}`);
    res.json(report);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not run response-rate notices.' });
  }
});

app.post('/api/tasks/underpriced-notices', async (req, res) => {
  if (!process.env.CRON_SECRET)
    return res.status(503).json({ error: 'CRON_SECRET is not set on this server.' });
  if (!cronAuthorised(req)) return res.status(403).json({ error: 'Forbidden.' });
  try {
    const send = String(req.query.send ?? req.body?.send ?? '') === '1';
    const report = await notifyUnderpriced({ send });
    console.log(`underpriced notices: ${report.found} under floor, ${report.pending} pending, ${report.sent} sent${report.dryRun ? ' (dry run)' : ''}`);
    res.json(report);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not send the underpriced notices.' });
  }
});

// --- Nudges: finish your profile, and the pre-launch update -----------------
//
// DRY RUN BY DEFAULT. Nothing is sent unless the caller passes send=1, and
// nothing is recorded unless it actually sent. Emailing real people is not
// undoable, so the default had to be the harmless one - a plain call returns
// exactly who WOULD be mailed and why, which is also what makes it reviewable
// before it ever goes near an inbox.
//
// Each (user, kind) can only ever be sent once - the unique index on nudges
// enforces it even if this endpoint is called twice concurrently.
//
// A grace period keeps this from landing on someone mid-signup: NUDGE_MIN_AGE
// after they created the account, so anyone still working through the wizard is
// left alone.
const NUDGE_MIN_AGE_HOURS = 48;

// Quiet period after ANY nudge or campaign mail. The per-kind unique index stops
// the same message twice; this stops two *different* messages landing on the
// same person back to back - which is what a broadcast run does to whoever was
// nudged that morning. Two emails in one day from a service you signed up to and
// haven't used yet is how you get marked as spam.
//
// It is a cooldown, not an exclusion: they become eligible again once the window
// passes, so a one-off broadcast will simply skip them unless it is re-run later.
// Suppressed people are counted in the report rather than silently dropped.
const NUDGE_COOLDOWN_DAYS = 14;
const RECENTLY_MAILED = `exists (
  select 1 from nudges n2
   where n2.user_id = u.id
     and n2.sent_at > now() - interval '${NUDGE_COOLDOWN_DAYS} days')`;

// Unsubscribe links are signed rather than stored: an HMAC of the user id under
// CRON_SECRET. No column to keep in sync, and a link can't be guessed or
// enumerated from a user id.
function unsubToken(userId) {
  return createHmac('sha256', process.env.CRON_SECRET || '').update(String(userId)).digest('hex').slice(0, 32);
}
function unsubUrlFor(userId) {
  const base = process.env.APP_URL || 'https://matchmaid.co.nz';
  return `${base}/api/unsubscribe?u=${encodeURIComponent(userId)}&t=${unsubToken(userId)}`;
}

app.get('/api/unsubscribe', async (req, res) => {
  const { u, t } = req.query;
  const page = (msg) =>
    res.type('html').send(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
      <title>Match Maid</title>
      <div style="font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;max-width:520px;margin:12vh auto;padding:0 24px;color:#123b4a">
        <div style="font-size:20px;font-weight:700;margin-bottom:20px">Match&nbsp;Maid</div>
        <p style="font-size:16px;line-height:1.6">${msg}</p>
        <p style="font-size:14px"><a href="/" style="color:#0e9384">Back to matchmaid.co.nz</a></p>
      </div>`);
  if (!process.env.CRON_SECRET) return res.status(503).type('html').send('Unsubscribe is not configured.');
  if (!u || !t) return page('That unsubscribe link is incomplete.');
  const expected = Buffer.from(unsubToken(u));
  const given = Buffer.from(String(t));
  if (given.length !== expected.length || !timingSafeEqual(given, expected))
    return page('That unsubscribe link is not valid. If you keep getting mail you did not ask for, reply to any of it and we will sort it out.');
  try {
    await query('update users set nudge_opt_out = true where id = $1', [u]);
    return page("You're unsubscribed from Match Maid updates and reminders. You'll still get essential account email - things like a confirmation code, or an enquiry someone has sent you.");
  } catch {
    return res.status(500).type('html').send('Could not process that just now.');
  }
});

// Who is eligible for each nudge. Every segment excludes anyone already sent
// that kind, anyone opted out, removed accounts, and anyone too new.
const NUDGE_SEGMENTS = {
  cleaner_no_rate: `
    select u.id, u.email, u.full_name, u.role, u.country from users u
      join cleaner_profiles cp on cp.user_id = u.id
     where u.role = 'cleaner' and u.email_verified and cp.hourly_rate_min is null`,
  // No service areas at all. Unlike the two below it, this does NOT require an
  // active listing: a cleaner with no areas cannot be returned by any search
  // anywhere, so the gap is worth naming whether or not they ever went live -
  // and in practice everyone here is a draft account that stopped partway.
  cleaner_no_areas: `
    select u.id, u.email, u.full_name, u.role, u.country from users u
      join cleaner_profiles cp on cp.user_id = u.id
     where u.role = 'cleaner' and u.email_verified
       and not exists (select 1 from cleaner_service_areas csa where csa.cleaner_id = cp.id)`,
  // Ordered before the ID nudge on purpose: an unmatched listing is a worse
  // problem than an unbadged one, and the 14-day cooldown means whichever fires
  // first is the only one they hear for a fortnight.
  cleaner_no_availability: `
    select u.id, u.email, u.full_name, u.role, u.country from users u
      join cleaner_profiles cp on cp.user_id = u.id
     where u.role = 'cleaner' and u.email_verified
       and cp.listing_status = 'active'
       and not exists (select 1 from availability_rules ar where ar.cleaner_id = cp.id)`,
  cleaner_no_id: `
    select u.id, u.email, u.full_name, u.role, u.country from users u
      join cleaner_profiles cp on cp.user_id = u.id
     where u.role = 'cleaner' and u.email_verified
       and cp.listing_status = 'active' and not cp.id_verified`,
  customer_no_suburb: `
    select u.id, u.email, u.full_name, u.role, u.country from users u
      join client_profiles lp on lp.user_id = u.id
     where u.role = 'client' and u.email_verified and lp.default_suburb_id is null`,
  // Signed up a week ago and never said a word to anyone - no enquiry, no
  // message. A welcome with one link to cleaners near them, which is the step
  // they stopped short of. Ordered after the suburb nudge so someone missing
  // both hears "where are you" first and this a fortnight later.
  //
  // Capped at four weeks old: a "welcome" landing months after signup reads as
  // a mistake, and a weekly run only needs a three-week window to catch everyone
  // the suburb nudge's cooldown has held back.
  customer_no_contact: `
    select u.id, u.email, u.full_name, u.role, u.country, s.name as suburb from users u
      join client_profiles lp on lp.user_id = u.id
      left join suburbs s on s.id = lp.default_suburb_id
     where u.role = 'client' and u.email_verified
       and u.created_at < now() - interval '7 days'
       and u.created_at > now() - interval '28 days'
       and not exists (select 1 from enquiries e where e.client_id = lp.id)
       and not exists (select 1 from messages m where m.sender_user_id = u.id)`,
};

// Where a "find a cleaner" link in an email points: their own country's browse
// page, preset to their suburb (and clean type) when we know them - with both,
// the search runs on arrival. browse.js validates each against its own lists,
// so a value it doesn't carry falls back to the default rather than breaking.
function browseUrlFor(p) {
  const page = p.country === 'AU' ? (AU_ORIGIN ? `${AU_ORIGIN}/browse` : `${NZ_ORIGIN}${AU_BASE}/browse`)
                                  : `${NZ_ORIGIN}/browse`;
  const qs = new URLSearchParams();
  if (p.service) qs.set('service', p.service);
  if (p.suburb) qs.set('suburb', p.suburb);
  return qs.size ? `${page}?${qs}` : page;
}

// Returns { ready, cooling } - cooling are people who match the segment but were
// mailed too recently, kept visible so the report never reads as "nobody left"
// when it means "not yet".
async function nudgeCandidates(kind) {
  const base = NUDGE_SEGMENTS[kind];
  if (!base) return { ready: [], cooling: [] };
  const { rows } = await query(
    `${base.replace('select u.id, u.email, u.full_name, u.role, u.country',
                    `select u.id, u.email, u.full_name, u.role, u.country, ${RECENTLY_MAILED} as cooling`)}
       and u.removed_at is null and u.status = 'active' and not u.nudge_opt_out
       and u.created_at < now() - interval '${NUDGE_MIN_AGE_HOURS} hours'
       and not exists (select 1 from nudges n where n.user_id = u.id and n.kind = $1)
     order by u.created_at`,
    [kind]
  );
  return { ready: rows.filter((r) => !r.cooling), cooling: rows.filter((r) => r.cooling) };
}

app.post('/api/tasks/nudges', async (req, res) => {
  if (!process.env.CRON_SECRET)
    return res.status(503).json({ error: 'CRON_SECRET is not set on this server.' });
  if (!cronAuthorised(req)) return res.status(403).json({ error: 'Forbidden.' });

  const send = String(req.query.send || '') === '1';
  // With no RESEND_API_KEY every send is a logged no-op that still looks like a
  // success. Claiming the nudge rows against that would mark all these people
  // as "already nudged" for good, and they could never be nudged again - a
  // silent, unrecoverable burn. Refuse instead.
  if (send && !emailEnabled())
    return res.status(503).json({ error: 'Email is not configured (RESEND_API_KEY unset) - refusing to send, since it would mark everyone as nudged without sending anything. Dry run works without it.' });
  const only = String(req.query.kind || '').trim();
  const kinds = only ? [only].filter((k) => NUDGE_SEGMENTS[k]) : Object.keys(NUDGE_SEGMENTS);
  if (only && !kinds.length) return res.status(400).json({ error: `Unknown nudge kind "${only}".` });

  try {
    const report = {};
    let sent = 0;
    for (const kind of kinds) {
      const { ready: people, cooling } = await nudgeCandidates(kind);
      report[kind] = {
        eligible: people.length,
        emails: people.map((p) => p.email),
        // Visible, not silently dropped: these are due, just not yet.
        coolingOff: cooling.length,
        coolingEmails: cooling.map((p) => p.email),
      };
      if (!send) continue;
      let ok = 0;
      for (const p of people) {
        // Claim it FIRST. If the send then fails we have burnt one attempt,
        // which is the right way round: a double-send is worse than a miss,
        // and the admin can see it never went out.
        try {
          await query('insert into nudges (user_id, kind) values ($1, $2)', [p.id, kind]);
        } catch { continue; } // already sent by a concurrent run
        const r = await sendNudgeEmail({
          to: p.email, name: p.full_name, kind, unsubUrl: unsubUrlFor(p.id),
          country: p.country, url: kind === 'customer_no_contact' ? browseUrlFor(p) : undefined,
        });
        // Belt and braces behind the emailEnabled() guard above: if a send is
        // skipped rather than attempted, give the claim back so this person can
        // still be nudged once email works.
        if (r && r.skipped) { await query('delete from nudges where user_id = $1 and kind = $2', [p.id, kind]); continue; }
        if (r && r.ok) ok++;
      }
      report[kind].sent = ok;
      sent += ok;
    }
    console.log(`nudges: ${send ? `sent ${sent}` : 'dry run'} ${JSON.stringify(report)}`);
    res.json({ dryRun: !send, emailConfigured: emailEnabled(), sent, report });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not run nudges.' });
  }
});

// The pre-launch update. A one-off broadcast rather than a funnel nudge, so it
// is its own kind and its own call - and the same dry-run rule applies.
app.post('/api/tasks/prelaunch-update', async (req, res) => {
  if (!process.env.CRON_SECRET)
    return res.status(503).json({ error: 'CRON_SECRET is not set on this server.' });
  if (!cronAuthorised(req)) return res.status(403).json({ error: 'Forbidden.' });
  const send = String(req.query.send || '') === '1';
  if (send && !emailEnabled())
    return res.status(503).json({ error: 'Email is not configured (RESEND_API_KEY unset) - refusing to send, since it would mark everyone as already-updated without sending anything. Dry run works without it.' });
  // Dated, so a later update is a different kind and goes to everyone again
  // rather than being silently swallowed as "already sent".
  const kind = String(req.query.tag || 'prelaunch_2026_08').trim().slice(0, 60);
  try {
    const all = await query(
      `select u.id, u.email, u.full_name, u.role, u.country, cp.referral_code, ${RECENTLY_MAILED} as cooling
         from users u
         left join cleaner_profiles cp on cp.user_id = u.id
        where u.role in ('client','cleaner')
          and u.email_verified and u.removed_at is null and u.status = 'active'
          and not u.nudge_opt_out
          and not exists (select 1 from nudges n where n.user_id = u.id and n.kind = $1)
        order by u.role, u.created_at`,
      [kind]
    );
    const rows = all.rows.filter((r) => !r.cooling);
    const cooling = all.rows.filter((r) => r.cooling);
    const report = { kind, eligible: rows.length, cleaners: rows.filter((r) => r.role === 'cleaner').length,
      customers: rows.filter((r) => r.role === 'client').length, emails: rows.map((r) => r.email),
      coolingOff: cooling.length, coolingEmails: cooling.map((r) => r.email) };
    let sent = 0;
    if (send) {
      const base = process.env.APP_URL || 'https://matchmaid.co.nz';
      for (const p of rows) {
        try {
          await query('insert into nudges (user_id, kind) values ($1, $2)', [p.id, kind]);
        } catch { continue; }
        const r = await sendPreLaunchUpdateEmail({
          to: p.email, name: p.full_name, role: p.role,
          referralLink: p.referral_code
            ? `${base}/login?role=maid&mode=signup&ref=${encodeURIComponent(p.referral_code)}`
            : `${base}/for-maids`,
          creditDollars: REFERRAL_CREDIT_CENTS / 100,
          unsubUrl: unsubUrlFor(p.id),
        });
        if (r && r.skipped) { await query('delete from nudges where user_id = $1 and kind = $2', [p.id, kind]); continue; }
        if (r && r.ok) sent++;
      }
    }
    console.log(`prelaunch update: ${send ? `sent ${sent}` : 'dry run'} of ${rows.length}`);
    res.json({ dryRun: !send, emailConfigured: emailEnabled(), sent, report });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not run the pre-launch update.' });
  }
});

// Cleans this customer has been asked to review and hasn't. The chat thread is
// where the prompt is posted, but chat is where people arrange a clean, not
// where they go after one — so the dashboard surfaces it on their next visit.
app.get('/api/pending-reviews', async (req, res) => {
  try {
    const { userId } = req.query;
    if (!userId) return res.status(400).json({ error: 'userId is required.' });
    const { rows } = await query(
      `select c.id as conversation_id,
              coalesce(cpf.business_name, cu.full_name) as cleaner_name,
              coalesce(cpf.review_count, 0)::int as review_count
         from conversations c
         join client_profiles clp on clp.id = c.client_id
         join cleaner_profiles cpf on cpf.id = c.cleaner_id
         join users cu on cu.id = cpf.user_id
        where clp.user_id = $1
          and exists (
            select 1 from messages m
             where m.conversation_id = c.id and m.kind = 'review_request')
          and not exists (select 1 from reviews r where r.conversation_id = c.id)
        order by c.last_message_at desc`,
      [userId]
    );
    res.json(rows.map((r) => ({
      conversationId: r.conversation_id,
      cleaner: r.cleaner_name,
      newCleaner: r.review_count === 0,
    })));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not load pending reviews.' });
  }
});

// Recompute the cleaner's headline numbers from their published reviews.
async function refreshCleanerRating(cleanerId) {
  await query(
    `update cleaner_profiles cp set
       avg_rating   = coalesce((select avg(overall) from reviews r where r.cleaner_id = cp.id and r.status = 'published'), 0),
       review_count = (select count(*) from reviews r where r.cleaner_id = cp.id and r.status = 'published'),
       updated_at   = now()
     where cp.id = $1`,
    [cleanerId]
  );
}

// The reviewer must be the client on that conversation.
// --- The cleaner's review of the household ---------------------------------
// Deliberately three fields where the customer's is seven. A cleaner filling
// this in is standing in a driveway between jobs: how did it go, would you go
// back, anything to add. That is the whole thing.
//
// The value of it is on the OTHER side: a cleaner deciding whether to accept an
// enquiry can see how the last cleaner found that house.
async function cleanerOnConversation(conversationId, userId) {
  const { rows } = await query(
    `select c.id, c.cleaner_id, c.client_id
       from conversations c join cleaner_profiles cpf on cpf.id = c.cleaner_id
      where c.id = $1 and cpf.user_id = $2`,
    [conversationId, userId]
  );
  return rows[0] ?? null;
}

async function refreshClientRating(clientId) {
  await query(
    `update client_profiles clp set
       avg_rating   = (select avg(rating) from client_reviews r
                        where r.client_id = clp.id and r.status = 'published'),
       review_count = (select count(*) from client_reviews r
                        where r.client_id = clp.id and r.status = 'published')
     where clp.id = $1`,
    [clientId]
  );
}

// Cleans this cleaner has finished but not yet reviewed. Mirrors
// /api/pending-reviews on the customer side, including waiting for the same
// completion signal - so neither side is asked before the clean has happened.
app.get('/api/pending-client-reviews', async (req, res) => {
  try {
    const { userId } = req.query;
    if (!userId) return res.status(400).json({ error: 'userId is required.' });
    const { rows } = await query(
      `select c.id as conversation_id, clu.full_name as client_name,
              coalesce(s.name, es.name) as suburb
         from conversations c
         join cleaner_profiles cpf on cpf.id = c.cleaner_id
         join client_profiles clp on clp.id = c.client_id
         join users clu on clu.id = clp.user_id
         left join suburbs s on s.id = clp.default_suburb_id
         left join enquiries e on e.id = c.enquiry_id
         left join suburbs es on es.id = e.suburb_id
        where cpf.user_id = $1
          and exists (select 1 from messages m
                       where m.conversation_id = c.id and m.kind = 'review_request')
          and not exists (select 1 from client_reviews r where r.conversation_id = c.id)
        order by c.last_message_at desc`,
      [userId]
    );
    res.json(rows.map((r) => ({
      conversationId: r.conversation_id,
      // First name only. This is a prompt, not a record.
      client: String(r.client_name || '').split(' ')[0] || 'this household',
      suburb: r.suburb || '',
    })));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not load pending household reviews.' });
  }
});

app.get('/api/client-review', async (req, res) => {
  try {
    const { conversationId, userId } = req.query;
    if (!conversationId || !userId)
      return res.status(400).json({ error: 'conversationId and userId are required.' });
    if (!(await cleanerOnConversation(conversationId, userId)))
      return res.status(403).json({ error: 'Only the cleaner on this thread can review it.' });
    const { rows } = await query(
      `select rating, would_clean_again, comment from client_reviews where conversation_id = $1`,
      [conversationId]
    );
    const r = rows[0];
    res.json({
      review: r
        ? { rating: Number(r.rating), wouldCleanAgain: r.would_clean_again, comment: r.comment || '' }
        : null,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not load that review.' });
  }
});

app.post('/api/client-review', async (req, res) => {
  try {
    const { conversationId, userId, rating, wouldCleanAgain, comment } = req.body ?? {};
    if (!conversationId || !userId)
      return res.status(400).json({ error: 'conversationId and userId are required.' });

    const conv = await cleanerOnConversation(conversationId, userId);
    if (!conv) return res.status(403).json({ error: 'Only the cleaner on this thread can review it.' });

    const n = Number(rating);
    if (!Number.isFinite(n) || n < 1 || n > 5)
      return res.status(400).json({ error: 'Please rate the clean between 1 and 5.' });
    if (typeof wouldCleanAgain !== 'boolean')
      return res.status(400).json({ error: 'Please say whether you would clean for them again.' });
    const text = typeof comment === 'string' ? comment.trim().slice(0, 2000) || null : null;

    await query(
      `insert into client_reviews (conversation_id, cleaner_id, client_id, rating, would_clean_again, comment)
       values ($1, $2, $3, $4, $5, $6)
       on conflict (conversation_id) do update set
         rating = excluded.rating,
         would_clean_again = excluded.would_clean_again,
         comment = excluded.comment`,
      [conversationId, conv.cleaner_id, conv.client_id, Math.round(n * 10) / 10, wouldCleanAgain, text]
    );
    await refreshClientRating(conv.client_id);
    res.json({ ok: true, rating: Math.round(n * 10) / 10 });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not save your review.' });
  }
});

// What a cleaner sees about a household before accepting: the average, how many
// cleaners have been, and how many would go back. Names are deliberately left
// out - a household should not be identifiable-by-quote to the next cleaner.
async function clientReputation(clientId) {
  const { rows } = await query(
    `select count(*)::int as n, avg(rating) as rating,
            avg(case when would_clean_again then 1.0 else 0.0 end) as again
       from client_reviews where client_id = $1 and status = 'published'`,
    [clientId]
  );
  const r = rows[0];
  if (!r || !r.n) return null;
  return {
    count: r.n,
    rating: Math.round(Number(r.rating) * 10) / 10,
    wouldCleanAgainPct: Math.round(Number(r.again) * 100),
  };
}

async function clientOnConversation(conversationId, userId) {
  const { rows } = await query(
    `select c.id, c.cleaner_id, c.client_id
       from conversations c join client_profiles clp on clp.id = c.client_id
      where c.id = $1 and clp.user_id = $2`,
    [conversationId, userId]
  );
  return rows[0] ?? null;
}

app.get('/api/review', async (req, res) => {
  try {
    const { conversationId, userId } = req.query;
    if (!conversationId || !userId) return res.status(400).json({ error: 'conversationId and userId are required.' });
    if (!(await isParticipant(conversationId, userId))) return res.status(403).json({ error: 'Not your conversation.' });
    const { rows } = await query(
      `select quality, value_for_money, timeliness, punctuality, communication,
              would_use_again, overall, comment
         from reviews where conversation_id = $1`,
      [conversationId]
    );
    if (!rows.length) return res.json({ review: null });
    const r = rows[0];
    res.json({
      review: {
        quality: Number(r.quality),
        value: Number(r.value_for_money),
        timeliness: Number(r.timeliness),
        punctuality: Number(r.punctuality),
        communication: Number(r.communication),
        wouldUseAgain: r.would_use_again,
        overall: Number(r.overall),
        comment: r.comment || '',
      },
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not load the review.' });
  }
});


// The category labels the cleaner sees, in the order the review form asks them.
const REVIEW_LABELS = {
  quality: 'Quality of clean',
  value: 'Value for money',
  timeliness: 'Finished on time',
  punctuality: 'Turned up on time',
  communication: 'Communication',
};

// Absolute base for links that go INTO an email - a relative path is dead in an
// inbox. Same default as email.js, and set from the same APP_URL on Render.
const APP_URL = process.env.APP_URL || 'https://matchmaid.co.nz';

// Where a cleaner is sent to review Match Maid itself. Unset until there is a
// Google Business Profile to point at, and the ask is left out entirely rather
// than linking somewhere that does not exist.
const GOOGLE_REVIEW_URL = process.env.GOOGLE_REVIEW_URL || '';

async function emailCleanerTheirReview(cleanerId, clientId, r) {
  const { rows } = await query(
    `select cu.email, cu.full_name as cleaner_name, cu.country, cpf.referral_code,
            clu.full_name as client_name
       from cleaner_profiles cpf
       join users cu on cu.id = cpf.user_id
       join client_profiles clp on clp.id = $2
       join users clu on clu.id = clp.user_id
      where cpf.id = $1`,
    [cleanerId, clientId]
  );
  const row = rows[0];
  if (!row?.email) return;

  // Only a cleaner with a code gets the referral ask; generating one here would
  // be a write on the way out of a read.
  const referralLink = row.referral_code
    ? `${APP_URL}/login?role=maid&mode=signup&ref=${encodeURIComponent(row.referral_code)}`
    : '';

  await sendCleanerReviewEmail({
    to: row.email,
    country: row.country,
    cleanerName: row.cleaner_name,
    clientName: row.client_name,
    overall: r.overall,
    dims: REVIEW_DIMS.map((d) => ({ label: REVIEW_LABELS[d] || d, value: r[d] })),
    wouldUseAgain: r.wouldUseAgain,
    comment: r.text,
    referralLink,
    creditDollars: Math.round(REFERRAL_CREDIT_CENTS / 100),
    googleUrl: GOOGLE_REVIEW_URL,
  });
}

app.post('/api/review', async (req, res) => {
  try {
    const { conversationId, userId, wouldUseAgain, comment } = req.body ?? {};
    if (!conversationId || !userId) return res.status(400).json({ error: 'conversationId and userId are required.' });

    const conv = await clientOnConversation(conversationId, userId);
    if (!conv) return res.status(403).json({ error: 'Only the customer on this thread can review it.' });

    // Every category is required, 1–5, rounded to one decimal.
    const scores = {};
    for (const d of REVIEW_DIMS) {
      const n = Number(req.body?.[d]);
      if (!Number.isFinite(n) || n < 1 || n > 5)
        return res.status(400).json({ error: `Please rate ${d} between 1 and 5.` });
      scores[d] = Math.round(n * 10) / 10;
    }
    if (typeof wouldUseAgain !== 'boolean')
      return res.status(400).json({ error: 'Please say whether you would use them again.' });

    const overall = REVIEW_DIMS.reduce((a, d) => a + scores[d], 0) / REVIEW_DIMS.length;
    // Legacy NOT NULL smallint column, constrained to 1..5.
    const legacy = Math.min(5, Math.max(1, Math.round(overall)));
    const text = typeof comment === 'string' ? comment.trim().slice(0, 2000) || null : null;

    await query(
      `insert into reviews (conversation_id, cleaner_id, client_id, rating, overall,
                            quality, value_for_money, timeliness, punctuality, communication,
                            would_use_again, comment)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
       on conflict (conversation_id) do update set
         rating = excluded.rating, overall = excluded.overall,
         quality = excluded.quality, value_for_money = excluded.value_for_money,
         timeliness = excluded.timeliness, punctuality = excluded.punctuality,
         communication = excluded.communication,
         would_use_again = excluded.would_use_again, comment = excluded.comment`,
      [conversationId, conv.cleaner_id, conv.client_id, legacy, overall.toFixed(2),
       scores.quality, scores.value, scores.timeliness, scores.punctuality, scores.communication,
       wouldUseAgain, text]
    );
    await refreshCleanerRating(conv.cleaner_id);
    // Tell the cleaner, with every category rather than just the headline: a
    // cleaner scoring 4.8 overall but 3.1 on timeliness has been told something
    // they can act on; "4.8 stars" tells them nothing.
    emailCleanerTheirReview(conv.cleaner_id, conv.client_id, { ...scores, overall, wouldUseAgain, text })
      .catch((e) => console.error('[email] cleaner review:', e));
    res.json({ ok: true, overall: Math.round(overall * 10) / 10 });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not save your review.' });
  }
});

// --- Celebrating a perfect review ------------------------------------------
// A cleaner who gets full marks should hear about it the next time they open
// the portal, once. Five out of five means every one of the five categories
// was a 5 - not a 4.8 rounded up - because the celebration says "perfect" and
// it should be true. Change this one number to loosen it.
const CELEBRATE_AT = 5;

app.get('/api/celebrations', async (req, res) => {
  try {
    const userId = req.query.userId;
    if (!userId) return res.status(400).json({ error: 'userId is required.' });
    // Uncelebrated, published, perfect - and only this cleaner's own.
    const { rows } = await query(
      `select r.id, r.overall, r.comment,
              to_char(r.created_at, 'DD Mon') as when,
              clu.full_name as client_name
         from reviews r
         join cleaner_profiles cpf on cpf.id = r.cleaner_id
         join client_profiles clp on clp.id = r.client_id
         join users clu on clu.id = clp.user_id
        where cpf.user_id = $1
          and r.status = 'published'
          and r.overall >= $2
          and r.celebrated_at is null
        order by r.created_at desc`,
      [userId, CELEBRATE_AT]
    );
    res.json({
      reviews: rows.map((r) => ({
        id: r.id,
        overall: Number(r.overall),
        comment: r.comment || '',
        when: r.when,
        // First name only: the celebration is a moment, not a record.
        from: String(r.client_name || '').split(' ')[0] || 'A customer',
      })),
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not load celebrations.' });
  }
});

// Stamped once the cleaner has actually SEEN it, not when it was fetched: a
// fetch that never rendered - a closed tab, a dropped connection - must not
// burn the only time they were going to be told.
app.post('/api/celebrations/seen', async (req, res) => {
  try {
    const { userId, reviewIds } = req.body ?? {};
    if (!userId || !Array.isArray(reviewIds) || !reviewIds.length)
      return res.status(400).json({ error: 'userId and reviewIds are required.' });
    const ids = reviewIds.filter((id) => UUID_RE.test(String(id)));
    if (!ids.length) return res.status(400).json({ error: 'No valid review ids.' });
    // Scoped to the caller's own reviews, so an id from elsewhere does nothing.
    const { rowCount } = await query(
      `update reviews r set celebrated_at = now()
         from cleaner_profiles cpf
        where cpf.id = r.cleaner_id and cpf.user_id = $1
          and r.id = any($2::uuid[]) and r.celebrated_at is null`,
      [userId, ids]
    );
    res.json({ ok: true, marked: rowCount });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not record that.' });
  }
});

// Per-category averages for a cleaner's public profile.
async function reviewBreakdown(cleanerId) {
  const { rows } = await query(
    `select count(*)::int as n,
            avg(quality) as quality, avg(value_for_money) as value,
            avg(timeliness) as timeliness, avg(punctuality) as punctuality,
            avg(communication) as communication, avg(overall) as overall,
            avg(case when would_use_again then 1.0 else 0.0 end) as again
       from reviews where cleaner_id = $1 and status = 'published'`,
    [cleanerId]
  );
  const r = rows[0];
  if (!r || !r.n) return null;
  const num = (v) => (v == null ? 0 : Math.round(Number(v) * 10) / 10);
  return {
    count: r.n,
    quality: num(r.quality),
    value: num(r.value),
    timeliness: num(r.timeliness),
    punctuality: num(r.punctuality),
    communication: num(r.communication),
    overall: num(r.overall),
    wouldUseAgainPct: r.again == null ? null : Math.round(Number(r.again) * 100),
  };
}

// --- Ranking signals --------------------------------------------------------
// Per-cleaner behaviour the Recommended score uses, for the cleaners in one
// search: how often and how fast they answer enquiries, how many they are
// sitting on untouched, how many cleans they have done, and when they were last
// active. One query for the whole result set.
//
// "Replied" is the first sign the cleaner saw the enquiry: their first message
// in its conversation or their first status change, whichever came first.
async function rankingSignals(ids) {
  const out = new Map();
  if (!ids.length) return out;
  // Also called from cron tasks, which may run before any sign-in or search
  // has created the column this reads.
  await ensureActivityColumn();
  const R = RANKING.responsiveness;
  const { rows } = await query(
    `with e as (
       select e.cleaner_id, e.created_at, e.status, e.scheduled_on,
              least(e.responded_at, (
                select min(m.sent_at) from conversations c
                  join messages m on m.conversation_id = c.id
                 where c.enquiry_id = e.id and m.sender_user_id = cp.user_id
              )) as first_reply
         from enquiries e
         join cleaner_profiles cp on cp.id = e.cleaner_id
        where e.cleaner_id = any($1::uuid[])
     )
     select cp.id,
            count(e.*) filter (where e.created_at > now() - make_interval(days => $2)
                                 and (e.first_reply is not null or e.created_at < now() - make_interval(hours => $3)))::int as enquiries,
            count(e.*) filter (where e.created_at > now() - make_interval(days => $2)
                                 and e.first_reply is not null)::int as replied,
            percentile_cont(0.5) within group (order by extract(epoch from (e.first_reply - e.created_at)) / 3600)
              filter (where e.created_at > now() - make_interval(days => $2) and e.first_reply is not null) as median_hours,
            count(e.*) filter (where e.status = 'new' and e.first_reply is null
                                 and e.created_at > now() - make_interval(days => $4))::int as unactioned,
            count(e.*) filter (where e.status = 'accepted' and e.scheduled_on < current_date)::int as completed,
            greatest(
              u.last_login_at,
              cp.updated_at,
              max(e.first_reply),
              (select max(m.sent_at) from messages m where m.sender_user_id = cp.user_id)
            ) as last_active
       from cleaner_profiles cp
       join users u on u.id = cp.user_id
       left join e on e.cleaner_id = cp.id
      where cp.id = any($1::uuid[])
      group by cp.id, u.id`,
    [ids, R.windowDays, R.graceHours, RANKING.busyCap.staleDays]
  );
  for (const r of rows) {
    out.set(r.id, {
      enquiries: r.enquiries,
      replied: r.replied,
      medianReplyHours: r.median_hours == null ? null : Number(r.median_hours),
      unactioned: r.unactioned,
      completed: r.completed,
      lastActiveAt: r.last_active,
    });
  }
  return out;
}

// The platform-wide average star rating: what the Bayesian rating pulls every
// cleaner toward until they have reviews of their own. Weighted by review
// count, so it is the average review, not the average cleaner. Cached briefly;
// it moves slowly and every search needs it.
let meanRatingCache = { at: 0, value: null };
async function platformMeanRating() {
  if (Date.now() - meanRatingCache.at < 10 * 60 * 1000 && meanRatingCache.value != null) return meanRatingCache.value;
  const { rows } = await query(
    `select sum(avg_rating * review_count)::float / nullif(sum(review_count), 0) as mean
       from cleaner_profiles where review_count > 0 and avg_rating > 0`
  );
  const value = rows[0]?.mean ?? RANKING.rating.fallbackMean;
  meanRatingCache = { at: Date.now(), value };
  return value;
}

// --- Relevance match ------------------------------------------------------
// Rank active cleaners in a suburb for the customer's search. Suburb is the
// only hard filter (plus any requested verification badges and products);
// everything else feeds the Recommended score in server/ranking.mjs - fit to
// the search, quality, responsiveness, proximity, profile, activity and a
// small "sensible price for the area" term - and near-equal scores share the
// top of the page in rotation. Price-sorting is the customer's choice in the
// browser, never the default.
app.post('/api/match', async (req, res) => {
  try {
    const { suburb, suburbs, town, services, budgetMin, budgetMax, verif, durationHours, slots, products, baseService, seed, explain } = req.body ?? {};
    // Accept a single suburb or a list (a whole-city search sends all its suburbs).
    const subList = Array.isArray(suburbs) && suburbs.length ? suburbs : suburb ? [suburb] : [];
    if (!subList.length) return res.status(400).json({ error: 'A suburb is required.' });

    const reqServices = Array.isArray(services) ? services.filter(Boolean) : [];
    // The one clean type being booked. Callers send it explicitly; older ones
    // put it first in `services`.
    const wantedBase = BASE_SERVICE_SLUGS.includes(baseService)
      ? baseService
      : reqServices.find((s) => BASE_SERVICE_SLUGS.includes(s)) ?? null;
    const reqVerif = Array.isArray(verif) ? verif.filter(Boolean) : [];
    const sel = (Array.isArray(slots) ? slots : []).filter(
      (s) => SLOT_START[s?.slot] != null && s.day >= 0 && s.day <= 6
    );
    const days = sel.map((s) => s.day);
    const starts = sel.map((s) => SLOT_START[s.slot]);
    const bMin = Number(budgetMin) || 0;
    const bMax = Number(budgetMax) || 9999;
    const duration = Number(durationHours) || 1;

    const sql = `
      select
        cp.id,
        ${PUBLIC_NAME('cp', 'u')} as name,
        -- Whether that name is a trading name or a person's. The card shortens a
        -- person to their first name ("Contact Ana") but must never do that to a
        -- business - "Contact Simply" is not who they are.
        nullif(cp.business_name, '') is not null as is_business,
        cp.hourly_rate, cp.hourly_rate_min, cp.hourly_rate_max, cp.clean_rates,
        cp.avg_rating, cp.review_count, cp.addons,
        cp.id_verified, cp.police_verified, cp.insurance_verified, cp.brings_products,
        cp.service_surcharges,
        -- Ranking signals (see server/ranking.mjs).
        cp.profile_photo_url is not null and cp.profile_photo_url <> '' as has_photo,
        cp.bio, cp.created_at as listed_at,
        -- The centre of their patch: the map circle when they drew one, else
        -- their base suburb, else the middle of the searched suburbs they cover.
        coalesce(cp.service_lat, (select b.lat from suburbs b where b.id = cp.base_suburb_id), avg(s.lat)) as centre_lat,
        coalesce(cp.service_lng, (select b.lng from suburbs b where b.id = cp.base_suburb_id), avg(s.lng)) as centre_lng,
        (cp.featured_until is not null and cp.featured_until > now()) as is_featured,
        (
          select count(*) from enquiries e
          where e.cleaner_id = cp.id and e.status = 'accepted'
            and (e.scheduled_on is null or e.scheduled_on >= current_date)
        ) as active_load,
        -- Customers this cleaner brought to Match Maid who went on to book.
        -- Credited ones only: an invite nobody acted on has not grown anything.
        (
          select count(*) from referrals rf
          where rf.referrer_cleaner_id = cp.id
            and rf.referred_client_id is not null and rf.credited_at is not null
        ) as community_referrals,
        coalesce(array_agg(distinct st.slug) filter (where st.slug is not null), array[]::text[]) as services,
        coalesce(
          array_agg(distinct (ar.day_of_week::text || '|' || to_char(ar.start_time,'HH24:MI')))
            filter (where ar.id is not null),
          array[]::text[]
        ) as matched
      from cleaner_profiles cp
      join users u                   on u.id = cp.user_id
      join cleaner_service_areas csa on csa.cleaner_id = cp.id
      join suburbs s                 on s.id = csa.suburb_id and s.name = any($1)
                                    and s.country = $4
                                    -- Pinned to the searched city's region: a
                                    -- Nelson "Richmond" is not Christchurch's.
                                    and ($5::text is null or s.region = $5)
      left join cleaner_services cs  on cs.cleaner_id = cp.id
      left join service_types st     on st.id = cs.service_type_id
      left join availability_rules ar
        on ar.cleaner_id = cp.id
       and (ar.day_of_week, ar.start_time) in (
           select d, t from unnest($2::int[], $3::time[]) as x(d, t)
       )
      where cp.listing_status = 'active' and ${notAdminListing('cp')} and u.status = 'active'
        and ${atOrAboveFloor('cp.hourly_rate_min', 'u')}
      group by cp.id, u.id`;

    const country = reqCountry(req);
    const region = townRegion(country, town);
    // Counted for the "X people searched in your area" line in rate insights.
    logSearch({ country, region, suburbs: subList, service: wantedBase, visitor: typeof seed === 'string' ? seed : null });
    await ensureActivityColumn();
    const { rows } = await query(sql, [subList, days, starts, country, region]);
    const signals = await rankingSignals(rows.map((r) => r.id));
    const globalMean = await platformMeanRating();
    // Where the customer is: the middle of the searched suburbs. For a whole-
    // city search that is the city centre, which is a fair "closer is better".
    const area = (await query(
      `select avg(lat)::float as lat, avg(lng)::float as lng from suburbs
        where name = any($1) and country = $2 and ($3::text is null or region = $3) and lat is not null`,
      [subList, country, region]
    )).rows[0];

    const candidates = rows
      .map((r) => {
        const badges = { id: r.id_verified, police: r.police_verified, insurance: r.insurance_verified };
        if (reqVerif.some((b) => !badges[b])) return null; // must hold requested verifications
        // Needing products is a hard requirement, not a ranking nudge: a cleaner
        // who doesn't bring them simply can't do the job.
        if (products && !r.brings_products) return null;

        // A cleaner "offers" both their base services and their priced extras.
        const addonSlugs = (Array.isArray(r.addons) ? r.addons : []).map((a) => a.slug);
        const offered = [...new Set([...(r.services || []).filter(Boolean), ...addonSlugs])];
        const offeredReq = reqServices.filter((s) => offered.includes(s));
        const serviceScore = reqServices.length ? offeredReq.length / reqServices.length : 0.6;

        const matched = (r.matched || [])
          .map((m) => { const [d, st] = m.split('|'); return { day: Number(d), slot: START_TO_SLOT[st] }; })
          .filter((x) => x.slot);
        const availScore = sel.length ? matched.length / sel.length : 0.6;

        // Price the clean type they actually asked for.
        //
        // hourly_rate_min/max are the band ACROSS a cleaner's clean types, so
        // showing rateMin meant a cleaner charging $45 regular and $65 deep
        // advertised "$45/hr" on a deep-clean search - $20/hr under what they
        // would charge. The per-type fee in clean_rates is the real number.
        //
        // service_surcharges is a dead field: it belonged to an older "base rate
        // plus a specialist surcharge" model, the maid profile form has not
        // written it since per-type fees landed, and adding it on top of a
        // per-type fee double-counts. One legacy row still carries deep:+10 and
        // was producing $40/hr for a cleaner whose rates are $30 and $50 -
        // neither of their actual prices. It is no longer used for pricing.
        const cleanRates = r.clean_rates && typeof r.clean_rates === 'object' ? r.clean_rates : {};
        const feeFor = (slug) => {
          if (!slug) return null;
          // End-of-lease has no fee of its own - it is a capability of the deep
          // clean, priced off the deep rate (see the maid fee form).
          const key = slug === 'end-of-tenancy' ? 'deep' : slug;
          const v = Number(cleanRates[key]);
          return Number.isFinite(v) && v > 0 ? v : null;
        };
        const rawMin = r.hourly_rate_min != null ? Number(r.hourly_rate_min) : r.hourly_rate != null ? Number(r.hourly_rate) : null;
        const rawMax = r.hourly_rate_max != null ? Number(r.hourly_rate_max) : r.hourly_rate != null ? Number(r.hourly_rate) : null;
        // The rate for the selected clean type when they offer it. When they
        // don't, there is no honest single price for it - fall back to their
        // lowest fee and flag it, so the card can say "from" rather than quote a
        // number for work this cleaner doesn't do.
        const exact = feeFor(wantedBase);
        const rateForService = exact != null ? exact : rawMin;
        const rateIsExact = exact != null;
        // Priced extras the customer actually ticked. addons is the only place a
        // per-extra price can live; it is empty for everyone today, so this
        // renders nothing until cleaners can set them again - but it is driven
        // by the data rather than assuming the list stays empty.
        const wantedExtras = reqServices.filter((s) => s !== wantedBase);
        const extraFees = (Array.isArray(r.addons) ? r.addons : [])
          .filter((a) => a && wantedExtras.includes(a.slug) && Number(a.price) > 0)
          .map((a) => ({ slug: a.slug, price: Math.round(Number(a.price)) }));
        const cMin = rateForService != null ? rateForService : rawMin;
        const cMax = rateForService != null ? rateForService : rawMax;
        let fair = null, priceScore = 0.5;
        if (cMin != null && cMax != null) {
          const lo = Math.max(cMin, bMin), hi = Math.min(cMax, bMax);
          if (lo <= hi) { fair = Math.round((lo + hi) / 2); priceScore = 1; }
          else if (cMin > bMax) { fair = cMin; priceScore = Math.max(0, 1 - (cMin - bMax) / bMax); }
          else { fair = cMax; priceScore = 1; }
        }
        // Everything the Recommended score needs (server/ranking.mjs). Scored
        // after this map, once the area's median rate is known.
        const sig = signals.get(r.id) || {};
        const rankInput = {
          serviceFit: serviceScore,
          availabilityFit: availScore,
          budgetFit: priceScore,
          rate: rateIsExact ? rateForService : null,
          distanceKm: haversineKm(area, { lat: r.centre_lat, lng: r.centre_lng }),
          avgRating: Number(r.avg_rating) || 0,
          reviewCount: Number(r.review_count) || 0,
          completedCleans: sig.completed || 0,
          enquiries: sig.enquiries || 0,
          replied: sig.replied || 0,
          medianReplyHours: sig.medianReplyHours,
          hasPhoto: !!r.has_photo,
          bio: r.bio,
          badges,
          lastActiveAt: sig.lastActiveAt,
          listedAt: r.listed_at,
          communityReferrals: Number(r.community_referrals) || 0,
          featured: !!r.is_featured,
          unactioned: sig.unactioned || 0,
        };
        const atCapacity = Number(r.active_load) >= CAPACITY_LIMIT;
        return {
          id: r.id,
          name: r.name,
          isBusiness: !!r.is_business,
          atCapacity,
          rateMin: cMin, rateMax: cMax, fair,
          // Hourly fee x hours, plus any flat-priced extras they ticked.
          estCost: fair != null
            ? Math.round(fair * duration) + extraFees.reduce((t, e) => t + e.price, 0)
            : null,
          rating: Number(r.avg_rating) || 0,
          reviews: r.review_count,
          badges, featured: r.is_featured,
          bringsProducts: !!r.brings_products,
          // What this cleaner charges for the clean that was searched for, and
          // whether that is their actual fee for it or a "from" fallback.
          rateForService, rateIsExact, serviceSlug: wantedBase || null,
          extraFees,
          rateBand: rawMin != null && rawMax != null && rawMax > rawMin ? { min: rawMin, max: rawMax } : null,
          services: offered,
          addons: Array.isArray(r.addons) ? r.addons : [],
          offered: offeredReq,
          missing: reqServices.filter((s) => !offered.includes(s)),
          matched,
          // How quickly they usually reply, shown on the card. Only once there
          // is enough history for the number to mean something.
          responseHours: (sig.replied || 0) >= 2 && sig.medianReplyHours != null
            ? Math.round(sig.medianReplyHours * 10) / 10 : null,
          responseRate: (sig.enquiries || 0) >= 3 ? Math.round((100 * sig.replied) / sig.enquiries) : null,
          _rank: rankInput,
        };
      })
      .filter(Boolean);

    // "Reasonable for the area" = near the median of what the other cleaners in
    // this same search charge for this same clean. Too few of them and there is
    // no meaningful median, so only the customer's budget counts.
    const peerRates = candidates.map((c) => c._rank.rate).filter((x) => x != null);
    const areaMedian = peerRates.length >= RANKING.price.minPeers ? median(peerRates) : null;
    const now = new Date();
    for (const c of candidates) {
      const s = scoreCleaner(c._rank, { globalMean, areaMedian, now });
      c.score = Math.round(s.score);
      c.tier = s.tier;
      c.isNew = s.isNew;
      c.busy = s.busy;
      // Component breakdown, for tuning on a dev server only - it would tell
      // anyone how every competitor scores.
      if (explain && process.env.NODE_ENV !== 'production') c.why = { ...s.parts, ...s.adjustments, exact: s.score };
      delete c._rank;
    }

    // Best-first, then shuffled within bands of near-equal scores so the top
    // spot is shared (RANKING.rotation). Cleaners at capacity stay below those
    // with room whatever their score, so a busy listing can't keep hoovering
    // up every request.
    const results = rankWithRotation(
      candidates,
      rotationSeed({
        country,
        visitor: typeof seed === 'string' ? seed : '',
        search: [country, region || '', subList.slice().sort().join(','), wantedBase || ''].join('/'),
        now,
      }),
      RANKING,
      (c) => Number(c.atCapacity)
    );

    res.json({ results, sort: 'recommended' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Match failed.' });
  }
});

// The session object the browser holds. Country rides along so the front end
// can send it on every call and keep a signed-in Australian on the /au side
// even if they land on a New Zealand URL.
function publicUser({ id, role, full_name, email, country }) {
  return { id, role, fullName: full_name, email, country: isCountry(country) ? String(country).toUpperCase() : DEFAULT_COUNTRY };
}

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`\n  Match Maid running →  http://localhost:${PORT}\n`);
});
