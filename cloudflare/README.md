# Cloudflare in front of reporecommender.com

Two hostnames, one app.

| Host | Served by | In front of it |
|---|---|---|
| `reporecommender.com` | Google Cloud VM `rr-c-origin` with no public IP, reached through Cloudflare Tunnel. The Worker answers the API, MCP, admin and transcripts | CDN, WAF, Bot Management, Rate Limiting, API Shield, Turnstile, Access |
| `gcp.reporecommender.com` | Google Cloud VM `rr-g` with a public IP, Caddy for HTTPS. Its API is a separate Worker, `reporecommender-gcp`, on workers.dev | Nothing. DNS only, no Cloudflare proxy, no Turnstile |

Both serve the same files from `public/`. On reporecommender.com the Worker answers `/api/*`, `/admin`, `/mcp`, `/sse` and `/c/*`, and every other path goes through the tunnel to the private VM. The pages on gcp. call their own API Worker from the browser. It runs the same code with its own D1 database, no secrets and a cap of 100 searches and chats a day, so abuse there cannot touch production data or run up the Claude bill. The origin labels its responses `x-served-by: gcp-private` or `gcp-public`.

Every Cloudflare rule below is scoped with `http.host eq "reporecommender.com"`.

## What a request to reporecommender.com goes through

1. **DNS** answers with Cloudflare anycast IPs. The origin IP is never published, and the origin has no public IP anyway.
2. **Partner allowlist.** IPs in `$rr_partner_allowlist` skip the remaining custom rules, rate limiting and managed rules.
3. **WAF custom rules.** API method allowlist, 16 KB body cap, SSRF guard on the search input, Bot Management block below score 10 (log below 30). Four log-only rules watch the WAF attack score and AI Security for Apps (prompt injection, PII and unsafe topics in search and chat prompts) before anything there blocks.
4. **Rate limiting.** Per IP on each endpoint, plus per visitor session using the pass.
5. **WAF managed rules.** Cloudflare Managed Ruleset blocks. OWASP Core Ruleset logs until tuned for the JSON API. Matched payloads are encrypted with our public key.
6. **API Shield.** Schema validation on all six API endpoints, JWT validation of the Turnstile pass.
7. **Cache.** Pages, scripts and styles stay at the edge for 24 hours. Errors are never cached, and browsers keep files for the origin's 5 minutes, so a purge after a deploy shows up fast.
8. **Worker or tunnel.** API, admin, MCP and transcripts run in the Worker. Pages come from the private VM through Cloudflare Tunnel.
9. **Response headers.** HSTS, X-Frame-Options, Referrer-Policy and Permissions-Policy are added at the edge.
10. **Custom errors.** Edge blocks and Cloudflare errors on the API answer in JSON with the Ray ID, which the app shows. Pages get a branded block or outage page.
11. **Sensitive Data Detection** scans responses on the way out and logs any card numbers, keys or other sensitive data it finds.

MCP clients are automated by design, so `/mcp` and `/sse` sit outside the bot rules, Turnstile and API Shield. They get their own rate limit instead.

## The Turnstile pass

1. The first time a visitor searches or sends the contact form, the page shows Turnstile.
2. The page posts the Turnstile token to `POST /api/verify`. The Worker checks it with Siteverify, and makes sure it was solved on reporecommender.com for the `rr_pass` action.
3. The Worker returns a pass, an ES256 JWT good for 12 hours, with a random `sub` per visitor session.
4. The page sends `Authorization: Bearer <pass>` on every API call.
5. API Shield JWT validation checks the pass at the edge. The Worker checks it again.
6. The `sub` claim is the API Shield session identifier, and the key for the per-session rate limit.

The signing key is the Worker secret `PASS_SIGNING_JWK`. Its public half is in `pass-key.public.json` and in the API Shield token configuration.

Turnstile itself is free on any site, with unlimited challenges on the free plan. What needs the site on Cloudflare is the enforcement around it here, with API Shield checking the pass and the rate limit counting by session at the edge, before a request reaches the Worker or the origin.

## Every change, with IDs

### DNS (zone reporecommender.com)
- `reporecommender.com` CNAME to the tunnel, proxied. Record ID `4f17ee2f66225dc57ab76fcb52b56497`. It replaced the Workers custom domain on 1 December 2026.
- `gcp` A record to `34.169.41.246`, DNS only on purpose. Record ID `f907b1dce1d70ae3b6ca99f2d820d74f`.

### Cloudflare Tunnel
- `rr-gcp-origin`, ID `97d18fde-a15f-40f2-b217-6b379202308d`, managed in the dashboard.
- Ingress sends `reporecommender.com` to `http://localhost:8080` on the VM. Anything else gets a 404.

