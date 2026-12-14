import { describe, expect, it } from 'vitest';
import type { Env } from '../../../src/core/types';
import {
  digestAdminRoutes,
  staleAfterDays,
  STALE_FAILED_AFTER_DAYS,
} from '../../../src/features/digest/admin';

/**
 * Coverage for the Digest panel fixes:
 *  - the published total must be the real row count, not the 200-row scan cap
 *    (the panel showed "200 Published (filtered)" with 374 in the database);
 *  - pagination must report total_pages so the page-number strip works;
 *  - failed runs must be dismissable individually and in bulk, since a
 *    week-old failure can only be retried with stale news.
 */

const ORIGIN = 'http://localhost';

function route(method: 'GET' | 'POST', rest: string) {
  const r =
    digestAdminRoutes.find((x) => x.method === method && x.rest === rest) ??
    digestAdminRoutes.find(
      (x) => x.method === method && x.prefix !== undefined && rest.startsWith(x.prefix),
    );
  if (!r) throw new Error(`route ${method} ${rest} not registered`);
  return r;
}

function csrfHeaders(): Record<string, string> {
  return { Origin: ORIGIN, 'Content-Type': 'application/json' };
}

describe('staleAfterDays', () => {
  it('defaults when missing or invalid', () => {
    expect(staleAfterDays(undefined)).toBe(STALE_FAILED_AFTER_DAYS);
    expect(staleAfterDays('nope')).toBe(STALE_FAILED_AFTER_DAYS);
    expect(staleAfterDays(0)).toBe(STALE_FAILED_AFTER_DAYS);
    expect(staleAfterDays(-5)).toBe(STALE_FAILED_AFTER_DAYS);
  });

  it('clamps to 1..365 days', () => {
    expect(staleAfterDays(1)).toBe(1);
    expect(staleAfterDays(30)).toBe(30);
    expect(staleAfterDays(9999)).toBe(365);
  });
});

describe('GET /api/digest/stats — totals and pagination', () => {
  /**
   * Stub DB with `published` rows. COUNT returns the true table total so the
   * test can prove the reported total is not clamped to the scan window.
   */
  function statsEnv(published: number, scanRows: number) {
    const sqls: string[] = [];
    const rows = Array.from({ length: scanRows }, (_, i) => ({
      id: published - i,
      title: `post ${published - i}`,
      type: 'daily',
      domain: 'tech',
      published_at: '2026-12-01T09:00:00.000Z',
      message_id: 100 + i,
      target_chat_id: '-1001',
      edited_at: null,
      body: 'body',
      slot_key: '2026-12-01T09:headlines',
    }));
    const db = {
      prepare(sql: string) {
        sqls.push(sql);
        const stmt = {
          bind: (..._a: unknown[]) => stmt,
          async all() {
            if (sql.includes('COUNT')) return { results: [{ n: published }] };
            if (sql.includes('DISTINCT domain')) return { results: [{ domain: 'tech' }] };
            // Stats series (analytics) — none captured.
            if (sql.includes('digest_post_stats')) return { results: [] };
            return { results: rows };
          },
          async first() {
            if (sql.includes('COUNT')) return { n: published };
            return null;
          },
          async run() {
            return { meta: { changes: 0 } };
          },
        };
        return stmt;
      },
    };
    return {
      env: { ADMIN_PANEL_PATH: '/admin', DB: db } as unknown as Env,
      sqls,
    };
  }

  async function getStats(env: Env, query = '') {
    const res = await route('GET', '/api/digest/stats').handler(
      new Request(`${ORIGIN}/admin/api/digest/stats${query}`),
      env,
    );
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  }

  it('reports the real total, not the scan window', async () => {
    const { env } = statsEnv(374, 20);
    const { status, body } = await getStats(env);
    expect(status).toBe(200);
    expect(body.total).toBe(374);
    expect((body.summary as { published: number }).published).toBe(374);
  });

  it('exposes total_pages for the page-number strip', async () => {
    const { env } = statsEnv(374, 20);
    const { body } = await getStats(env);
    expect(body.total_pages).toBe(19); // ceil(374 / 20)
    expect(body.has_prev).toBe(false);
    expect(body.has_more).toBe(true);
  });

  it('serves a deep page without claiming a 200-row cap', async () => {
    const { env } = statsEnv(374, 20);
    const { body } = await getStats(env, '?page=8&per_page=20');
    expect(body.page).toBe(8);
    expect(body.total).toBe(374);
    expect(body.has_prev).toBe(true);
  });

  it('uses COUNT(*) for the unfiltered total', async () => {
    const { env, sqls } = statsEnv(374, 20);
    await getStats(env);
    expect(sqls.some((s) => s.includes('COUNT(*)'))).toBe(true);
  });
});

