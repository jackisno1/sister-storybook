import { handleAuth } from "./auth.js";
import { handleCharacters } from "./characters.js";
import { handleStories } from "./stories.js";
export { UserAccount } from "./auth.js";

const GEMINI_MODELS = [
  "gemini-3.5-flash-lite",
  "gemini-3.8-flash",
  "gemini-3.6-flash",
  "gemini-4-hydrogen",
];

async function generateWithGemini(env, body) {
  for (const model of GEMINI_MODELS) {
    const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(env.GEMINI_API_KEY)}`;
    const response = await fetch(geminiUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (response.status === 429) {
      console.warn(`Gemini model ${model} quota or rate limit reached`);
      continue;
    }
    const data = await response.json();
    if (!response.ok || data.error) {
      throw new Error(data.error?.message || `Gemini HTTP ${response.status}`);
    }
    const candidate = data.candidates?.[0];
    const text = candidate?.content?.parts?.map((p) => p.text || "").join("") || "";
    if (!text) {
      throw new Error(`Gemini 無文字輸出 (finishReason: ${candidate?.finishReason || "unknown"})`);
    }
    return text;
  }
  throw new Error("所有 Gemini 模型都已達到配額或速率限制，請稍後再試");
}

function taipeiDate() {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Taipei", year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(new Date());
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return { date: `${values.year}-${values.month}-${values.day}`, monthDay: `${values.month}-${values.day}` };
}

function validDaily(value, date) {
  return value && value.date === date &&
    value.monthDay === date.slice(5) &&
    ["companion", "adventure", "scene", "historicalFact", "sourceUrl"]
      .every((key) => typeof value[key] === "string" && value[key].trim());
}

async function fetchBirths(monthDay) {
  const [month, day] = monthDay.split("-");
  const response = await fetch(`https://api.wikimedia.org/feed/v1/wikipedia/zh/onthisday/births/${month}/${day}`, {
    headers: { "User-Agent": "SisterStorybook/1.0 (daily historical companion; https://github.com/jackisno1/sister-storybook)" },
  });
  if (!response.ok) throw new Error(`無法取得歷史資料（HTTP ${response.status}）`);
  const data = await response.json();
  if (!Array.isArray(data.births)) throw new Error("歷史資料格式無效");
  return data.births;
}

function birthCandidate(entry) {
  if (!Number.isInteger(entry.year) || entry.year <= 0 || typeof entry.text !== "string") return null;
  const name = entry.text.split(/[，,]/)[0].trim();
  const page = Array.isArray(entry.pages)
    ? entry.pages.find((item) => item.title === name && typeof item.extract === "string" &&
        item.extract.trim().length >= 50 && typeof item.content_urls?.desktop?.page === "string" &&
        item.content_urls.desktop.page.startsWith("https://zh.wikipedia.org/wiki/"))
    : null;
  return page && { name, year: entry.year, biography: page.extract.trim().slice(0, 1000),
    sourceUrl: page.content_urls.desktop.page };
}

function birthFact(choice, monthDay) {
  const [month, day] = monthDay.split("-").map(Number);
  const birth = choice.biography.slice(0, 200).match(/[（(][^\d）)]{0,80}(\d{3,4})年\s*(\d{1,2})月\s*(\d{1,2})日\s*[—–－-]/);
  const listed = `${choice.year}年${month}月${day}日`;
  if (!birth) return `維基百科「歷史上的今天」列表記載，${choice.name}於${listed}出生。`;
  const [, year, birthMonth, birthDay] = birth.map(Number);
  let fact = `維基百科人物條目記載，${choice.name}於${year}年${birthMonth}月${birthDay}日出生。`;
  if (year !== choice.year || birthMonth !== month || birthDay !== day) {
    fact += `「歷史上的今天」列表則記為${listed}，兩處資料不一致，建議查閱其他資料確認。`;
  }
  return fact;
}

