# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- **Webz.io news engine**: `WEBZIO_API_KEY` enables a `webzio` engine against
  `/api/nbd_search` (self-served plans get a 403 on `/filterWebContent`
  telling them to use it). Relevancy sort plus a 48h `ts` window — the default
  sort is newest-crawled and returns late-crawled pages that merely mention a
  query word. Queries quote the two leading preset topics and OR them, since
  Webz.io does support boolean OR. It is **opt-in** (`NEWS_ENGINE="webzio"`),
  not part of the default headlines set: each request bills ~$0.06 against the
  account balance (12× Brave's ~$0.005) and its news index overlaps Brave's.
- **Brave news engine**: `BRAVE_SEARCH_API_KEY` enables a `brave` engine in the
  headlines slot, sourcing an independent news index to hedge Google News
  throttling. It calls `/res/v1/news/search` (past week, top 10), not
  `/web/search` — live checks showed Web Search ranks evergreen pages like
  Wikipedia and vendor explainer hubs because its `freshness` filter looks at
  page-update time. Free tier is a $5/mo grant at $5 per 1,000 requests. The
  key is optional; without it the engine no-ops and appears in the audit's
  not-configured list rather than as a failure.
- **Digest panel page numbers**: the Published table now renders a page-number
  strip (first, last, current ±2, with ellipses) so a page can be selected
  directly instead of clicking *Next* repeatedly. The API now returns
  `total_pages` / `has_prev` alongside the existing `has_more`. The audit log
  table reuses the same strip, and its info line reads `Page N of M`.
- **Dismiss failed digest runs**: failed rows were permanent — retry only makes
  sense while a run's news is still current, so stale failures accumulated
  with no way to clear them. Each failed row now has a *Discard* action, and a
  bulk *Clean up stale failed runs* control dismisses every failure older than
  N days (default 7). Both mark rows `discarded` rather than deleting them, so
  slot uniqueness and the audit trail survive; bulk cleanup writes one
  `news_failed_cleanup` audit row.
- **LLM failure classification**: a failed run now records whether the failure
  was `transient` (429/5xx, timeout — retry later), `config` (401/403/404 or
  empty output — the deployment is wrong), `payload` (400/422 — the provider
  rejected the request shape) or `unknown`. Failed runs read
  `llm_error:503 (transient)` instead of an opaque code, and the audit
  `news_error` entry carries `failure_kind`, so "wait and retry" and "fix your
  model config" are distinguishable at a glance.

### Changed

- **Papers digests read plain, not technical**: the `papers` slot shared the
  news prompt, whose "1-2 sentence factual summary" rule collapsed each abstract
  into one dense mechanism clause — the post named the method and dropped the
  result (81 published papers posts averaged 1,525 characters, ~310 per item).
  Papers runs now use their own instruction: 3-4 short sentences per item
  (420-580 chars), ordered as plain-language problem anchored by one exact
  everyday analogy → what the researchers built → the single most concrete
  number from the abstract → why it matters outside the lab, with jargon
  glossed in ≤5 words and no invented figures. The analogy is guarded: it must
  map exactly to the idea, must never replace the result, and is skipped rather
  than forced when none fits. Paper titles are translated with model/benchmark
  names kept in Latin script, which also fixes the inconsistency where some
  posts translated titles and others left them in English. Structure, `s{n}`
  links, inline italic sources and the 3,500-character cap are unchanged;
  news/trending prompts are untouched.
- **`NEWS_ENGINE` now appends to the headlines slot instead of being ignored**:
  scheduled runs pin their own engine set per slot, so the resolved
  `NEWS_ENGINE` value was discarded wholesale and the variable did nothing for
  every scheduled run. It is now additive and headlines-only (deduped) —
  `NEWS_ENGINE="webzio"` runs the defaults *plus* Webz.io. `trending` stays
  `hn`-only on purpose (topic-agnostic match-all), so extras never leak there.
- **RSS breadth**: `rss` now fetches every configured feed (it was capped at
  the first four, so expanding a preset past four feeds was a silent no-op),
  runs the feeds concurrently, and round-robins their items so the 12-candidate
  cap doesn't stack feed #1's stories and drop the rest. Requests carry an
  honest bot `User-Agent` — TechCrunch answers Cloudflare's default egress UA
  with 403 (verified live). Preset feeds expanded per domain: `tech` adds
  Ars Technica and TechCrunch; `finance` replaces the WSJ markets feed (no new
  item since Jan 2025) with BBC Business and CNBC Finance; `science` adds
  ScienceDaily and BBC Science; `health` gains MedicalXpress, ScienceDaily
  Health and STAT (BBC Health was rejected — nothing inside the 48h window).
- **Engine-failure severity in the audit log**: `engines_failed` claimed
  "digest built from the remaining engines" for every failure set, so a run
  that lost all backends read exactly like one that lost a single engine —
  which is why 95%-degraded headlines runs and fully-dead runs looked
  identical. The reason now carries `(partial)` or `(total)` (`total` when no
  candidates survived or every attempted engine failed), and the audit `extra`
  records `severity` next to the dead engine names and hints.
- **Safe (unflagged) moderation verdicts are no longer written to the audit
  log by default**: an unflagged message still stands in the group's own
  Telegram history, so an audit copy would duplicate a standing record and
  retain its text for 30 days with no operational need. The audit log now
  keeps only flagged rows (the sole record of a deleted message) plus
  errors, making the audit viewer a problems feed. `MODERATION_LOG_SAFE`
  (env) or the panel's *Log safe verdicts* toggle (`moderation_log_safe`)
  re-enables safe-verdict logging for a bounded window — e.g. to harvest
  clean training pairs via the audit CSV export — then off again.
- **Moderation prompt precision**: the default moderation prompt no longer
  flags messages that merely contain a link. The model must identify an
  actively harmful target (phishing page, malware download, scam, deceptive
  URL) before flagging; a legitimate URL to a well-known site or a GitHub
  repository is safe. This fixes the over-flagging of ordinary working links
  (e.g. `github.com`, `google.com`) that were deleted as "Suspicious link".

### Fixed

- **Dev-seed ignored the requested hour**: `runDigestFromHour` passed the chosen
  hour only to `resolveDigestType`, while `runDigest` recomputed the slot key
  from the wall clock — so seeding hour 9 at 13:00 reported `T09:headlines`,
  but the draft row was written as `T13:headlines`, and the endpoint's
  existing-slot pre-check tested a different key than the one written.
  `runDigest` now accepts the caller's local-time parts (defaulting to the live
  clock for the cron), so seed output matches the requested slot.
