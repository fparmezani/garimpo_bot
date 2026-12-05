// Extração de metadados (YouTube Data API v3) e transcrição (legendas públicas, best-effort).

export interface YouTubeMeta {
  id: string;
  url: string;
  title: string;
  channel: string;
  description: string;
  thumbnailUrl: string;
  durationS: number | null;
  publishedAt: string | null;
}

const ID_PATTERNS = [
  /(?:youtube\.com\/(?:watch\?(?:.*&)?v=|shorts\/|live\/|embed\/|v\/))([\w-]{11})/i,
  /youtu\.be\/([\w-]{11})/i,
];

/** Acha o primeiro link do YouTube num texto e devolve o id do vídeo. */
export function extractYouTubeId(text: string): string | null {
  for (const re of ID_PATTERNS) {
    const m = text.match(re);
    if (m) return m[1];
  }
  return null;
}

function parseIsoDuration(iso: string | undefined): number | null {
  const m = iso?.match(/^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/);
  if (!m) return null;
  return (+(m[1] ?? 0)) * 3600 + (+(m[2] ?? 0)) * 60 + (+(m[3] ?? 0));
}

export async function fetchYouTubeMeta(id: string, apiKey: string): Promise<YouTubeMeta> {
  const u = new URL("https://www.googleapis.com/youtube/v3/videos");
  u.searchParams.set("part", "snippet,contentDetails");
  u.searchParams.set("id", id);
  u.searchParams.set("key", apiKey);
  const res = await fetch(u);
  if (!res.ok) throw new Error(`YouTube API ${res.status}: ${await res.text()}`);
  const item = (await res.json()).items?.[0];
  if (!item) throw new Error("Vídeo não encontrado (privado ou removido?)");
  const s = item.snippet;
  const t = s.thumbnails ?? {};
  return {
    id,
    url: `https://www.youtube.com/watch?v=${id}`,
    title: s.title ?? "",
    channel: s.channelTitle ?? "",
    description: s.description ?? "",
    thumbnailUrl: (t.maxres ?? t.standard ?? t.high ?? t.medium ?? t.default)?.url ??
      `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
    durationS: parseIsoDuration(item.contentDetails?.duration),
    publishedAt: s.publishedAt ?? null,
  };
}

/**
 * Transcrição via legendas públicas da página do vídeo.
 * Não é API oficial (a captions.download exige ser dono do vídeo). O YouTube às vezes
 * bloqueia IPs de datacenter; nesse caso retorna null e o resumo usa título + descrição.
 */
export async function fetchTranscript(id: string, maxChars = 60_000): Promise<string | null> {
  try {
    const page = await fetch(`https://www.youtube.com/watch?v=${id}&hl=pt`, {
      headers: { "Accept-Language": "pt-BR,pt;q=0.9,en;q=0.8", "User-Agent": "Mozilla/5.0" },
    });
    const html = await page.text();
    const m = html.match(/"captionTracks":(\[.*?\])/);
    if (!m) return null;
    const tracks: { baseUrl: string; languageCode: string; kind?: string }[] = JSON.parse(m[1]);
    const pick = (lang: string) => tracks.find((t) => t.languageCode.startsWith(lang) && t.kind !== "asr") ??
      tracks.find((t) => t.languageCode.startsWith(lang));
    const track = pick("pt") ?? pick("en") ?? tracks[0];
    if (!track) return null;

    const res = await fetch(track.baseUrl.replace(/\\u0026/g, "&") + "&fmt=json3");
    if (!res.ok) return null;
    const body = await res.text();
    if (!body) return null;
    const events: { segs?: { utf8: string }[] }[] = JSON.parse(body).events ?? [];
    const text = events.flatMap((e) => e.segs ?? []).map((s) => s.utf8).join("")
      .replace(/\s+/g, " ").trim();
    return text ? text.slice(0, maxChars) : null;
  } catch (err) {
    console.warn("transcript failed", id, err);
    return null;
  }
}
