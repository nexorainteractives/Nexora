import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand, PutCommand, UpdateCommand, DeleteCommand } from "@aws-sdk/lib-dynamodb";
import crypto from "crypto";

const client = new DynamoDBClient({});
const ddb = DynamoDBDocumentClient.from(client);

const USERS_TABLE = "NexoraUsers";
const USER_DATA_TABLE = "NexoraUserData";
const EMAIL_INDEX_TABLE = process.env.EMAIL_INDEX_TABLE || "NexoraEmailIndex";

const ADMIN_USERNAMES = (process.env.ADMIN_USERNAMES || '')
  .split(',')
  .map(u => u.trim().toLowerCase())
  .filter(Boolean);

const RESEND_API_KEY = process.env.RESEND_API_KEY || '';
const RESEND_FROM = process.env.RESEND_FROM || 'Nexora <onboarding@resend.dev>';

const TOKEN_EXPIRY_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const EMAIL_CODE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const TWOFA_CODE_TTL_MS = 10 * 60 * 1000; // 10 minutes

function getTokenExpiry() {
  return Date.now() + TOKEN_EXPIRY_MS;
}

function isTokenValid(user, token) {
  if (!user || user.sessionToken !== token) return false;
  // If tokenExpiresAt is missing this is a pre-expiry token — treat as valid.
  // It will get an expiry set the next time the user refreshes or logs in.
  if (!user.tokenExpiresAt) return true;
  return user.tokenExpiresAt > Date.now();
}

function isAdminUser(username) {
  return ADMIN_USERNAMES.includes((username || '').toLowerCase());
}

// Read tier state off a NexoraUsers record. proExpiresAt is a millisecond
// timestamp written by the Stripe webhook; zero/missing = never Pro.
function proFields(record) {
  const rec = record || {};
  const expiresAt = Number(rec.proExpiresAt || 0);
  const active = rec.isPro === true && (!expiresAt || expiresAt > Date.now());
  return { isPro: active, proExpiresAt: expiresAt };
}

// CORS headers
const headers = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
  "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS"
};

// Password hashing functions
function hashPassword(password, salt = null) {
  salt = salt || crypto.randomBytes(16).toString('hex');
  const hash = crypto.pbkdf2Sync(password, salt, 100000, 64, 'sha512').toString('hex');
  return { hash, salt };
}

function verifyPassword(password, hash, salt) {
  const verifyHash = crypto.pbkdf2Sync(password, salt, 100000, 64, 'sha512').toString('hex');
  return hash === verifyHash;
}

// Generate session token
function generateToken() {
  return crypto.randomBytes(32).toString('hex');
}

// Generate a 6-digit numeric code
function generateCode() {
  return crypto.randomInt(100000, 1000000).toString();
}

function isValidEmail(email) {
  return typeof email === "string" && email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

async function getEmailOwner(email) {
  const r = await ddb.send(new GetCommand({ TableName: EMAIL_INDEX_TABLE, Key: { email } }));
  return r.Item || null;
}

async function setEmailOwner(email, username) {
  await ddb.send(new PutCommand({ TableName: EMAIL_INDEX_TABLE, Item: { email, username } }));
}

async function removeEmailOwner(email, username) {
  const existing = await getEmailOwner(email);
  if (existing && existing.username === username) {
    await ddb.send(new DeleteCommand({ TableName: EMAIL_INDEX_TABLE, Key: { email } }));
  }
}

function codeEmailHtml(title, intro, code) {
  return `
    <div style="font-family:Arial,Helvetica,sans-serif;max-width:480px;margin:0 auto;padding:24px;">
      <h2 style="color:#111;margin:0 0 12px;">${title}</h2>
      <p style="color:#444;font-size:15px;line-height:1.5;">${intro}</p>
      <div style="font-size:32px;font-weight:700;letter-spacing:6px;background:#f4f4f5;padding:16px 24px;border-radius:8px;text-align:center;margin:20px 0;color:#111;">${code}</div>
      <p style="color:#888;font-size:13px;">This code expires in 10 minutes. If you didn't request this, you can safely ignore this email.</p>
    </div>`;
}

async function sendEmail(to, subject, html) {
  if (!RESEND_API_KEY) {
    console.error("[EMAIL] RESEND_API_KEY not configured, skipping send");
    return false;
  }
  try {
    const resp = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${RESEND_API_KEY}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ from: RESEND_FROM, to: [to], subject, html })
    });
    if (!resp.ok) {
      console.error("[EMAIL] Resend error", resp.status, await resp.text());
      return false;
    }
    return true;
  } catch (e) {
    console.error("[EMAIL] Send failed:", e);
    return false;
  }
}

