import {
  BOSS_RELIC_WAVES,
  MAX_RELICS,
  MAX_TEN_X_SLOTS,
  MIN_BUY_CENTS,
  TOTAL_WAVES,
  VALID_SLOTS,
  generateDailyCandles,
  getRelicChoices,
  replayDeterministicRun,
  simulateSnapshotWithCandles,
  toCents,
} from '../shared/sim.js';
import type {
  Candle,
  Leverage,
  PlayerAction,
  RelicId,
  Sector,
  SimulationSnapshot,
  SlotId,
} from '../shared/types.js';
import { buildSubTickPath, renderCandlestickChart, type LiveCandleState } from './chart.js';

type Screen = 'TITLE' | 'PLAYING' | 'RESULT';
type Phase = 'PRE_MARKET' | 'MARKET' | 'SETTLEMENT';

interface LeaderboardRow {
  steam_id: string;
  net_worth: number;
  survived_waves: number;
  updated_at: number;
}

interface SubmitResponse {
  ok?: boolean;
  isVerified?: boolean;
  rank?: number | null;
  verifiedNetWorth?: number;
  survivedWaves?: number;
  error?: string;
}

const PHASE_DURATION: Record<Phase, number> = {
  PRE_MARKET: 15,
  MARKET: 25,
  SETTLEMENT: 5,
};

const RELIC_INFO: Record<RelicId, { name: string; desc: string }> = {
  RSI_DETECTOR: {
    name: 'RSI 과매도 감지기',
    desc: '직전 2연속 음봉 후 다음 웨이브 양봉 +20% / 음봉 손실 -20%',
  },
  BOLLINGER_BAND: {
    name: '볼린저 밴드',
    desc: '기본 캔들 |변동| > 8% 초과분 음봉 50% 차단 / 양봉 +25% 증폭',
  },
  MA20_SUPPORT: {
    name: '이동평균선 20',
    desc: '전체 마진콜 하한 -5%p (일반 최저 3%, MEME 최저 12%)',
  },
  STOP_LOSS_BOT: {
    name: '손절매 봇',
    desc: '런당 1회 마진콜 방어: 원금 35% 현금 회수 후 슬롯 해제 (청산 미카운트)',
  },
  GOLDEN_CROSS: {
    name: '골든크로스',
    desc: '익절 영구 보너스 +0.9% → +1.4%, 상한 +9% → +14% (섹터 변동성 비례)',
  },
  SHORT_HEDGE: {
    name: '공매도 헷지',
    desc: '음봉 마감 시 마진콜 정산 직전 보유 현금 +3% 이자',
  },
};

const SECTOR_INFO: Record<Sector, { vol: string; desc: string }> = {
  TECH: { vol: '1.0x', desc: '연속 양봉 +2%/+4%/+6% 복리 엔진' },
  BIO: { vol: '1.35x', desc: '양봉 1.25x(손실 중 1.35x) / 음봉 1.2x' },
  ENERGY: { vol: '0.8x', desc: '쉴드 1스택(음봉 40% 경감·4W 재충전) + 하한 -3%p' },
  MEME: { vol: '2.1x', desc: '10x 양봉 1.3x+5% 배당 / 하한 20%·2연속 음봉 청산' },
};

const state = {
  screen: 'TITLE' as Screen,
  steamId: 'trader-01',
  dailyDate: '',
  seedSignature: '',
  seedStatus: '시드 로딩 중...',
  leaderboard: [] as LeaderboardRow[],

  // Run state
  baseCandles: [] as Candle[],
  actions: [] as PlayerAction[],
  currentWave: 1,
  phase: 'PRE_MARKET' as Phase,
  phaseElapsed: 0,
  speed: 1 as 1 | 3 | 10 | 999,
  snapshot: null as SimulationSnapshot | null,

  // Buy form
  selectedSlot: 'slot-1' as SlotId,
  selectedSector: 'TECH' as Sector,
  selectedLeverage: 1 as Leverage,
  selectedAmount: 250 as number | 'ALL',

  // Market live animation
  subTicks: [] as number[],
  liveCandle: null as LiveCandleState | null,
  flippedThisWave: false,
  flipFlashUntil: 0,

  // Relic modal
  relicModalChoices: null as RelicId[] | null,

  // Events & result
  eventFeed: [] as string[],
  submitResult: null as SubmitResponse | null,
  submitting: false,
  lastTickMs: 0,
};

const appEl = document.getElementById('app')!;

