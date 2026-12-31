// Algorand specifics: which network and coin to charge in, and which address gets the money.
import { isValidAddress } from "@algorandfoundation/algokit-utils/common";
import { ALGORAND_MAINNET_CAIP2, ALGORAND_TESTNET_CAIP2, USDC_MAINNET_ASA_ID, USDC_TESTNET_ASA_ID } from "@x402/avm";
import { env, envInt } from "../shared/config.ts";
import { type Db, getMeta, setMeta } from "../shared/db.ts";

/** SlewCity's address (slewcity.algo), used until the operator sets PAY_TO. */
export const DEFAULT_PAY_TO = "SCPNGRT5VK7DQIIVCCCRXKUIVTPCRGWZAYORIED3YE2H33OWHQAEUX6GCM";

/** One way to pay: a coin on a chain, and who receives it. */
export interface Coin {
  network: `${string}:${string}`;
  name: string;                     // of the chain, for people
  explorer: string | null;          // web address to put a transaction id after
  asset: string;
  currency: string;
  decimals: number;
  payTo: string;
}

export interface PaymentConfig {
  network: `${string}:${string}`;   // x402's name for the chain, e.g. "algorand:SGO1GKSzyE7IEPItTxCByw9x8FmnrCDe..."
  networkName: string;
  asset: string;                    // the ASA (Algorand coin) id
  assetName: string;
  decimals: number;
  algodUrl: string;
  usdc: string;
}

export const algorandCoin = (cfg: PaymentConfig, payTo: string): Coin => ({
  network: cfg.network, name: `Algorand ${cfg.networkName}`, explorer: `https://lora.algokit.io/${cfg.networkName}/transaction/`,
  asset: cfg.asset, currency: cfg.assetName, decimals: cfg.decimals, payTo,
});

export function paymentConfig(): PaymentConfig {
  const networkName = env("X402_NETWORK", "mainnet");
  if (networkName !== "testnet" && networkName !== "mainnet") throw new Error('X402_NETWORK must be "testnet" or "mainnet"');
  const main = networkName === "mainnet";
  const usdc = main ? USDC_MAINNET_ASA_ID : USDC_TESTNET_ASA_ID;
  const asset = env("X402_ASSET_ID", usdc);
  if (!/^\d+$/.test(asset)) throw new Error("X402_ASSET_ID must be a number");
  // Guessing the decimals of another coin wrong would misprice everything, so they have to be given.
  if (asset !== usdc && !env("X402_ASSET_DECIMALS")) throw new Error("X402_ASSET_ID also needs X402_ASSET_DECIMALS");
  return {
    network: (main ? ALGORAND_MAINNET_CAIP2 : ALGORAND_TESTNET_CAIP2) as PaymentConfig["network"],
    networkName,
    asset,
    assetName: asset === usdc ? "USDC" : env("X402_ASSET_NAME", `ASA ${asset}`),
    decimals: asset === usdc ? 6 : envInt("X402_ASSET_DECIMALS", 6, 0, 19),
    usdc,
    algodUrl: env("ALGOD_URL", `https://${networkName}-api.algonode.cloud`),
  };
}

/** "0.001" -> 1000n for a coin with 6 decimals. Refuses to round. */
export function toUnits(amount: string, decimals: number): bigint {
  const m = /^(\d+)(?:\.(\d+))?$/.exec(amount);
  const fraction = m?.[2]?.replace(/0+$/, "") ?? "";
  if (!m || fraction.length > decimals) throw new Error(`"${amount}" is not a valid amount with ${decimals} decimals`);
  return BigInt(m[1]!) * 10n ** BigInt(decimals) + BigInt(fraction.padEnd(decimals, "0") || "0");
}

/**
 * PAY_TO can be an address or an NFD name such as slewcity.algo. A name is looked up once and then remembered:
 * if it ever points somewhere else (sold, expired, or the lookup service was tampered with) payments keep going
 * to the remembered address and the admin page shows a warning.
 */
export async function resolvePayTo(db: Db, payTo: string): Promise<{ address: string; warning: string | null }> {
  if (isValidAddress(payTo)) return { address: payTo, warning: null };
  if (!/^([a-z0-9]{1,27}\.){1,2}algo$/.test(payTo)) throw new Error(`PAY_TO "${payTo}" is neither an Algorand address nor a .algo name`);
  const key = `nfd ${payTo}`;
  const remembered = getMeta<string>(db, key);
  try {
    const res = await fetch(`https://api.nf.domains/nfd/${payTo}?view=brief`, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error(`lookup of ${payTo} failed with status ${res.status}`);
    const nfd = await res.json() as { name?: string; depositAccount?: string; expired?: boolean };
    const address = nfd.depositAccount;
    if (nfd.name !== payTo || nfd.expired || !address || !isValidAddress(address)) throw new Error(`${payTo} has no usable deposit address`);
    if (!remembered) setMeta(db, key, address);
    else if (remembered !== address) {
      return { address: remembered, warning: `${payTo} now points to ${address}. Payments still go to ${remembered}. To switch, set PAY_TO to the new address.` };
    }
    return { address, warning: null };
  } catch (err) {
    if (remembered) return { address: remembered, warning: null };
    throw err;
  }
}

/** An Algorand account cannot receive a coin it has not opted in to. */
export async function canReceive(address: string, cfg: PaymentConfig): Promise<boolean | null> {
  try {
    const res = await fetch(`${cfg.algodUrl}/v2/accounts/${address}/assets/${cfg.asset}`, { signal: AbortSignal.timeout(10_000) });
    return res.ok ? true : res.status === 404 ? false : null;
  } catch { return null; }
}
