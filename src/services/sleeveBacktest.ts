// 雙袖回測模式（2026-11-22 最終方案，Peter 拍板沽出位＋授權提煉組裝）：
// 核心袖 90% 跟 V2 大方向（奇點狀態 OR 月線 10 個月均線＋兩日確認）全入/全出；
// 沽出層留底（頂確認＋PARTIAL_PROFIT 觸發＋趨勢閘 A）強制全出，定時 15 個交易日買回；
// 做 T 袖 10% 按核心狀態切做 T／反彈模式。機械邏輯同 ~/workspace/verify/sell-gate-test.ts
// 嘅 S1 版本逐件對版（十組數據總計 $89,011,109 對照研究基準），唔經現行引擎回測路徑，
// 現行版計算完全唔受影響。執行：次日開市、單邊費用 0.25%、整數股、兩袖各自複利。
import { buildFullPuzzleTimeline, OverlayPoint, PuzzleVerdict } from './puzzleDecisionEngine';
import { computeQqpModelLayer } from './qqpModelSignals';
import { RawKline } from '../types/quant';
import {
  computeAnchoredVwapSeries,
  VWAP_SIGMA_WINDOW,
  VWAP_VOL_SHRINK,
  VWAP_VOL_STAGNANT,
  type VwapPoint,
} from './vwap';
import { computeSuperTrend } from './supertrend';
import { computeKdjSeries } from './kdj';
import { computeRsi2Series } from './rsi2';
import { computeNewIndSeries } from './newind';
import { computeConfluenceSeries } from './confluence';

const FEE = 0.0025;

// ── 對外型別 ────────────────────────────────────────────────────────────────
export interface SleeveTradeLog {
  date: string; // 成交日（T+1 開盤執行）
  signalDate: string; // 決策日（T 日收市後）
  sleeve: 'CORE' | 'T';
  sleeveLabel: string; // 核心袖／做 T 袖／反彈袖
  side: 'BUY' | 'SELL';
  actionLabel: string; // 買入／沽出
  price: number;
  shares: number;
  reason: string; // 機器代碼（V2_IN／OVERRIDE_SELL／BUYBACK_T15／GOLDEN_BUY…）
  reasonLabel: string; // 中文白話
  holdingAfter: number; // 該袖成交後持股
}

export interface SleeveBacktestStats {
  finalFund: number;
  totalReturn: number; // %
  maxDrawdown: number; // %
  coreTradeCount: number;
  tTradeCount: number;
  overrideSellCount: number; // 已執行強制沽出次數
  buybackCount: number; // 規則買回（定時 15 日）次數
  coreHeldRatio: number; // 核心在場日數比例 %
  coreFinalEquity: number;
  tFinalEquity: number;
  tradingDays: number;
  startDate: string;
  endDate: string;
}

export interface SleeveReadout {
  date: string;
  // 四合一面板（只做顯示，唔揸核心開關）：1=向上、-1=向下、0=中性
  pillars: {
    ma: number; // 柱1 長期均線（M10＋兩日確認）
    singularity: number; // 柱2 奇點狀態
    mq50: number; // 柱3 月季 50 線
    mHa: number; // 柱4 月線 HA
    upCount: number;
    downCount: number;
  };
  directionUp: boolean; // V2 合併方向（奇點 OR 均線）
  maUp: boolean;
  singularityUp: boolean;
  coreInMarket: boolean; // 最新一日收市後核心目標狀態
  coreHoldingShares: number; // 核心實際持股（截至最新一日）
  tMode: 'T' | 'REB'; // 10% 袖現行模式（按最新核心狀態）
  tHoldingShares: number;
  sellLayer: {
    confirmActive: boolean; // 頂確認窗（背馳路或 MACD 路）生效中
    viaDiv: boolean;
    viaMacd: boolean;
    gateAPass: boolean; // 趨勢閘 A（斜率向上＋延伸 ≥10%）過唔過
    status: 'IDLE' | 'CONFIRMED_GATED' | 'CONFIRMED_READY' | 'FLAT';
  };
  maValue: number | null; // 月線 10 個月均線值
  closeVsMaPct: number | null; // 現價對均線距離 %
  close: number;
}

export interface SleeveBacktestResult {
  stats: SleeveBacktestStats;
  logs: SleeveTradeLog[];
  readout: SleeveReadout | null;
}

// ── 內部型別 ────────────────────────────────────────────────────────────────
interface SleeveBar {
  date: string;
  o: number;
  h: number;
  l: number;
  c: number;
  vol?: number;
}
interface Exec {
  idx: number;
  date: string;
  side: 'BUY' | 'SELL';
  price: number;
  shares: number;
  signal: string | null;
  mode: 'CORE' | 'T' | 'REB';
}
interface Pair {
  buyIdx: number;
  buyDate: string;
  buyPrice: number;
  sellIdx: number;
  sellDate: string;
  sellPrice: number;
  shares: number;
  exitSignal: string | null;
  mode: 'T' | 'REB';
  pnl: number;
}
interface SleeveSimResult {
  equity: number[];
  trades: Exec[];
  pairs: Pair[];
  finalEquity: number;
  openAtEnd: boolean;
  openMode: 'T' | 'REB' | null;
  finalShares: number;
}
interface CoreFracResult {
  equity: number[];
  trades: Exec[];
  finalEquity: number;
  heldDays: number;
  finalShares: number;
}

// ── 核心袖（分數目標版，照 sell-gate-test S1）─────────────────────────────────
function simCoreFrac(
  bars: SleeveBar[],
  fracTargets: number[],
  reasons: (string | null)[],
  initial: number
): CoreFracResult {
  const n = bars.length;
  let cash = initial;
  let shares = 0;
  let pendingFrac: number | null = null;
  let pendingReason: string | null = null;
  let lastTarget = 0;
  const equity: number[] = new Array(n);
  const trades: Exec[] = [];
  let heldDays = 0;
  for (let i = 0; i < n; i++) {
    const o = bars[i].o;
    if (pendingFrac !== null) {
      const eqOpen = cash + shares * o;
      const desired = Math.floor((pendingFrac * eqOpen) / o);
      if (desired > shares) {
        let qty = desired - shares;
        if (qty * o * (1 + FEE) > cash) qty = Math.floor(cash / (o * (1 + FEE)));
        if (qty > 0) {
          cash -= qty * o * (1 + FEE);
          shares += qty;
          trades.push({ idx: i, date: bars[i].date, side: 'BUY', price: o, shares: qty, signal: pendingReason, mode: 'CORE' });
        }
      } else if (desired < shares) {
        const qty = shares - desired;
        cash += qty * o * (1 - FEE);
        shares -= qty;
        trades.push({ idx: i, date: bars[i].date, side: 'SELL', price: o, shares: qty, signal: pendingReason, mode: 'CORE' });
      }
      pendingFrac = null;
      pendingReason = null;
    }
    if (shares > 0) heldDays++;
    equity[i] = cash + shares * bars[i].c;
    if (fracTargets[i] !== lastTarget) {
      pendingFrac = fracTargets[i];
      pendingReason = reasons[i];
      lastTarget = fracTargets[i];
    }
  }
  return { equity, trades, finalEquity: equity[n - 1], heldDays, finalShares: shares };
}

// ── 金屋藏嬌（試驗 10，預設關）──
// 形式化（見 jwc-test/calibrate.py、calibrate2.py、calibrate3.py）：
//   錘子日 i：20 日跌幅 <= decline（F 版 -5%、E 版 -10%）；陰線（c<o）；
//     長下影線：下影 >= shadowMult×實體 且 >= shadowPct×收市價；
//     帶量：當日量 >= volMult×前 20 日均量。
//   第 2 日 i+1（形態完成日，買入日）：l >= 錘子日 l（不創新低）；
//     其低位落喺錘子日下影範圍內 [l, min(o,c)]；小實體（|o-c|/c <= 2%）；縮量（量 < 錘子日量）。
//   buy[i+1] = true（當日尾盤收市買）；buyConf[i+2] = true 當且僅當第 3 日收市價 > 錘子日開市價
//     （陽克陰確認，買入日改為第 3 日收市）；allow[i] = 3 日內有過 buy（過濾用）。
// 注意：原文「整根小線躲在下影線內」（h <= min(o,c)）20 年 8 隻得 0-1 次，字面定義根本唔
// 能用——第 2 日高點幾乎一定穿過錘子日收市價。F/E 版改用「低位落喺影線內」呢個可執行讀法，
// 並已放寬平台條件（原文 13 日線附近平台整理喺消融測試入面同樣幾乎零次，唔入正式定義）。
// 全部用截至當日收市嘅數據，冇未來函數（buyConf 用第 3 日自身收市價，買入就係嗰日收市）。
export interface JwcSeries { buy: boolean[]; buyConf: boolean[]; allow: boolean[]; }
function computeJwcSeries(bars: SleeveBar[], mode: 'E' | 'F'): JwcSeries {
  const n = bars.length;
  const buy: boolean[] = new Array(n).fill(false);
  const buyConf: boolean[] = new Array(n).fill(false);
  const allow: boolean[] = new Array(n).fill(false);
  const decline = mode === 'E' ? -0.10 : -0.05;
  const shadowMult = mode === 'E' ? 2 : 1.5;
  const shadowPct = mode === 'E' ? 0.015 : 0.01;
  const volMult = 1.0;
  for (let i = 25; i < n - 1; i++) {
    const b1 = bars[i]; const b0 = bars[i + 1];
    if (b1.c / bars[i - 20].c - 1 > decline) continue;
    if (b1.c >= b1.o) continue;
    const body = Math.abs(b1.o - b1.c);
    const lowSh = Math.min(b1.o, b1.c) - b1.l;
    if (lowSh < shadowMult * Math.max(body, 1e-9) || lowSh / b1.c < shadowPct) continue;
    const vs = bars.slice(Math.max(0, i - 20), i).map(b => b.vol).filter(x => x != null) as number[];
    if (vs.length < 10 || b1.vol == null || b1.vol < volMult * (vs.reduce((a, b) => a + b, 0) / vs.length)) continue;
    if (b0.l < b1.l) continue;
    const top = Math.min(b1.o, b1.c);
    if (!(b1.l <= b0.l && b0.l <= top)) continue;
    if (Math.abs(b0.o - b0.c) / b0.c > 0.02) continue;
    if (b0.vol != null && b1.vol != null && b0.vol >= b1.vol) continue;
    buy[i + 1] = true;
    if (i + 2 < n && bars[i + 2].c > b1.o) buyConf[i + 2] = true;
  }
  for (let i = 0; i < n; i++) {
    for (let j = Math.max(0, i - 3); j <= i; j++) if (buy[j]) { allow[i] = true; break; }
  }
  return { buy, buyConf, allow };
}

// ── 追價閘（試驗 1，預設關）：做T買入嗰日收市價若已比最近一個 QQP 確認底
// 高出 >3%，即係價錢確認嗰陣已經升走咗，唔追。只攔買入，沽出唔郁。
// chaseLow[i] = 最近 20 棒內確認底嘅 QQP 價（底×1.02），冇就 null（唔攔）。
function computeChaseLowSeries(bars: SleeveBar[]): (number | null)[] {
  const n = bars.length;
  const out: (number | null)[] = new Array(n).fill(null);
  try {
    const layer = computeQqpModelLayer(bars.map(k => ({ date: k.date, o: k.o, h: k.h, l: k.l, c: k.c, vol: k.vol })), 'D');
    if (!layer) return out;
    // HA 高/低（同 qqpModelSignals haHighLow 一字不差），搵 b10 確認棒
    const haH: number[] = new Array(n); const haL: number[] = new Array(n);
    let ho = (bars[0].o + bars[0].c) / 2;
    for (let i = 0; i < n; i++) {
      const hc = (bars[i].o + bars[i].h + bars[i].l + bars[i].c) / 4;
      haH[i] = Math.max(bars[i].h, ho, hc); haL[i] = Math.min(bars[i].l, ho, hc); ho = (ho + hc) / 2;
    }
    const confByIdx = new Map<number, number>(); // 確認棒 index -> 底價
    for (const p of layer.confirmedLows) {
      const known = Math.min(p.index + 6, n - 1);
      for (let r = known; r <= Math.min(known + 9, n - 1); r++) {
        if (r > 0 && haH[r] > haH[r - 1]) { confByIdx.set(r, p.price); break; }
      }
    }
    let last: { conf: number; price: number } | null = null;
    for (let i = 0; i < n; i++) {
      const pr = confByIdx.get(i); if (pr != null) last = { conf: i, price: pr };
      if (last && i - last.conf <= 20) out[i] = last.price;
    }
  } catch { /* QQP 計唔到就唔攔 */ }
  return out;
}