function fmtMoney(v: number): string {
  return `$${v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fmtPct(v: number): string {
  const p = v * 100;
  return `${p >= 0 ? '+' : ''}${p.toFixed(1)}%`;
}

function bossLabel(wave: number): string | null {
  if (wave === 5 || wave === 15) return 'BOSS: 실적 쇼크 (1.6x)';
  if (wave === 10) return 'BOSS: FOMC 금리 (-11% / 상방 +4% 캡)';
  if (wave === 20) return 'FINAL BOSS: 서킷브레이커 (2.0x · 5초 락업)';
  return null;
}

function isWave20Lockup(): boolean {
  if (state.currentWave !== 20) return false;
  const e = state.phaseElapsed;
  if (state.phase === 'PRE_MARKET') return e >= 5 && e < 10;
  if (state.phase === 'MARKET') return (e >= 5 && e < 10) || (e >= 15 && e < 20);
  return false;
}

function computeFloorPct(sector: Sector, snap: SimulationSnapshot): number {
  const base = sector === 'MEME' ? 20 : 10;
  const hasEnergy = snap.positions.some((p) => p.sector === 'ENERGY');
  const hasMa20 = snap.relics.includes('MA20_SUPPORT');
  return Math.max(3, base - (hasEnergy ? 3 : 0) - (hasMa20 ? 5 : 0));
}

async function fetchSeedAndLeaderboard(dateParam?: string): Promise<void> {
  state.seedStatus = '데일리 시드 로딩 중...';
  render();
  try {
    const q = dateParam ? `?date=${encodeURIComponent(dateParam)}` : '';
    const res = await fetch(`/api/v1/daily/seed${q}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = (await res.json()) as { dailyDate: string; seedSignature: string };
    state.dailyDate = data.dailyDate;
    state.seedSignature = data.seedSignature;
    state.seedStatus = `시드 준비 완료 (${data.dailyDate})`;
    await fetchLeaderboard(data.dailyDate);
  } catch (err) {
    state.dailyDate = dateParam || new Date().toISOString().slice(0, 10);
    state.seedSignature = '';
    state.seedStatus = `오프라인 미리보기 모드 (서버 미연결: ${String(err)})`;
  }
  render();
}

async function fetchLeaderboard(dateStr: string): Promise<void> {
  try {
    const res = await fetch(`/api/v1/leaderboard/${encodeURIComponent(dateStr)}`);
    if (!res.ok) return;
    const data = (await res.json()) as { entries?: LeaderboardRow[] };
    state.leaderboard = data.entries ?? [];
  } catch {
    state.leaderboard = [];
  }
}

function refreshPreMarketSnapshot(): void {
  state.snapshot = simulateSnapshotWithCandles(
    state.dailyDate,
    state.baseCandles.slice(0, state.currentWave - 1),
    state.actions,
    { preMarketWave: state.currentWave }
  );
  // Auto-select first empty slot if current is occupied
  const occupied = new Set(state.snapshot.positions.map((p) => p.slotId));
  if (occupied.has(state.selectedSlot)) {
    const nextEmpty = VALID_SLOTS.find((s) => !occupied.has(s));
    if (nextEmpty) state.selectedSlot = nextEmpty;
  }
}

function startRun(): void {
  if (!state.dailyDate) state.dailyDate = new Date().toISOString().slice(0, 10);
  state.screen = 'PLAYING';
  state.baseCandles = generateDailyCandles(state.dailyDate);
  state.actions = [];
  state.currentWave = 1;
  state.phase = 'PRE_MARKET';
  state.phaseElapsed = 0;
  state.selectedSlot = 'slot-1';
  state.liveCandle = null;
  state.flippedThisWave = false;
  state.relicModalChoices = null;
  state.eventFeed = [`Wave 1 장전 시작 — 초기 자본 $1,000`];
  state.submitResult = null;
  state.submitting = false;
  refreshPreMarketSnapshot();
  state.lastTickMs = performance.now();
  render();
}

function enterMarketPhase(): void {
  state.phase = 'MARKET';
  state.phaseElapsed = 0;
  state.flippedThisWave = false;
  const c = state.baseCandles[state.currentWave - 1];
  state.subTicks = buildSubTickPath(state.dailyDate, c, 50);
  state.liveCandle = {
    wave: c.wave,
    open: c.open,
    current: c.open,
    high: c.open,
    low: c.open,
    pctChange: 0,
    isBull: true,
    eventTag: c.eventTag,
  };
  if (state.speed === 999) {
    finishMarketPhase();
    return;
  }
  render();
}

function finishMarketPhase(): void {
  state.phase = 'SETTLEMENT';
  state.phaseElapsed = 0;
  state.liveCandle = null;

  const snap = simulateSnapshotWithCandles(
    state.dailyDate,
    state.baseCandles.slice(0, state.currentWave),
    state.actions
  );
  state.snapshot = snap;

  // Build readable event feed for this wave
  const ev = snap.lastWaveEvent;
  const notes: string[] = [];
  const lastCandle = snap.candles[snap.candles.length - 1];
  if (lastCandle) {
    notes.push(`W${lastCandle.wave} 마감 ${fmtPct(lastCandle.pctChange)}`);
  }
  if (ev?.flippedToBull) notes.push('⚡ 내부자 플립 반전 성공!');
  if (ev?.shieldBlockedSlots.length) notes.push(`🛡️ ENERGY 쉴드 발동 (${ev.shieldBlockedSlots.join(', ')})`);
  if (ev?.shortHedgeInterest) notes.push(`💰 공매도 헷지 이자 +${fmtMoney(ev.shortHedgeInterest)}`);
  if (ev?.stopLossSavedSlot) {
    notes.push(`🛟 손절매 봇 방어 (${ev.stopLossSavedSlot}, +${fmtMoney(ev.stopLossRecovered ?? 0)})`);
  }
  if (ev?.liquidatedSlots.length) notes.push(`💀 마진콜 청산: ${ev.liquidatedSlots.join(', ')}`);
  if (ev?.memeDividendTotal) notes.push(`🚀 MEME 10x 배당 +${fmtMoney(ev.memeDividendTotal)}`);
  state.eventFeed = notes;

  if (snap.bankrupt || state.currentWave >= TOTAL_WAVES) {
    finishRun();
    return;
  }

  render();
}

