// The DNS sinkhole: answers UDP and TCP queries, blocking what the blocklist says to block.
import { createSocket } from "node:dgram";
import { type Socket, createServer } from "node:net";
import { isLocalIp, plainIp } from "../shared/config.ts";
import type { Blocklist, Verdict } from "./blocklist.ts";
import { type Upstream, fitUdp, lowerTtls, withLength } from "./upstream.ts";
import type { LocalNames } from "./local.ts";
import { type Query, RCODE, TYPE, addressData, cnameTargets, localReply, parseQuery, typeName } from "./wire.ts";

const BLOCKED_TTL = 5;      // short, so a new "allow ads" pass works almost at once
const ALLOWED_AD_TTL = 60;  // so ads stop soon after a pass ends
export const HEALTH_NAME = "health.algohole";

// Asked by Firefox and Apple devices to find out whether this network filters DNS. Answering "no such name"
// makes them use this server instead of their own encrypted one.
const CANARIES = new Set(["use-application-dns.net", "mask.icloud.com", "mask-h2.icloud.com"]);

export interface DnsDeps {
  blocklist: Blocklist;
  local: LocalNames;
  upstream: Upstream;
  /** The address to answer with for blocked names. "0.0.0.0" means nowhere. */
  sink: () => string;
  /** Does this client hold a valid "allow ads" pass? */
  adsAllowed: (client: string) => boolean;
  /** Did somebody pay to have this name, or one above it, unblocked for everybody? */
  sitePass: (name: string) => boolean;
  onQuery: () => void;
  onBlocked: (e: { client: string; domain: string; qtype: string }) => void;
}

export async function answer(message: Buffer, client: string, deps: DnsDeps): Promise<Buffer | null> {
  // Never serve the internet: open DNS servers get abused to attack others.
  if (!isLocalIp(client) || message.length < 12) return null;
  let q: Query;
  try { q = parseQuery(message); } catch {
    if (message[2]! & 0x80) return null; // a reply, not a query
    const error = Buffer.alloc(12);
    message.copy(error, 0, 0, 2);
    error.writeUInt16BE(0x8080 | RCODE.FORMERR, 2);
    return error;
  }
  if (q.opcode !== 0) return localReply(q, RCODE.NOTIMP);
  if (q.name === HEALTH_NAME) return localReply(q, RCODE.NOERROR, q.type === TYPE.A ? [addressData("127.0.0.1")] : []);
  deps.onQuery();
  if (CANARIES.has(q.name)) return localReply(q, RCODE.NXDOMAIN);
  const own = deps.local.answer(q);
  if (own) return own;

  const block = () => {
    deps.onBlocked({ client, domain: q.name, qtype: typeName(q.type) });
    // Only A gets an address. An empty answer for AAAA and HTTPS makes devices fall back to it.
    return localReply(q, RCODE.NOERROR, q.type === TYPE.A ? [addressData(deps.sink())] : [], BLOCKED_TTL);
  };

  const verdict = deps.blocklist.check(q.name);
  const pass = deps.adsAllowed(client);
  const paidFor = (name: string, v: Verdict) => !v.fixed && deps.sitePass(name);
  const sitePass = verdict.blocked && paidFor(q.name, verdict);
  if (verdict.blocked && !pass && !sitePass) return block();

  let reply: Buffer;
  try { reply = await deps.upstream.resolve(q); } catch { return localReply(q, RCODE.SERVFAIL); }

  // Trackers hide behind innocent names: metrics.shop.example -> CNAME -> tracker.example
  let isAd = verdict.blocked;
  if (!verdict.allowed) {
    for (const name of cnameTargets(reply)) {
      const target = deps.blocklist.check(name);
      if (!target.blocked) continue;
      isAd = true;
      // A site pass covers the ad servers its name leads to, but nothing protective lists warn about.
      if (!pass && (target.fixed || !(sitePass || paidFor(name, target)))) return block();
    }
  }
  if (isAd) lowerTtls(reply, (ttl) => Math.min(ttl, ALLOWED_AD_TTL));
  return reply;
}

export async function startDns(host: string, port: number, deps: DnsDeps): Promise<{ port: number; close: () => void }> {
  const safeAnswer = (message: Buffer, client: string) =>
    answer(message, client, deps).catch((err) => { console.error("dns:", err); return null; });

  const udp = createSocket({ type: host.includes(":") ? "udp6" : "udp4", recvBufferSize: 1 << 20 });
  udp.on("message", async (message, from) => {
    const reply = await safeAnswer(message, plainIp(from.address));
    if (reply) udp.send(fitUdp(reply, parseQueryOr512(message)), from.port, from.address, () => {});
  });

  const tcp = createServer((socket: Socket) => {
    let data = Buffer.alloc(0);
    socket.setTimeout(10_000, () => socket.destroy());
    socket.on("error", () => socket.destroy());
    socket.on("data", async (chunk) => {
      data = Buffer.concat([data, chunk]);
      while (data.length >= 2 && data.length >= 2 + data.readUInt16BE(0)) {
        const message = data.subarray(2, 2 + data.readUInt16BE(0));
        data = data.subarray(2 + message.length);
        const reply = await safeAnswer(message, plainIp(socket.remoteAddress));
        if (reply && socket.writable) socket.write(withLength(reply));
        else socket.destroy();
      }
    });
  });
  tcp.maxConnections = 200;

  await new Promise<void>((resolve, reject) => { udp.once("error", reject); udp.bind(port, host, resolve); });
  const bound = udp.address().port;
  await new Promise<void>((resolve, reject) => { tcp.once("error", reject); tcp.listen(bound, host, resolve); });
  udp.on("error", (err) => console.error("dns udp:", err.message));
  tcp.on("error", (err) => console.error("dns tcp:", err.message));
  return { port: bound, close: () => { udp.close(); tcp.close(); } };
}

function parseQueryOr512(message: Buffer): Query {
  try { return parseQuery(message); } catch { return { maxUdp: 512 } as Query; }
}
