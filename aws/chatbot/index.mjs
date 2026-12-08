/**
 * Nexora Chatbot Lambda (Amazon Bedrock Converse — Nova Lite).
 *
 * Quota enforcement:
 * - Reads Authorization: Bearer <token> + X-Nexora-Username headers to key
 *   the per-user quota in nexora-usage (30/day, 10/hour, 5s cooldown).
 * - Anonymous requests fall back to per-IP quota so the Lambda can't be
 *   abused by unauthenticated clients bypassing the JS rate limiter.
 * - Over-quota returns HTTP 429 with { error, reason, retryAfter, bonus }.
 *
 * Rewarded-ad refills:
 * - POST { action: "ad-refill" } after a RevIQ rewarded ad reports
 *   granted: true. Adds AD_REFILL_AMOUNT bonus messages, at most
 *   AD_REFILLS_PER_DAY times per quota key per UTC day.
 * - Bonus messages are spent only once the free hourly/daily allowance is
 *   used up, and expire at the end of the UTC day. The cooldown still applies.
 */

import {
  BedrockRuntimeClient,
  ConverseCommand,
} from "@aws-sdk/client-bedrock-runtime";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";

const client = new BedrockRuntimeClient({ region: "us-east-2" });
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));

const MODEL_ID    = "us.amazon.nova-lite-v1:0";
const USERS_TABLE = process.env.USERS_TABLE || "NexoraUsers";
const USAGE_TABLE = process.env.USAGE_TABLE || "nexora-usage";
const USAGE_TTL_SECONDS = 3 * 24 * 60 * 60;

const FREE_LIMITS = { perDay: 30, perHour: 10, cooldownMs: 5000 };
const AD_REFILL_AMOUNT   = 5;
const AD_REFILLS_PER_DAY = 12;

const CORS = {
  "Content-Type": "application/json",
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Nexora-Username",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function respond(statusCode, body) {
  return { statusCode, headers: CORS, body: JSON.stringify(body) };
}

function readHeader(event, name) {
  const h = event.headers || {};
  return h[name] || h[name.toLowerCase()] || h[name.toUpperCase()] || "";
}

function extractToken(event) {
  const raw = readHeader(event, "Authorization");
  if (!raw) return "";
  const m = String(raw).match(/^Bearer\s+(\S+)$/i);
  return m ? m[1] : String(raw).trim();
}

async function classifyRequest(event) {
  const username = String(readHeader(event, "X-Nexora-Username") || "").trim().toLowerCase();
  const token    = extractToken(event);
  if (username && token) {
    try {
      const user = await ddb.send(new GetCommand({
        TableName: USERS_TABLE,
        Key: { username },
      }));
      const rec = user.Item;
      if (rec && rec.sessionToken === token &&
          (!rec.tokenExpiresAt || Number(rec.tokenExpiresAt) > Date.now())) {
        return { quotaKey: `u#${username}`, username };
      }
    } catch (err) {
      console.warn("auth lookup failed:", err.message);
    }
  }
  const ip = event.requestContext?.http?.sourceIp
    || event.requestContext?.identity?.sourceIp
    || "0.0.0.0";
  return { quotaKey: `ip#${ip}`, username: null };
}

function utcDay(ts)  { return new Date(ts).toISOString().slice(0, 10); }
function utcHour(ts) { return new Date(ts).toISOString().slice(0, 13); }

