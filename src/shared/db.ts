// The one thing the services share: a local SQLite file. They never call each other, so any of them can
// stop without taking the others down.
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { dataDir } from "./config.ts";
import { DEFAULT_ALLOW, DEFAULT_LISTS, isProtective } from "./default-lists.ts";

export type Db = DatabaseSync;

const SCHEMA = `
  -- What was intercepted. kind: 'dns' = name lookup, 'tls' = HTTPS attempt (host name only), 'http' = full request
  CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, kind TEXT NOT NULL, client TEXT NOT NULL,
    domain TEXT NOT NULL, qtype TEXT, method TEXT, path TEXT, query TEXT, headers TEXT, cookies TEXT,
    body TEXT, body_bytes INTEGER);
  CREATE INDEX IF NOT EXISTS events_ts ON events (ts);
  CREATE INDEX IF NOT EXISTS events_domain ON events (domain);

  -- Domains the DNS service has pointed at the collector. The collector ignores all others.
  CREATE TABLE IF NOT EXISTS sinkholed (domain TEXT PRIMARY KEY) WITHOUT ROWID;

  CREATE TABLE IF NOT EXISTS lists (
    id INTEGER PRIMARY KEY, url TEXT NOT NULL UNIQUE, enabled INTEGER NOT NULL DEFAULT 1,
    domains INTEGER, updated_at INTEGER, error TEXT, for_sale INTEGER);
  CREATE TABLE IF NOT EXISTS rules (
    domain TEXT PRIMARY KEY, action TEXT NOT NULL CHECK (action IN ('block', 'allow')), created_at INTEGER NOT NULL);

  -- Names for machines on this network, answered here instead of on the internet
  CREATE TABLE IF NOT EXISTS hosts (name TEXT NOT NULL, ip TEXT NOT NULL, PRIMARY KEY (name, ip)) WITHOUT ROWID;

  -- "Allow ads" passes. client is an IP address or 'all'. expires_at NULL = no end.
  -- client 'site' = one domain, unblocked for every device because somebody paid for it ("site pass")
  -- pending: payment not settled yet; unsettled: settlement failed or its result is unknown
  CREATE TABLE IF NOT EXISTS grants (
    id INTEGER PRIMARY KEY, client TEXT NOT NULL, created_at INTEGER NOT NULL, hours REAL NOT NULL,
    expires_at INTEGER, source TEXT NOT NULL CHECK (source IN ('paid', 'admin')),
    status TEXT NOT NULL CHECK (status IN ('pending', 'active', 'unsettled', 'revoked')), tx TEXT, domain TEXT);

  -- Only the DNS service knows the blocklists. The payment service leaves a name here and gets the answer within a second or so.
  -- verdict: 'blocked' = can be unblocked for payment, 'fixed' = blocked and not for sale, 'open' = not blocked
  CREATE TABLE IF NOT EXISTS name_checks (domain TEXT PRIMARY KEY, asked_at INTEGER NOT NULL, verdict TEXT) WITHOUT ROWID;

  -- One row per settled payment. tx is unique, so one payment can never buy two things.
  CREATE TABLE IF NOT EXISTS sales (
    id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, kind TEXT NOT NULL, amount TEXT NOT NULL, asset TEXT NOT NULL,
    network TEXT NOT NULL, payer TEXT, tx TEXT NOT NULL UNIQUE, detail TEXT);

  CREATE TABLE IF NOT EXISTS counters (day TEXT PRIMARY KEY, queries INTEGER NOT NULL, blocked INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`;

