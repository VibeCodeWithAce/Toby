import Database from "better-sqlite3";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { env } from "../config.js";

const here = dirname(fileURLToPath(import.meta.url));

let db: Database.Database | undefined;

export function openDb(path = env().DATABASE_PATH): Database.Database {
  if (db) return db;
  db = new Database(path);
  db.pragma("journal_mode = WAL");
  db.exec(readFileSync(join(here, "schema.sql"), "utf8"));
  migrate(db);
  return db;
}

/** Adds columns introduced after a database was first created. Safe to run every start. */
export function migrate(d: Database.Database) {
  const has = (table: string, col: string) =>
    (d.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).some((c) => c.name === col);
  if (!has("obligations", "approved_at")) {
    d.exec("ALTER TABLE obligations ADD COLUMN approved_at TEXT");
    // Amounts on jobs Toby already approved keep their approval.
    d.exec(
      `UPDATE obligations SET approved_at = (SELECT COALESCE(rules_approved_at, datetime('now')) FROM jobs WHERE jobs.id = obligations.job_id)
       WHERE job_id IN (SELECT id FROM jobs WHERE status != 'draft')`,
    );
  }
  if (!has("client_payments", "verification")) {
    d.exec("ALTER TABLE client_payments ADD COLUMN verification TEXT NOT NULL DEFAULT 'reported'");
  }
  if (!has("payout_batches", "snapshot")) d.exec("ALTER TABLE payout_batches ADD COLUMN snapshot TEXT");
}

/** For tests: an isolated in-memory database with the full schema. */
export function memoryDb(): Database.Database {
  const mem = new Database(":memory:");
  mem.exec(readFileSync(join(here, "schema.sql"), "utf8"));
  migrate(mem);
  return mem;
}
