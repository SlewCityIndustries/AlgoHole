// Ethereum-type chains: where USDC sales on them go. A second way to pay, next to Algorand.
import { getDefaultAsset } from "@x402/evm";
import { envList } from "../shared/config.ts";
import type { Coin } from "./algorand.ts";
import { checkWallet } from "./wallets.ts";

export const isEvm = (network: string) => network.startsWith("eip155:");

const CHAINS: Record<string, { name: string; explorer: string }> = {
  "eip155:1": { name: "Ethereum", explorer: "https://etherscan.io/tx/" },
  "eip155:8453": { name: "Base", explorer: "https://basescan.org/tx/" },
  "eip155:84532": { name: "Base Sepolia (test)", explorer: "https://sepolia.basescan.org/tx/" },
  "eip155:42161": { name: "Arbitrum", explorer: "https://arbiscan.io/tx/" },
  "eip155:137": { name: "Polygon", explorer: "https://polygonscan.com/tx/" },
  "eip155:43114": { name: "Avalanche", explorer: "https://snowtrace.io/tx/" },
};
const TEST_CHAINS = new Set(["eip155:84532", "eip155:11155111", "eip155:421614", "eip155:80002", "eip155:43113"]);

/** The chains to accept USDC on. None when the address is "off". */
export function evmCoins(networkName: string, address: string): Coin[] {
  const payTo = checkWallet("evmPayTo", address);
  if (payTo === "off") return [];
  const testnet = networkName === "testnet";
  return envList("EVM_NETWORKS", testnet ? "eip155:84532" : "eip155:8453").map((id) => {
    const network = id as Coin["network"];
    if (!/^eip155:\d+$/.test(id)) throw new Error(`EVM_NETWORKS: "${id}" should look like eip155:8453`);
    if (TEST_CHAINS.has(id) !== testnet) throw new Error(`EVM_NETWORKS: ${id} does not fit X402_NETWORK=${networkName}`);
    const asset = (() => { try { return getDefaultAsset(network); } catch { return null; } })();
    if (asset?.symbol !== "USDC") throw new Error(`EVM_NETWORKS: no USDC known on ${id}`);
    return { network, name: CHAINS[id]?.name ?? id, explorer: CHAINS[id]?.explorer ?? null, asset: asset.asset, currency: "USDC", decimals: asset.decimals, payTo };
  });
}