// ── 做 T／反彈袖（照 sell-gate-test S1）───────────────────────────────────────
function simTSleeveMA(
  bars: SleeveBar[],
  verdictsByIdx: (PuzzleVerdict | null)[],
  up: boolean[],
  initial: number,
  reboundEnabled: boolean,
  // VWAP 做 T 附加路徑（預設關；開咗都只影響做 T 袖，核心袖同引擎訊號原封不動）
  vwap: VwapPoint[] | null = null,
  vwapEnabled = false,
  chaseLow: (number | null)[] | null = null,
  chaseGate = false,
  minHoldDays = 0,
  // 試驗 3：方向翻轉確認——做T袖 DIR_FLIP_DOWN 要連續 flipConfirm 日方向向下先沽（預設 0 = 關，即原版 1 日就沽）；PARTIAL_PROFIT / FULL_CLEAR 等引擎訊號唔受影響，照即日沽
  flipConfirm = 0,
  // 試驗 4：即日買——做T袖引擎買入訊號當日收市即買，唔等次日開市（預設關 = 原版次日開市）。
  // 注意：收市價買只係近似可執行（收市前最後幾分鐘按當時價評估訊號再買）；真正日中觸發價買
  // （奇點高止損買入）經誠實驗證係唔得嘅——見 w-buy-test：無收市確認過濾嘅止損買入 10 種沽出
  // 規則有 9 種蝕錢，因為 8 成日中穿價收市會跌返落去。呢個開關只改買入價，不改訊號本身。
  sameDayCloseBuy = false,
  // 試驗 5：固定止賺沽出——做T袖 ENGINE 倉（唔包 VWAP 倉），買入後翌日起，日中高穿買入價×(1+takeProfitPct)
  // 就即日按止賺價沽（掛限價單，可執行）；日中低穿買入價×(1-takeProfitStopPct) 就即日按止蝕價沽（止蝕行先，
  // 同日高低都穿先當止蝕，保守計）。takeProfitPct=0 即關。未到止賺就沿用原版出場（DIR_FLIP／PARTIAL_PROFIT
  // 等），冇強制到期日（takeProfitMaxHoldDays=0 即無限，>0 就到期次日開市沽）。takeProfitPartial=true 時
  // 第一次到止賺只沽一半，餘下一半跟原版出場，唔再觸發止賺。
  takeProfitPct = 0,
  takeProfitStopPct = 0.08,
  takeProfitMaxHoldDays = 0,
  takeProfitPartial = false,
  // 試驗 6：追蹤止賺——做T袖 ENGINE 倉，買入後翌日起，峰值 = 買入價同買入後各日最高價之大者（只用
  // 昨日及以前嘅高，今日高唔計，唔知日中先後次序，保守計）。日中低穿峰值×(1-trailingStopPct) 就即日
  // 按觸發價沽；日中低穿買入價×(1-trailingStopLossPct)（預設 -8%）就按止蝕價沽，止蝕行先。
  // trailingStopPct=0 即關。贏嗰陣唔封頂，輸嗰陣有底。未觸發就沿用原版出場。
  trailingStopPct = 0,
  trailingStopLossPct = 0.08,
  // 追蹤啟動門檻（試驗 6 變體）：trailingArmPct>0 時，峰值未升到買入價×(1+trailingArmPct) 之前，
  // 追蹤唔啟動，只係 -8% 硬止蝕；升到門檻先開追蹤。唔設門檻嘅話，2% 回落就等於 -2% 止蝕，
  // 正常波動未升已經震走晒（見 trail-results.json：中位揸 2-3 日）。
  trailingArmPct = 0,
  // 試驗 7：買入端分注／調注碼（只限做T袖 ENGINE 買入，沽出照原版；全部要配合 sameDayCloseBuy
  // 先有意義，第一注喺訊號日收市買）。
  // stageEntry: 'off'（預設）／'retest'（5日內回踩買入價唔穿＋收市企返買入價之上先入第二注；
  //   一直升唔回踩，第二注取消）／'confirm'（5日內收市返到買入價之上就入第二注，唔使回踩）
  //   ／'up'（5日內收市升穿買入價+2% 先入第二注，即係贏家先加碼，輸家留半注）。
  //   第一注 50% 做T袖現金，第二注同第一注等額（以第一注成本計），限期 stageWindowDays 日。
  // tierSize: true 時 Tier1（武裝期間最低 dTfdr 35-48，中線回調）只買 50%，Tier2（≤35 深回調）
  //   同 BULL_DIP 照買 100%——即係將引擎本身嘅分級（puzzleDecisionEngine sizeRatio）落實到做T袖，
  //   而家做T袖係一律全倉，完全忽略咗 sizeRatio。
  // atrSize: true 時買入日 14日 ATR／收市價 ≥ atrThreshold（預設 3%）只買 50%，否則 100%。
  stageEntry: 'off' | 'retest' | 'confirm' | 'up' | 'retestLimit' = 'off',
  stageWindowDays = 5,
  stageFirstFrac = 0.5,
  tierSize = false,
  atrSize = false,
  atrThreshold = 0.03,
  atrSizeMode: 'high' | 'low' = 'high',
  // 試驗 8：收緊 BULL_DIP（只限做T袖 BULL_DIP_BUY 買入，GOLDEN_BUY 唔受影響；預設 null = 關）。
  // bullDipAllow[i] = false 嗰日就算 verdict 係 BULL_DIP_BUY 都唔買。由 runSleeveBacktest 按 overlays
  // 計好傳入（跟 chaseGate 模式）：vol12 量大（當日量 ≥ 前 20 日均量 1.2 倍）／vol10 量唔縮
  // （≥ 1.0 倍）／vol09／vol11（鄰近閾值穩健性檢查）／tfdr35（dTfdr < 35 深超賣）／
  // tfdr40（鄰近閾值）／closeMid（收市仍在 20 日中線之下）。
  bullDipAllow: boolean[] | null = null,
  // 試驗 9：SuperTrend——stUp[i]=false 嗰日唔准買做T袖 ENGINE 買入（趨勢過濾，預設 null = 關）；
  // stFlipDown[i]=true 嗰日做T袖 ENGINE 倉次日開市沽（SuperTrend 由升轉跌，附加沽出，預設 null = 關）。
  // 兩個都由 runSleeveBacktest 計好傳入，截至當日收市，冇未來函數。
  stUp: boolean[] | null = null,
  stFlipDown: boolean[] | null = null,
  // 試驗 10：金屋藏嬌——jwcBuy[i]=true 嗰日做T袖獨立買入（當日尾盤收市買，up 嗰陣 T 袖、
  // 否則 REB 袖，沽出照原版）；jwcAllow[i]=false 嗰日唔准引擎買入（過濾，預設 null = 關）。
  // jwcMode 'off'（預設）／'standaloneF'／'standaloneE'／'standaloneFConf'（只買陽克陰確認嗰日）／'filterF'。
  jwcBuy: boolean[] | null = null,
  jwcAllow: boolean[] | null = null,
  jwcMode: 'off' | 'standaloneF' | 'standaloneE' | 'standaloneFConf' | 'filterF' = 'off',
  // 試驗 11：程序化指標 KDJ——kdjBuy[i]=true 嗰日做T袖獨立買入（ZLDN 上穿 30，standalone60
  // 仲包上穿 60；combo 版要加動能確認：combo／comboNoExit = 上穿 30 且動能紅柱（短期>長期）；
  // comboTrend／comboTrendNoExit = 上穿 30 且三線向上（短期>中期>長期）；當日尾盤收市買，沽出照原版）；
  // kdjAllow[i]=false 嗰日唔准引擎買入（filter：ZLDN<30 或 5 日內上穿 30；momFilter：短期動能線>長期底線；
  // comboFilter：動能紅柱且三線向上先准買）；kdjExit[i]=true 嗰日做T袖 ENGINE 倉次日開市沽
  // （DNQSX 上穿 ZLDN 且 DNQSX>80「調整」，只限 standalone／standalone60／combo／comboTrend；
  // combo 版仲包動能柱轉綠 momDownCross）。
  kdjBuy: boolean[] | null = null,
  kdjAllow: boolean[] | null = null,
  kdjExit: boolean[] | null = null,
  kdjMode: 'off' | 'standalone' | 'standaloneNoExit' | 'standalone60' | 'filter' | 'momFilter' | 'combo' | 'comboNoExit' | 'comboTrend' | 'comboTrendNoExit' | 'comboFilter' = 'off',
  // 試驗 12：Connors RSI(2)——rsi2Buy[i]=true 嗰日做T袖獨立買入（RSI2 < 10，comboFilter 仲要
  // 收市 > 200 日線；當日尾盤收市買，沽出：combo／comboFilter 照原版引擎出場；
  // comboHold30 另加自身 -8% 止蝕＋30 日上限，口徑同獨立 D 版一致）。
  rsi2Buy: boolean[] | null = null,
  rsi2Mode: 'off' | 'combo' | 'comboHold30' | 'comboFilter' | 'comboFilterHold30' | 'comboFilter50' | 'comboFilter100' | 'comboFilter8' | 'comboFilter15' = 'off',
  // 試驗 13：混合提煉——hybRsi2Buy／hybColorBuy 係 runSleeveBacktest 按 hybridMode 計好嘅買入陣列
  // （RSI2 腿／轉色腿），沽出照原版引擎出場，共用做T袖資本、單一持倉。hybridMode 'off' 預設關。
  // h1a RSI2 R3＋ZLDN 轉紅近 3 日內／h1b 同日／h1c 近 5 日／h1d RSI2<8 近 3 日／h1e RSI2<15 近 3 日；
  // h2a 轉紅＋RSI2<10 同日／h2b 轉紅＋RSI2<10 近 3 日／h2c 轉紅＋RSI2<15 同日；
  // h3a S1/S2 用 RSI2 R3、S3/S4 用 ZBDS（SMX 跌穿 10）／h3b 反過來（S1/S2 轉紅、S3/S4 RSI2 R3）／
  // h3c 對照：RSI2 R3 唔限勢，只加 S3/S4 ZBDS 腿；
  // h4a h2a＋R4（轉色腿買入前 5 日升 >7% 唔買）／h4b R4 5%／h4c R4 10%／h4d h3a ZBDS 腿＋R4 7%。
  // R4 唔落 RSI2 腿（已證實一個都攔唔到）。
  hybRsi2Buy: boolean[] | null = null,
  hybColorBuy: boolean[] | null = null,
  hybridMode: string = 'off',
  // 試驗 14：新開源短線指標通用腿——indBuy[i]=true 嗰日做T袖獨立買入（當日尾盤收市買，
  // 沽出：combo 照原版引擎出場；comboHold30 另加自身 -8% 止蝕＋30 日上限，口徑同獨立 B 版一致）。
  // indKind 決定邊個指標（wpr／cci／cciTrend／bb／bbReclaim），indSignal 係買入訊號名（WPR_BUY／CCI_BUY／BB_BUY）。
  indBuy: boolean[] | null = null,
  indMode: 'off' | 'combo' | 'comboHold30' = 'off',
  indSignal = '',
  // 試驗 15（regime-test，2026-12-01 由 vendor 副本合併入倉庫版；倉庫版原本較新，
  // 保留咗 h3c 同 ind 閾值參數，vendor 副本嗰啲刪除／降級一概唔採用）：程式本身勢提煉——
  // regRsi2Buy／regColorBuy 係 runSleeveBacktest 按 regimeMode 計好嘅買入陣列，只用 S1-S4／HA／TFDR
  // 呢啲程式本身已有嘅分類，唔加新方向閘。沽出：引擎出場；rsiSplitH30 下跌腿（REG_RSI2_DN）同
  // zUpH30／zSplitH30 轉色腿（REG_COLOR）另加自身 -8% 止蝕＋30 日上限，邊個先到邊個行先
  // （轉色 H30 腿唔行引擎出場）。
  // rsiUp：RSI2-B 只喺 S1/S2／rsiDn：RSI2-D 只喺 S3／rsiSplit：S1/S2 買 B、S3 買 D／
  // rsiSplitB：S1/S2＋S3 買 B、S4 唔買／rsiSplitS4：同 split 但 S4 都買 D／
  // rsiSplitH30：同 split＋下跌腿自身 -8%／30日／zUp／zDn／zSplit：轉色只喺 S1/S2／只喺 S3／S4 除外全部，
  // 引擎出場／zUpH30／zSplitH30：同上但自身 -8%／30日。
  regRsi2Buy: boolean[] | null = null,
  regColorBuy: boolean[] | null = null,
  regimeMode: string = 'off',
  // 試驗 16（merge-test，2026-12-01）：合併 M1——mergeRsi2Buy／mergeColorBuy 係
  // runSleeveBacktest 按 mergeMode 計好嘅買入陣列（m1：H3c＋SPLIT-B，見下）。沽出照原版引擎出場，
  // 共用做T袖資本、單一持倉；訊號名沿用 HYB_RSI2／HYB_COLOR，同 H3c 口徑一致。
  mergeRsi2Buy: boolean[] | null = null,
  mergeColorBuy: boolean[] | null = null,
  mergeMode: string = 'off',
  // 試驗 17：共振混合版五件套——confBuy[i]=true 嗰日做T袖獨立買入（當日尾盤收市買，
  // 沽出照原版引擎出場，共用做T袖資本、單一持倉；confSignal 係買入訊號名）。
  // confMode 腿：cnVb4／cnStrict13／cnLoose13／spDyn／spMulti／spTrend／spMr／mcsA／mcsB／mcsC／
  // bk70x／bk80／bk70cross／fkA／fkB／fkAB；確認版 m1ConfCn／m1ConfMcs／m1ConfSp 唔係新腿，
  // 係將 M1 嘅 RSI2 腿加多層確認（見 runSleeveBacktest），詳見 computeConfluenceSeries。
  // 試驗 17b（2026-12-01）：mcsA-A 腿用 MCS 原文出場——confSellArr[i]=true（總分≤-4）嗰日收市沽，
  // 或買入後 confSellMaxHold（60）根棒嗰日收市沽；引擎出場對呢條腿唔適用（見下）。
  // 試驗 17c（2026-12-01）：第二條 conf 腿——confBuy2／confSignal2（BK-70cross 腿，引擎出場），
  // 同日兩腿都有訊號，confBuy（MCS 腿）行先。
  confBuy: boolean[] | null = null,
  confSignal = '',
  confMode: string = 'off',
  confSellArr: boolean[] | null = null,
  confSellMaxHold = 0,
  confBuy2: boolean[] | null = null,
  confSignal2 = ''
): SleeveSimResult {
  const n = bars.length;
  let cash = initial;
  let shares = 0;
  let posMode: 'T' | 'REB' | null = null;
  // VWAP 持倉來源：ENGINE（原引擎訊號開倉，出場不變）/ VWAP（VWAP 附加開倉，VWAP 出場）
  let origin: 'ENGINE' | 'VWAP' | null = null;
  let buyIdx = -1;
  let buyPrice = 0;
  let tpPartialDone = false;
  // 追蹤止賺峰值：買入價起步，之後逐日用收市後嘅最高價更新（見試驗 6）
  let trailPeak = 0;
  // VWAP 武裝：跌穿下軌＋量縮嗰日記低，之後 5 根棒內收復 VWAP 中軌先扣扳機
  let vwapArmIdx: number | null = null;
  let pending: { side: 'BUY' | 'SELL'; signal: string; mode: 'T' | 'REB'; origin: 'ENGINE' | 'VWAP' } | null = null;
  let openBuy: Exec | null = null;
  // 試驗 7 狀態：分注第二注待入（第一注成本 stageFirstCost，用嚟計第二注等額股數）
  let stagePending: { buyPrice: number; deadline: number; mode: 'T' | 'REB'; signal: string } | null = null;
  let stageFirstCost = 0;
  // 14 日 ATR／收市價（買入日波動率，atrSize 用）
  const atrPctArr: number[] = new Array(n).fill(0);
  for (let i = 0; i < n; i++) {
    let s = 0; let cnt = 0;
    for (let j = Math.max(1, i - 13); j <= i; j++) {
      s += Math.max(bars[j].h - bars[j].l, Math.abs(bars[j].h - bars[j - 1].c), Math.abs(bars[j].l - bars[j - 1].c)); cnt++;
    }
    atrPctArr[i] = cnt ? (s / cnt) / bars[i].c : 0;
  }
  const equity: number[] = new Array(n);
  const trades: Exec[] = [];
  const pairs: Pair[] = [];
  const BUY_SIGNALS = new Set(['GOLDEN_BUY', 'BULL_DIP_BUY']);
  const SELL_SIGNALS_T = new Set(['PARTIAL_PROFIT', 'FULL_CLEAR', 'WEEKLY_BREAK_TRIM']);
  const SELL_SIGNALS_REB = new Set(['PARTIAL_PROFIT', 'FULL_CLEAR']);
  for (let i = 0; i < n; i++) {
    const o = bars[i].o;
    if (pending !== null) {
      if (pending.side === 'BUY' && shares === 0) {
        const sh = Math.floor(cash / (o * (1 + FEE)));
        if (sh > 0) {
          cash -= sh * o * (1 + FEE);
          shares = sh;
          posMode = pending.mode;
          origin = pending.origin;
          buyIdx = i;
          buyPrice = o;
          tpPartialDone = false;
          trailPeak = o;
          openBuy = { idx: i, date: bars[i].date, side: 'BUY', price: o, shares: sh, signal: pending.signal, mode: pending.mode };
          trades.push(openBuy);
        }
      } else if (pending.side === 'SELL' && shares > 0) {
        cash += shares * o * (1 - FEE);
        const sell: Exec = { idx: i, date: bars[i].date, side: 'SELL', price: o, shares, signal: pending.signal, mode: posMode ?? 'T' };
        trades.push(sell);
        if (openBuy) {
          pairs.push({
            buyIdx: openBuy.idx, buyDate: openBuy.date, buyPrice: openBuy.price,
            sellIdx: i, sellDate: bars[i].date, sellPrice: o, shares,
            exitSignal: pending.signal, mode: openBuy.mode as 'T' | 'REB',
            pnl: shares * (o * (1 - FEE) - openBuy.price * (1 + FEE))
          });
        }
        shares = 0;
        posMode = null;
        origin = null;
        buyIdx = -1;
        openBuy = null;
        stagePending = null;
      }
      pending = null;
    }
    // 試驗 7：分注第二注——第一注已入、未沽、未有待執行沽單嗰陣，先檢查第二注觸發
    if (stagePending !== null && shares > 0 && pending === null && openBuy) {
      const sp: { buyPrice: number; deadline: number; mode: 'T' | 'REB'; signal: string } = stagePending!;
      if (i > sp.deadline) {
        stagePending = null; // 限期過咗，第二注取消（一直升唔回踩／一直跌唔企穩）
      } else {
        const bp = sp.buyPrice;
        let trig = false;
        if (stageEntry === 'retest') trig = bars[i].l <= bp * 1.01 && bars[i].c >= bp;
        else if (stageEntry === 'retestLimit') trig = bars[i].l <= bp && bars[i].c >= bp * 0.99;
        else if (stageEntry === 'confirm') trig = bars[i].c >= bp;
        else if (stageEntry === 'up') trig = bars[i].c >= bp * 1.02;
        if (trig) {
          // retestLimit：限價單掛喺買入價，觸到就用買入價成交（唔係用收市價），平均成本唔會畀收市拉高
          const fillPrice = stageEntry === 'retestLimit' ? bp : bars[i].c;
          const qty = Math.min(
            Math.floor(stageFirstCost / (fillPrice * (1 + FEE))),
            Math.floor(cash / (fillPrice * (1 + FEE)))
          );
          if (qty > 0) {
            const newAvg = (openBuy.price * openBuy.shares + fillPrice * qty) / (openBuy.shares + qty);
            cash -= qty * fillPrice * (1 + FEE);
            shares += qty;
            openBuy.price = newAvg;
            openBuy.shares = shares;
            buyPrice = newAvg; // 止賺／追蹤用平均成本
            trailPeak = Math.max(trailPeak, newAvg);
            trades.push({ idx: i, date: bars[i].date, side: 'BUY', price: fillPrice, shares: qty, signal: sp.signal + '_2ND', mode: posMode ?? 'T' });
          }
          stagePending = null;
        }
      }
    }
    equity[i] = cash + shares * bars[i].c;
    const v = verdictsByIdx[i];
    const wp = vwapEnabled && vwap ? vwap[i] : null;
    const close = bars[i].c;
    if (shares > 0 && posMode) {
      // 試驗 5：固定止賺／止蝕（日中高低觸發，即日按觸發價成交）
      let tpHandled = false;
      if (takeProfitPct > 0 && origin === 'ENGINE' && buyIdx >= 0 && i > buyIdx && !(takeProfitPartial && tpPartialDone)) {
        const tpPrice = buyPrice * (1 + takeProfitPct);
        const slPrice = buyPrice * (1 - takeProfitStopPct);
        const sellNow = (price: number, signal: string) => {
          const qty = shares;
          cash += qty * price * (1 - FEE);
          trades.push({ idx: i, date: bars[i].date, side: 'SELL', price, shares: qty, signal, mode: posMode ?? 'T' });
          if (openBuy) {
            pairs.push({
              buyIdx: openBuy.idx, buyDate: openBuy.date, buyPrice: openBuy.price,
              sellIdx: i, sellDate: bars[i].date, sellPrice: price, shares: qty,
              exitSignal: signal, mode: openBuy.mode as 'T' | 'REB',
              pnl: qty * (price * (1 - FEE) - openBuy.price * (1 + FEE))
            });
          }
          shares = 0; posMode = null; origin = null; buyIdx = -1; openBuy = null; tpPartialDone = false; stagePending = null;
          equity[i] = cash;
        };
        if (bars[i].l <= slPrice) { sellNow(slPrice, 'TP_SL'); tpHandled = true; }
        else if (bars[i].h >= tpPrice) {
          if (takeProfitPartial) {
            const qty = Math.floor(shares / 2);
            if (qty > 0 && qty < shares) {
              cash += qty * tpPrice * (1 - FEE);
              trades.push({ idx: i, date: bars[i].date, side: 'SELL', price: tpPrice, shares: qty, signal: 'TP_PARTIAL', mode: posMode ?? 'T' });
              if (openBuy) {
                pairs.push({
                  buyIdx: openBuy.idx, buyDate: openBuy.date, buyPrice: openBuy.price,
                  sellIdx: i, sellDate: bars[i].date, sellPrice: tpPrice, shares: qty,
                  exitSignal: 'TP_PARTIAL', mode: openBuy.mode as 'T' | 'REB',
                  pnl: qty * (tpPrice * (1 - FEE) - openBuy.price * (1 + FEE))
                });
                openBuy.shares = shares - qty;
              }
              shares -= qty; tpPartialDone = true;
              equity[i] = cash + shares * bars[i].c;
            }
            tpHandled = true;
          } else { sellNow(tpPrice, `TP_${Math.round(takeProfitPct * 100)}`); tpHandled = true; }
        } else if (takeProfitMaxHoldDays > 0 && i - buyIdx >= takeProfitMaxHoldDays) {
          pending = { side: 'SELL', signal: 'TP_MAXHOLD', mode: posMode, origin: 'ENGINE' };
          tpHandled = true;
        }
      }
      // 試驗 6：追蹤止賺（同固定止賺互斥使用；兩者同時開，固定止賺行先）
      if (!tpHandled && trailingStopPct > 0 && origin === 'ENGINE' && buyIdx >= 0 && i > buyIdx) {
        const armed = trailingArmPct <= 0 || trailPeak >= buyPrice * (1 + trailingArmPct);
        const trailPrice = trailPeak * (1 - trailingStopPct);
        const slPrice = buyPrice * (1 - trailingStopLossPct);
        if (bars[i].l <= slPrice || (armed && bars[i].l <= trailPrice)) {
          const price = bars[i].l <= slPrice ? slPrice : trailPrice;
          const signal = bars[i].l <= slPrice ? 'TRAIL_SL' : `TRAIL_${Math.round(trailingStopPct * 100)}`;
          const qty = shares;
          cash += qty * price * (1 - FEE);
          trades.push({ idx: i, date: bars[i].date, side: 'SELL', price, shares: qty, signal, mode: posMode ?? 'T' });
          if (openBuy) {
            pairs.push({
              buyIdx: openBuy.idx, buyDate: openBuy.date, buyPrice: openBuy.price,
              sellIdx: i, sellDate: bars[i].date, sellPrice: price, shares: qty,
              exitSignal: signal, mode: openBuy.mode as 'T' | 'REB',
              pnl: qty * (price * (1 - FEE) - openBuy.price * (1 + FEE))
            });
          }
          shares = 0; posMode = null; origin = null; buyIdx = -1; openBuy = null; tpPartialDone = false; trailPeak = 0; stagePending = null;
          equity[i] = cash;
          tpHandled = true;
        }
        // 未沽：用今日最高價更新峰值，供聽日用
        if (shares > 0) trailPeak = Math.max(trailPeak, bars[i].h);
      }
      // 試驗 12：RSI2 自身沽出——只限 RSI2 腿（comboHold30）：日中低穿買入價 -8% 即日按止蝕價沽；
      // 買入後 30 根棒嗰日收市沽。口徑同獨立 D 版（standalone-rsi2.py）一致；引擎翻轉沽出仍然適用，
      // 邊個先到邊個行先。combo／comboFilter（引擎出場）唔開呢段。
      if (!tpHandled && (rsi2Mode === 'comboHold30' || rsi2Mode === 'comboFilterHold30') && openBuy != null && openBuy.signal === 'RSI2_BUY' && buyIdx >= 0 && i > buyIdx) {
        const slPrice = buyPrice * 0.92;
        const sellRsi2Now = (price: number, signal: string) => {
          const qty = shares;
          cash += qty * price * (1 - FEE);
          trades.push({ idx: i, date: bars[i].date, side: 'SELL', price, shares: qty, signal, mode: posMode ?? 'T' });
          if (openBuy) {
            pairs.push({
              buyIdx: openBuy.idx, buyDate: openBuy.date, buyPrice: openBuy.price,
              sellIdx: i, sellDate: bars[i].date, sellPrice: price, shares: qty,
              exitSignal: signal, mode: openBuy.mode as 'T' | 'REB',
              pnl: qty * (price * (1 - FEE) - openBuy.price * (1 + FEE))
            });
          }
          shares = 0; posMode = null; origin = null; buyIdx = -1; openBuy = null; tpPartialDone = false; stagePending = null;
          equity[i] = cash;
        };
        if (bars[i].l <= slPrice) { sellRsi2Now(slPrice, 'RSI2_SL'); tpHandled = true; }
        else if (i - buyIdx >= 30) { sellRsi2Now(close, 'RSI2_HOLD30'); tpHandled = true; }
      }
      // 試驗 14：新指標自身沽出——只限指標腿（comboHold30）：日中低穿買入價 -8% 即日按止蝕價沽；
      // 買入後 30 根棒嗰日收市沽。口徑同獨立 B 版一致；引擎翻轉沽出仍然適用，邊個先到邊個行先。
      if (!tpHandled && indMode === 'comboHold30' && openBuy != null && openBuy.signal === indSignal && buyIdx >= 0 && i > buyIdx) {
        const slPrice = buyPrice * 0.92;
        const sellIndNow = (price: number, signal: string) => {
          const qty = shares;
          cash += qty * price * (1 - FEE);
          trades.push({ idx: i, date: bars[i].date, side: 'SELL', price, shares: qty, signal, mode: posMode ?? 'T' });
          if (openBuy) {
            pairs.push({
              buyIdx: openBuy.idx, buyDate: openBuy.date, buyPrice: openBuy.price,
              sellIdx: i, sellDate: bars[i].date, sellPrice: price, shares: qty,
              exitSignal: signal, mode: openBuy.mode as 'T' | 'REB',
              pnl: qty * (price * (1 - FEE) - openBuy.price * (1 + FEE))
            });
          }
          shares = 0; posMode = null; origin = null; buyIdx = -1; openBuy = null; tpPartialDone = false; stagePending = null;
          equity[i] = cash;
        };
        if (bars[i].l <= slPrice) { sellIndNow(slPrice, indSignal + '_SL'); tpHandled = true; }
        else if (i - buyIdx >= 30) { sellIndNow(close, indSignal + '_HOLD30'); tpHandled = true; }
      }
      // 試驗 15：勢提煉自身沽出——只限 rsiSplitH30 下跌腿（REG_RSI2_DN）同 zUpH30／zSplitH30
      // 轉色腿（REG_COLOR）：日中低穿買入價 -8% 即日按止蝕價沽；買入後 30 根棒嗰日收市沽。
      if (!tpHandled && openBuy != null && buyIdx >= 0 && i > buyIdx &&
        ((regimeMode === 'rsiSplitH30' && openBuy.signal === 'REG_RSI2_DN') ||
          ((regimeMode === 'zUpH30' || regimeMode === 'zSplitH30' || regimeMode === 'zAllH30' || regimeMode === 'zNoDnqsxH30' || regimeMode === 'zMomH30') && openBuy.signal === 'REG_COLOR'))) {
        const slPrice = buyPrice * 0.92;
        const sellRegNow = (price: number, signal: string) => {
          const qty = shares;
          cash += qty * price * (1 - FEE);
          trades.push({ idx: i, date: bars[i].date, side: 'SELL', price, shares: qty, signal, mode: posMode ?? 'T' });
          if (openBuy) {
            pairs.push({
              buyIdx: openBuy.idx, buyDate: openBuy.date, buyPrice: openBuy.price,
              sellIdx: i, sellDate: bars[i].date, sellPrice: price, shares: qty,
              exitSignal: signal, mode: openBuy.mode as 'T' | 'REB',
              pnl: qty * (price * (1 - FEE) - openBuy.price * (1 + FEE))
            });
          }
          shares = 0; posMode = null; origin = null; buyIdx = -1; openBuy = null; tpPartialDone = false; stagePending = null;
          equity[i] = cash;
        };
        if (bars[i].l <= slPrice) { sellRegNow(slPrice, 'REG_SL'); tpHandled = true; }
        else if (i - buyIdx >= 30) { sellRegNow(close, 'REG_HOLD30'); tpHandled = true; }
      }
      // 試驗 17b／17c：MCS 原文出場——只限 confSignal 嗰條腿（MCS-a-A，買入後 confSellMaxHold 根棒上限，
      // 45／60／75）：總分≤-4 嗰日收市沽，或買入後上限根棒嗰日收市沽（口徑同獨立 MCS-a-A 一字不差，
      // 冇 -8% 止蝕）。引擎出場（DIR_FLIP／PARTIAL_PROFIT／FULL_CLEAR／KDJ 調整／ST 沽出）對呢條腿
      // 唔適用；原文賣同上限之間，邊個先到邊個行先。BK 腿（confSignal2）唔經呢度，行引擎出場。
      if (!tpHandled && confSellMaxHold > 0 && openBuy != null && openBuy.signal === confSignal && buyIdx >= 0 && i > buyIdx) {
        const sellMcsNow = (price: number, signal: string) => {
          const qty = shares;
          cash += qty * price * (1 - FEE);
          trades.push({ idx: i, date: bars[i].date, side: 'SELL', price, shares: qty, signal, mode: posMode ?? 'T' });
          if (openBuy) {
            pairs.push({
              buyIdx: openBuy.idx, buyDate: openBuy.date, buyPrice: openBuy.price,
              sellIdx: i, sellDate: bars[i].date, sellPrice: price, shares: qty,
              exitSignal: signal, mode: openBuy.mode as 'T' | 'REB',
              pnl: qty * (price * (1 - FEE) - openBuy.price * (1 + FEE))
            });
          }
          shares = 0; posMode = null; origin = null; buyIdx = -1; openBuy = null; tpPartialDone = false; stagePending = null;
          equity[i] = cash;
        };
        if (confSellArr != null && confSellArr[i]) { sellMcsNow(close, 'MCS_ORIG_SELL'); tpHandled = true; }
        else if (confSellMaxHold > 0 && i - buyIdx >= confSellMaxHold) { sellMcsNow(close, 'MCS_MAX' + confSellMaxHold); tpHandled = true; }
      }
      if (!tpHandled && !((regimeMode === 'zUpH30' || regimeMode === 'zSplitH30' || regimeMode === 'zAllH30' || regimeMode === 'zNoDnqsxH30' || regimeMode === 'zMomH30') && openBuy?.signal === 'REG_COLOR')
        && !(confSellMaxHold > 0 && openBuy?.signal === confSignal)) {
      // 試驗 11：KDJ「調整」——DNQSX 上穿 ZLDN 且 DNQSX>80，做T袖 ENGINE 倉次日開市沽（附加沽出，行先於原版出場）
      if (kdjExit != null && kdjExit[i] && origin === 'ENGINE') {
        pending = { side: 'SELL', signal: 'KDJ_ADJ', mode: posMode ?? 'T', origin: 'ENGINE' };
      } else if (stFlipDown != null && stFlipDown[i] && origin === 'ENGINE') {
        pending = { side: 'SELL', signal: 'ST_EXIT', mode: posMode ?? 'T', origin: 'ENGINE' };
      } else if (origin === 'VWAP' && wp && wp.upper != null && close >= wp.upper && wp.volRatio < VWAP_VOL_STAGNANT) {
        pending = { side: 'SELL', signal: 'VWAP_TOP', mode: 'T', origin: 'VWAP' };
      } else if (origin === 'VWAP' && buyIdx >= 0 && i - buyIdx >= 5 && close <= buyPrice * 1.005) {
        pending = { side: 'SELL', signal: 'VWAP_TIMESTOP', mode: 'T', origin: 'VWAP' };
      } else if (posMode === 'REB') {
        // 試驗 2：最短持有期——買入後 minHoldDays 棒內，方向翻轉唔沽（雜訊），除非跌穿買入價 -8% 硬止損；奇點高拋/全清仍照沽
        const flipBlocked = minHoldDays > 0 && buyIdx >= 0 && i - buyIdx < minHoldDays && close > buyPrice * 0.92;
        if (!flipBlocked && up[i]) pending = { side: 'SELL', signal: 'DIR_FLIP_UP', mode: 'REB', origin: 'ENGINE' };
        else if (v && SELL_SIGNALS_REB.has(v.signal)) pending = { side: 'SELL', signal: v.signal, mode: 'REB', origin: 'ENGINE' };
      } else {
        const flipBlocked = minHoldDays > 0 && buyIdx >= 0 && i - buyIdx < minHoldDays && close > buyPrice * 0.92;
        // 試驗 3：計連續向下日數，唔夠 flipConfirm 日就當係一日假翻轉，唔沽
        let downStreak = 0;
        if (flipConfirm >= 2) { for (let j = i; j >= 0 && !up[j]; j--) downStreak++; }
        const flipConfirmed = flipConfirm < 2 || downStreak >= flipConfirm;
        if (!flipBlocked && !up[i] && flipConfirmed) pending = { side: 'SELL', signal: 'DIR_FLIP_DOWN', mode: 'T', origin: 'ENGINE' };
        else if (v && SELL_SIGNALS_T.has(v.signal)) pending = { side: 'SELL', signal: v.signal, mode: 'T', origin: 'ENGINE' };
      }
      }
    } else if (shares === 0) {
      // 試驗 4＋7：即日買——訊號日收市即買（sameDayCloseBuy），唔等次日開市；否則照原版 pending 次日開市
      const fillBuyNow = (signal: string, mode: 'T' | 'REB'): boolean => {
        if (!sameDayCloseBuy) return false;
        // 試驗 7 注碼：Tier1 50%；ATR≥門檻 50%（可疊加，取最小）；分注時第一注 50%，
        // 但如果同時開咗 tierSize／atrSize，分注只適用於已經畀注碼規則減半嗰啲（Tier1／高波動），
        // Tier2／低波動照全注，唔使加碼。
        let frac = 1;
        if (tierSize && v?.buyTier === 1) frac = Math.min(frac, 0.5);
        if (atrSize && atrSizeMode === 'high' && atrPctArr[i] >= atrThreshold) frac = Math.min(frac, 0.5);
        if (atrSize && atrSizeMode === 'low' && atrPctArr[i] < atrThreshold) frac = Math.min(frac, 0.5);
        const stageActive = stageEntry !== 'off' && (frac < 1 || (!tierSize && !atrSize));
        if (stageActive) frac = stageFirstFrac;
        const sh = Math.floor((cash * frac) / (close * (1 + FEE)));
        if (sh <= 0) return true; // 錢唔夠買一股，視為已處理，唔再 pending
        cash -= sh * close * (1 + FEE);
        shares = sh;
        posMode = mode;
        origin = 'ENGINE';
        buyIdx = i;
        buyPrice = close;
        tpPartialDone = false;
        trailPeak = close;
        openBuy = { idx: i, date: bars[i].date, side: 'BUY', price: close, shares: sh, signal, mode };
        trades.push(openBuy);
        if (stageActive) {
          stagePending = { buyPrice: close, deadline: i + stageWindowDays, mode, signal };
          stageFirstCost = sh * close * (1 + FEE);
        }
        return true;
      };
      // 追價閘：收市價已比確認底高 >3% 就唔買，唔追高
      const chased = chaseGate && chaseLow != null && chaseLow[i] != null && close > (chaseLow[i] as number) * 1.03;
      // 試驗 8：收緊 BULL_DIP——閘擋住嗰日就算 verdict 係 BULL_DIP_BUY 都唔買，留現金等下一個訊號
      const bullDipBlocked = bullDipAllow != null && v?.signal === 'BULL_DIP_BUY' && !bullDipAllow[i];
      // 試驗 9：SuperTrend 趨勢過濾——SuperTrend 跌勢嗰日唔准買做T袖 ENGINE 買入
      const stBlocked = stUp != null && !stUp[i];
      // 試驗 10：金屋藏嬌過濾——3 日內冇金屋藏嬌嗰日唔准引擎買入
      const jwcBlocked = jwcAllow != null && !jwcAllow[i];
      // 試驗 11：KDJ 過濾——filter／momFilter 唔准嗰日唔准引擎買入
      const kdjBlocked = kdjAllow != null && !kdjAllow[i];
      if (up[i]) {
        if (!chased && !bullDipBlocked && !stBlocked && !jwcBlocked && !kdjBlocked && v && BUY_SIGNALS.has(v.signal) && v.marketState !== 'S4') {
          if (!fillBuyNow(v.signal, 'T')) pending = { side: 'BUY', signal: v.signal, mode: 'T', origin: 'ENGINE' };
        }
      } else if (reboundEnabled) {
        if (!chased && !stBlocked && !jwcBlocked && !kdjBlocked && v && v.signal === 'GOLDEN_BUY') {
          if (!fillBuyNow(v.signal, 'REB')) pending = { side: 'BUY', signal: v.signal, mode: 'REB', origin: 'ENGINE' };
        }
      }
      // 試驗 10：金屋藏嬌獨立買入——引擎嗰日冇開倉先考慮；當日尾盤收市買（sameDayCloseBuy
      // 係開嗰陣先即日買，否則 pending 次日開市——A/B 全部用 sd 基礎，即係收市買）。
      if (pending === null && shares === 0 && jwcBuy != null && jwcBuy[i] && jwcMode !== 'off' && jwcMode !== 'filterF') {
        const sig = jwcMode === 'standaloneFConf' ? 'JWC_CONF' : 'JWC_BUY';
        const mode = up[i] ? 'T' : 'REB';
        if (!fillBuyNow(sig, mode)) pending = { side: 'BUY', signal: sig, mode, origin: 'ENGINE' };
      }
      // 試驗 11：KDJ 獨立買入——引擎嗰日冇開倉先考慮；ZLDN 上穿 30（standalone60 仲包上穿 60）
      // 當日尾盤收市買（A/B 全部用 sd 基礎，即係收市買）。
      if (pending === null && shares === 0 && kdjBuy != null && kdjBuy[i] && (kdjMode === 'standalone' || kdjMode === 'standaloneNoExit' || kdjMode === 'standalone60' || kdjMode === 'combo' || kdjMode === 'comboNoExit' || kdjMode === 'comboTrend' || kdjMode === 'comboTrendNoExit')) {
        const mode = up[i] ? 'T' : 'REB';
        if (!fillBuyNow('KDJ_BUY', mode)) pending = { side: 'BUY', signal: 'KDJ_BUY', mode, origin: 'ENGINE' };
      }
      // 試驗 12：RSI2 獨立買入——引擎嗰日冇開倉先考慮；RSI2 < 10（comboFilter 仲要收市 > 200 日線）
      // 當日尾盤收市買（A/B 全部用 sd 基礎，即係收市買）。沽出：combo／comboFilter 照原版引擎出場；
      // comboHold30 另加自身 -8% 止蝕＋30 日上限。
      if (pending === null && shares === 0 && rsi2Buy != null && rsi2Buy[i] && rsi2Mode !== 'off') {
        const mode = up[i] ? 'T' : 'REB';
        if (!fillBuyNow('RSI2_BUY', mode)) pending = { side: 'BUY', signal: 'RSI2_BUY', mode, origin: 'ENGINE' };
      }
      // 試驗 13：混合提煉——引擎嗰日冇開倉先考慮；RSI2 腿（HYB_RSI2）同轉色腿（HYB_COLOR）分開計，
      // 各自獨立買入陣列，沽出照原版引擎出場。RSI2 腿行先（同日兩腿都有訊號，RSI2 腿優先）。
      if (pending === null && shares === 0 && hybRsi2Buy != null && hybRsi2Buy[i] && hybridMode !== 'off') {
        const mode = up[i] ? 'T' : 'REB';
        if (!fillBuyNow('HYB_RSI2', mode)) pending = { side: 'BUY', signal: 'HYB_RSI2', mode, origin: 'ENGINE' };
      }
      if (pending === null && shares === 0 && hybColorBuy != null && hybColorBuy[i] && hybridMode !== 'off') {
        const mode = up[i] ? 'T' : 'REB';
        if (!fillBuyNow('HYB_COLOR', mode)) pending = { side: 'BUY', signal: 'HYB_COLOR', mode, origin: 'ENGINE' };
      }
      // 試驗 14：新開源短線指標獨立買入——引擎嗰日冇開倉先考慮；WPR 上穿 -80／CCI 升返穿 -100／
      // 收市跌穿布林下軌（bbReclaim：跌穿後收返入帶），當日尾盤收市買。沽出：combo 照原版引擎出場；
      // comboHold30 另加自身 -8% 止蝕＋30 日上限。
      if (pending === null && shares === 0 && indBuy != null && indBuy[i] && indMode !== 'off') {
        const mode = up[i] ? 'T' : 'REB';
        if (!fillBuyNow(indSignal, mode)) pending = { side: 'BUY', signal: indSignal, mode, origin: 'ENGINE' };
      }
      // 試驗 15：勢提煉獨立買入——引擎嗰日冇開倉先考慮；RSI2 腿（REG_RSI2／下跌腿 REG_RSI2_DN）
      // 同轉色腿（REG_COLOR）分開計，當日尾盤收市買。沽出見試驗 15 自身沽出段＋原版引擎出場。
      if (pending === null && shares === 0 && regRsi2Buy != null && regRsi2Buy[i] && regimeMode !== 'off' && regimeMode.startsWith('rsi')) {
        const mode = up[i] ? 'T' : 'REB';
        const st = verdictsByIdx[i]?.marketState;
        const sig = (regimeMode === 'rsiSplitH30' && (st === 'S3' || st === 'S4')) ? 'REG_RSI2_DN' : 'REG_RSI2';
        if (!fillBuyNow(sig, mode)) pending = { side: 'BUY', signal: sig, mode, origin: 'ENGINE' };
      }
      if (pending === null && shares === 0 && regColorBuy != null && regColorBuy[i] && regimeMode !== 'off' && regimeMode.startsWith('z')) {
        const mode = up[i] ? 'T' : 'REB';
        if (!fillBuyNow('REG_COLOR', mode)) pending = { side: 'BUY', signal: 'REG_COLOR', mode, origin: 'ENGINE' };
      }
      // 試驗 16：合併 M1 獨立買入——引擎嗰日冇開倉先考慮；RSI2 腿（HYB_RSI2，只喺非 S4）
      // 同 ZBDS 腿（HYB_COLOR，S3/S4）分開計，當日尾盤收市買，沽出照原版引擎出場。RSI2 腿行先。
      if (pending === null && shares === 0 && mergeRsi2Buy != null && mergeRsi2Buy[i] && mergeMode !== 'off') {
        const mode = up[i] ? 'T' : 'REB';
        if (!fillBuyNow('HYB_RSI2', mode)) pending = { side: 'BUY', signal: 'HYB_RSI2', mode, origin: 'ENGINE' };
      }
      if (pending === null && shares === 0 && mergeColorBuy != null && mergeColorBuy[i] && mergeMode !== 'off') {
        const mode = up[i] ? 'T' : 'REB';
        if (!fillBuyNow('HYB_COLOR', mode)) pending = { side: 'BUY', signal: 'HYB_COLOR', mode, origin: 'ENGINE' };
      }
      // 試驗 17：共振混合版獨立買入——引擎嗰日冇開倉先考慮；買入陣列由 runSleeveBacktest 按
      // confMode 計好，當日尾盤收市買，沽出照原版引擎出場。確認版（m1Conf*）唔經呢度，
      // 佢哋係將 M1 RSI2 腿加確認，唔係新腿。
      if (pending === null && shares === 0 && confBuy != null && confBuy[i] && confMode !== 'off' && !confMode.startsWith('m1Conf')) {
        const mode = up[i] ? 'T' : 'REB';
        if (!fillBuyNow(confSignal, mode)) pending = { side: 'BUY', signal: confSignal, mode, origin: 'ENGINE' };
      }
      // 試驗 17c：第二條 conf 腿（BK-70cross）——MCS 腿行先，同日 MCS 有訊號就唔到 BK；BK 腿沽出照原版引擎。
      if (pending === null && shares === 0 && confBuy2 != null && confBuy2[i] && confSignal2 !== '') {
        const mode = up[i] ? 'T' : 'REB';
        if (!fillBuyNow(confSignal2, mode)) pending = { side: 'BUY', signal: confSignal2, mode, origin: 'ENGINE' };
      }
      // VWAP 附加買入（引擎嗰日冇開倉先考慮）：跌到下軌＋量縮就武裝，
      // 之後 5 根棒內收市收復 VWAP 中軌先扣扳機；S4 大跌浪唔買。
      if (pending === null && shares === 0 && vwapEnabled && wp && wp.vwap != null && wp.lower != null
        && (wp.sigma ?? 0) > 0 && i >= VWAP_SIGMA_WINDOW) {
        if (vwapArmIdx === null && close <= wp.lower && wp.volRatio < VWAP_VOL_SHRINK
          && v?.marketState !== 'S4') {
          vwapArmIdx = i;
        } else if (vwapArmIdx !== null) {
          if (i - vwapArmIdx > 5) {
            vwapArmIdx = null;
          } else if (close > wp.vwap && v?.marketState !== 'S4') {
            pending = { side: 'BUY', signal: 'VWAP_BUY', mode: 'T', origin: 'VWAP' };
            vwapArmIdx = null;
          }
        }
      }
    }
  }
  return { equity, trades, pairs, finalEquity: equity[n - 1], openAtEnd: shares > 0, openMode: posMode, finalShares: shares };
}