- **LlamaParse key name**: the digest config read `LLAMAINDEX_APIKEY` from the
  environment while every deployment (and `.dev.vars.example`) set
  `LLAMAINDEX_API_KEY`, so `llamaKey` was always empty and the PDF/document
  extraction path never ran. The secret is now read as `LLAMAINDEX_API_KEY`
  (rename it in `.dev.vars` / `wrangler secret` if you used the old spelling).
- **LLM failures now create a visible failed row in the digest panel**: the
  deep slot (and any digest slot) previously returned silently on an LLM
  HTTP error (e.g. `llm_error:503`) with no `digest_posts` row, so the panel
  had nothing to show or retry. A `status='failed'` row is now inserted with
  the error message and the HTTP response body (capped 300 chars) as detail.
- **Real LLM error cause surfaced in audit log and panel**: HTTP failures
  previously discarded the response body to `console.error` only; the audit
  log `extra` and the panel's failed-row display now carry the detail so the
  underlying provider error is visible without reading worker logs.
- **Retry guard for body-less failed rows**: retrying a failed row whose
  `body` is empty (an LLM generation failure, not a send failure) now
  returns a clear 409 message instead of sending an empty post to the
  channel. The user must discard the row and regenerate the slot.
- **Audit Details panel can show `extra` again**: `GET /api/logs` never
  selected the `extra` column, so every row's Details panel had nothing to
  render even though the data was stored (the provider error body, slot,
  failure kind). Longer machine strings now collapse behind a `show error` /
  `show raw` block instead of being dumped inline, and a model reply that is
  not valid JSON (e.g. `unparseable_digest (finish=length)`) is shown in the
  same collapsible viewer rather than as flat text. `extra.raw` is suppressed
  when it merely duplicates the already-rendered `llm_response`.
- **Generation failures no longer crowd Pending drafts**: a run whose LLM call
  failed produces no title and no body, so it has nothing to review, edit or
  retry. Those rows were removed from the drafts table (they remain in the
  audit log at `level: error`) and are summarised in a single line above it.
  Failed *sends*, which do have a body, keep Edit/Retry.
- **Empty model replies now carry the provider's `finish_reason`**: a 200 with
  no content normalized to a bare `llm_empty`, which is ambiguous —
  `finish=length` means the output was cut off by the token cap (raise
  `LLM_MAX_TOKENS`), while `finish=stop` means the provider ended normally yet
  sent nothing (an upstream fault). The reason is now returned as `detail`
  (`finish=<reason>`, or `finish=n/a`) and logged, matching how HTTP failures
  already carry the captured body. `classifyLlmFailure` uses it, so a
  truncated reply is `config` while a silent provider is `transient`.
