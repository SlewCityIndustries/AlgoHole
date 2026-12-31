import type { TestContext } from "node:test";
import { type ServerType, serve } from "@hono/node-server";
import { ALGORAND_TESTNET_CAIP2, USDC_TESTNET_ASA_ID } from "@x402/avm";
import type { FacilitatorClient } from "@x402/core/server";
import { type Db, addEvent, openDb } from "../src/shared/db.ts";
import type { PaymentConfig } from "../src/pay/algorand.ts";

export const SELLER = "SCPNGRT5VK7DQIIVCCCRXKUIVTPCRGWZAYORIED3YE2H33OWHQAEUX6GCM";
export const CFG: PaymentConfig = {
  network: ALGORAND_TESTNET_CAIP2 as PaymentConfig["network"], networkName: "testnet", asset: USDC_TESTNET_ASA_ID, usdc: USDC_TESTNET_ASA_ID,
  assetName: "USDC", decimals: 6, algodUrl: "http://127.0.0.1:1",
};

export function listen(t: Pick<TestContext, "after">, app: { fetch: (r: Request, env: never) => Response | Promise<Response> }): Promise<string> {
  return new Promise((resolve) => {
    const server: ServerType = serve({ fetch: app.fetch as never, port: 0, hostname: "127.0.0.1" }, ({ port }) => resolve(`http://127.0.0.1:${port}`));
    t.after(() => { server.close(); });
  });
}

/** Stands in for the hosted facilitator. */
export function fakeFacilitator(state: { valid?: boolean; settles?: boolean; tx?: string } = {}) {
  const calls = { verify: 0, settle: 0 };
  const client = {
    getSupported: async () => ({ kinds: [{ x402Version: 2, scheme: "exact", network: CFG.network }, { x402Version: 2, scheme: "exact", network: "eip155:84532" }], extensions: [], signers: {} }),
    verify: async () => { calls.verify++; return state.valid === false ? { isValid: false, invalidReason: "no_funds", payer: "P" } : { isValid: true, payer: "P" }; },
    settle: async () => {
      calls.settle++;
      return state.settles === false
        ? { success: false, errorReason: "failed", transaction: "", network: CFG.network, payer: "P" }
        : { success: true, transaction: state.tx ?? `TX${calls.settle}`, network: CFG.network, payer: "P" };
    },
  } as unknown as FacilitatorClient;
  return { calls, client };
}

export function sampleDb(records = 3): Db {
  const db = openDb(":memory:");
  for (let i = 0; i < records; i++) {
    addEvent(db, {
      kind: "http", client: "192.168.1.20", domain: "px.tracker.example", method: "POST", path: "/collect",
      query: JSON.stringify([["dl", "https://clinic.example/hiv-test?name=ann"], ["em", "ann@mail.example"], ["sid", "s3cret"], ["n", String(i)]]),
      headers: JSON.stringify([["user-agent", "Phone"], ["authorization", "Bearer abc"], ["referer", "https://clinic.example/results"]]),
      cookies: JSON.stringify([["c_user", "10001"]]), body: '{"password":"hunter2","page":"home"}', body_bytes: 36,
    });
  }
  return db;
}
