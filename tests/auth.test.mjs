import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import worker, { UserAccount } from "../worker.js";
import { onRequest as proxyAuth } from "../pages/functions/api/auth/[[path]].js";

const origin = "https://storybook.example";
const clientId = "storybook.apps.googleusercontent.com";
const secret = "a-long-random-test-secret-of-at-least-32-bytes";
const originalFetch = globalThis.fetch;
let privateKey;
let googleJwk;
let keyFetches = 0;

before(async () => {
  const keys = await generateKeyPair("RS256", { extractable: true });
  privateKey = keys.privateKey;
  googleJwk = { ...await exportJWK(keys.publicKey), kid: "test-key", alg: "RS256", use: "sig" };
  globalThis.fetch = async (url) => {
    assert.equal(String(url), "https://www.googleapis.com/oauth2/v3/certs");
    keyFetches++;
    return Response.json({ keys: [googleJwk] });
  };
});

after(() => { globalThis.fetch = originalFetch; });

function fixture() {
  const accounts = new Map();
  const env = {
    GOOGLE_CLIENT_ID: clientId,
    SESSION_SECRET: secret,
    USER_ACCOUNTS: {
      idFromName: (name) => name,
      get(id) {
        if (!accounts.has(id)) {
          const data = new Map();
          const storage = {
            async get(key) { return structuredClone(data.get(key)); },
            async put(key, value) { data.set(key, structuredClone(value)); },
            sql: { exec() {} },
          };
          accounts.set(id, { data, object: new UserAccount({ storage, blockConcurrencyWhile: (fn) => fn() }) });
        }
        return { fetch: (url, init) => accounts.get(id).object.fetch(new Request(url, init)) };
      },
    },
  };
  return { env, accounts };
}

