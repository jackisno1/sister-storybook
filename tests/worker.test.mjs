import { test } from "node:test";
import assert from "node:assert/strict";
import worker, { DailyCompanion } from "../worker.js";

const story = {
  title: "Test story",
  pages: [{ page: 1, text: "Hello", imagePrompt: "A picture" }],
  bedtimeQuestion: "Good night?",
};
const success = () =>
  new Response(
    JSON.stringify({
      candidates: [{ content: { parts: [{ text: JSON.stringify(story) }] } }],
    }),
  );
const request = (characters) =>
  new Request("https://example.com", {
    method: "POST",
    body: JSON.stringify({ place: "forest", companion: "cat", event: "help", characters }),
  });
const env = {
  GEMINI_API_KEY: "test-key",
  AI: { run: async () => ({ image: "image-data" }) },
};

test("retries quota-limited models in order and returns the successful story", async () => {
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    calls.push({ url, body: options.body });
    return calls.length < 3 ? new Response("limited", { status: 429 }) : success();
  };
  try {
    const response = await worker.fetch(request(), env);
    const result = await response.json();
    assert.equal(response.status, 200);
    assert.deepEqual(
      calls.map(({ url }) => new URL(url).pathname.split("/").pop()),
      [
        "gemini-3.5-flash-lite:generateContent",
        "gemini-3.8-flash:generateContent",
        "gemini-3.6-flash:generateContent",
      ],
    );
    assert.ok(calls.every(({ body }) => body === calls[0].body));
    assert.equal(result.title, story.title);
    assert.equal(result.pages[0].imageUrl, "data:image/jpeg;base64,image-data");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("reports exhaustion after every model is quota-limited", async () => {
  let calls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    calls++;
    return new Response("limited", { status: 429 });
  };
  try {
    const response = await worker.fetch(request(), env);
    assert.equal(response.status, 500);
    assert.match((await response.json()).error, /所有 Gemini 模型/);
    assert.equal(calls, 4);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("does not retry non-quota errors", async () => {
  let calls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    calls++;
    return new Response(JSON.stringify({ error: { message: "Invalid key" } }), {
      status: 400,
    });
  };
  try {
    const response = await worker.fetch(request(), env);
    assert.equal(response.status, 500);
    assert.equal((await response.json()).error, "Invalid key");
    assert.equal(calls, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("maps selected genders and ages into the story and image prompts", async () => {
  const originalFetch = globalThis.fetch;
  const prompts = [];
  globalThis.fetch = async (_url, options) => {
    prompts.push(JSON.parse(options.body).contents[0].parts[0].text);
    return success();
  };
  try {
    const response = await worker.fetch(request({
      older: { name: "小明", age: 6, gender: "男生", hairAndOutfit: "短髮" },
      younger: { name: "小美", age: 3, gender: "女生" },
    }), env);
    assert.equal(response.status, 200);
    assert.match(prompts[0], /角色一「小明」（6歲，男生，短髮/);
    assert.match(prompts[0], /角色二「小美」（3歲，女生/);
    assert.match(prompts[0], /6-year-old Taiwanese boy \(短髮\)/);
    assert.match(prompts[0], /3-year-old Taiwanese toddler girl/);
    assert.doesNotMatch(prompts[0], /故事主角固定為兩位小女生/);

    await worker.fetch(request({
      older: { age: 3, gender: "male" },
      younger: { age: 6, gender: "female" },
    }), env);
    assert.match(prompts[1], /3-year-old Taiwanese toddler boy/);
    assert.match(prompts[1], /6-year-old Taiwanese girl/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("includes a historical adventure without changing character visual mapping", async () => {
  const originalFetch = globalThis.fetch;
  let prompt;
  globalThis.fetch = async (_url, options) => {
    prompt = JSON.parse(options.body).contents[0].parts[0].text;
    return success();
  };
  try {
    const response = await worker.fetch(new Request("https://example.com", {
      method: "POST",
      body: JSON.stringify({
        place: "星空花園", companion: "愛達", event: "一起觀星",
        characters: { older: { gender: "男生", hairAndOutfit: "短髮" }, younger: { gender: "女生" } },
      }),
    }), env);
    assert.equal(response.status, 200);
    assert.match(prompt, /場景：星空花園/);
    assert.match(prompt, /夥伴：愛達/);
    assert.match(prompt, /事件：一起觀星/);
    assert.match(prompt, /6-year-old Taiwanese boy \(短髮\)/);
    assert.match(prompt, /3-year-old Taiwanese toddler girl/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("rejects unsupported genders without calling Gemini", async () => {
  const originalFetch = globalThis.fetch;
  let called = false;
  globalThis.fetch = async () => {
    called = true;
    return success();
  };
  try {
    const response = await worker.fetch(request({ older: { gender: "unknown" } }), env);
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /性別必須是女生或男生/);
    assert.equal(called, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

const photoRequest = (image) =>
  new Request("https://example.com/describe-character", {
    method: "POST",
    body: JSON.stringify({ image }),
  });

test("describes a photo using Gemini without generating story images", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (_url, options) => {
    calls.push(JSON.parse(options.body));
    if (calls.length === 1) return new Response("limited", { status: 429 });
    return new Response(JSON.stringify({
      candidates: [{ content: { parts: [{ text: JSON.stringify({ hairAndOutfit: "短髮、藍色上衣", age: 5, gender: "男生" }) }] } }],
    }));
  };
  try {
    const response = await worker.fetch(photoRequest("data:image/jpeg;base64,YWJj"), {
      ...env,
      AI: { run: () => { throw new Error("unexpected image generation"); } },
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { hairAndOutfit: "短髮、藍色上衣", age: 5, gender: "男生" });
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1].contents[0].parts[1], {
      inlineData: { mimeType: "image/jpeg", data: "YWJj" },
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("reports uncertain age and gender without guessing", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    candidates: [{ content: { parts: [{ text: JSON.stringify({ hairAndOutfit: "黑髮", age: 0, gender: "不確定" }) }] } }],
  }));
  try {
    const response = await worker.fetch(photoRequest("data:image/jpeg;base64,YWJj"), env);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { hairAndOutfit: "黑髮", age: null, gender: null });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("rejects malformed age or gender in photo analysis", async () => {
  const originalFetch = globalThis.fetch;
  try {
    for (const result of [
      { age: 100, gender: "女生" },
      { age: 3.5, gender: "女生" },
      { age: 5, gender: "未知" },
      { age: 5 },
    ]) {
      globalThis.fetch = async () => new Response(JSON.stringify({
        candidates: [{ content: { parts: [{ text: JSON.stringify({ hairAndOutfit: "黑髮", ...result }) }] } }],
      }));
      const response = await worker.fetch(photoRequest("data:image/jpeg;base64,YWJj"), env);
      assert.equal(response.status, 500);
      assert.match((await response.json()).error, /無效的年齡或性別/);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("rejects invalid and oversized photos before calling Gemini", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = () => { throw new Error("unexpected Gemini call"); };
  try {
    for (const image of [
      "",
      "data:image/png;base64,YWJj",
      "data:image/jpeg;base64,invalid!",
      `data:image/jpeg;base64,${"Y".repeat(2_796_204)}`,
    ]) {
      const response = await worker.fetch(photoRequest(image), env);
      assert.equal(response.status, 400);
      assert.match((await response.json()).error, /JPEG/);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("reports when Gemini cannot describe a person", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    candidates: [{ content: { parts: [{ text: '{"hairAndOutfit":""}' }] } }],
  }));
  try {
    const response = await worker.fetch(photoRequest("data:image/jpeg;base64,YWJj"), env);
    assert.equal(response.status, 500);
    assert.match((await response.json()).error, /沒有清楚可辨識的人物/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

function dailyFixture(initialKV = {}) {
  const kv = new Map(Object.entries(initialKV).map(([key, value]) => [key, JSON.stringify(value)]));
  const storage = new Map();
  const writes = [];
  const dailyEnv = {
    ...env,
    STORYBOOK_KV: {
      async get(key) { return kv.has(key) ? JSON.parse(kv.get(key)) : null; },
      async put(key, value) { writes.push(key); kv.set(key, value); },
    },
  };
  const object = new DailyCompanion({
    storage: {
      async get(key) { return structuredClone(storage.get(key)); },
      async put(key, value) {
        const entries = typeof key === "string" ? [[key, value]] : Object.entries(key);
        for (const [k, v] of entries) storage.set(k, structuredClone(v));
      },
      async delete(key) { storage.delete(key); },
    },
  }, dailyEnv);
  dailyEnv.DAILY_COMPANION = {
    idFromName: (name) => name,
    get: () => ({ fetch: (request) => object.fetch(request) }),
  };
  return { object, dailyEnv, kv, storage, writes };
}

function setDate(iso) {
  const RealDate = globalThis.Date;
  globalThis.Date = class extends RealDate {
    constructor(...args) { super(...(args.length ? args : [iso])); }
  };
  return () => { globalThis.Date = RealDate; };
}

function mockDailyFetch() {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push(String(url));
    if (String(url).startsWith("https://api.wikimedia.org/")) {
      return Response.json({ births: [
        biographyEntry("愛達", 1815),
        biographyEntry("小明", 1900),
      ] });
    }
    const prompt = JSON.parse(options.body).contents[0].parts[0].text;
    const choices = JSON.parse(prompt.slice(prompt.lastIndexOf("\n") + 1));
    return Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify({
      suitable: true, companion: choices[0].name, adventure: "一起看星星", scene: "星空花園",
      ...dailyIntroduction(),
    }) }] } }] });
  };
  return { calls, restore: () => { globalThis.fetch = originalFetch; } };
}

function dailyIntroduction() {
  return {
    contribution: "她寫下計算的方法，把一步一步的計算方式記錄下來，讓大家可以認識這些方法，也能看見她的工作。",
    detail: "她的工作影響了許多人。她把自己的想法寫下來，這些想法也讓更多人看見，認識她的工作。",
    trait: "她喜歡思考問題，也善於動腦筋。遇到需要計算的事情，她會用思考來尋找方法，也把方法寫下來。",
    contributionEvidence: "寫下計算的方法",
    detailEvidence: "她的工作影響了許多人",
    traitEvidence: "喜歡思考問題",
  };
}

function biographyEntry(name, year) {
  return {
    year, text: `${name}，數學家`,
    pages: [{
      title: name,
      extract: `${name}是一位數學家，寫下計算的方法，也喜歡思考問題。${"她的工作影響了許多人。".repeat(4)}`,
      content_urls: { desktop: { page: `https://zh.wikipedia.org/wiki/${name}` } },
    }],
  };
}

const dailyRequest = () => new Request("https://example.com/api/daily-companion");

test("serializes concurrent daily requests, persists KV and uses Taipei date", async () => {
  const restoreDate = setDate("2026-12-06T16:00:00Z");
  const mocked = mockDailyFetch();
  const { dailyEnv, kv, writes } = dailyFixture();
  try {
    const responses = await Promise.all(Array.from({ length: 8 }, () => worker.fetch(dailyRequest(), dailyEnv)));
    const results = await Promise.all(responses.map((response) => response.json()));
    assert.ok(responses.every((response) => response.status === 200));
    assert.ok(results.every((result) => JSON.stringify(result) === JSON.stringify(results[0])));
    assert.equal(results[0].date, "2026-12-07");
    assert.equal(results[0].monthDay, "12-07");
    assert.equal(results[0].historicalFact.includes(results[0].companion), true);
    assert.match(results[0].historicalFact, /寫下計算的方法/);
    assert.match(results[0].historicalFact, /喜歡思考問題/);
    assert.match(results[0].historicalFact, /列表記載/);
    assert.equal(results[0].sourceUrl, `https://zh.wikipedia.org/wiki/${results[0].companion}`);
    assert.deepEqual(JSON.parse(kv.get("daily:2026-12-07")), results[0]);
    assert.deepEqual(JSON.parse(kv.get("recent:companions")), [results[0].companion]);
    assert.deepEqual(writes, ["daily:2026-12-07", "recent:companions"]);
    assert.equal(mocked.calls.length, 2);
    assert.equal(responses[0].headers.get("access-control-allow-origin"), "*");
    assert.equal(responses[0].headers.get("cache-control"), "no-store");
  } finally {
    mocked.restore();
    restoreDate();
  }
});

test("loads existing KV settings without a recognized legacy birth sentence", async () => {
  const restoreDate = setDate("2026-12-07T04:00:00Z");
  const saved = { date: "2026-12-07", monthDay: "12-07", companion: "愛達", adventure: "冒險",
    scene: "場景", historicalFact: "史實", sourceUrl: "https://zh.wikipedia.org/" };
  const { dailyEnv, writes } = dailyFixture({ "daily:2026-12-07": saved });
  try {
    const response = await worker.fetch(dailyRequest(), dailyEnv);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), saved);
    assert.deepEqual(writes, []);
  } finally {
    restoreDate();
  }
});

test("excludes recent companions and retains the latest fourteen", async () => {
  const restoreDate = setDate("2026-12-07T04:00:00Z");
  const mocked = mockDailyFetch();
  const recent = [...Array.from({ length: 13 }, (_, i) => `人物${i}`), "愛達"];
  const { dailyEnv, kv } = dailyFixture({ "recent:companions": recent });
  try {
    const response = await worker.fetch(dailyRequest(), dailyEnv);
    assert.equal((await response.json()).companion, "小明");
    assert.deepEqual(JSON.parse(kv.get("recent:companions")), [...recent.slice(1), "小明"]);
  } finally {
    mocked.restore();
    restoreDate();
  }
});

test("retries incomplete KV writes without regenerating even after the date changes", async () => {
  let restoreDate = setDate("2026-12-06T15:59:00Z");
  const mocked = mockDailyFetch();
  const { dailyEnv, kv } = dailyFixture();
  const put = dailyEnv.STORYBOOK_KV.put;
  let fail = true;
  dailyEnv.STORYBOOK_KV.put = async (key, value) => {
    if (key === "recent:companions" && fail) {
      fail = false;
      throw new Error("KV unavailable");
    }
    return put(key, value);
  };
  try {
    assert.equal((await worker.fetch(dailyRequest(), dailyEnv)).status, 500);
    restoreDate();
    restoreDate = setDate("2026-12-06T16:01:00Z");
    const response = await worker.fetch(dailyRequest(), dailyEnv);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).date, "2026-12-07");
    assert.ok(kv.has("daily:2026-12-06"));
    assert.equal(JSON.parse(kv.get("recent:companions")).length, 2);
    assert.equal(mocked.calls.length, 4);
  } finally {
    mocked.restore();
    restoreDate();
  }
});

test("rejects malformed or repeated generated historical figures", async () => {
  const restoreDate = setDate("2026-12-07T04:00:00Z");
  const originalFetch = globalThis.fetch;
  const { dailyEnv, kv } = dailyFixture();
  globalThis.fetch = async (url) => String(url).includes("wikimedia.org")
    ? Response.json({ births: [biographyEntry("小明", 1900)] })
    : Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify({
      suitable: true, companion: "虛構人物", adventure: "冒險", scene: "場景",
      ...dailyIntroduction(),
    }) }] } }] });
  try {
    const response = await worker.fetch(dailyRequest(), dailyEnv);
    assert.equal(response.status, 500);
    assert.match((await response.json()).error, /設定無效/);
    assert.equal(kv.size, 0);
  } finally {
    globalThis.fetch = originalFetch;
    restoreDate();
  }
});

test("does not save a contribution or trait without evidence from the selected biography", async () => {
  const restoreDate = setDate("2026-12-07T04:00:00Z");
  const originalFetch = globalThis.fetch;
  const { dailyEnv, kv } = dailyFixture();
  globalThis.fetch = async (url) => String(url).includes("wikimedia.org")
    ? Response.json({ births: [biographyEntry("小明", 1900)] })
    : Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify({
      suitable: true, companion: "小明", adventure: "冒險", scene: "場景",
      ...dailyIntroduction(), contributionEvidence: "發明火箭",
    }) }] } }] });
  try {
    const response = await worker.fetch(dailyRequest(), dailyEnv);
    assert.equal(response.status, 500);
    assert.match((await response.json()).error, /缺少史料依據/);
    assert.equal(kv.size, 0);
  } finally {
    globalThis.fetch = originalFetch;
    restoreDate();
  }
});

