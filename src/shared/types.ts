export type Sector = 'TECH' | 'BIO' | 'ENERGY' | 'MEME';
export type Leverage = 1 | 3 | 10;
export type SlotId = 'slot-1' | 'slot-2' | 'slot-3' | 'slot-4';

export type RelicId =
  | 'RSI_DETECTOR'
  | 'BOLLINGER_BAND'
  | 'MA20_SUPPORT'
  | 'STOP_LOSS_BOT'
  | 'GOLDEN_CROSS'
  | 'SHORT_HEDGE';

export interface Candle {
  wave: number;
  open: number;
  close: number;
  pctChange: number; // e.g. +0.12 = +12%, -0.08 = -8%
  isBull: boolean; // pctChange >= 0
  eventTag?: 'FOMC_RATE' | 'EARNINGS_SHOCK' | 'CIRCUIT_BREAKER';
}

export interface UnitPosition {
  slotId: SlotId;
  sector: Sector;
  costBasis: number;
  currentValue: number;
  leverage: Leverage;
  consecutiveBearHits: number;
  consecutiveBullHits: number;
  shieldStacks: number;
  wavesHeld: number;
  liquidated: boolean;
}

export type PlayerAction =
  | { wave: number; type: 'BUY'; slotId: SlotId; sector: Sector; amount: number; leverage: Leverage }
  | { wave: number; type: 'TAKE_PROFIT'; slotId: SlotId }
  | { wave: number; type: 'USE_INSIDER_FLIP' }
  | { wave: number; type: 'PICK_RELIC'; relicId: RelicId };

export interface RunSubmission {
  steamId: string;
  dailyDate: string; // YYYY-MM-DD
  seedSignature: string;
  actions: PlayerAction[];
  claimedNetWorth: number;
}

export interface SimulationResult {
  survivedWaves: number;
  cash: number;
  portfolioValue: number;
  netWorth: number;
  permanentBonusPct: number;
  liquidations: number;
  relics: RelicId[];
  stopLossTriggered: boolean;
  insiderFlipUsed: boolean;
  candles: Candle[];
}

export interface WaveEventLog {
  wave: number;
  liquidatedSlots: SlotId[];
  stopLossSavedSlot?: SlotId;
  stopLossRecovered?: number;
  shortHedgeInterest?: number;
  memeDividendTotal?: number;
  shieldBlockedSlots: SlotId[];
  flippedToBull: boolean;
}

export interface SimulationSnapshot extends SimulationResult {
  positions: UnitPosition[];
  bankrupt: boolean;
  lastWaveEvent?: WaveEventLog;
}
