import assert from "node:assert/strict";
import { Resolver } from "node:dns/promises";
import { createSocket } from "node:dgram";
import { type TestContext, test } from "node:test";
import { Blocklist, inSuffixes, parseList } from "../src/dns/blocklist.ts";
import { LocalNames } from "../src/dns/local.ts";
import { NameBag, NameSet } from "../src/dns/nameset.ts";
import { type DnsDeps, answer, startDns } from "../src/dns/server.ts";
import { Upstream, fitUdp } from "../src/dns/upstream.ts";
import { addressData, localReply, parseQuery } from "../src/dns/wire.ts";

const LIST = `
# hosts format
0.0.0.0 0.0.0.0
127.0.0.1 localhost
0.0.0.0 ads.example.com other.example.com # two names
plain.example.net
! adblock format
||tracker.example^
||adimg*.example.org^
@@||good.tracker.example^|
||example.com/banner^
||scripts.example^$script
<html>not a domain</html>`;

const name = (n: string) => Buffer.concat([...n.split(".").map((l) => Buffer.concat([Buffer.from([l.length]), Buffer.from(l)])), Buffer.from([0])]);
function query(n: string, type = 1, id = 7): Buffer {
  return Buffer.concat([Buffer.from([id >> 8, id & 255, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0]), name(n), Buffer.from([0, type, 0, 1])]);
}

/** A stand-in for a real DNS server. "shop.example" is an alias for a tracker. */
async function fakeUpstream(t: TestContext, delayFirst = false): Promise<{ port: number; asked: string[] }> {
  const asked: string[] = [];
  const socket = createSocket("udp4");
  socket.on("message", (message, from) => {
    const q = parseQuery(message);
    asked.push(q.name);
    if (delayFirst) return;
    let reply = localReply(q, 0, [addressData("9.9.9.9")], 300);
    if (q.name === "shop.example") {
      const target = name("x.tracker.example");
      reply = Buffer.concat([message.subarray(0, 12), q.question, Buffer.from([0xc0, 12, 0, 5, 0, 1, 0, 0, 1, 44, 0, target.length]), target]);
      reply[2] = 0x81; reply[7] = 1;
    }
    socket.send(reply, from.port, from.address);
  });
  await new Promise<void>((r) => socket.bind(0, "127.0.0.1", r));
  t.after(() => socket.close());
  return { port: socket.address().port, asked };
}

async function setup(t: TestContext) {
  const upstream = await fakeUpstream(t);
  const blocklist = new Blocklist();
  await blocklist.setLists([await parseList([LIST])]);
  const blocked: string[] = [];
  const state = { pass: false, sites: [] as string[] };
  const local = new LocalNames();
  local.set([{ name: "laptop.site.example", ip: "192.168.1.250" }, { name: "nas", ip: "192.168.1.5" }, { name: "nas", ip: "fd00::5" }]);
  const deps: DnsDeps = {
    blocklist, local, upstream: new Upstream([`127.0.0.1#${upstream.port}`]), sink: () => "10.0.0.5",
    adsAllowed: () => state.pass, sitePass: (n) => inSuffixes(new Set(state.sites), n), onQuery: () => {}, onBlocked: (e) => blocked.push(e.domain),
  };
  return { deps, blocklist, blocked, upstream, state };
}

test("reads hosts files, plain lists and adblock lists", async () => {
  const b = new Blocklist();
  await b.setLists([await parseList([LIST.slice(0, 100), LIST.slice(100)])]);
  const blocked = (n: string) => b.check(n).blocked;
  for (const n of ["ads.example.com", "other.example.com", "plain.example.net", "tracker.example", "a.b.tracker.example", "adimg12.example.org"]) assert.equal(blocked(n), true, n);
  for (const n of ["example.com", "sub.ads.example.com", "good.tracker.example", "nottracker.example", "scripts.example", "localhost", "0.0.0.0", "example.org"]) assert.equal(blocked(n), false, n);
});