test("reports a birth date disagreement and uses the article date on a saved daily figure", async () => {
  const restoreDate = setDate("2026-12-09T04:00:00Z");
  const originalFetch = globalThis.fetch;
  const saved = { date: "2026-12-09", monthDay: "12-09", companion: "孟小冬", adventure: "冒險",
    scene: "場景", historicalFact: "1907年12月9日，孟小冬出生。原有介紹。", sourceUrl: "https://zh.wikipedia.org/wiki/孟小冬" };
  const { dailyEnv, kv, storage } = dailyFixture();
  storage.set("daily:2026-12-09", { daily: saved, dailyPending: false, recentPending: false });
  const entry = biographyEntry("孟小冬", 1907);
  entry.pages[0].extract = `孟小冬（1908年12月9日—1977年5月26日）${entry.pages[0].extract}`;
  let calls = 0;
  globalThis.fetch = async (url) => {
    calls++;
    assert.ok(String(url).includes("wikimedia.org"));
    return Response.json({ births: [entry] });
  };
  try {
    const response = await worker.fetch(dailyRequest(), dailyEnv);
    const daily = await response.json();
    assert.equal(response.status, 200);
    assert.match(daily.historicalFact, /人物條目記載，孟小冬於1908年12月9日出生/);
    assert.match(daily.historicalFact, /列表則記為1907年12月9日，兩處資料不一致/);
    assert.match(daily.historicalFact, /原有介紹。$/);
    assert.equal(daily.adventure, "冒險");
    assert.deepEqual(JSON.parse(kv.get("daily:2026-12-09")), daily);
    assert.deepEqual(await (await worker.fetch(dailyRequest(), dailyEnv)).json(), daily);
    assert.equal(calls, 1);
  } finally {
    globalThis.fetch = originalFetch;
    restoreDate();
  }
});

