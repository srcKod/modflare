import { describe, expect, it } from 'vitest';
import { adminEnabled, adminPath, handleAdmin } from '../../src/core/admin';
import type { Env } from '../../src/core/types';

const base = 'https://worker.example.com';

function envWith(overrides: Partial<Env> = {}): Record<string, unknown> {
  return { ADMIN_PANEL_PATH: '/admin', ...overrides };
}

function req(path: string, init: RequestInit = {}): Request {
  return new Request(`${base}${path}`, init);
}

/** Narrow the test env to the partial shape the handlers actually read. */
function env(overrides: Partial<Env> = {}): Env {
  return envWith(overrides) as unknown as Env;
}

describe('adminPath / adminEnabled', () => {
  it('defaults to /admin and normalises a missing leading slash', () => {
    expect(adminPath(env())).toBe('/admin');
    expect(adminPath(env({ ADMIN_PANEL_PATH: 'panel' }))).toBe('/panel');
  });

  it('is disabled without a non-blank token', () => {
    expect(adminEnabled(env())).toBe(false);
    expect(adminEnabled(env({ ADMIN_PANEL_TOKEN: '   ' }))).toBe(false);
    expect(adminEnabled(env({ ADMIN_PANEL_TOKEN: 'x' }))).toBe(true);
  });
});

describe('handleAdmin — panel disabled', () => {
  it('answers 404 on the panel path instead of falling through to the webhook', async () => {
    // Regression: returning null here made GET /admin hit the POST-only webhook
    // branch in src/index.ts, which answered 405 "Method Not Allowed".
    const res = await handleAdmin(req('/admin'), env(), []);
    expect(res).not.toBeNull();
    expect(res?.status).toBe(404);
    const body = (await res?.json()) as { error?: string };
    expect(body.error).toBe('Admin panel disabled');
  });

  it('owns panel subpaths and assets even when disabled', async () => {
    expect((await handleAdmin(req('/admin/api/logs'), env(), []))?.status).toBe(404);
    expect((await handleAdmin(req('/admin/app.js'), env(), []))?.status).toBe(404);
  });

  it('still falls through for the webhook root and unrelated siblings', async () => {
    expect(await handleAdmin(req('/'), env(), [])).toBeNull();
    expect(await handleAdmin(req('/adminish'), env(), [])).toBeNull();
  });
});

describe('handleAdmin — panel enabled', () => {
  const enabled = env({ ADMIN_PANEL_TOKEN: 'secret-token' });

  it('serves the login page for GET /admin without a cookie', async () => {
    const res = await handleAdmin(req('/admin'), enabled, []);
    expect(res?.status).toBe(200);
    expect(res?.headers.get('Content-Type')).toContain('text/html');
  });

  it('rejects an authenticated-only API path without a cookie as 401', async () => {
    expect((await handleAdmin(req('/admin/api/logs'), enabled, []))?.status).toBe(401);
  });

  it('keeps falling through for paths outside the panel base', async () => {
    expect(await handleAdmin(req('/'), enabled, [])).toBeNull();
  });

  it('does not match siblings of a custom panel path', async () => {
    const custom = env({ ADMIN_PANEL_PATH: '/secret', ADMIN_PANEL_TOKEN: 't' });
    expect((await handleAdmin(req('/secret'), custom, []))?.status).toBe(200);
    expect(await handleAdmin(req('/secrets'), custom, [])).toBeNull();
  });
});