async function createDaily(env, date, monthDay, recent) {
  const candidates = (await fetchBirths(monthDay))
    .map(birthCandidate)
    .filter((entry) => entry && entry.year <= 1950)
    .filter((entry) => entry && entry.name && !recent.includes(entry.name));
  if (!candidates.length) throw new Error("今天沒有足夠的歷史人物簡介，請稍後再試");
  // Shuffle before limiting the prompt so every eligible figure has a chance.
  for (let i = candidates.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [candidates[i], candidates[j]] = [candidates[j], candidates[i]];
  }
  const choices = candidates.slice(0, 40);
  const text = await generateWithGemini(env, {
    contents: [{ parts: [{ text: `今天是 ${monthDay}。以下人物在這一天出生，biography 是維基百科的人物簡介。請選一位簡介中有具體貢獻，且其貢獻能讓 3 至 6 歲孩子理解、適合睡前談論的人物，例如創造音樂、畫畫、發明或探索自然；避免戰爭、暴力與恐怖內容。companion 必須完全等於清單中的 name。
用繁體中文、短句和幼兒熟悉的詞，分別寫 contribution（簡介有記載的具體貢獻，對人們的意義僅在簡介明確記載時說明）和 trait（有簡介中具體事蹟支持的特質，如喜歡觀察、擅長創作；不要猜測內心或編造軼事）。contributionEvidence 與 traitEvidence 分別引用所選 biography 中支持各敘述的連續原文，不能改字。不能只寫職業、獎項或抽象讚美；若資料不足以確定貢獻或特質，不要選該人物。若清單中都不符合，suitable 設為 false，其他欄位留空。
另外提供溫暖、適合睡前的虛構 adventure 和 scene，與真實史實分開，不要把想像內容當作史實。\n${JSON.stringify(choices)}` }] }],
    generationConfig: {
      responseMimeType: "application/json",
      responseSchema: {
        type: "OBJECT",
        properties: {
          suitable: { type: "BOOLEAN" },
          companion: { type: "STRING" },
          adventure: { type: "STRING" },
          scene: { type: "STRING" },
          contribution: { type: "STRING" },
          trait: { type: "STRING" },
          contributionEvidence: { type: "STRING" },
          traitEvidence: { type: "STRING" },
        },
        required: ["suitable", "companion", "adventure", "scene", "contribution", "trait",
          "contributionEvidence", "traitEvidence"],
      },
      maxOutputTokens: 1024,
    },
  });
  const result = JSON.parse(text);
  if (result.suitable === false) throw new Error("今天沒有適合幼兒且史料足夠的歷史人物，請稍後再試");
  const choice = choices.find(({ name }) => name === result.companion);
  const hasText = (value) => typeof value === "string" && value.trim().length > 0;
  const hasEvidence = (value) => hasText(value) && value.trim().length >= 4 &&
    choice?.biography.includes(value.trim());
  if (result.suitable !== true || !choice || !hasText(result.contribution) || !hasText(result.trait) ||
      !hasEvidence(result.contributionEvidence) || !hasEvidence(result.traitEvidence)) {
    throw new Error("產生的歷史人物設定無效或缺少史料依據，請重試");
  }
  const daily = { companion: result.companion, adventure: result.adventure, scene: result.scene,
    historicalFact: `${birthFact(choice, monthDay)}${result.contribution.trim()} ${result.trait.trim()}`,
    date, monthDay, sourceUrl: choice.sourceUrl };
  if (!validDaily(daily, date)) {
    throw new Error("產生的歷史人物設定無效，請重試");
  }
  return daily;
}

