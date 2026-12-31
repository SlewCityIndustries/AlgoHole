// Pays an AlgoHole and prints what it sends back.
//
//   BUYER_MNEMONIC="25 words ..." node examples/buy.ts data "domain=doubleclick.net&kind=http"
//   BUYER_EVM_KEY=0x...           node examples/buy.ts allow-ads
//   BUYER_EVM_KEY=0x...           node examples/buy.ts unblock "domain=ads.example.com"
//
// BUYER_MNEMONIC pays on Algorand, BUYER_EVM_KEY on Base (or the chain in EVM_NETWORK). The account needs USDC,
// but no ALGO or ETH: the facilitator pays network fees. This spends real money unless X402_NETWORK=testnet.
import { createPrivateKey, createPublicKey } from "node:crypto";
import { seedFromMnemonic } from "@algorandfoundation/algokit-utils/algo25";
import { ALGORAND_MAINNET_CAIP2, ALGORAND_TESTNET_CAIP2, USDC_MAINNET_ASA_ID, USDC_TESTNET_ASA_ID, toClientAvmSigner } from "@x402/avm";
import { getDefaultAsset } from "@x402/evm";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import { decodePaymentResponseHeader, wrapFetchWithPayment, x402Client } from "@x402/fetch";
import { privateKeyToAccount } from "viem/accounts";
import { SplitAvmScheme } from "./split.ts";

type Network = `${string}:${string}`;
const base = process.env.ALGOHOLE_URL ?? "http://127.0.0.1:8402";
const mainnet = process.env.X402_NETWORK !== "testnet";
// The most to pay per call, in millionths of a USDC: 0.02 to the seller, plus 0.001 as developer fee.
const maxUnits = process.env.MAX_UNITS ?? "20000";
const maxFee = BigInt(process.env.MAX_FEE_UNITS ?? "1000");
const [what = "data", query = ""] = process.argv.slice(2);

const schemes: { network: Network; client: SplitAvmScheme | ExactEvmScheme }[] = [];
const allowedAssets: { network: Network; asset: string; maxAmountPerPayment: string }[] = [];

if (process.env.BUYER_MNEMONIC) {
  // Algorand keys are Ed25519. x402 wants seed + public key, in base64.
  const seed = Buffer.from(seedFromMnemonic(process.env.BUYER_MNEMONIC.trim()));
  const der = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]);
  const publicKey = createPublicKey(createPrivateKey({ key: der, format: "der", type: "pkcs8" })).export({ type: "spki", format: "der" }).subarray(-32);
  const signer = toClientAvmSigner(Buffer.concat([seed, publicKey]).toString("base64"));
  const network = (mainnet ? ALGORAND_MAINNET_CAIP2 : ALGORAND_TESTNET_CAIP2) as Network;
  const asset = process.env.X402_ASSET_ID ?? (mainnet ? USDC_MAINNET_ASA_ID : USDC_TESTNET_ASA_ID);
  const config = process.env.ALGOD_URL ? { algodUrl: process.env.ALGOD_URL } : undefined;
  schemes.push({ network, client: new SplitAvmScheme(signer, { asset, maxFee }, config) });
  allowedAssets.push({ network, asset, maxAmountPerPayment: maxUnits });
}
if (process.env.BUYER_EVM_KEY) {
  const network = (process.env.EVM_NETWORK ?? (mainnet ? "eip155:8453" : "eip155:84532")) as Network;
  schemes.push({ network, client: new ExactEvmScheme(privateKeyToAccount(process.env.BUYER_EVM_KEY as `0x${string}`)) });
  allowedAssets.push({ network, asset: getDefaultAsset(network).asset, maxAmountPerPayment: maxUnits });
}
if (!schemes.length) throw new Error("Set BUYER_MNEMONIC (Algorand) or BUYER_EVM_KEY (Base) to the paying account's key");

// Refuses to sign for any other coin, or for more than the limit.
const client = x402Client.fromConfig({ schemes, spendControls: { allowedAssets } });

// This fetch does the whole exchange: call, get 402, sign, call again with the payment.
const paidFetch = wrapFetchWithPayment(fetch, client);
const res = await paidFetch(`${base}/v1/${what}${query && `?${query}`}`, { method: what === "data" ? "GET" : "POST" });
console.log(JSON.stringify(await res.json(), null, 2));

const receipt = res.headers.get("payment-response");
if (receipt) console.error("Payment:", decodePaymentResponseHeader(receipt));
if (!res.ok) { console.error(`Failed with status ${res.status}`, res.headers.get("payment-required") ? "(payment refused)" : ""); process.exitCode = 1; }