async function checkAndConsume(quotaKey) {
  const limits = FREE_LIMITS;
  const now = Date.now();
  const day = utcDay(now);
  const hour = utcHour(now);

  const cur = await ddb.send(new GetCommand({
    TableName: USAGE_TABLE,
    Key: { pk: quotaKey, sk: "chatbot" },
  }));
  const item = cur.Item || {};

  const dayCount  = item.day  === day  ? Number(item.dayCount  || 0) : 0;
  const hourCount = item.hour === hour ? Number(item.hourCount || 0) : 0;
  const lastSend  = Number(item.lastSendAt || 0);
  const bonus     = item.bonusDay === day ? Number(item.bonus || 0) : 0;
  const adRefills = item.bonusDay === day ? Number(item.adRefills || 0) : 0;
  const adsLeft   = Math.max(0, AD_REFILLS_PER_DAY - adRefills);

  if (limits.cooldownMs > 0 && now - lastSend < limits.cooldownMs) {
    return {
      allowed: false,
      reason: "cooldown",
      retryAfter: Math.ceil((limits.cooldownMs - (now - lastSend)) / 1000),
      bonus, adsLeft,
    };
  }

  const hourFull = Number.isFinite(limits.perHour) && hourCount >= limits.perHour;
  const dayFull  = Number.isFinite(limits.perDay)  && dayCount  >= limits.perDay;

  // Free allowance used up: spend a bonus message from an ad refill instead.
  if (hourFull || dayFull) {
    if (bonus <= 0) {
      return hourFull && !dayFull
        ? { allowed: false, reason: "hour", retryAfter: 60 * 60, bonus, adsLeft }
        : { allowed: false, reason: "day",  retryAfter: 24 * 60 * 60, bonus, adsLeft };
    }
    await ddb.send(new UpdateCommand({
      TableName: USAGE_TABLE,
      Key: { pk: quotaKey, sk: "chatbot" },
      UpdateExpression: "SET bonus = :b, lastSendAt = :now, expiresAt = :ttl",
      ConditionExpression: "bonusDay = :bd AND bonus = :prev",
      ExpressionAttributeValues: {
        ":b":    bonus - 1,
        ":prev": bonus,
        ":bd":   day,
        ":now":  now,
        ":ttl":  Math.floor(now / 1000) + USAGE_TTL_SECONDS,
      },
    }));
    return { allowed: true, dayCount, hourCount, bonus: bonus - 1, adsLeft };
  }

  await ddb.send(new UpdateCommand({
    TableName: USAGE_TABLE,
    Key: { pk: quotaKey, sk: "chatbot" },
    UpdateExpression:
      "SET #day = :day, dayCount = :dc, #hour = :hour, hourCount = :hc, lastSendAt = :now, expiresAt = :ttl",
    ExpressionAttributeNames: { "#day": "day", "#hour": "hour" },
    ExpressionAttributeValues: {
      ":day":  day,
      ":dc":   dayCount + 1,
      ":hour": hour,
      ":hc":   hourCount + 1,
      ":now":  now,
      ":ttl":  Math.floor(now / 1000) + USAGE_TTL_SECONDS,
    },
  }));

  return { allowed: true, dayCount: dayCount + 1, hourCount: hourCount + 1, bonus, adsLeft };
}

/** Credit AD_REFILL_AMOUNT bonus messages after a rewarded ad, capped at
 *  AD_REFILLS_PER_DAY per quota key per UTC day. */
async function grantAdRefill(quotaKey) {
  const now = Date.now();
  const day = utcDay(now);
  const cur = await ddb.send(new GetCommand({
    TableName: USAGE_TABLE,
    Key: { pk: quotaKey, sk: "chatbot" },
  }));
  const item = cur.Item || {};
  const sameDay   = item.bonusDay === day;
  const bonus     = sameDay ? Number(item.bonus || 0) : 0;
  const adRefills = sameDay ? Number(item.adRefills || 0) : 0;

  if (adRefills >= AD_REFILLS_PER_DAY) {
    return { ok: false, bonus, adsLeft: 0 };
  }

  try {
    await ddb.send(new UpdateCommand({
      TableName: USAGE_TABLE,
      Key: { pk: quotaKey, sk: "chatbot" },
      UpdateExpression: "SET bonusDay = :bd, bonus = :b, adRefills = :r, expiresAt = :ttl",
      // Guard against two refills racing past the daily cap.
      ConditionExpression: sameDay
        ? "bonusDay = :bd AND adRefills = :prev"
        : "attribute_not_exists(bonusDay) OR bonusDay <> :bd",
      ExpressionAttributeValues: {
        ":bd":  day,
        ":b":   bonus + AD_REFILL_AMOUNT,
        ":r":   adRefills + 1,
        ":ttl": Math.floor(now / 1000) + USAGE_TTL_SECONDS,
        ...(sameDay ? { ":prev": adRefills } : {}),
      },
    }));
  } catch (err) {
    if (err.name === "ConditionalCheckFailedException") {
      return { ok: false, retry: true, bonus, adsLeft: Math.max(0, AD_REFILLS_PER_DAY - adRefills) };
    }
    throw err;
  }
  return {
    ok: true,
    bonus: bonus + AD_REFILL_AMOUNT,
    adsLeft: AD_REFILLS_PER_DAY - (adRefills + 1),
  };
}

