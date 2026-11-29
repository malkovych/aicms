import { test } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../src/gates/rest.ts";
import { viewEvent } from "../src/gates/events.ts";
import { OWNER } from "../src/kernel/policy.ts";
import { localEmbeddings, ollamaEmbeddings, openaiEmbeddings, resolveEmbedder, voyageEmbeddings, workersAiEmbeddings, type Embedder } from "../src/modules/embeddings.ts";
import { vectors, passages } from "../src/modules/vectors.ts";
import { checkFields, forms, validate } from "../src/modules/forms.ts";
import { reviewFlags, reviews } from "../src/modules/reviews.ts";
import { lint } from "../src/modules/lint.ts";
import { search } from "../src/modules/search.ts";
import { seo } from "../src/modules/seo.ts";
import { makeCms } from "./helpers.ts";

const owner = { actor: OWNER, gate: "studio" as const };
const noBinding = { kind: "document" as const, binding: () => { throw new Error("no binding"); } };

async function publish(k: Awaited<ReturnType<typeof makeCms>>, model: string, data: Record<string, unknown>) {
  const d: any = await k.call(`${model}.draft`, data, owner);
  const r: any = await k.call("cms.submit", {}, owner);
  assert.equal(r.status, "merged");
  return d.id as string;
}

const SUN = { title: "Choosing sunscreen for winter", body: "SPF matters even in cold months. Snow reflects UV light, so skiers burn faster than beachgoers." };
const MENU = { title: "Spring menu", body: "Asparagus, peas and wild garlic arrive in April. The garlic soup comes back too." };
const BOOTS = { title: "Caring for leather boots", body: "Clean salt stains after walking on snowy streets, then let them dry slowly." };

test("embeddings: local is deterministic; providers send the right requests and read keys late", async () => {
  const local = localEmbeddings();
  const [a, b] = await local.embed(["Sunscreen in winter", "Sunscreen in winter"], noBinding);
  assert.equal(a.length, 512);
  assert.deepEqual(a, b);
  assert.equal(resolveEmbedder().id, "local:hash-512");
  assert.equal(resolveEmbedder({ provider: "openai", model: "text-embedding-3-large", dimensions: 256 }).id, "openai:text-embedding-3-large:256");
  assert.throws(() => resolveEmbedder({ provider: "nope" as "local" }), /Unknown embeddings provider/);

  const calls: any[] = [];
  const fake = (reply: unknown) => (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), body: JSON.parse(String(init!.body)), auth: (init!.headers as Record<string, string>).authorization });
    return Response.json(reply);
  }) as typeof fetch;

  const openai = openaiEmbeddings({ apiKey: "sk-test", dimensions: 256, fetch: fake({ data: [{ index: 1, embedding: [0, 1] }, { index: 0, embedding: [1, 0] }] }) });
  assert.deepEqual(await openai.embed(["a", "b"], noBinding), [[1, 0], [0, 1]], "back in input order");
  assert.deepEqual(calls[0], { url: "https://api.openai.com/v1/embeddings", body: { model: "text-embedding-3-small", input: ["a", "b"], dimensions: 256 }, auth: "Bearer sk-test" });

  await voyageEmbeddings({ apiKey: "pa-test", fetch: fake({ data: [{ index: 0, embedding: [1] }] }) }).embed(["q"], { ...noBinding, kind: "query" });
  assert.equal(calls[1].body.input_type, "query");
  assert.equal(calls[1].url, "https://api.voyageai.com/v1/embeddings");

  assert.deepEqual(await ollamaEmbeddings({ fetch: fake({ embeddings: [[3, 4]] }) }).embed(["x"], noBinding), [[3, 4]]);
  assert.deepEqual(calls[2], { url: "http://localhost:11434/api/embed", body: { model: "bge-m3", input: ["x"] }, auth: undefined });

  const ai = { run: async (model: string, input: { text: string[] }) => ({ data: input.text.map(() => [model.length]) }) };
  assert.deepEqual(await workersAiEmbeddings().embed(["x", "y"], { kind: "document", binding: () => ai }), [[15], [15]]);

  // Keys are read when needed: from the environment, else a Worker secret; a missing key is a clear error.
  const saved = process.env.OPENAI_API_KEY;
  delete process.env.OPENAI_API_KEY;
  try {
    const keyless = openaiEmbeddings({ fetch: fake({ data: [{ index: 0, embedding: [1] }] }) });
    await assert.rejects(keyless.embed(["x"], noBinding), /No API key: set OPENAI_API_KEY/);
    await keyless.embed(["x"], { kind: "document", binding: (n) => (n === "OPENAI_API_KEY" ? "sk-secret" : undefined) });
    assert.equal(calls.at(-1).auth, "Bearer sk-secret");
  } finally {
    if (saved !== undefined) process.env.OPENAI_API_KEY = saved;
  }
  const failing = openaiEmbeddings({ apiKey: "sk-bad", fetch: (async () => Response.json({ error: { message: "Incorrect API key" } }, { status: 401 })) as typeof fetch });
  await assert.rejects(failing.embed(["x"], noBinding), /openai embeddings: HTTP 401 Incorrect API key/);

  const long = passages("Title", Array.from({ length: 40 }, (_, i) => `Paragraph ${i} ${"words ".repeat(40)}`).join("\n\n"));
  assert.ok(long.length > 1 && long.length <= 24 && long.every((p) => p.startsWith("Title") && p.length < 1100));
});

