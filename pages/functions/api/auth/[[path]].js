export async function onRequest({ request, env }) {
  if (!env.STORYBOOK_API) {
    console.error("Pages Service Binding STORYBOOK_API is not configured");
    return Response.json({ error: "API 服務尚未設定" }, {
      status: 503,
      headers: { "Cache-Control": "no-store" },
    });
  }
  return env.STORYBOOK_API.fetch(request);
}
