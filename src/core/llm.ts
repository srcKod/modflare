/**
 * Core LLM client: one OpenAI-compatible chat-completions caller, configured
 * per named profile. Features describe *which* endpoint/model/options to use
 * (a profile); this module owns the transport concerns — timeouts, response
 * format fallback, extra-body merge, error normalization — once, for all.
 */

/** Content parts accepted in a message (string, or multimodal parts array). */
export type LlmContent = string | unknown[];

export interface LlmMessage {
  role: 'system' | 'user' | 'assistant';
  content: LlmContent;
}

/** One OpenAI-compatible endpoint configuration. */
export interface LlmProfile {
  /** Base URL without trailing slash. */
  baseUrl: string;
  apiKey: string;
  model: string;
  maxTokens: number;
  timeoutMs: number;
  /** Defaults to 0 (deterministic) when unset. */
  temperature?: number;
  /** Send `response_format: json_object` (model-dependent). */
  jsonMode?: boolean;
  /** Raw JSON object merged into the request body (thinking toggles etc.). */
  extraBody?: string;
}

export type LlmResult =
  | { ok: true; raw: string; finishReason?: string }
  | { ok: false; error: string; detail?: string };

/**
 * What kind of failure an LLM call represents, so operators can tell a
 * transient upstream blip from a broken deployment:
 *
 *  - `transient`    — upstream is momentarily unavailable/overloaded
 *                     (429 rate limit, 500/502/503/504, timeout). Retrying
 *                     later is the correct response.
 *  - `config`       — the request or the deployment is wrong and retrying
 *                     cannot help (401/403 bad key, 404 unknown model,
 *                     `llm_error` with no status, `llm_empty` on every call).
 *  - `payload`      — the provider rejected the request shape (400/422) after
 *                     the json-mode fallback, usually a prompt/model mismatch.
 *  - `unknown`      — anything not otherwise classifiable.
 */
export type LlmFailureKind = 'transient' | 'config' | 'payload' | 'unknown';

/**
 * Classify an `LlmResult` failure. `error` carries the normalized code
 * (`llm_error:<status>`, `llm_timeout`, `llm_empty`); `detail` carries the
 * provider body, which is consulted to disambiguate failures that share an
 * error code but not a cause — a bare `llm_error` (network-level failure
 * before a status existed) and `llm_empty` (`finish=length` vs `finish=stop`).
 */
export function classifyLlmFailure(
  error: string,
  detail?: string,
): LlmFailureKind {
  const status = Number(/^llm_error:(\d{3})$/.exec(error)?.[1] ?? NaN);
  if (Number.isFinite(status)) {
    if (status === 429 || status >= 500) return 'transient';
    if (status === 400 || status === 409 || status === 422) return 'payload';
    if (status === 401 || status === 403 || status === 404 || status === 405) {
      return 'config';
    }
    return 'unknown';
  }
  if (error === 'llm_timeout') return 'transient';
  if (error === 'llm_empty') {
    // `finish=length` means the token cap truncated the output — a deployment
    // setting (raise LLM_MAX_TOKENS), not an upstream fault. Any other reason
    // (usually `stop`) is the provider ending normally with nothing to show.
    return detail && /finish=length/i.test(detail) ? 'config' : 'transient';
  }
  if (error === 'llm_error') {
    // No HTTP status: transport/DNS/TLS failure before a response existed.
    // A provider body mentioning the model means the endpoint answered but
    // refused the model name — a deployment problem, not a blip.
    return detail && /model/i.test(detail) ? 'config' : 'transient';
  }
  return 'unknown';
}

/**
 * Run a chat completion. Never throws: failures come back as
 * `{ ok: false, error }` with `llm_error:<status>` / `llm_timeout` /
 * `llm_empty` so callers can map them onto their own failure policy.
 */
export async function chatCompletion(
  profile: LlmProfile,
  messages: LlmMessage[],
): Promise<LlmResult> {
  const body: Record<string, unknown> = {
    model: profile.model,
    messages,
    temperature: profile.temperature ?? 0,
    stream: false,
    max_tokens: profile.maxTokens,
  };
  if (profile.jsonMode) body.response_format = { type: 'json_object' };
  if (profile.extraBody?.trim()) {
    try {
      const extra = JSON.parse(profile.extraBody);
      if (extra && typeof extra === 'object' && !Array.isArray(extra)) {
        Object.assign(body, extra);
      } else {
        console.error('LLM_EXTRA_BODY_JSON must be a JSON object; ignoring');
      }
    } catch {
      console.error('LLM extra body invalid JSON; ignoring');
    }
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), profile.timeoutMs);
  try {
    const call = (payload: Record<string, unknown>) =>
      fetch(`${profile.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${profile.apiKey}`,
          'Cache-Control': 'no-store',
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });

    let res = await call(body);
    // Some endpoints 400 on response_format — retry once without it.
    if (res.status === 400 && profile.jsonMode) {
      const retry = { ...body };
      delete retry.response_format;
      res = await call(retry);
    }
    if (!res.ok) {
      const errText = (await res.text().catch(() => '')).slice(0, 300);
      console.error(`LLM returned ${res.status}: ${errText}`);
      return { ok: false, error: `llm_error:${res.status}`, detail: errText };
    }

    const json = (await res.json().catch(() => null)) as {
      choices?: { message?: { content?: string | null }; finish_reason?: string }[];
    } | null;
    const choice = json?.choices?.[0];
    const raw = choice?.message?.content ?? '';
    if (!raw) {
      // A 200 with no content is ambiguous on its own: `finish=length` means
      // the output was cut off by the token cap (raise LLM_MAX_TOKENS), while
      // `finish=stop` means the provider ended normally yet sent nothing (an
      // upstream fault). Carry the reason as `detail`, the same way HTTP
      // failures carry the captured body.
      const finish = choice?.finish_reason ?? 'n/a';
      console.error(`LLM returned 200 with empty content (finish_reason=${finish})`);
      return { ok: false, error: 'llm_empty', detail: `finish=${finish}` };
    }
    return { ok: true, raw, finishReason: choice?.finish_reason };
  } catch (err) {
    const name = err instanceof Error ? err.name : '';
    return {
      ok: false,
      error: name === 'AbortError' ? 'llm_timeout' : 'llm_error',
    };
  } finally {
    clearTimeout(timer);
  }
}
