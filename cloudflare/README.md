# Cloudflare demo on c.reporecommender.com

Three hostnames, one app.

| Host | Served by | In front of it |
|---|---|---|
| `reporecommender.com` | Cloudflare Worker (static assets and API) | Unchanged by this demo |
| `g.reporecommender.com` | Google Cloud VM `rr-g` with a public IP, Caddy for HTTPS | Nothing. DNS only, no Cloudflare proxy |
| `c.reporecommender.com` | Google Cloud VM `rr-c-origin` with no public IP, reached through Cloudflare Tunnel | CDN, WAF, Bot Management, Rate Limiting, API Shield, Turnstile, Access |

The pages on g. and c. are the same files from `public/`. Both call the API on c., so the heavy work (Claude, GitHub, D1) always runs in the Worker. On c. the Worker answers `/api/*`, `/admin`, `/mcp`, `/sse` and `/c/*`. Every other c. path goes through the tunnel to the private VM.

Every Cloudflare rule below is scoped with `http.host eq "c.reporecommender.com"`, so `reporecommender.com` behaves exactly as before.

## What a request to c. goes through

1. **DNS** answers with Cloudflare anycast IPs. The origin IP is never published, and the origin has no public IP anyway.
2. **Partner allowlist.** IPs in `$rr_partner_allowlist` skip the remaining custom rules, rate limiting and managed rules.
3. **WAF custom rules.** API method allowlist, 16 KB body cap, SSRF guard on the search input, Bot Management block below score 10 (log below 30).
4. **Rate limiting.** Per IP on each endpoint, plus per visitor session using the pass.
5. **WAF managed rules.** Cloudflare Managed Ruleset blocks. OWASP Core Ruleset logs until tuned for the JSON API. Matched payloads are encrypted with our public key.
6. **API Shield.** Schema validation on all six API endpoints, JWT validation of the Turnstile pass.
7. **Cache.** Pages and assets are cached at the edge, following the origin's headers (5 minutes for pages, scripts and styles, 1 day for images).
8. **Worker or tunnel.** API, admin, MCP and transcripts run in the Worker. Pages come from the private VM through Cloudflare Tunnel.
9. **Response headers.** HSTS, X-Frame-Options, Referrer-Policy and Permissions-Policy are added at the edge.

## The Turnstile pass

1. The first time a visitor searches or sends the contact form, the page shows Turnstile.
2. The page posts the Turnstile token to `POST /api/verify`. The Worker checks it with Siteverify, and makes sure it was solved on c. or g. for the `rr_pass` action.
3. The Worker returns a pass, an ES256 JWT good for 12 hours, with a random `sub` per visitor session.
4. The page sends `Authorization: Bearer <pass>` on every API call.
5. API Shield JWT validation checks the pass at the edge. The Worker checks it again.
6. The `sub` claim is the API Shield session identifier, and the key for the per-session rate limit.

The signing key is the Worker secret `PASS_SIGNING_JWK`. Its public half is in `pass-key.public.json` and in the API Shield token configuration.

## Every change, with IDs

### DNS (zone reporecommender.com)
- `c` CNAME to the tunnel, proxied.
- `g` A record to `34.169.41.246`, DNS only on purpose. Record ID `86554e4357a09d6caf23fef10227fb43`.

### Cloudflare Tunnel
- `rr-gcp-origin`, ID `97d18fde-a15f-40f2-b217-6b379202308d`, managed in the dashboard.
- Ingress sends `c.reporecommender.com` to `http://localhost:8080` on the VM. Anything else gets a 404.

### Lists
- `rr_partner_allowlist` (`30e820fa7d484c3daecb5649b29f5aec`). Three example partners, all from documentation IP ranges. `192.0.2.10` CI runner, `198.51.100.0/28` office egress, `203.0.113.25` uptime monitor.

### Turnstile
- Widget "RepoRecommender c. and g.", site key `0x4AAAAAAGaRwPqa1GiZYt1v`, managed mode, hostnames c. and g. The secret is the Worker secret `TURNSTILE_SECRET`.

### Access
- App "RepoRecommender admin (c.)", ID `8ef335e7-5c32-45a0-81d6-ba45c36346b7`, path `c.reporecommender.com/admin`.
- Two login methods, each required by its own policy. Google for `christo@letsgochristo.com` (OAuth client in the `reporecommender` Google Cloud project, External audience in Testing with one test user), and one-time PIN for emails ending in `@cloudflare.com`.
- 24 hour session. Auto-redirect is off, so the login page offers both methods.
- The Worker verifies the Access JWT (signature, audience, issuer, expiry) and shows who signed in. Contact details are masked on this host.

### WAF custom rules (ruleset `148418488a504a6fa254af0a4d33a3a7`, in order)
1. Partner allowlist skips the remaining custom rules, rate limiting and managed rules.
2. The API accepts only GET, POST and OPTIONS.
3. The API rejects request bodies over 16 KB.
4. SSRF guard. `/api/recommend` blocks bodies that mention localhost, 127.0.0.1, 169.254. or metadata.google.
5. Bot Management blocks API requests with a bot score under 10 (health checks, preflights and verified bots exempt).
6. Bot Management logs API requests with a bot score under 30.

### WAF managed rules (ruleset `542e8be671ff44bea72194fcf46783ec`)
- Cloudflare Managed Ruleset, default actions.
- OWASP Core Ruleset at paranoia level 1, with the anomaly score rule (949110) on log until tuned.
- Payload logging on both. Public key `F/ZfteBVuM6vSOKZexNbEvJYGWtAL+zCtd6TLBSSwEY=`. The private key was made by `scripts/new-payload-key.mjs` and belongs in a password manager, not the repo.

