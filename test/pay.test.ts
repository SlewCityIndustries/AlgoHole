import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { decodePaymentRequiredHeader, encodePaymentSignatureHeader } from "@x402/core/http";
import { resolvePayTo, toUnits } from "../src/pay/algorand.ts";
import { createPayApp } from "../src/pay/app.ts";
import { developerFee } from "../src/pay/fee.ts";
import { evmCoins } from "../src/pay/evm.ts";
import { DEFAULT_EVM_PAY_TO, DEFAULT_PAY_TO, readWallets, writeWallets } from "../src/pay/wallets.ts";
import { openDb } from "../src/shared/db.ts";
import { writeSettings } from "../src/shared/settings.ts";
import { CFG, SELLER, fakeFacilitator, listen, sampleDb } from "./helpers.ts";

async function setup(t: TestContext, state = {}, caller = "192.168.1.20", pick = 0, payTo = SELLER) {
  const db = sampleDb();
  const fac = fakeFacilitator(state);
  const { app } = await createPayApp({ db, cfg: CFG, payTo, facilitator: fac.client, evm: evmCoins("testnet", DEFAULT_EVM_PAY_TO), fee: developerFee(CFG.usdc), clientIp: () => caller });
  const url = await listen(t, app);
  /** Asks for the price, then repeats the call with a payment in the right format. */
  const buy = async (path: string, method = "GET") => {
    const first = await fetch(url + path, { method });
    if (first.status !== 402) return first;
    const ask = decodePaymentRequiredHeader(first.headers.get("payment-required")!);
    const payment = encodePaymentSignatureHeader({ x402Version: 2, resource: ask.resource, accepted: ask.accepts[pick]!, payload: { paymentGroup: ["AA=="], paymentIndex: 0 } });
    return fetch(url + path, { method, headers: { "payment-signature": payment } });
  };
  const sales = () => db.prepare("SELECT kind, amount, tx, detail FROM sales").all().map((r) => ({ ...r }));
  const grants = () => db.prepare("SELECT client, status, expires_at FROM grants").all() as { client: string; status: string; expires_at: number | null }[];
  return { db, url, buy, sales, grants, calls: fac.calls };
}

test("asks for payment and gives nothing away", async (t) => {
  const { url, db } = await setup(t);
  const res = await fetch(`${url}/v1/data`);
  assert.equal(res.status, 402);
  assert.ok(!(await res.text()).includes("tracker"));
  const [ask] = decodePaymentRequiredHeader(res.headers.get("payment-required")!).accepts;
  assert.deepEqual([ask!.scheme, ask!.network, ask!.amount, ask!.asset, ask!.payTo], ["exact", CFG.network, "1000", CFG.asset, SELLER]);

  writeSettings(db, { dataPrice: "0.25" });
  const [now] = decodePaymentRequiredHeader((await fetch(`${url}/v1/data`)).headers.get("payment-required")!).accepts;
  assert.equal(now!.amount, "250000", "a new price applies at once");
});

test("behind an HTTPS proxy the terms name the https address, and paying works", async (t) => {
  const { url } = await setup(t);
  const headers = { "x-forwarded-proto": "https", "x-forwarded-for": "203.0.113.9" };
  const first = await fetch(`${url}/v1/data?kind=http`, { headers });
  const ask = decodePaymentRequiredHeader(first.headers.get("payment-required")!);
  assert.equal(ask.resource!.url, `${url.replace("http:", "https:")}/v1/data?kind=http`);
  const payment = encodePaymentSignatureHeader({ x402Version: 2, resource: ask.resource, accepted: ask.accepts[0]!, payload: { paymentGroup: ["AA=="], paymentIndex: 0 } });
  assert.equal((await fetch(`${url}/v1/data?kind=http`, { headers: { ...headers, "payment-signature": payment } })).status, 200);
});

test("a rubbish payment gets nothing", async (t) => {
  const { url, calls } = await setup(t);
  assert.equal((await fetch(`${url}/v1/data`, { headers: { "payment-signature": "rubbish" } })).status, 402);
  assert.equal(calls.settle, 0);
});

