# 姊妹的睡前魔法繪本

## 每日歷史人物陪伴冒險

在首頁勾選「使用今日歷史人物陪伴冒險」後，故事會使用台北時間當天的歷史人物、想像中的冒險與場景；取消勾選即可使用原本的選項。生成時會重新取得當日設定，完成後依登入狀態存入本機或雲端文字書櫃。

`GET /api/daily-companion` 回傳 `date`、`monthDay`、`companion`、`adventure`、`scene`、`historicalFact` 和 `sourceUrl`。歷史人物從[維基百科「歷史上的今天」](https://zh.wikipedia.org/wiki/Wikipedia:歷史上的今天)的當日出生資料挑選；人物條目開頭有明確的生卒日期時，出生日期採用該條目，若與列表不一致會同時顯示並提醒查證；否則註明日期來自列表。AI 依人物簡介改寫適合幼兒理解的貢獻及有事蹟支持的特質，並檢查引用的佐證是否出自該簡介。AI 改寫仍可能出錯，請大人參閱來源；冒險和場景是虛構的。歷史資料來源為維基百科，依 [CC BY-SA](https://creativecommons.org/licenses/by-sa/4.0/) 授權。

每日設定寫入 KV 的 `daily:YYYY-MM-DD`，最近 14 位人物寫入 `recent:companions`。由於 KV 不提供跨地區即時一致性或原子鎖，所有 API 請求必須經過單一 Durable Object；其持久儲存是權威狀態，KV 是持久化副本。寫入 KV 失敗時 API 會報錯，後續請求會重試未完成的同步。請勿直接修改 KV，否則不會同步至 Durable Object。此功能不提供手動修改或重新抽換 API。

既有當日設定若使用舊版出生日期格式，首次讀取時會查核並更新日期，保留原本的介紹、人物、冒險、場景與近期人物紀錄；查核失敗時 API 會報錯並可稍後重試。其他日期的舊設定不會自動更新。

## Google 登入

登入是可選的；未登入仍可生成故事。每個 Google 帳號依 `sub` 儲存在 Durable Object，首次登入給予 5 篇試用額度；目前僅顯示額度，不扣除也不限制生成。登入後新故事的文字可跨裝置同步，圖片仍只保留在生成裝置。

1. 在 Google Cloud 建立「網頁應用程式」OAuth 用戶端，設定 OAuth 同意畫面，並將 Pages 網站的 HTTPS 網域加入「已授權的 JavaScript 來源」。預覽網域也需要獲得授權。
2. 為 Worker 設定 `GOOGLE_CLIENT_ID`（會透過 `/api/auth/config` 公開給前端）及 `SESSION_SECRET`（至少 32 位元組的高強度隨機值），例如使用 `wrangler secret put GOOGLE_CLIENT_ID` 與 `wrangler secret put SESSION_SECRET`。不要將 secret 寫入版本控制。
3. `pages/wrangler.toml` 設定 Pages Service Binding `STORYBOOK_API`，指向 Worker `sister-storybook-api`。部署 Worker 後以 `yarn pages-deploy` 重新部署 Pages，讓 `pages/functions/api/auth/` 中的同網域轉送生效。Pages 使用 Wrangler 設定檔時，該檔案會成為部署設定的來源；如 Pages 專案已有其他綁定或環境設定，部署前請先一併加入，預覽環境亦須設定相應 binding。若使用 Git 自動部署，請將 Pages 的專案根目錄設定為 `pages`。

Google 憑證由 Worker 使用 Google 公鑰驗證簽章、簽發者、對象及期限；登入 Session 是七天有效的 `HttpOnly; Secure; SameSite=Lax` Cookie。登出會清除瀏覽器 Cookie，但不會撤銷已複製的 Session；更換 `SESSION_SECRET` 可使所有現有 Session 失效。使用 Google 登入時瀏覽器會連線至 Google。

本機的 `yarn dev` 只提供靜態頁面，無登入 API。要一起啟動 Pages 與 Worker，可執行 `cd pages && wrangler pages dev -c wrangler.toml -c ../wrangler.toml`，並為本機 Worker 設定上述環境變數；Google OAuth 用戶端也需允許對應的 localhost 來源。

## 雲端角色設定

登入後自動載入該帳號的角色一、角色二，並用於故事生成。雲端沒有角色時保留目前的本機設定，不會自動上傳；修改只存於本機，故事成功生成後才會上傳該次使用的兩位角色。狀態訊息顯示成功或失敗，失敗時可按「重試角色同步」。未完成的同步會保留在此瀏覽器，重新登入同一帳號後可重試。兩個裝置同時修改同一角色時，以最後成功儲存的內容為準。

角色設定與尚未生成故事的修改會保留在瀏覽器本機，登入另一帳號但該帳號沒有雲端角色時，也會顯示目前的本機設定；在共用裝置上請留意。登出不會刪除本機設定或其他帳號尚未同步的修改。清除網站資料會刪除本機設定、草稿與待同步修改。照片本身不會存入角色設定。

同網域 `GET/POST /api/characters` 和 `DELETE /api/characters/:id` 需要登入 Session，角色 ID 為 `older` 或 `younger`；資料由使用者的 SQLite Durable Object 保存，經 Pages 的 `STORYBOOK_API` binding 轉送。POST 包含 `id`、`name`、`age`、與 ID 相同的 `role_type`、以及含 `gender`、`hairAndOutfit`、`favoriteToy`、`toyVisualEn` 的 JSON 字串 `traits_json`；`updated_at` 由伺服器產生。

## 雲端文字書櫃

登入後產生的新故事會先將文字與插圖分別存入本機 IndexedDB 的 `stories_cache` 和 `story_images`，再僅將文字、角色設定及故事選項上傳至該帳號的 SQLite Durable Object。書櫃列表只讀取標題、摘要及日期；開啟沒有本機文字快取的故事時才取得完整內容。另一台裝置沒有原始插圖時會顯示預設封面及純文字頁面，仍可閱讀和朗讀，不使用 R2。生成服務的外部備援圖片網址無法存入本機；畫面會提示，重新整理後該頁只顯示文字。

原有書櫃及未登入產生的故事仍保留在獨立的本機書櫃，不會自動上傳。雲端同步失敗的故事保留在本機並標示「尚未同步」，可按「同步」重試。刪除雲端故事成功後會同時刪除目前裝置的文字與圖片快取；其他裝置上的本機資料不會遠端刪除。

**共用裝置隱私：**瀏覽器會記住最後登入的帳號，以便登入服務無法連線時顯示該帳號的離線快取；其他使用同一瀏覽器的人也能閱讀這些快取。正常登出會清除記住的帳號，但不會刪除 IndexedDB 資料；共用裝置若不希望留下資料，請清除該網站的瀏覽器儲存資料。

雲端 API 為同網域的 `GET/POST /api/stories` 與 `GET/DELETE /api/stories/:id`，透過 Pages 的 `STORYBOOK_API` binding 轉送，必須使用登入 Session。SQLite 只存純文字 JSON；本機圖檔不經故事儲存 API 上傳。

## 部署

在 Cloudflare 建立 KV namespace，於 `wrangler.toml` 設定 `STORYBOOK_KV` 的 namespace ID，並設定 Worker 的 `GEMINI_API_KEY` secret。部署 Worker 時會套用 `DailyCompanion` 和 `UserAccount` 的 Durable Object migrations；確認帳戶可使用 Durable Objects，並留意實際用量及相關費用。之後依上述 Pages 設定部署；如 Worker 網址不同，請同步更新 `public/index.html` 的 `API_URL`。

本機驗證（使用 Node.js 22.14 以上的 `node:sqlite`）：`node --test tests/*.test.mjs`。部分 Node 版本會顯示 SQLite 實驗性功能警告。