describe('POST /api/digest/drafts/:id/discard — failed rows', () => {
  /** DB stub whose acted-on row has the given status. */
  function actionEnv(status: string, runChanges = 1) {
    const updates: unknown[][] = [];
    const logs: string[] = [];
    const db = {
      prepare(sql: string) {
        const stmt = {
          bind: (...a: unknown[]) => {
            if (sql.includes('UPDATE')) updates.push(a);
            return stmt;
          },
          async first() {
            return {
              id: 7,
              slot_key: '2026-12-01T09:headlines',
              type: 'daily',
              title: 't',
              body: '',
              status,
              target_chat_id: '-1001',
              body_original: null,
              error: status === 'failed' ? 'llm_error:503' : null,
            };
          },
          async all() {
            return { results: [] };
          },
          async run() {
            return { meta: { changes: runChanges } };
          },
        };
        return stmt;
      },
    };
    return {
      env: {
        ADMIN_PANEL_PATH: '/admin',
        DB: db,
        LOG_ENABLED: 'true',
        LOG_LEVEL: 'debug',
      } as unknown as Env,
      updates,
      logs,
    };
  }

  async function discard(env: Env) {
    const res = await route('POST', '/api/digest/drafts/7/discard').handler(
      new Request(`${ORIGIN}/admin/api/digest/drafts/7/discard`, {
        method: 'POST',
        headers: csrfHeaders(),
      }),
      env,
    );
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  }

  it('allows discarding a failed row', async () => {
    const { env, updates } = actionEnv('failed');
    const { status, body } = await discard(env);
    expect(status).toBe(200);
    expect(body.ok).toBe(true);
    // The UPDATE must accept failed rows, not just drafts.
    expect(updates.length).toBe(1);
  });

  it('still rejects discarding a published row', async () => {
    const { env, updates } = actionEnv('published');
    const { status } = await discard(env);
    expect(status).toBe(409);
    expect(updates.length).toBe(0);
  });

  it('still allows discarding a draft', async () => {
    const { env } = actionEnv('draft');
    const { status } = await discard(env);
    expect(status).toBe(200);
  });

  it('rejects a cross-site Origin (CSRF)', async () => {
    const { env } = actionEnv('failed');
    const res = await route('POST', '/api/digest/drafts/7/discard').handler(
      new Request(`${ORIGIN}/admin/api/digest/drafts/7/discard`, {
        method: 'POST',
        headers: { Origin: 'https://evil.example', 'Content-Type': 'application/json' },
      }),
      env,
    );
    expect(res.status).toBe(403);
  });
});

