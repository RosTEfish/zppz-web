import { Database } from "bun:sqlite";
import { ensureDataDirs, getSettings } from "../core/config.ts";

let db: Database | null = null;

export function openDatabase(path?: string): Database {
  const settings = path === undefined ? getSettings() : null;
  const target = path ?? settings!.sqlitePath;
  if (settings && target !== ":memory:") ensureDataDirs(settings);
  const database = new Database(target, { create: true });
  database.exec("PRAGMA foreign_keys=ON");
  database.exec("PRAGMA busy_timeout=5000");
  if (target !== ":memory:") {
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

export type Row = Record<string, unknown>;

/** Run synchronous writes atomically. Never await inside `fn`. */
export function transaction<T>(database: Database, fn: () => T): T {
  const wrapped = database.transaction(fn);
  return database.inTransaction ? wrapped() : wrapped.immediate();
}

export function isConstraintError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && code.startsWith("SQLITE_CONSTRAINT");
}

export function getRow(database: Database, sql: string, ...params: unknown[]): Row | null {
  return (database.query(sql).get(...params) as Row | null) ?? null;
}

export function allRows(database: Database, sql: string, ...params: unknown[]): Row[] {
  return database.query(sql).all(...params) as Row[];
}
