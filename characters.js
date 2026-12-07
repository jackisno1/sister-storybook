import { authenticatedAccount } from "./auth.js";

const roles = ["older", "younger"];
const maxBodyLength = 16 * 1024;

function json(data, status) {
  return Response.json(data, { status, headers: { "Cache-Control": "no-store" } });
}

function validText(value, required = false) {
  return typeof value === "string" && value.length <= 1000 &&
    (!required || value.trim().length > 0) &&
    !/data\s*:\s*(?:image\s*\/|application\s*\/\s*octet-stream)/i.test(value) &&
    !/[A-Za-z0-9+/]{200,}={0,2}/.test(value) &&
    !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value);
}

function validateCharacter(input) {
  if (!input || typeof input !== "object" || Array.isArray(input) ||
      Object.keys(input).some((key) => !["id", "name", "age", "role_type", "traits_json"].includes(key)) ||
      !roles.includes(input.id) || input.role_type !== input.id ||
      !validText(input.name, true) || !Number.isInteger(input.age) || input.age < 1 || input.age > 99 ||
      typeof input.traits_json !== "string" || input.traits_json.length > maxBodyLength) return null;
  let traits;
  try {
    traits = JSON.parse(input.traits_json);
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
  const keys = ["gender", "hairAndOutfit", "favoriteToy", "toyVisualEn"];
  if (!traits || typeof traits !== "object" || Array.isArray(traits) ||
      Object.keys(traits).some((key) => !keys.includes(key)) ||
      !["男生", "女生"].includes(traits.gender) ||
      !["hairAndOutfit", "favoriteToy", "toyVisualEn"].every((key) => validText(traits[key]))) return null;
  return { id: input.id, name: input.name, age: input.age, role_type: input.role_type,
    traits_json: JSON.stringify(traits) };
}

export async function handleCharacters(request, env) {
  const url = new URL(request.url);
  const match = /^\/api\/characters(?:\/([^/]+))?$/.exec(url.pathname);
  if (!match || (match[1] && !roles.includes(match[1]))) return json({ error: "找不到角色" }, 404);
  if ((!match[1] && !["GET", "POST"].includes(request.method)) ||
      (match[1] && request.method !== "DELETE")) return json({ error: "Method Not Allowed" }, 405);
  if (["POST", "DELETE"].includes(request.method) && request.headers.get("Origin") !== url.origin) {
    return json({ error: "不允許跨來源請求" }, 403);
  }
  try {
    const account = await authenticatedAccount(request, env);
    if (!account) return json({ error: "請先登入" }, 401);
    const expectedOwner = request.headers.get("X-Character-Owner");
    if (expectedOwner !== null && expectedOwner !== account.user.sub) {
      return json({ error: "登入帳號已變更，請重新整理頁面" }, 409);
    }
    const target = `https://account.internal/characters${match[1] ? `/${match[1]}` : ""}`;
    if (request.method !== "POST") return await account.stub.fetch(target, { method: request.method });
    if (!request.headers.get("Content-Type")?.toLowerCase().startsWith("application/json")) {
      return json({ error: "請提供 JSON 格式的角色" }, 400);
    }
    if (Number(request.headers.get("Content-Length")) > maxBodyLength) return json({ error: "角色資料過大" }, 413);
    const raw = await request.text();
    if (raw.length > maxBodyLength) return json({ error: "角色資料過大" }, 413);
    let input;
    try {
      input = JSON.parse(raw);
    } catch (error) {
      if (error instanceof SyntaxError) return json({ error: "角色資料不是有效的 JSON" }, 400);
      throw error;
    }
    const character = validateCharacter(input);
    if (!character) return json({ error: "角色格式無效" }, 400);
    return await account.stub.fetch(target, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(character),
    });
  } catch (error) {
    console.error("Cloud characters failed:", error.message);
    return json({ error: "雲端角色暫時無法使用，請稍後再試" }, 503);
  }
}
