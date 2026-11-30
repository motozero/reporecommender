# Lesson 27: showing how it works

![The How it works diagram on the About page. A browser and an AI agent reach one Cloudflare Worker, whose website, API, and MCP server feed one shared engine. The engine calls AI Gateway in front of Claude Opus 5.5, the GitHub API, and D1](./assets/about-how-it-works.png)

**What it is.** One picture of the running system, on the site itself, for the visitor who asks how this
actually works. The README and the lessons explain how it was built. The About page explains what is live.

**How we used it here.** A "How it works" section sits under the story on
[the About page](https://reporecommender.com/about#how-it-works). It shows two ways in (a browser over
HTTPS, an AI agent over MCP), one Cloudflare Worker that holds the website, the API, and the MCP server on
a Durable Object, the shared engine's four steps, and the three services it calls (AI Gateway in front of
Claude Opus 5.5, the GitHub API, and D1). Green outlines mark Cloudflare products, and the caption says so.

Three decisions shaped it.

- **Drawn from the code.** The boxes come from the routes in `src/index.ts`, the steps in
  `src/engine.ts`, and the bindings in `wrangler.jsonc`. That is why the Durable Object behind the MCP
  server is on it.
- **Built in HTML and CSS.** It stays sharp, it stacks into one column on a phone, screen readers can read
  it, and changing a model name is a one line text edit.
- **One picture, kept current.** The lesson diagrams record how the build went. This one shows
  production, so it changes in the same commit as production.

**The war story (the stale stylesheet).** Right after the deploy, the first load showed the diagram as
plain text. The new HTML had arrived with the old stylesheet. One refresh fixed it, and the CSS is served
with `must-revalidate`, so returning visitors pick up the new file. If it happens again, version the
stylesheet link (for example `/styles.css?v=2`) in the same deploy that changes the markup.

**How to use it.**

1. List what a visitor needs. Usually that is who calls it, what runs where, and what it depends on.
2. Read the code behind each box. Routes, bindings, and the main function are enough.
3. Mark the platform pieces and explain the marking in a caption.
4. Check it at desktop and phone widths before you ship.
5. Put it where people look, and give it a link you can share, here `/about#how-it-works`.

**Gotchas.**

- Every box is a promise. If you switch models or add a service, update the picture in the same change.
- Text inside an image is invisible to screen readers and search. Real HTML text is neither.
- Resist drawing everything. The admin dashboard, the contact form, and the Telegram pings are real, and
  none of them help a visitor understand the product.
