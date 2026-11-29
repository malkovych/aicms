// Forms as content: an agent (or a person) drafts a form like any entry, a
// person approves it, and it starts taking submissions at /forms/<slug>.
// Submissions are personal data, so they are not entries: they live in the
// module's storage, where deleting one really deletes it (entries keep every
// version). Agents read them only with the forms:submissions scope.

import { randomBytes } from "node:crypto";
import { z } from "zod";
import { action } from "../kernel/action.ts";
import { AicmsError } from "../kernel/errors.ts";
import { defineModule, type CheckFinding, type ModuleContext } from "../kernel/modules.ts";
import { field } from "../schema/fields.ts";
import { defineModel } from "../schema/model.ts";
import { cors, escapeHtml, HONEYPOT, limiter, looksAutomated, page, preflight, readBody, RENDERED_AT, withoutGuards, type RateLimit } from "./guard.ts";

export const FIELD_TYPES = ["text", "textarea", "email", "tel", "url", "number", "date", "select", "checkbox"] as const;
export type FormFieldType = (typeof FIELD_TYPES)[number];

export interface FormField {
  /** Key in the submission: lowercase letters, digits and underscores. */
  name: string;
  label: string;
  type: FormFieldType;
  required?: boolean;
  /** Choices for "select". */
  options?: string[];
  placeholder?: string;
  /** A hint under the field. */
  help?: string;
  /** Longest answer in characters (text fields) or the largest number. */
  max?: number;
  /** Smallest number. */
  min?: number;
}

const FieldSchema = z.strictObject({
  name: z.string().regex(/^[a-z][a-z0-9_]{0,39}$/, "lowercase letters, digits and underscores, starting with a letter"),
  label: z.string().trim().min(1).max(120),
  type: z.enum(FIELD_TYPES),
  required: z.boolean().optional(),
  options: z.array(z.string().trim().min(1).max(120)).min(1).max(50).optional(),
  placeholder: z.string().max(120).optional(),
  help: z.string().max(300).optional(),
  max: z.number().int().min(1).max(20_000).optional(),
  min: z.number().optional(),
});

export const form = defineModel({
  name: "form",
  label: "Forms",
  fields: {
    title: field.text({ required: true, max: 120 }),
    slug: field.slug({ from: "title" }),
    intro: field.text({ multiline: true, max: 1000, description: "Shown above the fields" }),
    questions: field.json({
      required: true,
      description: `In order: [{ name, label, type, required?, options?, placeholder?, help?, max?, min? }]. type: ${FIELD_TYPES.join(", ")}. "select" needs options; a required "checkbox" is a consent box.`,
    }),
    submitLabel: field.text({ max: 40, description: 'Button text. Default "Send"' }),
    success: field.text({ multiline: true, max: 500, description: "Shown after sending" }),
    redirect: field.text({ max: 500, description: "Or send people to this URL after sending" }),
    open: field.boolean({ indexed: true, description: "Taking submissions. Default yes" }),
  },
  // A form is embedded in pages, not a page of its own: no sitemap entry, no SEO audit.
  page: false,
  agent: {
    guide: "Ask only for what the form needs, with a clear label on every field. Never ask for passwords, card numbers, ID numbers or health details. Say what happens next in `success`.",
    can: ["create", "update"],
  },
});

export interface Submission {
  id: string;
  /** The form entry's id. */
  form: string;
  slug: string;
  title: string;
  locale: string;
  data: Record<string, unknown>;
  status: "new" | "read" | "done" | "spam";
  at: string;
  /** The page it was sent from, when the browser said. */
  page?: string;
}

export interface FormsOptions {
  /** Submissions per address per form. Default 5 in 10 minutes; false turns it off. */
  rateLimit?: RateLimit | false;
  /** Delete submissions older than this many days. Default: keep them. */
  keepDays?: number;
  /** Origins allowed to post with fetch(). Default "*"; plain HTML forms work from anywhere. */
  origins?: string[] | "*";
  /** Your own spam check (Turnstile, hCaptcha…): return false to refuse a submission. */
  verify?(args: { request: Request; data: Record<string, unknown>; form: string }): boolean | Promise<boolean>;
}

const SENSITIVE = /password|passwd|пароль|cvv|cvc|card.?number|номер.?картк|passport|паспорт|social.?security|\bssn\b|ІПН|\bінн\b/i;

