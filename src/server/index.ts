import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { Hono } from 'hono';
import { z } from 'zod';
import { replayDeterministicRun, toCents } from '../shared/sim.js';
import { LeaderboardDb } from './db.js';

const DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const HEX_64_REGEX = /^[0-9a-f]{64}$/i;

export function resolveSeedSecret(override?: string): string {
  const secret = override ?? process.env.SEED_SECRET;
  if (secret && secret.length > 0) return secret;
  if (process.env.NODE_ENV === 'production') {
    throw new Error('SEED_SECRET must be set in production');
  }
  return 'dev-ticker-dungeon-secret';
}

export function isValidCalendarDate(dateStr: string): boolean {
  if (!DATE_REGEX.test(dateStr)) return false;
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

export function formatUtcDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export function isAllowedDailyDate(dateStr: string, now: Date = new Date()): boolean {
  if (!isValidCalendarDate(dateStr)) return false;
  return dateStr <= formatUtcDate(now);
}

export function signDailyDate(dailyDate: string, secret = resolveSeedSecret()): string {
  return crypto.createHmac('sha256', secret).update(dailyDate).digest('hex');
}

export function verifySeedSignature(dailyDate: string, providedSig: string, secret: string): boolean {
  if (!HEX_64_REGEX.test(providedSig)) return false;
  const actual = Buffer.from(providedSig.toLowerCase(), 'hex');
  const expected = Buffer.from(signDailyDate(dailyDate, secret), 'hex');
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}

const SlotIdSchema = z.enum(['slot-1', 'slot-2', 'slot-3', 'slot-4']);
const RelicIdSchema = z.enum([
  'RSI_DETECTOR',
  'BOLLINGER_BAND',
  'MA20_SUPPORT',
  'STOP_LOSS_BOT',
  'GOLDEN_CROSS',
  'SHORT_HEDGE',
]);

const ActionSchema = z.discriminatedUnion('type', [
  z.object({
    wave: z.number().int().min(1).max(20),
    type: z.literal('BUY'),
    slotId: SlotIdSchema,
    sector: z.enum(['TECH', 'BIO', 'ENERGY', 'MEME']),
    amount: z.number().positive(),
    leverage: z.union([z.literal(1), z.literal(3), z.literal(10)]),
  }),
  z.object({
    wave: z.number().int().min(1).max(20),
    type: z.literal('TAKE_PROFIT'),
    slotId: SlotIdSchema,
  }),
  z.object({
    wave: z.number().int().min(1).max(20),
    type: z.literal('USE_INSIDER_FLIP'),
  }),
  z.object({
    wave: z.number().int().min(1).max(20),
    type: z.literal('PICK_RELIC'),
    relicId: RelicIdSchema,
  }),
]);

const SubmitSchema = z.object({
  steamId: z.string().min(3).max(64),
  dailyDate: z.string().regex(DATE_REGEX),
  seedSignature: z.string().length(64),
  actions: z.array(ActionSchema).max(200),
  claimedNetWorth: z.number().nonnegative(),
});

export interface CreateAppOptions {
  db?: LeaderboardDb;
  seedSecret?: string;
  now?: () => Date;
  staticDir?: string;
}

export function createApp(options: CreateAppOptions = {}): Hono {
  const secret = resolveSeedSecret(options.seedSecret);
  const db = options.db ?? new LeaderboardDb();
  const getNow = options.now ?? (() => new Date());
  const app = new Hono();

  app.get('/health', (c) => c.json({ ok: true, service: 'ticker-dungeon-server' }));

  app.get('/api/v1/daily/seed', (c) => {
    const now = getNow();
    const dailyDate = c.req.query('date') || formatUtcDate(now);
    if (!isAllowedDailyDate(dailyDate, now)) {
      return c.json({ error: 'INVALID_DATE' }, 400);
    }
    return c.json({
      dailyDate,
      seedSignature: signDailyDate(dailyDate, secret),
    });
  });

  app.post('/api/v1/runs/submit', async (c) => {
    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return c.json({ error: 'INVALID_PAYLOAD' }, 400);
    }

    const parsed = SubmitSchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json({ error: 'INVALID_PAYLOAD', details: parsed.error.flatten() }, 400);
    }

    const { steamId, dailyDate, seedSignature, actions, claimedNetWorth } = parsed.data;
    const now = getNow();
    if (!isAllowedDailyDate(dailyDate, now)) {
      return c.json({ error: 'INVALID_PAYLOAD' }, 400);
    }

    if (!verifySeedSignature(dailyDate, seedSignature, secret)) {
      return c.json({ error: 'INVALID_SEED_SIGNATURE' }, 403);
    }

    const verified = replayDeterministicRun(dailyDate, actions);
    // Integer cents tolerance check (<= 5 cents = $0.05)
    if (Math.abs(toCents(verified.netWorth) - toCents(claimedNetWorth)) > 5) {
      return c.json({ error: 'STATE_MISMATCH', verifiedNetWorth: verified.netWorth }, 422);
    }

    db.upsertScore(dailyDate, steamId, verified.netWorth, verified.survivedWaves, now.getTime());
    const rank = db.getRank(dailyDate, steamId);
    return c.json({
      ok: true,
      isVerified: true,
      rank,
      verifiedNetWorth: verified.netWorth,
      survivedWaves: verified.survivedWaves,
    });
  });

  app.get('/api/v1/leaderboard/:date', (c) => {
    const date = c.req.param('date');
    if (!isValidCalendarDate(date)) {
      return c.json({ error: 'INVALID_DATE' }, 400);
    }
    return c.json({ dailyDate: date, entries: db.getTop(date, 50) });
  });

  const staticRoot = options.staticDir ?? path.resolve(process.cwd(), 'dist-client');
  if (fs.existsSync(path.join(staticRoot, 'index.html'))) {
    const relRoot = path.relative(process.cwd(), staticRoot) || '.';
    app.use('/*', serveStatic({ root: relRoot }));
  }

  return app;
}

const isDirectEntry =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectEntry && process.env.NODE_ENV !== 'test') {
  const db = new LeaderboardDb();
  const app = createApp({ db });
  const port = Number(process.env.PORT || 3000);
  serve({ fetch: app.fetch, port }, () => {
    console.log(`Ticker Dungeon server listening on :${port}`);
  });
}