### Lists
- `rr_partner_allowlist` (`30e820fa7d484c3daecb5649b29f5aec`). Three example partners, all from documentation IP ranges. `192.0.2.10` CI runner, `198.51.100.0/28` office egress, `203.0.113.25` uptime monitor.

### Turnstile
- Widget "RepoRecommender", site key `0x4AAAAAAGaRwPqa1GiZYt1v`, managed mode, hostname reporecommender.com. The secret is the Worker secret `TURNSTILE_SECRET`. gcp. is not on the widget, so a token solved there is refused.

### Access
- App "RepoRecommender admin", ID `8ef335e7-5c32-45a0-81d6-ba45c36346b7`, path `reporecommender.com/admin`.
- Two login methods, each required by its own policy. Google for `christo@letsgochristo.com` (OAuth client in the `reporecommender` Google Cloud project, External audience in Testing with one test user), and one-time PIN for emails ending in `@cloudflare.com`.
- 24 hour session. Auto-redirect is off, so the login page offers both methods.
- The Worker verifies the Access JWT (signature, audience, issuer, expiry) and shows who signed in. Contact details are masked.

### WAF custom rules (ruleset `148418488a504a6fa254af0a4d33a3a7`, in order)
1. Partner allowlist skips the remaining custom rules, rate limiting and managed rules.
2. Log WAF attack score under 20 (`rr_attack_score_log`). Switch to block once a week of logs looks clean.
3. Log AI Security for Apps prompt injection score under 30 (`rr_ai_injection_log`).
4. Log PII in a prompt (`rr_ai_pii_log`).
5. Log an unsafe topic in a prompt (`rr_ai_unsafe_log`).
6. The API accepts only GET, POST and OPTIONS.
7. The API rejects request bodies over 16 KB.
8. SSRF guard. `/api/recommend` blocks bodies that mention localhost, 127.0.0.1, 169.254. or metadata.google.
9. Bot Management blocks API requests with a bot score under 10 (health checks, preflights and verified bots exempt).
10. Bot Management logs API requests with a bot score under 30.

The four log rules sit right after the allowlist, so they see every request the block rules later stop.

### AI Security for Apps
- Turned on for the zone (`PUT /zones/{zone}/ai-security/settings`) after the account subscription was added.
- `POST /api/recommend` and `POST /api/chat` carry the `cf-llm` managed label in Endpoint Management, so their JSON bodies are scanned for prompt injection, PII and unsafe topics. Results land in the `cf.llm.prompt.*` fields and in Logpush as `FirewallForAI*`.
- Custom prompt extraction (`/goal` and `/message`) is API only, at `/accounts/{account}/field_extractors/llm_prompts`, and that route was not reachable from the dashboard session. Without it, detection scans the whole request body, which here is the prompt plus a repo URL.
- To block later, change the three AI rules to block with a JSON response. The app already shows any JSON `error` it gets back.

### Sensitive Data Detection
- Managed ruleset `e22d83c647c64a3eae91b71b499d988e`, deployed in the response phase (ruleset `815ac000d86c4d62b87fa5f7f5c50464`) for the whole zone. Log only. It skips compressed responses, and matched payloads are not logged.

### Custom errors (ruleset `cdfae6e3c4ad4c3aaa8b85184075a297`, in order)
1. API and MCP WAF blocks answer in JSON with `"edge": true` and the Ray ID. The app clears the pass and shows the message.
2. API and MCP rate limits answer in JSON without the edge flag, so the pass and its per-session limit stay.
3. Any other Cloudflare error on the API answers in JSON with the edge flag. API Shield JWT blocks land here. Response header rules see them as `waf`, but a custom error rule matching `waf` does not catch them.
4. Pages get a branded block page with the Ray ID for WAF blocks and rate limits.
5. Pages get a branded outage page for Cloudflare 5xx and 1xxx errors and for origin responses of 500 or more.

The Worker's own JSON errors (such as `turnstile_failed`) pass through untouched.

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
- Pages, scripts and styles are cached at the edge for 24 hours, overriding the origin's headers. 4xx and 5xx responses are never cached. Browsers follow the origin's 5 minutes.
- `/api/*`, `/admin`, `/c/*`, `/mcp`, `/sse` and `/headers` are never cached. If the VM goes down, Cloudflare keeps serving the pages it already has.
- After a deploy, purge the zone. `gcp/update-site.sh` does it when `CF_PURGE_TOKEN` holds an API token with Cache Purge on the zone, and reminds you otherwise.

