import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createAdminApp } from "../src/admin/app.ts";
import { AdminPassword } from "../src/admin/password.ts";
import { openDb } from "../src/shared/db.ts";
import { sampleDb } from "./helpers.ts";

const token = "correct horse battery";
const auth = { authorization: `Bearer ${token}`, "content-type": "application/json" };

test("admin API", async () => {
  const db = sampleDb();
  const app = createAdminApp({ db, password: new AdminPassword(db, token), caFile: "/nonexistent" });
  const call = (method: string, path: string, body?: unknown, headers: Record<string, string> = auth) =>
    app.request(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });

  for (const path of ["status", "events", "settings", "sales", "grants"]) assert.equal((await call("GET", `/api/${path}`, undefined, {})).status, 401);
  assert.equal((await call("GET", "/api/status", undefined, { authorization: "Bearer wrong" })).status, 401);
  assert.equal((await call("POST", "/api/login", { token: "wrong" })).status, 401);
  const login = await call("POST", "/api/login", { token });
  const cookie = login.headers.get("set-cookie")!;
  assert.match(cookie, /HttpOnly.*SameSite=Strict/);
  assert.ok(!cookie.includes("horse"));
  assert.equal((await call("GET", "/api/status", undefined, { cookie: cookie.split(";")[0]! })).status, 200);

  assert.equal((await (await call("GET", "/api/events?domain=tracker.example")).json()).length, 3);
  assert.equal((await call("PUT", "/api/settings", { dataPrice: "0.05", allowAdsPrice: "free" })).status, 400);
  assert.equal((await (await call("GET", "/api/settings")).json()).dataPrice, "0.001", "one bad value changes nothing");
  assert.equal((await (await call("PUT", "/api/settings", { dataPrice: "0.05" })).json()).dataPrice, "0.05");
  assert.equal((await call("PUT", "/api/settings", { toString: "x" })).status, 400);

  assert.equal((await call("POST", "/api/rules", { domain: "Ads.Example.com", action: "block" })).status, 200);
  assert.equal((await call("POST", "/api/rules", { domain: "<script>", action: "block" })).status, 400);
  assert.equal((await (await call("GET", "/api/rules")).json())[0].domain, "ads.example.com");

  await call("POST", "/api/grants", { client: "192.168.1.20", hours: 1 });
  await call("POST", "/api/grants", { client: "192.168.1.20", hours: 1 });
  await call("DELETE", "/api/grants/2");
  assert.deepEqual((await (await call("GET", "/api/grants")).json()).map((g: { status: string }) => g.status), ["revoked", "revoked"]);
  const blocking = async (body?: unknown) => (await (await call(body ? "POST" : "GET", "/api/blocking", body)).json()).enabled;
  assert.equal(await blocking(), true);
  assert.equal(await blocking({ enabled: false }), false);
  assert.equal((await (await call("GET", "/api/status")).json()).blocking, false);
  assert.equal(await blocking({ enabled: true }), true);
  assert.equal(await blocking({ enabled: false, minutes: 5 }), false);
  const pause = db.prepare("SELECT expires_at - created_at AS ms FROM grants WHERE status = 'active'").all() as { ms: number }[];
  assert.equal(pause.length, 1);
  assert.ok(Math.abs(pause[0]!.ms - 300_000) < 1000);
  db.prepare("UPDATE grants SET source = 'paid' WHERE status = 'active'").run();
  assert.equal(await blocking({ enabled: true }), false, "a paid pass is not cancelled");
  assert.equal((await call("POST", "/api/blocking", { enabled: "no" })).status, 400);

  assert.equal((await call("POST", "/api/grants", { client: "everyone", hours: 1 })).status, 400);
  assert.equal((await (await call("DELETE", "/api/events")).json()).deleted, 3);
  assert.match((await app.request("/")).headers.get("content-security-policy")!, /default-src 'self'/);
  const png = await app.request("/icon-180.png");
  assert.equal(png.headers.get("content-type"), "image/png");
  assert.equal(Buffer.from(await png.arrayBuffer()).toString("latin1", 1, 4), "PNG");
});