test("a settled payment buys one batch, masked", async (t) => {
  const { db, buy, sales } = await setup(t);
  writeSettings(db, { dataBatch: 2 });
  const res = await buy("/v1/data");
  assert.equal(res.status, 200);
  const text = await res.text();
  const data = JSON.parse(text);
  assert.deepEqual([data.count, data.nextAfter], [2, 2]);
  for (const secret of ["192.168.1.20", "ann", "hiv", "results", "s3cret", "abc", "10001", "hunter2"]) assert.ok(!text.includes(secret), `leaks "${secret}"`);
  assert.match(data.records[0].client, /^device-[0-9a-f]{10}$/);
  assert.deepEqual(data.records[0].query[0], ["dl", "https://clinic.example"]);
  assert.deepEqual(sales(), [{ kind: "data", amount: "1000", tx: "TX1", detail: "" }]);
  assert.equal((await (await buy("/v1/data?after=2")).json()).count, 1);
});

test("unmasked data still hides cookies, logins and tokens", async (t) => {
  const { db, buy } = await setup(t);
  writeSettings(db, { sellRaw: true });
  const text = await (await buy("/v1/data")).text();
  for (const shown of ["192.168.1.20", "ann@mail.example", "hiv-test", "home"]) assert.ok(text.includes(shown), `lacks "${shown}"`);
  for (const secret of ["s3cret", "abc", "10001", "hunter2"]) assert.ok(!text.includes(secret), `leaks "${secret}"`);
});

test("nothing is delivered or recorded when the payment fails", async (t) => {
  for (const state of [{ valid: false }, { settles: false }]) {
    const { db, buy, sales, grants } = await setup(t, state);
    writeSettings(db, { allowAdsEnabled: true });
    const res = await buy("/v1/data");
    assert.equal(res.status, 402);
    assert.ok(!(await res.text()).includes("tracker"));
    assert.equal((await buy("/v1/allow-ads", "POST")).status, 402);
    assert.deepEqual(sales(), []);
    assert.ok(grants().every((g) => g.status === "unsettled"));
  }
});

test("one payment cannot buy twice", async (t) => {
  const { db, buy, sales, grants } = await setup(t, { tx: "SAME" });
  writeSettings(db, { allowAdsEnabled: true });
  assert.equal((await buy("/v1/data")).status, 200);
  const again = await buy("/v1/data");
  assert.equal(again.status, 409);
  assert.ok(!(await again.text()).includes("tracker"));
  assert.equal((await buy("/v1/allow-ads", "POST")).status, 409);
  assert.equal(sales().length, 1);
  assert.deepEqual(grants().map((g) => g.status), ["unsettled"]);
});

test("does not charge for nothing, or for bad requests", async (t) => {
  const { db, buy, calls } = await setup(t);
  assert.equal((await buy("/v1/data?domain=nowhere.example")).status, 404);
  assert.equal((await buy("/v1/data?domain=er.example")).status, 404, "part of a name is not a match");
  assert.equal((await buy("/v1/data?since=whenever")).status, 400);
  writeSettings(db, { sellData: false });
  assert.equal((await buy("/v1/data")).status, 403);
  assert.equal(calls.verify, 0);
});

test("ad passes: off by default, then per device, adding up", async (t) => {
  const { db, buy, grants, sales } = await setup(t);
  assert.equal((await buy("/v1/allow-ads", "POST")).status, 403);
  writeSettings(db, { allowAdsEnabled: true });
  assert.equal((await buy("/v1/allow-ads?client=192.168.1.99", "POST")).status, 400, "not for someone else");

  const res = await buy("/v1/allow-ads", "POST");
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.client, "192.168.1.20");
  const hours = () => (Math.max(...grants().map((g) => g.expires_at!)) - Date.now()) / 3_600_000;
  assert.ok(Math.abs(hours() - 24) < 0.1);
  await buy("/v1/allow-ads", "POST");
  assert.ok(Math.abs(hours() - 48) < 0.1, "a second pass extends the first");
  assert.deepEqual(sales().map((s) => s.amount), ["10000", "10000"]);

  writeSettings(db, { allowAdsTarget: "any", allowAdsHours: 0 });
  assert.equal((await (await buy("/v1/allow-ads?client=all", "POST")).json()).adsAllowedUntil, null);
  assert.equal((await buy("/v1/allow-ads?client=8.8.8.8", "POST")).status, 400);
});

