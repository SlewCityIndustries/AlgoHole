// DNS service. Everything that involves the database is wrapped so that a database problem can never stop
// name resolution or blocking.
import { dataDir, env, envInt, envList, onShutdown, sinkIp, today } from "../shared/config.ts";
import { type Db, addEvent, getMeta, openDb, setMeta, transaction } from "../shared/db.ts";
import { readSettings } from "../shared/settings.ts";
import { Blocklist, inSuffixes } from "./blocklist.ts";
import { ListManager } from "./lists.ts";
import { LocalNames } from "./local.ts";
import { startDns } from "./server.ts";
import { Upstream } from "./upstream.ts";

const REPEAT_MS = 10_000;       // devices repeat blocked lookups endlessly: log each once per 10 seconds
const MAX_QUEUE = 20_000;

const db: Db = openDb(undefined, 50); // never wait long for the database
const blocklist = new Blocklist();
const local = new LocalNames();
const upstream = new Upstream(envList("UPSTREAM_DNS", "1.1.1.1,9.9.9.9"));
const lists = new ListManager(db, dataDir(), blocklist);
const sinkAddress = sinkIp();
if (!sinkAddress) console.warn("No LAN_IP or SINK_IP set: blocked names are answered with 0.0.0.0 and only lookups are logged");

let settings = readSettings(db);
let passes: { client: string; expires: number }[] = [];
let sitePasses = new Map<string, number>();     // domain -> when it ends
let queries = 0;
let blocked = 0;
let queue: { ts: number; client: string; domain: string; qtype: string }[] = [];
const recent = new Map<string, number>();
const sinkholed = new Set((db.prepare("SELECT domain FROM sinkholed").all() as { domain: string }[]).map((r) => r.domain));

function attempt(what: string, fn: () => void): void {
  try { fn(); } catch (err) { console.error(`${what}: ${(err as Error).message}`); }
}

function loadPolicy(): void {
  settings = readSettings(db);
  blocklist.setRules(db.prepare("SELECT domain, action FROM rules").all() as { domain: string; action: string }[]);
  local.set(db.prepare("SELECT name, ip FROM hosts").all() as { name: string; ip: string }[]);
  passes = (db.prepare("SELECT client, COALESCE(expires_at, 9e15) AS expires FROM grants WHERE status = 'active' AND COALESCE(expires_at, 9e15) > ?")
    .all(Date.now()) as { client: string; expires: number }[]);
  sitePasses = new Map((db.prepare(`SELECT domain, MAX(COALESCE(expires_at, 9e15)) AS expires FROM grants
    WHERE status = 'active' AND domain IS NOT NULL GROUP BY domain`).all() as { domain: string; expires: number }[]).map((r) => [r.domain, r.expires]));
}

/** Tells the payment service which names can be unblocked for payment. */
function answerChecks(): void {
  if (!blocklist.size) return;               // lists are still loading
  const asked = db.prepare("SELECT domain FROM name_checks WHERE verdict IS NULL LIMIT 500").all() as { domain: string }[];
  if (!asked.length) return;
  const put = db.prepare("UPDATE name_checks SET verdict = ? WHERE domain = ?");
  transaction(db, () => {
    for (const { domain } of asked) {
      const v = blocklist.check(domain);
      put.run(v.fixed ? "fixed" : v.blocked ? "blocked" : "open", domain);
    }
  });
}

function flush(): void {
  if (!queue.length && !queries) return;
  const batch = queue;
  const counts = [queries, blocked] as const;
  transaction(db, () => {
    for (const e of batch) addEvent(db, { kind: "dns", ...e });
    db.prepare(`INSERT INTO counters (day, queries, blocked) VALUES (?, ?, ?)
      ON CONFLICT (day) DO UPDATE SET queries = queries + excluded.queries, blocked = blocked + excluded.blocked`)
      .run(today(), ...counts);
  });
  queue = [];       // only after the write succeeded; otherwise it is tried again
  queries -= counts[0];
  blocked -= counts[1];
}

let ticks = 0;
let refreshSeen = getMeta<number>(db, "refresh_lists") ?? 0;
function tick(): void {
  attempt("Reading settings", loadPolicy);
  attempt("Checking names for sale", answerChecks);
  if (ticks % 5 === 0) attempt("Writing the log", flush); // in batches, to spare SD cards
  attempt("Checking lists", () => {
    const asked = getMeta<number>(db, "refresh_lists") ?? 0;
    const force = asked !== refreshSeen;
    refreshSeen = asked;
    lists.sync(force).catch((err) => console.error(`Lists: ${err.message}`));
  });
  if (ticks++ % 15 === 0) {
    attempt("Writing status", () => setMeta(db, "dns_status", { at: Date.now(), names: blocklist.size, upstreamError: upstream.lastError }));
  }
}

loadPolicy();
const server = await startDns(env("DNS_BIND", "0.0.0.0"), envInt("DNS_PORT", 53, 0, 65535), {
  blocklist,
  local,
  upstream,
  sink: () => (settings.blockMode === "sink" && sinkAddress ? sinkAddress : "0.0.0.0"),
  adsAllowed: (client) => passes.some((p) => (p.client === client || p.client === "all") && p.expires > Date.now()),
  sitePass: (name) => sitePasses.size > 0 && inSuffixes({ has: (n) => (sitePasses.get(n) ?? 0) > Date.now() }, name),
  onQuery: () => { queries++; },
  onBlocked: (e) => {
    blocked++;
    // The collector only accepts names it finds here, and the device connects right after this reply, so
    // this cannot wait for the next flush.
    if (!sinkholed.has(e.domain)) {
      attempt("Noting a blocked name", () => {
        db.prepare("INSERT OR IGNORE INTO sinkholed (domain) VALUES (?)").run(e.domain);
        sinkholed.add(e.domain);
      });
    }
    if (settings.noLogClients.includes(e.client)) return;
    const now = Date.now();
    const key = `${e.client} ${e.domain}`;
    if (now - (recent.get(key) ?? 0) < REPEAT_MS) return;
    if (recent.size > 5000) recent.clear();
    recent.set(key, now);
    if (queue.length < MAX_QUEUE) queue.push({ ts: now, ...e });
  },
});
console.log(`DNS on port ${server.port}`);
tick();
setInterval(tick, 1000);
onShutdown(() => { attempt("Writing the log", flush); server.close(); });
