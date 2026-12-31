// Fixed configuration, read from environment variables once at start. Things that can be changed while
// running (prices, switches) live in settings.ts instead.
import { mkdirSync } from "node:fs";
import { isIPv4 } from "node:net";

export function env(name: string, fallback = ""): string {
  const value = process.env[name]?.trim();
  return value ? value : fallback;
}

export function envInt(name: string, fallback: number, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  const n = Number(env(name, String(fallback)));
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${name} must be a whole number from ${min} to ${max}`);
  return n;
}

export function envList(name: string, fallback: string): string[] {
  return env(name, fallback).split(",").map((s) => s.trim()).filter(Boolean);
}

/** Where the database and downloaded blocklists are kept. Shared by all services. */
export function dataDir(): string {
  const dir = env("DATA_DIR", "./data");
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** The address given out for blocked domains: the machine the collector runs on. */
export function sinkIp(): string {
  const ip = env("SINK_IP", env("LAN_IP"));
  if (ip && !isIPv4(ip)) throw new Error(`SINK_IP / LAN_IP must be an IPv4 address, got "${ip}"`);
  return ip;
}

/** Strip the IPv6 wrapper Node puts around IPv4 clients. */
export function plainIp(ip: string | undefined): string {
  return (ip ?? "").replace(/^::ffff:(?=\d+\.)/i, "").replace(/%.*$/, "").toLowerCase();
}

/** Addresses that can only be on the local network (or a VPN such as Tailscale). */
export function isLocalIp(ip: string): boolean {
  if (isIPv4(ip)) {
    const [a, b] = ip.split(".").map(Number) as [number, number];
    return a === 10 || a === 127 || (a === 172 && b >= 16 && b < 32) || (a === 192 && b === 168) ||
      (a === 169 && b === 254) || (a === 100 && b >= 64 && b < 128);
  }
  return ip === "::1" || /^f[cd][0-9a-f]{2}:/.test(ip) || /^fe[89ab][0-9a-f]:/.test(ip);
}

/** Today's date where the operator lives (set TZ, e.g. America/Chicago; without it, UTC). */
export function today(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** Run once on Ctrl-C or "docker stop". */
export function onShutdown(fn: () => void): void {
  let done = false;
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      if (!done) { done = true; try { fn(); } finally { process.exit(0); } }
    });
  }
}
