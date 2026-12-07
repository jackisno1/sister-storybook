import { authenticatedAccount } from "./auth.js";

const storyIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const maxBodyLength = 128 * 1024;

function json(data, status) {
  return Response.json(data, { status, headers: { "Cache-Control": "no-store" } });
}

function objectWithKeys(value, keys) {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).every((key) => keys.includes(key));
}

function safeText(value, maxLength, required = false) {
  return typeof value === "string" && value.length <= maxLength &&
    (!required || value.trim().length > 0) &&
    !/data\s*:\s*(?:image\s*\/|application\s*\/\s*octet-stream)/i.test(value) &&
    !/[A-Za-z0-9+/]{200,}={0,2}/.test(value) &&
    !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value);
}

function validContent(content, title) {
  if (!objectWithKeys(content, ["title", "pages", "bedtimeQuestion", "characters", "selection"]) ||
      content.title !== title || !safeText(content.bedtimeQuestion, 3000) ||
      !Array.isArray(content.pages) || content.pages.length < 1 || content.pages.length > 16) return false;
  const seen = new Set();
  for (const page of content.pages) {
    if (!objectWithKeys(page, ["page", "text", "soundEffect", "imagePrompt"]) ||
        !Number.isInteger(page.page) || page.page < 1 || seen.has(page.page) ||
        !safeText(page.text, 5000, true) || !safeText(page.soundEffect, 500) ||
        !safeText(page.imagePrompt, 5000)) return false;
    seen.add(page.page);
  }
  if (!objectWithKeys(content.characters, ["older", "younger"])) return false;
  for (const character of [content.characters.older, content.characters.younger]) {
    if (!objectWithKeys(character, ["name", "age", "gender", "hairAndOutfit", "favoriteToy", "toyVisualEn", "appearanceEn"]) ||
        !Number.isInteger(character.age) || character.age < 1 || character.age > 99 ||
        !["男生", "女生"].includes(character.gender) ||
        !["name", "hairAndOutfit", "favoriteToy", "toyVisualEn", "appearanceEn"]
          .every((field) => safeText(character[field], 1000))) return false;
  }
  return objectWithKeys(content.selection, ["place", "companion", "event", "dailyDate"]) &&
    ["place", "companion", "event", "dailyDate"].every((key) => safeText(content.selection[key], 2000));
}

function validateStory(input) {
  if (!objectWithKeys(input, ["id", "title", "summary", "content_json", "created_at"]) ||
      !storyIdPattern.test(input.id) || !safeText(input.title, 500, true) ||
      !safeText(input.summary, 500) || typeof input.content_json !== "string" ||
      input.content_json.length > maxBodyLength || typeof input.created_at !== "string") return null;
  const date = new Date(input.created_at);
  if (!Number.isFinite(date.getTime()) || date.toISOString() !== input.created_at) return null;
  let content;
  try {
    content = JSON.parse(input.content_json);
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
  if (!validContent(content, input.title)) return null;
  return { id: input.id, title: input.title, summary: input.summary,
    content_json: JSON.stringify(content), created_at: input.created_at };
}

export async function handleStories(request, env) {
  const url = new URL(request.url);
  const match = /^\/api\/stories(?:\/([^/]+))?$/.exec(url.pathname);
  if (!match || (match[1] && !storyIdPattern.test(match[1]))) return json({ error: "找不到故事" }, 404);
  if ((!match[1] && !["GET", "POST"].includes(request.method)) ||
      (match[1] && !["GET", "DELETE"].includes(request.method))) {
    return json({ error: "Method Not Allowed" }, 405);
  }
  if (["POST", "DELETE"].includes(request.method) && request.headers.get("Origin") !== url.origin) {
    return json({ error: "不允許跨來源請求" }, 403);
  }
  try {
    const account = await authenticatedAccount(request, env);
    if (!account) return json({ error: "請先登入" }, 401);
    const expectedOwner = request.headers.get("X-Story-Owner");
    if (expectedOwner !== null && expectedOwner !== account.user.sub) {
      return json({ error: "登入帳號已變更，請重新整理頁面" }, 409);
    }
    const target = `https://account.internal/stories${match[1] ? `/${match[1]}` : ""}`;
    if (request.method !== "POST") return await account.stub.fetch(target, { method: request.method });
    if (!request.headers.get("Content-Type")?.toLowerCase().startsWith("application/json")) {
      return json({ error: "請提供 JSON 格式的故事" }, 400);
    }
    if (Number(request.headers.get("Content-Length")) > maxBodyLength) return json({ error: "故事資料過大" }, 413);
    const raw = await request.text();
    if (raw.length > maxBodyLength) return json({ error: "故事資料過大" }, 413);
    let input;
    try {
      input = JSON.parse(raw);
    } catch (error) {
      if (error instanceof SyntaxError) return json({ error: "故事資料不是有效的 JSON" }, 400);
      throw error;
    }
    const story = validateStory(input);
    if (!story) return json({ error: "故事格式無效，或包含圖片資料" }, 400);
    return await account.stub.fetch(target, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(story),
    });
  } catch (error) {
    console.error("Cloud stories failed:", error.message);
    return json({ error: "雲端書櫃暫時無法使用，請稍後再試" }, 503);
  }
}
