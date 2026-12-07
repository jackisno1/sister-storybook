import { createRemoteJWKSet, errors, jwtVerify, SignJWT } from "jose";

const googleKeys = createRemoteJWKSet(new URL("https://www.googleapis.com/oauth2/v3/certs"));
const cookieName = "__Host-storybook_session";
const sessionSeconds = 7 * 24 * 60 * 60;
const sessionIssuer = "sister-storybook";

function json(data, status = 200, headers = {}) {
  return Response.json(data, {
    status,
    headers: { "Cache-Control": "no-store", ...headers },
  });
}

function sessionKey(env) {
  if (typeof env.SESSION_SECRET !== "string" || new TextEncoder().encode(env.SESSION_SECRET).length < 32) {
    throw new Error("SESSION_SECRET 必須設定為至少 32 位元組的隨機值");
  }
  return new TextEncoder().encode(env.SESSION_SECRET);
}

function account(env, sub) {
  return env.USER_ACCOUNTS.get(env.USER_ACCOUNTS.idFromName(sub));
}

function sessionCookie(value, maxAge) {
  return `${cookieName}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;
}

function readCookie(request) {
  const cookies = (request.headers.get("Cookie") || "").split(";")
    .map((part) => part.trim())
    .filter((part) => part.startsWith(`${cookieName}=`));
  return cookies.length === 1 ? cookies[0].slice(cookieName.length + 1) : null;
}

export async function authenticatedAccount(request, env) {
  const token = readCookie(request);
  if (!token || token.length > 4096) return null;
  const key = sessionKey(env);
  let payload;
  try {
    ({ payload } = await jwtVerify(token, key, {
      algorithms: ["HS256"], issuer: sessionIssuer, audience: sessionIssuer,
      requiredClaims: ["sub", "exp", "iat"],
    }));
  } catch (error) {
    if (error instanceof errors.JOSEError) return null;
    throw error;
  }
  if (typeof payload.sub !== "string" || !payload.sub || payload.sub.length > 255) return null;
  const stub = account(env, payload.sub);
  const response = await stub.fetch("https://account.internal/", { method: "GET" });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error("無法讀取帳號資料");
  return { user: await response.json(), stub };
}

export class UserAccount {
  constructor(state) {
    this.storage = state.storage;
    state.blockConcurrencyWhile(async () => {
      this.storage.sql.exec(`CREATE TABLE IF NOT EXISTS stories (
        id TEXT PRIMARY KEY, title TEXT NOT NULL, summary TEXT,
        content_json TEXT NOT NULL, created_at TEXT NOT NULL
      )`);
      this.storage.sql.exec(`CREATE TABLE IF NOT EXISTS characters (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, age INTEGER NOT NULL,
        role_type TEXT NOT NULL, traits_json TEXT NOT NULL, updated_at TEXT NOT NULL
      )`);
    });
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/characters" && request.method === "GET") {
      return json({ characters: this.storage.sql.exec(
        "SELECT id, name, age, role_type, traits_json, updated_at FROM characters ORDER BY id",
      ).toArray() });
    }
    if (url.pathname === "/characters" && request.method === "POST") {
      const character = await request.json();
      const previous = this.storage.sql.exec(
        "SELECT updated_at FROM characters WHERE id = ?", character.id,
      ).toArray()[0];
      const updatedAt = new Date(Math.max(Date.now(), previous ? Date.parse(previous.updated_at) + 1 : 0)).toISOString();
      this.storage.sql.exec(
        `INSERT INTO characters (id, name, age, role_type, traits_json, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET name = excluded.name, age = excluded.age,
         role_type = excluded.role_type, traits_json = excluded.traits_json, updated_at = excluded.updated_at`,
        character.id, character.name, character.age, character.role_type, character.traits_json, updatedAt,
      );
      return json({ ...character, updated_at: updatedAt });
    }
    if (url.pathname.startsWith("/characters/") && request.method === "DELETE") {
      this.storage.sql.exec("DELETE FROM characters WHERE id = ?", url.pathname.slice("/characters/".length));
      return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
    }
    if (url.pathname === "/stories" && request.method === "GET") {
      return json({ stories: this.storage.sql.exec(
        "SELECT id, title, summary, created_at FROM stories ORDER BY created_at DESC, id DESC",
      ).toArray() });
    }
    if (url.pathname === "/stories" && request.method === "POST") {
      const story = await request.json();
      const rows = this.storage.sql.exec(
        "SELECT id, title, summary, content_json, created_at FROM stories WHERE id = ?", story.id,
      ).toArray();
      if (rows.length) {
        return JSON.stringify(rows[0]) === JSON.stringify(story)
          ? json(rows[0])
          : json({ error: "故事 ID 已存在" }, 409);
      }
      this.storage.sql.exec(
        "INSERT INTO stories (id, title, summary, content_json, created_at) VALUES (?, ?, ?, ?, ?)",
        story.id, story.title, story.summary, story.content_json, story.created_at,
      );
      return json(story, 201);
    }
    if (url.pathname.startsWith("/stories/")) {
      const id = url.pathname.slice("/stories/".length);
      if (request.method === "GET") {
        const rows = this.storage.sql.exec(
          "SELECT id, title, summary, content_json, created_at FROM stories WHERE id = ?", id,
        ).toArray();
        return rows.length ? json(rows[0]) : json({ error: "找不到故事" }, 404);
      }
      if (request.method === "DELETE") {
        this.storage.sql.exec("DELETE FROM stories WHERE id = ?", id);
        return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
      }
      return json({ error: "Method Not Allowed" }, 405);
    }
    if (request.method === "GET") {
      const user = await this.storage.get("user");
      return user ? json(user) : json({ error: "找不到帳號" }, 404);
    }
    if (request.method === "POST") {
      const { sub, email, name } = await request.json();
      const previous = await this.storage.get("user");
      if (previous && (previous.sub !== sub || !Number.isInteger(previous.remainingQuota) || previous.remainingQuota < 0)) {
        throw new Error("帳號資料格式無效");
      }
      const user = { sub, email, name, remainingQuota: previous ? previous.remainingQuota : 5 };
      await this.storage.put("user", user);
      return json(user);
    }
    return json({ error: "Method Not Allowed" }, 405);
  }
}

export async function handleAuth(request, env) {
  const path = new URL(request.url).pathname;
  const methods = {
    "/api/auth/config": "GET",
    "/api/auth/google": "POST",
    "/api/auth/me": "GET",
    "/api/auth/logout": "POST",
  };
  if (!(path in methods)) return json({ error: "Not Found" }, 404);
  if (request.method !== methods[path]) return json({ error: "Method Not Allowed" }, 405);

  if (request.method === "POST" && request.headers.get("Origin") !== new URL(request.url).origin) {
    return json({ error: "不允許跨來源登入請求" }, 403);
  }

  try {
    if (path === "/api/auth/config") {
      if (typeof env.GOOGLE_CLIENT_ID !== "string" || !env.GOOGLE_CLIENT_ID.trim()) {
        throw new Error("尚未設定 GOOGLE_CLIENT_ID");
      }
      return json({ clientId: env.GOOGLE_CLIENT_ID });
    }

    if (path === "/api/auth/logout") {
      return json({ loggedIn: false }, 200, { "Set-Cookie": sessionCookie("", 0) });
    }

    if (path === "/api/auth/me") {
      const account = await authenticatedAccount(request, env);
      return account ? json({ loggedIn: true, user: account.user }) : json({ loggedIn: false }, 401);
    }

    if (!request.headers.get("Content-Type")?.toLowerCase().startsWith("application/json")) {
      return json({ error: "請提供 JSON 格式的登入資料" }, 400);
    }
    let body;
    try {
      body = await request.json();
    } catch (error) {
      if (error instanceof SyntaxError) return json({ error: "登入資料不是有效的 JSON" }, 400);
      throw error;
    }
    if (typeof body?.credential !== "string" || !body.credential || body.credential.length > 8192) {
      return json({ error: "請提供有效的 Google 登入憑證" }, 400);
    }
    if (typeof env.GOOGLE_CLIENT_ID !== "string" || !env.GOOGLE_CLIENT_ID.trim()) {
      throw new Error("尚未設定 GOOGLE_CLIENT_ID");
    }
    const key = sessionKey(env);
    let payload;
    try {
      ({ payload } = await jwtVerify(body.credential, googleKeys, {
        algorithms: ["RS256"],
        issuer: ["accounts.google.com", "https://accounts.google.com"],
        audience: env.GOOGLE_CLIENT_ID,
        requiredClaims: ["iss", "aud", "exp", "sub", "email", "email_verified"],
      }));
    } catch (error) {
      if (error instanceof errors.JOSEError &&
          !["ERR_JWKS_TIMEOUT", "ERR_JWKS_INVALID"].includes(error.code)) {
        return json({ error: "Google 登入憑證無效或已過期" }, 401);
      }
      throw error;
    }
    if (payload.aud !== env.GOOGLE_CLIENT_ID ||
        (payload.azp !== undefined && payload.azp !== env.GOOGLE_CLIENT_ID) ||
        typeof payload.sub !== "string" || !payload.sub || payload.sub.length > 255 ||
        typeof payload.email !== "string" || !payload.email.trim() || payload.email.length > 320 ||
        payload.email_verified !== true ||
        (payload.name !== undefined && (typeof payload.name !== "string" || payload.name.length > 256))) {
      return json({ error: "Google 登入憑證中的帳號資料無效" }, 401);
    }
    const profile = { sub: payload.sub, email: payload.email, name: payload.name?.trim() || payload.email };
    const response = await account(env, profile.sub).fetch("https://account.internal/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(profile),
    });
    if (!response.ok) throw new Error("無法儲存帳號資料");
    const user = await response.json();
    const token = await new SignJWT({})
      .setProtectedHeader({ alg: "HS256", typ: "JWT" })
      .setIssuer(sessionIssuer).setAudience(sessionIssuer).setSubject(profile.sub)
      .setIssuedAt().setExpirationTime(`${sessionSeconds}s`).sign(key);
    return json({ loggedIn: true, user }, 200, { "Set-Cookie": sessionCookie(token, sessionSeconds) });
  } catch (error) {
    console.error("Authentication failed:", error.message);
    return json({ error: "登入服務暫時無法使用，請稍後再試" }, 503);
  }
}