test("uses the article date for a newly generated figure when the list disagrees", async () => {
  const restoreDate = setDate("2026-12-09T04:00:00Z");
  const originalFetch = globalThis.fetch;
  const entry = biographyEntry("孟小冬", 1907);
  entry.pages[0].extract = `孟小冬（1908年12月9日—1977年5月26日）${entry.pages[0].extract}`;
  const { dailyEnv } = dailyFixture();
  globalThis.fetch = async (url) => String(url).includes("wikimedia.org")
    ? Response.json({ births: [entry] })
    : Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify({
      suitable: true, companion: "孟小冬", adventure: "冒險", scene: "場景", ...dailyIntroduction(),
    }) }] } }] });
  try {
    const response = await worker.fetch(dailyRequest(), dailyEnv);
    assert.equal(response.status, 200);
    assert.match((await response.json()).historicalFact, /1908年12月9日出生。.*1907年12月9日/);
  } finally {
    globalThis.fetch = originalFetch;
    restoreDate();
  }
});

test("keeps a saved KV record unchanged if its birth date cannot be checked", async () => {
  const restoreDate = setDate("2026-12-09T04:00:00Z");
  const originalFetch = globalThis.fetch;
  const saved = { date: "2026-12-09", monthDay: "12-09", companion: "孟小冬", adventure: "冒險",
    scene: "場景", historicalFact: "1907年12月9日，孟小冬出生。原有介紹。", sourceUrl: "https://zh.wikipedia.org/wiki/孟小冬" };
  const { dailyEnv, kv, writes } = dailyFixture({ "daily:2026-12-09": saved });
  globalThis.fetch = async () => new Response("unavailable", { status: 503 });
  try {
    const response = await worker.fetch(dailyRequest(), dailyEnv);
    assert.equal(response.status, 500);
    assert.match((await response.json()).error, /無法取得歷史資料/);
    assert.deepEqual(JSON.parse(kv.get("daily:2026-12-09")), saved);
    assert.deepEqual(writes, []);
  } finally {
    globalThis.fetch = originalFetch;
    restoreDate();
  }
});

