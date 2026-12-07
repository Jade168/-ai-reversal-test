// e4Gate.ts — E4 獨立細倉嘅入場閘＋作用範圍規則，v16 由跑手搬入引擎做函數。
// 目的：部署嗰陣唔再靠跑手逐隻計 block 陣，引擎（或移植版）直接叫呢啲函數。
// 全部函數都係純函數（輸入 bars／e4Buy／logs，輸出 boolean[]／string[]），
// 唔改 sleeveBacktest.ts 入面任何行為；部署時經 e4solo.block 傳入，
// sleeveBacktest.ts 本身一字不改（工作區版冇 totalHoldingAfter，唔好成個檔覆蓋）。
// 數學同 v14／v15 跑手一字不差：MA200 斜率（120 棒）、收市／MA200-1、Wilder RSI14。
// v16 複核：用呢度嘅函數重跑 BASE／X2／S1g，23 隻收市＋次日開盤對 v15 一字不差。

export interface E4Bar { c: number; date: string }

export interface E4Features {
  /** MA200 120 棒斜率；數據未夠 320 棒嗰陣 null（X2 嘅關鍵分界）。 */
  slope: (number | null)[];
  /** 收市／MA200 - 1；未夠 200 棒嗰陣 null。 */
  cVs: (number | null)[];
  /** Wilder RSI14；未夠 14 棒嗰陣 null。 */
  rsi: (number | null)[];
}

function sma(closes: number[], p: number, i: number): number | null {
  if (i < p - 1) return null;
  let s = 0;
  for (let j = i - p + 1; j <= i; j++) s += closes[j];
  return s / p;
}

function rsiWilder(closes: number[], period = 14): (number | null)[] {
  const out: (number | null)[] = new Array(closes.length).fill(null);
  if (closes.length <= period) return out;
  let g = 0, l = 0;
  for (let i = 1; i <= period; i++) {
    const d = closes[i] - closes[i - 1];
    if (d > 0) g += d; else l -= d;
  }
  let ag = g / period, al = l / period;
  out[period] = al === 0 ? 100 : 100 - 100 / (1 + ag / al);
  for (let i = period + 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    ag = (ag * 13 + Math.max(d, 0)) / 14;
    al = (al * 13 + Math.max(-d, 0)) / 14;
    out[i] = al === 0 ? 100 : 100 - 100 / (1 + ag / al);
  }
  return out;
}

/** 每棒嘅 MA200 斜率／深跌／RSI（v14 診斷用嘅同一組特徵）。 */
export function e4Features(bars: E4Bar[]): E4Features {
  const closes = bars.map((b) => b.c);
  const rsi = rsiWilder(closes);
  const n = bars.length;
  const slope: (number | null)[] = new Array(n).fill(null);
  const cVs: (number | null)[] = new Array(n).fill(null);
  for (let i = 0; i < n; i++) {
    const m200 = sma(closes, 200, i);
    const m200_120 = i >= 319 ? sma(closes, 200, i - 120) : null;
    if (m200 != null) cVs[i] = closes[i] / m200 - 1;
    if (m200 != null && m200_120 != null) slope[i] = m200 / m200_120 - 1;
  }
  return { slope, cVs, rsi };
}

/** X2 單棒觸發：slope 計得到，而且（slope<0 或深跌逾 30% 或 RSI>35）。 */
export function x2FireAt(f: E4Features, i: number): boolean {
  const S = f.slope[i] != null && f.slope[i]! < 0;
  const D = f.cVs[i] != null && f.cVs[i]! < -0.30;
  const R = f.rsi[i] != null && f.rsi[i]! > 35;
  return f.slope[i] != null && (S || D || R);
}

/** Gcombo-port 原版 OR（v14 X1）：無 slope-gated，slope 計唔到都照擋。 */
export function gcomboFireAt(f: E4Features, i: number): boolean {
  const S = f.slope[i] != null && f.slope[i]! < 0;
  const D = f.cVs[i] != null && f.cVs[i]! < -0.30;
  const R = f.rsi[i] != null && f.rsi[i]! > 35;
  return S || D || R;
}

/** X2 閘陣：只喺 E4 訊號日設 true；其餘 false。經 e4solo.block 傳入引擎。 */
export function computeX2Block(bars: E4Bar[], e4Buy: boolean[]): boolean[] {
  const f = e4Features(bars);
  return bars.map((_, i) => Boolean(e4Buy[i]) && x2FireAt(f, i));
}

/** Gcombo-port 原版閘陣（X1／Gc4 用）。 */
export function computeGcomboBlock(bars: E4Bar[], e4Buy: boolean[]): boolean[] {
  const f = e4Features(bars);
  return bars.map((_, i) => Boolean(e4Buy[i]) && gcomboFireAt(f, i));
}

/** 由 BASE run 嘅 logs 還原主倉持有陣（T 袖、非 E4 腿嘅 holdingAfter）。 */
export function baseHeldFromLogs(logs: any[], bars: E4Bar[]): boolean[] {
  const holdByDate = new Map<string, number>();
  for (const l of logs) {
    if (l.sleeve !== 'T' || String(l.reason).startsWith('V2_E4SOLO')) continue;
    holdByDate.set(l.date, l.holdingAfter);
  }
  const held: boolean[] = new Array(bars.length).fill(false);
  let cur = 0;
  for (let i = 0; i < bars.length; i++) {
    if (holdByDate.has(bars[i].date)) cur = holdByDate.get(bars[i].date)!;
    held[i] = cur > 0;
  }
  return held;
}

/** coldN 閘陣：過去 N 棒主倉一日都冇持有過先准買（cold5 = N 5）。 */
export function coldBlockFromHeld(held: boolean[], n: number): boolean[] {
  return held.map((_, i) => {
    for (let j = Math.max(0, i - n + 1); j <= i; j++) if (held[j]) return true;
    return false;
  });
}

/** 幾個閘陣 OR 合併（cold5＋X2 等）。 */
export function combineBlocks(...blocks: boolean[][]): boolean[] {
  if (!blocks.length) return [];
  return blocks[0].map((_, i) => blocks.some((b) => b[i]));
}

/**
 * S1 靜態部署範圍規則（v15）：
 * 每隻股部署日前跑 cold5-only（frac 0.75）全歷史，E4 系統貢獻（cold5-only T 袖
 * 終值 − BASE T 袖終值）< threshold（預設 0）→ 入閘範圍。
 * 閾 0 係有原則嘅點（負數＝E4 害緊呢隻股），唔好調。
 * 注意：呢個函數只做「量完之後按閾值分範圍」；量度本身（兩次全歷史回測）
 * 喺部署程序做，唔喺呢度——因為量度要用同一引擎跑 BASE／cold5-only 兩次。
 * 回傳按字母排序嘅範圍名單；v15 量出嚟係 {0016, 2319, 0023, 1833, SQQQ}。
 */
export function s1ScopeFromContributions(
  contrib: Record<string, number>,
  threshold = 0,
): string[] {
  return Object.keys(contrib)
    .filter((code) => contrib[code] < threshold)
    .sort();
}
