// The paid API. How a purchase works (x402 version 2, scheme "exact"):
//
//   1. The buyer calls an endpoint without paying. The x402 middleware answers 402 with a PAYMENT-REQUIRED
//      header: network, coin, amount and receiving address.
//   2. The buyer signs an Algorand transfer of exactly that amount and repeats the call with it in the
//      PAYMENT-SIGNATURE header. The buyer needs no ALGO for fees: the facilitator adds and signs a fee payment
//      in the same atomic transaction group. That group can also hold the developer fee, see fee.ts.
//      On Ethereum chains the buyer signs a USDC "transfer with authorization" instead. The rest is the same.
//   3. The middleware has the facilitator VERIFY the transfer. Nothing has been paid yet.
//   4. Our handler prepares the answer. If it fails (status 400 or above) the payment is dropped.
//   5. The middleware has the facilitator SETTLE: the transfer goes on chain. Only then is the answer released,
//      with the transaction id in the PAYMENT-RESPONSE header.
//
// This service holds no private key. It only knows the address that receives the money.
import { ExactAvmScheme } from "@x402/avm/exact/server";
import { ExactEvmScheme } from "@x402/evm/exact/server";
import { decodePaymentSignatureHeader, decodePaymentResponseHeader } from "@x402/core/http";
import { type FacilitatorClient, type HTTPRequestContext, x402HTTPResourceServer, x402ResourceServer } from "@x402/core/server";
import { paymentMiddlewareFromHTTPServer } from "@x402/hono";
import { type Context, Hono, type MiddlewareHandler } from "hono";
import { getConnInfo } from "@hono/node-server/conninfo";
import { isLocalIp, plainIp } from "../shared/config.ts";
import { type Db, type EventFilter, type EventRow, activateGrant, eventWhere, getMeta, transaction } from "../shared/db.ts";
import { type Settings, readSettings } from "../shared/settings.ts";
import { type Coin, type PaymentConfig, algorandCoin, toUnits } from "./algorand.ts";
import { isEvm } from "./evm.ts";
import { type DeveloperFee, includesFee } from "./fee.ts";
import { makeRedactor } from "./redact.ts";

export interface PayDeps {
  db: Db;
  cfg: PaymentConfig;
  payTo: string;
  facilitator: FacilitatorClient | FacilitatorClient[];
  /** Ethereum-type chains to accept as well. */
  evm?: Coin[];
  fee?: DeveloperFee | null;
  /** The caller's address; replaced in tests. */
  clientIp?: (c: Context) => string;
}

type Vars = { Variables: { settings: Settings; filter: EventFilter; after: number; target: string; hours: number; grantId: number } };
interface Paid { tx: string; payer: string | null; amount: string; asset: string; network: string }

class BadRequest extends Error {}

function readFilter(q: Record<string, string>): { filter: EventFilter; after: number } {
  const time = (name: string) => {
    if (q[name] === undefined) return undefined;
    const ms = Date.parse(q[name]);
    if (Number.isNaN(ms)) throw new BadRequest(`${name} must be a date such as 2027-01-31 or 2027-01-31T12:00:00Z`);
    return ms;
  };
  if (q.kind && !["dns", "tls", "http"].includes(q.kind)) throw new BadRequest("kind must be dns, tls or http");
  const after = Number(q.after ?? 0);
  if (!Number.isSafeInteger(after) || after < 0) throw new BadRequest("after must be a record id");
  return { filter: { kind: q.kind, domain: q.domain?.toLowerCase(), since: time("since"), until: time("until") }, after };
}

