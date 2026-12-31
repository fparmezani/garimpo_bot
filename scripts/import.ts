// Repovoa o banco com os links antigos de import.txt ("yt|ig:<id> <unix ts>"). Roda no build de produção.
// Não duplica e pode rodar de novo: pula o que já tem resumo. Falha aqui não derruba o deploy.
import { readFile } from "node:fs/promises";
import { query } from "../lib/db.js";
import { uploadPhoto } from "../lib/telegram.js";
import { loadVideo, type Platform, setThumbnail, storeVideo } from "../lib/videos.js";

if (process.env.VERCEL && process.env.VERCEL_ENV !== "production") process.exit(0);

async function importOne(line: string): Promise<string> {
  const [key, ts] = line.split(" ");
  const platform: Platform = key.startsWith("yt:") ? "youtube" : "instagram";
  const externalId = key.slice(3);
  const [done] = await query(
    "select 1 from videos where platform = $1 and external_id = $2 and summary is not null", [platform, externalId]);
  if (done) return "já existia";
  const v = await loadVideo(platform, externalId);
  const { id, analysis } = await storeVideo(platform, externalId, v, null, { createdAt: new Date(Number(ts) * 1000), embedRetries: 15 });
  let thumb = v.thumbnail ? "com imagem" : "SEM IMAGEM";
  if (v.thumbnail instanceof Blob) {
    const fileId = await uploadPhoto(Number(process.env.TELEGRAM_ALLOWED_USER_IDS?.split(",")[0]), v.thumbnail);
    if (fileId) await setThumbnail(id, fileId);
    else thumb = "SEM IMAGEM";
  }
  return `${analysis ? "ok" : "SÓ O LINK"}, ${thumb}`;
}

const queue = (await readFile(new URL("import.txt", import.meta.url), "utf8")).split("\n").filter(Boolean);
const total = queue.length;
let failed = 0;
await Promise.all(Array.from({ length: 4 }, async () => {
  for (let line = queue.shift(); line; line = queue.shift()) {
    const key = line.split(" ")[0];
    try {
      console.log(`import: ${key} ${await importOne(line)}`);
    } catch (err) {
      failed++;
      console.log(`import: ${key} FALHOU ${String(err).slice(0, 300)}`);
    }
  }
}));
const [count] = await query("select count(*)::int as videos, count(summary)::int as com_resumo, count(thumbnail)::int as com_imagem from videos");
console.log(`import: fim, ${total - failed}/${total} processados, banco:`, JSON.stringify(count));
process.exit(0);
