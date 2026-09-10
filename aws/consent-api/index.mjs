import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, PutCommand, UpdateCommand, GetCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { randomUUID } from 'crypto';

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const TABLE = process.env.CONSENT_TABLE || 'nexora-consent';
const USERS_TABLE = process.env.USERS_TABLE || 'NexoraUsers';
const ADMIN_USERNAMES = (process.env.ADMIN_USERNAMES || '')
  .split(',')
  .map(u => u.trim().toLowerCase())
  .filter(Boolean);
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || 'https://thenexoraproject.xyz')
  .split(',')
  .map(o => o.trim())
  .filter(Boolean);

const CHOICES = ['accepted', 'declined'];
const MAX_STAT_DAYS = 90;
const MAX_RECORD_DAYS = 31;

function readHeader(event, name) {
  const h = event.headers || {};
  return h[name] || h[name.toLowerCase()] || h[name.toUpperCase()] || '';
}

function pickOrigin(reqOrigin) {
  if (ALLOWED_ORIGINS.includes('*')) return reqOrigin || '*';
  if (reqOrigin && ALLOWED_ORIGINS.includes(reqOrigin)) return reqOrigin;
  return ALLOWED_ORIGINS[0];
}

function corsHeaders(origin) {
  return {
    'Access-Control-Allow-Origin': pickOrigin(origin),
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Admin-Username',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Vary': 'Origin',
  };
}

function respond(statusCode, body, origin) {
  return { statusCode, headers: { 'Content-Type': 'application/json', ...corsHeaders(origin) }, body: JSON.stringify(body) };
}

function originAllowed(origin) {
  if (ALLOWED_ORIGINS.includes('*')) return true;
  return !!origin && ALLOWED_ORIGINS.includes(origin);
}

function extractToken(event) {
  const raw = readHeader(event, 'Authorization');
  if (!raw) return '';
  const m = String(raw).match(/^Bearer\s+(\S+)$/i);
  return m ? m[1] : String(raw).trim();
}

async function authorizeAdmin(event) {
  const username = String(readHeader(event, 'X-Admin-Username') || '').trim().toLowerCase();
  const token = extractToken(event);
  if (!username || !token) return { ok: false, reason: 'Missing credentials' };
  if (ADMIN_USERNAMES.length && !ADMIN_USERNAMES.includes(username)) return { ok: false, reason: 'Not an admin' };
  const user = await ddb.send(new GetCommand({ TableName: USERS_TABLE, Key: { username } }));
  const record = user.Item;
  if (!record) return { ok: false, reason: 'User not found' };
  if (record.sessionToken !== token) return { ok: false, reason: 'Invalid session' };
  if (record.tokenExpiresAt && Number(record.tokenExpiresAt) < Date.now()) return { ok: false, reason: 'Session expired' };
  return { ok: true, username };
}

function clampInt(value, lo, hi, fallback) {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(lo, Math.min(hi, n));
}

function dayKey(ts) {
  return new Date(ts).toISOString().slice(0, 10); // YYYY-MM-DD (UTC)
}

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

/* POST /consent — public. IP + user agent are read server-side so the
   consent receipt is tamper-resistant; the client only sends its choice. */
async function recordConsent(event, origin) {
  let body = {};
  try { body = event.body ? JSON.parse(event.body) : {}; }
  catch { throw httpError(400, 'Invalid JSON body'); }

  const choice = String(body.choice || '').toLowerCase().trim();
  if (!CHOICES.includes(choice)) throw httpError(400, 'choice must be "accepted" or "declined"');

  const ts = Date.now();
  const consentId = /^[a-f0-9-]{8,64}$/i.test(String(body.consentId || '')) ? String(body.consentId) : randomUUID();
  const policyVersion = String(body.policyVersion || 'unversioned').slice(0, 32);
  const page = String(body.page || '').slice(0, 200);
  const ip = event.requestContext?.http?.sourceIp || '';
  const userAgent = String(readHeader(event, 'User-Agent') || '').slice(0, 300);

  let domain = '';
  try { domain = origin ? new URL(origin).hostname : ''; } catch { /* fall through */ }
  if (!domain) domain = String(body.domain || '').slice(0, 120);

  const day = dayKey(ts);
  const item = {
    pk: `DAY#${day}`,
    sk: `TS#${ts}#${randomUUID().slice(0, 8)}`,
    consentId,
    ts,
    iso: new Date(ts).toISOString(),
    choice,
    policyVersion,
    ip,
    domain,
    page,
    userAgent,
  };
  await ddb.send(new PutCommand({ TableName: TABLE, Item: item }));

  // Atomic daily + lifetime counters so stats never require scans.
  const counter = {
    TableName: TABLE,
    UpdateExpression: 'ADD #c :one',
    ExpressionAttributeNames: { '#c': choice },
    ExpressionAttributeValues: { ':one': 1 },
  };
  await Promise.all([
    ddb.send(new UpdateCommand({ ...counter, Key: { pk: 'STATS', sk: `DAY#${day}` } })),
    ddb.send(new UpdateCommand({ ...counter, Key: { pk: 'STATS', sk: 'TOTAL' } })),
  ]);

  return { ok: true, consentId, recordedAt: item.iso };
}

