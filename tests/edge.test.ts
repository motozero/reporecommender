// Unit tests for the edge controls: which hosts are protected, the Turnstile
// pass (an ES256 JWT), Cloudflare Access JWT verification, and the gcp. API's
// CORS and daily cap. They run
// offline with keys generated here and a stubbed fetch.
//
// Run: npm test

import { beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  PASS_TTL_SECONDS,
  TURNSTILE_ACTION,
  allowedOrigin,
  b64url,
  bearerToken,
  checkPass,
  handleVerify,
  issuePass,
  onProtectedHost,
  openApiCors,
  openQuota,
  preflight,
  requirePass,
  resetAccessKeyCache,
  verifyAccessJwt,
  initials,
  maskEmail,
  type EdgeEnv,
} from "../src/edge.ts";

const enc = new TextEncoder();
const b64json = (o: unknown) => b64url(enc.encode(JSON.stringify(o)));

async function newPassJwk(kid = "rr-pass-test"): Promise<string> {
  const { privateKey } = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  return JSON.stringify({ ...(await crypto.subtle.exportKey("jwk", privateKey)), kid });
}

async function makeEnv(overrides: Partial<EdgeEnv> = {}): Promise<EdgeEnv> {
  return {
    PROTECTED_HOST: "reporecommender.com,c.reporecommender.com",
    CORS_ORIGINS: "https://gcp.reporecommender.com",
    TURNSTILE_SITE_KEY: "site-key",
    TURNSTILE_SECRET: "turnstile-secret",
    PASS_SIGNING_JWK: await newPassJwk(),
    ACCESS_TEAM_DOMAIN: "team.cloudflareaccess.com",
    ACCESS_AUD: "aud-123",
    ...overrides,
  };
}

function apiRequest(headers: Record<string, string> = {}, body?: string): Request {
  return new Request("https://c.reporecommender.com/api/chat", { method: "POST", headers, body });
}

describe("CORS", () => {
  it("allows only the configured origin", async () => {
    const env = await makeEnv();
    assert.equal(allowedOrigin(apiRequest({ origin: "https://gcp.reporecommender.com" }), env), "https://gcp.reporecommender.com");
    assert.equal(allowedOrigin(apiRequest({ origin: "https://evil.example" }), env), null);
    assert.equal(allowedOrigin(apiRequest(), env), null);
  });

  it("answers preflight for gcp. and refuses other origins", async () => {
    const env = await makeEnv();
    const ok = preflight(apiRequest({ origin: "https://gcp.reporecommender.com" }), env);
    assert.equal(ok.status, 204);
    assert.equal(ok.headers.get("access-control-allow-origin"), "https://gcp.reporecommender.com");
    assert.match(ok.headers.get("access-control-allow-headers") ?? "", /authorization/);
    assert.equal(preflight(apiRequest({ origin: "https://evil.example" }), env).status, 403);
  });
});

describe("open API CORS on the gcp. API Worker", () => {
  const openRequest = (path: string, method: string, headers: Record<string, string> = {}) =>
    new Request("https://reporecommender-gcp.let-s-go-christo.workers.dev" + path, { method, headers, body: method === "POST" ? "{}" : undefined });
  const routed = () => {
    const calls: string[] = [];
    const next = async () => {
      calls.push("route");
      return Response.json({ ok: true });
    };
    return { calls, next };
  };

  it("adds CORS for gcp. and answers its preflight without routing", async () => {
    const env = await makeEnv();
    const post = openRequest("/api/chat", "POST", { origin: "https://gcp.reporecommender.com" });
    const a = routed();
    const res = await openApiCors(post, new URL(post.url), env, a.next);
    assert.deepEqual(a.calls, ["route"]);
    assert.equal(res.headers.get("access-control-allow-origin"), "https://gcp.reporecommender.com");
    assert.equal(res.headers.get("vary"), "Origin");

    const options = openRequest("/api/chat", "OPTIONS", { origin: "https://gcp.reporecommender.com" });
    const b = routed();
    const pre = await openApiCors(options, new URL(options.url), env, b.next);
    assert.equal(pre.status, 204);
    assert.deepEqual(b.calls, []);
  });

  it("leaves every other caller exactly as before", async () => {
    const env = await makeEnv();
    const cases = [
      openRequest("/api/chat", "POST"),
      openRequest("/api/chat", "POST", { origin: "https://evil.example" }),
      openRequest("/api/chat", "OPTIONS", { origin: "https://evil.example" }),
      openRequest("/mcp", "POST", { origin: "https://gcp.reporecommender.com" }),
    ];
    for (const req of cases) {
      const r = routed();
      const res = await openApiCors(req, new URL(req.url), env, r.next);
      assert.deepEqual(r.calls, ["route"], `${req.method} ${req.url}`);
      assert.equal(res.headers.get("access-control-allow-origin"), null);
    }
  });
});