// ── 月線 10 個月均線＋兩日確認 ──────────────────────────────────────────────
function monthlyMAValues(bars: SleeveBar[], months: number): (number | null)[] {
  const n = bars.length;
  const monthKeys: string[] = [];
  const monthClose = new Map<string, number>();
  for (const k of bars) {
    const mk = k.date.slice(0, 7);
    if (!monthClose.has(mk)) monthKeys.push(mk);
    monthClose.set(mk, k.c);
  }
  const monthIdx = new Map(monthKeys.map((mk, i) => [mk, i]));
  const closesArr = monthKeys.map(mk => monthClose.get(mk)!);
  const out: (number | null)[] = new Array(n).fill(null);
  for (let i = 0; i < n; i++) {
    const p = monthIdx.get(bars[i].date.slice(0, 7))!;
    if (p >= months) {
      let s = 0;
      for (let j = p - months; j <= p - 1; j++) s += closesArr[j];
      out[i] = s / months;
    }
  }
  return out;
}
function confirm2Up(raw: boolean[]): boolean[] {
  const out: boolean[] = new Array(raw.length).fill(false);
  let state = false;
  let streak = 0;
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === state) {
      streak = 0;
    } else {
      streak++;
      if (streak >= 2) {
        state = raw[i];
        streak = 0;
      }
    }
    out[i] = state;
  }
  return out;
}

// ── 奇點狀態 ────────────────────────────────────────────────────────────────
function singularityState(verdictsByIdx: (PuzzleVerdict | null)[]): { up: boolean[]; reason: (string | null)[] } {
  const n = verdictsByIdx.length;
  const up: boolean[] = new Array(n).fill(false);
  const reason: (string | null)[] = new Array(n).fill(null);
  let state = false;
  for (let i = 0; i < n; i++) {
    const v = verdictsByIdx[i];
    if (v) {
      if (v.signal === 'GOLDEN_BUY' && !state) {
        state = true;
        reason[i] = 'GOLDEN_BUY';
      } else if ((v.signal === 'PARTIAL_PROFIT' || v.signal === 'FULL_CLEAR') && state) {
        state = false;
        reason[i] = v.signal;
      }
    }
    up[i] = state;
  }
  return { up, reason };
}

// ── 四柱（背馳票數＋顯示面板共用）─────────────────────────────────────────────
type PillarVal = 1 | 0 | -1;
interface PillarDay {
  p: [PillarVal, PillarVal, PillarVal, PillarVal];
  upCount: number;
  downCount: number;
}
function computePillars(
  overlaysByIdx: (OverlayPoint | null)[],
  maUp2: boolean[],
  singUp: boolean[]
): PillarDay[] {
  const n = overlaysByIdx.length;
  const out: PillarDay[] = new Array(n);
  for (let i = 0; i < n; i++) {
    const p1: PillarVal = maUp2[i] ? 1 : -1;
    const p2: PillarVal = singUp[i] ? 1 : -1;
    const ov = overlaysByIdx[i];
    let p3: PillarVal = 0;
    if (ov) {
      const c = ov.close as number;
      const m = ov.mMid50 as number | null;
      const q = ov.qMid50 as number | null;
      const rel = (line: number): PillarVal => (c > line ? 1 : c < line ? -1 : 0);
      if (m != null && q != null) {
        const rm = rel(m);
        const rq = rel(q);
        p3 = rm === 1 && rq === 1 ? 1 : rm === -1 && rq === -1 ? -1 : 0;
      } else if (m != null) p3 = rel(m);
      else if (q != null) p3 = rel(q);
    }
    let p4: PillarVal = 0;
    if (ov && ov.mHaBull === true) p4 = 1;
    else if (ov && ov.mHaBull === false) p4 = -1;
    const p: [PillarVal, PillarVal, PillarVal, PillarVal] = [p1, p2, p3, p4];
    out[i] = {
      p,
      upCount: p.filter(x => x === 1).length,
      downCount: p.filter(x => x === -1).length
    };
  }
  return out;
}

// ── RSI(14) Wilder 平滑 ─────────────────────────────────────────────────────
function rsiWilder(closes: number[], period = 14): (number | null)[] {
  const n = closes.length;
  const out: (number | null)[] = new Array(n).fill(null);
  if (n <= period) return out;
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= period; i++) {
    const d = closes[i] - closes[i - 1];
    if (d > 0) gain += d;
    else loss -= d;
  }
  let avgGain = gain / period;
  let avgLoss = loss / period;
  out[period] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  for (let i = period + 1; i < n; i++) {
    const d = closes[i] - closes[i - 1];
    avgGain = (avgGain * (period - 1) + Math.max(d, 0)) / period;
    avgLoss = (avgLoss * (period - 1) + Math.max(-d, 0)) / period;
    out[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  }
  return out;
}

// ── 背馳偵測 ────────────────────────────────────────────────────────────────
interface DivEvent {
  idx: number;
  date: string;
  kind: 'TOP' | 'BOT';
  viaRsi: boolean;
  viaPillars: boolean;
  fullConfirm: boolean;
  refIdx: number;
  rsiNow: number | null;
  rsiRef: number | null;
  ucNow: number;
  ucRef: number;
}
function detectDivergence(
  bars: SleeveBar[],
  rsi: (number | null)[],
  pillars: PillarDay[]
): DivEvent[] {
  const n = bars.length;
  const closes = bars.map(k => k.c);
  const events: DivEvent[] = [];
  let refHigh: number | null = null;
  let refLow: number | null = null;
  for (let i = 60; i < n; i++) {
    let maxPrev = -Infinity;
    let minPrev = Infinity;
    for (let j = i - 60; j < i; j++) {
      if (closes[j] > maxPrev) maxPrev = closes[j];
      if (closes[j] < minPrev) minPrev = closes[j];
    }
    const isNewHigh = closes[i] > maxPrev;
    const isNewLow = closes[i] < minPrev;
    if (isNewHigh) {
      if (refHigh == null) {
        refHigh = i;
      } else if (i - refHigh >= 10) {
        const viaRsi = rsi[i] != null && rsi[refHigh] != null && rsi[i]! < rsi[refHigh]!;
        const viaPillars = pillars[i].upCount < pillars[refHigh].upCount;
        if (viaRsi || viaPillars) {
          let rsiExtreme = false;
          for (let j = refHigh; j <= i; j++) if (rsi[j] != null && rsi[j]! >= 70) rsiExtreme = true;
          events.push({
            idx: i, date: bars[i].date, kind: 'TOP', viaRsi, viaPillars,
            fullConfirm: rsiExtreme, refIdx: refHigh,
            rsiNow: rsi[i], rsiRef: rsi[refHigh],
            ucNow: pillars[i].upCount, ucRef: pillars[refHigh].upCount
          });
        }
        refHigh = i;
      } else if (closes[i] > closes[refHigh]) {
        refHigh = i;
      }
    }
    if (isNewLow) {
      if (refLow == null) {
        refLow = i;
      } else if (i - refLow >= 10) {
        const viaRsi = rsi[i] != null && rsi[refLow] != null && rsi[i]! > rsi[refLow]!;
        const viaPillars = pillars[i].upCount > pillars[refLow].upCount;
        if (viaRsi || viaPillars) {
          let rsiExtreme = false;
          for (let j = refLow; j <= i; j++) if (rsi[j] != null && rsi[j]! <= 30) rsiExtreme = true;
          events.push({
            idx: i, date: bars[i].date, kind: 'BOT', viaRsi, viaPillars,
            fullConfirm: rsiExtreme, refIdx: refLow,
            rsiNow: rsi[i], rsiRef: rsi[refLow],
            ucNow: pillars[i].upCount, ucRef: pillars[refLow].upCount
          });
        }
        refLow = i;
      } else if (closes[i] < closes[refLow]) {
        refLow = i;
      }
    }
  }
  return events;
}

