// Reviews and ratings for any published entry: products, places, courses.
// Visitors post to /reviews/<entry id>; a review waits as "pending" until a
// person (or an agent they trust) approves it. Moderation is an ordinary
// draft (review_draft with a new status or reply), so it goes through the
// Inbox like every other change, and a check warns when an honest negative
// review is about to be hidden. Reviewers' emails, if collected, never reach
// agents: they live in the module's storage, readable by the site owner only.

import { z } from "zod";
import { action } from "../kernel/action.ts";
import { AicmsError } from "../kernel/errors.ts";
import { defineModule, type ModuleContext } from "../kernel/modules.ts";
import { field } from "../schema/fields.ts";
import { defineModel } from "../schema/model.ts";
import { cors, escapeHtml, limiter, looksAutomated, page, preflight, readBody, withoutGuards, type RateLimit } from "./guard.ts";

export const review = defineModel({
  name: "review",
  label: "Reviews",
  fields: {
    target: field.text({ required: true, indexed: true, description: "Id of the reviewed entry" }),
    about: field.text({ max: 200, description: "The reviewed entry's title when the review came in" }),
    rating: field.number({ required: true, integer: true, min: 1, max: 5, indexed: true }),
    title: field.text({ max: 120 }),
    body: field.text({ multiline: true, max: 5000 }),
    author: field.text({ max: 80, description: "Name shown with the review" }),
    status: field.enum(["pending", "approved", "rejected", "spam"], { required: true, indexed: true }),
    flags: field.list({ description: "Why it may need a closer look: links, contact, shouting, repeat" }),
    reply: field.text({ multiline: true, max: 2000, description: "The site's public reply" }),
    verified: field.boolean({ description: "The author really bought or used it" }),
    submittedAt: field.date({ indexed: true }),
  },
  agent: {
    guide:
      "Approve honest reviews, negative ones included: never reject a review for being critical. Reject abuse, personal data and reviews of something else; mark ads and gibberish as spam. Replies: thank the person, answer their point, promise nothing the site can't keep.",
    can: ["update"],
  },
});

export interface ReviewsOptions {
  /** Models people may review. Default: every model anyone can read without a token. */
  models?: string[];
  /** Publish reviews with no flags at once instead of waiting for a person. Default false. */
  autoApprove?: boolean;
  /** Ask for an email (optional for the reviewer), kept private for the site owner. Default false. */
  collectEmail?: boolean;
  /** Reviews per address per entry. Default 3 in 10 minutes; false turns it off. */
  rateLimit?: RateLimit | false;
  /** Origins allowed to post with fetch(). Default "*". */
  origins?: string[] | "*";
  /** Your own spam check (Turnstile, hCaptcha…): return false to refuse a review. */
  verify?(args: { request: Request; data: Record<string, unknown>; target: string }): boolean | Promise<boolean>;
}

const Body = z.object({
  rating: z.coerce.number().int().min(1).max(5),
  title: z.string().trim().max(120).optional(),
  body: z.string().trim().max(5000).optional(),
  author: z.string().trim().max(80).optional(),
  email: z.string().trim().max(254).optional(),
  locale: z.string().max(20).optional(),
});

/** Signals that a review deserves a closer look. They never decide on their own. */
export function reviewFlags(text: string, earlier: string[] = []): string[] {
  const flags: string[] = [];
  if (/https?:\/\/|www\.|\b[a-z0-9-]+\.(?:com|net|org|ru|ua|io|biz|info|xyz|top)\b/i.test(text)) flags.push("links");
  if (/[^\s@]+@[^\s@]+\.[^\s@]+/.test(text) || /(?:\+?\d[\s().-]?){9,}/.test(text)) flags.push("contact");
  const letters = text.match(/\p{L}/gu) ?? [];
  const upper = text.match(/\p{Lu}/gu) ?? [];
  if (letters.length >= 20 && upper.length / letters.length > 0.6) flags.push("shouting");
  const norm = (s: string) => s.toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  if (norm(text).length >= 20 && earlier.some((e) => norm(e) === norm(text))) flags.push("repeat");
  return flags;
}

type Row = Record<string, any> & { id: string };
const shown = (r: Row) => ({ id: r.id, rating: r.rating, title: r.title ?? null, body: r.body ?? null, author: r.author || null, reply: r.reply ?? null, verified: !!r.verified, at: r.submittedAt ?? r.updatedAt });

