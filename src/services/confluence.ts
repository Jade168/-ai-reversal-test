// 共振混合版五件套（試驗 17，未證實，預設關，唔 push）
import { computeSuperTrend } from './supertrend'; // 消融試驗 19 修正版對照用（正規 SuperTrend）
// 口徑同 ~/workspace/confluence-test/standalone.py 一字不差（Python 版為準，TS 版交叉核對訊號日數）。
// 注意：本檔嘅 supertrendT 同 standalone.py 嘅 supertrend 有同一個 ratchet 缺口——
// final 下軌／上軌漏咗「basic band 郁過舊 final band」嗰半邊條件（正規版見 supertrend.ts），
// 結果方向全程係 1：MCS 第 2 票恆 +1、SP stFlip 票永遠唔觸發（2026-12-01 消融試驗 19 證實，8 隻 20 年 0 次翻轉）。
// 消融試驗 19 另加修正版對照（mcsFixST／spMultiFixST／stFlipFix），用 supertrend.ts 正規版計，
// 原有欄位一字不改，唔影響試驗 17／18 已發表數字。
//  1 CN 共振啟浪（通達信副圖，股朋指標網 2026-11-25）：15 項共振 WX＋GZA/ZJ＋VB4 買＋ABC/GZA 賣。
//    周／月值只用已收盤嗰周／嗰月（mapCompleted）；月 RSI2 原文寫 RSI1，照抄（BD14 恆真）。
//  2 SP Simpleton v0.06（Pine v5，eltonaguiar 2026-11-27）：9 票＋ADX 體制加權，TP/SL 拆走。
//  3 MCS Momentum Confluence Suite v1（Pine v6，kdricha0602 2026-09-21，MIT）：7 票 -7..+7＋牛市體制＋量 1.5 倍。
//  4 BK Breakout Confluence Scanner v1.0（Pine v6，yaniv1157 2026-04-25）：7 策略加權 0-100 分，
//    RS 腿倉庫無 SPY 日線，留中性 50 分；港股 RS 基準問題見報告。
//  5 FK 風口爆量（通達信主圖，MACD888 2026-11-27，作者泡股）：CTB29／CTB30，刪漲停 CTB28。
// 全部用截至當日收市嘅數據，冇未來函數。
export interface ConfluencePoint {
  date: string;
  // CN
  wx: number; wx13: number; vb4: boolean;
  bdBits: number; // 15 項共振 BD1..BD15 嘅位元（診斷用，BD1=第 0 位）
  cnStrict13: boolean; cnStrict15: boolean; cnLoose13: boolean;
  cnSell: boolean; // ABC 賣或 GZA 賣（A 版沽出用）
  gza: number | null; zj: number | null;
  gzaCross: boolean; // 試驗 18 重組：GZA 上穿 ZJ（能量線交叉買）
  // SP
  spDyn: boolean; spMulti: boolean; spTrend: boolean; spMr: boolean;
  spScore: number; spMultiScore: number;
  // MCS
  mcsScore: number; mcsRegime: boolean; mcsVolOk: boolean;
  mcsA: boolean; mcsB: boolean; mcsC: boolean; mcsSell: boolean;
  mcsOsc: boolean; // 試驗 18 重組（第 2 條線）：MCS 震盪層兩票都正（WaveTrend wt1>wt2 且 StochRSI K>D）
  // 調閾值試驗 18（2026-12-01，第 3 條線）：MCS 總分 ±1、成交量 1.2／2.0 倍、SP-Dyn ±1
  mcsT3: boolean; mcsT5: boolean; mcsV12: boolean; mcsV20: boolean;
  spDyn3: boolean; spDyn5: boolean;
  // BK
  bkScore: number; bk70x: boolean; bk80: boolean; bk70cross: boolean; bkNr70x: boolean;
  bk65cross: boolean; bk75cross: boolean; bk65x: boolean; bk75x: boolean;
  bkSqueeze: number; // 試驗 18 重組（第 2 條線）：BK TTM Squeeze 分（0／50／100，100=BB 喺 KC 內＋12 棒線性回歸向上）
  bkRsiSweet: boolean; // 試驗 18 重組（第 2 條線）：BK RSI 動能甜蜜區（RSI14 55–70，滿分 100 嗰格）
  // 消融試驗 19（2026-12-01，第 1 條線）：逐個部件剔除＋逐個部件單獨計
  cnNoGZA: boolean; cnNoWX: boolean; cnNoVB4: boolean; cnWxAlone: boolean;
  spMultiNoTrend: boolean; spMultiNoMR: boolean; spMultiNoSFP: boolean; spSfp: boolean;
  mcsNoST: boolean; mcsSellNoST: boolean; mcsNoWT: boolean; mcsSellNoWT: boolean;
  mcsNoWTx: boolean; mcsSellNoWTx: boolean; mcsNoStoch: boolean; mcsSellNoStoch: boolean;
  mcsNoADX: boolean; mcsSellNoADX: boolean; mcsNoATR: boolean; mcsSellNoATR: boolean;
  mcsNoEMA: boolean; mcsSellNoEMA: boolean; mcsNoVol: boolean; mcsNoRegime: boolean;
  // 疊加試驗 20（2026-12-01）：贏家疊加，全部原版死票口徑（supertrendT 不改）
  mcsNoRegimeEMA: boolean; mcsSellNoRegimeEMA: boolean; mcsNoRegimeT5: boolean;
  mcsT5V20: boolean; mcsT5orV20: boolean;
  wtCross: boolean; wtDiv: boolean; stochCross: boolean; stFlip: boolean;
  adxFlip: boolean; atrFlip: boolean; emaFlip: boolean;
  bkScoreNoVCP: number; bkNoVCPcross: boolean;
  bkScoreNoSqz: number; bkNoSqzcross: boolean;
  bkScoreNoVol: number; bkNoVolcross: boolean;
  bkScoreNoMA: number; bkNoMAcross: boolean;
  bkScoreNoRSI: number; bkNoRSIcross: boolean;
  bkScoreNoNR: number; bkNoNRcross: boolean;
  // 疊加試驗 20：BK 同時剔除 VCP＋近阻力（扣起兩部分、按剩餘權重 0.70 歸一）
  bkScoreNoVCPNR: number; bkNoVCPNRcross: boolean;
  bkVcp100: boolean; bkSqz100: boolean; bkVol150: boolean; bkMa100: boolean; bkRsiMid: boolean; bkNr5: boolean;
  bkVcp: number; bkVolS: number; bkMaS: number; bkRsiS: number; bkNrS: number; // 消融診斷：BK 各部件子分（0–100）
  // 消融試驗 19 修正版對照：用 supertrend.ts 正規版（ratchet 齊全）計 Supertrend
  mcsFixST: boolean; mcsSellFixST: boolean; mcsScoreFixST: number;
  stFlipFix: boolean; spMultiFixST: boolean;
  // 疊加試驗 21（2026-12-01）：修正版對照——noRegime／noRegimeNoEMA 腿改用正規 Supertrend 第 2 票，
  // 其餘不變；原有欄位一字不改。scNoEMAfix = scNoEMA - 死票 v2(+1 恆) + 正規 v2fix(±1)。
  mcsNoRegimeFixST: boolean; mcsSellNoRegimeFixST: boolean;
  mcsNoRegimeNoEMAFixST: boolean; mcsSellNoRegimeNoEMAFixST: boolean;
  // 資金流試驗（2026-12-01）：日線 OHLCV 方向性資金流代理指標——public/data 係日線，冇逐筆／Level 2，
  // 計唔到真正主力／散戶資金流；東方財富資金流只覆蓋 A 股（8 隻係美股＋港股，冇 20 年日線），
  // Yahoo 只有 OHLCV 冇資金流歷史，所以唔編數據，全部用下面代理。原有欄位一字不改。
  mfi14: number | null; cmf20: number | null;
  mfCross20: boolean; mfCross25: boolean; mfCross30: boolean; mfiSell80: boolean;
  cmfCross0: boolean; cmfCrossPos005: boolean; cmfCrossNeg005: boolean; cmfSell0: boolean;
  obvCross: boolean; obvCross10: boolean; obvCross50: boolean;
  adCross: boolean; adCross50: boolean;
  vwapCross: boolean; vwapCross10: boolean; vwapCross50: boolean;
  cmfPos: boolean; mfiGt50: boolean; obvAbove: boolean; vwapPos: boolean;
  mfDivSell: boolean; // 背離沽出代理：收市創 20 日新高但 MFI(14) 低過 20 日前
  mfDivSell10: boolean; // F1 穩健性（2026-12-01）：背離窗口鄰近值 10 日——收市創 10 日新高但 MFI 低過 10 日前
  mfDivSell30: boolean; // F1 穩健性（2026-12-01）：背離窗口鄰近值 30 日——收市創 30 日新高但 MFI 低過 30 日前
  // 價格標準化試驗（2026-12-01，Peter 指出成交額價格偏誤）：MFI-vol 用股數唔用成交額——
  // 正／負流只加股數（方向照典型價升跌分），消除 14 日窗內典型價漂移嘅權重偏誤；
  // CMF$ 係有偏誤嘅對照版——CLV×成交額／成交額和（價加權），同無偏誤嘅 CMF（股數版）對比，
  // 睇下價格偏誤係咪真係蝕錢。OBV／A/D／VWAP 本身已經係股數或比率，冇價位偏誤，唔使另計。
  mfiVol14: number | null;
  mfVolCross20: boolean; mfVolCross25: boolean; mfVolCross30: boolean; mfiVolSell80: boolean;
  cmfAmt20: number | null; cmfAmtCross0: boolean; cmfAmtSell0: boolean;
  // FK
  fkA: boolean; fkB: boolean; fkAB: boolean; fkOrig29: boolean;
  // 廣譜試驗（2026-12-01，線二）：最新混合版——TTM Squeeze／AlphaTrend／HalfTrend／橫盤突破／慢牛回踩。
  //   唔用 confluence.ts 嘅 supertrendT（死票，方向恆 +1）；AlphaTrend／HalfTrend 各自有齊全 ratchet／狀態機。
  sqzFire: boolean; sqzMom: boolean; sqzMomOnly: boolean; sqzSell: boolean;
  atBuy: boolean; atSell: boolean; atBuy15: boolean; atSell15: boolean; atRsiBuy: boolean; atRsiSell: boolean; atRsiBuy15: boolean; atRsiSell15: boolean;
  htBuy: boolean; htSell: boolean; htBuy6: boolean; htSell6: boolean;
  hpbBuy: boolean; hpbBuy15: boolean; hpbSell: boolean;
  pbBuy: boolean; pbSell: boolean;
  // 三套機制試驗（2026-12-01，線三）：波浪股性分三套機制。股性只用截至當日收市數據：
  // W1=過去100日、W0=再前100日；UP=H1>H0且L1>L0且收市>SMA200且SMA50>SMA200；
  // DOWN=H1<H0且L1<L0且收市<SMA200且SMA50<SMA200；其餘=RANGE。regState：0=RANGE，1=UP，2=DOWN。
  // UP腿=atRsiBuy（AlphaTrend RSI，唔用死票 supertrendT）；RANGE腿=區間底 pos<=0.25且RSI14<40，
  // 沽 pos>=0.75或RSI14>65；DOWN腿=RSI2(Wilder RSI(2)，同 rsi2.ts 口徑)<10，沽 RSI2>50。
  // regBuy=三腿OR，regBuyNoDown=UP+RANGE（大跌唔買）；regSell=三腿沽出OR。
  regState: number; regPos: number | null;
  regUpBuy: boolean; regRangeBuy: boolean; regRangeBuy35: boolean; regCrashBuy: boolean; regCrashBuy15: boolean;
  regRangeSell: boolean; regCrashSell: boolean;
  regBuy: boolean; regBuyNoDown: boolean; regSell: boolean; regSellNoDown: boolean;
  // F1 推 7/8＋動態切換跟進（2026-12-01）：AT 線狀態＋快股性。
  // atRsiUp：收市價企喺 AlphaTrend RSI 線之上（AT 線向上嗰陣）；atRsiState：上次 AT 買／沽交叉之後嘅狀態（1=升，0=跌）。
  // regState20／50：同 W100 定義，但窗口改 20／50 日（H1/L1=近 W 日，H0/L0=再前 W 日）；regPos20／50 係 W 日區間位置。
  // regStateWk：週線股性（近 10 週 vs 再前 10 週 HH／LL＋日線 SMA200／50 條件，只用已收完嗰週）。
  // regStateSwing：擺動拐點股性（2 棒確認嘅 pivot 高／低：最近兩個 pivot 高＋低都一浪低過一浪=DOWN，兩個都高過一浪=UP，其餘 RANGE）。
  // dyn*Buy／Sell：動態三套（UP 腿=atRsiBuy 閘、RANGE 腿=區間底、DOWN 唔買），沽出=AT 跌穿或區間頂／RSI>65。
  atRsiUp: boolean; atRsiState: number;
  regState20: number; regState50: number; regPos20: number | null; regPos50: number | null;
  regStateWk: number; regPosWk: number | null; regStateSwing: number;
  dyn20Buy: boolean; dyn50Buy: boolean; dynWkBuy: boolean; dynSwingBuy: boolean; dynAtBuy: boolean;
  dyn20Sell: boolean; dyn50Sell: boolean; dynWkSell: boolean; dynSwingSell: boolean; dynAtSell: boolean;
  // 大跌反彈跟進（2026-12-01）：crDeep30Buy=跌浪＋由 100 日高點跌 30% 以上；crConf10Buy=跌浪＋收市上穿 MA10；
  // 浪頂／浪底上限試驗（2026-12-01）：swing 高低點（N=5，左右各 5 棒最高／最低，確認要 5 棒之後）。
  // wvResLow=上一個已確認 swing 低（跌浪反彈阻力，係倒數第二個已確認低），wvLastLow/wvLastHigh=最近已確認 swing 低／高，
  // wvRangeTop/wvRangeBot=前一日為止 100 日高／低。全部只用截至當日收市數據，冇未來函數。
  wvResLow: number | null; wvLastLow: number | null; wvLastHigh: number | null;
  wvRangeTop: number | null; wvRangeBot: number | null;
  wvCrSell0: boolean; wvCrSell2: boolean; wvCrSell5: boolean; wvCrSellVol: boolean;
  wvCrSellDiv: boolean; wvCrSellVolDiv: boolean; wvCrNoBrkSell: boolean;
  wvRangeBuy: boolean; wvRangeBuyVol: boolean; wvRangeBuyFlow: boolean; wvRangeSell: boolean;
  wvPullBuy: boolean; wvPullBuyVol: boolean; wvPullBuyFlow: boolean; wvPullSell: boolean;
  wvRevBuy: boolean; wvRevBuy2: boolean; wvRevSell: boolean;
  // 跌落浪低反彈重分做橫行區（2026-12-01，試驗 25，Peter 糾正）：跌落新低之後反彈守得住浪底係橫行區，
  // 破低先係跌浪繼續。rgBounce3=過去 10 日觸過已確認浪底（收市<=浪底×1.02）、期間冇跌穿浪底×0.98、
  // 今日收市高過浪底×1.03（反彈確認，只用截至當日收市數據）；rgBounce3new=嗰個浪底係新低（低過上一個
  // swing 低 1% 以上）；rgBounce3flat=浪底同上一個大致打平（±3%，第二次觸底）；rgWait5=觸底已 5 日或
  // 以上、期間守得住、今日收市>=浪底×1.02；rgFlatBuy=浪底打平且今日收市喺浪底±2% 以內。
  rgBounce3: boolean; rgBounce3new: boolean; rgBounce3flat: boolean; rgBounce3Vol: boolean;
  rgWait5: boolean; rgFlatBuy: boolean;
  // 逐個浪底規律（2026-12-01，試驗 26，Peter 指示）：trPivRsi2／trPivRsi14=最近已確認浪底 pivot 日嘅 RSI2／RSI14
  // （只用截至當日收市數據，pivot 已確認）；trBounceRsi10=反彈確認＋pivot 日 RSI2<10；trBounceRsi14=反彈確認＋
  // pivot 日 RSI14 落喺頭一半新低浪底 IQR [30.2, 38.8] 內。跌幅帶（頭一半 IQR）獨立版輸過對照，唔加腿。
  trPivRsi2: number | null; trPivRsi14: number | null;
  trBounceRsi10: boolean; trBounceRsi14: boolean;
  // 支撐／阻力線（2026-12-02，試驗 28，Peter 指示）：S=最近已確認 swing 低／100 日低（wvRangeBot），
  // R=最近已確認 swing 高／100 日高（wvRangeTop）。全部只用截至當日收市數據，冇未來函數。
  // srSup2／srSup5：收市喺 swing 低 ±2%／±5% 以內；srSup100_2／srSup100_5：收市喺 100 日低 ±2%／±5% 以內。
  // srResSell98：收市升到 swing 高×0.98（阻力線沽出陣列）；srResSell100=wvRangeSell（現成，100 日頂×0.98）。
  // srBrkUp／srBrk100：收市升穿 swing 高／100 日高×1.02（交叉：前一日收市 <=R×1.02，今日 >R×1.02，R 用今日值）；
  // srBrkUpSell：收市返返 swing 高之下（假突破／趨勢跟蹤沽出）。srFakeDnBuy：過去 3 日內收市跌穿 swing 低×0.98、
  // 今日收市返返 swing 低之上（假跌穿買）；srFakeUpSell：過去 3 日內收市升穿 swing 高×1.02、今日收市返返 swing 高之下。
  // srSupVolShr／srSupCmf：srSup5＋量縮（量比<=1.0）／CMF>0（確認版，計訊號日用）。
  srSup2: boolean; srSup5: boolean; srSup100_2: boolean; srSup100_5: boolean;
  srResSell98: boolean;
  srBrkUp: boolean; srBrk100: boolean; srBrkUpSell: boolean;
  srBrkUp1: boolean; // 鄰近值：升穿 swing 高×1.01（thr1 版，獨立計 8/8，見 sr-lines-neigh.py）
  srFakeDnBuy: boolean; srFakeUpSell: boolean;
  srSupVolShr: boolean; srSupCmf: boolean;
  // 區間線兩段玩法（2026-12-02，試驗 29，Peter 糾正）：rg29Rebuy=升穿第一線（swing 高×1.02）嗰日，
  // 之前 40 日內收市喺區間底附近（sup5）＋之前 20 日內觸過第一線（收市 >= swing 高×0.98）——
  // 即係「低位買過、第一線沽過、而家升穿」嗰個再買訊號。全部只用截至當日收市數據。
  rg29Rebuy: boolean;
  // 試驗 30（2026-12-02，合併版＋假突破處理）：srBrkUpSell98=收市跌穿 swing 高×0.98（比 srBrkUpSell
  // 闊 2%，假突破處理 ret98 版）；rg30RebuyC2=連續 2 日收市喺 swing 高×1.02 之上＋同 rg29Rebuy 一樣
  // 嘅 sup40／touch20 條件（確認 2 日再買；合併版入面價沽喺第二線之後多數已經喺線上，所以確認版
  // 實際上係「即刻再買做趨勢腿」，唔係過濾版——見 rg30 報告）。
  srBrkUpSell98: boolean; rg30RebuyC2: boolean;
  // crConf10Sell=收市跌穿 MA10。RSI2<10 跌浪買用現成 regCrashBuy。
  crDeep30Buy: boolean; crConf10Buy: boolean; crConf10Sell: boolean;
  // 試驗 32（2026-12-02）：走勢線／Donchian／布林帶／Keltner 套入版（見 ch32a.py／ch32b.py）。
  // ch32Res2／ch32Res3=走勢阻力線（2 點連線／3 點回歸）；ch32TlBrk／ch32TlBrk3=升穿線×1.02 買；
  // ch32TlSell3=跌返 3 點線之下沽；ch32DcUp20=Donchian 上軌 20（唔包今日），ch32DcBrk=升穿×1.02 買；
  // ch32BbUp=布林帶上軌（SMA20+2σ），ch32BbBrkUp=升穿上軌買，ch32BbMidSell=跌返中軌之下沽；
  // ch32KcMid／ch32KcUp／ch32KcUp15=Keltner 中軌（EMA20）／上軌 ×2／×1.5（ATR Wilder 14），
  // ch32KcBrkUp／ch32KcBrkUp15=升穿上軌買，ch32KcMidSell=跌返中軌之下沽。
  ch32Res2: number | null; ch32Res3: number | null;
  ch32TlBrk: boolean; ch32TlBrk3: boolean; ch32TlSell3: boolean;
  ch32DcUp20: number | null; ch32DcBrk: boolean;
  ch32BbUp: number | null; ch32BbBrkUp: boolean; ch32BbMidSell: boolean;
  ch32KcMid: number | null; ch32KcUp: number | null; ch32KcUp15: number | null;
  ch32KcBrkUp: boolean; ch32KcBrkUp15: boolean; ch32KcMidSell: boolean;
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
function wmaT(vals: Num, n: number): Num {
  const out: Num = new Array(vals.length).fill(null);
  for (let i = 0; i < vals.length; i++) {
    if (i < n - 1) continue;
    const w = vals.slice(i - n + 1, i + 1);
    if (w.some(x => x == null)) continue;
    let s = 0; for (let k = 0; k < n; k++) s += (k + 1) * w[k]!;
    out[i] = s / (n * (n + 1) / 2);
  }
  return out;
}
function dmaT(vals: Num, a: number): Num {
  const out: Num = new Array(vals.length).fill(null);
  let prev: number | null = null;
  for (let i = 0; i < vals.length; i++) {
    const x = vals[i]; if (x == null) { out[i] = null; continue; }
    prev = prev == null ? x : a * x + (1 - a) * prev; out[i] = prev;
  }
  return out;
}
function macdT(closes: number[], fast = 12, slow = 26, sig = 9): { dif: Num; dea: Num } {
  const ef = emaT(closes, fast), es = emaT(closes, slow);
  const dif: Num = closes.map((_, i) => ef[i] != null && es[i] != null ? ef[i]! - es[i]! : null);
  return { dif, dea: emaT(dif, sig) };
}
function kdjT(highs: number[], lows: number[], closes: number[], n = 9, kn = 3, dn = 3): { k: Num; d: Num; j: Num } {
  const rsv: Num = new Array(closes.length).fill(null);
  for (let i = 0; i < closes.length; i++) {
    if (i < n - 1) continue;
    let lo = Infinity, hi = -Infinity;
    for (let j = i - n + 1; j <= i; j++) { lo = Math.min(lo, lows[j]); hi = Math.max(hi, highs[j]); }
    rsv[i] = hi > lo ? ((closes[i] - lo) / (hi - lo)) * 100 : 50;
  }
  const k = smaT(rsv, kn), d = smaT(k, dn);
  const j: Num = closes.map((_, i) => k[i] != null && d[i] != null ? 3 * k[i]! - 2 * d[i]! : null);
  return { k, d, j };
}
function rsiT(closes: number[], n: number): Num {
  const ch: Num = closes.map((c, i) => i === 0 ? null : c - closes[i - 1]);
  const up: Num = ch.map(x => x == null ? null : Math.max(x, 0));
  const dn: Num = ch.map(x => x == null ? null : Math.max(-x, 0));
  const su = smaT(up, n, 1), sd = smaT(dn, n, 1);
  return closes.map((_, i) => su[i] == null || sd[i] == null ? null : sd[i] === 0 ? 100 : 100 - 100 / (1 + su[i]! / sd[i]!));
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
function rmaT(vals: number[], n: number): Num {
  // Wilder RMA（Pine ta.atr 用嘅平滑）：頭 n 個用 SMA 做種子，之後 alpha=1/n。
  // 廣譜試驗 HalfTrend ATR(100) 用。
  const out: Num = new Array(vals.length).fill(null);
  let prev: number | null = null;
  for (let i = 0; i < vals.length; i++) {
    if (i < n - 1) continue;
    if (prev == null) prev = vals.slice(i - n + 1, i + 1).reduce((a, b) => a + b, 0) / n;
    else prev = vals[i] / n + prev * (1 - 1 / n);
    out[i] = prev;
  }
  return out;
}
function wrT(highs: number[], lows: number[], closes: number[], n = 14): Num {
  const out: Num = new Array(closes.length).fill(null);
  for (let i = 0; i < closes.length; i++) {
    if (i < n - 1) continue;
    let hi = -Infinity, lo = Infinity;
    for (let j = i - n + 1; j <= i; j++) { hi = Math.max(hi, highs[j]); lo = Math.min(lo, lows[j]); }
    out[i] = hi > lo ? ((hi - closes[i]) / (hi - lo)) * 100 : 0;
  }
  return out;
}
function cciT(highs: number[], lows: number[], closes: number[], n = 14): Num {
  const tp = closes.map((c, i) => (highs[i] + lows[i] + c) / 3);
  const out: Num = new Array(closes.length).fill(null);
  for (let i = 0; i < closes.length; i++) {
    if (i < n - 1) continue;
    const w = tp.slice(i - n + 1, i + 1); const m = w.reduce((a, b) => a + b, 0) / n;
    const md = w.reduce((a, b) => a + Math.abs(b - m), 0) / n;
    out[i] = md > 0 ? (tp[i] - m) / (0.015 * md) : 0;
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
function linregForecast(vals: number[], n: number): Num {
  const out: Num = new Array(vals.length).fill(null);
  for (let i = 0; i < vals.length; i++) {
    if (i < n - 1) continue;
    const w = vals.slice(i - n + 1, i + 1); const mx = (n - 1) / 2; const my = w.reduce((a, b) => a + b, 0) / n;
    let num = 0, den = 0;
    for (let k = 0; k < n; k++) { num += (k - mx) * (w[k] - my); den += (k - mx) * (k - mx); }
    const b = den ? num / den : 0; const a = my - b * mx;
    out[i] = a + b * (n - 1);
  }
  return out;
}
function filterFirst(sig: boolean[], n: number): boolean[] {
  const out = new Array(sig.length).fill(false); let last = -1e9;
  for (let i = 0; i < sig.length; i++) if (sig[i] && i - last > n) { out[i] = true; last = i; }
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
function supertrendT(highs: number[], lows: number[], closes: number[], n = 10, mult = 3.0): { dir: number[] } {
  const a = atrT(highs, lows, closes, n);
  const dir = new Array(closes.length).fill(0);
  let up = 0, dn = 0;
  for (let i = 0; i < closes.length; i++) {
    if (a[i] == null) continue;
    const mid = (highs[i] + lows[i]) / 2;
    const bu = mid + mult * a[i]!, bd = mid - mult * a[i]!;
    if (i === 0 || dir[i - 1] === 0) { up = bu; dn = bd; dir[i] = 1; continue; }
    up = closes[i - 1] > up ? Math.min(bu, up) : bu;
    dn = closes[i - 1] < dn ? Math.max(bd, dn) : bd;
    if (dir[i - 1] === 1) dir[i] = closes[i] < dn ? -1 : 1;
    else dir[i] = closes[i] > up ? 1 : -1;
  }
  return { dir };
}
function adxDmi(highs: number[], lows: number[], closes: number[], n = 14): { adx: Num; pdi: Num; mdi: Num } {
  const m = closes.length;
  const tr: number[] = new Array(m).fill(0), pdm: number[] = new Array(m).fill(0), mdm: number[] = new Array(m).fill(0);
  for (let i = 0; i < m; i++) {
    if (i === 0) { tr[i] = highs[i] - lows[i]; continue; }
    tr[i] = Math.max(highs[i] - lows[i], Math.abs(highs[i] - closes[i - 1]), Math.abs(lows[i] - closes[i - 1]));
    pdm[i] = highs[i] - highs[i - 1] > lows[i - 1] - lows[i] ? Math.max(highs[i] - highs[i - 1], 0) : 0;
    mdm[i] = lows[i - 1] - lows[i] > highs[i] - highs[i - 1] ? Math.max(lows[i - 1] - lows[i], 0) : 0;
  }
  const str = smaT(tr, n, 1), sp = smaT(pdm, n, 1), sm = smaT(mdm, n, 1);
  const pdi: Num = new Array(m).fill(null), mdi: Num = new Array(m).fill(null), dx: Num = new Array(m).fill(null);
  for (let i = 0; i < m; i++) {
    if (str[i] != null && str[i] !== 0 && sp[i] != null && sm[i] != null) {
      pdi[i] = 100 * sp[i]! / str[i]!; mdi[i] = 100 * sm[i]! / str[i]!;
      const s = pdi[i]! + mdi[i]!;
      dx[i] = s > 0 ? 100 * Math.abs(pdi[i]! - mdi[i]!) / s : 0;
    }
  }
  return { adx: smaT(dx, n, 1), pdi, mdi };
}
function hmaT(closes: number[], n = 50): Num {
  const w1 = wmaT(closes, Math.floor(n / 2)), w2 = wmaT(closes, n);
  const diff: Num = closes.map((_, i) => w1[i] != null && w2[i] != null ? 2 * w1[i]! - w2[i]! : null);
  return wmaT(diff, Math.floor(Math.sqrt(n)));
}
function wavetrendT(highs: number[], lows: number[], closes: number[], ch = 10, avg = 21): { wt1: Num; wt2: Num } {
  const ap = closes.map((c, i) => (highs[i] + lows[i] + c) / 3);
  const esa = emaT(ap, ch);
  const d: Num = ap.map((x, i) => esa[i] == null ? null : Math.abs(x - esa[i]!));
  const dd = emaT(d, ch);
  const ci: Num = ap.map((_, i) => esa[i] == null || dd[i] == null || dd[i] === 0 ? null : (ap[i] - esa[i]!) / (0.015 * dd[i]!));
  const wt1 = emaT(ci, avg);
  return { wt1, wt2: smaS(wt1, 4) };
}
function stochrsiT(closes: number[], rsiN = 14, stochN = 14, kN = 3, dN = 3): { k: Num; d: Num } {
  const r = rsiWilder(closes, rsiN);
  const st: Num = new Array(closes.length).fill(null);
  for (let i = 0; i < closes.length; i++) {
    if (i < stochN - 1) continue;
    const w = r.slice(i - stochN + 1, i + 1);
    if (w.some(x => x == null)) continue;
    const lo = Math.min(...(w as number[])), hi = Math.max(...(w as number[]));
    st[i] = hi > lo ? ((r[i]! - lo) / (hi - lo)) * 100 : 50;
  }
  const k = smaS(st, kN);
  return { k, d: smaS(k, dN) };
}
interface PBar { o: number; h: number; l: number; c: number; vol: number; end: number }
function resample(bars: { date: string; o: number; h: number; l: number; c: number; vol: number }[], keyfn: (d: string) => string): PBar[] {
  const groups = new Map<string, PBar>(); const order: string[] = [];
  bars.forEach((b, i) => {
    const k = keyfn(b.date);
    const g = groups.get(k);
    if (!g) { groups.set(k, { o: b.o, h: b.h, l: b.l, c: b.c, vol: b.vol, end: i }); order.push(k); }
    else { g.h = Math.max(g.h, b.h); g.l = Math.min(g.l, b.l); g.c = b.c; g.vol += b.vol; g.end = i; }
  });
  return order.map(k => groups.get(k)!);
}
function mapCompleted(series: Num, ends: number[], n: number): Num {
  const out: Num = new Array(n).fill(null);
  for (let i = 0; i < n; i++) {
    let j = -1;
    for (let e = 0; e < ends.length; e++) { if (ends[e] < i) j = e; else break; }
    if (j >= 0) out[i] = series[j];
  }
  return out;
}

export function computeConfluenceSeries(
  bars: { date: string; o: number; h: number; l: number; c: number; vol: number }[]
): ConfluencePoint[] {
  const n = bars.length;
  const o = bars.map(b => b.o), h = bars.map(b => b.h), l = bars.map(b => b.l);
  const c = bars.map(b => b.c), v = bars.map(b => b.vol);
  const ge = (a: Num, b: Num) => a.map((x, i) => x != null && b[i] != null && x >= b[i]!);
  const rising = (a: Num) => a.map((x, i) => i > 0 && x != null && a[i - 1] != null && x >= a[i - 1]!);

  // ── 候選 1：共振啟浪 ──
  const mavol1 = smaS(v, 5), mavol2 = smaS(v, 10);
  const pjjIn = bars.map(b => (b.h + b.l + b.c * 2) / 4);
  const pjj = dmaT(pjjIn, 0.9);
  const epjj = emaT(pjj, 3);
  const xvl = bars.map((b, i) => {
    const den = (b.h - b.l) * 2 - Math.abs(b.c - b.o);
    const qjj = den > 0 ? b.vol / den : 0;
    if (b.c > b.o) return qjj * (b.h - b.l) + (0 - qjj * (b.h - b.c + b.o - b.l));
    if (b.c < b.o) return qjj * (b.h - b.o + b.c - b.l) + (0 - qjj * (b.h - b.l));
    return b.vol / 2 + (0 - b.vol / 2);
  });
  const hsl = xvl.map(x => x / 20 / 1.15);
  const atk: Num = hsl.map((x, i) => x * 0.55 + (i >= 1 ? hsl[i - 1] * 0.33 : 0) + (i >= 2 ? hsl[i - 2] * 0.22 : 0));
  const flow = emaT(atk, 3);
  const dif60 = emaT(c, 6), dea60 = emaT(dif60, 4.5);
  const k60 = kdjT(h, l, c, 36, 3, 3);
  const { dif, dea } = macdT(c);
  const kd = kdjT(h, l, c, 12, 3, 3);
  const wb = resample(bars, ds => { const d = new Date(ds + 'T00:00:00Z'); const dayNum = (d.getUTCDay() + 6) % 7; const thurs = new Date(d); thurs.setUTCDate(d.getUTCDate() - dayNum + 3); const jan1 = new Date(Date.UTC(thurs.getUTCFullYear(), 0, 1)); const fd = (jan1.getUTCDay() + 6) % 7; const firstThurs = new Date(jan1); firstThurs.setUTCDate(1 + ((3 - fd + 7) % 7)); const wk = 1 + Math.round((thurs.getTime() - firstThurs.getTime()) / (7 * 86400000)); return thurs.getUTCFullYear() + '-W' + String(wk).padStart(2, '0'); }); // ISO 年＋ISO 週號（唔用曆年，否則 12 月底 ISO 第 1 週會同下年 1 月初撞鍵合併）
  const mb = resample(bars, ds => ds.slice(0, 7));
  const wEnd = wb.map(g => g.end), mEnd = mb.map(g => g.end);
  const wC = wb.map(g => g.c), wH = wb.map(g => g.h), wL = wb.map(g => g.l);
  const mC = mb.map(g => g.c), mH = mb.map(g => g.h), mL = mb.map(g => g.l);
  const wMacd = macdT(wC);
  const wdif = mapCompleted(wMacd.dif, wEnd, n), wdea = mapCompleted(wMacd.dea, wEnd, n);
  const mMacd = macdT(mC);
  const mdif = mapCompleted(mMacd.dif, mEnd, n), mdea = mapCompleted(mMacd.dea, mEnd, n);
  const wKdj = kdjT(wH, wL, wC, 9, 3, 3);
  const wk = mapCompleted(smaS(wKdj.k, 5), wEnd, n);
  const wd = mapCompleted(smaS(wKdj.d, 5), wEnd, n);
  const wj = mapCompleted(smaS(wKdj.j, 5), wEnd, n);
  const wrsi1 = mapCompleted(rsiT(wC, 9), wEnd, n), wrsi2 = mapCompleted(rsiT(wC, 12), wEnd, n);
  const mKdj = kdjT(mH, mL, mC, 9, 3, 3);
  const mk = mapCompleted(mKdj.k, mEnd, n), md = mapCompleted(mKdj.d, mEnd, n);
  const mrsi1 = mapCompleted(rsiT(mC, 9), mEnd, n), mrsi2 = mapCompleted(rsiT(mC, 9), mEnd, n);
  const drsi1 = rsiT(c, 9), drsi2 = rsiT(c, 12);
  const bd: boolean[][] = [
    ge(dif60, dea60), ge(k60.k, k60.d), ge(dif, dea), ge(wdif, wdea), ge(mdif, mdea),
    ge(kd.k, kd.d), rising(wk), rising(wj), ge(mk, md),
    mavol1.map((x, i) => x != null && mavol2[i] != null && x > mavol2[i]!),
    flow.map(x => x != null && x > 0),
    ge(drsi1, drsi2), ge(wrsi1, wrsi2), ge(mrsi1, mrsi2), ge(wk, wd),
  ];
  const wx = bars.map((_, i) => bd.reduce((s, b) => s + (b[i] ? 1 : 0), 0));
  const wx13 = wx.map((x, i) => x - (bd[0][i] ? 1 : 0) - (bd[1][i] ? 1 : 0));
  const energyRaw: Num = bars.map((_, i) => {
    if (i < 33) return null;
    let lo = Infinity, hi = -Infinity;
    for (let j = i - 33; j <= i; j++) { lo = Math.min(lo, l[j]); hi = Math.max(hi, h[j]); }
    return hi > lo ? 100 * (c[i] - lo) / (hi - lo) : 0;
  });
  const energy = emaT(energyRaw, 3);
  const rsi6 = rsiT(c, 6), wr14 = wrT(h, l, c, 14), cci14 = cciT(h, l, c, 14);
  const comp: Num = bars.map((_, i) => energy[i] != null && rsi6[i] != null && kd.j[i] != null && wr14[i] != null && cci14[i] != null
    ? (energy[i]! + rsi6[i]! + kd.j[i]! - wr14[i]! + cci14[i]!) / 5 : null);
  const gza = wmaT(comp, 5), zj = wmaT(comp, 13);
  const xkc = bars.map(b => ((2 * b.c + b.h + b.l) / 4 * 0.618 + b.c * 0.382));
  const kc = linregForecast(xkc, 3), kcma = smaS(kc, 9);
  const abc: Num = bars.map((_, i) => kc[i] != null && kcma[i] != null && kcma[i] !== 0 ? (kc[i]! - kcma[i]!) / kcma[i]! * 100 : null);
  const abc2 = smaS(abc, 3), abc3 = smaS(abc, 5);
  const sellAbcRaw = bars.map((_, i) => i > 0 && abc3[i] != null && abc3[i]! > 3 && abc[i] != null && abc[i - 1] != null && abc[i]! < abc[i - 1]!
    && abc2[i] != null && abc2[i - 1] != null && abc2[i - 1]! <= abc[i - 1]! && abc2[i]! > abc[i]!);
  const sellAbc = filterFirst(sellAbcRaw, 5);
  const sellGza = bars.map((_, i) => i >= 2 && gza[i] != null && gza[i - 1] != null && gza[i - 2] != null && zj[i] != null && zj[i - 1] != null
    && gza[i - 2]! < gza[i - 1]! && gza[i - 1]! >= gza[i]! && zj[i]! < zj[i - 1]! && gza[i]! > -20);
  const ch = c.map((x, i) => i === 0 ? 0 : x - c[i - 1]);
  const vb2num = emaT(emaT(ch, 6), 6), vb2den = emaT(emaT(ch.map(x => Math.abs(x)), 6), 6);
  const vb2: Num = bars.map((_, i) => vb2num[i] != null && vb2den[i] != null && vb2den[i] !== 0 ? vb2num[i]! / vb2den[i]! * 100 : null);
  const vb2ma = smaS(vb2, 2);
  const vb3 = bars.map((_, i) => {
    if (vb2[i] == null || vb2ma[i] == null) return false;
    const w3 = vb2.slice(Math.max(0, i - 2), i + 1).filter(x => x != null) as number[];
    const w11 = vb2.slice(Math.max(0, i - 10), i + 1).filter(x => x != null) as number[];
    if (!w3.length || !w11.length) return false;
    const cnt = vb2.slice(Math.max(0, i - 1), i + 1).filter(x => x != null && x < 0).length;
    return Math.min(...w3) === Math.min(...w11) && cnt >= 1
      && i > 0 && vb2[i - 1] != null && vb2ma[i - 1] != null && vb2[i - 1]! <= vb2ma[i - 1]! && vb2[i]! > vb2ma[i]!;
  });
  const vb4 = filterFirst(vb3, 5);
  const gzaGtZj = bars.map((_, i) => gza[i] != null && zj[i] != null && gza[i]! > zj[i]!);
  // 試驗 18 重組（第 2 條線）：GZA 上穿 ZJ。
  const gzaCross = bars.map((_, i) => i > 0 && gza[i] != null && zj[i] != null && gza[i - 1] != null && zj[i - 1] != null && gza[i - 1]! <= zj[i - 1]! && gza[i]! > zj[i]!);
  // 消融試驗 19：CN 嚴格版（vb4＋wx13>=9＋gza>zj）逐個部件剔除；WX 單獨（wx13>=9 狀態買）。
  const cnNoGZA = bars.map((_, i) => vb4[i] && wx13[i] >= 9);
  const cnNoWX = bars.map((_, i) => vb4[i] && gzaGtZj[i]);
  const cnNoVB4 = bars.map((_, i) => wx13[i] >= 9 && gzaGtZj[i]);
  const cnWxAlone = wx13.map(x => x >= 9);

  // ── 候選 2：Simpleton ──
  const { dir: stDir } = supertrendT(h, l, c, 10, 3.0);
  // 消融試驗 19 修正版對照：supertrendT 嘅 ratchet 有缺口（方向全程係 1），用 supertrend.ts 正規版另計。
  const stFix = computeSuperTrend(bars, 10, 3.0);
  const stDirFix = stFix.map(s => s.up ? 1 : -1);
  const stFlipFix = stFix.map(s => s.flipUp);
  const stFlip = bars.map((_, i) => i > 0 && stDir[i] === 1 && stDir[i - 1] === -1);
  const macdCross = crossUp(dif, dea);
  const e9 = emaT(c, 9), e21 = emaT(c, 21), e50 = emaT(c, 50);
  const triple = bars.map((_, i) => {
    if (e9[i] == null || e21[i] == null || e50[i] == null) return false;
    const now = e9[i]! > e21[i]! && e21[i]! > e50[i]!;
    const was = i >= 2 && e9[i - 2] != null && e21[i - 2] != null && e50[i - 2] != null && e9[i - 2]! > e21[i - 2]! && e21[i - 2]! > e50[i - 2]!;
    return now && !was;
  });
  const tenkan: Num = bars.map((_, i) => i < 8 ? null : (Math.max(...h.slice(i - 8, i + 1)) + Math.min(...l.slice(i - 8, i + 1))) / 2);
  const kijun: Num = bars.map((_, i) => i < 25 ? null : (Math.max(...h.slice(i - 25, i + 1)) + Math.min(...l.slice(i - 25, i + 1))) / 2);
  const senA: Num = bars.map((_, i) => i < 26 || tenkan[i - 26] == null || kijun[i - 26] == null ? null : (tenkan[i - 26]! + kijun[i - 26]!) / 2);
  const senB: Num = bars.map((_, i) => i < 26 || i - 26 < 51 ? null : (Math.max(...h.slice(i - 26 - 51, i - 26 + 1)) + Math.min(...l.slice(i - 26 - 51, i - 26 + 1))) / 2);
  const ichi = bars.map((_, i) => tenkan[i] != null && kijun[i] != null && senA[i] != null && senB[i] != null
    && tenkan[i]! > kijun[i]! && c[i] > Math.max(senA[i]!, senB[i]!));
  const h50 = hmaT(c, 50);
  const hmaUp = bars.map((_, i) => i > 0 && h50[i] != null && h50[i - 1] != null && c[i] > h50[i]! && h50[i]! > h50[i - 1]!);
  const rsi2w = rsiWilder(c, 2), ema200s = smaS(c, 200);
  const rsi2d = bars.map((_, i) => i > 0 && rsi2w[i] != null && rsi2w[i - 1] != null && ema200s[i] != null
    && rsi2w[i]! < 30 && rsi2w[i - 1]! < 30 && c[i] > ema200s[i]!);
  const bbMid = smaS(c, 20), bbSd = stdevT(c, 20);
  const bbLower: Num = bars.map((_, i) => bbMid[i] != null && bbSd[i] != null ? bbMid[i]! - 2 * bbSd[i]! : null);
  const bb2d = bars.map((_, i) => i > 0 && bbLower[i] != null && bbLower[i - 1] != null && c[i] < bbLower[i]! && c[i - 1] < bbLower[i - 1]!);
  const zs: Num = bars.map((_, i) => bbMid[i] != null && bbSd[i] != null && bbSd[i] !== 0 ? (c[i] - bbMid[i]!) / bbSd[i]! : null);
  const zsc = zs.map(x => x != null && x < -2.0);
  const sfp = bars.map((_, i) => {
    if (i < 20) return false;
    const prevLl = Math.min(...l.slice(i - 20, i));
    return l[i] < prevLl && c[i] > prevLl;
  });
  const { adx, pdi, mdi } = adxDmi(h, l, c, 14);
  const trendVotes = [stFlip, macdCross, triple, ichi, hmaUp];
  const mrVotes = [rsi2d, bb2d, zsc, sfp];
  const spScore: number[] = [], spMultiScore: number[] = [], spTrendScore: number[] = [], spMrScore: number[] = [];
  for (let i = 0; i < n; i++) {
    const a = adx[i];
    let tw = 1, mw = 1;
    if (a != null && a < 15) { tw = 1; mw = 2; } else if (a != null && a >= 25) { tw = 2; mw = 1; }
    const t = trendVotes.reduce((s, vt) => s + (vt[i] ? tw : 0), 0);
    const m = mrVotes.reduce((s, vt) => s + (vt[i] ? mw : 0), 0);
    spTrendScore.push(t); spMrScore.push(m); spScore.push(t + m);
    spMultiScore.push([...trendVotes, ...mrVotes].reduce((s, vt) => s + (vt[i] ? 1 : 0), 0));
  }
  const spDyn = bars.map((_, i) => {
    const contra = ema200s[i] != null && c[i] < ema200s[i]!;
    return spScore[i] >= (contra ? 5 : 4);
  });
  // 調閾值試驗 18：第 3 條線——SP-Dyn 閾值 ±1，逆勢（收市<EMA200）嗰格照舊 +1。
  const spDyn3 = bars.map((_, i) => {
    const contra = ema200s[i] != null && c[i] < ema200s[i]!;
    return spScore[i] >= (contra ? 4 : 3);
  });
  const spDyn5 = bars.map((_, i) => {
    const contra = ema200s[i] != null && c[i] < ema200s[i]!;
    return spScore[i] >= (contra ? 6 : 5);
  });
  const spMulti = spMultiScore.map(x => x >= 3);
  const spTrend = spTrendScore.map(x => x >= 4);
  const spMr = spMrScore.map(x => x >= 3);
  // 消融試驗 19：SP 多票版（>=3）逐組剔除——趨勢組／均值回歸組／SFP，閾值 ≥3 不變；SFP 單獨。
  const spMultiNoTrend = bars.map((_, i) => mrVotes.reduce((s, vt) => s + (vt[i] ? 1 : 0), 0) >= 3);
  const spMultiNoMR = bars.map((_, i) => trendVotes.reduce((s, vt) => s + (vt[i] ? 1 : 0), 0) >= 3);
  const spMultiNoSFP = bars.map((_, i) => [...trendVotes, rsi2d, bb2d, zsc].reduce((s, vt) => s + (vt[i] ? 1 : 0), 0) >= 3);
  const spSfp = sfp;
  // 消融試驗 19 修正版對照：SP 多票用正規 Supertrend 翻轉票代替死票 stFlip，其餘 8 票不變，閾值 ≥3 不變。
  const spMultiFixST = bars.map((_, i) => [stFlipFix[i], macdCross[i], triple[i], ichi[i], hmaUp[i], rsi2d[i], bb2d[i], zsc[i], sfp[i]].filter(Boolean).length >= 3);

  // ── 候選 3：MCS ──
  const ema21 = emaT(c, 21);
  const v1 = bars.map((_, i) => {
    if (ema21[i] == null || e50[i] == null || ema200s[i] == null) return 0;
    if (ema21[i]! > e50[i]! && e50[i]! > ema200s[i]! && c[i] > ema21[i]!) return 1;
    if (ema21[i]! < e50[i]! && e50[i]! < ema200s[i]! && c[i] < ema21[i]!) return -1;
    return 0;
  });
  const v2 = stDir.map(d => d === 1 ? 1 : d === -1 ? -1 : 0);
  const v3 = bars.map((_, i) => adx[i] != null && pdi[i] != null && mdi[i] != null
    ? adx[i]! > 20 && pdi[i]! > mdi[i]! ? 1 : adx[i]! > 20 && mdi[i]! > pdi[i]! ? -1 : 0 : 0);
  const { wt1, wt2 } = wavetrendT(h, l, c, 10, 21);
  const v4 = bars.map((_, i) => wt1[i] == null || wt2[i] == null ? 0 : wt1[i]! > wt2[i]! ? 1 : -1);
  const { k: srK, d: srD } = stochrsiT(c);
  const v5 = bars.map((_, i) => srK[i] == null || srD[i] == null ? 0 : srK[i]! > srD[i]! ? 1 : -1);
  // 試驗 18 重組（第 2 條線）：MCS 震盪層兩票都正（v4 WaveTrend＋v5 StochRSI）。
  const mcsOsc = bars.map((_, i) => wt1[i] != null && wt2[i] != null && srK[i] != null && srD[i] != null && wt1[i]! > wt2[i]! && srK[i]! > srD[i]!);
  const v6 = bars.map((_, i) => {
    if (i < 5 || wt1[i] == null) return 0;
    let jlo = i - 5, jhi = i - 5;
    for (let k = i - 5; k < i; k++) { if (l[k] < l[jlo]) jlo = k; if (h[k] > h[jhi]) jhi = k; }
    if (l[i] < l[jlo] && wt1[jlo] != null && wt1[i]! > wt1[jlo]!) return 1;
    if (h[i] > h[jhi] && wt1[jhi] != null && wt1[i]! < wt1[jhi]!) return -1;
    return 0;
  });
  const a14 = atrT(h, l, c, 14);
  const v7 = bars.map((_, i) => {
    if (a14[i] == null || i < 13) return 0;
    const stop = Math.max(...h.slice(i - 13, i + 1)) - 2 * a14[i]!;
    return c[i] > stop ? 1 : -1;
  });
  const mcsScore = bars.map((_, i) => v1[i] + v2[i] + v3[i] + v4[i] + v5[i] + v6[i] + v7[i]);
  const volMa = smaS(v, 20);
  const mcsVolOk = bars.map((_, i) => volMa[i] != null && v[i] >= 1.5 * volMa[i]!);
  const mcsRegime = bars.map((_, i) => ema200s[i] != null && adx[i] != null && pdi[i] != null && mdi[i] != null
    && c[i] > ema200s[i]! && adx[i]! > 20 && pdi[i]! > mdi[i]!);
  const mcsA = bars.map((_, i) => mcsScore[i] >= 4 && mcsRegime[i] && mcsVolOk[i]);
  const mcsB = bars.map((_, i) => mcsScore[i] >= 4 && mcsRegime[i]);
  const mcsC = bars.map((_, i) => mcsScore[i] >= 4 && mcsVolOk[i]);
  // 調閾值試驗 18：第 3 條線——總分閾值 ±1（體制＋量 1.5 倍不變）；成交量倍數 1.2／2.0（總分≥+4＋體制不變）。
  // 沽出全部照 MCS-a-A：總分≤-4 或 60 根棒上限，見 sleeveBacktest。
  const mcsVol12 = bars.map((_, i) => volMa[i] != null && v[i] >= 1.2 * volMa[i]!);
  const mcsVol20 = bars.map((_, i) => volMa[i] != null && v[i] >= 2.0 * volMa[i]!);
  const mcsT3 = bars.map((_, i) => mcsScore[i] >= 3 && mcsRegime[i] && mcsVolOk[i]);
  const mcsT5 = bars.map((_, i) => mcsScore[i] >= 5 && mcsRegime[i] && mcsVolOk[i]);
  const mcsV12 = bars.map((_, i) => mcsScore[i] >= 4 && mcsRegime[i] && mcsVol12[i]);
  const mcsV20 = bars.map((_, i) => mcsScore[i] >= 4 && mcsRegime[i] && mcsVol20[i]);
  const mcsSell = mcsScore.map(s => s <= -4);
  // 消融試驗 19：MCS 逐票剔除——買入閾值 ≥+4、沽出 ≤-4、體制＋量 1.5 倍全部不變，只將嗰票歸零；
  // noWT 刪成個 WaveTrend 家族（v4 交叉＋v6 背離），noWTx 只刪 v4；noVol 刪量閘（買入條件=mcsB）、
  // noRegime 刪體制（買入條件=mcsC），兩者沽出照原文。逐票單獨：翻轉／交叉嗰日買。
  const mcsDrop = (drop: number[]) => bars.map((_, i) => [v1[i], v2[i], v3[i], v4[i], v5[i], v6[i], v7[i]].reduce((s, x, k) => s + (drop.includes(k) ? 0 : x), 0));
  const scNoST = mcsDrop([1]), scNoWT = mcsDrop([3, 5]), scNoWTx = mcsDrop([3]);
  const scNoStoch = mcsDrop([4]), scNoADX = mcsDrop([2]), scNoATR = mcsDrop([6]), scNoEMA = mcsDrop([0]);
  const mcsNoST = bars.map((_, i) => scNoST[i] >= 4 && mcsRegime[i] && mcsVolOk[i]);
  const mcsSellNoST = scNoST.map(s => s <= -4);
  const mcsNoWT = bars.map((_, i) => scNoWT[i] >= 4 && mcsRegime[i] && mcsVolOk[i]);
  const mcsSellNoWT = scNoWT.map(s => s <= -4);
  const mcsNoWTx = bars.map((_, i) => scNoWTx[i] >= 4 && mcsRegime[i] && mcsVolOk[i]);
  const mcsSellNoWTx = scNoWTx.map(s => s <= -4);
  const mcsNoStoch = bars.map((_, i) => scNoStoch[i] >= 4 && mcsRegime[i] && mcsVolOk[i]);
  const mcsSellNoStoch = scNoStoch.map(s => s <= -4);
  const mcsNoADX = bars.map((_, i) => scNoADX[i] >= 4 && mcsRegime[i] && mcsVolOk[i]);
  const mcsSellNoADX = scNoADX.map(s => s <= -4);
  const mcsNoATR = bars.map((_, i) => scNoATR[i] >= 4 && mcsRegime[i] && mcsVolOk[i]);
  const mcsSellNoATR = scNoATR.map(s => s <= -4);
  const mcsNoEMA = bars.map((_, i) => scNoEMA[i] >= 4 && mcsRegime[i] && mcsVolOk[i]);
  const mcsSellNoEMA = scNoEMA.map(s => s <= -4);
  const mcsNoVol = bars.map((_, i) => mcsScore[i] >= 4 && mcsRegime[i]);
  const mcsNoRegime = bars.map((_, i) => mcsScore[i] >= 4 && mcsVolOk[i]);
  const wtCross = crossUp(wt1, wt2);
  const wtDiv = v6.map(x => x === 1);
  const stochCross = crossUp(srK, srD);
  const adxFlip = bars.map((_, i) => i > 0 && v3[i] === 1 && v3[i - 1] !== 1);
  const atrFlip = bars.map((_, i) => i > 0 && v7[i] === 1 && v7[i - 1] !== 1);
  const emaFlip = bars.map((_, i) => i > 0 && v1[i] === 1 && v1[i - 1] !== 1);
  // 疊加試驗 20（2026-12-01）：贏家消融疊加＋調閾值疊加，全部原版死票口徑（supertrendT 不改）。
  // mcsNoRegimeEMA：剔除體制＋剔除 EMA 票（scNoEMA≥+4＋量 1.5 倍，唔要體制），沽出 scNoEMA≤-4 或 60 棒。
  // mcsNoRegimeT5：剔除體制＋總分≥+5（量 1.5 倍），沽出原文總分≤-4 或 60 棒。
  // mcsT5V20：同一條腿兩個條件一齊收緊（總分≥+5 且量≥2.0 倍＋體制），沽出原文總分≤-4 或 60 棒。
  // mcsT5orV20：T5 腿 OR V20 腿——兩條 MCS 腿原文出場一字不差（總分≤-4 或 60 棒），
  //   喺單一持倉下等價於一條 OR 腿（引擎只容許一條原文出場腿，第二條腿會被逼行引擎出場，唔係同一樣嘢）。
  const mcsNoRegimeEMA = bars.map((_, i) => scNoEMA[i] >= 4 && mcsVolOk[i]);
  const mcsSellNoRegimeEMA = scNoEMA.map(s => s <= -4);
  const mcsNoRegimeT5 = bars.map((_, i) => mcsScore[i] >= 5 && mcsVolOk[i]);
  const mcsT5V20 = bars.map((_, i) => mcsScore[i] >= 5 && mcsRegime[i] && mcsVol20[i]);
  const mcsT5orV20 = bars.map((_, i) => mcsT5[i] || mcsV20[i]);
  // 消融試驗 19 修正版對照：MCS 第 2 票改用正規 Supertrend 方向（其餘 6 票不變），買入 ≥+4＋體制＋量 1.5 倍、沽出 ≤-4 不變。
  const v2fix = stDirFix;
  const mcsScoreFixST = bars.map((_, i) => v1[i] + v2fix[i] + v3[i] + v4[i] + v5[i] + v6[i] + v7[i]);
  const mcsFixST = bars.map((_, i) => mcsScoreFixST[i] >= 4 && mcsRegime[i] && mcsVolOk[i]);
  const mcsSellFixST = mcsScoreFixST.map(s => s <= -4);
  // 疊加試驗 21 修正版對照：noRegime（唔要體制）＋noRegimeNoEMA（再剔 EMA 票）改用正規第 2 票。
  const scNoEMAfix = scNoEMA.map((s, i) => s - v2[i] + v2fix[i]);
  const mcsNoRegimeFixST = bars.map((_, i) => mcsScoreFixST[i] >= 4 && mcsVolOk[i]);
  const mcsSellNoRegimeFixST = mcsScoreFixST.map(s => s <= -4);
  const mcsNoRegimeNoEMAFixST = bars.map((_, i) => scNoEMAfix[i] >= 4 && mcsVolOk[i]);
  const mcsSellNoRegimeNoEMAFixST = scNoEMAfix.map(s => s <= -4);

  // ── 候選 4：Breakout ──
  const s50 = smaS(c, 50), s150 = smaS(c, 150), s200 = smaS(c, 200);
  const e10b = emaT(c, 10);
  const vma20 = smaS(v, 20), vma50 = smaS(v, 50);
  const r14 = rsiWilder(c, 14);
  // 試驗 18 重組（第 2 條線）：逐棒記低 BK TTM Squeeze 分，俾 MCS 加閘用。
  const bkSqueezeArr: number[] = new Array(n).fill(0);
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
    if (vma50[i] != null && v[i] < vma50[i]! * 0.85) vcp += 15;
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
    bkSqueezeArr[i] = squeeze;
    const vr = vma20[i] ? v[i] / vma20[i]! : 0;
    const volS = vr >= 1.5 ? 100 : vr >= 1.2 ? 70 : vr >= 1.0 ? 40 : 10;
    const rsS = 50; // 無 SPY 日線，中性
    const maS = e10e(e10b, e21, e50, i);
    const r = r14[i];
    const rsiS = r == null ? 10 : r >= 55 && r <= 70 ? 100 : r >= 40 && r < 55 ? 60 : r > 70 && r <= 85 ? 70 : r > 85 ? 40 : 10;
    const dist = hi52 > 0 ? (hi52 - c[i]) / hi52 : 1;
    const nrS = dist <= 0.05 ? 100 : dist <= 0.10 ? 70 : dist <= 0.25 ? 40 : 0;
    return 0.20 * vcp + 0.15 * squeeze + 0.15 * volS + 0.15 * rsS + 0.15 * maS + 0.10 * rsiS + 0.10 * nrS;
  });
  // 試驗 18 重組（第 2 條線）：BK RSI 動能甜蜜區 55–70。
  const bkRsiSweet = bars.map((_, i) => r14[i] != null && r14[i]! >= 55 && r14[i]! <= 70);
  function e10e(e10: Num, e21_: Num, e50_: Num, i: number): number {
    if (e10[i] != null && e21_[i] != null && e50_[i] != null && e10[i]! > e21_[i]! && e21_[i]! > e50_[i]!) return 100;
    if (e10[i] != null && e21_[i] != null && e10[i]! > e21_[i]!) return 60;
    return 10;
  }
  const bk70x = bkScore.map(s => s >= 70);
  const bk80 = bkScore.map(s => s >= 80);
  const bk70cross = bkScore.map((s, i) => i > 0 && bkScore[i - 1] < 70 && s >= 70);
  const bkNr70x = bkScore.map(s => s - 7.5 >= 59.5);
  // 試驗 17 跟進（2026-12-01）：BK 鄰近閾值 65／75，上穿版同 ≥ 版，口徑同 70 版一字不差。
  const bk65x = bkScore.map(s => s >= 65);
  const bk75x = bkScore.map(s => s >= 75);
  const bk65cross = bkScore.map((s, i) => i > 0 && bkScore[i - 1] < 65 && s >= 65);
  const bk75cross = bkScore.map((s, i) => i > 0 && bkScore[i - 1] < 75 && s >= 75);
  // 消融試驗 19：BK 逐個部件剔除——子分重計（口徑同 bkScore 一字不差，獨立程式會驗證
  // 0.20*VCP+0.15*Sqz+0.15*Vol+0.15*RS+0.15*MA+0.10*RSI+0.10*NR == bkScore），剔除後按剩餘
  // 權重歸一（總分維持 0–100），上穿 70 買。逐個部件單獨：滿分嗰日買（VCP=100 等）。
  const bkVcpA: number[] = [], bkVolA: number[] = [], bkMaA: number[] = [], bkRsiA: number[] = [], bkNrA: number[] = [];
  for (let i = 0; i < n; i++) {
    if (i < 200) { bkVcpA.push(0); bkVolA.push(0); bkMaA.push(0); bkRsiA.push(0); bkNrA.push(0); continue; }
    let vcp = 0;
    if (s50[i] != null && s150[i] != null && s200[i] != null) {
      if (c[i] > s50[i]!) vcp += 15;
      if (s50[i]! > s150[i]!) vcp += 15;
      if (s150[i]! > s200[i]!) vcp += 15;
    }
    const hi52 = Math.max(...h.slice(Math.max(0, i - 251), i + 1));
    if (c[i] >= hi52 * 0.75) vcp += 20;
    if (a14[i] != null && i >= 50 && a14[i - 50] != null && a14[i]! < a14[i - 50]! * 0.8) vcp += 20;
    if (vma50[i] != null && v[i] < vma50[i]! * 0.85) vcp += 15;
    bkVcpA.push(vcp);
    const vr = vma20[i] ? v[i] / vma20[i]! : 0;
    bkVolA.push(vr >= 1.5 ? 100 : vr >= 1.2 ? 70 : vr >= 1.0 ? 40 : 10);
    bkMaA.push(e10e(e10b, e21, e50, i));
    const r = r14[i];
    bkRsiA.push(r == null ? 10 : r >= 55 && r <= 70 ? 100 : r >= 40 && r < 55 ? 60 : r > 70 && r <= 85 ? 70 : r > 85 ? 40 : 10);
    const dist = hi52 > 0 ? (hi52 - c[i]) / hi52 : 1;
    bkNrA.push(dist <= 0.05 ? 100 : dist <= 0.10 ? 70 : dist <= 0.25 ? 40 : 0);
  }
  const bkScoreNoVCP = bars.map((_, i) => (bkScore[i] - 0.20 * bkVcpA[i]) / 0.80);
  const bkScoreNoSqz = bars.map((_, i) => (bkScore[i] - 0.15 * bkSqueezeArr[i]) / 0.85);
  const bkScoreNoVol = bars.map((_, i) => (bkScore[i] - 0.15 * bkVolA[i]) / 0.85);
  const bkScoreNoMA = bars.map((_, i) => (bkScore[i] - 0.15 * bkMaA[i]) / 0.85);
  const bkScoreNoRSI = bars.map((_, i) => (bkScore[i] - 0.10 * bkRsiA[i]) / 0.90);
  const bkScoreNoNR = bars.map((_, i) => (bkScore[i] - 0.10 * bkNrA[i]) / 0.90);
  const cross70 = (s: number[]) => s.map((x, i) => i > 0 && s[i - 1] < 70 && x >= 70);
  const bkNoVCPcross = cross70(bkScoreNoVCP);
  const bkNoSqzcross = cross70(bkScoreNoSqz);
  const bkNoVolcross = cross70(bkScoreNoVol);
  const bkNoMAcross = cross70(bkScoreNoMA);
  const bkNoRSIcross = cross70(bkScoreNoRSI);
  const bkNoNRcross = cross70(bkScoreNoNR);
  // 疊加試驗 20：BK 同時剔除 VCP＋近阻力——扣起兩部分、按剩餘權重 0.70 歸一，上穿 70 買，引擎出場。
  const bkScoreNoVCPNR = bars.map((_, i) => (bkScore[i] - 0.20 * bkVcpA[i] - 0.10 * bkNrA[i]) / 0.70);
  const bkNoVCPNRcross = cross70(bkScoreNoVCPNR);
  const bkVcp100 = bkVcpA.map(x => x === 100);
  const bkSqz100 = bkSqueezeArr.map(x => x === 100);
  const bkVol150 = bars.map((_, i) => vma20[i] != null && vma20[i] !== 0 && v[i] / vma20[i]! >= 1.5);
  const bkMa100 = bkMaA.map(x => x === 100);
  const bkRsiMid = bkRsiA.map(x => x === 100);
  const bkNr5 = bkNrA.map(x => x === 100);

  // ── 資金流試驗（2026-12-01）──
  // 日線 OHLCV 方向性資金流代理，全部只用截至當日收市嘅數據，冇未來函數。
  // MFI(14)：典型價 TP=(H+L+C)/3，資金流=TP×量，按 TP 升跌分正／負流，14 日和計 MFI。
  //   原設計買：MFI 由下上穿 20（超賣反彈）；鄰近 25／30；沽：由上跌穿 80。
  // CMF(20)：收市位置 CLV=((C-L)-(H-C))/(H-L)，資金流量=CLV×量，20 日和／20 日量和。
  //   原設計買：CMF 由下上穿 0（資金由流出轉流入）；鄰近上穿 +0.05／-0.05；沽：由上跌穿 0。
  // OBV：收市升嗰日加量、跌嗰日減量累積；原設計買：OBV 上穿佢嘅 SMA(20)；鄰近 SMA(10)／SMA(50)。
  // A/D：CLV×量累積；原設計買：A/D 上穿 SMA(20)；鄰近 SMA(50)。
  // VWAP(20)：20 日成交量加權典型價 sum(TP×量)/sum(量)；原設計買：收市由下上穿 VWAP(20)；鄰近 10／50 日。
  const tp = bars.map(b => (b.h + b.l + b.c) / 3);
  const mfRaw = bars.map((b, i) => tp[i] * b.vol);
  const mfi14: Num = new Array(n).fill(null);
  for (let i = 0; i < n; i++) {
    if (i < 13) continue;
    let pos = 0, neg = 0;
    for (let j = i - 13; j <= i; j++) {
      if (j === 0) { pos += mfRaw[j]; continue; }
      if (tp[j] > tp[j - 1]) pos += mfRaw[j]; else if (tp[j] < tp[j - 1]) neg += mfRaw[j];
    }
    mfi14[i] = neg === 0 ? 100 : 100 - 100 / (1 + pos / neg);
  }
  const clv: number[] = bars.map(b => (b.h - b.l) > 0 ? ((b.c - b.l) - (b.h - b.c)) / (b.h - b.l) : 0);
  const mfv = bars.map((b, i) => clv[i] * b.vol);
  const cmf20: Num = new Array(n).fill(null);
  for (let i = 0; i < n; i++) {
    if (i < 19) continue;
    let sv = 0, sf = 0;
    for (let j = i - 19; j <= i; j++) { sv += v[j]; sf += mfv[j]; }
    cmf20[i] = sv > 0 ? sf / sv : 0;
  }
  const obv: number[] = new Array(n).fill(0);
  for (let i = 0; i < n; i++) {
    if (i === 0) { obv[i] = v[i]; continue; }
    obv[i] = obv[i - 1] + (c[i] > c[i - 1] ? v[i] : c[i] < c[i - 1] ? -v[i] : 0);
  }
  const obvSma10 = smaS(obv, 10), obvSma20 = smaS(obv, 20), obvSma50 = smaS(obv, 50);
  const adLine: number[] = new Array(n).fill(0);
  for (let i = 0; i < n; i++) adLine[i] = (i === 0 ? 0 : adLine[i - 1]) + mfv[i];
  const adSma20 = smaS(adLine, 20), adSma50 = smaS(adLine, 50);
  const vwapN = (k: number): Num => {
    const out: Num = new Array(n).fill(null);
    for (let i = 0; i < n; i++) {
      if (i < k - 1) continue;
      let sv = 0, sf = 0;
      for (let j = i - k + 1; j <= i; j++) { sv += v[j]; sf += mfRaw[j]; }
      out[i] = sv > 0 ? sf / sv : null;
    }
    return out;
  };
  const vwap10 = vwapN(10), vwap20 = vwapN(20), vwap50 = vwapN(50);
  const mfCross20 = crossUp(mfi14, 20);
  const mfCross25 = crossUp(mfi14, 25);
  const mfCross30 = crossUp(mfi14, 30);
  const mfiSell80 = bars.map((_, i) => i > 0 && mfi14[i] != null && mfi14[i - 1] != null && mfi14[i - 1]! >= 80 && mfi14[i]! < 80);
  const cmfCross0 = crossUp(cmf20, 0);
  const cmfCrossPos005 = crossUp(cmf20, 0.05);
  const cmfCrossNeg005 = crossUp(cmf20, -0.05);
  const cmfSell0 = bars.map((_, i) => i > 0 && cmf20[i] != null && cmf20[i - 1] != null && cmf20[i - 1]! >= 0 && cmf20[i]! < 0);
  const obvCross = crossUp(obv, obvSma20);
  const obvCross10 = crossUp(obv, obvSma10);
  const obvCross50 = crossUp(obv, obvSma50);
  const adCross = crossUp(adLine, adSma20);
  const adCross50 = crossUp(adLine, adSma50);
  const vwapCrossAt = (vw: Num) => bars.map((_, i) => i > 0 && vw[i] != null && vw[i - 1] != null && c[i - 1] <= vw[i - 1]! && c[i] > vw[i]!);
  const vwapCross = vwapCrossAt(vwap20);
  const vwapCross10 = vwapCrossAt(vwap10);
  const vwapCross50 = vwapCrossAt(vwap50);
  const cmfPos = cmf20.map(x => x != null && x > 0);
  const mfiGt50 = mfi14.map(x => x != null && x > 50);
  const obvAbove = bars.map((_, i) => obvSma20[i] != null && obv[i] > obvSma20[i]!);
  const vwapPos = bars.map((_, i) => vwap20[i] != null && c[i] > vwap20[i]!);
  const mfDivSellAt = (k: number) => bars.map((_, i) => {
    if (i < k || mfi14[i] == null || mfi14[i - k] == null) return false;
    const hiK = Math.max(...c.slice(i - k, i));
    return c[i] > hiK && mfi14[i]! < mfi14[i - k]!;
  });
  const mfDivSell = mfDivSellAt(20);
  const mfDivSell10 = mfDivSellAt(10);
  const mfDivSell30 = mfDivSellAt(30);
  // 價格標準化試驗（2026-12-01）：MFI-vol（股數版 MFI）＋ CMF$（成交額加權版 CMF，有偏誤對照）。
  const mfiVol14: Num = new Array(n).fill(null);
  for (let i = 0; i < n; i++) {
    if (i < 13) continue;
    let pos = 0, neg = 0;
    for (let j = i - 13; j <= i; j++) {
      if (j === 0) { pos += v[j]; continue; }
      if (tp[j] > tp[j - 1]) pos += v[j]; else if (tp[j] < tp[j - 1]) neg += v[j];
    }
    mfiVol14[i] = neg === 0 ? 100 : 100 - 100 / (1 + pos / neg);
  }
  const mfVolCross20 = crossUp(mfiVol14, 20);
  const mfVolCross25 = crossUp(mfiVol14, 25);
  const mfVolCross30 = crossUp(mfiVol14, 30);
  const mfiVolSell80 = bars.map((_, i) => i > 0 && mfiVol14[i] != null && mfiVol14[i - 1] != null && mfiVol14[i - 1]! >= 80 && mfiVol14[i]! < 80);
  const mfvAmt = bars.map((b, i) => clv[i] * mfRaw[i]);
  const cmfAmt20: Num = new Array(n).fill(null);
  for (let i = 0; i < n; i++) {
    if (i < 19) continue;
    let sv = 0, sf = 0;
    for (let j = i - 19; j <= i; j++) { sv += mfRaw[j]; sf += mfvAmt[j]; }
    cmfAmt20[i] = sv > 0 ? sf / sv : 0;
  }
  const cmfAmtCross0 = crossUp(cmfAmt20, 0);
  const cmfAmtSell0 = bars.map((_, i) => i > 0 && cmfAmt20[i] != null && cmfAmt20[i - 1] != null && cmfAmt20[i - 1]! >= 0 && cmfAmt20[i]! < 0);

  // ── 候選 5：風口爆量 ──
  const ema8 = emaT(c, 8), ema13 = emaT(c, 13);
  const dif9: Num = bars.map((_, i) => ema8[i] != null && ema13[i] != null ? ema8[i]! - ema13[i]! : null);
  const dea9 = emaT(dif9, 5);
  const kd8 = kdjT(h, l, c, 8, 3, 3);
  const rsi5 = rsiT(c, 5), rsi13 = rsiT(c, 13);
  const rsv9: Num = bars.map((_, i) => {
    if (i < 12) return null;
    let hi = -Infinity, lo = Infinity;
    for (let j = i - 12; j <= i; j++) { hi = Math.max(hi, h[j]); lo = Math.min(lo, l[j]); }
    return hi > lo ? (-(hi - c[i]) / (hi - lo)) * 100 : 0;
  });
  const lwr19 = smaT(rsv9, 3, 1), lwr29 = smaT(lwr19, 3, 1);
  const ma3 = smaS(c, 3), ma6 = smaS(c, 6), ma12 = smaS(c, 12), ma24 = smaS(c, 24);
  const bbi: Num = bars.map((_, i) => ma3[i] != null && ma6[i] != null && ma12[i] != null && ma24[i] != null
    ? (ma3[i]! + ma6[i]! + ma12[i]! + ma24[i]!) / 4 : null);
  const mtm = c.map((x, i) => i === 0 ? 0 : x - c[i - 1]);
  const mmsNum = emaT(emaT(mtm, 5), 3), mmsDen = emaT(emaT(mtm.map(x => Math.abs(x)), 5), 3);
  const mmmNum = emaT(emaT(mtm, 13), 8), mmmDen = emaT(emaT(mtm.map(x => Math.abs(x)), 13), 8);
  const mms: Num = bars.map((_, i) => mmsNum[i] != null && mmsDen[i] != null && mmsDen[i] !== 0 ? 100 * mmsNum[i]! / mmsDen[i]! : null);
  const mmm: Num = bars.map((_, i) => mmmNum[i] != null && mmmDen[i] != null && mmmDen[i] !== 0 ? 100 * mmmNum[i]! / mmmDen[i]! : null);
  const mav = bars.map(b => (b.c * 2 + b.h + b.l) / 4);
  const skE13 = emaT(mav, 13), skE34 = emaT(mav, 34);
  const sk: Num = bars.map((_, i) => skE13[i] != null && skE34[i] != null ? skE13[i]! - skE34[i]! : null);
  const sd5 = emaT(sk, 5);
  const bull: Num = bars.map((_, i) => sk[i] != null && sd5[i] != null ? 2 * (sk[i]! - sd5[i]!) * 3.8 : null);
  const bear: Num = bars.map((_, i) => bull[i] == null ? null : -bull[i]!);
  const ma5 = smaS(c, 5);
  const cta3 = bars.map(b => (2 * b.c + b.h + b.l) / 4);
  const mainRaw: Num = bars.map((_, i) => {
    if (i < 33) return null;
    let lo = Infinity, hi = -Infinity;
    for (let j = i - 33; j <= i; j++) { lo = Math.min(lo, l[j]); hi = Math.max(hi, h[j]); }
    return hi > lo ? ((cta3[i] - lo) / (hi - lo)) * 100 : 0;
  });
  const mainE = emaT(mainRaw, 13);
  const retailRaw: Num = bars.map((_, i) => i === 0 || mainE[i] == null || mainE[i - 1] == null ? null : 0.667 * mainE[i - 1]! + 0.333 * mainE[i]!);
  const retail = emaT(retailRaw, 2);
  const ctb1 = smaS(c, 10), ctb2 = smaS(c, 55);
  const ctb3 = bars.map((_, i) => i >= 3 && c[i - 3] > 0 && ((c[i - 3] - c[i]) / c[i - 3]) * 100 > 5);
  const ctb4 = filterFirst(ctb3, 10);
  const ctb5: (number | null)[] = (() => {
    const out: (number | null)[] = new Array(n).fill(null); let last: number | null = null;
    for (let i = 0; i < n; i++) { if (ctb4[i]) last = i; out[i] = last == null ? null : i - last; }
    return out;
  })();
  const ctb10: Num = bars.map((_, i) => {
    if (ctb5[i] == null) return null;
    const b = ctb5[i]!;
    const hs: number[] = [];
    for (const kk of [b + 2, b + 1, b]) { const j = i - kk; if (j >= 0 && j < n) hs.push(h[j]); }
    return hs.length ? Math.max(...hs) : null;
  });
  const ctb11 = bars.map((_, i) => i >= 1 && c[i - 1] > 0 && ((c[i] - c[i - 1]) / c[i - 1]) * 100 > 5);
  const vma5 = smaS(v, 5);
  const ctb18 = bars.map((_, i) => {
    if (i < 89 || ctb5[i] == null || ctb10[i] == null) return false;
    const b = ctb5[i]!;
    const loB = Math.min(...l.slice(i - b, i + 1));
    return ctb11[i] && b < 150 && ((o[i] - ctb10[i]!) / ctb10[i]!) * 100 < 30
      && ((c[i] - loB) / loB) * 100 < 50 && i >= 5 && ((c[i] - o[i - 5]) / o[i - 5]) * 100 < 30
      && vma5[i] != null && v[i] / vma5[i]! < 3.5 && ((c[i] - c[i - 89]) / c[i - 89]) * 100 < 80;
  });
  const ctb19 = filterFirst(ctb18, 15);
  const ctb22 = bars.map((_, i) => ctb1[i] != null && ctb2[i] != null && (c[i] - ctb2[i]!) / ctb2[i]! < 0.1 && (c[i] - ctb1[i]!) / ctb1[i]! < 0.3 ? 0.2 : 0);
  const ctb23 = bars.map((_, i) => {
    if (i < 1 || ctb22[i] !== 0 || ctb22[i - 1] !== 0.2) return 0;
    if (i - 1 < 9) return 0;
    const cnt = ctb22.slice(i - 10, i).filter(x => x === 0.2).length;
    return cnt === 10 ? -0.1 : 0;
  });
  const ctb24 = ctb23.map(x => x === -0.1);
  const ctb25 = bars.map((_, i) => ctb19[i] || ctb24[i]);
  const ctb27 = bars.map((_, i) => {
    if (i < 1 || v[i - 1] <= 0 || v[i] / v[i - 1] <= 1.2) return false;
    return c[i] > o[i] || (l[i] > h[i - 1] && o[i] > c[i]);
  });
  const cond12 = bars.map((_, i) => i >= 1 && bull[i] != null && bear[i] != null && bull[i]! >= bear[i]!
    && ma5[i] != null && ma5[i - 1] != null && ma5[i - 1]! <= ma5[i]!
    && mainE[i] != null && retail[i] != null && mainE[i]! >= retail[i]!
    && dif9[i] != null && dea9[i] != null && dif9[i]! >= dea9[i]!
    && kd8.k[i] != null && kd8.d[i] != null && kd8.k[i]! >= kd8.d[i]!
    && rsi5[i] != null && rsi13[i] != null && rsi5[i]! >= rsi13[i]!
    && lwr19[i] != null && lwr29[i] != null && lwr19[i]! >= lwr29[i]!
    && bbi[i] != null && c[i] >= bbi[i]!
    && mms[i] != null && mmm[i] != null && mms[i]! >= mmm[i]!
    && dif9[i]! >= 0);
  const mid9: Num = bars.map((_, i) => {
    if (i < 14) return null;
    return c.slice(i - 14, i + 1).reduce((a, b) => a + b, 0) / 15 * 1.005;
  });
  const upper9: Num = bars.map((_, i) => {
    if (mid9[i] == null || i < 14) return null;
    const varr = c.slice(i - 14, i + 1).reduce((a, x) => a + (x - mid9[i]!) * (x - mid9[i]!), 0) / 15;
    return mid9[i]! + 2 * Math.sqrt(varr);
  });
  const aa9: Num = bars.map((_, i) => i >= 1 && upper9[i - 1] != null ? c[i] - upper9[i - 1]! : null);
  const fkA = bars.map((_, i) => i >= 3 && aa9[i] != null && aa9[i]! > 0
    && [1, 2, 3].every(k => aa9[i - k] != null && aa9[i - k]! < 0) && cond12[i]);
  const fkB = bars.map((_, i) => ctb25[i] && ctb27[i] && cond12[i]);
  const ctb28 = bars.map((_, i) => i >= 1 && c[i - 1] > 0 && c[i] >= c[i - 1] * 1.1 && c[i] === h[i]);
  const fkOrig29 = bars.map((_, i) => i >= 1 && ctb25[i] && ctb27[i] && ctb28[i] && !ctb28[i - 1] && cond12[i]);

  // ── 廣譜試驗（2026-12-01，線二）：最新混合版 ──
  // 全部只用截至當日收市嘅數據，冇未來函數；成交量比率全部用股數（vol 本身係股數），唔用成交額。
  // 候選 1：TTM Squeeze（John Carter 原著，LazyBear Pine 2014，MPL-2.0；TA-Lib SQZMOM 2025）。
  //   BB(20,2σ) 喺 Keltner(SMA20 ± 1.5×SMA(TR,20)) 入面 = 擠壓；動能 = LinReg(close-((HH20+LL20)/4+SMA20/2), 20)。
  //   sqzFire：尋日擠壓、今日解除＋動能>0；sqzMom：動能由下上穿 0 且當日擠壓中；
  //   sqzMomOnly：動能穿 0（唔要擠壓條件，消融對照）；沽 sqzSell：動能<0。
  const trArr: number[] = bars.map((b, i) => i === 0 ? b.h - b.l
    : Math.max(b.h - b.l, Math.abs(b.h - c[i - 1]), Math.abs(b.l - c[i - 1])));
  const trSma20 = smaS(trArr, 20);
  const sqzKcU: Num = bars.map((_, i) => bbMid[i] != null && trSma20[i] != null ? bbMid[i]! + 1.5 * trSma20[i]! : null);
  const sqzKcL: Num = bars.map((_, i) => bbMid[i] != null && trSma20[i] != null ? bbMid[i]! - 1.5 * trSma20[i]! : null);
  const sqzBbU: Num = bars.map((_, i) => bbMid[i] != null && bbSd[i] != null ? bbMid[i]! + 2 * bbSd[i]! : null);
  const sqzBbL: Num = bars.map((_, i) => bbMid[i] != null && bbSd[i] != null ? bbMid[i]! - 2 * bbSd[i]! : null);
  const sqzOn = bars.map((_, i) => sqzBbL[i] != null && sqzBbL[i]! > sqzKcL[i]! && sqzBbU[i]! < sqzKcU[i]!);
  const sqzMean: Num = bars.map((_, i) => {
    if (i < 19 || bbMid[i] == null) return null;
    let hi = -Infinity, lo = Infinity;
    for (let j = i - 19; j <= i; j++) { hi = Math.max(hi, h[j]); lo = Math.min(lo, l[j]); }
    return hi / 4 + lo / 4 + bbMid[i]! / 2;
  });
  const sqzDev: number[] = bars.map((_, i) => sqzMean[i] == null ? 0 : c[i] - sqzMean[i]!);
  const sqzMomArr = linregForecast(sqzDev, 20);
  const sqzMomVal: Num = bars.map((_, i) => sqzMean[i] == null ? null : sqzMomArr[i]);
  const sqzFire = bars.map((_, i) => i > 0 && sqzOn[i - 1] && !sqzOn[i] && sqzMomVal[i] != null && sqzMomVal[i]! > 0);
  const sqzMom = bars.map((_, i) => i > 0 && sqzOn[i] && sqzMomVal[i] != null && sqzMomVal[i - 1] != null && sqzMomVal[i - 1]! <= 0 && sqzMomVal[i]! > 0);
  const sqzMomOnly = bars.map((_, i) => i > 0 && sqzMomVal[i] != null && sqzMomVal[i - 1] != null && sqzMomVal[i - 1]! <= 0 && sqzMomVal[i]! > 0);
  const sqzSell = sqzMomVal.map(x => x != null && x < 0);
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
  const at1 = mkAlphaTrend(mfi14, 1.0);
  const at15 = mkAlphaTrend(mfi14, 1.5);
  const atRsiArr = mkAlphaTrend(rsi14, 1.0);
  const atRsi15Arr = mkAlphaTrend(rsi14, 1.5);
  const lag2 = (a: Num): Num => a.map((_, i) => i < 2 ? null : a[i - 2]);
  const atBuy = crossUp(at1, lag2(at1));
  const atSell = crossUp(lag2(at1), at1);
  const atBuy15 = crossUp(at15, lag2(at15));
  const atSell15 = crossUp(lag2(at15), at15);
  const atRsiBuy = crossUp(atRsiArr, lag2(atRsiArr));
  const atRsiSell = crossUp(lag2(atRsiArr), atRsiArr);
  const atRsiBuy15 = crossUp(atRsi15Arr, lag2(atRsi15Arr));
  const atRsiSell15 = crossUp(lag2(atRsi15Arr), atRsi15Arr);
  // 候選 3：HalfTrend（everget，MPL-2.0，Pine v6，2026 年仍維護）。
  //   amplitude=2（鄰近 6），channelDeviation=2，atr2=ATR_Wilder(100)/2；
  //   振幅極值（amplitude 棒內最高高／最低低嗰支）＋高低 SMA 確認＋ATR 通道；買 trend 1→0 翻轉，沽 0→1。
  const mkHalfTrend = (amp: number): { buy: boolean[]; sell: boolean[] } => {
    const atr100 = rmaT(trArr, 100);
    const hma = smaS(h, amp), lma = smaS(l, amp);
    const buy = new Array(n).fill(false), sell = new Array(n).fill(false);
    let trend = 0, nxt = 0, maxLow = l[0], minHigh = h[0], prevTrend = 0;
    let upVal: number | null = null, dnVal: number | null = null;
    for (let i = 0; i < n; i++) {
      if (i < amp - 1 || atr100[i] == null || hma[i] == null || lma[i] == null) continue;
      let hi = -Infinity, lo = Infinity, hiBar = i, loBar = i;
      for (let j = i - amp + 1; j <= i; j++) {
        if (h[j] > hi) { hi = h[j]; hiBar = j; }
        if (l[j] < lo) { lo = l[j]; loBar = j; }
      }
      const highPrice = h[hiBar], lowPrice = l[loBar];
      if (nxt === 1) {
        maxLow = Math.max(lowPrice, maxLow);
        if (hma[i]! < maxLow && i > 0 && c[i] < l[i - 1]) { trend = 1; nxt = 0; minHigh = highPrice; }
      } else {
        minHigh = Math.min(highPrice, minHigh);
        if (lma[i]! > minHigh && i > 0 && c[i] > h[i - 1]) { trend = 0; nxt = 1; maxLow = lowPrice; }
      }
      if (trend === 0) {
        if (prevTrend !== 0) { upVal = dnVal != null ? dnVal : maxLow; buy[i] = true; }
        else upVal = upVal == null ? maxLow : Math.max(maxLow, upVal);
      } else {
        if (prevTrend !== 1) { dnVal = upVal != null ? upVal : minHigh; sell[i] = true; }
        else dnVal = dnVal == null ? minHigh : Math.min(minHigh, dnVal);
      }
      prevTrend = trend;
    }
    return { buy, sell };
  };
  const ht2 = mkHalfTrend(2), ht6 = mkHalfTrend(6);
  // 候選 4：橫盤突破（通達信，MACD888 2026-11，公開公式）。
  //   前一日 20 日區間 (HH20-SMA20)/SMA20<15% 且 (SMA20-LL20)/SMA20<15%；前一日 7 日波幅<=20%
  //   且今日收市企上前一日 7 日最高；MA5>MA10>MA20；今日股數 > 2×（鄰近 1.5×）前一日 5 日均量（股數比率）。
  //   沽：收市跌穿 MA20。
  const hpMa10 = smaS(c, 10), hpMa20 = smaS(c, 20);
  const mkHpb = (volMult: number): boolean[] => bars.map((_, i) => {
    if (i < 1 || ma5[i] == null || hpMa10[i] == null || hpMa20[i] == null || hpMa20[i - 1] == null || vma5[i - 1] == null) return false;
    let hh20 = -Infinity, ll20 = Infinity, hh7 = -Infinity, ll7 = Infinity;
    for (let j = i - 20; j <= i - 1; j++) { hh20 = Math.max(hh20, h[j]); ll20 = Math.min(ll20, l[j]); }
    for (let j = i - 7; j <= i - 1; j++) { hh7 = Math.max(hh7, h[j]); ll7 = Math.min(ll7, l[j]); }
    const abc = (hh20 - hpMa20[i - 1]!) / hpMa20[i - 1]! < 0.15 && (hpMa20[i - 1]! - ll20) / hpMa20[i - 1]! < 0.15;
    const v11 = (hh7 - ll7) / ll7 <= 0.20 && c[i] >= hh7;
    const dtpl = ma5[i]! > hpMa10[i]! && hpMa10[i]! > hpMa20[i]!;
    return abc && v11 && dtpl && v[i] > volMult * vma5[i - 1]!;
  });
  const hpbBuy = mkHpb(2.0), hpbBuy15 = mkHpb(1.5);
  const hpbSell = bars.map((_, i) => hpMa20[i] != null && c[i] < hpMa20[i]!);
  // 候選 5：慢牛回踩 PB50（診斷腿，唔係外部版：針對 MSFT 等慢牛）。
  //   SMA50>SMA200 且 SMA50 上升（5 日前比較），收市由下上穿 SMA50 買；沽收市跌穿 SMA50。
  const pbBuy = bars.map((_, i) => i > 5 && s50[i] != null && s200[i] != null && s50[i - 5] != null
    && s50[i]! > s200[i]! && s50[i]! > s50[i - 5]! && c[i - 1] < s50[i - 1]! && c[i] >= s50[i]!);
  const pbSell = bars.map((_, i) => i > 0 && s50[i] != null && s50[i - 1] != null && c[i - 1] >= s50[i - 1]! && c[i] < s50[i]!);
  // 三套機制試驗（2026-12-01，線三）：波浪股性＋三套機制，全部只用截至當日收市嘅數據。
  const regState: number[] = new Array(n).fill(0);
  const regPos: Num = new Array(n).fill(null);
  for (let i = 0; i < n; i++) {
    if (i < 99) continue;
    let H1 = -Infinity, L1 = Infinity;
    for (let j = i - 99; j <= i; j++) { H1 = Math.max(H1, h[j]); L1 = Math.min(L1, l[j]); }
    regPos[i] = H1 > L1 ? (c[i] - L1) / (H1 - L1) : 0.5;
    if (i >= 199 && s50[i] != null && s200[i] != null) {
      let H0 = -Infinity, L0 = Infinity;
      for (let j = i - 199; j <= i - 100; j++) { H0 = Math.max(H0, h[j]); L0 = Math.min(L0, l[j]); }
      if (H1 > H0 && L1 > L0 && c[i] > s200[i]! && s50[i]! > s200[i]!) regState[i] = 1;
      else if (H1 < H0 && L1 < L0 && c[i] < s200[i]! && s50[i]! < s200[i]!) regState[i] = 2;
    }
  }
  const regUpBuy = bars.map((_, i) => atRsiBuy[i] && regState[i] === 1);
  const regRangeBuy = bars.map((_, i) => regState[i] === 0 && regPos[i] != null && regPos[i]! <= 0.25 && rsi14[i] != null && rsi14[i]! < 40);
  const regRangeBuy35 = bars.map((_, i) => regState[i] === 0 && regPos[i] != null && regPos[i]! <= 0.35 && rsi14[i] != null && rsi14[i]! < 40);
  const regRangeSell = bars.map((_, i) => regPos[i] != null && (regPos[i]! >= 0.75 || (rsi14[i] != null && rsi14[i]! > 65)));
  const regCrashBuy = bars.map((_, i) => regState[i] === 2 && rsi2w[i] != null && rsi2w[i]! < 10);
  const regCrashBuy15 = bars.map((_, i) => regState[i] === 2 && rsi2w[i] != null && rsi2w[i]! < 15);
  const regCrashSell = bars.map((_, i) => rsi2w[i] != null && rsi2w[i]! > 50);
  // 浪頂／浪底上限（2026-12-01）：swing 高低點 N=5，Python wave-bound.py 同一定義（左右各 5 棒最高／最低、
  // 嚴格高／低過左右鄰棒，同類 swing 只留最極端一個，確認要 pivot+5 棒之後）。原有欄位一字不改。
  const wvSwings: { idx: number; type: string; price: number }[] = [];
  { const raw: { idx: number; type: string; price: number }[] = [];
    for (let j = 5; j < n - 5; j++) {
      const isH = h[j] === Math.max(...h.slice(j - 5, j + 6)) && h[j] > h[j - 1] && h[j] > h[j + 1];
      const isL = l[j] === Math.min(...l.slice(j - 5, j + 6)) && l[j] < l[j - 1] && l[j] < l[j + 1];
      if (isH) raw.push({ idx: j, type: 'H', price: h[j] });
      if (isL) raw.push({ idx: j, type: 'L', price: l[j] });
    }
    raw.sort((a, b) => a.idx - b.idx);
    for (const it of raw) {
      const last = wvSwings[wvSwings.length - 1];
      if (last && last.type === it.type) {
        if (it.type === 'H' && it.price > last.price) wvSwings[wvSwings.length - 1] = it;
        else if (it.type === 'L' && it.price < last.price) wvSwings[wvSwings.length - 1] = it;
      } else wvSwings.push(it);
    } }
  const wvHs = wvSwings.filter(s => s.type === 'H');
  const wvLs = wvSwings.filter(s => s.type === 'L');
  const wvLast = (arr: { idx: number; price: number }[], i: number, k: number): number | null => {
    let cnt = 0;
    for (let t = arr.length - 1; t >= 0; t--) { if (arr[t].idx + 5 <= i) { cnt++; if (cnt === k) return arr[t].price; } }
    return null;
  };
  const wvResLow: Num = bars.map((_, i) => wvLast(wvLs, i, 2));
  const wvLastLow: Num = bars.map((_, i) => wvLast(wvLs, i, 1));
  const wvLastHigh: Num = bars.map((_, i) => wvLast(wvHs, i, 1));
  const wvRangeTop: Num = bars.map((_, i) => {
    if (i < 1) return null; let m = -Infinity;
    for (let j = Math.max(0, i - 99); j < i; j++) m = Math.max(m, h[j]);
    return m;
  });
  const wvRangeBot: Num = bars.map((_, i) => {
    if (i < 1) return null; let m = Infinity;
    for (let j = Math.max(0, i - 99); j < i; j++) m = Math.min(m, l[j]);
    return m;
  });
  const wvVolr = (i: number): number | null => (volMa[i] != null && volMa[i] !== 0 ? v[i] / volMa[i]! : null);
  const wvCrSell0 = bars.map((_, i) => wvResLow[i] != null && c[i] >= wvResLow[i]!);
  const wvCrSell2 = bars.map((_, i) => wvResLow[i] != null && c[i] >= wvResLow[i]! * 1.02);
  const wvCrSell5 = bars.map((_, i) => wvResLow[i] != null && c[i] >= wvResLow[i]! * 1.05);
  const wvCrSellVol = bars.map((_, i) => wvCrSell0[i] && wvVolr(i) != null && wvVolr(i)! <= 1.0);
  const wvCrSellDiv = bars.map((_, i) => wvCrSell0[i] && i >= 20 && mfi14[i] != null && mfi14[i - 20] != null && mfi14[i]! < mfi14[i - 20]!);
  const wvCrSellVolDiv = bars.map((_, i) => wvCrSellVol[i] && wvCrSellDiv[i]);
  const wvCrNoBrkSell = bars.map((_, i) => wvCrSell0[i] && !(wvResLow[i] != null && c[i] >= wvResLow[i]! * 1.05 && wvVolr(i) != null && wvVolr(i)! >= 1.5 && cmf20[i] != null && cmf20[i]! > 0));
  const wvRangeBuy = bars.map((_, i) => regState[i] === 0 && regPos[i] != null && regPos[i]! <= 0.25 && wvRangeBot[i] != null && c[i] <= wvRangeBot[i]! * 1.02);
  const wvRangeBuyVol = bars.map((_, i) => wvRangeBuy[i] && wvVolr(i) != null && wvVolr(i)! <= 1.0);
  const wvRangeBuyFlow = bars.map((_, i) => wvRangeBuy[i] && cmf20[i] != null && cmf20[i]! > 0);
  const wvRangeSell = bars.map((_, i) => wvRangeTop[i] != null && c[i] >= wvRangeTop[i]! * 0.98);
  const wvPullBuy = bars.map((_, i) => regState[i] === 1 && wvLastLow[i] != null && c[i] >= wvLastLow[i]! * 0.97 && c[i] <= wvLastLow[i]! * 1.02);
  const wvPullBuyVol = bars.map((_, i) => wvPullBuy[i] && wvVolr(i) != null && wvVolr(i)! <= 1.0);
  const wvPullBuyFlow = bars.map((_, i) => wvPullBuy[i] && cmf20[i] != null && cmf20[i]! > 0);
  const wvPullSell = bars.map((_, i) => wvLastHigh[i] != null && c[i] >= wvLastHigh[i]! * 0.98);
  const wvRevBuy = bars.map((_, i) => regState[i] === 2 && wvResLow[i] != null && c[i] > wvResLow[i]! * 1.05 && wvVolr(i) != null && wvVolr(i)! >= 1.2 && cmf20[i] != null && cmf20[i]! > 0);
  const wvRevBuy2 = bars.map((_, i) => regState[i] === 2 && wvResLow[i] != null && c[i] > wvResLow[i]! * 1.05);
  const wvRevSell = bars.map((_, i) => wvResLow[i] != null && c[i] < wvResLow[i]! * 0.98);
  // 跌落浪低反彈重分做橫行區（試驗 25）：同 Python range-reclass.py 同一定義，冇未來函數。
  const rgTouched = (i: number): boolean => {
    const lv = wvLastLow[i]; if (lv == null) return false;
    for (let j = Math.max(0, i - 9); j <= i; j++) if (c[j] <= lv * 1.02) return true;
    return false;
  };
  const rgHeld = (i: number): boolean => {
    const lv = wvLastLow[i]; if (lv == null) return false;
    for (let j = Math.max(0, i - 9); j <= i; j++) if (c[j] < lv * 0.98) return false;
    return true;
  };
  const rgIsNewLow = (i: number): boolean => wvLastLow[i] != null && wvResLow[i] != null && wvLastLow[i]! < wvResLow[i]! * 0.99;
  const rgIsFlatLow = (i: number): boolean => wvLastLow[i] != null && wvResLow[i] != null && Math.abs(wvLastLow[i]! / wvResLow[i]! - 1) <= 0.03;
  const rgBounce3 = bars.map((_, i) => wvLastLow[i] != null && rgTouched(i) && rgHeld(i) && c[i] >= wvLastLow[i]! * 1.03);
  const rgBounce3new = bars.map((_, i) => rgBounce3[i] && rgIsNewLow(i));
  const rgBounce3flat = bars.map((_, i) => rgBounce3[i] && rgIsFlatLow(i));
  const rgBounce3Vol = bars.map((_, i) => rgBounce3[i] && wvVolr(i) != null && wvVolr(i)! <= 1.0);
  const rgWait5 = bars.map((_, i) => {
    const lv = wvLastLow[i]; if (lv == null) return false;
    let first = -1;
    for (let j = Math.max(0, i - 14); j <= i; j++) { if (c[j] <= lv * 1.02) { first = j; break; } }
    if (first < 0 || i - first < 5) return false;
    for (let j = first; j <= i; j++) if (c[j] < lv * 0.98) return false;
    return c[i] >= lv * 1.02;
  });
  const rgFlatBuy = bars.map((_, i) => rgIsFlatLow(i) && c[i] <= wvLastLow[i]! * 1.02 && c[i] >= wvLastLow[i]! * 0.98);
  // 逐個浪底規律（試驗 26）：最近已確認浪底 pivot 序號 → pivot 日 RSI2／RSI14（同 Python trough-trade.py 同一定義）。
  const trPivIdx = bars.map((_, i) => { let p = -1; for (const s of wvLs) if (s.idx + 5 <= i) p = s.idx; return p; });
  const trPivRsi2: Num = bars.map((_, i) => (trPivIdx[i] >= 0 ? rsi2w[trPivIdx[i]] : null));
  const trPivRsi14: Num = bars.map((_, i) => (trPivIdx[i] >= 0 ? rsi14[trPivIdx[i]] : null));
  const trBounceRsi10 = bars.map((_, i) => rgBounce3new[i] && trPivRsi2[i] != null && trPivRsi2[i]! < 10);
  const trBounceRsi14 = bars.map((_, i) => rgBounce3new[i] && trPivRsi14[i] != null && trPivRsi14[i]! >= 30.2 && trPivRsi14[i]! <= 38.8);
  // 支撐／阻力線（試驗 28）：同 Python sr-lines.py 同一定義。
  const srSup2 = bars.map((_, i) => wvLastLow[i] != null && c[i] >= wvLastLow[i]! * 0.98 && c[i] <= wvLastLow[i]! * 1.02);
  const srSup5 = bars.map((_, i) => wvLastLow[i] != null && c[i] >= wvLastLow[i]! * 0.95 && c[i] <= wvLastLow[i]! * 1.05);
  const srSup100_2 = bars.map((_, i) => wvRangeBot[i] != null && c[i] >= wvRangeBot[i]! * 0.98 && c[i] <= wvRangeBot[i]! * 1.02);
  const srSup100_5 = bars.map((_, i) => wvRangeBot[i] != null && c[i] >= wvRangeBot[i]! * 0.95 && c[i] <= wvRangeBot[i]! * 1.05);
  const srResSell98 = bars.map((_, i) => wvLastHigh[i] != null && c[i] >= wvLastHigh[i]! * 0.98);
  const srBrkUp = bars.map((_, i) => i >= 1 && wvLastHigh[i] != null && c[i - 1] <= wvLastHigh[i]! * 1.02 && c[i] > wvLastHigh[i]! * 1.02);
  const srBrkUp1 = bars.map((_, i) => i >= 1 && wvLastHigh[i] != null && c[i - 1] <= wvLastHigh[i]! * 1.01 && c[i] > wvLastHigh[i]! * 1.01);
  const srBrk100 = bars.map((_, i) => i >= 1 && wvRangeTop[i] != null && c[i - 1] <= wvRangeTop[i]! * 1.02 && c[i] > wvRangeTop[i]! * 1.02);
  const srBrkUpSell = bars.map((_, i) => wvLastHigh[i] != null && c[i] < wvLastHigh[i]!);
  const srFakeDnBuy = bars.map((_, i) => {
    const S = wvLastLow[i]; if (S == null) return false;
    let broke = false;
    for (let j = Math.max(0, i - 3); j < i; j++) if (c[j] < S * 0.98) { broke = true; break; }
    return broke && c[i] >= S;
  });
  const srFakeUpSell = bars.map((_, i) => {
    const R = wvLastHigh[i]; if (R == null) return false;
    let broke = false;
    for (let j = Math.max(0, i - 3); j < i; j++) if (c[j] > R * 1.02) { broke = true; break; }
    return broke && c[i] <= R;
  });
  const srSupVolShr = bars.map((_, i) => srSup5[i] && wvVolr(i) != null && wvVolr(i)! <= 1.0);
  const srSupCmf = bars.map((_, i) => srSup5[i] && cmf20[i] != null && cmf20[i]! > 0);
  // 試驗 29：再買訊號（見上面 interface 註解）。
  const rg29Rebuy = bars.map((_, i) => {
    if (!srBrkUp[i]) return false;
    let sup = false, touch = false;
    for (let j = Math.max(0, i - 40); j < i; j++) if (srSup5[j]) { sup = true; break; }
    for (let j = Math.max(0, i - 20); j < i; j++) if (wvLastHigh[j] != null && c[j] >= wvLastHigh[j]! * 0.98) { touch = true; break; }
    return sup && touch;
  });
  // 試驗 30：假突破處理新欄位。srBrkUpSell98=收市跌穿動態 swing 高×0.98；rg30RebuyC2=連續 2 日
  // 收市喺各自嗰日 swing 高×1.02 之上＋sup40／touch20（同 rg29Rebuy 一樣嘅歷史條件）。
  const srBrkUpSell98 = bars.map((_, i) => wvLastHigh[i] != null && c[i] < wvLastHigh[i]! * 0.98);
  const rg30RebuyC2 = bars.map((_, i) => {
    if (i < 1 || wvLastHigh[i] == null || wvLastHigh[i - 1] == null) return false;
    if (!(c[i - 1] > wvLastHigh[i - 1]! * 1.02 && c[i] > wvLastHigh[i]! * 1.02)) return false;
    let sup = false, touch = false;
    for (let j = Math.max(0, i - 40); j < i; j++) if (srSup5[j]) { sup = true; break; }
    for (let j = Math.max(0, i - 20); j < i; j++) if (wvLastHigh[j] != null && c[j] >= wvLastHigh[j]! * 0.98) { touch = true; break; }
    return sup && touch;
  });
  const regBuy = bars.map((_, i) => regUpBuy[i] || regRangeBuy[i] || regCrashBuy[i]);
  const regBuyNoDown = bars.map((_, i) => regUpBuy[i] || regRangeBuy[i]);
  const regSell = bars.map((_, i) => atRsiSell[i] || regRangeSell[i] || regCrashSell[i]);
  const regSellNoDown = bars.map((_, i) => atRsiSell[i] || regRangeSell[i]);
  // 試驗 32（2026-12-02）：走勢線／Donchian／布林帶／Keltner（ch32a.py／ch32b.py 口徑，全部只用截至當日收市數據）。
  // 走勢線：swing 同 wvSwings 一樣 N=5、pivot+5 確認；ch32Res2=最近兩個已確認 swing 高連線延伸到當日；
  // ch32Res3=最近三個已確認 swing 高 OLS 回歸線。ch32TlBrk／ch32TlBrk3=前日收市<=線×1.02、當日收市>線×1.02
  // （同 srBrkUp 口徑，線用今日值）；ch32TlSell3=收市跌返 3 點回歸線之下（tlBrk3Ret 原文沽出）。
  // Donchian：ch32DcUp20=過去 20 日最高價（唔包今日）；ch32DcBrk 同樣 ×1.02 交叉買。
  // 注意：dcBrkRet「跌返上軌沽」係陷阱（上軌每日更新，升穿翌日幾乎必定低過上軌），套入唔用做沽出腿。
  const wvKth = (arr: { idx: number; price: number }[], i: number, k: number): { idx: number; price: number } | null => {
    let cnt = 0;
    for (let t = arr.length - 1; t >= 0; t--) { if (arr[t].idx + 5 <= i) { cnt++; if (cnt === k) return arr[t]; } }
    return null;
  };
  const ch32Res2: Num = new Array(n).fill(null);
  const ch32Res3: Num = new Array(n).fill(null);
  for (let i = 0; i < n; i++) {
    const h1 = wvKth(wvHs, i, 2), h2 = wvKth(wvHs, i, 1);
    if (h1 && h2 && h2.idx !== h1.idx) {
      const sl = (h2.price - h1.price) / (h2.idx - h1.idx);
      ch32Res2[i] = h2.price + sl * (i - h2.idx);
    }
    const h3 = wvKth(wvHs, i, 3);
    if (h1 && h2 && h3) {
      const mx = (h3.idx + h1.idx + h2.idx) / 3, my = (h3.price + h1.price + h2.price) / 3;
      const den = (h3.idx - mx) * (h3.idx - mx) + (h1.idx - mx) * (h1.idx - mx) + (h2.idx - mx) * (h2.idx - mx);
      const sl3 = den ? ((h3.idx - mx) * (h3.price - my) + (h1.idx - mx) * (h1.price - my) + (h2.idx - mx) * (h2.price - my)) / den : 0;
      ch32Res3[i] = my + sl3 * (i - mx);
    }
  }
  const ch32TlBrk = bars.map((_, i) => i >= 1 && ch32Res2[i] != null && c[i - 1] <= ch32Res2[i]! * 1.02 && c[i] > ch32Res2[i]! * 1.02);
  const ch32TlBrk3 = bars.map((_, i) => i >= 1 && ch32Res3[i] != null && c[i - 1] <= ch32Res3[i]! * 1.02 && c[i] > ch32Res3[i]! * 1.02);
  const ch32TlSell3 = bars.map((_, i) => ch32Res3[i] != null && c[i] < ch32Res3[i]!);
  const ch32DcUp20: Num = bars.map((_, i) => {
    if (i < 20) return null;
    let m = -Infinity; for (let j = i - 20; j < i; j++) m = Math.max(m, h[j]);
    return m;
  });
  const ch32DcBrk = bars.map((_, i) => i >= 1 && ch32DcUp20[i] != null && c[i - 1] <= ch32DcUp20[i]! * 1.02 && c[i] > ch32DcUp20[i]! * 1.02);
  // 布林帶（ch32b.py bollinger 口徑）：bbMid／bbSd 係現成欄位（SMA20／母體標準差 /n），上軌=mid+2σ。
  // ch32BbBrkUp=前日收市<=上軌、當日收市>上軌（冇 ×1.02，同 ch32a 唔同）；ch32BbMidSell=收市跌返中軌之下（原文沽出）。
  const ch32BbUp: Num = bars.map((_, i) => bbMid[i] != null && bbSd[i] != null ? bbMid[i]! + 2 * bbSd[i]! : null);
  const ch32BbBrkUp = bars.map((_, i) => i >= 1 && ch32BbUp[i] != null && c[i - 1] <= ch32BbUp[i]! && c[i] > ch32BbUp[i]!);
  const ch32BbMidSell = bars.map((_, i) => bbMid[i] != null && c[i] < bbMid[i]!);
  // Keltner（ch32b.py keltner 口徑）：中軌=EMA20（頭 20 日均值做種子）、ATR=Wilder 14（頭 14 個 TR 均值做種子）。
  // 現成 atrT 係 SMA(TR,14)、emaT 係由第一個價起步，兩個都唔啱 KC 口徑，要新計，唔改原有欄位。
  const ch32KcAtr: Num = (() => {
    const tr: number[] = bars.map((b, i) => i === 0 ? b.h - b.l : Math.max(b.h - b.l, Math.abs(b.h - c[i - 1]), Math.abs(b.l - c[i - 1])));
    const out: Num = new Array(n).fill(null);
    for (let i = 0; i < n; i++) {
      if (i < 13) continue;
      if (i === 13) out[i] = tr.slice(0, 14).reduce((a, b) => a + b, 0) / 14;
      else out[i] = (out[i - 1]! * 13 + tr[i]) / 14;
    }
    return out;
  })();
  const ch32KcMid: Num = (() => {
    const out: Num = new Array(n).fill(null);
    const k = 2 / 21; let prev: number | null = null;
    for (let i = 0; i < n; i++) {
      if (i < 19) continue;
      if (i === 19) prev = c.slice(0, 20).reduce((a, b) => a + b, 0) / 20;
      else prev = c[i] * k + prev! * (1 - k);
      out[i] = prev;
    }
    return out;
  })();
  const ch32KcUp: Num = bars.map((_, i) => ch32KcMid[i] != null && ch32KcAtr[i] != null ? ch32KcMid[i]! + 2 * ch32KcAtr[i]! : null);
  const ch32KcUp15: Num = bars.map((_, i) => ch32KcMid[i] != null && ch32KcAtr[i] != null ? ch32KcMid[i]! + 1.5 * ch32KcAtr[i]! : null);
  const ch32KcBrkUp = bars.map((_, i) => i >= 1 && ch32KcUp[i] != null && c[i - 1] <= ch32KcUp[i]! && c[i] > ch32KcUp[i]!);
  const ch32KcBrkUp15 = bars.map((_, i) => i >= 1 && ch32KcUp15[i] != null && c[i - 1] <= ch32KcUp15[i]! && c[i] > ch32KcUp15[i]!);
  const ch32KcMidSell = bars.map((_, i) => ch32KcMid[i] != null && c[i] < ch32KcMid[i]!);
  // F1 推 7/8＋動態切換跟進（2026-12-01）：AT 線狀態＋快股性，全部只用截至當日收市數據。
  const atRsiUp = bars.map((_, i) => atRsiArr[i] != null && c[i] > atRsiArr[i]!);
  const atRsiState: number[] = new Array(n).fill(0);
  { let st = 0; for (let i = 0; i < n; i++) { if (atRsiBuy[i]) st = 1; else if (atRsiSell[i]) st = 0; atRsiState[i] = st; } }
  const mkRegState = (W: number): { state: number[]; pos: Num } => {
    const state: number[] = new Array(n).fill(0); const pos: Num = new Array(n).fill(null);
    for (let i = 0; i < n; i++) {
      if (i < W - 1) continue;
      let H1 = -Infinity, L1 = Infinity;
      for (let j = i - W + 1; j <= i; j++) { H1 = Math.max(H1, h[j]); L1 = Math.min(L1, l[j]); }
      pos[i] = H1 > L1 ? (c[i] - L1) / (H1 - L1) : 0.5;
      if (i >= 2 * W - 1 && s50[i] != null && s200[i] != null) {
        let H0 = -Infinity, L0 = Infinity;
        for (let j = i - 2 * W + 1; j <= i - W; j++) { H0 = Math.max(H0, h[j]); L0 = Math.min(L0, l[j]); }
        if (H1 > H0 && L1 > L0 && c[i] > s200[i]! && s50[i]! > s200[i]!) state[i] = 1;
        else if (H1 < H0 && L1 < L0 && c[i] < s200[i]! && s50[i]! < s200[i]!) state[i] = 2;
      }
    }
    return { state, pos };
  };
  const rs20 = mkRegState(20), rs50 = mkRegState(50);
  // 週線股性：以星期一做週 key，近 10 週 vs 再前 10 週，只用已收完嗰週（end < i）。
  const wkBars = resample(bars, (d: string) => {
    const dt = new Date(d + 'T00:00:00Z'); const dow = (dt.getUTCDay() + 6) % 7;
    const mon = new Date(dt.getTime() - dow * 86400000); return mon.toISOString().slice(0, 10);
  });
  const regStateWk: number[] = new Array(n).fill(0); const regPosWk: Num = new Array(n).fill(null);
  for (let i = 0; i < n; i++) {
    const done = wkBars.filter(w => w.end < i);
    if (done.length < 20 || s50[i] == null || s200[i] == null) continue;
    const last10 = done.slice(-10), prev10 = done.slice(-20, -10);
    const H1 = Math.max(...last10.map(w => w.h)), L1 = Math.min(...last10.map(w => w.l));
    const H0 = Math.max(...prev10.map(w => w.h)), L0 = Math.min(...prev10.map(w => w.l));
    regPosWk[i] = H1 > L1 ? (c[i] - L1) / (H1 - L1) : 0.5;
    if (H1 > H0 && L1 > L0 && c[i] > s200[i]! && s50[i]! > s200[i]!) regStateWk[i] = 1;
    else if (H1 < H0 && L1 < L0 && c[i] < s200[i]! && s50[i]! < s200[i]!) regStateWk[i] = 2;
  }
  // 擺動拐點股性：pivot 高／低要 2 棒確認（j=i-2 嗰日係前後 2 棒最高／最低）。
  const regStateSwing: number[] = new Array(n).fill(0);
  { const ph: number[] = [], pl: number[] = [];
    for (let i = 0; i < n; i++) {
      const j = i - 2;
      if (j >= 2 && j + 2 < n) {
        let isH = true, isL = true;
        for (let k = j - 2; k <= j + 2; k++) { if (h[k] > h[j]) isH = false; if (l[k] < l[j]) isL = false; }
        if (isH && (h[j] > h[j - 1] || h[j] > h[j + 1])) ph.push(h[j]);
        if (isL && (l[j] < l[j - 1] || l[j] < l[j + 1])) pl.push(l[j]);
      }
      if (ph.length >= 2 && pl.length >= 2) {
        const lhUp = ph[ph.length - 1] > ph[ph.length - 2] && pl[pl.length - 1] > pl[pl.length - 2];
        const lhDn = ph[ph.length - 1] < ph[ph.length - 2] && pl[pl.length - 1] < pl[pl.length - 2];
        regStateSwing[i] = lhUp ? 1 : lhDn ? 2 : 0;
      }
    } }
  const mkDyn = (state: number[], pos: Num): { buy: boolean[]; sell: boolean[] } => {
    const buy = bars.map((_, i) => (atRsiBuy[i] && state[i] === 1)
      || (state[i] === 0 && pos[i] != null && pos[i]! <= 0.25 && rsi14[i] != null && rsi14[i]! < 40));
    const sell = bars.map((_, i) => atRsiSell[i] || (pos[i] != null && (pos[i]! >= 0.75 || (rsi14[i] != null && rsi14[i]! > 65))));
    return { buy, sell };
  };
  const dyn20 = mkDyn(rs20.state, rs20.pos), dyn50 = mkDyn(rs50.state, rs50.pos);
  const dynWk = mkDyn(regStateWk, regPosWk), dynSwing = mkDyn(regStateSwing, regPos);
  const dynAt = mkDyn(atRsiState, regPos);
  // 大跌反彈跟進（2026-12-01）：跌深／反彈確認買，全部只用截至當日收市數據。
  const crDeep30Buy = bars.map((_, i) => {
    if (i < 99 || regState[i] !== 2) return false;
    let hh = -Infinity; for (let j = i - 99; j <= i; j++) hh = Math.max(hh, h[j]);
    return c[i] / hh - 1 <= -0.30;
  });
  const crConf10Buy = bars.map((_, i) => i > 0 && regState[i] === 2 && hpMa10[i] != null && hpMa10[i - 1] != null
    && c[i - 1] < hpMa10[i - 1]! && c[i] >= hpMa10[i]!);
  const crConf10Sell = bars.map((_, i) => hpMa10[i] != null && c[i] < hpMa10[i]!);

  return bars.map((b, i) => ({
    date: b.date,
    wx: wx[i], wx13: wx13[i], vb4: vb4[i],
    bdBits: bd.reduce((s, bb, k) => s + (bb[i] ? (1 << k) : 0), 0),
    cnStrict13: vb4[i] && wx13[i] >= 9 && gzaGtZj[i],
    cnStrict15: vb4[i] && wx[i] >= 10 && gzaGtZj[i],
    cnLoose13: vb4[i] && wx13[i] >= 7,
    cnSell: sellAbc[i] || sellGza[i],
    gza: gza[i], zj: zj[i],
    gzaCross: gzaCross[i],
    cnNoGZA: cnNoGZA[i], cnNoWX: cnNoWX[i], cnNoVB4: cnNoVB4[i], cnWxAlone: cnWxAlone[i],
    spDyn: spDyn[i], spMulti: spMulti[i], spTrend: spTrend[i], spMr: spMr[i],
    spScore: spScore[i], spMultiScore: spMultiScore[i],
    spMultiNoTrend: spMultiNoTrend[i], spMultiNoMR: spMultiNoMR[i], spMultiNoSFP: spMultiNoSFP[i], spSfp: spSfp[i],
    mcsScore: mcsScore[i], mcsRegime: mcsRegime[i], mcsVolOk: mcsVolOk[i],
    mcsA: mcsA[i], mcsB: mcsB[i], mcsC: mcsC[i], mcsSell: mcsSell[i],
    mcsNoST: mcsNoST[i], mcsSellNoST: mcsSellNoST[i], mcsNoWT: mcsNoWT[i], mcsSellNoWT: mcsSellNoWT[i],
    mcsNoWTx: mcsNoWTx[i], mcsSellNoWTx: mcsSellNoWTx[i], mcsNoStoch: mcsNoStoch[i], mcsSellNoStoch: mcsSellNoStoch[i],
    mcsNoADX: mcsNoADX[i], mcsSellNoADX: mcsSellNoADX[i], mcsNoATR: mcsNoATR[i], mcsSellNoATR: mcsSellNoATR[i],
    mcsNoEMA: mcsNoEMA[i], mcsSellNoEMA: mcsSellNoEMA[i], mcsNoVol: mcsNoVol[i], mcsNoRegime: mcsNoRegime[i],
    mcsNoRegimeEMA: mcsNoRegimeEMA[i], mcsSellNoRegimeEMA: mcsSellNoRegimeEMA[i], mcsNoRegimeT5: mcsNoRegimeT5[i],
    mcsT5V20: mcsT5V20[i], mcsT5orV20: mcsT5orV20[i],
    wtCross: wtCross[i], wtDiv: wtDiv[i], stochCross: stochCross[i], stFlip: stFlip[i],
    adxFlip: adxFlip[i], atrFlip: atrFlip[i], emaFlip: emaFlip[i],
    mcsOsc: mcsOsc[i],
    mcsT3: mcsT3[i], mcsT5: mcsT5[i], mcsV12: mcsV12[i], mcsV20: mcsV20[i],
    spDyn3: spDyn3[i], spDyn5: spDyn5[i],
    bkScore: bkScore[i], bk70x: bk70x[i], bk80: bk80[i], bk70cross: bk70cross[i], bkNr70x: bkNr70x[i],
    bk65cross: bk65cross[i], bk75cross: bk75cross[i], bk65x: bk65x[i], bk75x: bk75x[i],
    bkSqueeze: bkSqueezeArr[i], bkRsiSweet: bkRsiSweet[i],
    bkScoreNoVCP: bkScoreNoVCP[i], bkNoVCPcross: bkNoVCPcross[i],
    bkScoreNoSqz: bkScoreNoSqz[i], bkNoSqzcross: bkNoSqzcross[i],
    bkScoreNoVol: bkScoreNoVol[i], bkNoVolcross: bkNoVolcross[i],
    bkScoreNoMA: bkScoreNoMA[i], bkNoMAcross: bkNoMAcross[i],
    bkScoreNoRSI: bkScoreNoRSI[i], bkNoRSIcross: bkNoRSIcross[i],
    bkScoreNoNR: bkScoreNoNR[i], bkNoNRcross: bkNoNRcross[i],
    bkScoreNoVCPNR: bkScoreNoVCPNR[i], bkNoVCPNRcross: bkNoVCPNRcross[i],
    bkVcp100: bkVcp100[i], bkSqz100: bkSqz100[i], bkVol150: bkVol150[i], bkMa100: bkMa100[i], bkRsiMid: bkRsiMid[i], bkNr5: bkNr5[i],
    bkVcp: bkVcpA[i], bkVolS: bkVolA[i], bkMaS: bkMaA[i], bkRsiS: bkRsiA[i], bkNrS: bkNrA[i],
    mcsFixST: mcsFixST[i], mcsSellFixST: mcsSellFixST[i], mcsScoreFixST: mcsScoreFixST[i],
    stFlipFix: stFlipFix[i], spMultiFixST: spMultiFixST[i],
    mcsNoRegimeFixST: mcsNoRegimeFixST[i], mcsSellNoRegimeFixST: mcsSellNoRegimeFixST[i],
    mcsNoRegimeNoEMAFixST: mcsNoRegimeNoEMAFixST[i], mcsSellNoRegimeNoEMAFixST: mcsSellNoRegimeNoEMAFixST[i],
    fkA: fkA[i], fkB: fkB[i], fkAB: fkA[i] || fkB[i], fkOrig29: fkOrig29[i],
    sqzFire: sqzFire[i], sqzMom: sqzMom[i], sqzMomOnly: sqzMomOnly[i], sqzSell: sqzSell[i],
    atBuy: atBuy[i], atSell: atSell[i], atBuy15: atBuy15[i], atSell15: atSell15[i], atRsiBuy: atRsiBuy[i], atRsiSell: atRsiSell[i], atRsiBuy15: atRsiBuy15[i], atRsiSell15: atRsiSell15[i],
    htBuy: ht2.buy[i], htSell: ht2.sell[i], htBuy6: ht6.buy[i], htSell6: ht6.sell[i],
    hpbBuy: hpbBuy[i], hpbBuy15: hpbBuy15[i], hpbSell: hpbSell[i],
    pbBuy: pbBuy[i], pbSell: pbSell[i],
    regState: regState[i], regPos: regPos[i],
    regUpBuy: regUpBuy[i], regRangeBuy: regRangeBuy[i], regRangeBuy35: regRangeBuy35[i], regCrashBuy: regCrashBuy[i], regCrashBuy15: regCrashBuy15[i],
    regRangeSell: regRangeSell[i], regCrashSell: regCrashSell[i],
    wvResLow: wvResLow[i], wvLastLow: wvLastLow[i], wvLastHigh: wvLastHigh[i],
    wvRangeTop: wvRangeTop[i], wvRangeBot: wvRangeBot[i],
    wvCrSell0: wvCrSell0[i], wvCrSell2: wvCrSell2[i], wvCrSell5: wvCrSell5[i],
    wvCrSellVol: wvCrSellVol[i], wvCrSellDiv: wvCrSellDiv[i], wvCrSellVolDiv: wvCrSellVolDiv[i],
    wvCrNoBrkSell: wvCrNoBrkSell[i],
    wvRangeBuy: wvRangeBuy[i], wvRangeBuyVol: wvRangeBuyVol[i], wvRangeBuyFlow: wvRangeBuyFlow[i],
    wvRangeSell: wvRangeSell[i],
    wvPullBuy: wvPullBuy[i], wvPullBuyVol: wvPullBuyVol[i], wvPullBuyFlow: wvPullBuyFlow[i],
    wvPullSell: wvPullSell[i],
    wvRevBuy: wvRevBuy[i], wvRevBuy2: wvRevBuy2[i], wvRevSell: wvRevSell[i],
    rgBounce3: rgBounce3[i], rgBounce3new: rgBounce3new[i], rgBounce3flat: rgBounce3flat[i],
    rgBounce3Vol: rgBounce3Vol[i], rgWait5: rgWait5[i], rgFlatBuy: rgFlatBuy[i],
    trPivRsi2: trPivRsi2[i], trPivRsi14: trPivRsi14[i],
    trBounceRsi10: trBounceRsi10[i], trBounceRsi14: trBounceRsi14[i],
    srSup2: srSup2[i], srSup5: srSup5[i], srSup100_2: srSup100_2[i], srSup100_5: srSup100_5[i],
    srResSell98: srResSell98[i],
    srBrkUp: srBrkUp[i], srBrk100: srBrk100[i], srBrkUpSell: srBrkUpSell[i], srBrkUp1: srBrkUp1[i],
    srBrkUpSell98: srBrkUpSell98[i], rg30RebuyC2: rg30RebuyC2[i],
    srFakeDnBuy: srFakeDnBuy[i], srFakeUpSell: srFakeUpSell[i],
    srSupVolShr: srSupVolShr[i], srSupCmf: srSupCmf[i],
    rg29Rebuy: rg29Rebuy[i],
    ch32Res2: ch32Res2[i], ch32Res3: ch32Res3[i],
    ch32TlBrk: ch32TlBrk[i], ch32TlBrk3: ch32TlBrk3[i], ch32TlSell3: ch32TlSell3[i],
    ch32DcUp20: ch32DcUp20[i], ch32DcBrk: ch32DcBrk[i],
    ch32BbUp: ch32BbUp[i], ch32BbBrkUp: ch32BbBrkUp[i], ch32BbMidSell: ch32BbMidSell[i],
    ch32KcMid: ch32KcMid[i], ch32KcUp: ch32KcUp[i], ch32KcUp15: ch32KcUp15[i],
    ch32KcBrkUp: ch32KcBrkUp[i], ch32KcBrkUp15: ch32KcBrkUp15[i], ch32KcMidSell: ch32KcMidSell[i],
    regBuy: regBuy[i], regBuyNoDown: regBuyNoDown[i], regSell: regSell[i], regSellNoDown: regSellNoDown[i],
    atRsiUp: atRsiUp[i], atRsiState: atRsiState[i],
    regState20: rs20.state[i], regState50: rs50.state[i], regPos20: rs20.pos[i], regPos50: rs50.pos[i],
    regStateWk: regStateWk[i], regPosWk: regPosWk[i], regStateSwing: regStateSwing[i],
    dyn20Buy: dyn20.buy[i], dyn50Buy: dyn50.buy[i], dynWkBuy: dynWk.buy[i], dynSwingBuy: dynSwing.buy[i], dynAtBuy: dynAt.buy[i],
    dyn20Sell: dyn20.sell[i], dyn50Sell: dyn50.sell[i], dynWkSell: dynWk.sell[i], dynSwingSell: dynSwing.sell[i], dynAtSell: dynAt.sell[i],
    crDeep30Buy: crDeep30Buy[i], crConf10Buy: crConf10Buy[i], crConf10Sell: crConf10Sell[i],
    mfi14: mfi14[i], cmf20: cmf20[i],
    mfCross20: mfCross20[i], mfCross25: mfCross25[i], mfCross30: mfCross30[i], mfiSell80: mfiSell80[i],
    cmfCross0: cmfCross0[i], cmfCrossPos005: cmfCrossPos005[i], cmfCrossNeg005: cmfCrossNeg005[i], cmfSell0: cmfSell0[i],
    obvCross: obvCross[i], obvCross10: obvCross10[i], obvCross50: obvCross50[i],
    adCross: adCross[i], adCross50: adCross50[i],
    vwapCross: vwapCross[i], vwapCross10: vwapCross10[i], vwapCross50: vwapCross50[i],
    cmfPos: cmfPos[i], mfiGt50: mfiGt50[i], obvAbove: obvAbove[i], vwapPos: vwapPos[i],
    mfDivSell: mfDivSell[i], mfDivSell10: mfDivSell10[i], mfDivSell30: mfDivSell30[i],
    mfiVol14: mfiVol14[i],
    mfVolCross20: mfVolCross20[i], mfVolCross25: mfVolCross25[i], mfVolCross30: mfVolCross30[i], mfiVolSell80: mfiVolSell80[i],
    cmfAmt20: cmfAmt20[i], cmfAmtCross0: cmfAmtCross0[i], cmfAmtSell0: cmfAmtSell0[i],
  }));
}