- **Admin panel and worker root no longer answer "Method Not Allowed"**:
  `GET /admin` used to fall through to the webhook branch when
  `ADMIN_PANEL_TOKEN` was unset, surfacing a misleading `405` for a browser
  visit. The panel path now owns its namespace and returns an explicit
  `404` ("Admin panel disabled") when the token is missing, and a panel at
  e.g. `/admin` no longer swallows unrelated siblings such as `/adminish`.
  `GET /` now serves a small landing page that links to the panel (or
  explains how to enable it) instead of a bare `405`; Telegram's POST
  webhook deliveries are unaffected.
- **Digest tab failing with "Digest stats failed (500)"**: the stats route
  scans up to 200 published posts and loaded their reaction analytics with a
  single `digest_post_id IN (?,?,…)` query — one bound parameter per post.
  D1 caps bound parameters at 100 per statement, so the Digest tab broke
  permanently once the channel crossed 100 published digests. The lookup is
  now chunked below the cap, and the panel shows the server's actual error
  message instead of only the status code.

## [1.1.0] — 2026-09-20

### Added

- Runtime settings layer: a D1 `settings` table (migration `0007`) where an
  admin-panel override shadows the deploy-time env var of the same setting;
  deleting a row reverts to the env/default without redeploying.
- **Settings tab** in the admin panel (`?tab=settings`): flips the
  moderation master switch, fun-reply, and self-clean toggles live, with a
  source badge (override / env / default), a Reset-to-env button, and every
  change audit-logged (`setting_changed` / `setting_reset`).
- **Moderation master switch** (`ENABLE_MODERATION`, default on): when off,
  group messages pass through unmoderated and each pass-through is logged as
  `moderation_disabled` — the audit trail shows moderation was deliberately
  off, not broken.
- Cross-feature admin API: `GET /api/settings` (defs + effective values +
  source), `POST /api/settings` (validated upsert), `POST /api/settings/reset`
  (delete override). Writes are CSRF-checked; unlisted keys are rejected.
- Scheduled news digest: zero-key engines (Google News RSS incl. zh-CN,
  Hacker News incl. Ask-thread fallback, publisher RSS, arXiv, Hugging Face
  Papers, Semantic Scholar; Tavily/Exa/Jina Search when keyed) feed one LLM
  call per intraday slot (`headlines` / `trending` / `papers` / D1-sourced
  `deep`), posting Telegram-HTML digests to a channel on a `NEWS_SCHEDULE`
  (`9:headlines,12:trending,14:papers,21:deep` style). Domain presets
  (`tech` / `finance` / `science` / `health` / free-form `custom`) plus
  round-robin/random rotation, weekly/monthly rollups, per-slot token
  budgets, cross-run URL dedupe, and full-text archiving per item.
- Digest review console: drafts with a Telegram-HTML editor (live preview,
  save/restore/publish/discard, retry for failed sends), published history
  with reaction analytics (totals, sentiment, velocity, trend) and
  domain/type/slot/date filters, and live runtime settings (schedule,
  domain, topics, language, auto-publish, sponsor footer) without redeploying.
- `NEWS_GNEWS_LOCALE` override: Google News `hl/gl/ceid` locale params as an
  env var (comma list = one fetch per locale, merged + deduped). The locale
  was preset-fixed — `custom` shipped en-US only — so Arabic-language
  Google News sourcing previously required a code change.

### Changed

- **Normalized audit CSV export** (`export.csv`): the model's raw reply is no
  longer a single opaque JSON cell. It is parsed into atomic columns —
  `flag`, `llm_reason`, `fun_response`, and a `parse_status` quality signal
  (`json` / `json_in_prose` / `plain` / `empty`) — so the file can be filtered
  into a clean dataset with a single filter, while the lossless raw reply is
  kept as the last column (`llm_response_raw`). The file now starts with a
  UTF-8 BOM so spreadsheet apps render non-ASCII content correctly.
- **Deep-slot posts are no longer truncated mid-sentence**: the deep prompt
  invites ~5000-char posts, but every slot shared a 3900-char sanitize cap.
  The deep slot now keeps up to `DIGEST_DEEP_BODY_LIMIT` (default `7900`,
  env or panel-settable; all other slots keep 3900) and the chunked sender
  handles the longer body.
- Candidate selection interleaves per engine instead of a global score sort:
  each engine's candidates keep their internal score order and the prompt
  pool fills one item per engine per round (cap unchanged), so scored
  engines (HN points, HF/S2 citations) no longer crowd unscored engines
  (gnews, publisher RSS, Tavily/Exa/Jina) out of the 12-candidate pool.
  Engines that fail or lack a required key contribute nothing and drop out
  naturally; skipped-by-configuration engines surface as an
  `engines_not_configured` audit entry with a set-this-variable hint.
