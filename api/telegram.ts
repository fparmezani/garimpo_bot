// Webhook do bot do Telegram: salva links do YouTube/Instagram e busca com /buscar.
import { createHash } from "node:crypto";
import { waitUntil } from "@vercel/functions";
import { analyzeVideo, embed } from "../lib/ai.js";
import { logEvent, query } from "../lib/db.js";
import { extractInstagramCode, fetchInstagramMeta } from "../lib/instagram.js";
import { escapeHtml as esc, sendMessage, sendPhoto, setWebhook } from "../lib/telegram.js";
import { extractYouTubeId, fetchTranscript, fetchYouTubeMeta } from "../lib/youtube.js";

// Derivado do token do bot: uma chave a menos para cadastrar.
const webhookSecret = () => createHash("sha256").update(`webhook:${process.env.TELEGRAM_BOT_TOKEN}`).digest("hex");
const allowedUsers = () => (process.env.TELEGRAM_ALLOWED_USER_IDS ?? "").split(",").map((s) => Number(s.trim())).filter(Boolean);

const HELP = [
  "<b>Como usar</b>",
  "• Compartilhe/cole um link do YouTube ou Instagram aqui para salvar (pode escrever um comentário junto).",
  "• <code>/buscar termo</code> busca nos vídeos salvos.",
  "• <code>/recentes</code> mostra os últimos salvos.",
].join("\n");

type TgMessage = { message_id: number; chat: { id: number }; from?: { id: number }; text?: string; caption?: string };

/**
 * GET ?setup: aponta o webhook do Telegram para o domínio de produção deste projeto.
 * Pode ficar público: não recebe parâmetros, é idempotente e só devolve nomes de variáveis que faltam.
 */
export async function GET(req: Request): Promise<Response> {
  if (!new URL(req.url).searchParams.has("setup")) return new Response("ok");
  const missing = [
    ["DATABASE_URL"], ["TELEGRAM_BOT_TOKEN"], ["TELEGRAM_ALLOWED_USER_IDS"], ["GOOGLE_API", "YOUTUBE_API_KEY"],
    ["ANTHROPIC_API_KEY"], ["VOYAGE_API", "VOYAGE_API_KEY"], ["VERCEL_PROJECT_PRODUCTION_URL"],
  ].filter((names) => !names.some((n) => process.env[n])).map((names) => names[0]);
  if (missing.length) return Response.json({ ok: false, faltando: missing }, { status: 500 });
  try {
    await query("select 1 from videos limit 1");
  } catch (err) {
    console.error(err);
    return Response.json({ ok: false, erro: "banco inacessível ou sem as tabelas (veja os logs)" }, { status: 500 });
  }
  const tg = await setWebhook(`https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}/api/telegram`, webhookSecret());
  await logEvent("setup", { ok: tg.ok, description: tg.description, allowed_count: allowedUsers().length });
  return Response.json({ ok: tg.ok, telegram: tg.description }, { status: tg.ok ? 200 : 502 });
}

export async function POST(req: Request): Promise<Response> {
  const header = req.headers.get("X-Telegram-Bot-Api-Secret-Token");
  if (!process.env.TELEGRAM_BOT_TOKEN || header !== webhookSecret()) {
    console.warn("bad secret", { has_header: !!header });
    return new Response("forbidden", { status: 403 });
  }
  const update = await req.json() as { message?: TgMessage; edited_message?: TgMessage };
  const msg = update.message ?? update.edited_message;
  if (!msg) return new Response("ok");

  // Responde 200 na hora (senão o Telegram reenvia) e processa em background.
  waitUntil(processMessage(msg));
  return new Response("ok");
}

async function processMessage(msg: TgMessage) {
  const from = msg.from?.id;
  try {
    // Bot pessoal: ignora qualquer usuário fora da lista.
    if (!from || !allowedUsers().includes(from)) {
      await logEvent("blocked_user", { from_id: from, allowed_count: allowedUsers().length });
      await sendMessage(msg.chat.id, `Acesso não autorizado. Seu id do Telegram é <code>${from}</code>.`);
      return;
    }
    await logEvent("update", { text: (msg.text ?? msg.caption ?? "").slice(0, 200) });
    await handle(msg);
  } catch (err) {
    console.error(err);
    const error = err instanceof Error ? err.message : String(err);
    const tg = await sendMessage(msg.chat.id, `❌ Erro: ${esc(error.slice(0, 1000))}`, msg.message_id).catch(() => null);
    await logEvent("error", { error, telegram_ok: tg?.ok, telegram_desc: tg?.description });
  }
}

