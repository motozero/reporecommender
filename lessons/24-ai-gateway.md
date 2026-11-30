# Lesson 24: one front door for every Claude call

![Every Claude call goes through Cloudflare AI Gateway. The Worker sends no key, the gateway adds the stored Anthropic key, logs every call by step, and applies a rate limit, a spend limit, and a cache. A fallback key goes straight to Claude only on 401, 403, or 5xx](./assets/ai-gateway-handdrawn.png)

**What it is.** Cloudflare AI Gateway sits between your app and the model provider. Every request passes
through one place that can hold the provider key for you (BYOK, bring your own key), log each prompt and
reply, rate limit, cache repeats, and stop spending at a daily cap. You change where the request goes,
not what it says.

**How we used it here.** The Worker calls the gateway through the AI binding, so there is no gateway URL
or token to manage. The body is the same native Messages API payload as before.

```ts
const res = await env.AI.gateway("reporecommender-com").run({
  provider: "anthropic",
  endpoint: "v1/messages",
  headers: {
    "anthropic-version": "2023-06-01",
    "Content-Type": "application/json",
    "cf-aig-metadata": { app: "reporecommender", feature: "rank" },
  },
  query: payload,
});
```

Three choices make it work in production.

- **No key in the request.** There is no `x-api-key` header, so the gateway uses the Anthropic key stored
  in the Cloudflare dashboard. On the normal path the Worker never touches the key.
- **Every call is tagged.** `cf-aig-metadata` labels each request with its step (`analyze`, `rank`, or
  `chat`), so the gateway logs show which step costs what and which one is slow.
- **One provider boundary.** All of this lives in `src/claude.ts`. The engine and the chat handler ask
  `claudeAccess(env)` for a way in and never care which one they got. `/api/health` reports `claudeVia`,
  so you can check from outside which path is live.

The gateway itself has authentication on, a rate limit, a short cache, and a daily spend limit. The spend
limit mattered more once [lesson 25](./25-upgrading-the-model.md) moved every step to Opus 5.5, which
costs more per call.

**The war story (the key nobody was using).** During the move we found that the Worker's own
`ANTHROPIC_API_KEY` secret was no longer valid. With the gateway holding a working key, the site ran fine,
but the fallback was a safety net with a hole in it. A fallback you never exercise quietly rots. Either
test it on purpose from time to time, or delete it and let the gateway be the only path.

**How to use it.**

1. Create a gateway in the Cloudflare dashboard, turn on authentication, and store your provider key in it.
2. Add the binding and the gateway id to `wrangler.jsonc`, with `"ai": { "binding": "AI" }` and
   `"vars": { "AI_GATEWAY_ID": "reporecommender-com" }`.
3. Call `env.AI.gateway(id).run(...)` with the provider's native endpoint and body, and leave the provider
   key header out.
4. Tag every request with `cf-aig-metadata`, then read the logs and analytics by tag.
5. Set the rate limit and the spend limit before you need them.
6. Decide on purpose what happens when the gateway fails, and test that path.

**Gotchas.**

- Send your own key header and the gateway uses it instead of the stored key. Leave it out.
- A fallback that skips the gateway also skips its logs and limits. Keep it narrow. Here it fires only on
  401 or 403 (no usable stored key) and 5xx (cannot reach Anthropic), never on a 429, and a test checks
  that a real Anthropic error does not trigger a second call.
- Gateway logs hold prompts and replies. That is what makes them useful for debugging, and it is also
  visitor data, so treat it that way.
- The cache only helps identical requests. Ranking prompts are rarely identical, so do not count on it to
  cut cost.
- Local runs and the eval harness have no binding. They call Anthropic directly with `ANTHROPIC_API_KEY`,
  so keep a valid key wherever you need those to work.