- **Sponsor footer supports named links**: the footer is sanitized with the
  same tag allowlist as post bodies (b/i/u/s/a/code/pre/blockquote,
  http(s)/tg hrefs) instead of fully escaped, so the `digest_sponsor`
  setting accepts inline HTML like
  `Brought to you by <a href="https://…">Name</a>`. Plain text still works;
  markdown `[text](url)` is not interpreted. The footer is appended at send
  time only — stored draft bodies never contain it, and appending the
  identical footer twice is a no-op — so panel publish/retry can no longer
  double the sponsor line.

### Fixed

- Audit table `error`-level badge rendered as a bloated blob: the generic
  page-error rule (`.error`, 20px padding) overrode the pill badge. Renamed
  the row rule to `.row-error`; level badges (`info`, `debug`, `warn`,
  `error`, …) all render as pills now.
- Digest domain rotation ignored the panel's `digest_domain` override: the
  rotation pick read only the env var, so a panel-set `round-robin`/`random`
  engaged the rotation block but pinned every slot to the env preset. The
  pick now uses the settings-layer-resolved domain (panel override wins;
  blank falls through to env).

### Deployment notes

- Apply migration `0007_app_settings.sql` after deploying
  (`npx wrangler d1 migrations apply <db> --remote`). The code degrades
  gracefully (fail-open) if the table is missing, but the Settings tab will
  not persist overrides until the migration is applied.
- Digest migrations `0007_digest_posts.sql`, `0008_digest_extracted_text.sql`,
  `0009_digest_items_post_index.sql` ride the same command (all idempotent).
- Digest Telegram setup: promote the bot in the target channel (Post
  Messages), set `NEWS_TARGET_CHAT_ID`, and for reaction analytics
  re-register the webhook with reaction updates
  (`npm run set-webhook -- --reactions`).

## [1.0.0] — 2026-09-13

Initial release of Modflare — a serverless Telegram moderation bot on
Cloudflare Workers, powered by any OpenAI-compatible LLM.

### Added

- Group moderation during a configurable night-hours window
  (`TIMEZONE` / `START_HOUR` / `END_HOUR`, cross-midnight and 24h supported).
- LLM verdicts for text and image messages with a fail-open policy: errors,
  timeouts, and unparseable replies never delete a message.
- Product-hosted video deletion policy (videos removed by rule, no LLM cost).
- Optional kind/harmless fun reply after a flagged deletion, with language and
  dialect control (`ENABLE_FUNRESPONSE`, `FUNRESPONSE_LANGUAGE`,
  `FUNRESPONSE_DIALECT`).
- Message filter (`PROCESS_MODE`): all / media / links / media-links to save
  LLM tokens.
- Chat whitelist (`ALLOWED_GROUP_IDS`) and admin exemptions with local
  matching (`ADMIN_USERNAMES` / `ADMIN_USER_IDS`, no API round-trip).
- Bot-message self-clean: messages the bot posts are tracked and deleted
  after a TTL (`ENABLE_SELF_CLEAN`, `SELF_CLEAN_TTL_MINUTES`).
- Structured audit log in D1: level-filtered, retention-pruned, FTS-searchable
  (`LOG_LEVEL`, `LOG_RETENTION_DAYS`, `LOG_ENABLED`).
- Admin panel: token login (HMAC-signed cookie), filterable and sortable audit
  viewer, inline details, CSV export, and a self-clean queue tab
  (`ADMIN_PANEL_TOKEN`, `ADMIN_PANEL_PATH`).
- Cron housekeeping: self-clean sweep every 10 minutes and daily audit prune.
- Modular worker structure: `core/` (telegram client, LLM client, audit
  logger, feature-manifest router, admin shell, config/time helpers),
  `features/` (moderation), `shared/` (bot-message self-clean).
- Unit test suite (vitest) covering config parsing, timezone gating, telegram
  client parsing, the LLM client contract, manifest dispatch, tolerant
  moderation parsing, link detection, and the video policy.
- CI workflow: typecheck + unit tests on every push and pull request
  (Node 24).

### Deployment notes (initial setup)

- Create a D1 database and apply migrations `0001`–`0006`
  (`npx wrangler d1 migrations apply <db> --remote`).
- Set secrets: `BOT_TOKEN`, `OPENAI_API_KEY`; optionally
  `WEBHOOK_SECRET_TOKEN` and `ADMIN_PANEL_TOKEN` (the admin panel is disabled
  unless the token is set).
- Cron triggers: `*/10 * * * *` (self-clean) and `0 4 * * *` (audit prune).
- Register the webhook with `scripts/set-webhook.mjs` after the first deploy.
- See the README quick start for the full end-to-end setup.
