# Repo Recommender

Point a developer at a GitHub repo and a goal ("auth solution", "background jobs"), and return repos
that genuinely complement theirs, with a short reason and ratings.

This repo is also a teaching artifact: a disciplined Claude Code build with a lesson book in
`lessons/`. Keep both the product and the lessons accurate.

## Architecture: one engine, two surfaces

- `src/engine.ts` is the shared core: `recommend(repoUrl, goal)`. It is framework free and is the
  ONLY place recommendation logic lives.
- `src/index.ts` is the Web API surface (`/api/recommend`) for the browser frontend.
- `src/mcp.ts` is our own MCP server surface, exposing `recommend_repos` as a tool for Claude Code,
  Claude Desktop, or any agent.
- Never duplicate engine logic into a surface. Surfaces parse input, call the engine, shape output.
  The caller decides the interface: software callers use the HTTP API, model or agent callers use MCP.

## Stack and conventions

- Cloudflare Worker with Static Assets (`public/`) plus D1. TypeScript, ES modules, no frontend
  framework (plain HTML, CSS, JS).
- Run: `npm run dev` (wrangler dev), `npm run typecheck`, `npm run deploy`.
- After changing `wrangler.jsonc`, run `npm run cf-typegen`.
- Read config from `env` bindings, never from module globals.
- Claude calls go through the `reporecommender-com` AI Gateway binding. The gateway stores the
  Anthropic key (BYOK), and `ANTHROPIC_API_KEY` is an optional fallback. `src/claude.ts` is the only
  place that talks to the provider.

## Models

- Every Claude call runs on Claude Opus 5.5 (`claude-opus-5-5`), covering extraction, ranking, and
  repo chat. This replaced the Haiku plus Sonnet tiering in November 2026 to get the strongest
  reasoning on every step. It costs more and is slower per search, and the AI Gateway spend limit
  caps the cost.
- The model ids live in `MODELS` in `src/claude.ts`. To return to tiering, point `extract` at Haiku
  and `reason` at Sonnet, and note the choice in a code comment so the cost story stays legible.

## Writing style (user-facing copy)

Applies to UI text, the README, lesson files, and any text the app emits.
- No em dashes and no "--". Use commas, periods, parentheses, or split into two sentences.
- Sentence case for headings, not Title Case.
- Concrete and direct. Cut filler. Avoid AI-isms (delve, leverage, robust, seamless, comprehensive,
  "it is not X, it is Y").

## Security

- Never commit secrets. `.dev.vars` is gitignored; production uses `wrangler secret put`.
- Tokens are least privilege: the GitHub token is read only, public scope.
- Validate and bound all user input (repo URL shape, goal length) before use.
- A `.claude` quality gate blocks commits that stage secrets or break the style rules.

## Workflow

- Plan non trivial work before building. Commit in small, atomic steps.
- QA gate before calling a change done: `npm run typecheck` and a browser check of the affected page
  (use the browse skill). Lint and build are not a substitute for QA.
