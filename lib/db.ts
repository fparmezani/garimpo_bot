// Acesso ao Postgres (Neon).
import { attachDatabasePool } from "@vercel/functions";
import pg from "pg";

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 3 });
pool.on("error", (err) => console.error("pg pool", err)); // conexão ociosa derrubada quando o Neon dorme
attachDatabasePool(pool);

export async function query<T extends pg.QueryResultRow>(text: string, params: unknown[] = []): Promise<T[]> {
  return (await pool.query<T>(text, params)).rows;
}

/** Grava eventos de diagnóstico (consultáveis em bot_events). Nunca lança. */
export async function logEvent(kind: string, detail: Record<string, unknown>) {
  try {
    await query("insert into bot_events (kind, detail) values ($1, $2)", [kind, JSON.stringify(detail)]);
  } catch (err) {
    console.error("logEvent failed", kind, err);
  }
}
