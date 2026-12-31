// npm run test:chain - buys data and an ad pass with real transactions on a private Algorand node.
// Needs ALGORAND_BIN: the folder holding goal and algod, from the node_stable download at
// https://github.com/algorand/go-algorand/releases
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createPrivateKey, createPublicKey, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import { promisify } from "node:util";
import { mnemonicFromSeed } from "@algorandfoundation/algokit-utils/algo25";
import { AlgorandClient } from "@algorandfoundation/algokit-utils/algorand-client";
import { microAlgo } from "@algorandfoundation/algokit-utils/amount";
import { getAlgokitSigner, toClientAvmSigner, toFacilitatorAvmSigner } from "@x402/avm";
import { ExactAvmScheme } from "@x402/avm/exact/facilitator";
import { x402Facilitator } from "@x402/core/facilitator";
import type { FacilitatorClient } from "@x402/core/server";
import { Hono } from "hono";
import { ExactAvmScheme as PlainBuyer } from "@x402/avm/exact/client";
import { decodePaymentRequiredHeader, encodePaymentSignatureHeader } from "@x402/core/http";
import { canReceive } from "../src/pay/algorand.ts";
import { createPayApp } from "../src/pay/app.ts";
import { writeSettings } from "../src/shared/settings.ts";
import { CFG, listen, sampleDb } from "./helpers.ts";

const BIN = process.env.ALGORAND_BIN;
if (!BIN) throw new Error("Set ALGORAND_BIN to the folder containing goal and algod");
const run = promisify(execFile);
const root = mkdtempSync(join(tmpdir(), "algohole-node-"));
const net = join(root, "net");
const cleanups: (() => void)[] = [];
const later = { after: (fn: () => void) => { cleanups.push(fn); } } as never;
let algodUrl = "";
let algorand: AlgorandClient;

before(async () => {
  const template = join(root, "template.json");
  writeFileSync(template, JSON.stringify({
    Genesis: { NetworkName: "algoholetest", DevMode: true, LastPartKeyRound: 5000, Wallets: [{ Name: "rich", Stake: 100, Online: true }] },
    Nodes: [{ Name: "node", IsRelay: false, Wallets: [{ Name: "rich", ParticipationOnly: false }] }],
  }));
  const goal = (...args: string[]) => execFileSync(join(BIN, "goal"), args, { stdio: "ignore" });
  goal("network", "create", "--noimportkeys", "-r", net, "-t", template);
  goal("network", "start", "-r", net);
  cleanups.push(() => { try { goal("network", "delete", "-r", net); } catch { /* already gone */ } });
  const read = (file: string) => readFileSync(join(net, "node", file), "utf8").trim();
  const [node, token] = [`http://${read("algod.net")}`, read("algod.token")];
  // Public nodes need no token but this one does, so a small proxy adds it.
  const proxy = new Hono();
  proxy.all("*", async (c) => {
    const url = new URL(c.req.url);
    const headers = new Headers(c.req.raw.headers);
    headers.set("X-Algo-API-Token", token);
    headers.delete("host");
    headers.delete("content-length");
    const res = await fetch(node + url.pathname + url.search, { method: c.req.method, headers, body: c.req.method === "GET" ? undefined : await c.req.arrayBuffer() });
    return new Response(await res.arrayBuffer(), { status: res.status, headers: { "content-type": res.headers.get("content-type") ?? "" } });
  });
  algodUrl = await listen(later, proxy);
  algorand = AlgorandClient.fromConfig({ algodConfig: { server: algodUrl, token: "" } });
}, { timeout: 60_000 });

after(() => {
  for (const fn of cleanups) fn();
  rmSync(root, { recursive: true, force: true });
});

function keyFromSeed(seed: Buffer): string {
  const der = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]);
  const pub = createPublicKey(createPrivateKey({ key: der, format: "der", type: "pkcs8" })).export({ type: "spki", format: "der" }).subarray(-32);
  return Buffer.concat([seed, pub]).toString("base64");
}

/** The private network's own funded account: a SQLite file with the key in a msgpack field named "SK". */
function richKey(): string {
  const db = new DatabaseSync(join(net, "rich.rootkey"), { readOnly: true });
  const data = Buffer.from(Object.values(db.prepare("SELECT data FROM RootAccount").get()!)[0] as Uint8Array);
  db.close();
  const at = data.indexOf(Buffer.from([0xa2, 0x53, 0x4b, 0xc4, 0x40]));
  assert.ok(at >= 0);
  return data.subarray(at + 5, at + 69).toString("base64");
}

async function funded() {
  const seed = randomBytes(32);
  const key = keyFromSeed(seed);
  const signer = toClientAvmSigner(key);
  const rich = toClientAvmSigner(richKey());
  await algorand.newGroup().addPayment({ sender: rich.address, receiver: signer.address, amount: microAlgo(10_000_000), note: signer.address, signer: getAlgokitSigner(rich)! }).send();
  return { seed, key, address: signer.address as string, signer: getAlgokitSigner(signer)! };
}

