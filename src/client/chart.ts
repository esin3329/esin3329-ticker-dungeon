import type { Candle } from '../shared/types.js';
import { createSeededRng } from '../shared/sim.js';

export interface LiveCandleState {
  wave: number;
  open: number;
  current: number;
  high: number;
  low: number;
  pctChange: number;
  isBull: boolean;
  eventTag?: Candle['eventTag'];
  flipped?: boolean;
}

/**
 * Deterministic sub-tick price path for the 25s market phase so the candle
 * animates smoothly from open -> volatile mid-ticks -> exact final close.
 */
export function buildSubTickPath(dailyDate: string, candle: Candle, steps = 50): number[] {
  const rng = createSeededRng(`TICKER_DUNGEON::SUBTICK::${dailyDate}::${candle.wave}`);
  const path: number[] = [candle.open];
  const spread = Math.max(2, Math.abs(candle.close - candle.open) * 0.45 + candle.open * 0.025);

  for (let i = 1; i < steps; i++) {
    const t = i / steps;
    const linear = candle.open + (candle.close - candle.open) * t;
    const envelope = Math.sin(t * Math.PI);
    const jitter = (rng() - 0.5) * 2 * spread * envelope;
    path.push(Math.max(10, Number((linear + jitter).toFixed(2))));
  }
  path.push(candle.close);
  return path;
}

export function renderCandlestickChart(
  canvas: HTMLCanvasElement,
  history: readonly Candle[],
  live: LiveCandleState | null
): void {
  const dpr = window.devicePixelRatio || 1;
  const rect = canvas.getBoundingClientRect();
  const width = Math.max(320, Math.floor(rect.width));
  const height = Math.max(220, Math.floor(rect.height));

  if (canvas.width !== Math.floor(width * dpr) || canvas.height !== Math.floor(height * dpr)) {
    canvas.width = Math.floor(width * dpr);
    canvas.height = Math.floor(height * dpr);
  }

  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

  // Background
  ctx.fillStyle = '#070b12';
  ctx.fillRect(0, 0, width, height);

  const visibleHistory = history.slice(-8);
  const items: Array<{
    wave: number;
    open: number;
    close: number;
    high: number;
    low: number;
    isBull: boolean;
    pctChange: number;
    eventTag?: Candle['eventTag'];
    isLive?: boolean;
  }> = visibleHistory.map((c) => {
    const top = Math.max(c.open, c.close);
    const bot = Math.min(c.open, c.close);
    const wick = Math.max(1, (top - bot) * 0.25);
    return {
      wave: c.wave,
      open: c.open,
      close: c.close,
      high: top + wick,
      low: Math.max(8, bot - wick),
      isBull: c.isBull,
      pctChange: c.pctChange,
      eventTag: c.eventTag,
    };
  });

  if (live) {
    items.push({
      wave: live.wave,
      open: live.open,
      close: live.current,
      high: live.high,
      low: live.low,
      isBull: live.isBull,
      pctChange: live.pctChange,
      eventTag: live.eventTag,
      isLive: true,
    });
  }

  const padL = 48;
  const padR = 18;
  const padT = 26;
  const padB = 28;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;

  if (items.length === 0) {
    ctx.fillStyle = '#64748b';
    ctx.font = '13px monospace';
    ctx.textAlign = 'center';
    ctx.fillText('장전 페이즈 — 유닛을 매수하고 [준비 완료]를 눌러 시작하세요', width / 2, height / 2);
    return;
  }

  let minP = Infinity;
  let maxP = -Infinity;
  for (const it of items) {
    if (it.low < minP) minP = it.low;
    if (it.high > maxP) maxP = it.high;
  }
  const range = Math.max(10, maxP - minP);
  minP = Math.max(0, minP - range * 0.12);
  maxP = maxP + range * 0.12;
  const toY = (p: number) => padT + ((maxP - p) / (maxP - minP)) * plotH;

  // Grid lines
  ctx.strokeStyle = '#162033';
  ctx.lineWidth = 1;
  ctx.font = '11px monospace';
  ctx.fillStyle = '#64748b';
  ctx.textAlign = 'right';
  for (let i = 0; i <= 4; i++) {
    const p = minP + ((maxP - minP) * i) / 4;
    const y = toY(p);
    ctx.beginPath();
    ctx.moveTo(padL, y);
    ctx.lineTo(width - padR, y);
    ctx.stroke();
    ctx.fillText(p.toFixed(0), padL - 6, y + 4);
  }

  const slotCount = Math.max(9, items.length);
  const stepX = plotW / slotCount;
  const bodyW = Math.max(12, Math.min(36, stepX * 0.56));

  items.forEach((it, idx) => {
    const cx = padL + stepX * idx + stepX / 2;
    const yOpen = toY(it.open);
    const yClose = toY(it.close);
    const yHigh = toY(it.high);
    const yLow = toY(it.low);

    const color = it.isBull ? '#10b981' : '#ef4444';

    // Wick
    ctx.strokeStyle = color;
    ctx.lineWidth = it.isLive ? 2.5 : 1.8;
    ctx.beginPath();
    ctx.moveTo(cx, yHigh);
    ctx.lineTo(cx, yLow);
    ctx.stroke();

    // Body
    const topY = Math.min(yOpen, yClose);
    const bodyH = Math.max(3, Math.abs(yClose - yOpen));
    ctx.fillStyle = color;
    ctx.fillRect(cx - bodyW / 2, topY, bodyW, bodyH);

    if (it.isLive) {
      ctx.strokeStyle = '#fde68a';
      ctx.lineWidth = 1.5;
      ctx.strokeRect(cx - bodyW / 2 - 1, topY - 1, bodyW + 2, bodyH + 2);
    }

    // Wave label
    ctx.fillStyle = it.isLive ? '#fde68a' : '#8ea0bc';
    ctx.textAlign = 'center';
    ctx.font = '11px monospace';
    ctx.fillText(`W${it.wave}`, cx, height - 10);

    // Boss tag
    if (it.eventTag) {
      ctx.fillStyle = '#f87171';
      ctx.font = 'bold 10px monospace';
      const shortTag = it.eventTag === 'EARNINGS_SHOCK' ? '실적' : it.eventTag === 'FOMC_RATE' ? 'FOMC' : 'CB';
      ctx.fillText(shortTag, cx, padT - 8);
    }
  });
}