export const handler = async (event) => {
  const method = event.requestContext?.http?.method || event.httpMethod || 'POST';
  if (method === "OPTIONS") {
    return respond(200, { message: "OK" });
  }

  try {
    let body;
    try {
      body = typeof event.body === "string" ? JSON.parse(event.body) : event.body;
    } catch {
      return respond(400, { error: "Invalid JSON in request body" });
    }

    if (body?.action === "ad-refill") {
      const cls = await classifyRequest(event);
      const r = await grantAdRefill(cls.quotaKey);
      if (!r.ok) {
        return respond(r.retry ? 409 : 429, {
          error: r.retry ? "Please try again." : "You've used all of today's ad refills.",
          bonus: r.bonus,
          adsLeft: r.adsLeft,
        });
      }
      return respond(200, { bonus: r.bonus, adsLeft: r.adsLeft, added: AD_REFILL_AMOUNT });
    }

    if (!body?.messages || !Array.isArray(body.messages)) {
      return respond(400, { error: "Missing or invalid messages array" });
    }

    const cls = await classifyRequest(event);
    let gate;
    try {
      gate = await checkAndConsume(cls.quotaKey);
    } catch (err) {
      if (err.name !== "ConditionalCheckFailedException") throw err;
      // Two sends raced for the same bonus message; treat like the cooldown.
      gate = { allowed: false, reason: "cooldown", retryAfter: 5 };
    }
    if (!gate.allowed) {
      const detail =
        gate.reason === "cooldown" ? `Please wait ${gate.retryAfter}s before sending again.` :
        gate.reason === "hour"     ? "Hourly limit reached." :
                                     "Daily limit reached.";
      return {
        statusCode: 429,
        headers: { ...CORS, "Retry-After": String(gate.retryAfter || 60) },
        body: JSON.stringify({
          error: detail,
          reason: gate.reason,
          retryAfter: gate.retryAfter || 60,
          bonus: gate.bonus ?? 0,
          adsLeft: gate.adsLeft ?? AD_REFILLS_PER_DAY,
        }),
      };
    }

    const systemMessages = [];
    const conversationMessages = [];
    for (const msg of body.messages) {
      if (msg.role === "system") {
        systemMessages.push({ text: msg.content });
      } else {
        conversationMessages.push({
          role: msg.role === "assistant" ? "assistant" : "user",
          content: [{ text: msg.content }],
        });
      }
    }

    const cleanedMessages = enforceAlternation(conversationMessages);
    if (cleanedMessages.length === 0) {
      return respond(400, { error: "No valid conversation messages" });
    }

    const converseInput = {
      modelId: MODEL_ID,
      messages: cleanedMessages,
      inferenceConfig: { maxTokens: 2000, temperature: 0.7, topP: 0.9 },
    };
    if (systemMessages.length > 0) converseInput.system = systemMessages;

    const response = await client.send(new ConverseCommand(converseInput));
    const replyText =
      response.output?.message?.content?.[0]?.text || "No response from model";

    return respond(200, {
      choices: [{ message: { role: "assistant", content: replyText } }],
      dayRemaining: Math.max(0, FREE_LIMITS.perDay - gate.dayCount),
      bonus: gate.bonus ?? 0,
      adsLeft: gate.adsLeft ?? AD_REFILLS_PER_DAY,
    });
  } catch (error) {
    console.error("Error:", error);
    return respond(500, { error: error.message || "Internal server error" });
  }
};

/** Bedrock Converse requires strict user/assistant alternation starting
 *  with user. Merge consecutive same-role turns and drop any leading
 *  assistant. */
function enforceAlternation(messages) {
  if (messages.length === 0) return [];
  const result = [];
  for (const msg of messages) {
    if (result.length === 0) {
      if (msg.role === "user") result.push(msg);
      continue;
    }
    const last = result[result.length - 1];
    if (msg.role === last.role) {
      const existingText = last.content.map((c) => c.text).join("\n");
      const newText = msg.content.map((c) => c.text).join("\n");
      last.content = [{ text: existingText + "\n" + newText }];
    } else {
      result.push(msg);
    }
  }
  return result;
}
