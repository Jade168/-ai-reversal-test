// 趨勢彩帶提煉（display-only，唔抄原圖）：EMA13／EMA55 平移13棒雲帶。
// 平移令升市帶沉喺價格下方、跌市帶浮喺價格上方；兩線距離自然收窄（收集）／擴張。
// 三區：價格升穿帶頂＝走強（唔好太早沽）；帶內＝橫行／未定向；跌穿帶底＝非常虛弱。
// 全部只用當棒及之前數據（平移用13棒前數值），無 BACKSET／未來函數；唔入 90% 核心／10% 做 T。
import { RawKline } from '../types/quant';

export interface TrendTrackPoint {
  date: string;
  close: number;
  fast: number; // EMA13 典型價（平移13棒後）
  slow: number; // EMA55 典型價（平移13棒後）
  zone: 'strong' | 'inside' | 'weak'; // 帶頂之上走強／帶內橫行／帶底之下非常虛弱
  mid: number; // 帶中線
  upper: number;
  lower: number;
  widthPct: number; // 帶闊佔收市 %
  up: boolean; // 快線 >= 慢線（紫）
  atr: number;
  z: number;
  composite: number; // 0..100 歸一主線（平滑後）
  crossUp: boolean; // 黃轉紫
  crossDown: boolean; // 紫轉黃
  rawFast: number; // 未平移 EMA13（供平移雲帶）
  rawSlow: number; // 未平移 EMA55
}

const clip100 = (v: number) => Math.max(0, Math.min(100, v));

export function computeTrendTrack(bars: RawKline[]): TrendTrackPoint[] {
  const n = bars.length;
  const out: TrendTrackPoint[] = [];
  if (n === 0) return out;
  const closes = bars.map(b => b.c);
  const kFast = 2 / (13 + 1), kSlow = 2 / (55 + 1);
  let emaFast = (bars[0].h + bars[0].l + bars[0].c) / 3;
  let emaSlow = emaFast;
  const trs: number[] = bars.map((b, i) => i === 0 ? b.h - b.l
    : Math.max(b.h - b.l, Math.abs(b.h - bars[i - 1].c), Math.abs(b.l - bars[i - 1].c)));
  let ema12 = closes[0], ema26 = closes[0], dea = 0;
  let avgGain = 0, avgLoss = 0;
  let kVal = 50, dVal = 50;
  let compSmooth = 50;
  for (let i = 0; i < n; i++) {
    const b = bars[i];
    const tp = (b.h + b.l + b.c) / 3;
    emaFast = i === 0 ? tp : kFast * tp + (1 - kFast) * emaFast;
    emaSlow = i === 0 ? tp : kSlow * tp + (1 - kSlow) * emaSlow;
    const atrWin = trs.slice(Math.max(0, i - 33), i + 1);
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
    const w20 = bars.slice(Math.max(0, i - 19), i + 1).map(x => (x.h + x.l + x.c) / 3);
    const maTp = w20.reduce((a, x) => a + x, 0) / w20.length;
    const md = w20.reduce((a, x) => a + Math.abs(x - maTp), 0) / w20.length;
    const cci = md > 0 ? (tp - maTp) / (0.015 * md) : 0;
    const macdNorm = atr > 0 ? clip100(50 + (hist / atr) * 25) : 50;
    const compositeRaw = (macdNorm + clip100(kVal) + clip100(rsi) + clip100(50 + cci / 4)) / 4;
    compSmooth = i === 0 ? compositeRaw : (2 / 6) * compositeRaw + (1 - 2 / 6) * compSmooth;
    // 平移雲帶：用13棒前 EMA13／EMA55，帶頂＝兩者高者、帶底＝低者
    const disp = out[i - 13];
    const dFast = disp ? disp.rawFast : tp;
    const dSlow = disp ? disp.rawSlow : tp;
    const up = dFast >= dSlow;
    const bandMid = (dFast + dSlow) / 2;
    const halfSmooth = Math.abs(dFast - dSlow) / 2;
    const zone: TrendTrackPoint['zone'] = b.c > Math.max(dFast, dSlow) ? 'strong'
      : b.c < Math.min(dFast, dSlow) ? 'weak' : 'inside';
    const prev = out[i - 1];
    out.push({
      date: b.date, close: b.c, fast: dFast, slow: dSlow, zone,
      mid: bandMid,
      upper: bandMid + halfSmooth, lower: bandMid - halfSmooth,
      widthPct: b.c > 0 ? (2 * halfSmooth) / b.c * 100 : 0,
      up, atr, z: atr > 0 ? (b.c - bandMid) / atr : 0,
      composite: compSmooth,
      crossUp: !!prev && !prev.up && up,
      crossDown: !!prev && prev.up && !up,
      rawFast: emaFast, rawSlow: emaSlow,
    });
  }
  return out;
}