/** Problems with a form's field list, as a check reports them. */
export function checkFields(value: unknown): CheckFinding[] {
  const out: CheckFinding[] = [];
  if (!Array.isArray(value) || !value.length) return [{ level: "error", field: "questions", message: "questions: a list of 1–30 questions" }];
  if (value.length > 30) out.push({ level: "error", field: "questions", message: `questions: ${value.length} of them; keep it to 30` });
  const seen = new Set<string>();
  value.forEach((raw, i) => {
    const where = `questions[${i + 1}]`;
    const r = FieldSchema.safeParse(raw);
    if (!r.success) {
      for (const issue of r.error.issues) out.push({ level: "error", field: "questions", message: `${where}${issue.path.length ? `.${issue.path.join(".")}` : ""}: ${issue.message}` });
      return;
    }
    const f = r.data;
    if (seen.has(f.name)) out.push({ level: "error", field: "questions", message: `${where}: the name "${f.name}" is used twice` });
    seen.add(f.name);
    if (f.type === "select" && !f.options) out.push({ level: "error", field: "questions", message: `${where} (${f.name}): a select needs options` });
    if (f.type !== "select" && f.options) out.push({ level: "warning", field: "questions", message: `${where} (${f.name}): options only apply to a select` });
    if (SENSITIVE.test(`${f.name} ${f.label}`)) out.push({ level: "warning", field: "questions", message: `${where} (${f.name}): "${f.label}" looks like sensitive data. Don't collect it through a form` });
  });
  return out;
}

const truthy = (v: unknown) => v === true || v === "on" || v === "true" || v === "1" || v === "yes";

/** Check and clean one submission against the form's fields. Unknown keys are dropped. */
export function validate(fields: FormField[], input: Record<string, unknown>): { data: Record<string, unknown>; errors: Record<string, string> } {
  const data: Record<string, unknown> = {};
  const errors: Record<string, string> = {};
  for (const f of fields) {
    let v = input[f.name];
    if (Array.isArray(v)) v = v[v.length - 1];
    if (f.type === "checkbox") {
      const on = truthy(v);
      if (f.required && !on) errors[f.name] = `${f.label}: required`;
      data[f.name] = on;
      continue;
    }
    const s = typeof v === "number" ? String(v) : typeof v === "string" ? v.trim() : "";
    if (!s) {
      if (f.required) errors[f.name] = `${f.label}: required`;
      continue;
    }
    const max = f.type === "number" ? Infinity : (f.max ?? (f.type === "textarea" ? 5000 : 500));
    if (s.length > max) {
      errors[f.name] = `${f.label}: at most ${max} characters`;
      continue;
    }
    switch (f.type) {
      case "email":
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s) || s.length > 254) errors[f.name] = `${f.label}: enter an email address`;
        else data[f.name] = s;
        break;
      case "tel":
        if (!/^\+?[\d\s().-]{5,30}$/.test(s)) errors[f.name] = `${f.label}: enter a phone number`;
        else data[f.name] = s;
        break;
      case "url":
        try {
          const u = new URL(s);
          if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error();
          data[f.name] = u.href;
        } catch {
          errors[f.name] = `${f.label}: enter a web address`;
        }
        break;
      case "number": {
        const n = Number(s.replace(",", "."));
        if (!Number.isFinite(n)) errors[f.name] = `${f.label}: enter a number`;
        else if (f.min !== undefined && n < f.min) errors[f.name] = `${f.label}: at least ${f.min}`;
        else if (f.max !== undefined && n > f.max) errors[f.name] = `${f.label}: at most ${f.max}`;
        else data[f.name] = n;
        break;
      }
      case "date":
        if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(Date.parse(s))) errors[f.name] = `${f.label}: enter a date (YYYY-MM-DD)`;
        else data[f.name] = s;
        break;
      case "select":
        if (!f.options?.includes(s)) errors[f.name] = `${f.label}: pick one of the options`;
        else data[f.name] = s;
        break;
      default:
        data[f.name] = s;
    }
  }
  return { data, errors };
}

/** A sortable id: time first, so storage order is arrival order. */
const newId = () => `sub_${Date.now().toString(36).padStart(9, "0")}${randomBytes(5).toString("hex")}`;
const timeOf = (id: string) => parseInt(id.slice(4, 13), 36);

