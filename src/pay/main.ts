// Payment service. If the facilitator or the internet is down it keeps retrying and answers 503 meanwhile;
// blocking and data collection are separate services and are not affected.
import { serve } from "@hono/node-server";
import { HTTPFacilitatorClient } from "@x402/core/server";
import { Hono } from "hono";
import { env, envInt, envList, onShutdown } from "../shared/config.ts";
import { openDb, setMeta } from "../shared/db.ts";
import { type Coin, DEFAULT_PAY_TO, canReceive, paymentConfig, resolvePayTo } from "./algorand.ts";
import { createPayApp } from "./app.ts";
import { DEFAULT_EVM_PAY_TO, evmCoins } from "./evm.ts";
import { type DeveloperFee, developerFee } from "./fee.ts";

const db = openDb();
const cfg = paymentConfig();
const payTo = env("PAY_TO", DEFAULT_PAY_TO);
const facilitators = envList("FACILITATOR_URL", "https://facilitator.goplausible.xyz").map((url) => new HTTPFacilitatorClient({ url }));
// Prices are plain numbers, so selling for another coin on Algorand and for USDC elsewhere would not be the same price.
const evm = cfg.asset === cfg.usdc ? evmCoins(cfg.networkName) : [];
const fee = developerFee(cfg.usdc);

let app: { fetch: Hono["fetch"] } | null = null;
const outer = new Hono();
outer.get("/health", (c) => c.json({ ok: true, payments: app !== null }));
outer.all("*", (c) => app ? app.fetch(c.req.raw, c.env) : c.json({ error: "Payments are not available right now. Nothing was charged." }, 503));

const status = { ready: false, payTo, coins: [] as (Coin & { isDefault: boolean })[], developerFee: null as DeveloperFee | null, error: null as string | null, warning: null as string | null };
const report = () => { try { setMeta(db, "pay_status", status); } catch (err) { console.error("Writing status:", (err as Error).message); } };

async function connect(): Promise<void> {
  try {
    const { address, warning } = await resolvePayTo(db, payTo);
    status.warning = warning;
    const created = await createPayApp({ db, cfg, payTo: address, facilitator: facilitators, evm, fee });
    app = created.app;
    status.coins = created.coins.map((coin) => ({ ...coin, isDefault: [DEFAULT_PAY_TO, DEFAULT_EVM_PAY_TO].includes(coin.payTo) }));
    status.developerFee = created.fee;
    status.ready = true;
    status.error = null;
    if (await canReceive(address, cfg) === false) {
      status.warning = `${address} has not opted in to ${cfg.assetName} (${cfg.asset}) on ${cfg.networkName}, so payments to it will fail.`;
    }
    for (const coin of status.coins) console.log(`Taking ${coin.currency} on ${coin.name}, paid to ${coin.payTo}${coin.isDefault ? " (SlewCity, the default)" : ""}`);
    for (const coin of evm) if (!status.coins.some((c) => c.network === coin.network)) console.warn(`No facilitator supports ${coin.name}, so it is not offered`);
    if (status.developerFee) console.log(`Each Algorand sale also sends ${Number(status.developerFee.amount) / 1e6} USDC to ${status.developerFee.payTo}`);
    if (status.warning) console.warn(status.warning);
  } catch (err) {
    status.error = (err as Error).message;
    console.error(`Payments not ready: ${status.error}. Trying again in 30 seconds`);
    setTimeout(connect, 30_000);
  }
  report();
}
report();
void connect();

const server = serve({ fetch: outer.fetch, port: envInt("PAY_PORT", 8402, 0, 65535), hostname: env("PAY_BIND", "0.0.0.0") },
  ({ port }) => console.log(`Paid API on port ${port}`));
onShutdown(() => server.close());