test("the operator's rules beat the lists, and allow beats block", async () => {
  const b = new Blocklist();
  await b.setLists([await parseList([LIST.slice(0, 100), LIST.slice(100)])]);
  b.setRules([{ domain: "tracker.example", action: "allow" }, { domain: "site.example", action: "block" }, { domain: "ok.site.example", action: "allow" }]);
  assert.equal(b.check("x.tracker.example").blocked, false);
  assert.equal(b.check("www.site.example").blocked, true);
  assert.equal(b.check("ok.site.example").blocked, false);
});

test("over the network: blocks, forwards, unmasks aliases, honours passes", async (t) => {
  const { deps, blocked, upstream, state } = await setup(t);
  const server = await startDns("127.0.0.1", 0, deps);
  t.after(server.close);
  const r = new Resolver({ timeout: 2000, tries: 1 });
  r.setServers([`127.0.0.1:${server.port}`]);

  assert.deepEqual(await r.resolve4("ads.example.com"), ["10.0.0.5"]);
  assert.deepEqual(await r.resolve4("ADS.Example.com"), ["10.0.0.5"], "capitals make no difference");
  await assert.rejects(r.resolve6("ads.example.com"), { code: "ENODATA" });
  assert.deepEqual(upstream.asked, [], "blocked names never leave the network");
  assert.deepEqual(await r.resolve4("news.example"), ["9.9.9.9"]);
  assert.deepEqual(await r.resolve4("News.Example"), ["9.9.9.9"]);
  assert.deepEqual(upstream.asked, ["news.example"], "the second answer came from the cache");
  assert.deepEqual(await r.resolve4("shop.example"), ["10.0.0.5"], "an alias of a tracker is blocked");
  await assert.rejects(r.resolve4("use-application-dns.net"), { code: "ENOTFOUND" });

  state.pass = true;
  assert.deepEqual(await r.resolve4("ads.example.com", { ttl: true }), [{ address: "9.9.9.9", ttl: 60 }], "real answer, kept only briefly");
  state.pass = false;
  assert.deepEqual(await r.resolve4("ads.example.com"), ["10.0.0.5"]);
  assert.ok(blocked.includes("shop.example"));
});

test("a site pass unblocks one domain for everybody, but never what protective lists or the operator block", async (t) => {
  const { deps, blocklist, state } = await setup(t);
  await blocklist.setLists([await parseList([LIST])], [await parseList(["bad.tracker.example\nplain.example.net"])]);
  blocklist.setRules([{ domain: "other.example.com", action: "block" }]);
  const server = await startDns("127.0.0.1", 0, deps);
  t.after(server.close);
  const r = new Resolver({ timeout: 2000, tries: 1 });
  r.setServers([`127.0.0.1:${server.port}`]);
  const BLOCKED = ["10.0.0.5"];

  assert.deepEqual(await r.resolve4("a.tracker.example"), BLOCKED);
  state.sites = ["tracker.example", "plain.example.net", "other.example.com"];
  assert.deepEqual(await r.resolve4("a.tracker.example", { ttl: true }), [{ address: "9.9.9.9", ttl: 60 }]);
  assert.deepEqual(await r.resolve4("ads.example.com"), BLOCKED, "other ads stay blocked");
  assert.deepEqual(await r.resolve4("bad.tracker.example"), BLOCKED, "a dangerous subdomain");
  assert.deepEqual(await r.resolve4("plain.example.net"), BLOCKED, "on an ordinary and a protective list");
  assert.deepEqual(await r.resolve4("other.example.com"), BLOCKED, "the operator's own rule");
  assert.notDeepEqual(await r.resolve4("shop.example").catch((e) => e.code), BLOCKED, "an alias of the paid domain");
  state.sites = [];
  assert.deepEqual(await r.resolve4("a.tracker.example"), BLOCKED);
});