test("the example client buys data and an ad pass; price and developer fee arrive together", { timeout: 120_000 }, async () => {
  const [buyer, seller, feePayer, developer] = [await funded(), await funded(), await funded(), await funded()];
  const created = await algorand.newGroup()
    .addAssetCreate({ sender: buyer.address, total: 1_000_000_000n, decimals: 6, assetName: "Test USDC", unitName: "USDC", signer: buyer.signer }).send();
  const asset = created.confirmations[0]!.assetId!;
  const cfg = { ...CFG, asset: String(asset), algodUrl };
  assert.equal(await canReceive(seller.address, cfg), false);
  await algorand.newGroup().addAssetOptIn({ sender: seller.address, assetId: asset, signer: seller.signer }).send();
  await algorand.newGroup().addAssetOptIn({ sender: developer.address, assetId: asset, signer: developer.signer }).send();
  assert.equal(await canReceive(seller.address, cfg), true);

  const core = new x402Facilitator().register(CFG.network, new ExactAvmScheme(toFacilitatorAvmSigner(feePayer.key, { testnetUrl: algodUrl })));
  const facilitator = { getSupported: async () => core.getSupported(), verify: core.verify.bind(core), settle: core.settle.bind(core) } as unknown as FacilitatorClient;
  const db = sampleDb();
  writeSettings(db, { allowAdsEnabled: true });
  const { app } = await createPayApp({ db, cfg, payTo: seller.address, facilitator, fee: { asset: String(asset), amount: "1000", payTo: developer.address }, clientIp: () => "192.168.1.20" });
  const url = await listen(later, app);

  const holding = async (address: string) => {
    const account = await (await fetch(`${algodUrl}/v2/accounts/${address}`)).json();
    return { algo: account.amount, usdc: account.assets.find((a: { "asset-id": number }) => a["asset-id"] === Number(asset))?.amount };
  };
  const start = await holding(buyer.address);
  const buy = (args: string[], extra = {}) => run(process.execPath, ["examples/buy.ts", ...args], {
    env: { ...process.env, X402_NETWORK: "testnet", ALGOHOLE_URL: url, ALGOD_URL: algodUrl, X402_ASSET_ID: String(asset), BUYER_MNEMONIC: mnemonicFromSeed(buyer.seed), ...extra },
  });

  const data = JSON.parse((await buy(["data", "kind=http"])).stdout);
  assert.equal(data.count, 3);
  assert.equal((await holding(seller.address)).usdc, 1000);
  assert.equal((await holding(developer.address)).usdc, 1000);

  const pass = JSON.parse((await buy(["allow-ads"])).stdout);
  assert.equal(pass.client, "192.168.1.20");
  assert.equal((await holding(seller.address)).usdc, 11_000);
  const end = await holding(buyer.address);
  assert.equal((await holding(developer.address)).usdc, 2000);
  assert.equal(start.usdc - end.usdc, 13_000);
  assert.equal(start.algo, end.algo, "the buyer paid no network fee");

  const sales = db.prepare("SELECT kind, amount, tx, payer FROM sales").all() as { kind: string; amount: string; tx: string; payer: string }[];
  assert.deepEqual(sales.map((s) => [s.kind, s.amount, s.payer]), [["data", "1000", buyer.address], ["allow-ads", "10000", buyer.address]]);
  for (const s of sales) {
    const tx = await (await fetch(`${algodUrl}/v2/transactions/pending/${s.tx}?format=json`)).json();
    assert.ok(tx["confirmed-round"] > 0, "the recorded transaction is on chain");
    const block = await (await fetch(`${algodUrl}/v2/blocks/${tx["confirmed-round"]}?format=json`)).json();
    const transfers = block.block.txns.filter((t: { txn: { type: string } }) => t.txn.type === "axfer");
    assert.equal(transfers.length, 2);
    assert.equal(transfers[0].txn.grp, transfers[1].txn.grp, "price and fee are one atomic group");
  }
  assert.equal(db.prepare("SELECT status FROM grants").get()!.status, "active");

  await assert.rejects(buy(["allow-ads"], { MAX_UNITS: "5000" }), "the client refuses to pay over its limit");
  await assert.rejects(buy(["data"], { MAX_FEE_UNITS: "999" }), "also for the fee");

  // A wallet that leaves the fee out gets nothing, and pays nothing.
  const ask = decodePaymentRequiredHeader((await fetch(`${url}/v1/data`)).headers.get("payment-required")!);
  const plain = await new PlainBuyer(toClientAvmSigner(buyer.key), { algodUrl }).createPaymentPayload(2, ask.accepts[0]!);
  const refused = await fetch(`${url}/v1/data`, { headers: { "payment-signature": encodePaymentSignatureHeader({ ...plain, resource: ask.resource, accepted: ask.accepts[0]! }) } });
  assert.equal(refused.status, 402);
  assert.match(JSON.stringify(decodePaymentRequiredHeader(refused.headers.get("payment-required")!)), /developer_fee_missing/);
  assert.equal((await holding(seller.address)).usdc, 11_000);
});
