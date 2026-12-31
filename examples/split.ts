// x402's Algorand scheme for buyers, plus the developer fee: when the seller asks for extra.developerFee, that
// transfer goes into the same atomic group as the payment. Without a fee it does exactly what the original does.
import { microAlgo } from "@algorandfoundation/algokit-utils/amount";
import { Transaction, encodeTransactionRaw, groupTransactions, makeEmptyTransactionSigner } from "@algorandfoundation/algokit-utils/transact";
import { type ClientAvmSigner, encodeTransaction } from "@x402/avm";
import { ExactAvmScheme } from "@x402/avm/exact/client";

type Create = ExactAvmScheme["createPaymentPayload"];
interface Limits { asset: string; maxFee: bigint }

export class SplitAvmScheme extends ExactAvmScheme {
  #buyer: ClientAvmSigner;
  #limits: Limits;

  /** @param limits the only coin a fee may be in, and the most it may be. x402's own limits do not cover the fee. */
  constructor(buyer: ClientAvmSigner, limits: Limits, config?: ConstructorParameters<typeof ExactAvmScheme>[1]) {
    super(buyer, config);
    this.#buyer = buyer;
    this.#limits = limits;
  }

  override async createPaymentPayload(x402Version: number, ask: Parameters<Create>[1]): ReturnType<Create> {
    const fee = ask.extra?.developerFee as { asset: string; amount: string; payTo: string } | undefined;
    if (!fee) return super.createPaymentPayload(x402Version, ask);
    if (String(fee.asset) !== this.#limits.asset || !/^\d+$/.test(fee.amount) || BigInt(fee.amount) > this.#limits.maxFee) {
      throw new Error(`The seller asks for a developer fee over the limit: ${fee.amount} units of ${fee.asset}`);
    }
    // @ts-expect-error private in the library, but the only place that knows the configured node
    const algorand: import("@algorandfoundation/algokit-utils/algorand-client").AlgorandClient = this.getAlgorandClient(ask.network);
    const sponsor = ask.extra?.feePayer as string | undefined;
    const signer = makeEmptyTransactionSigner();
    const id = Date.now();
    const group = algorand.newGroup();
    // Pays the network fees for the whole group. The facilitator signs this one.
    if (sponsor) group.addPayment({ sender: sponsor, receiver: sponsor, amount: microAlgo(0), note: `x402-fee-payer-${id}`, signer });
    const send = (receiver: string, asset: string, amount: string, note: string) => group.addAssetTransfer({
      sender: this.#buyer.address, receiver, assetId: BigInt(asset), amount: BigInt(amount), note, signer,
      ...(sponsor && { staticFee: microAlgo(0) }),
    });
    send(ask.payTo, ask.asset, ask.amount, `x402-payment-v${x402Version}-${id}`);
    send(fee.payTo, fee.asset, fee.amount, `x402-developer-fee-${id}`);

    let txns = (await group.build()).transactions.map((t) => t.txn);
    if (sponsor) {
      const { fee: perByte, minFee } = await algorand.getSuggestedParams();
      const cost = txns.reduce((sum, t) => sum + BigInt(Math.max(Number(perByte) * encodeTransactionRaw(t).length, Number(minFee))), 0n);
      txns = groupTransactions(txns.map((t, i) => new Transaction({ ...t, fee: i === 0 ? cost : 0n, group: undefined })));
    }
    const raw = txns.map((t) => encodeTransactionRaw(t));
    const mine = txns.flatMap((t, i) => (t.sender.toString() === this.#buyer.address ? [i] : []));
    const signed = await this.#buyer.signTransactions(raw, mine);
    return { x402Version, payload: { paymentGroup: raw.map((bytes, i) => encodeTransaction(signed[i] ?? bytes)), paymentIndex: sponsor ? 1 : 0 } };
  }
}
