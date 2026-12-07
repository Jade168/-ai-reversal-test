// e4Deploy.ts — S-R7（E4 獨立細倉＋衰減止賺 tpDecay）部署入口，2026-12-08 推送。
// 數學同 v14／v15／v16／v17／v18 跑手一字不差；跑手版喺
// ~/workspace/t-sleeve-0005-check/work-v18/run-v18.ts（runOne 'S-R7'＋Pass 1）。
// App.tsx 只係將一行 runSleeveBacktest(...) 換成 runSleeveWithE4(...)；
// 還原：換返原版一行（唔傳 e4solo 即原版，引擎 default-off）。
// 滾動版：App.tsx 已經將算好嘅 sleeve 傳入 runRollingBacktest(..., sleeve)，
// 所以滾動腿自動食 S-R7 袖；rollingBacktest.ts 嘅 PROD_OPTS 唔使加 e4solo
//（block 係逐隻股計，唔可以直接寫死喺 PROD_OPTS 入面）。

import { runSleeveBacktest, SleeveBacktestResult } from './sleeveBacktest';
import { computeTwoLayerV2 } from './twoLayerV2';
import {
  computeX2Block,
  baseHeldFromLogs,
  coldBlockFromHeld,
  combineBlocks,
  s1ScopeFromContributions,
} from './e4Gate';
import type { RawKline } from '../types/quant';

/** 現行 23 個 PROD_OPTS（App.tsx:347 原版一行，照搬；唔好改）。 */
export const E4_CURRENT_OPTS = {
  sameDayCloseBuy: true,
  bullDipGate: 'vol085',
  confMode: 'atRsiBuy-A+bkNoVCP',
  bkExit: 'max90',
  gsptD70: true,
  qdbTp15: true,
  wtCoreHalf: true,
  idnrCoreHalf: true,
  uoCoreHalf: true,
  ergCoreHalf: true,
  skewCoreHalf: true,
  nkurtT: true,
  chanCoreHalf: true,
  bopCoreHalf: true,
  ndurCoreHalf: true,
  ppoCoreHalf: true,
  gbCoreProtect: true,
  guppyCoreHalf: true,
  updayCoreHalf: true,
  kratioCoreHalf: true,
  kernelCoreHalf: true,
  condNew4Frac: true,
  tGivebackExit: true,
} as const;

/**
 * S1 靜態部署範圍（v15 規則量出嚟，唔係逐隻揀）：
 * 2026-12-07 落地數據（0088 烘焙＋7 隻 FIX 橫行股）全歷史 cold5-only 貢獻 < 0 嗰啲股。
 * 數據更新嗰陣用下面 measureS1Scope() 重量；量出嚟唔同先換呢個常數。
 * 注意：呢個常數係部署日量度結果；規則本身（contrib < 0）喺 s1ScopeFromContributions。
 */
export const E4_S1_SCOPE: string[] = ['0016', '0023', '1833', '2319', 'SQQQ'];

/** S-R7 固定參數：衰減止賺 tpDecay、frac 0.75。 */
export const E4_SR7_EXIT = 'tpDecay' as const;
export const E4_SR7_FRAC = 0.75;

function sma(closes: number[], p: number, i: number): number | null {
  if (i < p - 1) return null;
  let s = 0;
  for (let j = i - p + 1; j <= i; j++) s += closes[j];
  return s / p;
}

/** S-R7 額外特徵（照抄 run-v17／run-v18 extraFeatures＋R7）。 */
export function e4R7Features(bars: RawKline[]): { ret20: (number | null)[]; belowRun: number[] } {
  const closes = bars.map((b) => b.c);
  const n = bars.length;
  const ret20: (number | null)[] = new Array(n).fill(null);
  const belowRun: number[] = new Array(n).fill(0);
  for (let i = 0; i < n; i++) {
    if (i >= 20) ret20[i] = closes[i] / closes[i - 20] - 1;
    let br = 0;
    for (let j = i; j >= 0; j--) {
      const m200 = sma(closes, 200, j);
      if (m200 == null || closes[j] >= m200) break;
      br++;
    }
    belowRun[i] = br;
  }
  return { ret20, belowRun };
}