function csvCell(v: unknown) {
  const s = v == null ? "" : typeof v === "object" ? JSON.stringify(v) : String(v);
  // A leading = + - @ would run as a formula in a spreadsheet.
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

/** The form as an HTML page that works without JavaScript, for an iframe or a link. */
function embedPage(f: Record<string, any>, action: string) {
  const fields = (f.questions as FormField[]).map((x) => {
    const id = `f-${x.name}`;
    const req = x.required ? " required" : "";
    const ph = x.placeholder ? ` placeholder="${escapeHtml(x.placeholder)}"` : "";
    const help = x.help ? `<small>${escapeHtml(x.help)}</small>` : "";
    const label = `${escapeHtml(x.label)}${x.required ? ' <span aria-hidden="true">*</span>' : ""}`;
    if (x.type === "checkbox") return `<p class="check"><input type="checkbox" id="${id}" name="${x.name}"${req}> <label for="${id}">${label}</label>${help}</p>`;
    let control: string;
    if (x.type === "textarea") control = `<textarea id="${id}" name="${x.name}" rows="5"${x.max ? ` maxlength="${x.max}"` : ""}${ph}${req}></textarea>`;
    else if (x.type === "select") control = `<select id="${id}" name="${x.name}"${req}><option value="">—</option>${(x.options ?? []).map((o) => `<option>${escapeHtml(o)}</option>`).join("")}</select>`;
    else {
      const limits = x.type === "number" ? `${x.min !== undefined ? ` min="${x.min}"` : ""}${x.max !== undefined ? ` max="${x.max}"` : ""} step="any"` : x.max ? ` maxlength="${x.max}"` : "";
      control = `<input type="${x.type}" id="${id}" name="${x.name}"${limits}${ph}${req}>`;
    }
    return `<p><label for="${id}">${label}</label>${control}${help}</p>`;
  });
  const html = `<!doctype html><html lang="${escapeHtml(String(f.locale ?? "en"))}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(f.title)}</title>
<style>:root{color-scheme:light dark;--fg:#1a1a1a;--bg:#fff;--line:#c9c9c9;--accent:#2557d6}@media(prefers-color-scheme:dark){:root{--fg:#eee;--bg:#141414;--line:#444;--accent:#8ab4ff}}*{box-sizing:border-box}body{font:16px/1.5 system-ui,sans-serif;margin:0;padding:1rem;color:var(--fg);background:var(--bg)}form{max-width:36rem}h1{font-size:1.3rem;margin:0 0 .5rem}label{display:block;font-weight:600;margin-bottom:.25rem}.check label{display:inline;font-weight:400}input:not([type=checkbox]),textarea,select{width:100%;font:inherit;padding:.5rem .6rem;border:1px solid var(--line);border-radius:6px;background:transparent;color:inherit}small{display:block;opacity:.75}button{font:inherit;padding:.6rem 1.2rem;border:0;border-radius:6px;background:var(--accent);color:var(--bg);cursor:pointer}.hp{position:absolute;left:-9999px}</style></head>
<body><form method="post" action="${escapeHtml(action)}"><h1>${escapeHtml(f.title)}</h1>${f.intro ? `<p>${escapeHtml(f.intro)}</p>` : ""}${fields.join("")}
<p class="hp" aria-hidden="true"><label>Leave empty <input name="${HONEYPOT}" tabindex="-1" autocomplete="off"></label></p><input type="hidden" name="${RENDERED_AT}" value="${Date.now()}"><input type="hidden" name="locale" value="${escapeHtml(String(f.locale ?? ""))}">
<button type="submit">${escapeHtml(f.submitLabel || "Send")}</button></form></body></html>`;
  return new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } });
}

