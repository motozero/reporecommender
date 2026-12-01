import { recommend, type EngineEnv } from "./engine";
import { claudeAccess } from "./claude";
import { RecommenderMCP } from "./mcp";
import { handleEvent, handleChat, renderTranscript } from "./chat";
import { handleAdmin } from "./admin";
import { visitor, notify, tgEsc, locationLine, networkLine, type Visitor } from "./telemetry";
import { handleVerify, onProtectedHost, openApiCors, openQuota, requirePass, verifyAccessJwt, type EdgeEnv } from "./edge";

export { RecommenderMCP };

export interface Env extends EngineEnv, EdgeEnv {
  ASSETS: Fetcher;
  MCP_OBJECT: DurableObjectNamespace;
  DB: D1Database;
  // Contact + notifications. Set with `wrangler secret put`, kept out of the repo.
  RESEND_API_KEY?: string;
  CONTACT_TO_EMAIL?: string;
  CONTACT_FROM_EMAIL?: string;
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_CHAT_ID?: string;
  ADMIN_PASSWORD?: string;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    // reporecommender.com, and c. while it is kept as a rollback, add Turnstile
    // and Cloudflare Access on top of the same routes. The unprotected copy's API
    // Worker (wrangler.gcp.jsonc) sets OPEN_DAILY_LIMIT. Anything else, like local
    // dev, goes straight to route().
    if (onProtectedHost(url, env)) return protectedHost(request, env, ctx, url);
    if (env.OPEN_DAILY_LIMIT) return openCopy(request, env, ctx, url);
    return route(request, env, ctx, url);
  },
} satisfies ExportedHandler<Env>;

async function route(request: Request, env: Env, ctx: ExecutionContext, url: URL): Promise<Response> {
  // Surface 2: our own MCP server (Streamable HTTP at /mcp, SSE at /sse).
  if (url.pathname === "/mcp") {
    return RecommenderMCP.serve("/mcp").fetch(request, env, ctx);
  }
  if (url.pathname === "/sse" || url.pathname === "/sse/message") {
    return RecommenderMCP.serveSSE("/sse").fetch(request, env, ctx);
  }

  if (url.pathname === "/api/health") {
    return Response.json({ ok: true, service: "reporecommender", version: "0.5.0", claudeVia: claudeAccess(env)?.via ?? null });
  }

  if (url.pathname === "/api/recommend" && request.method === "POST") {
    return handleRecommend(request, env, ctx);
  }

  if (url.pathname === "/api/contact" && request.method === "POST") {
    return handleContact(request, env, ctx);
  }

  if (url.pathname === "/api/event" && request.method === "POST") {
    return handleEvent(request, env, ctx);
  }

  if (url.pathname === "/api/chat" && request.method === "POST") {
    return handleChat(request, env, ctx);
  }

  if (url.pathname.startsWith("/api/")) {
    return Response.json({ error: "not found" }, { status: 404 });
  }

  // Read-only chat transcript at /c/<session_id>.
  if (url.pathname.startsWith("/c/") && request.method === "GET") {
    const id = url.pathname.slice(3);
    if (id) return renderTranscript(id, env);
  }

  // Password-protected activity dashboard.
  if (url.pathname === "/admin" && request.method === "GET") {
    return handleAdmin(request, env);
  }

  return env.ASSETS.fetch(request);
}

// The protected hosts. The Worker only sees the paths routed to it in
// wrangler.jsonc (/api/*, /admin, /mcp, /sse, /c/*). Every other path is served
// by the private Google Cloud VM through Cloudflare Tunnel. Only the hosts' own
// pages call this API, so it sends no CORS headers.
async function protectedHost(request: Request, env: Env, ctx: ExecutionContext, url: URL): Promise<Response> {
  if (url.pathname.startsWith("/api/")) return protectedApi(request, env, ctx, url);

  // Cloudflare Access sits in front of /admin and signs every request it lets
  // through. The Worker checks that signature instead of a password.
  if (url.pathname === "/admin" && request.method === "GET") {
    const identity = await verifyAccessJwt(request, env);
    if (!identity) {
      return new Response("Sign in through Cloudflare Access to see this page.", {
        status: 403,
        headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
      });
    }
    const v = visitor(request);
    return handleAdmin(request, env, {
      viewer: {
        email: identity.email,
        expires: identity.exp ?? null,
        ip: v.ip,
        place: [v.city, v.region, v.country].filter(Boolean).join(", "),
        network: networkLine(v),
        colo: v.colo,
      },
    });
  }

  return route(request, env, ctx, url);
}

