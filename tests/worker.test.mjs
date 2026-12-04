import { readFile } from "node:fs/promises";
import { test } from "node:test";
import assert from "node:assert/strict";

const source = await readFile(new URL("../worker.js", import.meta.url), "utf8");
const { default: worker } = await import(
  `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`
);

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
