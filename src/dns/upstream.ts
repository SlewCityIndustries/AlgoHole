// Forwards ordinary queries to real DNS servers, with failover and a cache.
import { randomInt } from "node:crypto";
import { createSocket } from "node:dgram";
import { connect, isIP } from "node:net";
import { type Query, RCODE, TYPE, isTruncated, localReply, rcodeOf, records, upstreamQuery } from "./wire.ts";

const TIMEOUT_MS = 2000;
const MAX_CACHE = 10_000;
const MAX_TTL = 3600;

function overUdp(server: string, port: number, query: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    // A new socket per query gives each one an unpredictable port, which makes forged replies impractical.
    const socket = createSocket(isIP(server) === 6 ? "udp6" : "udp4");
    const finish = (fn: () => void) => { clearTimeout(timer); socket.close(); fn(); };
    const timer = setTimeout(() => finish(() => reject(new Error("timed out"))), TIMEOUT_MS);
    socket.on("error", (err) => finish(() => reject(err)));
    socket.on("message", (reply) => {
      if (isReplyTo(query, reply)) finish(() => resolve(reply));
    });
    socket.connect(port, server, () => socket.send(query));
  });
}

function overTcp(server: string, port: number, query: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: server, port, timeout: TIMEOUT_MS });
    let data = Buffer.alloc(0);
    const stop = (err: Error) => { socket.destroy(); reject(err); };
    socket.on("connect", () => socket.write(withLength(query)));
    socket.on("timeout", () => stop(new Error("timed out")));
    socket.on("error", stop);
    socket.on("close", () => reject(new Error("closed early")));
    socket.on("data", (chunk) => {
      data = Buffer.concat([data, chunk]);
      if (data.length < 2 || data.length < 2 + data.readUInt16BE(0)) return;
      const reply = data.subarray(2, 2 + data.readUInt16BE(0));
      if (!isReplyTo(query, reply)) return stop(new Error("reply does not match"));
      resolve(Buffer.from(reply));
      socket.destroy();
    });
  });
}

async function overHttps(url: string, query: Buffer): Promise<Buffer> {
  const res = await fetch(url, {
    method: "POST", body: new Uint8Array(query), signal: AbortSignal.timeout(TIMEOUT_MS + 1000),
    headers: { "content-type": "application/dns-message", accept: "application/dns-message" },
  });
  if (!res.ok) throw new Error(`status ${res.status}`);
  const reply = Buffer.from(await res.arrayBuffer());
  if (!isReplyTo(query, reply)) throw new Error("reply does not match");
  return reply;
}

export function withLength(message: Buffer): Buffer {
  const length = Buffer.alloc(2);
  length.writeUInt16BE(message.length);
  return Buffer.concat([length, message]);
}

function isReplyTo(query: Buffer, reply: Buffer): boolean {
  if (reply.length < 12 || reply.readUInt16BE(0) !== query.readUInt16BE(0) || !(reply[2]! & 0x80)) return false;
  // Everything up to the end of the name must match; compare without regard to capitals.
  let end = 12;
  while (query[end]) end += query[end]! + 1;
  end += 5;
  return reply.toString("latin1", 12, end).toLowerCase() === query.toString("latin1", 12, end).toLowerCase();
}

export class Upstream {
  #servers: string[];
  #preferred = 0;
  #cache = new Map<string, { reply: Buffer; storedAt: number; ttl: number }>();
  #inFlight = new Map<string, Promise<Buffer>>();
  lastError: string | null = null;

  /** @param servers "1.1.1.1", "10.0.0.1#5353", or "https://1.1.1.1/dns-query" for encrypted lookups */
  constructor(servers: string[]) {
    if (!servers.length) throw new Error("UPSTREAM_DNS needs at least one server");
    for (const s of servers) {
      if (!s.startsWith("https://") && !isIP(s.split("#")[0]!)) throw new Error(`UPSTREAM_DNS: "${s}" is neither an IP address nor an https:// address`);
    }
    this.#servers = servers;
  }

  /** The upstream reply, with the client's id and question put back. Throws if no server answers. */
  async resolve(q: Query): Promise<Buffer> {
    const key = [q.name, q.type, q.class, q.edns, q.dnssec, q.checkingDisabled].join("|");
    const hit = this.#cache.get(key);
    if (hit) {
      const age = Math.floor((Date.now() - hit.storedAt) / 1000);
      if (age < hit.ttl) return personalise(hit.reply, q, age);
      this.#cache.delete(key);
    }
    let pending = this.#inFlight.get(key);
    if (!pending) {
      pending = this.#ask(q).finally(() => this.#inFlight.delete(key));
      this.#inFlight.set(key, pending);
      pending.then((reply) => this.#remember(key, reply)).catch(() => {});
    }
    return personalise(await pending, q, 0);
  }

  async #ask(q: Query): Promise<Buffer> {
    const query = upstreamQuery(q, randomInt(0x10000));
    let servfail: Buffer | undefined;
    for (let i = 0; i < this.#servers.length; i++) {
      const index = (this.#preferred + i) % this.#servers.length;
      const server = this.#servers[index]!;
      try {
        let reply: Buffer;
        if (server.startsWith("https://")) reply = await overHttps(server, query);
        else {
          const [ip, port] = server.split("#");
          reply = await overUdp(ip!, Number(port ?? 53), query);
          if (isTruncated(reply)) reply = await overTcp(ip!, Number(port ?? 53), query);
        }
        records(reply); // throws if malformed
        if (rcodeOf(reply) === RCODE.SERVFAIL) { servfail = reply; continue; }
        this.#preferred = index;
        this.lastError = null;
        return reply;
      } catch (err) {
        this.lastError = `${server}: ${(err as Error).message}`;
      }
    }
    if (servfail) return servfail;
    throw new Error(this.lastError ?? "no upstream answered");
  }

  #remember(key: string, reply: Buffer): void {
    const rcode = rcodeOf(reply);
    if (rcode !== RCODE.NOERROR && rcode !== RCODE.NXDOMAIN) return;
    const ttls = records(reply).filter((r) => r.type !== TYPE.OPT).map((r) => {
      // "No such name" is remembered for the time in the last field of the SOA record (RFC 2308)
      if (r.type !== TYPE.SOA) return r.ttl;
      const end = r.dataAt + reply.readUInt16BE(r.dataAt - 2);
      return Math.min(r.ttl, reply.readUInt32BE(end - 4));
    });
    const ttl = Math.min(MAX_TTL, ...ttls);
    if (!ttls.length || ttl <= 0) return;
    if (this.#cache.size >= MAX_CACHE) this.#cache.delete(this.#cache.keys().next().value!);
    this.#cache.set(key, { reply, storedAt: Date.now(), ttl });
  }
}

function personalise(reply: Buffer, q: Query, age: number): Buffer {
  const out = Buffer.from(reply);
  out.writeUInt16BE(q.id, 0);
  q.question.copy(out, 12);
  if (age) lowerTtls(out, (ttl) => Math.max(0, ttl - age));
  return out;
}

export function lowerTtls(reply: Buffer, change: (ttl: number) => number): void {
  for (const r of records(reply)) if (r.type !== TYPE.OPT) reply.writeUInt32BE(change(r.ttl), r.ttlAt);
}

/** Over UDP a reply that is too big is replaced by "ask again over TCP". */
export function fitUdp(reply: Buffer, q: Query): Buffer {
  return reply.length <= q.maxUdp ? reply : localReply(q, RCODE.NOERROR, [], 0, true);
}
