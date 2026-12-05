// 趨勢軌道分層（還原碼提煉，display-only 試驗）：EMA9 典型價中軸、
// ATR10×1.5 上下軌、MACD/KDJ/RSI/CCI 歸一主線。全部只用當棒及之前數據，
// 無 BACKSET／未來函數；唔入 90% 核心／10% 做 T 可執行訊號。
import { RawKline } from '../types/quant';

export interface TrendTrackPoint {
  date: string;
  close: number;
  mid: number;
  upper: number;
  lower: number;
  atr: number;
  z: number; // (close-mid)/ATR
  composite: number; // 0..100 歸一主線
  crossUp: boolean; // 收市上穿中軸（限流後）
  crossDown: boolean;
}

const clip100 = (v: number) => Math.max(0, Math.min(100, v));

export function computeTrendTrack(bars: RawKline[]): TrendTrackPoint[] {
  const n = bars.length;
  const out: TrendTrackPoint[] = [];
  if (n === 0) return out;
  const closes = bars.map(b => b.c);
  // EMA9 of typical price
  const kE = 2 / (9 + 1);
  let ema = (bars[0].h + bars[0].l + bars[0].c) / 3;
  // ATR10 SMA of TR (as in restored code)
  const trs: number[] = bars.map((b, i) => i === 0 ? b.h - b.l
    : Math.max(b.h - b.l, Math.abs(b.h - bars[i - 1].c), Math.abs(b.l - bars[i - 1].c)));
  // MACD 12/26/9
  let ema12 = closes[0], ema26 = closes[0], dea = 0;
  // RSI14 Wilder
  let avgGain = 0, avgLoss = 0;
  // KDJ 9,3,3
  let kVal = 50, dVal = 50;
  let lastCrossIdx = -999;
  for (let i = 0; i < n; i++) {
    const b = bars[i];
    const tp = (b.h + b.l + b.c) / 3;
    ema = i === 0 ? tp : kE * tp + (1 - kE) * ema;
    const atrWin = trs.slice(Math.max(0, i - 9), i + 1);
    const atr = atrWin.reduce((a, x) => a + x, 0) / atrWin.length;
    ema12 = i === 0 ? closes[0] : (2 / 13) * closes[i] + (1 - 2 / 13) * ema12;
    ema26 = i === 0 ? closes[0] : (2 / 27) * closes[i] + (1 - 2 / 27) * ema26;
    const dif = ema12 - ema26;
    dea = i === 0 ? dif : (2 / 10) * dif + (1 - 2 / 10) * dea;
    const hist = dif - dea;
    if (i > 0) {
      const ch = closes[i] - closes[i - 1];
      const g = Math.max(ch, 0), l = Math.max(-ch, 0);
      if (i <= 14) { avgGain += g / 14; avgLoss += l / 14; }
      else { avgGain = (avgGain * 13 + g) / 14; avgLoss = (avgLoss * 13 + l) / 14; }
    }
    const rsi = avgLoss === 0 ? (avgGain === 0 ? 50 : 100) : 100 - 100 / (1 + avgGain / avgLoss);
    const w9 = bars.slice(Math.max(0, i - 8), i + 1);
    const hh = Math.max(...w9.map(x => x.h)), ll = Math.min(...w9.map(x => x.l));
    const rsv = hh > ll ? ((b.c - ll) / (hh - ll)) * 100 : 50;
    kVal = (2 / 3) * kVal + (1 / 3) * rsv;
    dVal = (2 / 3) * dVal + (1 / 3) * kVal;
    // CCI20 on typical price
    const w20 = bars.slice(Math.max(0, i - 19), i + 1).map(x => (x.h + x.l + x.c) / 3);
    const maTp = w20.reduce((a, x) => a + x, 0) / w20.length;
    const md = w20.reduce((a, x) => a + Math.abs(x - maTp), 0) / w20.length;
    const cci = md > 0 ? (tp - maTp) / (0.015 * md) : 0;
    const macdNorm = atr > 0 ? clip100(50 + (hist / atr) * 25) : 50;
    const composite = (macdNorm + clip100(kVal) + clip100(rsi) + clip100(50 + cci / 4)) / 4;
    const prev = out[i - 1];
    let crossUp = false, crossDown = false;
    if (prev && i - lastCrossIdx >= 5) {
      if (prev.close <= prev.mid && b.c > ema) { crossUp = true; lastCrossIdx = i; }
      else if (prev.close >= prev.mid && b.c < ema) { crossDown = true; lastCrossIdx = i; }
    }
    out.push({
      date: b.date, close: b.c, mid: ema,
      upper: ema + atr * 1.5, lower: ema - atr * 1.5,
      atr, z: atr > 0 ? (b.c - ema) / atr : 0,
      composite, crossUp, crossDown,
    });
  }
  return out;
}