describe('POST /api/digest/drafts/:id/save — failed rows', () => {
  /** DB stub whose acted-on row has the given status. */
  function saveEnv(status: string) {
    const updates: unknown[][] = [];
    const db = {
      prepare(sql: string) {
        const stmt = {
          bind: (...a: unknown[]) => {
            if (sql.includes('UPDATE')) updates.push(a);
            return stmt;
          },
          async first() {
            return {
              id: 7,
              slot_key: '2026-12-01T09:headlines',
              type: 'daily',
              title: 'real draft title',
              body: 'original body',
              status,
              target_chat_id: '-1001',
              body_original: 'original body',
              error: status === 'failed' ? 'llm_error:503' : null,
            };
          },
          async all() {
            return { results: [] };
          },
          async run() {
            return { meta: { changes: 1 } };
          },
        };
        return stmt;
      },
    };
    return {
      env: {
        ADMIN_PANEL_PATH: '/admin',
        DB: db,
        LOG_ENABLED: 'true',
        LOG_LEVEL: 'debug',
      } as unknown as Env,
      updates,
    };
  }

  async function save(env: Env, body = 'edited body') {
    const res = await route('POST', '/api/digest/drafts/7/save').handler(
      new Request(`${ORIGIN}/admin/api/digest/drafts/7/save`, {
        method: 'POST',
        headers: csrfHeaders(),
        body: JSON.stringify({ body }),
      }),
      env,
    );
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  }

  it('lets a failed row be edited (fix the body, then retry)', async () => {
    const { env, updates } = saveEnv('failed');
    const { status, body } = await save(env);
    expect(status).toBe(200);
    expect(body.ok).toBe(true);
    // The UPDATE must actually match failed rows, not silently write nothing.
    expect(updates.length).toBe(1);
    expect(updates[0][0]).toBe('edited body');
  });

  it('still refuses to edit a published row', async () => {
    const { env, updates } = saveEnv('published');
    const { status } = await save(env);
    expect(status).toBe(409);
    expect(updates.length).toBe(0);
  });

  it('still edits a draft', async () => {
    const { env } = saveEnv('draft');
    const { status } = await save(env);
    expect(status).toBe(200);
  });
});

describe('POST /api/digest/cleanup — bulk stale failures', () => {
  function cleanupEnv(changes: number) {
    const bound: unknown[][] = [];
    const db = {
      prepare(sql: string) {
        const stmt = {
          bind: (...a: unknown[]) => {
            bound.push(a);
            return stmt;
          },
          async run() {
            return { meta: { changes } };
          },
          async first() {
            return null;
          },
          async all() {
            return { results: [] };
          },
        };
        return stmt;
      },
    };
    return {
      env: {
        ADMIN_PANEL_PATH: '/admin',
        DB: db,
        LOG_ENABLED: 'true',
        LOG_LEVEL: 'debug',
      } as unknown as Env,
      bound,
    };
  }

  async function runCleanup(env: Env, body: unknown) {
    const res = await route('POST', '/api/digest/cleanup').handler(
      new Request(`${ORIGIN}/admin/api/digest/cleanup`, {
        method: 'POST',
        headers: csrfHeaders(),
        body: JSON.stringify(body),
      }),
      env,
    );
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  }

  it('dismisses failed rows older than the requested age', async () => {
    const { env, bound } = cleanupEnv(12);
    const { status, body } = await runCleanup(env, { older_than_days: 7 });
    expect(status).toBe(200);
    expect(body.dismissed).toBe(12);
    expect(body.older_than_days).toBe(7);
    // One bound parameter: the cutoff timestamp.
    expect(bound[0].length).toBe(1);
    expect(typeof bound[0][0]).toBe('string');
  });

  it('defaults the threshold when no body is sent', async () => {
    const { env } = cleanupEnv(3);
    const res = await route('POST', '/api/digest/cleanup').handler(
      new Request(`${ORIGIN}/admin/api/digest/cleanup`, {
        method: 'POST',
        headers: csrfHeaders(),
      }),
      env,
    );
    const body = (await res.json()) as Record<string, unknown>;
    expect(res.status).toBe(200);
    expect(body.older_than_days).toBe(STALE_FAILED_AFTER_DAYS);
  });

  it('reports zero when nothing is stale', async () => {
    const { env } = cleanupEnv(0);
    const { body } = await runCleanup(env, { older_than_days: 30 });
    expect(body.dismissed).toBe(0);
  });

  it('rejects a cross-site Origin (CSRF)', async () => {
    const { env } = cleanupEnv(0);
    const res = await route('POST', '/api/digest/cleanup').handler(
      new Request(`${ORIGIN}/admin/api/digest/cleanup`, {
        method: 'POST',
        headers: { Origin: 'https://evil.example', 'Content-Type': 'application/json' },
      }),
      env,
    );
    expect(res.status).toBe(403);
  });
});
