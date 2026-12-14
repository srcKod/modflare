import { describe, expect, it } from 'vitest';
import {
  ANALYTICS_ID_CHUNK,
  loadPostAnalytics,
} from '../../../src/features/digest/analytics';
import { parseReactionSignals } from '../../../src/features/digest/config';

/**
 * Regression guard for the Digest tab's 500.
 *
 * `loadPostAnalytics` builds `digest_post_id IN (?,?,…)` with one bound
 * parameter per post. The stats route scans up to 200 published posts, but D1
 * caps bound parameters per query at 100, so the query started failing
 * ("too many SQL variables") once the channel crossed 100 published digests —
 * surfacing as "Digest stats failed (500)" in the panel.
 */

const signals = parseReactionSignals(undefined);

interface Captured {
  sql: string;
  binds: unknown[];
}

/** Minimal D1 stub that records each statement's bindings and returns no rows. */
function recordingDb(): { db: D1Database; captured: Captured[] } {
  const captured: Captured[] = [];
  const db = {
    prepare(sql: string) {
      const stmt = {
        bind(...binds: unknown[]) {
          captured.push({ sql, binds });
          return stmt;
        },
        async all() {
          return { results: [], success: true, meta: {} };
        },
        async first() {
          return null;
        },
        async run() {
          return { success: true, meta: {} };
        },
      };
      return stmt;
    },
  } as unknown as D1Database;
  return { db, captured };
}

const posts = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    id: i + 1,
    published_at: '2026-12-01T09:00:00.000Z',
  }));

describe('loadPostAnalytics — D1 bound-parameter limit', () => {
  it('never binds more than 100 parameters in one statement', async () => {
    const { db, captured } = recordingDb();
    await loadPostAnalytics(db, posts(200), signals);
    expect(captured.length).toBeGreaterThan(0);
    for (const c of captured) {
      expect(c.binds.length).toBeLessThanOrEqual(100);
    }
  });

  it('covers every post across chunks when the list exceeds the chunk size', async () => {
    const { db, captured } = recordingDb();
    const all = posts(200);
    await loadPostAnalytics(db, all, signals);
    const boundIds = captured.flatMap((c) => c.binds);
    expect(boundIds.length).toBe(200);
    expect(new Set(boundIds).size).toBe(200);
    // Every id appears exactly once (no duplicates, none dropped).
    expect([...boundIds].sort((a, b) => Number(a) - Number(b))).toEqual(
      all.map((p) => p.id),
    );
  });

  it('uses a single statement when the list fits in one chunk', async () => {
    const { db, captured } = recordingDb();
    await loadPostAnalytics(db, posts(10), signals);
    expect(captured.length).toBe(1);
    expect(captured[0].binds.length).toBe(10);
  });

  it('returns analytics for every post even when split across chunks', async () => {
    const { db } = recordingDb();
    const out = await loadPostAnalytics(db, posts(200), signals);
    expect(out.size).toBe(200);
    expect(out.get(1)?.total).toBeNull(); // never captured
  });

  it('does not query at all for an empty post list', async () => {
    const { db, captured } = recordingDb();
    await loadPostAnalytics(db, [], signals);
    expect(captured).toHaveLength(0);
  });

  it('keeps the chunk size safely under the D1 cap', () => {
    expect(ANALYTICS_ID_CHUNK).toBeLessThanOrEqual(100);
    expect(ANALYTICS_ID_CHUNK).toBeGreaterThan(0);
  });
});
