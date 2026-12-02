// 雙袖回測模式（2026-11-22 最終方案，Peter 拍板沽出位＋授權提煉組裝）：
// 核心袖 90% 跟 V2 大方向（奇點狀態 OR 月線 10 個月均線＋兩日確認）全入/全出；
// 沽出層留底（頂確認＋PARTIAL_PROFIT 觸發＋趨勢閘 A）強制全出，定時 15 個交易日買回；
// 做 T 袖 10% 按核心狀態切做 T／反彈模式。機械邏輯同 ~/workspace/verify/sell-gate-test.ts
// 嘅 S1 版本逐件對版（十組數據總計 $89,011,109 對照研究基準），唔經現行引擎回測路徑，
// 現行版計算完全唔受影響。執行：次日開市、單邊費用 0.25%、整數股、兩袖各自複利。
import { buildFullPuzzleTimeline, OverlayPoint, PuzzleVerdict } from './puzzleDecisionEngine';
import { RawKline } from '../types/quant';
import { computeKdjSeries } from './kdj';
import { computeRsi2Series } from './rsi2';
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

// ── 做 T／反彈袖（照 sell-gate-test S1）───────────────────────────────────────
function simTSleeveMA(
  bars: SleeveBar[],
  verdictsByIdx: (PuzzleVerdict | null)[],
  up: boolean[],
  initial: number,
  reboundEnabled: boolean,
  // 試驗 4：即日買——做T袖引擎買入訊號當日收市即買，唔等次日開市（預設關 = 原版次日開市）。
  // 注意：收市價買只係近似可執行（收市前最後幾分鐘按當時價評估訊號再買）；真正日中觸發價買
  // （奇點高止損買入）經誠實驗證係唔得嘅——見 w-buy-test：無收市確認過濾嘅止損買入 10 種沽出
  // 規則有 9 種蝕錢，因為 8 成日中穿價收市會跌返落去。呢個開關只改買入價，不改訊號本身。
  sameDayCloseBuy = false,
  // 試驗 8：收緊 BULL_DIP（只限做T袖 BULL_DIP_BUY 買入，GOLDEN_BUY 唔受影響；預設 null = 關）。
  // bullDipAllow[i] = false 嗰日就算 verdict 係 BULL_DIP_BUY 都唔買。由 runSleeveBacktest 按 overlays
  // 計好傳入（跟 chaseGate 模式）：vol12 量大（當日量 ≥ 前 20 日均量 1.2 倍）／vol10 量唔縮
  // （≥ 1.0 倍）／vol09／vol11（鄰近閾值穩健性檢查）／tfdr35（dTfdr < 35 深超賣）／
  // tfdr40（鄰近閾值）／closeMid（收市仍在 20 日中線之下）。
  bullDipAllow: boolean[] | null = null,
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
  let origin: 'ENGINE' | null = null;
  let buyIdx = -1;
  let buyPrice = 0;
  // 追蹤止賺峰值：買入價起步，之後逐日用收市後嘅最高價更新（見試驗 6）
  let pending: { side: 'BUY' | 'SELL'; signal: string; mode: 'T' | 'REB'; origin: 'ENGINE' } | null = null;
  let openBuy: Exec | null = null;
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
      }
      pending = null;
    }
    equity[i] = cash + shares * bars[i].c;
    const v = verdictsByIdx[i];
    const close = bars[i].c;
    if (shares > 0 && posMode) {
      let tpHandled = false;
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
          shares = 0; posMode = null; origin = null; buyIdx = -1; openBuy = null;
          equity[i] = cash;
        };
        if (bars[i].l <= slPrice) { sellRsi2Now(slPrice, 'RSI2_SL'); tpHandled = true; }
        else if (i - buyIdx >= 30) { sellRsi2Now(close, 'RSI2_HOLD30'); tpHandled = true; }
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
          shares = 0; posMode = null; origin = null; buyIdx = -1; openBuy = null;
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
          shares = 0; posMode = null; origin = null; buyIdx = -1; openBuy = null;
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
      } else if (posMode === 'REB') {
        if (up[i]) pending = { side: 'SELL', signal: 'DIR_FLIP_UP', mode: 'REB', origin: 'ENGINE' };
        else if (v && SELL_SIGNALS_REB.has(v.signal)) pending = { side: 'SELL', signal: v.signal, mode: 'REB', origin: 'ENGINE' };
      } else {
        if (!up[i]) pending = { side: 'SELL', signal: 'DIR_FLIP_DOWN', mode: 'T', origin: 'ENGINE' };
        else if (v && SELL_SIGNALS_T.has(v.signal)) pending = { side: 'SELL', signal: v.signal, mode: 'T', origin: 'ENGINE' };
      }
      }
    } else if (shares === 0) {
      // 試驗 4＋7：即日買——訊號日收市即買（sameDayCloseBuy），唔等次日開市；否則照原版 pending 次日開市
      const fillBuyNow = (signal: string, mode: 'T' | 'REB'): boolean => {
        if (!sameDayCloseBuy) return false;
        const sh = Math.floor(cash / (close * (1 + FEE)));
        if (sh <= 0) return true; // 錢唔夠買一股，視為已處理，唔再 pending
        cash -= sh * close * (1 + FEE);
        shares = sh;
        posMode = mode;
        origin = 'ENGINE';
        buyIdx = i;
        buyPrice = close;
        openBuy = { idx: i, date: bars[i].date, side: 'BUY', price: close, shares: sh, signal, mode };
        trades.push(openBuy);
        return true;
      };
      // 試驗 8：收緊 BULL_DIP——閘擋住嗰日就算 verdict 係 BULL_DIP_BUY 都唔買，留現金等下一個訊號
      const bullDipBlocked = bullDipAllow != null && v?.signal === 'BULL_DIP_BUY' && !bullDipAllow[i];
      // 試驗 11：KDJ 過濾——filter／momFilter 唔准嗰日唔准引擎買入
      const kdjBlocked = kdjAllow != null && !kdjAllow[i];
      if (up[i]) {
        if (!bullDipBlocked && !kdjBlocked && v && BUY_SIGNALS.has(v.signal) && v.marketState !== 'S4') {
          if (!fillBuyNow(v.signal, 'T')) pending = { side: 'BUY', signal: v.signal, mode: 'T', origin: 'ENGINE' };
        }
      } else if (reboundEnabled) {
        if (!kdjBlocked && v && v.signal === 'GOLDEN_BUY') {
          if (!fillBuyNow(v.signal, 'REB')) pending = { side: 'BUY', signal: v.signal, mode: 'REB', origin: 'ENGINE' };
        }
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
  opts: { sameDayCloseBuy?: boolean; bullDipGate?: 'off' | 'vol085'; kdjMode?: 'off' | 'standalone' | 'standaloneNoExit' | 'standalone60' | 'filter' | 'momFilter' | 'combo' | 'comboNoExit' | 'comboTrend' | 'comboTrendNoExit' | 'comboFilter'; rsi2Mode?: 'off' | 'combo' | 'comboHold30' | 'comboFilter' | 'comboFilterHold30' | 'comboFilter50' | 'comboFilter100' | 'comboFilter8' | 'comboFilter15'; hybridMode?: 'off' | 'h1a' | 'h1b' | 'h1c' | 'h1d' | 'h1e' | 'h2a' | 'h2b' | 'h2c' | 'h3a' | 'h3b' | 'h3c' | 'h4a' | 'h4b' | 'h4c' | 'h4d'; regimeMode?: string; mergeMode?: 'off' | 'm1' | 'm1_50' | 'm1_100' | 'm1_8' | 'm1_15'; confMode?: string } = {}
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
  // 試驗 10：金屋藏嬌——standalone 用 buy／buyConf，filter 用 allow；關就唔計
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
  if (confMode === 'atRsiBuy-A+bkNoVCP') {
    const cf = computeConfluenceSeries(bars);
    confBuyArr = cf.map(s => s.atRsiBuy);
    confSignal = 'CONF_ATRSIBUYA';
    confBuy2Arr = cf.map(s => s.bkNoVCPcross);
    confSignal2 = 'CONF_BK70CROSSNOVCP';
    confSellArr = cf.map(s => s.atRsiSell);
    confMaxHold = 60;
  }
  const tSleeve = simTSleeveMA(
    bars,
    verdictsByIdx,
    upArr,
    tInit,
    true,
    opts.sameDayCloseBuy === true,
    bullDipAllow,
    kdjBuyArr,
    kdjAllowArr,
    kdjExitArr,
    kdjMode,
    rsi2BuyArr,
    rsi2Mode,
    hybRsi2BuyArr,
    hybColorBuyArr,
    hybridMode,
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
