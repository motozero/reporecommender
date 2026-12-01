# Cloudflare in front of reporecommender.com

Three hostnames, one app.

| Host | Served by | In front of it |
|---|---|---|
| `reporecommender.com` | Google Cloud VM `rr-c-origin` with no public IP, reached through Cloudflare Tunnel. The Worker answers the API, MCP, admin and transcripts | CDN, WAF, Bot Management, Rate Limiting, API Shield, Turnstile, Access |
| `gcp.reporecommender.com` | Google Cloud VM `rr-g` with a public IP, Caddy for HTTPS. Its API is a separate Worker, `reporecommender-gcp`, on workers.dev | Nothing. DNS only, no Cloudflare proxy, no Turnstile |
| `c.reporecommender.com` | The same private VM and Worker as production | The same controls. Kept as a rollback until it is retired |

`g.reporecommender.com` redirects to gcp.

All three serve the same files from `public/`. On reporecommender.com and c. the Worker answers `/api/*`, `/admin`, `/mcp`, `/sse` and `/c/*`, and every other path goes through the tunnel to the private VM. The pages on gcp. call their own API Worker from the browser. It runs the same code with its own D1 database, no secrets and a cap of 100 searches and chats a day, so abuse there cannot touch production data or run up the Claude bill.

Every Cloudflare rule below is scoped with `http.host in {"reporecommender.com" "c.reporecommender.com"}`.

## What a request to reporecommender.com goes through

1. **DNS** answers with Cloudflare anycast IPs. The origin IP is never published, and the origin has no public IP anyway.
2. **Partner allowlist.** IPs in `$rr_partner_allowlist` skip the remaining custom rules, rate limiting and managed rules.
3. **WAF custom rules.** API method allowlist, 16 KB body cap, SSRF guard on the search input, Bot Management block below score 10 (log below 30).
4. **Rate limiting.** Per IP on each endpoint, plus per visitor session using the pass.
5. **WAF managed rules.** Cloudflare Managed Ruleset blocks. OWASP Core Ruleset logs until tuned for the JSON API. Matched payloads are encrypted with our public key.
6. **API Shield.** Schema validation on all six API endpoints, JWT validation of the Turnstile pass.
7. **Cache.** Pages and assets are cached at the edge, following the origin's headers (5 minutes for pages, scripts and styles, 1 day for images).
8. **Worker or tunnel.** API, admin, MCP and transcripts run in the Worker. Pages come from the private VM through Cloudflare Tunnel.
9. **Response headers.** HSTS, X-Frame-Options, Referrer-Policy and Permissions-Policy are added at the edge.

MCP clients are automated by design, so `/mcp` and `/sse` sit outside the bot rules, Turnstile and API Shield. They get their own rate limit instead.

## The Turnstile pass

1. The first time a visitor searches or sends the contact form, the page shows Turnstile.
2. The page posts the Turnstile token to `POST /api/verify`. The Worker checks it with Siteverify, and makes sure it was solved on reporecommender.com or c. for the `rr_pass` action.
3. The Worker returns a pass, an ES256 JWT good for 12 hours, with a random `sub` per visitor session.
4. The page sends `Authorization: Bearer <pass>` on every API call.
5. API Shield JWT validation checks the pass at the edge. The Worker checks it again.
6. The `sub` claim is the API Shield session identifier, and the key for the per-session rate limit.

The signing key is the Worker secret `PASS_SIGNING_JWK`. Its public half is in `pass-key.public.json` and in the API Shield token configuration.

Turnstile itself is free on any site, with unlimited challenges on the free plan. What needs the site on Cloudflare is the enforcement around it here, with API Shield checking the pass and the rate limit counting by session at the edge, before a request reaches the Worker or the origin.

## Every change, with IDs

