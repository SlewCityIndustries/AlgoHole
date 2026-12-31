// Payment service. If the facilitator or the internet is down it keeps retrying and answers 503 meanwhile;
// blocking and data collection are separate services and are not affected.
import { serve } from "@hono/node-server";
import { HTTPFacilitatorClient } from "@x402/core/server";
import { Hono } from "hono";
import { env, envInt, envList, onShutdown } from "../shared/config.ts";
import { openDb, setMeta } from "../shared/db.ts";
import { type Coin, canReceive, paymentConfig, resolvePayTo } from "./algorand.ts";
import { createPayApp } from "./app.ts";
import { evmCoins } from "./evm.ts";
import { type DeveloperFee, developerFee } from "./fee.ts";
import { DEFAULT_EVM_PAY_TO, DEFAULT_PAY_TO, readWallets } from "./wallets.ts";

const db = openDb();
const cfg = paymentConfig();
const facilitators = envList("FACILITATOR_URL", "https://facilitator.goplausible.xyz").map((url) => new HTTPFacilitatorClient({ url }));
const fee = developerFee(cfg.usdc);

let app: { fetch: Hono["fetch"] } | null = null;
const outer = new Hono();
outer.get("/health", (c) => c.json({ ok: true, payments: app !== null }));
outer.all("*", (c) => app ? app.fetch(c.req.raw, c.env) : c.json({ error: "Payments are not available right now. Nothing was charged." }, 503));

const status = {
  ready: false, wallets: "", coins: [] as (Coin & { isDefault: boolean })[], developerFee: null as DeveloperFee | null,
  error: null as string | null, warning: null as string | null,
};
const report = () => { try { setMeta(db, "pay_status", status); } catch (err) { console.error("Writing status:", (err as Error).message); } };

async function connect(payTo: string, evmPayTo: string): Promise<void> {
  const { address, warning } = await resolvePayTo(db, payTo);
  // Prices are plain numbers, so selling for another coin on Algorand and for USDC elsewhere would not be the same price.
  const evm = cfg.asset === cfg.usdc ? evmCoins(cfg.networkName, evmPayTo) : [];
  const created = await createPayApp({ db, cfg, payTo: address, facilitator: facilitators, evm, fee });
  app = created.app;
  status.coins = created.coins.map((coin) => ({ ...coin, isDefault: [DEFAULT_PAY_TO, DEFAULT_EVM_PAY_TO].includes(coin.payTo) }));
  status.developerFee = created.fee;
  status.warning = warning;
  await checkOptIn(address);
  for (const coin of status.coins) console.log(`Taking ${coin.currency} on ${coin.name}, paid to ${coin.payTo}${coin.isDefault ? " (SlewCity, the default)" : ""}`);
  for (const coin of evm) if (!status.coins.some((c) => c.network === coin.network)) console.warn(`No facilitator supports ${coin.name}, so it is not offered`);
  if (status.developerFee) console.log(`Each Algorand sale also sends ${Number(status.developerFee.amount) / 1e6} USDC to ${status.developerFee.payTo}`);
  if (status.warning) console.warn(status.warning);
}

let notOptedIn: string | null = null;     // looked at again until the operator has fixed it
async function checkOptIn(address: string): Promise<void> {
  const can = await canReceive(address, cfg);
  if (can === false) {
    notOptedIn = address;
    status.warning = `${address} has not opted in to ${cfg.assetName} (${cfg.asset}) on ${cfg.networkName}, so payments to it will fail.`;
  } else if (can && notOptedIn === address) {
    notOptedIn = null;
    status.warning = null;
  }
}

/** Connects at start, again after a failure, and whenever the operator changes an address on the admin page. */
let nextTry = 0;
async function keepConnected(): Promise<void> {
  try {
    const { payTo, evmPayTo } = readWallets(db);
    const wallets = `${payTo.value} ${evmPayTo.value}`;
    if (wallets !== status.wallets) {
      app = null;                         // from here on, nothing may go to the old address
      notOptedIn = null;
      nextTry = 0;
      Object.assign(status, { ready: false, wallets, coins: [], developerFee: null, error: null, warning: null });
      report();
    }
    if (Date.now() >= nextTry && (!app || notOptedIn)) {
      nextTry = Date.now() + 30_000;
      if (app) await checkOptIn(notOptedIn!);
      else await connect(payTo.value, evmPayTo.value);
      status.ready = true;
      status.error = null;
      report();
    }
  } catch (err) {
    status.error = (err as Error).message;
    console.error(`Payments not ready: ${status.error}. Trying again in 30 seconds`);
    report();
  }
  setTimeout(keepConnected, 2000);
}
void keepConnected();

const server = serve({ fetch: outer.fetch, port: envInt("PAY_PORT", 8402, 0, 65535), hostname: env("PAY_BIND", "0.0.0.0") },
  ({ port }) => console.log(`Paid API on port ${port}`));
onShutdown(() => server.close());
