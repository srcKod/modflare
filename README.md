# Modflare — AI News Digest & Moderation Bot (Cloudflare Worker)

What does it cost to run an AI news channel and a moderated group chat?
**Nothing — $0/month.** Modflare publishes a polished daily digest to your
channel and watches your group for spam, all inside Cloudflare's free tier.
A normal day (dozens of moderated messages, several digests) burns a low
single-digit percent of the free allowance; even a busy day — hundreds of
messages plus four digests — stays comfortably free. There is no bill to be
surprised by: over-limit calls simply pause until the daily pool resets.
The [numbers are measured and broken down below](#cost-efficiency).

**Key features**

- 📰 **Scheduled news digest** — intraday slots (`headlines` / `trending` /
  `papers` / D1-sourced `deep`), zero-key engines (Google News incl. zh-CN,
  Hacker News, publisher RSS, arXiv, Hugging Face, Semantic Scholar),
  domain presets + rotation, draft-review console, reaction analytics.
- 🚀 **Runs on Cloudflare Workers** — no server to manage, free tier available.
- 🧠 **Any OpenAI-compatible LLM** — swap providers via environment variables
  only (OpenAI, OpenRouter, Groq, Cloudflare Workers AI, …​). No code changes.
- ⏰ **Time-gated moderation** — only active during your chosen window (e.g.
  22:00–06:00), saving LLM tokens all day.
- 🎯 **Token-safer filtering** — process only messages that have media and/or
  links, not every plain-text message.
- 🛡️ **Video policy** — Telegram-hosted videos from non-admins are deleted
  immediately during active hours, with no wasted LLM inference.
- 😂 **Optional funny reply** (single LLM call) — a kind, harmless joke to the
  poster when something is removed.
- 🔒 **Fail-open moderation** — on any LLM/network error the bot leaves
  messages untouched.

---

## Table of contents

- [How it works](#how-it-works)
- [News digest](#news-digest)
- [Cost efficiency](#cost-efficiency)
- [Requirements](#requirements)
- [Quick start](#quick-start)
- [Configuration](#configuration)
  - [Behaviors explained](#behaviors-explained)
- [Deployment](#deployment)
- [Local development](#local-development)
- [Project structure](#project-structure)
- [Limitations](#limitations)
- [Troubleshooting](#troubleshooting)
- [Contributing](#contributing)
- [License](#license)

---

## How it works

```
Telegram ──webhook──▶ Worker ──▶ [active period?] ──no──▶ 200 OK (do nothing)
                                  │ yes
                                  ▼
                          [group/supergroup?]  ──no──▶ skip
                                  │ yes
                                  ▼
                          [is sender an admin?]  ──yes──▶ skip (exempt)
                                  │ no
                                  ▼
                          [contains policy video?]  ──yes──▶ deleteMessage
                                  │ no                                (no LLM)
                                  ▼
                          [PROCESS_MODE filter?] ──no──▶ skip (no LLM)
                                  │ yes
                                  ▼
                          [analyze text + images with LLM]
                                  │
                         flag? true ──▶ deleteMessage (+ optional funny reply)
                                  │
                               false ──▶ leave it
```

The bot replies `200 OK` to Telegram immediately and does all the work
(video/deletion/LLM) inside `waitUntil`, so it never blocks or retries the
webhook.

---

## News digest

A scheduled tech-news / research-papers digest: the worker gathers from free
sources, has one LLM call select + summarize + translate + format, and posts
a polished Telegram-HTML article to your channel. Runs on the Workers free
plan (zero-key engines, one LLM call per slot).

```
hourly cron ──▶ gate (schedule + idempotency) ──▶ gather (engines by slot)
                                                        │
                                                        ▼
                                              1 × LLM call (JSON contract)
                                                        │
                                                        ▼
                                     sanitize → draft ──▶ publish / discard
```

### Schedule and slots

`NEWS_SCHEDULE` is a CSV of `hour:tag` slots in `TIMEZONE` (single source of
timing; unset = the digest does not run). Each slot pins its own engines and
token budget, and tags its slot key so same-day slots never collide:

| Tag | Gathers from | Notes |
|---|---|---|
| `headlines` | Google News RSS (EN + ZH locales), Hacker News, publisher RSS, Tavily/Exa/Jina Search when keyed | keyword-targeted on the domain topics |
| `trending` | Hacker News match-all (points velocity) | topic-agnostic by design |
| `papers` | arXiv, Hugging Face Papers, Semantic Scholar (recent years) | abstracts + authors + venue |
| `deep` | **No fetching** — analytical deep-dive over today's already-published items | schedule *after* headlines |

Example: `NEWS_SCHEDULE = "9:headlines,12:trending,14:papers,21:deep"`.
Weekly roundups and monthly deep-dives (`NEWS_ENABLE_WEEKLY`,
`NEWS_ENABLE_MONTHLY`) fire at the earliest scheduled hour. Missed slots are
deliberately not caught up — a day-old digest isn't news.

### Content domains

`NEWS_DOMAIN` switches topics + engines + sources atomically: `tech`
(default, western + Chinese coverage), `finance`, `science`, `health`, or
`custom` (free-form — **requires** `NEWS_TOPICS`, e.g.
`"quantum computing, photonics job market"`). Rotation strategies
(`round-robin` / `random`) cycle one preset per slot; each post records its
effective domain. `NEWS_MODE` selects `news` / `papers` / `both`.

#### News engines

The `headlines` slot runs `gnews` + `hn` + `rss` + `brave`, plus `tavily` /
`exa` / `jsearch` when their keys are set (key-gated engines no-op without a
key and show up in the audit's *not configured* list instead of failing).
`trending` is `hn`-only by design, `papers` is `arxiv` + `hf` + `s2`, and
`deep` gathers nothing.

- **`rss`** fetches every configured feed concurrently and round-robins their
  items, so one prolific outlet cannot fill the candidate pool. Feeds carry an
  honest bot `User-Agent` — several publishers (TechCrunch) 403 the default
  Cloudflare egress UA. Presets ship 2–5 feeds per domain; `NEWS_RSS_FEEDS`
  **replaces** that list rather than extending it, so list every feed you want.
- **`brave`** (`BRAVE_SEARCH_API_KEY`) queries the Brave **News** index, not
  Web Search — Web Search ranks evergreen pages (Wikipedia, vendor hubs)
  because its freshness filter follows page-update time. Free tier is a
  $5/month grant at $5 per 1,000 requests.
- **`webzio`** (`WEBZIO_API_KEY`) is **opt-in**: it is not in the default
  headlines set because it bills ~$0.06/request (12× Brave) and overlaps
  Brave's results. Enable it with `NEWS_ENGINE="webzio"` — see below. Its
  self-served plan keys are only accepted on `/api/nbd_search`
  (`/filterWebContent` returns 403).

`NEWS_ENGINE` is **additive** for the headlines slot: it appends engines to the
slot's default set (deduped) instead of replacing it, which is the only way an
opt-in engine like `webzio` can join a scheduled run. Other slots keep their
own engine sets — extras never leak into `trending`.

#### How rotation maps slots to domains — worked example

The pick is made per scheduled slot. The slot key is `<date>T<hour>:<tag>`
(e.g. `2026-09-20T09:headlines`); only daily slots participate — the `deep`
slot is exempt (it analyzes the day's already-published items and carries no
domain label).

**`random`** hashes the slot key and picks `presets[hash % 4]` over the wheel
`tech → finance → science → health`:

| date | 09:headlines | 12:trending | 14:papers | 21:deep |
|---|---|---|---|---|
| 2026-09-20 | finance | finance | health | — |
| 2026-09-21 | science | science | science | — |
| 2026-09-22 | finance | health | finance | — |
| 2026-09-23 | tech | tech | tech | — |

- Deterministic: a same-day retry or manual regenerate rebuilds the same
  domain.
- Stateless: drafts, failed runs, and dev seeds never affect the pick.
- Same-day clustering is normal — it is random per slot, not a no-repeat
  shuffle; every domain appears over the week.

**`round-robin`** walks the same wheel with a cursor equal to the count of
daily draft/published posts (deep, failed, and discarded rows don't count):

| slot | cursor | pick |
|---|---|---|
| day 1 · 09:headlines | 0 | tech |
| day 1 · 12:trending | 1 | finance |
| day 1 · 14:papers | 2 | science |
| day 2 · 09:headlines | 3 | health |

- Every landed daily post advances the cursor by one (dev-seed drafts count
  too), so each day visits distinct domains when all slots land.
- A failed slot's retry re-picks the same domain, as long as no other daily
  post landed in between.

### Draft review, analytics, settings

- **Drafts first (recommended):** with `NEWS_AUTO_PUBLISH=false`, runs land
  in the panel's Digest tab for review — Telegram-HTML editor with live
  preview, save / restore-original / publish / discard, plus retry for
  failed sends. Flip to `"true"` once prompt quality is trusted.
- **Interaction analytics** (`ENABLE_POST_ANALYTICS=true` + webhook
  re-registration with reactions): per-post reaction totals, sentiment,
  velocity, and trend in the Published table, with domain/type/tag/date
  filters. Requires the bot to be a channel admin.
- **Runtime settings:** schedule, domain, topics, language, auto-publish,
  caps and more are flippable live from the panel's Settings tab (D1-backed
  overrides — no redeploy). The full reference lives in
  `wrangler.toml.example`.
- **Sponsor footer** (`NEWS_SPONSOR_TEXT`): appended post-sanitize, never
  LLM-generated.

### Telegram setup

Add the bot to the target channel as an admin with **Post Messages** (plus
reaction access for analytics) and set `NEWS_TARGET_CHAT_ID`. For reaction
analytics, re-register the webhook with reaction updates:
`npm run set-webhook -- --reactions`.

### Digest configuration

Non-secrets go in `wrangler.toml [vars]` (see `wrangler.toml.example` for the
annotated full list); keys via `wrangler secret put`. Schedule, domain,
topics, language, auto-publish and more are also flippable live from the
panel's Settings tab without redeploying.

| Variable | Default | What it does |
|---|---|---|
| `ENABLE_NEWS_DIGEST` | `false` | Master switch for the whole digest |
| `NEWS_DOMAIN` | `tech` | `tech` / `finance` / `science` / `health` / `custom` / `round-robin` / `random` |
| `NEWS_MODE` | `news` | `news` / `papers` / `both` |
| `NEWS_SCHEDULE` | — | `hour:tag` slots, e.g. `"9:headlines,12:trending,14:papers,21:deep"` (hours in `TIMEZONE`) |
| `NEWS_TARGET_CHAT_ID` | — | Channel/group id; bot must be admin there |
| `NEWS_TOPICS` | preset | **Required for `custom`:** comma-separated subject phrases |
| `NEWS_ENGINE` | preset | Extra engines for the `headlines` slot (additive, e.g. `"webzio"`); `gnews` / `hn` / `rss` / `brave` / `tavily` / `exa` / `jsearch` / `webzio` |
| `NEWS_RSS_FEEDS` / `NEWS_ARXIV_CATEGORIES` / `NEWS_GNEWS_LOCALE` / `NEWS_INCLUDE_DOMAINS` | preset | Source-list overrides — `NEWS_RSS_FEEDS` **replaces** the preset feed list; `NEWS_GNEWS_LOCALE` sets Google News locale params, e.g. `hl=ar&gl=EG&ceid=EG:ar` (Arabic-language Google News) |
| `NEWS_LANGUAGE` / `NEWS_DIALECT` | `English` / — | Post language, e.g. `Arabic` / `Standard` |
| `NEWS_AUTO_PUBLISH` | `false` | `true` = post directly; `false` = drafts await review |
| `NEWS_MAX_ITEMS` / `NEWS_MIN_POINTS` | `5` / `25` | Items per post; HN points floor |
| `NEWS_FETCH_FULLTEXT` / `NEWS_EXTRACT_MAX_PER_RUN` | `false` / `4` | Page-text enrichment + per-run cost guard |
| `NEWS_ENABLE_WEEKLY` / `NEWS_WEEKLY_DAY` / `NEWS_ENABLE_MONTHLY` / `NEWS_MONTHLY_DAY` | `false` / `0` / `false` / `1` | Roundups fire at the earliest scheduled hour |
| `NEWS_SPONSOR_TEXT` | — | Footer appended post-sanitize, never LLM-generated |
| `DIGEST_DEEP_BODY_LIMIT` | `7900` | Char cap for deep-slot post bodies (other slots: 3900); deep prompt invites ~5000 chars |
| `NEWS_DRAFT_NOTIFY_CHAT_ID` / `NEWS_DRAFT_TTL_DAYS` | admins / `7` | Draft-ready notices; stale-draft expiry |
| `ENABLE_POST_ANALYTICS` | `false` | Reaction capture into `digest_post_stats` |
| `DIGEST_MODEL` / `DIGEST_BASE_URL` / `DIGEST_API_KEY` | falls back | Independent LLM profile for the digest (endpoint, key, model, timeouts) |
| `TAVILY_API_KEY` / `EXA_API_KEY` / `BRAVE_SEARCH_API_KEY` / `WEBZIO_API_KEY` / `JINA_API_KEY` / `LLAMAINDEX_API_KEY` / `S2_API_KEY` | — | Optional secrets: search + extraction upgrades |

---

## Cost efficiency

The whole stack runs on free tiers — $0/month — with large measured
headroom. LLM figures below are **metered on live traffic** (Cloudflare AI
Gateway neuron accounting: 605 input + 35 output tokens = 4.6015 neurons on
the text model), not estimates. The free budget is **10,000 neurons/day**
(resets 00:00 UTC; over-limit calls fail, never bill).

| Action | Cost (measured) |
|---|---|
| Moderate one text message | ~4.6 neurons |
| Moderate one media message | ~11 neurons |
| Publish one deep digest post | ~90 neurons worst case, measured (gemma) / ~15–30 estimated (flash-lite class) |
| Answer one discussion reply (planned) | ~4 neurons (reranker gate + short answer) |

What a day looks like in practice (real D1 volume: ~6 moderations + 3
digests + discussion replies ≈ **40–310 neurons/day = 0.4–3.1% of the free
pool**):

| Daily profile | Neurons | Share of free pool |
|---|---|---|
| 100 text + 10 media moderations, 4 flash-lite digests, discussion answers | ~700 | ~7% |
| Text-moderation-only day | ~2,100 messages | ~100% (the ceiling) |
| This bot's actual day | ~40–310 | ~0.4–3.1% |

Engines and extraction are equally free at this volume: Google News RSS,
publisher RSS, HN Algolia, arXiv, Hugging Face and Semantic Scholar are
keyless and unthrottled for a few calls/day; Jina's shared 10M-token pool
sits at ~5% monthly use; LlamaParse under 1% of its free credits. Bottom
line: a busy group (hundreds of messages) plus four digests a day still
costs **$0**.

---

## Requirements

- A [Cloudflare account](https://dash.cloudflare.com/) (the free Workers plan
  is enough to run this bot).
- A Telegram bot token from [@BotFather](https://t.me/BotFather).
- An API key for an OpenAI-compatible multimodal LLM provider:
  - [OpenRouter](https://openrouter.ai/) (e.g. `google/gemma-4-26b-a4b-it`),
  - OpenAI, Groq, or any `/v1/chat/completions`-compatible vendor,
  - or Cloudflare Workers AI via the [AI Gateway](https://developers.cloudflare.com/ai-gateway/)
    (fully OpenAI-compatible, generous free tier).
- [Node.js 18+](https://nodejs.org/) and the [Wrangler CLI](https://developers.cloudflare.com/workers/wrangler/).

---

## Quick start

**1. Get the code**

```bash
git clone https://github.com/srcKod/modflare.git
cd modflare
npm install
```

**2. Configure**

```bash
cp wrangler.toml.example wrangler.toml
cp .dev.vars.example .dev.vars
```

Edit `wrangler.toml` — set at minimum:
- `database_id` in `[[d1_databases]]` (create a D1 database first, see [Deployment](#deployment))
- `TIMEZONE`, `START_HOUR`, `END_HOUR`
- `OPENAI_BASE_URL` and `MODEL_NAME`

Edit `.dev.vars` — add your secrets:
- `BOT_TOKEN` (from [@BotFather](https://t.me/BotFather))
- `OPENAI_API_KEY`

**3. Run locally**

```bash
npm run dev
```

Worker starts at `http://127.0.0.1:8787`. To receive real Telegram updates,
expose it with a tunnel and set the webhook (see [Local development](#local-development)).

---

## Configuration

All behavior is driven by configuration. Non-secret values go in
`wrangler.toml` under `[vars]`; **secrets** (tokens/keys) go in `.dev.vars`
locally and in the Cloudflare dashboard / `wrangler secret put` in production.

### Required

| Variable | Purpose | Example |
| :--- | :--- | :--- |
| `BOT_TOKEN` *(secret)* | Telegram bot token from @BotFather | `123456:ABC-...` |
| `OPENAI_BASE_URL` | OpenAI-compatible endpoint, no trailing slash | `https://openrouter.ai/api/v1` |
| `OPENAI_API_KEY` *(secret)* | API key for the provider | `sk-or-v1-...` |
| `MODEL_NAME` | Multimodal model id for the provider (used for images) | `google/gemma-4-26b-a4b-it` |
| `TEXT_MODEL` *(optional)* | Cheap/fast text-only model for messages **without** media (falls back to `MODEL_NAME` when unset) | `workers-ai/@cf/zai-org/glm-4.7-flash` |
| `TIMEZONE` | IANA timezone for the active window | `America/New_York` |
| `START_HOUR` | Active window start, 0-23 | `22` |
| `END_HOUR` | Active window end, 0-23 (cross-midnight OK) | `6` |

### Optional

| Variable | Purpose | Default |
| :--- | :--- | :--- |
| `PROCESS_MODE` | Which messages to analyze: `all` / `media` / `links` / `media-links` | `media-links` |
| `ADMIN_USERNAMES` | Comma-separated admin usernames (local match, no API call) | *none → use API* |
| `ADMIN_USER_IDS` | Comma-separated admin numeric IDs (immune to username changes) | *none → use API* |
| `ALLOWED_GROUP_IDS` *(optional)* | Comma-separated numeric chat IDs the bot is allowed to moderate (supergroup IDs are negative like `-1001234567890`). Unset/empty = all groups | *none = all groups* |
| `ENABLE_MODERATION` | Master switch: when `false`, group messages pass through unmoderated (each skip is logged). Can also be flipped at runtime from the panel's Settings tab | `true` |
| `MODERATION_LOG_SAFE` | Write safe (unflagged) verdicts to the audit log. Off by default: an unflagged message still stands in the group's own Telegram history, so the audit log keeps only flagged rows plus errors. Flip on for a bounded window to harvest clean training pairs via the audit CSV export, then off again | `false` |
| `ENABLE_FUNRESPONSE` | Post a kind/harmless funny reply after a flagged deletion | `false` |
| `FUNRESPONSE_LANGUAGE` | Language for the funny reply | `English` |
| `FUNRESPONSE_DIALECT` | Optional dialect of the language (e.g. `Egyptian` / `Gulf` / `Levantine` for Arabic) | *none → no dialect hint* |
| `ENABLE_SELF_CLEAN` | Auto-delete the bot's own posted messages (e.g. fun replies) after a TTL | `false` |
| `SELF_CLEAN_TTL_MINUTES` | Minutes a tracked bot message lives before the cron deletes it | `60` |
| `MODERATION_PROMPT` | Custom moderation system prompt | *strict built-in prompt* |
| `WEBHOOK_SECRET_TOKEN` *(secret, optional)* | Validates webhook origin | *none* |
| `LLM_TIMEOUT_MS` | LLM request timeout in milliseconds | `60000` |
| `LLM_MAX_TOKENS` | Cap on LLM output tokens. Bounds slow/reasoning-heavy models | `2048` |
| `LLM_RESPONSE_FORMAT` | Opt-in strict JSON output: set `json` to send `response_format` (model-dependent; some endpoints 400) | *none* |
| `LLM_EXTRA_BODY_JSON` | Arbitrary JSON object merged into the LLM request body for the **image** model (`MODEL_NAME`), e.g. disabling thinking | *none* |
| `TEXT_EXTRA_BODY_JSON` *(optional)* | Same, for the **text** model (`TEXT_MODEL`); falls back to `LLM_EXTRA_BODY_JSON` when unset | *none* |
| `LOG_LEVEL` | Minimum level to persist to the audit log: `debug` / `info` / `warn` / `error` | `info` |
| `LOG_RETENTION_DAYS` | Delete audit rows older than this many days | `30` |
| `LOG_ENABLED` | Master switch for the audit logger (`false` disables all D1 writes) | `true` |
| `ADMIN_PANEL_PATH` | URL prefix for the `/admin` audit-log viewer (in `wrangler.toml` `[vars]`) | `/admin` |
| `ADMIN_PANEL_TOKEN` *(secret, optional)* | Token required to access the admin panel. Without it the panel is disabled entirely | *none* |

> **Choosing a model (latency matters).** The bot works with any OpenAI-
> compatible `/v1/chat/completions` endpoint. Prefer a model that is:
>
> - **Fast & small** — moderation should finish in a few seconds; big or slow
>   models make deletions lag and can exceed `LLM_TIMEOUT_MS`.
> - **No (or minimal) chain-of-thought / reasoning** — reasoning models spend
>   tens of seconds "thinking" before answering. We hit this with
>   `glm-4.7-flash`: its default thinking mode took 35s+ per message and timed
>   out before producing a decision. Avoid reasoning/thinking models here.
> - **Multimodal (optional)** — only needed to moderate photos/videos; for
>   text+links a plain text model is enough.
>
> **Disabling thinking on reasoning models.** Many Workers AI models (GLM,
> Gemma) run a chain-of-thought phase by default that eats latency and output
> tokens — and with a tight `LLM_MAX_TOKENS` it can consume the whole budget,
> producing empty `content` (unparseable, fail-open). Set
> `LLM_EXTRA_BODY_JSON` to the param your provider expects — e.g. GLM or
> Gemma on Cloudflare Workers AI:
> `{"chat_template_kwargs":{"enable_thinking":false}}`, Qwen3:
> `{"enable_thinking":false}`, OpenAI: `{"reasoning_effort":"none"}`.
> The value is merged verbatim into the request body; check your provider's
> docs for the exact param. Verified 2026-08-11 on CF Workers AI: GLM and
> Gemma ignore `{"thinking":{"type":"disabled"}}` but honor
> `chat_template_kwargs.enable_thinking:false` (thinking fully off, ~4×
> faster, ~7× fewer tokens).
>
> Works well: `google/gemma-4-26b-a4b-it` (OpenRouter) or, via Cloudflare AI
> Gateway (set `OPENAI_BASE_URL =
> https://gateway.ai.cloudflare.com/v1/<ACCOUNT>/<GATEWAY>`), `@cf/google/gemma-4-26b-a4b-it`
> or `@cf/meta/llama-4-scout-17b-16e-instruct`.

### Behaviors explained

**Master switch (`ENABLE_MODERATION`)**
When set to `"false"`, the bot passes every group message through
unmoderated — no LLM call, no deletion. Each pass-through is logged at
debug level (`moderation_disabled`) so the audit trail shows moderation was
deliberately off, not broken. Unset or `"true"` keeps the default
on. The switch can also be flipped at runtime from the admin panel's
Settings tab (a D1 `settings` row that shadows the env var), so you can
turn moderation off during, say, a maintainer takeover or an incident,
without redeploying.

**Safe-verdict logging (`MODERATION_LOG_SAFE`)**
Safe (unflagged) verdicts are **not** written to the audit log by default.
An unflagged message still stands in the group's own Telegram history, so
an audit copy would just duplicate a standing record — and retain its text
for 30 days with no operational need. The audit log therefore keeps only
flagged rows (the sole record of a deleted message) plus errors, which
makes the audit viewer a problems feed. When you need clean training
pairs (negative examples) for the audit CSV export, flip this on (env var
or the panel's *Log safe verdicts* toggle) for a bounded collection
window, harvest the CSV, then flip it back off.

**Active window (`START_HOUR` / `END_HOUR` / `TIMEZONE`)**
The bot only moderates during this window. Cross-midnight ranges are supported
(`START=22`, `END=6` = active 22:00→06:00). **For 24-hour moderation, set
both to the same value** (e.g. `START=0`, `END=0`). Outside the window every
message passes untouched.

**`PROCESS_MODE`**
Controls which messages reach the LLM, to save tokens during busy periods:

| Mode | Processes |
| :--- | :--- |
| `all` | every message |
| `media` | only messages with a photo / animation / image-document |
| `links` | only messages whose text/caption contains a URL (incl. scheme-less `www.X.com` / `X.com` / `t.me/…`) |
| `media-links` **(default)** | messages with media **or** links |

> Link detection is deliberately broad to avoid letting spam slip through: it
> matches `http(s)://`, `www.` domains, bare domains with a letter TLD
> (`Yahlan.com`, `t.me/joinchat/…`), and emails — but not common filename
> extensions (`report.pdf`, `photo.jpg`).

This filter runs *after* the active-period and admin checks, so it only applies
inside the active window.

**Video policy (fixed, non-admins, active hours)**
Any Telegram-hosted video sent by a **non-admin** during active hours is
**deleted immediately — no LLM call**. Videos are too compute/heavy to decode
inside a Worker and can't be frame-analyzed in useful time by most providers,
so deleting-by-policy is safer and cheaper. Covers:

- `video` messages,
- `video_note` (circular video),
- `document` messages with a `video/*` mime type.

GIFs (`animation`) are **not** affected — they stay on the image path. External
links like YouTube are **text**, not video attachments, so they flow through
the normal link/text path and are only checked as URLs; we rely on the platform
itself for the actual video content.

**Admin exemption**
Admins/creators are never acted upon — their messages are never deleted and
never sent to the LLM. Admin detection is a **local match** against
`ADMIN_USERNAMES` and/or `ADMIN_USER_IDS` (no API cost). If neither is
configured, the bot falls back to one `getChatMember` API call per message.
`ADMIN_USER_IDS` is immune to username changes and is the recommended option.

**Chat whitelist (`ALLOWED_GROUP_IDS`)**
By default the bot moderates any group/supergroup it is added to, which lets a
stray copy burn Worker + AI-token quota across many unrelated chats. Set
`ALLOWED_GROUP_IDS` (comma-separated numeric chat IDs, negatives for
supergroups) to restrict moderation to only those chats. Any message from a
non-listed chat is ignored immediately — before the activation gate, admin
lookup, video policy, or any LLM call — and logged as `group_not_whitelisted`.
Unset or empty keeps today's behavior (all groups).

**Funny reply (`ENABLE_FUNRESPONSE` / `FUNRESPONSE_LANGUAGE` / `FUNRESPONSE_DIALECT`)**
When enabled, a flagged message is deleted **and** the same single LLM call
returns a short, kind, harmless humorous reply in `FUNRESPONSE_LANGUAGE`, which
the bot posts to the group. Optionally set `FUNRESPONSE_DIALECT` to instruct the model
to phrase the reply in a specific regional dialect of that language (e.g. `Egyptian`,
`Gulf`, or `Levantine` for Arabic) — handy when members speak a colloquial dialect
rather than the standard form. The reply is never mean toward the poster, and on
any LLM error it falls back to a safe generic line (so the feature never posts
something rude or breaks the bot).

**Bot message self-clean (`ENABLE_SELF_CLEAN` / `SELF_CLEAN_TTL_MINUTES`)**
When enabled, every message the bot itself posts (currently the fun reply) is
recorded in the `bot_messages` table (migration 0006) with its Telegram
`message_id`, chat ID, the chat's `@username`, the reply body (capped at 500
chars), and a kind (`fun`). A `*/10 * * * *` cron trigger then deletes each
message via the Telegram API once it is older than `SELF_CLEAN_TTL_MINUTES`
(default 60) and drops the row — so the bot's replies don't linger in the
group forever.

Rows are also dropped when a message can never be deleted: it is already gone
(deleted with `alreadyGone: true` in the event), it outlived Telegram's
~48-hour delete window (`bot_message_cleanup_expired`, debug level), or 5
delete attempts failed (`bot_message_cleanup_failed`, debug level).
Successful deletions are logged as `bot_message_deleted` (info). The pending
queue — with per-row age, kind, and retry count — is visible in the admin
panel's **Bot queue** tab. The whole feature is a no-op unless D1 is bound
and `ENABLE_SELF_CLEAN = "true"`.

**Audit logging (D1)**
The bot writes a structured audit trail to a **D1** database — one row per
logged event with timestamp, level, event kind, chat/user, decision, reason,
the moderated message content, and the raw LLM response. This is how you debug
and audit the bot's decisions (and LLM responses/issues) after the fact.

- **Level filtering**: `LOG_LEVEL` controls the minimum severity persisted
  (`debug` for dev, `info`/`warn`/`error` for production).
- **Master switch**: `LOG_ENABLED` (default `true`) turns all D1 audit writes
  on/off. Set it to `false` to disable logging entirely — useful to cut D1
  writes/costs in production, or while you're still standing up the database.
- **Rotation**: `LOG_RETENTION_DAYS` controls how long rows are kept (default
  30 days). A cron trigger prunes expired rows on a schedule, and rows are
  also pruned opportunistically on each write.

To enable it, create a D1 database, bind it in `wrangler.toml`, and apply the
migration:

```bash
npx wrangler d1 create telegram-mod-bot-db
# copy the printed database_id into wrangler.toml [[d1_databases]]
npx wrangler d1 migrations apply telegram-mod-bot-db --remote
```

> **Why D1 and not a file?** Cloudflare Workers have no persistent local
> filesystem — each request may run on a different edge machine and local
> writes vanish. D1 (SQLite) gives durable, queryable storage, which is exactly
> what an audit trail needs: you can run queries like *"all deletions in chat
> X yesterday"* or *"every message flagged as spam"*.
> Read more: [D1](https://developers.cloudflare.com/d1/).

Useful audit queries:

```sql
-- Recent deletions
SELECT * FROM audit_log WHERE event = 'flagged_deleted' ORDER BY ts DESC LIMIT 50;
-- Deletions in a specific chat
SELECT * FROM audit_log WHERE chat_id = <CHAT_ID> AND decision = 'delete' ORDER BY ts DESC;
-- LLM errors (debugging issues)
SELECT * FROM audit_log WHERE level = 'error' ORDER BY ts DESC LIMIT 50;
```

> **Privacy note:** the audit log stores the **content of moderated messages**
> and the **raw LLM responses**. This is what makes it a useful audit trail, but
> it also means user message content lives in your D1 database. Set
> `LOG_LEVEL` higher (e.g. `warn`) and a short `LOG_RETENTION_DAYS` if you want
> to reduce how much content is retained.

---

---

## Deployment

First-time deploy end-to-end. After this, you only repeat steps 5–6
(`npm run deploy` + re-register webhook if the URL changed).

### 1. Authenticate with Cloudflare

```bash
npx wrangler login
```

Opens a browser to grant `wrangler` permission to your account. (If you don't
have `wrangler` globally, `npx` will fetch it on first use.)

### 2. Create the D1 database (first time only)

```bash
npx wrangler d1 create telegram-mod-bot-db
```

`wrangler` prints a `database_id`. Paste it into `wrangler.toml`
(`[[d1_databases]] binding = "DB"`). The repo's `wrangler.toml` already
contains a placeholder ID; replace it with the one you got. D1 is free for
the first few GB of storage + reads.

### 3. Apply migrations to the remote DB

```bash
npx wrangler d1 migrations apply telegram-mod-bot-db --remote
```

This runs every file in `migrations/` (in lexical order) against the remote
DB. The `[[d1_databases]].migrations_dir = "migrations"` line in `wrangler.toml`
points `wrangler` at the right directory. Re-run this every time you add a new
migration; already-applied migrations are skipped automatically.

### 4. Set your secrets

Secrets never go in `wrangler.toml` (it's committed). Set them per environment
with `wrangler secret put`:

```bash
npx wrangler secret put BOT_TOKEN              # from @BotFather
npx wrangler secret put OPENAI_API_KEY         # from your LLM provider
npx wrangler secret put WEBHOOK_SECRET_TOKEN   # see step 6 (optional but recommended)
npx wrangler secret put ADMIN_PANEL_TOKEN      # enables /admin (see step 8)
```

`wrangler` prompts for each value (input is hidden). Alternatively, set them
in the Cloudflare dashboard: **Workers & Pages → your worker → Settings →
Variables and Secrets**.

### 5. (Optional) Tune `[vars]` for production

`wrangler.toml [vars]` is committed and is what the deployed worker reads at
startup. Override anything that should differ in production (tighter log
level, a paid model, etc.):

```toml
[vars]
LOG_LEVEL = "warn"                       # quieter than the dev default "debug"
# MODEL_NAME = "gpt-4o-mini"             # swap providers without code changes
```

If a value should be both non-default *and* secret, set it with
`wrangler secret put` instead — secrets override `[vars]` at runtime.

### 6. Deploy

```bash
npm run deploy
```

`wrangler` prints the worker URL, typically
`https://telegram-mod-bot.<your-subdomain>.workers.dev`. Copy it for the next
step.

### 7. Register the webhook

```bash
node scripts/set-webhook.mjs <BOT_TOKEN> https://<your-worker>.workers.dev [SECRET_TOKEN]
```

The optional `SECRET_TOKEN` is what you set in step 4 as `WEBHOOK_SECRET_TOKEN`
— they must match exactly. Verify with:

```bash
curl "https://api.telegram.org/bot<BOT_TOKEN>/getWebhookInfo" | head -c 300; echo
```

You should see `"url": "https://<your-worker>.workers.dev"` and
`"pending_update_count": 0`.

### 8. Rotating the bot token (after @BotFather /revoke or /token)

`wrangler deploy` does **not** upload `.dev.vars` — `BOT_TOKEN` lives as a
Cloudflare *secret*, so rotating it requires three steps, which the helper
script does in one command:

1. Put the **new** token in `.dev.vars` (`BOT_TOKEN=...`)
2. Run:

```bash
npm run rotate-token            # optionally: npm run rotate-token https://<your-worker>.workers.dev
```

It reads the token from `.dev.vars`, pushes it to the `BOT_TOKEN` secret
(stdin-piped, never echoed to the terminal), re-registers the webhook with the
new token, and verifies via `getWebhookInfo`.

> ⚠️ If you skip this and only deploy, the worker keeps calling the Telegram
> API with the old (revoked) token: moderation still runs and gets logged, but
> `deleteMessage` / fun responses silently fail with `401`.

To unregister the webhook later (e.g. to point the bot at a different worker):

```bash
curl -F "url=" https://api.telegram.org/bot<BOT_TOKEN>/setWebhook
```

### 9. (Optional) Use the admin panel

The `/admin` audit-log viewer is enabled the moment `ADMIN_PANEL_TOKEN` is set
(step 4). Open `https://<your-worker>.workers.dev/admin` in a browser, paste
the token, and the panel returns an HttpOnly signed cookie (12h TTL).

**Panel features:**
- Paginated, filterable table (level, event, decision, chat/user ID, date
  range, free-text search). Hit Enter or Apply to reload.
- **Sortable column headers** — click any column to toggle ascending /
  descending order.
- **Date filters** — two `<input type="date">` fields restrict the view
  to a UTC date range (from / to inclusive).
- **Provider & model** shown in every row (small chip under Reason) and in
  the expanded Details panel — you can always see which LLM produced each
  decision.
- **Inline Details** — click Details to expand a compact property panel
  showing the full timestamp, chat/user identity, original message bubble,
  reason, LLM attribution (provider · model · flag pill), fun_response
  callout (green left-border when present), and a raw JSON toggle.
- **Export CSV** — downloads the current filtered view (up to 5,000 rows).
- **Bot queue tab** (`?tab=bot-queue`) — live view of the self-clean queue
  (`ENABLE_SELF_CLEAN`): message ID, chat, reply body, kind filter, age with
  a `due` badge, and retry attempts.
- **Settings tab** (`?tab=settings`) — runtime configuration: the
  moderation master switch (`ENABLE_MODERATION`), fun-reply, and self-clean
  toggles. A value edited here shadows the deployed env var until you
  *Reset* it back; no redeploy needed. Every change is audit-logged.

Change `ADMIN_PANEL_PATH` in `wrangler.toml [vars]` to mount the panel at a
different URL prefix.

### 10. (Optional) Enable the cron triggers

`wrangler.toml` ships with two cron triggers (expressions are always UTC):

```toml
[[triggers]]
crons = ["*/10 * * * *", "0 4 * * *"]
```

- `*/10 * * * *` — **bot message self-clean**: deletes tracked bot messages
  older than `SELF_CLEAN_TTL_MINUTES`. Only does work when
  `ENABLE_SELF_CLEAN = "true"`. For high-traffic groups use `*/5 * * * *`
  and update `CRON_BOT_CLEANUP` in `src/index.ts` to match.
- `0 4 * * *` — **audit-log prune**: deletes audit rows older than
  `LOG_RETENTION_DAYS`. The prune is timezone-agnostic (it just deletes rows
  older than N days), so any hour works.

Remove either expression from the array if you don't want that job.

### 11. Add the bot to a group

In Telegram, add your bot to a supergroup and **promote it to admin with
"Delete messages" permission**. Without that, the bot can read messages but
cannot remove them.

> The first deploy takes 30–60 seconds; subsequent deploys are usually
> <10s. Watch real-time logs with `wrangler tail` or in the dashboard under
> **Workers & Pages → your worker → Logs**.

---

## Local development

### 1. Install and configure

```bash
npm install
cp .dev.vars.example .dev.vars
```

Edit `.dev.vars` with your secrets:
- `BOT_TOKEN` — Telegram bot token
- `OPENAI_API_KEY` — LLM provider key
- `WEBHOOK_SECRET_TOKEN` — (optional) for live webhook testing
- `ADMIN_PANEL_TOKEN` — (optional) to use the admin panel locally

**Non-secret** config (`TIMEZONE`, `START_HOUR`, `MODEL_NAME`, etc.) goes in
`wrangler.toml [vars]`, not `.dev.vars`.

### 2. Create the local D1 database

```bash
npx wrangler d1 create telegram-mod-bot-db
```

Put the printed `database_id` into `wrangler.toml` under `[[d1_databases]]`.
Then apply migrations to the local D1 store:

```bash
npx wrangler d1 migrations apply telegram-mod-bot-db --local
```

Re-run the `migrations apply` step whenever you add a new migration file;
already-applied migrations are skipped.

### 3. Start the dev server

```bash
npm run dev
```

Wrangler starts on `http://127.0.0.1:8787` with a local SQLite-backed D1
(`.wrangler/state/v3/d1/`) and hot-reloads on every save.

**Useful while running:**
- `http://127.0.0.1:8787/admin` — admin panel (requires `ADMIN_PANEL_TOKEN`)
- `wrangler tail` (in another terminal) — live request logs
- D1 inspector: browse to `http://127.0.0.1:8787/cdn-cgi/local/explorer/api/storage/d1/database`

### 4. Test with live Telegram updates

Telegram webhooks require a public HTTPS URL. Expose your dev server with a
tunnel:

```bash
npx wrangler tunnel quick-start http://127.0.0.1:8787
```

The tunnel prints a public `*.trycloudflare.com` URL. Register it with
Telegram:

```bash
node scripts/set-webhook.mjs <BOT_TOKEN> https://<tunnel-url> [SECRET_TOKEN]
```

> This URL changes every time you restart the tunnel — re-run the command
> above each time. For a stable URL, create a named Cloudflare Tunnel.

### npm scripts

| Script | What it does |
| :--- | :--- |
| `npm run dev` | Start local worker on `http://127.0.0.1:8787` |
| `npm run typecheck` | Type-check (`tsc --noEmit`) |
| `npm run deploy` | Deploy to Cloudflare Workers |
| `npm run set-webhook` | Register the Telegram webhook |

### Clean restart (Windows)

`wrangler dev` hot-reloads can leave stale `workerd.exe` processes that serve
cached code. Kill them cleanly:

```bash
./scripts/kill-wrangler-dev.cmd     # kills the dev worker, leaves tunnel alive
./scripts/kill-wrangler-tunnel.cmd  # kills the tunnel (rotates the URL!)
```

Both scripts are idempotent and show what they're killing before they do it.

---

## Project structure

```
.
├── src/
│   ├── index.ts              # Worker entry: webhook / crons / admin panel
│   ├── core/                 # router, LLM client, Telegram API, logger,
│   │                         # settings layer, admin shell
│   ├── shared/               # source engines, HTML sanitizer, chat policy,
│   │                         # self-clean capability
│   ├── features/
│   │   ├── moderation/       # group pipeline + policy + admin routes
│   │   └── digest/           # gate, pipeline, presets, review console
│   └── templates/            # admin panel HTML/CSS/JS (served behind auth)
├── migrations/
│   ├── 0001_audit_log.sql            # D1 schema for the audit trail
│   ├── 0002_user_identity.sql        # adds username + full_name columns
│   ├── 0003_chat_identity.sql        # adds chat_username + chat_title columns
│   ├── 0004_provider_model.sql       # adds provider + model columns
│   ├── 0005_fulltext_search.sql      # FTS5 index over the audit log
│   ├── 0006_bot_messages.sql         # self-clean tracking table
│   ├── 0007_app_settings.sql         # runtime settings overrides
│   ├── 0007_digest_posts.sql         # digest posts/items/stats tables
│   ├── 0008_digest_extracted_text.sql# archived source text per item
│   └── 0009_digest_items_post_index.sql # join index for deep/prune reads
├── scripts/
│   ├── set-webhook.mjs           # webhook registration (incl. --reactions)
│   ├── rotate-token.mjs          # bot-token rotation helper
│   ├── kill-wrangler-dev.cmd     # Windows: terminate wrangler dev tree
│   └── kill-wrangler-tunnel.cmd  # Windows: terminate wrangler tunnel tree
├── wrangler.toml         # Worker config (non-secret vars + D1 binding)
├── .dev.vars.example     # local secrets template (copy to .dev.vars)
├── tsconfig.json
├── package.json
└── README.md
```

---

## Limitations

- **Video content is not "analyzed"** — it's deleted by policy during active
  hours. Decoding frames in a Worker isn't feasible (CPU/`VideoDecoder`
  limits), and passing video URLs isn't supported by most OpenAI-compatible
  providers. If you need real video understanding, you'd have to route video to
  a native video-capable provider separately.
- **Non-image documents** (PDF, zip, …​) are not sent to the LLM as media —
  only their caption/file-name text is moderated. Their content is not
  inspected.
- **Latency**: the delete happens *after* the LLM responds (unless it's a
  policy-deleted video), so a flagged message may be visible for 1–3 seconds
  before disappearing. **Best fit:** overnight moderation (admins are asleep,
  no expectation of instant takedown), community/hobby groups, low-to-medium
  traffic chats. **Not ideal for:** real-time compliance filtering,
  high-velocity chats (10+ msg/sec), or scenarios where sub-second removal
  is required.
- **Fail-open**: LLM errors, timeouts, and malformed JSON all default to `SAFE`
  (no deletion) to avoid false positives.
- **Private chats / channels** are ignored; the bot only works in groups and
  supergroups.

---

## Troubleshooting

**Messages aren't being deleted — bot is admin?**
The bot needs the "Delete messages" rights in a supergroup. Add it as admin
with that permission (or use a basic group where bots can delete).

**Webhook returns `ok: false` with "Bad Request: description"?**
Your webhook URL must be HTTPS and publicly reachable; localhost won't work for
a live bot.

**Nothing happens during the night window?**
Check `TIMEZONE`, `START_HOUR`, and `END_HOUR`. Remember `media-links` mode
skips plain text without a link, and admins are exempted. Every decision is
recorded in the [D1 audit log](#configuration) (`audit_log` table) — query it
for the actual reason (`inactive_period`, `admin_exempt`, `skipped_process_mode`,
`flagged_deleted`, `safe`, `moderation_error`, …​). You can also watch live
console output with `wrangler tail` or in the dashboard.

**No audit rows appear?**
The D1 database isn't bound or the migration hasn't been applied. Create it
(`npx wrangler d1 create telegram-mod-bot-db`), add the `database_id` to `wrangler.toml`
[`[[d1_databases]]`], and run
`npx wrangler d1 migrations apply telegram-mod-bot-db --remote`.

**Messages pass through unflagged with `reason: unparseable` or `llm_error:NNN`?**
The LLM endpoint returned empty or an error — the parser is doing the right
thing by failing OPEN (no deletion). Check `wrangler tail` (or
`/tmp/wdev.log` in dev) for `LLM returned 200 but no message content…` /
`LLM reply unparseable: …` / `LLM returned 401` lines that show the exact
upstream response. Common causes:

- The free tier of your provider is rate-limiting or returning empty content
  (e.g. Cline's free Gemma model is unreliable — try a paid model or a
  different provider).
- Wrong `OPENAI_BASE_URL` or expired `OPENAI_API_KEY` (look for
  `llm_error:401` / `llm_error:429` in the audit log).
- The model name isn't available on the endpoint you set.

`parseModeration` in `src/llm-client.ts` is intentionally lenient (accepts
JSON, embedded JSON, or `flag: true` lines) and fails open so a misbehaving
LLM never causes a false deletion.

**`wrangler dev` is acting weird on Windows (auth bypass, stale code)?**
Hot-reloads can leave orphan `workerd.exe` processes around. Run
`./scripts/kill-wrangler-dev.cmd` for a clean restart of just the dev
worker (keeps the tunnel alive).

---

## Contributing

Contributions are welcome! Please open an issue or submit a pull request. For
substantial changes, open an issue first to discuss what you'd like to change.

**Areas that could use help:**

- Support for real video analysis via a video-capable provider.
- Analysis of non-image document content (PDF/office parsing).
- Inline keyboard commands for admins to toggle the bot on/off per chat.
- More test coverage (unit tests for the pure logic in `scheduler.ts` and
  `llm-client.ts`).

---

## License

[MIT](./LICENSE)
