// Reads the host name a device announces when it opens an HTTPS connection. This part of the connection is
// not encrypted, so no certificate is needed.

/** The host name, null if there is none, or undefined if more data is needed. */
export function readSni(buf: Buffer): string | null | undefined {
  try {
    if (buf.length < 5) return undefined;
    if (buf[0] !== 22) return null;                              // not a TLS handshake
    // The greeting can be split over several TLS records: join their contents.
    const parts: Buffer[] = [];
    for (let at = 0; at + 5 <= buf.length && buf[at] === 22; at += 5 + buf.readUInt16BE(at + 3)) {
      parts.push(buf.subarray(at + 5, at + 5 + buf.readUInt16BE(at + 3)));
    }
    const hello = Buffer.concat(parts);
    if (hello.length < 4) return undefined;
    if (hello[0] !== 1) return null;                             // not a ClientHello
    if (hello.length < 4 + hello.readUIntBE(1, 3)) return undefined;
    let at = 4 + 2 + 32;                                         // header, version, random
    at += 1 + hello.readUInt8(at);                               // session id
    at += 2 + hello.readUInt16BE(at);                            // cipher suites
    at += 1 + hello.readUInt8(at);                               // compression
    const end = at + 2 + hello.readUInt16BE(at);
    at += 2;
    while (at + 4 <= end) {
      const type = hello.readUInt16BE(at);
      const length = hello.readUInt16BE(at + 2);
      if (type === 0) {
        const nameLength = hello.readUInt16BE(at + 7);
        return hello.toString("latin1", at + 9, at + 9 + nameLength).toLowerCase();
      }
      at += 4 + length;
    }
    return null;
  } catch { return null; }
}