/** Ratings, comments and moderation for any published entry. */
export function reviews(opts: ReviewsOptions = {}) {
  const allow = limiter(opts.rateLimit, { max: 3, minutes: 10 });

  /** The published entry being reviewed, if people may review it. */
  async function reviewable(ctx: ModuleContext, id: string) {
    const e = await ctx.asSystem().entry(id);
    if (!e || e.model === "review") return null;
    const ok = opts.models ? opts.models.includes(e.model) : ctx.isPublic(e.model);
    return ok ? e : null;
  }

  async function approved(ctx: ModuleContext, target: string) {
    const rows: Row[] = [];
    for (let offset = 0; offset < 5000; offset += 500) {
      const page = await ctx.asSystem().list("review", { where: { target, status: "approved" }, order: { field: "submittedAt", desc: true }, limit: 500, offset });
      rows.push(...(page.items as Row[]));
      if (offset + 500 >= page.total) break;
    }
    return rows;
  }

  /** Average, distribution and approved reviews, plus schema.org markup for the entry's page. */
  async function summary(ctx: ModuleContext, target: string, q: { limit?: number; offset?: number; sort?: "newest" | "highest" | "lowest" } = {}) {
    const rows = await approved(ctx, target);
    const distribution = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 } as Record<number, number>;
    let sum = 0;
    for (const r of rows) {
      distribution[r.rating]++;
      sum += r.rating;
    }
    const count = rows.length;
    const average = count ? Math.round((sum / count) * 10) / 10 : null;
    const sorted = q.sort === "highest" ? [...rows].sort((a, b) => b.rating - a.rating) : q.sort === "lowest" ? [...rows].sort((a, b) => a.rating - b.rating) : rows;
    const offset = q.offset ?? 0;
    const list = sorted.slice(offset, offset + (q.limit ?? 20)).map(shown);
    return {
      target,
      count,
      average,
      distribution,
      reviews: list,
      jsonLd: count
        ? {
            aggregateRating: { "@type": "AggregateRating", ratingValue: average, reviewCount: count, bestRating: 5, worstRating: 1 },
            review: rows.slice(0, 5).map((r) => ({
              "@type": "Review",
              reviewRating: { "@type": "Rating", ratingValue: r.rating, bestRating: 5 },
              author: { "@type": "Person", name: r.author || "Anonymous" },
              ...(r.body ? { reviewBody: r.body } : {}),
              ...(r.submittedAt ? { datePublished: String(r.submittedAt).slice(0, 10) } : {}),
            })),
          }
        : null,
    };
  }

  const ListInput = z.strictObject({
    target: z.string().min(1).describe("Id of the reviewed entry"),
    sort: z.enum(["newest", "highest", "lowest"]).optional(),
    limit: z.number().int().min(1).max(100).optional().describe("Default 20"),
    offset: z.number().int().min(0).optional(),
  });

  return defineModule({
    name: "reviews",
    description: "Ratings and reviews for any published entry, with moderation through the Inbox, spam signals, averages and schema.org markup.",
    provides: ["reviews"],
    uses: opts.models ?? ["*"],
    models: [review],
    checks: {
      // A person should see it when an agent hides criticism.
      fair: (input) => {
        if (input.model.name !== "review" || input.op !== "update" || !input.changed.includes("status")) return;
        const d = input.data as Row;
        if (d.status === "rejected" && input.before?.status !== "rejected" && Number(d.rating) <= 2 && !(d.flags as string[] | undefined)?.length) {
          return [{ level: "warning", field: "status", message: `Rejecting a ${d.rating}-star review that has no spam signals. Negative reviews shouldn't be hidden for being negative.` }];
        }
      },
    },
    routes: {
      "OPTIONS /reviews/:target": preflight(opts.origins),
      "GET /reviews/:target": async ({ request, params, url, ctx }) => {
        const headers = cors(opts.origins, request);
        if (!(await reviewable(ctx, params.target))) return Response.json({ error: { code: "not_found", message: `No reviewable entry ${params.target}` } }, { status: 404, headers });
        const sort = url.searchParams.get("sort");
        const body = await summary(ctx, params.target, {
          limit: Math.min(100, Number(url.searchParams.get("limit")) || 20),
          offset: Math.max(0, Number(url.searchParams.get("offset")) || 0),
          sort: sort === "highest" || sort === "lowest" ? sort : "newest",
        });
        return Response.json(body, { headers });
      },
      "POST /reviews/:target": async ({ request, params, ip, ctx }) => {
        const headers = cors(opts.origins, request);
        const raw = await readBody(request, 16_000);
        const html = "html" in raw ? raw.html : !(request.headers.get("content-type") ?? "").includes("json");
        const back = request.headers.get("referer");
        const reply = (status: number, message: string, code = "invalid") =>
          html ? page(status < 300 ? "Thank you" : "Not sent", `<p>${escapeHtml(message)}</p>`, status, back) : Response.json(status < 300 ? { ok: true, message } : { error: { code, message } }, { status, headers });
        if ("error" in raw) return reply(raw.status, raw.error);
        const target = await reviewable(ctx, params.target);
        if (!target) return reply(404, `No reviewable entry ${params.target}`, "not_found");
        if (!allow(`${ip ?? "?"}|${target.id}`)) return reply(429, "Too many reviews. Try again later.", "rate_limited");
        const thanks = opts.autoApprove ? "Thank you for your review." : "Thank you. Your review will appear once it's checked.";
        if (looksAutomated(raw.data)) return reply(201, thanks);
        const parsed = Body.safeParse(withoutGuards(raw.data));
        if (!parsed.success) return reply(422, parsed.error.issues.map((i) => `${i.path.join(".") || "review"}: ${i.message}`).join("; "));
        const b = parsed.data;
        if (b.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(b.email)) return reply(422, "email: enter an email address");
        if (opts.verify && !(await opts.verify({ request, data: raw.data, target: target.id }))) return reply(403, "The review was refused", "refused");
        const sys = ctx.asSystem();
        const earlier = (await sys.list("review", { where: { target: target.id }, order: { field: "submittedAt", desc: true }, limit: 200 })).items.map((r) => String(r.body ?? ""));
        const flags = reviewFlags(`${b.title ?? ""}\n${b.body ?? ""}`, earlier);
        const status = opts.autoApprove && !flags.length ? "approved" : "pending";
        const title = target.data.title ?? target.data.name ?? target.id;
        const d = await sys.draft("review", {
          target: target.id,
          about: String(title).slice(0, 200),
          rating: b.rating,
          ...(b.title ? { title: b.title } : {}),
          ...(b.body ? { body: b.body } : {}),
          ...(b.author ? { author: b.author } : {}),
          status,
          ...(flags.length ? { flags } : {}),
          submittedAt: new Date().toISOString(),
        });
        const merged = await sys.submit(`Review of ${target.id}`);
        if (merged.status !== "merged") throw new AicmsError("conflict", `The review couldn't be saved: ${JSON.stringify((merged as { issues?: unknown }).issues ?? merged)}`);
        if (opts.collectEmail && b.email) await sys.kv.set(`email:${d.id}`, b.email);
        await sys.emit("review.submitted", { review: d.id, target: target.id, model: target.model, rating: b.rating, status, flags });
        return reply(201, thanks);
      },
    },
    on: {
      // A deleted review takes the private email with it.
      "changeset.merged": async ({ payload, ctx }) => {
        for (const e of payload.entries ?? []) if (e.model === "review" && e.op === "delete") await ctx.kv.delete(`email:${e.id}`);
      },
    },
    actions: {
      list: action({
        description: "Approved reviews of an entry with its average rating, the 1–5 distribution and schema.org markup.",
        public: true,
        readOnly: true,
        input: ListInput,
        async run({ input, ctx }) {
          if (!(await reviewable(ctx, input.target))) throw new AicmsError("not_found", `No reviewable entry ${input.target}`);
          return summary(ctx, input.target, input);
        },
      }),
      queue: action({
        description: "Reviews waiting for a decision (or with another status), newest first, with their flags. Decide with review_draft({ id, status, reply }) and cms_submit.",
        scope: "review:read",
        readOnly: true,
        input: z.strictObject({
          status: z.enum(["pending", "approved", "rejected", "spam"]).optional().describe('Default "pending"'),
          target: z.string().optional(),
          limit: z.number().int().min(1).max(100).optional().describe("Default 30"),
        }),
        async run({ input, ctx }) {
          const r = await ctx.asSystem().list("review", { where: { status: input.status ?? "pending", ...(input.target ? { target: input.target } : {}) }, order: { field: "submittedAt", desc: true }, limit: input.limit ?? 30 });
          return {
            total: r.total,
            reviews: r.items.map((x: any) => ({ id: x.id, target: x.target, about: x.about ?? null, rating: x.rating, title: x.title ?? null, body: x.body ?? null, author: x.author ?? null, flags: x.flags ?? [], status: x.status, at: x.submittedAt ?? x.updatedAt })),
          };
        },
      }),
      contact: action({
        description: "The email a reviewer left, if they left one. For the site owner only.",
        readOnly: true,
        input: z.strictObject({ id: z.string().min(1) }),
        async run({ input, ctx }) {
          if (ctx.actor.kind !== "owner") throw new AicmsError("forbidden", "Only the site owner can see reviewers' emails");
          return { id: input.id, email: (await ctx.kv.get<string>(`email:${input.id}`)) ?? null };
        },
      }),
    },
  });
}
