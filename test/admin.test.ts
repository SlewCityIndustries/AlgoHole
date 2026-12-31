import assert from "node:assert/strict";
import { test } from "node:test";
import { createAdminApp } from "../src/admin/app.ts";
import { AdminPassword } from "../src/admin/password.ts";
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
  assert.equal((await call("POST", "/api/grants", { client: "everyone", hours: 1 })).status, 400);
  assert.equal((await (await call("DELETE", "/api/events")).json()).deleted, 3);
  assert.match((await app.request("/")).headers.get("content-security-policy")!, /default-src 'self'/);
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
