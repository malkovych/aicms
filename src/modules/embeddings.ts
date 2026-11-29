// Embedding providers for the vectors module. An embedder turns text into
// vectors; similar meaning, nearby vectors. "local" runs in-process and sends
// nothing anywhere, but it only knows words and word parts, not meaning.
// The others call a model: OpenAI (or any OpenAI-compatible API), Voyage,
// Ollama on your own machine, or Workers AI on Cloudflare.

import { tokenize } from "./text.ts";

export interface EmbedContext {
  /** "query" for what someone searches for, "document" for what gets indexed. Some models embed them differently. */
  kind: "document" | "query";
  /** A platform binding (Cloudflare env), e.g. the Workers AI binding or a secret. */
  binding(name: string): unknown;
}

export interface Embedder {
  /** Provider, model and size. Vectors made by another id are rebuilt. */
  readonly id: string;
  /** Runs without sending text anywhere, so it costs nothing to answer anonymous visitors. */
  readonly local?: boolean;
  /** Texts per request. */
  readonly batch: number;
  /** A similarity below this rarely means "related" for this model. */
  readonly floor: number;
  embed(texts: string[], ctx: EmbedContext): Promise<number[][]>;
}

type Fetch = typeof fetch;

/** How to name a provider in aicms.config.ts or when installing from Studio (JSON only). */
export type EmbedSpec =
  | Embedder
  | "local"
  | "openai"
  | "voyage"
  | "ollama"
  | "workers-ai"
  | { provider: "local" | "openai" | "voyage" | "ollama" | "workers-ai"; model?: string; dimensions?: number; url?: string; apiKeyEnv?: string };

export function resolveEmbedder(spec: EmbedSpec = "local"): Embedder {
  if (typeof spec === "object" && "embed" in spec) return spec;
  const s = typeof spec === "string" ? { provider: spec } : spec;
  switch (s.provider) {
    case "local":
      return localEmbeddings({ dimensions: s.dimensions });
    case "openai":
      return openaiEmbeddings({ model: s.model, dimensions: s.dimensions, url: s.url, apiKeyEnv: s.apiKeyEnv });
    case "voyage":
      return voyageEmbeddings({ model: s.model, dimensions: s.dimensions, apiKeyEnv: s.apiKeyEnv });
    case "ollama":
      return ollamaEmbeddings({ model: s.model, url: s.url });
    case "workers-ai":
      return workersAiEmbeddings({ model: s.model });
    default:
      throw new Error(`Unknown embeddings provider "${(s as { provider: string }).provider}". Use local, openai, voyage, ollama or workers-ai.`);
  }
}

/** A key from options, the environment, or a Worker secret: read when needed, never at startup. */
function key(explicit: string | undefined, env: string, ctx: EmbedContext): string {
  if (explicit) return explicit;
  const fromEnv = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.[env];
  if (fromEnv) return fromEnv;
  try {
    const b = ctx.binding(env);
    if (typeof b === "string" && b) return b;
  } catch {
    /* no such binding */
  }
  throw new Error(`No API key: set ${env}`);
}

async function post(f: Fetch, provider: string, url: string, headers: Record<string, string>, body: unknown): Promise<any> {
  const res = await f(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body), signal: AbortSignal.timeout(30_000) });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    let message = text.slice(0, 200);
    try {
      const j = JSON.parse(text);
      message = j.error?.message ?? j.detail ?? j.error ?? message;
    } catch {
      /* not JSON */
    }
    throw new Error(`${provider} embeddings: HTTP ${res.status}${message ? ` ${message}` : ""}`);
  }
  return res.json();
}

const ordered = (data: { embedding: number[]; index?: number }[]) => [...data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0)).map((d) => d.embedding);

export interface OpenAIEmbeddingsOptions {
  /** Default: the OPENAI_API_KEY environment variable (or Worker secret). */
  apiKey?: string;
  apiKeyEnv?: string;
  /** Default "text-embedding-3-small". */
  model?: string;
  /** Shorter vectors, if the model supports it. */
  dimensions?: number;
  /** Any OpenAI-compatible API. Default "https://api.openai.com/v1". */
  url?: string;
  fetch?: Fetch;
}

/** OpenAI, or any API that speaks its /embeddings format (Mistral, Together, LM Studio…). */
export function openaiEmbeddings(o: OpenAIEmbeddingsOptions = {}): Embedder {
  const model = o.model ?? "text-embedding-3-small";
  const url = (o.url ?? "https://api.openai.com/v1").replace(/\/+$/, "");
  return {
    id: `openai:${model}${o.dimensions ? `:${o.dimensions}` : ""}${o.url ? `@${url}` : ""}`,
    batch: 64,
    floor: 0.3,
    async embed(texts, ctx) {
      const j = await post(o.fetch ?? fetch, "openai", `${url}/embeddings`, { authorization: `Bearer ${key(o.apiKey, o.apiKeyEnv ?? "OPENAI_API_KEY", ctx)}` }, {
        model,
        input: texts,
        ...(o.dimensions ? { dimensions: o.dimensions } : {}),
      });
      return ordered(j.data);
    },
  };
}