describe("protected hosts", () => {
  it("covers production and the c. rollback, and nothing else", async () => {
    const env = await makeEnv();
    for (const host of ["reporecommender.com", "c.reporecommender.com"]) assert.ok(onProtectedHost(new URL(`https://${host}/api/chat`), env), host);
    for (const host of ["gcp.reporecommender.com", "g.reporecommender.com", "reporecommender-gcp.let-s-go-christo.workers.dev", "localhost"]) {
      assert.equal(onProtectedHost(new URL(`https://${host}/api/chat`), env), false, host);
    }
    assert.equal(onProtectedHost(new URL("https://reporecommender.com/"), { PROTECTED_HOST: undefined }), false);
  });
});

describe("daily cap on the gcp. API", () => {
  const fakeDb = (rows: Array<number | Error>) => {
    const seen: unknown[][] = [];
    const db = {
      prepare: (_sql: string) => ({
        bind: (...values: unknown[]) => ({
          first: async () => {
            seen.push(values);
            const next = rows.shift();
            if (next instanceof Error) throw next;
            return { calls: next };
          },
        }),
      }),
    };
    return { db, seen };
  };

  it("does nothing in production, where no cap is set", async () => {
    const { db, seen } = fakeDb([1]);
    assert.equal(await openQuota({}, db), null);
    assert.equal(seen.length, 0);
  });

  it("counts per UTC day and answers 429 past the limit", async () => {
    const { db, seen } = fakeDb([2, 3]);
    const env = { OPEN_DAILY_LIMIT: "2" };
    const now = new Date("2026-12-01T23:59:00Z");
    assert.equal(await openQuota(env, db, now), null);
    const over = await openQuota(env, db, now);
    assert.equal(over?.status, 429);
    assert.match(String(((await over!.json()) as { error: string }).error), /2 searches and chats/);
    assert.deepEqual(seen, [["2026-12-01"], ["2026-12-01"]]);
  });

  it("fails closed when it cannot count", async () => {
    const env = { OPEN_DAILY_LIMIT: "100" };
    assert.equal((await openQuota(env, undefined))?.status, 503);
    assert.equal((await openQuota({ OPEN_DAILY_LIMIT: "lots" }, fakeDb([1]).db))?.status, 503);
    assert.equal((await openQuota(env, fakeDb([new Error("no table")]).db))?.status, 503);
  });
});