// The unprotected copy's API, deployed from wrangler.gcp.jsonc as its own Worker
// on workers.dev, with its own D1 and no secrets. gcp.reporecommender.com calls it
// with no Turnstile and no pass. It answers /api/* only, sends CORS headers to the
// gcp. origin, and caps searches and chats per day.
async function openCopy(request: Request, env: Env, ctx: ExecutionContext, url: URL): Promise<Response> {
  if (!url.pathname.startsWith("/api/")) return new Response("Not found\n", { status: 404 });
  return openApiCors(request, url, env, async () => {
    if (request.method === "POST" && (url.pathname === "/api/recommend" || url.pathname === "/api/chat")) {
      const capped = await openQuota(env, env.DB);
      if (capped) return capped;
    }
    return route(request, env, ctx, url);
  });
}

// Every POST on a protected host needs a valid pass, except /api/verify, which issues one.
// GET /api/health stays open for uptime checks.
async function protectedApi(request: Request, env: Env, ctx: ExecutionContext, url: URL): Promise<Response> {
  if (url.pathname === "/api/verify" && request.method === "POST") return handleVerify(request, env);
  if (request.method === "POST") {
    const denied = await requirePass(request, env);
    if (denied) return denied;
  }
  return route(request, env, ctx, url);
}

async function handleRecommend(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  let body: { repoUrl?: string; goal?: string };
  try {
    body = (await request.json()) as { repoUrl?: string; goal?: string };
  } catch {
    return Response.json({ error: "Body must be JSON." }, { status: 400 });
  }

  const repoUrl = (body.repoUrl ?? "").trim();
  const goal = (body.goal ?? "").trim();
  if (!repoUrl) return Response.json({ error: "repoUrl is required." }, { status: 400 });
  if (!goal) return Response.json({ error: "goal is required." }, { status: 400 });
  if (goal.length > 300) return Response.json({ error: "goal is too long (max 300 chars)." }, { status: 400 });
  if (!claudeAccess(env)) {
    return Response.json({ error: "Server has no Claude access. Bind AI with AI_GATEWAY_ID or set ANTHROPIC_API_KEY." }, { status: 500 });
  }

  // Someone is trying the tool. Record who (geo, network, device) and ping
  // Telegram, without blocking or breaking the request if either is unconfigured.
  const v = visitor(request);
  ctx.waitUntil(Promise.allSettled([logUsage(env, repoUrl, goal, v), notify(env, usageText(repoUrl, goal, v))]));

  try {
    const result = await recommend(repoUrl, goal, env);
    return Response.json(result);
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unknown error.";
    return Response.json({ error: message }, { status: 502 });
  }
}