function confirmWindows(n: number, events: DivEvent[], kind: 'TOP' | 'BOT') {
  const active: boolean[] = new Array(n).fill(false);
  const idxAt: number[] = new Array(n).fill(-1);
  const confirmDays = new Set(events.filter(e => e.kind === kind && e.fullConfirm).map(e => e.idx));
  let last = -1;
  for (let i = 0; i < n; i++) {
    if (confirmDays.has(i)) last = i;
    if (last >= 0 && i - last <= 20) {
      active[i] = true;
      idxAt[i] = last;
    }
  }
  return { active, idxAt };
}

function windowFromDays(n: number, dayIdxs: number[]) {
  const active: boolean[] = new Array(n).fill(false);
  const idxAt: number[] = new Array(n).fill(-1);
  const set = new Set(dayIdxs);
  let last = -1;
  for (let i = 0; i < n; i++) {
    if (set.has(i)) last = i;
    if (last >= 0 && i - last <= 20) {
      active[i] = true;
      idxAt[i] = last;
    }
  }
  return { active, idxAt };
}

// ── 月線 MACD 柱 (6,13,5) 富途口徑 ───────────────────────────────────────────
interface MonthlySeries {
  keys: string[];
  closes: number[];
  firstIdx: number[];
  lastIdx: number[];
  monthOfDay: number[];
  hist: number[];
}
function emaSeries(xs: number[], period: number): number[] {
  const k = 2 / (period + 1);
  const out = new Array(xs.length);
  let prev = xs[0];
  out[0] = prev;
  for (let i = 1; i < xs.length; i++) {
    prev = xs[i] * k + prev * (1 - k);
    out[i] = prev;
  }
  return out;
}
function monthlyMacd(bars: SleeveBar[]): MonthlySeries {
  const keys: string[] = [];
  const closes: number[] = [];
  const firstIdx: number[] = [];
  const lastIdx: number[] = [];
  const monthOfDay: number[] = new Array(bars.length);
  bars.forEach((k, i) => {
    const mk = k.date.slice(0, 7);
    if (keys.length === 0 || keys[keys.length - 1] !== mk) {
      keys.push(mk);
      closes.push(k.c);
      firstIdx.push(i);
      lastIdx.push(i);
    } else {
      closes[closes.length - 1] = k.c;
      lastIdx[lastIdx.length - 1] = i;
    }
    monthOfDay[i] = keys.length - 1;
  });
  const e6 = emaSeries(closes, 6);
  const e13 = emaSeries(closes, 13);
  const dif = closes.map((_, i) => e6[i] - e13[i]);
  const dea = emaSeries(dif, 5);
  const hist = dif.map((d, i) => 2 * (d - dea[i]));
  return { keys, closes, firstIdx, lastIdx, monthOfDay, hist };
}
interface MacdSignal {
  kind: 'WEAK' | 'STRONG';
  monthIdx: number;
  monthKey: string;
  signalDate: string;
  availIdx: number;
  availDate: string;
  anchorHist: number;
}
function macdSignals(bars: SleeveBar[], ms: MonthlySeries): MacdSignal[] {
  const out: MacdSignal[] = [];
  const h = ms.hist;
  for (let m = 7; m < h.length - 1; m++) {
    const availIdx = ms.firstIdx[m + 1];
    if (h[m] > 0 && h[m - 1] > 0 && h[m - 2] > 0 && h[m] < h[m - 1] && h[m - 1] < h[m - 2]) {
      let peak = -Infinity;
      for (let j = m - 7; j <= m - 2; j++) peak = Math.max(peak, h[j]);
      if (h[m - 2] >= peak) {
        out.push({
          kind: 'WEAK', monthIdx: m, monthKey: ms.keys[m],
          signalDate: bars[ms.lastIdx[m]].date,
          availIdx, availDate: bars[availIdx].date, anchorHist: h[m - 2]
        });
      }
    }
    if (h[m] < 0 && h[m - 1] < 0 && h[m - 2] < 0 && h[m] > h[m - 1] && h[m - 1] > h[m - 2]) {
      let trough = Infinity;
      for (let j = m - 7; j <= m - 2; j++) trough = Math.min(trough, h[j]);
      if (h[m - 2] <= trough) {
        out.push({
          kind: 'STRONG', monthIdx: m, monthKey: ms.keys[m],
          signalDate: bars[ms.lastIdx[m]].date,
          availIdx, availDate: bars[availIdx].date, anchorHist: h[m - 2]
        });
      }
    }
  }
  return out;
}

// ── 合併確認窗（背馳路 OR MACD 路）────────────────────────────────────────────
interface CombinedConfirm {
  active: boolean[];
  idxAt: number[];
  viaDivAt: boolean[];
  viaMacdAt: boolean[];
}
function combineConfirm(
  n: number,
  divWin: { active: boolean[]; idxAt: number[] },
  macdWin: { active: boolean[]; idxAt: number[] } | null
): CombinedConfirm {
  const active: boolean[] = new Array(n).fill(false);
  const idxAt: number[] = new Array(n).fill(-1);
  const viaDivAt: boolean[] = new Array(n).fill(false);
  const viaMacdAt: boolean[] = new Array(n).fill(false);
  for (let i = 0; i < n; i++) {
    const vd = divWin.active[i];
    const vm = macdWin ? macdWin.active[i] : false;
    viaDivAt[i] = vd;
    viaMacdAt[i] = vm;
    active[i] = vd || vm;
    if (active[i]) {
      const cand: number[] = [];
      if (vd) cand.push(divWin.idxAt[i]);
      if (vm && macdWin) cand.push(macdWin.idxAt[i]);
      idxAt[i] = Math.max(...cand);
    }
  }
  return { active, idxAt, viaDivAt, viaMacdAt };
}

// ── 趨勢閘 A・趨勢斜率＋延伸 ──────────────────────────────────────────────────
// 月線 M10（已完結月份計）比 3 個月前高（斜率向上），而且當日收市 ≥ 均線 ×1.10。
// 均線未暖機（<13 個月）當唔過閘。
function gateAArray(bars: SleeveBar[], closes: number[], maVals: (number | null)[]): boolean[] {
  const n = bars.length;
  const monthOfDay: number[] = new Array(n);
  const monthFirstIdx: number[] = [];
  let curKey = '';
  bars.forEach((k, i) => {
    const mk = k.date.slice(0, 7);
    if (mk !== curKey) {
      curKey = mk;
      monthFirstIdx.push(i);
    }
    monthOfDay[i] = monthFirstIdx.length - 1;
  });
  const maByMonth: (number | null)[] = monthFirstIdx.map(fi => maVals[fi]);
  return bars.map((k, i) => {
    const m = monthOfDay[i];
    const ma = maByMonth[m];
    if (ma == null) return false;
    const ma3 = m >= 3 ? maByMonth[m - 3] : null;
    if (ma3 == null) return false;
    return ma > ma3 && closes[i] >= ma * 1.1;
  });
}

// ── 通用狀態機：底盤方向＋沽出層＋定時買回（照 sell-gate-test S1）───────────────
// mode N（正常）：目標跟底盤；喺倉＋PARTIAL_PROFIT＋確認窗 active＋嗰日底盤仍向上＋過閘 A → 強制沽出，入 mode L。
// mode L（鎖定）：底盤方向一轉落 → 鎖定結束、跟返方向；鎖定期間再撞強制沽出條件 → 再沽過（新回合）；
//   否則沽出成交後第 15 個交易日買回（決策日 = 成交日 +14，次日開市執行）。
interface MachineInputs {
  n: number;
  baseKey: string;
  baseTarget: boolean[];
  holdCond: boolean[];
  verdicts: (PuzzleVerdict | null)[];
  confirm: CombinedConfirm | null;
  closes: number[];
  dates: string[];
}
function buildMachine(
  inp: MachineInputs,
  buybackDays: number,
  gatePass: boolean[] | null
): { frac: number[]; reasons: (string | null)[]; triggers: number[] } {
  const n = inp.n;
  const frac: number[] = new Array(n).fill(0);
  const reasons: (string | null)[] = new Array(n).fill(null);
  const triggers: number[] = [];
  let cur = 0;
  let mode: 'N' | 'L' = 'N';
  let sellExecIdx = -1;
  const setFrac = (i: number, nf: number, reason: string) => {
    if (nf !== cur) {
      reasons[i] = reason;
      cur = nf;
    }
  };
  const fireOverride = (i: number) => {
    triggers.push(i);
    sellExecIdx = i + 1;
    setFrac(i, 0, 'OVERRIDE_SELL');
    mode = 'L';
  };
  for (let i = 0; i < n; i++) {
    const v = inp.verdicts[i];
    const rawCond =
      inp.confirm != null && cur > 0 && v != null && v.signal === 'PARTIAL_PROFIT' && inp.confirm.active[i] && inp.holdCond[i];
    const overrideCond = rawCond && (gatePass == null || gatePass[i]);
    if (mode === 'N') {
      if (overrideCond) {
        fireOverride(i);
      } else {
        const nf = inp.baseTarget[i] ? 1 : 0;
        setFrac(i, nf, nf === 1 ? `${inp.baseKey}_IN` : `${inp.baseKey}_OUT`);
      }
    } else {
      if (!inp.baseTarget[i]) {
        mode = 'N';
        setFrac(i, 0, `${inp.baseKey}_OUT_LOCKOUT_END`);
      } else if (overrideCond) {
        fireOverride(i);
      } else if (i - sellExecIdx >= buybackDays - 1) {
        setFrac(i, 1, `BUYBACK_T${buybackDays}`);
        mode = 'N';
      }
    }
    frac[i] = cur;
  }
  return { frac, reasons, triggers };
}

// ── 原因白話 ────────────────────────────────────────────────────────────────
const REASON_LABELS: Record<string, string> = {
  V2_IN: '核心入場（V2 方向向上：奇點狀態或月均線）',
  V2_OUT: '核心出場（V2 方向向下）',
  V2_OUT_LOCKOUT_END: '核心出場（鎖定期間方向轉下）',
  OVERRIDE_SELL: '強制沽出（頂確認＋奇點沽出＋趨勢閘 A 通過）',
  BUYBACK_T15: '定時買回（強制沽出後 15 個交易日）',
  GOLDEN_BUY: '奇點買入扣扳機',
  BULL_DIP_BUY: '牛市回踩中線買入',
  PARTIAL_PROFIT: '奇點高拋',
  FULL_CLEAR: '全清出場',
  WEEKLY_BREAK_TRIM: '週線突變減倉',
  DIR_FLIP_UP: '反彈出場（方向翻上）',
  DIR_FLIP_DOWN: '出場（方向翻下）',
  VWAP_BUY: 'VWAP 低吸（跌穿 -2σ 量縮後收復中軌）',
  VWAP_TOP: 'VWAP 高拋（衝上 +2σ 量滯漲）',
  VWAP_TIMESTOP: 'VWAP 時間止損（5 根棒行唔開）',
  TP_3: '固定止賺 3%（日中高穿買入價 +3% 即沽）',
  TP_5: '固定止賺 5%（日中高穿買入價 +5% 即沽）',
  TP_SL: '固定止蝕 -8%（日中低穿買入價 -8% 即沽）',
  TP_MAXHOLD: '持有期上限到期沽出',
  TP_PARTIAL: '固定止賺沽一半（餘下一半跟原版出場）',
  RSI2_BUY: 'RSI2 買入（RSI(2) < 10 急跌反彈）',
  RSI2_SL: 'RSI2 止蝕 -8%（日中低穿買入價 -8% 即沽）',
  RSI2_HOLD30: 'RSI2 持有期上限（買入後 30 日收市沽）',
  HYB_RSI2: '混合 RSI2 腿買入（R3＋轉色確認／按勢分流）',
  HYB_COLOR: '混合轉色腿買入（轉紅＋RSI2 確認／按勢分流）',
  WPR_BUY: 'Williams %R 買入（%R 上穿 -80 回升）',
  WPR_BUY_SL: 'Williams %R 止蝕 -8%（日中低穿買入價 -8% 即沽）',
  WPR_BUY_HOLD30: 'Williams %R 持有期上限（買入後 30 日收市沽）',
  CCI_BUY: 'CCI 買入（CCI 升返穿 -100／趨勢版升穿 +100）',
  CCI_BUY_SL: 'CCI 止蝕 -8%（日中低穿買入價 -8% 即沽）',
  CCI_BUY_HOLD30: 'CCI 持有期上限（買入後 30 日收市沽）',
  BB_BUY: '布林帶買入（收市跌穿下軌／收返入帶）',
  BB_BUY_SL: '布林帶止蝕 -8%（日中低穿買入價 -8% 即沽）',
  BB_BUY_HOLD30: '布林帶持有期上限（買入後 30 日收市沽）'
};
function reasonLabel(code: string | null): string {
  if (!code) return '—';
  return REASON_LABELS[code] ?? code;
}

function maxDrawdownPct(eq: number[]): number {
  let peak = -Infinity;
  let mdd = 0;
  for (const v of eq) {
    if (v > peak) peak = v;
    if (peak > 0) mdd = Math.max(mdd, ((peak - v) / peak) * 100);
  }
  return mdd;
}

// ── 試驗 13：混合提煉買入陣列（共用函數，runSleeveBacktest 同跑程式共用，唔好各自複製）──
// kdj/rsi2 任一為 null 或 mode 'off' 時兩個陣列都係 null。states[i] 係程式本身四態（'S1'..'S4' 或 null）。
export function buildHybridBuyArrays(
  kdjSeries: ReturnType<typeof computeKdjSeries> | null,
  rsi2Series: ReturnType<typeof computeRsi2Series> | null,
  states: (string | null)[],
  closes: number[],
  mode: string
): { rsi2: boolean[] | null; color: boolean[] | null } {
  if (mode === 'off' || kdjSeries == null || rsi2Series == null) return { rsi2: null, color: null };
  const n = kdjSeries.length;
  const zRed = kdjSeries.map(s => s.zCrossUp);
  const zRedWithin = (i: number, w: number) => { for (let j = Math.max(0, i - w + 1); j <= i; j++) if (zRed[j]) return true; return false; };
  const rsi2Low = (i: number, w: number, th: number) => { for (let j = Math.max(0, i - w + 1); j <= i; j++) if (rsi2Series[j].rsi2 != null && rsi2Series[j].rsi2! < th) return true; return false; };
  const zbds = kdjSeries.map((s, i) => s.smx != null && s.smx <= 10 && (i === 0 || kdjSeries[i - 1].smx == null || kdjSeries[i - 1].smx! > 10));
  const upState = states.map(s => s === 'S1' || s === 'S2');
  const r5 = (i: number) => i >= 5 ? closes[i] / closes[i - 5] - 1 : -Infinity;
  const buyB = rsi2Series.map(s => s.buyB);
  const buyB8 = rsi2Series.map(s => s.buyB8);
  const buyB15 = rsi2Series.map(s => s.buyB15);
  const rsi2: boolean[] = new Array(n).fill(false);
  const color: boolean[] = new Array(n).fill(false);
  for (let i = 0; i < n; i++) {
    switch (mode) {
      case 'h1a': rsi2[i] = buyB[i] && zRedWithin(i, 3); break;
      case 'h1b': rsi2[i] = buyB[i] && zRedWithin(i, 1); break;
      case 'h1c': rsi2[i] = buyB[i] && zRedWithin(i, 5); break;
      case 'h1d': rsi2[i] = buyB8[i] && zRedWithin(i, 3); break;
      case 'h1e': rsi2[i] = buyB15[i] && zRedWithin(i, 3); break;
      case 'h2a': color[i] = zRed[i] && rsi2Low(i, 1, 10); break;
      case 'h2b': color[i] = zRed[i] && rsi2Low(i, 3, 10); break;
      case 'h2c': color[i] = zRed[i] && rsi2Low(i, 1, 15); break;
      case 'h3a':
        rsi2[i] = buyB[i] && upState[i];
        color[i] = zbds[i] && !upState[i];
        break;
      case 'h3b':
        color[i] = zRed[i] && upState[i];
        rsi2[i] = buyB[i] && !upState[i];
        break;
      case 'h3c': // 對照：RSI2 R3 唔限勢（同 R3 一樣），只加 S3/S4 ZBDS 腿——拆開 H3a 兩個改動
        rsi2[i] = buyB[i];
        color[i] = zbds[i] && !upState[i];
        break;
      case 'h4a': color[i] = zRed[i] && rsi2Low(i, 1, 10) && r5(i) <= 0.07; break;
      case 'h4b': color[i] = zRed[i] && rsi2Low(i, 1, 10) && r5(i) <= 0.05; break;
      case 'h4c': color[i] = zRed[i] && rsi2Low(i, 1, 10) && r5(i) <= 0.10; break;
      case 'h4d':
        rsi2[i] = buyB[i] && upState[i];
        color[i] = zbds[i] && !upState[i] && r5(i) <= 0.07;
        break;
    }
  }
  return { rsi2, color };
}