test("ignores the internet, survives rubbish", async (t) => {
  const { deps } = await setup(t);
  assert.equal(await answer(query("ads.example.com"), "8.8.8.8", deps), null);
  assert.equal((await answer(Buffer.from("000701000001000000000000ff", "hex"), "10.0.0.9", deps))![3]! & 15, 1);
  for (let i = 0; i < 3000; i++) {
    const junk = query("ads.example.com");
    for (let j = 0; j < 4; j++) junk[Math.floor(Math.random() * junk.length)] = Math.floor(Math.random() * 256);
    junk[2]! &= 0x7f;
    // Names that random bytes turn into something else would be looked up: only blocked ones matter here
    const parsed = (() => { try { return parseQuery(junk); } catch { return null; } })();
    if (!parsed || deps.blocklist.check(parsed.name).blocked) await answer(junk, "10.0.0.9", deps);
  }
});

test("moves on to the next server when one is silent", async (t) => {
  const dead = await fakeUpstream(t, true);
  const alive = await fakeUpstream(t);
  const upstream = new Upstream([`127.0.0.1#${dead.port}`, `127.0.0.1#${alive.port}`]);
  const q = parseQuery(query("news.example"));
  assert.equal((await upstream.resolve(q)).readUInt16BE(6), 1);
  const before = Date.now();
  await upstream.resolve(parseQuery(query("more.example")));
  assert.ok(Date.now() - before < 500, "and remembers which one worked");
});

test("replies too big for UDP ask the client to use TCP", () => {
  const q = parseQuery(query("news.example"));
  const small = fitUdp(Buffer.alloc(600), q);
  assert.ok(small.length <= 512 && small[2]! & 2);
});

test("answers local names itself and keeps private questions off the internet", async (t) => {
  const { deps, upstream } = await setup(t);
  const server = await startDns("127.0.0.1", 0, deps);
  t.after(server.close);
  const r = new Resolver({ timeout: 2000, tries: 1 });
  r.setServers([`127.0.0.1:${server.port}`]);
  assert.deepEqual(await r.resolve4("laptop.site.example"), ["192.168.1.250"]);
  assert.deepEqual(await r.resolve4("nas"), ["192.168.1.5"]);
  assert.deepEqual(await r.resolve6("nas"), ["fd00::5"]);
  await assert.rejects(r.resolve6("laptop.site.example"), { code: "ENODATA" });
  assert.deepEqual(await r.reverse("192.168.1.250"), ["laptop.site.example"]);
  assert.deepEqual(await r.reverse("fd00::5"), ["nas"]);
  await assert.rejects(r.reverse("192.168.1.77"), { code: "ENOTFOUND" });
  await assert.rejects(r.resolve4("printer.lan"), { code: "ENOTFOUND" });
  await assert.rejects(r.resolve4("printer"), { code: "ENOTFOUND" });
  assert.deepEqual(upstream.asked, []);
  assert.deepEqual(await r.resolve4("other.site.example"), ["9.9.9.9"], "only the listed name is local");
});

test("the compact name set finds everything that was added, and nothing else", async () => {
  const [a, b] = [new NameBag(), new NameBag()];
  for (let i = 0; i < 200_000; i++) (i % 2 ? a : b).push(`host${i}.example.com`);
  b.push("host1.example.com");
  const set = await NameSet.from([a, b]);
  assert.equal(set.size, 200_000);
  for (let i = 0; i < 200_000; i++) if (!set.has(`host${i}.example.com`)) assert.fail(`lost ${i}`);
  for (let i = 0; i < 200_000; i++) if (set.has(`other${i}.example.com`)) assert.fail(`invented ${i}`);
  assert.equal((await NameSet.from([])).has("x.example"), false);
});

test("regular expression rules", () => {
  const b = new Blocklist();
  b.setRules([{ domain: "/^ads?[0-9]+\\./", action: "block" }, { domain: "/\\.ok\\.example$/", action: "allow" }, { domain: "/(/", action: "block" }]);
  assert.equal(b.check("ad12.site.example").blocked, true);
  assert.equal(b.check("ad12.ok.example").blocked, false);
  assert.equal(b.check("adam.site.example").blocked, false);
});
