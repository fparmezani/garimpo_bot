// Webhook do bot do Telegram: salva links do YouTube e busca com /buscar.
import { createClient } from "@supabase/supabase-js";
import { analyzeVideo, embed } from "./ai.ts";
import { escapeHtml as esc, sendMessage, sendPhoto, setWebhook } from "./telegram.ts";
import { extractInstagramCode, fetchInstagramMeta } from "./instagram.ts";
import { extractYouTubeId, fetchTranscript, fetchYouTubeMeta } from "./youtube.ts";

const supabase = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  { auth: { persistSession: false } },
);
const WEBHOOK_SECRET = Deno.env.get("TELEGRAM_WEBHOOK_SECRET")!;
const ALLOWED_USERS = (Deno.env.get("TELEGRAM_ALLOWED_USER_IDS") ?? "")
  .split(",").map((s) => Number(s.trim())).filter(Boolean);

const HELP = [
  "<b>Como usar</b>",
  "• Compartilhe/cole um link do YouTube ou Instagram aqui para salvar (pode escrever um comentário junto).",
  "• <code>/buscar termo</code> busca nos vídeos salvos.",
  "• <code>/recentes</code> mostra os últimos salvos.",
].join("\n");

// Global do runtime das Edge Functions do Supabase.
declare const EdgeRuntime: { waitUntil(p: Promise<unknown>): void };

// Grava eventos de diagnóstico (consultáveis em public.bot_events). Nunca lança.
async function logEvent(kind: string, detail: Record<string, unknown>) {
  const { error } = await supabase.from("bot_events").insert({ kind, detail });
  if (error) console.error("logEvent failed", error);
}

type TgMessage = { message_id: number; chat: { id: number }; from?: { id: number }; text?: string; caption?: string };

// GET ?setup: aponta o webhook do Telegram para esta própria função, com as secrets já cadastradas.
// Pode ficar público: não recebe parâmetros, é idempotente e o resultado só vai para bot_events.
async function setup() {
  const has = (...names: string[]) => names.some((n) => !!Deno.env.get(n));
  const missing = [
    ["TELEGRAM_BOT_TOKEN"], ["TELEGRAM_WEBHOOK_SECRET"], ["TELEGRAM_ALLOWED_USER_IDS"],
    ["YOUTUBE_API_KEY", "GOOGLE_API"], ["ANTHROPIC_API_KEY"], ["VOYAGE_API_KEY", "VOYAGE_API"],
  ].filter((names) => !has(...names)).map((names) => names.join("|"));
  if (missing.length) return logEvent("setup", { ok: false, missing });
  const tg = await setWebhook(`${Deno.env.get("SUPABASE_URL")}/functions/v1/telegram-bot`, WEBHOOK_SECRET);
  await logEvent("setup", { ok: tg.ok, description: tg.description, allowed_count: ALLOWED_USERS.length });
}

Deno.serve(async (req) => {
  if (req.method === "GET" && new URL(req.url).searchParams.has("setup")) {
    await setup();
    return new Response("ok");
  }
  if (req.method !== "POST") return new Response("ok");
  if (req.headers.get("X-Telegram-Bot-Api-Secret-Token") !== WEBHOOK_SECRET) {
    EdgeRuntime.waitUntil(logEvent("bad_secret", { has_header: req.headers.has("X-Telegram-Bot-Api-Secret-Token") }));
    return new Response("forbidden", { status: 403 });
  }
  const update = await req.json();
  const msg: TgMessage | undefined = update.message ?? update.edited_message;
  if (!msg) return new Response("ok");

  // Bot pessoal: ignora qualquer usuário fora da lista.
  if (!msg.from || !ALLOWED_USERS.includes(msg.from.id)) {
    console.warn("blocked user", msg.from?.id);
    EdgeRuntime.waitUntil(Promise.all([
      logEvent("blocked_user", { from_id: msg.from?.id, allowed_count: ALLOWED_USERS.length }),
      sendMessage(msg.chat.id, `Acesso não autorizado. Seu id do Telegram é <code>${msg.from?.id}</code>.`),
    ]).then((r) => logEvent("blocked_reply", { telegram: r[1] })));
    return new Response("ok");
  }

  // Responde 200 na hora (senão o Telegram reenvia) e processa em background.
  EdgeRuntime.waitUntil(logEvent("update", { text: (msg.text ?? msg.caption ?? "").slice(0, 200) }).then(() => handle(msg)).catch(async (err) => {
    console.error(err);
    const tg = await sendMessage(msg.chat.id, `❌ Erro: ${esc(String(err?.message ?? err))}`, msg.message_id);
    await logEvent("error", { error: String(err?.message ?? err), telegram_ok: tg?.ok, telegram_desc: tg?.description });
  }));
  return new Response("ok");
});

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
  thumbnailUrl: string | null;
  durationS?: number | null;
  publishedAt?: string | null;
  transcript: string | null;
}

async function loadYouTube(id: string): Promise<VideoBase> {
  const meta = await fetchYouTubeMeta(id, (Deno.env.get("YOUTUBE_API_KEY") ?? Deno.env.get("GOOGLE_API"))!);
  return { ...meta, transcript: await fetchTranscript(id) };
}

