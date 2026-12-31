import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { get, request } from "node:https";
import type { AddressInfo, Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { CertificateAuthority } from "../src/collector/ca.ts";
import { type CollectorDeps, createCollector } from "../src/collector/server.ts";

async function start(t: TestContext, ca: CertificateAuthority | null) {
  const events: Parameters<CollectorDeps["record"]>[0][] = [];
  const servers = createCollector({ ca, record: (e) => events.push(e), isBlocked: (d) => d.endsWith("tracker.example") });
  const port = (s: Server) => new Promise<number>((resolve) => s.listen(0, "127.0.0.1", () => resolve((s.address() as AddressInfo).port)));
  t.after(() => { servers.http.close(); servers.http.closeAllConnections(); servers.https.close(); });
  return { events, http: await port(servers.http), https: await port(servers.https) };
}

async function openCa(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "algohole-ca-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const first = await CertificateAuthority.open(dir);
  const again = await CertificateAuthority.open(dir);
  assert.equal(first.certificatePem, again.certificatePem, "the CA is kept");
  return again;
}

const httpsGet = (port: number, host: string, options: object, body?: string) => new Promise<number>((resolve, reject) => {
  const opts = { host: "127.0.0.1", port, servername: host, agent: false, headers: { host, cookie: "uid=42" }, ...options };
  const req = body ? request({ ...opts, method: "POST", path: "/collect?a=1" }, done) : get({ ...opts, path: "/collect?a=1" }, done);
  function done(res: { statusCode?: number; resume: () => void }) { res.resume(); resolve(res.statusCode!); }
  req.on("error", reject);
  if (body) req.end(body);
});

test("records a plain request and answers harmlessly", async (t) => {
  const { events, http } = await start(t, null);
  const { request: plain } = await import("node:http");
  const status = await new Promise((resolve, reject) => {
    const req = plain({ host: "127.0.0.1", port: http, method: "POST", path: "/p?uid=1&uid=2&u=https%3A%2F%2Fa.example%2Fx", agent: false,
      headers: { host: "px.tracker.example", cookie: "a=1; b=x=y", "user-agent": "TV" } }, (res) => { res.resume(); resolve(res.statusCode); });
    req.on("error", reject);
    req.end("é".repeat(4000));
  });
  assert.equal(status, 204);
  const e = events[0]!;
  assert.deepEqual([e.kind, e.client, e.domain, e.method, e.path, e.body_bytes], ["http", "127.0.0.1", "px.tracker.example", "POST", "/p", 8000]);
  assert.deepEqual(JSON.parse(e.query!), [["uid", "1"], ["uid", "2"], ["u", "https://a.example/x"]]);
  assert.deepEqual(JSON.parse(e.cookies!), [["a", "1"], ["b", "x=y"]]);
  assert.ok(!e.headers!.includes("cookie"));
  assert.ok(e.body!.startsWith("éé") && e.body!.length < 2100);
});

test("ignores names that are not blocked", async (t) => {
  const { events, http } = await start(t, null);
  assert.equal((await fetch(`http://127.0.0.1:${http}/x`)).status, 404);
  assert.equal(events.length, 0);
});

test("without interception: notes the host name and hangs up", async (t) => {
  const { events, https } = await start(t, null);
  await assert.rejects(httpsGet(https, "px.tracker.example", { rejectUnauthorized: false }));
  await assert.rejects(httpsGet(https, "bank.example", { rejectUnauthorized: false }));
  assert.deepEqual(events.map((e) => [e.kind, e.domain, e.client]), [["tls", "px.tracker.example", "127.0.0.1"]]);
});

test("with interception: a device that trusts the CA is read, others only noted, other sites refused", async (t) => {
  const ca = await openCa(t);
  const { events, https } = await start(t, ca);
  assert.equal(await httpsGet(https, "px.tracker.example", { ca: ca.certificatePem }, "hello"), 204);
  assert.deepEqual([events[0]!.kind, events[0]!.path, events[0]!.body, events[0]!.client], ["http", "/collect", "hello", "127.0.0.1"]);

  await assert.rejects(httpsGet(https, "px.tracker.example", {}), "certificate is not trusted");
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(events.slice(1).map((e) => [e.kind, e.domain, e.client]), [["tls", "px.tracker.example", "127.0.0.1"]]);

  await assert.rejects(httpsGet(https, "bank.example", { ca: ca.certificatePem }), "no certificate for sites that are not blocked");
  assert.equal(events.length, 2);
});