/** Connects to the facilitator (fails if it is down) and returns the API. */
export async function createPayApp({ db, cfg, payTo, facilitator, evm = [], fee: wantedFee = null, clientIp }: PayDeps) {
  const x402 = new x402ResourceServer(facilitator).register(cfg.network, new ExactAvmScheme());
  for (const coin of evm) x402.register(coin.network, new ExactEvmScheme());
  await x402.initialize();
  if (!x402.getSupportedKind(2, cfg.network, "exact")) throw new Error(`The facilitator does not support Algorand ${cfg.networkName}`);
  // Algorand comes first: buyers that can pay on several chains take the first.
  const coins = [algorandCoin(cfg, payTo), ...evm.filter((coin) => x402.getSupportedKind(2, coin.network, "exact"))];

  // While sales go to the developer anyway, there is nothing to split.
  const fee = wantedFee?.payTo === payTo ? null : wantedFee;
  x402.onBeforeVerify(async ({ paymentPayload, requirements }) => {
    if (fee && requirements.network === cfg.network && !includesFee(paymentPayload.payload, fee)) {
      return { abort: true, reason: "developer_fee_missing", message: "The payment must include the transfer in extra.developerFee, in the same transaction group" };
    }
  });

  const callerIp = clientIp ?? ((c: Context) => plainIp(getConnInfo(c).remote.address));

  /** Puts a price on a route. The price is worked out per request, so changes on the admin page apply at once. */
  const charge = (description: string, price: (settings: Settings, ctx: HTTPRequestContext) => string): MiddlewareHandler =>
    paymentMiddlewareFromHTTPServer(new x402HTTPResourceServer(x402, {
      accepts: coins.map((coin) => ({
        scheme: "exact",
        network: coin.network,
        payTo: coin.payTo,
        price: (ctx: HTTPRequestContext) => {
          const amount = price(readSettings(db), ctx);
          // For Ethereum chains the library fills in its USDC contract and the details needed for signing.
          return isEvm(coin.network) ? amount : { asset: coin.asset, amount: toUnits(amount, coin.decimals).toString(), ...(fee && { extra: { developerFee: fee } }) };
        },
      })),
      description,
      mimeType: "application/json",
    }), undefined, undefined, false);

  /**
   * Runs around `charge`. By the time next() returns, the middleware has settled the payment (or not), and the
   * PAYMENT-RESPONSE header says which. Anything lasting must happen here, never in the handler: the handler runs
   * before the money has moved.
   */
  const onceSettled = (kind: string, deliver: (c: Context<Vars>, paid: Paid) => { detail: string; body?: unknown }): MiddlewareHandler<Vars> =>
    async (c, next) => {
      await next();
      const receiptHeader = c.res.headers.get("payment-response");
      const receipt = receiptHeader ? decodePaymentResponseHeader(receiptHeader) : null;
      if (c.res.status >= 300 || !receipt?.success || !receipt.transaction) return;
      const signed = c.req.header("payment-signature");
      const accepted = signed ? decodePaymentSignatureHeader(signed).accepted : undefined;
      const paid: Paid = {
        tx: receipt.transaction, payer: receipt.payer ?? null, amount: accepted?.amount ?? "0",
        asset: accepted?.asset ?? cfg.asset, network: accepted?.network ?? receipt.network,
      };
      try {
        const body = transaction(db, () => {
          // tx is unique in this table: a payment that was used before fails here and delivers nothing.
          const sale = db.prepare("INSERT INTO sales (ts, kind, amount, asset, network, payer, tx) VALUES (?, ?, ?, ?, ?, ?, ?)")
            .run(Date.now(), kind, paid.amount, paid.asset, paid.network, paid.payer, paid.tx);
          const result = deliver(c, paid);
          db.prepare("UPDATE sales SET detail = ? WHERE id = ?").run(result.detail, sale.lastInsertRowid);
          return result.body;
        });
        if (body !== undefined) {
          const headers = new Headers(c.res.headers);
          headers.delete("content-length");
          c.res = new Response(JSON.stringify(body), { status: c.res.status, headers });
        }
      } catch (err) {
        const reused = String((err as Error).message).includes("sales.tx");
        console.error(`Payment ${paid.tx} settled but was not delivered: ${(err as Error).message}`);
        c.res = Response.json(
          { error: reused ? "This payment was already used" : "Paid, but delivery failed. Contact the operator with this transaction id", transaction: paid.tx },
          { status: reused ? 409 : 500, headers: { "payment-response": receiptHeader! } });
      }
    };

  const app = new Hono<Vars>();
  app.onError((err, c) => {
    if (err instanceof BadRequest) return c.json({ error: err.message }, 400);
    console.error("pay:", err);
    return c.json({ error: "Something went wrong" }, 500);
  });
  app.use(async (c, next) => {
    // Behind a reverse proxy the request arrives by plain HTTP. The payment terms must name the address the buyer used.
    if (c.req.header("x-forwarded-proto") === "https" && c.req.url.startsWith("http:")) {
      c.req.raw = new Request(c.req.url.replace("http:", "https:"), c.req.raw);
    }
    c.set("settings", readSettings(db));
    await next();
  });

  // ---- Free: what is on offer -------------------------------------------------------------------------------
  app.get("/", (c) => {
    const s = c.get("settings");
    const total = db.prepare("SELECT COUNT(*) AS records, MIN(ts) AS oldest, MAX(ts) AS newest FROM events").get() as
      { records: number; oldest: number | null; newest: number | null };
    const day = (ts: number | null) => ts && new Date(ts).toISOString().slice(0, 10);
    return c.json({
      service: "AlgoHole", protocol: "x402",
      payWith: coins.map(({ network, name, asset, currency, payTo }) => ({ network, name, asset, currency, payTo })),
      developerFee: fee && { ...fee, note: "Added to every Algorand payment, in the same atomic transaction group" },
      data: s.sellData
        ? { endpoint: "GET /v1/data", price: s.dataPrice, recordsPerRequest: s.dataBatch, filters: ["kind", "domain", "since", "until", "after"],
            available: { records: total.records, from: day(total.oldest), to: day(total.newest) } }
        : null,
      allowAds: s.allowAdsEnabled
        ? { endpoint: "POST /v1/allow-ads", price: s.allowAdsPrice, hours: s.allowAdsHours || "no end", for: s.allowAdsTarget === "self" ? "the calling device" : "?client=<ip> or ?client=all" }
        : null,
    });
  });

  // ---- Paid: held data ----------------------------------------------------------------------------------------
  const page = (filter: EventFilter, after: number, limit: number) => {
    const { sql, args } = eventWhere(filter);
    return db.prepare(`SELECT * FROM events WHERE id > ? AND ${sql} ORDER BY id LIMIT ?`).all(after, ...args, limit) as unknown as EventRow[];
  };

  app.get("/v1/data",
    // Refuse whatever cannot be delivered before asking for money.
    async (c, next) => {
      if (!c.get("settings").sellData) return c.json({ error: "Data access is switched off" }, 403);
      const { filter, after } = readFilter(c.req.query());
      if (!page(filter, after, 1).length) return c.json({ error: "No matching records. Nothing was charged." }, 404);
      c.set("filter", filter);
      c.set("after", after);
      await next();
    },
    onceSettled("data", (c) => ({ detail: new URL(c.req.url).search })),
    charge("One batch of intercepted ad and tracker requests", (s) => s.dataPrice),
    (c) => {
      const s = c.get("settings");
      const rows = page(c.get("filter"), c.get("after"), s.dataBatch);
      if (!rows.length) return c.json({ error: "No matching records. Nothing was charged." }, 404);
      const redact = makeRedactor(getMeta<string>(db, "salt")!, s.sellRaw);
      return c.json({ count: rows.length, nextAfter: rows.at(-1)!.id, records: rows.map(redact) });
    });

  // ---- Paid: let ads through for a while ----------------------------------------------------------------------
  app.post("/v1/allow-ads",
    async (c, next) => {
      const s = c.get("settings");
      if (!s.allowAdsEnabled) return c.json({ error: "Paying to allow ads is switched off" }, 403);
      const asked = c.req.query("client")?.toLowerCase();
      // Behind a reverse proxy the caller's address is the proxy's, and the header that names the real one can be forged.
      const caller = c.req.header("x-forwarded-for") ? "" : callerIp(c);
      const target = asked ?? caller;
      if (s.allowAdsTarget === "self" && target !== caller) throw new BadRequest("A pass can only be bought from the device it is for");
      if (target !== "all" && !isLocalIp(target)) throw new BadRequest("Passes are for devices on this network. Call this address directly from the device, or name one with ?client=");
      c.set("target", target);
      c.set("hours", s.allowAdsHours);
      await next();
      // Settlement failed, or the facilitator did not say. Keep a trace so the operator can look into it.
      const id = c.get("grantId");
      if (id) db.prepare("UPDATE grants SET status = 'unsettled' WHERE id = ? AND status = 'pending'").run(id);
    },
    onceSettled("allow-ads", (c, paid) => {
      const { client, expiresAt } = activateGrant(db, c.get("grantId"), paid.tx);
      return {
        detail: client,
        body: { client, adsAllowedUntil: expiresAt ? new Date(expiresAt).toISOString() : null, note: "Takes effect within seconds. Reload pages; browsers may remember the old answer for a minute.", transaction: paid.tx },
      };
    }),
    charge("Let ads through for one device", (s) => s.allowAdsPrice),
    (c) => {
      const { lastInsertRowid } = db.prepare("INSERT INTO grants (client, created_at, hours, source, status) VALUES (?, ?, ?, 'paid', 'pending')")
        .run(c.get("target"), Date.now(), c.get("hours"));
      c.set("grantId", Number(lastInsertRowid));
      return c.json({ status: "waiting for settlement" }); // replaced in onceSettled
    });

  app.notFound((c) => c.json({ error: "Not found. See / for what is on offer." }, 404));
  return { app, coins, fee };
}
