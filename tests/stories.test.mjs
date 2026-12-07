import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { SignJWT } from "jose";
import worker, { UserAccount } from "../worker.js";

const origin = "https://storybook.example";
const secret = "a-long-random-test-secret-of-at-least-32-bytes";
const id = "dc6d6992-c65a-4a06-90f0-8266e19b279a";
const character = { name: "姊姊", age: 6, gender: "女生", hairAndOutfit: "短髮",
  favoriteToy: "小熊", toyVisualEn: "teddy bear", appearanceEn: "Taiwanese girl" };
const content = {
  title: "星星的故事",
  pages: [{ page: 1, text: "晚安星星", soundEffect: "叮", imagePrompt: "stars" }],
  bedtimeQuestion: "晚安？",
  characters: { older: character, younger: { ...character, name: "妹妹", age: 3 } },
  selection: { place: "森林", companion: "貓", event: "觀星", dailyDate: "" },
};
const story = { id, title: content.title, summary: "晚安星星",
  content_json: JSON.stringify(content), created_at: "2026-12-07T04:00:00.000Z" };

function fixture() {
  const accounts = new Map();
  const forwarded = [];
  const env = {
    SESSION_SECRET: secret,
    USER_ACCOUNTS: {
      idFromName: (name) => name,
      get(sub) {
        if (!accounts.has(sub)) {
          const db = new DatabaseSync(":memory:");
          const kv = new Map([["user", { sub, email: `${sub}@example.com`, name: sub, remainingQuota: 5 }]]);
          const storage = {
            async get(key) { return structuredClone(kv.get(key)); },
            async put(key, value) { kv.set(key, structuredClone(value)); },
            sql: { exec(query, ...args) {
              if (/^\s*CREATE/i.test(query)) { db.exec(query); return { toArray: () => [] }; }
              const statement = db.prepare(query);
              const rows = /^\s*SELECT/i.test(query) ? statement.all(...args) : (statement.run(...args), []);
              return { toArray: () => rows };
            } },
          };
          accounts.set(sub, { db, object: new UserAccount({ storage, blockConcurrencyWhile: (fn) => fn() }) });
        }
        return { async fetch(url, init) {
          const request = new Request(url, init);
          if (new URL(url).pathname === "/stories" && request.method === "POST") {
            forwarded.push(await request.clone().text());
          }
          return accounts.get(sub).object.fetch(request);
        } };
      },
    },
  };
  return { env, accounts, forwarded };
}

async function cookie(sub) {
  const token = await new SignJWT({}).setProtectedHeader({ alg: "HS256" })
    .setIssuer("sister-storybook").setAudience("sister-storybook").setSubject(sub)
    .setIssuedAt().setExpirationTime("1h").sign(new TextEncoder().encode(secret));
  return `__Host-storybook_session=${token}`;
}

function request(path, { method = "GET", cookie, body, requestOrigin = origin, owner } = {}) {
  const headers = {};
  if (cookie) headers.Cookie = cookie;
  if (owner) headers["X-Story-Owner"] = owner;
  if (method === "POST" || method === "DELETE") headers.Origin = requestOrigin;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  return new Request(`${origin}/api/stories${path}`, {
    method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

test("stores text only, lists lightweight records and isolates users", async () => {
  const { env, accounts, forwarded } = fixture();
  const alice = await cookie("alice");
  const bob = await cookie("bob");
  const saved = await worker.fetch(request("", { method: "POST", cookie: alice, body: story }), env);
  assert.equal(saved.status, 201);
  assert.equal(forwarded.length, 1);
  assert.doesNotMatch(forwarded[0], /data:image|imageUrl|base64/i);
  const stored = accounts.get("alice").db.prepare("SELECT * FROM stories").get();
  assert.deepEqual(Object.keys(stored), ["id", "title", "summary", "content_json", "created_at"]);
  assert.deepEqual(JSON.parse(stored.content_json), content);
  const listing = await (await worker.fetch(request("", { cookie: alice }), env)).json();
  assert.deepEqual(listing.stories, [{ id, title: story.title, summary: story.summary, created_at: story.created_at }]);
  assert.equal((await worker.fetch(request(`/${id}`, { cookie: bob }), env)).status, 404);
  const read = await (await worker.fetch(request(`/${id}`, { cookie: alice }), env)).json();
  assert.deepEqual(JSON.parse(read.content_json), content);
  assert.equal((await worker.fetch(request("", { method: "POST", cookie: alice, body: story }), env)).status, 200);
  const conflict = { ...story, summary: "不同的內容" };
  assert.equal((await worker.fetch(request("", { method: "POST", cookie: alice, body: conflict }), env)).status, 409);
  assert.equal((await worker.fetch(request(`/${id}`, { method: "DELETE", cookie: alice }), env)).status, 204);
  assert.equal((await worker.fetch(request(`/${id}`, { cookie: alice }), env)).status, 404);
});

test("rejects images and malformed data before calling the Durable Object", async () => {
  const { env, forwarded } = fixture();
  const alice = await cookie("alice");
  for (const bad of [
    { ...story, content_json: JSON.stringify({ ...content, pages: [{ ...content.pages[0], imageUrl: "data:image/jpeg;base64,AAAA" }] }) },
    { ...story, content_json: JSON.stringify({ ...content, bedtimeQuestion: "data:image/png;base64,AAAA" }) },
    { ...story, summary: "A".repeat(220) },
    { ...story, content_json: "{invalid" },
  ]) {
    const response = await worker.fetch(request("", { method: "POST", cookie: alice, body: bad }), env);
    assert.equal(response.status, 400);
  }
  assert.equal(forwarded.length, 0);
});

test("requires a valid session and same-origin writes", async () => {
  const { env } = fixture();
  const alice = await cookie("alice");
  assert.equal((await worker.fetch(request(""), env)).status, 401);
  assert.equal((await worker.fetch(request("", { method: "POST", cookie: alice, body: story, requestOrigin: "https://evil.example" }), env)).status, 403);
  assert.equal((await worker.fetch(request(`/${id}`, { method: "DELETE", cookie: alice, requestOrigin: "https://evil.example" }), env)).status, 403);
  assert.equal((await worker.fetch(request("", { method: "POST", cookie: alice, body: story, owner: "bob" }), env)).status, 409);
  assert.equal((await worker.fetch(request("", { cookie: alice, owner: "bob" }), env)).status, 409);
});
