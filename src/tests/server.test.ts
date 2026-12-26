import { afterEach, describe, expect, it } from 'vitest';
import { LeaderboardDb } from '../server/db.js';
import { createApp, resolveSeedSecret } from '../server/index.js';
import { replayDeterministicRun } from '../shared/sim.js';

const TEST_SECRET = 'test-secret-for-vitest';
const FIXED_NOW = new Date('2026-11-23T12:00:00.000Z');

describe('Ticker Dungeon HTTP API & SQLite DB', () => {
  const dbs: LeaderboardDb[] = [];

  function setup() {
    const db = new LeaderboardDb(':memory:');
    dbs.push(db);
    let tick = FIXED_NOW.getTime();
    const app = createApp({
      db,
      seedSecret: TEST_SECRET,
      now: () => new Date((tick += 100)),
    });
    return { app, db };
  }

  afterEach(() => {
    while (dbs.length > 0) {
      dbs.pop()!.close();
    }
  });

  it('returns health status', async () => {
    const { app } = setup();
    const res = await app.request('/health');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, service: 'ticker-dungeon-server' });
  });

  it('validates dailyDate on /api/v1/daily/seed and rejects invalid or future dates', async () => {
    const { app } = setup();

    const okRes = await app.request('/api/v1/daily/seed?date=2026-11-23');
    expect(okRes.status).toBe(200);
    const body = (await okRes.json()) as { dailyDate: string; seedSignature: string };
    expect(body.dailyDate).toBe('2026-11-23');
    expect(body.seedSignature).toMatch(/^[0-9a-f]{64}$/);

    const invalidCal = await app.request('/api/v1/daily/seed?date=2026-02-30');
    expect(invalidCal.status).toBe(400);

    const nonsense = await app.request('/api/v1/daily/seed?date=2026-99-99');
    expect(nonsense.status).toBe(400);

    const future = await app.request('/api/v1/daily/seed?date=2026-11-24');
    expect(future.status).toBe(400);
  });

  it('submits verified run, checks 0.05 tolerance boundary, and blocks 422 from DB', async () => {
    const { app } = setup();
    const seedRes = await app.request('/api/v1/daily/seed?date=2026-11-23');
    const { seedSignature } = (await seedRes.json()) as { seedSignature: string };

    const actions = [
      { wave: 1, type: 'BUY' as const, slotId: 'slot-1' as const, sector: 'TECH' as const, amount: 500, leverage: 1 as const },
    ];
    const verified = replayDeterministicRun('2026-11-23', actions);

    // Within 0.05 boundary -> 200
    const passRes = await app.request('/api/v1/runs/submit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        steamId: 'player-a',
        dailyDate: '2026-11-23',
        seedSignature,
        actions,
        claimedNetWorth: Number((verified.netWorth + 0.05).toFixed(2)),
      }),
    });
    expect(passRes.status).toBe(200);
    const passJson = (await passRes.json()) as Record<string, unknown>;
    expect(passJson).toMatchObject({
      ok: true,
      isVerified: true,
      rank: 1,
      verifiedNetWorth: verified.netWorth,
      survivedWaves: verified.survivedWaves,
    });

    // Exceeds 0.05 -> 422 STATE_MISMATCH and NOT written to DB
    const failRes = await app.request('/api/v1/runs/submit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        steamId: 'cheater-x',
        dailyDate: '2026-11-23',
        seedSignature,
        actions,
        claimedNetWorth: Number((verified.netWorth + 0.06).toFixed(2)),
      }),
    });
    expect(failRes.status).toBe(422);

    const lbRes = await app.request('/api/v1/leaderboard/2026-11-23');
    const lb = (await lbRes.json()) as { entries: Array<{ steam_id: string }> };
    expect(lb.entries.map((e) => e.steam_id)).toEqual(['player-a']);
  });

  it('rejects tampered and multibyte 64-char signatures with 403 (never 500)', async () => {
    const { app } = setup();
    const seedRes = await app.request('/api/v1/daily/seed?date=2026-11-23');
    const { seedSignature } = (await seedRes.json()) as { seedSignature: string };

    // 1-char tamper
    const tampered = (seedSignature[0] === 'a' ? 'b' : 'a') + seedSignature.slice(1);
    const r1 = await app.request('/api/v1/runs/submit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        steamId: 'player-a',
        dailyDate: '2026-11-23',
        seedSignature: tampered,
        actions: [],
        claimedNetWorth: 1000,
      }),
    });
    expect(r1.status).toBe(403);

    // 64-char multibyte Korean string (byteLength 192 != 64)
    const multibyte64 = '가'.repeat(64);
    const r2 = await app.request('/api/v1/runs/submit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        steamId: 'player-a',
        dailyDate: '2026-11-23',
        seedSignature: multibyte64,
        actions: [],
        claimedNetWorth: 1000,
      }),
    });
    expect(r2.status).toBe(403);

    // Broken JSON -> 400 (not 500)
    const r3 = await app.request('/api/v1/runs/submit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{not-valid-json',
    });
    expect(r3.status).toBe(400);
  });

  it('returns null from getRank for missing steamId and orders ties by survived_waves DESC, updated_at ASC', () => {
    const { db } = setup();
    expect(db.getRank('2026-11-23', 'ghost-user')).toBeNull();

    db.upsertScore('2026-11-23', 'p-late', 1500, 20, 2000);
    db.upsertScore('2026-11-23', 'p-early', 1500, 20, 1000);
    db.upsertScore('2026-11-23', 'p-fewer-waves', 1500, 15, 500);
    db.upsertScore('2026-11-23', 'p-top', 2000, 20, 3000);

    expect(db.getTop('2026-11-23').map((e) => e.steam_id)).toEqual([
      'p-top',
      'p-early',
      'p-late',
      'p-fewer-waves',
    ]);
    expect(db.getRank('2026-11-23', 'p-top')).toBe(1);
    expect(db.getRank('2026-11-23', 'p-early')).toBe(2);
    expect(db.getRank('2026-11-23', 'p-late')).toBe(3);
    expect(db.getRank('2026-11-23', 'p-fewer-waves')).toBe(4);
    expect(db.getRank('2026-11-23', 'ghost-user')).toBeNull();
  });

  it('fails fast when SEED_SECRET is missing in production', () => {
    const prevEnv = process.env.NODE_ENV;
    const prevSecret = process.env.SEED_SECRET;
    try {
      process.env.NODE_ENV = 'production';
      delete process.env.SEED_SECRET;
      expect(() => resolveSeedSecret()).toThrow('SEED_SECRET must be set in production');
    } finally {
      process.env.NODE_ENV = prevEnv;
      if (prevSecret !== undefined) process.env.SEED_SECRET = prevSecret;
    }
  });
});
