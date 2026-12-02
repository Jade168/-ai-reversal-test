// Anchored VWAP ±2σ 做 T 模組（只供做 T 袖用，唔入核心引擎、唔入 puzzleDecisionEngine）。
//
// 設計（全部只用截至當日收市已知嘅數據，零未來函數）：
// - 錨定點：過去 60 根棒內最近一個波段極值（最高高 / 最低低，邊個較近期就用邊個）。
//   錨點會隨住新極值出現而向前移，所以呢條 VWAP 係短期錨定，唔係由上市第一日累積落嚟。
// - VWAP = 自錨點起 Σ(典型價 × 成交量) / Σ(成交量)，典型價 = (h+l+c)/3。
// - σ = 過去 20 根收市價嘅標準差；上軌 = VWAP + 2σ，下軌 = VWAP - 2σ。
// - 量縮：當日成交量 / 過去 20 日平均量 < 0.8；量滯漲：上衝上軌嗰日量比 < 1.0（冇放量）。
// - 缺成交量嗰陣量比當 1（中性，唔會誤觸發量縮買入）。
export interface VwapBar {
  date: string;
  o: number;
  h: number;
  l: number;
  c: number;
  vol?: number;
}

export interface VwapPoint {
  date: string;
  anchorDate: string | null;
  anchorIdx: number;
  vwap: number | null;
  upper: number | null;
  lower: number | null;
  sigma: number | null;
  /** 當日量 / 過去 20 日平均量 */
  volRatio: number;
}

export const VWAP_SIGMA = 2.0;
export const VWAP_ANCHOR_LOOKBACK = 60;
export const VWAP_SIGMA_WINDOW = 20;
export const VWAP_VOL_SHRINK = 0.8;
export const VWAP_VOL_STAGNANT = 1.0;

function stdDev(xs: number[]): number {
  if (xs.length <= 1) return 0;
  const m = xs.reduce((a, b) => a + b, 0) / xs.length;
  return Math.sqrt(xs.reduce((s, v) => s + (v - m) * (v - m), 0) / xs.length);
}

export function computeAnchoredVwapSeries(bars: VwapBar[]): VwapPoint[] {
  const n = bars.length;
  const out: VwapPoint[] = new Array(n);
  for (let i = 0; i < n; i++) {
    const b = bars[i];
    // 過去 60 棒內最近嘅波段極值（只睇 ≤ i 嘅棒）
    const start = Math.max(0, i - VWAP_ANCHOR_LOOKBACK + 1);
    let hiIdx = start;
    let loIdx = start;
    for (let j = start; j <= i; j++) {
      if (bars[j].h > bars[hiIdx].h) hiIdx = j;
      if (bars[j].l < bars[loIdx].l) loIdx = j;
    }
    const anchorIdx = Math.max(hiIdx, loIdx);
    // 自錨點累積成交量加權典型價
    let pv = 0;
    let vv = 0;
    for (let j = anchorIdx; j <= i; j++) {
      const tp = (bars[j].h + bars[j].l + bars[j].c) / 3;
      const v = bars[j].vol != null && Number.isFinite(bars[j].vol!) && bars[j].vol! > 0 ? bars[j].vol! : 1;
      pv += tp * v;
      vv += v;
    }
    const vwap = vv > 0 ? pv / vv : null;
    const closes = bars.slice(Math.max(0, i - VWAP_SIGMA_WINDOW + 1), i + 1).map(x => x.c);
    const sigma = stdDev(closes);
    // 量比：當日量 / 過去 20 日平均量（含當日）
    const vols = bars.slice(Math.max(0, i - VWAP_SIGMA_WINDOW + 1), i + 1)
      .map(x => (x.vol != null && Number.isFinite(x.vol) && x.vol > 0 ? x.vol : NaN))
      .filter(v => Number.isFinite(v));
    const vol = b.vol != null && Number.isFinite(b.vol) && b.vol > 0 ? b.vol : NaN;
    const volRatio = Number.isFinite(vol) && vols.length > 0
      ? vol / (vols.reduce((a, x) => a + x, 0) / vols.length)
      : 1;
    out[i] = {
      date: b.date,
      anchorDate: bars[anchorIdx]?.date ?? null,
      anchorIdx,
      vwap,
      upper: vwap != null ? vwap + VWAP_SIGMA * sigma : null,
      lower: vwap != null ? vwap - VWAP_SIGMA * sigma : null,
      sigma,
      volRatio,
    };
  }
  return out;
}
