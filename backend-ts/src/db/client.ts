import { Database } from "bun:sqlite";
import { getSettings } from "../core/config.ts";

let db: Database | null = null;

export function openDatabase(path = getSettings().sqlitePath): Database {
  const database = new Database(path, { create: true });
  database.exec("PRAGMA foreign_keys=ON");
  database.exec("PRAGMA busy_timeout=5000");
  if (path !== ":memory:") {
    database.exec("PRAGMA journal_mode=WAL");
    database.exec("PRAGMA synchronous=NORMAL");
  }
  return database;
}

export function getDb(): Database {
  if (!db) db = openDatabase();
  return db;
}

export function setDb(database: Database | null): void {
  db = database;
}

export function closeDb(): void {
  db?.close();
  db = null;
}

export function tableExists(database: Database, name: string): boolean {
  const row = database.query("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name = ?").get(name) as
    | { ok: number }
    | null;
  return Boolean(row);
}

export function columnNames(database: Database, table: string): Set<string> {
  if (!tableExists(database, table)) return new Set();
  const rows = database.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return new Set(rows.map((row) => row.name));
}
