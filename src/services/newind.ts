// 新開源短線指標三件套（試驗 13，未證實，預設關，唔 push）
// 1) Williams %R(14) — Larry Williams《How I Made One Million Dollars… Last Year… Trading Commodities》(1979)
//    %R = (HH14-C)/(HH14-LL14) x -100，0 至 -100；超賣 <-80，超買 >-20。買入：上穿 -80（跌穿後回升）。
//    數學上等於同週期快 Stochastic %K - 100，同 SMX (KDJ J 27日) 同族但週期唔同（14 vs 27），唔係同一個訊號。
// 2) CCI(20) — Donald Lambert，Commodities 雜誌 1980-10。TP=(H+L+C)/3；CCI=(TP-SMA20(TP))/(0.015 x MD20)。
//    均值回歸買入：升返穿 -100；Lambert 趨勢版買入：升穿 +100。
// 3) Bollinger %b (20, 2σ) — John Bollinger，《Bollinger on Bollinger Bands》(2001)。
//    中軌=SMA20(C)，σ=20 日收市價總體標準差（除以 20，鎖死）；買入：收市跌穿下軌；reclaim 版：跌穿後收返入帶。
// 全部用截至當日收市嘅數據，冇未來函數。口徑同 ~/workspace/new-indicators-test/standalone.py 一字不差。
export interface NewIndPoint {
  date: string;
  wpr: number | null;
  cci: number | null;
  bbMid: number | null;
  bbUpper: number | null;
  bbLower: number | null;
  pctb: number | null;
  wprBuy: boolean; // WPR 上穿 -80
  cciBuy: boolean; // CCI 升返穿 -100（均值回歸）
  cciTrendBuy: boolean; // CCI 升穿 +100（Lambert 趨勢）
  bbBuy: boolean; // 收市跌穿下軌
  bbReclaimBuy: boolean; // 跌穿後收返入帶
}

export function computeNewIndSeries(
  bars: { date: string; o: number; h: number; l: number; c: number }[],
  opts: { bbK?: number; cciTrendThr?: number } = {}
): NewIndPoint[] {
  const n = bars.length;
  const closes = bars.map(b => b.c);
  const highs = bars.map(b => b.h);
  const lows = bars.map(b => b.l);
  const WPR_N = 14, CCI_N = 20, BB_N = 20;
  const BB_K = opts.bbK ?? 2;
  const CCI_TREND_THR = opts.cciTrendThr ?? 100;
  const wpr: (number | null)[] = new Array(n).fill(null);
  for (let i = WPR_N - 1; i < n; i++) {
    let hh = -Infinity, ll = Infinity;
    for (let j = i - WPR_N + 1; j <= i; j++) { hh = Math.max(hh, highs[j]); ll = Math.min(ll, lows[j]); }
    wpr[i] = hh > ll ? ((hh - closes[i]) / (hh - ll)) * -100 : 0;
  }
  const tp = bars.map(b => (b.h + b.l + b.c) / 3);
  const cci: (number | null)[] = new Array(n).fill(null);
  for (let i = CCI_N - 1; i < n; i++) {
    const w = tp.slice(i - CCI_N + 1, i + 1);
    const m = w.reduce((a, b) => a + b, 0) / CCI_N;
    const md = w.reduce((a, b) => a + Math.abs(b - m), 0) / CCI_N;
    cci[i] = md > 0 ? (tp[i] - m) / (0.015 * md) : 0;
  }
  const mid: (number | null)[] = new Array(n).fill(null);
  const upper: (number | null)[] = new Array(n).fill(null);
  const lower: (number | null)[] = new Array(n).fill(null);
  const pctb: (number | null)[] = new Array(n).fill(null);
  for (let i = BB_N - 1; i < n; i++) {
    const w = closes.slice(i - BB_N + 1, i + 1);
    const m = w.reduce((a, b) => a + b, 0) / BB_N;
    const sd = Math.sqrt(w.reduce((a, b) => a + (b - m) * (b - m), 0) / BB_N);
    mid[i] = m; upper[i] = m + BB_K * sd; lower[i] = m - BB_K * sd;
    pctb[i] = upper[i]! > lower[i]! ? (closes[i] - lower[i]!) / (upper[i]! - lower[i]!) : 0.5;
  }
  const crossUp = (prev: number | null, cur: number | null, level: number) =>
    prev != null && cur != null && prev < level && cur >= level;
  return bars.map((b, i) => ({
    date: b.date,
    wpr: wpr[i],
    cci: cci[i],
    bbMid: mid[i],
    bbUpper: upper[i],
    bbLower: lower[i],
    pctb: pctb[i],
    wprBuy: crossUp(i > 0 ? wpr[i - 1] : null, wpr[i], -80),
    cciBuy: crossUp(i > 0 ? cci[i - 1] : null, cci[i], -100),
    cciTrendBuy: crossUp(i > 0 ? cci[i - 1] : null, cci[i], CCI_TREND_THR),
    bbBuy: lower[i] != null && b.c < lower[i]!,
    bbReclaimBuy: i > 0 && lower[i - 1] != null && lower[i] != null && bars[i - 1].c < lower[i - 1]! && b.c >= lower[i]!,
  }));
}