### DNS (zone reporecommender.com)
- `reporecommender.com` CNAME to the tunnel, proxied. Record ID `4f17ee2f66225dc57ab76fcb52b56497`. It replaced the Workers custom domain on 1 December 2026.
- `c` CNAME to the tunnel, proxied.
- `gcp` A record to `34.169.41.246`, DNS only on purpose. Record ID `f907b1dce1d70ae3b6ca99f2d820d74f`.
- `g` A record to `34.169.41.246`, DNS only. Caddy redirects it to gcp. Record ID `86554e4357a09d6caf23fef10227fb43`.

### Cloudflare Tunnel
- `rr-gcp-origin`, ID `97d18fde-a15f-40f2-b217-6b379202308d`, managed in the dashboard.
- Ingress sends `reporecommender.com` and `c.reporecommender.com` to `http://localhost:8080` on the VM. Anything else gets a 404.

### Lists
- `rr_partner_allowlist` (`30e820fa7d484c3daecb5649b29f5aec`). Three example partners, all from documentation IP ranges. `192.0.2.10` CI runner, `198.51.100.0/28` office egress, `203.0.113.25` uptime monitor.

### Turnstile
- Widget "RepoRecommender", site key `0x4AAAAAAGaRwPqa1GiZYt1v`, managed mode, hostnames reporecommender.com and c. The secret is the Worker secret `TURNSTILE_SECRET`. gcp. and g. are not on the widget, so a token solved there is refused.

### Access
- App "RepoRecommender admin", ID `8ef335e7-5c32-45a0-81d6-ba45c36346b7`, paths `reporecommender.com/admin` and `c.reporecommender.com/admin` with one audience tag.
- Two login methods, each required by its own policy. Google for `christo@letsgochristo.com` (OAuth client in the `reporecommender` Google Cloud project, External audience in Testing with one test user), and one-time PIN for emails ending in `@cloudflare.com`.
- 24 hour session. Auto-redirect is off, so the login page offers both methods.
- The Worker verifies the Access JWT (signature, audience, issuer, expiry) and shows who signed in. Contact details are masked.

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
- Pages and assets on both hosts are eligible for cache, honoring origin headers. `/api/*`, `/admin`, `/c/*`, `/mcp`, `/sse` and `/headers` are never cached. If the VM goes down, Cloudflare can keep serving pages it already has in cache.

### Transform rules
- Request headers to the origin (`7be17bfcc5d04a1b8c4b3705529c2b31`) `x-visitor-country`, `x-visitor-city`, `x-visitor-asn`, `x-bot-score`. See them at `https://reporecommender.com/headers`.
- Response headers (`1bf22a28fa5f4176af28b6bf9a1a7ff4`) HSTS for one year, `X-Frame-Options: DENY`, `Referrer-Policy: strict-origin-when-cross-origin`, `Permissions-Policy` with camera, microphone and geolocation off.

### API Shield
- Endpoint Management has six saved endpoints on each protected host. `GET /api/health`, `POST /api/verify`, `/api/recommend`, `/api/chat`, `/api/contact`, `/api/event`.
- Schema Validation uses `api-schema.json`, uploaded as `reporecommender-api-v3` (`3962dee1-6312-4797-81d6-c12e5dd9769e`) for reporecommender.com. c. keeps `reporecommender-api-c-v2` (`76abe9c8-2646-41ac-a3b1-8760a30848e2`) until it is retired. Default action is block (it ran on log first and real traffic raised no violations).
- JWT validation token configuration "Turnstile pass" (`ac68ab89-af16-4b87-8e49-a7f02fcf913f`) reads the `Authorization` header and holds the pass public key.
- JWT validation rule "Require the Turnstile pass on the API" (`1b53b180-5cb3-4ccf-9c81-781991a32e93`) covers every endpoint on both hosts except `/api/verify` and `/api/health`. Missing tokens count as failures. Action is block (on log first, it flagged only calls without a pass).
- Session identifier is the pass `sub` claim (`ac68ab89-af16-4b87-8e49-a7f02fcf913f:$.sub`). It feeds Discovery, Volumetric Abuse Detection and the per-session rate limit.