test("vectors: meaning search, hybrid cms.search, similar entries, duplicate warning", async () => {
  const k = await makeCms({ modules: [vectors()] });
  const sun = await publish(k, "post", SUN);
  await publish(k, "post", MENU);
  await publish(k, "post", BOOTS);
  const twin = await publish(k, "post", { title: "How to choose a sunscreen for winter", body: "SPF matters in cold months too. Snow reflects UV light, and skiers burn faster than beachgoers." });
  const writer = { actor: k.actor("writer"), gate: "mcp" as const };

  const status: any = await k.call("vectors.status", {}, writer);
  assert.equal(status.embedder, "local:hash-512");
  assert.equal(status.entries, 4);
  assert.equal(status.publicQueries, true, "the local embedder costs nothing, so visitors may use it");

  // "sunscreens" is not a substring of anything: words alone find nothing, meaning finds the posts.
  const plural: any = await k.call("cms.search", { query: "sunscreens" }, writer);
  assert.equal(plural.mode, "hybrid");
  assert.ok([sun, twin].includes(plural.hits[0].id));
  assert.equal(plural.hits[0].match, "meaning");
  const garlic: any = await k.call("cms.search", { query: "garlic" }, writer);
  assert.equal(garlic.hits[0].title, "Spring menu");
  assert.equal(garlic.hits[0].match, "both");
  const only: any = await k.call("vectors.search", { query: "leather boot care" }, writer);
  assert.equal(only.hits[0].title, "Caring for leather boots");

  const similar: any = await k.call("vectors.similar", { id: sun }, { actor: k.actor("public"), gate: "rest" });
  assert.equal(similar.similar[0].id, twin);
  assert.ok(similar.similar.every((h: any) => h.id !== sun));

  // An agent rewriting a published post: the reviewer is told.
  await k.call("post.draft", { title: "Choosing sunscreen for winter", body: SUN.body }, writer);
  const check: any = await k.call("cms.check", {}, writer);
  const dup = check.warnings.find((w: any) => w.check === "vectors/duplicates");
  assert.match(dup.message, /Very close to the published "Choosing sunscreen for winter"/);

  // Deleting an entry takes it out of the index.
  await k.call("post.delete", { id: twin }, owner);
  await k.call("cms.submit", {}, owner);
  assert.equal(((await k.call("vectors.status", {}, writer)) as any).entries, 3);
  await assert.rejects(k.call("vectors.similar", { id: twin }, writer), /No published entry/);
  await k.close();
});

