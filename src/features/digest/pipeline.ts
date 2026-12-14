/**
 * Digest pipeline: prompt assembly, LLM call, tolerant JSON parse, slot
 * idempotency, the cron gate (daily/weekly/monthly), reaction capture, and
 * retention pruning. Delivery/transport live in core; source engines in
 * shared/sources.
 */

import { envBool, envList } from '../../core/config';
import { makeLogger } from '../../core/logger';
import type { AuditLogger } from '../../core/logger';
import { loadSettingOverrides } from '../../core/settings';
import { chatCompletion, classifyLlmFailure } from '../../core/llm';
import { fetchWithTimeout } from '../../core/fetch';
import {
  sendMessageDetailed,
  notifyAdmins,
  getChatMemberCount,
} from '../../core/telegram';
import type { SendResult } from '../../core/telegram';
import type { Env, TelegramUpdate } from '../../core/types';
import { sanitizeTelegramHtml, normalizeBreaks } from '../../shared/telegram-html';
import {
  gatherSourcesDetailed,
  describeEngineFailures,
  describeEngineSkips,
  extractArticleText,
  extractViaJina,
  extractViaLlamaParse,
  domainOf,
  sha256Hex,
  normalizeUrl,
} from '../../shared/sources';
import type { DigestCandidate } from '../../shared/sources';
import {
  resolveDigestConfig,
  resolveDigestEnabled,
  isRotationDomain,
  DIGEST_DEEP_BODY_LIMIT,
  ROTATION_PRESETS,
  parseSchedule,
  hasSchedule,
  rollupHourFromSchedule,
  slotForTag,
  effectiveSchedule,
} from './config';
import type { DigestContentType, SlotConfig, SlotTag } from './config';
import type { DigestConfig } from './config';
import { digestAdminRoutes } from './admin';

/* ------------------------------------------------------------------ */
/* LLM: prompt + call + tolerant parse                                 */
/* ------------------------------------------------------------------ */

interface DigestLlmResult {
  title: string;
  post: string;
  items: { url: string; title: string }[];
}

function langHint(cfg: DigestConfig): string {
  return cfg.dialect
    ? `${cfg.language} (dialect: ${cfg.dialect})`
    : cfg.language;
}

export function buildDailyPrompt(cfg: DigestConfig, candidates: DigestCandidate[]): string {
  // Papers runs used to share the news prompt, whose "1-2 sentence factual
  // summary" rule compressed each abstract into a single dense mechanism clause:
  // the post named the method and dropped the result, so a general reader got
  // jargon and nothing to remember (audited 81 published papers posts, Dec 2026
  // — 1,525 chars avg, ~310 per item, one sentence each).
  const papers = cfg.mode === 'papers';
  const lines = [
    papers
      ? `You are the editor of a professional technology digest channel on Telegram, writing the PAPERS edition for readers who are smart but work outside this field.`
      : `You are the editor of a professional technology digest channel on Telegram.`,
    `You receive JSON candidates from the last 24-48h (fields: n, tag, title, source, url, date, snippet).`,
    `Select the ${cfg.maxItems} most significant, distinct items (prefer trending signals; skip minor news and near-duplicates).`,
    `Write the final post as Telegram HTML:`,
    `- First line: 📰 <b>a headline for today's digest</b>`,
    papers
      ? `- Then for each selected paper, one block: • <b>the paper title, translated into ${langHint(cfg)} (keep model, benchmark and method names in Latin script; a short question is fine when it makes the idea clearer)</b> — then 3-4 short sentences, aiming for 420-580 characters and never exceeding 650: first the problem or idea in plain words, anchored by ONE short everyday analogy (a concrete situation from ordinary life) that maps exactly to the idea — if no exact analogy exists, skip it rather than force a wrong one, and never let the analogy replace the result or introduce a claim the paper does not make; then what the researchers actually built or tested; then the single most concrete result (quote its number, percentage or factor whenever the candidate contains one); and finally why it matters outside the lab. Never describe a method without saying what it achieved; gloss any unavoidable technical term in at most five words in parentheses; never invent a number the candidate does not have — if it has none, say what changes in practice instead. Append the source INLINE at the end of the same line in italic: <a href="s{n}"><i>{source}</i></a> where {n} is that item's candidate number and {source} is its source name. Never put the source on a separate line.`
      : `- Then for each selected item, one block: • <b>item title</b> — a 1-2 sentence factual, professional summary (no hype, no invented facts), with the source appended INLINE at the end of the same line in italic: <a href="s{n}"><i>{source}</i></a> where {n} is that item's candidate number and {source} is its source name. Never put the source on a separate line.`,
    `- End with a line: — · {n} sources`,
    `Separate the title line, each item block, and the closing line with exactly one blank line.`,
    ...(papers
      ? [
          `Aim for 2,400-3,300 characters for the whole post when you select five papers: longer per item than a news digest, still one screen.`,
        ]
      : []),
    `Write ONLY in ${langHint(cfg)}; candidates may be in English, Chinese, or Arabic — always output in ${langHint(cfg)}.`,
    `Use only these Telegram HTML tags: <b> <i> <u> <s> <a href="s{n}"> <code> <blockquote>. Escape & < > in visible text.`,
    `Hard cap: 3500 characters. Never add items that are not in the candidate list.`,
    ``,
    `IMPORTANT: every link href MUST be exactly href="s{n}" using the candidate number — NEVER write full URLs anywhere in your response. The server replaces s{n} with the real URL.`,
    `Respond with ONLY a JSON object: {"title": "...", "post": "...", "items": [{"n": 1, "title": "..."}]}`,
    `where "items" lists the candidate numbers and titles you selected, in order.`,
    ``,
    `CANDIDATES:`,
    JSON.stringify(
      candidates.map((c, i) => ({
        n: i + 1,
        tag: c.tag,
        title: c.title,
        source: c.source,
        url: c.url,
        date: c.date,
        snippet: c.snippet,
      })),
    ),
  ];
  return lines.join('\n');
}

/**
 * Deep-dive prompt — the richer-prompt variant for `deep` slots. Input is
 * today's already-published items, optionally carrying the full extracted
 * article text. Analytical, longer-form, but bound to the same source contract:
 * s{n} references only, no invented facts beyond what the snippet/title gives.
 */