describe("pass", () => {
  it("issues an ES256 JWT that verifies, with a unique subject per pass", async () => {
    const env = await makeEnv();
    const a = await issuePass(env, "c.reporecommender.com");
    const b = await issuePass(env, "c.reporecommender.com");
    const claims = await checkPass(a.pass, env);
    assert.ok(claims);
    assert.equal(claims.iss, "https://reporecommender.com");
    assert.equal(claims.aud, "reporecommender-api");
    assert.equal(claims.solved_on, "c.reporecommender.com");
    assert.match(String(claims.sub), /^[0-9a-f-]{36}$/);
    assert.notEqual(claims.sub, (await checkPass(b.pass, env))?.sub);
    const header = JSON.parse(atob(a.pass.split(".")[0]!.replace(/-/g, "+").replace(/_/g, "/")));
    assert.deepEqual(header, { alg: "ES256", typ: "JWT", kid: "rr-pass-test" });
    assert.ok(Math.abs(a.expiresAt - (Date.now() + PASS_TTL_SECONDS * 1000)) < 5000);
  });

  it("rejects expired, tampered, foreign-key and unsigned passes", async () => {
    const env = await makeEnv();
    const { pass } = await issuePass(env, "c.reporecommender.com");
    assert.equal(await checkPass(pass, env, Date.now() + (PASS_TTL_SECONDS + 5) * 1000), null);

    const [h, p, s] = pass.split(".");
    const claims = JSON.parse(atob(p!.replace(/-/g, "+").replace(/_/g, "/")));
    const longer = b64json({ ...claims, exp: claims.exp + 86400 });
    assert.equal(await checkPass(`${h}.${longer}.${s}`, env), null);

    // Same kid, different key: a pass minted by someone else.
    const other = await issuePass({ ...env, PASS_SIGNING_JWK: await newPassJwk() }, "c.reporecommender.com");
    assert.equal(await checkPass(other.pass, env), null);

    assert.equal(await checkPass(`${b64json({ alg: "none", kid: "rr-pass-test" })}.${p}.x`, env), null);
    assert.equal(await checkPass("not-a-jwt", env), null);
    assert.equal(await checkPass(null, env), null);
  });

  it("reads only Bearer tokens from the Authorization header", () => {
    assert.equal(bearerToken(apiRequest({ authorization: "Bearer abc.def.ghi" })), "abc.def.ghi");
    assert.equal(bearerToken(apiRequest({ authorization: "bearer abc" })), "abc");
    assert.equal(bearerToken(apiRequest({ authorization: "Basic abc" })), null);
    assert.equal(bearerToken(apiRequest()), null);
  });

  it("requirePass answers 401 without a pass, lets a valid one through, 503 when unconfigured", async () => {
    const env = await makeEnv();
    const denied = await requirePass(apiRequest(), env);
    assert.equal(denied?.status, 401);
    assert.equal(((await denied!.json()) as { error: string }).error, "turnstile_required");
    const { pass } = await issuePass(env, "c.reporecommender.com");
    assert.equal(await requirePass(apiRequest({ authorization: `Bearer ${pass}` }), env), null);
    assert.equal((await requirePass(apiRequest(), { ...env, PASS_SIGNING_JWK: undefined }))?.status, 503);
  });
});

