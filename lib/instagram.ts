// Instagram (mínimo): não há API oficial para posts de terceiros.
// Lemos as meta tags Open Graph da página pública (best-effort; o Instagram às vezes
// devolve tela de login para IPs de datacenter, aí sobra só o link + seu comentário).

export interface InstagramMeta {
  code: string;
  url: string;
  author: string | null;
  caption: string | null;
  imageUrl: string | null;
  debug: Record<string, unknown>;
}

export function extractInstagramCode(text: string): string | null {
  const m = text.match(/instagram\.com\/(?:[\w.]+\/)?(?:p|reels?|tv)\/([\w-]+)/i);
  return m ? m[1] : null;
}

function decodeEntities(s: string): string {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}

function metaContent(html: string, prop: string): string | null {
  // Varre cada <meta ...> e lê atributos respeitando o tipo de aspas (legendas têm apóstrofos).
  for (const tag of html.match(/<meta\b[^>]*>/gi) ?? []) {
    const attrs: Record<string, string> = {};
    for (const a of tag.matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
      attrs[a[1].toLowerCase()] = a[2] ?? a[3];
    }
    if ((attrs.property ?? attrs.name) === prop && attrs.content !== undefined) return decodeEntities(attrs.content);
  }
  return null;
}

export async function fetchInstagramMeta(code: string): Promise<InstagramMeta> {
  const url = `https://www.instagram.com/p/${code}/`;
  const base: InstagramMeta = { code, url, author: null, caption: null, imageUrl: null, debug: {} };
  try {
    // O Instagram costuma servir as OG tags para o crawler do Facebook.
    const res = await fetch(url, {
      headers: { "User-Agent": "facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)" },
      redirect: "follow",
    });
    const html = await res.text();
    base.debug = { status: res.status, final_url: res.url, bytes: html.length };
    if (!res.ok) return base;

    const title = metaContent(html, "og:title");        // "Fulano on Instagram: "legenda...""
    const desc = metaContent(html, "og:description");   // "123 likes, 4 comments - fulano em ...: "legenda""
    base.imageUrl = metaContent(html, "og:image");
    const captionMatch = (desc ?? title ?? "").match(/:\s*["“](.*)["”]\s*\.?\s*$/s);
    base.caption = (captionMatch?.[1] ?? desc ?? title)?.trim() || null;
    base.author = desc?.match(/-\s*([\w.]+)\s+(?:on|em|no)\s/i)?.[1] ??
      title?.match(/^(.*?) (?:on|no) Instagram/i)?.[1] ?? null;
    base.debug = { ...base.debug, has_title: !!title, has_desc: !!desc, has_image: !!base.imageUrl };
  } catch (err) {
    base.debug = { ...base.debug, error: String(err) };
  }
  return base;
}
