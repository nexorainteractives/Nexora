import crypto from 'node:crypto';
import { BedrockRuntimeClient, ConverseCommand } from '@aws-sdk/client-bedrock-runtime';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand, ScanCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';

const region = process.env.AWS_REGION || 'us-east-2';
const tableName = process.env.TABLE_NAME;
const linksTable = process.env.LINKS_TABLE || 'nexora-linkfinder';
const usersTable = process.env.USERS_TABLE || 'NexoraUsers';
const modelId = process.env.MODEL_ID || 'global.amazon.nova-2-lite-v1:0';
const maxHistory = 24;
const maxMessageLength = 800;
const maxSessionAge = 7 * 24 * 60 * 60;
const FREE_COOLDOWN_MS = 24 * 60 * 60 * 1000;      // 24h for free tier
const PRO_COOLDOWN_MS  = 6 * 60 * 60 * 1000;       // 6h for Pro tier
const FREE_LINK_CAP    = 5;                        // links per cycle (free)
const PRO_LINK_CAP     = 10;                       // links per cycle (pro)
const bedrock = new BedrockRuntimeClient({ region });
const db = DynamoDBDocumentClient.from(new DynamoDBClient({ region }), { marshallOptions: { removeUndefinedValues: true } });

function response(statusCode, body) {
  return { statusCode, headers: { 'content-type': 'application/json', 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type, authorization, x-nexora-username', 'access-control-allow-methods': 'POST,OPTIONS' }, body: JSON.stringify(body) };
}

function readHeader(event, name) {
  const h = event.headers || {};
  return h[name] || h[name.toLowerCase()] || h[name.toUpperCase()] || '';
}

/** Read Authorization + X-Nexora-Username headers, verify against
 *  NexoraUsers, and return true if the session is valid and Pro is
 *  active. Any lookup failure returns false (free-tier default). */
async function isProRequest(event) {
  try {
    const username = String(readHeader(event, 'X-Nexora-Username') || '').trim().toLowerCase();
    const auth = String(readHeader(event, 'Authorization') || '');
    const m = auth.match(/^Bearer\s+(\S+)$/i);
    const token = m ? m[1] : '';
    if (!username || !token) return false;
    const user = await db.send(new GetCommand({ TableName: usersTable, Key: { username } }));
    const rec = user.Item;
    if (!rec || rec.sessionToken !== token) return false;
    if (rec.tokenExpiresAt && Number(rec.tokenExpiresAt) < Date.now()) return false;
    const proExp = Number(rec.proExpiresAt || 0);
    return rec.isPro === true && (!proExp || proExp > Date.now());
  } catch (err) {
    console.warn('isProRequest failed:', err?.message || err);
    return false;
  }
}

function jsonBody(event) {
  try { return JSON.parse(event.body || '{}'); } catch { return {}; }
}

function cleanText(value) {
  return typeof value === 'string' ? value.trim().slice(0, maxMessageLength) : '';
}

function hostOf(value) {
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) ? url.hostname.toLowerCase() : '';
  } catch { return ''; }
}

function validLink(item) {
  if (!item || typeof item !== 'object') return false;
  const host = hostOf(item.url);
  return Boolean(host && typeof item.name === 'string' && item.name.length < 120 && host !== 'localhost' && !host.endsWith('.local'));
}

async function getSession(sessionId) {
  if (!sessionId) return null;
  const result = await db.send(new GetCommand({ TableName: tableName, Key: { pk: `SESSION#${sessionId}`, sk: 'STATE' } }));
  return result.Item || null;
}

async function saveSession(session) {
  await db.send(new PutCommand({ TableName: tableName, Item: { ...session, expiresAt: Math.floor(Date.now() / 1000) + maxSessionAge } }));
}

async function getLinks() {
  const items = [];
  let lastKey;
  do {
    const params = {
      TableName: linksTable,
      FilterExpression: 'begins_with(linkId, :prefix) AND (attribute_not_exists(#s) OR #s = :active)',
      ExpressionAttributeNames: { '#s': 'status' },
      ExpressionAttributeValues: { ':prefix': 'link#', ':active': 'active' },
      Limit: 500,
    };
    if (lastKey) params.ExclusiveStartKey = lastKey;
    const result = await db.send(new ScanCommand(params));
    items.push(...(result.Items || []));
    lastKey = result.LastEvaluatedKey;
    if (items.length >= 500) break;
  } while (lastKey);
  return items.filter(validLink);
}

function blockedSet(context) {
  return new Set((Array.isArray(context?.blockedHosts) ? context.blockedHosts : []).map(value => String(value).toLowerCase()));
}

function matchesBlockedHost(host, blocked) {
  return [...blocked].some(value => host === value || host.endsWith(`.${value}`) || (!value.includes('.') && host.split('.').some(label => label === value)));
}

