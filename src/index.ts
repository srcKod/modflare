/**
 * Worker shell: collects feature manifests and wires the three entrypoints
 * (webhook fetch, scheduled crons, admin panel). Contains no feature logic —
 * see the manifests under the features folder and core/router.ts.
 */

import { makeLogger, pruneExpiredAudit } from './core/logger';
import { adminRoutesOf, dispatchCron, dispatchUpdate } from './core/router';
import type { FeatureManifest } from './core/router';
import { handleAdmin } from './core/admin';
import { adminEnabled, adminPath } from './core/admin';
import { settingsAdminRoutes } from './core/settings-admin';
import type { Env, TelegramUpdate } from './core/types';
import { moderationFeature } from './features/moderation';
import { digestFeature } from './features/digest';

/** All worker features. New features register here and nowhere else. */
const FEATURES: FeatureManifest[] = [moderationFeature, digestFeature];

// 1x1 transparent PNG (67 bytes) used as the /favicon.ico response so
// browser tab requests don't surface 405 errors in the dev console.
const FAVICON_PNG = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
  0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89, 0x00, 0x00, 0x00,
  0x0d, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49,
  0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);

/**
 * Landing page for the worker root. The webhook only accepts POSTs, so a
 * browser hitting `/` used to get a bare 405 "Method Not Allowed" — the exact
 * symptom that made the panel look broken. Point humans (and any operator who
 * guesses the root URL) at the panel instead.
 */
function landingPage(env: Env): Response {
  const base = adminPath(env);
  const panelReady = adminEnabled(env);
  const panelNote = panelReady
    ? `<p>Admin panel: <a href="${base}">${base}</a></p>`
    : `<p>The admin panel is currently disabled. Set the <code>ADMIN_PANEL_TOKEN</code> secret to enable it (it is served at <code>${base}</code>).</p>`;

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Telegram moderation bot</title>
  <style>
    body { font-family: system-ui, -apple-system, Segoe UI, sans-serif; max-width: 34rem;
           margin: 4rem auto; padding: 0 1.5rem; line-height: 1.6; color: #1f2328; }
    code { background: #f2f3f5; padding: .15em .35em; border-radius: 4px; font-size: .92em; }
    a { color: #0969da; }
  </style>
</head>
<body>
  <h1>Telegram moderation bot</h1>
  <p>This URL is the Telegram webhook endpoint and only accepts POST requests.</p>
  ${panelNote}
</body>
</html>`;

  return new Response(html, {
    status: 200,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

/** Return the 1x1 transparent PNG as the favicon response. */
function faviconResponse(): Response {
  return new Response(FAVICON_PNG, {
    status: 200,
    headers: {
      'Content-Type': 'image/png',
      'Cache-Control': 'public, max-age=86400',
    },
  });
}

export default {
  async fetch(
    request: Request,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<Response> {
    // Admin panel routes (login, panel, feature-contributed APIs + the
    // cross-feature settings API). Only active when ADMIN_PANEL_TOKEN is set;
    // when unset the panel path itself answers 404 (non-panel paths return null
    // and fall through to the webhook below).
    const adminRes = await handleAdmin(
      request,
      env,
      [...adminRoutesOf(FEATURES), ...settingsAdminRoutes],
    );
    if (adminRes) return adminRes;

    // Browsers auto-request /favicon.ico on every page load; answer with the
    // tiny PNG so the dev console isn't spammed with 405s.
    const url = new URL(request.url);
    if (url.pathname === '/favicon.ico') {
      return faviconResponse();
    }

    // A human opening the worker root in a browser gets a signpost instead of
    // a bare 405; Telegram's webhook deliveries are POSTs and are untouched.
    if (request.method === 'GET' && url.pathname === '/') {
      return landingPage(env);
    }

    // Only accept POST webhook deliveries.
    if (request.method !== 'POST') {
      return new Response('Method Not Allowed', { status: 405 });
    }

    // Optional origin validation.
    if (env.WEBHOOK_SECRET_TOKEN) {
      const provided = request.headers.get('X-Telegram-Bot-Api-Secret-Token');
      if (provided !== env.WEBHOOK_SECRET_TOKEN) {
        return new Response('Unauthorized', { status: 401 });
      }
    }

    let update: TelegramUpdate;
    try {
      update = (await request.json()) as TelegramUpdate;
    } catch {
      return new Response('Bad Request', { status: 400 });
    }

    // Fire-and-forget the feature chain so we can return 200 immediately;
    // the work continues in the background via waitUntil. Telegram retries
    // non-200 webhooks, so the fast 200 matters even when work fails later.
    void ctx.waitUntil(
      dispatchUpdate(FEATURES, env, update, makeLogger(env)),
    );

    return new Response('OK', { status: 200 });
  },

  /**
   * Cron handler. Features claim their own expressions via their manifests;
   * unclaimed expressions fall back to the audit-retention prune (safe
   * default so an unknown cron can never run unbounded work).
   */
  async scheduled(event: ScheduledEvent, env: Env): Promise<void> {
    const job = await dispatchCron(FEATURES, env, event.cron);
    if (job) {
      await job();
      return;
    }
    const removed = await pruneExpiredAudit(env);
    makeLogger(env).info('audit_prune', {
      removed: removed < 0 ? null : removed,
      retentionDays: env.LOG_RETENTION_DAYS || '30',
    });
  },
};