### Workers
- `reporecommender` (`wrangler.jsonc`). Routes on reporecommender.com and c. for `/api/*`, `/admin*`, `/mcp*`, `/sse*` and `/c/*`. workers.dev and preview URLs are off, so nothing reaches it without the zone's rules. Vars `PROTECTED_HOST` (both hosts, the first one issues the pass), `TURNSTILE_SITE_KEY`, `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD`. Secrets `TURNSTILE_SECRET` and `PASS_SIGNING_JWK`.
- `reporecommender-gcp` (`wrangler.gcp.jsonc`), the API for gcp. The same code on `https://reporecommender-gcp.let-s-go-christo.workers.dev`, with its own D1 `reporecommender-gcp` (`d61a93ef-0c5d-48cd-ac70-d0d93228dac1`), vars `CORS_ORIGINS` and `OPEN_DAILY_LIMIT` (100), and no secrets. It answers `/api/*` only.
- Code in `src/edge.ts`, tests in `tests/edge.test.ts`.

### Google Cloud (project `reporecommender`, zone `us-west1-b`)
- Network `rr-net`, subnet `rr-subnet` (10.10.0.0/24).
- Firewall `rr-allow-web` opens 80 and 443 to `rr-g` only. `rr-allow-iap-ssh` allows SSH only from Identity-Aware Proxy (35.235.240.0/20).
- `rr-router` and `rr-nat` let the private VM reach out for packages and the tunnel.
- Static IP `rr-g-ip`.
- VM `rr-g` (e2-micro, public) serves gcp. Its Caddy config is `gcp/Caddyfile`. VM `rr-c-origin` (e2-micro, no public IP, no inbound ports) serves reporecommender.com and c.

## Running it

| Task | Command |
|---|---|
| First boot of the VMs | `bash gcp/setup.sh` |
| Connect the tunnel | `bash gcp/connect-tunnel.sh` (paste only the `eyJ...` token) |
| Secrets, tests, deploy, update VMs | `bash cloudflare/go-live.sh` |
| Deploy production | `npx wrangler deploy` |
| Deploy the gcp. API | `npx wrangler deploy -c wrangler.gcp.jsonc` |
| Push new pages to both VMs, and Caddy to rr-g | `bash gcp/update-site.sh` (GitHub main) or `--local` (this folder) |
| Show each control working, with Ray IDs | `bash cloudflare/prove-it.sh` |
| New pass signing key | `node scripts/new-pass-key.mjs`, load it with `wrangler secret put`, then upload the new public key to the API Shield token configuration |
| New payload logging key | `node scripts/new-payload-key.mjs`, then update the public key on both managed rules |

## Tightening after testing
- Done. JWT validation rule and the Schema Validation default action switched from log to block after real traffic showed no false positives.
- OWASP now runs at paranoia level 1 with only the anomaly score rule (949110) on log. It was first deployed through the API with no paranoia level, so all four levels ran, and rules 942420, 942421 and 920274 fired on Cloudflare's own cf_clearance cookie (WAF attack score 84, clean). At level 1, ordinary traffic is quiet. Switch 949110 to block after a quiet week.

## Rolling back production
c. runs the same stack, so it doubles as a rollback. To put reporecommender.com back on the Worker alone, delete the apex CNAME, put `{ "pattern": "reporecommender.com", "custom_domain": true }` back in `wrangler.jsonc` in place of the five reporecommender.com routes, and deploy. The rules can stay, since they also cover c.

## Retiring c.
Once reporecommender.com has run clean for a while, redirect c. to reporecommender.com, then take c. out of `PROTECTED_HOST`, the routes, the tunnel ingress, the Turnstile widget, the Access app and the rule expressions. Delete schema v2 and the c. saved endpoints last.

## Undo
- Google Cloud, everything at once. `gcloud projects delete reporecommender`, after rolling production back to the Worker as above.
- Cloudflare. Delete the c., gcp. and g. DNS records, the tunnel, the list, the Turnstile widget, the Access app, the rules in each ruleset above, the API Shield schemas, token configuration, rule and saved endpoints, and the session identifier. Delete the `reporecommender-gcp` Worker and its D1.