function advanceAfterSettlement(): void {
  if (!state.snapshot) return;
  if (state.snapshot.bankrupt || state.currentWave >= TOTAL_WAVES) {
    finishRun();
    return;
  }

  // Boss wave relic modal (Wave 5, 10, 15) if not yet picked
  if (
    BOSS_RELIC_WAVES.has(state.currentWave) &&
    state.snapshot.relics.length < MAX_RELICS &&
    !state.actions.some((a) => a.wave === state.currentWave && a.type === 'PICK_RELIC')
  ) {
    const choices = getRelicChoices(state.dailyDate, state.currentWave, state.snapshot.relics);
    if (choices.length > 0) {
      state.relicModalChoices = choices;
      render();
      return;
    }
  }

  state.currentWave += 1;
  state.phase = 'PRE_MARKET';
  state.phaseElapsed = 0;
  refreshPreMarketSnapshot();
  render();
}

function pickRelic(relicId: RelicId): void {
  state.actions.push({ wave: state.currentWave, type: 'PICK_RELIC', relicId });
  state.relicModalChoices = null;
  state.eventFeed = [`✨ 유물 장착: ${RELIC_INFO[relicId].name}`];
  state.currentWave += 1;
  state.phase = 'PRE_MARKET';
  state.phaseElapsed = 0;
  refreshPreMarketSnapshot();
  render();
}

function buyPosition(): void {
  if (state.phase !== 'PRE_MARKET' || isWave20Lockup() || !state.snapshot) return;
  const cashCents = toCents(state.snapshot.cash);
  if (cashCents <= 0) return;

  const amount =
    state.selectedAmount === 'ALL'
      ? state.snapshot.cash
      : Math.min(state.selectedAmount, state.snapshot.cash);
  const amountCents = toCents(amount);

  if (cashCents >= MIN_BUY_CENTS && amountCents < MIN_BUY_CENTS) {
    state.eventFeed = ['최소 매수 금액은 $100입니다.'];
    render();
    return;
  }
  if (cashCents < MIN_BUY_CENTS && amountCents !== cashCents) {
    state.eventFeed = ['현금이 $100 미만일 때는 전액 올인만 가능합니다.'];
    render();
    return;
  }

  state.actions.push({
    wave: state.currentWave,
    type: 'BUY',
    slotId: state.selectedSlot,
    sector: state.selectedSector,
    amount,
    leverage: state.selectedLeverage,
  });
  refreshPreMarketSnapshot();
  state.eventFeed = [
    `${state.selectedSlot} 매수: ${state.selectedSector} ${state.selectedLeverage}x (${fmtMoney(amount)})`,
  ];
  render();
}

function takeProfit(slotId: SlotId): void {
  if (state.phase !== 'SETTLEMENT' || state.currentWave >= TOTAL_WAVES) return;
  state.actions.push({ wave: state.currentWave, type: 'TAKE_PROFIT', slotId });
  state.snapshot = simulateSnapshotWithCandles(
    state.dailyDate,
    state.baseCandles.slice(0, state.currentWave),
    state.actions
  );
  state.eventFeed = [`✅ ${slotId} 익절 완료 — 현금 ${fmtMoney(state.snapshot.cash)}`];
  render();
}

function triggerInsiderFlip(): void {
  if (state.phase !== 'MARKET' || isWave20Lockup() || !state.snapshot) return;
  if (state.snapshot.insiderFlipUsed || state.flippedThisWave) return;
  const baseCandle = state.baseCandles[state.currentWave - 1];
  if (baseCandle.pctChange >= 0) return;

  state.flippedThisWave = true;
  state.flipFlashUntil = performance.now() + 900;
  state.actions.push({ wave: state.currentWave, type: 'USE_INSIDER_FLIP' });

  // Rebuild remaining sub-ticks toward flipped bull close
  const flippedPct = Math.abs(baseCandle.pctChange);
  const flippedClose = Number(Math.max(10, baseCandle.open * (1 + flippedPct)).toFixed(2));
  const flippedCandle: Candle = {
    ...baseCandle,
    pctChange: flippedPct,
    isBull: true,
    close: flippedClose,
  };
  state.subTicks = buildSubTickPath(state.dailyDate, flippedCandle, 50);
  state.eventFeed = ['⚡ 내부자 정보 발동! 음봉 → 양봉 강제 반전!'];
  render();
}