export function buildDeepPrompt(cfg: DigestConfig, items: DigestCandidate[]): string {
  const lines = [
    `You are the editor writing the DEEP-DIVE edition of a professional technology digest channel on Telegram.`,
    `You receive items ALREADY published in today's headlines digest; some include the full extracted article text (field snippet) — analyze from it, never invent beyond it.`,
    `Write the post as Telegram HTML:`,
    `- First line: 🔍 <b>a deep-dive headline for today's digest</b>`,
    `- Then for each significant item: • <b>item title</b> — 3-5 sentences of professional analysis: what happened, why it matters now, and concrete implications. Append the source INLINE at the end of the same line in italic: <a href="s{n}"><i>{source}</i></a> where {n} is that item's number and {source} is its source name. Never put the source on a separate line.`,
    `- End with one short synthesis paragraph (2-4 sentences): the common thread across today's items — no new items.`,
    `Separate the headline, each item, and the synthesis with exactly one blank line.`,
    `Write ONLY in ${langHint(cfg)}; items may be in English, Chinese, or Arabic — always output in ${langHint(cfg)}.`,
    `Use only these Telegram HTML tags: <b> <i> <u> <s> <a href="s{n}"> <code> <blockquote>. Escape & < > in visible text.`,
    `Hard cap: 5000 characters. Never add items that are not in the list. If an item has no snippet, analyze from the title only — never fabricate details.`,
    ``,
    `IMPORTANT: every link href MUST be exactly href="s{n}" using the item number — NEVER write full URLs anywhere in your response. The server replaces s{n} with the real URL.`,
    `Respond with ONLY a JSON object: {"title": "...", "post": "...", "items": [{"n": 1, "title": "..."}]}`,
    `where "items" lists the item numbers and titles you covered, in order.`,
    ``,
    `TODAY'S PUBLISHED ITEMS:`,
    JSON.stringify(
      items.map((c, i) => ({
        n: i + 1,
        title: c.title,
        source: c.source,
        url: c.url,
        snippet: c.snippet,
      })),
    ),
  ];
  return lines.join('\n');
}

function buildHistoryPrompt(
  cfg: DigestConfig,
  type: 'weekly' | 'monthly',
  rows: { title: string; url: string; source: string; reactions: number | null }[],
): string {
  const period = type === 'weekly' ? 'week' : 'month';
  return [
    `You are the editor of a professional technology digest channel on Telegram.`,
    `Build the ${period}ly roundup from items ALREADY published in daily digests during the past ${period}.`,
    `Fields: n, title, source, url, reactions (audience 👍 signal). Pick the top ${type === 'weekly' ? 5 : 10} by significance + reactions, group into 1-3 short themes, and note the biggest story.`,
    `Write the post as Telegram HTML in ${langHint(cfg)}:`,
    `- First line: ${type === 'weekly' ? '🗓' : '📆'} <b>${period} roundup headline</b>`,
    `- Themes as short <b>theme</b> lines with 1-line items (title, then the source appended inline in italic: <a href="s{n}"><i>{source}</i></a> where {n} is the item's number)`,
    `- End with: — · top pick: <the biggest story title>`,
    `Separate the headline, each theme line, and the closing line with exactly one blank line.`,
    `Use only tags <b> <i> <a href="s{n}"> <blockquote>. Hard cap 3500 characters.`,
    `IMPORTANT: link hrefs MUST be exactly href="s{n}" — NEVER write full URLs anywhere in your response. The server replaces s{n} with the real URL.`,
    `Respond ONLY with JSON {"title","post","items":[{"n":1,"title":"..."}]}.`,
    ``,
    `ITEMS:`,
    JSON.stringify(rows.map((r, i) => ({ n: i + 1, ...r }))),
  ].join('\n');
}

