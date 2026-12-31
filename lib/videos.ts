// Busca os dados de um vídeo, analisa com o Claude e grava no banco.
import { analyzeVideo, embed, type VideoAnalysis } from "./ai.js";
import { logEvent, query } from "./db.js";
import { fetchInstagramMeta } from "./instagram.js";
import { fetchTranscript, fetchYouTubeMeta } from "./youtube.js";

export type Platform = "youtube" | "instagram";

export interface VideoBase {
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

export const loadVideo = (platform: Platform, id: string) => platform === "youtube" ? loadYouTube(id) : loadInstagram(id);

export const setThumbnail = (id: string, thumbnail: string) =>
  query("update videos set thumbnail = $1 where id = $2", [thumbnail, id]);

/** Grava o vídeo (nunca duplica: chave platform + external_id). Sem nenhum texto, guarda só o link e analysis é null. */
export async function storeVideo(
  platform: Platform,
  externalId: string,
  v: VideoBase,
  note: string | null,
  opts: { createdAt?: Date; embedRetries?: number } = {},
): Promise<{ id: string; analysis: VideoAnalysis | null }> {
  const [{ id }] = await query<{ id: string }>(
    `insert into videos (platform, external_id, url, title, channel, description, thumbnail, duration_s, published_at, note, created_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, coalesce($11, now()))
     on conflict (platform, external_id) do update set
       url = excluded.url, title = excluded.title, channel = excluded.channel, description = excluded.description,
       thumbnail = coalesce(excluded.thumbnail, videos.thumbnail), duration_s = excluded.duration_s,
       published_at = excluded.published_at, note = excluded.note, status = 'pending', error = null,
       created_at = least(videos.created_at, excluded.created_at)
     returning id`,
    [platform, externalId, v.url, v.title, v.channel, v.description, typeof v.thumbnail === "string" ? v.thumbnail : null,
      v.durationS ?? null, v.publishedAt ?? null, note, opts.createdAt ?? null]);
  try {
    if (!v.description && !v.transcript && !note) {
      await query("update videos set status = 'ready', category = 'Outros' where id = $1", [id]);
      return { id, analysis: null };
    }
    const analysis = await analyzeVideo({
      title: v.title, channel: v.channel ?? "", description: v.description, transcript: v.transcript, note,
    });
    const embedding = await embed(
      [v.title, analysis.summary, analysis.key_points.join("\n"), analysis.tags.join(", "), note ?? ""].join("\n"),
      "document",
      opts.embedRetries,
    );
    await query(
      `update videos set transcript = $2, summary = $3, key_points = $4, tags = $5, category = $6, embedding = $7, status = 'ready'
       where id = $1`,
      [id, v.transcript, analysis.summary, analysis.key_points, analysis.tags, analysis.category, JSON.stringify(embedding)]);
    return { id, analysis };
  } catch (err) {
    await query("update videos set status = 'error', error = $2 where id = $1", [id, String(err)]);
    throw err;
  }
}