### Transform rules
- Request headers to the origin (`7be17bfcc5d04a1b8c4b3705529c2b31`) `x-visitor-country`, `x-visitor-city`, `x-visitor-asn`, `x-bot-score`. See them at `https://reporecommender.com/headers`.
- Response headers (`1bf22a28fa5f4176af28b6bf9a1a7ff4`) HSTS for one year, `X-Frame-Options: DENY`, `Referrer-Policy: strict-origin-when-cross-origin`, `Permissions-Policy` with camera, microphone and geolocation off.

### API Shield
- Endpoint Management has six saved endpoints. `GET /api/health`, `POST /api/verify`, `/api/recommend`, `/api/chat`, `/api/contact`, `/api/event`.
- Schema Validation uses `api-schema.json`, uploaded as `reporecommender-api` (`a04b76bd-7ca6-47d8-87b2-0cb8aadfd5e3`). Default action is block (it ran on log first and real traffic raised no violations).
- JWT validation token configuration "Turnstile pass" (`ac68ab89-af16-4b87-8e49-a7f02fcf913f`) reads the `Authorization` header and holds the pass public key.
- JWT validation rule "Require the Turnstile pass on the API" (`1b53b180-5cb3-4ccf-9c81-781991a32e93`) covers every endpoint except `/api/verify` and `/api/health`. Missing tokens count as failures. Action is block (on log first, it flagged only calls without a pass).
- Session identifier is the pass `sub` claim (`ac68ab89-af16-4b87-8e49-a7f02fcf913f:$.sub`). It feeds Discovery, Volumetric Abuse Detection and the per-session rate limit.

### Workers
- `reporecommender` (`wrangler.jsonc`). Routes on reporecommender.com for `/api/*`, `/admin*`, `/mcp*`, `/sse*` and `/c/*`. workers.dev and preview URLs are off, so nothing reaches it without the zone's rules. Vars `PROTECTED_HOST`, `TURNSTILE_SITE_KEY`, `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD`. Secrets `TURNSTILE_SECRET` and `PASS_SIGNING_JWK`.
- `reporecommender-gcp` (`wrangler.gcp.jsonc`), the API for gcp. The same code on `https://reporecommender-gcp.let-s-go-christo.workers.dev`, with its own D1 `reporecommender-gcp` (`d61a93ef-0c5d-48cd-ac70-d0d93228dac1`), vars `CORS_ORIGINS` and `OPEN_DAILY_LIMIT` (100), and no secrets. It answers `/api/*` only.
- Code in `src/edge.ts`, tests in `tests/edge.test.ts`.

### Google Cloud (project `reporecommender`, zone `us-west1-b`)
- Network `rr-net`, subnet `rr-subnet` (10.10.0.0/24).
- Firewall `rr-allow-web` opens 80 and 443 to `rr-g` only. `rr-allow-iap-ssh` allows SSH only from Identity-Aware Proxy (35.235.240.0/20).
- `rr-router` and `rr-nat` let the private VM reach out for packages and the tunnel.
- Static IP `rr-g-ip`.
- VM `rr-g` (e2-micro, public) serves gcp. Its boot script is `gcp/startup-public.sh` and its Caddy config `gcp/Caddyfile`.
- VM `rr-c-origin` (e2-micro, no public IP, no inbound ports) serves reporecommender.com. Its boot script is `gcp/startup-private.sh`.

### Notifications (email to the account owner)
- Tunnel health (`0c6c92610dbf4c28a337b846891a5df1`) for tunnel `97d18fde-a15f-40f2-b217-6b379202308d`, on any status change.
- Origin error rate (`bc4c4aa260314b4aac398ae2a50740ca`) on reporecommender.com, SLO 99.9 percent. A tunnel can report healthy while the origin behind it is down, so this is the one that catches a dead VM.
- Security event spikes (`93096171586640859a6146587b602709`) for custom rules, managed rules, rate limiting and Sensitive Data Detection. The API wants the service names in mixed case (`firewallCustom`, `firewallManaged`, `ratelimit`, `dlp`) and rejects them all lowercase or all camelCase. Alerts fire on a spike of 200 or more events, not on single events.

### Dashboards (Observability > Dashboards)
| Dashboard | ID | What it shows |
|---|---|---|
| RepoRecommender security | `912c0cbf-7fd4-4e49-aba8-ccd7a1bb9822` | Mitigated vs clean traffic, actions and sources, the log-only rules, top matched rules, blocks by product, attack score, AI prompt scanning, bot score bands on the API, AI Labyrinth decoy links |
| RepoRecommender cache and edge performance | `64643f88-acca-4ff3-866c-ab36b300952f` | Hit rate, bandwidth saved, edge TTFB, origin time on misses, status classes, paths returning errors, HTTP versions, busiest data centers |
| RepoRecommender API performance | `5020aa05-f7a8-4188-aba0-056830dd39e5` | API requests, uptime, error rates, TTFB percentiles, slowest and busiest endpoints |
| RepoRecommender Worker, AI and data | `a961425d-ead5-4d0c-84c4-719401918647` | Worker requests, errors, CPU and wall time, outcomes, the protected API vs the gcp twin, AI Gateway requests, cost, tokens and models, D1 reads and writes |

