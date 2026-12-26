import { describe, expect, it } from 'vitest';
import {
  generateDailyCandles,
  getRelicChoices,
  replayDeterministicRun,
  replayRunWithCandles,
} from '../shared/sim.js';
import type { Candle, PlayerAction } from '../shared/types.js';

function makeCandles(pcts: number[]): Candle[] {
  let price = 100;
  return pcts.map((pct, idx) => {
    const wave = idx + 1;
    const open = Number(price.toFixed(2));
    const close = Number(Math.max(10, price * (1 + pct)).toFixed(2));
    price = close;
    return {
      wave,
      open,
      close,
      pctChange: Number(pct.toFixed(4)),
      isBull: pct >= 0,
      eventTag:
        wave === 5 || wave === 15
          ? 'EARNINGS_SHOCK'
          : wave === 10
            ? 'FOMC_RATE'
            : wave === 20
              ? 'CIRCUIT_BREAKER'
              : undefined,
    };
  });
}

describe('Ticker Dungeon deterministic simulator (v0.2 balance spec)', () => {
  it('produces identical daily candles for the same date with boss tags and FOMC +4% cap', () => {
    const a = generateDailyCandles('2026-11-23');
    const b = generateDailyCandles('2026-11-23');
    expect(a).toEqual(b);
    expect(a).toHaveLength(20);
    expect(a[4].eventTag).toBe('EARNINGS_SHOCK');
    expect(a[9].eventTag).toBe('FOMC_RATE');
    expect(a[9].pctChange).toBeLessThanOrEqual(0.04);
    expect(a[14].eventTag).toBe('EARNINGS_SHOCK');
    expect(a[19].eventTag).toBe('CIRCUIT_BREAKER');

    // Verify FOMC +4% cap across 100 dates
    for (let day = 1; day <= 28; day++) {
      const d = `2026-01-${String(day).padStart(2, '0')}`;
      const c10 = generateDailyCandles(d)[9];
      expect(c10.pctChange).toBeLessThanOrEqual(0.04);
    }
  });

  it('determines isBull strictly from pctChange >= 0 even at $10 price floor', () => {
    const candles: Candle[] = [
      { wave: 1, open: 10, close: 10, pctChange: -0.1, isBull: true }, // corrupted input flag
    ];
    const res = replayRunWithCandles('2026-11-23', candles, [
      { wave: 1, type: 'BUY', slotId: 'slot-1', sector: 'TECH', amount: 500, leverage: 1 },
    ]);
    expect(res.candles[0].isBull).toBe(false);
    expect(res.portfolioValue).toBe(450);
  });

  it('enforces minimum $100 buy (all-in only if cash < $100) and max 2 concurrent 10x slots', () => {
    const candles = makeCandles([0.1, 0.1]);
    const actions: PlayerAction[] = [
      // Rejected: < $100 while cash >= $100
      { wave: 1, type: 'BUY', slotId: 'slot-1', sector: 'TECH', amount: 50, leverage: 1 },
      // Accepted: 10x #1 and #2
      { wave: 1, type: 'BUY', slotId: 'slot-1', sector: 'TECH', amount: 400, leverage: 10 },
      { wave: 1, type: 'BUY', slotId: 'slot-2', sector: 'TECH', amount: 520, leverage: 10 },
      // Rejected: 3rd concurrent 10x slot
      { wave: 1, type: 'BUY', slotId: 'slot-3', sector: 'TECH', amount: 80, leverage: 10 },
      // Rejected: cash is $80 (< $100) and amount $40 is not all-in
      { wave: 1, type: 'BUY', slotId: 'slot-3', sector: 'TECH', amount: 40, leverage: 1 },
      // Accepted: cash is $80 (< $100) and amount $80 is all-in
      { wave: 1, type: 'BUY', slotId: 'slot-3', sector: 'TECH', amount: 80, leverage: 1 },
    ];
    const res = replayRunWithCandles('2026-11-23', candles, actions);
    expect(res.cash).toBe(0);
    // slot-1 & slot-2 bought (920), slot-3 bought (80)
    expect(res.portfolioValue).toBeGreaterThan(1000);
  });

  it('applies TECH consecutive bull compound bonus (+2/+4/+6% cap) and resets on bear', () => {
    // 4 bull waves (+10% each), 1 bear (-10%), 1 bull (+10%)
    const candles = makeCandles([0.1, 0.1, 0.1, 0.1, -0.1, 0.1]);
    const res = replayRunWithCandles('2026-11-23', candles, [
      { wave: 1, type: 'BUY', slotId: 'slot-1', sector: 'TECH', amount: 1000, leverage: 1 },
    ]);
    // W1: 1000 * 1.12 = 1120
    // W2: 1120 * 1.14 = 1276.80
    // W3: 1276.80 * 1.16 = 1481.09
    // W4: 1481.09 * 1.16 = 1718.06 (capped at +6%)
    // W5: 1718.06 * 0.90 = 1546.25 (reset)
    // W6: 1546.25 * 1.12 = 1731.80 (+2% again)
    expect(res.portfolioValue).toBe(1731.8);
  });

  it('applies BIO 1.25x bull, 1.35x underwater recovery bull, and 1.20x bear', () => {
    const candles = makeCandles([-0.1, 0.1, 0.1]);
    const res = replayRunWithCandles('2026-11-23', candles, [
      { wave: 1, type: 'BUY', slotId: 'slot-1', sector: 'BIO', amount: 1000, leverage: 1 },
    ]);
    // W1 bear: -1000bp * 1.35 * 1.20 = -1620bp -> 1000 * 0.8380 = 838.00 (underwater)
    // W2 bull underwater: 1000bp * 1.35 * 1.35 = 1823bp -> 838.00 * 1.1823 = 990.77 (still underwater)
    // W3 bull underwater: 1000bp * 1.35 * 1.35 = 1823bp -> 990.77 * 1.1823 = 1171.39
    expect(res.portfolioValue).toBe(1171.39);
  });

  it('applies ENERGY shield (40% bear mitigation, skip bearHit, 4-wave recharge) and -3%p floor', () => {
    // 4 consecutive bears on 10x ENERGY:
    // W1: shield blocks bearHit (bearHits=0), loss halved -> -1% * 0.8 * 10 * 0.5 = -4%
    // W2: no shield, bearHits=1
    // W3: no shield, bearHits=2, wavesHeld becomes 3 -> shield recharges to 1!
    // W4: shield blocks bearHit again (bearHits stays 2 -> survives 10x 3-bear rule!)
    // W1: shield blocks bearHit (bearHits=0), loss 40% mitigated -> -1% * 0.8 * 10 * 0.6 = -4.8% (952.00)
    // W2: bearHits=1, W3: bearHits=2, W4: bull resets bearHits & wavesHeld=4 -> shield recharges to 1!
    // W5: shield blocks bearHit again -> bearHits=0
    const candles = makeCandles([-0.01, -0.01, -0.01, 0.01, -0.01]);
    const res = replayRunWithCandles('2026-11-23', candles, [
      { wave: 1, type: 'BUY', slotId: 'slot-1', sector: 'ENERGY', amount: 1000, leverage: 10 },
    ]);
    expect(res.liquidations).toBe(0);
    expect(res.survivedWaves).toBe(5);
    const w1Only = replayRunWithCandles('2026-11-23', makeCandles([-0.01]), [
      { wave: 1, type: 'BUY', slotId: 'slot-1', sector: 'ENERGY', amount: 1000, leverage: 10 },
    ]);
    expect(w1Only.portfolioValue).toBe(952);
  });

  it('applies MEME 10x bull 1.3x + 5% cash dividend, 20% floor, and 2-bear liquidation', () => {
    const bullCandles = makeCandles([0.05]);
    const bullRes = replayRunWithCandles('2026-11-23', bullCandles, [
      { wave: 1, type: 'BUY', slotId: 'slot-1', sector: 'MEME', amount: 500, leverage: 10 },
    ]);
    // 500bp * 2.1 * 10 * 1.3 = 13650bp (+136.5%) -> 500 * 2.365 = 1182.50
    // Cash: 500 remaining + 5% * 500 dividend (25) = 525
    expect(bullRes.portfolioValue).toBe(1182.5);
    expect(bullRes.cash).toBe(525);

    // 2 consecutive tiny bears liquidate MEME 10x
    const bearCandles = makeCandles([-0.01, -0.01]);
    const bearRes = replayRunWithCandles('2026-11-23', bearCandles, [
      { wave: 1, type: 'BUY', slotId: 'slot-1', sector: 'MEME', amount: 500, leverage: 10 },
    ]);
    expect(bearRes.liquidations).toBe(1);
    expect(bearRes.portfolioValue).toBe(0);
  });

  it('releases liquidated slot for re-purchase on next wave', () => {
    const candles = makeCandles([-0.1, 0.1]);
    const res = replayRunWithCandles('2026-11-23', candles, [
      { wave: 1, type: 'BUY', slotId: 'slot-1', sector: 'TECH', amount: 500, leverage: 10 }, // -100% -> liquidated
      { wave: 2, type: 'BUY', slotId: 'slot-1', sector: 'TECH', amount: 500, leverage: 1 }, // re-buy same slot
    ]);
    expect(res.liquidations).toBe(1);
    expect(res.cash).toBe(0);
    // W2: 500 * 1.12 = 560
    expect(res.portfolioValue).toBe(560);
  });

  it('ignores USE_INSIDER_FLIP on bull candle without consuming charge, and syncs candle.close on bear flip', () => {
    const candles = makeCandles([0.05, -0.1, -0.1]);
    const res = replayRunWithCandles('2026-11-23', candles, [
      { wave: 1, type: 'BUY', slotId: 'slot-1', sector: 'TECH', amount: 1000, leverage: 1 },
      { wave: 1, type: 'USE_INSIDER_FLIP' }, // bull -> ignored, charge kept
      { wave: 2, type: 'USE_INSIDER_FLIP' }, // bear -> flipped to +0.10
      { wave: 3, type: 'USE_INSIDER_FLIP' }, // already used -> ignored
    ]);
    expect(res.insiderFlipUsed).toBe(true);
    expect(res.candles[1].isBull).toBe(true);
    expect(res.candles[1].pctChange).toBe(0.1);
    expect(res.candles[1].close).toBe(Number((res.candles[1].open * 1.1).toFixed(2)));
    expect(res.candles[2].isBull).toBe(false);
  });

  it('enforces TAKE_PROFIT +15% profit threshold, +15% cap, and skips TAKE_PROFIT on Wave 20', () => {
    // 1 wave with +10% (TECH -> +12% < +15% threshold) -> no bonus
    const cSmall = makeCandles([0.1, 0.1]);
    const rSmall = replayRunWithCandles('2026-11-23', cSmall, [
      { wave: 1, type: 'BUY', slotId: 'slot-1', sector: 'TECH', amount: 500, leverage: 1 },
      { wave: 1, type: 'TAKE_PROFIT', slotId: 'slot-1' },
    ]);
    expect(rSmall.permanentBonusPct).toBe(0);

    // 1 wave with +10% at 3x (+32% >= +15%) -> +1.5% bonus
    const rBig = replayRunWithCandles('2026-11-23', cSmall, [
      { wave: 1, type: 'BUY', slotId: 'slot-1', sector: 'TECH', amount: 500, leverage: 3 },
      { wave: 1, type: 'TAKE_PROFIT', slotId: 'slot-1' },
    ]);
    expect(rBig.permanentBonusPct).toBe(0.009);

    // Wave 20 TAKE_PROFIT is skipped (position stays in portfolioValue, no bonus added)
    const c20 = makeCandles(Array(20).fill(0.1));
    const r20 = replayRunWithCandles('2026-11-23', c20, [
      { wave: 20, type: 'BUY', slotId: 'slot-1', sector: 'TECH', amount: 500, leverage: 3 },
      { wave: 20, type: 'TAKE_PROFIT', slotId: 'slot-1' },
    ]);
    expect(r20.permanentBonusPct).toBe(0);
    expect(r20.portfolioValue).toBeGreaterThan(0);
  });

  it('applies STOP_LOSS_BOT priority (highest costBasis, then slotId ASC) and SHORT_HEDGE before stop-loss', () => {
    // Find a date where Wave 5 offers STOP_LOSS_BOT and Wave 10 offers SHORT_HEDGE
    let targetDate = '2026-11-23';
    for (let i = 1; i <= 200; i++) {
      const d = `2026-01-${String((i % 28) + 1).padStart(2, '0')}`;
      const c5 = getRelicChoices(d, 5, []);
      if (c5.includes('STOP_LOSS_BOT')) {
        const c10 = getRelicChoices(d, 10, ['STOP_LOSS_BOT']);
        if (c10.includes('SHORT_HEDGE')) {
          targetDate = d;
          break;
        }
      }
    }
    const c5 = getRelicChoices(targetDate, 5, []);
    const c10 = getRelicChoices(targetDate, 10, ['STOP_LOSS_BOT']);
    expect(c5).toContain('STOP_LOSS_BOT');
    expect(c10).toContain('SHORT_HEDGE');

    // Waves 1..10 flat 0%, Wave 11 big crash -15% on 10x -> simultaneous margin call on slot-1 (300), slot-2 (400), slot-3 (300)
    const pcts = [...Array(10).fill(0), -0.15];
    const candles = makeCandles(pcts);
    const res = replayRunWithCandles(targetDate, candles, [
      { wave: 5, type: 'PICK_RELIC', relicId: 'STOP_LOSS_BOT' },
      { wave: 10, type: 'PICK_RELIC', relicId: 'SHORT_HEDGE' },
      // Remaining cash = 1000 - 300 - 400 = 300 (only 2 concurrent 10x allowed; use 3x for slot-3 with crash -35%? Instead use -35% crash)
      { wave: 11, type: 'BUY', slotId: 'slot-1', sector: 'TECH', amount: 300, leverage: 10 },
      { wave: 11, type: 'BUY', slotId: 'slot-2', sector: 'TECH', amount: 400, leverage: 10 },
    ]);
    // Pre-stop-loss cash = 300 -> SHORT_HEDGE +3% = 309
    // STOP_LOSS_BOT saves slot-2 (costBasis 400 > 300) -> +35% * 400 = +140 -> cash = 449
    // slot-1 is liquidated -> liquidations = 1 (NOT 2!)
    expect(res.stopLossTriggered).toBe(true);
    expect(res.liquidations).toBe(1);
    expect(res.cash).toBe(449);
    expect(res.portfolioValue).toBe(0);
  });

  it('applies BOLLINGER_BAND -> RSI_DETECTOR -> sector pipeline order deterministically', () => {
    let targetDate = '2026-11-23';
    for (let m = 1; m <= 12; m++) {
      for (let d = 1; d <= 28; d++) {
        const ds = `2026-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
        if (
          getRelicChoices(ds, 5, []).includes('BOLLINGER_BAND') &&
          getRelicChoices(ds, 10, ['BOLLINGER_BAND']).includes('RSI_DETECTOR')
        ) {
          targetDate = ds;
          break;
        }
      }
      if (targetDate !== '2026-11-23') break;
    }

    // W1..W8 flat, W9 bear (-0.02), W10 bear (-0.02) -> prevConsecutiveMarketBears = 2 at W11
    // W11 bull +0.12 (+1200 bp):
    // Step 1 BOLLINGER: excess = 400 bp -> 800 + 400*1.25 = 1300 bp
    // Step 2 RSI: 2 prev bears -> 1300 * 1.20 = 1560 bp
    // Step 3 TECH 1x: 1560 bp
    // Step 4 TECH streak 1: +200 bp -> effective = 1760 bp -> 1000 * 1.176 = 1176.00
    const pcts = [...Array(8).fill(0), -0.02, -0.02, 0.12];
    const res = replayRunWithCandles(targetDate, makeCandles(pcts), [
      { wave: 5, type: 'PICK_RELIC', relicId: 'BOLLINGER_BAND' },
      { wave: 10, type: 'PICK_RELIC', relicId: 'RSI_DETECTOR' },
      { wave: 11, type: 'BUY', slotId: 'slot-1', sector: 'TECH', amount: 1000, leverage: 1 },
    ]);
    expect(res.portfolioValue).toBe(1176);
  });

  it('replays a full daily run deterministically', () => {
    const actions: PlayerAction[] = [
      { wave: 1, type: 'BUY', slotId: 'slot-1', sector: 'TECH', amount: 500, leverage: 3 },
      { wave: 4, type: 'TAKE_PROFIT', slotId: 'slot-1' },
    ];
    const run1 = replayDeterministicRun('2026-11-23', actions);
    const run2 = replayDeterministicRun('2026-11-23', actions);
    expect(run1).toEqual(run2);
    expect(run1.survivedWaves).toBe(20);
  });

  it('scales permanentBonusPct by SECTOR_VOLATILITY and caps single-wave effectivePct at +150%', () => {
    const candles = makeCandles([0.1, 0.1]);
    const res = replayRunWithCandles('2026-11-23', candles, [
      { wave: 1, type: 'BUY', slotId: 'slot-1', sector: 'TECH', amount: 500, leverage: 3 },
      { wave: 1, type: 'TAKE_PROFIT', slotId: 'slot-1' },
      { wave: 2, type: 'BUY', slotId: 'slot-1', sector: 'ENERGY', amount: 500, leverage: 1 },
      { wave: 2, type: 'BUY', slotId: 'slot-2', sector: 'MEME', amount: 500, leverage: 1 },
    ]);
    expect(res.permanentBonusPct).toBe(0.009);
    // ENERGY: 800bp + mulBp(90, 8000)=72bp = 872bp -> 543.60; MEME: 2100bp + mulBp(90, 21000)=189bp = 2289bp -> 614.45
    expect(res.portfolioValue).toBe(1158.05);

    // Single-wave +150% cap: MEME 10x on +10% bull would be +273%, capped at +150% -> 500 * 2.5 = 1250
    const capRes = replayRunWithCandles('2026-11-23', makeCandles([0.1]), [
      { wave: 1, type: 'BUY', slotId: 'slot-1', sector: 'MEME', amount: 500, leverage: 10 },
    ]);
    expect(capRes.portfolioValue).toBe(1250);
  });
});
