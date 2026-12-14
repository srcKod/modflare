import { describe, expect, it } from 'vitest';
import type { Env } from '../../../src/core/types';
import { moderationFeature } from '../../../src/features/moderation';

/**
 * Regression guard: the audit Details panel renders `row.extra` (provider
 * error body, slot, failure kind, raw model reply). `handleLogs` did not
 * select that column, so every Details panel had nothing to show — the data
 * existed in D1 but never reached the browser.
 */

async function runLogs() {
  const captured: string[] = [];
  const db = {
    prepare(sql: string) {
      captured.push(sql);
      const stmt = {
        bind: (..._a: unknown[]) => stmt,
        async first() {
          return { c: 0 };
        },
        async all() {
          return { results: [] };
        },
        async run() {
          return { meta: {} };
        },
      };
      return stmt;
    },
  };
  const env = { ADMIN_PANEL_PATH: '/admin', DB: db } as unknown as Env;
  const route = moderationFeature.adminRoutes!.find(
    (r) => r.method === 'GET' && r.rest === '/api/logs',
  )!;
  const res = await route.handler(
    new Request('http://localhost/admin/api/logs?page=1&per_page=50'),
    env,
  );
  return { status: res.status, captured };
}

describe('GET /api/logs — detail payload', () => {
  it('selects `extra` so the Details panel can render machine context', async () => {
    const { status, captured } = await runLogs();
    expect(status).toBe(200);
    const rowQuery = captured.find((s) => s.includes('FROM audit_log') && s.includes('LIMIT'));
    expect(rowQuery).toBeDefined();
    expect(rowQuery).toContain('extra');
  });

  it('still selects the columns the table renders', async () => {
    const { captured } = await runLogs();
    const rowQuery = captured.find((s) => s.includes('FROM audit_log') && s.includes('LIMIT'))!;
    for (const col of [
      'id', 'ts', 'level', 'event', 'decision', 'reason',
      'message_text', 'llm_response', 'extra',
    ]) {
      expect(rowQuery).toContain(col);
    }
  });
});
