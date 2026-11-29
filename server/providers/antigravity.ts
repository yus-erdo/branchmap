import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { tmpdir } from "node:os";
import { createInterface } from "node:readline";
import type { AnswerEvent, ProviderRequest } from "./types.ts";

type JsonRpcMessage = {
  jsonrpc: "2.0";
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string; data?: unknown };
};

type PendingRpc = {
  resolve: (result: Record<string, unknown>) => void;
  reject: (err: Error) => void;
};

type SessionHandler = {
  web: boolean;
  onUpdate: (update: Record<string, unknown>) => void;
  onClose: (err?: Error) => void;
};

class AsyncQueue<T> implements AsyncIterable<T> {
  private items: T[] = [];
  private waiters: Array<(r: IteratorResult<T>) => void> = [];
  private closed = false;
  private err: Error | null = null;

  push(item: T) {
    if (this.closed) return;
    const w = this.waiters.shift();
    if (w) w({ value: item, done: false });
    else this.items.push(item);
  }

  finish() {
    if (this.closed) return;
    this.closed = true;
    while (this.waiters.length) this.waiters.shift()!({ value: undefined as never, done: true });
  }

  fail(err: Error) {
    if (this.closed) return;
    this.err = err;
    this.closed = true;
    while (this.waiters.length) this.waiters.shift()!({ value: undefined as never, done: true });
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<T> {
    for (;;) {
      if (this.items.length) {
        yield this.items.shift()!;
        continue;
      }
      if (this.err) throw this.err;
      if (this.closed) return;
      const next = await new Promise<IteratorResult<T>>((resolve) => this.waiters.push(resolve));
      if (next.done) {
        if (this.err) throw this.err;
        return;
      }
      yield next.value;
    }
  }
}

class AgyAcpClient {
  private proc: ChildProcessWithoutNullStreams;
  private nextId = 1;
  private pending = new Map<number, PendingRpc>();
  private sessions = new Map<string, SessionHandler>();
  private stderr = "";
  private dead = false;
  readonly ready: Promise<void>;

  constructor(private readonly bin: string, onExit: () => void) {
    // Persistent ACP server: boots once (~1s), then creates isolated sessions in ~10ms each.
    this.proc = spawn(bin, ["acp", "--stdio", "--include-default-customizations=false"], {
      cwd: tmpdir(),
      stdio: ["pipe", "pipe", "pipe"],
      env: process.env,
    });

    const killChild = () => {
      if (!this.dead) this.proc.kill("SIGTERM");
    };
    process.once("exit", killChild);

    this.proc.stderr.on("data", (chunk: Buffer) => {
      this.stderr = (this.stderr + chunk.toString("utf8")).slice(-4096);
    });

    const rl = createInterface({ input: this.proc.stdout });
    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg: JsonRpcMessage;
      try {
        msg = JSON.parse(trimmed) as JsonRpcMessage;
      } catch {
        return;
      }
      this.handleMessage(msg);
    });

    const failAll = (err: Error) => {
      if (this.dead) return;
      this.dead = true;
      process.off("exit", killChild);
      onExit();
      for (const p of this.pending.values()) p.reject(err);
      this.pending.clear();
      for (const s of this.sessions.values()) s.onClose(err);
      this.sessions.clear();
    };

    this.proc.on("error", (err: NodeJS.ErrnoException) => {
      const msg =
        err.code === "ENOENT"
          ? `Antigravity CLI ("${bin}") not found. Install it from https://antigravity.google or set AGY_PATH.`
          : `Antigravity CLI failed to start: ${err.message}`;
      failAll(new Error(msg));
    });

    this.proc.on("close", (code, signal) => {
      const detail = this.stderr.trim().split("\n").slice(-3).join(" ").trim();
      failAll(new Error(`Antigravity CLI exited (${signal ?? code ?? "unknown"})${detail ? `: ${detail}` : ""}`));
    });

    this.ready = this.request("initialize", { protocolVersion: 1, clientCapabilities: {} }).then(() => {});
  }

  private write(msg: JsonRpcMessage) {
    if (this.dead || !this.proc.stdin.writable) throw new Error("Antigravity CLI is not running");
    this.proc.stdin.write(JSON.stringify(msg) + "\n");
  }

  request(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try {
        this.write({ jsonrpc: "2.0", id, method, params });
      } catch (e) {
        this.pending.delete(id);
        reject(e instanceof Error ? e : new Error(String(e)));
      }
    });
  }

  notify(method: string, params: Record<string, unknown>) {
    try {
      this.write({ jsonrpc: "2.0", method, params });
    } catch {
      // ignore notification write failures on shutdown
    }
  }

  registerSession(sessionId: string, handler: SessionHandler) {
    this.sessions.set(sessionId, handler);
  }

  unregisterSession(sessionId: string) {
    this.sessions.delete(sessionId);
  }

  private handleMessage(msg: JsonRpcMessage) {
    if (msg.id !== undefined && !msg.method) {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message || `ACP error ${msg.error.code ?? ""}`.trim()));
      else p.resolve(msg.result ?? {});
      return;
    }

    if (msg.method === "session/update" && msg.params) {
      const sessionId = String(msg.params.sessionId ?? "");
      const update = msg.params.update as Record<string, unknown> | undefined;
      if (update) this.sessions.get(sessionId)?.onUpdate(update);
      return;
    }

    if (msg.method === "session/request_permission" && msg.id !== undefined && msg.params) {
      const sessionId = String(msg.params.sessionId ?? "");
      const session = this.sessions.get(sessionId);
      const toolCall = (msg.params.toolCall ?? {}) as { kind?: string; name?: string; title?: string };
      const options = (msg.params.options ?? []) as Array<{ optionId: string; kind?: string }>;
      const isWebSearch = toolCall.kind === "search" || toolCall.name === "search_web";
      const allow = Boolean(session?.web && isWebSearch);
      const chosen = allow
        ? options.find((o) => o.kind === "allow_once" || o.kind === "allow_always")
        : options.find((o) => o.kind === "reject_once" || o.kind === "reject_always");
      const outcome = chosen ? { outcome: "selected", optionId: chosen.optionId } : { outcome: "cancelled" };
      try {
        this.write({ jsonrpc: "2.0", id: msg.id, result: { outcome } });
      } catch {
        // ignore
      }
    }
  }
}