/** R7 單棒觸發：20 日回報 > -6% 而且連續低過 MA200 唔夠 10 棒。 */
export function e4R7FireAt(i: number, x: { ret20: (number | null)[]; belowRun: number[] }): boolean {
  return x.ret20[i] != null && x.ret20[i]! > -0.06 && x.belowRun[i] < 10;
}

/**
 * 量 S1 範圍（v15 Pass 1）：每隻股跑 BASE 一次＋cold5-only（tp05／frac 0.75）一次，
 * E4 系統貢獻 = cold5-only T 袖終值 − BASE T 袖終值；貢獻 < 0 入範圍。
 * 部署日前做，唔喺每次開股嗰陣做（要跑齊 23 隻 × 兩次）。
 * HOLO 跳過（數據未經拆股調整）。
 */
export function measureS1Scope(
  allBars: Record<string, RawKline[]>,
  fund = 1_000_000,
): { scope: string[]; contrib: Record<string, number> } {
  const contrib: Record<string, number> = {};
  for (const code of Object.keys(allBars).sort()) {
    if (code === 'HOLO') continue;
    const bars = allBars[code];
    const rBase = runSleeveBacktest(bars, fund, { ...(E4_CURRENT_OPTS as any) });
    const held = baseHeldFromLogs(rBase.logs as any[], bars as any);
    const cold5 = coldBlockFromHeld(held, 5);
    const rCold = runSleeveBacktest(bars, fund, {
      ...(E4_CURRENT_OPTS as any),
      e4solo: { exit: 'tp05' as const, frac: 0.75, block: cold5 },
    });
    contrib[code] = Math.round(rCold.stats.tFinalEquity) - Math.round(rBase.stats.tFinalEquity);
  }
  return { scope: s1ScopeFromContributions(contrib, 0), contrib };
}

/**
 * 跑 S-R7：一隻股，收市口徑（網站口徑）。
 * 1) BASE 一次（攞 logs 計 cold5；同時核實核心袖）；
 * 2) 計 block = 範圍內（cold5＋X2）／範圍外（cold5），再 OR 範圍內 R7；
 * 3) 正式跑 e4solo {exit:'tpDecay', frac:0.75, block}。
 * 回傳正式跑結果；base 掛喺 .__base 俾核實用（核心袖一字不差檢查）。
 */
export function runSleeveWithE4(
  bars: RawKline[],
  fund: number,
  code: string,
  scope: string[] = E4_S1_SCOPE,
  baseOpts: Record<string, unknown> = E4_CURRENT_OPTS as unknown as Record<string, unknown>,
): SleeveBacktestResult {
  const opts = { ...baseOpts };
  const base = runSleeveBacktest(bars, fund, opts);
  const held = baseHeldFromLogs(base.logs as any[], bars as any);
  const cold5 = coldBlockFromHeld(held, 5);
  const closes = bars.map((b) => b.c);
  const tl = computeTwoLayerV2(bars as any, closes);
  const x2b = computeX2Block(bars as any, tl.e4Buy);
  const x = e4R7Features(bars);
  const inScope = scope.includes(code);
  const block = combineBlocks(
    inScope ? combineBlocks(cold5, x2b) : cold5,
    bars.map((_, i) => Boolean(tl.e4Buy[i]) && e4R7FireAt(i, x) && inScope),
  );
  const out = runSleeveBacktest(bars, fund, {
    ...opts,
    e4solo: { exit: E4_SR7_EXIT, frac: E4_SR7_FRAC, block },
  });
  (out as any).__base = base;
  (out as any).__e4scope = inScope;
  return out;
}
