// 雙袖回測模式（2026-11-22 最終方案，Peter 拍板沽出位＋授權提煉組裝）：
// 核心袖 90% 跟 V2 大方向（奇點狀態 OR 月線 10 個月均線＋兩日確認）全入/全出；
// 沽出層留底（頂確認＋PARTIAL_PROFIT 觸發＋趨勢閘 A）強制全出，定時 15 個交易日買回；
// 做 T 袖 10% 按核心狀態切做 T／反彈模式。機械邏輯同 ~/workspace/verify/sell-gate-test.ts
// 嘅 S1 版本逐件對版（十組數據總計 $89,011,109 對照研究基準），唔經現行引擎回測路徑，
// 現行版計算完全唔受影響。執行：次日開市、單邊費用 0.25%、整數股、兩袖各自複利。
import { buildFullPuzzleTimeline, OverlayPoint, PuzzleVerdict } from './puzzleDecisionEngine';
import { RawKline } from '../types/quant';
import { computeConfluenceSeries } from './confluence';
import { computeTwoLayerV2 } from './twoLayerV2'; // v18 落地：E4-solo 訊號源

const FEE = 0.0025;

// ── 對外型別 ────────────────────────────────────────────────────────────────
export interface SleeveTradeLog {
  date: string; // 成交日
  signalDate: string; // 決策日
  execKind: 'next-open' | 'same-close';
  sleeve: 'CORE' | 'T';
  sleeveLabel: string; // 核心袖／做 T 袖／反彈袖
  side: 'BUY' | 'SELL';
  actionLabel: string; // 買入／沽出
  price: number;
  shares: number;
  reason: string; // 機器代碼（V2_IN／OVERRIDE_SELL／BUYBACK_T15／GOLDEN_BUY…）
  reasonLabel: string; // 中文白話
  holdingAfter: number; // 該袖成交後持股
  totalHoldingAfter: number; // 核心＋做T成交後總持股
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
  coreEarlyHalf: boolean; // 提前入場／回吐保護封頂生效中（有標籤顯示，唔係滿倉在場）
  coreEarlyLabel: string | null; // 邊個提煉零件觸發提前入場，或 GB_PROTECT 封頂
  coreHoldingShares: number; // 核心實際持股（截至最新一日）
  tMode: 'T' | 'REB'; // 10% 袖現行模式（按最新核心狀態）
  tHoldingShares: number;
  // side 按目標 frac 對比現持倉 frac 判（滿倉降至 0.5 係沽出減倉，唔係買入）
  corePending: { side: 'BUY' | 'SELL' | 'ADJUST'; reasonLabel: string } | null;
  coreLockout: { active: boolean; buybackDecisionInBars: number | null };
  tPending: { side: 'BUY' | 'SELL'; reasonLabel: string } | null;
  tOpenLeg: { reasonLabel: string; entryDate: string; heldBars: number; exitRule: string } | null;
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
  signalIdx: number;
  execKind: 'next-open' | 'same-close';
  date: string;
  side: 'BUY' | 'SELL';
  price: number;
  shares: number;
  signal: string | null;
  mode: 'CORE' | 'T' | 'REB';
}
interface SleeveSimResult {
  equity: number[];
  trades: Exec[];
  finalEquity: number;
  finalShares: number;
  pending: { side: 'BUY' | 'SELL'; signal: string } | null;
  openBuy: Exec | null;
  buyIdx: number;
}
interface CoreFracResult {
  equity: number[];
  trades: Exec[];
  finalEquity: number;
  heldDays: number;
  finalShares: number;
  pendingFrac: number | null;
  pendingReason: string | null;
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
  let pendingSignalIdx = 0;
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
          trades.push({ idx: i, signalIdx: pendingSignalIdx, execKind: 'next-open', date: bars[i].date, side: 'BUY', price: o, shares: qty, signal: pendingReason, mode: 'CORE' });
        }
      } else if (desired < shares) {
        const qty = shares - desired;
        cash += qty * o * (1 - FEE);
        shares -= qty;
        trades.push({ idx: i, signalIdx: pendingSignalIdx, execKind: 'next-open', date: bars[i].date, side: 'SELL', price: o, shares: qty, signal: pendingReason, mode: 'CORE' });
      }
      pendingFrac = null;
      pendingReason = null;
    }
    if (shares > 0) heldDays++;
    equity[i] = cash + shares * bars[i].c;
    if (fracTargets[i] !== lastTarget) {
      pendingFrac = fracTargets[i];
      pendingReason = reasons[i];
      pendingSignalIdx = i;
      lastTarget = fracTargets[i];
    }
  }
  return { equity, trades, finalEquity: equity[n - 1], heldDays, finalShares: shares, pendingFrac, pendingReason };
}

