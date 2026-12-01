// Password-protected /admin dashboard: recent chats, repo clicks, searches, and
// contact messages, so the owner can see activity without clicking each Telegram
// link. HTTP Basic auth against the ADMIN_PASSWORD secret.
//
// On the Cloudflare demo host (c.) the page sits behind Cloudflare Access
// instead. index.ts verifies the Access JWT and passes the signed-in viewer in,
// and contact details are masked there.

import { initials, maskEmail } from "./edge";

export interface AdminEnv {
  DB: D1Database;
  ADMIN_PASSWORD?: string;
}

// Who is looking, when the page is reached through Cloudflare Access.
export interface AdminViewer {
  email: string;
  expires: number | null; // Access session expiry, seconds since epoch
  ip: string;
  place: string;
  network: string;
  colo: string;
}

export async function handleAdmin(request: Request, env: AdminEnv, opts: { viewer?: AdminViewer } = {}): Promise<Response> {
  const viewer = opts.viewer;
  if (!viewer) {
    const denied = passwordCheck(request, env);
    if (denied) return denied;
  }

  const [chats, clicks, searches, contacts] = await Promise.all([
    query(
      env,
      "SELECT s.id, s.created_at, s.repo, s.visitor_id, s.city, s.country, s.browser, (SELECT COUNT(*) FROM chat_messages m WHERE m.session_id = s.id) AS msgs FROM chat_sessions s ORDER BY s.rowid DESC LIMIT 50",
    ),
    query(env, "SELECT created_at, repo, visitor_id, city, country, browser FROM events WHERE type='repo_click' ORDER BY rowid DESC LIMIT 50"),
    query(env, "SELECT created_at, input, goal, city, country, browser FROM usage ORDER BY rowid DESC LIMIT 50"),
    query(env, "SELECT created_at, name, email, city, country, message FROM messages ORDER BY rowid DESC LIMIT 30"),
  ]);

  const headers: Record<string, string> = { "content-type": "text/html; charset=utf-8" };
  if (viewer) headers["cache-control"] = "no-store";
  return new Response(adminHtml({ chats, clicks, searches, contacts }, viewer), { headers });
}

function passwordCheck(request: Request, env: AdminEnv): Response | null {
  if (!env.ADMIN_PASSWORD) {
    return new Response("Admin is not configured. Set ADMIN_PASSWORD with `wrangler secret put`.", {
      status: 503,
      headers: { "content-type": "text/plain" },
    });
  }
  if (!authorized(request, env.ADMIN_PASSWORD)) {
    return new Response("Authentication required.", {
      status: 401,
      headers: { "WWW-Authenticate": 'Basic realm="reporecommender admin", charset="UTF-8"' },
    });
  }
  return null;
}

function authorized(request: Request, password: string): boolean {
  const header = request.headers.get("Authorization") || "";
  const m = header.match(/^Basic (.+)$/);
  if (!m) return false;
  let decoded = "";
  try {
    decoded = atob(m[1]!);
  } catch {
    return false;
  }
  const given = decoded.slice(decoded.indexOf(":") + 1); // ignore the username
  // Constant-time-ish compare.
  if (given.length !== password.length) return false;
  let diff = 0;
  for (let i = 0; i < given.length; i++) diff |= given.charCodeAt(i) ^ password.charCodeAt(i);
  return diff === 0;
}

async function query(env: AdminEnv, sql: string): Promise<Record<string, unknown>[]> {
  try {
    const r = await env.DB.prepare(sql).all();
    return (r.results as Record<string, unknown>[]) || [];
  } catch (err) {
    console.log("admin query error", err instanceof Error ? err.message : String(err));
    return [];
  }
}

const esc = (s: unknown): string =>
  String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c] as string);

const when = (iso: unknown): string => String(iso ?? "").slice(0, 16).replace("T", " ");
const vshort = (v: unknown): string => String(v ?? "").slice(0, 8);
const place = (row: Record<string, unknown>): string => [row.city, row.country].filter(Boolean).map(esc).join(", ") || "?";

const utc = (sec: number | null): string => (sec ? new Date(sec * 1000).toISOString().slice(0, 16).replace("T", " ") + " UTC" : "");

interface AdminData {
  chats: Record<string, unknown>[];
  clicks: Record<string, unknown>[];
  searches: Record<string, unknown>[];
  contacts: Record<string, unknown>[];
}

function viewerBanner(v: AdminViewer): string {
  const where = [v.place, v.network].filter(Boolean).map(esc).join(" · ");
  return `<div class="who"><p><b>Signed in with Cloudflare Access</b> as <b>${esc(v.email)}</b>${v.expires ? `. Session ends ${esc(utc(v.expires))}` : ""}.</p>
<p>The Worker verified the Access JWT (signature, audience, issuer, expiry) before showing this page. Your request reached Cloudflare in <b>${esc(v.colo || "?")}</b> from ${esc(v.ip || "?")}${where ? `, ${where}` : ""}.</p>
<p class="muted">Contact details are masked on this host.</p></div>`;
}

