// Makes the ES256 key pair that signs the Turnstile pass on c.reporecommender.com.
//
//   node scripts/new-pass-key.mjs
//
// Writes:
//   cloudflare/pass-signing.private.json   private key. Gitignored. Load it into the
//                                          Worker, then delete it:
//     npx wrangler secret put PASS_SIGNING_JWK < cloudflare/pass-signing.private.json
//     rm cloudflare/pass-signing.private.json
//   cloudflare/pass-key.public.json        public key (JWKS). Safe to share. This
//                                          is the key API Shield JWT validation
//                                          uses to check passes at the edge.
//
// Running it again rotates the key. Passes signed with the old key stop working
// and visitors solve Turnstile once more. Upload the new public key to the API
// Shield token configuration at the same time (see cloudflare/README.md).
import { webcrypto } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";

const privPath = new URL("../cloudflare/pass-signing.private.json", import.meta.url);
const pubPath = new URL("../cloudflare/pass-key.public.json", import.meta.url);
if (existsSync(privPath)) {
  console.error("cloudflare/pass-signing.private.json already exists. Load it with wrangler and delete it, or move it, before making a new one.");
  process.exit(1);
}

const { subtle } = webcrypto;
const kid = `rr-pass-${new Date().toISOString().slice(0, 10)}-${Math.random().toString(36).slice(2, 6)}`;
const { privateKey, publicKey } = await subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
const clean = ({ key_ops, ext, ...jwk }) => ({ ...jwk, kid, alg: "ES256", use: "sig" });

writeFileSync(privPath, JSON.stringify(clean(await subtle.exportKey("jwk", privateKey))), { mode: 0o600 });
writeFileSync(pubPath, JSON.stringify({ keys: [clean(await subtle.exportKey("jwk", publicKey))] }, null, 2) + "\n");
console.log(`Made pass signing key ${kid}.`);
console.log("Public key: cloudflare/pass-key.public.json");
console.log("Private key: cloudflare/pass-signing.private.json (gitignored). Load it into the Worker, then delete it:");
console.log("  npx wrangler secret put PASS_SIGNING_JWK < cloudflare/pass-signing.private.json");
console.log("  rm cloudflare/pass-signing.private.json");