export interface VoyageEmbeddingsOptions {
  /** Default: the VOYAGE_API_KEY environment variable (or Worker secret). */
  apiKey?: string;
  apiKeyEnv?: string;
  /** Default "voyage-3.5-lite". */
  model?: string;
  dimensions?: number;
  fetch?: Fetch;
}

/** Voyage AI: separate query and document embeddings, many languages. */
export function voyageEmbeddings(o: VoyageEmbeddingsOptions = {}): Embedder {
  const model = o.model ?? "voyage-3.5-lite";
  return {
    id: `voyage:${model}${o.dimensions ? `:${o.dimensions}` : ""}`,
    batch: 64,
    floor: 0.35,
    async embed(texts, ctx) {
      const j = await post(o.fetch ?? fetch, "voyage", "https://api.voyageai.com/v1/embeddings", { authorization: `Bearer ${key(o.apiKey, o.apiKeyEnv ?? "VOYAGE_API_KEY", ctx)}` }, {
        model,
        input: texts,
        input_type: ctx.kind,
        ...(o.dimensions ? { output_dimension: o.dimensions } : {}),
      });
      return ordered(j.data);
    },
  };
}

export interface OllamaEmbeddingsOptions {
  /** Default "bge-m3" (many languages). Pull it first: `ollama pull bge-m3`. */
  model?: string;
  /** Default "http://localhost:11434". */
  url?: string;
  fetch?: Fetch;
}

/** Ollama on your own machine: free, and the text never leaves it. */
export function ollamaEmbeddings(o: OllamaEmbeddingsOptions = {}): Embedder {
  const model = o.model ?? "bge-m3";
  const url = (o.url ?? "http://localhost:11434").replace(/\/+$/, "");
  return {
    id: `ollama:${model}`,
    batch: 32,
    floor: 0.4,
    async embed(texts) {
      const j = await post(o.fetch ?? fetch, "ollama", `${url}/api/embed`, {}, { model, input: texts });
      return j.embeddings;
    },
  };
}

export interface WorkersAiEmbeddingsOptions {
  /** Default "@cf/baai/bge-m3" (many languages). */
  model?: string;
  /** The Workers AI binding in wrangler config. Default "AI". */
  binding?: string;
}

/** Workers AI, through the Worker's AI binding: no keys, runs next to the site. */
export function workersAiEmbeddings(o: WorkersAiEmbeddingsOptions = {}): Embedder {
  const model = o.model ?? "@cf/baai/bge-m3";
  return {
    id: `workers-ai:${model}`,
    batch: 32,
    floor: 0.4,
    async embed(texts, ctx) {
      const ai = ctx.binding(o.binding ?? "AI") as { run(model: string, input: unknown): Promise<{ data?: number[][] }> };
      const r = await ai.run(model, { text: texts });
      if (!Array.isArray(r?.data)) throw new Error("workers-ai embeddings: no vectors in the response");
      return r.data;
    },
  };
}

export interface LocalEmbeddingsOptions {
  /** Default 512. */
  dimensions?: number;
}

/**
 * Feature hashing of words and three-letter word parts. In-process, free and
 * deterministic: it finds "invoices" for "invoice" and forgives typos, but it
 * doesn't know that "cheap" and "inexpensive" mean the same. Plug in a model for that.
 */
export function localEmbeddings(o: LocalEmbeddingsOptions = {}): Embedder {
  const dims = o.dimensions ?? 512;
  const slot = (feature: string) => {
    let h = 0x811c9dc5;
    for (let i = 0; i < feature.length; i++) h = Math.imul(h ^ feature.charCodeAt(i), 0x01000193);
    return h >>> 0;
  };
  return {
    id: `local:hash-${dims}`,
    local: true,
    batch: 256,
    floor: 0.12,
    async embed(texts) {
      return texts.map((text) => {
        const v = new Array<number>(dims).fill(0);
        const add = (feature: string, weight: number) => {
          const h = slot(feature);
          v[h % dims] += h & 0x80000000 ? -weight : weight;
        };
        for (const word of tokenize(text)) {
          add(`w:${word}`, 1);
          const padded = ` ${word} `;
          for (let i = 0; i + 3 <= padded.length; i++) add(`g:${padded.slice(i, i + 3)}`, 0.5);
        }
        return v;
      });
    },
  };
}
