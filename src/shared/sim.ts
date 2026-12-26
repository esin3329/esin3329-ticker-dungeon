import type {
  Candle,
  Leverage,
  PlayerAction,
  RelicId,
  Sector,
  SimulationResult,
  SimulationSnapshot,
  SlotId,
  UnitPosition,
  WaveEventLog,
} from './types.js';

export const TOTAL_WAVES = 20;
export const INITIAL_CASH_CENTS = 100_000; // $1,000.00
export const MIN_BUY_CENTS = 10_000; // $100.00
export const MAX_TEN_X_SLOTS = 2;
export const MAX_RELICS = 3;
export const BOSS_RELIC_WAVES = new Set<number>([5, 10, 15]);

export const VALID_SLOTS: readonly SlotId[] = ['slot-1', 'slot-2', 'slot-3', 'slot-4'] as const;
const VALID_SLOT_SET = new Set<string>(VALID_SLOTS);

export const ALL_RELICS: readonly RelicId[] = [
  'RSI_DETECTOR',
  'BOLLINGER_BAND',
  'MA20_SUPPORT',
  'STOP_LOSS_BOT',
  'GOLDEN_CROSS',
  'SHORT_HEDGE',
] as const;

// Volatility in basis points (10000 bp = 1.0x)
const SECTOR_VOLATILITY_BP: Record<Sector, number> = {
  TECH: 10_000,
  BIO: 13_500,
  ENERGY: 8_000,
  MEME: 21_000,
};

interface InternalPosition {
  slotId: SlotId;
  sector: Sector;
  costBasisCents: number;
  currentValueCents: number;
  leverage: Leverage;
  consecutiveBearHits: number;
  consecutiveBullHits: number;
  shieldStacks: number;
  wavesHeld: number;
}

export function toCents(dollars: number): number {
  return Math.round(dollars * 100);
}

export function fromCents(cents: number): number {
  return Number((cents / 100).toFixed(2));
}

function mulBp(value: number, bp: number): number {
  return Math.round((value * bp) / 10_000);
}

/**
 * Mulberry32 deterministic PRNG so client and server generate identical daily charts.
 */