The first three started from Cloudflare templates. Dashboards live at the account level and are managed through `/accounts/{account}/analytics-dashboards`.

### Logpush to R2
Created with the dashboard's automatic R2 option, which makes an R2 bucket and an API token per job, all with the same name. Deleting or rolling one of those tokens breaks its job. There is no lifecycle rule, so logs are kept indefinitely.

| Dataset | Scope | Job | Bucket |
|---|---|---|---|
| HTTP requests | reporecommender.com | 2063815 | `cloudflare-managed-adbd051b` |
| Firewall events | reporecommender.com | 2063816 | `cloudflare-managed-8c8cf0f9` |
| Audit logs v2 | account | 2063824 | `cloudflare-managed-b782eab7` |
| Access requests | account | 2063827 | `cloudflare-managed-1ee51a23` |
| Audit logs v1 (keeps before and after values) | account | 2063829 | `cloudflare-managed-13499be1` |
| Workers trace events | account | 2063830 | `cloudflare-managed-2f8a2d0b` |
| Turnstile events | account | 2063831 | `cloudflare-managed-e7c673fc` |

- Every job sends all of its dataset's fields.
- The zone-level automatic option sends the HTTP requests field list whatever dataset you pick. The firewall events job came out missing Action, Source, RuleID and Description, so its field list was fixed through the API. DNS logs and client-side security logs failed outright and still need a job (the custom R2 option with your own R2 token, or the API).
- Workers trace events only arrive from Workers with `"logpush": true`. Both Wrangler configs now set it, and it was also switched on in each Worker's settings so logs flow before the next deploy.
- The failed attempts left three unused bucket and token pairs, `cloudflare-managed-26a5c7ec`, `cloudflare-managed-5bfa7e9a` and `cloudflare-managed-dbf79813`.

## Running it

| Task | Command |
|---|---|
| First boot of the VMs | `bash gcp/setup.sh` |
| Connect the tunnel | `bash gcp/connect-tunnel.sh` (paste only the `eyJ...` token) |
| Secrets, tests, deploy, update VMs | `bash cloudflare/go-live.sh` |
| Deploy production | `npx wrangler deploy` |
| Deploy the gcp. API | `npx wrangler deploy -c wrangler.gcp.jsonc` |
| Push new pages to both VMs, and Caddy to rr-g | `bash gcp/update-site.sh` (GitHub main) or `--local` (this folder) |
| Purge the cache after a deploy | `CF_PURGE_TOKEN=... bash gcp/update-site.sh --local`, or Caching > Configuration > Purge Everything |
| Show each control working, with Ray IDs | `bash cloudflare/prove-it.sh` |
| New pass signing key | `node scripts/new-pass-key.mjs`, load it with `wrangler secret put`, then upload the new public key to the API Shield token configuration |
| New payload logging key | `node scripts/new-payload-key.mjs`, then update the public key on both managed rules |

## Tightening after testing
- Done. JWT validation rule and the Schema Validation default action switched from log to block after real traffic showed no false positives.
- OWASP now runs at paranoia level 1 with only the anomaly score rule (949110) on log. It was first deployed through the API with no paranoia level, so all four levels ran, and rules 942420, 942421 and 920274 fired on Cloudflare's own cf_clearance cookie (WAF attack score 84, clean). At level 1, ordinary traffic is quiet. Switch 949110 to block after a quiet week.
- Next. Switch the attack score rule to block after a quiet week, then the AI Security rules (with a JSON response) once their logs show no false positives.

## Rolling back production
To put reporecommender.com back on the Worker alone, delete the apex CNAME, put `{ "pattern": "reporecommender.com", "custom_domain": true }` back in `wrangler.jsonc` in place of the five routes, and deploy. The Worker then serves the pages from Static Assets. The rules can stay as they are.

## Undo
- Google Cloud, everything at once. `gcloud projects delete reporecommender`, after rolling production back to the Worker as above.
- Cloudflare. Delete the gcp. DNS record, the tunnel, the list, the Turnstile widget, the Access app, the rules in each ruleset above, the API Shield schema, token configuration, rule and saved endpoints, and the session identifier. Delete the notifications, the dashboards, and the Logpush jobs with their R2 buckets and tokens, and turn AI Security for Apps off. Delete the `reporecommender-gcp` Worker and its D1.