function adminHtml(d: AdminData, viewer?: AdminViewer): string {
  const chatRows = d.chats
    .map(
      (r) =>
        `<tr><td>${esc(when(r.created_at))}</td><td><a href="https://github.com/${esc(r.repo)}" target="_blank" rel="noopener">${esc(r.repo)}</a></td><td>${esc(r.msgs)}</td><td>${esc(vshort(r.visitor_id))}</td><td>${place(r)}</td><td>${esc(r.browser)}</td><td><a href="/c/${esc(r.id)}" target="_blank" rel="noopener">view</a></td></tr>`,
    )
    .join("");
  const clickRows = d.clicks
    .map(
      (r) =>
        `<tr><td>${esc(when(r.created_at))}</td><td><a href="https://github.com/${esc(r.repo)}" target="_blank" rel="noopener">${esc(r.repo)}</a></td><td>${esc(vshort(r.visitor_id))}</td><td>${place(r)}</td><td>${esc(r.browser)}</td></tr>`,
    )
    .join("");
  const searchRows = d.searches
    .map((r) => `<tr><td>${esc(when(r.created_at))}</td><td>${esc(r.input)}</td><td>${esc(r.goal)}</td><td>${place(r)}</td><td>${esc(r.browser)}</td></tr>`)
    .join("");
  const contactRows = d.contacts
    .map((r) => {
      const msg = String(r.message ?? "");
      const name = viewer ? initials(r.name) : String(r.name ?? "");
      const email = viewer ? maskEmail(r.email) : String(r.email ?? "");
      const text = viewer ? `(${msg.length} characters, hidden here)` : msg.slice(0, 140);
      return `<tr><td>${esc(when(r.created_at))}</td><td>${esc(name)}</td><td>${esc(email)}</td><td>${place(r)}</td><td>${esc(text)}</td></tr>`;
    })
    .join("");

  const section = (title: string, headers: string[], rows: string, empty: string) =>
    `<h2>${esc(title)}</h2>${rows ? `<table><thead><tr>${headers.map((x) => `<th>${esc(x)}</th>`).join("")}</tr></thead><tbody>${rows}</tbody></table>` : `<p class="empty">${esc(empty)}</p>`}`;

  return `<!doctype html><html lang="en"><head><meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/><meta name="robots" content="noindex"/>
<title>Repo Recommender admin</title>
<style>
:root{--bg:#0b0f10;--panel:#131a1c;--ink:#e8f0ee;--muted:#8aa0a0;--green:#21c08b;--line:#223033}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.5 ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
.wrap{width:min(1100px,94vw);margin:0 auto;padding:28px 0 64px}
h1{font-size:20px;margin:0 0 4px}.sub{color:var(--muted);margin:0 0 24px;font-size:13px}
h2{font-size:15px;margin:30px 0 10px}
table{width:100%;border-collapse:collapse;font-size:13px}
th{text-align:left;color:var(--muted);font-weight:600;padding:7px 10px;border-bottom:1px solid var(--line)}
td{padding:7px 10px;border-bottom:1px solid var(--line);vertical-align:top}
tr:hover td{background:var(--panel)}
a{color:var(--green);text-decoration:none}a:hover{text-decoration:underline}
.empty{color:var(--muted)}
.counts{display:flex;gap:18px;flex-wrap:wrap;color:var(--muted);font-size:13px}
.counts b{color:var(--ink)}
.who{border:1px solid var(--green);border-radius:10px;padding:12px 14px;margin:0 0 22px;background:var(--panel)}
.who p{margin:0 0 6px}.who p:last-child{margin:0}.who .muted{color:var(--muted);font-size:13px}
</style></head><body><div class="wrap">
<h1>Repo Recommender admin</h1>
<p class="sub">Anonymous activity. No emails required.</p>
${viewer ? viewerBanner(viewer) : ""}
<div class="counts"><span><b>${d.chats.length}</b> chats</span><span><b>${d.clicks.length}</b> repo clicks</span><span><b>${d.searches.length}</b> searches</span><span><b>${d.contacts.length}</b> messages</span></div>
${section("Chats", ["When", "Repo", "Msgs", "Visitor", "Where", "Browser", ""], chatRows, "No chats yet.")}
${section("Repo clicks", ["When", "Repo", "Visitor", "Where", "Browser"], clickRows, "No clicks yet.")}
${section("Searches", ["When", "Project", "Goal", "Where", "Browser"], searchRows, "No searches yet.")}
${section("Contact messages", ["When", "Name", "Email", "Where", "Message"], contactRows, "No messages yet.")}
</div></body></html>`;
}