### Rate limiting (ruleset `ebc7dc5398374b418f0aca434271edb9`)
| Rule | Counts by | Limit | Block for |
|---|---|---|---|
| Search `/api/recommend` | IP | 5 per minute | 10 minutes |
| Chat `/api/chat` | IP | 20 per minute | 5 minutes |
| Contact `/api/contact` | IP | 3 per 10 minutes | 10 minutes |
| MCP `/mcp`, `/sse` | IP | 30 per minute | 5 minutes |
| Search and chat | Visitor session (pass `sub`) | 30 per 10 minutes | 10 minutes |

The session rule is Advanced Rate Limiting. People behind one office NAT no longer share a single bucket.

### Cache (ruleset `ca687684c13e4db0b67be0f216ae099f`)
- c. pages and assets are eligible for cache, honoring origin headers. `/api/*`, `/admin`, `/c/*`, `/mcp`, `/sse` and `/headers` are never cached.

### Transform rules
- Request headers to the origin (`7be17bfcc5d04a1b8c4b3705529c2b31`) `x-visitor-country`, `x-visitor-city`, `x-visitor-asn`, `x-bot-score`. See them at `https://c.reporecommender.com/headers`.
- Response headers (`1bf22a28fa5f4176af28b6bf9a1a7ff4`) HSTS for one year, `X-Frame-Options: DENY`, `Referrer-Policy: strict-origin-when-cross-origin`, `Permissions-Policy` with camera, microphone and geolocation off.

### API Shield
- Endpoint Management has six saved endpoints on c. `GET /api/health`, `POST /api/verify`, `/api/recommend`, `/api/chat`, `/api/contact`, `/api/event`.
- Schema Validation uses `api-schema.json`, uploaded as `reporecommender-api-c-v2` (`76abe9c8-2646-41ac-a3b1-8760a30848e2`). Default action is block (it ran on log first and real traffic raised no violations).
- JWT validation token configuration "Turnstile pass on c." (`ac68ab89-af16-4b87-8e49-a7f02fcf913f`) reads the `Authorization` header and holds the pass public key.
- JWT validation rule "Require the Turnstile pass on the c. API" (`1b53b180-5cb3-4ccf-9c81-781991a32e93`) covers every c. endpoint except `/api/verify` and `/api/health`. Missing tokens count as failures. Action is block (on log first, it flagged only calls without a pass).
- Session identifier is the pass `sub` claim (`ac68ab89-af16-4b87-8e49-a7f02fcf913f:$.sub`). It feeds Discovery, Volumetric Abuse Detection and the per-session rate limit.

### Worker (`wrangler.jsonc`)
- Routes on c. for `/api/*`, `/admin*`, `/mcp*`, `/sse*`, `/c/*`.
- Vars `PROTECTED_HOST`, `CORS_ORIGINS`, `TURNSTILE_SITE_KEY`, `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD`.
- Secrets `TURNSTILE_SECRET` and `PASS_SIGNING_JWK`.
- Code in `src/edge.ts`, tests in `tests/edge.test.ts`.

### Google Cloud (project `reporecommender`, zone `us-west1-b`)
- Network `rr-net`, subnet `rr-subnet` (10.10.0.0/24).
- Firewall `rr-allow-web` opens 80 and 443 to `rr-g` only. `rr-allow-iap-ssh` allows SSH only from Identity-Aware Proxy (35.235.240.0/20).
- `rr-router` and `rr-nat` let the private VM reach out for packages and the tunnel.
- Static IP `rr-g-ip`.
- VM `rr-g` (e2-micro, public) and VM `rr-c-origin` (e2-micro, no public IP, no inbound ports).

## Running it

| Task | Command |
|---|---|
| First boot of the VMs | `bash gcp/setup.sh` |
| Connect the tunnel | `bash gcp/connect-tunnel.sh` (paste only the `eyJ...` token) |
| Secrets, tests, deploy, update VMs | `bash cloudflare/go-live.sh` |
| Push new pages to both VMs | `bash gcp/update-site.sh` (GitHub main) or `--local` (this folder) |
| Show each control working, with Ray IDs | `bash cloudflare/prove-it.sh` |
| New pass signing key | `node scripts/new-pass-key.mjs`, load it with `wrangler secret put`, then upload the new public key to the API Shield token configuration |
| New payload logging key | `node scripts/new-payload-key.mjs`, then update the public key on both managed rules |

## Tightening after testing
- Done. JWT validation rule and the Schema Validation default action switched from log to block after real traffic showed no false positives.
- OWASP now runs at paranoia level 1 with only the anomaly score rule (949110) on log. It was first deployed through the API with no paranoia level, so all four levels ran, and rules 942420, 942421 and 920274 fired on Cloudflare's own cf_clearance cookie (WAF attack score 84, clean). At level 1, ordinary traffic is quiet. Switch 949110 to block after a quiet week.

## Undo
- Google Cloud, everything at once. `gcloud projects delete reporecommender`
- Cloudflare. Delete the c. and g. DNS records, the tunnel, the list, the Turnstile widget, the Access app, the c. rules in each ruleset above, the API Shield schema, token configuration, rule and saved endpoints, and the session identifier. Remove the c. routes from `wrangler.jsonc` and deploy.