export function createSeededRng(seedStr: string): () => number {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < seedStr.length; i++) {
    h ^= seedStr.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  let a = h >>> 0;
  return function next(): number {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function generateDailyCandles(dailyDate: string, totalWaves = TOTAL_WAVES): Candle[] {
  const rng = createSeededRng(`TICKER_DUNGEON::${dailyDate}`);
  const candles: Candle[] = [];
  let priceCents = 10_000; // $100.00

  for (let wave = 1; wave <= totalWaves; wave++) {
    const raw = (rng() - 0.48) * 0.27; // v0.2 drift 0.48, swing 0.27
    let eventTag: Candle['eventTag'];
    let pctChange = raw;

    if (wave === 5 || wave === 15) {
      eventTag = 'EARNINGS_SHOCK';
      pctChange *= 1.6;
    } else if (wave === 10) {
      eventTag = 'FOMC_RATE';
      pctChange = Math.min(0.04, pctChange - 0.11);
    } else if (wave === 20) {
      eventTag = 'CIRCUIT_BREAKER';
      pctChange *= 2.0;
    }

    const pctBp = Math.round(pctChange * 10_000);
    const openCents = priceCents;
    const closeCents = Math.max(1_000, Math.round((priceCents * (10_000 + pctBp)) / 10_000));
    priceCents = closeCents;

    candles.push({
      wave,
      open: fromCents(openCents),
      close: fromCents(closeCents),
      pctChange: Number((pctBp / 10_000).toFixed(4)),
      isBull: pctBp >= 0,
      eventTag,
    });
  }
  return candles;
}

/**
 * Deterministic 3-of-N relic choices offered after surviving a boss wave (5, 10, 15).
 */
export function getRelicChoices(dailyDate: string, wave: number, ownedRelics: readonly RelicId[]): RelicId[] {
  const owned = new Set(ownedRelics);
  const pool = ALL_RELICS.filter((r) => !owned.has(r));
  const rng = createSeededRng(`TICKER_DUNGEON::RELIC::${dailyDate}::${wave}`);
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = pool[i];
    pool[i] = pool[j];
    pool[j] = tmp;
  }
  return pool.slice(0, 3);
}

function applyPreMarketBuys(
  waveActions: readonly PlayerAction[],
  positions: Map<SlotId, InternalPosition>,
  cashCents: number
): number {
  for (const act of waveActions) {
    if (act.type !== 'BUY') continue;
    if (!VALID_SLOT_SET.has(act.slotId) || positions.has(act.slotId)) continue;

    const amountCents = toCents(act.amount);
    if (amountCents <= 0 || amountCents > cashCents) continue;

    if (cashCents >= MIN_BUY_CENTS) {
      if (amountCents < MIN_BUY_CENTS) continue;
    } else if (amountCents !== cashCents) {
      continue;
    }

    if (act.leverage === 10) {
      let tenXCount = 0;
      for (const p of positions.values()) {
        if (p.leverage === 10) tenXCount += 1;
      }
      if (tenXCount >= MAX_TEN_X_SLOTS) continue;
    }

    cashCents -= amountCents;
    positions.set(act.slotId, {
      slotId: act.slotId,
      sector: act.sector,
      costBasisCents: amountCents,
      currentValueCents: amountCents,
      leverage: act.leverage,
      consecutiveBearHits: 0,
      consecutiveBullHits: 0,
      shieldStacks: act.sector === 'ENERGY' ? 1 : 0,
      wavesHeld: 0,
    });
  }
  return cashCents;
}

function toPublicPositions(positions: Map<SlotId, InternalPosition>): UnitPosition[] {
  return VALID_SLOTS.filter((slot) => positions.has(slot)).map((slot) => {
    const p = positions.get(slot)!;
    return {
      slotId: p.slotId,
      sector: p.sector,
      costBasis: fromCents(p.costBasisCents),
      currentValue: fromCents(p.currentValueCents),
      leverage: p.leverage,
      consecutiveBearHits: p.consecutiveBearHits,
      consecutiveBullHits: p.consecutiveBullHits,
      shieldStacks: p.shieldStacks,
      wavesHeld: p.wavesHeld,
      liquidated: false,
    };
  });
}

/**
 * Full deterministic simulation returning rich UI snapshot (positions, events, bankruptcy).
 * Optionally applies pre-market BUY actions for `preMarketWave` without resolving that wave's candle yet.
 */
export function simulateSnapshotWithCandles(
  dailyDate: string,
  baseCandles: readonly Candle[],
  actions: readonly PlayerAction[],
  options: { preMarketWave?: number } = {}
): SimulationSnapshot {
  let cashCents = INITIAL_CASH_CENTS;
  let permanentBonusBp = 0;
  let liquidations = 0;
  let insiderFlipsRemaining = 1;
  let insiderFlipUsed = false;
  let stopLossTriggered = false;
  let prevConsecutiveMarketBears = 0;
  let bankrupt = false;
  let lastWaveEvent: WaveEventLog | undefined;

  const relics: RelicId[] = [];
  const relicSet = new Set<RelicId>();
  const positions = new Map<SlotId, InternalPosition>();
  const playedCandles: Candle[] = [];

  const actionsByWave = new Map<number, PlayerAction[]>();
  for (const act of actions) {
    const list = actionsByWave.get(act.wave) ?? [];
    list.push(act);
    actionsByWave.set(act.wave, list);
  }

  let survivedWaves = 0;

  for (const baseCandle of baseCandles) {
    const candle: Candle = { ...baseCandle };
    let candlePctBp = Math.round(candle.pctChange * 10_000);
    candle.isBull = candlePctBp >= 0;
    const waveActions = actionsByWave.get(candle.wave) ?? [];

    const waveEvent: WaveEventLog = {
      wave: candle.wave,
      liquidatedSlots: [],
      shieldBlockedSlots: [],
      flippedToBull: false,
    };

    // 1. Pre-market phase: process BUY
    cashCents = applyPreMarketBuys(waveActions, positions, cashCents);

    // 2. Market phase: process USE_INSIDER_FLIP (only on bear candle; ignored & unconsumed on bull)
    for (const act of waveActions) {
      if (act.type === 'USE_INSIDER_FLIP' && insiderFlipsRemaining > 0 && candlePctBp < 0) {
        insiderFlipsRemaining -= 1;
        insiderFlipUsed = true;
        waveEvent.flippedToBull = true;
        candlePctBp = Math.abs(candlePctBp);
        candle.pctChange = Number((candlePctBp / 10_000).toFixed(4));
        candle.isBull = true;
        const openCents = toCents(candle.open);
        candle.close = fromCents(Math.max(1_000, Math.round((openCents * (10_000 + candlePctBp)) / 10_000)));
        break;
      }
    }
    playedCandles.push(candle);

    const isBull = candlePctBp >= 0;

    let hasEnergyAtMarketStart = false;
    for (const p of positions.values()) {
      if (p.sector === 'ENERGY') {
        hasEnergyAtMarketStart = true;
        break;
      }
    }

    // Step 1 (BOLLINGER_BAND): |basePct| > 8% (800 bp)
    let r1Bp = candlePctBp;
    if (relicSet.has('BOLLINGER_BAND') && Math.abs(candlePctBp) > 800) {
      const excessBp = Math.abs(candlePctBp) - 800;
      r1Bp = isBull ? 800 + Math.round(excessBp * 1.25) : -(800 + Math.round(excessBp * 0.5));
    }

    // Step 2 (RSI_DETECTOR): previous 2 waves were both bear
    let r2Bp = r1Bp;
    if (relicSet.has('RSI_DETECTOR') && prevConsecutiveMarketBears >= 2) {
      r2Bp = isBull ? Math.round(r1Bp * 1.2) : Math.round(r1Bp * 0.8);
    }

    // Step 3 & Step 4: compute nextValCents per position
    const nextVals = new Map<SlotId, number>();
    for (const pos of positions.values()) {
      let r3Bp = Math.round((r2Bp * SECTOR_VOLATILITY_BP[pos.sector] * pos.leverage) / 10_000);
      let shieldBlockedBearHit = false;

      if (pos.sector === 'BIO') {
        if (isBull) {
          r3Bp = Math.round(r3Bp * (pos.currentValueCents < pos.costBasisCents ? 1.35 : 1.25));
        } else {
          r3Bp = Math.round(r3Bp * 1.2);
        }
      } else if (pos.sector === 'MEME' && pos.leverage === 10 && isBull) {
        r3Bp = Math.round(r3Bp * 1.3);
      } else if (pos.sector === 'ENERGY' && !isBull && pos.shieldStacks >= 1) {
        r3Bp = Math.round(r3Bp * 0.6);
        pos.shieldStacks -= 1;
        shieldBlockedBearHit = true;
        waveEvent.shieldBlockedSlots.push(pos.slotId);
      }

      if (isBull) {
        pos.consecutiveBearHits = 0;
        pos.consecutiveBullHits += 1;
      } else {
        pos.consecutiveBullHits = 0;
        if (!shieldBlockedBearHit) {
          pos.consecutiveBearHits += 1;
        }
      }

      const techStreakBonusBp =
        pos.sector === 'TECH' && isBull ? Math.min(3, pos.consecutiveBullHits) * 200 : 0;
      const scaledPermBonusBp = isBull ? mulBp(permanentBonusBp, SECTOR_VOLATILITY_BP[pos.sector]) : 0;
      const effectivePctBp = Math.min(15_000, r3Bp + (isBull ? scaledPermBonusBp + techStreakBonusBp : 0));
      const nextValCents = Math.round((pos.currentValueCents * (10_000 + effectivePctBp)) / 10_000);
      nextVals.set(pos.slotId, nextValCents);
    }

    // Step 5-1: SHORT_HEDGE (+3% interest on cash before stop-loss / margin-call settlement)
    if (!isBull && relicSet.has('SHORT_HEDGE')) {
      const interestCents = mulBp(cashCents, 300);
      cashCents += interestCents;
      if (interestCents > 0) waveEvent.shortHedgeInterest = fromCents(interestCents);
    }

    // Step 5-2: Margin call evaluation & STOP_LOSS_BOT priority
    const reductionBp = (hasEnergyAtMarketStart ? 300 : 0) + (relicSet.has('MA20_SUPPORT') ? 500 : 0);
    const marginCalled: InternalPosition[] = [];

    for (const pos of positions.values()) {
      const nextValCents = nextVals.get(pos.slotId)!;
      const baseFloorBp = pos.sector === 'MEME' ? 2_000 : 1_000;
      const floorBp = Math.max(300, baseFloorBp - reductionBp);
      const floorCents = mulBp(pos.costBasisCents, floorBp);
      const bearLimit = pos.sector === 'MEME' && pos.leverage === 10 ? 2 : 3;

      if (nextValCents <= floorCents || (pos.leverage === 10 && pos.consecutiveBearHits >= bearLimit)) {
        marginCalled.push(pos);
      }
    }

    if (marginCalled.length > 0) {
      marginCalled.sort((a, b) => {
        if (b.costBasisCents !== a.costBasisCents) return b.costBasisCents - a.costBasisCents;
        return a.slotId.localeCompare(b.slotId);
      });

      let startIdx = 0;
      if (relicSet.has('STOP_LOSS_BOT') && !stopLossTriggered) {
        const saved = marginCalled[0];
        stopLossTriggered = true;
        const recoveredCents = mulBp(saved.costBasisCents, 3_500);
        cashCents += recoveredCents;
        positions.delete(saved.slotId);
        waveEvent.stopLossSavedSlot = saved.slotId;
        waveEvent.stopLossRecovered = fromCents(recoveredCents);
        startIdx = 1;
      }

      for (let i = startIdx; i < marginCalled.length; i++) {
        positions.delete(marginCalled[i].slotId);
        waveEvent.liquidatedSlots.push(marginCalled[i].slotId);
        liquidations += 1;
      }
    }

    // Update surviving positions
    for (const pos of positions.values()) {
      pos.currentValueCents = nextVals.get(pos.slotId)!;
      pos.wavesHeld += 1;
    }

    // Step 5-3: MEME 10x bull dividend (costBasis * 5%)
    if (isBull) {
      let divTotalCents = 0;
      for (const pos of positions.values()) {
        if (pos.sector === 'MEME' && pos.leverage === 10) {
          const divCents = mulBp(pos.costBasisCents, 500);
          cashCents += divCents;
          divTotalCents += divCents;
        }
      }
      if (divTotalCents > 0) waveEvent.memeDividendTotal = fromCents(divTotalCents);
    }

    // Step 5-4: ENERGY 3-wave shield recharge (max 1)
    for (const pos of positions.values()) {
      if (pos.sector === 'ENERGY' && pos.wavesHeld > 0 && pos.wavesHeld % 4 === 0) {
        pos.shieldStacks = Math.min(1, pos.shieldStacks + 1);
      }
    }

    prevConsecutiveMarketBears = isBull ? 0 : prevConsecutiveMarketBears + 1;
    lastWaveEvent = waveEvent;

    // 3. Settlement phase: TAKE_PROFIT (skipped on Wave 20)
    if (candle.wave < TOTAL_WAVES) {
      for (const act of waveActions) {
        if (act.type !== 'TAKE_PROFIT') continue;
        const pos = positions.get(act.slotId);
        if (!pos) continue;

        cashCents += pos.currentValueCents;
        const minProfitValCents = mulBp(pos.costBasisCents, 11_500);
        if (pos.currentValueCents >= minProfitValCents) {
          const stepBp = relicSet.has('GOLDEN_CROSS') ? 140 : 90;
          const capBp = relicSet.has('GOLDEN_CROSS') ? 1_400 : 900;
          permanentBonusBp = Math.min(capBp, permanentBonusBp + stepBp);
        }
        positions.delete(act.slotId);
      }
    }

    survivedWaves = candle.wave;
    let activeValueCents = 0;
    for (const pos of positions.values()) {
      activeValueCents += pos.currentValueCents;
    }
    if (cashCents + activeValueCents <= 0) {
      bankrupt = true;
      break;
    }

    // Boss wave relic selection (Wave 5, 10, 15)
    if (BOSS_RELIC_WAVES.has(candle.wave) && relics.length < MAX_RELICS) {
      const choices = getRelicChoices(dailyDate, candle.wave, relics);
      for (const act of waveActions) {
        if (act.type === 'PICK_RELIC' && choices.includes(act.relicId) && !relicSet.has(act.relicId)) {
          relics.push(act.relicId);
          relicSet.add(act.relicId);
          break;
        }
      }
    }
  }

  // Optional pre-market preview for the next wave (applies BUY actions before market opens)
  if (!bankrupt && options.preMarketWave !== undefined) {
    const preActions = actionsByWave.get(options.preMarketWave) ?? [];
    cashCents = applyPreMarketBuys(preActions, positions, cashCents);
  }

  let portfolioValueCents = 0;
  for (const pos of positions.values()) {
    portfolioValueCents += pos.currentValueCents;
  }
  const netWorthCents = cashCents + portfolioValueCents;

  return {
    survivedWaves,
    cash: fromCents(cashCents),
    portfolioValue: fromCents(portfolioValueCents),
    netWorth: fromCents(netWorthCents),
    permanentBonusPct: Number((permanentBonusBp / 10_000).toFixed(4)),
    liquidations,
    relics,
    stopLossTriggered,
    insiderFlipUsed,
    candles: playedCandles,
    positions: toPublicPositions(positions),
    bankrupt,
    lastWaveEvent,
  };
}

/**
 * Deterministic headless run replay with injected candles (used by tests and replayDeterministicRun).
 */
export function replayRunWithCandles(
  dailyDate: string,
  baseCandles: readonly Candle[],
  actions: readonly PlayerAction[]
): SimulationResult {
  const snap = simulateSnapshotWithCandles(dailyDate, baseCandles, actions);
  return {
    survivedWaves: snap.survivedWaves,
    cash: snap.cash,
    portfolioValue: snap.portfolioValue,
    netWorth: snap.netWorth,
    permanentBonusPct: snap.permanentBonusPct,
    liquidations: snap.liquidations,
    relics: snap.relics,
    stopLossTriggered: snap.stopLossTriggered,
    insiderFlipUsed: snap.insiderFlipUsed,
    candles: snap.candles,
  };
}

/**
 * Deterministic headless run replay used by both client preview and server anti-cheat verification.
 */
export function replayDeterministicRun(dailyDate: string, actions: readonly PlayerAction[]): SimulationResult {
  const candles = generateDailyCandles(dailyDate);
  return replayRunWithCandles(dailyDate, candles, actions);
}