/** Extract the first balanced JSON object from raw LLM text. */
function extractJsonObject(raw: string): Record<string, unknown> | null {
  const stripped = raw.replace(/```json|```/g, '').trim();
  const start = stripped.indexOf('{');
  if (start < 0) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < stripped.length; i++) {
    const ch = stripped[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        try {
          return JSON.parse(stripped.slice(start, i + 1)) as Record<string, unknown>;
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

async function digestChat(
  cfg: DigestConfig,
  userPrompt: string,
): Promise<
  | { ok: true; raw: string; finishReason?: string }
  | { ok: false; error: string; detail?: string }
> {
  if (!cfg.llm.baseUrl || !cfg.llm.apiKey) {
    return { ok: false, error: 'digest LLM not configured' };
  }
  return chatCompletion(cfg.llm, [
    {
      role: 'system',
      content:
        'You are a professional, concise digest editor. You never invent facts and you always answer with valid JSON only.',
    },
    { role: 'user', content: userPrompt },
  ]);
}

function parseDigestResult(
  raw: string,
  candidates: DigestCandidate[],
): DigestLlmResult | null {
  const obj = extractJsonObject(raw);
  if (!obj) return null;
  const title = typeof obj.title === 'string' ? obj.title.trim() : '';
  let post = typeof obj.post === 'string' ? obj.post.trim() : '';
  if (!title || !post) return null;

  // The model references candidates by number (href="s{n}" + items[].n) and
  // never echoes full URLs — keeps output under the token cap and prevents
  // URL corruption. Resolve the placeholders server-side; unknown refs are
  // unwrapped (their text survives). Legacy full-URL items are still accepted.
  const byN = new Map<number, DigestCandidate>();
  candidates.forEach((c, i) => byN.set(i + 1, c));
  const knownUrl = (url: string) => candidates.some((c) => c.url === url);

  const items: { url: string; title: string }[] = [];
  if (Array.isArray(obj.items)) {
    for (const it of obj.items as { n?: unknown; url?: unknown; title?: unknown }[]) {
      const n = typeof it?.n === 'number' ? it.n : Number(it?.n);
      const url = byN.get(n)?.url ?? (typeof it?.url === 'string' ? it.url : '');
      if (url && knownUrl(url)) {
        items.push({
          url,
          title: typeof it?.title === 'string' ? it.title : '',
        });
      }
    }
  }

  post = post.replace(
    /<a\s+href=["']s(\d+)["']\s*>([\s\S]*?)<\/a>/gi,
    (_m, num: string, text: string) => {
      const c = byN.get(Number(num));
      return c ? `<a href="${c.url}">${text}</a>` : text;
    },
  );

  return { title, post, items };
}


/* ------------------------------------------------------------------ */
/* Slot computation (TIMEZONE-aware)                                   */
/* ------------------------------------------------------------------ */

/** Local-calendar parts (date/hour/weekday/day) for the worker's TIMEZONE.
 *  Exported so the dev-seed endpoint can default to "the hour a cron tick
 *  right now would run". */
export function localParts(tz: string, now = new Date()): {
  date: string;
  hour: number;
  weekday: number; // 0=Sunday..6=Saturday
  day: number;
} {
  const dtf = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hourCycle: 'h23',
    weekday: 'short',
  });
  const get = (t: string) =>
    dtf.formatToParts(now).find((p) => p.type === t)?.value ?? '';
  const weekdays = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  return {
    date: `${get('year')}-${get('month')}-${get('day')}`,
    hour: Number(get('hour')) || 0,
    weekday: Math.max(0, weekdays.indexOf(get('weekday'))),
    day: Number(get('day')) || 1,
  };
}

/** ISO-8601 week number for a "YYYY-MM-DD" date string. */
function isoWeek(dateStr: string): string {
  const [y, m, d] = dateStr.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d));
  const dayNum = (t.getUTCDay() + 6) % 7; // Mon=0..Sun=6
  t.setUTCDate(t.getUTCDate() - dayNum + 3); // nearest Thursday
  const firstThursday = new Date(Date.UTC(t.getUTCFullYear(), 0, 4));
  const fDayNum = (firstThursday.getUTCDay() + 6) % 7;
  firstThursday.setUTCDate(firstThursday.getUTCDate() - fDayNum + 3);
  const week =
    1 + Math.round((t.getTime() - firstThursday.getTime()) / (7 * 24 * 3600 * 1000));
  return `${t.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}

export function computeSlotKey(
  type: DigestContentType,
  lp: { date: string; hour: number },
  /** Intraday slot tag — appended so same-day slots don't collide. */
  tag?: string,
): string {
  const hh = String(lp.hour).padStart(2, '0');
  if (type === 'weekly') return `weekly-${isoWeek(lp.date)}`;
  if (type === 'monthly') return `monthly-${lp.date.slice(0, 7)}`;
  return tag ? `${lp.date}T${hh}:${tag}` : `${lp.date}T${hh}`;
}

/* ------------------------------------------------------------------ */
/* D1 helpers                                                          */
/* ------------------------------------------------------------------ */


interface SlotRow {
  id: number;
  status: string;
}

async function findSlotRow(
  db: D1Database,
  slotKey: string,
  chatId: string,
): Promise<SlotRow | null> {
  const res = await db
    .prepare('SELECT id, status FROM digest_posts WHERE slot_key = ? AND target_chat_id = ?')
    .bind(slotKey, chatId)
    .first<SlotRow>();
  return res ?? null;
}

async function publishedUrlHashes(db: D1Database): Promise<Set<string>> {
  // Newest-first: when the registry outgrows the cap, ancient hashes (whose
  // stories are long stale) fall off — not an arbitrary slice.
  const res = await db.prepare('SELECT url_hash FROM digest_items ORDER BY id DESC LIMIT 20000').all<{
    url_hash: string;
  }>();
  return new Set((res.results ?? []).map((r) => r.url_hash));
}

interface HistoryRow {
  url: string;
  title: string;
  source: string;
  reactions: number | null;
}

async function loadHistory(
  db: D1Database,
  chatId: string,
  days: number,
): Promise<HistoryRow[]> {
  const since = new Date(Date.now() - days * 24 * 3600 * 1000).toISOString();
  const res = await db
    .prepare(
      `SELECT di.url, di.title, di.source,
              (SELECT s.value FROM digest_post_stats s
                WHERE s.digest_post_id = dp.id AND s.metric = 'reactions'
                ORDER BY s.captured_at DESC LIMIT 1) AS reactions
       FROM digest_items di
       JOIN digest_posts dp ON dp.id = di.digest_post_id
       WHERE di.published_at >= ? AND dp.target_chat_id = ?
       ORDER BY reactions DESC, di.published_at DESC
       LIMIT 15`,
    )
    .bind(since, chatId)
    .all<HistoryRow>();
  return res.results ?? [];
}

/** Stored domain for a post: rollups synthesize cross-domain history, so
 *  only daily runs carry a domain label (a rotation-picked label on a
 *  weekly/monthly post is actively misleading; review 1, P2-19). Deep slots
 *  under rotation are likewise unlabeled — they analyze the whole day, not
 *  a domain (fixed-domain deploys keep their label). */
export function postDomainFor(
  cfg: DigestConfig,
  type: DigestContentType,
  tag?: SlotTag,
): string | null {
  if (type !== 'daily') return null;
  if (tag === 'deep' && cfg.rotation) return null;
  return cfg.effectiveDomain;
}

/* ------------------------------------------------------------------ */
/* Pipeline                                                            */
/* ------------------------------------------------------------------ */

/**
 * RTL line marks: for output languages like Arabic, prepend U+200F (RLM) to
 * every line that contains RTL characters so Telegram renders the paragraph
 * right-to-left even when the line mixes in English titles or URLs. Pure
 * left-to-right lines are left untouched (content-based detection — no
 * language flag needed). Applied after sanitize so drafts, published posts,
 * and the editor preview render identically.
 */
const RTL_CHAR_RE = /[\u0591-\u07FF\u08A0-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/;

export function applyRtlMarks(body: string): string {
  return body
    .split('\n')
    .map((line) => (RTL_CHAR_RE.test(line) ? '\u200F' + line : line))
    .join('\n');
}

/* ------------------------------------------------------------------ */
/* Domain rotation (plan §23.1)                                        */
/* ------------------------------------------------------------------ */

/**
 * Resolve the effective domain for the slot when the configured domain holds
 * a rotation strategy. Random is key-hashed (fully slot-deterministic);
 * round-robin is cursor-based — stable across a retry of the same failed slot
 * as long as no other daily row lands in between:
 *   round-robin: cursor = count of attempted daily slots % presets
 *   random:      stable hash of the slot key
 * Returns the configured value unchanged for fixed presets.
 *
 * `configuredDomain` must carry the settings-layer-resolved value (cfg.domain,
 * which honors digest_domain overrides). Falling back to the raw env var here
 * silently pinned every slot to env's fixed preset when the panel set a
 * strategy — the rotation block engaged from the override but the pick did not.
 */
export async function resolveSlotDomain(
  env: Env,
  db: D1Database,
  slotKey: string,
  /** Scope the round-robin cursor to one channel (multi-chat future-proof;
   *  omitted = global cursor, the historical behavior). */
  chatId?: string,
  /** Effective configured domain (preset name or rotation strategy).
   *  Defaults to the raw env var for callers without a resolved config. */
  configuredDomain?: string,
): Promise<string> {
  const configured = (configuredDomain ?? (env.NEWS_DOMAIN || 'tech')).trim();
  if (!isRotationDomain(configured)) return configured;
  const presets = ROTATION_PRESETS;
  if ((configured || '').toLowerCase() === 'random') {
    let h = 0;
    for (let i = 0; i < slotKey.length; i++) h = (h * 31 + slotKey.charCodeAt(i)) | 0;
    return presets[Math.abs(h) % presets.length];
  }
  const binds: (string | number)[] = [];
  let chatFilter = '';
  if (chatId) {
    chatFilter = ' AND target_chat_id = ?';
    binds.push(chatId);
  }
  const res = await db
    .prepare(
      `SELECT COUNT(*) AS c FROM digest_posts WHERE type = 'daily'
       AND status IN ('draft','published')${chatFilter}
       AND slot_key NOT LIKE '%:deep'`,
    )
    .bind(...binds)
    .first<{ c: number }>();
  const attempted = Number(res?.c ?? 0);
  return presets[attempted % presets.length];
}

/** Pin a slot's engines + mode + topic override + LLM token budget onto the
 *  resolved config. Applied before rotation (engines must survive the domain
 *  rebuild) and re-applied after it (resolveDigestConfig resets everything).
 *
 *  `extraEngines` is NEWS_ENGINE, and it is ADDITIVE for the headlines slot
 *  only: the slot's engine list used to replace the resolved one wholesale, so
 *  NEWS_ENGINE was dead config for every scheduled run and an opt-in engine
 *  (e.g. `webzio`) could never be reached. Trending stays hn-only by design
 *  (topic-agnostic match-all — see SlotConfig.topics), so it never inherits
 *  extras; papers/deep declare their own engines. */
export function applySlotOverride(
  cfg: DigestConfig,
  slot: SlotConfig,
  extraEngines: string[] = [],
): DigestConfig {
  const newsEngines =
    slot.tag === 'headlines' && extraEngines.length
      ? [...new Set([...slot.newsEngines, ...extraEngines])]
      : slot.newsEngines;
  return {
    ...cfg,
    mode: slot.mode,
    newsEngines,
    scholarEngines: slot.scholarEngines,
    ...(slot.topics !== undefined ? { topics: slot.topics } : {}),
    ...(slot.maxTokens !== undefined
      ? { llm: { ...cfg.llm, maxTokens: slot.maxTokens } }
      : {}),
  };
}

/**
 * Deep slot source: today's already-published items, richest-first. Reads the
 * D1 archive instead of gathering — deep content must not re-fetch intraday
 * (cost principle: the full text was already captured at publish time and
 * lives in digest_items.extracted_text). Items without archived text still
 * appear (title/source only) so the LLM can decide what it can responsibly
 * analyze; fabricated detail is forbidden by the prompt.
 */
async function loadDeepSource(
  db: D1Database,
  cfg: DigestConfig,
  date: string,
): Promise<DigestCandidate[]> {
  const res = await db
    .prepare(
      `SELECT di.url, di.title, di.source, di.extracted_text
       FROM digest_items di JOIN digest_posts dp ON di.digest_post_id = dp.id
       WHERE dp.target_chat_id = ? AND dp.status = 'published'
         AND dp.slot_key LIKE ? || 'T%' AND dp.slot_key NOT LIKE '%:deep'
       ORDER BY (di.extracted_text IS NULL), dp.run_at DESC
       LIMIT 10`,
    )
    .bind(
      cfg.targetChatId,
      date,
    )
    .all<{ url: string; title: string; source: string; extracted_text: string | null }>();
  return (res.results ?? []).map((r) => ({
    tag: 'headlines' as const,
    title: r.title,
    url: r.url,
    source: r.source,
    snippet: r.extracted_text ?? undefined,
  }));
}

/** Sanitize the LLM post body, normalize breaks, apply RTL marks, then append
 *  the sponsor footer is NOT part of the stored body — appendSponsor() adds
 *  it at send time only, so the stored body, the editor and the preview never
 *  bake the footer in and the panel publish/retry path can never double it.
 *  The sanitize cap is slot-aware: the deep prompt invites up to 5000 chars,
 *  so the shared 3900 default used to chop deep posts mid-sentence — deep
 *  gets deepLimit (cfg.deepBodyLimit: DIGEST_DEEP_BODY_LIMIT env /
 *  digest_deep_body_limit override, default 7900 — sendMessageDetailed
 *  chunks the send, so it copes); every other slot keeps the 3900
 *  single-post default. */
export function buildPostBody(
  post: string,
  tag: SlotTag | undefined,
  deepLimit: number = DIGEST_DEEP_BODY_LIMIT,
): string {
  const limit = tag === 'deep' ? deepLimit : 3900;
  return applyRtlMarks(normalizeBreaks(sanitizeTelegramHtml(post, limit)));
}

/** Append the allowlist-sanitized sponsor footer (send time only, never
 *  stored — see buildPostBody). Sanitized with the same allowlist as post
 *  bodies, not fully escaped, so the admin can set a named link:
 *  <a href="https://…">Name</a>. The field is admin-only; hrefs stay
 *  scheme-restricted (http(s)/tg), unknown tags are unwrapped, stray
 *  entities escaped, and the small cap keeps it a footer. Markdown
 *  [text](url) is NOT interpreted (bodies are Telegram HTML). Idempotent:
 *  a body that already ends with the identical footer is left alone, so a
 *  retry or re-publish can never double the line. */
export function appendSponsor(body: string, sponsorText?: string | null): string {
  if (!sponsorText) return body;
  const suffix = `\n\n<i>${sanitizeTelegramHtml(sponsorText, 200)}</i>`;
  return body.endsWith(suffix) ? body : body + suffix;
}

export async function runDigest(
  env: Env,
  cfg: DigestConfig,
  type: DigestContentType,
  logger: AuditLogger,
  /** Intraday slot override — replaces the engines/mode for this run and
   *  tags the slot key so same-day slots don't collide. */
  slot?: SlotConfig,
  /** Runtime settings overrides (D1) — must survive the rotation rebuild
   *  below (review 1, P1-4: the rebuild silently fell back to env). */
  overrides: Record<string, string> = {},
  /** Dev-seed forces draft mode regardless of NEWS_AUTO_PUBLISH — applied
   *  AFTER the rotation rebuild so the rebuild can't clobber it (a seed
   *  must never publish to the channel; review 1, P0-2). */
  forceDraft = false,
  /** Dev-seed pins the local-time parts (notably the chosen hour) so the slot
   *  key written here matches the one runDigestFromHour reports and pre-checks.
   *  Without it the wall clock wins and a seed for hour X lands on the current
   *  hour's different slot. Defaults to the live local time for the cron. */
  lpOverride?: ReturnType<typeof localParts>,
): Promise<void> {
  const db = env.DB;
  if (!db || !cfg.targetChatId) {
    await logger.error('news_error', { reason: 'digest requires DB and NEWS_TARGET_CHAT_ID' });
    return;
  }
  const lp = lpOverride ?? localParts(env.TIMEZONE);
  const slotKey = computeSlotKey(type, lp, slot?.tag);
  const now = new Date().toISOString();

  // Intraday slot: pin the engines + mode + token budget to the slot's tag.
  // Applied before rotation so the per-tag engine set survives the domain pick
  // below. NEWS_ENGINE rides along as extras (additive on headlines).
  const extraEngines = envList(env.NEWS_ENGINE);
  if (slot) cfg = applySlotOverride(cfg, slot, extraEngines);

  // Rotation: the gate resolves a placeholder cfg; decide this slot's real
  // domain first, then rebuild the config from the effective preset so the
  // topics/engines/locale all match what actually runs. cfg.effectiveDomain
  // (not cfg.domain) is what gets stored in digest_posts.domain. Re-apply the
  // slot engine/mode override afterwards since resolveDigestConfig rebuilds them.
  // Deep slots opt out entirely: they analyze the day's published items
  // (whatever domains the day produced), so a rotation pick would be a
  // fiction — no rebuild, no cursor turn consumed, NULL domain label.
  if (cfg.rotation && slot?.tag !== 'deep') {
    const picked = await resolveSlotDomain(env, db, slotKey, cfg.targetChatId, cfg.domain);
    cfg = resolveDigestConfig(env, picked, overrides);
    if (slot) cfg = applySlotOverride(cfg, slot, extraEngines);
  }
  if (forceDraft) cfg = { ...cfg, autoPublish: false };

  // Idempotency: same slot + chat already attempted → no-op.
  const existing = await findSlotRow(db, slotKey, cfg.targetChatId);
  if (existing) {
    await logger.debug('news_skipped', {
      chat_id: Number(cfg.targetChatId),
      decision: 'skip',
      reason: `already_${existing.status}`,
      extra: { slot: slotKey, type },
    });
    return;
  }

  await logger.debug('news_run_started', {
    chat_id: Number(cfg.targetChatId),
    extra: { slot: slotKey, type, domain: postDomainFor(cfg, type, slot?.tag), mode: cfg.mode },
  });

  // Custom-domain guard: `custom` ships no topics of its own — without
  // NEWS_TOPICS the keyword engines run match-all mush. Warn (don't fail:
  // the trending slot is deliberately topic-agnostic, and scholar engines
  // degrade gracefully on their own).
  if (
    cfg.domain === 'custom' &&
    cfg.topics.length === 0 &&
    slot?.topics === undefined &&
    slot?.tag !== 'deep'
  ) {
    await logger.warn('news_warning', {
      chat_id: Number(cfg.targetChatId),
      decision: 'warn',
      reason: 'custom_no_topics',
      extra: { slot: slotKey, type },
    });
  }

  // Gather: fresh engines, or D1 history for weekly/monthly.
  let candidates: DigestCandidate[] = [];
  let historyCandidates: DigestCandidate[] = [];
  let prompt = '';
  // Raw engine/extraction text per URL, captured verbatim before the LLM sees
  // the candidates. Populated only when NEWS_FETCH_FULLTEXT drives an extract;
  // looked up when archiving selected items in digest_items.extracted_text.
  const extractedByUrl = new Map<string, string>();
  if (type === 'daily' || type === 'weekly' || type === 'monthly') {
    if (type !== 'daily') {
      const rows = await loadHistory(
        db,
        cfg.targetChatId,
        type === 'weekly' ? 7 : 30,
      );
      if (rows.length < 3) {
        // Too little history for a real roundup — skip instead of gathering
        // fresh sources into a post mislabeled as a rollup (review 1, P1-7).
        await logger.info('news_skipped', {
          chat_id: Number(cfg.targetChatId),
          decision: 'skip',
          reason: 'history_too_short',
          extra: { slot: slotKey, type, rows: rows.length },
        });
        return;
      }
      historyCandidates = rows.map((r) => ({
        tag: 'headlines' as const,
        title: r.title,
        url: r.url,
        source: r.source,
      }));
      prompt = buildHistoryPrompt(
        cfg,
        type,
        rows.map((r) => ({
          title: r.title,
          url: r.url,
          source: r.source,
          reactions: r.reactions,
        })),
      );
    }
    if (slot?.tag === 'deep') {
      // Deep-dive slot: analyze today's already-published items from the D1
      // archive (richest extracted_text first). No engines, no fetching, no
      // dedupe pass — everything here is already in the registry by
      // construction, and re-inserting hits INSERT OR IGNORE (no-op).
      candidates = await loadDeepSource(db, cfg, lp.date);
      if (!candidates.length) {
        await logger.info('news_skipped', {
          chat_id: Number(cfg.targetChatId),
          decision: 'skip',
          reason: 'deep_no_source',
          extra: { slot: slotKey, type },
        });
        return;
      }
      prompt = buildDeepPrompt(cfg, candidates);
    } else if (!prompt) {
      const gathered = await gatherSourcesDetailed(cfg);
      // Partial backend failure used to degrade silently — name the dead
      // engines in the audit trail with per-engine hints (plan §10). Severity
      // separates "one engine died" from "nothing survived", which the flat
      // reason string could not express.
      if (gathered.failures.length) {
        const attempted =
          cfg.newsEngines.length +
          (cfg.mode !== 'news' ? cfg.scholarEngines.length : 0) -
          gathered.skipped.length;
        const report = describeEngineFailures(
          gathered.failures,
          gathered.candidates.length,
          attempted,
        );
        await logger.warn('news_warning', {
          chat_id: Number(cfg.targetChatId),
          decision: 'warn',
          reason: report.reason,
          extra: {
            slot: slotKey,
            type,
            engines: gathered.failures,
            severity: report.severity,
            hint: report.hint,
          },
        });
      }
      // Not-configured engines are healthy-but-dormant (missing key / no
      // feeds / no categories). One info per run — configuration status, not
      // a failure — so a dormant paid engine is visible instead of silently
      // absent (review 2: not-configured visibility).
      if (gathered.skipped.length) {
        const report = describeEngineSkips(gathered.skipped);
        await logger.info('news_info', {
          chat_id: Number(cfg.targetChatId),
          decision: 'info',
          reason: report.reason,
          extra: {
            slot: slotKey,
            type,
            engines: gathered.skipped,
            hint: report.hint,
          },
        });
      }
      candidates = gathered.candidates;
      if (!candidates.length) {
        await logger.warn('news_skipped', {
          chat_id: Number(cfg.targetChatId),
          decision: 'skip',
          reason: 'no_candidates',
          extra: { slot: slotKey, type },
        });
        return;
      }
      // Cross-run URL dedupe: never re-post an item.
      const seen = await publishedUrlHashes(db);
      const fresh = [] as DigestCandidate[];
      for (const c of candidates) {
        const h = await sha256Hex(normalizeUrl(c.url));
        if (!seen.has(h)) fresh.push(c);
      }
      candidates = fresh;
      if (!candidates.length) {
        await logger.info('news_skipped', {
          chat_id: Number(cfg.targetChatId),
          decision: 'skip',
          reason: 'all_items_seen',
          extra: { slot: slotKey, type },
        });
        return;
      }
      // Optional full-text for the top few (NEWS_FETCH_FULLTEXT). Extraction
      // routes by content type, cheapest-first: HTML → local HTMLRewriter →
      // Jina Reader; PDF → Jina Reader → LlamaParse. Never pay for what we
      // already have (≥200-char snippets skip) and never exceed the per-run
      // cap (NEWS_EXTRACT_MAX_PER_RUN) — more slots must not scale credits.
      // Candidates extract in parallel (bounded by the cap): serial was
      // minutes worst-case with zero benefit (independent URLs).
      if (cfg.fetchFulltext) {
        await Promise.allSettled(
          candidates.slice(0, cfg.extractMax).map(async (c) => {
            if (c.snippet && c.snippet.length >= 200) return;
            try {
              const isPdf = /\.pdf(\?|$)/i.test(c.url);
              if (isPdf) {
                // Native fetch+HTMLRewriter is useless on PDFs; Jina reads them
                // natively (keyed only — keyless JSON-mode parse always fails,
                // so skip that guaranteed no-op subrequest), LlamaParse is the
                // deep fallback (1 credit/page).
                if (cfg.jinaKey) {
                  c.snippet = (await extractViaJina(cfg, c.url)) || c.snippet;
                }
                if ((!c.snippet || c.snippet.length < 120) && cfg.llamaKey) {
                  c.snippet = (await extractViaLlamaParse(cfg, c.url)) || c.snippet;
                }
              } else {
                const res = await fetchWithTimeout(c.url, {}, 10_000);
                if (res.ok) {
                  const html = await res.text();
                  c.snippet = await extractArticleText(html);
                }
                if ((!c.snippet || c.snippet.length < 120) && cfg.jinaKey) {
                  c.snippet = (await extractViaJina(cfg, c.url)) || c.snippet;
                }
              }
            } catch {
              // extraction failure — summarize from snippet/title
            }
            // Remember the raw (post-extraction) text verbatim before the LLM
            // sees it — this is what gets archived in digest_items.extracted_text.
            if (c.snippet) extractedByUrl.set(c.url, c.snippet);
          }),
        );
      }
      prompt = buildDailyPrompt(cfg, candidates);
    }
  }

  // One LLM call: select + summarize + translate + format.
  const llm = await digestChat(cfg, prompt);
  if (!llm.ok) {
    // Classify before storing: `llm_error:503` (upstream overloaded, retry
    // later) and a misconfigured model both arrive here, so the label must say
    // which one it is — the panel and the audit trail otherwise read the same.
    const kind = classifyLlmFailure(llm.error, llm.detail);
    // Store a failed row so the panel can surface it and offer Retry. The
    // reason stays a compact, readable label (`llm_error:503 (transient)`);
    // the raw provider body belongs in the audit trail, not the draft row.
    const errMsg = `${llm.error} (${kind})`;
    await db
      .prepare(
        `INSERT INTO digest_posts
           (slot_key, type, run_at, mode, domain, target_chat_id,
            status, error)
         VALUES (?, ?, ?, ?, ?, ?, 'failed', ?)`,
      )
      .bind(slotKey, type, now, cfg.mode, postDomainFor(cfg, type, slot?.tag),
        cfg.targetChatId, errMsg)
      .run();
    await logger.error('news_error', {
      chat_id: Number(cfg.targetChatId),
      reason: `${llm.error} (${kind})`,
      // The full endpoint response (e.g. the 503 "high demand" JSON) is the
      // evidence an operator needs; it renders in the details panel.
      extra: { slot: slotKey, type, failure_kind: kind, detail: llm.detail },
    });
    return;
  }
  const parsed = parseDigestResult(
    llm.raw,
    candidates.length ? candidates : historyCandidates,
  );
  if (!parsed || !parsed.post) {
    await logger.error('news_error', {
      chat_id: Number(cfg.targetChatId),
      reason: `unparseable_digest${llm.finishReason ? ` (finish=${llm.finishReason})` : ''}`,
      llm_response: llm.raw.slice(0, 1200),
      extra: {
        slot: slotKey,
        type,
        // Cap the stored raw (audit-details panels render this) — the full
        // text stays in the worker logs / truncated marker tells you.
        raw: llm.raw.slice(0, 1200) + (llm.raw.length > 1200 ? '…' : ''),
      },
    });
    return;
  }

  // Sanitize via buildPostBody — slot-aware sanitize cap (deep posts run to
  // 5000 chars per the deep prompt; the old fixed 3900 default truncated them
  // mid-sentence), breaks normalized (models vary between \n and \n\n — the
  // channel post must not inherit that), RTL marks last. The stored body
  // carries NO sponsor: appendSponsor adds the footer at send time only, so
  // the panel publish/retry path (which appends too) can never double it.
  let body = buildPostBody(parsed.post, slot?.tag, cfg.deepBodyLimit);

  const provider = cfg.llm.baseUrl;
  const insert = await db
    .prepare(
      `INSERT INTO digest_posts
         (slot_key, type, run_at, mode, domain, target_chat_id,
          title, body, body_original, status, provider, model)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?)`,
    )
    .bind(
      slotKey,
      type,
      now,
      cfg.mode,
      postDomainFor(cfg, type, slot?.tag),
      cfg.targetChatId,
      parsed.title,
      body,
      body,
      provider,
      cfg.llm.model,
    )
    .run();
  const postId = insert.meta.last_row_id as number | undefined;

  // Record items (dedupe by URL hash across runs). When full-text was fetched,
  // archive the raw extracted text verbatim — powers future re-summarize /
  // source-Q&A features without re-fetching. NULL otherwise (rollup items have
  // no source text; non-fulltext runs didn't extract any).
  for (const it of parsed.items) {
    const h = await sha256Hex(normalizeUrl(it.url));
    await db
      .prepare(
        `INSERT OR IGNORE INTO digest_items
           (url_hash, url, title, source, digest_post_id, extracted_text)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        h,
        it.url,
        it.title.slice(0, 300),
        domainOf(it.url) || 'digest',
        postId ?? null,
        extractedByUrl.get(it.url) ?? null,
      )
      .run();
  }

  if (!cfg.autoPublish) {
    await logger.info('news_draft_created', {
      chat_id: Number(cfg.targetChatId),
      extra: { slot: slotKey, type, postId, title: parsed.title },
    });
    const target = env.NEWS_DRAFT_NOTIFY_CHAT_ID?.trim() || null;
    // Admin notice: slot + what ran + what came out + where to review. The
    // fallback DM path renders HTML too (notifyAdmins without a parse mode
    // shows raw tags — the exact bug this text once shipped with).
    const noticeText = [
      `📝 <b>Digest draft ready for review</b>`,
      `Slot: <code>${slotKey}</code> · ${type} · ${cfg.effectiveDomain}`,
      `Items: ${parsed.items.length} · <code>${cfg.llm.model}</code>`,
      `${parsed.title}`,
      `Review it in the admin panel → Digest tab.`,
    ].join('\n');
    if (target) {
      await sendMessageDetailed(env, target, noticeText, {
        parseMode: 'HTML',
        disablePreview: true,
      });
    } else {
      await notifyAdmins(env, noticeText, 'HTML');
    }
    return;
  }

  // Auto-publish path.
  const sent: SendResult = await sendMessageDetailed(
    env,
    Number(cfg.targetChatId),
    appendSponsor(body, cfg.sponsorText),
    { parseMode: 'HTML', disablePreview: true },
  );
  if (sent.ok && sent.messageId) {
    await db
      .prepare(
        `UPDATE digest_posts SET status='published', message_id=?, published_at=?, error=NULL WHERE id=?`,
      )
      .bind(sent.messageId, new Date().toISOString(), postId)
      .run();
    await db
      .prepare(`UPDATE digest_items SET published_at=? WHERE digest_post_id=?`)
      .bind(new Date().toISOString(), postId)
      .run();
    await logger.info('news_published', {
      chat_id: Number(cfg.targetChatId),
      decision: 'publish',
      reason: type,
      extra: { slot: slotKey, type, postId, messageId: sent.messageId },
    });
  } else {
    await db
      .prepare(`UPDATE digest_posts SET status='failed', error=? WHERE id=?`)
      .bind(sent.description ?? 'send_failed', postId)
      .run();
    await logger.error('news_error', {
      chat_id: Number(cfg.targetChatId),
      reason: `send_failed: ${sent.description ?? ''}`,
      // The machine reason belongs in the audit trail, not in the panel's
      // Title cell: `extra` renders as the details panel, so a Telegram API
      // error stays inspectable without polluting the draft's title.
      extra: {
        slot: slotKey,
        type,
        postId,
        status: 'failed',
        error: sent.description ?? 'send_failed',
      },
    });
    await notifyAdmins(
      env,
      `⚠️ Digest publish FAILED for slot <code>${slotKey}</code>: ${sent.description ?? 'unknown'}`,
      'HTML',
    );
  }
}

