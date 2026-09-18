/**
 * Nexora Link Search — Smart scoring algorithm.
 *
 * Replaces the previous random-shuffle approach with a weighted scoring
 * system that prefers:
 *   - Links that specifically target the user's chosen blockers (scarcity)
 *   - Newer links (freshness decay)
 *   - Reliable links (low failCount)
 *   - Hosting suffixes the user has historically accepted (per-session)
 *   - Avoidance of suffixes the user has been skipping (per-session)
 *
 * Final ranking is a weighted random draw (Efraimidis-Spirakis sampling):
 * each link's score becomes a probability weight, so higher-scoring and
 * admin-promoted links come out ahead *more often* without ever being
 * guaranteed to win every request.
 *
 * Request body (POST /search):
 *   {
 *     blockers:        string[]   // user-selected blocker IDs (e.g. ["goguardian"])
 *     excludeDomains:  string[]   // hard-exclude exact hosts already shown / current site
 *     skippedHosts:    string[]   // hosts the user clicked "Try Another" on (session)
 *     acceptedHosts:   string[]   // hosts the user has opened in the past (persistent)
 *     limit:           number?    // optional, default 5
 *     debug:           boolean?   // optional, include score breakdown in response
 *   }
 *
 * Response:
 *   { links: [{ name, url, hostingType, domain, score?, breakdown? }, ...] }
 */

import { DynamoDBClient, ScanCommand } from '@aws-sdk/client-dynamodb';

const ddb = new DynamoDBClient({});
const TABLE = process.env.LINKS_TABLE || 'nexora-linkfinder';
const ORIGINS = (process.env.ALLOWED_ORIGINS || '*').split(',');

// ─── Tunables ─────────────────────────────────────────────────
const WEIGHTS = {
  coverage:    0.30,  // how many of the user's blockers this link bypasses
  specificity: 0.25,  // ratio of (user blockers covered) / (total bypasses)
  freshness:   0.20,  // exponential decay on age
  reliability: 0.10,  // penalty for failCount
  history:     0.15,  // skip penalty + accept boost combined
};
const FRESHNESS_HALF_LIFE_DAYS = 30;
const SKIP_PENALTY_PER_HIT = 0.45;   // multiplier softening per skip on the same suffix
const ACCEPT_BOOST_PER_HIT = 0.30;
const BROKEN_PENALTY_PER_HIT = 0.55; // soft penalty per broken hit on the same suffix
const BROKEN_PENALTY_FLOOR   = 0.05; // never silence a suffix below this multiplier
const PROMOTED_BOOST = 5;            // weight multiplier for admin-promoted links (higher odds, not a guarantee)

// ─── CORS ─────────────────────────────────────────────────────
function cors(event) {
  const origin = event?.headers?.origin || '*';
  const allowed = ORIGINS.includes('*') || ORIGINS.includes(origin) ? origin : ORIGINS[0];
  return {
    'Access-Control-Allow-Origin': allowed,
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Content-Type': 'application/json',
  };
}

// ─── Host normalization ───────────────────────────────────────
function normHost(h) {
  return (h || '').toLowerCase().trim().replace(/^www\./, '').replace(/\.$/, '');
}

/**
 * Return the reputation "bucket" for a hostname. Designed so that all
 * sibling subdomains under a shared CDN/host PSL collapse into a single
 * bucket — e.g. every `*.b-cdn.net` site shares reputation, every
 * `*.firebaseapp.com` site shares reputation, etc. For non-PSL domains
 * we fall back to the eTLD+1 so different owners stay separate.
 */
const KNOWN_MULTI_LABEL_SUFFIXES = new Set([
  'b-cdn.net',
  'firebaseapp.com',
  'web.app',
  'cloudfront.net',
  'pages.dev',
  'workers.dev',
  'netlify.app',
  'vercel.app',
  'github.io',
  'r2.dev',
  'on.aws',
]);
function suffixOf(host) {
  const h = normHost(host);
  if (!h) return '';
  const parts = h.split('.');
  if (parts.length < 2) return h;
  const last2 = parts.slice(-2).join('.');
  // Known shared-host PSL → bucket is the PSL itself so all customers
  // under it (b-cdn.net, firebaseapp.com, …) share reputation.
  if (KNOWN_MULTI_LABEL_SUFFIXES.has(last2)) return last2;
  // Otherwise treat last2 as eTLD+1 (one owner per bucket).
  return last2;
}

// ─── Field helpers (DynamoDB raw shape) ───────────────────────
function S(attr)  { return attr?.S ?? ''; }
function N(attr)  { return attr?.N != null ? Number(attr.N) : null; }
function L(attr)  { return Array.isArray(attr?.L) ? attr.L : []; }

