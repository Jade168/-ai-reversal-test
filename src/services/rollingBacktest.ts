// 滾動式回測模式（獨立模式，唔改預設 90/10 執行）：
// 每月由池內供款（初始資金 1.5%，以 100 萬計即 15,000）、頭 36 個月鎖定分注，
// 之後四指標（RSI／MACD／彩帶／保力加）高位分段沽、低位再投入；
// 三走勢目標倉位（橫行 60%／向下 20%，再按波幅縮放）、跌勢停供、
// 供款區間／均價閘。參數經橫行／長跌 22 隻提煉（2026-12-06 第 22 輪）：
// 細價去頭三約 +221 萬、大價去頭三約 +18 萬，鄰域兩組同正 100/300。
// 訊號次日開市、單邊 0.25%、碎股；派息隱含喺調整價，冇逐次現金派息。
import { RawKline } from '../types/quant';
import { computeTrendTrack } from './trendTrack';

export interface RollingLog {
  signalDate: string;
  date: string;
  side: 'BUY' | 'SELL';
  actionLabel: string;
  shares: number;
  price: number;
  reasonLabel: string;
  holdingAfter: number;
}

export interface RollingBacktestResult {
  stats: {
    totalReturn: number;
    finalFund: number;
    maxDrawdown: number;
    tradeCount: number;
    buyCount: number;
    sellCount: number;
    holdingShares: number;
    cash: number;
    reserve: number;
    tradingDays: number;
    startDate: string;
    endDate: string;
  };
  logs: RollingLog[];
}

const FEE = 0.0025;

function ema(x: number[], n: number): number[] {
  const k = 2 / (n + 1);
  let p = x[0];
  return x.map((v, i) => { p = i ? k * v + (1 - k) * p : v; return p; });
}
function sma(x: number[], n: number): number[] {
  const out = new Array(x.length).fill(x[0]);
  let s = 0;
  for (let i = 0; i < x.length; i++) {
    s += x[i];
    if (i >= n) s -= x[i - n];
    out[i] = s / Math.min(i + 1, n);
  }
  return out;
}