/* ------------------------------------------------------------------ */
/* Cron gate                                                           */
/* ------------------------------------------------------------------ */

/**
 * Resolve a local-parts timestamp into a content type + slot — the single
 * source of truth for "what runs at this moment". Shared by the cron gate
 * and the dev-seed endpoint (which runs it from a CHOOSEABLE hour so the
 * test draft reflects exactly what the cron would publish).
 *
 * Priority when several types match (avoids triple-posting):
 *   monthly > weekly > intraday schedule.
 * Returns null when the hour owns no slot — the gate treats that as a silent
 * no-op (an unscheduled hour must NEVER run a full digest; the old fallthrough
 * published untagged digests around the clock — review 1, P0-1).
 */
export function resolveDigestType(
  env: Env,
  cfg: DigestConfig,
  lp: { date: string; hour: number; weekday: number; day: number },
  overrides: Record<string, string> = {},
): { type: DigestContentType; slot?: SlotConfig } | null {
  const schedule = parseSchedule(effectiveSchedule(env, overrides));
  // Weekly/monthly rollups fire at the earliest scheduled hour (morning
  // roundup) — replaces the removed NEWS_PUBLISH_HOURS.
  const rollupHour = rollupHourFromSchedule(schedule);

  if (
    cfg.monthlyEnabled &&
    lp.day === cfg.monthlyDay &&
    lp.hour === rollupHour
  ) {
    return { type: 'monthly' };
  }
  if (
    cfg.weeklyEnabled &&
    lp.weekday === cfg.weeklyDay &&
    lp.hour === rollupHour
  ) {
    return { type: 'weekly' };
  }
  const scheduled = schedule[lp.hour];
  if (scheduled) return { type: 'daily', slot: scheduled };
  return null;
}

