// Production confluence legs: AlphaTrend-RSI buy/sell + BK-noVCP cross.
export interface ConfluencePoint {
  date: string;
  atRsiBuy: boolean;
  atRsiSell: boolean;
  bkNoVCPcross: boolean;
}

type Num = (number | null)[];
function emaT(vals: Num, n: number): Num {
  const out: Num = new Array(vals.length).fill(null);
  let prev: number | null = null; const a = 2 / (n + 1);
  for (let i = 0; i < vals.length; i++) {
    const x = vals[i]; if (x == null) { out[i] = null; continue; }
    prev = prev == null ? x : a * x + (1 - a) * prev; out[i] = prev;
  }
  return out;
}
function smaT(vals: Num, n: number, m = 1): Num {
  const out: Num = new Array(vals.length).fill(null);
  let prev: number | null = null;
  for (let i = 0; i < vals.length; i++) {
    const x = vals[i]; if (x == null) { out[i] = null; continue; }
    prev = prev == null ? x : (m * x + (n - m) * prev) / n; out[i] = prev;
  }
  return out;
}
function smaS(vals: Num, n: number): Num {
  const out: Num = new Array(vals.length).fill(null);
  for (let i = 0; i < vals.length; i++) {
    if (i < n - 1) continue;
    const w = vals.slice(i - n + 1, i + 1);
    if (w.every(x => x != null)) out[i] = w.reduce((a, b) => a! + b!, 0)! / n;
  }
  return out;
}
function rsiWilder(closes: number[], n: number): Num {
  const out: Num = new Array(closes.length).fill(null);
  if (closes.length <= n) return out;
  const ch = closes.map((c, i) => i === 0 ? 0 : c - closes[i - 1]);
  let ag = 0, al = 0;
  for (let i = 1; i <= n; i++) { ag += Math.max(ch[i], 0); al += Math.max(-ch[i], 0); }
  ag /= n; al /= n;
  out[n] = al === 0 ? 100 : 100 - 100 / (1 + ag / al);
  for (let i = n + 1; i < closes.length; i++) {
    ag = (ag * (n - 1) + Math.max(ch[i], 0)) / n; al = (al * (n - 1) + Math.max(-ch[i], 0)) / n;
    out[i] = al === 0 ? 100 : 100 - 100 / (1 + ag / al);
  }
  return out;
}
function atrT(highs: number[], lows: number[], closes: number[], n = 14): Num {
  const tr: number[] = closes.map((_, i) => i === 0 ? highs[i] - lows[i]
    : Math.max(highs[i] - lows[i], Math.abs(highs[i] - closes[i - 1]), Math.abs(lows[i] - closes[i - 1])));
  return smaT(tr, n, 1);
}
function stdevT(vals: number[], n: number): Num {
  const out: Num = new Array(vals.length).fill(null);
  for (let i = 0; i < vals.length; i++) {
    if (i < n - 1) continue;
    const w = vals.slice(i - n + 1, i + 1); const m = w.reduce((a, b) => a + b, 0) / n;
    out[i] = Math.sqrt(w.reduce((a, b) => a + (b - m) * (b - m), 0) / n);
  }
  return out;
}
function crossUp(a: Num, b: Num | number): boolean[] {
  const out = new Array(a.length).fill(false);
  for (let i = 1; i < a.length; i++) {
    const av = a[i], bv = typeof b === 'number' ? b : b[i];
    const ap = a[i - 1], bp = typeof b === 'number' ? b : b[i - 1];
    if (av != null && bv != null && ap != null && bp != null) out[i] = ap <= bp && av > bv;
  }
  return out;
}
export function computeConfluenceSeries(
  bars: { date: string; o: number; h: number; l: number; c: number; vol?: number }[]
): ConfluencePoint[] {
  const n = bars.length;
  const h = bars.map(b => b.h), l = bars.map(b => b.l);
  const c = bars.map(b => b.c), v = bars.map(b => b.vol) as unknown as Num;

  const e21 = emaT(c, 21), e50 = emaT(c, 50);
  const bbMid = smaS(c, 20), bbSd = stdevT(c, 20);
  const a14 = atrT(h, l, c, 14);
  // ── 候選 4：Breakout ──
  const s50 = smaS(c, 50), s150 = smaS(c, 150), s200 = smaS(c, 200);
  const e10b = emaT(c, 10);
  const vma20 = smaS(v, 20), vma50 = smaS(v, 50);
  const r14 = rsiWilder(c, 14);
  const bkScore = bars.map((_, i) => {
    if (i < 200) return 0;
    let vcp = 0;
    if (s50[i] != null && s150[i] != null && s200[i] != null) {
      if (c[i] > s50[i]!) vcp += 15;
      if (s50[i]! > s150[i]!) vcp += 15;
      if (s150[i]! > s200[i]!) vcp += 15;
    }
    const hi52 = Math.max(...h.slice(Math.max(0, i - 251), i + 1));
    if (c[i] >= hi52 * 0.75) vcp += 20;
    if (a14[i] != null && i >= 50 && a14[i - 50] != null && a14[i]! < a14[i - 50]! * 0.8) vcp += 20;
    if (vma50[i] != null && v[i]! < vma50[i]! * 0.85) vcp += 15;
    let squeeze = 0;
    if (bbMid[i] != null && bbSd[i] != null && a14[i] != null) {
      const kcUp = bbMid[i]! + 1.5 * a14[i]!, kcLo = bbMid[i]! - 1.5 * a14[i]!;
      const bbUp = bbMid[i]! + 2 * bbSd[i]!, bbLo = bbMid[i]! - 2 * bbSd[i]!;
      if (bbLo >= kcLo && bbUp <= kcUp) squeeze += 50;
    }
    if (i >= 11) {
      const w = c.slice(i - 11, i + 1); const mx = 5.5; const my = w.reduce((a, b) => a + b, 0) / 12;
      let num = 0; for (let k = 0; k < 12; k++) num += (k - mx) * (w[k] - my);
      if (num > 0) squeeze += 50;
    }
    const vr = vma20[i] ? v[i]! / vma20[i]! : 0;
    const volS = vr >= 1.5 ? 100 : vr >= 1.2 ? 70 : vr >= 1.0 ? 40 : 10;
    const rsS = 50; // 無 SPY 日線，中性
    const maS = e10e(e10b, e21, e50, i);
    const r = r14[i];
    const rsiS = r == null ? 10 : r >= 55 && r <= 70 ? 100 : r >= 40 && r < 55 ? 60 : r > 70 && r <= 85 ? 70 : r > 85 ? 40 : 10;
    const dist = hi52 > 0 ? (hi52 - c[i]) / hi52 : 1;
    const nrS = dist <= 0.05 ? 100 : dist <= 0.10 ? 70 : dist <= 0.25 ? 40 : 0;
    return 0.20 * vcp + 0.15 * squeeze + 0.15 * volS + 0.15 * rsS + 0.15 * maS + 0.10 * rsiS + 0.10 * nrS;
  });
  function e10e(e10: Num, e21_: Num, e50_: Num, i: number): number {
    if (e10[i] != null && e21_[i] != null && e50_[i] != null && e10[i]! > e21_[i]! && e21_[i]! > e50_[i]!) return 100;
    if (e10[i] != null && e21_[i] != null && e10[i]! > e21_[i]!) return 60;
    return 10;
  }
  // 消融試驗 19：BK 逐個部件剔除——子分重計（口徑同 bkScore 一字不差，獨立程式會驗證
  // 0.20*VCP+0.15*Sqz+0.15*Vol+0.15*RS+0.15*MA+0.10*RSI+0.10*NR == bkScore），剔除後按剩餘
  // 權重歸一（總分維持 0–100），上穿 70 買。逐個部件單獨：滿分嗰日買（VCP=100 等）。
  const bkVcpA: number[] = [];
  for (let i = 0; i < n; i++) {
    if (i < 200) { bkVcpA.push(0); continue; }
    let vcp = 0;
    if (s50[i] != null && s150[i] != null && s200[i] != null) {
      if (c[i] > s50[i]!) vcp += 15;
      if (s50[i]! > s150[i]!) vcp += 15;
      if (s150[i]! > s200[i]!) vcp += 15;
    }
    const hi52 = Math.max(...h.slice(Math.max(0, i - 251), i + 1));
    if (c[i] >= hi52 * 0.75) vcp += 20;
    if (a14[i] != null && i >= 50 && a14[i - 50] != null && a14[i]! < a14[i - 50]! * 0.8) vcp += 20;
    if (vma50[i] != null && v[i]! < vma50[i]! * 0.85) vcp += 15;
    bkVcpA.push(vcp);
  }
  const bkScoreNoVCP = bars.map((_, i) => (bkScore[i] - 0.20 * bkVcpA[i]) / 0.80);
  const cross70 = (s: number[]) => s.map((x, i) => i > 0 && s[i - 1] < 70 && x >= 70);
  const bkNoVCPcross = cross70(bkScoreNoVCP);


  // ── 廣譜試驗（2026-12-01，線二）：最新混合版 ──
  // 全部只用截至當日收市嘅數據，冇未來函數；成交量比率全部用股數（vol 本身係股數），唔用成交額。
  // 候選 1：TTM Squeeze（John Carter 原著，LazyBear Pine 2014，MPL-2.0；TA-Lib SQZMOM 2025）。
  //   BB(20,2σ) 喺 Keltner(SMA20 ± 1.5×SMA(TR,20)) 入面 = 擠壓；動能 = LinReg(close-((HH20+LL20)/4+SMA20/2), 20)。
  //   sqzFire：尋日擠壓、今日解除＋動能>0；sqzMom：動能由下上穿 0 且當日擠壓中；
  //   sqzMomOnly：動能穿 0（唔要擠壓條件，消融對照）；沽 sqzSell：動能<0。
  const trArr: number[] = bars.map((b, i) => i === 0 ? b.h - b.l
    : Math.max(b.h - b.l, Math.abs(b.h - c[i - 1]), Math.abs(b.l - c[i - 1])));
  // 候選 2：AlphaTrend（Kivanc Ozbilgic，2023-01-09 v2.0，MPL-2.0，2026-11 仍更新）。
  //   ATR=SMA(TR,14)（Pine ta.sma(ta.tr)，唔係 Wilder）；upT=low-ATR，downT=high+ATR；
  //   MFI(14)>=50 嗰陣線只可以向上 ratchet 到 upT，否則只可以向下 ratchet 到 downT。
  //   買 AT 上穿 AT[2]，沽 AT 跌穿 AT[2]；atRsi 將 MFI 換 RSI(14)>=50（部件拆開）；鄰近 coeff 1.5。
  const atAtr = smaS(trArr, 14);
  const rsi14 = rsiWilder(c, 14);
  const mkAlphaTrend = (gate: Num, coeff: number): Num => {
    const out: Num = new Array(n).fill(null); let prev: number | null = null;
    for (let i = 0; i < n; i++) {
      if (atAtr[i] == null || gate[i] == null) continue;
      const upT = l[i] - atAtr[i]! * coeff, dnT = h[i] + atAtr[i]! * coeff;
      if (prev == null) prev = gate[i]! >= 50 ? upT : dnT;
      else if (gate[i]! >= 50) prev = upT < prev ? prev : upT;
      else prev = dnT > prev ? prev : dnT;
      out[i] = prev;
    }
    return out;
  };
  const atRsiArr = mkAlphaTrend(rsi14, 1.0);
  const lag2 = (a: Num): Num => a.map((_, i) => i < 2 ? null : a[i - 2]);
  const atRsiBuy = crossUp(atRsiArr, lag2(atRsiArr));
  const atRsiSell = crossUp(lag2(atRsiArr), atRsiArr);
  return bars.map((b, i) => ({
    date: b.date,
    atRsiBuy: atRsiBuy[i],
    atRsiSell: atRsiSell[i],
    bkNoVCPcross: bkNoVCPcross[i],
  }));
}
