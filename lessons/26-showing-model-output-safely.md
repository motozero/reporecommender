# Lesson 26: showing model output safely

![A Claude reply in Markdown is escaped first, then a small safe subset is rendered for the chat bubble and the transcript page, with http and https links only, while the raw text is saved in D1](./assets/safe-markdown-handdrawn.png)

**What it is.** Models answer in Markdown. Shown as plain text, a good answer looks broken, full of
asterisks, backticks, and pound signs. Dropped into the page as HTML without care, the model, or a README
the model read, can put its own markup on your site. The job is to render the formatting and nothing else.

**How we used it here.** `/api/chat` now returns two fields, `reply` (the raw Markdown) and `replyHtml`.
The HTML comes from `src/markdown.ts`, about 130 lines with one rule above all others. Escape everything
first. Only then turn a short list of patterns back into tags, namely paragraphs, bullet and numbered
lists, bold, italics, inline code, fenced code blocks, simple tables, quotes, and rules. Links must start
with `http` or `https` and get `rel="noopener noreferrer nofollow"`. Headings become bold lines, since big
headings look wrong in a chat bubble.

- The browser sets `innerHTML` only from `replyHtml`, and from nothing else.
- D1 stores the raw reply, so the owner transcript at `/c/<session_id>` renders it with the same function.
- Card text (what, why, how) gets a smaller inline version that only adds bold and code.
- The chat system prompt asks for simple Markdown with no headings or tables, so the model and the
  renderer agree.

**The war story (from screenshot to fix).** The report was a screenshot of the chat window full of literal
`**` and backticks. The quick fix is a Markdown library plus `innerHTML`, but the usual HTML sanitizers
expect a browser DOM, which a Worker does not have, and the subset a chat reply needs is small. So we
wrote a small renderer and pinned it down with seven tests. Model HTML comes out escaped, a `javascript:`
link stays plain text, code blocks keep their contents untouched, a numbered list survives blank lines,
and a bare URL does not swallow the period after it. Then one real chat on the live site confirmed the
bubble matched the preview.

**How to use it.**

1. Decide which formatting you want to show, and ask the model for exactly that in the system prompt.
2. Escape first, then convert. Never the other way round.
3. Allow only `http` and `https` links.
4. Render on the server and send HTML the client can drop in, so every surface shows the same thing.
5. Store the raw text, not the HTML, so you can change the renderer later without touching old data.

**Gotchas.**

- Prompt injection reaches formatting too. A README can ask the model to print a link, so the link rules
  matter even when you trust the model.
- Cut inline code out before looking for bold or links, or a URL inside backticks turns into a link.
- Long code lines need `overflow-x: auto` on `pre`, or one line breaks the chat layout.
- Blank lines inside a numbered list should not restart the numbering at 1.
