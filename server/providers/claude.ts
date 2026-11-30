import { query, type Options } from "@anthropic-ai/claude-agent-sdk";
import { tmpdir } from "node:os";
import type { AnswerEvent, ProviderRequest } from "./types.ts";

// Plain text-in/text-out: no tools (web mode adds WebSearch only), no user settings/CLAUDE.md, no saved sessions.
function baseOptions(model: string, systemPrompt: string, abort?: AbortController): Options {
  return {
    model,
    systemPrompt,
    tools: [],
    maxTurns: 1,
    settingSources: [],
    persistSession: false,
    cwd: tmpdir(),
    abortController: abort,
    // Use an installed, logged-in `claude` when CLAUDE_PATH is set; else the SDK's bundled CLI.
    pathToClaudeCodeExecutable: process.env.CLAUDE_PATH || undefined,
    env: { ...process.env, CLAUDE_AGENT_SDK_CLIENT_APP: "branchmap/0.1" },
  };
}

export async function* stream({ prompt, systemPrompt, model, effort, web, abort }: ProviderRequest): AsyncGenerator<AnswerEvent> {
  const base = baseOptions(model, systemPrompt, abort);
  const options: Options = web
    ? // web mode: WebSearch only, pre-approved (nobody is there to answer a permission prompt), a few turns to search then write
      { ...base, tools: ["WebSearch"], allowedTools: ["WebSearch"], permissionMode: "dontAsk", maxTurns: 6 }
    : base;
  const q = query({
    prompt,
    options: { ...options, includePartialMessages: true, effort: effort as Options["effort"] },
  });
  let streamed = false;
  for await (const msg of q) {
    if (msg.type === "stream_event" && msg.parent_tool_use_id === null) {
      const ev = msg.event;
      if (ev.type === "content_block_delta" && ev.delta.type === "text_delta") {
        streamed = true;
        yield { type: "text", text: ev.delta.text };
      } else if (ev.type === "content_block_start" && ev.content_block.type === "tool_use") {
        if (streamed) yield { type: "reset" }; // anything said before a search isn't the entry
        streamed = false;
      }
    } else if (msg.type === "assistant" && msg.parent_tool_use_id === null) {
      for (const b of msg.message.content) {
        if (b.type === "tool_use" && b.name === "WebSearch") {
          yield { type: "search", query: String((b.input as { query?: string }).query ?? "") };
        }
      }
    } else if (msg.type === "result") {
      if (msg.subtype !== "success") throw new Error(`answer failed: ${msg.subtype}`);
      if (!streamed && msg.result) yield { type: "text", text: msg.result };
    }
  }
}

export async function complete({ prompt, systemPrompt, model, effort }: ProviderRequest): Promise<string> {
  let text = "";
  for await (const msg of query({
    prompt,
    options: { ...baseOptions(model, systemPrompt), effort: effort as Options["effort"] },
  })) {
    if (msg.type === "result") {
      if (msg.subtype !== "success") throw new Error(`followups failed: ${msg.subtype}`);
      text = msg.result;
    }
  }
  return text;
}
