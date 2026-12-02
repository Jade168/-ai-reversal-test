// Connors RSI(2) ——Larry Connors《Short Term Trading Strategies That Work》(2008) 短線均值回歸。
// RSI(2)：Wilder 平滑，2 日升跌幅計；買入 RSI(2) < 10（積極版 <5，呢度唔用）。
// 口徑同 ~/workspace/rsi2-test/standalone-rsi2.py 一字不差：
// ag 初值 = 首 2 日平均升幅，之後 ag=(ag+當日升幅)/2；al 同理；RSI=100-100/(1+ag/al)。
// SMA200 用收市價。全部用截至當日收市嘅數據，冇未來函數。
export interface Rsi2Point {
  date: string;
  rsi2: number | null;
  sma200: number | null;
  sma50: number | null;
  sma100: number | null;
  buyD: boolean; // D 版：RSI2 < 10，唔要 200 日線過濾
  buyB: boolean; // B 版：RSI2 < 10 且收市 > 200 日 SMA
  buyB50: boolean; // 穩健性：RSI2 < 10 且收市 > 50 日 SMA
  buyB100: boolean; // 穩健性：RSI2 < 10 且收市 > 100 日 SMA
  buyB8: boolean; // 穩健性：RSI2 < 8 且收市 > 200 日 SMA
  buyB15: boolean; // 穩健性：RSI2 < 15 且收市 > 200 日 SMA
}

export function computeRsi2Series(
  bars: { date: string; o: number; h: number; l: number; c: number }[]
): Rsi2Point[] {
  const n = bars.length;
  const closes = bars.map(b => b.c);
  const gains: number[] = new Array(n).fill(0);
  const losses: number[] = new Array(n).fill(0);
  for (let i = 1; i < n; i++) {
    const ch = closes[i] - closes[i - 1];
    gains[i] = Math.max(ch, 0);
    losses[i] = Math.max(-ch, 0);
  }
  const rsi2: (number | null)[] = new Array(n).fill(null);
  const rsi = (ag: number, al: number) => {
    if (al === 0) return ag > 0 ? 100 : 50;
    return 100 - 100 / (1 + ag / al);
  };
  if (n > 2) {
    let ag = (gains[1] + gains[2]) / 2;
    let al = (losses[1] + losses[2]) / 2;
    rsi2[2] = rsi(ag, al);
    for (let i = 3; i < n; i++) {
      ag = (ag + gains[i]) / 2;
      al = (al + losses[i]) / 2;
      rsi2[i] = rsi(ag, al);
    }
  }
  const sma = (period: number): (number | null)[] => {
    const out: (number | null)[] = new Array(n).fill(null);
    let s = 0;
    for (let i = 0; i < n; i++) {
      s += closes[i];
      if (i >= period) s -= closes[i - period];
      if (i >= period - 1) out[i] = s / period;
    }
    return out;
  };
  const sma200 = sma(200);
  const sma50 = sma(50);
  const sma100 = sma(100);
  return bars.map((b, i) => ({
    date: b.date,
    rsi2: rsi2[i],
    sma200: sma200[i],
    sma50: sma50[i],
    sma100: sma100[i],
    buyD: rsi2[i] != null && rsi2[i]! < 10,
    buyB: rsi2[i] != null && rsi2[i]! < 10 && sma200[i] != null && b.c > sma200[i]!,
    buyB50: rsi2[i] != null && rsi2[i]! < 10 && sma50[i] != null && b.c > sma50[i]!,
    buyB100: rsi2[i] != null && rsi2[i]! < 10 && sma100[i] != null && b.c > sma100[i]!,
    buyB8: rsi2[i] != null && rsi2[i]! < 8 && sma200[i] != null && b.c > sma200[i]!,
    buyB15: rsi2[i] != null && rsi2[i]! < 15 && sma200[i] != null && b.c > sma200[i]!,
  }));
}