/**
 * Hourly gate: resolves the current local time (TIMEZONE) into a content
 * type and runs the pipeline for the matching slot.
 *
 * Intraday schedule (NEWS_SCHEDULE) is the single source of digest timing.
 * Without it there is nothing to run — log a warning (once per day, on the
 * first hourly invocation) so a misconfigured deployment is never silent.
 */
export async function runDigestGate(env: Env): Promise<void> {
  // Master switch: runtime D1 settings → ENABLE_NEWS_DIGEST env → default off.
  // Fail-open: a D1 hiccup in loadSettingOverrides returns {} and the env var
  // still applies, so the gate can't be wedged by the settings layer.
  const overrides = await loadSettingOverrides(env.DB);
  const enabled = resolveDigestEnabled(env, overrides);
  if (!enabled) return;
  const logger = makeLoggerFor(env);
  const cfg = resolveDigestConfig(env, undefined, overrides);
  const lp = localParts(env.TIMEZONE);

  if (!hasSchedule({ NEWS_SCHEDULE: effectiveSchedule(env, overrides) })) {
    if (lp.hour === 0) {
      await logger.warn('news_config_warning', {
        chat_id: Number(cfg.targetChatId) || null,
        reason: 'NEWS_SCHEDULE unset — digest disabled',
      });
    }
    return;
  }

  const resolved = resolveDigestType(env, cfg, lp, overrides);
  if (!resolved) {
    // Off-schedule hour: silent no-op (an hourly cron means ~20 quiet ticks
    // a day — deliberately unlogged, like the not-due path before it).
    return;
  }

  try {
    await runDigest(env, cfg, resolved.type, logger, resolved.slot, overrides);
  } catch (err) {
    await logger.error('news_error', {
      chat_id: Number(cfg.targetChatId) || null,
      reason: `gate:${String(err).slice(0, 300)}`,
      extra: { type: resolved.type, slot: resolved.slot?.tag },
    });
  }
}