async function finishRun(): Promise<void> {
  state.screen = 'RESULT';
  state.relicModalChoices = null;
  const finalResult = replayDeterministicRun(state.dailyDate, state.actions);
  state.snapshot = simulateSnapshotWithCandles(
    state.dailyDate,
    state.baseCandles,
    state.actions
  );
  state.submitting = true;
  state.submitResult = null;
  render();

  if (!state.seedSignature) {
    state.submitting = false;
    state.submitResult = { ok: false, error: 'OFFLINE_NO_SIGNATURE' };
    render();
    return;
  }

  try {
    const res = await fetch('/api/v1/runs/submit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        steamId: state.steamId.trim() || 'trader-01',
        dailyDate: state.dailyDate,
        seedSignature: state.seedSignature,
        actions: state.actions,
        claimedNetWorth: finalResult.netWorth,
      }),
    });
    const data = (await res.json()) as SubmitResponse;
    state.submitResult = data;
    if (res.ok) {
      await fetchLeaderboard(state.dailyDate);
    }
  } catch (err) {
    state.submitResult = { ok: false, error: String(err) };
  } finally {
    state.submitting = false;
    render();
  }
}

function updateLiveChartTick(): void {
  if (state.phase !== 'MARKET' || !state.liveCandle || state.subTicks.length === 0) return;
  const dur = PHASE_DURATION.MARKET;
  const progress = Math.min(1, state.phaseElapsed / dur);
  const idx = Math.min(state.subTicks.length - 1, Math.floor(progress * (state.subTicks.length - 1)));
  const cur = state.subTicks[idx];
  const open = state.liveCandle.open;
  state.liveCandle.current = cur;
  state.liveCandle.high = Math.max(state.liveCandle.high, cur);
  state.liveCandle.low = Math.min(state.liveCandle.low, cur);
  state.liveCandle.pctChange = (cur - open) / open;
  state.liveCandle.isBull = cur >= open;

  const canvas = document.getElementById('candle-canvas') as HTMLCanvasElement | null;
  if (canvas && state.snapshot) {
    renderCandlestickChart(canvas, state.snapshot.candles, state.liveCandle);
  }
}

function loop(now: number): void {
  if (state.screen === 'PLAYING' && !state.relicModalChoices) {
    const dt = Math.min(0.25, (now - state.lastTickMs) / 1000) * (state.speed === 999 ? 1 : state.speed);
    state.lastTickMs = now;
    const prevLockup = isWave20Lockup();
    state.phaseElapsed += dt;
    const limit = PHASE_DURATION[state.phase];

    if (state.phase === 'MARKET') {
      updateLiveChartTick();
      const timerFill = document.getElementById('timer-fill');
      const timerText = document.getElementById('timer-text');
      if (timerFill) timerFill.style.width = `${Math.max(0, 100 - (state.phaseElapsed / limit) * 100)}%`;
      if (timerText) timerText.textContent = `${Math.max(0, limit - state.phaseElapsed).toFixed(1)}s`;
      if (prevLockup !== isWave20Lockup()) render();
    } else {
      const timerFill = document.getElementById('timer-fill');
      const timerText = document.getElementById('timer-text');
      if (timerFill) timerFill.style.width = `${Math.max(0, 100 - (state.phaseElapsed / limit) * 100)}%`;
      if (timerText) timerText.textContent = `${Math.max(0, limit - state.phaseElapsed).toFixed(1)}s`;
      if (prevLockup !== isWave20Lockup()) render();
    }

    if (state.phaseElapsed >= limit) {
      if (state.phase === 'PRE_MARKET') enterMarketPhase();
      else if (state.phase === 'MARKET') finishMarketPhase();
      else if (state.phase === 'SETTLEMENT') advanceAfterSettlement();
    }
  } else {
    state.lastTickMs = now;
  }
  requestAnimationFrame(loop);
}

function renderTitle(): string {
  const lbRows = state.leaderboard
    .slice(0, 10)
    .map(
      (e, i) => `
      <tr class="${e.steam_id === state.steamId ? 'me' : ''}">
        <td>#${i + 1}</td>
        <td>${escapeHtml(e.steam_id)}</td>
        <td>${fmtMoney(e.net_worth)}</td>
        <td>W${e.survived_waves}</td>
      </tr>`
    )
    .join('');

  const sectorCards = (Object.keys(SECTOR_INFO) as Sector[])
    .map(
      (s) => `
      <div class="sector-pill">
        <span class="sector-badge sector-${s}">${s} ${SECTOR_INFO[s].vol}</span>
        <div style="margin-top:4px;color:var(--muted)">${SECTOR_INFO[s].desc}</div>
      </div>`
    )
    .join('');

  return `
    <div class="screen">
      <div class="card title-hero">
        <h1>📈 티커 던전 (Ticker Dungeon)</h1>
        <p class="subtitle">실시간 캔들스틱 차트 × 로그라이트 오토배틀러 · 20웨이브 데일리 챌린지</p>
        <div class="title-grid">
          <div>
            <div class="form-row">
              <label for="steam-id-input">플레이어 ID</label>
              <input id="steam-id-input" data-testid="steam-id-input" value="${state.steamId}" maxlength="64" />
            </div>
            <div class="form-row">
              <label for="daily-date-input">데일리 시드</label>
              <input id="daily-date-input" data-testid="daily-date-input" type="date" value="${state.dailyDate}" />
              <button id="reload-seed-btn">시드 불러오기</button>
            </div>
            <div style="font-size:0.84rem;color:var(--muted);margin-bottom:12px" data-testid="seed-status">${state.seedStatus}</div>
            <div class="sector-guide">${sectorCards}</div>
            <button id="start-run-btn" data-testid="start-run-btn" class="btn-primary" style="width:100%;padding:14px;font-size:1.05rem;">
              ▶ RUN START (초기 자본 $1,000)
            </button>
          </div>
          <div class="card" style="background:var(--panel-alt)">
            <h3 style="margin:0 0 10px">🏆 오늘의 Top 10 리더보드 (${state.dailyDate || '-'})</h3>
            ${
              lbRows
                ? `<table><thead><tr><th>순위</th><th>플레이어</th><th>최종 자산</th><th>생존</th></tr></thead><tbody>${lbRows}</tbody></table>`
                : `<p style="color:var(--muted);font-size:0.85rem;">아직 기록이 없습니다. 첫 기록을 세워 보세요!</p>`
            }
          </div>
        </div>
      </div>
    </div>
  `;
}