test("vectors: remote models stay away from anonymous callers, failures don't break publishing, unchanged text isn't re-embedded", async () => {
  const base = localEmbeddings();
  let calls = 0;
  let texts = 0;
  let broken = false;
  const remote: Embedder = {
    id: "fake:remote",
    batch: 8,
    floor: 0.1,
    async embed(t, ctx) {
      if (broken) throw new Error("model down");
      calls++;
      texts += t.length;
      return base.embed(t, ctx);
    },
  };
  const k = await makeCms({ modules: [search(), vectors({ embed: remote })] });
  const sun = await publish(k, "post", SUN);
  await publish(k, "post", MENU);
  const writer = { actor: k.actor("writer"), gate: "mcp" as const };
  const visitor = { actor: k.actor("public"), gate: "rest" as const };

  const before = calls;
  const anon: any = await k.call("cms.search", { query: "garlic soup" }, visitor);
  assert.equal(anon.mode, undefined, "anonymous search stays on words");
  assert.equal(anon.hits[0].title, "Spring menu");
  assert.equal(calls, before, "no embedding call for a visitor");
  await assert.rejects(k.call("vectors.search", { query: "garlic" }, visitor), /needs an agent token/);
  assert.equal(((await k.call("vectors.similar", { id: sun }, visitor)) as any).id, sun, "similar never calls the model");
  const signed: any = await k.call("cms.search", { query: "garlic soup" }, writer);
  assert.equal(signed.mode, "hybrid");
  await k.call("cms.search", { query: "Garlic soup " }, writer);
  assert.equal(calls, before + 1, "query embeddings are cached");

  // Only changed passages are embedded again.
  texts = 0;
  await k.call("post.draft", { id: sun, title: SUN.title, publishedAt: "2026-12-01" }, owner);
  await k.call("cms.submit", {}, owner);
  assert.equal(texts, 0, "a date change leaves the text, and the vectors, alone");

  broken = true;
  const late = await publish(k, "post", BOOTS);
  const down: any = await k.call("vectors.status", {}, writer);
  assert.match(down.lastError, /model down/);
  assert.deepEqual(down.pending, [late]);
  const words: any = await k.call("cms.search", { query: "leather" }, writer);
  assert.equal(words.mode, undefined, "keyword search still answers");
  assert.equal(words.hits[0].id, late);
  broken = false;
  await publish(k, "tag", { name: "winter" });
  const up: any = await k.call("vectors.status", {}, writer);
  assert.deepEqual(up.pending, [], "retried on the next merge");
  assert.equal(up.entries, 4);
  await k.close();
});