// ── 做 T／反彈袖（照 sell-gate-test S1）───────────────────────────────────────
// v18 落地移植（工作區引擎 E4SoloCfg 最小版）：只支援 A_D／S-R7 需要嘅 exit／frac／block。
// block 經 e4solo.block 傳入（cold5＋X2＋S1 範圍＋R7，全部由 e4Gate.ts 函數計出）。
interface E4SoloCfg {
  exit: 'tp05' | 'tpDecay' | 'tpDecayF' | 'tpDecayL' | 'tpDecayH';
  frac: number;
  sConfirm?: number;
  lConfirm?: number;
  block?: boolean[];
}
function simTSleeveMA(
  bars: SleeveBar[],
  verdictsByIdx: (PuzzleVerdict | null)[],
  up: boolean[],
  initial: number,
  reboundEnabled: boolean,
  // Production 10% T sleeve: same-day close buys; BULL_DIP vol085 gate;
  // AT leg (confBuy) own sell + max60; BK leg (confBuy2) max90 in production.
  sameDayCloseBuy = false,
  bullDipAllow: boolean[] | null = null,
  confBuy: boolean[] | null = null,
  confSignal = '',
  confMode: string = 'off',
  confSellArr: boolean[] | null = null,
  confSellMaxHold = 0,
  confBuy2: boolean[] | null = null,
  confSignal2 = '',
  confSell2MaxHold = 0,
  confSell2EngineExit = true,
  // GSPT d70 refined oversold leg (2026-12-04): entry after engine/AT/BK,
  // engine/direction exit only after min hold 7 bars, max hold 90 bars.
  gsptBuy: boolean[] | null = null,
  // LowBuy qdB-d48-TP15 refined leg (2026-12-04): after engine/AT/BK/GSPT,
  // exit TP+15% > sell1 > max60, no engine exit.
  qdbBuy: boolean[] | null = null,
  qdbSell: boolean[] | null = null,
  // NKURT20 kurtosis T leg (2026-12-04 round6): after engine/AT/BK/GSPT/QDB,
  // exit TP+18% > engine/direction > max90.
  nkurtBuy: boolean[] | null = null,
  // T-leg giveback exit (2026-12-04 round8, only 10% T): conf legs gain>=50%
  // then close falls >=50% from peak within 90 bars -> sell all same close,
  // same leg cannot rebuy for 90 bars.
  tGivebackExit = false,
  // v18 落地：E4-solo 平行細倉（default-off；null 即原版行為一字不差）
  e4solo: E4SoloCfg | null = null,
  e4soloBuy: boolean[] | null = null,
  // _e4soloAtr 由 computeTwoLayerV2 傳入（per-entry ATR 止賺變體用），A_D／S-R7 唔用，留低做接口。
  _e4soloAtr: (number | null)[] | null = null
): SleeveSimResult {
  const n = bars.length;
  let cash = initial;
  let shares = 0;
  // v18 落地：E4-solo 平行倉（動態共享現金；買入嗰刻用剩餘現金嘅 frac；主倉優先）
  const e4soloOn = e4solo != null && e4soloBuy != null;
  const e4tp = e4solo == null ? 0 : e4solo.exit === 'tp05' || e4solo.exit === 'tpDecay' || e4solo.exit === 'tpDecayF' || e4solo.exit === 'tpDecayL' || e4solo.exit === 'tpDecayH' ? 0.05 : 0;
  let e4Shares = 0, e4Entry = 0, e4BuyIdx = -1;
  let posMode: 'T' | 'REB' | null = null;
  let buyIdx = -1;
  let pending: { side: 'BUY' | 'SELL'; signal: string; mode: 'T' | 'REB'; signalIdx: number } | null = null;
  let openBuy: Exec | null = null;
  let gbPeak = 0, gbPeakIdx = -1, gbBuyIdx = -999, gbCooldownUntil = -1, gbCooldownSignal = '';
  // BK entry gate + REB underwater exit (2026-12-05, 10% T BK leg only):
  // entry only if close <= last profitable BK sell price x1.11 (profit = sell
  // price > entry price, fees ignored; last sell tracked across every T sell
  // path, no expiry/cooldown; blocked BK lets later legs buy the same bar).
  // Exit: BK bought in REB mode, held >=38 bars, close <= entry x0.81,
  // close-peak gain since entry <=5.5%, marketState not S4 -> sell all same close.
  let lastSellIdx = -99999, lastSellPrice = 0, lastSellSignal = '', lastSellProfit = false;
  let bkPeak = 0, bkPeakBuyIdx = -999;
  const equity: number[] = new Array(n);
  const trades: Exec[] = [];
  // Per-leg exit registry: each conf leg declares buy array, signal, own sell array,
  // max hold, and whether engine exits apply. Production: AT sell+max60; BK max90.
  const confLegs = [
    { buyArr: confBuy, signal: confSignal, sellArr: confSellArr, maxHold: confSellMaxHold, minHold: 0, engineExit: !(confSellMaxHold > 0), sellLabel: 'AT_SELL', maxLabel: 'AT_MAX', tpPct: 0, tpLabel: '', enabled: confMode !== 'off' },
    { buyArr: confBuy2, signal: confSignal2, sellArr: null, maxHold: confSell2MaxHold, minHold: 0, engineExit: confSell2EngineExit, sellLabel: '', maxLabel: 'BK_MAX', tpPct: 0, tpLabel: '', enabled: confSignal2 !== '' },
    { buyArr: gsptBuy, signal: 'CONF_GSPTD70', sellArr: null, maxHold: 90, minHold: 7, engineExit: true, sellLabel: '', maxLabel: 'GSPT_MAX', tpPct: 0, tpLabel: '', enabled: gsptBuy != null },
    { buyArr: qdbBuy, signal: 'CONF_QDBD48', sellArr: qdbSell, maxHold: 60, minHold: 0, engineExit: false, sellLabel: 'QDB_SELL1', maxLabel: 'QDB_MAX', tpPct: 0.15, tpLabel: 'QDB_TP15', enabled: qdbBuy != null },
    { buyArr: nkurtBuy, signal: 'CONF_NKURT20', sellArr: null, maxHold: 90, minHold: 0, engineExit: true, sellLabel: '', maxLabel: 'NKURT_MAX', tpPct: 0.18, tpLabel: 'NKURT_TP18', enabled: nkurtBuy != null },
  ];
  const BUY_SIGNALS = new Set(['GOLDEN_BUY', 'BULL_DIP_BUY']);
  const SELL_SIGNALS_T = new Set(['PARTIAL_PROFIT', 'FULL_CLEAR', 'WEEKLY_BREAK_TRIM']);
  const SELL_SIGNALS_REB = new Set(['PARTIAL_PROFIT', 'FULL_CLEAR']);
  // v18 落地：E4 買入（block 閘經 e4solo.block 傳入；主倉買賣之後先處理，主倉優先攞現金）
  const tryE4Buy = (i: number, close: number): void => {
    if (!e4soloOn || e4Shares !== 0 || e4soloBuy == null || !e4soloBuy[i]) return;
    if (e4solo?.block != null && e4solo.block[i] === true) return;
    const sh = Math.floor((e4solo!.frac * cash) / (close * (1 + FEE)));
    if (sh > 0) {
      cash -= sh * close * (1 + FEE);
      e4Shares = sh; e4Entry = close; e4BuyIdx = i;
      trades.push({ idx: i, signalIdx: i, execKind: 'same-close', date: bars[i].date, side: 'BUY', price: close, shares: sh, signal: 'V2_E4SOLO', mode: 'T' });
    }
  };
  for (let i = 0; i < n; i++) {
    const o = bars[i].o;
    if (pending !== null) {
      if (pending.side === 'BUY' && shares === 0) {
        const sh = Math.floor(cash / (o * (1 + FEE)));
        if (sh > 0) {
          cash -= sh * o * (1 + FEE);
          shares = sh;
          posMode = pending.mode;
          buyIdx = i;
          openBuy = { idx: i, signalIdx: pending.signalIdx, execKind: 'next-open', date: bars[i].date, side: 'BUY', price: o, shares: sh, signal: pending.signal, mode: pending.mode };
          trades.push(openBuy);
        }
      } else if (pending.side === 'SELL' && shares > 0) {
        cash += shares * o * (1 - FEE);
        lastSellIdx = i; lastSellPrice = o; lastSellSignal = openBuy?.signal ?? '';
        lastSellProfit = openBuy != null && o > openBuy.price;
        const sell: Exec = { idx: i, signalIdx: pending.signalIdx, execKind: 'next-open', date: bars[i].date, side: 'SELL', price: o, shares, signal: pending.signal, mode: posMode ?? 'T' };
        trades.push(sell);
        shares = 0;
        posMode = null;
        buyIdx = -1;
        openBuy = null;
      }
      pending = null;
    }
    equity[i] = cash + shares * bars[i].c;
    const v = verdictsByIdx[i];
    const close = bars[i].c;
    if (shares > 0 && posMode) {
      let tpHandled = false;
      // Close-peak since entry (starts at entry price) for the BK REB underwater exit.
      if (openBuy != null && buyIdx >= 0) {
        if (bkPeakBuyIdx !== buyIdx) { bkPeakBuyIdx = buyIdx; bkPeak = openBuy.price; }
        if (close > bkPeak) bkPeak = close;
      }
      if (tGivebackExit && openBuy != null && buyIdx >= 0) {
        if (gbBuyIdx !== buyIdx) { gbBuyIdx = buyIdx; gbPeak = openBuy.price; gbPeakIdx = buyIdx; }
        if (close > gbPeak) { gbPeak = close; gbPeakIdx = i; }
        const sig = openBuy.signal ?? '';
        if (sig.startsWith('CONF_') && i > buyIdx && gbPeak / openBuy.price - 1 >= 0.5 &&
          close <= gbPeak * 0.5 && i - gbPeakIdx <= 90) {
          cash += shares * close * (1 - FEE);
          trades.push({ idx: i, signalIdx: i, execKind: 'same-close', date: bars[i].date, side: 'SELL', price: close, shares, signal: 'GB_T_EXIT', mode: posMode ?? 'T' });
          gbCooldownUntil = i + 90; gbCooldownSignal = sig;
          lastSellIdx = i; lastSellPrice = close; lastSellSignal = sig;
          lastSellProfit = close > openBuy.price;
          shares = 0; posMode = null; buyIdx = -1; openBuy = null; tpHandled = true;
          equity[i] = cash;
        }
      }
      // BK REB underwater exit: REB-mode BK held >=38 bars, down >=19%, peak
      // gain <=5.5%, not S4 -> sell all same close (before BK_MAX90).
      if (!tpHandled && openBuy != null && buyIdx >= 0 && i > buyIdx &&
        openBuy.signal === 'CONF_BK70CROSSNOVCP' && openBuy.mode === 'REB' &&
        i - buyIdx >= 38 && close <= openBuy.price * (1 - 0.19) &&
        bkPeak / openBuy.price - 1 <= 0.055 && v?.marketState !== 'S4') {
        cash += shares * close * (1 - FEE);
        trades.push({ idx: i, signalIdx: i, execKind: 'same-close', date: bars[i].date, side: 'SELL', price: close, shares, signal: 'BK_UW', mode: posMode ?? 'T' });
        lastSellIdx = i; lastSellPrice = close; lastSellSignal = openBuy.signal;
        lastSellProfit = close > openBuy.price;
        shares = 0; posMode = null; buyIdx = -1; openBuy = null; tpHandled = true;
        equity[i] = cash;
      }
      // Per-leg own exit: AT sell/max60 or BK max90, whichever leg opened the position.
      const openLeg = openBuy != null ? confLegs.find(leg => leg.signal !== '' && leg.signal === openBuy!.signal && (leg.maxHold > 0 || leg.sellArr != null)) : undefined;
      if (!tpHandled && openLeg && buyIdx >= 0 && i > buyIdx) {
        const sellLegNow = (price: number, signal: string) => {
          const qty = shares;
          lastSellIdx = i; lastSellPrice = price; lastSellSignal = openBuy?.signal ?? '';
          lastSellProfit = openBuy != null && price > openBuy.price;
          cash += qty * price * (1 - FEE);
          trades.push({ idx: i, signalIdx: i, execKind: 'same-close', date: bars[i].date, side: 'SELL', price, shares: qty, signal, mode: posMode ?? 'T' });
          shares = 0; posMode = null; buyIdx = -1; openBuy = null;
          equity[i] = cash;
        };
        if (openLeg.tpPct > 0 && openBuy != null && close >= openBuy.price * (1 + openLeg.tpPct)) { sellLegNow(close, openLeg.tpLabel); tpHandled = true; }
        else if (openLeg.sellArr != null && openLeg.sellArr[i]) { sellLegNow(close, openLeg.sellLabel); tpHandled = true; }
        else if (openLeg.maxHold > 0 && i - buyIdx >= openLeg.maxHold) { sellLegNow(close, openLeg.maxLabel + openLeg.maxHold); tpHandled = true; }
      }
      // Engine/direction exit, unless the open leg forbids it or its min hold (GSPT: 7 bars) is not yet met.
      if (!tpHandled && !(openLeg && !openLeg.engineExit) && !(openLeg && openLeg.minHold > 0 && buyIdx >= 0 && i - buyIdx < openLeg.minHold)) {
      if (posMode === 'REB') {
        if (up[i]) pending = { side: 'SELL', signal: 'DIR_FLIP_UP', mode: 'REB', signalIdx: i };
        else if (v && SELL_SIGNALS_REB.has(v.signal)) pending = { side: 'SELL', signal: v.signal, mode: 'REB', signalIdx: i };
      } else {
        if (!up[i]) pending = { side: 'SELL', signal: 'DIR_FLIP_DOWN', mode: 'T', signalIdx: i };
        else if (v && SELL_SIGNALS_T.has(v.signal)) pending = { side: 'SELL', signal: v.signal, mode: 'T', signalIdx: i };
      }
      }
    } else if (shares === 0) {
      // Same-day close buy when enabled; otherwise pending next-open buy.
      const fillBuyNow = (signal: string, mode: 'T' | 'REB'): boolean => {
        if (tGivebackExit && signal === gbCooldownSignal && i <= gbCooldownUntil) return true;
        // BK entry gate: after a profitable BK sell, BK may only re-enter at
        // close <= that sell price x1.11; blocked = handled, later legs may buy.
        if (signal === 'CONF_BK70CROSSNOVCP' && lastSellPrice > 0 &&
          lastSellSignal === 'CONF_BK70CROSSNOVCP' && lastSellProfit &&
          i - lastSellIdx <= 99999 && close > lastSellPrice * 1.11) return true;
        if (!sameDayCloseBuy) return false;
        const sh = Math.floor(cash / (close * (1 + FEE)));
        if (sh <= 0) return true; // 錢唔夠買一股，視為已處理，唔再 pending
        cash -= sh * close * (1 + FEE);
        shares = sh;
        posMode = mode;
        buyIdx = i;
        openBuy = { idx: i, signalIdx: i, execKind: 'same-close', date: bars[i].date, side: 'BUY', price: close, shares: sh, signal, mode };
        trades.push(openBuy);
        return true;
      };
      // BULL_DIP vol085 gate.
      const bullDipBlocked = bullDipAllow != null && v?.signal === 'BULL_DIP_BUY' && !bullDipAllow[i];
      if (up[i]) {
        if (!bullDipBlocked && v && BUY_SIGNALS.has(v.signal) && v.marketState !== 'S4') {
          if (!fillBuyNow(v.signal, 'T')) pending = { side: 'BUY', signal: v.signal, mode: 'T', signalIdx: i };
        }
      } else if (reboundEnabled) {
        if (v && v.signal === 'GOLDEN_BUY') {
          if (!fillBuyNow(v.signal, 'REB')) pending = { side: 'BUY', signal: v.signal, mode: 'REB', signalIdx: i };
        }
      }
      // AT/BK leg buys only if engine did not already open a position.
      for (const leg of confLegs) {
        if (pending === null && shares === 0 && leg.enabled && leg.buyArr != null && leg.buyArr[i]) {
          const mode = up[i] ? 'T' : 'REB';
          if (!fillBuyNow(leg.signal, mode)) pending = { side: 'BUY', signal: leg.signal, mode, signalIdx: i };
        }
      }
    }
    // v18 落地：E4-solo 只行自己出口（TP／tpDecay），唔行任何引擎出口；沽出資金返去共享現金池。
    if (e4soloOn) {
      if (e4Shares > 0 && i > e4BuyIdx) {
        const holdBars = i - e4BuyIdx;
        // tpDecay（照抄工作區 v16）：60/180/360 棒 → 3%/1.5%/0.5%；
        // F 40/120/240 棒、L 2%/1%/0.5%、H 4%/2%/1%；閾值永遠 >0，唔會蝕住沽。
        const tpNow = e4solo!.exit === 'tpDecay'
          ? holdBars < 60 ? 0.05 : holdBars < 180 ? 0.03 : holdBars < 360 ? 0.015 : 0.005
          : e4solo!.exit === 'tpDecayF'
            ? holdBars < 40 ? 0.05 : holdBars < 120 ? 0.03 : holdBars < 240 ? 0.015 : 0.005
            : e4solo!.exit === 'tpDecayL'
              ? holdBars < 60 ? 0.05 : holdBars < 180 ? 0.02 : holdBars < 360 ? 0.01 : 0.005
              : e4solo!.exit === 'tpDecayH'
                ? holdBars < 60 ? 0.05 : holdBars < 180 ? 0.04 : holdBars < 360 ? 0.02 : 0.01
                : e4tp;
        let why: string | null = null;
        if (tpNow > 0 && close >= e4Entry * (1 + tpNow)) why = tpNow === 0.05 ? 'V2_E4SOLO_TP05' : 'V2_E4SOLO_TP';
        if (why) {
          cash += e4Shares * close * (1 - FEE);
          trades.push({ idx: i, signalIdx: i, execKind: 'same-close', date: bars[i].date, side: 'SELL', price: close, shares: e4Shares, signal: why, mode: 'T' });
          e4Shares = 0; e4Entry = 0; e4BuyIdx = -1;
        }
      }
      tryE4Buy(i, close);
      equity[i] = cash + shares * close + e4Shares * close;
    }
  }
  return { equity, trades, finalEquity: equity[n - 1], finalShares: shares, pending: pending ? { side: pending.side, signal: pending.signal } : null, openBuy, buyIdx };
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
  fullConfirm: boolean;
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
  for (let i = 60; i < n; i++) {
    let maxPrev = -Infinity;
    for (let j = i - 60; j < i; j++) {
      if (closes[j] > maxPrev) maxPrev = closes[j];
    }
    const isNewHigh = closes[i] > maxPrev;
    if (isNewHigh) {
      if (refHigh == null) {
        refHigh = i;
      } else if (i - refHigh >= 10) {
        const viaRsi = rsi[i] != null && rsi[refHigh] != null && rsi[i]! < rsi[refHigh]!;
        const viaPillars = pillars[i].upCount < pillars[refHigh].upCount;
        if (viaRsi || viaPillars) {
          let rsiExtreme = false;
          for (let j = refHigh; j <= i; j++) if (rsi[j] != null && rsi[j]! >= 70) rsiExtreme = true;
          events.push({ idx: i, fullConfirm: rsiExtreme });
        }
        refHigh = i;
      } else if (closes[i] > closes[refHigh]) {
        refHigh = i;
      }
    }
  }
  return events;
}

