# AICMS

**CMS для AI-агентів.** Опиши модель один раз і отримаєш REST, MCP-інструменти, адмінку й типи. Агенти пропонують, люди вирішують.

[Сайт](https://malkovych.github.io/aicms/uk/) · [Архітектура](ARCHITECTURE.uk.md) · [English](README.md)

> Статус: фаза 4 працює, почалася фаза 5. Нове: пошук за змістом, форми й відгуки. Фаза 4 дала брифи для агентів, перевірки контенту до того, як зміну побачить людина, публікацію за розкладом і палітру ⌘K у Studio. Під цим: ядро, Studio, модулі й адаптери з фаз 0–2, а з фази 3 — Postgres і Cloudflare Workers, присутність наживо, реєстр модулів, A2A і commerce.

## Навіщо

WordPress створювали для людей, які клацають адмінку. Агентам потрібні явні схеми, типізовані інструменти, межі прав і безпечний спосіб пропонувати зміни. AICMS побудована навколо цього:

- **Одна схема, усі інтерфейси.** Модель у `models/post.ts` стає REST-ендпоінтами, MCP-інструментами, валідацією, OpenAPI, `llms.txt`, формами в Studio і типами TypeScript.
- **Агент не пише в прод напряму.** Його зміни йдуть у changeset, проходять перевірки й чекають рев'ю. Кожна дія потрапляє в журнал, будь-яку зміну можна відкотити.
- **Права до поля.** Агент зі scope `post:update.seo` бачить у схемі інструмента лише поле `seo`.
- **Markdown на вході, блоки в базі.** Агент пише Markdown, AICMS зберігає структуровані блоки.
- **Модулі як Lego.** Модуль — одна папка з одним маніфестом, який каже, що модуль дає і що йому потрібно.

## Цілий сайт у двох файлах

```ts
// models/post.ts
import { defineModel, field } from "aicms"

export default defineModel({
  name: "post",
  fields: {
    title: field.text({ required: true }),
    slug:  field.slug({ from: "title" }),
    body:  field.blocks(["paragraph", "heading", "image", "quote", "cta"]),
  },
  agent: { guide: "Короткі речення, дружній експертний тон", can: ["create", "update"] },
})
```

```ts
// aicms.config.ts
import { defineConfig, sqlite } from "aicms"

export default defineConfig({
  db: sqlite(".aicms/data.db"),
  public: ["post:read"],
  agents: { writer: { scopes: ["post:draft"], review: "human" } },
})
```

## Швидкий старт

Потрібен Node.js 22.13 або новіший (AICMS використовує вбудований `node:sqlite`).

```bash
npm create aicms@latest my-site
cd my-site
npm run dev        # Studio, REST, MCP і події на :4321
```

`create-aicms` встановлює `aicms` і створює `aicms.config.ts`, дві моделі для прикладу, `.mcp.json` та `AGENTS.md`. `dev` показує одноразове посилання для входу в Studio. Відкрий його, і Studio триматиме вхід 30 днів. `npx aicms login` дає нове посилання будь-коли.

Агенти для коду, що читають `.mcp.json` (Claude Code, Cursor), отримують інструменти сайту як агент `writer`, щойно відкриєш папку: через stdio, без токена. Будь-який інший агент запускає той самий сервер командою `npx aicms mcp --agent writer`. Щоб підключитися через HTTP, видай токен:

```bash
npx aicms agent create writer      # покаже токен один раз
claude mcp add --transport http aicms http://localhost:4321/mcp --header "Authorization: Bearer <token>"
```

Усе, що агент надішле, з'явиться у «Вхідних» Studio з diff «було / стало». Рев'ю можна робити й у терміналі:

```bash
npx aicms changes
npx aicms merge <changeset-id>
npx aicms reject <changeset-id> --comment "Коротший заголовок, будь ласка"
npx aicms revert <changeset-id>        # скасувати вже опубліковане
```

Або з вихідного коду: `git clone https://github.com/malkovych/aicms && cd aicms && npm install && npm run build`, а потім `node ../../dist/cli.js dev` у `examples/blog`.

## Брифи, перевірки й розклад

Люди дають агентам завдання **брифами**: «Напиши пост про весняне меню, опублікуй у п'ятницю о 9:00». Агент бачить свої брифи через `cms_briefs`, питає людину, коли застряг (`cms_brief_update` із питанням), і відповідає змінами: `cms_submit({ brief })`. Злиття закриває бриф, а відмова повертається нотаткою.

Кожна зміна проходить **перевірки**, перш ніж її побачить людина: схема, конфлікти й перевірки, які приносять модулі. `lint` зупиняє чернетку, де досі написано «[insert price]», і позначає «delve»; `seo` нагадує про відсутній опис. Помилки повертаються агенту, попередження йдуть рев'юеру, і попередження віддає людині навіть зміну агента з `auto`. `cms_check` запускає їх до сабміту.

Схвали зараз або **заплануй**: «Запланувати на Пт 09:00» у «Вхідних», якщо агент попросив час, або `cms_merge({ id, at })`. `aicms dev` публікує вчасно; на Cloudflare це робить cron trigger.

```ts
agents: {
  writer:  { scopes: ["post:draft", "tag:draft"], review: "human" },
  tidy:    { scopes: ["tag:draft"], review: { auto: ["tag:update.name"] } },   // перейменування публікуються самі, решта ні
  planner: { scopes: ["post:read", "briefs:write"] },                          // пише брифи для інших
},
```

```bash
aicms brief "Напиши про весняне меню" --agent writer --at 2026-12-04T09:00
aicms briefs
aicms merge <changeset-id> --at 2026-12-04T09:00
```

## Модулі

```bash
aicms add lint         # перевірки контенту: заглушки блокують, слова-паразити й відсутній alt попереджають
aicms add seo          # оцінка записів, sitemap.xml і robots.txt
aicms add search       # пошук будь-якою мовою з ранжуванням
aicms add vectors      # пошук за змістом, схожі записи, попередження про дублікати
aicms add media        # медіатека із завантаженням, розмірами зображень і alt-текстом
aicms add i18n         # переклади між мовами
aicms add git-sync     # контент як Markdown-файли; правки повертаються на рев'ю
aicms add forms        # форми як контент; приватні заявки
aicms add reviews      # оцінки й відгуки до будь-якого запису, модерація у «Вхідних»
aicms add commerce     # товари, замовлення, checkout (підтягне manual-payments; або додай stripe)
aicms search analytics # пошук модулів у реєстрі
aicms modules          # що встановлено і що кожному модулю дозволено
```

Модуль — один файл: що він дає й потребує, його моделі, Actions, хуки й маршрути. `aicms module new loyalty` створює заготовку. Перед встановленням видно права модуля; агент може запропонувати модуль (`cms_propose_module`), а встановлює людина з «Вхідних».

## Пошук за змістом

```ts
modules: [search(), vectors({ embed: "openai" })]   // бере OPENAI_API_KEY
```

`vectors()` без параметрів працює всередині процесу: безкоштовно й офлайн, але знаходить лише слова й частини слів. Для пошуку за змістом назви модель: `"openai"`, `"voyage"`, `"ollama"` (безкоштовно, на твоєму комп'ютері: `ollama pull bge-m3`), `"workers-ai"` на Cloudflare або `{ provider, model, dimensions }`. Коли встановлені обидва модулі, `cms_search` поєднує два рейтинги й для кожного результату каже, що збіглося: слова, зміст чи обидва. `vectors_similar` дає схожі записи для внутрішніх посилань, а новий запис, що повторює опублікований, приходить рев'юеру з попередженням. Відвідувачі без токена не запускають платних запитів до моделі, хіба що ти поставиш `publicQueries: true`.

## Форми й відгуки

Форми — це контент. Агент готує «форму зворотного зв'язку з ім'ям, поштою й повідомленням», питання проходять перевірку (типи, повтори, чутливі дані на кшталт паролів), а коли людина форму опублікує, вона приймає заявки:

```html
<iframe src="https://cms.example.com/forms/contact-us/embed" title="Напишіть нам"></iframe>
<!-- або сам відмалюй GET /forms/contact-us і надішли відповіді POST-ом -->
```

Заявки приватні: агентам для читання потрібен `forms:submissions`, `form.submitted` приходить у твої вебхуки, а Studio показує заявки біля форми з експортом у CSV. Видалена заявка зникає назавжди; `forms({ keepDays: 90 })` робить це автоматично.

Відгуки працюють для будь-якого публічного запису: `POST /reviews/<id запису>` з оцінкою й текстом, `GET /reviews/<id запису>` дає середню оцінку, розподіл 1–5, схвалені відгуки й розмітку schema.org. Нові відгуки чекають рішення. Агент із `review:update.status` модерує їх через «Вхідні», як будь-яку іншу зміну, а людину попередять, перш ніж сховати чесний негативний відгук.

Обидва модулі приймають JSON або звичайний POST HTML-форми й відсіюють ботів пасткою, перевіркою часу й лімітом; через `verify` підключається Turnstile чи hCaptcha.

## Де працює

```ts
db: sqlite(".aicms/data.db")             // за замовчуванням, вбудований у Node
db: postgres({ url: process.env.DATABASE_URL })   // npm install pg
db: d1("DB")                             // Cloudflare Workers, див. examples/edge
```

На Cloudflare усе роздає один Worker: `export default createWorker(config)` з `aicms/edge`, медіа в R2, Studio з Workers Assets. Див. [examples/edge](examples/edge).

## Studio

Studio — адмінка для людей за адресою `/studio/`:

- **Вхідні:** changesets від агентів із diff до слова й попередженнями перевірок. Схвалити, запланувати, попросити правки (коментар іде агенту) або закрити. Опублікований changeset скасовується одним кліком.
- **Брифи:** завдання для агентів, їхній стан і відповіді на питання агентів.
- **Контент:** форми, згенеровані з моделей, Markdown-редактор із переглядом, історія кожного запису й відновлення версії одним кліком.
- **Агенти:** scopes, режим рев'ю, використання бюджету, незавершена робота; видача й відкликання токенів.
- **Медіа** і **Модулі:** медіатека, маніфести модулів і встановлення одним кліком; панелі SEO й перекладів біля кожного запису.
- **Журнал:** кожна дія людей і агентів наживо.
- **Присутність:** хто ще працює із записом, люди й агенти, і попередження, коли чиясь чернетка створить конфлікт.
- **⌘K:** перейти на будь-яку сторінку чи запис, створити запис або бриф.
- **Біля кожного запису**, коли встановлені модулі: схожі записи, відгуки з рішеннями в один клік і заявки форми.

Англійська й українська, світла й темна теми, працює на телефоні.

## Клієнти й фреймворки

```ts
// будь-який JavaScript-рантайм
import { createClient } from "@aicms/client"
import type { Schema } from "./aicms-types"            // npx aicms types --out aicms-types.ts

const cms = createClient<Schema>({ url: "http://localhost:4321", token })
const post = await cms.post.get({ slug: "welcome-to-aicms" })   // з типами
for await (const e of cms.events()) console.log(e.event)       // наживо
```

```python
# Python, лише стандартна бібліотека
from aicms import Client
cms = Client("http://localhost:4321", token="aicms_...")
cms.post.draft(title="Привіт із Python", body="Markdown **працює**")
cms.submit(note="Перший пост")
```

| Пакет | Що це |
|---|---|
| [`@aicms/client`](packages/client) | Типізований клієнт, події наживо й безпечний `blocksToHtml`, без залежностей |
| [`@aicms/next`](packages/next) | Читання з кешем і тегами на модель, ревалідація з вебхуків, `<Blocks />` |
| [`@aicms/nuxt`](packages/nuxt) | Nuxt-модуль: `useAicms`, `useAicmsData`, вебхук, що чистить кеш сторінок Nitro |
| [`@aicms/sveltekit`](packages/sveltekit) | Load-хелпери з `depends`, заголовки кешу, оновлення наживо після публікації |
| [`@aicms/astro`](packages/astro) | Content Layer loader з готовим HTML блоків |
| [`aicms` (Python)](sdk/python) | Клієнт для Python лише на стандартній бібліотеці |

## Що в репозиторії

| Частина | Де |
|---|---|
| Поля, моделі, Markdown ↔ блоки, slugs | `src/schema/` |
| Action Bus, політики, changesets, перевірки, розклад, брифи, відкат, SDK модулів, стрічка подій | `src/kernel/` |
| Офіційні модулі: seo, search, vectors, media, i18n, git-sync, lint, forms, reviews, commerce, оплата | `src/modules/` |
| Сховища: SQLite (node:sqlite або D1) і Postgres | `src/store/` |
| REST, OpenAPI, GraphQL, A2A, discovery, MCP, SSE, маршрути модулів, Studio | `src/gates/` |
| Вхід для Cloudflare Workers, реєстр модулів | `src/edge.ts`, `src/registry.ts` |
| CLI, `aicms types`, правки конфігу для `aicms add` | `src/cli.ts`, `src/typegen.ts`, `src/config-edit.ts` |
| Studio (React + Framer Motion, готова збірка лежить у `dist/studio`) | `studio/` |
| TypeScript-клієнт і адаптери фреймворків | `packages/` |
| Клієнт для Python | `sdk/python/` |
| `create-aicms`, скрипти релізу й смоук-тест пакетів | `packages/create-aicms/`, `scripts/` |

## Розробка

```bash
npm test             # ядро, входи, SDK і адаптери (node:test, без збірки)
npm run test:pg      # той самий набір на Postgres (PGlite у процесі)
npm run test:python  # клієнт для Python
npm run typecheck
npm run build        # dist/ для CLI, пакетів і Studio
npm run test:package # зібрати пакети, створити сайт з архівів і прогнати його
npm run studio       # dev-сервер Studio на :5173, проксі до запущеного `aicms dev`
```

Релізи: `node scripts/version.mjs 0.6.0` ставить версію всюди; пуш тегу `v0.6.0` публікує пакети в npm і PyPI з GitHub Actions через trusted publishing, без токенів. Actions → Release → Run workflow з «check trust» перевіряє, що кожен npm-пакет довіряє workflow, нічого не публікуючи.

## Ліцензія

[MIT](LICENSE). AICMS безкоштовна для будь-якого використання, зокрема комерційного: будуй на ній сайти, продукти й сервіси без дозволів і оплати. Якщо проєкту колись знадобиться фінансування, воно буде через донати, а не через платну версію.
