// Where the operator's money goes. PAY_TO and EVM_PAY_TO in .env supply the starting values; an address saved on the
// admin page wins. Kept apart from settings.ts so that the DNS service never depends on any of this.
//
// The developer fee is not here on purpose: its address and amount can only be set in .env, see fee.ts.
import { isValidAddress } from "@algorandfoundation/algokit-utils/common";
import { getAddress, isAddress } from "viem";
import { env } from "../shared/config.ts";
import type { Db } from "../shared/db.ts";

/** SlewCity's addresses (slewcity.algo), used until the operator sets their own. */
export const DEFAULT_PAY_TO = "SCPNGRT5VK7DQIIVCCCRXKUIVTPCRGWZAYORIED3YE2H33OWHQAEUX6GCM";
export const DEFAULT_EVM_PAY_TO = "0x3dAB71c13dA6D527a310A48B016696CA799dbB6d";

export type WalletName = "payTo" | "evmPayTo";
export interface Wallet { value: string; source: "page" | "env" | "default" }

export const isAlgoName = (s: string) => /^([a-z0-9]{1,27}\.){1,2}algo$/.test(s);

// Both kinds of address contain a checksum, so a typo is refused here instead of losing money.
const WALLETS: Record<WalletName, { variable: string; fallback: string; check: (v: string) => string }> = {
  payTo: {
    variable: "PAY_TO", fallback: DEFAULT_PAY_TO,
    check: (v) => {
      if (isValidAddress(v)) return v;
      if (isAlgoName(v.toLowerCase())) return v.toLowerCase();
      throw new Error(`"${v}" is neither an Algorand address nor a .algo name`);
    },
  },
  evmPayTo: {
    variable: "EVM_PAY_TO", fallback: DEFAULT_EVM_PAY_TO,
    check: (v) => {
      if (v.toLowerCase() === "off") return "off";
      if (isAddress(v)) return getAddress(v);
      throw new Error(`"${v}" is not a valid Ethereum address`);
    },
  },
};
const NAMES = Object.keys(WALLETS) as WalletName[];

/** Not validated, so that a mistake in .env can still be shown and corrected on the page. */
export function readWallets(db: Db): Record<WalletName, Wallet> {
  const read = (name: WalletName): Wallet => {
    const stored = db.prepare("SELECT value FROM settings WHERE key = ?").get(name) as { value: string } | undefined;
    if (stored) return { value: JSON.parse(stored.value), source: "page" };
    const given = env(WALLETS[name].variable);
    return given ? { value: given, source: "env" } : { value: WALLETS[name].fallback, source: "default" };
  };
  return { payTo: read("payTo"), evmPayTo: read("evmPayTo") };
}

export function checkWallet(name: WalletName, value: string): string {
  return WALLETS[name].check(value);
}

/** Empty means: back to .env, or to the default. Validates everything first, so a bad value changes nothing. */
export function writeWallets(db: Db, changes: Partial<Record<WalletName, string>>): void {
  const valid = NAMES.filter((name) => changes[name] !== undefined).map((name) => {
    const value = changes[name]!.trim();
    return [name, value && checkWallet(name, value)] as const;
  });
  for (const [name, value] of valid) {
    if (value) db.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(name, JSON.stringify(value));
    else db.prepare("DELETE FROM settings WHERE key = ?").run(name);
  }
}