export function runRollingBacktest(barsIn: RawKline[], fund = 1_000_000): RollingBacktestResult | null {
  const bars = barsIn.filter(b => b.o > 0 && b.h > 0 && b.l > 0 && b.c > 0);
  if (bars.length < 80) return null;
  const INIT = fund > 0 ? fund : 1_000_000;
  const monthly = INIT * 0.015;
  const c = bars.map(b => b.c);
  const n = c.length;
  const e12 = ema(c, 12), e26 = ema(c, 26);
  const dif = c.map((_, i) => e12[i] - e26[i]);
  const dea = ema(dif, 9);
  const hist = dif.map((v, i) => v - dea[i]);
  const rsi = new Array(n).fill(50);
  let ag = 0, al = 0;
  for (let i = 1; i < n; i++) {
    const ch = c[i] - c[i - 1], g = Math.max(ch, 0), l = Math.max(-ch, 0);
    if (i <= 14) { ag += g / 14; al += l / 14; } else { ag = (ag * 13 + g) / 14; al = (al * 13 + l) / 14; }
    rsi[i] = al === 0 ? (ag === 0 ? 50 : 100) : 100 - 100 / (1 + ag / al);
  }
  const pctB = new Array(n).fill(0.5), ma20 = sma(c, 20), ma200 = sma(c, 200), avg756 = sma(c, 756);
  for (let i = 19; i < n; i++) {
    const w = c.slice(i - 19, i + 1), m = ma20[i];
    const sd = Math.sqrt(w.reduce((a, b) => a + (b - m) ** 2, 0) / 20);
    const lo = m - 2 * sd, hi = m + 2 * sd;
    pctB[i] = hi > lo ? (c[i] - lo) / (hi - lo) : 0.5;
  }
  const band = computeTrendTrack(bars);
  const lowScore = new Array(n).fill(0), highScore = new Array(n).fill(0);
  for (let i = 1; i < n; i++) {
    lowScore[i] = (rsi[i] <= 30 ? 1 : 0) + (hist[i] < 0 && hist[i] > hist[i - 1] ? 1 : 0)
      + (pctB[i] <= 0.3 ? 1 : 0) + (band[i].zone === 'weak' ? 1 : 0);
    highScore[i] = (rsi[i] >= 75 ? 1 : 0) + (hist[i] > 0 && hist[i] < hist[i - 1] ? 1 : 0)
      + (pctB[i] >= 0.8 ? 1 : 0) + (band[i].zone === 'strong' ? 1 : 0);
  }
  const vol60 = new Array(n).fill(0.3), rangePos = new Array(n).fill(0.5), slope200 = new Array(n).fill(0);
  for (let i = 0; i < n; i++) {
    const a = Math.max(0, i - 59), rets: number[] = [];
    for (let j = a + 1; j <= i; j++) rets.push(Math.log(c[j] / c[j - 1]));
    const m = rets.reduce((x, y) => x + y, 0) / Math.max(1, rets.length);
    vol60[i] = Math.sqrt(rets.reduce((x, y) => x + (y - m) ** 2, 0) / Math.max(1, rets.length)) * Math.sqrt(252);
    const w = bars.slice(Math.max(0, i - 251), i + 1);
    const hi = Math.max(...w.map(b => b.h)), lo = Math.min(...w.map(b => b.l));
    rangePos[i] = hi > lo ? (c[i] - lo) / (hi - lo) : 0.5;
    slope200[i] = i >= 60 && ma200[i - 60] > 0 ? ma200[i] / ma200[i - 60] - 1 : 0;
  }

  let cash = INIT, shares = 0, reserve = 0, contribCount = 0;
  let lockCost = 0, lockShares = 0, costBasis = 0, lastTrade = -999, lastBuyPrice = 0;
  let sells = 0, buys = 0, firstSell = false, lastSellPrice = 0;
  let pending: { type: string; frac?: number; amt?: number; signalDate: string; reason: string } | null = null;
  const logs: RollingLog[] = [];
  const lockEnd = new Date(bars[0].date + 'T00:00:00Z');
  lockEnd.setUTCFullYear(lockEnd.getUTCFullYear() + 3);
  const lockEndStr = lockEnd.toISOString().slice(0, 10);

  const buy = (amt: number, price: number, fromReserve = false): number => {
    const avail = fromReserve ? reserve : cash;
    const spend = Math.min(avail, amt);
    const qty = spend / (price * (1 + FEE));
    if (qty <= 0) return 0;
    const cost = qty * price * (1 + FEE);
    if (fromReserve) reserve -= cost; else cash -= cost;
    costBasis = (costBasis * shares + qty * price) / (shares + qty);
    shares += qty; buys++; lastBuyPrice = price;
    return qty;
  };

  const initQty = buy(INIT * 0.2, bars[0].o);
  lockCost += initQty * bars[0].o; lockShares += initQty;
  if (initQty > 0) logs.push({ signalDate: bars[0].date, date: bars[0].date, side: 'BUY', actionLabel: '起步買入', shares: Math.round(initQty), price: bars[0].o, reasonLabel: '滾動式起步 20%', holdingAfter: Math.round(shares) });

  let curMonth = '', peakEquity = INIT, maxDrawdown = 0;
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    const month = b.date.slice(0, 7);
    const isMonthStart = month !== curMonth;
    curMonth = month;
    const unlocked = b.date >= lockEndStr;
    if (isMonthStart && contribCount < 36 && b.date < lockEndStr) {
      let amt = monthly;
      if (lockShares > 0 && b.o > (lockCost / lockShares) * 1.1) amt = 0;
      if (lockShares > 0 && b.o < (lockCost / lockShares) * 0.7) amt = 0;
      if (i > 200 && bars[i - 1].c < ma200[i - 1] * 0.93 && slope200[i - 1] < 0) amt = 0;
      if (i > 252 && rangePos[i - 1] > 0.8) amt = 0;
      if (i > 252 && bars[i - 1].c > avg756[i - 1] * 1.1) amt = 0;
      if (amt > 0) {
        const qty = buy(amt, b.o);
        if (qty > 0) {
          lockCost += qty * b.o; lockShares += qty; contribCount++;
          logs.push({ signalDate: b.date, date: b.date, side: 'BUY', actionLabel: '月供買入', shares: Math.round(qty), price: b.o, reasonLabel: '每月供款（池內）', holdingAfter: Math.round(shares) });
        }
      } else contribCount++;
    }
    if (pending) {
      if (pending.type === 'SELL' && shares > 0) {
        const qty = shares * (pending.frac ?? 0);
        const proceeds = qty * b.o * (1 - FEE);
        shares -= qty; sells++; lastTrade = i; firstSell = true; lastSellPrice = b.o;
        reserve += proceeds;
        if (shares <= 1e-12) { shares = 0; costBasis = 0; }
        logs.push({ signalDate: pending.signalDate, date: b.date, side: 'SELL', actionLabel: '分段沽出', shares: Math.round(qty), price: b.o, reasonLabel: pending.reason, holdingAfter: Math.round(shares) });
      } else if (pending.type === 'REINVEST' && reserve > 0) {
        const qty = buy(reserve * (pending.frac ?? 0), b.o, true);
        if (qty > 0) { lastTrade = i; logs.push({ signalDate: pending.signalDate, date: b.date, side: 'BUY', actionLabel: '再投入買入', shares: Math.round(qty), price: b.o, reasonLabel: pending.reason, holdingAfter: Math.round(shares) }); }
      } else if (pending.type === 'BUY' && cash > 0) {
        const qty = buy(Math.min(cash, pending.amt ?? 0), b.o);
        if (qty > 0) { lastTrade = i; logs.push({ signalDate: pending.signalDate, date: b.date, side: 'BUY', actionLabel: '低位買入', shares: Math.round(qty), price: b.o, reasonLabel: pending.reason, holdingAfter: Math.round(shares) }); }
      } else if (pending.type === 'BUYALL') {
        let amt = pending.amt ?? 0;
        const q1 = buy(Math.min(reserve, amt), b.o, true);
        amt -= q1 * b.o * (1 + FEE);
        const q2 = amt > 0 ? buy(Math.min(cash, amt), b.o) : 0;
        if (q1 + q2 > 0) { lastTrade = i; logs.push({ signalDate: pending.signalDate, date: b.date, side: 'BUY', actionLabel: '目標倉位買入', shares: Math.round(q1 + q2), price: b.o, reasonLabel: pending.reason, holdingAfter: Math.round(shares) }); }
      }
      pending = null;
    }
    const equityNow = cash + reserve + shares * b.c;
    if (equityNow > peakEquity) peakEquity = equityNow;
    if (peakEquity > 0) maxDrawdown = Math.max(maxDrawdown, (peakEquity - equityNow) / peakEquity * 100);
    if (!unlocked || i < 60 || i === bars.length - 1) continue;
    const lockAvg = lockShares > 0 ? lockCost / lockShares : 0;
    if (lockAvg <= 0) continue;
    const ref = (lockAvg + (costBasis > 0 ? costBasis : lockAvg)) / 2;
    const sellGateOk = lastSellPrice === 0 || b.c < lastSellPrice * 0.85;
    const spacingOk = lastBuyPrice === 0 || b.c < lastBuyPrice * 0.95;
    const uptrend = b.c > ma200[i] && ma200[i] > ma200[Math.max(0, i - 20)];
    const downtrend = b.c < ma200[i] && ma200[i] < ma200[Math.max(0, i - 20)];
    const regime = uptrend ? 'up' : downtrend ? 'down' : 'range';
    let target = regime === 'up' ? -1 : regime === 'down' ? 0.2 : 0.6;
    if (target >= 0) target *= Math.min(1, 0.4 / Math.max(0.05, vol60[i]));
    const equity = cash + reserve + shares * b.c;
    const weight = equity > 0 ? shares * b.c / equity : 0;
    if (i - lastTrade >= 3 && shares > 0 && b.c > ref * 2) {
      pending = { type: 'SELL', frac: 0.3, signalDate: b.date, reason: '升逾參考均價一倍，分段沽三成' };
    } else if (i - lastTrade >= 3 && shares > 0 && highScore[i] >= 4 && b.c > ref * 1.18 && b.c > lockAvg) {
      let frac = 0.3 * highScore[i] / 4;
      if (downtrend) frac *= 2;
      pending = { type: 'SELL', frac, signalDate: b.date, reason: '四指標高位合一，賣價高過平均成本' };
    } else if (target >= 0 && cash + reserve > 100 && weight < target - 0.12 && isMonthStart && sellGateOk) {
      pending = { type: 'BUYALL', amt: Math.min(cash + reserve, (target - weight) * equity), signalDate: b.date, reason: regime === 'down' ? '向下走勢目標倉位' : '橫行走勢目標倉位' };
    } else if (i - lastTrade >= 3 && reserve > 100 && sellGateOk && b.c < ref * 0.9 && lowScore[i] >= 3 && spacingOk) {
      pending = { type: 'REINVEST', frac: 1, signalDate: b.date, reason: '四指標低位，沽出錢再投入' };
    } else if (i - lastTrade >= 3 && cash > 100 && sellGateOk && spacingOk && (
      (firstSell && b.c < ref && lowScore[i] >= 3) || b.c < ref * 0.9)) {
      pending = { type: 'BUY', amt: Math.min(cash, equity * 0.35), signalDate: b.date, reason: '低過參考均價分注買入' };
    }
  }
  const finalFund = cash + reserve + shares * bars[bars.length - 1].c;
  return {
    stats: {
      totalReturn: (finalFund / INIT - 1) * 100,
      finalFund,
      maxDrawdown,
      tradeCount: buys + sells,
      buyCount: buys,
      sellCount: sells,
      holdingShares: Math.round(shares),
      cash,
      reserve,
      tradingDays: bars.length,
      startDate: bars[0].date,
      endDate: bars[bars.length - 1].date,
    },
    logs,
  };
}
