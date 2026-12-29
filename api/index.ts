import { handle } from '@hono/vercel';
import { Hono } from 'hono';
import crypto from 'node:crypto';
import { z } from 'zod';
import { replayDeterministicRun, toCents } from '../src/shared/sim.js';

const DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const HEX_64_REGEX = /^[0-9a-f]{64}$/i;

function resolveSeedSecret(): string {
  const secret = process.env.SEED_SECRET;
  if (secret && secret.length > 0) return secret;
  if (process.env.NODE_ENV === 'production') {
    throw new Error('SEED_SECRET must be set in production');
  }
  return 'dev-ticker-dungeon-secret';
}

function isValidCalendarDate(dateStr: string): boolean {
  if (!DATE_REGEX.test(dateStr)) return false;
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function formatUtcDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function isAllowedDailyDate(dateStr: string, now: Date = new Date()): boolean {
  if (!isValidCalendarDate(dateStr)) return false;
  return dateStr <= formatUtcDate(now);
}

function signDailyDate(dailyDate: string, secret = resolveSeedSecret()): string {
  return crypto.createHmac('sha256', secret).update(dailyDate).digest('hex');
}

function verifySeedSignature(dailyDate: string, providedSig: string, secret: string): boolean {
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

const app = new Hono().basePath('/api');

app.get('/health', (c) => c.json({ ok: true, service: 'ticker-dungeon-server' }));

app.get('/v1/daily/seed', (c) => {
  const now = new Date();
  const dailyDate = c.req.query('date') || formatUtcDate(now);
  if (!isAllowedDailyDate(dailyDate, now)) {
    return c.json({ error: 'INVALID_DATE' }, 400);
  }
  return c.json({
    dailyDate,
    seedSignature: signDailyDate(dailyDate),
  });
});

app.post('/v1/runs/submit', async (c) => {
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

  const { dailyDate, seedSignature, actions, claimedNetWorth } = parsed.data;
  const now = new Date();
  if (!isAllowedDailyDate(dailyDate, now)) {
    return c.json({ error: 'INVALID_PAYLOAD' }, 400);
  }

  const secret = resolveSeedSecret();
  if (!verifySeedSignature(dailyDate, seedSignature, secret)) {
    return c.json({ error: 'INVALID_SEED_SIGNATURE' }, 403);
  }

  const verified = replayDeterministicRun(dailyDate, actions);
  if (Math.abs(toCents(verified.netWorth) - toCents(claimedNetWorth)) > 5) {
    return c.json({ error: 'STATE_MISMATCH', verifiedNetWorth: verified.netWorth }, 422);
  }

  return c.json({
    ok: true,
    isVerified: true,
    rank: null,
    verifiedNetWorth: verified.netWorth,
    survivedWaves: verified.survivedWaves,
  });
});

app.get('/v1/leaderboard/:date', (c) => {
  const date = c.req.param('date');
  if (!isValidCalendarDate(date)) {
    return c.json({ error: 'INVALID_DATE' }, 400);
  }
  return c.json({ dailyDate: date, entries: [] });
});

export default handle(app);
