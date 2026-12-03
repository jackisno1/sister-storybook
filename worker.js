export default {
  async fetch(request, env) {
    const GEMINI_MODELS = [
      "gemini-3.5-flash-lite",
      "gemini-3.8-flash",
      "gemini-3.6-flash",
      "gemini-4-hydrogen",
    ];
    const corsHeaders = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
    };

    if (request.method === "OPTIONS") {
      return new Response(null, { headers: corsHeaders });
    }

    if (request.method !== "POST") {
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
      const { place, companion, event, characters = {} } = await request.json();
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
2. 每頁文字控制在 45～65 個繁體中文字以內，多用短句、對話與生動的擬聲詞（如：咕嚕咕嚕、閃亮亮、蹦蹦跳），方便睡前朗讀。
3. 故事中展現兩位孩子互相幫忙的互動，結尾溫馨平靜，適合準備入睡。
4. 每一頁需提供一段英文的 imagePrompt，必須包含兩位角色與玩偶的視覺描述（${older.appearanceEn} holding a ${older.toyVisualEn}, and ${younger.appearanceEn} holding a ${younger.toyVisualEn}），並統一加上畫風前綴："Soft watercolor children's book illustration, warm pastel colors, cozy storybook style, no text, "。
5. 最後附上一句給「${older.name}」與「${younger.name}」的「睡前親子互動小問題」。
`;
      const geminiBody = JSON.stringify({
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
      });

      let geminiData;
      for (const model of GEMINI_MODELS) {
        const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(env.GEMINI_API_KEY)}`;
        const geminiRes = await fetch(geminiUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: geminiBody,
        });

        if (geminiRes.status === 429) {
          console.warn(`Gemini model ${model} quota or rate limit reached`);
          continue;
        }

        geminiData = await geminiRes.json();
        if (!geminiRes.ok || geminiData.error) {
          throw new Error(
            geminiData.error?.message || `Gemini HTTP ${geminiRes.status}`,
          );
        }
        break;
      }

      if (!geminiData) {
        throw new Error("所有 Gemini 模型都已達到配額或速率限制，請稍後再試");
      }

      const candidate = geminiData.candidates?.[0];
      const rawText =
        candidate?.content?.parts?.map((p) => p.text || "").join("") || "";
      if (!rawText) {
        throw new Error(
          `Gemini 無文字輸出 (finishReason: ${candidate?.finishReason || "unknown"})`,
        );
      }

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
