// Renders the small Markdown subset Claude uses in chat replies into HTML:
// paragraphs, bullet and numbered lists, bold, italics, inline and fenced code,
// links, simple tables, quotes, and rules. Everything is escaped first and links
// are limited to http and https, so model output can never inject markup. The
// chat API sends this HTML to the browser, and the owner transcript uses it too.

const ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ESCAPES[c] ?? c);
}

function safeUrl(raw: string): string | null {
  try {
    const url = new URL(raw);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
  } catch {
    return null;
  }
}

function emphasis(text: string): string {
  return escapeHtml(text)
    .replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[^*\w])\*([^*\s][^*\n]*?)\*(?![*\w])/g, "$1<em>$2</em>");
}

function linkify(text: string): string {
  const token = /\[([^\]\n]{1,240})\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s<]+)/g;
  let out = "";
  let cursor = 0;
  for (const match of text.matchAll(token)) {
    out += emphasis(text.slice(cursor, match.index));
    let raw = match[2] ?? match[3] ?? "";
    const trail = match[2] ? "" : (raw.match(/[.,;:!?)]+$/)?.[0] ?? "");
    if (trail) raw = raw.slice(0, -trail.length);
    const url = safeUrl(raw);
    out += url
      ? `<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer nofollow">${emphasis(match[1] ?? raw)}</a>${trail ? emphasis(trail) : ""}`
      : emphasis(match[0]);
    cursor = (match.index ?? 0) + match[0].length;
  }
  return out + emphasis(text.slice(cursor));
}

// Inline code is cut out first, so a URL or asterisk inside backticks stays code.
export function renderInline(text: string): string {
  return text
    .split(/(`[^`\n]+`)/)
    .map((part) =>
      part.length > 2 && part.startsWith("`") && part.endsWith("`")
        ? `<code>${escapeHtml(part.slice(1, -1))}</code>`
        : linkify(part),
    )
    .join("");
}

const TABLE_ROW = /^\s*\|.*\|\s*$/;
const TABLE_RULE = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;
const cells = (row: string) => row.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());

export function renderMarkdown(value: string): string {
  const lines = String(value).replace(/\r\n?/g, "\n").trim().split("\n");
  const html: string[] = [];
  let list: "ul" | "ol" | null = null;
  const closeList = () => {
    if (list) html.push(`</${list}>`);
    list = null;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";

    if (/^\s*```/.test(line)) {
      closeList();
      const body: string[] = [];
      for (i++; i < lines.length && !/^\s*```/.test(lines[i] ?? ""); i++) body.push(lines[i] ?? "");
      html.push(`<pre><code>${escapeHtml(body.join("\n"))}</code></pre>`);
      continue;
    }

    if (TABLE_ROW.test(line) && TABLE_RULE.test(lines[i + 1] ?? "")) {
      closeList();
      const head = cells(line);
      const rows: string[][] = [];
      for (i += 2; i < lines.length && TABLE_ROW.test(lines[i] ?? ""); i++) rows.push(cells(lines[i] ?? ""));
      i--;
      html.push(
        `<table><thead><tr>${head.map((c) => `<th>${renderInline(c)}</th>`).join("")}</tr></thead>` +
          `<tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${renderInline(c)}</td>`).join("")}</tr>`).join("")}</tbody></table>`,
      );
      continue;
    }

    const bullet = line.match(/^\s*[-*•]\s+(.+)$/);
    const numbered = line.match(/^\s*(\d+)[.)]\s+(.+)$/);
    if (bullet || numbered) {
      const kind = bullet ? "ul" : "ol";
      if (list !== kind) {
        closeList();
        list = kind;
        const start = numbered && numbered[1] !== "1" ? ` start="${Number(numbered[1])}"` : "";
        html.push(`<${kind}${start}>`);
      }
      html.push(`<li>${renderInline(bullet ? (bullet[1] ?? "") : (numbered?.[2] ?? ""))}</li>`);
      continue;
    }

    // A blank line inside a list keeps the list open, so numbering does not restart.
    if (!line.trim()) continue;
    closeList();

    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      html.push("<hr>");
      continue;
    }
    const quote = line.match(/^\s*>\s?(.*)$/);
    if (quote) {
      html.push(`<blockquote><p>${renderInline(quote[1] ?? "")}</p></blockquote>`);
      continue;
    }
    const heading = line.match(/^\s*#{1,6}\s+(.+)$/);
    html.push(`<p>${heading ? `<strong>${renderInline(heading[1] ?? "")}</strong>` : renderInline(line)}</p>`);
  }
  closeList();
  return html.join("");
}
