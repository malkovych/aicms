// What public write endpoints (forms, reviews) share: reading JSON or plain
// HTML form posts, CORS, a honeypot, a time trap, and a per-address rate limit.
// Nothing here stores an IP address; the rate limit lives in memory.

export interface RateLimit {
  /** Requests per address in the window. */
  max: number;
  /** Window length in minutes. */
  minutes: number;
}

/** The hidden field a person never fills in. Frontends render it off-screen. */
export const HONEYPOT = "_hp";
/** When the form was rendered (ms since epoch); a submit within 2 seconds is a bot. */
export const RENDERED_AT = "_t";

export function cors(origins: string[] | "*" | undefined, request: Request): Record<string, string> {
  const origin = request.headers.get("origin");
  if (!origin) return {};
  const allowed = !origins || origins === "*" || origins.includes(origin);
  if (!allowed) return {};
  return {
    "access-control-allow-origin": !origins || origins === "*" ? "*" : origin,
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers": "content-type",
    "access-control-max-age": "86400",
    ...(origins && origins !== "*" ? { vary: "origin" } : {}),
  };
}

export const preflight = (origins: string[] | "*" | undefined) => ({ request }: { request: Request }) => new Response(null, { status: 204, headers: cors(origins, request) });

/** A JSON body, or a urlencoded / multipart form post as a flat object (repeated names become lists). */
export async function readBody(request: Request, maxBytes = 64_000): Promise<{ html: boolean; data: Record<string, unknown> } | { error: string; status: number }> {
  const length = Number(request.headers.get("content-length") ?? 0);
  if (length > maxBytes) return { error: "Too large", status: 413 };
  const type = request.headers.get("content-type") ?? "";
  try {
    if (type.includes("application/json")) {
      const text = await request.text();
      if (text.length > maxBytes) return { error: "Too large", status: 413 };
      const data = JSON.parse(text);
      if (!data || typeof data !== "object" || Array.isArray(data)) return { error: "Expected a JSON object", status: 422 };
      return { html: false, data };
    }
    if (type.includes("application/x-www-form-urlencoded") || type.includes("multipart/form-data")) {
      const form = await request.formData();
      const data: Record<string, unknown> = {};
      for (const [k, v] of form.entries()) {
        if (typeof v !== "string") continue; // no file uploads
        const prev = data[k];
        data[k] = prev === undefined ? v : Array.isArray(prev) ? [...prev, v] : [prev, v];
      }
      return { html: true, data };
    }
  } catch {
    return { error: "Couldn't read the request body", status: 400 };
  }
  return { error: "Send JSON or a form post", status: 415 };
}

/** True when the honeypot is filled in or the form came back faster than a person types. */
export function looksAutomated(data: Record<string, unknown>, now = Date.now()): boolean {
  if (typeof data[HONEYPOT] === "string" && data[HONEYPOT].trim()) return true;
  const t = Number(data[RENDERED_AT]);
  return Number.isFinite(t) && t > 0 && now - t < 2000 && now >= t;
}

/** Strip the guard's own fields from what gets stored. */
export function withoutGuards(data: Record<string, unknown>) {
  const { [HONEYPOT]: _h, [RENDERED_AT]: _t, ...rest } = data;
  return rest;
}

/** A sliding-window counter per key, in memory. */
export function limiter(limit: RateLimit | false | undefined, fallback: RateLimit) {
  const rule = limit === false ? null : (limit ?? fallback);
  const hits = new Map<string, number[]>();
  return (key: string, now = Date.now()) => {
    if (!rule) return true;
    const since = now - rule.minutes * 60_000;
    const list = (hits.get(key) ?? []).filter((t) => t > since);
    if (list.length >= rule.max) {
      hits.set(key, list);
      return false;
    }
    list.push(now);
    hits.set(key, list);
    if (hits.size > 10_000) for (const [k, v] of hits) if (!v.some((t) => t > since)) hits.delete(k);
    return true;
  };
}

export const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** A tiny page for people who posted a plain HTML form without JavaScript. */
export function page(title: string, body: string, status = 200, back?: string | null) {
  const link = back && /^https?:\/\//.test(back) ? `<p><a href="${escapeHtml(back)}">← Back</a></p>` : "";
  const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(title)}</title><style>body{font:16px/1.5 system-ui,sans-serif;max-width:36rem;margin:3rem auto;padding:0 1rem;color:#1a1a1a;background:#fff}@media(prefers-color-scheme:dark){body{color:#eee;background:#141414}a{color:#8ab4ff}}h1{font-size:1.4rem}</style></head><body><h1>${escapeHtml(title)}</h1>${body}${link}</body></html>`;
  return new Response(html, { status, headers: { "content-type": "text/html; charset=utf-8" } });
}