/**
 * Dev-only: run the REAL pipeline (engines → extraction → LLM → draft row) as
 * if the cron had fired at the given local hour + tag. The dev-seed endpoint
 * calls this so a test draft mirrors exactly what production would post for
 * that slot, including per-slot engine/mode/token-budget overrides and the
 * deep slot's D1-sourced behavior. Cost-justified: NEWS_DEV_SEED gates it.
 */
export async function runDigestFromHour(
  env: Env,
  hour: number,
  tag: SlotTag,
): Promise<{ slotKey: string }> {
  const logger = makeLoggerFor(env);
  const overrides = await loadSettingOverrides(env.DB);
  const cfg = resolveDigestConfig(env, undefined, overrides);
  const lp = { ...localParts(env.TIMEZONE), hour };
  // Force the chosen tag onto the resolved type (a tag that isn't in
  // NEWS_SCHEDULE still runs — the dev override is the point). An
  // off-schedule hour resolves to null here; the seed still runs as a daily
  // slot since the tag override is the whole point of the call.
  const slot = slotForTag(tag);
  const { type } = resolveDigestType(env, cfg, lp, overrides) ?? { type: 'daily' as const };
  await runDigest(env, cfg, type, logger, slot, overrides, true, lp);
  return { slotKey: computeSlotKey(type, lp, tag) };
}