test("forms: written as content, checked, then taking private submissions", async () => {
  const k = await makeCms({
    modules: [forms(), seo()],
    public: ["post:read", "tag:read", "form:read"],
    agents: {
      writer: { scopes: ["post:draft", "form:draft"], review: "human" },
      inbox: { scopes: ["forms:submissions"] },
    },
  });
  const app = createApp(k, { studio: false });
  const writer = { actor: k.actor("writer"), gate: "mcp" as const };
  const inbox = { actor: k.actor("inbox"), gate: "mcp" as const };
  const events: any[] = [];
  k.on("form.submitted", (_e, p) => void events.push(p));

  await k.call("form.draft", { title: "Contact us", questions: [{ name: "Email", label: "", type: "phone" }] }, writer);
  const bad: any = await k.call("cms.check", {}, writer);
  assert.equal(bad.ready, false);
  assert.ok(bad.issues.some((i: any) => i.check === "forms/questions" && /questions\[1\]\.name/.test(i.message)));
  await k.call("cms.discard", {}, writer);
  const questions = [
    { name: "name", label: "Your name", type: "text", required: true },
    { name: "email", label: "Email", type: "email", required: true },
    { name: "topic", label: "Topic", type: "select", options: ["Order", "Other"] },
    { name: "message", label: "Message", type: "textarea", required: true, max: 500 },
    { name: "consent", label: "I agree to be contacted", type: "checkbox", required: true },
  ];
  const draft: any = await k.call("form.draft", { title: "Contact us", questions, success: "Thanks, we reply within a day." }, writer);
  const sent: any = await k.call("cms.submit", {}, writer);
  assert.equal(sent.status, "submitted");
  await k.call("cms.merge", { id: sent.changeset }, owner);

  const def: any = await (await app.request("/forms/contact-us")).json();
  assert.equal(def.fields.length, 5);
  assert.equal(def.open, true);
  assert.equal(def.guard.honeypot, "_hp");
  const pre = await app.request("/forms/contact-us", { method: "OPTIONS", headers: { origin: "https://shop.test" } });
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get("access-control-allow-origin"), "*");

  const send = (body: unknown, ip: string) => app.request("/forms/contact-us", { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": ip, origin: "https://shop.test" }, body: JSON.stringify(body) });
  const good = { name: "Olena", email: "olena@mail.test", topic: "Order", message: "=HYPERLINK(\"http://evil.test\")", consent: true, admin: true };
  const ok = await send(good, "10.0.0.1");
  assert.equal(ok.status, 201);
  assert.equal(ok.headers.get("access-control-allow-origin"), "*");
  assert.deepEqual(await ok.json(), { ok: true, message: "Thanks, we reply within a day." });
  const invalid: any = await (await send({ name: "", email: "nope", topic: "Spam", consent: false }, "10.0.0.2")).json();
  assert.deepEqual(Object.keys(invalid.error.fields).sort(), ["consent", "email", "message", "name", "topic"]);
  assert.equal((await send({ ...good, _hp: "http://spam.test" }, "10.0.0.3")).status, 201, "bots get the same answer");
  assert.equal((await send({ ...good, _t: Date.now() }, "10.0.0.4")).status, 201);
  for (let i = 0; i < 5; i++) await send({ ...good, _hp: "x" }, "10.0.0.9");
  assert.equal((await send(good, "10.0.0.9")).status, 429);

  // A plain HTML form without JavaScript: a thank-you page, or a redirect when the form has one.
  const html = await app.request("/forms/contact-us", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", "x-forwarded-for": "10.0.0.5", referer: "https://shop.test/contact" }, body: new URLSearchParams({ name: "Taras", email: "taras@mail.test", message: "Hello", consent: "on" }) });
  assert.equal(html.status, 201);
  const page = await html.text();
  assert.match(page, /Thanks, we reply within a day\./);
  assert.match(page, /href="https:\/\/shop\.test\/contact"/);
  const embed = await (await app.request("/forms/contact-us/embed")).text();
  assert.match(embed, /<form method="post" action="http:\/\/localhost\/forms\/contact-us">/);
  assert.match(embed, /name="_t" value="\d+"/);

  assert.equal(events.length, 2);
  assert.equal(events[0].data.email, "olena@mail.test");
  assert.equal(events[0].data.admin, undefined, "unknown fields are dropped");
  assert.equal(viewEvent(k, k.actor("writer"), { id: 1, event: "form.submitted", payload: events[0], at: "" }), null, "the live feed shows answers to admins only");

  await assert.rejects(k.call("forms.submissions", {}, writer), /may not call/);
  const subs: any = await k.call("forms.submissions", { form: "contact-us" }, inbox);
  assert.equal(subs.total, 2);
  assert.deepEqual(subs.counts, { new: 2, read: 0, done: 0, spam: 0 });
  assert.equal(subs.submissions[0].data.name, "Taras", "newest first");
  assert.equal(subs.submissions[0].page, "https://shop.test/contact");
  await k.call("forms.mark", { ids: [subs.submissions[1].id], status: "done" }, inbox);
  const csv: any = await k.call("forms.export", { form: draft.id }, inbox);
  const lines = csv.csv.trim().split("\r\n");
  assert.equal(lines[0], "at,status,name,email,topic,message,consent");
  assert.match(lines[1], /,done,Olena,olena@mail\.test,Order,"'=HYPERLINK\(""http:\/\/evil\.test""\)",true$/, "formulas are defused");
  await assert.rejects(k.call("forms.delete", { ids: [subs.submissions[0].id] }, inbox), /may not call/);
  assert.deepEqual(await k.call("forms.delete", { ids: [subs.submissions[0].id] }, owner), { deleted: 1 });
  assert.equal(((await k.call("forms.submissions", {}, inbox)) as any).total, 1);

  // Forms aren't pages: no sitemap entry. Closing a form stops submissions.
  assert.doesNotMatch(await (await app.request("/sitemap.xml")).text(), /\/form\//);
  await publish(k, "form", { id: draft.id, open: false, redirect: "https://shop.test/thanks" });
  assert.equal((await send(good, "10.0.0.6")).status, 410);
  assert.equal((await app.request("/forms/contact-us/embed")).status, 410);
  await publish(k, "form", { id: draft.id, open: true });
  const redirected = await app.request("/forms/contact-us", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", "x-forwarded-for": "10.0.0.7" }, body: new URLSearchParams({ name: "Ira", email: "ira@mail.test", message: "Hi", consent: "on" }) });
  assert.equal(redirected.status, 303);
  assert.equal(redirected.headers.get("location"), "https://shop.test/thanks");
  assert.equal((await app.request("/forms/nope")).status, 404);
  await k.close();
});

test("forms: field rules, validation, sensitive questions, retention", async () => {
  assert.match(checkFields([{ name: "pw", label: "Password", type: "text" }])[0].message, /sensitive/);
  assert.match(checkFields([{ name: "a", label: "A", type: "select" }])[0].message, /needs options/);
  assert.match(checkFields([{ name: "a", label: "A", type: "text" }, { name: "a", label: "B", type: "text" }])[0].message, /used twice/);
  assert.equal(checkFields([]).length, 1);
  const v = validate(
    [
      { name: "n", label: "N", type: "number", min: 1, max: 10 },
      { name: "d", label: "D", type: "date" },
      { name: "u", label: "U", type: "url" },
      { name: "t", label: "T", type: "tel" },
    ],
    { n: "3,5", d: "2026-12-01", u: "javascript:alert(1)", t: "+380 (67) 123-45-67" },
  );
  assert.deepEqual(v.data, { n: 3.5, d: "2026-12-01", t: "+380 (67) 123-45-67" });
  assert.deepEqual(Object.keys(v.errors), ["u"]);

  // keepDays: old submissions are deleted for good when the module starts.
  const k = await makeCms();
  const old = `sub_${(Date.now() - 40 * 86_400_000).toString(36).padStart(9, "0")}aaaaaaaaaa`;
  const fresh = `sub_${Date.now().toString(36).padStart(9, "0")}bbbbbbbbbb`;
  for (const id of [old, fresh]) await k.store.kvSet("forms", `s:${id}`, { id, form: "frm_x", slug: "x", title: "X", locale: "en", data: {}, status: "new", at: new Date().toISOString() });
  await k.installModule(forms({ keepDays: 30 }));
  const left: any = await k.call("forms.submissions", {}, owner);
  assert.deepEqual(left.submissions.map((s: any) => s.id), [fresh]);
  await k.close();
});

test("reviews: visitors post, moderation goes through the Inbox, emails stay private", async () => {
  const k = await makeCms({
    modules: [reviews({ collectEmail: true }), lint()],
    agents: { mod: { scopes: ["review:update.status", "review:update.reply"], review: "human" } },
  });
  const app = createApp(k, { studio: false });
  const mod = { actor: k.actor("mod"), gate: "mcp" as const };
  const guide = await publish(k, "post", SUN);
  const post = (target: string, body: unknown, ip: string) => app.request(`/reviews/${target}`, { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": ip }, body: JSON.stringify(body) });

  const first = await post(guide, { rating: 5, body: "Clear and short. Saved my ski trip.", author: "Olena", email: "olena@mail.test" }, "10.1.0.1");
  assert.equal(first.status, 201);
  assert.match(((await first.json()) as any).message, /once it's checked/);
  // Lint doesn't block what visitors write ("example.com" would be a placeholder in the site's own text).
  assert.equal((await post(guide, { rating: 4, body: "Good, more at www.example.com" }, "10.1.0.2")).status, 201);
  assert.equal((await post(guide, { rating: 9 }, "10.1.0.3")).status, 422);
  assert.equal((await post("pos_nope", { rating: 5 }, "10.1.0.3")).status, 404);

  const empty: any = await (await app.request(`/reviews/${guide}`)).json();
  assert.equal(empty.count, 0, "nothing shows before it is approved");
  assert.equal(empty.jsonLd, null);

  const queue: any = await k.call("reviews.queue", {}, mod);
  assert.equal(queue.total, 2);
  assert.deepEqual(queue.reviews[0].flags, ["links"]);
  const honest = queue.reviews[1];
  assert.equal(honest.about, SUN.title);
  assert.equal(JSON.stringify(queue).includes("olena@"), false, "agents never see emails");

  await k.call("review.draft", { id: honest.id, status: "approved", reply: "Thank you, Olena!" }, mod);
  const sent: any = await k.call("cms.submit", { note: "Approve" }, mod);
  assert.equal(sent.status, "submitted", "an agent's decision waits for a person");
  await k.call("cms.merge", { id: sent.changeset }, owner);
  const shown: any = await (await app.request(`/reviews/${guide}`)).json();
  assert.equal(shown.count, 1);
  assert.equal(shown.average, 5);
  assert.equal(shown.distribution[5], 1);
  assert.equal(shown.reviews[0].reply, "Thank you, Olena!");
  assert.equal(shown.jsonLd.aggregateRating.ratingValue, 5);
  assert.equal(JSON.stringify(shown).includes("olena@"), false);
  assert.deepEqual(((await k.call("reviews.list", { target: guide }, { actor: k.actor("public"), gate: "rest" })) as any).count, 1);

  assert.deepEqual(await k.call("reviews.contact", { id: honest.id }, owner), { id: honest.id, email: "olena@mail.test" });
  await assert.rejects(k.call("reviews.contact", { id: honest.id }, mod), /Only the site owner/);

  // Hiding an honest negative review is flagged for the person who approves it.
  await post(guide, { rating: 1, body: "Too long and confusing for beginners." }, "10.1.0.4");
  const harsh = ((await k.call("reviews.queue", {}, mod)) as any).reviews.find((r: any) => r.rating === 1);
  await k.call("review.draft", { id: harsh.id, status: "rejected" }, mod);
  const check: any = await k.call("cms.check", {}, mod);
  assert.match(check.warnings.find((w: any) => w.check === "reviews/fair").message, /shouldn't be hidden for being negative/);
  await k.call("cms.discard", {}, mod);

  // The same text again is flagged; too many from one address are refused.
  await post(guide, { rating: 1, body: "Too long and confusing for beginners." }, "10.1.0.5");
  const repeat = ((await k.call("reviews.queue", {}, mod)) as any).reviews[0];
  assert.deepEqual(repeat.flags, ["repeat"]);
  for (let i = 0; i < 3; i++) await post(guide, { rating: 3, _hp: "bot" }, "10.1.0.6");
  assert.equal((await post(guide, { rating: 3 }, "10.1.0.6")).status, 429);

  // Deleting a review deletes the email with it.
  await k.call("review.delete", { id: honest.id }, owner);
  await k.call("cms.submit", {}, owner);
  assert.equal(await k.store.kvGet("reviews", `email:${honest.id}`), undefined);
  await k.close();
});

test("reviews: auto-approve clean reviews, signals, reviewable models", async () => {
  assert.deepEqual(reviewFlags("CALL ME AT +380 67 123 45 67 NOW, BEST DEAL EVER!!!"), ["contact", "shouting"]);
  assert.deepEqual(reviewFlags("Visit https://spam.test"), ["links"]);
  assert.deepEqual(reviewFlags("Lovely, would buy again."), []);

  const k = await makeCms({ modules: [reviews({ autoApprove: true, models: ["post"] })] });
  const app = createApp(k, { studio: false });
  const p = await publish(k, "post", MENU);
  const t = await publish(k, "tag", { name: "spring" });
  const post = (target: string, body: unknown, ip: string) => app.request(`/reviews/${target}`, { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": ip }, body: JSON.stringify(body) });
  assert.equal((await post(p, { rating: 4, body: "The garlic soup is great." }, "1.1.1.1")).status, 201);
  assert.equal((await post(p, { rating: 5, body: "Order at www.cheap.test" }, "1.1.1.2")).status, 201);
  assert.equal((await post(t, { rating: 5 }, "1.1.1.3")).status, 404, "only listed models take reviews");
  const s: any = await (await app.request(`/reviews/${p}`)).json();
  assert.equal(s.count, 1, "the clean review is live, the flagged one waits");
  assert.equal(((await k.call("reviews.queue", {}, owner)) as any).total, 1);
  await k.close();
});
