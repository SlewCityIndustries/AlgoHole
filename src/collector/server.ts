// The sinkhole web server. Blocked domains lead here; it records what the device tried to send, answers with
// something harmless, and never contacts the real ad server.
import { type IncomingMessage, type ServerResponse, createServer } from "node:http";
import { createServer as createHttps } from "node:https";
import { type Socket, createServer as createTcp } from "node:net";
import { plainIp } from "../shared/config.ts";
import type { EventRow } from "../shared/db.ts";
import type { CertificateAuthority } from "./ca.ts";
import { readSni } from "./sni.ts";

const SNIPPET = 4096;               // bytes of a request body that are kept
const MAX_BODY = 1024 * 1024;       // bytes read before hanging up
const PIXEL = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");

type Captured = Partial<EventRow> & Pick<EventRow, "kind" | "client" | "domain">;

export interface CollectorDeps {
  record: (event: Captured) => void;
  /** Was this name blocked by the DNS service? Everything else is ignored. */
  isBlocked: (domain: string) => boolean;
  ca: CertificateAuthority | null;
}

export function snippet(body: Buffer): string | null {
  if (!body.length) return null;
  const part = body.subarray(0, SNIPPET);
  const text = part.toString("utf8");
  // A cut-off character at the end is fine; control characters or many bad ones mean it is not text.
  const bad = text.slice(0, -1).match(/[\u0000-\u0008\u000e-\u001f\ufffd]/g)?.length ?? 0;
  return bad ? `base64:${part.toString("base64")}` : text;
}

function describe(req: IncomingMessage, domain: string, body: Buffer, size: number): Captured {
  const url = new URL(req.url ?? "/", "http://x");
  const headers: [string, string][] = [];
  const cookies: [string, string][] = [];
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    const name = req.rawHeaders[i]!.toLowerCase();
    const value = req.rawHeaders[i + 1]!;
    if (name !== "cookie") { headers.push([name, value]); continue; }
    for (const pair of value.split(/;\s*/)) {
      const eq = pair.indexOf("=");
      if (pair) cookies.push(eq < 0 ? ["", pair] : [pair.slice(0, eq), pair.slice(eq + 1)]);
    }
  }
  return {
    kind: "http", client: plainIp(req.socket.remoteAddress), domain, method: req.method ?? "GET", path: url.pathname,
    query: JSON.stringify([...url.searchParams]), headers: JSON.stringify(headers), cookies: JSON.stringify(cookies),
    body: snippet(body), body_bytes: size,
  };
}

/** An empty answer of the type the page asked for, so that fewer sites notice or break. */
function reply(req: IncomingMessage, res: ServerResponse): void {
  const origin = req.headers.origin;
  res.setHeader("cache-control", "no-store");
  res.setHeader("access-control-allow-origin", origin ?? "*");
  if (origin) res.setHeader("access-control-allow-credentials", "true");
  if (req.method === "OPTIONS") {
    // Say yes to the browser's preliminary question, otherwise it never sends the request itself.
    res.setHeader("access-control-allow-methods", req.headers["access-control-request-method"] ?? "GET, POST");
    if (req.headers["access-control-request-headers"]) res.setHeader("access-control-allow-headers", req.headers["access-control-request-headers"]);
    res.setHeader("access-control-allow-private-network", "true");
    res.writeHead(204).end();
    return;
  }
  const want = String(req.headers["sec-fetch-dest"] ?? "");
  const path = (req.url ?? "").split("?")[0]!;
  const send = (type: string, body: string | Buffer) => { res.setHeader("content-type", type); res.writeHead(200).end(body); };
  if (want === "script" || (!want && path.endsWith(".js"))) send("text/javascript", "");
  else if (want === "style") send("text/css", "");
  else if (want === "image" || (!want && (/\.(gif|png|jpe?g|webp)$/.test(path) || req.headers.accept?.startsWith("image/")))) send("image/gif", PIXEL);
  else if (want === "document" || want === "iframe") send("text/html", "<!doctype html><title>Blocked</title>");
  else res.writeHead(204).end();
}

export function createCollector(deps: CollectorDeps) {
  const handle = (req: IncomingMessage, res: ServerResponse) => {
    const domain = (req.headers.host ?? "").replace(/:\d+$/, "").toLowerCase();
    if (domain === "health.algohole") { res.writeHead(200).end("ok"); return; }
    if (!deps.isBlocked(domain)) { res.writeHead(404).end(); return; }
    const kept: Buffer[] = [];
    let size = 0;
    let keptBytes = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (keptBytes < SNIPPET) { kept.push(chunk); keptBytes += chunk.length; }
      if (size > MAX_BODY) finish();
    });
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      // The browser's preliminary question carries no data of its own, so it is not kept.
      if (req.method !== "OPTIONS") {
        try { deps.record(describe(req, domain, Buffer.concat(kept), size)); } catch (err) { console.error("collector:", (err as Error).message); }
      }
      if (size > MAX_BODY) { req.destroy(); return; }
      reply(req, res);
    };
    req.on("end", finish);
    req.on("error", () => {});
  };

  const limits = { requestTimeout: 20_000, headersTimeout: 10_000, keepAliveTimeout: 5_000 };
  const http = createServer(limits, handle);

  const { ca } = deps;
  const tlsAttempts = new WeakMap<object, Captured>();
  const inner = ca && createHttps({
    ...limits,
    SNICallback: (name, done) => {
      // The CA must never vouch for a site that is not being blocked.
      if (!deps.isBlocked(name.toLowerCase())) { done(new Error("not a blocked name")); return; }
      ca.contextFor(name.toLowerCase()).then((context) => done(null, context), done);
    },
  }, handle);
  const recordTls = (attempt: Captured) => {
    try { deps.record(attempt); } catch (err) { console.error("collector:", (err as Error).message); }
  };

  const https = createTcp((socket) => {
    let data = Buffer.alloc(0);
    socket.setTimeout(10_000, () => socket.destroy());
    socket.on("error", () => socket.destroy());
    const read = (chunk: Buffer) => {
      data = Buffer.concat([data, chunk]);
      const name = readSni(data);
      if (name === undefined && data.length < 65_536) return;
      socket.off("data", read);
      if (!name || !deps.isBlocked(name)) { socket.resetAndDestroy(); return; }
      // Taken now, because the address is gone once the connection has closed.
      const attempt: Captured = { kind: "tls", client: plainIp(socket.remoteAddress), domain: name };
      if (!inner) {
        recordTls(attempt);
        socket.resetAndDestroy();   // fail at once, so the page does not wait
        return;
      }
      // Put the bytes back and let the HTTPS server start from the beginning.
      socket.pause();
      socket.setTimeout(0);
      socket.unshift(data);
      tlsAttempts.set(socket, attempt);
      inner.emit("connection", socket);
    };
    socket.on("data", read);
  });
  // The device does not trust the CA: the request stays unknown, but the attempt can still be logged.
  inner?.on("tlsClientError", (_err, tlsSocket) => {
    const socket = (tlsSocket as unknown as { _parent?: Socket })._parent;
    const attempt = socket && tlsAttempts.get(socket);
    if (attempt) recordTls(attempt);
  });
  for (const s of [http, https]) s.maxConnections = 1000;
  return { http, https };
}
