// Makes the key pair for WAF payload logging on c.reporecommender.com.
//
// When a managed WAF rule matches, Cloudflare encrypts the matched part of the
// request with the public key before logging it. Only the private key can read
// it, and Cloudflare never has that key. Same format as Cloudflare's
// matched-data-cli (X25519, base64).
//
//   node scripts/new-payload-key.mjs
//
// Writes:
//   cloudflare/payload-logging.private.json   private key. Gitignored. Move it
//                                             into your password manager.
//   cloudflare/payload-logging.public.txt     public key. Safe to share. This is
//                                             what goes into the WAF config.
// Prints only the public key. Refuses to overwrite an existing private key.
import { generateKeyPairSync } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";

const privPath = new URL("../cloudflare/payload-logging.private.json", import.meta.url);
const pubPath = new URL("../cloudflare/payload-logging.public.txt", import.meta.url);
if (existsSync(privPath)) {
  console.error("cloudflare/payload-logging.private.json already exists. Move it somewhere safe first if you really want a new key.");
  process.exit(1);
}

const { publicKey, privateKey } = generateKeyPairSync("x25519");
const b64 = (b64url) => Buffer.from(b64url, "base64url").toString("base64");
const pub = b64(publicKey.export({ format: "jwk" }).x);
const priv = b64(privateKey.export({ format: "jwk" }).d);

writeFileSync(privPath, JSON.stringify({ private_key: priv, public_key: pub }, null, 2) + "\n", { mode: 0o600 });
writeFileSync(pubPath, pub + "\n");
console.log(`Payload logging public key: ${pub}`);
console.log("Private key saved to cloudflare/payload-logging.private.json (gitignored). Move it into your password manager.");
