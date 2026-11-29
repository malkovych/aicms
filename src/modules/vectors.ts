// Vector search: entries found by meaning, not just by the words they share.
// Every published entry is split into passages and embedded; queries are
// embedded the same way and compared with every passage. With the search
// module installed too, cms.search mixes both rankings (hybrid search).
// Vectors live in the module's own storage and in memory, so it works on
// SQLite, Postgres and D1 without extensions; fine up to tens of thousands
// of passages. Only published content is indexed.

import { createHash } from "node:crypto";
import { z } from "zod";
import { action } from "../kernel/action.ts";
import { AicmsError } from "../kernel/errors.ts";
import { defineModule, type ModuleContext } from "../kernel/modules.ts";
import type { Model } from "../schema/model.ts";
import { resolveEmbedder, type EmbedSpec, type Embedder } from "./embeddings.ts";
import type { SearchHit } from "./search.ts";
import { entryText, snippet, tokenize } from "./text.ts";

/** The "vectors" capability: what cms.search uses for meaning when the vectors module is installed. */
export interface VectorService {
  /** Passages closest in meaning; null when this caller may not trigger an embedding call. */
  query(input: { query: string; models: string[]; locale?: string; limit: number; anonymous: boolean }): Promise<SearchHit[] | null>;
}

export interface VectorOptions {
  /**
   * Who turns text into vectors. Default "local": in-process and free, but it matches
   * words and word parts, not meaning. For meaning: "openai" (OPENAI_API_KEY),
   * "voyage" (VOYAGE_API_KEY), "ollama" (on your machine), "workers-ai" (Cloudflare),
   * `{ provider, model, dimensions, url, apiKeyEnv }`, or your own embedder.
   */
  embed?: EmbedSpec;
  /** Models to index. Default: content, i.e. every model agents may create; records such as orders and reviews stay out. */
  models?: string[];
  /**
   * Let anonymous visitors trigger embedding calls through cms.search and vectors.search.
   * Default: only with the local embedder, so a public search box can't run up a bill.
   * `vectors.similar` never calls the model and is always open to whoever can read the entry.
   */
  publicQueries?: boolean;
  /** Warn the reviewer when a new entry is this similar (0–1) to a published one. Default 0.9; false turns it off. */
  duplicates?: number | false;
  /** Ignore matches below this similarity. Default: the embedder's own floor. */
  minScore?: number;
}

interface Passage {
  /** Hash of the text, to skip re-embedding what didn't change. */
  h: string;
  text: string;
  v: Float32Array;
}

interface Doc {
  model: string;
  locale: string;
  title: string;
  passages: Passage[];
  /** The whole entry: the normalized mean of its passages. */
  mean: Float32Array;
}

interface StoredDoc {
  model: string;
  locale: string;
  title: string;
  embedder: string;
  passages: { h: string; text: string; v: string }[];
}

const PASSAGE = 900;
const MAX_PASSAGES = 24;
const CACHE = 512;

const hash = (s: string) => createHash("sha1").update(s).digest("base64url").slice(0, 16);

function normalize(v: ArrayLike<number>): Float32Array {
  const out = Float32Array.from(v);
  let n = 0;
  for (let i = 0; i < out.length; i++) n += out[i] * out[i];
  n = Math.sqrt(n) || 1;
  for (let i = 0; i < out.length; i++) out[i] /= n;
  return out;
}