// All daily reads and first-time writes pass through one object. KV is a
// persistent mirror, not the authority for reads after a write.
export class DailyCompanion {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.queue = Promise.resolve();
  }

  async fetch() {
    const operation = this.queue.then(() => this.getDaily());
    this.queue = operation.catch(() => {});
    try {
      return Response.json(await operation, { headers: { "Cache-Control": "no-store" } });
    } catch (error) {
      console.error("Daily companion failed:", error.message);
      return Response.json({ error: error.message }, { status: 500, headers: { "Cache-Control": "no-store" } });
    }
  }

  async getDaily() {
    const pendingKey = await this.state.storage.get("pending");
    if (pendingKey) await this.syncToKV(pendingKey);
    const { date, monthDay } = taipeiDate();
    const key = `daily:${date}`;
    let record = await this.state.storage.get(key);
    if (!record) {
      const saved = await this.env.STORYBOOK_KV.get(key, "json");
      if (saved !== null) {
        if (!validDaily(saved, date)) throw new Error("KV 中的今日設定格式無效");
        record = { daily: saved, dailyPending: false, recentPending: false };
        await this.state.storage.put(key, record);
      } else {
        let recent = await this.state.storage.get("recent:companions");
        if (recent === undefined) recent = await this.env.STORYBOOK_KV.get("recent:companions", "json") ?? [];
        if (!Array.isArray(recent) || !recent.every((item) => typeof item === "string")) {
          throw new Error("近期歷史人物紀錄格式無效");
        }
        const daily = await createDaily(this.env, date, monthDay, recent);
        recent = [...recent, daily.companion].slice(-14);
        record = { daily, recent, birthDateChecked: true, dailyPending: true, recentPending: true };
        await this.state.storage.put({ [key]: record, "recent:companions": recent, pending: key });
      }
    }
    if (!record.birthDateChecked) {
      const prefix = record.daily.historicalFact.match(/^\d{1,4}年\d{1,2}月\d{1,2}日，/);
      const suffix = `${record.daily.companion}出生。`;
      if (prefix && record.daily.historicalFact.slice(prefix[0].length).startsWith(suffix)) {
        const candidates = (await fetchBirths(monthDay)).map(birthCandidate);
        const choice = candidates.find((item) => item && item.name === record.daily.companion &&
          item.sourceUrl === record.daily.sourceUrl);
        if (!choice) throw new Error("無法確認已保存人物的出生資料，請稍後再試");
        const rest = record.daily.historicalFact.slice(prefix[0].length + suffix.length);
        record = { ...record, daily: { ...record.daily, historicalFact: `${birthFact(choice, monthDay)}${rest}` },
          birthDateChecked: true, dailyPending: true };
        await this.state.storage.put({ [key]: record, pending: key });
      }
    }
    if (record.dailyPending || record.recentPending) {
      await this.syncToKV(key);
    }
    return record.daily;
  }

  async syncToKV(key) {
    const record = await this.state.storage.get(key);
    if (!record) throw new Error("待同步的今日設定不存在");
    if (record.dailyPending) {
      await this.env.STORYBOOK_KV.put(key, JSON.stringify(record.daily));
      record.dailyPending = false;
      await this.state.storage.put(key, record);
    }
    if (record.recentPending) {
      await this.env.STORYBOOK_KV.put("recent:companions", JSON.stringify(record.recent));
      record.recentPending = false;
      await this.state.storage.put(key, record);
    }
    await this.state.storage.delete("pending");
  }
}