function linkAddedAtMs(item) {
  // Preferred: addedAt (number, ms). Fallback: addedDate ISO string.
  // Final fallback: parse trailing number out of linkId ("link#<ms>").
  const n = N(item.addedAt);
  if (n && n > 0) return n;
  const iso = S(item.addedDate);
  if (iso) {
    const t = Date.parse(iso);
    if (!isNaN(t)) return t;
  }
  const id = S(item.linkId);
  const m = id.match(/^link#(\d{10,})$/);
  if (m) return Number(m[1]);
  return 0;
}

function parseLink(item) {
  const strictnessRaw = N(item.strictness);
  return {
    linkId: S(item.linkId),
    name: S(item.name),
    url: S(item.url),
    domain: normHost(S(item.domain) || (() => {
      try { return new URL(S(item.url)).hostname; } catch { return ''; }
    })()),
    hostingType: S(item.hostingType) || 'link',
    category: S(item.category) || '',
    strictness: strictnessRaw != null ? Math.max(1, Math.min(10, Math.round(strictnessRaw))) : null,
    bypasses: L(item.blockers).map(b => (b.S || '').toLowerCase().trim()).filter(Boolean),
    failCount: Number(N(item.failCount) ?? 0),
    addedAtMs: linkAddedAtMs(item),
    promoted: item.promoted?.BOOL === true,
  };
}

// ─── Blocker-id normalization ─────────────────────────────────
function normBlockerId(b) {
  // The schema stores blockers like "cisco umbrella" / "dns filter"
  // (spaces preserved). Normalise both sides to space-separated lowercase
  // so the request format ("cisco-umbrella" or "cisco umbrella") both match.
  return String(b || '').toLowerCase().trim().replace(/[-_]+/g, ' ').replace(/\s+/g, ' ');
}

// ─── Scoring ──────────────────────────────────────────────────
function scoreLink(link, ctx) {
  const userBlockers = ctx.blockers;
  const linkBypasses = link.bypasses.map(normBlockerId);
  const matchedUserBlockers = userBlockers.filter(b => linkBypasses.includes(b));

  // Hard-filter: must bypass at least one of the user's blockers when any
  // are selected.
  if (userBlockers.length > 0 && matchedUserBlockers.length === 0) {
    return { score: -Infinity, reason: 'no-overlap' };
  }

  // 1. Coverage: how many of the user's blockers does this link cover?
  const coverage = userBlockers.length > 0
    ? matchedUserBlockers.length / userBlockers.length
    : 0.5; // neutral when user picked nothing

  // 2. Specificity: of everything the link bypasses, what fraction matches
  //    what the user actually asked about? Rare/targeted links score high.
  const specificity = linkBypasses.length > 0 && userBlockers.length > 0
    ? matchedUserBlockers.length / linkBypasses.length
    : 0.5;

  // 3. Freshness: exponential decay from addedAt with the configured
  //    half-life. A brand-new link scores 1.0; a half-life-old link scores
  //    0.5; very old approaches 0.
  let freshness = 0.5;
  if (link.addedAtMs > 0) {
    const ageDays = Math.max(0, (ctx.nowMs - link.addedAtMs) / 86400000);
    freshness = Math.pow(0.5, ageDays / FRESHNESS_HALF_LIFE_DAYS);
  }

  // 4. Reliability: gentle penalty from failCount.
  const reliability = 1 / (1 + link.failCount * 0.5);

  // 5. History: combined skip penalty + accept boost based on suffix.
  const sfx = suffixOf(link.domain);
  const skipHits   = ctx.skipBuckets.get(sfx) || 0;
  const acceptHits = ctx.acceptBuckets.get(sfx) || 0;
  const skipMult   = 1 / (1 + skipHits * SKIP_PENALTY_PER_HIT);
  const acceptMult = 1 + Math.min(2, acceptHits) * ACCEPT_BOOST_PER_HIT;
  // Map to 0..1 for the weighted sum, then re-bias slightly above 0.5
  // so that links with no history don't get penalised.
  const history = Math.max(0, Math.min(1, 0.5 * skipMult * acceptMult));

  // Weighted sum
  let score =
      WEIGHTS.coverage    * coverage    +
      WEIGHTS.specificity * specificity +
      WEIGHTS.freshness   * freshness   +
      WEIGHTS.reliability * reliability +
      WEIGHTS.history     * history;

  // Soft "broken bucket" penalty: each broken-host hit on this suffix
  // multiplies the link's score by ~0.55, but never below the floor. So 1
  // accidental tap barely changes anything; many taps push the bucket far
  // down the rankings without removing it entirely.
  const brokenHits = (ctx.brokenSuffixCounts && ctx.brokenSuffixCounts.get(sfx)) || 0;
  const brokenMult = brokenHits > 0
    ? Math.max(BROKEN_PENALTY_FLOOR, Math.pow(BROKEN_PENALTY_PER_HIT, brokenHits))
    : 1;
  score *= brokenMult;

  // Promoted links get a heavier weight for the random draw below, so they
  // win more often without ever being deterministically forced to the top.
  if (link.promoted) score *= PROMOTED_BOOST;

  return {
    score,
    breakdown: {
      coverage:    +coverage.toFixed(3),
      specificity: +specificity.toFixed(3),
      freshness:   +freshness.toFixed(3),
      reliability: +reliability.toFixed(3),
      history:     +history.toFixed(3),
      matched:     matchedUserBlockers,
      totalBypasses: linkBypasses.length,
      suffix:      sfx,
      skipHits,
      acceptHits,
      brokenHits,
      brokenMult: +brokenMult.toFixed(3),
    },
  };
}

// ─── Handler ──────────────────────────────────────────────────
export async function handler(event) {
  if (event.requestContext?.http?.method === 'OPTIONS') {
    return { statusCode: 200, headers: cors(event), body: '' };
  }

  try {
    const body = JSON.parse(event.body || '{}');

    const blockers = (Array.isArray(body.blockers) ? body.blockers : [])
      .map(normBlockerId).filter(Boolean);

    const excludeDomains = new Set(
      (Array.isArray(body.excludeDomains) ? body.excludeDomains : [])
        .map(normHost).filter(Boolean)
    );

    // Hard-broken hosts (user pressed "Doesn't Work"). The exact host is
    // permanently hard-excluded. Multiple hits on the same suffix soften
    // (but never silence) the whole bucket so users who tap "broken" by
    // mistake or while messing around aren't permanently locked out.
    const brokenHosts = (Array.isArray(body.brokenHosts) ? body.brokenHosts : [])
      .map(normHost).filter(Boolean);
    for (const h of brokenHosts) excludeDomains.add(h);

    const brokenSuffixCounts = new Map();
    for (const h of brokenHosts) {
      const s = suffixOf(h);
      if (!s) continue;
      brokenSuffixCounts.set(s, (brokenSuffixCounts.get(s) || 0) + 1);
    }

    // Build suffix histograms from the client's session/long-term history.
    const skippedHosts = (Array.isArray(body.skippedHosts) ? body.skippedHosts : [])
      .map(normHost).filter(Boolean);
    const acceptedHosts = (Array.isArray(body.acceptedHosts) ? body.acceptedHosts : [])
      .map(normHost).filter(Boolean);

    const skipBuckets = new Map();
    for (const h of skippedHosts) {
      const s = suffixOf(h);
      if (!s) continue;
      skipBuckets.set(s, (skipBuckets.get(s) || 0) + 1);
    }
    const acceptBuckets = new Map();
    for (const h of acceptedHosts) {
      const s = suffixOf(h);
      if (!s) continue;
      acceptBuckets.set(s, (acceptBuckets.get(s) || 0) + 1);
    }

    const limit = Math.max(1, Math.min(20, Number(body.limit) || 5));
    const debug = body.debug === true;

    // Fetch all active links for the link# partition
    const result = await ddb.send(new ScanCommand({
      TableName: TABLE,
      FilterExpression: 'begins_with(linkId, :prefix) AND #s = :active',
      ExpressionAttributeNames: { '#s': 'status' },
      ExpressionAttributeValues: {
        ':prefix': { S: 'link#' },
        ':active': { S: 'active' },
      },
    }));

    const ctx = { blockers, skipBuckets, acceptBuckets, brokenSuffixCounts, nowMs: Date.now() };

    const candidates = (result.Items || [])
      .map(parseLink)
      // Hard filters
      .filter(link => {
        if (!link.url) return false;
        if (excludeDomains.has(link.domain)) return false;
        let urlHost = '';
        try { urlHost = normHost(new URL(link.url).hostname); } catch { /* ignore */ }
        if (urlHost && excludeDomains.has(urlHost)) return false;
        return true;
      })
      .map(link => ({ link, ...scoreLink(link, ctx) }))
      .filter(s => s.score !== -Infinity)
      // Weighted random sampling without replacement (Efraimidis-Spirakis):
      // each candidate's score is a probability weight, so a higher score
      // (or the promoted boost) makes a link win more often, not always.
      .map(s => ({ ...s, randKey: Math.random() ** (1 / Math.max(0.0001, s.score)) }))
      .sort((a, b) => b.randKey - a.randKey)
      .slice(0, limit);

    const links = candidates.map(c => {
      const out = {
        name: c.link.name,
        url: c.link.url,
        domain: c.link.domain,
        hostingType: c.link.hostingType,
        category: c.link.category,
        strictness: c.link.strictness,
        promoted: c.link.promoted,
      };
      if (debug) {
        out.score = +c.score.toFixed(4);
        out.breakdown = c.breakdown;
      }
      return out;
    });

    return {
      statusCode: 200,
      headers: cors(event),
      body: JSON.stringify({ links }),
    };
  } catch (err) {
    console.error('Search error:', err);
    return {
      statusCode: 500,
      headers: cors(event),
      body: JSON.stringify({ error: 'Internal server error' }),
    };
  }
}