function renderPlaying(): string {
  const snap = state.snapshot!;
  const limit = PHASE_DURATION[state.phase];
  const remain = Math.max(0, limit - state.phaseElapsed);
  const pctLeft = Math.max(0, (remain / limit) * 100);
  const boss = bossLabel(state.currentWave);
  const lockup = isWave20Lockup();
  const baseCandle = state.baseCandles[state.currentWave - 1];
  const canFlip =
    state.phase === 'MARKET' &&
    !lockup &&
    !snap.insiderFlipUsed &&
    !state.flippedThisWave &&
    baseCandle.pctChange < 0;

  const tenXCount = snap.positions.filter((p) => p.leverage === 10).length;
  const phaseLabel =
    state.phase === 'PRE_MARKET' ? '장전 15s' : state.phase === 'MARKET' ? '장중 25s' : '정산 5s';

  const slotsHtml = VALID_SLOTS.map((slotId) => {
    const pos = snap.positions.find((p) => p.slotId === slotId);
    if (!pos) {
      const sel = state.selectedSlot === slotId ? 'selected' : '';
      return `
        <div class="slot-card empty ${sel}" data-select-slot="${slotId}" data-testid="slot-${slotId}">
          <div>${slotId}</div>
          <div style="font-size:0.78rem;margin-top:4px;">빈 슬롯 (클릭하여 선택)</div>
        </div>`;
    }
    const ratio = pos.currentValue / pos.costBasis;
    const pnl = ratio - 1;
    const hpPct = Math.max(0, Math.min(100, ratio * 100));
    const floorPct = computeFloorPct(pos.sector, snap);
    const hpClass = ratio * 100 <= floorPct + 15 ? 'danger' : ratio < 0.7 ? 'warn' : '';
    const bearLimit = pos.sector === 'MEME' && pos.leverage === 10 ? 2 : 3;
    const profitEligible = pnl >= 0.15;
    const canTakeProfit = state.phase === 'SETTLEMENT' && state.currentWave < TOTAL_WAVES;

    return `
      <div class="slot-card" data-testid="slot-${slotId}">
        <div>
          <div class="slot-head">
            <span><span class="sector-badge sector-${pos.sector}">${pos.sector}</span> <strong>${pos.leverage}x</strong></span>
            <span style="color:var(--muted)">${slotId}</span>
          </div>
          <div style="font-size:1.05rem;font-weight:700;">
            ${fmtMoney(pos.currentValue)}
            <span class="${pnl >= 0 ? 'bull-text' : 'bear-text'}" style="font-size:0.82rem;margin-left:4px;">${fmtPct(pnl)}</span>
          </div>
          <div class="hp-bar"><div class="hp-fill ${hpClass}" style="width:${hpPct}%"></div></div>
          <div class="slot-meta">
            <span>원금 ${fmtMoney(pos.costBasis)}</span>
            <span>청산선 ${floorPct}%</span>
          </div>
          <div class="slot-meta">
            <span>${pos.sector === 'ENERGY' ? `🛡️ 쉴드 ${pos.shieldStacks}/1` : pos.sector === 'TECH' ? `🔥 연승 ${pos.consecutiveBullHits}` : pos.sector === 'MEME' && pos.leverage === 10 ? '🚀 배당 5%' : '📊 활성'}</span>
            <span>${pos.leverage === 10 ? `연속음봉 ${pos.consecutiveBearHits}/${bearLimit}` : `보유 ${pos.wavesHeld}W`}</span>
          </div>
        </div>
        ${
          canTakeProfit
            ? `<button class="${profitEligible ? 'btn-primary' : ''}" data-take-profit="${slotId}" data-testid="tp-${slotId}" style="width:100%;padding:6px;font-size:0.8rem;">
                익절 ${profitEligible ? `(+${snap.relics.includes('GOLDEN_CROSS') ? '1.4%' : '0.9%'} 영구보너스)` : '(현금 회수)'}
              </button>`
            : ''
        }
      </div>`;
  }).join('');

  const relicSlotsHtml = [0, 1, 2]
    .map((idx) => {
      const r = snap.relics[idx];
      if (!r) return `<div class="relic-slot">유물 슬롯 ${idx + 1}<br><span style="color:var(--muted)">Wave ${(idx + 1) * 5} 보스 보상</span></div>`;
      return `<div class="relic-slot filled" title="${RELIC_INFO[r].desc}"><strong>${RELIC_INFO[r].name}</strong><div style="color:var(--muted);margin-top:2px;font-size:0.7rem">${RELIC_INFO[r].desc}</div></div>`;
    })
    .join('');

  const overlayHtml = lockup
    ? `<div class="overlay-banner overlay-lockup" data-testid="lockup-banner">🔒 CIRCUIT BREAKER 5초 락업 중!</div>`
    : performance.now() < state.flipFlashUntil
      ? `<div class="overlay-banner overlay-flip">⚡ INSIDER FLIP! 음봉 → 양봉 반전!</div>`
      : '';

  const modalHtml = state.relicModalChoices
    ? `
      <div class="modal-backdrop" data-testid="relic-modal">
        <div class="modal-box">
          <h2 style="margin:0 0 6px">🏆 Wave ${state.currentWave} 보스 돌파! 지표 유물 3택 1</h2>
          <p style="margin:0;color:var(--muted);font-size:0.88rem;">시드 기반 결정론적 선택지입니다. 1개를 선택하면 다음 웨이브로 진행합니다.</p>
          <div class="relic-choices">
            ${state.relicModalChoices
              .map(
                (rid) => `
              <button class="relic-choice-card" data-pick-relic="${rid}" data-testid="relic-choice-${rid}">
                <strong style="color:#fcd34d;font-size:0.98rem;">${RELIC_INFO[rid].name}</strong>
                <span style="color:var(--muted);font-size:0.82rem;line-height:1.45;">${RELIC_INFO[rid].desc}</span>
              </button>`
              )
              .join('')}
          </div>
        </div>
      </div>`
    : '';

  return `
    <div class="screen">
      <div class="hud-top">
        <div class="hud-group">
          <strong style="font-size:1.1rem;" data-testid="wave-indicator">Wave ${state.currentWave} / ${TOTAL_WAVES}</strong>
          <span class="phase-badge phase-${state.phase}" data-testid="phase-badge">${phaseLabel}</span>
          <span id="timer-text" style="font-family:monospace;font-weight:700;">${remain.toFixed(1)}s</span>
          ${boss ? `<span class="boss-badge">${boss}</span>` : ''}
        </div>
        <div class="hud-group">
          <div class="stat-chip"><span class="label">순자산 (Net Worth)</span><span class="val" data-testid="net-worth">${fmtMoney(snap.netWorth)}</span></div>
          <div class="stat-chip"><span class="label">현금 (Cash)</span><span class="val" data-testid="cash">${fmtMoney(snap.cash)}</span></div>
          <div class="stat-chip"><span class="label">영구 보너스</span><span class="val bull-text" data-testid="perm-bonus">${fmtPct(snap.permanentBonusPct)}</span></div>
          <div class="stat-chip"><span class="label">청산</span><span class="val bear-text">${snap.liquidations}회</span></div>
          <div class="speed-btns" title="플레이테스트 배속">
            ${([1, 3, 10, 999] as const)
              .map(
                (sp) =>
                  `<button data-speed="${sp}" class="${state.speed === sp ? 'active' : ''}">${sp === 999 ? '즉시' : `${sp}x`}</button>`
              )
              .join('')}
          </div>
        </div>
        <div class="timer-bar-wrap"><div id="timer-fill" class="timer-bar-fill" style="width:${pctLeft}%"></div></div>
      </div>

      <div class="stage-grid">
        <div class="chart-panel">
          <div class="chart-header">
            <span><strong>${state.dailyDate}</strong> 데일리 차트 (최근 8봉 + 현재 봉)</span>
            <span style="color:var(--muted)">${baseCandle.eventTag ? `이벤트: ${baseCandle.eventTag}` : '일반 웨이브'}</span>
          </div>
          <canvas id="candle-canvas"></canvas>
          ${overlayHtml}
          <div class="event-feed">
            ${state.eventFeed.map((e) => `<span class="event-tag">${e}</span>`).join('')}
          </div>
        </div>
        <div class="slots-grid">${slotsHtml}</div>
      </div>

      <div class="deck-grid">
        <div class="card buy-controls">
          <div class="btn-row">
            <span style="font-size:0.8rem;color:var(--muted);min-width:46px;">슬롯</span>
            ${VALID_SLOTS.map(
              (s) =>
                `<button data-select-slot="${s}" class="${state.selectedSlot === s ? 'active' : ''}" ${
                  snap.positions.some((p) => p.slotId === s) ? 'disabled' : ''
                }>${s}</button>`
            ).join('')}
          </div>
          <div class="btn-row">
            <span style="font-size:0.8rem;color:var(--muted);min-width:46px;">섹터</span>
            ${(['TECH', 'BIO', 'ENERGY', 'MEME'] as Sector[])
              .map(
                (sec) =>
                  `<button data-select-sector="${sec}" class="${state.selectedSector === sec ? 'active' : ''}">${sec} (${SECTOR_INFO[sec].vol})</button>`
              )
              .join('')}
          </div>
          <div class="btn-row">
            <span style="font-size:0.8rem;color:var(--muted);min-width:46px;">배율</span>
            ${([1, 3, 10] as Leverage[])
              .map(
                (lev) =>
                  `<button data-select-lev="${lev}" class="${state.selectedLeverage === lev ? 'active' : ''}" ${
                    lev === 10 && tenXCount >= MAX_TEN_X_SLOTS ? 'disabled' : ''
                  }>${lev}x${lev === 10 ? ` (${tenXCount}/${MAX_TEN_X_SLOTS})` : ''}</button>`
              )
              .join('')}
            <span style="font-size:0.8rem;color:var(--muted);margin-left:8px;">금액</span>
            ${([100, 250, 500, 'ALL'] as const)
              .map(
                (amt) =>
                  `<button data-select-amt="${amt}" class="${state.selectedAmount === amt ? 'active' : ''}">${
                    amt === 'ALL' ? 'ALL' : `$${amt}`
                  }</button>`
              )
              .join('')}
          </div>
          <div class="btn-row" style="margin-top:4px;">
            <button id="buy-btn" data-testid="buy-btn" class="btn-primary" ${
              state.phase !== 'PRE_MARKET' || lockup || snap.cash <= 0 || snap.positions.length >= 4 ? 'disabled' : ''
            }>매수 실행</button>
            ${
              state.phase === 'PRE_MARKET'
                ? `<button id="ready-btn" data-testid="ready-btn">준비 완료 (장중 시작 ▶)</button>`
                : state.phase === 'SETTLEMENT'
                  ? `<button id="next-wave-btn" data-testid="next-wave-btn" class="btn-primary">다음 웨이브 ▶</button>`
                  : `<button disabled>장중 진행 중...</button>`
            }
          </div>
        </div>

        <div class="card">
          <div class="relic-list">${relicSlotsHtml}</div>
          <button id="flip-btn" data-testid="flip-btn" class="btn-flip ${canFlip ? 'armed' : ''}" ${canFlip ? '' : 'disabled'}>
            ${
              snap.insiderFlipUsed || state.flippedThisWave
                ? '⚡ 내부자 플립 (사용 완료)'
                : lockup
                  ? '🔒 서킷브레이커 락업 중'
                  : state.phase !== 'MARKET'
                    ? '⚡ 내부자 플립 (장중 음봉 시 발동)'
                    : baseCandle.pctChange >= 0
                      ? '⚡ 내부자 플립 (양봉 웨이브 — 발동 불가)'
                      : '⚡ 내부자 플립 발동! (음봉 → 양봉 반전)'
            }
          </button>
        </div>
      </div>
    </div>
    ${modalHtml}
  `;
}

