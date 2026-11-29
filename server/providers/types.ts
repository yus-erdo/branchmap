/** What the answer stream sends: text to append, "start over" (text written before a search), or a search in progress. */
export type AnswerEvent = { type: "text"; text: string } | { type: "reset" } | { type: "search"; query: string };

export type ProviderRequest = {
  prompt: string;
  systemPrompt: string;
  model: string;
  effort?: string;
  web?: boolean;
  abort?: AbortController;
};

export type LLMProvider = {
  stream(req: ProviderRequest): AsyncGenerator<AnswerEvent>;
  complete(req: ProviderRequest): Promise<string>;
};
