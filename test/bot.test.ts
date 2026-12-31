// Fluxo completo contra um Postgres real (DATABASE_URL, já migrado) com as APIs externas simuladas.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, before, test } from "node:test";
import pg from "pg";

Object.assign(process.env, {
  TELEGRAM_BOT_TOKEN: "t", TELEGRAM_ALLOWED_USER_IDS: "1", GOOGLE_API: "g", ANTHROPIC_API_KEY: "a", VOYAGE_API: "v",
  VERCEL_PROJECT_PRODUCTION_URL: "garimpo.test",
});
const secret = createHash("sha256").update("webhook:t").digest("hex");
const sent: { method: string; body: any }[] = [];
let failPhoto = false;

const json = (o: unknown, status = 200) => Response.json(o, { status });
globalThis.fetch = (async (input: any, init?: any) => {
  const url = String(input?.url ?? input);
  if (url.startsWith("https://api.telegram.org/")) {
    const method = url.split("/").pop()!;
    const body = init.body instanceof FormData ? Object.fromEntries(init.body) : JSON.parse(init.body);
    sent.push({ method, body });
    if (method === "sendPhoto" && failPhoto) return json({ ok: false, description: "bad photo" }, 400);
    return json({ ok: true, description: "done", result: method === "sendPhoto" ? { photo: [{ file_id: "s" }, { file_id: "FILE_ID" }] } : {} });
  }
  if (url.includes("googleapis.com/youtube")) {
    return json({ items: [{ snippet: { title: "Canal dark: como monetizar", channelTitle: "Fulano", description: "Dicas", thumbnails: { high: { url: "https://i/x.jpg" } }, publishedAt: "2026-01-02T00:00:00Z" }, contentDetails: { duration: "PT1M5S" } }] });
  }
  if (url.includes("youtube.com/watch")) return new Response("<html></html>");
  if (url.includes("instagram.com/p/BLOCKED")) return new Response("login", { status: 429 });
  if (url.includes("instagram.com/p/")) {
    return new Response(`<meta property="og:description" content="10 likes, 2 comments - joao on May 1, 2026: &quot;Edição de vídeo com IA&quot;. "><meta property="og:image" content="https://cdn/ig.jpg">`);
  }
  if (url === "https://cdn/ig.jpg") return new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "image/jpeg" } });
  if (url.includes("voyageai.com")) return json({ data: [{ embedding: Array.from({ length: 1024 }, (_, i) => (i === 0 ? 1 : 0.001)) }] });
  if (url.includes("api.anthropic.com")) {
    return json({ type: "message", role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify({ summary: "Resumo", key_points: ["a, b", 'c "d"'], tags: ["ia", "monetização"], category: "Canal no YouTube" }) }] });
  }
  throw new Error(`fetch inesperado: ${url}`);
}) as typeof fetch;

const { GET, POST } = await import("../api/telegram.js");
const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
const row = async (id: string) => (await db.query("select * from videos where external_id = $1", [id])).rows[0];

async function say(text: string, until: (s: typeof sent) => boolean, from = 1) {
  sent.length = 0;
  const res = await POST(new Request("https://x/api/telegram", {
    method: "POST", headers: { "X-Telegram-Bot-Api-Secret-Token": secret },
    body: JSON.stringify({ message: { message_id: 9, chat: { id: 5 }, from: { id: from }, text } }),
  }));
  assert.equal(res.status, 200);
  for (let i = 0; i < 200 && !until(sent); i++) await new Promise((r) => setTimeout(r, 20));
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(until(sent), `sem resposta esperada: ${JSON.stringify(sent)}`);
}
const photo = (s: typeof sent) => s.some((m) => m.method === "sendPhoto");
const says = (t: string) => (s: typeof sent) => s.some((m) => (m.body.text ?? "").includes(t));

before(async () => { await db.connect(); await db.query("truncate videos, bot_events"); });
after(async () => { await db.end(); setTimeout(() => process.exit(), 100).unref(); });

test("webhook sem o segredo é recusado", async () => {
  assert.equal((await POST(new Request("https://x", { method: "POST", body: "{}" }))).status, 403);
});
test("setup registra o domínio de produção", async () => {
  const res = await GET(new Request("https://x/api/telegram?setup"));
  assert.deepEqual(await res.json(), { ok: true, telegram: "done" });
  assert.equal(sent.at(-1)!.body.url, "https://garimpo.test/api/telegram");
  assert.equal(sent.at(-1)!.body.secret_token, secret);
});
test("usuário fora da lista é bloqueado", () => say("oi", says("não autorizado"), 2));
test("YouTube: salva, não duplica", async () => {
  await say("https://youtu.be/abcdefghijk", photo);
  const v = await row("abcdefghijk");
  assert.equal(v.status, "ready");
  assert.deepEqual(v.key_points, ["a, b", 'c "d"']);
  assert.equal(v.thumbnail, "https://i/x.jpg");
  assert.equal(v.duration_s, 65);
  await say("https://youtu.be/abcdefghijk", says("Já estava salvo"));
});
test("Instagram: envia os bytes e guarda o file_id", async () => {
  await say("https://www.instagram.com/reel/ABC123/", photo);
  assert.ok(sent.at(-1)!.body.photo instanceof Blob);
  const v = await row("ABC123");
  assert.equal(v.thumbnail, "FILE_ID");
  assert.equal(v.title, "Edição de vídeo com IA");
  assert.equal(v.channel, "@joao");
});
test("Instagram bloqueado: guarda só o link; com comentário, indexa", async () => {
  await say("https://www.instagram.com/p/BLOCKED/", says("Salvei só o link"));
  assert.equal((await row("BLOCKED")).status, "ready");
  await say("https://www.instagram.com/p/BLOCKED/ receita de bolo", says("✅"));
  assert.equal((await row("BLOCKED")).note, "receita de bolo");
});
test("busca, recentes e queda para texto se a foto falhar", async () => {
  await say("/buscar monetização", (s) => s.length >= 4);
  assert.ok(says("resultado(s)")(sent));
  await say("/recentes", (s) => s.length >= 3);
  failPhoto = true;
  await say("/recentes", (s) => s.filter((m) => m.method === "sendMessage").length === 3);
});
