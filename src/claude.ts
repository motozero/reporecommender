// Native Anthropic Messages API, the only Claude provider boundary.
//
// Requests go through the reporecommender-com AI Gateway when the Worker has the
// AI binding and AI_GATEWAY_ID. The gateway holds the Anthropic key (BYOK), so
// the Worker sends no key. ANTHROPIC_API_KEY is only a fallback for when the
// gateway cannot use its stored key or reach Anthropic, and for runs without the
// binding such as the Node eval harness. The request body is the same native
// Messages API payload either way, so the model tiering in lessons/10 is unchanged.

const ANTHROPIC_URL = "https://api.anthropic.com/v1/messages";
const ANTHROPIC_VERSION = "2023-06-01";

// Every Claude call runs on Opus 5.5 (November 2026). This deliberately steps
// away from the Haiku plus Sonnet tiering in lessons/10 to get the strongest
// reasoning on every step, at a higher cost and latency per search. The AI
// Gateway's daily spend limit caps the cost. To go back to tiering, point
// extract at Haiku and reason at Sonnet.
export const MODELS = {
  // Reads the repo or website and extracts its purpose, stack, and search queries.
  extract: "claude-opus-5-5",
  // Ranks candidates, writes the per-repo rationale, and answers repo chat.
  reason: "claude-opus-5-5",
} as const;

// The slice of the Workers AI binding this module uses. Declared here, rather
// than using the generated Ai type, so Node-run tests and evals type-check
// without the Worker runtime definitions.
export interface AiGatewayBinding {
  gateway(gatewayId: string): {
    run(request: {
      provider: string;
      endpoint: string;
      headers: Record<string, unknown>;
      query: unknown;
    }): Promise<Response>;
  };
}

export interface AnthropicEnv {
  AI?: AiGatewayBinding;
  AI_GATEWAY_ID?: string;
  ANTHROPIC_API_KEY?: string;
}

// How a request reaches Claude. Through the gateway, the stored key is used and
// fallbackKey (when set) covers gateway failures. Direct sends the Worker's key.
export type ClaudeAccess =
  | { via: "gateway"; ai: AiGatewayBinding; gatewayId: string; fallbackKey?: string }
  | { via: "direct"; apiKey: string };

// Opus 5.5 rejects temperature ("temperature is deprecated for this model"), so it
// is only sent to the older 3.x and 4.x models that still take it, such as the
// Sonnet 4.6 eval judge.
export function supportsTemperature(model: string): boolean {
  return !/^claude-(opus|sonnet|haiku)-5/.test(model);
}

// Tags each request in the AI Gateway logs so analytics can split traffic by feature.
export type ClaudeFeature = "analyze" | "rank" | "chat" | "judge";

export function claudeAccess(env: AnthropicEnv): ClaudeAccess | null {
  const gatewayId = env.AI_GATEWAY_ID?.trim();
  const apiKey = env.ANTHROPIC_API_KEY?.trim() || undefined;
  if (env.AI && gatewayId) return { via: "gateway", ai: env.AI, gatewayId, fallbackKey: apiKey };
  return apiKey ? { via: "direct", apiKey } : null;
}

export interface ClaudeOpts {
  access: ClaudeAccess;
  model: string;
  user: string;
  system?: string;
  maxTokens?: number;
  temperature?: number;
  feature?: ClaudeFeature;
}

export async function callClaude(opts: ClaudeOpts): Promise<string> {
  return sendMessages(
    opts.access,
    {
      model: opts.model,
      max_tokens: opts.maxTokens ?? 1024,
      ...(supportsTemperature(opts.model) ? { temperature: opts.temperature ?? 0.2 } : {}),
      system: opts.system,
      messages: [{ role: "user", content: opts.user }],
    },
    opts.feature,
  );
}

export interface ChatTurn {
  role: "user" | "assistant";
  content: string;
}

/** Multi-turn variant for the chat-with-a-repo feature. */
export async function callClaudeMessages(opts: {
  access: ClaudeAccess;
  model: string;
  system?: string;
  messages: ChatTurn[];
  maxTokens?: number;
  temperature?: number;
}): Promise<string> {
  return sendMessages(
    opts.access,
    {
      model: opts.model,
      max_tokens: opts.maxTokens ?? 800,
      ...(supportsTemperature(opts.model) ? { temperature: opts.temperature ?? 0.4 } : {}),
      system: opts.system,
      messages: opts.messages,
    },
    "chat",
  );
}

// Sends one Messages API request, through the AI Gateway when available, and
// returns the joined text blocks.
async function sendMessages(
  access: ClaudeAccess,
  payload: Record<string, unknown>,
  feature: ClaudeFeature | undefined,
): Promise<string> {
  const res = await postMessages(access, payload, feature);
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Anthropic ${res.status}: ${body.slice(0, 300)}`);
  }
  const data = (await res.json()) as { stop_reason?: string; content?: { type: string; text?: string }[] };
  // Opus 5.5 can decline a request (for example a pentesting goal aimed at someone
  // else's site) and returns no content. Say so plainly instead of failing later
  // with "no JSON found".
  if (data.stop_reason === "refusal") {
    throw new Error("Claude declined this request. Try a different project or goal.");
  }
  return (data.content ?? [])
    .filter((b) => b.type === "text")
    .map((b) => b.text ?? "")
    .join("")
    .trim();
}

async function postMessages(
  access: ClaudeAccess,
  payload: Record<string, unknown>,
  feature: ClaudeFeature | undefined,
): Promise<Response> {
  if (access.via === "direct") return postToAnthropic(access.apiKey, payload);

  try {
    const res = await access.ai.gateway(access.gatewayId).run({
      provider: "anthropic",
      endpoint: "v1/messages",
      // No x-api-key header, so the gateway uses its stored Anthropic key.
      headers: {
        "anthropic-version": ANTHROPIC_VERSION,
        "Content-Type": "application/json",
        "cf-aig-metadata": { app: "reporecommender", feature: feature ?? "other" },
      },
      query: payload,
    });
    // 401 and 403 mean the gateway had no usable stored key. 5xx means it could
    // not reach Anthropic. Any other status is Anthropic's real answer, including 429.
    const gatewayFailed = res.status === 401 || res.status === 403 || res.status >= 500;
    if (!gatewayFailed || !access.fallbackKey) return res;
    console.log(`AI Gateway ${access.gatewayId} returned ${res.status}, calling Anthropic directly`);
  } catch (error) {
    if (!access.fallbackKey) throw error;
    console.log("AI Gateway call failed, calling Anthropic directly", error instanceof Error ? error.message : String(error));
  }
  return postToAnthropic(access.fallbackKey, payload);
}

function postToAnthropic(apiKey: string, payload: Record<string, unknown>): Promise<Response> {
  return fetch(ANTHROPIC_URL, {
    method: "POST",
    headers: {
      "x-api-key": apiKey,
      "anthropic-version": ANTHROPIC_VERSION,
      "content-type": "application/json",
    },
    body: JSON.stringify(payload),
  });
}

/** Pull a JSON value out of a model response, tolerating fences or stray prose. */
export function extractJson<T>(text: string): T {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const candidate = fenced ? fenced[1]! : text;
  const start = candidate.search(/[[{]/);
  const end = Math.max(candidate.lastIndexOf("}"), candidate.lastIndexOf("]"));
  if (start === -1 || end === -1 || end < start) {
    throw new Error("no JSON found in model response");
  }
  return JSON.parse(candidate.slice(start, end + 1)) as T;
}
