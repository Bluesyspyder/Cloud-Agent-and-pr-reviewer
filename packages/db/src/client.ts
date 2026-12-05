import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const SCHEMA_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), "schema.sql");

let pool: pg.Pool | undefined;

/**
 * One pooled Postgres connection, shared by every query in the process.
 * `DATABASE_URL` defaults to the local Docker Postgres from the README
 * (`npm run db:up`); point it at a hosted database (Supabase, Railway, ...)
 * to persist tasks beyond your laptop.
 */
export function getPool(): pg.Pool {
  if (!pool) {
    const connectionString = process.env.DATABASE_URL ?? "postgres://agent:agent@localhost:55432/cloud_agent";
    // Hosted providers (Supabase, Railway, Neon, ...) terminate TLS with a
    // certificate `pg` doesn't have a local CA for; local Postgres has no TLS
    // at all. Both are fine for a learning project's own database.
    const needsSsl = /sslmode=require|supabase\.com|neon\.tech|railway\.app/.test(connectionString);
    pool = new pg.Pool({ connectionString, ssl: needsSsl ? { rejectUnauthorized: false } : undefined });
  }
  return pool;
}

/** Create the tables if they don't exist yet. Safe to run on every startup. */
export async function migrate(): Promise<void> {
  const sql = readFileSync(SCHEMA_PATH, "utf8");
  await getPool().query(sql);
}

export async function closePool(): Promise<void> {
  await pool?.end();
  pool = undefined;
}