function renderResult(): string {
  const snap = state.snapshot!;
  const roi = (snap.netWorth - 1000) / 1000;
  const bestCandle = snap.candles
    .filter((c) => c.pctChange >= 0)
    .reduce<Candle | null>((best, c) => (!best || c.pctChange > best.pctChange ? c : best), null);
  const flipAction = state.actions.find((a) => a.type === 'USE_INSIDER_FLIP');

  let verifyHtml = '<span style="color:var(--muted)">서버 검증 제출 중...</span>';
  if (!state.submitting && state.submitResult) {
    if (state.submitResult.ok && state.submitResult.isVerified) {
      verifyHtml = `<span class="bull-text" data-testid="verify-badge">✅ 서버 검증 완료 (isVerified: true · 순위 #${state.submitResult.rank ?? '-'})</span>`;
    } else {
      verifyHtml = `<span class="bear-text" data-testid="verify-badge">⚠️ 제출 실패: ${state.submitResult.error ?? 'UNKNOWN'}</span>`;
    }
  }

  const lbRows = state.leaderboard
    .map(
      (e, i) => `
      <tr class="${e.steam_id === state.steamId ? 'me' : ''}">
        <td>#${i + 1}</td>
        <td>${escapeHtml(e.steam_id)}</td>
        <td>${fmtMoney(e.net_worth)}</td>
        <td>W${e.survived_waves}</td>
      </tr>`
    )
    .join('');

  return `
    <div class="screen">
      <div class="card">
        <h1 style="margin:0 0 6px;" data-testid="result-title">
          ${snap.bankrupt ? '💀 BANKRUPT — 파산 종료' : '🏆 RUN CLEAR — 20웨이브 완주!'}
        </h1>
        <div style="margin-bottom:12px;">${verifyHtml}</div>

        <div class="result-grid">
          <div class="stat-chip"><span class="label">최종 순자산</span><span class="val" data-testid="final-net-worth">${fmtMoney(snap.netWorth)}</span></div>
          <div class="stat-chip"><span class="label">총 수익률 (ROI)</span><span class="val ${roi >= 0 ? 'bull-text' : 'bear-text'}">${fmtPct(roi)}</span></div>
          <div class="stat-chip"><span class="label">생존 웨이브</span><span class="val">${snap.survivedWaves} / ${TOTAL_WAVES}</span></div>
          <div class="stat-chip"><span class="label">청산 / 영구 보너스</span><span class="val">${snap.liquidations}회 / ${fmtPct(snap.permanentBonusPct)}</span></div>
        </div>

        <div class="card" style="background:var(--panel-alt);margin-bottom:14px;font-size:0.86rem;">
          <strong>🎬 런 하이라이트</strong>
          <ul style="margin:6px 0 0;padding-left:18px;color:var(--muted);">
            <li>최고 양봉: ${bestCandle ? `Wave ${bestCandle.wave} (${fmtPct(bestCandle.pctChange)})` : '없음'}</li>
            <li>내부자 플립: ${flipAction ? `Wave ${flipAction.wave}에서 발동` : '미사용'}</li>
            <li>장착 유물: ${snap.relics.length ? snap.relics.map((r) => RELIC_INFO[r].name).join(', ') : '없음'}</li>
          </ul>
        </div>

        <div class="btn-row" style="margin-bottom:16px;">
          <button id="retry-btn" data-testid="retry-btn" class="btn-primary">🔄 같은 시드로 재도전</button>
          <button id="back-title-btn">타이틀로 돌아가기</button>
        </div>

        <h3 style="margin:0 0 8px;">🏆 데일리 리더보드 (${state.dailyDate})</h3>
        ${
          lbRows
            ? `<table><thead><tr><th>순위</th><th>플레이어</th><th>최종 자산</th><th>생존</th></tr></thead><tbody>${lbRows}</tbody></table>`
            : `<p style="color:var(--muted);font-size:0.85rem;">표시할 리더보드 기록이 없습니다.</p>`
        }
      </div>
    </div>
  `;
}

