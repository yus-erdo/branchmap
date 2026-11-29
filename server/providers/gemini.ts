import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { AnswerEvent, ProviderRequest } from "./types.ts";

const CONFIG_DIR = join(tmpdir(), "branchmap-gemini");

const NO_TOOLS_POLICY = `[[rule]]
toolName = "*"
decision = "deny"
priority = 999
`;

const WEB_ONLY_POLICY = `[[rule]]
toolName = "*"
decision = "deny"
priority = 900

[[rule]]
toolName = "google_web_search"
decision = "allow"
priority = 999
`;

function ensureConfigFiles(systemPrompt: string, web: boolean): { systemPath: string; policyPath: string } {
  mkdirSync(CONFIG_DIR, { recursive: true });
  const hash = createHash("sha256").update(systemPrompt).digest("hex").slice(0, 12);
  const systemPath = join(CONFIG_DIR, `system-${hash}.md`);
  const policyPath = join(CONFIG_DIR, web ? "policy-web-only.toml" : "policy-no-tools.toml");
  writeFileSync(systemPath, systemPrompt, "utf8");
  writeFileSync(policyPath, web ? WEB_ONLY_POLICY : NO_TOOLS_POLICY, "utf8");
  return { systemPath, policyPath };
}

type GeminiStreamEvent =
  | { type: "init"; session_id?: string; model?: string }
  | { type: "message"; role?: string; content?: string; delta?: boolean }
  | { type: "tool_use"; tool_name?: string; parameters?: Record<string, unknown> }
  | { type: "tool_result"; status?: string }
  | { type: "error"; message?: string; severity?: string }
  | { type: "result"; status?: string; error?: { type?: string; message?: string } };

export async function* stream({ prompt, systemPrompt, model, web = false, abort }: ProviderRequest): AsyncGenerator<AnswerEvent> {
  if (abort?.signal.aborted) return;

  const bin = process.env.GEMINI_PATH || "gemini";
  const { systemPath, policyPath } = ensureConfigFiles(systemPrompt, web);

  const args = ["-p", "", "-o", "stream-json", "--skip-trust", "-m", model, "--policy", policyPath];
  const child = spawn(bin, args, {
    cwd: tmpdir(),
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...process.env,
      GEMINI_SYSTEM_MD: systemPath,
      GEMINI_CLI_TRUST_WORKSPACE: "true",
    },
  });

  let stderr = "";
  let spawnErr: NodeJS.ErrnoException | null = null;
  child.stderr.on("data", (chunk: Buffer) => {
    stderr = (stderr + chunk.toString("utf8")).slice(-4096);
  });
  child.on("error", (err: NodeJS.ErrnoException) => {
    spawnErr = err;
  });

  const onAbort = () => {
    child.kill("SIGTERM");
  };
  abort?.signal.addEventListener("abort", onAbort, { once: true });

  child.stdin.on("error", () => {}); // ignore EPIPE if child exits before stdin finishes
  child.stdin.end(prompt, "utf8");

  const closePromise = new Promise<number | null>((resolve) => {
    child.once("close", (code) => resolve(code));
  });

  let streamed = false;
  let lastError = "";

  try {
    const rl = createInterface({ input: child.stdout });
    for await (const line of rl) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("{")) continue;
      let ev: GeminiStreamEvent;
      try {
        ev = JSON.parse(trimmed) as GeminiStreamEvent;
      } catch {
        continue;
      }

      if (ev.type === "message" && ev.role === "assistant" && typeof ev.content === "string" && ev.content) {
        if (ev.delta || !streamed) {
          streamed = true;
          yield { type: "text", text: ev.content };
        }
      } else if (ev.type === "tool_use") {
        if (streamed) yield { type: "reset" }; // anything said before a search isn't the entry
        streamed = false;
        if (ev.tool_name === "google_web_search") {
          yield { type: "search", query: String(ev.parameters?.query ?? "") };
        }
      } else if (ev.type === "error" && ev.message) {
        lastError = ev.message;
      } else if (ev.type === "result" && ev.status === "error") {
        lastError = ev.error?.message || lastError || "gemini request failed";
      }
    }

    const code = await closePromise;
    if (abort?.signal.aborted) return;

    if (spawnErr) {
      const err = spawnErr as NodeJS.ErrnoException;
      if (err.code === "ENOENT") {
        throw new Error(`Gemini CLI ("${bin}") not found. Install @google/gemini-cli or set GEMINI_PATH.`);
      }
      throw new Error(`Gemini CLI failed to start: ${err.message}`);
    }

    if (lastError) throw new Error(lastError);
    if (code !== 0) {
      const detail = stderr.trim().split("\n").filter(Boolean).slice(-4).join(" ");
      throw new Error(`Gemini CLI failed (exit ${code})${detail ? `: ${detail}` : ""}`);
    }
  } finally {
    abort?.signal.removeEventListener("abort", onAbort);
    if (child.exitCode === null && !child.killed) child.kill("SIGTERM");
  }
}

export async function complete(req: ProviderRequest): Promise<string> {
  let text = "";
  for await (const ev of stream({ ...req, web: false })) {
    if (ev.type === "text") text += ev.text;
    else if (ev.type === "reset") text = "";
  }
  return text;
}
