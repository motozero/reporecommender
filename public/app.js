// One script, loaded on the home page and the contact page. Each block guards on
// the element it needs, so it is safe wherever it runs.

const form = document.getElementById("form");
const submit = document.getElementById("submit");
const statusEl = document.getElementById("status");
const sourceEl = document.getElementById("source");
const resultsEl = document.getElementById("results");

// Hosts. reporecommender.com serves these pages through Cloudflare from a private
// Google Cloud VM, and a visitor solves Turnstile once for a 12 hour pass that
// rides along on every API call. gcp.reporecommender.com is the unprotected copy.
// It serves the pages straight from Google Cloud and calls its own API Worker,
// with no Turnstile and no pass. Anywhere else, like local dev, calls the
// same-origin API.
const PROTECTED_HOSTS = ["reporecommender.com"];
const OPEN_API_BASES = { "gcp.reporecommender.com": "https://reporecommender-gcp.let-s-go-christo.workers.dev" };
const PROTECTED = PROTECTED_HOSTS.includes(location.hostname);
const OPEN_COPY = Object.prototype.hasOwnProperty.call(OPEN_API_BASES, location.hostname);
const DEMO = PROTECTED || OPEN_COPY;
const API_BASE = OPEN_COPY ? OPEN_API_BASES[location.hostname] : "";
const TURNSTILE_SITE_KEY = "0x4AAAAAAGaRwPqa1GiZYt1v";
const PASS_KEY = "rr_pass";

// POST JSON to the API. On a protected host it adds the pass, getting one first
// if needed, and runs Turnstile again once if the server says the pass is no good.
// gcp. sends the call as is. passive: never prompt for Turnstile, just skip the
// call (used for click events).
async function postJson(path, body, opts = {}) {
  const headers = { "content-type": "application/json" };
  if (PROTECTED) {
    const pass = opts.passive ? storedPass() : await humanPass();
    if (!pass) return null;
    headers.authorization = "Bearer " + pass;
  }
  let res;
  try {
    res = await fetch(API_BASE + path, { method: "POST", headers, body: JSON.stringify(body), keepalive: Boolean(opts.keepalive) });
  } catch (err) {
    if (PROTECTED) clearPass();
    if (DEMO) throw new Error("Could not reach the RepoRecommender API. Wait a minute and try again.");
    throw err;
  }
  if (PROTECTED && res.status === 401 && !opts.retried && !opts.passive) {
    clearPass();
    return postJson(path, body, { ...opts, retried: true });
  }
  // Without a custom error rule, an edge block arrives as Cloudflare's HTML page.
  // Show the status and Ray ID, which match the event in Security Events.
  if (DEMO && !res.ok && !(res.headers.get("content-type") || "").includes("application/json")) {
    if (PROTECTED) clearPass();
    const ray = (res.headers.get("cf-ray") || "").split("-")[0];
    const what = PROTECTED ? "Cloudflare blocked that request" : "The API could not answer";
    throw new Error(`${what} (HTTP ${res.status}${ray ? ", Ray ID " + ray : ""}).`);
  }
  // Custom error rules answer edge blocks on the API with JSON that says so
  // ("edge": true) and carries the Ray ID. The pass may be the problem, so drop
  // it before showing the message.
  if (PROTECTED && !res.ok) {
    const edge = await res.clone().json().catch(() => null);
    if (edge && edge.edge) {
      clearPass();
      throw new Error(edge.error || `Cloudflare blocked that request (HTTP ${res.status}).`);
    }
  }
  return res;
}

function storedPass() {
  try {
    const p = JSON.parse(localStorage.getItem(PASS_KEY) || "null");
    if (p && p.pass && p.expiresAt - 60000 > Date.now()) return p.pass;
  } catch (_) {
    /* fall through */
  }
  return "";
}

function clearPass() {
  try {
    localStorage.removeItem(PASS_KEY);
  } catch (_) {
    /* ignore */
  }
}

let passInFlight = null;
function humanPass() {
  const existing = storedPass();
  if (existing) return Promise.resolve(existing);
  if (!passInFlight) {
    passInFlight = solveTurnstile()
      .then(exchangeToken)
      .finally(() => {
        passInFlight = null;
      });
  }
  return passInFlight;
}

