import { describe, expect, it } from 'vitest';
import worker from '../../src/index';
import type { Env } from '../../src/core/types';

const base = 'https://worker.example.com';

function envWith(overrides: Partial<Env> = {}): Env {
  return { ADMIN_PANEL_PATH: '/admin', ...overrides } as Env;
}

const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;

function get(path: string, env: Env = envWith()): Promise<Response> {
  return worker.fetch(new Request(`${base}${path}`), env, ctx);
}

describe('worker root landing page', () => {
  it('answers GET / with HTML instead of 405', async () => {
    const res = await get('/');
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toContain('text/html');
  });

  it('links to the admin panel when the panel is enabled', async () => {
    const res = await get('/', envWith({ ADMIN_PANEL_TOKEN: 'secret-token' }));
    const body = await res.text();
    expect(body).toContain('href="/admin"');
  });

  it('explains how to enable the panel when it is disabled', async () => {
    const res = await get('/', envWith());
    const body = await res.text();
    expect(body).toContain('ADMIN_PANEL_TOKEN');
    expect(body).toContain('/admin');
  });

  it('still leaves other non-POST paths as 405 (webhook contract intact)', async () => {
    const res = await get('/some/other/path');
    expect(res.status).toBe(405);
  });

  it('keeps /favicon.ico served', async () => {
    const res = await get('/favicon.ico');
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('image/png');
  });
});
