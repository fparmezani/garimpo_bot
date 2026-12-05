// Webhook do bot do Telegram: salva links do YouTube e busca com /buscar.
import { createClient } from "@supabase/supabase-js";
import { analyzeVideo, embed } from "./ai.ts";
import { escapeHtml as esc, sendMessage, sendPhoto } from "./telegram.ts";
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
  "• Compartilhe/cole um link do YouTube aqui para salvar (pode escrever um comentário junto).",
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

Deno.serve(async (req) => {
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
  if (ytId) return saveYouTube(chatId, msg.message_id, ytId, text);
  if (/instagram\.com\//i.test(text)) {
    return sendMessage(chatId, "Instagram ainda não é suportado (fica para a v2).", msg.message_id);
  }
  // Texto solto sem comando vira busca: mais rápido no celular.
  if (text && !text.startsWith("/")) return searchVideos(chatId, text);
  return sendMessage(chatId, HELP);
}

async function saveYouTube(chatId: number, replyTo: number, id: string, rawText: string) {
  const { data: existing } = await supabase.from("videos")
    .select("id, title, status").eq("platform", "youtube").eq("external_id", id).maybeSingle();
  if (existing?.status === "ready") {
    return sendMessage(chatId, `Já estava salvo: <b>${esc(existing.title ?? id)}</b>`, replyTo);
  }

  // O que sobrar do texto além do link vira nota do usuário.
  const note = rawText.replace(/https?:\/\/\S+/g, "").trim() || null;
  await sendMessage(chatId, "⏳ Processando…", replyTo);

  const meta = await fetchYouTubeMeta(id, (Deno.env.get("YOUTUBE_API_KEY") ?? Deno.env.get("GOOGLE_API"))!);
  const { data: row, error } = await supabase.from("videos").upsert({
    platform: "youtube",
    external_id: id,
    url: meta.url,
    title: meta.title,
    channel: meta.channel,
    description: meta.description,
    thumbnail_url: meta.thumbnailUrl,
    duration_s: meta.durationS,
    published_at: meta.publishedAt,
    note,
    status: "pending",
    error: null,
  }, { onConflict: "platform,external_id" }).select("id").single();
  if (error) throw error;

  try {
    const transcript = await fetchTranscript(id);
    const analysis = await analyzeVideo({ ...meta, transcript, note });
    const embedding = await embed(
      [meta.title, analysis.summary, analysis.key_points.join("\n"), analysis.tags.join(", "), note ?? ""].join("\n"),
      "document",
    );
    const { error: upErr } = await supabase.from("videos").update({
      transcript,
      summary: analysis.summary,
      key_points: analysis.key_points,
      tags: analysis.tags,
      category: analysis.category,
      embedding: JSON.stringify(embedding),
      status: "ready",
    }).eq("id", row.id);
    if (upErr) throw upErr;

    const caption = [
      `✅ <b>${esc(meta.title.slice(0, 150))}</b>`,
      `<i>${esc(analysis.category)}</i>${transcript ? "" : " · sem transcrição"}`,
      "",
      esc(analysis.summary.slice(0, 600)),
      "",
      esc(analysis.tags.map((t) => `#${t.replace(/\s+/g, "_")}`).join(" ").slice(0, 200)),
    ].join("\n");
    await sendPhoto(chatId, meta.thumbnailUrl, caption);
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
