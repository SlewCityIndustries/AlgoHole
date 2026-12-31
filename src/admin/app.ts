// The operator's API and web page. Never expose this to the internet.
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { isIP } from "node:net";
import { join } from "node:path";
import { type Context, Hono } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { secureHeaders } from "hono/secure-headers";
import { type Db, type EventRow, activateGrant, eventWhere, getMeta, setMeta, transaction } from "../shared/db.ts";
import { today } from "../shared/config.ts";
import { isDomain, ruleRegex } from "../dns/blocklist.ts";
import { isProtective } from "../shared/default-lists.ts";
import { isHostName } from "../dns/local.ts";
import { readSettings, writeSettings } from "../shared/settings.ts";
import { type WalletName, readWallets, writeWallets } from "../pay/wallets.ts";
import { type AdminPassword, DEFAULT_PASSWORD } from "./password.ts";

const UI = join(import.meta.dirname, "ui");
const FILES: Record<string, string> = { "/": "index.html", "/app.js": "app.js", "/style.css": "style.css", "/icon.svg": "icon.svg", "/icon-180.png": "icon-180.png" };
const TYPES: Record<string, string> = { html: "text/html; charset=utf-8", js: "text/javascript; charset=utf-8", css: "text/css; charset=utf-8", svg: "image/svg+xml", png: "image/png" };
const COOKIE = "algohole";

class BadRequest extends Error {}
const need = (ok: unknown, message: string) => { if (!ok) throw new BadRequest(message); };
const isLocalName = (host: string) => isIP(host.replace(/^\[|\]$/g, "")) !== 0 || !host.includes(".") || /\.(local|lan|internal|home\.arpa)$/.test(host);