function authRequest(path, { method = "GET", cookie, body, requestOrigin = origin } = {}) {
  const headers = {};
  if (method === "POST") headers.Origin = requestOrigin;
  if (cookie) headers.Cookie = cookie;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  return new Request(`${origin}/api/auth/${path}`, {
    method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

async function googleToken(claims = {}) {
  return new SignJWT({
    sub: "google-user-123", email: "reader@example.com", email_verified: true,
    name: "Reader", ...claims,
  }).setProtectedHeader({ alg: "RS256", kid: "test-key" })
    .setIssuer(claims.iss ?? "https://accounts.google.com")
    .setAudience(claims.aud ?? clientId)
    .setIssuedAt()
    .setExpirationTime(claims.exp ?? "1h")
    .sign(privateKey);
}

async function login(env, credential) {
  return worker.fetch(authRequest("google", { method: "POST", body: { credential } }), env);
}

test("Google login creates a persistent account and an HttpOnly session", async () => {
  const { env, accounts } = fixture();
  const response = await login(env, await googleToken());
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.deepEqual(result, { loggedIn: true, user: {
    sub: "google-user-123", email: "reader@example.com", name: "Reader", remainingQuota: 5,
  } });
  const setCookie = response.headers.get("set-cookie");
  assert.match(setCookie, /^__Host-storybook_session=/);
  for (const attribute of ["Path=/", "Max-Age=604800", "HttpOnly", "Secure", "SameSite=Lax"]) {
    assert.ok(setCookie.includes(attribute));
  }
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("access-control-allow-origin"), null);
  const cookie = setCookie.split(";")[0];
  const me = await worker.fetch(authRequest("me", { cookie }), env);
  assert.deepEqual(await me.json(), result);
  assert.equal(keyFetches, 1);

  const record = accounts.get("google-user-123").data.get("user");
  record.remainingQuota = 2;
  accounts.get("google-user-123").data.set("user", record);
  const again = await login(env, await googleToken({ name: "New name" }));
  assert.deepEqual((await again.json()).user, { ...result.user, name: "New name", remainingQuota: 2 });
  assert.equal(keyFetches, 1);
});

test("rejects invalid Google signature, audience, issuer, expiry and unverified email", async () => {
  const { env, accounts } = fixture();
  const untrustedKeys = await generateKeyPair("RS256");
  const badSignature = await new SignJWT({ sub: "bad", email: "a@example.com", email_verified: true })
    .setProtectedHeader({ alg: "RS256", kid: "test-key" })
    .setIssuer("https://accounts.google.com").setAudience(clientId)
    .setExpirationTime("1h").sign(untrustedKeys.privateKey);
  const invalid = [
    badSignature,
    await googleToken({ aud: "different-client" }),
    await googleToken({ aud: [clientId, "different-client"] }),
    await googleToken({ iss: "https://malicious.example" }),
    await googleToken({ exp: Math.floor(Date.now() / 1000) - 1 }),
    await googleToken({ email_verified: false }),
    await googleToken({ azp: "different-client" }),
  ];
  for (const token of invalid) {
    const response = await login(env, token);
    assert.equal(response.status, 401);
    assert.equal(response.headers.get("set-cookie"), null);
  }
  assert.equal(accounts.size, 0);
});

test("keeps trial quotas separate for different Google subjects", async () => {
  const { env, accounts } = fixture();
  await login(env, await googleToken());
  const second = await login(env, await googleToken({ sub: "second-user", email: "other@example.com" }));
  assert.equal((await second.json()).user.remainingQuota, 5);
  assert.equal(accounts.size, 2);
  assert.equal(accounts.get("google-user-123").data.get("user").email, "reader@example.com");
  assert.equal(accounts.get("second-user").data.get("user").email, "other@example.com");
});

test("rejects invalid, expired and absent sessions", async () => {
  const { env } = fixture();
  const expired = await new SignJWT({})
    .setProtectedHeader({ alg: "HS256" }).setIssuer("sister-storybook").setAudience("sister-storybook")
    .setSubject("google-user-123").setIssuedAt().setExpirationTime("1s ago")
    .sign(new TextEncoder().encode(secret));
  for (const cookie of [undefined, "__Host-storybook_session=bad", `__Host-storybook_session=${expired}`]) {
    const response = await worker.fetch(authRequest("me", { cookie }), env);
    assert.equal(response.status, 401);
    assert.deepEqual(await response.json(), { loggedIn: false });
  }
});

test("blocks cross-origin login and logout and clears the cookie on same-origin logout", async () => {
  const { env } = fixture();
  const credential = await googleToken();
  for (const path of ["google", "logout"]) {
    const response = await worker.fetch(authRequest(path, {
      method: "POST", body: { credential }, requestOrigin: "https://evil.example",
    }), env);
    assert.equal(response.status, 403);
  }
  const response = await worker.fetch(authRequest("logout", { method: "POST" }), env);
  assert.equal(response.status, 200);
  assert.match(response.headers.get("set-cookie"), /^__Host-storybook_session=; Path=\/; Max-Age=0; HttpOnly; Secure; SameSite=Lax$/);
});

test("exposes the client ID and reports missing configuration without affecting other routes", async () => {
  const { env } = fixture();
  assert.deepEqual(await (await worker.fetch(authRequest("config"), env)).json(), { clientId });
  assert.equal((await worker.fetch(authRequest("config"), { ...env, GOOGLE_CLIENT_ID: "" })).status, 503);
  assert.equal((await login({ ...env, SESSION_SECRET: "short" }, await googleToken())).status, 503);
  assert.equal((await worker.fetch(authRequest("google", { method: "POST", body: {} }), env)).status, 400);
});

test("Pages forwards auth requests through its service binding", async () => {
  const request = authRequest("me");
  let forwarded;
  const response = await proxyAuth({
    request,
    env: { STORYBOOK_API: { fetch: async (input) => { forwarded = input; return new Response("ok"); } } },
  });
  assert.equal(forwarded, request);
  assert.equal(await response.text(), "ok");
  assert.equal((await proxyAuth({ request, env: {} })).status, 503);
});