test("retries a failed KV sync of a corrected birth date without regenerating", async () => {
  const restoreDate = setDate("2026-12-09T04:00:00Z");
  const originalFetch = globalThis.fetch;
  const saved = { date: "2026-12-09", monthDay: "12-09", companion: "孟小冬", adventure: "冒險",
    scene: "場景", historicalFact: "1907年12月9日，孟小冬出生。原有介紹。", sourceUrl: "https://zh.wikipedia.org/wiki/孟小冬" };
  const entry = biographyEntry("孟小冬", 1907);
  entry.pages[0].extract = `孟小冬（1908年12月9日—1977年5月26日）${entry.pages[0].extract}`;
  const { dailyEnv, kv } = dailyFixture({ "daily:2026-12-09": saved });
  let fetches = 0;
  globalThis.fetch = async () => {
    fetches++;
    return Response.json({ births: [entry] });
  };
  const put = dailyEnv.STORYBOOK_KV.put;
  let fail = true;
  dailyEnv.STORYBOOK_KV.put = async (key, value) => {
    if (fail) {
      fail = false;
      throw new Error("KV unavailable");
    }
    return put(key, value);
  };
  try {
    assert.equal((await worker.fetch(dailyRequest(), dailyEnv)).status, 500);
    const response = await worker.fetch(dailyRequest(), dailyEnv);
    const updated = await response.json();
    assert.equal(response.status, 200);
    assert.match(updated.historicalFact, /1908年12月9日/);
    assert.deepEqual(JSON.parse(kv.get("daily:2026-12-09")), updated);
    assert.equal(fetches, 1);
  } finally {
    globalThis.fetch = originalFetch;
    restoreDate();
  }
});

test("does not use unrelated linked pages as a person's biography", async () => {
  const restoreDate = setDate("2026-12-07T04:00:00Z");
  const originalFetch = globalThis.fetch;
  const { dailyEnv, kv } = dailyFixture();
  globalThis.fetch = async () => Response.json({
    births: [{ ...biographyEntry("小明", 1900), pages: biographyEntry("別人", 1900).pages }],
  });
  try {
    const response = await worker.fetch(dailyRequest(), dailyEnv);
    assert.equal(response.status, 500);
    assert.match((await response.json()).error, /沒有足夠的歷史人物簡介/);
    assert.equal(kv.size, 0);
  } finally {
    globalThis.fetch = originalFetch;
    restoreDate();
  }
});