export function createAdminApp({ db, password, caFile }: { db: Db; password: AdminPassword; caFile: string }): Hono {
  const app = new Hono();
  // The cookie holds a random session id, not the password. Restarting the service signs everyone out.
  const sessions = new Set<string>();

  // The page shows text sent by trackers. Allowing only our own script means none of it can ever run.
  app.use(secureHeaders({
    contentSecurityPolicy: { defaultSrc: ["'self'"], frameAncestors: ["'none'"], baseUri: ["'none'"], formAction: ["'self'"] },
    strictTransportSecurity: false,
  }));
  app.onError((err, c) => {
    if (err instanceof BadRequest) return c.json({ error: err.message }, 400);
    console.error("admin:", err);
    return c.json({ error: "Something went wrong. See the admin service's log." }, 500);
  });

  for (const [path, file] of Object.entries(FILES)) {
    app.get(path, (c) => c.body(readFileSync(join(UI, file)), 200, { "content-type": TYPES[file.split(".")[1]!]!, "cache-control": "no-cache" }));
  }
  app.get("/health", (c) => c.text("ok"));
  // Public on purpose: phones need to fetch it, and a certificate is not a secret.
  app.get("/ca.crt", (c) => existsSync(caFile)
    ? c.body(readFileSync(caFile, "utf8"), 200, { "content-type": "application/x-x509-ca-cert", "content-disposition": 'attachment; filename="algohole-ca.crt"' })
    : c.json({ error: "HTTPS interception is off, so there is no certificate" }, 404));

  let failures = 0;
  setInterval(() => { failures = 0; }, 60_000).unref();
  /** Null if the password is right, otherwise the answer to give. */
  const refuse = (c: Context, given: unknown, wrong: 401 | 403 = 401) => {
    if (failures >= 10) return c.json({ error: "Too many attempts. Wait a minute." }, 429);
    // A hostile website can point its own name at this machine and then talk to it as if it were that site. While the
    // password is public that would be enough to get in, so until then only local names and addresses are accepted.
    if (password.isDefault && !isLocalName(new URL(c.req.url).hostname)) {
      return c.json({ error: "Open this page by its IP address and change the default password first" }, 403);
    }
    if (typeof given !== "string" || !password.matches(given)) { failures++; return c.json({ error: "Wrong password" }, wrong); }
    return null;
  };
  const signIn = (c: Context) => {
    const session = randomBytes(32).toString("hex");
    sessions.add(session);
    setCookie(c, COOKIE, session, { httpOnly: true, sameSite: "Strict", path: "/", maxAge: 30 * 86_400 });
  };
  app.post("/api/login", async (c) => {
    const { token } = await c.req.json().catch(() => ({})) as { token?: string };
    const refused = refuse(c, token);
    if (refused) return refused;
    signIn(c);
    return c.json({ ok: true });
  });
  app.post("/api/logout", (c) => { sessions.delete(getCookie(c, COOKIE) ?? ""); deleteCookie(c, COOKIE); return c.json({ ok: true }); });

  // Everything below needs the cookie from /api/login, or "Authorization: Bearer <password>" from scripts.
  app.use("/api/*", async (c, next) => {
    if (!sessions.has(getCookie(c, COOKIE) ?? "")) {
      const bearer = c.req.header("authorization")?.replace(/^Bearer /, "");
      if (bearer === undefined) return c.json({ error: "Sign in first" }, 401);
      const refused = refuse(c, bearer);
      if (refused) return refused;
    }
    await next();
  });
  const body = async (c: { req: { json: () => Promise<unknown> } }) => {
    const value = await c.req.json().catch(() => null);
    need(value && typeof value === "object" && !Array.isArray(value), "Expected a JSON object");
    return value as Record<string, unknown>;
  };

  app.get("/api/password", (c) => c.json({ isDefault: password.isDefault }));
  app.post("/api/password", async (c) => {
    const { current, next } = await body(c);
    // Printable ASCII, because scripts send it in a header.
    need(typeof next === "string" && /^[!-~]([ -~]{6,198})[!-~]$/.test(next), "The new password needs 8 to 200 letters, digits or symbols from an English keyboard");
    need((next as string).toLowerCase() !== DEFAULT_PASSWORD.toLowerCase(), "Choose something other than the default password");
    const refused = refuse(c, current, 403);
    if (refused) return refused;
    password.change(next as string);
    sessions.clear();   // signs out everybody else
    signIn(c);
    return c.json({ ok: true });
  });

  // Where sales are paid to. Being signed in is not enough to redirect money: it takes the password again, and a
  // private one. The developer fee is shown on the page but can only be changed in .env.
  app.get("/api/wallets", (c) => c.json(readWallets(db)));
  app.put("/api/wallets", async (c) => {
    const { password: given, ...changes } = await body(c);
    for (const [name, value] of Object.entries(changes)) {
      need(["payTo", "evmPayTo"].includes(name) && typeof value === "string", `Unknown or invalid field "${name}"`);
    }
    need(!password.isDefault, "Change the default admin password first. Otherwise anyone on your network could redirect your payments.");
    const refused = refuse(c, given, 403);
    if (refused) return refused;
    try { transaction(db, () => writeWallets(db, changes as Partial<Record<WalletName, string>>)); } catch (err) { throw new BadRequest((err as Error).message); }
    return c.json(readWallets(db));
  });

  // Blocking as a whole is off while a pass for "all" is active.
  const blocking = () => db.prepare("SELECT 1 FROM grants WHERE client = 'all' AND status = 'active' AND (expires_at IS NULL OR expires_at > ?)").get(Date.now()) === undefined;
  app.get("/api/blocking", (c) => c.json({ enabled: blocking() }));
  app.post("/api/blocking", async (c) => {
    const { enabled, minutes = 0 } = await body(c);
    need(typeof enabled === "boolean", "enabled must be true or false");
    need(typeof minutes === "number" && minutes >= 0 && minutes <= 525_600, "minutes must be a number from 0 (until switched on again) to 525600");
    transaction(db, () => {
      // Passes that somebody paid for keep running.
      db.prepare("UPDATE grants SET status = 'revoked' WHERE client = 'all' AND status = 'active' AND source = 'admin'").run();
      if (enabled) return;
      const { lastInsertRowid } = db.prepare("INSERT INTO grants (client, created_at, hours, source, status) VALUES ('all', ?, ?, 'admin', 'pending')")
        .run(Date.now(), (minutes as number) / 60);
      activateGrant(db, Number(lastInsertRowid));
    });
    return c.json({ enabled: blocking() });
  });

  app.get("/api/status", (c) => {
    const counts = db.prepare("SELECT queries, blocked FROM counters WHERE day = ?").get(today());
    const dns = getMeta<{ at: number }>(db, "dns_status");
    return c.json({
      today: counts ?? { queries: 0, blocked: 0 },
      records: db.prepare("SELECT COUNT(*) AS n FROM events").get()!.n,
      devices: db.prepare("SELECT COUNT(DISTINCT client) AS n FROM events WHERE ts > ?").get(Date.now() - 86_400_000)!.n,
      blocking: blocking(),
      dns: dns ? { ...dns, running: Date.now() - dns.at < 60_000 } : null,
      collector: getMeta(db, "collector_status") ?? null,
      payments: getMeta(db, "pay_status") ?? null,
    });
  });

  app.get("/api/events", (c) => {
    const q = c.req.query();
    const { sql, args } = eventWhere({ kind: q.kind, domain: q.domain?.toLowerCase(), client: q.client });
    const before = Number(q.before ?? Number.MAX_SAFE_INTEGER);
    need(Number.isSafeInteger(before), "before must be a record id");
    const rows = db.prepare(`SELECT * FROM events WHERE id < ? AND ${sql} ORDER BY id DESC LIMIT 100`).all(before, ...args) as unknown as EventRow[];
    return c.json(rows.map((r) => ({ ...r, query: JSON.parse(r.query ?? "null"), headers: JSON.parse(r.headers ?? "null"), cookies: JSON.parse(r.cookies ?? "null") })));
  });
  app.delete("/api/events", (c) => c.json({ deleted: Number(db.prepare("DELETE FROM events").run().changes) }));

  app.get("/api/settings", (c) => c.json(readSettings(db)));
  app.put("/api/settings", async (c) => {
    const changes = await body(c);
    try { return c.json(writeSettings(db, changes)); } catch (err) { throw new BadRequest((err as Error).message); }
  });

  app.get("/api/lists", (c) => c.json(db.prepare("SELECT * FROM lists ORDER BY id").all()));
  app.post("/api/lists", async (c) => {
    const { url } = await body(c);
    need(typeof url === "string" && /^https?:\/\//.test(url) && URL.canParse(url), "Enter the list's web address");
    db.prepare("INSERT OR IGNORE INTO lists (url, for_sale) VALUES (?, ?)").run(url as string, isProtective(url as string) ? 0 : 1);
    return c.json({ ok: true });
  });
  app.post("/api/lists/refresh", (c) => { setMeta(db, "refresh_lists", Date.now()); return c.json({ ok: true }); });
  app.put("/api/lists/:id", async (c) => {
    const { enabled, forSale } = await body(c);
    need([enabled, forSale].some((v) => v !== undefined) && [enabled, forSale].every((v) => v === undefined || typeof v === "boolean"), "enabled and forSale must be true or false");
    if (enabled !== undefined) db.prepare("UPDATE lists SET enabled = ? WHERE id = ?").run(enabled ? 1 : 0, c.req.param("id"));
    if (forSale !== undefined) db.prepare("UPDATE lists SET for_sale = ? WHERE id = ?").run(forSale ? 1 : 0, c.req.param("id"));
    return c.json({ ok: true });
  });
  app.delete("/api/lists/:id", (c) => { db.prepare("DELETE FROM lists WHERE id = ?").run(c.req.param("id")); return c.json({ ok: true }); });

  app.get("/api/rules", (c) => c.json(db.prepare("SELECT * FROM rules ORDER BY domain").all()));
  app.post("/api/rules", async (c) => {
    const { domain, action } = await body(c);
    const given = String(domain ?? "").trim();
    const name = ruleRegex(given) ? given : given.toLowerCase().replace(/\.$/, "");
    need(ruleRegex(name) || isDomain(name), "Enter a domain such as ads.example.com, or a /regular expression/");
    need(action === "block" || action === "allow", "action must be block or allow");
    db.prepare("INSERT INTO rules (domain, action, created_at) VALUES (?, ?, ?) ON CONFLICT (domain) DO UPDATE SET action = excluded.action")
      .run(name, action as string, Date.now());
    return c.json({ ok: true });
  });
  app.delete("/api/rules/:domain", (c) => { db.prepare("DELETE FROM rules WHERE domain = ?").run(c.req.param("domain")); return c.json({ ok: true }); });

  app.get("/api/hosts", (c) => c.json(db.prepare("SELECT * FROM hosts ORDER BY name, ip").all()));
  app.post("/api/hosts", async (c) => {
    const { name, ip } = await body(c);
    const clean = String(name ?? "").trim().toLowerCase().replace(/\.$/, "");
    need(isHostName(clean), "Enter a name such as nas or nas.example.com");
    need(isIP(String(ip ?? "").trim()), "Enter an IP address");
    db.prepare("INSERT OR IGNORE INTO hosts (name, ip) VALUES (?, ?)").run(clean, String(ip).trim().toLowerCase());
    return c.json({ ok: true });
  });
  app.delete("/api/hosts/:name/:ip", (c) => {
    db.prepare("DELETE FROM hosts WHERE name = ? AND ip = ?").run(c.req.param("name"), c.req.param("ip"));
    return c.json({ ok: true });
  });

  app.get("/api/grants", (c) => c.json(db.prepare("SELECT * FROM grants ORDER BY id DESC LIMIT 200").all()));
  app.post("/api/grants", async (c) => {
    const { client, hours } = await body(c);
    need(client === "all" || isIP(String(client)), 'client must be an IP address or "all"');
    need(typeof hours === "number" && hours >= 0 && hours <= 87_600, "hours must be a number from 0 (no end) to 87600");
    transaction(db, () => {
      const { lastInsertRowid } = db.prepare("INSERT INTO grants (client, created_at, hours, source, status) VALUES (?, ?, ?, 'admin', 'pending')")
        .run(String(client).toLowerCase(), Date.now(), hours as number);
      activateGrant(db, Number(lastInsertRowid));
    });
    return c.json({ ok: true });
  });
  // For a payment that did go through although the facilitator failed to say so.
  app.post("/api/grants/:id/activate", (c) => {
    transaction(db, () => {
      need(db.prepare("SELECT 1 FROM grants WHERE id = ? AND status = 'unsettled'").get(c.req.param("id")), "Only unsettled passes can be activated");
      activateGrant(db, Number(c.req.param("id")));
    });
    return c.json({ ok: true });
  });
  // Bought hours add up over several rows, so stopping the pass of a device or domain stops all of them.
  app.delete("/api/grants/:id", (c) => {
    db.prepare(`UPDATE grants SET status = 'revoked'
      WHERE id = ?1 OR (status = 'active' AND client = (SELECT client FROM grants WHERE id = ?1) AND domain IS (SELECT domain FROM grants WHERE id = ?1))`).run(c.req.param("id"));
    return c.json({ ok: true });
  });

  app.get("/api/sales", (c) => c.json(db.prepare("SELECT * FROM sales ORDER BY id DESC LIMIT 200").all()));
  app.notFound((c) => c.json({ error: "Not found" }, 404));
  return app;
}