async function handleContact(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  let body: { name?: string; email?: string; message?: string; website?: string };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return Response.json({ error: "Body must be JSON." }, { status: 400 });
  }

  // Honeypot: bots tend to fill the hidden "website" field. Accept and drop it
  // silently so they get no signal that they were caught.
  if ((body.website ?? "").trim()) return Response.json({ ok: true });

  const name = (body.name ?? "").trim();
  const email = (body.email ?? "").trim();
  const message = (body.message ?? "").trim();
  if (!name || !email || !message) {
    return Response.json({ error: "Name, email, and message are required." }, { status: 400 });
  }
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    return Response.json({ error: "That email does not look valid." }, { status: 400 });
  }
  if (name.length > 120 || email.length > 200 || message.length > 4000) {
    return Response.json({ error: "One of the fields is too long." }, { status: 400 });
  }

  const v = visitor(request);

  // D1 is the durable record, so a message is never lost even if email or
  // Telegram is down. Email and Telegram are best-effort notifications on top.
  let stored = false;
  if (env.DB) {
    try {
      await env.DB.prepare(
        "INSERT INTO messages (created_at, name, email, message, ip, user_agent, asn, as_org, country, city, region) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
      )
        .bind(new Date().toISOString(), name, email, message, v.ip, v.ua, v.asn, v.asOrg, v.country, v.city, v.region)
        .run();
      stored = true;
    } catch (err) {
      console.log("d1 messages error", err instanceof Error ? err.message : String(err));
    }
  }

  const emailPromise = sendContactEmail(env, name, email, message);
  const tgPromise = notify(env, contactText(name, email, message, v));

  if (stored) {
    ctx.waitUntil(Promise.allSettled([emailPromise, tgPromise]));
    return Response.json({ ok: true });
  }

  // No durable store available (e.g. local dev without D1): only claim success
  // if a notification actually went out.
  const emailOk = await emailPromise;
  await tgPromise;
  if (emailOk || (env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID)) return Response.json({ ok: true });
  if (!env.RESEND_API_KEY && !env.TELEGRAM_BOT_TOKEN) {
    return Response.json({ error: "Contact is not configured on the server yet." }, { status: 503 });
  }
  return Response.json({ error: "Could not send the message. Please try again later." }, { status: 502 });
}

async function logUsage(env: Env, input: string, goal: string, v: Visitor): Promise<void> {
  if (!env.DB) return;
  try {
    await env.DB.prepare(
      "INSERT INTO usage (created_at, input, goal, ip, user_agent, browser, os, asn, as_org, country, city, region, timezone, colo) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
    )
      .bind(new Date().toISOString(), input, goal, v.ip, v.ua, v.browser, v.os, v.asn, v.asOrg, v.country, v.city, v.region, v.timezone, v.colo)
      .run();
  } catch (err) {
    console.log("d1 usage error", err instanceof Error ? err.message : String(err));
  }
}

async function sendContactEmail(env: Env, name: string, email: string, message: string): Promise<boolean> {
  if (!env.RESEND_API_KEY || !env.CONTACT_TO_EMAIL) return false;
  try {
    const from = env.CONTACT_FROM_EMAIL || "Repo Recommender <onboarding@resend.dev>";
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({
        from,
        to: [env.CONTACT_TO_EMAIL],
        reply_to: email,
        subject: `Repo Recommender contact from ${name}`,
        text: `From: ${name} <${email}>\n\n${message}`,
      }),
    });
    if (!res.ok) {
      console.log("resend error", res.status, (await res.text()).slice(0, 300));
      return false;
    }
    return true;
  } catch (err) {
    console.log("resend exception", err instanceof Error ? err.message : String(err));
    return false;
  }
}

function usageText(input: string, goal: string, v: Visitor): string {
  return [
    "🔎 <b>Someone tried Repo Recommender</b>",
    `Input: ${tgEsc(input)}`,
    `Goal: ${tgEsc(goal)}`,
    `Where: ${tgEsc(locationLine(v))}`,
    `Network: ${tgEsc(networkLine(v))}`,
    `Device: ${tgEsc(v.browser)} on ${tgEsc(v.os)}`,
    v.colo ? `Edge: ${tgEsc(v.colo)}` : "",
    v.ip ? `IP: ${tgEsc(v.ip)}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

function contactText(name: string, email: string, message: string, v: Visitor): string {
  return [
    "✉️ <b>New contact message</b>",
    `From: ${tgEsc(name)} (${tgEsc(email)})`,
    `Where: ${tgEsc(locationLine(v))}`,
    `Network: ${tgEsc(networkLine(v))}`,
    `Device: ${tgEsc(v.browser)} on ${tgEsc(v.os)}`,
    "",
    tgEsc(message),
  ].join("\n");
}