/* GET /admin/consent/stats?days=30 — admin only. */
async function getStats(event) {
  const qs = event.queryStringParameters || {};
  const days = clampInt(qs.days, 1, MAX_STAT_DAYS, 30);
  const now = Date.now();
  const start = dayKey(now - (days - 1) * 864e5);
  const end = dayKey(now);

  const out = await ddb.send(new QueryCommand({
    TableName: TABLE,
    KeyConditionExpression: 'pk = :p AND sk BETWEEN :a AND :b',
    ExpressionAttributeValues: { ':p': 'STATS', ':a': `DAY#${start}`, ':b': `DAY#${end}` },
  }));

  const byDay = {};
  for (const it of out.Items || []) {
    byDay[String(it.sk).slice(4)] = {
      accepted: Number(it.accepted || 0),
      declined: Number(it.declined || 0),
    };
  }

  const series = [];
  for (let i = days - 1; i >= 0; i--) {
    const d = dayKey(now - i * 864e5);
    series.push({ date: d, accepted: byDay[d]?.accepted || 0, declined: byDay[d]?.declined || 0 });
  }

  const total = await ddb.send(new GetCommand({ TableName: TABLE, Key: { pk: 'STATS', sk: 'TOTAL' } }));
  return {
    total: {
      accepted: Number(total.Item?.accepted || 0),
      declined: Number(total.Item?.declined || 0),
    },
    days: series,
  };
}

/* GET /admin/consent/records?days=7&limit=200 — admin only, newest first. */
async function getRecords(event) {
  const qs = event.queryStringParameters || {};
  const days = clampInt(qs.days, 1, MAX_RECORD_DAYS, 7);
  const limit = clampInt(qs.limit, 1, 500, 200);
  const now = Date.now();
  const records = [];

  for (let i = 0; i < days && records.length < limit; i++) {
    const d = dayKey(now - i * 864e5);
    const out = await ddb.send(new QueryCommand({
      TableName: TABLE,
      KeyConditionExpression: 'pk = :p',
      ExpressionAttributeValues: { ':p': `DAY#${d}` },
      ScanIndexForward: false,
      Limit: limit - records.length,
    }));
    for (const it of out.Items || []) {
      records.push({
        consentId: it.consentId,
        ts: it.ts,
        iso: it.iso,
        choice: it.choice,
        policyVersion: it.policyVersion,
        ip: it.ip,
        domain: it.domain,
        page: it.page,
        userAgent: it.userAgent,
      });
    }
  }

  return { records, count: records.length };
}

export async function handler(event) {
  const origin = readHeader(event, 'Origin') || readHeader(event, 'origin');
  const method = event.requestContext?.http?.method || event.httpMethod || 'GET';
  const path = (event.rawPath || event.path || '/').replace(/\/+$/, '') || '/';

  if (method === 'OPTIONS') {
    if (!originAllowed(origin)) return { statusCode: 403, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ error: 'Origin not allowed' }) };
    return respond(200, {}, origin);
  }
  if (!originAllowed(origin)) return respond(403, { error: 'Origin not allowed' }, origin);

  try {
    if (method === 'POST' && path === '/consent') {
      return respond(201, await recordConsent(event, origin), origin);
    }
    if (method === 'GET' && (path === '/admin/consent/stats' || path === '/admin/consent/records')) {
      const auth = await authorizeAdmin(event);
      if (!auth.ok) return respond(403, { error: 'Forbidden: ' + auth.reason }, origin);
      const data = path.endsWith('/stats') ? await getStats(event) : await getRecords(event);
      return respond(200, data, origin);
    }
    return respond(404, { error: 'Not found' }, origin);
  } catch (err) {
    console.error('consent-api error:', err);
    return respond(err.status || 500, { error: err.message }, origin);
  }
}
