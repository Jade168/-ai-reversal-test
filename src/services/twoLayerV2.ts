// 兩層方向模組 v2 — TL-B 多入口單出口（工作區引擎副本專用，唔改倉庫，default-off）。
//
// v2 主張：訊號與倉位分離＋多入口單出口。
//   - 訊號模組只決定「幾時入」，唔決定「入幾多」：E1–E5 全部 100% T 袖權益，
//     唔 trim、唔 cap、唔按格分拆倉位。L 只做標籤，唔做入場閘、唔做上限
//     （TL-B 版上限 = 100%，即係無上限，等價於倉位由 90/10＋per-symbol 上限決定）。
//   - 出口統一用現有 V2 沽出層：方向翻轉（DIR_FLIP，下跌翻轉沽／反彈翻上沽，
//     視乎買入時 mode）＋奇點沽出（PARTIAL_PROFIT／FULL_CLEAR／WEEKLY_BREAK_TRIM，
//     次日開市）＋最長 60 棒（MAX60，同 AT 腿一樣）。唔設腿專屬 sell 陣、唔設 TP、唔設硬止蝕。
//   - E1/E2 已經存在（V2 方向：GOLDEN_BUY／BULL_DIP_BUY；AT／BK／GSPT／QDB／NKURT 腿），
//     呢個模組只新寫 E3/E4/E5。L／S 定義同 v1 TL-1 一字不差（見 twoLayer.ts），
//     等 v1 同 v2 嘅格標籤可以直接對照。
//
// 入口定義（全部以收市價信號、同日收市買入，sameDayCloseBuy，費率 0.25% 單邊）：
//   E3 箱體突破：L=range（M4/M5/M6）且收市價升穿之前 60 棒最高價（唔計今日）
//       且收市高過上一日。唔要求 S=up（突破日本身就係轉勢日）。
//   E4 箱底買：同 v1 M6 rng60u 觸發條件一字不差——M6 格（range|down）且
//       60 日區間位置 ≤0.15 且 RSI(14) ≤40 且收市高過上一日。
//       v1 嗰版買 50%，v2 改 100%，用嚟隔離「注碼」呢個變量。
//   E5 深跌反彈：L=down（M7/M8/M9）且三條件齊——近 3 日 RSI(14) 曾 <32、
//       今日收市高過昨日最高、收市高過 MA5。v1 M9 嗰版只限結構性死亡股＋要 S4，
//       v2 拎走兩個限制（唔分股性、唔要 S4），等個測試誠實：
//       如果 E5 喺牛股回調身上蝕錢，數字會直接顯示。
//
// 注意：E3/E4/E5 互斥（E3/E4 係 L=range，E5 係 L=down；E3 要破 60 日高，
// E4 要區間位置 ≤0.15，唔會同一日齊發）。新腿喺引擎買入優先順序排喺
// 現有腿（GOLDEN/BULL_DIP → AT → BK → GSPT → QDB → NKURT）之後，
// 即係新入口只攞到現有腿唔買嗰啲日子——係保守估計，LOEO 數字係下限，唔係上限。

export interface TwoLayerV2Opts {
  e3?: boolean;
  e4?: boolean;
  e5?: boolean;
  // P3（TL-2）：持續確認——新 L／S 值要連續出現 N 棒先至生效（第 N 棒切換）。
  // 預設 1 = 原版（無確認）。sConfirm 5／10／15 對照；lConfirm 20 ≈ 月級確認。
  sConfirm?: number;
  lConfirm?: number;
}

export interface TwoLayerV2Out {
  cell: number[]; // 1..9（0 = 暖機未滿，當 range|range 計，即 M5）
  e3Buy: boolean[];
  e4Buy: boolean[];
  e5Buy: boolean[];
  atr: (number | null)[]; // Wilder ATR14（per-entry ATR 止賺變體用）
  rangePos60: (number | null)[]; // 60 日區間位置（E4 區間頂沽出變體用）
  stats: {
    cellShare: number[];
    cellSwitches: number; // 格切換總數
    lSwitches: number;
    sSwitches: number;
    years: number;
    cellSwitchPerDecade: number;
    cellPerYear: number; lPerYear: number; sPerYear: number;
    e3Days: number;
    e4Days: number;
    e5Days: number;
  };
}