function bindEvents(): void {
  if (state.screen === 'TITLE') {
    const idInput = document.getElementById('steam-id-input') as HTMLInputElement | null;
    idInput?.addEventListener('input', () => {
      state.steamId = idInput.value;
    });
    const dateInput = document.getElementById('daily-date-input') as HTMLInputElement | null;
    document.getElementById('reload-seed-btn')?.addEventListener('click', () => {
      void fetchSeedAndLeaderboard(dateInput?.value);
    });
    document.getElementById('start-run-btn')?.addEventListener('click', startRun);
    return;
  }

  if (state.screen === 'PLAYING') {
    document.querySelectorAll<HTMLElement>('[data-select-slot]').forEach((el) => {
      el.addEventListener('click', () => {
        const s = el.dataset.selectSlot as SlotId;
        if (!state.snapshot?.positions.some((p) => p.slotId === s)) {
          state.selectedSlot = s;
          render();
        }
      });
    });
    document.querySelectorAll<HTMLElement>('[data-select-sector]').forEach((el) => {
      el.addEventListener('click', () => {
        state.selectedSector = el.dataset.selectSector as Sector;
        render();
      });
    });
    document.querySelectorAll<HTMLElement>('[data-select-lev]').forEach((el) => {
      el.addEventListener('click', () => {
        state.selectedLeverage = Number(el.dataset.selectLev) as Leverage;
        render();
      });
    });
    document.querySelectorAll<HTMLElement>('[data-select-amt]').forEach((el) => {
      el.addEventListener('click', () => {
        const raw = el.dataset.selectAmt!;
        state.selectedAmount = raw === 'ALL' ? 'ALL' : Number(raw);
        render();
      });
    });
    document.querySelectorAll<HTMLElement>('[data-speed]').forEach((el) => {
      el.addEventListener('click', () => {
        state.speed = Number(el.dataset.speed) as 1 | 3 | 10 | 999;
        if (state.speed === 999 && state.phase === 'MARKET' && !state.relicModalChoices) {
          finishMarketPhase();
          return;
        }
        render();
      });
    });
    document.querySelectorAll<HTMLElement>('[data-take-profit]').forEach((el) => {
      el.addEventListener('click', () => {
        takeProfit(el.dataset.takeProfit as SlotId);
      });
    });
    document.querySelectorAll<HTMLElement>('[data-pick-relic]').forEach((el) => {
      el.addEventListener('click', () => {
        pickRelic(el.dataset.pickRelic as RelicId);
      });
    });

    document.getElementById('buy-btn')?.addEventListener('click', buyPosition);
    document.getElementById('ready-btn')?.addEventListener('click', enterMarketPhase);
    document.getElementById('next-wave-btn')?.addEventListener('click', advanceAfterSettlement);
    document.getElementById('flip-btn')?.addEventListener('click', triggerInsiderFlip);

    const canvas = document.getElementById('candle-canvas') as HTMLCanvasElement | null;
    if (canvas && state.snapshot) {
      renderCandlestickChart(canvas, state.snapshot.candles, state.liveCandle);
    }
    return;
  }

  if (state.screen === 'RESULT') {
    document.getElementById('retry-btn')?.addEventListener('click', startRun);
    document.getElementById('back-title-btn')?.addEventListener('click', () => {
      state.screen = 'TITLE';
      void fetchLeaderboard(state.dailyDate).then(render);
    });
  }
}

function render(): void {
  if (state.screen === 'TITLE') appEl.innerHTML = renderTitle();
  else if (state.screen === 'PLAYING') appEl.innerHTML = renderPlaying();
  else appEl.innerHTML = renderResult();
  bindEvents();
}

void fetchSeedAndLeaderboard();
requestAnimationFrame(loop);