/* ------------------------------------------------------------------ */
/* Reaction capture (analytics foundation, plan §12)                   */
/* ------------------------------------------------------------------ */

interface ReactionCountUpdate {
  chat?: { id?: number };
  message_id?: number;
  reactions?: { type?: { type?: string; emoji?: string }; total_count?: number }[];
}

/**
 * Handle update.message_reaction_count (anonymous channel reactions — the
 * default in channels). update.message_reaction carries per-user deltas
 * without totals, so it is deliberately ignored here (plan §12).
 */
export async function captureReactionUpdate(
  env: Env,
  update: { message_reaction_count?: ReactionCountUpdate },
  logger: AuditLogger,
): Promise<void> {
  if ((env.ENABLE_POST_ANALYTICS || '').trim() !== 'true') return;
  const u = update.message_reaction_count;
  if (!u?.chat?.id || !u.message_id || !env.DB) return;
  const detail: Record<string, number> = {};
  let total = 0;
  for (const r of u.reactions ?? []) {
    const emoji = r.type?.emoji;
    const count = r.total_count ?? 0;
    if (emoji && count > 0) {
      detail[emoji] = count;
      total += count;
    }
  }
  try {
    const post = await env.DB
      .prepare(
        `SELECT id FROM digest_posts WHERE message_id = ? AND target_chat_id = ? AND status='published'`,
      )
      .bind(u.message_id, String(u.chat.id))
      .first<{ id: number }>();
    if (!post) return;
    const detailJson = JSON.stringify(detail);
    const last = await env.DB
      .prepare(
        `SELECT detail_json FROM digest_post_stats
         WHERE digest_post_id = ? AND metric='reactions'
         ORDER BY captured_at DESC LIMIT 1`,
      )
      .bind(post.id)
      .first<{ detail_json: string }>();
    if (last?.detail_json === detailJson) return; // change-gated write
    await env.DB
      .prepare(
        `INSERT INTO digest_post_stats (digest_post_id, metric, value, detail_json, captured_at)
         VALUES (?, 'reactions', ?, ?, ?)`,
      )
      .bind(post.id, total, detailJson, new Date().toISOString())
      .run();
    await logger.debug('news_stats_captured', {
      chat_id: u.chat.id,
      extra: { messageId: u.message_id, total },
    });
  } catch (err) {
    await logger.debug('news_stats_error', { reason: String(err).slice(0, 200) });
  }
}

