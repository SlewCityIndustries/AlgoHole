// Settings that can be changed while running. The environment supplies the starting value; once a setting is
// changed on the admin page, the stored value wins. All services read them fresh, so no restart is needed.
import { isIP } from "node:net";
import { env } from "./config.ts";
import type { Db } from "./db.ts";

export interface Settings {
  blockMode: "sink" | "null";
  noLogClients: string[];
  retentionDays: number;
  sellData: boolean;
  sellRaw: boolean;
  dataPrice: string;
  dataBatch: number;
  allowAdsEnabled: boolean;
  allowAdsPrice: string;
  allowAdsHours: number;
  allowAdsTarget: "self" | "any";
  siteAdsEnabled: boolean;
  siteAdsPrice: string;
  siteAdsHours: number;
}

type Check = (v: unknown) => unknown;
const fail = (why: string): never => { throw new Error(why); };

const bool: Check = (v) => (v === true || v === "true" ? true : v === false || v === "false" ? false : fail("must be true or false"));
const oneOf = (...options: string[]): Check => (v) => (options.includes(v as string) ? v : fail(`must be one of: ${options.join(", ")}`));
const number = (min: number, max: number, whole = true): Check => (v) => {
  const n = v === "" || v === null || typeof v === "boolean" ? NaN : Number(v);
  return n >= min && n <= max && (!whole || Number.isInteger(n)) ? n : fail(`must be a ${whole ? "whole " : ""}number from ${min} to ${max}`);
};
const price: Check = (v) => {
  const s = String(v).trim();
  return /^\d{1,9}(\.\d{1,6})?$/.test(s) && Number(s) > 0 ? s : fail('must be an amount above 0 such as "0.01", with at most 6 decimals');
};
const ips: Check = (v) => {
  const list = (Array.isArray(v) ? v : String(v).split(/[\s,]+/)).map((s) => String(s).trim().toLowerCase()).filter(Boolean);
  return list.find((ip) => !isIP(ip)) === undefined ? list : fail("must be a list of IP addresses");
};

/** name: [environment variable, default, validation] */
const DEFINITIONS: Record<keyof Settings, [string, string, Check]> = {
  blockMode: ["BLOCK_MODE", "sink", oneOf("sink", "null")],
  noLogClients: ["NO_LOG_CLIENTS", "", ips],
  retentionDays: ["RETENTION_DAYS", "30", number(1, 3650)],
  sellData: ["SELL_DATA", "true", bool],
  sellRaw: ["SELL_RAW", "false", bool],
  dataPrice: ["DATA_PRICE", "0.001", price],
  dataBatch: ["DATA_BATCH_SIZE", "100", number(1, 1000)],
  allowAdsEnabled: ["ALLOW_ADS_ENABLED", "false", bool],
  allowAdsPrice: ["ALLOW_ADS_PRICE", "0.01", price],
  allowAdsHours: ["ALLOW_ADS_HOURS", "24", number(0, 87_600, false)], // 0 = never ends
  allowAdsTarget: ["ALLOW_ADS_TARGET", "self", oneOf("self", "any")],
  siteAdsEnabled: ["SITE_ADS_ENABLED", "false", bool],
  siteAdsPrice: ["SITE_ADS_PRICE", "0.01", price],
  siteAdsHours: ["SITE_ADS_HOURS", "24", number(0, 87_600, false)],
};

function check(name: keyof Settings, value: unknown, label: string): unknown {
  try { return DEFINITIONS[name][2](value); } catch (err) { throw new Error(`${label} ${(err as Error).message}`); }
}

export function readSettings(db: Db): Settings {
  const stored = new Map((db.prepare("SELECT key, value FROM settings").all() as { key: string; value: string }[])
    .map((r) => [r.key, JSON.parse(r.value)]));
  const out: Record<string, unknown> = {};
  for (const name of Object.keys(DEFINITIONS) as (keyof Settings)[]) {
    const [variable, fallback] = DEFINITIONS[name];
    out[name] = stored.has(name) ? stored.get(name) : check(name, env(variable, fallback), variable);
  }
  return out as unknown as Settings;
}

/** Validate everything first, so a bad value changes nothing. */
export function writeSettings(db: Db, changes: Record<string, unknown>): Settings {
  const valid = Object.entries(changes).map(([name, value]) => {
    if (!Object.hasOwn(DEFINITIONS, name)) throw new Error(`Unknown setting "${name}"`);
    return [name, JSON.stringify(check(name as keyof Settings, value, name))] as const;
  });
  const put = db.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value");
  for (const [name, value] of valid) put.run(name, value);
  return readSettings(db);
}