// Trade the one-time Turnstile token for the 12 hour pass.
async function exchangeToken(token) {
  const res = await fetch(API_BASE + "/api/verify", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ turnstileToken: token }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.pass) {
    throw new Error(data.error === "turnstile_failed" ? "The human check did not pass. Please try again." : data.error || `Human check failed (${res.status}).`);
  }
  try {
    localStorage.setItem(PASS_KEY, JSON.stringify({ pass: data.pass, expiresAt: data.expiresAt }));
  } catch (_) {
    /* private mode: the pass lasts for this page only */
  }
  return data.pass;
}

let turnstileLoaded = null;
function loadTurnstile() {
  if (window.turnstile) return Promise.resolve(window.turnstile);
  if (!turnstileLoaded) {
    turnstileLoaded = new Promise((resolve, reject) => {
      const s = document.createElement("script");
      s.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
      s.async = true;
      s.onload = () => resolve(window.turnstile);
      s.onerror = () => {
        turnstileLoaded = null;
        reject(new Error("Could not load the human check. Check your connection and try again."));
      };
      document.head.appendChild(s);
    });
  }
  return turnstileLoaded;
}

// Shows the Turnstile widget in a small card until it produces a token.
function solveTurnstile() {
  return loadTurnstile().then(
    (ts) =>
      new Promise((resolve, reject) => {
        const gate = document.createElement("div");
        gate.className = "ts-gate";
        gate.setAttribute("role", "dialog");
        gate.setAttribute("aria-label", "Human check");
        const note = document.createElement("p");
        note.textContent = "Quick check that you're human. You won't see this again for 12 hours.";
        const slot = document.createElement("div");
        gate.append(note, slot);
        document.body.appendChild(gate);
        let widgetId = null;
        const finish = (fn, value, delay) => {
          setTimeout(() => {
            try {
              if (widgetId !== null) ts.remove(widgetId);
            } catch (_) {
              /* already gone */
            }
            gate.remove();
          }, delay);
          fn(value);
        };
        widgetId = ts.render(slot, {
          sitekey: TURNSTILE_SITE_KEY,
          action: "rr_pass",
          callback: (token) => finish(resolve, token, 700),
          "error-callback": () => finish(reject, new Error("The human check could not finish. Please try again."), 0),
          "timeout-callback": () => finish(reject, new Error("The human check timed out. Please try again."), 0),
        });
      }),
  );
}

// The last search context, so click and chat events can carry it.
let lastInput = "";
let lastGoal = "";
let openChat = function () {};

// A random, anonymous visitor id kept in the browser. No email, no login: it
// just ties a person's clicks and chats together.
function visitorId() {
  let id = localStorage.getItem("rr_vid");
  if (!id) {
    id = (crypto.randomUUID && crypto.randomUUID()) || String(Date.now()) + Math.random().toString(16).slice(2);
    localStorage.setItem("rr_vid", id);
  }
  return id;
}

// Home page: the recommender.
if (form) {
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    run(document.getElementById("repoUrl").value.trim(), document.getElementById("goal").value.trim());
  });

  // Example buttons fill the form and run it, so a first-time visitor sees a real
  // result without having to think of an input.
  document.querySelectorAll(".example").forEach((btn) => {
    btn.addEventListener("click", () => {
      const site = btn.getAttribute("data-site");
      const goal = btn.getAttribute("data-goal");
      document.getElementById("repoUrl").value = site;
      document.getElementById("goal").value = goal;
      run(site, goal);
      form.scrollIntoView({ behavior: "smooth", block: "start" });
    });
  });
}