// Extract client IP address from API Gateway event
function getClientIP(event) {
  // Try different sources for the IP address
  const ip = event.requestContext?.http?.sourceIp || 
             event.requestContext?.identity?.sourceIp || 
             event.headers?.['x-forwarded-for']?.split(',')[0]?.trim() ||
             event.headers?.['X-Forwarded-For']?.split(',')[0]?.trim() ||
             'unknown';
  return ip;
}

export const handler = async (event) => {
  console.log("========== AUTH REQUEST ==========");
  console.log("Event:", JSON.stringify(event, null, 2));

  // Handle OPTIONS for CORS preflight
  if (event.httpMethod === "OPTIONS" || event.requestContext?.http?.method === "OPTIONS") {
    return { statusCode: 200, headers, body: "" };
  }

  try {
    const path = event.path || event.rawPath || "";
    const method = event.httpMethod || event.requestContext?.http?.method || "GET";
    
    console.log("Method:", method, "Path:", path);

    // POST /auth/register - Create new user account
    if (method === "POST" && path.includes("/auth/register")) {
      const body = JSON.parse(event.body || "{}");
      const { username, password } = body;

      if (!username || !password) {
        return {
          statusCode: 400,
          headers,
          body: JSON.stringify({ error: "Username and password are required" })
        };
      }

      // Validate username (alphanumeric, 3-20 chars)
      if (!/^[a-zA-Z0-9_]{3,20}$/.test(username)) {
        return {
          statusCode: 400,
          headers,
          body: JSON.stringify({ error: "Username must be 3-20 alphanumeric characters or underscores" })
        };
      }

      // Validate password (minimum 6 chars)
      if (password.length < 6) {
        return {
          statusCode: 400,
          headers,
          body: JSON.stringify({ error: "Password must be at least 6 characters" })
        };
      }

      // Check if username exists
      const existingUser = await ddb.send(new GetCommand({
        TableName: USERS_TABLE,
        Key: { username: username.toLowerCase() }
      }));

      if (existingUser.Item) {
        return {
          statusCode: 409,
          headers,
          body: JSON.stringify({ error: "Username already exists" })
        };
      }

      // Hash password and create user
      const { hash, salt } = hashPassword(password);
      const token = generateToken();
      const now = new Date().toISOString();
      const clientIP = getClientIP(event);

      await ddb.send(new PutCommand({
        TableName: USERS_TABLE,
        Item: {
          username: username.toLowerCase(),
          displayName: username,
          passwordHash: hash,
          passwordSalt: salt,
          sessionToken: token,
          tokenExpiresAt: getTokenExpiry(),
          createdAt: now,
          lastLogin: now,
          registrationIP: clientIP,
          lastLoginIP: clientIP
        }
      }));

      // Initialize empty user data
      await ddb.send(new PutCommand({
        TableName: USER_DATA_TABLE,
        Item: {
          username: username.toLowerCase(),
          cookies: {},
          settings: {},
          createdAt: now,
          updatedAt: now
        }
      }));

      return {
        statusCode: 201,
        headers,
        body: JSON.stringify({
          success: true,
          message: "Account created successfully",
          username: username.toLowerCase(),
          displayName: username,
          token,
          isAdmin: isAdminUser(username),
          ...proFields(null)
        })
      };
    }

    // POST /auth/login - Login user (accepts username OR email as the identifier)
    if (method === "POST" && path.includes("/auth/login")) {
      const body = JSON.parse(event.body || "{}");
      const { username, password } = body;

      if (!username || !password) {
        return {
          statusCode: 400,
          headers,
          body: JSON.stringify({ error: "Username and password are required" })
        };
      }

      const identifier = String(username).trim();
      let lookupUsername = identifier.toLowerCase();

      if (identifier.includes("@")) {
        const owner = await getEmailOwner(identifier.toLowerCase());
        if (!owner) {
          return {
            statusCode: 401,
            headers,
            body: JSON.stringify({ error: "Email not added to any account" })
          };
        }
        lookupUsername = owner.username;
      }

      const user = await ddb.send(new GetCommand({
        TableName: USERS_TABLE,
        Key: { username: lookupUsername }
      }));

      if (!user.Item) {
        return {
          statusCode: 401,
          headers,
          body: JSON.stringify({ error: "Invalid username or password" })
        };
      }

      if (!verifyPassword(password, user.Item.passwordHash, user.Item.passwordSalt)) {
        return {
          statusCode: 401,
          headers,
          body: JSON.stringify({ error: "Invalid username or password" })
        };
      }

      // If 2FA is enabled and the account has a verified email, hold off on
      // issuing a session token until the emailed code is confirmed.
      if (user.Item.twoFAEnabled && user.Item.emailVerified && user.Item.email) {
        const code = generateCode();
        const pendingToken = generateToken();
        const expires = Date.now() + TWOFA_CODE_TTL_MS;

        await ddb.send(new UpdateCommand({
          TableName: USERS_TABLE,
          Key: { username: user.Item.username },
          UpdateExpression: "SET twoFACode = :code, twoFAPendingToken = :pt, twoFACodeExpires = :exp",
          ExpressionAttributeValues: { ":code": code, ":pt": pendingToken, ":exp": expires }
        }));

        const sent = await sendEmail(user.Item.email, "Your Nexora sign-in code", codeEmailHtml(
          "Your sign-in code",
          "Enter this code to finish signing in to your Nexora account.",
          code
        ));

        if (!sent) {
          return { statusCode: 502, headers, body: JSON.stringify({ error: "We couldn't send the sign-in code email right now. Please try again shortly." }) };
        }

        return {
          statusCode: 200,
          headers,
          body: JSON.stringify({
            success: true,
            requires2FA: true,
            username: user.Item.username,
            pendingToken
          })
        };
      }

      // Generate new session token
      const token = generateToken();
      const now = new Date().toISOString();
      const clientIP = getClientIP(event);

      await ddb.send(new UpdateCommand({
        TableName: USERS_TABLE,
        Key: { username: user.Item.username },
        UpdateExpression: "SET sessionToken = :token, tokenExpiresAt = :exp, lastLogin = :now, lastLoginIP = :ip",
        ExpressionAttributeValues: {
          ":token": token,
          ":exp": getTokenExpiry(),
          ":now": now,
          ":ip": clientIP
        }
      }));

      return {
        statusCode: 200,
        headers,
        body: JSON.stringify({
          success: true,
          message: "Login successful",
          username: user.Item.username,
          displayName: user.Item.displayName,
          token,
          isAdmin: isAdminUser(user.Item.username),
          email: user.Item.email || null,
          emailVerified: !!user.Item.emailVerified,
          twoFAEnabled: !!user.Item.twoFAEnabled,
          ...proFields(user.Item)
        })
      };
    }

    // POST /auth/2fa/verify - Complete login by confirming the emailed code
    if (method === "POST" && path.includes("/auth/2fa/verify")) {
      const body = JSON.parse(event.body || "{}");
      const { username, pendingToken, code } = body;

      if (!username || !pendingToken || !code) {
        return { statusCode: 400, headers, body: JSON.stringify({ error: "Missing required fields" }) };
      }

      const user = await ddb.send(new GetCommand({
        TableName: USERS_TABLE,
        Key: { username: String(username).toLowerCase() }
      }));
      const record = user.Item;

      const pendingValid = record && record.twoFAPendingToken === pendingToken &&
        record.twoFACodeExpires && record.twoFACodeExpires > Date.now();
      const codeValid = record && record.twoFACode === String(code).trim();

      if (!pendingValid || !codeValid) {
        return { statusCode: 401, headers, body: JSON.stringify({ error: "Invalid or expired code" }) };
      }

      const token = generateToken();
      const now = new Date().toISOString();
      const clientIP = getClientIP(event);

      await ddb.send(new UpdateCommand({
        TableName: USERS_TABLE,
        Key: { username: record.username },
        UpdateExpression: "SET sessionToken = :token, tokenExpiresAt = :exp, lastLogin = :now, lastLoginIP = :ip REMOVE twoFACode, twoFAPendingToken, twoFACodeExpires",
        ExpressionAttributeValues: {
          ":token": token,
          ":exp": getTokenExpiry(),
          ":now": now,
          ":ip": clientIP
        }
      }));

      return {
        statusCode: 200,
        headers,
        body: JSON.stringify({
          success: true,
          message: "Login successful",
          username: record.username,
          displayName: record.displayName,
          token,
          isAdmin: isAdminUser(record.username),
          email: record.email || null,
          emailVerified: !!record.emailVerified,
          twoFAEnabled: !!record.twoFAEnabled,
          ...proFields(record)
        })
      };
    }

    // POST /auth/2fa/resend - Resend the pending sign-in code
    if (method === "POST" && path.includes("/auth/2fa/resend")) {
      const body = JSON.parse(event.body || "{}");
      const { username, pendingToken } = body;

      if (!username || !pendingToken) {
        return { statusCode: 400, headers, body: JSON.stringify({ error: "Missing required fields" }) };
      }

      const user = await ddb.send(new GetCommand({
        TableName: USERS_TABLE,
        Key: { username: String(username).toLowerCase() }
      }));
      const record = user.Item;

      if (!record || record.twoFAPendingToken !== pendingToken || !record.email) {
        return { statusCode: 401, headers, body: JSON.stringify({ error: "Invalid session" }) };
      }

      const code = generateCode();
      const expires = Date.now() + TWOFA_CODE_TTL_MS;

      await ddb.send(new UpdateCommand({
        TableName: USERS_TABLE,
        Key: { username: record.username },
        UpdateExpression: "SET twoFACode = :code, twoFACodeExpires = :exp",
        ExpressionAttributeValues: { ":code": code, ":exp": expires }
      }));

      const sent = await sendEmail(record.email, "Your Nexora sign-in code", codeEmailHtml(
        "Your sign-in code",
        "Enter this code to finish signing in to your Nexora account.",
        code
      ));

      if (!sent) {
        return { statusCode: 502, headers, body: JSON.stringify({ error: "We couldn't send the sign-in code email right now. Please try again shortly." }) };
      }

      return { statusCode: 200, headers, body: JSON.stringify({ success: true, message: "Code resent" }) };
    }

    // POST /auth/2fa/toggle - Enable or disable two-factor authentication
    if (method === "POST" && path.includes("/auth/2fa/toggle")) {
      const body = JSON.parse(event.body || "{}");
      const { username, token, enabled } = body;

      if (!username || !token || typeof enabled !== "boolean") {
        return { statusCode: 400, headers, body: JSON.stringify({ error: "Missing required fields" }) };
      }

      const user = await ddb.send(new GetCommand({
        TableName: USERS_TABLE,
        Key: { username: String(username).toLowerCase() }
      }));

      if (!isTokenValid(user.Item, token)) {
        return { statusCode: 401, headers, body: JSON.stringify({ error: "Invalid or expired session" }) };
      }

      if (enabled && !user.Item.emailVerified) {
        return { statusCode: 400, headers, body: JSON.stringify({ error: "Verify an email address before enabling two-factor authentication" }) };
      }

      await ddb.send(new UpdateCommand({
        TableName: USERS_TABLE,
        Key: { username: user.Item.username },
        UpdateExpression: "SET twoFAEnabled = :e REMOVE twoFACode, twoFAPendingToken, twoFACodeExpires",
        ExpressionAttributeValues: { ":e": enabled }
      }));

      return { statusCode: 200, headers, body: JSON.stringify({ success: true, twoFAEnabled: enabled }) };
    }

    // POST /auth/email/start - Begin verifying an email address
    if (method === "POST" && path.includes("/auth/email/start")) {
      const body = JSON.parse(event.body || "{}");
      const { username, token, email } = body;

      if (!username || !token || !email) {
        return { statusCode: 400, headers, body: JSON.stringify({ error: "Missing required fields" }) };
      }

      const normalizedEmail = String(email).trim().toLowerCase();
      if (!isValidEmail(normalizedEmail)) {
        return { statusCode: 400, headers, body: JSON.stringify({ error: "Enter a valid email address" }) };
      }

      const user = await ddb.send(new GetCommand({
        TableName: USERS_TABLE,
        Key: { username: String(username).toLowerCase() }
      }));

      if (!isTokenValid(user.Item, token)) {
        return { statusCode: 401, headers, body: JSON.stringify({ error: "Invalid or expired session" }) };
      }

      const owner = await getEmailOwner(normalizedEmail);
      if (owner && owner.username !== user.Item.username) {
        return { statusCode: 409, headers, body: JSON.stringify({ error: "This email is already linked to another account" }) };
      }

      const code = generateCode();
      const expires = Date.now() + EMAIL_CODE_TTL_MS;

      await ddb.send(new UpdateCommand({
        TableName: USERS_TABLE,
        Key: { username: user.Item.username },
        UpdateExpression: "SET pendingEmail = :e, pendingEmailCode = :c, pendingEmailCodeExpires = :exp",
        ExpressionAttributeValues: { ":e": normalizedEmail, ":c": code, ":exp": expires }
      }));

      const sent = await sendEmail(normalizedEmail, "Verify your Nexora email", codeEmailHtml(
        "Verify your email",
        "Use the code below to verify your email address on Nexora.",
        code
      ));

      if (!sent) {
        return { statusCode: 502, headers, body: JSON.stringify({ error: "We couldn't send the verification email right now. Please try again shortly." }) };
      }

      return { statusCode: 200, headers, body: JSON.stringify({ success: true, message: "Verification code sent" }) };
    }

    // POST /auth/email/confirm - Confirm the emailed verification code
    if (method === "POST" && path.includes("/auth/email/confirm")) {
      const body = JSON.parse(event.body || "{}");
      const { username, token, code } = body;

      if (!username || !token || !code) {
        return { statusCode: 400, headers, body: JSON.stringify({ error: "Missing required fields" }) };
      }

      const user = await ddb.send(new GetCommand({
        TableName: USERS_TABLE,
        Key: { username: String(username).toLowerCase() }
      }));
      const record = user.Item;

      if (!isTokenValid(record, token)) {
        return { statusCode: 401, headers, body: JSON.stringify({ error: "Invalid or expired session" }) };
      }

      if (!record.pendingEmail || !record.pendingEmailCodeExpires || record.pendingEmailCodeExpires < Date.now()) {
        return { statusCode: 400, headers, body: JSON.stringify({ error: "No pending verification, request a new code" }) };
      }

      if (record.pendingEmailCode !== String(code).trim()) {
        return { statusCode: 401, headers, body: JSON.stringify({ error: "Incorrect code" }) };
      }

      const newEmail = record.pendingEmail;
      const owner = await getEmailOwner(newEmail);
      if (owner && owner.username !== record.username) {
        await ddb.send(new UpdateCommand({
          TableName: USERS_TABLE,
          Key: { username: record.username },
          UpdateExpression: "REMOVE pendingEmail, pendingEmailCode, pendingEmailCodeExpires"
        }));
        return { statusCode: 409, headers, body: JSON.stringify({ error: "This email is already linked to another account" }) };
      }

      if (record.email && record.email !== newEmail) {
        await removeEmailOwner(record.email, record.username);
      }
      await setEmailOwner(newEmail, record.username);

      await ddb.send(new UpdateCommand({
        TableName: USERS_TABLE,
        Key: { username: record.username },
        UpdateExpression: "SET email = :e, emailVerified = :v REMOVE pendingEmail, pendingEmailCode, pendingEmailCodeExpires",
        ExpressionAttributeValues: { ":e": newEmail, ":v": true }
      }));

      return { statusCode: 200, headers, body: JSON.stringify({ success: true, email: newEmail }) };
    }

    // POST /auth/email/remove - Remove the verified email (also disables 2FA)
    if (method === "POST" && path.includes("/auth/email/remove")) {
      const body = JSON.parse(event.body || "{}");
      const { username, token } = body;

      if (!username || !token) {
        return { statusCode: 400, headers, body: JSON.stringify({ error: "Missing required fields" }) };
      }

      const user = await ddb.send(new GetCommand({
        TableName: USERS_TABLE,
        Key: { username: String(username).toLowerCase() }
      }));
      const record = user.Item;

      if (!isTokenValid(record, token)) {
        return { statusCode: 401, headers, body: JSON.stringify({ error: "Invalid or expired session" }) };
      }

      if (record.email) {
        await removeEmailOwner(record.email, record.username);
      }

      await ddb.send(new UpdateCommand({
        TableName: USERS_TABLE,
        Key: { username: record.username },
        UpdateExpression: "SET twoFAEnabled = :f REMOVE email, emailVerified, pendingEmail, pendingEmailCode, pendingEmailCodeExpires, twoFACode, twoFAPendingToken, twoFACodeExpires",
        ExpressionAttributeValues: { ":f": false }
      }));

      return { statusCode: 200, headers, body: JSON.stringify({ success: true }) };
    }

    // POST /auth/verify - Verify session token
    if (method === "POST" && path.includes("/auth/verify")) {
      const body = JSON.parse(event.body || "{}");
      const { username, token } = body;

      console.log("[VERIFY] Username:", username);
      console.log("[VERIFY] Token (first 8):", token?.substring(0, 8));

      if (!username || !token) {
        return {
          statusCode: 400,
          headers,
          body: JSON.stringify({ error: "Username and token are required" })
        };
      }

      const user = await ddb.send(new GetCommand({
        TableName: USERS_TABLE,
        Key: { username: username.toLowerCase() }
      }));

      console.log("[VERIFY] User found:", !!user.Item);
      console.log("[VERIFY] Stored token (first 8):", user.Item?.sessionToken?.substring(0, 8));
      console.log("[VERIFY] Tokens match:", user.Item?.sessionToken === token);

      if (!isTokenValid(user.Item, token)) {
        return {
          statusCode: 200,
          headers,
          body: JSON.stringify({ error: "Invalid or expired session", valid: false, success: false })
        };
      }

      return {
        statusCode: 200,
        headers,
        body: JSON.stringify({
          success: true,
          valid: true,
          username: user.Item.username,
          displayName: user.Item.displayName,
          isAdmin: isAdminUser(user.Item.username),
          email: user.Item.email || null,
          emailVerified: !!user.Item.emailVerified,
          twoFAEnabled: !!user.Item.twoFAEnabled,
          ...proFields(user.Item)
        })
      };
    }

    // POST /auth/refresh - Refresh session token (extends expiry, no password needed)
    if (method === "POST" && path.includes("/auth/refresh")) {
      const body = JSON.parse(event.body || "{}");
      const { username, token } = body;

      if (!username || !token) {
        return { statusCode: 400, headers, body: JSON.stringify({ error: "Username and token are required" }) };
      }

      const user = await ddb.send(new GetCommand({
        TableName: USERS_TABLE,
        Key: { username: username.toLowerCase() }
      }));

      if (!isTokenValid(user.Item, token)) {
        return { statusCode: 401, headers, body: JSON.stringify({ error: "Invalid or expired session", success: false }) };
      }

      const newToken = generateToken();
      const now = new Date().toISOString();

      await ddb.send(new UpdateCommand({
        TableName: USERS_TABLE,
        Key: { username: username.toLowerCase() },
        UpdateExpression: "SET sessionToken = :token, tokenExpiresAt = :exp, lastLogin = :now",
        ExpressionAttributeValues: {
          ":token": newToken,
          ":exp": getTokenExpiry(),
          ":now": now
        }
      }));

      return {
        statusCode: 200,
        headers,
        body: JSON.stringify({
          success: true,
          username: user.Item.username,
          displayName: user.Item.displayName,
          token: newToken,
          isAdmin: isAdminUser(user.Item.username),
          email: user.Item.email || null,
          emailVerified: !!user.Item.emailVerified,
          twoFAEnabled: !!user.Item.twoFAEnabled,
          ...proFields(user.Item)
        })
      };
    }

    // PUT /auth/password - Change password
    if (method === "PUT" && path.includes("/auth/password")) {
      const body = JSON.parse(event.body || "{}");
      const { username, token, currentPassword, newPassword } = body;

      if (!username || !token || !currentPassword || !newPassword) {
        return {
          statusCode: 400,
          headers,
          body: JSON.stringify({ error: "All fields are required" })
        };
      }

      if (newPassword.length < 6) {
        return {
          statusCode: 400,
          headers,
          body: JSON.stringify({ error: "New password must be at least 6 characters" })
        };
      }

      const user = await ddb.send(new GetCommand({
        TableName: USERS_TABLE,
        Key: { username: username.toLowerCase() }
      }));

      if (!isTokenValid(user.Item, token)) {
        return {
          statusCode: 401,
          headers,
          body: JSON.stringify({ error: "Invalid or expired session" })
        };
      }

      if (!verifyPassword(currentPassword, user.Item.passwordHash, user.Item.passwordSalt)) {
        return {
          statusCode: 401,
          headers,
          body: JSON.stringify({ error: "Current password is incorrect" })
        };
      }

      const { hash, salt } = hashPassword(newPassword);
      const newToken = generateToken();

      await ddb.send(new UpdateCommand({
        TableName: USERS_TABLE,
        Key: { username: username.toLowerCase() },
        UpdateExpression: "SET passwordHash = :hash, passwordSalt = :salt, sessionToken = :token, tokenExpiresAt = :exp",
        ExpressionAttributeValues: {
          ":hash": hash,
          ":salt": salt,
          ":token": newToken,
          ":exp": getTokenExpiry()
        }
      }));

      return {
        statusCode: 200,
        headers,
        body: JSON.stringify({
          success: true,
          message: "Password changed successfully",
          token: newToken
        })
      };
    }

    // PUT /auth/username - Change username
    if (method === "PUT" && path.includes("/auth/username")) {
      const body = JSON.parse(event.body || "{}");
      const { username, token, newUsername } = body;

      if (!username || !token || !newUsername) {
        return {
          statusCode: 400,
          headers,
          body: JSON.stringify({ error: "All fields are required" })
        };
      }

      if (!/^[a-zA-Z0-9_]{3,20}$/.test(newUsername)) {
        return {
          statusCode: 400,
          headers,
          body: JSON.stringify({ error: "Username must be 3-20 alphanumeric characters or underscores" })
        };
      }

      const user = await ddb.send(new GetCommand({
        TableName: USERS_TABLE,
        Key: { username: username.toLowerCase() }
      }));

      if (!isTokenValid(user.Item, token)) {
        return {
          statusCode: 401,
          headers,
          body: JSON.stringify({ error: "Invalid or expired session" })
        };
      }

      // Check if new username exists
      if (newUsername.toLowerCase() !== username.toLowerCase()) {
        const existingUser = await ddb.send(new GetCommand({
          TableName: USERS_TABLE,
          Key: { username: newUsername.toLowerCase() }
        }));

        if (existingUser.Item) {
          return {
            statusCode: 409,
            headers,
            body: JSON.stringify({ error: "Username already taken" })
          };
        }

        // Create new user entry
        const newToken = generateToken();
        const now = new Date().toISOString();

        await ddb.send(new PutCommand({
          TableName: USERS_TABLE,
          Item: {
            ...user.Item,
            username: newUsername.toLowerCase(),
            displayName: newUsername,
            sessionToken: newToken,
            tokenExpiresAt: getTokenExpiry(),
            updatedAt: now
          }
        }));

        // Copy user data to new username
        const userData = await ddb.send(new GetCommand({
          TableName: USER_DATA_TABLE,
          Key: { username: username.toLowerCase() }
        }));

        if (userData.Item) {
          await ddb.send(new PutCommand({
            TableName: USER_DATA_TABLE,
            Item: {
              ...userData.Item,
              username: newUsername.toLowerCase(),
              updatedAt: now
            }
          }));

          // Delete old user data
          await ddb.send(new DeleteCommand({
            TableName: USER_DATA_TABLE,
            Key: { username: username.toLowerCase() }
          }));
        }

        // Delete old user
        await ddb.send(new DeleteCommand({
          TableName: USERS_TABLE,
          Key: { username: username.toLowerCase() }
        }));

        return {
          statusCode: 200,
          headers,
          body: JSON.stringify({
            success: true,
            message: "Username changed successfully",
            username: newUsername.toLowerCase(),
            displayName: newUsername,
            token: newToken
          })
        };
      } else {
        // Just update display name
        await ddb.send(new UpdateCommand({
          TableName: USERS_TABLE,
          Key: { username: username.toLowerCase() },
          UpdateExpression: "SET displayName = :displayName",
          ExpressionAttributeValues: {
            ":displayName": newUsername
          }
        }));

        return {
          statusCode: 200,
          headers,
          body: JSON.stringify({
            success: true,
            message: "Display name updated",
            username: username.toLowerCase(),
            displayName: newUsername,
            token
          })
        };
      }
    }

    // POST /data/save - Save user data (cookies, settings)
    if (method === "POST" && path.includes("/data/save")) {
      const body = JSON.parse(event.body || "{}");
      const { username, token, data } = body;

      if (!username || !token || !data) {
        return {
          statusCode: 400,
          headers,
          body: JSON.stringify({ error: "Username, token, and data are required" })
        };
      }

      // Verify session
      const user = await ddb.send(new GetCommand({
        TableName: USERS_TABLE,
        Key: { username: username.toLowerCase() }
      }));

      if (!isTokenValid(user.Item, token)) {
        return {
          statusCode: 401,
          headers,
          body: JSON.stringify({ error: "Invalid or expired session" })
        };
      }

      const now = new Date().toISOString();

      await Promise.all([
        ddb.send(new UpdateCommand({
          TableName: USER_DATA_TABLE,
          Key: { username: username.toLowerCase() },
          UpdateExpression: "SET #data = :data, updatedAt = :now",
          ExpressionAttributeNames: {
            "#data": "userData"
          },
          ExpressionAttributeValues: {
            ":data": data,
            ":now": now
          }
        })),
        // Update lastLogin to keep online status fresh (auto-sync runs every 60s)
        ddb.send(new UpdateCommand({
          TableName: USERS_TABLE,
          Key: { username: username.toLowerCase() },
          UpdateExpression: "SET lastLogin = :now",
          ExpressionAttributeValues: { ":now": now }
        })),
      ]);

      return {
        statusCode: 200,
        headers,
        body: JSON.stringify({
          success: true,
          message: "Data saved successfully"
        })
      };
    }

    // GET /data/load - Load user data
    if (method === "POST" && path.includes("/data/load")) {
      const body = JSON.parse(event.body || "{}");
      const { username, token } = body;

      if (!username || !token) {
        return {
          statusCode: 400,
          headers,
          body: JSON.stringify({ error: "Username and token are required" })
        };
      }

      // Verify session
      const user = await ddb.send(new GetCommand({
        TableName: USERS_TABLE,
        Key: { username: username.toLowerCase() }
      }));

      if (!isTokenValid(user.Item, token)) {
        return {
          statusCode: 401,
          headers,
          body: JSON.stringify({ error: "Invalid or expired session" })
        };
      }

      const userData = await ddb.send(new GetCommand({
        TableName: USER_DATA_TABLE,
        Key: { username: username.toLowerCase() }
      }));

      return {
        statusCode: 200,
        headers,
        body: JSON.stringify({
          success: true,
          data: userData.Item?.userData || {}
        })
      };
    }

    // POST /auth/logout - Logout user (invalidate session)
    if (method === "POST" && path.includes("/auth/logout")) {
      const body = JSON.parse(event.body || "{}");
      const { username, token } = body;

      if (!username || !token) {
        return {
          statusCode: 400,
          headers,
          body: JSON.stringify({ error: "Username and token are required" })
        };
      }

      const user = await ddb.send(new GetCommand({
        TableName: USERS_TABLE,
        Key: { username: username.toLowerCase() }
      }));

      if (user.Item && user.Item.sessionToken === token) {
        await ddb.send(new UpdateCommand({
          TableName: USERS_TABLE,
          Key: { username: username.toLowerCase() },
          UpdateExpression: "REMOVE sessionToken, tokenExpiresAt"
        }));
      }

      return {
        statusCode: 200,
        headers,
        body: JSON.stringify({
          success: true,
          message: "Logged out successfully"
        })
      };
    }

    // Unknown endpoint
    return {
      statusCode: 404,
      headers,
      body: JSON.stringify({ error: "Endpoint not found", path })
    };

  } catch (error) {
    console.error("Error:", error);
    return {
      statusCode: 500,
      headers,
      body: JSON.stringify({ error: "Internal server error", details: error.message })
    };
  }
};
