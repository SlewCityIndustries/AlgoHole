// The developer fee. Until an operator sets their own address, Algorand sales go to SlewCity, which makes AlgoHole. Once they
// do, sales go to them, and each one also sends 0.001 USDC to SlewCity.
//
// It is an atomic transfer. The buyer signs two transfers in one transaction group, the price to the operator and
// the fee to the developer, and Algorand carries out both or neither. The 402 answer announces it as
// extra.developerFee, and payments without it are refused before any money moves. On Ethereum chains there is no
// fee: a standard x402 payment there can only have one recipient.
//
// Its amount and address come from .env only. The admin page shows them but cannot change them.
import { decodeSignedTransaction } from "@algorandfoundation/algokit-utils/transact";
import { isValidAddress } from "@algorandfoundation/algokit-utils/common";
import { decodeTransaction, isExactAvmPayload } from "@x402/avm";
import { env } from "../shared/config.ts";
import { toUnits } from "./algorand.ts";
import { DEFAULT_PAY_TO } from "./wallets.ts";

export interface DeveloperFee { asset: string; amount: string; payTo: string }

/** Always in USDC, whatever coin the price is in. */
export function developerFee(usdc: string): DeveloperFee | null {
  const amount = toUnits(env("DEVELOPER_FEE", "0.001"), 6);
  const payTo = env("DEVELOPER_FEE_TO", DEFAULT_PAY_TO);
  if (!isValidAddress(payTo)) throw new Error(`DEVELOPER_FEE_TO "${payTo}" is not an Algorand address`);
  return amount > 0n ? { asset: usdc, amount: amount.toString(), payTo } : null;
}

/**
 * Does this payment's group contain the fee, besides the payment itself? The facilitator checks everything else:
 * signatures, that all transactions belong to one group, and that the whole group would succeed.
 */
export function includesFee(payload: unknown, fee: DeveloperFee): boolean {
  try {
    if (!isExactAvmPayload(payload as never)) return false;
    const { paymentGroup, paymentIndex } = payload as { paymentGroup: string[]; paymentIndex: number };
    const read = (i: number) => decodeSignedTransaction(decodeTransaction(paymentGroup[i]!)).txn;
    const group = Buffer.from(read(paymentIndex).group ?? []).toString("hex");
    return group !== "" && paymentGroup.some((_, i) => {
      if (i === paymentIndex) return false;          // one transfer cannot count as both
      try {
        const txn = read(i);
        const transfer = txn.assetTransfer;
        return transfer !== undefined && transfer.receiver.toString() === fee.payTo && transfer.assetId === BigInt(fee.asset) &&
          transfer.amount >= BigInt(fee.amount) && Buffer.from(txn.group ?? []).toString("hex") === group;
      } catch { return false; }                      // the facilitator's own transaction, not signed yet
    });
  } catch { return false; }
}
