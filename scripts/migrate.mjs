// Aplica db/*.sql em ordem, uma vez cada. Roda no build de produção da Vercel.
import { readdir, readFile } from "node:fs/promises";
import pg from "pg";

if (process.env.VERCEL && process.env.VERCEL_ENV !== "production") {
  console.log("migrate: preview, nada a fazer");
  process.exit(0);
}
const url = process.env.DATABASE_URL_UNPOOLED ?? process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL ausente: conecte o Neon a este projeto na Vercel (aba Storage)");

const dir = new URL("../db/", import.meta.url);
const client = new pg.Client({ connectionString: url });
await client.connect();
try {
  await client.query("select pg_advisory_lock(727274)"); // dois deploys simultâneos
  await client.query("create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())");
  const done = new Set((await client.query("select name from schema_migrations")).rows.map((r) => r.name));
  for (const name of (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort()) {
    if (done.has(name)) continue;
    await client.query("begin");
    try {
      await client.query(await readFile(new URL(name, dir), "utf8"));
      await client.query("insert into schema_migrations (name) values ($1)", [name]);
      await client.query("commit");
    } catch (err) {
      await client.query("rollback");
      throw err;
    }
    console.log("migrate: aplicada", name);
  }
} finally {
  await client.end();
}
