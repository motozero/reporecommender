// RepoRecommender origin for the Google Cloud demo.
// Serves the static site from PUBLIC_DIR, plus GET /headers, which echoes every
// request header so you can compare what reaches the origin directly
// (gcp.reporecommender.com) with what arrives through Cloudflare
// (reporecommender.com). No dependencies. Node 18 or newer.
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { readFile, stat } from "node:fs/promises";

const ROOT = path.resolve(process.env.PUBLIC_DIR || "/srv/rr/public");
const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || "127.0.0.1";
const SITE = process.env.SITE || os.hostname();

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
};

// Maps a URL path to a file under ROOT. /about serves about.html, / serves
// index.html, and anything that resolves outside ROOT is refused.
async function findFile(urlPath) {
  let rel;
  try {
    rel = decodeURIComponent(urlPath);
  } catch {
    return null;
  }
  if (rel.endsWith("/")) rel += "index.html";
  const candidates = path.extname(rel) ? [rel] : [rel, rel + ".html"];
  for (const candidate of candidates) {
    const full = path.resolve(ROOT, "." + candidate);
    if (!full.startsWith(ROOT + path.sep)) return null;
    try {
      if ((await stat(full)).isFile()) return full;
    } catch {
      // try the next candidate
    }
  }
  return null;
}

function send(res, status, type, body, extra = {}) {
  res.writeHead(status, { "content-type": type, "cache-control": "no-store", ...extra });
  res.end(body);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", "http://origin.local");
  res.setHeader("x-served-by", `gcp-${SITE}`);
  try {
    if (url.pathname === "/headers") {
      const report = {
        servedBy: `gcp-${SITE}`,
        method: req.method,
        path: url.pathname,
        peerAddress: req.socket.remoteAddress,
        headers: req.headers,
      };
      return send(res, 200, "application/json; charset=utf-8", JSON.stringify(report, null, 2) + "\n");
    }
    if (url.pathname === "/healthz") return send(res, 200, "text/plain", "ok\n");
    if (req.method !== "GET" && req.method !== "HEAD") {
      return send(res, 405, "text/plain", "Method not allowed\n", { allow: "GET, HEAD" });
    }
    const file = await findFile(url.pathname);
    if (!file) return send(res, 404, "text/plain; charset=utf-8", "Not found\n");
    const ext = path.extname(file);
    const body = await readFile(file);
    res.writeHead(200, {
      "content-type": TYPES[ext] || "application/octet-stream",
      "content-length": body.length,
      // Pages, scripts and styles revalidate every 5 minutes so a deploy shows up
      // fast. Images keep a day.
      "cache-control": [".html", ".js", ".css"].includes(ext) ? "public, max-age=300" : "public, max-age=86400",
      "x-content-type-options": "nosniff",
    });
    res.end(req.method === "HEAD" ? undefined : body);
  } catch (err) {
    console.error(err);
    if (!res.headersSent) send(res, 500, "text/plain", "Server error\n");
  }
});

server.listen(PORT, HOST, () => console.log(`origin listening on ${HOST}:${PORT}, serving ${ROOT}`));