function dot(a: Float32Array, b: Float32Array) {
  if (a.length !== b.length) return 0;
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

function mean(vs: Float32Array[]): Float32Array {
  const out = new Float32Array(vs[0]?.length ?? 0);
  for (const v of vs) for (let i = 0; i < out.length; i++) out[i] += v[i];
  return normalize(out);
}

const encode = (v: Float32Array) => Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString("base64");
function decode(s: string): Float32Array {
  const b = Buffer.from(s, "base64");
  return new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
}

/** Markdown down to readable words: links keep their text, images their alt text. */
const plain = (s: string) =>
  s
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^:::.*$/gm, "")
    .replace(/[#>*_`|]+/g, " ")
    .replace(/[ \t]+/g, " ")
    .trim();

/** Passages of about PASSAGE characters, split at paragraphs (then sentences), each led by the title. */
export function passages(title: string, body: string): string[] {
  const parts: string[] = [];
  for (const para of plain(body).split(/\n{2,}/).map((p) => p.trim()).filter(Boolean)) {
    if (para.length <= PASSAGE) parts.push(para);
    else {
      let cur = "";
      for (const s of para.split(/(?<=[.!?…])\s+/)) {
        if (cur && cur.length + s.length > PASSAGE) {
          parts.push(cur);
          cur = "";
        }
        cur = cur ? `${cur} ${s}` : s.slice(0, PASSAGE * 2);
      }
      if (cur) parts.push(cur);
    }
  }
  const out: string[] = [];
  let cur = "";
  for (const p of parts) {
    if (cur && cur.length + p.length + 2 > PASSAGE) {
      out.push(cur);
      cur = "";
    }
    cur = cur ? `${cur}\n\n${p}` : p;
  }
  if (cur) out.push(cur);
  if (!out.length) return [title];
  return out.slice(0, MAX_PASSAGES).map((p) => (title && !p.startsWith(title) ? `${title}\n\n${p}` : p));
}

/** A small least-recently-used map. */
function lru<V>(size: number) {
  const m = new Map<string, V>();
  return {
    get(k: string) {
      const v = m.get(k);
      if (v !== undefined) {
        m.delete(k);
        m.set(k, v);
      }
      return v;
    },
    set(k: string, v: V) {
      m.delete(k);
      m.set(k, v);
      if (m.size > size) m.delete(m.keys().next().value!);
    },
  };
}

/** Semantic search, related entries and a duplicate check, on any embeddings provider. */
export function vectors(opts: VectorOptions = {}) {
  const embedder: Embedder = resolveEmbedder(opts.embed);
  const publicQueries = opts.publicQueries ?? !!embedder.local;
  const floor = opts.minScore ?? embedder.floor;
  const duplicates = opts.duplicates === undefined ? 0.9 : opts.duplicates;
  // Content is what agents write; records (orders, reviews) are written by modules and stay out.
  const indexed = (m: Model | undefined): m is Model => !!m && (opts.models ? opts.models.includes(m.name) : !m.agent?.can || m.agent.can.includes("create"));

  let ctx: ModuleContext | undefined;
  const docs = new Map<string, Doc>();
  const queries = lru<Float32Array>(CACHE);
  const drafts = lru<Float32Array>(CACHE);
  const state = { pending: new Set<string>(), lastError: null as string | null, lastErrorAt: null as string | null, indexedAt: null as string | null };

  const fail = (e: unknown) => {
    state.lastError = e instanceof Error ? e.message : String(e);
    state.lastErrorAt = new Date().toISOString();
    console.warn(`[aicms] vectors: ${state.lastError}`);
  };

  /** Embed in batches; every vector comes back normalized. */
  async function embed(c: ModuleContext, texts: string[], kind: "document" | "query"): Promise<Float32Array[]> {
    const out: Float32Array[] = [];
    for (let i = 0; i < texts.length; i += embedder.batch) {
      const slice = texts.slice(i, i + embedder.batch);
      const vs = await embedder.embed(slice, { kind, binding: (name) => c.binding(name) });
      if (!Array.isArray(vs) || vs.length !== slice.length) throw new Error(`${embedder.id} returned ${Array.isArray(vs) ? vs.length : "no"} vectors for ${slice.length} texts`);
      out.push(...vs.map(normalize));
    }
    return out;
  }

  async function embedQuery(c: ModuleContext, query: string) {
    const k = query.trim().toLocaleLowerCase();
    let v = queries.get(k);
    if (!v) {
      [v] = await embed(c, [query.trim()], "query");
      queries.set(k, v);
    }
    return v;
  }

  const modelOf = (c: ModuleContext, name: string): Model | undefined => c.models().find((m) => m.name === name);

  /** What an entry would be indexed as: its passages and their hashes. */
  function textsOf(model: Model, data: Record<string, unknown>) {
    const { title, body } = entryText(model, data);
    return { title, texts: passages(title, body) };
  }

  async function save(c: ModuleContext, id: string, d: Doc) {
    docs.set(id, d);
    const stored: StoredDoc = { model: d.model, locale: d.locale, title: d.title, embedder: embedder.id, passages: d.passages.map((p) => ({ h: p.h, text: p.text, v: encode(p.v) })) };
    await c.kv.set(`v:${id}`, stored);
  }

  async function drop(c: ModuleContext, id: string) {
    docs.delete(id);
    state.pending.delete(id);
    await c.kv.delete(`v:${id}`);
  }

  /** Index these entries, embedding only passages that changed. */
  async function indexEntries(c: ModuleContext, ids: string[]) {
    const plans: { id: string; model: string; locale: string; title: string; texts: string[]; known: Map<string, Float32Array> }[] = [];
    for (const id of ids) {
      const e = await c.entry(id);
      const model = e ? modelOf(c, e.model) : undefined;
      if (!e || !indexed(model)) {
        await drop(c, id);
        continue;
      }
      const { title, texts } = textsOf(model, e.data);
      const known = new Map((docs.get(id)?.passages ?? []).map((p) => [p.h, p.v] as const));
      plans.push({ id, model: e.model, locale: e.locale, title, texts, known });
    }
    const missing = [...new Set(plans.flatMap((p) => p.texts.filter((t) => !p.known.has(hash(t)))))];
    let fresh = new Map<string, Float32Array>();
    try {
      const vs = missing.length ? await embed(c, missing, "document") : [];
      fresh = new Map(missing.map((t, i) => [hash(t), vs[i]]));
    } catch (e) {
      // Keep what is indexed; try these entries again on the next merge or reindex.
      for (const p of plans) state.pending.add(p.id);
      throw e;
    }
    for (const p of plans) {
      const ps = p.texts.map((text) => ({ h: hash(text), text, v: p.known.get(hash(text)) ?? fresh.get(hash(text))! }));
      await save(c, p.id, { model: p.model, locale: p.locale, title: p.title, passages: ps, mean: mean(ps.map((x) => x.v)) });
      state.pending.delete(p.id);
    }
    state.indexedAt = new Date().toISOString();
  }

  async function reindex(c: ModuleContext) {
    const ids: string[] = [];
    for (const m of c.models()) {
      if (!indexed(m)) continue;
      for (let offset = 0; ; offset += 200) {
        const page = await c.list(m.name, { limit: 200, offset });
        ids.push(...page.items.map((i) => i.id));
        if (offset + 200 >= page.total) break;
      }
    }
    const keep = new Set(ids);
    for (const id of [...docs.keys()]) if (!keep.has(id)) await drop(c, id);
    for (let i = 0; i < ids.length; i += 100) await indexEntries(c, ids.slice(i, i + 100));
    state.lastError = null;
    return ids.length;
  }

  /** Load stored vectors; true when some were made by another embedder and need rebuilding. */
  async function load(c: ModuleContext) {
    let stale = false;
    for (const { key, value } of await c.kv.list<StoredDoc>("v:")) {
      if (value.embedder !== embedder.id) {
        stale = true;
        continue;
      }
      const ps = value.passages.map((p) => ({ h: p.h, text: p.text, v: decode(p.v) }));
      if (ps.length) docs.set(key.slice(2), { model: value.model, locale: value.locale, title: value.title, passages: ps, mean: mean(ps.map((p) => p.v)) });
    }
    return stale;
  }

  function rank(q: Float32Array, models: string[], locale: string | undefined, limit: number, words: string[]): SearchHit[] {
    const hits: SearchHit[] = [];
    for (const [id, d] of docs) {
      if (!models.includes(d.model) || (locale && d.locale !== locale)) continue;
      let best = -1;
      let at = 0;
      d.passages.forEach((p, i) => {
        const s = dot(q, p.v);
        if (s > best) [best, at] = [s, i];
      });
      if (best < floor) continue;
      const text = d.passages[at].text.startsWith(d.title) ? d.passages[at].text.slice(d.title.length).trim() || d.title : d.passages[at].text;
      hits.push({ model: d.model, id, locale: d.locale, title: d.title, snippet: snippet(text, words), score: Math.round(best * 1000) / 1000 });
    }
    return hits.sort((a, b) => b.score - a.score).slice(0, limit);
  }

  const service: VectorService = {
    async query({ query, models, locale, limit, anonymous }) {
      if (!ctx || (anonymous && !publicQueries)) return null;
      try {
        const c = ctx;
        return rank(await embedQuery(c, query), models.filter((name) => indexed(modelOf(c, name))), locale, limit, tokenize(query));
      } catch (e) {
        // Keyword search still answers; the reason shows in vectors.status.
        fail(e);
        return null;
      }
    },
  };

  return defineModule({
    name: "vectors",
    description: `Finds entries by meaning (embeddings: ${embedder.id}): semantic and hybrid search, related entries, and a warning when a new entry repeats a published one.`,
    provides: ["vectors"],
    uses: opts.models ?? ["*"],
    services: { vectors: service },
    async setup(c) {
      ctx = c;
      const stale = await load(c);
      if (stale || docs.size === 0) await reindex(c).catch(fail);
    },
    on: {
      "changeset.merged": async ({ payload, ctx: c }) => {
        const ids = [...new Set([...(payload.entries ?? []).map((e: { id: string }) => e.id), ...state.pending])];
        if (ids.length) await indexEntries(ctx ?? c, ids).catch(fail);
      },
    },
    checks:
      duplicates === false
        ? undefined
        : {
            // Agents rewrite what already exists more often than people think: tell the reviewer.
            duplicates: async (input, c) => {
              if (input.op !== "create" || input.author.startsWith("module:") || !indexed(input.model)) return;
              const { texts } = textsOf(input.model, input.data);
              const key = hash(texts.join("\u0000"));
              let v = drafts.get(key);
              if (!v) {
                try {
                  v = mean(await embed(ctx ?? c, texts, "document"));
                } catch (e) {
                  fail(e);
                  return;
                }
                drafts.set(key, v);
              }
              let best: [string, Doc, number] | null = null;
              for (const [id, d] of docs) {
                if (id === input.id || d.model !== input.model.name || d.locale !== input.locale) continue;
                const s = dot(v, d.mean);
                if (!best || s > best[2]) best = [id, d, s];
              }
              if (best && best[2] >= duplicates) {
                return [{ level: "warning", message: `Very close to the published "${best[1].title}" (${best[0]}, ${Math.round(best[2] * 100)}% alike). Is this a duplicate?` }];
              }
            },
          },
    actions: {
      search: action({
        description: "Search by meaning only: finds entries about the same thing even when they use other words. Usually cms_search is better: it mixes meaning and exact words.",
        public: publicQueries,
        readOnly: true,
        input: z.strictObject({
          query: z.string().min(2).max(500),
          model: z.string().optional(),
          locale: z.string().optional(),
          limit: z.number().int().min(1).max(50).optional().describe("Default 10"),
        }),
        async run({ input, ctx: c }) {
          const models = c.models().filter((m) => indexed(m) && c.readable(m.name) && (!input.model || m.name === input.model)).map((m) => m.name);
          const q = await embedQuery(ctx ?? c, input.query);
          return { query: input.query, embedder: embedder.id, hits: rank(q, models, input.locale, input.limit ?? 10, tokenize(input.query)) };
        },
      }),
      similar: action({
        description: "Published entries closest in meaning to this one: for related posts, internal links, or checking that a topic isn't covered already.",
        public: true,
        readOnly: true,
        input: z.strictObject({
          id: z.string().min(1),
          model: z.string().optional().describe("Only this model. Default: the entry's own model"),
          anyLocale: z.boolean().optional().describe("Include other locales. Default false"),
          limit: z.number().int().min(1).max(20).optional().describe("Default 5"),
        }),
        async run({ input, ctx: c }) {
          const d = docs.get(input.id);
          if (!d || !c.readable(d.model)) {
            const pending = state.pending.has(input.id);
            throw new AicmsError("not_found", pending ? `Entry ${input.id} is waiting to be indexed` : `No published entry ${input.id} in the vector index`);
          }
          const target = input.model ?? d.model;
          if (!c.readable(target)) throw new AicmsError("forbidden", `You can't read "${target}"`);
          const hits: { id: string; model: string; locale: string; title: string; score: number }[] = [];
          for (const [id, o] of docs) {
            if (id === input.id || o.model !== target || (!input.anyLocale && o.locale !== d.locale)) continue;
            const s = dot(d.mean, o.mean);
            if (s >= floor) hits.push({ id, model: o.model, locale: o.locale, title: o.title, score: Math.round(s * 1000) / 1000 });
          }
          return { id: input.id, similar: hits.sort((a, b) => b.score - a.score).slice(0, input.limit ?? 5) };
        },
      }),
      status: action({
        description: "What the vector index holds: the embedder, entries and passages, entries waiting for a retry, and the last error.",
        readOnly: true,
        input: z.strictObject({}),
        run: () => ({
          embedder: embedder.id,
          local: !!embedder.local,
          publicQueries,
          entries: docs.size,
          passages: [...docs.values()].reduce((n, d) => n + d.passages.length, 0),
          dimensions: docs.values().next().value?.mean.length ?? null,
          pending: [...state.pending],
          indexedAt: state.indexedAt,
          lastError: state.lastError,
          lastErrorAt: state.lastErrorAt,
        }),
      }),
      reindex: action({
        description: "Rebuild the vector index from what is published. Unchanged passages are not embedded again.",
        scope: "vectors:admin",
        input: z.strictObject({}),
        async run({ ctx: c }) {
          return { indexed: await reindex(ctx ?? c), embedder: embedder.id };
        },
      }),
    },
  });
}