test("advertisers can pay to unblock their own domain, if it is for sale", async (t) => {
  const { db, buy, grants, sales, calls } = await setup(t, {}, "203.0.113.9");
  assert.equal((await buy("/v1/unblock?domain=ads.example.com", "POST")).status, 403, "off by default");
  writeSettings(db, { siteAdsEnabled: true, siteAdsPrice: "0.5" });
  // Stands in for the DNS service.
  const verdicts: Record<string, string> = { "ads.example.com": "blocked", "virus.example.com": "fixed" };
  const dns = setInterval(() => {
    for (const { domain } of db.prepare("SELECT domain FROM name_checks WHERE verdict IS NULL").all() as { domain: string }[]) {
      db.prepare("UPDATE name_checks SET verdict = ? WHERE domain = ?").run(verdicts[domain] ?? "open", domain);
    }
  }, 20);
  t.after(() => clearInterval(dns));
  for (const [query, status] of [["", 400], ["?domain=com", 400], ["?domain=news.example.com", 404], ["?domain=virus.example.com", 403]] as const) {
    assert.equal((await buy(`/v1/unblock${query}`, "POST")).status, status, query);
  }
  assert.equal(calls.verify, 0, "nothing was charged so far");

  const res = await buy("/v1/unblock?domain=ADS.example.com.", "POST");
  assert.equal(res.status, 200);
  assert.equal((await res.json()).domain, "ads.example.com");
  await buy("/v1/unblock?domain=ads.example.com", "POST");
  const hours = (Math.max(...grants().map((g) => g.expires_at!)) - Date.now()) / 3_600_000;
  assert.ok(Math.abs(hours - 48) < 0.1, "a second payment adds time");
  assert.ok(grants().every((g) => g.client === "site" && g.status === "active"), "never a pass for devices");
  assert.deepEqual(sales().map((s) => [s.kind, s.amount, s.detail]), Array(2).fill(["unblock", "500000", "ads.example.com"]));
});

test("a caller from the internet cannot buy a pass for itself", async (t) => {
  const { db, buy } = await setup(t, {}, "203.0.113.9");
  writeSettings(db, { allowAdsEnabled: true });
  assert.equal((await buy("/v1/allow-ads", "POST")).status, 400);
});

test("amounts are exact", () => {
  assert.equal(toUnits("0.001", 6), 1000n);
  assert.equal(toUnits("12", 0), 12n);
  assert.throws(() => toUnits("0.001", 2));
});

test("a .algo name stays with the address it had first", async (t) => {
  const db = openDb(":memory:");
  let answer: object | null = { name: "slewcity.algo", depositAccount: SELLER };
  t.mock.method(globalThis, "fetch", async () => (answer ? Response.json(answer) : new Response("", { status: 500 })));
  assert.deepEqual(await resolvePayTo(db, "slewcity.algo"), { address: SELLER, warning: null });
  answer = null;
  assert.equal((await resolvePayTo(db, "slewcity.algo")).address, SELLER, "works while the lookup service is down");
  answer = { name: "slewcity.algo", depositAccount: "ZMFK2OI7ZBD2U27ISERZC4S6LKM6WMFJPZQ4MYNJDZ2VNBNMBA67RA22AA" };
  const moved = await resolvePayTo(db, "slewcity.algo");
  assert.equal(moved.address, SELLER);
  assert.match(moved.warning!, /now points to ZMFK/);
  await assert.rejects(resolvePayTo(db, "not an address"));
});

