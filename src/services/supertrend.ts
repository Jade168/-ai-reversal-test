// 標準 SuperTrend（超級趨勢指標）：ATR 週期 10（Wilder 平滑）、倍數 3.0。
// 中值 = (高+低)/2；基本上下軌 = 中值 ± 倍數×ATR；最終上下軌用標準 ratchet；
// 收市價向上穿最終上軌 → 轉升，指標線 = 最終下軌；收市價向下跌穿最終下軌 → 轉跌，
// 指標線 = 最終上軌。其餘時間沿用上一日趨勢。全部用截至當日收市嘅數據，冇未來函數。
export interface StPoint {
  date: string;
  up: boolean; // true = 上升趨勢（指標線喺價下方）
  value: number; // 指標線價
  upper: number;
  lower: number;
  flipUp: boolean; // 呢日由跌轉升
  flipDown: boolean; // 呢日由升轉跌
}

export function computeSuperTrend(
  bars: { date: string; o: number; h: number; l: number; c: number }[],
  period = 10,
  mult = 3
): StPoint[] {
  const n = bars.length;
  const out: StPoint[] = [];
  if (n === 0) return out;
  const tr: number[] = new Array(n).fill(0);
  for (let i = 0; i < n; i++) {
    if (i === 0) tr[i] = bars[i].h - bars[i].l;
    else tr[i] = Math.max(bars[i].h - bars[i].l, Math.abs(bars[i].h - bars[i - 1].c), Math.abs(bars[i].l - bars[i - 1].c));
  }
  const atr: number[] = new Array(n).fill(0);
  let s = 0;
  for (let i = 0; i < n; i++) {
    if (i < period) { s += tr[i]; atr[i] = i === period - 1 ? s / period : 0; }
    else atr[i] = (atr[i - 1] * (period - 1) + tr[i]) / period;
  }
  let finalUpper = 0, finalLower = 0, trendUp = true;
  for (let i = 0; i < n; i++) {
    const median = (bars[i].h + bars[i].l) / 2;
    const a = atr[i] || 0;
    const basicUpper = median + mult * a;
    const basicLower = median - mult * a;
    if (i === 0 || atr[i] === 0) {
      finalUpper = basicUpper; finalLower = basicLower;
      trendUp = bars[i].c >= median;
    } else {
      const prevUpper = finalUpper, prevLower = finalLower;
      finalUpper = (basicUpper < prevUpper || bars[i - 1].c > prevUpper) ? basicUpper : prevUpper;
      finalLower = (basicLower > prevLower || bars[i - 1].c < prevLower) ? basicLower : prevLower;
      const prevTrend: boolean = trendUp;
      if (bars[i].c > prevUpper) trendUp = true;
      else if (bars[i].c < prevLower) trendUp = false;
      else trendUp = prevTrend;
    }
    const prevUp = i > 0 ? out[i - 1].up : trendUp;
    out.push({
      date: bars[i].date,
      up: trendUp,
      value: trendUp ? finalLower : finalUpper,
      upper: finalUpper,
      lower: finalLower,
      flipUp: i > 0 && !prevUp && trendUp,
      flipDown: i > 0 && prevUp && !trendUp,
    });
  }
  return out;
}
