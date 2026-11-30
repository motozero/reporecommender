# Lesson 25: upgrading the model, and what broke

![Moving from Haiku and Sonnet to Opus 5.5 everywhere is one change to MODELS. It surfaced two breaks, a 400 on temperature and refusals with an empty reply, each with a small fix](./assets/model-upgrade-handdrawn.png)

**What it is.** Swapping the model under a feature that already works. Here that meant leaving the
tiering from [lesson 10](./10-model-tiering-and-cost.md), where Haiku extracts and Sonnet ranks, for
Claude Opus 5.5 on every step.

**How we used it here.** Model ids live in one place, `MODELS` in `src/claude.ts`, so the switch itself
was two lines.

```ts
export const MODELS = {
  // Reads the repo or website and extracts its purpose, stack, and search queries.
  extract: "claude-opus-5-5",
  // Ranks candidates, writes the per-repo rationale, and answers repo chat.
  reason: "claude-opus-5-5",
} as const;
```

The keys used to be named after models (`haiku`, `sonnet`). Now they name the job (`extract`, `reason`),
so the next swap will not touch a single call site. The eval judge keeps its own pinned model
(`JUDGE_MODEL` in `evals/scorers.ts`), so upgrading the app does not quietly change the ruler it is
graded with.

On the live site a search went from about 1.7 cents to about 4.6 cents and now takes about 20 seconds,
so the status message says so. The spend limit from [lesson 24](./24-ai-gateway.md) caps the downside.

**The war story (two breaks the type checker could not see).** The switch typechecked, deployed, and
every search failed. Opus 5.5 rejects `temperature` with a 400 ("temperature is deprecated for this
model"), and both call sites sent it. The fix is a capability check rather than a special case.

```ts
export function supportsTemperature(model: string): boolean {
  return !/^claude-(opus|sonnet|haiku)-5/.test(model);
}
```

The second break was quieter. For some requests, such as a security-testing goal aimed at someone else's
big site, Opus 5.5 declines and returns a `stop_reason` of `"refusal"` with no text. The ranking step then
failed with "no JSON found", which tells a visitor nothing. Now a refusal becomes a plain message, "Claude
declined this request. Try a different project or goal."

**How to use it.**

1. Keep model ids in one constant, named by job, so an upgrade is a small diff you can review.
2. Read the new model's API notes before you ship. Parameters get deprecated and new stop reasons appear.
3. Add a test for each break you hit. Here that is temperature left out for Opus 5.5 and kept for older
   models, and a refusal that turns into a clear error.
4. Run one real request against production right after the deploy. Type checks and mocks cannot catch an
   API that changed its rules.
5. Write down the new cost and latency, and update anything the UI promises.

**Gotchas.**

- Keep the eval judge pinned, or your scores move for reasons that have nothing to do with your change.
- A refusal is not an HTTP error. Check `stop_reason` before you parse.
- Going back is the same two lines. Leave a comment that says why you chose what you chose, so the next
  person does not have to guess.