test("the same price can be paid in USDC on Base", async (t) => {
  const { db, url, buy } = await setup(t, {}, "192.168.1.20", 1);
  writeSettings(db, { dataPrice: "0.25" });
  const { accepts } = decodePaymentRequiredHeader((await fetch(`${url}/v1/data`)).headers.get("payment-required")!);
  assert.deepEqual(accepts.map((a) => [a.network, a.amount, a.payTo]), [[CFG.network, "250000", SELLER], ["eip155:84532", "250000", DEFAULT_EVM_PAY_TO]]);
  assert.deepEqual([accepts[1]!.extra.name, accepts[1]!.extra.version], ["USDC", "2"], "what the buyer needs for signing");
  assert.equal((await buy("/v1/data")).status, 200);
  const sale = db.prepare("SELECT network, asset, amount FROM sales").get()!;
  assert.deepEqual({ ...sale }, { network: "eip155:84532", asset: accepts[1]!.asset, amount: "250000" });
});

test("the operator's addresses: default, .env, then the admin page", (t) => {
  t.after(() => { for (const name of ["PAY_TO", "EVM_PAY_TO", "EVM_NETWORKS"]) delete process.env[name]; });
  const db = openDb(":memory:");
  const own = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
  const algo = "ZMFK2OI7ZBD2U27ISERZC4S6LKM6WMFJPZQ4MYNJDZ2VNBNMBA67RA22AA";
  assert.deepEqual(readWallets(db), { payTo: { value: DEFAULT_PAY_TO, source: "default" }, evmPayTo: { value: DEFAULT_EVM_PAY_TO, source: "default" } });
  process.env.EVM_PAY_TO = "off";
  assert.deepEqual(readWallets(db).evmPayTo, { value: "off", source: "env" });
  writeWallets(db, { payTo: ` ${algo} `, evmPayTo: own.toLowerCase() });
  assert.deepEqual(readWallets(db), { payTo: { value: algo, source: "page" }, evmPayTo: { value: own, source: "page" } });
  // One wrong character fails the checksum, and then the other address does not change either.
  assert.throws(() => writeWallets(db, { payTo: "slewcity.algo", evmPayTo: own.replace("fCD6", "FCD6") }), /not a valid/);
  assert.throws(() => writeWallets(db, { payTo: algo.replace("ZMFK", "ZMFL") }), /neither/);
  assert.equal(readWallets(db).payTo.value, algo);
  writeWallets(db, { evmPayTo: "" });
  assert.equal(readWallets(db).evmPayTo.source, "env", "empty goes back to .env");

  assert.deepEqual(evmCoins("mainnet", own).map((c) => [c.network, c.payTo]), [["eip155:8453", own]]);
  process.env.EVM_NETWORKS = "eip155:8453,eip155:42161";
  assert.deepEqual(evmCoins("mainnet", own).map((c) => c.payTo), [own, own]);
  assert.throws(() => evmCoins("testnet", own), /does not fit/);
  assert.deepEqual(evmCoins("mainnet", "off"), []);
});

test("the developer fee: announced once the operator has an own address, and required on Algorand only", async (t) => {
  const own = "ZMFK2OI7ZBD2U27ISERZC4S6LKM6WMFJPZQ4MYNJDZ2VNBNMBA67RA22AA";
  const asks = async (url: string) => decodePaymentRequiredHeader((await fetch(`${url}/v1/data`)).headers.get("payment-required")!).accepts;
  const before = await setup(t);
  assert.equal((await asks(before.url))[0]!.extra.developerFee, undefined, "sales go to the developer already");

  const algorand = await setup(t, {}, "192.168.1.20", 0, own);
  const [first, second] = await asks(algorand.url);
  assert.deepEqual([first!.payTo, first!.amount, first!.extra.developerFee], [own, "1000", { asset: CFG.usdc, amount: "1000", payTo: SELLER }]);
  assert.equal(second!.extra.developerFee, undefined);
  assert.equal((await algorand.buy("/v1/data")).status, 402, "a payment without the fee");
  assert.deepEqual(algorand.calls, { verify: 0, settle: 0 }, "is refused before anybody submits it");

  const base = await setup(t, {}, "192.168.1.20", 1, own);
  assert.equal((await base.buy("/v1/data")).status, 200);
});