test("admin password: starts as AlgoHole, can be changed and reset", async () => {
  const db = sampleDb();
  const start = () => createAdminApp({ db, password: new AdminPassword(db, "AlgoHole"), caFile: "/nonexistent" });
  let app = start();
  const status = async (password: string, host = "192.168.1.10:8403") =>
    (await app.request(`http://${host}/api/status`, { headers: { authorization: `Bearer ${password}` } })).status;
  const post = (path: string, body: unknown, cookie = "") =>
    app.request(`http://192.168.1.10:8403/api/${path}`, { method: "POST", headers: { cookie }, body: JSON.stringify(body) });
  const session = (res: Response) => res.headers.get("set-cookie")!.split(";")[0]!;
  const isDefault = async (cookie: string) => (await (await app.request("/api/password", { headers: { cookie } })).json()).isDefault;

  assert.equal(await status("AlgoHole"), 200);
  assert.equal(await status("AlgoHole", "algohole.lan"), 200);
  assert.equal(await status("AlgoHole", "evil.example.com"), 403, "a hostile site cannot use the public password");
  assert.equal((await post("password", { current: "AlgoHole", next: "new password 1" })).status, 401, "needs signing in");
  const mine = session(await post("login", { token: "AlgoHole" }));
  const other = session(await post("login", { token: "AlgoHole" }));
  assert.equal(await isDefault(mine), true);

  for (const next of ["short", "algohole", " leading space", "pässword123", 12345678]) {
    assert.equal((await post("password", { current: "AlgoHole", next }, mine)).status, 400, String(next));
  }
  assert.equal((await post("password", { current: "wrong", next: "new password 1" }, mine)).status, 403);
  const changed = await post("password", { current: "AlgoHole", next: "new password 1" }, mine);
  assert.equal(changed.status, 200);
  assert.equal(await isDefault(session(changed)), false);
  for (const old of [mine, other]) assert.equal((await app.request("/api/status", { headers: { cookie: old } })).status, 401);
  assert.equal(await status("AlgoHole"), 401);
  assert.equal(await status("new password 1", "algohole.example.com"), 200, "any name works once the password is private");
  assert.ok(!JSON.stringify(db.prepare("SELECT * FROM meta").all()).includes("new password 1"), "only a hash is stored");

  app = start();
  assert.equal(await status("new password 1"), 200, "survives a restart");
  for (let i = 0; i < 10; i++) assert.equal(await status(`guess ${i}`), 401);
  assert.equal(await status("guess"), 429, "guessing through the API is limited too");

  AdminPassword.reset(db);
  app = start();
  assert.equal(await status("AlgoHole"), 200);
});

test("payment addresses need the password again, and a private one", async () => {
  const db = sampleDb();
  const own = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
  const start = (initial: string) => {
    const app = createAdminApp({ db, password: new AdminPassword(db, initial), caFile: "/nonexistent" });
    return async (body: unknown) => {
      const res = await app.request("/api/wallets", { method: "PUT", headers: { authorization: `Bearer ${initial}` }, body: JSON.stringify(body) });
      return [res.status, await res.json()];
    };
  };
  assert.equal((await start("AlgoHole")({ evmPayTo: own, password: "AlgoHole" }))[0], 400);
  const put = start(token);
  assert.equal((await put({ evmPayTo: own }))[0], 403, "being signed in is not enough");
  assert.equal((await put({ evmPayTo: "0x123", password: token }))[0], 400);
  assert.equal((await put({ developerFeeTo: own, password: token }))[0], 400, "the split is only in .env");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM settings").get()!.n, 0);
  const [status, wallets] = await put({ evmPayTo: own, password: token });
  assert.deepEqual([status, wallets.evmPayTo, wallets.payTo.source], [200, { value: own, source: "page" }, "default"]);
});

test("a database from before site passes is upgraded, and protective lists are not for sale", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "algohole-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const file = join(dir, "old.db");
  const old = openDb(file);
  old.exec("ALTER TABLE grants DROP COLUMN domain; ALTER TABLE lists DROP COLUMN for_sale; DROP TABLE name_checks;");
  old.exec("INSERT INTO grants (client, created_at, hours, source, status) VALUES ('192.168.1.20', 1, 0, 'paid', 'active')");
  old.close();
  const db = openDb(file);
  assert.deepEqual({ ...db.prepare("SELECT client, domain, status FROM grants").get() }, { client: "192.168.1.20", domain: null, status: "active" });
  const sale = (part: string) => db.prepare("SELECT for_sale AS s FROM lists WHERE url LIKE ?").get(`%${part}%`)!.s;
  for (const part of ["tif.txt", "fake.txt", "porn-nl", "malware-nl", "phishing-nl", "KADhosts"]) assert.equal(sale(part), 0, part);
  for (const part of ["StevenBlack", "AdGuardSDNSFilter", "adservers", "ads-nl", "popupads"]) assert.equal(sale(part), 1, part);
  db.exec("UPDATE lists SET for_sale = 1 WHERE url LIKE '%fake.txt'");
  db.close();
  assert.equal(openDb(file).prepare("SELECT for_sale AS s FROM lists WHERE url LIKE '%fake.txt'").get()!.s, 1, "the operator's choice stays");
});