export function openDb(file = join(dataDir(), "algohole.db"), busyMs = 5000): Db {
  const db = new DatabaseSync(file);
  db.exec("PRAGMA busy_timeout = 10000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
  transaction(db, () => {
    db.exec(SCHEMA);
    // Databases from before site passes
    const has = (table: string, column: string) => db.prepare("SELECT 1 FROM pragma_table_info(?) WHERE name = ?").get(table, column) !== undefined;
    if (!has("grants", "domain")) db.exec("ALTER TABLE grants ADD COLUMN domain TEXT");
    if (!has("lists", "for_sale")) db.exec("ALTER TABLE lists ADD COLUMN for_sale INTEGER");
    if (getMeta(db, "initialised") === undefined) {
      const add = db.prepare("INSERT OR IGNORE INTO lists (url) VALUES (?)");
      for (const url of DEFAULT_LISTS) add.run(url);
      const allow = db.prepare("INSERT OR IGNORE INTO rules (domain, action, created_at) VALUES (?, 'allow', ?)");
      for (const name of DEFAULT_ALLOW) allow.run(name, Date.now());
      setMeta(db, "initialised", true);
      setMeta(db, "salt", randomBytes(32).toString("hex")); // for pseudonyms in sold data
    }
    const sellable = db.prepare("UPDATE lists SET for_sale = ? WHERE id = ?");
    for (const { id, url } of db.prepare("SELECT id, url FROM lists WHERE for_sale IS NULL").all() as { id: number; url: string }[]) {
      sellable.run(isProtective(url) ? 0 : 1, id);
    }
  });
  db.exec(`PRAGMA busy_timeout = ${busyMs}`);
  return db;
}

export function transaction<T>(db: Db, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (err) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw err;
  }
}

/** Small notes that services leave for each other and for the admin page, e.g. whether payments are working. */
export function getMeta<T>(db: Db, key: string): T | undefined {
  const row = db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | undefined;
  return row && (JSON.parse(row.value) as T);
}

export function setMeta(db: Db, key: string, value: unknown): void {
  db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value")
    .run(key, JSON.stringify(value));
}

export interface EventRow {
  id: number; ts: number; kind: "dns" | "tls" | "http"; client: string; domain: string; qtype: string | null;
  method: string | null; path: string | null; query: string | null; headers: string | null;
  cookies: string | null; body: string | null; body_bytes: number | null;
}

/** query, headers and cookies are JSON lists of [name, value] pairs, so repeated names survive. */
export function addEvent(db: Db, e: Partial<EventRow> & Pick<EventRow, "kind" | "client" | "domain">): void {
  db.prepare(`INSERT INTO events (ts, kind, client, domain, qtype, method, path, query, headers, cookies, body, body_bytes)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(e.ts ?? Date.now(), e.kind, e.client, e.domain, e.qtype ?? null, e.method ?? null, e.path ?? null,
      e.query ?? null, e.headers ?? null, e.cookies ?? null, e.body ?? null, e.body_bytes ?? null);
}

export interface EventFilter { kind?: string; domain?: string; client?: string; since?: number; until?: number }

/** WHERE clause for the filters shared by the admin page and the paid endpoint. "domain" includes subdomains. */
export function eventWhere(f: EventFilter): { sql: string; args: (string | number)[] } {
  const parts = ["1"];
  const args: (string | number)[] = [];
  const add = (sql: string, ...values: (string | number)[]) => { parts.push(sql); args.push(...values); };
  if (f.kind) add("kind = ?", f.kind);
  if (f.domain) add("(domain = ? OR substr(domain, -length(?)) = ?)", f.domain, `.${f.domain}`, `.${f.domain}`);
  if (f.client) add("client = ?", f.client);
  if (f.since !== undefined) add("ts >= ?", f.since);
  if (f.until !== undefined) add("ts < ?", f.until);
  return { sql: parts.join(" AND "), args };
}

/** Start a pass, or extend the current one of that device or domain. Call inside a transaction. */
export function activateGrant(db: Db, id: number, tx: string | null = null): { client: string; domain: string | null; expiresAt: number | null } {
  const grant = db.prepare("SELECT client, domain, hours FROM grants WHERE id = ?").get(id) as { client: string; domain: string | null; hours: number };
  const now = Date.now();
  const current = db.prepare(`SELECT MAX(COALESCE(expires_at, 9e15)) AS until FROM grants
    WHERE client = ? AND domain IS ? AND status = 'active' AND (expires_at IS NULL OR expires_at > ?)`)
    .get(grant.client, grant.domain, now) as { until: number | null };
  const forever = grant.hours === 0 || (current.until ?? 0) >= 9e15;
  const expiresAt = forever ? null : Math.round(Math.max(now, current.until ?? 0) + grant.hours * 3_600_000);
  db.prepare("UPDATE grants SET status = 'active', expires_at = ?, tx = COALESCE(?, tx) WHERE id = ?").run(expiresAt, tx, id);
  return { client: grant.client, domain: grant.domain, expiresAt };
}
