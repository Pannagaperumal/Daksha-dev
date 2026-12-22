const RAG_URL = process.env.NEXT_PUBLIC_RAG_URL ?? "http://localhost:2100";

export interface ChatSource {
  content: string;
  metadata: {
    document?: string;
    title?: string;
    uuid?: string;
  };
}

// Layout is chosen by the model per question; the server validates each block's shape.
export type Block = {
  type: "facts" | "steps" | "table" | "callout" | "compare";
  title: string;
  items?: { label: string; value: string }[];
  columns?: string[];
  rows?: string[][];
  text?: string;
  entities?: { name: string; items: { label: string; value: string }[] }[];
};

export interface Cards {
  blocks: Block[];
  follow_ups: string[];
}

// Reads the NDJSON stream from /chat: {status} steps, one {sources} line, then {token} lines.
export async function ask(
  query: string,
  documentId: string | undefined,
  on: {
    status: (s: string) => void;
    sources: (s: ChatSource[], rich: boolean) => void; // rich = server has cards enabled (CHAT_CARDS)
    token: (t: string) => void;
    cards: (c: Cards) => void;
  }
): Promise<void> {
  const res = await fetch(`${RAG_URL}/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ query, ...(documentId ? { document: documentId } : {}) }),
  });
  if (!res.ok || !res.body) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error || `Chat request failed (${res.status})`);
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    const lines = buf.split("\n");
    buf = lines.pop() ?? "";
    for (const line of lines) {
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.error) throw new Error(msg.error);
      if (msg.status) on.status(msg.status);
      if (msg.sources) on.sources(msg.sources, msg.cards !== false);
      if (msg.cards && typeof msg.cards === "object") on.cards(msg.cards);
      if (msg.token) on.token(msg.token);
    }
  }
}

export interface ServiceHealth {
  up: boolean;
  ms: number;
}

export interface RagHealth {
  rag: ServiceHealth; // the rag server itself (round trip from the browser)
  chroma?: ServiceHealth; // absent when the rag server is down
  chat?: ServiceHealth;
  embeddings?: ServiceHealth;
  vision?: ServiceHealth; // also absent when no image model is set up
}

export async function ragHealth(): Promise<RagHealth> {
  const t = Date.now();
  try {
    const res = await fetch(`${RAG_URL}/health`, { signal: AbortSignal.timeout(4000) });
    const { services } = await res.json();
    return { rag: { up: true, ms: Date.now() - t }, ...services };
  } catch {
    return { rag: { up: false, ms: Date.now() - t } };
  }
}
