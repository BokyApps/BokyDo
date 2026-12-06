import { updateApplyRequestSchema, updateDismissRequestSchema } from '@bokydo/shared';
import type { FastifyInstance } from 'fastify';
import { RateLimiter } from '../auth/rate-limiter.js';
import { requireRecentAuth, requireSession } from '../http/access.js';
import { parseBody } from '../http/validation.js';
import { UpdateError, type UpdateService } from './service.js';

export function registerUpdateRoutes(app: FastifyInstance, deps: { updates: UpdateService }): void {
  const { updates } = deps;
  const config = { access: 'admin', setup: 'after' } as const;

  const checkLimiter = new RateLimiter({
    windowMs: 60_000,
    maxPerWindow: 6,
    freeFailures: Number.POSITIVE_INFINITY,
    maxBackoffMs: 0,
  });
  app.get('/api/v1/admin/updates', { config }, async () => updates.status());

  app.post('/api/v1/admin/updates/check', { config }, async (req, reply) => {
    const userId = requireSession(req).user.id;
    const limit = checkLimiter.attempt(userId);
    if (!limit.allowed) {
      reply.header('Retry-After', String(limit.retryAfterSeconds));
      return reply.status(429).send({ error: 'too_many_requests' });
    }
    return updates.checkNow();
  });

  app.post('/api/v1/admin/updates/dismiss', { config }, async (req, reply) => {
    const body = parseBody(updateDismissRequestSchema, req.body, reply);
    if (!body) return;
    return updates.dismiss(body.digest, {
      userId: requireSession(req).user.id,
      ip: req.ip,
    });
  });

  app.post(
    '/api/v1/admin/updates/apply',
    {
      config: {
        access: 'admin',
        setup: 'after',
        rateLimit: {
          max: 10,
          timeWindow: 5 * 60_000,
          keyGenerator: (req) => req.session?.user.id ?? req.ip,
        },
      },
    },
    async (req, reply) => {
      const body = parseBody(updateApplyRequestSchema, req.body, reply);
      if (!body) return;
      if (!requireRecentAuth(req, reply)) return;
      const userId = requireSession(req).user.id;
      try {
        const status = await updates.applyUpdate({
          targetDigest: body.targetDigest,
          ...(body.createBackup !== undefined ? { createBackup: body.createBackup } : {}),
          actorUserId: userId,
          ip: req.ip,
        });
        return reply.status(202).send(status);
      } catch (err) {
        if (err instanceof UpdateError) {
          if (
            err.code === 'no_ready_update' ||
            err.code === 'update_target_changed' ||
            err.code === 'update_in_progress' ||
            err.code === 'updater_not_configured'
          ) {
            return reply.status(409).send({ error: 'conflict', message: err.code });
          }
          if (err.code === 'updater_blocked') {
            return reply.status(400).send({
              error: 'updater_blocked',
              message: err.reason ?? err.code,
            });
          }
          return reply.status(502).send({
            error: 'updater_failed',
            message: err.reason ?? 'updater_failed',
          });
        }
        throw err;
      }
    },
  );
}