// ── 主函數 ──────────────────────────────────────────────────────────────────
export function runSleeveBacktest(
  klines: RawKline[],
  initialCapital = 1_000_000,
  // VWAP 開關：預設關（= 原版，一字不差）；開咗都只改做 T 袖，核心袖不變
  // chaseGate 開關（試驗 1）：預設關；開咗只攔做T買入，核心袖不變
  // minHoldDays（試驗 2）：預設 0 = 關；>0 時做T買入後該日數內方向翻轉唔沽（跌穿 -8% 除外）
  // flipConfirm（試驗 3）：預設 0 = 關；>=2 時做T袖方向翻轉要連續該日數先沽
  // sameDayCloseBuy（試驗 4）：預設關；開咗做T袖引擎買入訊號當日收市即買，唔等次日開市
  // takeProfitPct（試驗 5）：預設 0 = 關；>0 時做T袖 ENGINE 倉固定止賺，詳見 simTSleeveMA
  // trailingStopPct（試驗 6）：預設 0 = 關；>0 時做T袖 ENGINE 倉追蹤止賺，詳見 simTSleeveMA
  // stageEntry／tierSize／atrSize（試驗 7）：買入端分注／調注碼，詳見 simTSleeveMA；全部預設關
  // bullDipGate（試驗 8）：收緊 BULL_DIP，'off' 預設關；vol12／vol10／vol09／vol11／tfdr35／tfdr40／closeMid／vol12_tfdr35／vol10_tfdr35 詳見 simTSleeveMA
  // stFilter／stExit（試驗 9）：SuperTrend 趨勢過濾／由升轉跌沽出，預設關；stPeriod 預設 10、stMult 預設 3.0（圖中預設）
  // jwcMode（試驗 10）：金屋藏嬌，'off' 預設關；standaloneF／standaloneE／standaloneFConf／filterF，詳見 computeJwcSeries
  // kdjMode（試驗 11）：程序化指標 KDJ，'off' 預設關；standalone（上穿 30 買＋調整沽）／standaloneNoExit（只買，唔用調整沽）／standalone60（上穿 30 或 60 買＋調整沽）／filter（ZLDN<30 或 5 日內上穿 30 先准引擎買）／momFilter（短期動能線>長期底線先准引擎買）／combo（成套組合：上穿 30 且動能紅柱買＋調整或動能轉綠沽）／comboNoExit（成套組合買，唔用附加沽）／comboTrend（成套組合：上穿 30 且三線向上買＋調整或動能轉綠沽）／comboTrendNoExit（成套組合三線向上買，唔用附加沽）／comboFilter（動能紅柱且三線向上先准引擎買），詳見 computeKdjSeries
  // rsi2Mode（試驗 12）：Connors RSI(2)，'off' 預設關；combo（RSI2<10 買，引擎出場）／comboHold30（RSI2<10 買，引擎出場＋自身 -8% 止蝕／30 日上限）／comboFilter（RSI2<10 且收市>200 日線買，引擎出場）／comboFilterHold30（同上＋自身 -8% 止蝕／30 日上限）／comboFilter50／comboFilter100（鄰近均線穩健性：50／100 日線）／comboFilter8／comboFilter15（鄰近閾值穩健性：RSI2<8／<15 且收市>200 日線），詳見 computeRsi2Series
  // indKind／indMode（試驗 14）：新開源短線指標通用腿，'off' 預設關；indKind wpr（Williams %R 上穿 -80）／cci（CCI 升返穿 -100）／cciTrend（CCI 升穿 +100，Lambert 趨勢）／bb（收市跌穿布林下軌）／bbReclaim（跌穿後收返入帶）；indMode combo（引擎出場）／comboHold30（引擎出場＋自身 -8% 止蝕／30 日上限），詳見 computeNewIndSeries
  // hybridMode（試驗 13）：混合提煉，'off' 預設關；h1a／h1b／h1c／h1d／h1e／h2a／h2b／h2c／h3a／h3b／h3c／h4a／h4b／h4c／h4d，詳見 simTSleeveMA 試驗 13
  // regimeMode（試驗 15）：程式本身勢提煉，'off' 預設關；rsiUp／rsiDn／rsiSplit／rsiSplitB／rsiSplitS4／rsiSplitH30／zUp／zDn／zSplit／zUpH30／zSplitH30，詳見 simTSleeveMA 試驗 15
  // 消融試驗 19（第 1 條線）：zAllH30（轉色腿本身，唔限勢）／zNoDnqsxH30（剔除 DNQSX：ZLDN 上穿 30 買）／zMomH30（動能柱單獨：綠轉紅買），全部 REG_COLOR＋自身 -8%／30 日沽出
  // mergeMode（試驗 16）：合併版，'off' 預設關；m1 = H3c＋SPLIT-B（RSI2-B 只喺非 S4＋S3/S4 ZBDS 腿），
  // m1_50／m1_100／m1_8／m1_15 為 M1 穩健性鄰近版（RSI2 腿改用 buyB50／buyB100／buyB8／buyB15），詳見 simTSleeveMA 試驗 16
  // confMode（試驗 17）：共振混合版五件套，'off' 預設關；腿 cnVb4／cnStrict13／cnLoose13／spDyn／
  // spMulti／spTrend／spMr／mcsA／mcsB／mcsC／bk70x／bk80／bk70cross／fkA／fkB／fkAB（引擎出場）；
  // 消融試驗 19（第 1 條線）：mcsA-A-noST／noWT／noWTx／noStoch／noADX／noATR／noEMA／noVol／noRegime（原文出場）、
  // bk70cross-noVCP／noSqz／noVol／noMA／noRSI／noNR、spMulti-noTrend／noMR／noSFP、cnStrict13-noGZA／noWX／noVB4、
  // 單獨部件 wtCross／wtDiv／stochCross／stFlip／adxFlip／atrFlip／emaFlip／bkVcp100／bkSqz100／bkVol150／bkMa100／bkRsiMid／bkNr5／spSfp／gzaCross／cnWxAlone（引擎出場）
  // 確認版 m1ConfCn（M1 RSI2 腿要 WX13>=8）／m1ConfMcs（要 MCS 總分>=+2）／m1ConfSp（要 SP 多票>=2），
  // 詳見 computeConfluenceSeries
  opts: { vwapEnabled?: boolean; chaseGate?: boolean; minHoldDays?: number; flipConfirm?: number; sameDayCloseBuy?: boolean; takeProfitPct?: number; takeProfitStopPct?: number; takeProfitMaxHoldDays?: number; takeProfitPartial?: boolean; trailingStopPct?: number; trailingStopLossPct?: number; trailingArmPct?: number; stageEntry?: 'off' | 'retest' | 'confirm' | 'up' | 'retestLimit'; stageWindowDays?: number; stageFirstFrac?: number; tierSize?: boolean; atrSize?: boolean; atrThreshold?: number; atrSizeMode?: 'high' | 'low'; bullDipGate?: 'off' | 'vol12' | 'vol10' | 'vol09' | 'vol11' | 'vol08' | 'vol085' | 'tfdr35' | 'tfdr40' | 'closeMid' | 'vol12_tfdr35' | 'vol10_tfdr35'; stFilter?: boolean; stExit?: boolean; stPeriod?: number; stMult?: number; jwcMode?: 'off' | 'standaloneF' | 'standaloneE' | 'standaloneFConf' | 'filterF'; kdjMode?: 'off' | 'standalone' | 'standaloneNoExit' | 'standalone60' | 'filter' | 'momFilter' | 'combo' | 'comboNoExit' | 'comboTrend' | 'comboTrendNoExit' | 'comboFilter'; rsi2Mode?: 'off' | 'combo' | 'comboHold30' | 'comboFilter' | 'comboFilterHold30' | 'comboFilter50' | 'comboFilter100' | 'comboFilter8' | 'comboFilter15'; hybridMode?: 'off' | 'h1a' | 'h1b' | 'h1c' | 'h1d' | 'h1e' | 'h2a' | 'h2b' | 'h2c' | 'h3a' | 'h3b' | 'h3c' | 'h4a' | 'h4b' | 'h4c' | 'h4d'; indKind?: 'off' | 'wpr' | 'cci' | 'cciTrend' | 'bb' | 'bbReclaim'; indMode?: 'off' | 'combo' | 'comboHold30'; indBbK?: number; indCciTrendThr?: number; regimeMode?: string; mergeMode?: 'off' | 'm1' | 'm1_50' | 'm1_100' | 'm1_8' | 'm1_15'; confMode?: string } = {}
): SleeveBacktestResult {
  // 正規化：日期截到 YYYY-MM-DD、剔走無效棒、按日期升序（同研究管線輸入一致）
  const bars: SleeveBar[] = (klines ?? [])
    .map(k => ({
      date: typeof k.date === 'string' ? k.date.slice(0, 10) : '',
      o: Number(k.o),
      h: Number(k.h),
      l: Number(k.l),
      c: Number(k.c),
      vol: typeof k.vol === 'number' ? k.vol : undefined
    }))
    .filter(
      b =>
        /^\d{4}-\d{2}-\d{2}$/.test(b.date) &&
        Number.isFinite(b.o) && b.o > 0 &&
        Number.isFinite(b.h) && b.h > 0 &&
        Number.isFinite(b.l) && b.l > 0 &&
        Number.isFinite(b.c) && b.c > 0
    )
    .sort((a, b) => a.date.localeCompare(b.date));

  const emptyStats: SleeveBacktestStats = {
    finalFund: initialCapital,
    totalReturn: 0,
    maxDrawdown: 0,
    coreTradeCount: 0,
    tTradeCount: 0,
    overrideSellCount: 0,
    buybackCount: 0,
    coreHeldRatio: 0,
    coreFinalEquity: initialCapital * 0.9,
    tFinalEquity: initialCapital * 0.1,
    tradingDays: bars.length,
    startDate: bars.length ? bars[0].date : '',
    endDate: bars.length ? bars[bars.length - 1].date : ''
  };
  if (bars.length === 0) return { stats: emptyStats, logs: [], readout: null };

  const n = bars.length;
  const closes = bars.map(k => k.c);
  const coreInit = initialCapital * 0.9;
  const tInit = initialCapital * 0.1;

  // 引擎時間線（重用訊號層裁決，唔改引擎任何邏輯）
  const idxByDate = new Map(bars.map((k, i) => [k.date, i]));
  const ohlc = bars.map(k => ({ date: k.date, open: k.o, high: k.h, low: k.l, close: k.c }));
  const timeline = buildFullPuzzleTimeline(ohlc);
  const verdictsByIdx: (PuzzleVerdict | null)[] = new Array(n).fill(null);
  const overlaysByIdx: (OverlayPoint | null)[] = new Array(n).fill(null);
  timeline.sorted.forEach((bar, t) => {
    const i = idxByDate.get(bar.date);
    if (i != null) {
      verdictsByIdx[i] = timeline.verdicts[t];
      overlaysByIdx[i] = timeline.overlays[t];
    }
  });

  // 方向部件
  const maVals = monthlyMAValues(bars, 10);
  const maRaw = closes.map((c, i) => maVals[i] != null && c > maVals[i]!);
  const maUp = confirm2Up(maRaw);
  const sing = singularityState(verdictsByIdx);
  const v2Target = maUp.map((m, i) => m || sing.up[i]);

  // 頂確認（背馳路 OR 月線 MACD 路）
  const pillars = computePillars(overlaysByIdx, maUp, sing.up);
  const rsi = rsiWilder(closes, 14);
  const divEvents = detectDivergence(bars, rsi, pillars);
  const topWin = confirmWindows(n, divEvents, 'TOP');
  const ms = monthlyMacd(bars);
  const signals = macdSignals(bars, ms);
  const weakAvail = signals.filter(s => s.kind === 'WEAK').map(s => s.availIdx);
  const macdWin = windowFromDays(n, weakAvail);
  const extConfirm = combineConfirm(n, topWin, macdWin);

  // 狀態機（V2 底＋沽出層＋閘 A＋T15 買回）
  const gateA = gateAArray(bars, closes, maVals);
  const machine = buildMachine(
    {
      n,
      baseKey: 'V2',
      baseTarget: v2Target,
      holdCond: v2Target,
      verdicts: verdictsByIdx,
      confirm: extConfirm,
      closes,
      dates: bars.map(k => k.date)
    },
    15,
    gateA
  );

  // 雙袖模擬（VWAP 開關只傳入做 T 袖；關嗰陣 vwapSeries = null，行為同原版一樣）
  const core = simCoreFrac(bars, machine.frac, machine.reasons, coreInit);
  const upArr = machine.frac.map(f => f > 0);
  const vwapEnabled = opts.vwapEnabled === true;
  const vwapSeries = vwapEnabled
    ? computeAnchoredVwapSeries(bars.map(k => ({ date: k.date, o: k.o, h: k.h, l: k.l, c: k.c, vol: k.vol })))
    : null;
  const chaseGate = opts.chaseGate === true;
  const chaseLow = chaseGate ? computeChaseLowSeries(bars) : null;
  // 試驗 8：收緊 BULL_DIP——按 overlays（無未來函數：dTfdr／中線／ma3 全部截至當日）＋當日量／前 20 日均量，
  // 逐日計 BULL_DIP_BUY 准買定唔准買；非 BULL_DIP 日一律 true。數據唔齊（量／中線缺失）嗰陣唔攔，照買。
  const bullDipGate = opts.bullDipGate ?? 'off';
  let bullDipAllow: boolean[] | null = null;
  if (bullDipGate !== 'off') {
    bullDipAllow = new Array(n).fill(true);
    for (let i = 0; i < n; i++) {
      if (verdictsByIdx[i]?.signal !== 'BULL_DIP_BUY') continue;
      const ov = overlaysByIdx[i];
      let volRatio: number | null = null;
      if (bars[i].vol != null) {
        const vs = bars.slice(Math.max(0, i - 20), i).map(b => b.vol).filter(x => x != null) as number[];
        if (vs.length >= 10) volRatio = bars[i].vol! / (vs.reduce((a, b) => a + b, 0) / vs.length);
      }
      if (bullDipGate === 'vol12' || bullDipGate === 'vol12_tfdr35') {
        if (volRatio != null && volRatio >= 1.2) bullDipAllow[i] = false;
      }
      if (bullDipGate === 'vol10' || bullDipGate === 'vol10_tfdr35') {
        if (volRatio != null && volRatio >= 1.0) bullDipAllow[i] = false;
      }
      if (bullDipGate === 'vol09') {
        if (volRatio != null && volRatio >= 0.9) bullDipAllow[i] = false;
      }
      if (bullDipGate === 'vol08') {
        if (volRatio != null && volRatio >= 0.8) bullDipAllow[i] = false;
      }
      if (bullDipGate === 'vol085') {
        if (volRatio != null && volRatio >= 0.85) bullDipAllow[i] = false;
      }
      if (bullDipGate === 'vol11') {
        if (volRatio != null && volRatio >= 1.1) bullDipAllow[i] = false;
      }
      if (bullDipGate === 'tfdr35' || bullDipGate === 'vol12_tfdr35' || bullDipGate === 'vol10_tfdr35') {
        if (ov?.dTfdr != null && ov.dTfdr < 35) bullDipAllow[i] = false;
      }
      if (bullDipGate === 'tfdr40') {
        if (ov?.dTfdr != null && ov.dTfdr < 40) bullDipAllow[i] = false;
      }
      if (bullDipGate === 'closeMid') {
        if (ov?.midline != null && bars[i].c < ov.midline) bullDipAllow[i] = false;
      }
    }
  }
  // 試驗 9：SuperTrend——只計一次，過濾用 stUp、沽出用 stFlipDown；兩個開關都關就唔計
  const stOn = opts.stFilter === true || opts.stExit === true;
  const stSeries = stOn ? computeSuperTrend(bars, opts.stPeriod ?? 10, opts.stMult ?? 3) : null;
  const stUpArr: boolean[] | null = opts.stFilter === true && stSeries ? stSeries.map(s => s.up) : null;
  const stFlipDownArr: boolean[] | null = opts.stExit === true && stSeries ? stSeries.map(s => s.flipDown) : null;
  // 試驗 10：金屋藏嬌——standalone 用 buy／buyConf，filter 用 allow；關就唔計
  const jwcMode = opts.jwcMode ?? 'off';
  const jwcSeries = jwcMode === 'off' ? null : computeJwcSeries(bars, jwcMode === 'standaloneE' ? 'E' : 'F');
  const jwcBuyArr: boolean[] | null = jwcSeries == null ? null : (jwcMode === 'standaloneFConf' ? jwcSeries.buyConf : jwcSeries.buy);
  const jwcAllowArr: boolean[] | null = jwcMode === 'filterF' && jwcSeries ? jwcSeries.allow : null;
  // 試驗 11：程序化指標 KDJ——只計一次；買／過濾／沽出陣列按模式取用，關就唔計（混合試驗 13、勢試驗 15、合併試驗 16 都要用到）
  const kdjMode = opts.kdjMode ?? 'off';
  const hybridMode = opts.hybridMode ?? 'off';
  const regimeMode = opts.regimeMode ?? 'off';
  const mergeMode = opts.mergeMode ?? 'off';
  const kdjSeries = kdjMode === 'off' && hybridMode === 'off' && regimeMode === 'off' && mergeMode === 'off' ? null : computeKdjSeries(bars);
  const kdjBuyArr: boolean[] | null = kdjSeries == null ? null :
    (kdjMode === 'standalone60' ? kdjSeries.map(s => s.cross30 || s.cross60)
    : (kdjMode === 'standalone' || kdjMode === 'standaloneNoExit') ? kdjSeries.map(s => s.cross30)
    : (kdjMode === 'combo' || kdjMode === 'comboNoExit') ? kdjSeries.map(s => s.cross30 && s.momUp)
    : (kdjMode === 'comboTrend' || kdjMode === 'comboTrendNoExit') ? kdjSeries.map(s => s.cross30 && s.trendUp) : null);
  const kdjAllowArr: boolean[] | null = kdjSeries == null ? null :
    kdjMode === 'filter' ? kdjSeries.map((s, i) => s.zldn != null && (s.zldn < 30 || kdjSeries.slice(Math.max(0, i - 5), i + 1).some(x => x.cross30)))
    : kdjMode === 'momFilter' ? kdjSeries.map(s => s.momUp)
    : kdjMode === 'comboFilter' ? kdjSeries.map(s => s.momUp && s.trendUp) : null;
  const kdjExitArr: boolean[] | null = kdjSeries == null ? null :
    (kdjMode === 'standalone' || kdjMode === 'standalone60') ? kdjSeries.map(s => s.adjust)
    : (kdjMode === 'combo' || kdjMode === 'comboTrend') ? kdjSeries.map(s => s.adjust || s.momDownCross) : null;
  // 試驗 12：Connors RSI(2)——只計一次；買入陣列按模式取用，關就唔計（混合試驗 13、勢試驗 15、合併試驗 16 都要用到）
  const rsi2Mode = opts.rsi2Mode ?? 'off';
  const rsi2Series = rsi2Mode === 'off' && hybridMode === 'off' && regimeMode === 'off' && mergeMode === 'off' ? null : computeRsi2Series(bars);
  const rsi2BuyArr: boolean[] | null = rsi2Series == null ? null :
    (rsi2Mode === 'comboFilter' || rsi2Mode === 'comboFilterHold30') ? rsi2Series.map(s => s.buyB)
    : rsi2Mode === 'comboFilter50' ? rsi2Series.map(s => s.buyB50)
    : rsi2Mode === 'comboFilter100' ? rsi2Series.map(s => s.buyB100)
    : rsi2Mode === 'comboFilter8' ? rsi2Series.map(s => s.buyB8)
    : rsi2Mode === 'comboFilter15' ? rsi2Series.map(s => s.buyB15)
    : rsi2Series.map(s => s.buyD);
  let hybRsi2BuyArr: boolean[] | null = null;
  let hybColorBuyArr: boolean[] | null = null;
  // 試驗 13：混合提煉——RSI2 腿（HYB_RSI2）同轉色腿（HYB_COLOR）買入陣列，全部用截至當日收市嘅數據，冇未來函數。
  // zRed[i]：ZLDN 上穿 DNQSX 轉紅；rsi2Low(i,w,th)：近 w 日內（含當日）有 RSI2 < th；zbds[i]：SMX 跌穿 10；
  // upState[i]：程式本身四態 S1/S2（上升勢）；r5[i]：買入前 5 日升幅（R4 唔追價，>閾值唔買）。
  const hb = buildHybridBuyArrays(kdjSeries, rsi2Series, verdictsByIdx.map(v => v?.marketState ?? null), closes, hybridMode);
  hybRsi2BuyArr = hb.rsi2;
  hybColorBuyArr = hb.color;
  // 試驗 14：新開源短線指標——按 indKind 取買入陣列，訊號名供 simTSleeveMA 標記買入／自身沽出
  const indKind = opts.indKind ?? 'off';
  const indMode = opts.indMode ?? 'off';
  const indSeries = indKind === 'off' ? null : computeNewIndSeries(bars, { bbK: opts.indBbK, cciTrendThr: opts.indCciTrendThr });
  const indBuyArr: boolean[] | null = indSeries == null ? null :
    indKind === 'wpr' ? indSeries.map(s => s.wprBuy)
    : indKind === 'cci' ? indSeries.map(s => s.cciBuy)
    : indKind === 'cciTrend' ? indSeries.map(s => s.cciTrendBuy)
    : indKind === 'bb' ? indSeries.map(s => s.bbBuy)
    : indSeries.map(s => s.bbReclaimBuy);
  const indSignal = indKind === 'wpr' ? 'WPR_BUY' : indKind === 'cci' || indKind === 'cciTrend' ? 'CCI_BUY' : 'BB_BUY';
  // 試驗 15：勢提煉——按 regimeMode 用程式本身四態分勢計買入陣列（S1/S2=上升勢，S3=下跌勢過渡，S4=大跌浪）。
  let regRsi2BuyArr: boolean[] | null = null;
  let regColorBuyArr: boolean[] | null = null;
  if (regimeMode !== 'off') {
    const rs = rsi2Series ?? computeRsi2Series(bars);
    const kj = kdjSeries ?? computeKdjSeries(bars);
    const st = (i: number) => verdictsByIdx[i]?.marketState ?? null;
    const up = (i: number) => st(i) === 'S1' || st(i) === 'S2';
    regRsi2BuyArr = rs.map((s, i) =>
      regimeMode === 'rsiUp' ? s.buyB && up(i)
      : regimeMode === 'rsiDn' ? s.buyD && st(i) === 'S3'
      : (regimeMode === 'rsiSplit' || regimeMode === 'rsiSplitH30') ? (up(i) ? s.buyB : st(i) === 'S3' ? s.buyD : false)
      : regimeMode === 'rsiSplitB' ? (up(i) ? s.buyB : st(i) === 'S3' ? s.buyB : false)
      : regimeMode === 'rsiSplitS4' ? (up(i) ? s.buyB : (st(i) === 'S3' || st(i) === 'S4') ? s.buyD : false)
      : false);
    regColorBuyArr = kj.map((s, i) =>
      (regimeMode === 'zUp' || regimeMode === 'zUpH30') ? s.zCrossUp && up(i)
      : regimeMode === 'zDn' ? s.zCrossUp && st(i) === 'S3'
      : (regimeMode === 'zSplit' || regimeMode === 'zSplitH30') ? s.zCrossUp && st(i) !== 'S4'
      : regimeMode === 'zAllH30' ? s.zCrossUp // 消融試驗 19：轉色腿本身（唔限勢）＋REG_HOLD30 沽出
      : regimeMode === 'zNoDnqsxH30' ? (s.zldn != null && i > 0 && kj[i - 1].zldn != null && kj[i - 1].zldn! < 30 && s.zldn >= 30) // 剔除 DNQSX：ZLDN 上穿 30 就買
      : regimeMode === 'zMomH30' ? s.momUpCross // 動能柱單獨：綠轉紅就買
      : false);
  }
  // 試驗 16：合併 M1——H3c＋SPLIT-B：RSI2-B 腿只喺非 S4 買（S1/S2/S3），再加 S3/S4 ZBDS 腿。
  // RSI2 腿 = h3c 嘅 buyB 減去 S4 日（SPLIT-B 嗰 19 個 S4 買入唔買）；ZBDS 腿直接取 h3c 嘅 color 陣列
  // （SMX 跌穿 10 且 S3/S4），同 H3c 一字不差。兩腿＋引擎腿共用做T袖資本、單一持倉，沽出照原版引擎。
  // 穩健性鄰近版 m1_50／m1_100／m1_8／m1_15：RSI2 腿改用 buyB50／buyB100／buyB8／buyB15，
  // ZBDS 腿不變，S4 照樣唔買（2026-12-01 M1 穩健性測試）。
  let mergeRsi2BuyArr: boolean[] | null = null;
  let mergeColorBuyArr: boolean[] | null = null;
  if (mergeMode.startsWith('m1')) {
    const rs = rsi2Series ?? computeRsi2Series(bars);
    const hbM1 = buildHybridBuyArrays(kdjSeries, rsi2Series, verdictsByIdx.map(v => v?.marketState ?? null), closes, 'h3c');
    const buyArr = (s: any) =>
      mergeMode === 'm1_50' ? s.buyB50
      : mergeMode === 'm1_100' ? s.buyB100
      : mergeMode === 'm1_8' ? s.buyB8
      : mergeMode === 'm1_15' ? s.buyB15
      : s.buyB;
    mergeRsi2BuyArr = rs.map((s, i) => buyArr(s) && verdictsByIdx[i]?.marketState !== 'S4');
    mergeColorBuyArr = hbM1.color;
  }
  // 試驗 17：共振混合版五件套——按 confMode 取買入陣列；確認版（m1Conf*）唔係新腿，
  // 係將 M1 嘅 RSI2 腿加多層確認（RSI2 買嗰日要同時滿足確認條件），ZBDS 腿不變。
  const confMode = opts.confMode ?? 'off';
  let confBuyArr: boolean[] | null = null;
  let confSignal = '';
  let confSellArr: boolean[] | null = null;
  let confBuy2Arr: boolean[] | null = null;
  let confSignal2 = '';
  let confMaxHold = 0;
  if (confMode !== 'off') {
    const cf = computeConfluenceSeries(bars);
    const leg = (m: string) =>
      m === 'cnVb4' ? cf.map(s => s.vb4)
      : m === 'cnStrict13' ? cf.map(s => s.cnStrict13)
      : m === 'cnLoose13' ? cf.map(s => s.cnLoose13)
      : m === 'spDyn' ? cf.map(s => s.spDyn)
      : m === 'spMulti' ? cf.map(s => s.spMulti)
      : m === 'spTrend' ? cf.map(s => s.spTrend)
      : m === 'spMr' ? cf.map(s => s.spMr)
      : m === 'mcsA' ? cf.map(s => s.mcsA)
      : m === 'mcsA-A' ? cf.map(s => s.mcsA)
      : m === 'mcsA-A-noST' ? cf.map(s => s.mcsNoST)
      : m === 'mcsA-A-fixST' ? cf.map(s => s.mcsFixST)
      : m === 'spMulti-fixST' ? cf.map(s => s.spMultiFixST)
      : m === 'stFlipFix' ? cf.map(s => s.stFlipFix)
      : m === 'mcsA-A-noWT' ? cf.map(s => s.mcsNoWT)
      : m === 'mcsA-A-noWTx' ? cf.map(s => s.mcsNoWTx)
      : m === 'mcsA-A-noStoch' ? cf.map(s => s.mcsNoStoch)
      : m === 'mcsA-A-noADX' ? cf.map(s => s.mcsNoADX)
      : m === 'mcsA-A-noATR' ? cf.map(s => s.mcsNoATR)
      : m === 'mcsA-A-noEMA' ? cf.map(s => s.mcsNoEMA)
      : m === 'mcsA-A-noRegimeNoEMA' ? cf.map(s => s.mcsNoRegimeEMA)
      : m === 'mcsA-A-noRegimeT5' ? cf.map(s => s.mcsNoRegimeT5)
      : m === 'mcsT5V20' ? cf.map(s => s.mcsT5V20)
      : m === 'mcsT5orV20' ? cf.map(s => s.mcsT5orV20)
      : m === 'mcsA-A-noVol' ? cf.map(s => s.mcsNoVol)
      : m === 'mcsA-A-noRegime' ? cf.map(s => s.mcsNoRegime)
      : m === 'mcsA-A-noRegimeFixST' ? cf.map(s => s.mcsNoRegimeFixST)
      : m === 'mcsA-A-noRegimeNoEMAFixST' ? cf.map(s => s.mcsNoRegimeNoEMAFixST)
      : m === 'mcsA-A-noRegimeNoEMA-fixSell' ? cf.map(s => s.mcsNoRegimeEMA)
      : m === 'wtCross' ? cf.map(s => s.wtCross)
      : m === 'wtDiv' ? cf.map(s => s.wtDiv)
      : m === 'stochCross' ? cf.map(s => s.stochCross)
      : m === 'stFlip' ? cf.map(s => s.stFlip)
      : m === 'adxFlip' ? cf.map(s => s.adxFlip)
      : m === 'atrFlip' ? cf.map(s => s.atrFlip)
      : m === 'emaFlip' ? cf.map(s => s.emaFlip)
      : m === 'spMulti-noTrend' ? cf.map(s => s.spMultiNoTrend)
      : m === 'spMulti-noMR' ? cf.map(s => s.spMultiNoMR)
      : m === 'spMulti-noSFP' ? cf.map(s => s.spMultiNoSFP)
      : m === 'spSfp' ? cf.map(s => s.spSfp)
      : m === 'cnStrict13-noGZA' ? cf.map(s => s.cnNoGZA)
      : m === 'cnStrict13-noWX' ? cf.map(s => s.cnNoWX)
      : m === 'cnStrict13-noVB4' ? cf.map(s => s.cnNoVB4)
      : m === 'cnWxAlone' ? cf.map(s => s.cnWxAlone)
      : m === 'gzaCross' ? cf.map(s => s.gzaCross)
      : m === 'bk70cross-noVCP' ? cf.map(s => s.bkNoVCPcross)
      : m === 'bk70cross-noSqz' ? cf.map(s => s.bkNoSqzcross)
      : m === 'bk70cross-noVol' ? cf.map(s => s.bkNoVolcross)
      : m === 'bk70cross-noMA' ? cf.map(s => s.bkNoMAcross)
      : m === 'bk70cross-noRSI' ? cf.map(s => s.bkNoRSIcross)
      : m === 'bk70cross-noNR' ? cf.map(s => s.bkNoNRcross)
      : m === 'bk70cross-noVCPnoNR' ? cf.map(s => s.bkNoVCPNRcross)
      : m === 'bkVcp100' ? cf.map(s => s.bkVcp100)
      : m === 'bkSqz100' ? cf.map(s => s.bkSqz100)
      : m === 'bkVol150' ? cf.map(s => s.bkVol150)
      : m === 'bkMa100' ? cf.map(s => s.bkMa100)
      : m === 'bkRsiMid' ? cf.map(s => s.bkRsiMid)
      : m === 'bkNr5' ? cf.map(s => s.bkNr5)
      : m === 'mcsT3' ? cf.map(s => s.mcsT3)
      : m === 'mcsT5' ? cf.map(s => s.mcsT5)
      : m === 'mcsV12' ? cf.map(s => s.mcsV12)
      : m === 'mcsV20' ? cf.map(s => s.mcsV20)
      : m === 'spDyn3' ? cf.map(s => s.spDyn3)
      : m === 'spDyn5' ? cf.map(s => s.spDyn5)
      : m === 'mcsB' ? cf.map(s => s.mcsB)
      : m === 'mcsC' ? cf.map(s => s.mcsC)
      : m === 'bk70x' ? cf.map(s => s.bk70x)
      : m === 'bk65x' ? cf.map(s => s.bk65x)
      : m === 'bk75x' ? cf.map(s => s.bk75x)
      : m === 'bk80' ? cf.map(s => s.bk80)
      : m === 'bk70cross' ? cf.map(s => s.bk70cross)
      : m === 'bk65cross' ? cf.map(s => s.bk65cross)
      : m === 'bk75cross' ? cf.map(s => s.bk75cross)
      : m === 'fkA' ? cf.map(s => s.fkA)
      : m === 'fkB' ? cf.map(s => s.fkB)
      : m === 'fkAB' ? cf.map(s => s.fkAB)
      // 資金流試驗（2026-12-01）：日線 OHLCV 方向性資金流代理腿——全部引擎出場（BK 腿口徑），除註明外。
      : m === 'mfAD' ? cf.map(s => s.adCross)
      : m === 'mfAD-divSell' ? cf.map(s => s.adCross)
      : m === 'mfAD-divSell30' ? cf.map(s => s.adCross)
      : m === 'mfAD-divSell45' || m === 'mfAD-divSell75' || m === 'mfAD-divSellW10' || m === 'mfAD-divSellW30' ? cf.map(s => s.adCross)
      : m === 'mfOBV10' ? cf.map(s => s.obvCross10)
      : m === 'mfVWAP10' ? cf.map(s => s.vwapCross10)
      : m === 'mfCMF0' ? cf.map(s => s.cmfCross0)
      : m === 'mfMFI20' ? cf.map(s => s.mfCross20)
      : m === 'mfMFI20-A' ? cf.map(s => s.mfCross20)
      // 價格標準化試驗（2026-12-01）：MFI-vol 股數版、CMF$ 成交額加權版（有偏誤對照）。
      : m === 'mfMFIvol20' ? cf.map(s => s.mfVolCross20)
      : m === 'mfMFIvol30' ? cf.map(s => s.mfVolCross30)
      : m === 'mfMFIvol20-A' ? cf.map(s => s.mfVolCross20)
      : m === 'mfCMFamt0' ? cf.map(s => s.cmfAmtCross0)
      // 廣譜試驗（2026-12-01，線二）：最新混合版單腿（引擎出場，除註明 A 版原文出場外）。
      : m === 'sqzFire' || m === 'sqzFire-A' ? cf.map(s => s.sqzFire)
      : m === 'sqzMom' ? cf.map(s => s.sqzMom)
      : m === 'sqzMomOnly' || m === 'sqzMomOnly-A' ? cf.map(s => s.sqzMomOnly)
      : m === 'atBuy' || m === 'atBuy-A' ? cf.map(s => s.atBuy)
      : m === 'atBuy15' || m === 'atBuy15-A' ? cf.map(s => s.atBuy15)
      : m === 'atRsiBuy' || m === 'atRsiBuy-A' ? cf.map(s => s.atRsiBuy)
      : m === 'atRsiBuy15' ? cf.map(s => s.atRsiBuy15)
      : m === 'htBuy' || m === 'htBuy-A' ? cf.map(s => s.htBuy)
      : m === 'htBuy6' || m === 'htBuy6-A' ? cf.map(s => s.htBuy6)
      : m === 'hpbBuy' || m === 'hpbBuy-A' ? cf.map(s => s.hpbBuy)
      : m === 'hpbBuy15' || m === 'hpbBuy15-A' ? cf.map(s => s.hpbBuy15)
      : m === 'pbBuy' || m === 'pbBuy-A' ? cf.map(s => s.pbBuy)
      // 三套機制試驗（2026-12-01，線三）：波浪股性三腿（UP=atRsiBuy閘、RANGE=區間底、DOWN=RSI2<10 crash）。
      : m === 'regUp' || m === 'regUp-A' ? cf.map(s => s.regUpBuy)
      : m === 'regRange' || m === 'regRange-A' ? cf.map(s => s.regRangeBuy)
      : m === 'regCrash' || m === 'regCrash-A' ? cf.map(s => s.regCrashBuy)
      : m === 'regAll' || m === 'regAll-A' || m === 'regAll-ENG' ? cf.map(s => s.regBuy)
      : m === 'regNoDown' || m === 'regNoDown-A' || m === 'regNoDown-ENG' ? cf.map(s => s.regBuyNoDown)
      : null;
    if (confMode.startsWith('m1Conf')) {
      const confirm = (i: number) =>
        confMode === 'm1ConfCn' ? cf[i].wx13 >= 8
        : confMode === 'm1ConfMcs' ? cf[i].mcsScore >= 2
        : cf[i].spMultiScore >= 2;
      if (mergeRsi2BuyArr != null) mergeRsi2BuyArr = mergeRsi2BuyArr.map((b, i) => b && confirm(i));
    } else if (confMode === 'mcsAA+bk70cross') {
      // 試驗 17c：MCS-a-A 腿（原文出場，60 根棒上限）＋BK-70cross 腿（引擎出場）一齊開，
      // 加喺 M1 上面。MCS 腿行先，BK 腿用 confBuy2。
      confBuyArr = leg('mcsA-A');
      confSignal = 'CONF_MCSAA';
      confBuy2Arr = leg('bk70cross');
      confSignal2 = 'CONF_BK70CROSS';
      confSellArr = cf.map(s => s.mcsSell);
      confMaxHold = 60;
    } else if (confMode === 'mcsNoRegime+bkNoVCP') {
      // 疊加試驗 20（2026-12-01）：MCS-noRegime 腿（原文出場，總分≤-4 或 60 根棒）＋BK-noVCP 腿（引擎出場）一齊開，
      // 加喺 M1 上面。MCS 腿行先，BK 腿用 confBuy2。
      confBuyArr = leg('mcsA-A-noRegime');
      confSignal = 'CONF_MCSNOREGIME';
      confBuy2Arr = leg('bk70cross-noVCP');
      confSignal2 = 'CONF_BK70CROSSNOVCP';
      confSellArr = cf.map(s => s.mcsSell);
      confMaxHold = 60;
    } else if (confMode === 'mcsNoRegimeNoEMA+bkNoVCP') {
      // 疊加試驗 21（2026-12-01）：三重疊加——MCS-noRegimeNoEMA 腿（原文出場，scNoEMA≤-4 或 60 根棒）
      // ＋BK-noVCP 腿（引擎出場）一齊開，加喺 M1 上面。MCS 腿行先，BK 腿用 confBuy2。原版死票口徑。
      confBuyArr = leg('mcsA-A-noRegimeNoEMA');
      confSignal = 'CONF_MCSNOREGIMENOEMA';
      confBuy2Arr = leg('bk70cross-noVCP');
      confSignal2 = 'CONF_BK70CROSSNOVCP';
      confSellArr = cf.map(s => s.mcsSellNoRegimeEMA);
      confMaxHold = 60;
    } else if (confMode === 'mcsNoRegimeFixST+bkNoVCP') {
      // 疊加試驗 21 修正版對照：雙腿 MCS 腿改用正規 Supertrend（mcsScoreFixST≥+4，唔要體制），
      // 沽出 mcsScoreFixST≤-4 或 60 根棒；BK-noVCP 腿引擎出場。MCS 腿行先。
      confBuyArr = leg('mcsA-A-noRegimeFixST');
      confSignal = 'CONF_MCSNOREGIMEFIXST';
      confBuy2Arr = leg('bk70cross-noVCP');
      confSignal2 = 'CONF_BK70CROSSNOVCP';
      confSellArr = cf.map(s => s.mcsSellNoRegimeFixST);
      confMaxHold = 60;
    } else if (confMode === 'mcsNoRegimeNoEMAFixST+bkNoVCP') {
      // 疊加試驗 21 修正版對照：三重疊加改用正規 Supertrend（scNoEMAfix≥+4，唔要體制），
      // 沽出 scNoEMAfix≤-4 或 60 根棒；BK-noVCP 腿引擎出場。MCS 腿行先。
      confBuyArr = leg('mcsA-A-noRegimeNoEMAFixST');
      confSignal = 'CONF_MCSNOREGIMENOEMAFIXST';
      confBuy2Arr = leg('bk70cross-noVCP');
      confSignal2 = 'CONF_BK70CROSSNOVCP';
      confSellArr = cf.map(s => s.mcsSellNoRegimeNoEMAFixST);
      confMaxHold = 60;
    } else if (confMode === 'mcsA-A45' || confMode === 'mcsA-A75') {
      // 試驗 17c：MCS-a-A 60 日上限鄰近值——買入條件（體制＋總分≥+4＋量 1.5 倍）不變，
      // 原文賣總分≤-4 不變，只改上限 45／75 根棒。
      confBuyArr = leg('mcsA-A');
      confSignal = 'CONF_MCSAA';
      confSellArr = cf.map(s => s.mcsSell);
      confMaxHold = confMode === 'mcsA-A45' ? 45 : 75;
    } else if (confMode === 'bk70crossOsc') {
      // 試驗 18 重組 R1：BK-70cross 買要 MCS 震盪層兩票都正（WaveTrend wt1>wt2 且 StochRSI K>D），引擎出場。
      confBuyArr = cf.map(s => s.bk70cross && s.mcsOsc);
      confSignal = 'CONF_BK70OSC';
    } else if (confMode === 'mcsA-ASq') {
      // 試驗 18 重組 R2：MCS-a-A 買要 BK TTM Squeeze 著（squeeze==100），原文出場（總分≤-4 或 60 根棒）。
      confBuyArr = cf.map(s => s.mcsA && s.bkSqueeze === 100);
      confSignal = 'CONF_MCSAASQ';
      confSellArr = cf.map(s => s.mcsSell);
      confMaxHold = 60;
    } else if (confMode === 'mcsA-ARsi') {
      // 試驗 18 重組 R7：MCS-a-A 買要 RSI14 喺 BK 甜蜜區 55–70，原文出場（總分≤-4 或 60 根棒）。
      confBuyArr = cf.map(s => s.mcsA && s.bkRsiSweet);
      confSignal = 'CONF_MCSAARSI';
      confSellArr = cf.map(s => s.mcsSell);
      confMaxHold = 60;
    } else if (confMode === 'gzaCross') {
      // 試驗 18 重組 R5：CN GZA 上穿 ZJ 買，引擎出場。
      confBuyArr = cf.map(s => s.gzaCross);
      confSignal = 'CONF_GZACROSS';
    } else if (confMode === 'momRed') {
      // 試驗 18 重組 R6：Peter 動能柱綠轉紅買（kdj.ts momUpCross），引擎出場。
      confBuyArr = (kdjSeries ?? []).map(s => s.momUpCross);
      confSignal = 'CONF_MOMRED';
    } else if (confMode === 'spMr+bk70cross') {
      // 試驗 18 重組 R3：SP-MR 腿＋BK-70cross 腿一齊開，兩條腿都引擎出場；SP-MR 行先。
      confBuyArr = leg('spMr');
      confSignal = 'CONF_SPMR';
      confBuy2Arr = leg('bk70cross');
      confSignal2 = 'CONF_BK70CROSS';
    } else if (confMode === 'mcsAA+spMr') {
      // 試驗 18 重組 R4：MCS-a-A 腿（原文出場，總分≤-4 或 60 根棒）＋SP-MR 腿（引擎出場）一齊開；MCS 行先。
      confBuyArr = leg('mcsA-A');
      confSignal = 'CONF_MCSAA';
      confBuy2Arr = leg('spMr');
      confSignal2 = 'CONF_SPMR';
      confSellArr = cf.map(s => s.mcsSell);
      confMaxHold = 60;
    } else if (confMode === 'mcsNoRegimeCmfGate+bkNoVCP') {
      // 資金流試驗（2026-12-01）：雙腿 MCS 腿加資金流確認閘——MCS-noRegime 買嗰日要 CMF(20)>0（資金流入嗰日）
      // 先准買；BK-noVCP 腿不變，引擎出場。MCS 腿原文出場（總分≤-4 或 60 根棒），MCS 行先。
      confBuyArr = leg('mcsA-A-noRegime').map((b, i) => b && cf[i].cmfPos);
      confSignal = 'CONF_MCSNOREGIMECMFGATE';
      confBuy2Arr = leg('bk70cross-noVCP');
      confSignal2 = 'CONF_BK70CROSSNOVCP';
      confSellArr = cf.map(s => s.mcsSell);
      confMaxHold = 60;
    } else if (confMode === 'mfADdivSell45+bkNoVCP' || confMode === 'mfADdivSell75+bkNoVCP' || confMode === 'mfADdivSellW10+bkNoVCP' || confMode === 'mfADdivSellW30+bkNoVCP') {
      // F1 穩健性（2026-12-01）：F1 鄰近值——AD 腿買入不變（A/D 上穿 SMA20），BK 腿不變（引擎出場）；
      // 只改 AD 腿沽出：45／75 改 60 棒上限，W10／W30 改背離窗口 10／30 日（新高窗口＋MFI 滯後同改）。
      confBuyArr = leg('mfAD-divSell');
      confSignal = 'CONF_MFADDIVSELL';
      confBuy2Arr = leg('bk70cross-noVCP');
      confSignal2 = 'CONF_BK70CROSSNOVCP';
      confSellArr = cf.map(s => confMode.includes('W10') ? s.mfDivSell10 : confMode.includes('W30') ? s.mfDivSell30 : s.mfDivSell);
      confMaxHold = confMode.includes('45') ? 45 : confMode.includes('75') ? 75 : 60;
    } else if (confMode === 'mfADdivSell+bkNoVCP') {
      // 資金流試驗跟進（2026-12-01）：A/D 背離沽出腿＋BK-noVCP 腿，唔要 MCS 腿——
      // A/D 腿做 confBuy（原文出場：背離沽 mfDivSell 或 60 根棒上限），BK 腿做 confBuy2（引擎出場），A/D 行先。
      // 問：AD-divSell 贏 M1 嗰 $30.3M，加埋 BK 腿贏唔贏得過雙腿 $545,749,362？
      confBuyArr = leg('mfAD-divSell');
      confSignal = 'CONF_MFADDIVSELL';
      confBuy2Arr = leg('bk70cross-noVCP');
      confSignal2 = 'CONF_BK70CROSSNOVCP';
      confSellArr = cf.map(s => s.mfDivSell);
      confMaxHold = 60;
    } else if (confMode === 'mcsNoRegime+bkNoVCP+mfAD') {
      // 資金流試驗（2026-12-01）：最好資金流腿（A/D 上穿 SMA20）加落雙腿度——引擎只容納兩條 conf 腿，
      // 所以 A/D 腿併入 confBuy2：BK-noVCP 上穿 70 或 A/D 上穿 SMA20，邊個先到買邊個，引擎出場；
      // MCS-noRegime 腿不變（原文出場，總分≤-4 或 60 根棒），MCS 行先。腿統計上 confBuy2 係 BK＋A/D 合併腿。
      confBuyArr = leg('mcsA-A-noRegime');
      confSignal = 'CONF_MCSNOREGIME';
      confBuy2Arr = cf.map(s => s.bkNoVCPcross || s.adCross);
      confSignal2 = 'CONF_BK70CROSSNOVCP';
      confSellArr = cf.map(s => s.mcsSell);
      confMaxHold = 60;
    } else if (confMode === 'mcsNoRegime+bkNoVCP+atBuy' || confMode === 'mcsNoRegime+bkNoVCP+atRsiBuy'
      || confMode === 'mcsNoRegime+bkNoVCP+sqzMomOnly' || confMode === 'mcsNoRegime+bkNoVCP+hpbBuy15'
      || confMode === 'mcsNoRegime+bkNoVCP+htBuy6') {
      // 廣譜試驗（2026-12-01，線二）：新腿 OR 併入雙腿嘅 confBuy2（BK 腿），引擎出場；
      // MCS-noRegime 腿不變（原文出場，總分≤-4 或 60 根棒），MCS 行先。腿統計上 confBuy2 係 BK＋新腿合併腿。
      const x = confMode.endsWith('+atRsiBuy') ? cf.map(s => s.atRsiBuy)
        : confMode.endsWith('+atBuy') ? cf.map(s => s.atBuy)
        : confMode.endsWith('+sqzMomOnly') ? cf.map(s => s.sqzMomOnly)
        : confMode.endsWith('+hpbBuy15') ? cf.map(s => s.hpbBuy15)
        : cf.map(s => s.htBuy6);
      confBuyArr = leg('mcsA-A-noRegime');
      confSignal = 'CONF_MCSNOREGIME';
      confBuy2Arr = cf.map((s, i) => s.bkNoVCPcross || x[i]);
      confSignal2 = 'CONF_BK70CROSSNOVCP';
      confSellArr = cf.map(s => s.mcsSell);
      confMaxHold = 60;
    } else if (confMode === 'mfADdivSell+bkNoVCP+atBuy' || confMode === 'mfADdivSell+bkNoVCP+atRsiBuy'
      || confMode === 'mfADdivSell+bkNoVCP+sqzMomOnly' || confMode === 'mfADdivSell+bkNoVCP+hpbBuy15'
      || confMode === 'mfADdivSell+bkNoVCP+htBuy6' || confMode === 'mfADdivSell+bkNoVCP+atRsiBuy15'
      || confMode === 'mfADdivSell+bkNoVCP+atRsiBuy+sqzMomOnly') {
      // 廣譜試驗（2026-12-01，線二）：新腿 OR 併入 F1 嘅 confBuy2（BK 腿），引擎出場；
      // AD-divSell 腿不變（背離沽 mfDivSell 或 60 根棒上限），AD 行先。腿統計上 confBuy2 係 BK＋新腿合併腿。
      // 跟進：atRsiBuy+sqzMomOnly 兩條新腿一齊 OR 入去；atRsiBuy15 係 RSI 版 coeff 1.5 鄰近值。
      const x = confMode.endsWith('+atRsiBuy+sqzMomOnly') ? cf.map(s => s.atRsiBuy || s.sqzMomOnly)
        : confMode.endsWith('+atRsiBuy15') ? cf.map(s => s.atRsiBuy15)
        : confMode.endsWith('+atRsiBuy') ? cf.map(s => s.atRsiBuy)
        : confMode.endsWith('+atBuy') ? cf.map(s => s.atBuy)
        : confMode.endsWith('+sqzMomOnly') ? cf.map(s => s.sqzMomOnly)
        : confMode.endsWith('+hpbBuy15') ? cf.map(s => s.hpbBuy15)
        : cf.map(s => s.htBuy6);
      confBuyArr = leg('mfAD-divSell');
      confSignal = 'CONF_MFADDIVSELL';
      confBuy2Arr = cf.map((s, i) => s.bkNoVCPcross || x[i]);
      confSignal2 = 'CONF_BK70CROSSNOVCP';
      confSellArr = cf.map(s => s.mfDivSell);
      confMaxHold = 60;
    } else if (confMode === 'mfADdivSell+bkNoVCP+atRsiBuy+trBounceRsi10'
      || confMode === 'mfADdivSell+bkNoVCP+atRsiBuy+trBounceRsi14'
      || confMode === 'mfADdivSell+bkNoVCP+atRsiBuy+rgBounce3new') {
      // 試驗 27（2026-12-02）：試驗 26 浪腿疊落最強 F1+atRsiBuy 度，推 7/8——pivot 腿對 M1 嗰陣 TSLA 係贏嘅
      // （trBounceRsi10 TSLA +$798,590、trBounceRsi14 +$286,522），而 F1+atRsiBuy 唯一實質輸家就係 TSLA -$3,620,268。
      // 浪腿 OR 併入 confBuy2（BK＋AT＋浪腿，引擎出場），AD-divSell 腿不變（背離沽 mfDivSell 或 60 根棒上限），AD 行先。
      const y = confMode.endsWith('+trBounceRsi10') ? cf.map(s => s.trBounceRsi10)
        : confMode.endsWith('+trBounceRsi14') ? cf.map(s => s.trBounceRsi14)
        : cf.map(s => s.rgBounce3new);
      confBuyArr = leg('mfAD-divSell');
      confSignal = 'CONF_MFADDIVSELL';
      confBuy2Arr = cf.map((s, i) => s.bkNoVCPcross || s.atRsiBuy || y[i]);
      confSignal2 = 'CONF_BK70CROSSNOVCP';
      confSellArr = cf.map(s => s.mfDivSell);
      confMaxHold = 60;
    } else if (confMode === 'atRsiBuy-A+bkAd') {
      // 廣譜試驗（2026-12-01，線二）跟進：AT-RSI A 版做 confBuy（原文出場，60 根棒上限），
      // confBuy2 = BK-noVCP 或 A/D 上穿 SMA20（引擎出場），加喺 M1 上面，唔要 MCS 腿。
      // AD 腿呢度行引擎出場（唔係 F1 嘅背離沽），係為咗保住 AT-A 嘅原文沽出而付出嘅代價，對照用。
      confBuyArr = leg('atRsiBuy-A');
      confSignal = 'CONF_ATRSIBUYA';
      confBuy2Arr = cf.map(s => s.bkNoVCPcross || s.adCross);
      confSignal2 = 'CONF_BK70CROSSNOVCP';
      confSellArr = cf.map(s => s.atRsiSell);
      confMaxHold = 60;
    } else if (confMode === 'atRsiBuy-A+bkNoVCP' || confMode === 'atBuy-A+bkNoVCP'
      || confMode === 'sqzMomOnly-A+bkNoVCP' || confMode === 'htBuy6-A+bkNoVCP') {
      // 廣譜試驗（2026-12-01，線二）：A 版新腿（原文出場，60 根棒上限）做 confBuy，BK-noVCP 腿做 confBuy2（引擎出場），
      // 加喺 M1 上面，唔要 MCS 腿。A 版腿唔可以直接 OR 入引擎出場嘅 BK 腿——原文沽出會俾引擎出場搶走。
      const base = confMode.split('+')[0];
      confBuyArr = leg(base);
      confSignal = 'CONF_' + base.toUpperCase().replace(/[^A-Z0-9]/g, '');
      confBuy2Arr = leg('bk70cross-noVCP');
      confSignal2 = 'CONF_BK70CROSSNOVCP';
      confSellArr = base === 'atRsiBuy-A' ? cf.map(s => s.atRsiSell)
        : base === 'atBuy-A' ? cf.map(s => s.atSell)
        : base === 'sqzMomOnly-A' ? cf.map(s => s.sqzSell)
        : cf.map(s => s.htSell6);
      confMaxHold = 60;
    } else if (confMode === 'regUpA+rangeEng') {
      // 三套機制跟進：UP 腿做 confBuy（原文沽出，AT 跌穿＋60 上限），RANGE 腿做 confBuy2（引擎出場）。
      // 驗證 regAll-A／regNoDown-A 慘敗係咪因為三腿共用一條沽出 OR 陣列（邊條腿嘅沽出都斬倉，中位持有跌到 3–4 日），
      // 而唔係股性分法本身唔得。
      confBuyArr = leg('regUp-A');
      confSignal = 'CONF_REGUPA';
      confBuy2Arr = leg('regRange');
      confSignal2 = 'CONF_REGRANGE';
      confSellArr = cf.map(s => s.atRsiSell);
      confMaxHold = 60;
    } else if (confMode === 'regUp-A' || confMode === 'regRange-A' || confMode === 'regCrash-A'
      || confMode === 'regAll-A' || confMode === 'regNoDown-A'
      || confMode === 'regAll-ENG' || confMode === 'regNoDown-ENG') {
      // 三套機制試驗（2026-12-01，線三）：三腿／單腿加喺 M1 上面。A 版原文沽出（逐腿沽出 OR＋上限），
      // ENG 版引擎出場。注意 TS 引擎得一個 confMaxHold：合併版上限一律 60（RANGE／DOWN 腿喺 Python
      // 獨立版係逐腿上限 30／10，呢度用 60 做後備，沽出主要靠逐腿沽出 OR；差異見報告）。
      confBuyArr = leg(confMode);
      confSignal = 'CONF_' + confMode.toUpperCase().replace(/[^A-Z0-9]/g, '');
      if (confMode === 'regUp-A') { confSellArr = cf.map(s => s.atRsiSell); confMaxHold = 60; }
      else if (confMode === 'regRange-A') { confSellArr = cf.map(s => s.regRangeSell); confMaxHold = 30; }
      else if (confMode === 'regCrash-A') { confSellArr = cf.map(s => s.regCrashSell); confMaxHold = 10; }
      else if (confMode === 'regAll-A') { confSellArr = cf.map(s => s.regSell); confMaxHold = 60; }
      else if (confMode === 'regNoDown-A') { confSellArr = cf.map(s => s.regSellNoDown); confMaxHold = 60; }
    } else if (confMode === 'mcsNoRegime+bkNoVCP+regAll' || confMode === 'mcsNoRegime+bkNoVCP+regNoDown') {
      // 三套機制疊雙腿：MCS 腿不變（原文出場），三腿 OR 併入 BK 腿（引擎出場），MCS 行先。
      confBuyArr = leg('mcsA-A-noRegime');
      confSignal = 'CONF_MCSNOREGIME';
      confBuy2Arr = cf.map(s => s.bkNoVCPcross || (confMode.endsWith('+regAll') ? s.regBuy : s.regBuyNoDown));
      confSignal2 = 'CONF_BK70CROSSNOVCP';
      confSellArr = cf.map(s => s.mcsSell);
      confMaxHold = 60;
    } else if (confMode === 'mfADdivSell+bkNoVCP+regAll' || confMode === 'mfADdivSell+bkNoVCP+regNoDown') {
      // 三套機制疊 F1：A/D 腿不變（背離沽），三腿 OR 併入 BK 腿（引擎出場），AD 行先。
      confBuyArr = leg('mfAD-divSell');
      confSignal = 'CONF_MFADDIVSELL';
      confBuy2Arr = cf.map(s => s.bkNoVCPcross || (confMode.endsWith('+regAll') ? s.regBuy : s.regBuyNoDown));
      confSignal2 = 'CONF_BK70CROSSNOVCP';
      confSellArr = cf.map(s => s.mfDivSell);
      confMaxHold = 60;
    } else if (confMode === 'f1atGateBk' || confMode === 'f1atGateBoth' || confMode === 'f1atGateBkState') {
      // F1 推 7/8 診斷（2026-12-01）：AT 做確認閘。f1atGateBk 只閘 BK 腿（BK 買嗰日要收市企喺 AT 線之上，
      // AT 買唔閘）；f1atGateBoth 兩條腿一齊閘；f1atGateBkState 用 AT 狀態（上次交叉之後）閘 BK 腿。
      // AD 腿不變（背離沽），AD 行先。只係診斷，唔係承諾。
      confBuyArr = leg('mfAD-divSell');
      confSignal = 'CONF_MFADDIVSELL';
      confBuy2Arr = confMode === 'f1atGateBk' ? cf.map(s => (s.bkNoVCPcross && s.atRsiUp) || s.atRsiBuy)
        : confMode === 'f1atGateBoth' ? cf.map(s => (s.bkNoVCPcross || s.atRsiBuy) && s.atRsiUp)
        : cf.map(s => (s.bkNoVCPcross && s.atRsiState === 1) || s.atRsiBuy);
      confSignal2 = 'CONF_BK70CROSSNOVCP';
      confSellArr = cf.map(s => s.mfDivSell);
      confMaxHold = 60;
    } else if (confMode === 'orBk' || confMode === 'orDivSell' || confMode === 'orDivSellBk' || confMode === 'orAt') {
      // F1 推 7/8（2026-12-01）：OR 腿（mcsT5orV20，廣譜最好 8/8）做主腿，加 BK 腿／背離沽出／AT 腿。
      // orBk：主腿 OR（MCS 原文出場），第二腿 BK（引擎出場）；orDivSell：主腿 OR，沽出改背離沽（60 上限）；
      // orDivSellBk：主腿 OR 背離沽＋第二腿 BK；orAt：主腿 OR＋第二腿 AT（引擎出場）。
      confBuyArr = leg('mcsT5orV20');
      confSignal = 'CONF_MCST5ORV20';
      if (confMode === 'orBk' || confMode === 'orDivSellBk') { confBuy2Arr = leg('bk70cross-noVCP'); confSignal2 = 'CONF_BK70CROSSNOVCP'; }
      if (confMode === 'orAt') { confBuy2Arr = cf.map(s => s.atRsiBuy); confSignal2 = 'CONF_ATRSIBUY'; }
      confSellArr = (confMode === 'orDivSell' || confMode === 'orDivSellBk') ? cf.map(s => s.mfDivSell) : cf.map(s => s.mcsSell);
      confMaxHold = 60;
    } else if (confMode === 'dyn20-A' || confMode === 'dyn50-A' || confMode === 'dynWk-A' || confMode === 'dynSwing-A' || confMode === 'dynAt-A') {
      // 動態切換三套（2026-12-01，Peter 補充）：股性按時間切換，唔係靜態貼標籤。UP 腿=atRsiBuy（只喺而家係 UP 先買），
      // RANGE 腿=區間底（只喺而家係 RANGE 先買），DOWN 唔買；沽出=AT 跌穿或區間頂／RSI>65，60 根棒上限。
      // dyn20／50 用 20／50 日 HH／HL；dynWk 用週線（近 10 週 vs 再前 10 週）；dynSwing 用 2 棒確認 pivot 拐點；
      // dynAt 用 AT 線本身做切換訊號（AT 升=UP，AT 跌=RANGE 腿）。
      const k = confMode === 'dyn20-A' ? '20' : confMode === 'dyn50-A' ? '50' : confMode === 'dynWk-A' ? 'Wk' : confMode === 'dynSwing-A' ? 'Swing' : 'At';
      confBuyArr = cf.map(s => (k === '20' ? s.dyn20Buy : k === '50' ? s.dyn50Buy : k === 'Wk' ? s.dynWkBuy : k === 'Swing' ? s.dynSwingBuy : s.dynAtBuy));
      confSignal = 'CONF_DYN' + k.toUpperCase();
      confSellArr = cf.map(s => (k === '20' ? s.dyn20Sell : k === '50' ? s.dyn50Sell : k === 'Wk' ? s.dynWkSell : k === 'Swing' ? s.dynSwingSell : s.dynAtSell));
      confMaxHold = 60;
    } else if (confMode === 'f1dyn20' || confMode === 'f1dyn50') {
      // 動態腿疊 F1：AD 腿不變（背離沽），動態腿 OR 併入 BK 腿（引擎出場），AD 行先。
      confBuyArr = leg('mfAD-divSell');
      confSignal = 'CONF_MFADDIVSELL';
      confBuy2Arr = cf.map(s => s.bkNoVCPcross || (confMode === 'f1dyn20' ? s.dyn20Buy : s.dyn50Buy));
      confSignal2 = 'CONF_BK70CROSSNOVCP';
      confSellArr = cf.map(s => s.mfDivSell);
      confMaxHold = 60;
    } else if (confMode === 'wvRangeVol' || confMode === 'wvRange' || confMode === 'wvPullVol' || confMode === 'wvPull' || confMode === 'wvRev2' || confMode === 'wvCrSell2' || confMode === 'wvCrSellVolDiv') {
      // 浪頂／浪底上限試驗（2026-12-01）：浪頂／浪底沽出陣列版，加喺 M1 上面。wvRange／wvRangeVol：
      // 橫行區間底買、升到 100 日頂×0.98 沽，上限 30；wvPull／wvPullVol：升浪回調到上次浪底買、
      // 升到上次浪頂×0.98 沽，上限 60；wvRev2：跌浪反彈升穿上次浪低×1.05 買、跌返上次浪低×0.98 沽，
      // 上限 60；wvCrSell2／wvCrSellVolDiv：跌浪 RSI2<10 買，沽用上次浪低×1.02／＋量縮＋MFI 背離，上限 60。
      // 短 T 版（TP3／TP5／H3／H5）引擎唔支援逐腿 TP，唔可以直接套入，見報告。
      confBuyArr = confMode.startsWith('wvRange') ? cf.map(s => confMode === 'wvRangeVol' ? s.wvRangeBuyVol : s.wvRangeBuy)
        : confMode.startsWith('wvPull') ? cf.map(s => confMode === 'wvPullVol' ? s.wvPullBuyVol : s.wvPullBuy)
        : confMode === 'wvRev2' ? cf.map(s => s.wvRevBuy2) : leg('regCrash-A');
      confSignal = confMode === 'wvRangeVol' ? 'CONF_WVRANGEVOL' : confMode === 'wvRange' ? 'CONF_WVRANGE'
        : confMode === 'wvPullVol' ? 'CONF_WVPULLVOL' : confMode === 'wvPull' ? 'CONF_WVPULL'
        : confMode === 'wvRev2' ? 'CONF_WVREV2' : 'CONF_REGCRASH';
      if (confMode.startsWith('wvRange')) { confSellArr = cf.map(s => s.wvRangeSell); confMaxHold = 30; }
      else if (confMode.startsWith('wvPull')) { confSellArr = cf.map(s => s.wvPullSell); confMaxHold = 60; }
      else if (confMode === 'wvRev2') { confSellArr = cf.map(s => s.wvRevSell); confMaxHold = 60; }
      else { confSellArr = cf.map(s => confMode === 'wvCrSell2' ? s.wvCrSell2 : s.wvCrSellVolDiv); confMaxHold = 60; }
    } else if (confMode === 'f1wvRangeVol' || confMode === 'f1wvPullVol') {
      // 浪頂／浪底腿疊 F1：AD 腿不變（背離沽），浪腿 OR 併入 BK 腿（引擎出場），AD 行先。
      confBuyArr = leg('mfAD-divSell');
      confSignal = 'CONF_MFADDIVSELL';
      confBuy2Arr = cf.map(s => s.bkNoVCPcross || (confMode === 'f1wvRangeVol' ? s.wvRangeBuyVol : s.wvPullBuyVol));
      confSignal2 = 'CONF_BK70CROSSNOVCP';
      confSellArr = cf.map(s => s.mfDivSell);
      confMaxHold = 60;
    } else if (confMode === 'rgBounce3new' || confMode === 'rgBounce3' || confMode === 'rgBounce3Vol' || confMode === 'rgFlat'
      || confMode === 'trBounceRsi10' || confMode === 'trBounceRsi14') {
      // 跌落浪低反彈重分做橫行區（2026-12-01，試驗 25，Peter 糾正）：跌落新低之後反彈守得住浪底係橫行區，
      // 破低先係跌浪繼續。可交易版只用截至當日收市數據：反彈確認（由浪底彈起 +3%）／第二次觸底（浪底打平）。
      // 沽用橫行區間頂（100 日頂×0.98），上限 30。短 T 版（TP3／TP5）引擎唔支援逐腿 TP，唔可以直接套入。
      // 試驗 26（逐個浪底規律）：trBounceRsi10／trBounceRsi14=反彈確認＋pivot 日 RSI2<10／RSI14 喺 [30.2, 38.8] 內。
      confBuyArr = cf.map(s => confMode === 'rgBounce3new' ? s.rgBounce3new : confMode === 'rgBounce3' ? s.rgBounce3
        : confMode === 'rgBounce3Vol' ? s.rgBounce3Vol : confMode === 'rgFlat' ? s.rgFlatBuy
        : confMode === 'trBounceRsi10' ? s.trBounceRsi10 : s.trBounceRsi14);
      confSignal = 'CONF_' + confMode.toUpperCase().replace(/[^A-Z0-9]/g, '');
      confSellArr = cf.map(s => s.wvRangeSell); confMaxHold = 30;
    } else if (confMode === 'f1rgBounce3new') {
      // F1 疊反彈確認腿：AD 腿不變（背離沽），反彈確認腿 OR 併入 BK 腿（引擎出場），AD 行先。
      confBuyArr = leg('mfAD-divSell');
      confSignal = 'CONF_MFADDIVSELL';
      confBuy2Arr = cf.map(s => s.bkNoVCPcross || s.rgBounce3new);
      confSignal2 = 'CONF_BK70CROSSNOVCP';
      confSellArr = cf.map(s => s.mfDivSell);
      confMaxHold = 60;
    } else if (confMode === 'f1trBounceRsi10') {
      // 試驗 26：F1 疊 pivot-RSI2<10 反彈確認腿，OR 併入 BK 腿（引擎出場），AD 行先。
      confBuyArr = leg('mfAD-divSell');
      confSignal = 'CONF_MFADDIVSELL';
      confBuy2Arr = cf.map(s => s.bkNoVCPcross || s.trBounceRsi10);
      confSignal2 = 'CONF_BK70CROSSNOVCP';
      confSellArr = cf.map(s => s.mfDivSell);
      confMaxHold = 60;
    } else if (confMode === 'srBrkUpRet1') {
      // 試驗 28 鄰近值：升穿 swing 高×1.01 買、返返 swing 高之下沽，上限 60（獨立計最好：$5,498,337，8/8）。
      confBuyArr = cf.map(s => s.srBrkUp1);
      confSignal = 'CONF_SRBRKUPRET1';
      confSellArr = cf.map(s => s.srBrkUpSell); confMaxHold = 60;
    } else if (confMode === 'srBrkUpRet' || confMode === 'srBrkUpH10' || confMode === 'srBrk100H10'
      || confMode === 'srRangeBotTop' || confMode === 'srSupRes98' || confMode === 'srSup2Res98'
      || confMode === 'srFakeDnH10' || confMode === 'srBrkFakeSell') {
      // 支撐／阻力線（2026-12-02，試驗 28）：獨立腿。TP 版（TP3／TP5）引擎唔支援逐腿 TP，唔可以直接套入，
      // 只套入得上限版／沽出陣列版：srBrkUpRet 用返落 swing 高之下沽（上限 30）；H10 版只靠 10 根棒上限；
      // srRangeBotTop 買 100 日低 ±2%、沽 100 日頂×0.98（上限 30）；srSupRes98 買 swing 低 ±5%、沽 swing 高×0.98。
      confBuyArr = confMode === 'srBrkUpRet' || confMode === 'srBrkUpH10' || confMode === 'srBrkFakeSell' ? cf.map(s => s.srBrkUp)
        : confMode === 'srBrk100H10' ? cf.map(s => s.srBrk100)
        : confMode === 'srRangeBotTop' ? cf.map(s => s.srSup100_2)
        : confMode === 'srFakeDnH10' ? cf.map(s => s.srFakeDnBuy)
        : confMode === 'srSup2Res98' ? cf.map(s => s.srSup2) : cf.map(s => s.srSup5);
      confSignal = 'CONF_' + confMode.toUpperCase().replace(/[^A-Z0-9]/g, '');
      if (confMode === 'srBrkUpRet') { confSellArr = cf.map(s => s.srBrkUpSell); confMaxHold = 30; }
      else if (confMode === 'srBrkFakeSell') { confSellArr = cf.map(s => s.srFakeUpSell); confMaxHold = 10; }
      else if (confMode === 'srRangeBotTop') { confSellArr = cf.map(s => s.wvRangeSell); confMaxHold = 30; }
      else if (confMode === 'srSupRes98' || confMode === 'srSup2Res98') { confSellArr = cf.map(s => s.srResSell98); confMaxHold = 30; }
      else confMaxHold = 10;
    } else if (confMode === 'rg29Leg1' || confMode === 'rg29Rebuy' || confMode === 'rg29ToL2') {
      // 試驗 29：區間線兩段玩法套入。Leg1（低位買→第一線沽）同試驗 28 srSupRes98 同一買賣，
      // 預期 M1 總數同佢一字不差；rg29Rebuy（升穿再買）沽返落線下，上限 30；rg29ToL2（跳過第一線、
      // 揸到第二線先沽）引擎凍結唔到每筆 L2，用動態 100 日頂×0.98（wvRangeSell）做近似，上限 60——
      // 動態頂會隨新高上移，比獨立版凍結 L2 難觸發，數字唔會同獨立版一樣，只係近似。
      confBuyArr = confMode === 'rg29Rebuy' ? cf.map(s => s.rg29Rebuy) : cf.map(s => s.srSup5);
      confSignal = 'CONF_' + confMode.toUpperCase().replace(/[^A-Z0-9]/g, '');
      if (confMode === 'rg29Leg1') { confSellArr = cf.map(s => s.srResSell98); confMaxHold = 30; }
      else if (confMode === 'rg29Rebuy') { confSellArr = cf.map(s => s.srBrkUpSell); confMaxHold = 30; }
      else { confSellArr = cf.map(s => s.wvRangeSell); confMaxHold = 60; }
    } else if (confMode === 'rg29Full') {
      // 試驗 29 完整兩段：Leg1 做主腿（第一線沽），再買做第二腿（引擎出場）。
      confBuyArr = cf.map(s => s.srSup5);
      confSignal = 'CONF_RG29LEG1';
      confSellArr = cf.map(s => s.srResSell98); confMaxHold = 30;
      confBuy2Arr = cf.map(s => s.rg29Rebuy);
      confSignal2 = 'CONF_RG29REBUY';
    } else if (confMode === 'rg30Merge') {
      // 試驗 30 合併版套入近似：Leg1 低位買（srSup5）＋動態第二線沽（100 日頂×0.98，wvRangeSell，
      // 上限 60）——引擎凍結唔到每筆凍結 L2，動態頂會隨新高上移，唔係獨立版原樣；Leg2 再買
      // （rg29Rebuy）做 confBuy2，行引擎出場（唔係獨立版凍結跌返線下沽）。兩個都係近似，要講明。
      confBuyArr = cf.map(s => s.srSup5);
      confSignal = 'CONF_RG30MERGE';
      confSellArr = cf.map(s => s.wvRangeSell); confMaxHold = 60;
      confBuy2Arr = cf.map(s => s.rg29Rebuy);
      confSignal2 = 'CONF_RG29REBUY';
    } else if (confMode === 'rg30Rebuy98' || confMode === 'rg30RebuyC2') {
      // 試驗 30 假突破處理套入：再買腿單獨套入。98 版沽出係動態 swing 高×0.98（srBrkUpSell98），
      // 唔係獨立版凍結 L1×0.98；C2 版買入係確認 2 日再買（rg30RebuyC2），沽出動態跌返線下。
      confBuyArr = cf.map(s => confMode === 'rg30RebuyC2' ? s.rg30RebuyC2 : s.rg29Rebuy);
      confSignal = 'CONF_' + confMode.toUpperCase().replace(/[^A-Z0-9]/g, '');
      confSellArr = cf.map(s => confMode === 'rg30Rebuy98' ? s.srBrkUpSell98 : s.srBrkUpSell);
      confMaxHold = 30;
    } else if (confMode === 'mfADdivSell+bkNoVCP+atRsiBuy+rg30RebuyC2') {
      // 試驗 30：確認 2 日再買腿疊落最強 F1+atRsiBuy，OR 併入 BK＋AT 腿（引擎＋mfDivSell 出場，上限 60）。
      confBuyArr = leg('mfAD-divSell');
      confSignal = 'CONF_MFADDIVSELL';
      confBuy2Arr = cf.map((s, i) => s.bkNoVCPcross || s.atRsiBuy || s.rg30RebuyC2);
      confSignal2 = 'CONF_BK70CROSSNOVCP';
      confSellArr = cf.map(s => s.mfDivSell);
      confMaxHold = 60;
    } else if (confMode === 'mfADdivSell+bkNoVCP+atRsiBuy+rg29Rebuy') {
      // 試驗 29：再買腿疊落最強 F1+atRsiBuy，OR 併入 BK＋AT 腿（引擎＋mfDivSell 出場，上限 60）。
      confBuyArr = leg('mfAD-divSell');
      confSignal = 'CONF_MFADDIVSELL';
      confBuy2Arr = cf.map((s, i) => s.bkNoVCPcross || s.atRsiBuy || s.rg29Rebuy);
      confSignal2 = 'CONF_BK70CROSSNOVCP';
      confSellArr = cf.map(s => s.mfDivSell);
      confMaxHold = 60;
    } else if (confMode === 'mfADdivSell+bkNoVCP+atRsiBuy+srBrkUp1') {
      // 試驗 28 鄰近值：thr1 升穿腿疊落 F1+atRsiBuy。
      confBuyArr = leg('mfAD-divSell');
      confSignal = 'CONF_MFADDIVSELL';
      confBuy2Arr = cf.map(s => s.bkNoVCPcross || s.atRsiBuy || s.srBrkUp1);
      confSignal2 = 'CONF_BK70CROSSNOVCP';
      confSellArr = cf.map(s => s.mfDivSell);
      confMaxHold = 60;
    } else if (confMode === 'mfADdivSell+bkNoVCP+atRsiBuy+srBrkUp'
      || confMode === 'mfADdivSell+bkNoVCP+atRsiBuy+srBrk100'
      || confMode === 'mfADdivSell+bkNoVCP+atRsiBuy+srRangeBot'
      || confMode === 'mfADdivSell+bkNoVCP+atRsiBuy+srSup5'
      || confMode === 'mfADdivSell+bkNoVCP+atRsiBuy+srFakeDn') {
      // 試驗 28：支撐／阻力腿疊落最強 F1+atRsiBuy 度，OR 併入 BK＋AT 腿（引擎＋mfDivSell 出場，上限 60）。
      // 注意：疊入版沽出唔係獨立版嘅 srBrkUpSell／wvRangeSell，而係 F1 嘅 mfDivSell＋引擎，TP 版更加套入唔到。
      confBuyArr = leg('mfAD-divSell');
      confSignal = 'CONF_MFADDIVSELL';
      const y = confMode.endsWith('+srBrkUp') ? cf.map(s => s.srBrkUp)
        : confMode.endsWith('+srBrk100') ? cf.map(s => s.srBrk100)
        : confMode.endsWith('+srRangeBot') ? cf.map(s => s.srSup100_2)
        : confMode.endsWith('+srSup5') ? cf.map(s => s.srSup5)
        : cf.map(s => s.srFakeDnBuy);
      confBuy2Arr = cf.map((s, i) => s.bkNoVCPcross || s.atRsiBuy || y[i]);
      confSignal2 = 'CONF_BK70CROSSNOVCP';
      confSellArr = cf.map(s => s.mfDivSell);
      confMaxHold = 60;
    } else if (confMode === 'tlBrkMAX30' || confMode === 'tlBrkMAX30Eng'
      || confMode === 'tlBrk3Ret' || confMode === 'tlBrk3RetEng'
      || confMode === 'dcBrkMAX30' || confMode === 'dcBrkMAX30Eng'
      || confMode === 'bbBrkUpMid' || confMode === 'bbBrkUpMidEng'
      || confMode === 'kcBrkUpMid15' || confMode === 'kcBrkUpMid15Eng'
      || confMode === 'kcBrkUpMid' || confMode === 'kcBrkUpMidEng') {
      // 試驗 32：走勢線／Donchian／布林帶／Keltner 升穿腿套入 M1。
      // MAX30 版：買入後 30 根棒上限，冇原文沽出陣列（獨立版 tlBrkMAX30／dcBrkMAX30 口徑）；
      // Ret／Mid 版：原文沽出（tlBrk3Ret 跌返 3 點回歸線之下；bb／kc 跌返中軌之下），上限 30；
      // Eng 版：同一買入、引擎出場（confMaxHold=0、冇沽出陣列），做對照睇原文沽出係咪真係好過引擎出場。
      // dcBrkRet「跌返 Donchian 上軌沽」係陷阱（上軌每日更新），唔用。TP 版（dcBrkTP5／bbBrkUpTP5）
      // 引擎做唔到逐腿止賺，唔可以直接套入，見報告。
      confBuyArr = confMode.startsWith('tlBrkMAX30') ? cf.map(s => s.ch32TlBrk)
        : confMode.startsWith('tlBrk3Ret') ? cf.map(s => s.ch32TlBrk3)
        : confMode.startsWith('dcBrkMAX30') ? cf.map(s => s.ch32DcBrk)
        : confMode.startsWith('bbBrkUpMid') ? cf.map(s => s.ch32BbBrkUp)
        : confMode.startsWith('kcBrkUpMid15') ? cf.map(s => s.ch32KcBrkUp15)
        : cf.map(s => s.ch32KcBrkUp);
      confSignal = 'CONF_' + confMode.toUpperCase().replace(/[^A-Z0-9]/g, '');
      if (confMode === 'tlBrk3Ret') { confSellArr = cf.map(s => s.ch32TlSell3); confMaxHold = 30; }
      else if (confMode === 'bbBrkUpMid') { confSellArr = cf.map(s => s.ch32BbMidSell); confMaxHold = 30; }
      else if (confMode === 'kcBrkUpMid15' || confMode === 'kcBrkUpMid') { confSellArr = cf.map(s => s.ch32KcMidSell); confMaxHold = 30; }
      else if (confMode === 'tlBrkMAX30' || confMode === 'dcBrkMAX30') { confMaxHold = 30; }
      // Eng 版：confMaxHold 維持 0、confSellArr 維持 null，行引擎出場。
    } else if (confMode === 'mfADdivSell+bkNoVCP+atRsiBuy+bbBrkUpMid'
      || confMode === 'mfADdivSell+bkNoVCP+atRsiBuy+tlBrk3Ret'
      || confMode === 'mfADdivSell+bkNoVCP+atRsiBuy+kcBrkUpMid15') {
      // 試驗 32：最好嗰兩條腿疊落最強 F1+atRsiBuy，OR 併入 BK＋AT 腿（引擎＋mfDivSell 出場，上限 60）。
      // 注意：疊入版沽出唔係獨立版嘅跌返中軌／跌返線下，而係 F1 嘅 mfDivSell＋引擎，TP 版更加套入唔到。
      // 跟進：M1 贏家係 kcBrkUpMid15（7/8，四關全過），補跑埋佢疊 F1AT。
      confBuyArr = leg('mfAD-divSell');
      confSignal = 'CONF_MFADDIVSELL';
      const y = confMode.endsWith('+bbBrkUpMid') ? cf.map(s => s.ch32BbBrkUp)
        : confMode.endsWith('+tlBrk3Ret') ? cf.map(s => s.ch32TlBrk3) : cf.map(s => s.ch32KcBrkUp15);
      confBuy2Arr = cf.map((s, i) => s.bkNoVCPcross || s.atRsiBuy || y[i]);
      confSignal2 = 'CONF_BK70CROSSNOVCP';
      confSellArr = cf.map(s => s.mfDivSell);
      confMaxHold = 60;
    } else if (confMode === 'crH20' || confMode === 'crH10' || confMode === 'crDeep30H10' || confMode === 'crConf10') {
      // 大跌反彈跟進（2026-12-01）：跌浪反彈腿做主腿，加喺 M1 上面。crH20／H10：RSI2<10＋DOWN 買（現成 regCrashBuy），
      // 冇沽出陣列，只靠上限 20／10 根棒；crDeep30H10：跌 30%＋DOWN 買，上限 10；crConf10：跌浪＋上穿 MA10 買，
      // 跌穿 MA10 沽，上限 20。止賺／止蝕版（TP5／TP5stop5）引擎唔支援逐腿 TP，唔可以直接套入，見報告。
      confBuyArr = confMode === 'crDeep30H10' ? cf.map(s => s.crDeep30Buy)
        : confMode === 'crConf10' ? cf.map(s => s.crConf10Buy) : leg('regCrash-A');
      confSignal = confMode === 'crDeep30H10' ? 'CONF_CRDEEP30' : confMode === 'crConf10' ? 'CONF_CRCONF10' : 'CONF_REGCRASH';
      if (confMode === 'crConf10') confSellArr = cf.map(s => s.crConf10Sell);
      confMaxHold = confMode === 'crH10' || confMode === 'crDeep30H10' ? 10 : 20;
    } else if (confMode === 'f1crH20' || confMode === 'f1crDeep30') {
      // 大跌反彈腿疊 F1：AD 腿不變（背離沽），反彈腿 OR 併入 BK 腿（引擎出場），AD 行先。
      confBuyArr = leg('mfAD-divSell');
      confSignal = 'CONF_MFADDIVSELL';
      confBuy2Arr = cf.map(s => s.bkNoVCPcross || (confMode === 'f1crH20' ? s.regCrashBuy : s.crDeep30Buy));
      confSignal2 = 'CONF_BK70CROSSNOVCP';
      confSellArr = cf.map(s => s.mfDivSell);
      confMaxHold = 60;
    } else {
      confBuyArr = leg(confMode);
      confSignal = 'CONF_' + confMode.toUpperCase().replace(/[^A-Z0-9]/g, '');
      // 試驗 17b：mcsA-A 腿原文出場陣列（總分≤-4），60 根棒上限。
      // 調閾值試驗 18：mcsT3／mcsT5／mcsV12／mcsV20 四格同樣係 MCS-a-A 腿（只改買入閾值），
      // 沽出一字不差——總分≤-4 或 60 根棒上限，引擎出場對呢條腿唔適用。
      if (confMode === 'mcsA-A' || confMode === 'mcsT3' || confMode === 'mcsT5' || confMode === 'mcsV12' || confMode === 'mcsV20') { confSellArr = cf.map(s => s.mcsSell); confMaxHold = 60; }
      // 疊加試驗 20：mcsA-A-noRegimeT5／mcsT5V20／mcsT5orV20 沽出用原文總分≤-4 或 60 根棒；
      // mcsA-A-noRegimeNoEMA 沽出用剔除後總分（scNoEMA）≤-4 或 60 根棒。
      if (confMode === 'mcsA-A-noRegimeT5' || confMode === 'mcsT5V20' || confMode === 'mcsT5orV20') { confSellArr = cf.map(s => s.mcsSell); confMaxHold = 60; }
      if (confMode === 'mcsA-A-noRegimeNoEMA') { confSellArr = cf.map(s => s.mcsSellNoRegimeEMA); confMaxHold = 60; }
      // 消融試驗 19 修正版對照：mcsA-A-fixST 用正規 Supertrend 總分沽出（≤-4 或 60 根棒上限）。
      if (confMode === 'mcsA-A-fixST') { confSellArr = cf.map(s => s.mcsSellFixST); confMaxHold = 60; }
      // 資金流試驗（2026-12-01）：MFI 腿原文出場（MFI 跌穿 80 或 60 根棒上限）；
      // A/D 腿背離沽出對照（收市創 20 日新高但 MFI 低過 20 日前，或 60 根棒上限）——
      // 之前所有提早沽都輸，呢格係對照，睇下資金流背離沽係咪一樣輸。
      if (confMode === 'mfMFI20-A') { confSellArr = cf.map(s => s.mfiSell80); confMaxHold = 60; }
      if (confMode === 'mfAD-divSell') { confSellArr = cf.map(s => s.mfDivSell); confMaxHold = 60; }
      // 資金流試驗跟進：A/D 背離沽出腿 30 根棒上限鄰近值——買入／背離沽出不變，只改上限 60→30。
      if (confMode === 'mfAD-divSell30') { confSellArr = cf.map(s => s.mfDivSell); confMaxHold = 30; }
      // F1 穩健性（2026-12-01）：單腿鄰近值——45／75 只改上限；W10／W30 只改背離窗口（新高＋MFI 滯後同改），上限維持 60。
      if (confMode === 'mfAD-divSell45') { confSellArr = cf.map(s => s.mfDivSell); confMaxHold = 45; }
      if (confMode === 'mfAD-divSell75') { confSellArr = cf.map(s => s.mfDivSell); confMaxHold = 75; }
      if (confMode === 'mfAD-divSellW10') { confSellArr = cf.map(s => s.mfDivSell10); confMaxHold = 60; }
      if (confMode === 'mfAD-divSellW30') { confSellArr = cf.map(s => s.mfDivSell30); confMaxHold = 60; }
      // 價格標準化試驗（2026-12-01）：MFI-vol 腿原文出場（MFI-vol 跌穿 80 或 60 根棒上限）。
      if (confMode === 'mfMFIvol20-A') { confSellArr = cf.map(s => s.mfiVolSell80); confMaxHold = 60; }
      // 消融試驗 19：MCS 消融腿同樣原文出場——沽出用消融後總分 ≤-4（noVol／noRegime 用原文總分），60 根棒上限。
      // 注意（試驗 21 發現）：呢段會覆寫上面 noRegimeNoEMA 嗰格——'mcsA-A-noRegimeNoEMA' 唔喺下面三元鏈入面，
      // 跌入預設 mcsSell，所以試驗 20 套入版單腿實際用原文總分沽，唔係報告寫嘅 scNoEMA 沽（獨立版用啱咗）。
      // 唔好靜靜改呢格（會改咗試驗 20 已發表數字）；要量度正確沽出用新 mode 'mcsA-A-noRegimeNoEMA-fixSell'。
      if (confMode.startsWith('mcsA-A-no')) {
        confSellArr =
          confMode === 'mcsA-A-noST' ? cf.map(s => s.mcsSellNoST)
          : confMode === 'mcsA-A-noWT' ? cf.map(s => s.mcsSellNoWT)
          : confMode === 'mcsA-A-noWTx' ? cf.map(s => s.mcsSellNoWTx)
          : confMode === 'mcsA-A-noStoch' ? cf.map(s => s.mcsSellNoStoch)
          : confMode === 'mcsA-A-noADX' ? cf.map(s => s.mcsSellNoADX)
          : confMode === 'mcsA-A-noATR' ? cf.map(s => s.mcsSellNoATR)
          : confMode === 'mcsA-A-noEMA' ? cf.map(s => s.mcsSellNoEMA)
          : confMode === 'mcsA-A-noRegimeFixST' ? cf.map(s => s.mcsSellNoRegimeFixST)
          : confMode === 'mcsA-A-noRegimeNoEMAFixST' ? cf.map(s => s.mcsSellNoRegimeNoEMAFixST)
          : confMode === 'mcsA-A-noRegimeNoEMA-fixSell' ? cf.map(s => s.mcsSellNoRegimeEMA)
          : cf.map(s => s.mcsSell);
        confMaxHold = 60;
      }
      // 廣譜試驗（2026-12-01，線二）：新腿 A 版原文出場（60 根棒上限），唔係引擎出場。
      if (confMode === 'atBuy-A') { confSellArr = cf.map(s => s.atSell); confMaxHold = 60; }
      if (confMode === 'atBuy15-A') { confSellArr = cf.map(s => s.atSell15); confMaxHold = 60; }
      if (confMode === 'atRsiBuy-A') { confSellArr = cf.map(s => s.atRsiSell); confMaxHold = 60; }
      if (confMode === 'sqzFire-A' || confMode === 'sqzMomOnly-A') { confSellArr = cf.map(s => s.sqzSell); confMaxHold = 60; }
      if (confMode === 'htBuy-A') { confSellArr = cf.map(s => s.htSell); confMaxHold = 60; }
      if (confMode === 'htBuy6-A') { confSellArr = cf.map(s => s.htSell6); confMaxHold = 60; }
      if (confMode === 'hpbBuy-A' || confMode === 'hpbBuy15-A') { confSellArr = cf.map(s => s.hpbSell); confMaxHold = 60; }
      if (confMode === 'pbBuy-A') { confSellArr = cf.map(s => s.pbSell); confMaxHold = 60; }
    }
  }
  const tSleeve = simTSleeveMA(
    bars,
    verdictsByIdx,
    upArr,
    tInit,
    true,
    vwapSeries,
    vwapEnabled,
    chaseLow,
    chaseGate,
    opts.minHoldDays ?? 0,
    opts.flipConfirm ?? 0,
    opts.sameDayCloseBuy === true,
    opts.takeProfitPct ?? 0,
    opts.takeProfitStopPct ?? 0.08,
    opts.takeProfitMaxHoldDays ?? 0,
    opts.takeProfitPartial === true,
    opts.trailingStopPct ?? 0,
    opts.trailingStopLossPct ?? 0.08,
    opts.trailingArmPct ?? 0,
    opts.stageEntry ?? 'off',
    opts.stageWindowDays ?? 5,
    opts.stageFirstFrac ?? 0.5,
    opts.tierSize === true,
    opts.atrSize === true,
    opts.atrThreshold ?? 0.03,
    opts.atrSizeMode ?? 'high',
    bullDipAllow,
    stUpArr,
    stFlipDownArr,
    jwcBuyArr,
    jwcAllowArr,
    jwcMode,
    kdjBuyArr,
    kdjAllowArr,
    kdjExitArr,
    kdjMode,
    rsi2BuyArr,
    rsi2Mode,
    hybRsi2BuyArr,
    hybColorBuyArr,
    hybridMode,
    indBuyArr,
    indMode,
    indSignal,
    regRsi2BuyArr,
    regColorBuyArr,
    regimeMode,
    mergeRsi2BuyArr,
    mergeColorBuyArr,
    mergeMode,
    confBuyArr,
    confSignal,
    confMode,
    confSellArr,
    confMaxHold,
    confBuy2Arr,
    confSignal2,
  );
  const comb = bars.map((_, i) => core.equity[i] + tSleeve.equity[i]);

  const finalFund = comb[n - 1];
  const stats: SleeveBacktestStats = {
    finalFund,
    totalReturn: (finalFund / initialCapital - 1) * 100,
    maxDrawdown: maxDrawdownPct(comb),
    coreTradeCount: core.trades.length,
    tTradeCount: tSleeve.trades.length,
    overrideSellCount: core.trades.filter(t => t.signal === 'OVERRIDE_SELL').length,
    buybackCount: core.trades.filter(t => typeof t.signal === 'string' && t.signal.startsWith('BUYBACK')).length,
    coreHeldRatio: (core.heldDays / n) * 100,
    coreFinalEquity: core.finalEquity,
    tFinalEquity: tSleeve.finalEquity,
    tradingDays: n,
    startDate: bars[0].date,
    endDate: bars[n - 1].date
  };

  // 逐筆 logs（兩袖合併、按成交日排序；holdingAfter 按袖各自累計）
  const merged: { exec: Exec; sleeveOrder: number }[] = [
    ...core.trades.map(exec => ({ exec, sleeveOrder: 0 })),
    ...tSleeve.trades.map(exec => ({ exec, sleeveOrder: 1 }))
  ].sort((a, b) => a.exec.idx - b.exec.idx || a.sleeveOrder - b.sleeveOrder);
  let coreHolding = 0;
  let tHolding = 0;
  const logs: SleeveTradeLog[] = merged.map(({ exec }) => {
    const isCore = exec.mode === 'CORE';
    if (isCore) coreHolding += exec.side === 'BUY' ? exec.shares : -exec.shares;
    else tHolding += exec.side === 'BUY' ? exec.shares : -exec.shares;
    return {
      date: exec.date,
      signalDate: bars[Math.max(0, exec.idx - 1)].date,
      sleeve: isCore ? 'CORE' : 'T',
      sleeveLabel: isCore ? '核心袖' : exec.mode === 'REB' ? '反彈袖' : '做 T 袖',
      side: exec.side,
      actionLabel: exec.side === 'BUY' ? '買入' : '沽出',
      price: exec.price,
      shares: exec.shares,
      reason: exec.signal ?? '',
      reasonLabel: reasonLabel(exec.signal),
      holdingAfter: isCore ? coreHolding : tHolding
    };
  });

  // 最新一日讀數（四合一面板＋核心狀態＋沽出層狀態）
  const li = n - 1;
  const lp = pillars[li];
  const confirmActive = extConfirm.active[li];
  const gatePass = gateA[li];
  const coreIn = machine.frac[li] > 0;
  const readout: SleeveReadout = {
    date: bars[li].date,
    pillars: {
      ma: lp.p[0],
      singularity: lp.p[1],
      mq50: lp.p[2],
      mHa: lp.p[3],
      upCount: lp.upCount,
      downCount: lp.downCount
    },
    directionUp: v2Target[li],
    maUp: maUp[li],
    singularityUp: sing.up[li],
    coreInMarket: coreIn,
    coreHoldingShares: core.finalShares,
    tMode: upArr[li] ? 'T' : 'REB',
    tHoldingShares: tSleeve.finalShares,
    sellLayer: {
      confirmActive,
      viaDiv: extConfirm.viaDivAt[li],
      viaMacd: extConfirm.viaMacdAt[li],
      gateAPass: gatePass,
      status: !coreIn ? 'FLAT' : confirmActive ? (gatePass ? 'CONFIRMED_READY' : 'CONFIRMED_GATED') : 'IDLE'
    },
    maValue: maVals[li],
    closeVsMaPct: maVals[li] != null ? (closes[li] / maVals[li]! - 1) * 100 : null,
    close: closes[li]
  };

  return { stats, logs, readout };
}