/** Forms that agents and people write as content; submissions kept privately, exportable and deletable. */
export function forms(opts: FormsOptions = {}) {
  const allow = limiter(opts.rateLimit, { max: 5, minutes: 10 });
  let lastPrune = 0;

  async function findForm(ctx: ModuleContext, slug: string, locale?: string | null) {
    const sys = ctx.asSystem();
    const all = (await sys.list("form", { where: { slug }, limit: 20 })).items;
    const pick = (locale && all.find((f) => f.locale === locale)) || all.find((f) => f.locale === ctx.site.defaultLocale) || all[0];
    return pick as (Record<string, any> & { id: string; locale: string }) | undefined;
  }

  async function prune(ctx: ModuleContext, force = false) {
    if (!opts.keepDays || (!force && Date.now() - lastPrune < 3_600_000)) return 0;
    lastPrune = Date.now();
    const cutoff = Date.now() - opts.keepDays * 86_400_000;
    let removed = 0;
    for (const { key } of await ctx.kv.list("s:")) {
      if (timeOf(key.slice(2)) < cutoff) {
        await ctx.kv.delete(key);
        removed++;
      }
    }
    return removed;
  }

  async function all(ctx: ModuleContext) {
    return (await ctx.kv.list<Submission>("s:")).map((r) => r.value).reverse();
  }

  async function formId(ctx: ModuleContext, ref: string) {
    const sys = ctx.asSystem();
    const f = (await sys.get("form", ref)) ?? (await findForm(ctx, ref));
    if (!f) throw new AicmsError("not_found", `No form ${ref}`);
    return f as Record<string, any> & { id: string };
  }

  const closed = (f: Record<string, unknown>) => f.open === false;

  return defineModule({
    name: "forms",
    description: "Forms written as content: drafted, reviewed and published like any entry, then taking submissions at /forms/<slug>. Submissions stay private, can be exported, and are really deleted when deleted.",
    provides: ["forms"],
    models: [form],
    async setup(ctx) {
      await prune(ctx, true);
    },
    checks: {
      questions: (input) => (input.model.name === "form" && (input.op === "create" || input.changed.includes("questions")) ? checkFields(input.data.questions) : undefined),
    },
    routes: {
      "OPTIONS /forms/:slug": preflight(opts.origins),
      // The form's questions, for a frontend that renders its own markup.
      "GET /forms/:slug": async ({ request, params, url, ctx }) => {
        const f = await findForm(ctx, params.slug, url.searchParams.get("locale"));
        const headers = cors(opts.origins, request);
        if (!f) return Response.json({ error: { code: "not_found", message: `No form ${params.slug}` } }, { status: 404, headers });
        return Response.json(
          {
            slug: f.slug,
            locale: f.locale,
            title: f.title,
            intro: f.intro ?? null,
            fields: f.questions,
            submitLabel: f.submitLabel || "Send",
            open: !closed(f),
            post: `${url.origin}/forms/${f.slug}`,
            // Send these back: an empty honeypot and the time the form was shown.
            guard: { honeypot: HONEYPOT, renderedAt: RENDERED_AT, now: Date.now() },
          },
          { headers },
        );
      },
      "GET /forms/:slug/embed": async ({ params, url, ctx }) => {
        const f = await findForm(ctx, params.slug, url.searchParams.get("locale"));
        if (!f) return page("Not found", "<p>There is no such form.</p>", 404);
        if (closed(f)) return page(String(f.title), "<p>This form is closed.</p>", 410);
        return embedPage(f, `${url.origin}/forms/${f.slug}`);
      },
      "POST /forms/:slug": async ({ request, params, url, ip, ctx }) => {
        const headers = cors(opts.origins, request);
        const body = await readBody(request);
        const html = "html" in body ? body.html : !(request.headers.get("content-type") ?? "").includes("json");
        const back = request.headers.get("referer");
        const reply = (status: number, message: string, extra: Record<string, unknown> = {}) =>
          html
            ? page(status < 300 ? "Thank you" : "Not sent", `<p>${escapeHtml(message)}</p>${extra.fields ? `<ul>${Object.values(extra.fields as Record<string, string>).map((m) => `<li>${escapeHtml(m)}</li>`).join("")}</ul>` : ""}`, status, back)
            : Response.json(status < 300 ? { ok: true, message } : { error: { code: extra.code ?? "invalid", message, ...extra } }, { status, headers });
        if ("error" in body) return reply(body.status, body.error);
        const f = await findForm(ctx, params.slug, typeof body.data.locale === "string" ? body.data.locale : url.searchParams.get("locale"));
        if (!f) return reply(404, `No form ${params.slug}`, { code: "not_found" });
        if (closed(f)) return reply(410, "This form is closed", { code: "closed" });
        if (!allow(`${ip ?? "?"}|${f.id}`)) return reply(429, "Too many submissions. Try again in a few minutes.", { code: "rate_limited" });
        const success = String(f.success || "Thank you, we got it.");
        // Bots get the same answer as people, and nothing is stored.
        if (looksAutomated(body.data)) return html && f.redirect ? Response.redirect(String(f.redirect), 303) : reply(201, success);
        const { data, errors } = validate(f.questions as FormField[], withoutGuards(body.data));
        if (Object.keys(errors).length) return reply(422, "Please check the form", { fields: errors });
        if (opts.verify && !(await opts.verify({ request, data: body.data, form: String(f.slug) }))) return reply(403, "The submission was refused", { code: "refused" });
        const sys = ctx.asSystem();
        const sub: Submission = { id: newId(), form: f.id, slug: String(f.slug), title: String(f.title), locale: f.locale, data, status: "new", at: new Date().toISOString(), ...(back && /^https?:\/\//.test(back) ? { page: back.slice(0, 500) } : {}) };
        await sys.kv.set(`s:${sub.id}`, sub);
        // Webhooks subscribed to form.submitted get the answers; the live feed shows them to admins only.
        await sys.emit("form.submitted", { form: sub.form, slug: sub.slug, title: sub.title, submission: sub.id, locale: sub.locale, data, at: sub.at });
        await prune(sys);
        if (html && f.redirect) return Response.redirect(String(f.redirect), 303);
        return reply(201, success);
      },
    },
    actions: {
      submissions: action({
        description: "Form submissions, newest first, with counts by status (new, read, done, spam). Personal data: handle with care.",
        scope: "forms:submissions",
        readOnly: true,
        input: z.strictObject({
          form: z.string().optional().describe("Form id or slug. Default: all forms"),
          status: z.enum(["new", "read", "done", "spam"]).optional(),
          limit: z.number().int().min(1).max(200).optional().describe("Default 50"),
          before: z.string().optional().describe("A submission id, for the next page"),
        }),
        async run({ input, ctx }) {
          const fid = input.form ? (await formId(ctx, input.form)).id : undefined;
          const mine = (await all(ctx)).filter((s) => !fid || s.form === fid);
          const counts = { new: 0, read: 0, done: 0, spam: 0 };
          for (const s of mine) counts[s.status]++;
          const list = mine.filter((s) => (!input.status || s.status === input.status) && (!input.before || s.id < input.before));
          const limit = input.limit ?? 50;
          return { total: mine.length, counts, submissions: list.slice(0, limit), ...(list.length > limit ? { next: list[limit - 1].id } : {}) };
        },
      }),
      submission: action({
        description: "One form submission.",
        scope: "forms:submissions",
        readOnly: true,
        input: z.strictObject({ id: z.string().min(1) }),
        async run({ input, ctx }) {
          const s = await ctx.kv.get<Submission>(`s:${input.id}`);
          if (!s) throw new AicmsError("not_found", `No submission ${input.id}`);
          return s;
        },
      }),
      mark: action({
        description: "Mark submissions new, read, done or spam.",
        scope: "forms:submissions",
        input: z.strictObject({ ids: z.array(z.string().min(1)).min(1).max(200), status: z.enum(["new", "read", "done", "spam"]) }),
        async run({ input, ctx }) {
          let updated = 0;
          for (const id of input.ids) {
            const s = await ctx.kv.get<Submission>(`s:${id}`);
            if (!s || s.status === input.status) continue;
            await ctx.kv.set(`s:${id}`, { ...s, status: input.status });
            updated++;
          }
          return { updated, status: input.status };
        },
      }),
      delete: action({
        description: "Delete submissions for good, e.g. when someone asks to have their data removed. There is no undo.",
        scope: "forms:delete",
        destructive: true,
        input: z.strictObject({ ids: z.array(z.string().min(1)).min(1).max(500) }),
        async run({ input, ctx }) {
          let deleted = 0;
          for (const id of input.ids) {
            if (!(await ctx.kv.get(`s:${id}`))) continue;
            await ctx.kv.delete(`s:${id}`);
            deleted++;
          }
          return { deleted };
        },
      }),
      export: action({
        description: "A form's submissions as CSV, oldest first: time, status, then one column per question.",
        scope: "forms:submissions",
        readOnly: true,
        input: z.strictObject({ form: z.string().min(1).describe("Form id or slug"), status: z.enum(["new", "read", "done", "spam"]).optional() }),
        async run({ input, ctx }) {
          const f = await formId(ctx, input.form);
          const rows = (await all(ctx)).filter((s) => s.form === f.id && (!input.status || s.status === input.status)).reverse();
          const names = [...new Set([...((f.questions as FormField[]) ?? []).map((x) => x.name), ...rows.flatMap((r) => Object.keys(r.data))])];
          const lines = [["at", "status", ...names].map(csvCell).join(","), ...rows.map((r) => [r.at, r.status, ...names.map((n) => r.data[n])].map(csvCell).join(","))];
          return { filename: `${f.slug}-${new Date().toISOString().slice(0, 10)}.csv`, rows: rows.length, csv: `${lines.join("\r\n")}\r\n` };
        },
      }),
    },
  });
}