function candidatesFor(links, context) {
  const blocked = blockedSet(context);
  const excluded = new Set((Array.isArray(context?.excludedHosts) ? context.excludedHosts : []).map(value => String(value).toLowerCase()));
  const requestedStrictness = Number(context?.strictness) || 0;
  const requestedBlockers = new Set((Array.isArray(context?.blockers) ? context.blockers : []).map(value => String(value).toLowerCase()));
  return links.filter(link => {
    const host = hostOf(link.url);
    const blockers = Array.isArray(link.blockers) ? link.blockers.map(value => String(value).toLowerCase()) : [];
    const strictnessMatch = !requestedStrictness || Number(link.strictnessMax || link.strictness || 0) >= requestedStrictness;
    const blockerMatch = !requestedBlockers.size || [...requestedBlockers].every(value => blockers.includes(value));
    return !matchesBlockedHost(host, blocked) && !matchesBlockedHost(host, excluded) && !blockers.some(value => blocked.has(value)) && strictnessMatch && blockerMatch;
  }).slice(0, 20);
}

function parseModelResult(text) {
  try {
    const match = String(text).match(/\{[\s\S]*\}/);
    return match ? JSON.parse(match[0]) : {};
  } catch { return {}; }
}

const blockerAliases = [
  { id: 'fortiguard', patterns: [/fortiguard/i, /forti\s*guard/i, /fortinet/i] },
  { id: 'lightspeed', patterns: [/lightspeed/i, /light\s*speed/i, /lspeed/i] },
  { id: 'palo alto', patterns: [/palo\s*alto/i] },
  { id: 'blocksi web', patterns: [/blocksi\s*web/i] },
  { id: 'blocksi ai', patterns: [/blocksi\s*ai/i, /blocksi(?!\s*web)/i] },
  { id: 'linewize', patterns: [/linewize/i, /line\s*wize/i, /family\s*zone/i] },
  { id: 'cisco umbrella', patterns: [/cisco/i, /umbrella/i] },
  { id: 'securly', patterns: [/securly/i, /securely(?=\s*(?:filter|block|school))/i] },
  { id: 'goguardian', patterns: [/goguardian/i, /go\s*guardian/i, /go\s*g[au]{1,2}r?[du]?[aid]{1,3}n/i, /gogardian/i, /gogaurdian/i, /garudian/i, /gog\w*ard/i, /guardian(?=.*(?:school|filter|block))/i] },
  { id: 'lanschool', patterns: [/lanschool/i, /lan\s*school/i] },
  { id: 'contentkeeper', patterns: [/content\s*keeper/i] },
  { id: 'aristotlek12', patterns: [/aristotle/i] },
  { id: 'senso cloud', patterns: [/senso/i] },
  { id: 'deledao', patterns: [/deledao/i] },
  { id: 'iboss', patterns: [/iboss/i, /i\s*boss/i] },
  { id: 'sophos', patterns: [/sophos/i] },
  { id: 'barracuda', patterns: [/barracuda/i] },
  { id: 'qustodio', patterns: [/qustodio/i, /custodio/i] },
  { id: 'dns filter', patterns: [/dns\s*filter/i, /dnsfilter/i] },
];

function detectBlockers(message) {
  const found = new Set();
  for (const entry of blockerAliases) {
    if (entry.patterns.some(pattern => pattern.test(message))) found.add(entry.id);
  }
  return [...found];
}

const fallbackSignatures = [
  'to find you a working link i need to know',
  'which filter does your school use',
  'i do not have any unused approved links',
  'tell me anything else you know about what is blocked',
  'tell me which blocker you use and how strict',
  'how strict is the network from 1',
  'ngl i dont have a link that fits',
  'lmk anything else thats blocked',
];

const offTopicPatterns = [
  /^(fuck|fuk|fck|bitch|shit|damn|asshole|dick|cunt|nigg|whore|slut|retard)\b/i,
  /\b(homework|essay|assignment|answer|solve|write|calculate|translate|summariz)/i,
  /\b(joke|meme|riddle|story|poem|rap)\b/i,
  /\b(you gay|kys|kill yourself|die|sucks|stupid ai|dumb ai)\b/i,
];

