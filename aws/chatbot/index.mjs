/**
 * Nexora Chatbot Lambda (Amazon Bedrock Converse — Nova Lite).
 *
 * PRO TIER enforcement (added 2026-09-22):
 * - Reads Authorization: Bearer <token> + X-Nexora-Username headers
 * - Verifies the session token against NexoraUsers; determines isPro
 * - Applies per-user quota in nexora-usage:
 *     free: 30/day, 10/hour, 5s cooldown
 *     pro : 250/day, no hourly cap, no cooldown
 * - Anonymous requests fall back to per-IP quota at the free tier so the
 *   Lambda can't be abused by unauthenticated clients bypassing the JS
 *   rate limiter in chatbot.html.
 * - Over-quota returns HTTP 429 with { error, retryAfter, tier }.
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

const TIER_LIMITS = {
  free: { perDay: 30,  perHour: 10,       cooldownMs: 5000 },
  pro:  { perDay: 250, perHour: Infinity, cooldownMs: 0    },
};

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
        const proExp = Number(rec.proExpiresAt || 0);
        const isPro = rec.isPro === true && (!proExp || proExp > Date.now());
        return { tier: isPro ? "pro" : "free", quotaKey: `u#${username}`, username };
      }
    } catch (err) {
      console.warn("auth lookup failed:", err.message);
    }
  }
  const ip = event.requestContext?.http?.sourceIp
    || event.requestContext?.identity?.sourceIp
    || "0.0.0.0";
  return { tier: "free", quotaKey: `ip#${ip}`, username: null };
}

function utcDay(ts)  { return new Date(ts).toISOString().slice(0, 10); }
function utcHour(ts) { return new Date(ts).toISOString().slice(0, 13); }

async function checkAndConsume(quotaKey, tier) {
  const limits = TIER_LIMITS[tier] || TIER_LIMITS.free;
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

  if (limits.cooldownMs > 0 && now - lastSend < limits.cooldownMs) {
    return {
      allowed: false,
      reason: "cooldown",
      retryAfter: Math.ceil((limits.cooldownMs - (now - lastSend)) / 1000),
    };
  }
  if (Number.isFinite(limits.perHour) && hourCount >= limits.perHour) {
    return { allowed: false, reason: "hour", retryAfter: 60 * 60 };
  }
  if (Number.isFinite(limits.perDay) && dayCount >= limits.perDay) {
    return { allowed: false, reason: "day", retryAfter: 24 * 60 * 60 };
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

  return { allowed: true, dayCount: dayCount + 1, hourCount: hourCount + 1 };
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

    if (!body?.messages || !Array.isArray(body.messages)) {
      return respond(400, { error: "Missing or invalid messages array" });
    }

    const cls = await classifyRequest(event);
    const gate = await checkAndConsume(cls.quotaKey, cls.tier);
    if (!gate.allowed) {
      const upsell = cls.tier === "free"
        ? " Nexora Pro raises the daily cap to 250 and removes the cooldown."
        : "";
      const detail =
        gate.reason === "cooldown" ? `Please wait ${gate.retryAfter}s before sending again.` :
        gate.reason === "hour"     ? "Hourly limit reached." :
                                     "Daily limit reached.";
      return {
        statusCode: 429,
        headers: { ...CORS, "Retry-After": String(gate.retryAfter || 60) },
        body: JSON.stringify({
          error: detail + upsell,
          reason: gate.reason,
          tier: cls.tier,
          retryAfter: gate.retryAfter || 60,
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
      tier: cls.tier,
      dayRemaining: Number.isFinite(TIER_LIMITS[cls.tier].perDay)
        ? Math.max(0, TIER_LIMITS[cls.tier].perDay - gate.dayCount)
        : null,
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
