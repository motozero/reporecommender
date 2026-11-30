// Unit tests for the chat Markdown renderer. Model output is untrusted, so the
// first job is escaping; the second is turning the Markdown Claude writes into
// clean HTML instead of showing raw asterisks and backticks.
//
// Run: npm test

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { renderMarkdown, renderInline } from "../src/markdown.ts";

describe("chat markdown", () => {
  it("escapes HTML from the model", () => {
    const html = renderMarkdown('<script>alert(1)</script> and <img src=x onerror="y">');
    assert.doesNotMatch(html, /<script|<img/);
    assert.match(html, /&lt;script&gt;/);
  });

  it("renders bold labels, numbered steps, and inline code that contains a URL", () => {
    const html = renderMarkdown(
      "**Quick start:**\n1. Install: `go install github.com/projectdiscovery/nuclei/v3/cmd/nuclei@latest`.\n2. Scan: `nuclei -u https://reporadar.io`. Templates download automatically.",
    );
    assert.match(html, /<p><strong>Quick start:<\/strong><\/p>/);
    assert.match(html, /<ol><li>Install: <code>go install github\.com\/projectdiscovery\/nuclei\/v3\/cmd\/nuclei@latest<\/code>\.<\/li>/);
    assert.match(html, /<code>nuclei -u https:\/\/reporadar\.io<\/code>/);
    assert.doesNotMatch(html, /<a /);
  });

  it("keeps one numbered list across blank lines and honours a later start number", () => {
    assert.equal((renderMarkdown("1. one\n\n2. two").match(/<ol/g) ?? []).length, 1);
    assert.match(renderMarkdown("3. third\n4. fourth"), /<ol start="3">/);
  });

  it("renders bullets, italics, and links, and refuses non-http links", () => {
    const html = renderMarkdown("- *Tradeoff*: see [docs](https://example.com/docs).\n- [bad](javascript:alert(1))");
    assert.match(html, /<ul><li><em>Tradeoff<\/em>: see <a href="https:\/\/example\.com\/docs" target="_blank" rel="noopener noreferrer nofollow">docs<\/a>\.<\/li>/);
    assert.doesNotMatch(html, /href="javascript/);
  });

  it("renders fenced code blocks without touching their contents", () => {
    const html = renderMarkdown("Run this:\n```bash\nnuclei -u https://x.test **not bold**\n```");
    assert.match(html, /<pre><code>nuclei -u https:\/\/x\.test \*\*not bold\*\*<\/code><\/pre>/);
  });

  it("renders a simple table and treats headings as bold lines", () => {
    const html = renderMarkdown("## Options\n| Tool | Use |\n| --- | --- |\n| `nuclei` | scans |");
    assert.match(html, /<p><strong>Options<\/strong><\/p>/);
    assert.match(html, /<table><thead><tr><th>Tool<\/th><th>Use<\/th><\/tr><\/thead><tbody><tr><td><code>nuclei<\/code><\/td><td>scans<\/td><\/tr><\/tbody><\/table>/);
  });

  it("links bare URLs but leaves trailing punctuation outside the link", () => {
    assert.equal(
      renderInline("See https://github.com/projectdiscovery/nuclei."),
      'See <a href="https://github.com/projectdiscovery/nuclei" target="_blank" rel="noopener noreferrer nofollow">https://github.com/projectdiscovery/nuclei</a>.',
    );
  });
});