type Bar = { o: number; h: number; l: number; c: number };

function smaArr(xs: number[], p: number): (number | null)[] {
  const n = xs.length;
  const out: (number | null)[] = new Array(n).fill(null);
  let s = 0;
  for (let i = 0; i < n; i++) {
    s += xs[i];
    if (i >= p) s -= xs[i - p];
    if (i >= p - 1) out[i] = s / p;
  }
  return out;
}

function rsiWilder(closes: number[], period = 14): (number | null)[] {
  const n = closes.length;
  const out: (number | null)[] = new Array(n).fill(null);
  if (n <= period) return out;
  let gain = 0, loss = 0;
  for (let i = 1; i <= period; i++) {
    const d = closes[i] - closes[i - 1];
    if (d > 0) gain += d; else loss -= d;
  }
  let avgGain = gain / period, avgLoss = loss / period;
  out[period] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  for (let i = period + 1; i < n; i++) {
    const d = closes[i] - closes[i - 1];
    avgGain = (avgGain * (period - 1) + Math.max(d, 0)) / period;
    avgLoss = (avgLoss * (period - 1) + Math.max(-d, 0)) / period;
    out[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  }
  return out;
}

export function computeTwoLayerV2(bars: Bar[], closes: number[], opts: TwoLayerV2Opts = {}): TwoLayerV2Out {
  const sConfirm = Math.max(1, Math.floor(opts.sConfirm ?? 1));
  const lConfirm = Math.max(1, Math.floor(opts.lConfirm ?? 1));
  const n = bars.length;
  const ma200 = smaArr(closes, 200);
  const ma20 = smaArr(closes, 20);
  const ma5 = smaArr(closes, 5);
  const rsi = rsiWilder(closes, 14);

  // 60 日區間位置（計埋今日）＋之前 60 棒最高價（唔計今日）
  const rangePos60: (number | null)[] = new Array(n).fill(null);
  const prev60High: (number | null)[] = new Array(n).fill(null);
  for (let i = 0; i < n; i++) {
    const a = Math.max(0, i - 59);
    let hi = -Infinity, lo = Infinity;
    for (let j = a; j <= i; j++) { if (bars[j].h > hi) hi = bars[j].h; if (bars[j].l < lo) lo = bars[j].l; }
    rangePos60[i] = hi > lo ? (closes[i] - lo) / (hi - lo) : 0.5;
    if (i >= 1) {
      const b = Math.max(0, i - 60);
      let ph = -Infinity;
      for (let j = b; j <= i - 1; j++) { if (bars[j].h > ph) ph = bars[j].h; }
      prev60High[i] = ph;
    }
  }

  // Wilder ATR14（同 twoLayer.ts 計法）
  const atr: (number | null)[] = new Array(n).fill(null);
  {
    let prevA: number | null = null;
    for (let i = 0; i < n; i++) {
      const tr = i === 0 ? bars[i].h - bars[i].l : Math.max(bars[i].h - bars[i].l, Math.abs(bars[i].h - closes[i - 1]), Math.abs(bars[i].l - closes[i - 1]));
      if (i < 14) { prevA = prevA == null ? tr : prevA + tr; if (i === 13) prevA = prevA / 14; }
      else { prevA = (prevA! * 13 + tr) / 14; atr[i] = prevA; }
    }
  }

  // L／S：同 twoLayer.ts 一字不差（raw，未確認）
  const cell = new Array<number>(n).fill(5);
  const lRaw = new Array<number>(n).fill(1);
  const sRaw = new Array<number>(n).fill(1);
  const cellShare = new Array<number>(10).fill(0);
  for (let i = 0; i < n; i++) {
    let L = 1;
    if (i >= 320) {
      if (i >= 140 && ma200[i - 20] != null && ma200[i - 140] != null &&
        closes[i - 20] > (ma200[i - 20] as number) && (ma200[i - 20] as number) > (ma200[i - 140] as number)) L = 0;
      else if (i >= 130 && ma200[i - 10] != null && ma200[i - 130] != null &&
        closes[i - 10] < (ma200[i - 10] as number) && (ma200[i - 10] as number) < (ma200[i - 130] as number)) L = 2;
    }
    let S = 1;
    if (i >= 7) {
      if (ma20[i - 2] != null && ma20[i - 7] != null &&
        closes[i - 2] > (ma20[i - 2] as number) && (ma20[i - 2] as number) > (ma20[i - 7] as number)) S = 0;
      else if (ma20[i - 2] != null && ma20[i - 7] != null &&
        closes[i - 2] < (ma20[i - 2] as number) && (ma20[i - 2] as number) < (ma20[i - 7] as number)) S = 2;
    }
    lRaw[i] = L; sRaw[i] = S;
  }
  // P3 持續確認：候選新值連續出現 N 棒先至生效，第 N 棒切換；未確認前維持舊值。
  const debounce = (raw: number[], nn: number): number[] => {
    if (nn <= 1) return raw.slice();
    const out = new Array<number>(raw.length);
    let cur = raw[0], cand = raw[0], candRun = 1;
    out[0] = cur;
    for (let i = 1; i < raw.length; i++) {
      if (raw[i] === cur) { cand = raw[i]; candRun = 1; out[i] = cur; continue; }
      if (raw[i] === cand) candRun++; else { cand = raw[i]; candRun = 1; }
      if (candRun >= nn) cur = cand;
      out[i] = cur;
    }
    return out;
  };
  const lArr = debounce(lRaw, lConfirm);
  const sArr = debounce(sRaw, sConfirm);
  for (let i = 0; i < n; i++) {
    cell[i] = lArr[i] * 3 + sArr[i] + 1;
    cellShare[cell[i]]++;
  }

  // E3 箱體突破：L=range 且收市升穿之前 60 棒最高價且收市高過上一日
  const e3Buy = bars.map((_b, i) =>
    i >= 60 && (cell[i] === 4 || cell[i] === 5 || cell[i] === 6) &&
    prev60High[i] != null && closes[i] > (prev60High[i] as number) &&
    closes[i] > closes[i - 1]);
  // E4 箱底買：M6 格＋區間位置 ≤0.15＋RSI≤40＋收市高過上一日（同 v1 M6 一字不差）
  const e4Buy = bars.map((_b, i) =>
    cell[i] === 6 && rangePos60[i] != null && (rangePos60[i] as number) <= 0.15 &&
    rsi[i] != null && (rsi[i] as number) <= 40 && i >= 1 && closes[i] > closes[i - 1]);
  // E5 深跌反彈：L=down＋近3日RSI曾<32＋收市>昨日高＋收市>MA5（唔限死股、唔要S4）
  const e5Buy = bars.map((b, i) => {
    if (cell[i] !== 7 && cell[i] !== 8 && cell[i] !== 9) return false;
    if (i < 4) return false;
    let oversold = false;
    for (let j = Math.max(0, i - 2); j <= i; j++) { const rv = rsi[j]; if (rv != null && rv < 32) { oversold = true; break; } }
    return oversold && b.c > bars[i - 1].h && ma5[i] != null && b.c > (ma5[i] as number);
  });

  let cellSwitches = 0, lSwitches = 0, sSwitches = 0;
  for (let i = 1; i < n; i++) {
    if (cell[i] !== cell[i - 1]) cellSwitches++;
    if (lArr[i] !== lArr[i - 1]) lSwitches++;
    if (sArr[i] !== sArr[i - 1]) sSwitches++;
  }
  const years = n / 252;
  return {
    cell, e3Buy, e4Buy, e5Buy, atr, rangePos60,
    stats: {
      cellShare: cellShare.map(v => +(100 * v / n).toFixed(1)),
      cellSwitches, lSwitches, sSwitches, years: +years.toFixed(1),
      cellSwitchPerDecade: +(cellSwitches / years * 10).toFixed(1),
      cellPerYear: +(cellSwitches / years).toFixed(1),
      lPerYear: +(lSwitches / years).toFixed(1),
      sPerYear: +(sSwitches / years).toFixed(1),
      e3Days: e3Buy.filter(Boolean).length,
      e4Days: e4Buy.filter(Boolean).length,
      e5Days: e5Buy.filter(Boolean).length,
    },
  };
}