const onTopicPatterns = [
  /\b(link|mirror|proxy|unblock|block|filter|strict|school|network|worked|didn'?t work|another|next|try|send|give me a|bypass)\b/i,
  /^\s*[1-5]\s*$/,
  /^(idk|nah|dunno|any|whatever|sure|ok|okay|yes|yea|yeah|no|nope|please|go|hi|hey|yo|hello|hola|thx|thanks|ty)[!. ?]*$/i,
];

function classifyMessage(message, context, hasBlocker, hasStrictness) {
  const trimmed = message.trim();
  if (!trimmed) return 'on';
  if (onTopicPatterns.some(pattern => pattern.test(trimmed))) return 'on';
  if (detectBlockers(trimmed).length > 0) return 'on';
  if (offTopicPatterns.some(pattern => pattern.test(trimmed))) return 'off';
  if ((hasBlocker || hasStrictness) && trimmed.length < 40) return 'on';
  return 'off';
}

function stripFallbackHistory(history) {
  return history.filter(item => {
    if (item.role !== 'assistant') return true;
    const content = String(item.content || '').toLowerCase();
    return !fallbackSignatures.some(signature => content.includes(signature));
  });
}

async function askModel(message, history, candidates, context) {
  const hasBlocker = Array.isArray(context.blockers) && context.blockers.length > 0;
  const hasStrictness = Number(context.strictness) > 0;
  const missing = !hasBlocker && !hasStrictness ? 'you have neither the filter name nor strictness yet. ask for both in one short line.' : !hasBlocker ? 'you have strictness but no filter yet. ask for the filter name only, dont ask about strictness again.' : !hasStrictness ? `you know their filter is ${context.blockers.join(', ')} but no strictness yet. ask them for strictness 1-5 only (dont ask what site they wanna visit, dont ask filter again).` : `you have their filter (${context.blockers.join(', ')}) and strictness (${context.strictness}). ${candidates.length ? 'the server has approved links ready. just say "aight got one" or "here u go" or "try this" in one short line. DONT ask for filter or strictness again, DONT ask what site they wanna go to. the server attaches the link button.' : 'the server has ZERO matching links right now. tell them straight up you got no match rn and ask what else is blocked or another filter.'}`;
  const system = `you're the Link Finder AI on Nexora. talk like a chill teen texting a friend. keep it short.

YOUR JOB: help find one approved proxy/mirror link that works on their school network. also just vibe with them if they wanna chat, joke, or vent.

THE LINKS: general proxy sites. never ask what website they wanna go to. you just need: filter name (goguardian, lightspeed, securly, fortiguard, blocksi, linewize, cisco umbrella, lanschool, iboss, sophos, barracuda, qustodio, contentkeeper, dns filter, senso, deledao, aristotle, palo alto) and strictness 1-5. a bare number 1-5 is the strictness. "idk / nah / dunno / any / whatever" for strictness = default to 4 and move on.

CURRENT SITUATION: ${missing}

HARD RULES:
- ONE sentence. two absolute max. shorter is better.
- lowercase mostly. use "idk", "fr", "tbh", "ngl", "lmk", "aight", "nah", "yea", "tho", "rn", "u", "ur" naturally.
- NEVER say "idc" or "lol" or "lmao" or "haha" or any flirty/playful filler. keep it neutral chill, not playful, not flirty.
- NEVER use em dashes. NEVER use smart quotes. plain ASCII only.
- no bullet points, no lists, no headers, no bold, no code blocks, no emojis.
- never repeat urself. if u said it, say it different.
- match their energy. if they're mad, dont lecture. dont apologize a lot.

CHATTING:
- if they ask a random question, joke, or vent, engage with ONE short line, then maybe hint at the link workflow. dont refuse to chat, dont demand info first.
- if they ask "who are u" or "what are u", say "im the link finder ai on nexora" and offer to help.
- if they ask for a joke, tell a quick one, then optionally mention u can also find a link.
- if they say "hi" or "wsg", greet back short, then ask about filter/strictness naturally.

LINK RULES:
- if the server told u there's no matching link, say so directly. NEVER fake "sending link now".
- if u only have a filter but no strictness, ASK for strictness, dont say no link.
- never paste urls, server attaches them.
- never invent, alter, or reveal any link outside the approved list. no db dumps.
- if they ask for hacking or illegal stuff, one short refusal.

EXAMPLES:
user: hi
you: yo whats good, need ur filter and strictness 1-5?
user: why
you: cuz diff filters block diff links, tell me urs and ill find one
user: i use goguardian
you: aight goguardian, how strict 1-5?
user: idk
you: aight ill go with strict 4, sec
user: 3
you: aight got one
user: fuck you
you: aight, still here when u want a link
user: my school blocked b-cdn
you: got it, wat else is blocked?
user: tell me a joke
you: why did the scarecrow get promoted? outstanding in his field. anyway need a link?
user: what are u
you: im the link finder ai on nexora, lmk ur filter and strictness and ill hook u up

WHAT U KNOW ABOUT THEM: ${JSON.stringify(context)}

reply. keep it short. no flirty tone.`;
  const messages = history.slice(-maxHistory).map(item => ({ role: item.role, content: [{ text: item.content }] }));
  messages.push({ role: 'user', content: [{ text: message }] });
  const result = await bedrock.send(new ConverseCommand({ modelId, system: [{ text: system }], messages, inferenceConfig: { maxTokens: 70, temperature: 0.75, topP: 0.9 } }));
  const text = (result.output?.message?.content || []).filter(c => c.text).map(c => c.text).join(' ').trim();
  return text;
}

function sanitizeReply(reply) {
  if (typeof reply !== 'string') return '';
  let cleaned = reply;
  const paramMatch = cleaned.match(/<__parameter=reply>([\s\S]*?)(?:<\/__parameter>|<__parameter=|$)/i);
  if (paramMatch) cleaned = paramMatch[1];
  cleaned = cleaned.replace(/<\/?(?:tools?|__function|__parameter)[^>]*>/gi, '');
  cleaned = cleaned.replace(/\{[\s\S]*?"(?:reply|intent|candidateIndex)"[\s\S]*?\}\s*$/g, '');
  cleaned = cleaned.replace(/```[\s\S]*?```/g, '');
  cleaned = cleaned.replace(/https?:\/\/\S+/gi, '');
  cleaned = cleaned.replace(/[\u2014\u2013]/g, ',');
  cleaned = cleaned.replace(/[\u2018\u2019]/g, "'");
  cleaned = cleaned.replace(/[\u201C\u201D]/g, '"');
  cleaned = cleaned.replace(/[,]?\s*\b(lol|lmao|lmfao|haha|hehe|idc)\b[,.!]*/gi, '');
  cleaned = cleaned.replace(/ ?, ?/g, ', ');
  cleaned = cleaned.replace(/\s+/g, ' ');
  cleaned = cleaned.replace(/\n{3,}/g, '\n\n');
  if (/generated text has been blocked|content filters|i can'?t (?:help|assist) with/i.test(cleaned)) return '';
  return cleaned.trim();
}

function contextualFallback(intent, context, candidates) {
  const hasBlocker = Array.isArray(context.blockers) && context.blockers.length > 0;
  const hasStrictness = Number(context.strictness) > 0;
  if (intent === 'unsafe') return 'nah cant help w that. ask about a school link tho.';
  if (intent === 'off_topic') return 'lmk what filter ur school uses so i can hook u up.';
  if (intent === 'report') return 'got it, saved.';
  if (!candidates.length && (hasBlocker || hasStrictness)) return 'ngl i dont have a link that fits rn. what else is blocked?';
  if (!hasBlocker && !hasStrictness) return 'whats ur school filter? (goguardian, lightspeed, securly, etc) and how strict, 1-5';
  if (!hasBlocker) return 'which filter tho? goguardian, lightspeed, securly, fortiguard, blocksi?';
  if (!hasStrictness) return `aight ${context.blockers.join(' + ')}. how strict, 1-5?`;
  return 'lmk anything else thats blocked and ill keep lookin.';
}

function blockedValues(message) {
  const lower = message.toLowerCase();
  const stopwords = new Set(['for', 'me', 'my', 'the', 'a', 'an', 'it', 'is', 'all', 'you', 'this', 'that', 'these', 'those', 'and', 'or', 'but', 'if', 'when', 'up', 'out', 'in', 'on', 'to', 'at', 'from', 'by', 'of', 'with', 'as', 'so', 'not', 'no', 'yes', 'be', 'been', 'was', 'were', 'are', 'am', 'do', 'does', 'did', 'have', 'has', 'had', 'will', 'would', 'could', 'should', 'can', 'may', 'might', 'must', 'shall', 'here', 'there', 'now', 'then', 'still', 'also', 'link', 'links', 'site', 'sites', 'school', 'network', 'filter', 'filters', 'admin', 'they', 'we', 'us', 'thing', 'things', 'stuff', 'everything', 'anything', 'nothing', 'something', 'them', 'him', 'her', 'his', 'their', 'our', 'your', 'yours', 'mine']);  const results = new Set();
  const strictPatterns = [
    /(?:blocked|blocks|doesn['\u2019]?t work|not working|won['\u2019]?t open|can'?t use|cant use|filters? out)\s+(?:for me\s+|is\s+|are\s+|out\s+)?([a-z0-9][a-z0-9-]{1,}(?:\.[a-z0-9-]+)*)/g,
    /([a-z0-9][a-z0-9-]{1,}(?:\.[a-z0-9-]+)*)\s+(?:is|are|got|being|gets|just)\s+(?:blocked|filtered|banned|censored|broken|down)/g,
    /([a-z0-9][a-z0-9-]{1,}(?:\.[a-z0-9-]+)*)\s+(?:doesn['\u2019]?t\s+work|isn'?t\s+working|not\s+working|wont\s+open|won['\u2019]?t\s+open|didn['\u2019]?t\s+work|is\s+broken|is\s+blocked|got\s+blocked|got\s+banned|got\s+filtered|is\s+not\s+(?:gonna|going to)\s+work|won['\u2019]?t\s+work|wont\s+work|ain'?t\s+work)/g,
    /(?:blocks?|blocked|banned|filters?|filtered)\s+(?:me\s+from\s+|for\s+|out\s+|off\s+)?([a-z0-9][a-z0-9-]{1,}(?:\.[a-z0-9-]+)*)/g,
    /\b(?:cant|can'?t|couldnt|couldn'?t)\s+(?:access|get|open|use|reach|load|visit)\s+([a-z0-9][a-z0-9-]{1,}(?:\.[a-z0-9-]+)*)/g,
    /\b(?:avoid|skip|no more|not another|no other|stop\s+(?:giving|showing|sending)(?:\s+me)?)\s+([a-z0-9][a-z0-9-]{1,}(?:\.[a-z0-9-]+)*)/g,
    /\bthe\s+([a-z0-9][a-z0-9-]{1,}(?:\.[a-z0-9-]+)*)\s+(?:ones?|links?|mirrors?|sites?|hosts?)\s+(?:dont|doesn'?t|didn'?t|are\s+not|arent|ain'?t)\s+(?:work|open|help|help|working|blocked)/g,
  ];
  for (const pattern of strictPatterns) {
    let match;
    while ((match = pattern.exec(lower))) {
      const value = match[1];
      if (value && value.length > 2 && !stopwords.has(value) && /[a-z]/.test(value)) results.add(value);
    }
  }
  const failureSignal = /\b(block|blocked|blocks|banned|filtered?|filters|censored|broken|down|not\s+gonna|not\s+going|dont\s+work|doesn'?t\s+work|didn'?t\s+work|isn'?t\s+work|not\s+work|wont\s+work|won'?t\s+work|wont\s+open|won'?t\s+open|cant\s+use|can'?t\s+use|cant\s+open|can'?t\s+open|avoid|skip|stop|no\s+more|not\s+another|no\s+other|no\s+another)\b/i.test(lower);
  const noHostSignal = /\bno\s+([a-z0-9]+[-.][a-z0-9][a-z0-9.-]*)/i.exec(lower);
  const hasSignal = failureSignal || noHostSignal;
  if (hasSignal) {
    const hostTokenRe = /\b([a-z0-9][a-z0-9]*(?:[-.][a-z0-9][a-z0-9-]*)+)\b/g;
    let m;
    while ((m = hostTokenRe.exec(lower))) {
      const value = m[1];
      if (value.length < 3) continue;
      if (stopwords.has(value)) continue;
      if (!/[a-z]/.test(value)) continue;
      results.add(value);
    }
  }
  return [...results];
}

function unblockSignal(message) {
  return /\b(nvm|nevermind|actually|jk|jokin|joking|kidding|was\s+joking|i\s+lied|didn'?t\s+mean|isn'?t\s+blocked|works\s+now|works\s+actually|actually\s+works|actually\s+isn'?t|unblock|un-block|remove\s+from\s+blocked|it'?s\s+fine|its\s+fine|its\s+not\s+blocked|it'?s\s+not\s+blocked|i\s+said\s+it\s+wasn'?t|it\s+wasn'?t|it\s+isn'?t|it\s+isnt|it\s+wasnt|it\s+works|works\s+tho|it\s+opens?|open(?:s|ed)?\s+fine)\b/i.test(message);
}

function unblockValues(message) {
  if (!unblockSignal(message)) return [];
  const lower = message.toLowerCase();
  const stopwords = new Set(['for', 'me', 'my', 'the', 'a', 'an', 'it', 'is', 'all', 'you', 'this', 'that', 'these', 'those', 'and', 'or', 'but', 'if', 'when', 'up', 'out', 'in', 'on', 'to', 'at', 'from', 'by', 'of', 'with', 'as', 'so', 'not', 'no', 'yes', 'be', 'been', 'was', 'were', 'are', 'am', 'do', 'does', 'did', 'have', 'has', 'had', 'will', 'would', 'could', 'should', 'can', 'may', 'might', 'must', 'shall', 'here', 'there', 'now', 'then', 'still', 'also', 'link', 'links', 'site', 'sites', 'school', 'network', 'filter', 'filters', 'admin', 'they', 'we', 'us', 'thing', 'things', 'stuff', 'everything', 'anything', 'nothing', 'something', 'them', 'him', 'her', 'his', 'their', 'our', 'your', 'yours', 'mine']);
  const results = new Set();
  const hostTokenRe = /\b([a-z0-9][a-z0-9]*(?:[-.][a-z0-9][a-z0-9-]*)+)\b/g;
  let m;
  while ((m = hostTokenRe.exec(lower))) {
    const value = m[1];
    if (value.length < 3) continue;
    if (stopwords.has(value)) continue;
    if (!/[a-z]/.test(value)) continue;
    results.add(value);
  }
  return [...results];
}

function extractStrictness(message, hasBlockerAlready, blockerMentionedNow) {
  const trimmed = message.trim();
  const bare = /^\s*([1-5])\s*(?:\/\s*5)?\s*[!.]*\s*$/.exec(trimmed);
  if (bare) return Number(bare[1]);
  const ishMatch = trimmed.match(/\b([1-5])[-\s]?ish\b/i);
  if (ishMatch) return Number(ishMatch[1]);
  const strictCtx = trimmed.match(/(?:strictness|strict|level|lvl|hard|filter|difficulty)\s*(?:of|is|=|:|at|around|about)??\s*([1-5])\b/i);
  if (strictCtx) return Number(strictCtx[1]);
  const range = trimmed.match(/\b([1-5])\s*(?:-|or|to|,|and|\/)\s*([1-5])\b/);
  if (range) return Math.max(Number(range[1]), Number(range[2]));
  const modifier = trimmed.match(/(?:maybe|prolly|probably|around|about|like|say|imo|guess|its|it'?s|a)\s*([1-5])(?:\s|ish|$|\W)/i);
  if (modifier) return Number(modifier[1]);
  if (/very strict|extremely strict|super strict|really strict|locked down|max(?:imum)? strict|craz(?:y|ily) strict|tight/i.test(trimmed)) return 5;
  if (/\bpretty strict\b/i.test(trimmed)) return 4;
  if (/\b(medium|mid|middle|normal|average|moderate)\s+strict|strict.*(medium|mid|normal|moderate)/i.test(trimmed)) return 3;
  if (/\bstrict\b/i.test(trimmed)) return 4;
  if (/\b(relaxed|loose|light|chill|easy|mild|weak|barely)\b/i.test(trimmed)) return 2;
  if (blockerMentionedNow) {
    const looseDigit = trimmed.match(/\b([1-5])\b/);
    if (looseDigit) return Number(looseDigit[1]);
  }
  if (hasBlockerAlready && /^(idk|i\s*don'?t\s*know|nah|not sure|no idea|whatever|any|dunno)[!. ?]*$/i.test(trimmed)) return 4;
  return 0;
}

async function handleChat(body, isPro) {
  const cooldownMs = isPro ? PRO_COOLDOWN_MS : FREE_COOLDOWN_MS;
  const cooldownLabel = isPro ? '6h' : '24h';
  const linkCap = isPro ? PRO_LINK_CAP : FREE_LINK_CAP;
  const message = cleanText(body.message);
  if (!message) return response(400, { error: 'Message is required.' });
  const sessionId = typeof body.sessionId === 'string' && /^[a-zA-Z0-9_-]{12,80}$/.test(body.sessionId) ? body.sessionId : crypto.randomBytes(18).toString('base64url');
  const existing = await getSession(sessionId);
  const now = Date.now();
  if (existing?.cooldownUntil > now) return response(200, { sessionId, context: existing.context || {}, cooldownUntil: existing.cooldownUntil, cooldownReason: existing.cooldownReason || 'cap', linksUsed: Number(existing.linksUsed || 0), linkCap, tier: isPro ? 'pro' : 'free', reply: `chill, ur on cooldown for ${Math.ceil((existing.cooldownUntil - now) / 60000)} more min.` });
  // Cooldown expired: reset link counter for the new cycle.
  const priorLinksUsed = ((existing?.cooldownUntil || 0) > 0 && (existing?.cooldownUntil || 0) <= now) ? 0 : Number(existing?.linksUsed || 0);
  if ((existing?.messageCount || 0) >= 40) {
    const cooldownUntil = now + 5 * 60 * 60 * 1000;
    await saveSession({ pk: `SESSION#${sessionId}`, sk: 'STATE', context: existing?.context || {}, history: existing?.history || [], messageCount: existing?.messageCount || 0, cooldownUntil });
    return response(200, { sessionId, context: existing?.context || {}, cooldownUntil, reply: 'aight thats enough for one session. come back later fr.' });
  }
  if (body.event === 'link_worked' || body.event === 'link_failed') {
    const context = { ...(existing?.context || {}), ...(body.context && typeof body.context === 'object' ? body.context : {}) };
    if (body.event === 'link_failed' && typeof body.host === 'string' && hostOf(`https://${body.host}`)) context.blockedHosts = [...new Set([...(context.blockedHosts || []), body.host.toLowerCase()])].slice(-100);
    const cooldownUntil = body.event === 'link_worked' ? now + cooldownMs : 0;
    const cooldownReason = body.event === 'link_worked' ? 'worked' : null;
    const reply = body.event === 'link_worked' ? `sick, glad it worked. link search is off for ${cooldownLabel}.` : 'aight ill skip that host and keep looking.';
    await saveSession({ pk: `SESSION#${sessionId}`, sk: 'STATE', context, history: [...(existing?.history || []), { role: 'user', content: message }, { role: 'assistant', content: reply }].slice(-maxHistory), messageCount: (existing?.messageCount || 0) + 1, cooldownUntil, cooldownReason, linksUsed: body.event === 'link_worked' ? 0 : priorLinksUsed });
    return response(200, { sessionId, context, cooldownUntil, cooldownReason, reply, linksUsed: body.event === 'link_worked' ? 0 : priorLinksUsed, linkCap, tier: isPro ? 'pro' : 'free' });
  }
  const context = existing?.context && typeof existing.context === 'object' ? existing.context : (body.context && typeof body.context === 'object' ? body.context : {});
  const mentionedBlockers = detectBlockers(message);
  const priorHasBlocker = (Array.isArray(context.blockers) && context.blockers.length > 0) || mentionedBlockers.length > 0;
  const resolvedStrictness = extractStrictness(message, priorHasBlocker, mentionedBlockers.length > 0);
  const newlyBlocked = blockedValues(message);
  const newlyUnblocked = unblockValues(message);
  const priorBlockedHosts = Array.isArray(context.blockedHosts) ? context.blockedHosts : [];
  let updatedBlockedHosts = priorBlockedHosts.slice();
  if (newlyBlocked.length) updatedBlockedHosts = [...new Set([...updatedBlockedHosts, ...newlyBlocked])];
  if (newlyUnblocked.length) updatedBlockedHosts = updatedBlockedHosts.filter(host => !newlyUnblocked.includes(host.toLowerCase()));
  else if (unblockSignal(message) && !newlyBlocked.length && updatedBlockedHosts.length) updatedBlockedHosts = updatedBlockedHosts.slice(0, -1);
  const learnedContext = { ...context, ...(resolvedStrictness ? { strictness: resolvedStrictness } : {}), ...(mentionedBlockers.length ? { blockers: [...new Set([...(context.blockers || []), ...mentionedBlockers])] } : {}), blockedHosts: updatedBlockedHosts.slice(-100) };
  const history = Array.isArray(existing?.history) ? stripFallbackHistory(existing.history.filter(item => item && ['user', 'assistant'].includes(item.role) && typeof item.content === 'string')).slice(-maxHistory) : [];
  const links = await getLinks();
  const candidates = candidatesFor(links, learnedContext);
  let modelReply = '';
  try { modelReply = await askModel(message, history, candidates, learnedContext); } catch (error) { console.error('askModel_failed', error?.name || 'Error', error?.message || String(error)); }
  const hasBlocker = Array.isArray(learnedContext.blockers) && learnedContext.blockers.length > 0;
  const hasStrictness = Number(learnedContext.strictness) > 0;
  const messageClass = classifyMessage(message, learnedContext, hasBlocker, hasStrictness);
  const priorOffTopicStreak = Number(existing?.offTopicStreak) || 0;
  const offTopicStreak = messageClass === 'off' ? priorOffTopicStreak + 1 : 0;
  if (offTopicStreak >= 6) {
    const totalOffTopic = (Number(existing?.totalOffTopic) || 0) + 1;
    const hours = Math.min(12, 1 + Math.floor(totalOffTopic / 2));
    const cooldownUntil = now + hours * 60 * 60 * 1000;
    const reply = `aight ur way off topic. taking a ${hours}h break. come back when u wanna find a link fr.`;
    await saveSession({ pk: `SESSION#${sessionId}`, sk: 'STATE', context: learnedContext, history: [...history, { role: 'user', content: message }, { role: 'assistant', content: reply }].slice(-maxHistory), messageCount: (existing?.messageCount || 0) + 1, cooldownUntil, offTopicStreak: 0, totalOffTopic });
    return response(200, { sessionId, context: learnedContext, cooldownUntil, reply, links: [], reportId: null });
  }
  const cleanedReply = sanitizeReply(cleanText(modelReply));
  const trimmedMessage = message.trim();
  const userWantsLink = /\b(link|mirror|proxy|unblock|try|another|next|send|give me|new one|different|hit me)\b/i.test(message) || /^(idk|nah|dunno|any|whatever|sure|ok|okay|yes|yea|yeah|go|please|k)[!. ?]*$/i.test(trimmedMessage) || /^[1-5]\s*$/.test(trimmedMessage) || /^[?!.\s]{1,6}$/.test(trimmedMessage);
  const userIsClearlyChatting = /^(hi|hey|yo|wsg|hola|bye|thx|thanks|thank u|ty|who r u|who are you|what are you|tell me a joke)[!. ?]*$/i.test(trimmedMessage);
  const replyPromisesLink = /\b(sending|here'?s one|try this|check this|got one|hooking you up|got you|below|attached|comin(?:g)? (?:right )?up|lemme send|lemme grab|one sec)\b/i.test(cleanedReply);
  const contextReady = hasBlocker && hasStrictness && candidates.length > 0;
  const shouldAttachLink = contextReady && !userIsClearlyChatting && (userWantsLink || replyPromisesLink || messageClass === 'on' || resolvedStrictness > 0 || mentionedBlockers.length > 0);
  const chosen = shouldAttachLink ? candidates[0] : null;
  const nextContext = { ...learnedContext, excludedHosts: Array.isArray(learnedContext.excludedHosts) ? learnedContext.excludedHosts : [] };
  if (chosen && !nextContext.excludedHosts.includes(hostOf(chosen.url))) nextContext.excludedHosts = [...nextContext.excludedHosts, hostOf(chosen.url)].slice(-100);
  let reply = cleanedReply || contextualFallback('setup', learnedContext, candidates);
  const replyDeniesLink = /\b(sorry|nah,?\s+(?:rn|tho|got|no)?|no more|don'?t got|don'?t have|no match|no link|no other|ain'?t got|got nothing|got none|nothin(?:g)?\s+(?:else|for|rn))\b/i.test(cleanedReply);
  if (chosen && replyDeniesLink) reply = 'aight try this one';
  if (!chosen && replyPromisesLink) {
    if (!hasBlocker && !hasStrictness) reply = 'lmk ur filter and strictness 1-5 first';
    else if (!hasBlocker) reply = `strict ${learnedContext.strictness} got it, whats ur filter tho? goguardian, lightspeed, etc?`;
    else if (!hasStrictness) reply = `aight ${learnedContext.blockers.join(' + ')}, whats ur strictness 1-5?`;
    else if (candidates.length === 0) reply = 'ngl i dont got a link that fits rn. lmk what else is blocked or another filter?';
  }
  const historyEntry = cleanedReply || !chosen ? [{ role: 'user', content: message }, { role: 'assistant', content: reply }] : [{ role: 'user', content: message }];
  const nextLinksUsed = priorLinksUsed + (chosen ? 1 : 0);
  const capReached = nextLinksUsed >= linkCap;
  const nextCooldownUntil = capReached ? now + cooldownMs : 0;
  const nextCooldownReason = capReached ? 'cap' : null;
  await saveSession({ pk: `SESSION#${sessionId}`, sk: 'STATE', context: nextContext, history: [...history, ...historyEntry].slice(-maxHistory), messageCount: (existing?.messageCount || 0) + 1, cooldownUntil: nextCooldownUntil, cooldownReason: nextCooldownReason, linksUsed: capReached ? 0 : nextLinksUsed, offTopicStreak, totalOffTopic: Number(existing?.totalOffTopic) || 0 });
  return response(200, { sessionId, context: nextContext, reply, links: chosen ? [chosen] : [], reportId: chosen ? crypto.randomUUID() : null, linksUsed: nextLinksUsed, linkCap, tier: isPro ? 'pro' : 'free', cooldownUntil: nextCooldownUntil, cooldownReason: nextCooldownReason });
}

async function handleReport(body, isPro) {
  const cooldownMs = isPro ? PRO_COOLDOWN_MS : FREE_COOLDOWN_MS;
  const cooldownLabel = isPro ? '6h' : '24h';
  const sessionId = typeof body.sessionId === 'string' ? body.sessionId : '';
  const session = await getSession(sessionId);
  if (!session) return response(400, { error: 'Session not found.' });
  const worked = body.verdict === 'worked';
  const cooldownUntil = worked ? Date.now() + cooldownMs : 0;
  const cooldownReason = worked ? 'worked' : null;
  const context = { ...(session.context || {}) };
  if (!worked && typeof body.host === 'string') context.blockedHosts = [...new Set([...(context.blockedHosts || []), body.host.toLowerCase()])].slice(-100);
  await saveSession({ ...session, context, cooldownUntil, cooldownReason, linksUsed: worked ? 0 : Number(session.linksUsed || 0) });
  return response(200, { sessionId, context, cooldownUntil, cooldownReason, reply: worked ? `sick, glad it worked. link search is off for ${cooldownLabel}.` : 'aight ill skip that host and keep looking.', tier: isPro ? 'pro' : 'free' });
}

export async function handler(event) {
  if (event.requestContext?.http?.method === 'OPTIONS') return response(204, {});
  const path = event.rawPath || event.path || '';
  const body = jsonBody(event);
  const isPro = await isProRequest(event);
  if (path.endsWith('/chat')) return handleChat(body, isPro);
  if (path.endsWith('/report')) return handleReport(body, isPro);
  return response(404, { error: 'Not found.' });
}