let sharedClient: AgyAcpClient | null = null;

async function getClient(): Promise<AgyAcpClient> {
  if (!sharedClient) {
    const bin = process.env.AGY_PATH || "agy";
    sharedClient = new AgyAcpClient(bin, () => {
      sharedClient = null;
    });
  }
  await sharedClient.ready;
  return sharedClient;
}

function resolveModel(requested: string, effort: string | undefined, available: Array<{ modelId?: string }>): string {
  const ids = new Set(available.map((m) => m.modelId).filter((id): id is string => Boolean(id)));
  if (!ids.size || ids.has(requested)) return requested;
  if (effort && ids.has(`${requested}-${effort}`)) return `${requested}-${effort}`;
  return requested;
}

function composePrompt(systemPrompt: string, prompt: string, web: boolean): string {
  const toolRule = web
    ? "IMPORTANT: Only use the search_web tool. Do NOT call any other tools, read files, or run commands."
    : "IMPORTANT: Do NOT call any tools, read files, or run commands. Answer directly from your knowledge.";
  return `${systemPrompt}\n\n${toolRule}\n\n${prompt}`;
}

export async function* stream({ prompt, systemPrompt, model, effort, web = false, abort }: ProviderRequest): AsyncGenerator<AnswerEvent> {
  const client = await getClient();
  if (abort?.signal.aborted) return;

  const created = await client.request("session/new", { cwd: tmpdir(), mcpServers: [] });
  const sessionId = String(created.sessionId ?? "");
  if (!sessionId) throw new Error("Antigravity CLI did not return a session ID");

  const available = ((created.models as { availableModels?: Array<{ modelId?: string }> } | undefined)?.availableModels ?? []);
  const modelId = resolveModel(model, effort, available);
  await client.request("session/set_model", { sessionId, modelId });

  if (abort?.signal.aborted) {
    void client.request("session/close", { sessionId }).catch(() => {});
    return;
  }

  const queue = new AsyncQueue<AnswerEvent>();
  let streamed = false;

  client.registerSession(sessionId, {
    web,
    onUpdate(update) {
      const kind = update.sessionUpdate;
      if (kind === "agent_message_chunk") {
        const content = update.content as { type?: string; text?: string } | undefined;
        if (content?.type === "text" && content.text) {
          streamed = true;
          queue.push({ type: "text", text: content.text });
        }
      } else if (kind === "tool_call") {
        if (streamed) queue.push({ type: "reset" }); // anything said before a search isn't the entry
        streamed = false;
        if (update.name === "search_web" || update.kind === "search") {
          const args = (update.args ?? update.rawInput ?? {}) as { query?: string };
          queue.push({ type: "search", query: String(args.query ?? "") });
        }
      }
    },
    onClose(err) {
      if (err && !abort?.signal.aborted) queue.fail(err);
      else queue.finish();
    },
  });

  const onAbort = () => {
    client.notify("session/cancel", { sessionId });
    queue.finish();
  };
  abort?.signal.addEventListener("abort", onAbort, { once: true });

  const promptPromise = client
    .request("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text: composePrompt(systemPrompt, prompt, web) }],
    })
    .then((res) => {
      const stopReason = String(res.stopReason ?? "");
      if (stopReason && stopReason !== "end_turn" && stopReason !== "cancelled" && !abort?.signal.aborted) {
        queue.fail(new Error(`answer failed: ${stopReason}`));
      } else {
        queue.finish();
      }
    })
    .catch((err) => {
      if (abort?.signal.aborted) queue.finish();
      else queue.fail(err instanceof Error ? err : new Error(String(err)));
    });

  try {
    for await (const ev of queue) yield ev;
    if (!abort?.signal.aborted) await promptPromise;
  } finally {
    abort?.signal.removeEventListener("abort", onAbort);
    client.unregisterSession(sessionId);
    void client.request("session/close", { sessionId }).catch(() => {});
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
