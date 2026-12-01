// Edge controls. The protected hosts are reporecommender.com (production) and
// c.reporecommender.com (kept as a rollback until it is retired). The unprotected
// copy's API Worker (wrangler.gcp.jsonc) uses only the CORS and Quota parts.
//
// CORS     gcp.reporecommender.com is the unprotected copy of the pages, served
//          straight from Google Cloud. Its browser calls its own API Worker with
//          no Turnstile and no pass, so that Worker sends CORS headers to the
//          gcp. origin and no other. The protected hosts send none, since only
//          their own pages call them.
// Pass     A visitor solves Turnstile once. POST /api/verify checks the token
//          with Siteverify and returns a 12 hour pass, a JWT signed with ES256.
//          The browser sends it as "Authorization: Bearer <pass>" on every API
//          call. API Shield JWT validation checks it at the edge, and the Worker
//          checks it again here, so neither layer has to trust the other.
// Access   /admin sits behind Cloudflare Access. The Worker verifies the Access
//          JWT itself (signature, audience, issuer, expiry) instead of trusting
//          that a header is present.
// Quota    The unprotected copy's API caps searches and chats per day in its own
//          D1, so abuse there cannot run up the Claude bill.

export interface EdgeEnv {
  PROTECTED_HOST?: string; // comma separated, the first one issues the pass: reporecommender.com,c.reporecommender.com
  CORS_ORIGINS?: string; // pages allowed to call the open API, comma separated, e.g. https://gcp.reporecommender.com
  OPEN_DAILY_LIMIT?: string; // set only on the unprotected copy's API Worker
  TURNSTILE_SITE_KEY?: string;
  TURNSTILE_SECRET?: string; // secret
  PASS_SIGNING_JWK?: string; // secret: private P-256 key as JWK JSON (scripts/new-pass-key.mjs)
  ACCESS_TEAM_DOMAIN?: string; // letsgochristo.cloudflareaccess.com
  ACCESS_AUD?: string; // Access application audience tag
}

export const PASS_TTL_SECONDS = 12 * 60 * 60;
export const PASS_AUDIENCE = "reporecommender-api";
export const TURNSTILE_ACTION = "rr_pass";

export function protectedHosts(env: EdgeEnv): string[] {
  return (env.PROTECTED_HOST ?? "")
    .split(",")
    .map((h) => h.trim())
    .filter(Boolean);
}

export function onProtectedHost(url: URL, env: EdgeEnv): boolean {
  return protectedHosts(env).includes(url.hostname);
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}): Response =>
  Response.json(body, { status, headers: { "cache-control": "no-store", ...headers } });

// ---------- CORS for gcp., which calls the open API ----------