function handle(msg: TgMessage) {
  const chatId = msg.chat.id;
  const text = (msg.text ?? msg.caption ?? "").trim();

  if (/^\/(start|help|ajuda)\b/i.test(text)) return sendMessage(chatId, HELP);
  if (/^\/recentes\b/i.test(text)) return recent(chatId);
  const search = text.match(/^\/buscar(?:@\w+)?\s*(.*)$/is);
  if (search) return searchVideos(chatId, search[1].trim());

  const ytId = extractYouTubeId(text);
  if (ytId) return saveVideo(chatId, msg.message_id, "youtube", ytId, text, () => loadYouTube(ytId));
  const igCode = extractInstagramCode(text);
  if (igCode) return saveVideo(chatId, msg.message_id, "instagram", igCode, text, () => loadInstagram(igCode));
  // Texto solto sem comando vira busca: mais rápido no celular.
  if (text && !text.startsWith("/")) return searchVideos(chatId, text);
  return sendMessage(chatId, HELP);
}

const norm = (s: string) => s.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/\s+/g, " ").trim();

interface VideoBase {
  url: string;
  title: string;
  channel: string | null;
  description: string;
  thumbnail: string | Blob | null; // URL, ou os bytes quando a URL expira (Instagram)
  durationS?: number | null;
  publishedAt?: string | null;
  transcript: string | null;
}

async function loadYouTube(id: string): Promise<VideoBase> {
  const { thumbnailUrl, ...meta } = await fetchYouTubeMeta(id, (process.env.YOUTUBE_API_KEY ?? process.env.GOOGLE_API)!);
  return { ...meta, thumbnail: thumbnailUrl, transcript: await fetchTranscript(id) };
}

async function loadInstagram(code: string): Promise<VideoBase> {
  const ig = await fetchInstagramMeta(code);
  await logEvent("instagram_fetch", { code, ...ig.debug });
  let thumbnail: Blob | null = null;
  if (ig.imageUrl) {
    try {
      const img = await fetch(ig.imageUrl);
      if (img.ok) thumbnail = await img.blob();
      else await logEvent("thumb_error", { code, status: img.status });
    } catch (err) {
      await logEvent("thumb_error", { code, error: String(err) });
    }
  }
  const caption = ig.caption ?? "";
  return {
    url: `https://www.instagram.com/p/${code}/`,
    title: caption ? caption.split("\n")[0].slice(0, 120) : `Post do Instagram${ig.author ? ` de @${ig.author}` : ""}`,
    channel: ig.author ? `@${ig.author}` : null,
    description: caption,
    thumbnail,
    transcript: null,
  };
}

