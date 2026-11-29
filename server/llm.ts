import type { AnswerEvent, LLMProvider } from "./providers/types.ts";

export type { AnswerEvent };
export type Provider = "claude" | "antigravity" | "gemini";
export type ChainStep = { question: string; tldr: string };

function resolveProvider(): Provider {
  const raw = (process.env.PROVIDER ?? "claude").trim().toLowerCase();
  if (raw === "claude") return "claude";
  if (raw === "antigravity" || raw === "agy") return "antigravity";
  if (raw === "gemini") return "gemini";
  throw new Error(`Unknown PROVIDER "${raw}". Expected "claude", "antigravity", or "gemini".`);
}

const DEFAULTS: Record<Provider, { answer: string; followup: string; webTool: string }> = {
  claude: { answer: "claude-opus-5-5", followup: "claude-haiku-5-5", webTool: "WebSearch" },
  antigravity: { answer: "gemini-4-neon-low", followup: "gemini-3.8-flash-low", webTool: "search_web" },
  gemini: { answer: "pro", followup: "flash", webTool: "google_web_search" },
};

export const PROVIDER: Provider = resolveProvider();
export const ANSWER_MODEL = process.env.ANSWER_MODEL || DEFAULTS[PROVIDER].answer;
export const FOLLOWUP_MODEL = process.env.FOLLOWUP_MODEL || DEFAULTS[PROVIDER].followup;
const EFFORT_SUFFIX = /-(low|medium|high|xhigh|max)$/;
export const ANSWER_EFFORT: string | null =
  PROVIDER === "gemini"
    ? null
    : PROVIDER === "antigravity"
      ? (ANSWER_MODEL.match(EFFORT_SUFFIX)?.[1] ?? process.env.ANSWER_EFFORT ?? "low")
      : (process.env.ANSWER_EFFORT ?? "low");

let providerPromise: Promise<LLMProvider> | null = null;
function loadProvider(): Promise<LLMProvider> {
  return (providerPromise ??= (async () => {
    if (PROVIDER === "antigravity") return import("./providers/antigravity.ts");
    if (PROVIDER === "gemini") return import("./providers/gemini.ts");
    return import("./providers/claude.ts");
  })());
}

const ANSWER_SYSTEM = `You write entries for an exploration mind map. Each entry is a condensed, Wikipedia-style summary: factual, neutral, dense, skimmable.

Output EXACTLY this format, nothing before or after:
TLDR: <one sentence, max 25 words, that answers the question directly>
---
<body in Markdown: 2-4 short sections with "### " headings, bullets or 1-3 sentence paragraphs. Bold key terms. 120-250 words total. No intro line, no closing remarks, no follow-up offers.>`;

function chainContext(chain: ChainStep[], parentBody?: string): string {
  if (!chain.length) return "";
  const path = chain.map((s, i) => `${i + 1}. Q: ${s.question}\n   TLDR: ${s.tldr}`).join("\n");
  return `The reader reached this question by following this path through the map (earliest first):\n${path}\n${
    parentBody ? `\nThe entry they are branching from:\n${parentBody}\n` : ""
  }\nAnswer the new question in that context; don't repeat what the path already covers.\n\n`;
}

function webAddendum(toolName: string): string {
  return `

You have a ${toolName} tool. Search first (1-3 searches), and write nothing before or between searches. Then write the entry from what you found, preferring current facts over memory. End the body with a "### Sources" section: 2-5 bullets, each a Markdown link [Site or title](url) to a page you actually used.`;
}

export async function* streamAnswer(
  question: string,
  chain: ChainStep[],
  parentBody: string | undefined,
  abort: AbortController,
  web = false,
): AsyncGenerator<AnswerEvent> {
  const provider = await loadProvider();
  const prompt = `${chainContext(chain, parentBody)}New question: ${question}`;
  const systemPrompt = ANSWER_SYSTEM + (web ? webAddendum(DEFAULTS[PROVIDER].webTool) : "");
  yield* provider.stream({ prompt, systemPrompt, model: ANSWER_MODEL, effort: ANSWER_EFFORT ?? undefined, web, abort });
}

const FOLLOWUP_SYSTEM = `You suggest follow-up questions for an exploration mind map.
Given an entry, propose 5 short, curious, varied follow-up questions a reader would want to branch into next: mix going deeper, zooming out, origins/history, comparisons, and surprising angles. Each under 12 words. Don't repeat questions already on the path.
Output only the 5 questions, one per line, no numbering, no bullets.`;

export async function followups(question: string, tldr: string, body: string, chain: ChainStep[]): Promise<string[]> {
  const provider = await loadProvider();
  const path = chain.map((s) => `- ${s.question}`).join("\n");
  const prompt = `${path ? `Path so far:\n${path}\n\n` : ""}Entry question: ${question}\nTLDR: ${tldr}\n\n${body}`;
  const text = await provider.complete({ prompt, systemPrompt: FOLLOWUP_SYSTEM, model: FOLLOWUP_MODEL, effort: "low" });
  return text
    .split("\n")
    .map((l) => l.replace(/^\s*(?:[-*•]|\d+[.)])\s*/, "").trim())
    .filter((l) => l.length > 3)
    .slice(0, 6);
}