async function loadInstagram(code: string): Promise<VideoBase> {
  const ig = await fetchInstagramMeta(code);
  await logEvent("instagram_fetch", { code, ...ig.debug });
  let thumbnailUrl: string | null = null;
  if (ig.imageUrl) {
    // A URL da imagem do Instagram expira: copiamos para o Storage.
    try {
      const img = await fetch(ig.imageUrl);
      if (img.ok) {
        const path = `instagram/${code}.jpg`;
        const { error } = await supabase.storage.from("thumbnails").upload(path, await img.arrayBuffer(), {
          contentType: img.headers.get("content-type") ?? "image/jpeg",
          upsert: true,
        });
        if (!error) thumbnailUrl = supabase.storage.from("thumbnails").getPublicUrl(path).data.publicUrl;
        else await logEvent("thumb_upload_error", { code, error: error.message });
      }
    } catch (err) {
      await logEvent("thumb_upload_error", { code, error: String(err) });
    }
  }
  const caption = ig.caption ?? "";
  return {
    url: `https://www.instagram.com/p/${code}/`,
    title: caption ? caption.split("\n")[0].slice(0, 120) : `Post do Instagram${ig.author ? ` de @${ig.author}` : ""}`,
    channel: ig.author ? `@${ig.author}` : null,
    description: caption,
    thumbnailUrl,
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

  const { data: existing } = await supabase.from("videos")
    .select("id, title, status").eq("platform", platform).eq("external_id", externalId).maybeSingle();
  // Já salvo e sem comentário novo: nada a fazer. Com comentário, reprocessa (útil no Instagram).
  if (sameAsTitle(existing?.title)) note = null;
  if (existing?.status === "ready" && !note) {
    return sendMessage(chatId, `Já estava salvo: <b>${esc(existing.title ?? externalId)}</b>`, replyTo);
  }
  await sendMessage(chatId, "⏳ Processando…", replyTo);

  const v = await load();
  if (sameAsTitle(v.title)) note = null;
  const { data: row, error } = await supabase.from("videos").upsert({
    platform,
    external_id: externalId,
    url: v.url,
    title: v.title,
    channel: v.channel,
    description: v.description,
    thumbnail_url: v.thumbnailUrl,
    duration_s: v.durationS ?? null,
    published_at: v.publishedAt ?? null,
    note,
    status: "pending",
    error: null,
  }, { onConflict: "platform,external_id" }).select("id").single();
  if (error) throw error;

  try {
    // Sem nenhum texto (Instagram bloqueou e você não comentou): guarda só o link.
    if (!v.description && !v.transcript && !note) {
      await supabase.from("videos").update({ status: "ready", category: "Outros" }).eq("id", row.id);
      return sendMessage(
        chatId,
        `🔗 Salvei só o link (${platform === "instagram" ? "o Instagram não liberou a legenda" : "sem descrição"}).\n` +
          "Para eu conseguir achar depois, mande o link de novo com um comentário sobre o vídeo.",
        replyTo,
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
    const { error: upErr } = await supabase.from("videos").update({
      transcript: v.transcript,
      summary: analysis.summary,
      key_points: analysis.key_points,
      tags: analysis.tags,
      category: analysis.category,
      embedding: JSON.stringify(embedding),
      status: "ready",
    }).eq("id", row.id);
    if (upErr) throw upErr;

    const source = platform === "youtube" ? (v.transcript ? "" : " · sem transcrição") : " · Instagram";
    const caption = [
      `✅ <b>${esc(v.title.slice(0, 150))}</b>`,
      `<i>${esc(analysis.category)}</i>${source}`,
      "",
      esc(analysis.summary.slice(0, 600)),
      "",
      esc(analysis.tags.map((t) => `#${t.replace(/\s+/g, "_")}`).join(" ").slice(0, 200)),
    ].join("\n");
    if (v.thumbnailUrl) await sendPhoto(chatId, v.thumbnailUrl, caption);
    else await sendMessage(chatId, caption, replyTo);
  } catch (err) {
    await supabase.from("videos").update({ status: "error", error: String(err) }).eq("id", row.id);
    throw err;
  }
}

type Hit = { url: string; title: string | null; channel: string | null; thumbnail_url: string | null; summary: string | null; category: string | null };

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
    if (h.thumbnail_url) await sendPhoto(chatId, h.thumbnail_url, caption);
    else await sendMessage(chatId, caption);
  }
}

async function searchVideos(chatId: number, query: string) {
  if (!query) return sendMessage(chatId, "Use: <code>/buscar como monetizar canal</code>");
  const queryEmbedding = await embed(query, "query");
  const { data, error } = await supabase.rpc("search_videos", {
    query_text: query,
    query_embedding: JSON.stringify(queryEmbedding),
    match_count: 5,
  });
  if (error) throw error;
  if (!data?.length) return sendMessage(chatId, "Nada encontrado.");
  await sendMessage(chatId, `🔎 ${data.length} resultado(s) para <b>${esc(query)}</b>:`);
  await sendHits(chatId, data);
}

async function recent(chatId: number) {
  const { data, error } = await supabase.from("videos")
    .select("url, title, channel, thumbnail_url, summary, category")
    .eq("status", "ready").order("created_at", { ascending: false }).limit(5);
  if (error) throw error;
  if (!data?.length) return sendMessage(chatId, "Nenhum vídeo salvo ainda.");
  await sendHits(chatId, data);
}