async function saveVideo(
  chatId: number,
  replyTo: number,
  platform: "youtube" | "instagram",
  externalId: string,
  rawText: string,
  load: () => Promise<VideoBase>,
) {
  // O que sobrar do texto além do link vira nota do usuário.
  // (O app do YouTube manda o título junto ao compartilhar: isso não conta como nota.)
  let note: string | null = rawText.replace(/https?:\/\/\S+/g, "").trim() || null;
  const sameAsTitle = (t?: string | null) => !!note && !!t && norm(t).includes(norm(note!));

  const [existing] = await query<{ title: string | null; status: string }>(
    "select title, status from videos where platform = $1 and external_id = $2", [platform, externalId]);
  // Já salvo e sem comentário novo: nada a fazer. Com comentário, reprocessa (útil no Instagram).
  if (sameAsTitle(existing?.title)) note = null;
  if (existing?.status === "ready" && !note) {
    return sendMessage(chatId, `Já estava salvo: <b>${esc(existing.title ?? externalId)}</b>`, replyTo);
  }
  await sendMessage(chatId, "⏳ Processando…", replyTo);

  const v = await load();
  if (sameAsTitle(v.title)) note = null;
  const [row] = await query<{ id: string }>(
    `insert into videos (platform, external_id, url, title, channel, description, thumbnail, duration_s, published_at, note)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     on conflict (platform, external_id) do update set
       url = excluded.url, title = excluded.title, channel = excluded.channel, description = excluded.description,
       thumbnail = coalesce(excluded.thumbnail, videos.thumbnail), duration_s = excluded.duration_s,
       published_at = excluded.published_at, note = excluded.note, status = 'pending', error = null
     returning id`,
    [platform, externalId, v.url, v.title, v.channel, v.description, typeof v.thumbnail === "string" ? v.thumbnail : null,
      v.durationS ?? null, v.publishedAt ?? null, note]);

  // Manda o resultado; se a foto foi enviada em bytes, guarda o file_id para reusar nas buscas.
  const reply = async (html: string) => {
    if (!v.thumbnail) return void await sendMessage(chatId, html, replyTo);
    const fileId = await sendPhoto(chatId, v.thumbnail, html);
    if (fileId && typeof v.thumbnail !== "string") await query("update videos set thumbnail = $1 where id = $2", [fileId, row.id]);
  };

  try {
    // Sem nenhum texto (Instagram bloqueou e você não comentou): guarda só o link.
    if (!v.description && !v.transcript && !note) {
      await query("update videos set status = 'ready', category = 'Outros' where id = $1", [row.id]);
      return await reply(
        `🔗 Salvei só o link (${platform === "instagram" ? "o Instagram não liberou a legenda" : "sem descrição"}).\n` +
          "Para eu conseguir achar depois, mande o link de novo com um comentário sobre o vídeo.",
      );
    }

    const analysis = await analyzeVideo({
      title: v.title,
      channel: v.channel ?? "",
      description: v.description,
      transcript: v.transcript,
      note,
    });
    const embedding = await embed(
      [v.title, analysis.summary, analysis.key_points.join("\n"), analysis.tags.join(", "), note ?? ""].join("\n"),
      "document",
    );
    await query(
      `update videos set transcript = $2, summary = $3, key_points = $4, tags = $5, category = $6, embedding = $7, status = 'ready'
       where id = $1`,
      [row.id, v.transcript, analysis.summary, analysis.key_points, analysis.tags, analysis.category, JSON.stringify(embedding)]);

    const source = platform === "youtube" ? (v.transcript ? "" : " · sem transcrição") : " · Instagram";
    const caption = [
      `✅ <b>${esc(v.title.slice(0, 150))}</b>`,
      `<i>${esc(analysis.category)}</i>${source}`,
      "",
      esc(analysis.summary.slice(0, 600)),
      "",
      esc(analysis.tags.map((t) => `#${t.replace(/\s+/g, "_")}`).join(" ").slice(0, 200)),
    ].join("\n");
    await reply(caption);
  } catch (err) {
    await query("update videos set status = 'error', error = $2 where id = $1 and status <> 'ready'", [row.id, String(err)]);
    throw err;
  }
}

type Hit = { url: string; title: string | null; channel: string | null; thumbnail: string | null; summary: string | null; category: string | null };

async function sendHits(chatId: number, hits: Hit[]) {
  for (const h of hits) {
    const caption = [
      `<b>${esc((h.title ?? "").slice(0, 150))}</b>`,
      `<i>${esc([h.channel, h.category].filter(Boolean).join(" · "))}</i>`,
      "",
      esc((h.summary ?? "").slice(0, 500)),
      "",
      `<a href="${esc(h.url)}">▶️ Assistir</a>`,
    ].join("\n");
    if (h.thumbnail) await sendPhoto(chatId, h.thumbnail, caption);
    else await sendMessage(chatId, caption);
  }
}

async function searchVideos(chatId: number, text: string) {
  if (!text) return sendMessage(chatId, "Use: <code>/buscar como monetizar canal</code>");
  const queryEmbedding = await embed(text, "query");
  const hits = await query<Hit>("select * from search_videos($1, $2, 5)", [text, JSON.stringify(queryEmbedding)]);
  if (!hits.length) return sendMessage(chatId, "Nada encontrado.");
  await sendMessage(chatId, `🔎 ${hits.length} resultado(s) para <b>${esc(text)}</b>:`);
  await sendHits(chatId, hits);
}

async function recent(chatId: number) {
  const hits = await query<Hit>(
    "select url, title, channel, thumbnail, summary, category from videos where status = 'ready' order by created_at desc limit 5");
  if (!hits.length) return sendMessage(chatId, "Nenhum vídeo salvo ainda.");
  await sendHits(chatId, hits);
}