export function allowedOrigin(request: Request, env: EdgeEnv): string | null {
  const origin = request.headers.get("origin");
  if (!origin) return null;
  const allowed = (env.CORS_ORIGINS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return allowed.includes(origin) ? origin : null;
}

export function corsHeaders(origin: string): Record<string, string> {
  return {
    "access-control-allow-origin": origin,
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers": "content-type, authorization",
    "access-control-max-age": "600",
    vary: "Origin",
  };
}

export function preflight(request: Request, env: EdgeEnv): Response {
  const origin = allowedOrigin(request, env);
  return origin ? new Response(null, { status: 204, headers: corsHeaders(origin) }) : new Response(null, { status: 403 });
}

export function withHeaders(res: Response, extra: Record<string, string>): Response {
  const out = new Response(res.body, res);
  for (const [k, v] of Object.entries(extra)) out.headers.set(k, v);
  return out;
}

// Used by the unprotected copy's API Worker. A call from an allowed origin gets
// CORS headers, and its preflight an answer. Anything else goes to next()
// untouched.
export async function openApiCors(request: Request, url: URL, env: EdgeEnv, next: () => Promise<Response>): Promise<Response> {
  const origin = url.pathname.startsWith("/api/") ? allowedOrigin(request, env) : null;
  if (!origin) return next();
  if (request.method === "OPTIONS") return preflight(request, env);
  return withHeaders(await next(), corsHeaders(origin));
}

// ---------- Daily cap for the unprotected copy's API ----------

// The bits of D1 this needs, so the tests can pass a stand-in.
export interface QuotaDb {
  prepare(sql: string): { bind(...values: unknown[]): { first(): Promise<unknown> } };
}

// Counts one search or chat against today's cap (UTC). Returns null when there
// is no cap (production) or the call fits, and a 429 once OPEN_DAILY_LIMIT is
// used up. Fails closed if the counter cannot be read.
export async function openQuota(env: EdgeEnv, db: QuotaDb | undefined, now = new Date()): Promise<Response | null> {
  if (!env.OPEN_DAILY_LIMIT) return null;
  const limit = Number(env.OPEN_DAILY_LIMIT);
  if (!Number.isInteger(limit) || limit < 1 || !db) return json({ error: "This demo API is not set up." }, 503);
  let calls: number;
  try {
    const row = (await db
      .prepare("INSERT INTO open_quota (day, calls) VALUES (?, 1) ON CONFLICT(day) DO UPDATE SET calls = calls + 1 RETURNING calls")
      .bind(now.toISOString().slice(0, 10))
      .first()) as { calls?: unknown } | null;
    calls = Number(row?.calls);
  } catch {
    return json({ error: "This demo API cannot check its daily limit right now." }, 503);
  }
  if (calls <= limit) return null;
  return json({ error: `This open demo has used its ${limit} searches and chats for today. Try again tomorrow, or use reporecommender.com.` }, 429);
}

// ---------- JWT helpers ----------

const enc = new TextEncoder();
const dec = new TextDecoder();

export function b64url(bytes: ArrayBuffer | Uint8Array): string {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = "";
  for (const b of arr) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function fromB64url(s: string): Uint8Array<ArrayBuffer> {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

interface JwtHeader {
  alg?: string;
  kid?: string;
  typ?: string;
}

export interface JwtClaims {
  iss?: string;
  aud?: string | string[];
  sub?: string;
  email?: string;
  iat?: number;
  nbf?: number;
  exp?: number;
  [claim: string]: unknown;
}

interface ParsedJwt {
  header: JwtHeader;
  claims: JwtClaims;
  signingInput: Uint8Array<ArrayBuffer>;
  signature: Uint8Array<ArrayBuffer>;
}

function parseJwt(token: string): ParsedJwt | null {
  const parts = token.split(".");
  if (parts.length !== 3 || parts.some((p) => !p)) return null;
  try {
    const header = JSON.parse(dec.decode(fromB64url(parts[0]!))) as JwtHeader;
    const claims = JSON.parse(dec.decode(fromB64url(parts[1]!))) as JwtClaims;
    if (!header || typeof header !== "object" || !claims || typeof claims !== "object") return null;
    return { header, claims, signingInput: new Uint8Array(enc.encode(`${parts[0]}.${parts[1]}`)), signature: fromB64url(parts[2]!) };
  } catch {
    return null;
  }
}

function claimsValid(claims: JwtClaims, expect: { iss: string; aud: string }, now: number): boolean {
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!aud.includes(expect.aud)) return false;
  if (claims.iss !== expect.iss) return false;
  const nowSec = Math.floor(now / 1000);
  if (typeof claims.exp !== "number" || claims.exp <= nowSec) return false;
  if (typeof claims.nbf === "number" && claims.nbf > nowSec + 60) return false;
  return true;
}

export function bearerToken(request: Request): string | null {
  const m = (request.headers.get("authorization") ?? "").match(/^Bearer\s+(\S+)$/i);
  return m ? m[1]! : null;
}

// ---------- The pass: Turnstile once, then a signed 12 hour JWT ----------

const ES256 = { name: "ECDSA", namedCurve: "P-256" } as const;
const ES256_SIGN = { name: "ECDSA", hash: "SHA-256" } as const;

interface PassKeys {
  kid: string;
  privateKey: CryptoKey;
  publicKey: CryptoKey;
}

let passKeyCache: { raw: string; keys: PassKeys } | null = null;

async function passKeys(raw: string): Promise<PassKeys> {
  if (passKeyCache?.raw === raw) return passKeyCache.keys;
  const jwk = JSON.parse(raw) as JsonWebKey & { kid?: string };
  if (jwk.kty !== "EC" || jwk.crv !== "P-256" || !jwk.x || !jwk.y || !jwk.d) {
    throw new Error("PASS_SIGNING_JWK must be a private P-256 EC key in JWK form.");
  }
  const pub = { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y };
  const keys: PassKeys = {
    kid: jwk.kid || "rr-pass",
    privateKey: await crypto.subtle.importKey("jwk", { ...pub, d: jwk.d }, ES256, false, ["sign"]),
    publicKey: await crypto.subtle.importKey("jwk", pub, ES256, false, ["verify"]),
  };
  passKeyCache = { raw, keys };
  return keys;
}

const passIssuer = (env: EdgeEnv): string => `https://${protectedHosts(env)[0] ?? "reporecommender.com"}`;

export interface IssuedPass {
  pass: string;
  expiresAt: number; // ms since epoch
}

// The subject is a random id per pass, so API Shield and rate limiting can
// tell one visitor session from another even when they share an IP.
export async function issuePass(env: EdgeEnv, solvedOn: string, now = Date.now()): Promise<IssuedPass> {
  if (!env.PASS_SIGNING_JWK) throw new Error("PASS_SIGNING_JWK is not set.");
  const keys = await passKeys(env.PASS_SIGNING_JWK);
  const iat = Math.floor(now / 1000);
  const exp = iat + PASS_TTL_SECONDS;
  const header = { alg: "ES256", typ: "JWT", kid: keys.kid };
  const claims = { iss: passIssuer(env), aud: PASS_AUDIENCE, sub: crypto.randomUUID(), iat, exp, solved_on: solvedOn };
  const signingInput = `${b64url(enc.encode(JSON.stringify(header)))}.${b64url(enc.encode(JSON.stringify(claims)))}`;
  const sig = await crypto.subtle.sign(ES256_SIGN, keys.privateKey, enc.encode(signingInput));
  return { pass: `${signingInput}.${b64url(sig)}`, expiresAt: exp * 1000 };
}

export async function checkPass(token: string | null, env: EdgeEnv, now = Date.now()): Promise<JwtClaims | null> {
  if (!token || !env.PASS_SIGNING_JWK) return null;
  const jwt = parseJwt(token);
  if (!jwt || jwt.header.alg !== "ES256") return null;
  try {
    const keys = await passKeys(env.PASS_SIGNING_JWK);
    if (jwt.header.kid !== keys.kid) return null;
    if (!(await crypto.subtle.verify(ES256_SIGN, keys.publicKey, jwt.signature, jwt.signingInput))) return null;
  } catch {
    return null;
  }
  return claimsValid(jwt.claims, { iss: passIssuer(env), aud: PASS_AUDIENCE }, now) ? jwt.claims : null;
}

export interface SiteverifyResult {
  success: boolean;
  hostname?: string;
  action?: string;
  "error-codes"?: string[];
}

export async function verifyTurnstile(token: string, ip: string, secret: string, fetcher: typeof fetch = fetch): Promise<SiteverifyResult> {
  const form = new FormData();
  form.append("secret", secret);
  form.append("response", token);
  if (ip) form.append("remoteip", ip);
  const res = await fetcher("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST", body: form });
  return (await res.json()) as SiteverifyResult;
}

// POST /api/verify {turnstileToken}. Checks the token with Siteverify, makes sure
// it was solved on a protected host (Turnstile runs nowhere else, gcp. included)
// for our action, and returns a pass.
export async function handleVerify(request: Request, env: EdgeEnv, fetcher: typeof fetch = fetch): Promise<Response> {
  if (!env.TURNSTILE_SECRET || !env.PASS_SIGNING_JWK) {
    return json({ error: "Turnstile is not configured on the server." }, 503);
  }
  let token = "";
  try {
    const body = (await request.json()) as { turnstileToken?: unknown };
    token = typeof body.turnstileToken === "string" ? body.turnstileToken : "";
  } catch {
    return json({ error: "Body must be JSON." }, 400);
  }
  if (!token || token.length > 4096) return json({ error: "turnstileToken is required." }, 400);

  let result: SiteverifyResult;
  try {
    result = await verifyTurnstile(token, request.headers.get("cf-connecting-ip") ?? "", env.TURNSTILE_SECRET, fetcher);
  } catch {
    return json({ error: "Could not reach Turnstile. Please try again." }, 502);
  }
  const hostOk = !!result.hostname && protectedHosts(env).includes(result.hostname);
  if (!result.success || !hostOk || result.action !== TURNSTILE_ACTION) {
    return json({ error: "turnstile_failed", codes: result["error-codes"] ?? [] }, 403);
  }
  return json(await issuePass(env, result.hostname!));
}

// Returns null when the request carries a valid pass. Otherwise a 401 the
// browser takes as its cue to run Turnstile (or 503 when the pass is unconfigured).
export async function requirePass(request: Request, env: EdgeEnv): Promise<Response | null> {
  if (!env.TURNSTILE_SECRET || !env.PASS_SIGNING_JWK) {
    return json({ error: "Turnstile is not configured on the server." }, 503);
  }
  if (await checkPass(bearerToken(request), env)) return null;
  return json({ error: "turnstile_required", siteKey: env.TURNSTILE_SITE_KEY ?? "" }, 401, {
    "www-authenticate": 'Bearer realm="reporecommender-api"',
  });
}

// ---------- Masking for the demo host ----------

// Anyone the Access policy admits can open c.'s /admin, so contact details are
// masked there. reporecommender.com/admin shows them in full.
export function maskEmail(email: unknown): string {
  const s = String(email ?? "").trim();
  const at = s.lastIndexOf("@");
  if (at < 1) return s ? "(hidden)" : "";
  const dot = s.lastIndexOf(".");
  const tld = dot > at ? s.slice(dot) : "";
  return `${s[0]}***@***${tld}`;
}

export function initials(name: unknown): string {
  return String(name ?? "")
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => w[0]!.toUpperCase() + ".")
    .join(" ");
}