/* ------------------------------------------------------------------ */
/* Retention prune (rides the daily 04:00 UTC cron)                    */
/* ------------------------------------------------------------------ */

export async function pruneDigests(env: Env): Promise<void> {
  if (!env.DB) return;
  // Prune honors runtime overrides (draft TTL is env-only today, but keeping
  // the resolution shape consistent with the gate means a future
  // settings-backed TTL just works).
  const overrides = await loadSettingOverrides(env.DB);
  const cfg = resolveDigestConfig(env, undefined, overrides);
  const draftCutoff = new Date(
    Date.now() - cfg.draftTtlDays * 24 * 3600 * 1000,
  ).toISOString();
  const rowCutoff = new Date(Date.now() - 30 * 24 * 3600 * 1000).toISOString();
  const statsCutoff = new Date(Date.now() - 90 * 24 * 3600 * 1000).toISOString();
  try {
    await env.DB
      .prepare(
        `UPDATE digest_posts SET status='discarded'
         WHERE status='draft' AND run_at < ?`,
      )
      .bind(draftCutoff)
      .run();
    // Orphaned registry rows first: items of posts about to disappear that
    // never published (draft/discarded/failed) would otherwise burn those
    // URLs in the cross-run dedupe forever + grow the table without bound
    // (review 1, P1-9). Published items stay — they ARE the dedupe memory.
    const doomed = await env.DB.prepare(
      `SELECT id FROM digest_posts
       WHERE status IN ('failed','discarded') AND run_at < ?`,
    )
      .bind(rowCutoff)
      .all<{ id: number }>();
    const doomedIds = (doomed.results ?? []).map((r) => r.id);
    if (doomedIds.length) {
      const placeholders = doomedIds.map(() => '?').join(',');
      await env.DB.prepare(
        `DELETE FROM digest_items
         WHERE published_at IS NULL AND digest_post_id IN (${placeholders})`,
      )
        .bind(...doomedIds)
        .run();
    }
    await env.DB.prepare(
      `DELETE FROM digest_posts WHERE status IN ('failed','discarded') AND run_at < ?`,
    )
      .bind(rowCutoff)
      .run();
    await env.DB.prepare(`DELETE FROM digest_post_stats WHERE captured_at < ?`)
      .bind(statsCutoff)
      .run();
  } catch (err) {
    console.error(`digest prune failed: ${err}`);
  }

  // Daily channel-member snapshot (analytics media-kit series, plan §12).
  if (cfg.postAnalytics && cfg.targetChatId) {
    try {
      const count = await getChatMemberCount(env, cfg.targetChatId);
      if (count != null) {
        const last = await env.DB.prepare(
          `SELECT value FROM digest_post_stats
           WHERE metric='channel_members' ORDER BY captured_at DESC LIMIT 1`,
        ).first<{ value: number }>();
        if (last?.value !== count) {
          await env.DB.prepare(
            `INSERT INTO digest_post_stats (digest_post_id, metric, value, detail_json, captured_at)
             VALUES (NULL, 'channel_members', ?, NULL, ?)`,
          )
            .bind(count, new Date().toISOString())
            .run();
        }
      }
    } catch (err) {
      console.error(`member snapshot failed: ${err}`);
    }
  }
}

/* Local logger factory (thin alias so callers below read cleanly). */
function makeLoggerFor(env: Env): AuditLogger {
  return makeLogger(env);
}