export default {
  async fetch(request, env) {
    if (new URL(request.url).pathname === "/api/characters" ||
        new URL(request.url).pathname.startsWith("/api/characters/")) {
      return handleCharacters(request, env);
    }
    if (new URL(request.url).pathname === "/api/stories" ||
        new URL(request.url).pathname.startsWith("/api/stories/")) {
      return handleStories(request, env);
    }
    if (new URL(request.url).pathname.startsWith("/api/auth/")) {
      return handleAuth(request, env);
    }
    const corsHeaders = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
    };

    if (request.method === "OPTIONS") {
      return new Response(null, { headers: corsHeaders });
    }

    const path = new URL(request.url).pathname;
    if (path === "/api/daily-companion" && request.method === "GET") {
      try {
        const id = env.DAILY_COMPANION.idFromName("daily-companion");
        const response = await env.DAILY_COMPANION.get(id).fetch(request);
        const headers = new Headers(response.headers);
        for (const [name, value] of Object.entries(corsHeaders)) headers.set(name, value);
        return new Response(response.body, { status: response.status, headers });
      } catch (error) {
        console.error("Daily companion unavailable:", error.message);
        return Response.json({ error: "無法取得今日歷史冒險，請稍後再試" }, {
          status: 500, headers: { ...corsHeaders, "Cache-Control": "no-store" },
        });
      }
    }
    if (request.method !== "POST" || path === "/api/daily-companion" || path === "/api/daily-companion/regenerate") {
      return new Response("Method Not Allowed", {
        status: 405,
        headers: corsHeaders,
      });
    }

    function normalizeGender(gender) {
      const value = String(gender ?? "").trim().toLowerCase();
      if (value.includes("男") || value === "boy" || value === "male") return "男生";
      if (value.includes("女") || value === "girl" || value === "female") return "女生";
      return null;
    }

    function buildAppearanceEn(char, fallback) {
      const age = Number(char.age) > 0 ? Number(char.age) : fallback.age;
      const roleEn = `${age <= 4 ? "toddler " : ""}${char.gender === "男生" ? "boy" : "girl"}`;

      const outfitText = String(char.hairAndOutfit || "").trim();
      // 如果使用者沒改髮型/服裝，且性別跟預設相反，就不要沿用預設的「雙馬尾/洋裝」
      const isDefaultOutfit = outfitText === fallback.hairAndOutfit;
      const genderChangedFromDefault =
        (fallback.gender === "女生" && roleEn.includes("boy")) ||
        (fallback.gender === "男生" && roleEn.includes("girl"));

      if (!outfitText || (isDefaultOutfit && genderChangedFromDefault)) {
        return `${age}-year-old Taiwanese ${roleEn}`;
      }

      return `${age}-year-old Taiwanese ${roleEn} (${outfitText})`;
    }

    try {
      const body = await request.json();
      if (new URL(request.url).pathname === "/describe-character") {
        const { image } = body;
        const prefix = "data:image/jpeg;base64,";
        const encoded = typeof image === "string" && image.startsWith(prefix)
          ? image.slice(prefix.length)
          : "";
        const padding = encoded.endsWith("==") ? 2 : encoded.endsWith("=") ? 1 : 0;
        if (
          !encoded ||
          encoded.length % 4 !== 0 ||
          encoded.length > 2_796_204 ||
          encoded.length / 4 * 3 - padding > 2 * 1024 * 1024 ||
          !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)
        ) {
          return new Response(JSON.stringify({ error: "請提供有效且不超過 2 MB 的 JPEG 照片" }), {
            status: 400,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }
        const text = await generateWithGemini(env, {
          contents: [{
            parts: [
              { text: "請為兒童繪本的角色卡描述照片中一位人物可見的髮型、髮色、服裝和配件，使用簡短繁體中文。估計人物年齡（1 至 99 歲的整數）與外表呈現的性別（男生或女生）；如果年齡無法判斷或小於 1 歲，年齡回傳 0，如果性別外表無法判斷，性別回傳「不確定」。不要推測身份或其他個人資訊。若沒有清楚可見的人物，髮型與服裝描述回傳空字串。" },
              { inlineData: { mimeType: "image/jpeg", data: encoded } },
            ],
          }],
          generationConfig: {
            responseMimeType: "application/json",
            responseSchema: {
              type: "OBJECT",
              properties: {
                hairAndOutfit: { type: "STRING" },
                age: { type: "INTEGER" },
                gender: { type: "STRING", enum: ["男生", "女生", "不確定"] },
              },
              required: ["hairAndOutfit", "age", "gender"],
            },
            maxOutputTokens: 512,
          },
        });
        const { hairAndOutfit: description, age, gender } = JSON.parse(text);
        if (typeof description !== "string" || !description.trim()) {
          throw new Error("照片中沒有清楚可辨識的人物，請換一張照片");
        }
        if (!Number.isInteger(age) || age < 0 || age > 99 ||
            !["男生", "女生", "不確定"].includes(gender)) {
          throw new Error("照片分析回傳了無效的年齡或性別，請重試");
        }
        return new Response(JSON.stringify({
          hairAndOutfit: description.trim(),
          age: age === 0 ? null : age,
          gender: gender === "不確定" ? null : gender,
        }), {
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      const { place, companion, event, characters = {} } = body;
      const defaultOlder = {
        age: 6,
        gender: "女生",
        name: "姊姊",
        hairAndOutfit: "綁雙馬尾、穿黃色連身裙",
        favoriteToy: "Elsa 玩偶",
        toyVisualEn: "Elsa in Frozen",
      };

      const defaultYounger = {
        age: 3,
        gender: "女生",
        name: "妹妹",
        hairAndOutfit: "短髮戴紅色髮夾、穿粉色吊帶褲",
        favoriteToy: "企鵝玩偶",
        toyVisualEn: "cute little white plush penguin",
      };

      const olderRaw = { ...defaultOlder, ...(characters.older || {}) };
      const youngerRaw = { ...defaultYounger, ...(characters.younger || {}) };

      for (const [character, fallback] of [
        [olderRaw, defaultOlder],
        [youngerRaw, defaultYounger],
      ]) {
        character.gender = normalizeGender(character.gender ?? fallback.gender);
        if (!character.gender) {
          return new Response(JSON.stringify({ error: "性別必須是女生或男生" }), {
            status: 400,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }
      }

      const older = {
        ...olderRaw,
        appearanceEn: buildAppearanceEn(olderRaw, defaultOlder),
      };

      const younger = {
        ...youngerRaw,
        appearanceEn: buildAppearanceEn(youngerRaw, defaultYounger),
      };

      const systemPrompt = `
你是一位專為 ${older.age} 歲與 ${younger.age} 歲孩子寫睡前繪本的兒童文學作家。
故事主角固定為以下兩位孩子，並各自帶著最喜歡的玩偶一起冒險：
- 角色一「${older.name}」（${older.age}歲，${older.gender}，${older.hairAndOutfit}，最喜歡抱著「${older.favoriteToy}」）：聰明勇敢、喜歡照顧同伴與分享。
- 角色二「${younger.name}」（${younger.age}歲，${younger.gender}，${younger.hairAndOutfit}，最喜歡抱著「${younger.favoriteToy}」）：好奇可愛、容易被小細節吸引。

請根據使用者選擇的「場景：${place}」、「夥伴：${companion}」、「事件：${event}」，創作一個溫馨、節奏輕快的 6 頁繪本故事：
1. 故事中請自然使用「${older.name}」與「${younger.name}」的名字，並讓他們的「${older.favoriteToy}」與「${younger.favoriteToy}」在冒險或安撫情緒時派上用場。
2. 每頁文字控制在 120～200 個繁體中文字以內，多用短句、對話與生動的擬聲詞（如：咕嚕咕嚕、閃亮亮、蹦蹦跳），方便睡前朗讀。
3. 故事中展現兩位孩子互相幫忙的互動，結尾溫馨平靜，適合準備入睡。
4. 每一頁需提供一段英文的 imagePrompt，必須包含兩位角色與玩偶的視覺描述（${older.appearanceEn} holding a ${older.toyVisualEn}, and ${younger.appearanceEn} holding a ${younger.toyVisualEn}）；描述中的中文請翻成英文並保留外觀特徵。並統一加上畫風前綴："Soft watercolor children's book illustration, warm pastel colors, cozy storybook style, no text, "。
5. 最後附上一句給「${older.name}」與「${younger.name}」的「睡前親子互動小問題」。
`;
      const geminiBody = {
        contents: [{ parts: [{ text: systemPrompt }] }],
        generationConfig: {
          responseMimeType: "application/json",
          responseSchema: {
            type: "OBJECT",
            properties: {
              title: { type: "STRING" },
              pages: {
                type: "ARRAY",
                items: {
                  type: "OBJECT",
                  properties: {
                    page: { type: "INTEGER" },
                    text: { type: "STRING" },
                    soundEffect: { type: "STRING" },
                    imagePrompt: { type: "STRING" },
                  },
                  required: ["page", "text", "soundEffect", "imagePrompt"],
                },
              },
              bedtimeQuestion: { type: "STRING" },
            },
            required: ["title", "pages", "bedtimeQuestion"],
          },
          temperature: 0.7,
          maxOutputTokens: 4096,
        },
      };

      const rawText = await generateWithGemini(env, geminiBody);

      const firstBrace = rawText.indexOf("{");
      const lastBrace = rawText.lastIndexOf("}");
      if (firstBrace === -1 || lastBrace === -1) {
        throw new Error("Gemini 回傳內容不包含有效 JSON 物件");
      }

      const jsonCandidate = rawText
        .slice(firstBrace, lastBrace + 1)
        .replace(/,\s*([}\]])/g, "$1");

      function parseStoryJson(rawText) {
        const firstBrace = rawText.indexOf("{");
        const lastBrace = rawText.lastIndexOf("}");
        if (firstBrace === -1 || lastBrace === -1) {
          throw new Error("Gemini 回傳內容不包含有效 JSON 物件");
        }

        let candidate = rawText.slice(firstBrace, lastBrace + 1);

        // 1. 移除尾端多餘逗號（如 , } 或 , ]）
        candidate = candidate.replace(/,\s*([}\]])/g, "$1");

        // 2. 修補陣列中相鄰物件之間漏寫的逗號（如 } { -> }, {）
        candidate = candidate.replace(/\}\s*(\{)/g, "}, $1");

        // 3. 修補字串值結尾後緊接下一個 key 時漏寫的逗號（如 "foo" "bar": -> "foo", "bar":）
        candidate = candidate.replace(/("\s*)\n(\s*")/g, "$1,\n$2");

        return JSON.parse(candidate);
      }

      // 在拿到 rawText 後呼叫：
      const story = parseStoryJson(rawText);

      // 2. 並發呼叫 Cloudflare Workers AI 免費模型 (flux-1-schnell) 生成 6 頁插圖
      const pagesWithImages = await Promise.all(
        story.pages.map(async (page) => {
          try {
            const imgResult = await env.AI.run(
              "@cf/black-forest-labs/flux-1-schnell",
              {
                prompt: page.imagePrompt,
                steps: 2, // flux-1-schnell 建議 4 步，速度最快且省免費額度
              },
            );
            // Workers AI flux-1-schnell 回傳 { image: "<base64_string>" }
            return {
              ...page,
              imageUrl: imgResult?.image
                ? `data:image/jpeg;base64,${imgResult.image}`
                : null,
            };
          } catch (imgErr) {
            console.warn(
              `Page ${page.page} fallback to Pollinations:`,
              imgErr.message,
            );
            // Cloudflare 額度滿了，自動切換免費備援生圖網址
            const encodedPrompt = encodeURIComponent(page.imagePrompt);
            const seed = Math.floor(Math.random() * 1000000);
            return {
              ...page,
              imageUrl: `https://image.pollinations.ai/prompt/${encodedPrompt}?width=768&height=768&nologo=true&seed=${seed}`,
            };
          }
        }),
      );

      return new Response(
        JSON.stringify({ ...story, pages: pagesWithImages }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" } },
      );
    } catch (err) {
      return new Response(JSON.stringify({ error: err.message }), {
        status: 500,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }
  },
};
