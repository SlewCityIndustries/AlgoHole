// Optional HTTPS interception: a private certificate authority that issues certificates for blocked domains
// on demand. Only used when HTTPS_INTERCEPT=true, and only works on devices where the CA was installed.
import "reflect-metadata";
import { randomBytes, webcrypto } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type SecureContext, createSecureContext } from "node:tls";
import * as x509 from "@peculiar/x509";

const EC = { name: "ECDSA", namedCurve: "P-256", hash: "SHA-256" };
const DAY = 86_400_000;
const crypto = webcrypto as unknown as Crypto;
x509.cryptoProvider.set(crypto);

const serial = () => `01${randomBytes(15).toString("hex")}`;
const pemKey = async (key: CryptoKey) => x509.PemConverter.encode(await crypto.subtle.exportKey("pkcs8", key), "PRIVATE KEY");

export class CertificateAuthority {
  #cert: x509.X509Certificate;
  #key: CryptoKey;
  #contexts = new Map<string, { context: Promise<SecureContext>; until: number }>();

  private constructor(cert: x509.X509Certificate, key: CryptoKey) { this.#cert = cert; this.#key = key; }

  get certificatePem(): string { return this.#cert.toString("pem"); }

  /** Load the CA from a folder, creating it the first time. The key never leaves that folder. */
  static async open(dir: string): Promise<CertificateAuthority> {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const certFile = join(dir, "ca.crt");
    const keyFile = join(dir, "ca.key");
    if (!existsSync(keyFile) || !existsSync(certFile)) {
      const keys = await crypto.subtle.generateKey(EC, true, ["sign", "verify"]) as CryptoKeyPair;
      const cert = await x509.X509CertificateGenerator.createSelfSigned({
        serialNumber: serial(),
        name: `CN=AlgoHole local CA ${randomBytes(3).toString("hex")}`,
        notBefore: new Date(Date.now() - DAY),
        notAfter: new Date(Date.now() + 5 * 365 * DAY),
        signingAlgorithm: EC,
        keys,
        extensions: [
          new x509.BasicConstraintsExtension(true, 0, true),
          new x509.KeyUsagesExtension(x509.KeyUsageFlags.keyCertSign | x509.KeyUsageFlags.cRLSign, true),
          await x509.SubjectKeyIdentifierExtension.create(keys.publicKey, false, crypto),
        ],
      }, crypto);
      writeFileSync(keyFile, await pemKey(keys.privateKey), { mode: 0o600 });
      writeFileSync(certFile, cert.toString("pem"));
    }
    const key = await crypto.subtle.importKey("pkcs8", x509.PemConverter.decodeFirst(readFileSync(keyFile, "utf8")), EC, false, ["sign"]);
    return new CertificateAuthority(new x509.X509Certificate(readFileSync(certFile, "utf8")), key);
  }

  contextFor(domain: string): Promise<SecureContext> {
    const known = this.#contexts.get(domain);
    if (known && known.until > Date.now()) return known.context;
    if (this.#contexts.size > 2000) this.#contexts.clear();
    const context = this.#issue(domain);
    this.#contexts.set(domain, { context, until: Date.now() + 20 * DAY });
    context.catch(() => this.#contexts.delete(domain));
    return context;
  }

  async #issue(domain: string): Promise<SecureContext> {
    const keys = await crypto.subtle.generateKey(EC, true, ["sign", "verify"]) as CryptoKeyPair;
    const cert = await x509.X509CertificateGenerator.create({
      serialNumber: serial(),
      subject: "CN=AlgoHole", // the domain goes in the SAN below; names over 64 characters do not fit here
      issuer: this.#cert.subject,
      notBefore: new Date(Date.now() - DAY),
      notAfter: new Date(Date.now() + 30 * DAY),
      signingAlgorithm: EC,
      publicKey: keys.publicKey,
      signingKey: this.#key,
      extensions: [
        new x509.BasicConstraintsExtension(false, undefined, true),
        new x509.KeyUsagesExtension(x509.KeyUsageFlags.digitalSignature, true),
        new x509.ExtendedKeyUsageExtension([x509.ExtendedKeyUsage.serverAuth]),
        new x509.SubjectAlternativeNameExtension([{ type: "dns", value: domain }]),
        await x509.AuthorityKeyIdentifierExtension.create(this.#cert.publicKey, false, crypto),
      ],
    }, crypto);
    return createSecureContext({ key: await pemKey(keys.privateKey), cert: cert.toString("pem") + "\n" + this.certificatePem });
  }
}