// ---------- Cloudflare Access identity, verified rather than trusted ----------

export interface AccessIdentity {
  email: string;
  sub?: string;
  iat?: number;
  exp?: number;
}

type AccessJwk = JsonWebKey & { kid?: string };
let certCache: { team: string; at: number; keys: AccessJwk[] } | null = null;

async function accessKeys(team: string, fetcher: typeof fetch): Promise<AccessJwk[]> {
  if (certCache && certCache.team === team && Date.now() - certCache.at < 10 * 60 * 1000) return certCache.keys;
  const res = await fetcher(`https://${team}/cdn-cgi/access/certs`);
  if (!res.ok) throw new Error(`Access certs returned ${res.status}`);
  const keys = ((await res.json()) as { keys?: AccessJwk[] }).keys ?? [];
  certCache = { team, at: Date.now(), keys };
  return keys;
}

export function resetAccessKeyCache(): void {
  certCache = null;
}

function cookie(request: Request, name: string): string {
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
  return "";
}

// Access adds Cf-Access-Jwt-Assertion to every request it lets through. Checking
// its signature against the team's published keys, plus audience, issuer and
// expiry, means a forged header is rejected even if a route or policy is ever
// misconfigured.
export async function verifyAccessJwt(
  request: Request,
  env: EdgeEnv,
  fetcher: typeof fetch = fetch,
  now = Date.now(),
): Promise<AccessIdentity | null> {
  const token = request.headers.get("cf-access-jwt-assertion") || cookie(request, "CF_Authorization");
  if (!token || !env.ACCESS_TEAM_DOMAIN || !env.ACCESS_AUD) return null;
  const jwt = parseJwt(token);
  if (!jwt || jwt.header.alg !== "RS256" || !jwt.header.kid) return null;
  try {
    const jwk = (await accessKeys(env.ACCESS_TEAM_DOMAIN, fetcher)).find((k) => k.kid === jwt.header.kid);
    if (!jwk) return null;
    const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    if (!(await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, jwt.signature, jwt.signingInput))) return null;
  } catch {
    return null;
  }
  const c = jwt.claims;
  if (!claimsValid(c, { iss: `https://${env.ACCESS_TEAM_DOMAIN}`, aud: env.ACCESS_AUD }, now)) return null;
  if (typeof c.email !== "string" || !c.email) return null;
  return { email: c.email, sub: c.sub, iat: c.iat, exp: c.exp };
}