function confirmWindows(n: number, events: DivEvent[]) {
  return windowFromDays(n, events.filter(e => e.fullConfirm).map(e => e.idx));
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
  });
  const e6 = emaSeries(closes, 6);
  const e13 = emaSeries(closes, 13);
  const dif = closes.map((_, i) => e6[i] - e13[i]);
  const dea = emaSeries(dif, 5);
  const hist = dif.map((d, i) => 2 * (d - dea[i]));
  return { keys, closes, firstIdx, lastIdx, hist };
}
interface MacdSignal {
  kind: 'WEAK';
  availIdx: number;
}
function macdSignals(ms: MonthlySeries): MacdSignal[] {
  const out: MacdSignal[] = [];
  const h = ms.hist;
  for (let m = 7; m < h.length - 1; m++) {
    const availIdx = ms.firstIdx[m + 1];
    if (h[m] > 0 && h[m - 1] > 0 && h[m - 2] > 0 && h[m] < h[m - 1] && h[m - 1] < h[m - 2]) {
      let peak = -Infinity;
      for (let j = m - 7; j <= m - 2; j++) peak = Math.max(peak, h[j]);
      if (h[m - 2] >= peak) {
        out.push({ kind: 'WEAK', availIdx });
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
  return bars.map((_k, i) => {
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
// mode L（鎖定）：底盤方向一轉落 → 鎖定結束、跟返方向；
//   否則沽出成交後第 15 個交易日買回（決策日 = 成交日 +14，次日開市執行）。
interface MachineInputs {
  n: number;
  baseKey: string;
  baseTarget: boolean[];
  holdCond: boolean[];
  verdicts: (PuzzleVerdict | null)[];
  confirm: CombinedConfirm | null;
}
function buildMachine(
  inp: MachineInputs,
  buybackDays: number,
  gatePass: boolean[] | null
): { frac: number[]; reasons: (string | null)[]; triggers: number[]; mode: 'N' | 'L'; sellExecIdx: number } {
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
      } else if (i - sellExecIdx >= buybackDays - 1) {
        setFrac(i, 1, `BUYBACK_T${buybackDays}`);
        mode = 'N';
      }
    }
    frac[i] = cur;
  }
  return { frac, reasons, triggers, mode, sellExecIdx };
}

// ── GSPT 超賣提煉 d70（2026-12-04 驗證入生產，公式照研究腳本原文）────────────
// X_1=(HHV(H,21)-C)/(HHV(H,21)-LLV(L,21))*100-10
// X_2=(C-LLV(L,21))/(HHV(H,21)-LLV(L,21))*100
// X_3=SMA(X_2,13,8); X_4=CEILING(SMA(X_3,13,8)); X_5=SMA(X_1,21,8)
// EDF1=SMA(MAX(C-REF(C,2),0),7,1)/SMA(ABS(C-REF(C,2)),7,1)*100
// 買入狀態：X_4-X_5 < -70 且 EDF1 < 8（SMA 為通達信口徑，首值播種）
function gsptD70BuyArray(bars: SleeveBar[]): boolean[] {
  const n = bars.length;
  const smaTdx = (x: number[], period: number, m: number): number[] => {
    const out = new Array(n).fill(NaN);
    let prev = NaN;
    for (let i = 0; i < n; i++) {
      if (!Number.isFinite(x[i])) continue;
      prev = Number.isFinite(prev) ? (m * x[i] + (period - m) * prev) / period : x[i];
      out[i] = prev;
    }
    return out;
  };
  const x1 = new Array(n).fill(0);
  const x2 = new Array(n).fill(50);
  for (let i = 0; i < n; i++) {
    let hi = -Infinity;
    let lo = Infinity;
    for (let j = Math.max(0, i - 20); j <= i; j++) {
      if (bars[j].h > hi) hi = bars[j].h;
      if (bars[j].l < lo) lo = bars[j].l;
    }
    if (hi > lo) {
      x1[i] = ((hi - bars[i].c) / (hi - lo)) * 100 - 10;
      x2[i] = ((bars[i].c - lo) / (hi - lo)) * 100;
    }
  }
  const x3 = smaTdx(x2, 13, 8);
  const x4 = smaTdx(x3, 13, 8).map(v => Math.ceil(v));
  const x5 = smaTdx(x1, 21, 8);
  const diff2 = bars.map((b, i) => (i < 2 ? 0 : b.c - bars[i - 2].c));
  const edfUp = smaTdx(diff2.map(v => Math.max(v, 0)), 7, 1);
  const edfAbs = smaTdx(diff2.map(v => Math.abs(v)), 7, 1);
  return bars.map((_, i) => {
    const edf1 = edfAbs[i] > 0 ? (edfUp[i] / edfAbs[i]) * 100 : 50;
    return x4[i] - x5[i] < -70 && edf1 < 8;
  });
}


// ── 低吸擒牛提煉 qdB-d48-TP15（2026-12-04 三輪提煉入生產）──────────────────
// ZLGJ=100*EMA(EMA(MTM,6),6)/EMA(EMA(|MTM|,6),6), MTM=C-REF(C,1)
// 買1=FILTER(LLV(ZLGJ,2)=LLV(ZLGJ,7) 且近2棒有ZLGJ<0 且ZLGJ上穿MA(ZLGJ,2),5)
// 入場=買1 且13棒內有>9.9%單日升幅 且引擎dTfdr<=48
// 賣1=FILTER(HHV(ZLGJ,2)=HHV(ZLGJ,7) 且近2棒有ZLGJ>50 且MA(ZLGJ,2)上穿ZLGJ,1)
function qdbArrays(bars: SleeveBar[], overlaysByIdx: (OverlayPoint | null)[]): { buy: boolean[]; sell: boolean[] } {
  const n = bars.length;
  const ema = (x: number[], period: number): number[] => {
    const a = 2 / (period + 1);
    const out = new Array(n).fill(NaN);
    let prev = NaN;
    for (let i = 0; i < n; i++) {
      prev = Number.isFinite(prev) ? a * x[i] + (1 - a) * prev : x[i];
      out[i] = prev;
    }
    return out;
  };
  const mtm = bars.map((b, i) => (i === 0 ? 0 : b.c - bars[i - 1].c));
  const num = ema(ema(mtm, 6), 6);
  const den = ema(ema(mtm.map(v => Math.abs(v)), 6), 6);
  const z = num.map((v, i) => (den[i] > 0 ? (100 * v) / den[i] : 0));
  const zMa2 = z.map((v, i) => (i === 0 ? NaN : (v + z[i - 1]) / 2));
  const win = (arr: number[], i: number, w: number, fn: (a: number, b: number) => number) => {
    let v = arr[i];
    for (let j = Math.max(0, i - w + 1); j <= i; j++) v = fn(v, arr[j]);
    return v;
  };
  const countWin = (cond: (j: number) => boolean, i: number, w: number) => {
    let c = 0;
    for (let j = Math.max(0, i - w + 1); j <= i; j++) if (cond(j)) c++;
    return c;
  };
  const crossUp = (a: number[], b: number[], i: number) =>
    i > 0 && Number.isFinite(a[i]) && Number.isFinite(b[i]) && Number.isFinite(a[i - 1]) && Number.isFinite(b[i - 1]) && a[i] > b[i] && a[i - 1] <= b[i - 1];
  const filterSig = (sig: boolean[], w: number): boolean[] => {
    const out = new Array(n).fill(false);
    let blockUntil = -1;
    for (let i = 0; i < n; i++) if (sig[i] && i > blockUntil) { out[i] = true; blockUntil = i + w; }
    return out;
  };
  const buyRaw = new Array(n).fill(false);
  const sellRaw = new Array(n).fill(false);
  for (let i = 0; i < n; i++) {
    buyRaw[i] = win(z, i, 2, Math.min) === win(z, i, 7, Math.min) && countWin(j => z[j] < 0, i, 2) >= 1 && crossUp(z, zMa2, i);
    sellRaw[i] = win(z, i, 2, Math.max) === win(z, i, 7, Math.max) && countWin(j => z[j] > 50, i, 2) >= 1 && crossUp(zMa2, z, i);
  }
  const buy1 = filterSig(buyRaw, 5);
  const sell = filterSig(sellRaw, 1);
  const bigUp = bars.map((b, i) => i > 0 && b.c / bars[i - 1].c - 1 > 0.099);
  const buy = buy1.map((v, i) => v && countWin(j => bigUp[j], i, 13) >= 1 && overlaysByIdx[i] != null && overlaysByIdx[i]!.dTfdr <= 48);
  return { buy, sell };
}


// ── NKURT20 回報超額峰度做T腿（2026-12-04 第6輪提煉入生產）──────────────────
// 20棒日回報超額峰度>5（warmup25）且dTfdr<=65、非S4、收市>MA200
function nkurtBuyArray(bars: SleeveBar[], overlaysByIdx: (OverlayPoint | null)[], verdictsByIdx: (PuzzleVerdict | null)[]): boolean[] {
  const rets = bars.map((b, i) => (i === 0 ? 0 : b.c / bars[i - 1].c - 1));
  const ma200 = bars.map((_, i) => {
    if (i < 199) return NaN;
    let s = 0;
    for (let j = i - 199; j <= i; j++) s += bars[j].c;
    return s / 200;
  });
  return bars.map((b, i) => {
    if (i < 25) return false;
    const w = rets.slice(i - 19, i + 1);
    const m = w.reduce((a, x) => a + x, 0) / 20;
    const m2 = w.reduce((a, x) => a + (x - m) ** 2, 0) / 20;
    const m4 = w.reduce((a, x) => a + (x - m) ** 4, 0) / 20;
    const kurt = m2 > 0 ? m4 / (m2 * m2) - 3 : NaN;
    return kurt > 5
      && overlaysByIdx[i] != null && overlaysByIdx[i]!.dTfdr <= 65
      && verdictsByIdx[i]?.marketState !== 'S4'
      && Number.isFinite(ma200[i]) && b.c > ma200[i];
  });
}

// ── WaveTrend核心提前半倉（2026-12-04 外部指標提煉入生產）──────────────────
// WT1: AP=(H+L+C)/3, ESA=EMA(AP,10), D=EMA(|AP-ESA|,10), CI=(AP-ESA)/(0.015D), WT1=EMA(CI,21)
// 機器frac=0且唔喺lockout、WT1<-60、量比20缺失或>=1.0、mTfdr<=60 → 核心目標0.5
// 交返機器：WT1>60／滿90棒（i>entry+90）／機器frac>0／入lockout。T方向維持機器。
function wtCoreOverlay(
  bars: SleeveBar[],
  machineFrac: number[],
  machineReasons: (string | null)[],
  overlaysByIdx: (OverlayPoint | null)[]
): { frac: number[]; reasons: (string | null)[]; early: boolean[] } {
  const n = bars.length;
  const ema = (x: number[], period: number): number[] => {
    const a = 2 / (period + 1);
    const out = new Array(n).fill(NaN);
    let prev = NaN;
    for (let i = 0; i < n; i++) {
      if (!Number.isFinite(x[i])) continue;
      prev = Number.isFinite(prev) ? a * x[i] + (1 - a) * prev : x[i];
      out[i] = prev;
    }
    return out;
  };
  const ap = bars.map(b => (b.h + b.l + b.c) / 3);
  const esa = ema(ap, 10);
  const d = ema(ap.map((v, i) => Math.abs(v - esa[i])), 10);
  const ci = ap.map((v, i) => (d[i] > 0 ? (v - esa[i]) / (0.015 * d[i]) : 0));
  const wt1 = ema(ci, 21);
  const volRatio20: (number | null)[] = bars.map((b, i) => {
    if (b.vol == null || i < 10) return null;
    const vs = bars.slice(Math.max(0, i - 20), i).map(x => x.vol).filter(x => x != null) as number[];
    if (vs.length < 10) return null;
    const avg = vs.reduce((a, x) => a + x, 0) / vs.length;
    return avg > 0 ? b.vol / avg : null;
  });
  const frac = [...machineFrac];
  const reasons = [...machineReasons];
  const early = new Array(n).fill(false);
  let inLock = false;
  let entryIdx = -1;
  for (let i = 0; i < n; i++) {
    if (machineReasons[i] === 'OVERRIDE_SELL') inLock = true;
    if (typeof machineReasons[i] === 'string' && machineReasons[i]!.startsWith('BUYBACK')) inLock = false;
    if (machineFrac[i] > 0) { entryIdx = -1; frac[i] = machineFrac[i]; continue; }
    if (entryIdx >= 0) {
      if (wt1[i] > 60 || inLock || i > entryIdx + 90) {
        entryIdx = -1;
        frac[i] = 0;
        reasons[i] = 'WT_EARLY_OUT';
        continue;
      }
      frac[i] = 0.55;
      early[i] = true;
      continue;
    }
    const mTfdr = overlaysByIdx[i]?.mTfdr;
    if (wt1[i] < -60 && !inLock && (volRatio20[i] == null || volRatio20[i]! >= 1.0) && mTfdr != null && mTfdr <= 60) {
      entryIdx = i;
      frac[i] = 0.55;
      early[i] = true;
      reasons[i] = 'WT_EARLY_IN';
    } else {
      frac[i] = 0;
    }
  }
  return { frac, reasons, early };
}

// ── ID/NR4核心提前半倉（2026-12-04 外部價格結構提煉入生產）──────────────────
// 昨日inside bar且波幅係最近4日最窄、今日收市突破昨日高位、非S4、收市>MA50，
// 且WT overlay後核心仍空倉 → 核心目標0.5。交返：核心接管／收市跌穿前5日最低
// （最短7棒）／滿90棒。T方向維持機器。
function idnrCoreOverlay(
  bars: SleeveBar[],
  baseFrac: number[],
  baseReasons: (string | null)[],
  verdictsByIdx: (PuzzleVerdict | null)[]
): { frac: number[]; reasons: (string | null)[]; early: boolean[] } {
  const n = bars.length;
  const ranges = bars.map(b => b.h - b.l);
  const ma50 = bars.map((_, i) => {
    if (i < 49) return NaN;
    let s = 0;
    for (let j = i - 49; j <= i; j++) s += bars[j].c;
    return s / 50;
  });
  const buy = bars.map((_, i) => i >= 30 &&
    bars[i - 1].h <= bars[i - 2].h && bars[i - 1].l >= bars[i - 2].l &&
    ranges[i - 1] < Math.min(ranges[i - 4], ranges[i - 3], ranges[i - 2]) &&
    bars[i].c > bars[i - 1].h &&
    verdictsByIdx[i]?.marketState !== 'S4' &&
    Number.isFinite(ma50[i]) && bars[i].c > ma50[i]);
  const sell = bars.map((_, i) => i >= 30 &&
    bars[i].c < Math.min(bars[i - 5].l, bars[i - 4].l, bars[i - 3].l, bars[i - 2].l, bars[i - 1].l));
  const frac = [...baseFrac];
  const reasons = [...baseReasons];
  const early = new Array(n).fill(false);
  let entryIdx = -1;
  for (let i = 0; i < n; i++) {
    if (baseFrac[i] > 0) {
      entryIdx = -1;
      frac[i] = baseFrac[i];
    } else if (entryIdx >= 0) {
      if ((sell[i] && i - entryIdx >= 7) || i - entryIdx >= 90) {
        entryIdx = -1;
        frac[i] = 0;
        reasons[i] = 'IDNR_EARLY_OUT';
      } else {
        frac[i] = 0.65;
        reasons[i] = 'IDNR_EARLY_IN';
        early[i] = true;
      }
    } else if (buy[i]) {
      entryIdx = i;
      frac[i] = 0.65;
      reasons[i] = 'IDNR_EARLY_IN';
      early[i] = true;
    } else {
      frac[i] = 0;
    }
  }
  return { frac, reasons, early };
}

// ── Ultimate Oscillator核心提前半倉（2026-12-04 外部指標提煉入生產）──────────
// UO(7,14,28)昨日<25且為局部谷底、今日上升，收市>M10×0.85、唔喺lock，
// 且WT/IDNR overlay後核心仍空倉 → 核心目標0.5。交返：UO>70／滿45棒
// （i>entry+45）／入lock／核心接管。T方向維持機器。
function uoCoreOverlay(
  bars: SleeveBar[],
  baseFrac: number[],
  baseReasons: (string | null)[],
  machineReasons: (string | null)[],
  m10Values: (number | null)[]
): { frac: number[]; reasons: (string | null)[]; early: boolean[] } {
  const n = bars.length;
  const bp = new Array(n).fill(0);
  const tr = new Array(n).fill(0);
  for (let i = 1; i < n; i++) {
    const pc = bars[i - 1].c;
    const tl = Math.min(bars[i].l, pc);
    bp[i] = bars[i].c - tl;
    tr[i] = Math.max(bars[i].h, pc) - tl;
  }
  const sumWin = (x: number[], i: number, w: number) => {
    let s = 0;
    for (let j = i - w + 1; j <= i; j++) s += x[j];
    return s;
  };
  const avg = (i: number, w: number) => {
    const t = sumWin(tr, i, w);
    return t > 0 ? sumWin(bp, i, w) / t : 0.5;
  };
  const uo = bars.map((_, i) => i < 28 ? NaN : (100 * (4 * avg(i, 7) + 2 * avg(i, 14) + avg(i, 28))) / 7);
  const buy = uo.map((v, i) => i >= 30 && Number.isFinite(v) && Number.isFinite(uo[i - 1]) && Number.isFinite(uo[i - 2]) &&
    uo[i - 1] < 25 && uo[i - 1] <= uo[i - 2] && v > uo[i - 1] &&
    m10Values[i] != null && bars[i].c > m10Values[i]! * 0.85);
  const sell = uo.map(v => Number.isFinite(v) && v > 70);
  const lock = new Array(n).fill(false);
  let inLock = false;
  for (let i = 0; i < n; i++) {
    if (machineReasons[i] === 'OVERRIDE_SELL') inLock = true;
    if (typeof machineReasons[i] === 'string' && machineReasons[i]!.startsWith('BUYBACK')) inLock = false;
    lock[i] = inLock;
  }
  const frac = [...baseFrac];
  const reasons = [...baseReasons];
  const early = new Array(n).fill(false);
  let entryIdx = -1;
  for (let i = 0; i < n; i++) {
    if (baseFrac[i] > 0) {
      entryIdx = -1;
      frac[i] = baseFrac[i];
      continue;
    }
    if (entryIdx >= 0) {
      if (sell[i] || i > entryIdx + 45 || lock[i]) {
        entryIdx = -1;
        frac[i] = 0;
        reasons[i] = 'UO_EARLY_OUT';
        continue;
      }
      frac[i] = 0.65;
      early[i] = true;
      continue;
    }
    if (buy[i] && !lock[i]) {
      entryIdx = i;
      frac[i] = 0.65;
      reasons[i] = 'UO_EARLY_IN';
      early[i] = true;
    } else {
      frac[i] = 0;
    }
  }
  return { frac, reasons, early };
}

// ── Ergodic核心提前半倉（2026-12-04 外部指標提煉入生產，只改90%核心）────────
// Erg(20,5)=100*EMA5(EMA20(mtm))/EMA5(EMA20(|mtm|))上穿-25，收市>MA200、
// 收市>M10x0.90、量比>=0.95、唔喺lock，且WT/IDNR/UO後核心仍空倉 -> 0.5。
// 交返：Erg>25／滿90棒／入lock／核心接管。T方向維持機器。
function ergCoreOverlay(
  bars: SleeveBar[],
  baseFrac: number[],
  baseReasons: (string | null)[],
  machineReasons: (string | null)[],
  m10Values: (number | null)[],
  overlaysByIdx: (OverlayPoint | null)[]
): { frac: number[]; reasons: (string | null)[]; early: boolean[] } {
  const n = bars.length;
  const ema = (x: number[], period: number): number[] => {
    const a = 2 / (period + 1);
    const out = new Array(n).fill(NaN);
    let prev = NaN;
    for (let i = 0; i < n; i++) {
      if (!Number.isFinite(x[i])) continue;
      prev = Number.isFinite(prev) ? a * x[i] + (1 - a) * prev : x[i];
      out[i] = prev;
    }
    return out;
  };
  const mtm = bars.map((b, i) => i === 0 ? 0 : b.c - bars[i - 1].c);
  const num = ema(ema(mtm, 20), 5);
  const den = ema(ema(mtm.map(Math.abs), 20), 5);
  const erg = bars.map((_, i) => den[i] > 0 ? 100 * num[i] / den[i] : 0);
  const ma200 = bars.map((_, i) => {
    if (i < 199) return NaN;
    let t = 0;
    for (let j = i - 199; j <= i; j++) t += bars[j].c;
    return t / 200;
  });
  const volRatio20: (number | null)[] = bars.map((b, i) => {
    if (b.vol == null || i < 10) return null;
    const vs = bars.slice(Math.max(0, i - 20), i).map(x => x.vol).filter(x => x != null) as number[];
    if (vs.length < 10) return null;
    const avg = vs.reduce((a, x) => a + x, 0) / vs.length;
    return avg > 0 ? b.vol / avg : null;
  });
  const buy = erg.map((v, i) => i >= 50 && Number.isFinite(v) && Number.isFinite(erg[i - 1]) &&
    erg[i - 1] <= -25 && v > -25 &&
    Number.isFinite(ma200[i]) && bars[i].c > ma200[i] &&
    m10Values[i] != null && bars[i].c > m10Values[i]! * 0.90 &&
    (volRatio20[i] == null || volRatio20[i]! >= 0.95));
  const lock = new Array(n).fill(false);
  let inLock = false;
  for (let i = 0; i < n; i++) {
    if (machineReasons[i] === 'OVERRIDE_SELL') inLock = true;
    if (typeof machineReasons[i] === 'string' && machineReasons[i]!.startsWith('BUYBACK')) inLock = false;
    lock[i] = inLock;
  }
  const frac = [...baseFrac];
  const reasons = [...baseReasons];
  const early = new Array(n).fill(false);
  let entryIdx = -1;
  for (let i = 0; i < n; i++) {
    if (baseFrac[i] > 0) {
      entryIdx = -1;
      frac[i] = baseFrac[i];
      continue;
    }
    if (entryIdx >= 0) {
      if (erg[i] > 25 || i - entryIdx >= 90 || lock[i]) {
        entryIdx = -1;
        frac[i] = 0;
        reasons[i] = 'ERG_EARLY_OUT';
        continue;
      }
      frac[i] = (overlaysByIdx[i]?.wTfdr ?? 999) <= 60 ? 0.75 : 0.65;
      early[i] = true;
      continue;
    }
    if (buy[i] && !lock[i]) {
      entryIdx = i;
      frac[i] = (overlaysByIdx[i]?.wTfdr ?? 999) <= 60 ? 0.75 : 0.65;
      reasons[i] = 'ERG_EARLY_IN';
      early[i] = true;
    } else {
      frac[i] = 0;
    }
  }
  return { frac, reasons, early };
}

// ── Skewness核心提前半倉（2026-12-04 第5輪統計零件提煉，只改90%核心）──────
// 15棒日回報偏度 m3/m2^1.5 < -1，收市>MA200、日TFDR<=65、非S4、唔喺lock，
// 且WT/IDNR/UO/Erg後核心仍空倉 -> 提前倉（第13輪條件frac：日TFDR<=60嗰棒0.75、否則0.65）。
// 交返：偏度>1／滿90棒／入lock／核心接管。
function skewCoreOverlay(
  bars: SleeveBar[],
  baseFrac: number[],
  baseReasons: (string | null)[],
  machineReasons: (string | null)[],
  overlaysByIdx: (OverlayPoint | null)[],
  verdictsByIdx: (PuzzleVerdict | null)[]
): { frac: number[]; reasons: (string | null)[]; early: boolean[] } {
  const n = bars.length;
  const ret = bars.map((b, i) => i === 0 ? NaN : (b.c - bars[i - 1].c) / bars[i - 1].c);
  const skew = bars.map((_, i) => {
    if (i < 15) return NaN;
    const w = ret.slice(i - 14, i + 1);
    const m = w.reduce((a, x) => a + x, 0) / 15;
    const m2 = w.reduce((a, x) => a + (x - m) ** 2, 0) / 15;
    const m3 = w.reduce((a, x) => a + (x - m) ** 3, 0) / 15;
    return m2 > 0 ? m3 / Math.pow(m2, 1.5) : NaN;
  });
  const ma200 = bars.map((_, i) => {
    if (i < 199) return NaN;
    let t = 0;
    for (let j = i - 199; j <= i; j++) t += bars[j].c;
    return t / 200;
  });
  const buy = skew.map((v, i) => i >= 25 && Number.isFinite(v) && v < -1 &&
    Number.isFinite(ma200[i]) && bars[i].c > ma200[i] &&
    (overlaysByIdx[i]?.dTfdr ?? 999) <= 65 &&
    verdictsByIdx[i]?.marketState !== 'S4');
  const lock = new Array(n).fill(false);
  let inLock = false;
  for (let i = 0; i < n; i++) {
    if (machineReasons[i] === 'OVERRIDE_SELL') inLock = true;
    if (typeof machineReasons[i] === 'string' && machineReasons[i]!.startsWith('BUYBACK')) inLock = false;
    lock[i] = inLock;
  }
  const frac = [...baseFrac];
  const reasons = [...baseReasons];
  const early = new Array(n).fill(false);
  let entryIdx = -1;
  for (let i = 0; i < n; i++) {
    if (baseFrac[i] > 0) {
      entryIdx = -1;
      frac[i] = baseFrac[i];
      continue;
    }
    if (entryIdx >= 0) {
      if (skew[i] > 1 || i - entryIdx >= 90 || lock[i]) {
        entryIdx = -1;
        frac[i] = 0;
        reasons[i] = 'SKEW_EARLY_OUT';
        continue;
      }
      frac[i] = (overlaysByIdx[i]?.dTfdr ?? 999) <= 60 ? 0.7875 : 0.65;
      early[i] = true;
      continue;
    }
    if (buy[i] && !lock[i]) {
      entryIdx = i;
      frac[i] = (overlaysByIdx[i]?.dTfdr ?? 999) <= 60 ? 0.7875 : 0.65;
      reasons[i] = 'SKEW_EARLY_IN';
      early[i] = true;
    } else {
      frac[i] = 0;
    }
  }
  return { frac, reasons, early };
}

// ── 纏論零件核心提前半倉（2026-12-04 第6輪 chan.py 拆解提煉，只改90%核心）──
// 包含合併→分型封口確認→筆端點（頂底交替、同類取極值、合併K間隔>=3），串流確認防未來函數。
// 買入：底抬高(hlBot) 或 頂底遞進(segUp)；守門收市>MA200、日TFDR<=70、唔喺lock、疊齊核心空倉->0.5。
// 交返：核心接管／滿90棒／入lock。
// CHAN/BOP/NDUR/PPO提前frac條件版（第10輪）：週TFDR<=60嗰棒0.8，否則0.65（第11輪hi加大）。
function new4Frac(overlaysByIdx: (OverlayPoint | null)[], i: number, cond: boolean): number {
  return cond && (overlaysByIdx[i]?.wTfdr ?? 999) <= 60 ? 0.8375 : 0.65;
}
function chanCoreOverlay(
  bars: SleeveBar[],
  baseFrac: number[],
  baseReasons: (string | null)[],
  machineReasons: (string | null)[],
  overlaysByIdx: (OverlayPoint | null)[], condFrac = false
): { frac: number[]; reasons: (string | null)[]; early: boolean[] } {
  const n = bars.length;
  const signal = new Array(n).fill(false);
  interface MB { h: number; l: number; first: number; last: number }
  interface Endp { type: 'top' | 'bot'; price: number; mergedIdx: number }
  const merged: MB[] = [];
  const endps: Endp[] = [];
  const onEndpoint = (e: Endp, confirmIdx: number) => {
    const bots = endps.filter(x => x.type === 'bot');
    const tops = endps.filter(x => x.type === 'top');
    if (e.type === 'bot') {
      const prevBot = bots[bots.length - 2];
      if (prevBot && e.price > prevBot.price) signal[confirmIdx] = true;
    } else {
      const prevTop = tops[tops.length - 2];
      if (prevTop && e.price > prevTop.price && bots.length >= 2 && bots[bots.length - 1].price > bots[bots.length - 2].price) signal[confirmIdx] = true;
    }
  };
  const onFractal = (type: 'top' | 'bot', price: number, mergedIdx: number, confirmIdx: number) => {
    const last = endps[endps.length - 1];
    if (!last) { endps.push({ type, price, mergedIdx }); return; }
    if (last.type === type) {
      if ((type === 'top' && price > last.price) || (type === 'bot' && price < last.price)) {
        endps[endps.length - 1] = { type, price, mergedIdx };
      }
      return;
    }
    if (mergedIdx - last.mergedIdx >= 3 &&
      ((type === 'top' && price > last.price) || (type === 'bot' && price < last.price))) {
      const e: Endp = { type, price, mergedIdx };
      endps.push(e);
      onEndpoint(e, confirmIdx);
    }
  };
  for (let i = 0; i < n; i++) {
    const b = bars[i];
    if (!merged.length) { merged.push({ h: b.h, l: b.l, first: i, last: i }); continue; }
    const last = merged[merged.length - 1];
    const included = (b.h <= last.h && b.l >= last.l) || (b.h >= last.h && b.l <= last.l);
    if (included) {
      const prev = merged[merged.length - 2];
      const up = prev ? last.h > prev.h : b.c >= b.o;
      if (up) { last.h = Math.max(last.h, b.h); last.l = Math.max(last.l, b.l); }
      else { last.h = Math.min(last.h, b.h); last.l = Math.min(last.l, b.l); }
      last.last = i;
    } else {
      merged.push({ h: b.h, l: b.l, first: i, last: i });
      const k = merged.length - 3;
      if (k >= 1) {
        const a = merged[k - 1], c = merged[k], d = merged[k + 1];
        if (c.h > a.h && c.h > d.h) onFractal('top', c.h, k, i);
        else if (c.l < a.l && c.l < d.l) onFractal('bot', c.l, k, i);
      }
    }
  }
  const ma200 = bars.map((_, i) => {
    if (i < 199) return NaN;
    let t = 0;
    for (let j = i - 199; j <= i; j++) t += bars[j].c;
    return t / 200;
  });
  const buy = signal.map((v, i) => v && Number.isFinite(ma200[i]) && bars[i].c > ma200[i] &&
    (overlaysByIdx[i]?.dTfdr ?? 999) <= 70);
  const lock = new Array(n).fill(false);
  let inLock = false;
  for (let i = 0; i < n; i++) {
    if (machineReasons[i] === 'OVERRIDE_SELL') inLock = true;
    if (typeof machineReasons[i] === 'string' && machineReasons[i]!.startsWith('BUYBACK')) inLock = false;
    lock[i] = inLock;
  }
  const frac = [...baseFrac];
  const reasons = [...baseReasons];
  const early = new Array(n).fill(false);
  let entryIdx = -1;
  for (let i = 0; i < n; i++) {
    if (baseFrac[i] > 0) {
      entryIdx = -1;
      frac[i] = baseFrac[i];
      continue;
    }
    if (entryIdx >= 0) {
      if (i - entryIdx >= 90 || lock[i]) {
        entryIdx = -1;
        frac[i] = 0;
        reasons[i] = 'CHAN_EARLY_OUT';
        continue;
      }
      frac[i] = new4Frac(overlaysByIdx, i, condFrac);
      early[i] = true;
      continue;
    }
    if (buy[i] && !lock[i]) {
      entryIdx = i;
      frac[i] = new4Frac(overlaysByIdx, i, condFrac);
      reasons[i] = 'CHAN_EARLY_IN';
      early[i] = true;
    } else {
      frac[i] = 0;
    }
  }
  return { frac, reasons, early };
}

// ── BOP核心提前半倉（2026-12-04 第6輪提煉，只改90%核心）──────────────────────
// BOP=SMA14((C-O)/(H-L))上穿-0.15，收市>MA200、日TFDR<=65、非S4、唔喺lock、疊齊核心空倉->0.5。
// 交返：BOP>0.15／滿90棒／入lock／核心接管。
function bopCoreOverlay(
  bars: SleeveBar[],
  baseFrac: number[],
  baseReasons: (string | null)[],
  machineReasons: (string | null)[],
  overlaysByIdx: (OverlayPoint | null)[],
  verdictsByIdx: (PuzzleVerdict | null)[], condFrac = false
): { frac: number[]; reasons: (string | null)[]; early: boolean[] } {
  const n = bars.length;
  const raw = bars.map(b => (b.h > b.l ? (b.c - b.o) / (b.h - b.l) : 0));
  const bop = bars.map((_, i) => {
    if (i < 13) return NaN;
    let t = 0;
    for (let j = i - 13; j <= i; j++) t += raw[j];
    return t / 14;
  });
  const ma200 = bars.map((_, i) => {
    if (i < 199) return NaN;
    let t = 0;
    for (let j = i - 199; j <= i; j++) t += bars[j].c;
    return t / 200;
  });
  const buy = bop.map((v, i) => i >= 20 && Number.isFinite(v) && Number.isFinite(bop[i - 1]) &&
    bop[i - 1] <= -0.15 && v > -0.15 &&
    Number.isFinite(ma200[i]) && bars[i].c > ma200[i] &&
    (overlaysByIdx[i]?.dTfdr ?? 999) <= 65 &&
    verdictsByIdx[i]?.marketState !== 'S4');
  const lock = new Array(n).fill(false);
  let inLock = false;
  for (let i = 0; i < n; i++) {
    if (machineReasons[i] === 'OVERRIDE_SELL') inLock = true;
    if (typeof machineReasons[i] === 'string' && machineReasons[i]!.startsWith('BUYBACK')) inLock = false;
    lock[i] = inLock;
  }
  const frac = [...baseFrac];
  const reasons = [...baseReasons];
  const early = new Array(n).fill(false);
  let entryIdx = -1;
  for (let i = 0; i < n; i++) {
    if (baseFrac[i] > 0) { entryIdx = -1; frac[i] = baseFrac[i]; continue; }
    if (entryIdx >= 0) {
      if (bop[i] > 0.15 || i - entryIdx >= 90 || lock[i]) {
        entryIdx = -1; frac[i] = 0; reasons[i] = 'BOP_EARLY_OUT'; continue;
      }
      frac[i] = new4Frac(overlaysByIdx, i, condFrac); early[i] = true; continue;
    }
    if (buy[i] && !lock[i]) {
      entryIdx = i; frac[i] = new4Frac(overlaysByIdx, i, condFrac); reasons[i] = 'BOP_EARLY_IN'; early[i] = true;
    } else frac[i] = 0;
  }
  return { frac, reasons, early };
}

// ── NDUR252核心提前半倉（2026-12-04 第7輪提煉，只改90%核心）──────────────
// 距252日收市高位燭數由>150跌穿150（長水底後創新高）＋量比>=1.0、唔喺lock、
// 疊齊核心空倉->0.5。交返：距高位<30棒／滿90棒／入lock／核心接管。
function ndurCoreOverlay(
  bars: SleeveBar[],
  baseFrac: number[],
  baseReasons: (string | null)[],
  machineReasons: (string | null)[],
  overlaysByIdx: (OverlayPoint | null)[] = [], condFrac = false
): { frac: number[]; reasons: (string | null)[]; early: boolean[] } {
  const n = bars.length;
  const ndur = bars.map((_, i) => {
    let hh = -Infinity, hi = i;
    for (let j = Math.max(0, i - 251); j <= i; j++) if (bars[j].c >= hh) { hh = bars[j].c; hi = j; }
    return -(i - hi);
  });
  const buy = ndur.map((v, i) => {
    if (i < 262 || !(ndur[i - 1] <= -150 && v > -150)) return false;
    if (bars[i].vol == null) return true;
    const vs = bars.slice(Math.max(0, i - 20), i).map(b => b.vol).filter(x => x != null) as number[];
    if (vs.length < 10) return true;
    const avg = vs.reduce((a, b) => a + b, 0) / vs.length;
    return avg > 0 && bars[i].vol! / avg >= 1.0;
  });
  const lock = new Array(n).fill(false);
  let inLock = false;
  for (let i = 0; i < n; i++) {
    if (machineReasons[i] === 'OVERRIDE_SELL') inLock = true;
    if (typeof machineReasons[i] === 'string' && machineReasons[i]!.startsWith('BUYBACK')) inLock = false;
    lock[i] = inLock;
  }
  const frac = [...baseFrac];
  const reasons = [...baseReasons];
  const early = new Array(n).fill(false);
  let entryIdx = -1;
  for (let i = 0; i < n; i++) {
    if (baseFrac[i] > 0) { entryIdx = -1; frac[i] = baseFrac[i]; continue; }
    if (entryIdx >= 0) {
      if (ndur[i] > -30 || i - entryIdx >= 90 || lock[i]) {
        entryIdx = -1; frac[i] = 0; reasons[i] = 'NDUR_EARLY_OUT'; continue;
      }
      frac[i] = new4Frac(overlaysByIdx, i, condFrac); early[i] = true; continue;
    }
    if (buy[i] && !lock[i]) {
      entryIdx = i; frac[i] = new4Frac(overlaysByIdx, i, condFrac); reasons[i] = 'NDUR_EARLY_IN'; early[i] = true;
    } else frac[i] = 0;
  }
  return { frac, reasons, early };
}

// ── PPO核心提前半倉（2026-12-04 第7輪提煉，只改90%核心）───────────────────
// PPO(8,21)=100*(EMA8-EMA21)/EMA21上穿0，收市>MA200、日TFDR<=65、非S4、唔喺lock、
// 疊齊核心空倉->0.5。交返：PPO(8,21)>2／滿90棒／入lock／核心接管。
function ppoCoreOverlay(
  bars: SleeveBar[], baseFrac: number[], baseReasons: (string | null)[],
  machineReasons: (string | null)[], overlaysByIdx: (OverlayPoint | null)[],
  verdictsByIdx: (PuzzleVerdict | null)[], condFrac = false
): { frac: number[]; reasons: (string | null)[]; early: boolean[] } {
  const n = bars.length;
  const closes = bars.map(b => b.c);
  const ef = emaSeries(closes, 8), es = emaSeries(closes, 21);
  const ppo = closes.map((_, i) => es[i] > 0 ? 100 * (ef[i] - es[i]) / es[i] : NaN);
  const ma200 = bars.map((_, i) => {
    if (i < 199) return NaN;
    let t = 0; for (let j = i - 199; j <= i; j++) t += bars[j].c;
    return t / 200;
  });
  const buy = ppo.map((v, i) => i >= 40 && Number.isFinite(v) && Number.isFinite(ppo[i - 1]) &&
    ppo[i - 1] <= 0 && v > 0 && Number.isFinite(ma200[i]) && bars[i].c > ma200[i] &&
    (overlaysByIdx[i]?.dTfdr ?? 999) <= 65 && verdictsByIdx[i]?.marketState !== 'S4');
  const lock = new Array(n).fill(false); let inLock = false;
  for (let i = 0; i < n; i++) {
    if (machineReasons[i] === 'OVERRIDE_SELL') inLock = true;
    if (typeof machineReasons[i] === 'string' && machineReasons[i]!.startsWith('BUYBACK')) inLock = false;
    lock[i] = inLock;
  }
  const frac = [...baseFrac], reasons = [...baseReasons], early = new Array(n).fill(false);
  let entryIdx = -1;
  for (let i = 0; i < n; i++) {
    if (baseFrac[i] > 0) { entryIdx = -1; frac[i] = baseFrac[i]; continue; }
    if (entryIdx >= 0) {
      if (ppo[i] > 2 || i - entryIdx >= 90 || lock[i]) {
        entryIdx = -1; frac[i] = 0; reasons[i] = 'PPO_EARLY_OUT'; continue;
      }
      frac[i] = new4Frac(overlaysByIdx, i, condFrac); early[i] = true; continue;
    }
    if (buy[i] && !lock[i]) { entryIdx = i; frac[i] = new4Frac(overlaysByIdx, i, condFrac); reasons[i] = 'PPO_EARLY_IN'; early[i] = true; }
    else frac[i] = 0;
  }
  return { frac, reasons, early };
}

// ── 大頂回吐保護（只改90%核心，2026-12-04 Peter指出1300大頂近兩個月唔沽）──
// 核心在場期間由入場收市計曾升≥50%，而近90棒內嘅峰值收市跌返一半（收市≤峰×0.5）
// → 武裝至核心本身出場（frac=0）先重置。第13輪提煉：滿倉棒封頂改深度形
// clamp(0.60-(1-收市/峰值),0.25,0.5)，跌得越深封得越低；提前棒保持提前frac唔封頂。
// 逐隻驗收42隻零跌（回吐類鐵律），10%做T逐隻$0。
function gbProtectCoreOverlay(
  bars: SleeveBar[], baseFrac: number[], baseReasons: (string | null)[]
): { frac: number[]; reasons: (string | null)[] } {
  const frac = [...baseFrac], reasons = [...baseReasons];
  let inEp = false, peak = 0, entryC = 0, blocked = false, peakIdx = 0;
  for (let i = 0; i < bars.length; i++) {
    if (baseFrac[i] <= 0) { inEp = false; blocked = false; peak = 0; continue; }
    if (!inEp) { inEp = true; entryC = bars[i].c; peak = bars[i].c; peakIdx = i; }
    if (bars[i].c > peak) { peak = bars[i].c; peakIdx = i; }
    if (!blocked && peak / entryC - 1 >= 0.5 && bars[i].c <= peak * 0.5 && i - peakIdx <= 90) blocked = true;
    if (blocked && baseFrac[i] >= 0.99) {
      frac[i] = Math.min(baseFrac[i], Math.max(0.25, Math.min(0.5, 0.60 - (1 - bars[i].c / peak))));
      reasons[i] = 'GB_PROTECT';
    }
  }
  return { frac, reasons };
}


// ── Guppy MMA核心提前半倉（2026-12-04 第8輪提煉，只改90%核心）────────────
// spread=(mean EMA(3,5,8,10,12,15)-mean EMA(30,35,40,45,50,60))/close*100
// 上穿EMA5(spread)且spread<0.25、收市>MA200、日TFDR<=65、唔喺lock、疊齊核心空倉->0.5。
// 交返：spread>2／滿90棒／入lock／核心接管。
function guppyCoreOverlay(
  bars: SleeveBar[], baseFrac: number[], baseReasons: (string | null)[],
  machineReasons: (string | null)[], overlaysByIdx: (OverlayPoint | null)[]
): { frac: number[]; reasons: (string | null)[]; early: boolean[] } {
  const n = bars.length;
  const closes = bars.map(b => b.c);
  const shorts = [3, 5, 8, 10, 12, 15].map(p => emaSeries(closes, p));
  const longs = [30, 35, 40, 45, 50, 60].map(p => emaSeries(closes, p));
  const spread = closes.map((v, i) => i >= 60
    ? 100 * ((shorts.reduce((a, x) => a + x[i], 0) / 6) - (longs.reduce((a, x) => a + x[i], 0) / 6)) / v
    : NaN);
  const sig = new Array(n).fill(NaN);
  let prev = NaN;
  for (let i = 0; i < n; i++) {
    if (!Number.isFinite(spread[i])) continue;
    prev = Number.isFinite(prev) ? (2 / 6) * spread[i] + (1 - 2 / 6) * prev : spread[i];
    sig[i] = prev;
  }
  const ma200 = bars.map((_, i) => {
    if (i < 199) return NaN;
    let t = 0; for (let j = i - 199; j <= i; j++) t += bars[j].c;
    return t / 200;
  });
  const buy = spread.map((v, i) => i >= 70 && Number.isFinite(v) && v < 0.25 &&
    Number.isFinite(sig[i]) && Number.isFinite(spread[i - 1]) && Number.isFinite(sig[i - 1]) &&
    v > sig[i] && spread[i - 1] <= sig[i - 1] &&
    Number.isFinite(ma200[i]) && bars[i].c > ma200[i] &&
    (overlaysByIdx[i]?.dTfdr ?? 999) <= 65);
  const lock = new Array(n).fill(false); let inLock = false;
  for (let i = 0; i < n; i++) {
    if (machineReasons[i] === 'OVERRIDE_SELL') inLock = true;
    if (typeof machineReasons[i] === 'string' && machineReasons[i]!.startsWith('BUYBACK')) inLock = false;
    lock[i] = inLock;
  }
  const frac = [...baseFrac], reasons = [...baseReasons], early = new Array(n).fill(false);
  let entryIdx = -1;
  for (let i = 0; i < n; i++) {
    if (baseFrac[i] > 0) { entryIdx = -1; frac[i] = baseFrac[i]; continue; }
    if (entryIdx >= 0) {
      if (spread[i] > 2 || i - entryIdx >= 90 || lock[i]) {
        entryIdx = -1; frac[i] = 0; reasons[i] = 'GUPPY_EARLY_OUT'; continue;
      }
      frac[i] = (overlaysByIdx[i]?.wTfdr ?? 999) <= 60 ? 0.75 : 0.65; early[i] = true; continue;
    }
    if (buy[i] && !lock[i]) { entryIdx = i; frac[i] = (overlaysByIdx[i]?.wTfdr ?? 999) <= 60 ? 0.75 : 0.65; reasons[i] = 'GUPPY_EARLY_IN'; early[i] = true; }
    else frac[i] = 0;
  }
  return { frac, reasons, early };
}


// ── UPDAY核心提前半倉（2026-12-04 第9輪提煉，只改90%核心）──────────────
// UPDAY20=近20棒收市高過前收市百分比。昨日<40且昨日<=前日、今日>昨日轉向，
// 收市>MA200、量比20缺失或<0.85（乾量）、唔喺lock、疊齊核心空倉->0.5。
// 交返：UPDAY>65／滿90棒／入lock／核心接管。
function updayCoreOverlay(
  bars: SleeveBar[], baseFrac: number[], baseReasons: (string | null)[],
  machineReasons: (string | null)[]
): { frac: number[]; reasons: (string | null)[]; early: boolean[] } {
  const n = bars.length;
  const up = new Array(n).fill(NaN);
  for (let i = 20; i < n; i++) {
    let u = 0; for (let j = i - 19; j <= i; j++) if (bars[j].c > bars[j - 1].c) u++;
    up[i] = 100 * u / 20;
  }
  const ma200 = bars.map((_, i) => {
    if (i < 199) return NaN;
    let t = 0; for (let j = i - 199; j <= i; j++) t += bars[j].c;
    return t / 200;
  });
  const volRatio = bars.map((b, i) => {
    if (b.vol == null || i < 10) return null;
    const vs = bars.slice(Math.max(0, i - 20), i).map(x => x.vol).filter(x => x != null) as number[];
    if (vs.length < 10) return null;
    const avg = vs.reduce((a, x) => a + x, 0) / vs.length;
    return avg > 0 ? b.vol / avg : null;
  });
  const buy = up.map((v, i) => i >= 40 && Number.isFinite(v) &&
    Number.isFinite(up[i - 1]) && Number.isFinite(up[i - 2]) &&
    up[i - 1] < 40 && up[i - 1] <= up[i - 2] && v > up[i - 1] &&
    Number.isFinite(ma200[i]) && bars[i].c > ma200[i] &&
    (volRatio[i] == null || volRatio[i]! < 0.85));
  const lock = new Array(n).fill(false); let inLock = false;
  for (let i = 0; i < n; i++) {
    if (machineReasons[i] === 'OVERRIDE_SELL') inLock = true;
    if (typeof machineReasons[i] === 'string' && machineReasons[i]!.startsWith('BUYBACK')) inLock = false;
    lock[i] = inLock;
  }
  const frac = [...baseFrac], reasons = [...baseReasons], early = new Array(n).fill(false);
  let entryIdx = -1;
  for (let i = 0; i < n; i++) {
    if (baseFrac[i] > 0) { entryIdx = -1; frac[i] = baseFrac[i]; continue; }
    if (entryIdx >= 0) {
      if (up[i] > 65 || i - entryIdx >= 90 || lock[i]) {
        entryIdx = -1; frac[i] = 0; reasons[i] = 'UPDAY_EARLY_OUT'; continue;
      }
      frac[i] = 0.5; early[i] = true; continue;
    }
    if (buy[i] && !lock[i]) { entryIdx = i; frac[i] = 0.5; reasons[i] = 'UPDAY_EARLY_IN'; early[i] = true; }
    else frac[i] = 0;
  }
  return { frac, reasons, early };
}

// ── KRATIO核心提前半倉（2026-12-04 第10輪提煉，只改90%核心）────────────
// K-ratio60=log收市60棒回歸 slope/SE(slope)/sqrt(60)。上穿0.5、收市>MA200、
// 量比20缺失或<0.85、唔喺lock、疊齊核心空倉->0.5。交返：K<0/90棒/lock/接管。
function kratioCoreOverlay(
  bars: SleeveBar[], baseFrac: number[], baseReasons: (string | null)[],
  machineReasons: (string | null)[]
): { frac: number[]; reasons: (string | null)[]; early: boolean[] } {
  const n = bars.length, w = 60;
  const lc = bars.map(b => Math.log(b.c));
  const kr = new Array(n).fill(NaN);
  for (let i = w - 1; i < n; i++) {
    const a = i - w + 1;
    let sy = 0, siy = 0, sy2 = 0;
    for (let j = a; j <= i; j++) { sy += lc[j]; siy += j * lc[j]; sy2 += lc[j] * lc[j]; }
    const sx = w * (a + i) / 2;
    const sxx = (i * (i + 1) * (2 * i + 1) - (a - 1) * a * (2 * a - 1)) / 6;
    const den = w * sxx - sx * sx;
    if (den === 0) continue;
    const slope = (w * siy - sx * sy) / den, inter = (sy - slope * sx) / w;
    const sse = Math.max(0, sy2 - inter * sy - slope * siy);
    const se = Math.sqrt(sse / Math.max(1, w - 2) / (sxx - sx * sx / w));
    if (se > 0) kr[i] = slope / se / Math.sqrt(w);
  }
  const ma200 = bars.map((_, i) => {
    if (i < 199) return NaN;
    let t = 0; for (let j = i - 199; j <= i; j++) t += bars[j].c;
    return t / 200;
  });
  const volRatio = bars.map((b, i) => {
    if (b.vol == null || i < 10) return null;
    const vs = bars.slice(Math.max(0, i - 20), i).map(x => x.vol).filter(x => x != null) as number[];
    if (vs.length < 10) return null;
    const avg = vs.reduce((a, x) => a + x, 0) / vs.length;
    return avg > 0 ? b.vol / avg : null;
  });
  const buy = kr.map((v, i) => i >= 80 && Number.isFinite(v) && Number.isFinite(kr[i - 1]) &&
    kr[i - 1] <= 0.5 && v > 0.5 && Number.isFinite(ma200[i]) && bars[i].c > ma200[i] &&
    (volRatio[i] == null || volRatio[i]! < 0.85));
  const lock = new Array(n).fill(false); let inLock = false;
  for (let i = 0; i < n; i++) {
    if (machineReasons[i] === 'OVERRIDE_SELL') inLock = true;
    if (typeof machineReasons[i] === 'string' && machineReasons[i]!.startsWith('BUYBACK')) inLock = false;
    lock[i] = inLock;
  }
  const frac = [...baseFrac], reasons = [...baseReasons], early = new Array(n).fill(false);
  let entryIdx = -1;
  for (let i = 0; i < n; i++) {
    if (baseFrac[i] > 0) { entryIdx = -1; frac[i] = baseFrac[i]; continue; }
    if (entryIdx >= 0) {
      if (kr[i] < 0 || i - entryIdx >= 90 || lock[i]) {
        entryIdx = -1; frac[i] = 0; reasons[i] = 'KRATIO_EARLY_OUT'; continue;
      }
      frac[i] = 0.75; early[i] = true; continue;
    }
    if (buy[i] && !lock[i]) { entryIdx = i; frac[i] = 0.75; reasons[i] = 'KRATIO_EARLY_IN'; early[i] = true; }
    else frac[i] = 0;
  }
  return { frac, reasons, early };
}

// ── KERNELDEV核心提前半倉（2026-12-04 第13輪提煉，只改90%核心）────────
// KERNELDEV=(log收市-Nadaraya-Watson kernel估計)×100，近60棒Gaussian權重bandwidth15。
// 昨日≤3今日>3、收市>MA200、收市>月MA10×0.90、量比20缺失或<0.85、唔喺lock、
// 疊齊核心空倉->0.5。交返：KERNELDEV<2／滿90棒／入lock／核心接管。
function kernelCoreOverlay(
  bars: SleeveBar[], baseFrac: number[], baseReasons: (string | null)[],
  machineReasons: (string | null)[], maVals: (number | null)[]
): { frac: number[]; reasons: (string | null)[]; early: boolean[] } {
  const n = bars.length, w = 60, bw = 15;
  const lp = bars.map(b => Math.log(b.c));
  const kd = new Array(n).fill(NaN);
  for (let i = w - 1; i < n; i++) {
    let sw = 0, swy = 0;
    for (let j = 0; j < w; j++) {
      const u = (w - 1 - j) / bw;
      const wgt = Math.exp(-0.5 * u * u);
      sw += wgt; swy += wgt * lp[i - w + 1 + j];
    }
    kd[i] = (lp[i] - swy / sw) * 100;
  }
  const ma200 = bars.map((_, i) => {
    if (i < 199) return NaN;
    let t = 0; for (let j = i - 199; j <= i; j++) t += bars[j].c;
    return t / 200;
  });
  const volRatio = bars.map((b, i) => {
    if (b.vol == null || i < 10) return null;
    const vs = bars.slice(Math.max(0, i - 20), i).map(x => x.vol).filter(x => x != null) as number[];
    if (vs.length < 10) return null;
    const avg = vs.reduce((a, x) => a + x, 0) / vs.length;
    return avg > 0 ? b.vol / avg : null;
  });
  const buy = kd.map((v, i) => i >= 100 && Number.isFinite(v) && Number.isFinite(kd[i - 1]) &&
    kd[i - 1] <= 3 && v > 3 && Number.isFinite(ma200[i]) && bars[i].c > ma200[i] &&
    maVals[i] != null && bars[i].c > maVals[i]! * 0.90 &&
    (volRatio[i] == null || volRatio[i]! < 0.85));
  const lock = new Array(n).fill(false); let inLock = false;
  for (let i = 0; i < n; i++) {
    if (machineReasons[i] === 'OVERRIDE_SELL') inLock = true;
    if (typeof machineReasons[i] === 'string' && machineReasons[i]!.startsWith('BUYBACK')) inLock = false;
    lock[i] = inLock;
  }
  const frac = [...baseFrac], reasons = [...baseReasons], early = new Array(n).fill(false);
  let entryIdx = -1;
  for (let i = 0; i < n; i++) {
    if (baseFrac[i] > 0) { entryIdx = -1; frac[i] = baseFrac[i]; continue; }
    if (entryIdx >= 0) {
      if ((Number.isFinite(kd[i]) && kd[i] < 2) || i - entryIdx >= 90 || lock[i]) {
        entryIdx = -1; frac[i] = 0; reasons[i] = 'KERNEL_EARLY_OUT'; continue;
      }
      frac[i] = 0.5; early[i] = true; continue;
    }
    if (buy[i] && !lock[i]) { entryIdx = i; frac[i] = 0.5; reasons[i] = 'KERNEL_EARLY_IN'; early[i] = true; }
    else frac[i] = 0;
  }
  return { frac, reasons, early };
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
  CONF_ATRSIBUYA: 'AT 腿買入（AlphaTrend＋RSI A版）',
  CONF_BK70CROSSNOVCP: 'BK 腿買入（BK70 上穿・noVCP；入場閘：上次盈利BK沽價×1.11以內先准入）',
  AT_SELL: 'AT 腿沽出（AlphaTrend 止蝕線）',
  AT_MAX60: 'AT 腿到期沽出（最長60棒）',
  BK_MAX90: 'BK 腿到期沽出（最長90棒）',
  BK_UW: 'BK腿REB underwater出場（REB模式買入、持有≥38棒、蝕≥19%、期間收市峰值升幅≤5.5%、當日非S4，同日收市全沽）',
  CONF_GSPTD70: 'GSPT腿買入（超賣提煉d70：X4-X5<-70且EDF1<8）',
  GSPT_MAX90: 'GSPT腿到期沽出（最長90棒）',
  CONF_QDBD48: '低吸腿買入（錢袋提煉qdB：買1＋13棒內大升＋dTFDR≤48）',
  QDB_TP15: '低吸腿止賺沽出（+15%）',
  QDB_SELL1: '低吸腿沽出（賣1）',
  QDB_MAX60: '低吸腿到期沽出（最長60棒）',
  CONF_NKURT20: '峰度腿買入（20棒回報超額峰度>5＋日TFDR≤65＋非S4＋收市>MA200）',
  NKURT_TP18: '峰度腿止賺沽出（+18%）',
  NKURT_MAX90: '峰度腿到期沽出（最長90棒）',
  GB_T_EXIT: '做T回吐出場（曾升≥50%後由近90棒峰值跌一半全沽，同一腿90棒內唔再買）',
  WT_EARLY_IN: '核心提前半倉（WaveTrend超賣WT1<-60＋量比≥1＋月TFDR≤60）',
  WT_EARLY_OUT: '核心提前半倉交返（WT1>60／滿90棒／鎖定）',
  IDNR_EARLY_IN: '核心提前半倉（ID/NR4窄幅突破＋非S4＋收市>MA50）',
  IDNR_EARLY_OUT: '核心提前半倉交返（跌穿前5日最低／滿90棒／核心接管）',
  UO_EARLY_IN: '核心提前半倉（Ultimate Oscillator超賣轉向＋收市>M10×0.85）',
  UO_EARLY_OUT: '核心提前半倉交返（UO>70／滿45棒／鎖定／核心接管）',
  ERG_EARLY_IN: '核心提前半倉（Ergodic上穿-25＋收市>MA200＋近M10）',
  ERG_EARLY_OUT: '核心提前半倉交返（Erg>25／滿90棒／鎖定／核心接管）',
  SKEW_EARLY_IN: '核心提前半倉（回報偏度<-1＋收市>MA200＋日TFDR≤65）',
  SKEW_EARLY_OUT: '核心提前半倉交返（偏度>1／滿90棒／鎖定／核心接管）',
  CHAN_EARLY_IN: '核心提前半倉（纏論底抬高/頂底遞進＋收市>MA200＋日TFDR≤70）',
  CHAN_EARLY_OUT: '核心提前半倉交返（滿90棒／鎖定／核心接管）',
  BOP_EARLY_IN: '核心提前半倉（BOP上穿-0.15＋收市>MA200＋日TFDR≤65＋非S4）',
  BOP_EARLY_OUT: '核心提前半倉交返（BOP>0.15／滿90棒／鎖定／核心接管）',
  NDUR_EARLY_IN: '核心提前半倉（NDUR距252日高>150棒後創新高＋量比≥1）',
  NDUR_EARLY_OUT: '核心提前半倉交返（距252日高<30棒／滿90棒／鎖定／核心接管）',
  PPO_EARLY_IN: '核心提前半倉（PPO(8,21)上穿0＋收市>MA200＋日TFDR≤65＋非S4）',
  PPO_EARLY_OUT: '核心提前半倉交返（PPO>2／滿90棒／鎖定／核心接管）',
  GB_PROTECT: '核心回吐保護（曾升≥50%後由近90棒峰值跌一半，滿倉按跌深封頂0.25–0.5）',
  GUPPY_EARLY_IN: '核心提前半倉（Guppy MMA spread上穿訊號線＋收市>MA200＋日TFDR≤65）',
  GUPPY_EARLY_OUT: '核心提前半倉交返（Guppy spread>2／滿90棒／鎖定／核心接管）',
  UPDAY_EARLY_IN: '核心提前半倉（升日比例低位轉向＋收市>MA200＋乾量）',
  UPDAY_EARLY_OUT: '核心提前半倉交返（升日比例>65／滿90棒／鎖定／核心接管）',
  KRATIO_EARLY_IN: '核心提前半倉（K-ratio60上穿0.5＋收市>MA200＋乾量）',
  KRATIO_EARLY_OUT: '核心提前半倉交返（K-ratio<0／滿90棒／鎖定／核心接管）',
  KERNEL_EARLY_IN: '核心提前半倉（Kernel偏離上穿+3%＋收市>MA200＋近M10＋乾量）',
  KERNEL_EARLY_OUT: '核心提前半倉交返（Kernel偏離<2／滿90棒／鎖定／核心接管）'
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

// ── 主函數 ──────────────────────────────────────────────────────────────────
export function runSleeveBacktest(
  klines: RawKline[],
  initialCapital = 1_000_000,
  // Production opts: sameDayCloseBuy + bullDipGate vol085 + confMode atRsiBuy-A+bkNoVCP + bkExit max90.
  opts: { sameDayCloseBuy?: boolean; bullDipGate?: 'off' | 'vol085'; confMode?: 'off' | 'atRsiBuy-A+bkNoVCP'; bkExit?: 'off' | 'max90'; gsptD70?: boolean; qdbTp15?: boolean; wtCoreHalf?: boolean; idnrCoreHalf?: boolean; uoCoreHalf?: boolean; ergCoreHalf?: boolean; skewCoreHalf?: boolean; nkurtT?: boolean; chanCoreHalf?: boolean; bopCoreHalf?: boolean; ndurCoreHalf?: boolean; ppoCoreHalf?: boolean; gbCoreProtect?: boolean; guppyCoreHalf?: boolean; updayCoreHalf?: boolean; kratioCoreHalf?: boolean; kernelCoreHalf?: boolean; condNew4Frac?: boolean; tGivebackExit?: boolean; e4solo?: { exit: 'tp05' | 'tpDecay' | 'tpDecayF' | 'tpDecayL' | 'tpDecayH'; frac: number; sConfirm?: number; lConfirm?: number; block?: boolean[] } } = {}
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
  const topWin = confirmWindows(n, divEvents);
  const ms = monthlyMacd(bars);
  const signals = macdSignals(ms);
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
      confirm: extConfirm
    },
    15,
    gateA
  );

  // 90% core simulation (optional WT early-half overlay; T direction stays machine), then 10% T sleeve.
  const wtOverlay = opts.wtCoreHalf === true ? wtCoreOverlay(bars, machine.frac, machine.reasons, overlaysByIdx) : null;
  const idnrOverlay = opts.idnrCoreHalf === true
    ? idnrCoreOverlay(bars, wtOverlay ? wtOverlay.frac : machine.frac, wtOverlay ? wtOverlay.reasons : machine.reasons, verdictsByIdx)
    : null;
  const uoOverlay = opts.uoCoreHalf === true
    ? uoCoreOverlay(
        bars,
        idnrOverlay ? idnrOverlay.frac : wtOverlay ? wtOverlay.frac : machine.frac,
        idnrOverlay ? idnrOverlay.reasons : wtOverlay ? wtOverlay.reasons : machine.reasons,
        machine.reasons,
        maVals
      )
    : null;
  const ergOverlay = opts.ergCoreHalf === true
    ? ergCoreOverlay(
        bars,
        uoOverlay ? uoOverlay.frac : idnrOverlay ? idnrOverlay.frac : wtOverlay ? wtOverlay.frac : machine.frac,
        uoOverlay ? uoOverlay.reasons : idnrOverlay ? idnrOverlay.reasons : wtOverlay ? wtOverlay.reasons : machine.reasons,
        machine.reasons,
        maVals,
        overlaysByIdx
      )
    : null;
  const skewOverlay = opts.skewCoreHalf === true
    ? skewCoreOverlay(
        bars,
        ergOverlay ? ergOverlay.frac : uoOverlay ? uoOverlay.frac : idnrOverlay ? idnrOverlay.frac : wtOverlay ? wtOverlay.frac : machine.frac,
        ergOverlay ? ergOverlay.reasons : uoOverlay ? uoOverlay.reasons : idnrOverlay ? idnrOverlay.reasons : wtOverlay ? wtOverlay.reasons : machine.reasons,
        machine.reasons,
        overlaysByIdx,
        verdictsByIdx
      )
    : null;
  const chanOverlay = opts.chanCoreHalf === true
    ? chanCoreOverlay(
        bars,
        skewOverlay ? skewOverlay.frac : ergOverlay ? ergOverlay.frac : uoOverlay ? uoOverlay.frac : idnrOverlay ? idnrOverlay.frac : wtOverlay ? wtOverlay.frac : machine.frac,
        skewOverlay ? skewOverlay.reasons : ergOverlay ? ergOverlay.reasons : uoOverlay ? uoOverlay.reasons : idnrOverlay ? idnrOverlay.reasons : wtOverlay ? wtOverlay.reasons : machine.reasons,
        machine.reasons,
        overlaysByIdx,
        opts.condNew4Frac === true
      )
    : null;
  const bopOverlay = opts.bopCoreHalf === true
    ? bopCoreOverlay(bars, chanOverlay ? chanOverlay.frac : skewOverlay ? skewOverlay.frac : ergOverlay ? ergOverlay.frac : uoOverlay ? uoOverlay.frac : idnrOverlay ? idnrOverlay.frac : wtOverlay ? wtOverlay.frac : machine.frac, chanOverlay ? chanOverlay.reasons : skewOverlay ? skewOverlay.reasons : ergOverlay ? ergOverlay.reasons : uoOverlay ? uoOverlay.reasons : idnrOverlay ? idnrOverlay.reasons : wtOverlay ? wtOverlay.reasons : machine.reasons, machine.reasons, overlaysByIdx, verdictsByIdx, opts.condNew4Frac === true)
    : null;
  const ndurOverlay = opts.ndurCoreHalf === true
    ? ndurCoreOverlay(bars, bopOverlay ? bopOverlay.frac : chanOverlay ? chanOverlay.frac : skewOverlay ? skewOverlay.frac : ergOverlay ? ergOverlay.frac : uoOverlay ? uoOverlay.frac : idnrOverlay ? idnrOverlay.frac : wtOverlay ? wtOverlay.frac : machine.frac, bopOverlay ? bopOverlay.reasons : chanOverlay ? chanOverlay.reasons : skewOverlay ? skewOverlay.reasons : ergOverlay ? ergOverlay.reasons : uoOverlay ? uoOverlay.reasons : idnrOverlay ? idnrOverlay.reasons : wtOverlay ? wtOverlay.reasons : machine.reasons, machine.reasons, overlaysByIdx, opts.condNew4Frac === true)
    : null;
  const ppoOverlay = opts.ppoCoreHalf === true
    ? ppoCoreOverlay(bars, ndurOverlay ? ndurOverlay.frac : bopOverlay ? bopOverlay.frac : chanOverlay ? chanOverlay.frac : skewOverlay ? skewOverlay.frac : ergOverlay ? ergOverlay.frac : uoOverlay ? uoOverlay.frac : idnrOverlay ? idnrOverlay.frac : wtOverlay ? wtOverlay.frac : machine.frac, ndurOverlay ? ndurOverlay.reasons : bopOverlay ? bopOverlay.reasons : chanOverlay ? chanOverlay.reasons : skewOverlay ? skewOverlay.reasons : ergOverlay ? ergOverlay.reasons : uoOverlay ? uoOverlay.reasons : idnrOverlay ? idnrOverlay.reasons : wtOverlay ? wtOverlay.reasons : machine.reasons, machine.reasons, overlaysByIdx, verdictsByIdx, opts.condNew4Frac === true)
    : null;
  const gbOverlay = opts.gbCoreProtect === true
    ? gbProtectCoreOverlay(bars, ppoOverlay ? ppoOverlay.frac : ndurOverlay ? ndurOverlay.frac : bopOverlay ? bopOverlay.frac : chanOverlay ? chanOverlay.frac : skewOverlay ? skewOverlay.frac : ergOverlay ? ergOverlay.frac : uoOverlay ? uoOverlay.frac : idnrOverlay ? idnrOverlay.frac : wtOverlay ? wtOverlay.frac : machine.frac, ppoOverlay ? ppoOverlay.reasons : ndurOverlay ? ndurOverlay.reasons : bopOverlay ? bopOverlay.reasons : chanOverlay ? chanOverlay.reasons : skewOverlay ? skewOverlay.reasons : ergOverlay ? ergOverlay.reasons : uoOverlay ? uoOverlay.reasons : idnrOverlay ? idnrOverlay.reasons : wtOverlay ? wtOverlay.reasons : machine.reasons)
    : null;
  const guppyOverlay = opts.guppyCoreHalf === true
    ? guppyCoreOverlay(bars, gbOverlay ? gbOverlay.frac : ppoOverlay ? ppoOverlay.frac : ndurOverlay ? ndurOverlay.frac : bopOverlay ? bopOverlay.frac : chanOverlay ? chanOverlay.frac : skewOverlay ? skewOverlay.frac : ergOverlay ? ergOverlay.frac : uoOverlay ? uoOverlay.frac : idnrOverlay ? idnrOverlay.frac : wtOverlay ? wtOverlay.frac : machine.frac, gbOverlay ? gbOverlay.reasons : ppoOverlay ? ppoOverlay.reasons : ndurOverlay ? ndurOverlay.reasons : bopOverlay ? bopOverlay.reasons : chanOverlay ? chanOverlay.reasons : skewOverlay ? skewOverlay.reasons : ergOverlay ? ergOverlay.reasons : uoOverlay ? uoOverlay.reasons : idnrOverlay ? idnrOverlay.reasons : wtOverlay ? wtOverlay.reasons : machine.reasons, machine.reasons, overlaysByIdx)
    : null;
  const updayOverlay = opts.updayCoreHalf === true
    ? updayCoreOverlay(bars, guppyOverlay ? guppyOverlay.frac : gbOverlay ? gbOverlay.frac : ppoOverlay ? ppoOverlay.frac : ndurOverlay ? ndurOverlay.frac : bopOverlay ? bopOverlay.frac : chanOverlay ? chanOverlay.frac : skewOverlay ? skewOverlay.frac : ergOverlay ? ergOverlay.frac : uoOverlay ? uoOverlay.frac : idnrOverlay ? idnrOverlay.frac : wtOverlay ? wtOverlay.frac : machine.frac, guppyOverlay ? guppyOverlay.reasons : gbOverlay ? gbOverlay.reasons : ppoOverlay ? ppoOverlay.reasons : ndurOverlay ? ndurOverlay.reasons : bopOverlay ? bopOverlay.reasons : chanOverlay ? chanOverlay.reasons : skewOverlay ? skewOverlay.reasons : ergOverlay ? ergOverlay.reasons : uoOverlay ? uoOverlay.reasons : idnrOverlay ? idnrOverlay.reasons : wtOverlay ? wtOverlay.reasons : machine.reasons, machine.reasons)
    : null;
  const kratioOverlay = opts.kratioCoreHalf === true
    ? kratioCoreOverlay(bars, updayOverlay ? updayOverlay.frac : guppyOverlay ? guppyOverlay.frac : gbOverlay ? gbOverlay.frac : ppoOverlay ? ppoOverlay.frac : ndurOverlay ? ndurOverlay.frac : bopOverlay ? bopOverlay.frac : chanOverlay ? chanOverlay.frac : skewOverlay ? skewOverlay.frac : ergOverlay ? ergOverlay.frac : uoOverlay ? uoOverlay.frac : idnrOverlay ? idnrOverlay.frac : wtOverlay ? wtOverlay.frac : machine.frac, updayOverlay ? updayOverlay.reasons : guppyOverlay ? guppyOverlay.reasons : gbOverlay ? gbOverlay.reasons : ppoOverlay ? ppoOverlay.reasons : ndurOverlay ? ndurOverlay.reasons : bopOverlay ? bopOverlay.reasons : chanOverlay ? chanOverlay.reasons : skewOverlay ? skewOverlay.reasons : ergOverlay ? ergOverlay.reasons : uoOverlay ? uoOverlay.reasons : idnrOverlay ? idnrOverlay.reasons : wtOverlay ? wtOverlay.reasons : machine.reasons, machine.reasons)
    : null;
  const kernelOverlay = opts.kernelCoreHalf === true
    ? kernelCoreOverlay(bars, kratioOverlay ? kratioOverlay.frac : updayOverlay ? updayOverlay.frac : guppyOverlay ? guppyOverlay.frac : gbOverlay ? gbOverlay.frac : ppoOverlay ? ppoOverlay.frac : ndurOverlay ? ndurOverlay.frac : bopOverlay ? bopOverlay.frac : chanOverlay ? chanOverlay.frac : skewOverlay ? skewOverlay.frac : ergOverlay ? ergOverlay.frac : uoOverlay ? uoOverlay.frac : idnrOverlay ? idnrOverlay.frac : wtOverlay ? wtOverlay.frac : machine.frac, kratioOverlay ? kratioOverlay.reasons : updayOverlay ? updayOverlay.reasons : guppyOverlay ? guppyOverlay.reasons : gbOverlay ? gbOverlay.reasons : ppoOverlay ? ppoOverlay.reasons : ndurOverlay ? ndurOverlay.reasons : bopOverlay ? bopOverlay.reasons : chanOverlay ? chanOverlay.reasons : skewOverlay ? skewOverlay.reasons : ergOverlay ? ergOverlay.reasons : uoOverlay ? uoOverlay.reasons : idnrOverlay ? idnrOverlay.reasons : wtOverlay ? wtOverlay.reasons : machine.reasons, machine.reasons, maVals)
    : null;
  const coreFrac = kernelOverlay ? kernelOverlay.frac : kratioOverlay ? kratioOverlay.frac : updayOverlay ? updayOverlay.frac : guppyOverlay ? guppyOverlay.frac : gbOverlay ? gbOverlay.frac : ppoOverlay ? ppoOverlay.frac : ndurOverlay ? ndurOverlay.frac : bopOverlay ? bopOverlay.frac : chanOverlay ? chanOverlay.frac : skewOverlay ? skewOverlay.frac : ergOverlay ? ergOverlay.frac : uoOverlay ? uoOverlay.frac : idnrOverlay ? idnrOverlay.frac : wtOverlay ? wtOverlay.frac : machine.frac;
  const coreReasons = kernelOverlay ? kernelOverlay.reasons : kratioOverlay ? kratioOverlay.reasons : updayOverlay ? updayOverlay.reasons : guppyOverlay ? guppyOverlay.reasons : gbOverlay ? gbOverlay.reasons : ppoOverlay ? ppoOverlay.reasons : ndurOverlay ? ndurOverlay.reasons : bopOverlay ? bopOverlay.reasons : chanOverlay ? chanOverlay.reasons : skewOverlay ? skewOverlay.reasons : ergOverlay ? ergOverlay.reasons : uoOverlay ? uoOverlay.reasons : idnrOverlay ? idnrOverlay.reasons : wtOverlay ? wtOverlay.reasons : machine.reasons;
  const core = simCoreFrac(bars, coreFrac, coreReasons, coreInit);
  const upArr = machine.frac.map(f => f > 0);
  const bullDipGate = opts.bullDipGate ?? 'off';
  let bullDipAllow: boolean[] | null = null;
  if (bullDipGate !== 'off') {
    bullDipAllow = new Array(n).fill(true);
    for (let i = 0; i < n; i++) {
      if (verdictsByIdx[i]?.signal !== 'BULL_DIP_BUY') continue;
      let volRatio: number | null = null;
      if (bars[i].vol != null) {
        const vs = bars.slice(Math.max(0, i - 20), i).map(b => b.vol).filter(x => x != null) as number[];
        if (vs.length >= 10) volRatio = bars[i].vol! / (vs.reduce((a, b) => a + b, 0) / vs.length);
      }
      if (bullDipGate === 'vol085') {
        if (volRatio != null && volRatio >= 0.85) bullDipAllow[i] = false;
      }
    }
  }
  // Production AT/BK legs only.
  const confMode = opts.confMode ?? 'off';
  let confBuyArr: boolean[] | null = null;
  let confSignal = '';
  let confSellArr: boolean[] | null = null;
  let confBuy2Arr: boolean[] | null = null;
  let confSignal2 = '';
  let confMaxHold = 0;
  let confSell2MaxHold = 0;
  let confSell2EngineExit = true;
  if (confMode === 'atRsiBuy-A+bkNoVCP') {
    const cf = computeConfluenceSeries(bars);
    confBuyArr = cf.map(s => s.atRsiBuy);
    confSignal = 'CONF_ATRSIBUYA';
    confBuy2Arr = cf.map(s => s.bkNoVCPcross);
    confSignal2 = 'CONF_BK70CROSSNOVCP';
    confSellArr = cf.map(s => s.atRsiSell);
    confMaxHold = 60;
    if (opts.bkExit === 'max90') { confSell2MaxHold = 90; confSell2EngineExit = false; }
  }
  // v18 落地：E4-solo 訊號（就算主倉唔開任何 v2 腿都要計 e4Buy／atr）
  const e4soloRaw = opts.e4solo != null ? computeTwoLayerV2(bars as any, closes, { sConfirm: opts.e4solo!.sConfirm, lConfirm: opts.e4solo!.lConfirm }) : null;
  const tSleeve = simTSleeveMA(
    bars,
    verdictsByIdx,
    upArr,
    tInit,
    true,
    opts.sameDayCloseBuy === true,
    bullDipAllow,
    confBuyArr,
    confSignal,
    confMode,
    confSellArr,
    confMaxHold,
    confBuy2Arr,
    confSignal2,
    confSell2MaxHold,
    confSell2EngineExit,
    opts.gsptD70 === true ? gsptD70BuyArray(bars) : null,
    opts.qdbTp15 === true ? qdbArrays(bars, overlaysByIdx).buy : null,
    opts.qdbTp15 === true ? qdbArrays(bars, overlaysByIdx).sell : null,
    opts.nkurtT === true ? nkurtBuyArray(bars, overlaysByIdx, verdictsByIdx) : null,
    opts.tGivebackExit === true,
    opts.e4solo ?? null,
    e4soloRaw != null ? e4soloRaw.e4Buy : null,
    e4soloRaw != null ? e4soloRaw.atr : null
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
      signalDate: bars[exec.signalIdx].date,
      execKind: exec.execKind,
      sleeve: isCore ? 'CORE' : 'T',
      sleeveLabel: isCore ? '核心袖' : exec.mode === 'REB' ? '反彈袖' : '做 T 袖',
      side: exec.side,
      actionLabel: exec.side === 'BUY' ? '買入' : '沽出',
      price: exec.price,
      shares: exec.shares,
      reason: exec.signal ?? '',
      reasonLabel: reasonLabel(exec.signal),
      holdingAfter: isCore ? coreHolding : tHolding,
      totalHoldingAfter: coreHolding + tHolding
    };
  });

  // 最新一日讀數（四合一面板＋核心狀態＋沽出層狀態）
  const li = n - 1;
  const lp = pillars[li];
  const confirmActive = extConfirm.active[li];
  const gatePass = gateA[li];
  const coreIn = coreFrac[li] > 0;
  const coreEarlyLabel = kernelOverlay?.early[li]
    ? '提前半倉（Kernel偏離上穿+3%，T方向唔跟）'
    : kratioOverlay?.early[li]
    ? `提前${Math.round(coreFrac[li] * 100)}%（K-ratio上穿0.5，T方向唔跟）`
    : updayOverlay?.early[li]
    ? `提前${Math.round(coreFrac[li] * 100)}%（升日比例低位轉向，T方向唔跟）`
    : guppyOverlay?.early[li]
    ? `提前${Math.round(coreFrac[li] * 100)}%（Guppy MMA spread上穿訊號線，T方向唔跟）`
    : coreReasons[li] === 'GB_PROTECT'
    ? `回吐保護封頂${Math.round(coreFrac[li] * 100)}%（曾升≥50%後由近90棒峰值跌一半）`
    : ppoOverlay?.early[li]
    ? '提前半倉（PPO上穿0，T方向唔跟）'
    : ndurOverlay?.early[li]
    ? '提前半倉（NDUR長水底創新高，T方向唔跟）'
    : bopOverlay?.early[li]
    ? '提前半倉（BOP上穿-0.15，T方向唔跟）'
    : chanOverlay?.early[li]
    ? '提前半倉（纏論底抬高/頂底遞進，T方向唔跟）'
    : skewOverlay?.early[li]
    ? '提前半倉（回報偏度<-1，T方向唔跟）'
    : ergOverlay?.early[li]
    ? '提前半倉（Ergodic上穿-25，T方向唔跟）'
    : uoOverlay?.early[li]
    ? '提前半倉（UO超賣轉向，T方向唔跟）'
    : idnrOverlay?.early[li]
    ? '提前半倉（ID/NR4突破，T方向唔跟）'
    : wtOverlay?.early[li]
    ? '提前半倉（WT超賣，T方向唔跟）'
    : null;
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
    coreEarlyHalf: coreEarlyLabel != null,
    coreEarlyLabel,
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
    corePending: core.pendingFrac == null ? null : {
      side: (() => {
        const curFrac = core.finalEquity > 0 ? (core.finalShares * closes[li]) / core.finalEquity : 0;
        const diff = core.pendingFrac - curFrac;
        return diff > 0.01 ? 'BUY' as const : diff < -0.01 ? 'SELL' as const : 'ADJUST' as const;
      })(),
      reasonLabel: reasonLabel(core.pendingReason)
    },
    coreLockout: {
      active: machine.mode === 'L',
      buybackDecisionInBars: machine.mode === 'L' ? Math.max(0, 14 - (li - machine.sellExecIdx)) : null
    },
    tPending: tSleeve.pending ? { side: tSleeve.pending.side, reasonLabel: reasonLabel(tSleeve.pending.signal) } : null,
    tOpenLeg: tSleeve.openBuy ? {
      reasonLabel: reasonLabel(tSleeve.openBuy.signal),
      entryDate: tSleeve.openBuy.date,
      heldBars: Math.max(0, li - tSleeve.buyIdx),
      // CONF 腿全部另有回吐出場 GB_T_EXIT 可搶先全沽（引擎腿無）
      exitRule: tSleeve.openBuy.signal === 'CONF_ATRSIBUYA'
        ? 'AT沽出線或最長60棒（同日收市）；回吐出場（曾升≥50%後由近90棒峰值跌一半，同日收市全沽）可搶先'
        : tSleeve.openBuy.signal === 'CONF_BK70CROSSNOVCP'
        ? '最長90棒到期沽出（同日收市）；REB模式買入另有underwater出場（持有≥38棒、蝕≥19%、期間收市峰值升幅≤5.5%、當日非S4，同日收市全沽）；回吐出場（曾升≥50%後由近90棒峰值跌一半，同日收市全沽）可搶先；再入場受BK入場閘限（上次盈利BK沽價×1.11以內）'
        : tSleeve.openBuy.signal === 'CONF_GSPTD70'
        ? 'GSPT腿：最短持有7棒後方向翻轉/引擎沽出（次日開盤），或最長90棒到期沽出；回吐出場（曾升≥50%後由近90棒峰值跌一半，同日收市全沽）可搶先'
        : tSleeve.openBuy.signal === 'CONF_QDBD48'
        ? '低吸腿：止賺+15%／賣1／最長60棒到期沽出（同日收市）；回吐出場（曾升≥50%後由近90棒峰值跌一半，同日收市全沽）可搶先'
        : tSleeve.openBuy.signal === 'CONF_NKURT20'
        ? '峰度腿：止賺+18%（同日收市），或方向翻轉/引擎沽出（次日開盤），或最長90棒到期沽出；回吐出場（曾升≥50%後由近90棒峰值跌一半，同日收市全沽）可搶先'
        : '方向翻轉或引擎沽出訊號，次日開盤全沽'
    } : null,
    maValue: maVals[li],
    closeVsMaPct: maVals[li] != null ? (closes[li] / maVals[li]! - 1) * 100 : null,
    close: closes[li]
  };

  return { stats, logs, readout };
}