describe("POST /api/verify", () => {
  type Seen = { secret?: string; response?: string; remoteip?: string };
  const siteverify =
    (result: Record<string, unknown>, seen: Seen = {}): typeof fetch =>
    async (_url, init) => {
      const form = init?.body as FormData;
      seen.secret = String(form.get("secret"));
      seen.response = String(form.get("response"));
      seen.remoteip = String(form.get("remoteip"));
      return Response.json(result);
    };
  const verifyRequest = (body: unknown) =>
    new Request("https://c.reporecommender.com/api/verify", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.7" },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });

  it("trades a good token solved on c. for a pass", async () => {
    const env = await makeEnv();
    const seen: Seen = {};
    const res = await handleVerify(
      verifyRequest({ turnstileToken: "tok" }),
      env,
      siteverify({ success: true, hostname: "c.reporecommender.com", action: TURNSTILE_ACTION }, seen),
    );
    assert.equal(res.status, 200);
    assert.deepEqual(seen, { secret: "turnstile-secret", response: "tok", remoteip: "203.0.113.7" });
    const { pass } = (await res.json()) as { pass: string };
    assert.equal((await checkPass(pass, env))?.solved_on, "c.reporecommender.com");
  });

  it("trades a token solved on production too", async () => {
    const env = await makeEnv();
    const ok = siteverify({ success: true, hostname: "reporecommender.com", action: TURNSTILE_ACTION });
    const res = await handleVerify(verifyRequest({ turnstileToken: "tok" }), env, ok);
    assert.equal(res.status, 200);
    const { pass } = (await res.json()) as { pass: string };
    assert.equal((await checkPass(pass, env))?.solved_on, "reporecommender.com");
  });

  it("refuses tokens that failed, came from another host (gcp. included), or another action", async () => {
    const env = await makeEnv();
    const cases = [
      { success: false, "error-codes": ["invalid-input-response"] },
      { success: true, hostname: "evil.example", action: TURNSTILE_ACTION },
      { success: true, hostname: "g.reporecommender.com", action: TURNSTILE_ACTION },
      { success: true, hostname: "gcp.reporecommender.com", action: TURNSTILE_ACTION },
      { success: true, hostname: "c.reporecommender.com", action: "login" },
    ];
    for (const result of cases) {
      const res = await handleVerify(verifyRequest({ turnstileToken: "tok" }), env, siteverify(result));
      assert.equal(res.status, 403, JSON.stringify(result));
    }
  });

  it("validates the body and survives a Turnstile outage", async () => {
    const env = await makeEnv();
    const ok = siteverify({ success: true, hostname: "c.reporecommender.com", action: TURNSTILE_ACTION });
    assert.equal((await handleVerify(verifyRequest({}), env, ok)).status, 400);
    assert.equal((await handleVerify(verifyRequest("not json"), env, ok)).status, 400);
    const down: typeof fetch = async () => {
      throw new Error("network");
    };
    assert.equal((await handleVerify(verifyRequest({ turnstileToken: "tok" }), env, down)).status, 502);
    assert.equal((await handleVerify(verifyRequest({ turnstileToken: "tok" }), { ...env, TURNSTILE_SECRET: undefined }, ok)).status, 503);
  });
});

describe("Cloudflare Access JWT", () => {
  const team = "team.cloudflareaccess.com";
  const rsa = { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" };
  let signer: CryptoKeyPair;
  let attacker: CryptoKeyPair;
  let certs: typeof fetch;

  beforeEach(async () => {
    resetAccessKeyCache();
    signer = (await crypto.subtle.generateKey(rsa, true, ["sign", "verify"])) as CryptoKeyPair;
    attacker = (await crypto.subtle.generateKey(rsa, true, ["sign", "verify"])) as CryptoKeyPair;
    const jwk = { ...(await crypto.subtle.exportKey("jwk", signer.publicKey)), kid: "k1", alg: "RS256", use: "sig" };
    certs = async (url) => {
      assert.equal(String(url), `https://${team}/cdn-cgi/access/certs`);
      return Response.json({ keys: [jwk] });
    };
  });

  async function accessToken(claims: Record<string, unknown>, key = signer.privateKey, kid = "k1"): Promise<string> {
    const input = `${b64json({ alg: "RS256", kid, typ: "JWT" })}.${b64json(claims)}`;
    const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, enc.encode(input));
    return `${input}.${b64url(sig)}`;
  }

  const now = Math.floor(Date.now() / 1000);
  const good = { aud: ["aud-123"], iss: `https://${team}`, email: "someone@cloudflare.com", sub: "u1", iat: now, exp: now + 3600 };
  const adminRequest = (headers: Record<string, string>) => new Request("https://c.reporecommender.com/admin", { headers });

  it("accepts a token signed by the team key, from the header or the cookie", async () => {
    const env = await makeEnv();
    const token = await accessToken(good);
    assert.equal((await verifyAccessJwt(adminRequest({ "cf-access-jwt-assertion": token }), env, certs))?.email, "someone@cloudflare.com");
    assert.equal((await verifyAccessJwt(adminRequest({ cookie: `a=b; CF_Authorization=${token}` }), env, certs))?.email, "someone@cloudflare.com");
  });

  it("rejects the wrong audience, issuer, expiry, key, kid or a missing token", async () => {
    const env = await makeEnv();
    const bad = [
      await accessToken({ ...good, aud: ["some-other-app"] }),
      await accessToken({ ...good, iss: "https://evil.cloudflareaccess.com" }),
      await accessToken({ ...good, exp: now - 10 }),
      await accessToken(good, attacker.privateKey),
      await accessToken(good, signer.privateKey, "k2"),
      await accessToken({ ...good, email: undefined }),
    ];
    for (const token of bad) {
      assert.equal(await verifyAccessJwt(adminRequest({ "cf-access-jwt-assertion": token }), env, certs), null);
    }
    assert.equal(await verifyAccessJwt(adminRequest({}), env, certs), null);
  });
});

describe("admin masking on the demo host", () => {
  it("masks emails and names", () => {
    assert.equal(maskEmail("jane.doe@example.com"), "j***@***.com");
    assert.equal(maskEmail("no-at-sign"), "(hidden)");
    assert.equal(maskEmail(""), "");
    assert.equal(initials("Jane Q  Doe"), "J. Q. D.");
  });
});