async function run(repoUrl, goal) {
  if (!repoUrl || !goal) return;
  lastInput = repoUrl;
  lastGoal = goal;
  setBusy(true);
  sourceEl.hidden = true;
  resultsEl.innerHTML = "";

  try {
    if (PROTECTED && !storedPass()) {
      showStatus("One quick check that you're human, then the search starts.");
      await humanPass();
    }
    showStatus("Reading your site, then searching GitHub for projects that add this. This takes about 20 seconds.");
    const res = await postJson("/api/recommend", { repoUrl, goal });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status}).`);
    render(data);
  } catch (err) {
    showStatus(err.message || "Something went wrong.", true);
  } finally {
    setBusy(false);
  }
}

function render(data) {
  if (data.source) {
    sourceEl.innerHTML = `
      <h2>${escapeHtml(data.source.fullName)}</h2>
      <p>${escapeHtml(data.source.purpose)}</p>
      <div class="stack">${(data.source.stack || [])
        .map((s) => `<span class="chip">${escapeHtml(s)}</span>`)
        .join("")}</div>`;
    sourceEl.hidden = false;
  }

  const recs = data.recommendations || [];
  if (recs.length === 0) {
    showStatus("Nothing found for that goal. Try rephrasing it.", false);
    return;
  }
  showStatus(`${recs.length} projects to add "${escapeHtml(data.goal)}".`);
  resultsEl.innerHTML = recs.map(card).join("");
}

function card(r, i) {
  return `
    <article class="card">
      <div class="head">
        <span class="rank">#${i + 1}</span>
        <span class="stars">★ ${formatStars(r.stars)}</span>
      </div>
      <a class="name" href="${escapeAttr(r.url)}" target="_blank" rel="noopener" data-repo="${escapeAttr(r.fullName)}">${escapeHtml(r.fullName)}</a>
      <span class="lang">${escapeHtml(r.language || "")}</span>
      <p class="line"><b>What:</b> ${inlineMarkdown(r.whatIsIt || "")}</p>
      <p class="line"><b>Why:</b> ${inlineMarkdown(r.why || "")}</p>
      <p class="line"><b>How:</b> ${inlineMarkdown(r.how || "")}</p>
      <div class="ratings">
        ${ratingRow("Ease", r.ratings.easeOfUse)}
        ${ratingRow("Impact", r.ratings.impact)}
      </div>
      <div class="metrics">
        <span>Updated ${relativeTime(r.lastUpdated)}</span>
        <span>${metricNum(r.velocity90d)} commits/90d</span>
        <span>${metricNum(r.forks)} forks</span>
        <span>${metricNum(r.contributors)} contributors</span>
      </div>
      <button type="button" class="chat-btn" data-repo="${escapeAttr(r.fullName)}">💬 Chat with this repo</button>
    </article>`;
}

function relativeTime(iso) {
  if (!iso) return "unknown";
  const days = Math.floor((Date.now() - new Date(iso).getTime()) / 86400000);
  if (days <= 0) return "today";
  if (days === 1) return "yesterday";
  if (days < 30) return days + "d ago";
  if (days < 365) return Math.floor(days / 30) + "mo ago";
  return Math.floor(days / 365) + "y ago";
}

function metricNum(n) {
  if (n === null || n === undefined) return "n/a";
  return formatStars(n);
}

function ratingRow(label, value) {
  const pct = Math.max(0, Math.min(5, value)) * 20;
  const color = value >= 4 ? "var(--green)" : value >= 3 ? "var(--amber)" : "var(--red)";
  return `<span class="rate">${label}<span class="bar"><i style="width:${pct}%;background:${color}"></i></span></span>`;
}

function formatStars(n) {
  if (n >= 1000) return (n / 1000).toFixed(1).replace(/\.0$/, "") + "k";
  return String(n);
}

function setBusy(busy) {
  submit.disabled = busy;
  submit.textContent = busy ? "Working..." : "Find enhancements";
}

function showStatus(msg, isError) {
  statusEl.textContent = msg;
  statusEl.classList.toggle("error", Boolean(isError));
  statusEl.hidden = false;
}

// Contact page: post to the Resend-backed endpoint.
const contactForm = document.getElementById("contact-form");
if (contactForm) {
  const contactStatus = document.getElementById("contact-status");
  const contactSubmit = document.getElementById("contact-submit");

  contactForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    const payload = {
      name: document.getElementById("name").value.trim(),
      email: document.getElementById("email").value.trim(),
      message: document.getElementById("message").value.trim(),
      website: document.getElementById("website").value.trim(), // honeypot
    };
    if (!payload.name || !payload.email || !payload.message) return;

    contactSubmit.disabled = true;
    contactSubmit.textContent = "Sending...";
    setContactStatus("Sending your message.");

    try {
      const res = await postJson("/api/contact", payload);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `Could not send (${res.status}).`);
      contactForm.reset();
      setContactStatus("Thanks. Your message is on its way.");
    } catch (err) {
      setContactStatus(err.message || "Something went wrong.", true);
    } finally {
      contactSubmit.disabled = false;
      contactSubmit.textContent = "Send";
    }
  });

  function setContactStatus(msg, isError) {
    contactStatus.textContent = msg;
    contactStatus.classList.toggle("error", Boolean(isError));
    contactStatus.hidden = false;
  }
}

// Repo-click tracking and chat-with-a-repo, wired by delegation on the grid.
if (resultsEl) {
  resultsEl.addEventListener("click", (e) => {
    const link = e.target.closest("a.name");
    if (link) {
      trackClick(link.getAttribute("data-repo"));
      return; // let the link open as normal
    }
    const btn = e.target.closest(".chat-btn");
    if (btn) {
      e.preventDefault();
      openChat(btn.getAttribute("data-repo"));
    }
  });
}

function trackClick(repo) {
  if (!repo) return;
  // keepalive: still sends as the new tab opens. Best effort, never prompts.
  postJson("/api/event", { visitorId: visitorId(), type: "repo_click", repo, input: lastInput, goal: lastGoal }, { keepalive: true, passive: true }).catch(
    () => {},
  );
}

const chatModal = document.getElementById("chat-modal");
if (chatModal) {
  const chatTitle = document.getElementById("chat-title");
  const chatLog = document.getElementById("chat-log");
  const chatForm = document.getElementById("chat-form");
  const chatText = document.getElementById("chat-text");
  const chatClose = document.getElementById("chat-close");
  let chatRepo = "";
  let chatSession = "";

  openChat = function (repo) {
    chatRepo = repo;
    chatSession = (crypto.randomUUID && crypto.randomUUID()) || String(Date.now()) + Math.random().toString(16).slice(2);
    chatTitle.textContent = "Chat about " + repo;
    chatLog.innerHTML = "";
    appendChat("bot", "Ask anything about " + repo + " for your project.");
    chatModal.hidden = false;
    chatText.value = "";
    chatText.focus();
  };

  const closeChat = () => {
    chatModal.hidden = true;
  };
  chatClose.addEventListener("click", closeChat);
  chatModal.addEventListener("click", (e) => {
    if (e.target === chatModal) closeChat();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !chatModal.hidden) closeChat();
  });

  chatForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    const text = chatText.value.trim();
    if (!text) return;
    appendChat("you", text);
    chatText.value = "";
    const thinking = appendChat("bot", "thinking...");
    try {
      const res = await postJson("/api/chat", { visitorId: visitorId(), sessionId: chatSession, repo: chatRepo, input: lastInput, goal: lastGoal, message: text });
      const data = await res.json();
      // replyHtml is rendered on the server from the model's Markdown, escaped first.
      if (res.ok && data.replyHtml) thinking.innerHTML = data.replyHtml;
      else thinking.textContent = res.ok ? data.reply || "(no reply)" : data.error || "Something went wrong.";
    } catch (err) {
      thinking.textContent = DEMO && err && err.message ? err.message : "Could not reach the chat service.";
    }
    chatLog.scrollTop = chatLog.scrollHeight;
  });

  function appendChat(who, text) {
    const div = document.createElement("div");
    div.className = "chat-msg " + (who === "you" ? "you" : "bot");
    div.textContent = text;
    chatLog.appendChild(div);
    chatLog.scrollTop = chatLog.scrollHeight;
    return div;
  }
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}
function escapeAttr(s) {
  return escapeHtml(s);
}
// Card text can carry `code` and **bold** from the model. Escape first, then
// add only those two tags.
function inlineMarkdown(s) {
  return escapeHtml(s)
    .replace(/`([^`\n]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
}
