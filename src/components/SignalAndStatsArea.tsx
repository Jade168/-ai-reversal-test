import React, { useState } from 'react';
import { ModelBar, RawKline, SymbolInfo, BacktestStats, ResonanceAnalysis, TradeLog } from '../types/quant';
import { resolveDisplayQuote } from '../services/marketData';
import { MultiTimeframeTFDR, TFDRPoint } from '../services/tfdrIndicator';
import { LocalExpertSummary } from '../services/localQuantAnalyst';
import { SleeveBacktestResult } from '../services/sleeveBacktest';
import { RollingBacktestResult } from '../services/rollingBacktest';

interface SignalAndStatsAreaProps {
  lastBar: ModelBar | null;
  /** 【即日價・顯示專用】合資格即日棒（App 已閘好：日線＋非回放＋新過烘焙棒先有）；淨係用嚟顯示當前日期／價錢 */
  displayLiveBar?: RawKline | null;
  symbolInfo: SymbolInfo | null;
  stats: BacktestStats | null;
  resonance: ResonanceAnalysis | null;
  sentiment: string;
  userBuyPrice: string;
  tfdr?: MultiTimeframeTFDR | null;
  latestTfdrPoint?: TFDRPoint | null;
  expertSummary?: LocalExpertSummary | null;
  tradeLogs?: TradeLog[];
  sleeveResult?: SleeveBacktestResult | null;
  rollingResult?: RollingBacktestResult | null;
}

export const SignalAndStatsArea: React.FC<SignalAndStatsAreaProps> = ({
  lastBar,
  displayLiveBar = null,
  symbolInfo,
  stats,
  resonance,
  sentiment,
  userBuyPrice,
  tfdr,
  latestTfdrPoint,
  expertSummary,
  tradeLogs = [],
  sleeveResult = null,
  rollingResult = null
}) => {
  const [resonanceExpanded, setResonanceExpanded] = useState(false);
  const [backtestMode, setBacktestMode] = useState<'sleeve' | 'current' | 'rolling'>('sleeve');
  if (!lastBar || !symbolInfo || !stats) return null;

  // 【即日價・顯示專用】當前日期／價錢顯示值：有即日棒就用即日日期＋收市價＋「即日」標記，
  // 否則原樣用烘焙最後一棒。以下只係顯示——買賣訊號／核心線／支撐阻力／TFDR 參考價／
  // 回測數字全部繼續用 lastBar（烘焙版），一字不變。
  const quote = resolveDisplayQuote(lastBar, displayLiveBar);

  const showSleeve = backtestMode === 'sleeve' && !!sleeveResult;
  const showRolling = backtestMode === 'rolling' && !!rollingResult;
  const rollingStats = showRolling ? rollingResult!.stats : null;
  const sleeveStats = showSleeve ? sleeveResult!.stats : null;
  const fmtShares = (v: number) => Math.round(v).toLocaleString();
  const fmtRollingShares = (v: number) => Math.abs(v) > 0 && Math.abs(v) < 1 ? v.toFixed(2) : fmtShares(v);
  // 統一交易員信號永遠讀 90/10 實際執行狀態，唔受回測顯示模式切換影響。
  const sleeveReadout = sleeveResult?.readout ?? null;

  const isStrongBuy = lastBar.buySignal || lastBar.reversalSignal === 'STRONG_BUY';
  const isCriticalSell = lastBar.sellSignal || lastBar.reversalSignal === 'CRITICAL_SELL';

  const quantStatus = isStrongBuy
    ? '🟢 圖表模型參考：偏多（唔入交易）'
    : isCriticalSell
    ? '🔴 圖表模型參考：偏空（唔入交易）'
    : '🟡 圖表模型參考：中性（唔入交易）';

  const riskBadgeClass = 'bg-slate-700 text-slate-200';

  const numericBuyPrice = userBuyPrice ? parseFloat(userBuyPrice) : null;
  const isTotalReturnProfit = parseFloat(stats.totalReturn) >= 0;

  return (
    <div className="mb-1 space-y-1">
      {/* Date & Live Price Header */}
      <div className="flex items-center justify-between text-xs">
        <span className="px-1.5 py-0.5 rounded-xs bg-[#1f2937] text-gray-400 text-[10px]">
          日期：{quote.date}
          {quote.isLive && <span className="text-amber-300 font-bold ml-1">即日</span>}
        </span>
        <span className="px-2 py-0.5 rounded-xs bg-emerald-500/20 text-emerald-400 font-bold text-sm">
          最新價：${quote.close.toFixed(2)}
          {quote.isLive && <span className="text-amber-300 text-[10px] ml-1">即日</span>}
        </span>
      </div>

      {/* ⚡ 雙核終極量化決策中樞（合併 TFDR 奇點矩陣 + 量化訊號框 + 回測統計） */}
      <div className="bg-slate-900/90 border border-indigo-500/40 rounded-lg p-3 mb-2 shadow-lg">
        {/* 頂部標題與日週月奇點分數並排 */}
        <div className="flex flex-wrap items-center justify-between gap-2 pb-2 mb-2 border-b border-slate-800">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-sm font-bold text-amber-400">⚡ 雙核量化決策中樞</span>
            <span className={`px-2 py-0.5 text-xs font-bold rounded ${riskBadgeClass}`}>
              {quantStatus}
            </span>
          </div>

          {/* 交易員 TFDR 統一用引擎定義；展示分段數只作唔入交易參考 */}
          {(expertSummary?.puzzle || tfdr) && (
            <div className="flex items-center gap-1.5 text-xs flex-wrap">
              {expertSummary?.puzzle && (
                <>
                  <span className="px-1.5 py-0.5 rounded bg-indigo-900/70 text-indigo-100">
                    引擎日TFDR: <b className="text-white font-mono">{expertSummary.puzzle.timeframes.D.tfdr}</b>
                  </span>
                  <span className="px-1.5 py-0.5 rounded bg-indigo-900/70 text-indigo-100">
                    引擎週TFDR: <b className="text-white font-mono">{expertSummary.puzzle.timeframes.W.tfdr}</b>
                  </span>
                  <span className="px-1.5 py-0.5 rounded bg-indigo-900/70 text-indigo-100">
                    引擎月TFDR: <b className="text-white font-mono">{expertSummary.puzzle.timeframes.M.tfdr}</b>
                  </span>
                </>
              )}
              {tfdr && (
                <span className="px-1.5 py-0.5 rounded bg-slate-800 text-slate-400">
                  展示分段TFDR（唔入交易）: <b className="font-mono">{tfdr.dailyScore}/{tfdr.weeklyScore}/{tfdr.monthlyScore}</b>
                </span>
              )}
            </div>
          )}
        </div>

        {/* 統一交易員信號：唯一權威執行口徑，直接讀 90/10 sleeve readout */}
        {sleeveReadout && (
          <div className="text-xs text-slate-100 bg-emerald-950/50 border border-emerald-600/50 p-2 rounded mb-2 leading-relaxed">
            <div className="flex flex-wrap items-center gap-1.5 mb-1">
              <span className="text-emerald-300 font-bold">【統一交易員信號・90/10執行】</span>
              <span className="text-slate-400 text-[10.5px]">{sleeveReadout.date} 收市後狀態</span>
            </div>
            <div>
              90%長期核心：方向{sleeveReadout.directionUp ? '🟢向上' : '🔴向下'}｜目標{sleeveReadout.coreEarlyHalf ? sleeveReadout.coreEarlyLabel : sleeveReadout.coreInMarket ? '在場' : '空倉'}｜實際持股 {sleeveReadout.coreHoldingShares.toLocaleString()} 股
              {sleeveReadout.coreInMarket && sleeveReadout.coreHoldingShares === 0
                ? '（待次日開盤買入）'
                : !sleeveReadout.coreInMarket && sleeveReadout.coreHoldingShares > 0
                ? '（待次日開盤沽出）'
                : ''}
              ｜沽出層{sleeveReadout.sellLayer.status === 'FLAT'
                ? '核心目標空倉'
                : sleeveReadout.sellLayer.status === 'IDLE'
                ? '未武裝'
                : sleeveReadout.sellLayer.status === 'CONFIRMED_GATED'
                ? '已確認但趨勢閘未過，唔沽'
                : '已確認＋趨勢閘通過，奇點沽出觸發即全出'}
            </div>
            <div>
              10%做T：{sleeveReadout.tMode === 'T' ? '做T模式' : '反彈模式'}｜實際持股 {sleeveReadout.tHoldingShares.toLocaleString()} 股
              {sleeveReadout.tOpenLeg
                ? `｜開倉腿：${sleeveReadout.tOpenLeg.reasonLabel}（${sleeveReadout.tOpenLeg.entryDate}入場，已持有${sleeveReadout.tOpenLeg.heldBars}棒；出場：${sleeveReadout.tOpenLeg.exitRule}）`
                : '｜未開倉'}
            </div>
            <div>
              待執行：核心{sleeveReadout.corePending ? `次日開盤${sleeveReadout.corePending.side === 'BUY' ? '買入' : sleeveReadout.corePending.side === 'SELL' ? '沽出' : '調整（目標與現倉相若）'}（${sleeveReadout.corePending.reasonLabel}）` : '無'}
              ｜做T{sleeveReadout.tPending ? `次日開盤${sleeveReadout.tPending.side === 'BUY' ? '買入' : '沽出'}（${sleeveReadout.tPending.reasonLabel}）` : '無'}
              {sleeveReadout.coreLockout.active
                ? `｜核心沽出層鎖定期：方向維持向上時，約${sleeveReadout.coreLockout.buybackDecisionInBars}棒後作定時買回決定`
                : ''}
            </div>
            <div className="mt-1 text-[10.5px] text-slate-400">
              T袖全注單腿（入場優先：引擎＞AT＞BK＞GSPT＞低吸＞峰度，先入嗰腿佔倉，其他等出場）；BK入場閘：上次盈利BK沽價×1.11以內先准再入（擋住嗰日後面腿可買）；除AT沽出線同BK REB underwater出場（REB買入、持有≥38棒、蝕≥19%、峰值升幅≤5.5%、非S4，同日收市全沽）外無價格止蝕（BK最長90棒、GSPT／峰度最長90棒＋引擎／方向沽、低吸賣1／止賺+15%／最長60棒）；T沽出係全沽，唔跟經典減倉45%。
            </div>
            <div className="mt-1 text-[10.5px] text-slate-400">
              交易員只跟上面一套執行；經典版、圖表模型、QQP、共振、Fourier、展示TFDR只作參考／舊版對照，唔再出買賣指令。
            </div>
          </div>
        )}

        {/* 經典版舊對照：只供比較，唔係交易員指令 */}
        <div className="text-xs text-slate-200 bg-slate-800/60 p-2 rounded mb-2 leading-relaxed">
          <div className="flex flex-wrap items-center gap-1.5 mb-1">
            <span className="text-indigo-400 font-bold">【經典版舊對照・唔執行】</span>
            {expertSummary && (
              <span className="font-bold text-amber-300">{expertSummary.confidenceTag}</span>
            )}
          </div>
          <div>
            {expertSummary
              ? expertSummary.coreAction
              : tfdr ? `展示TFDR參考・唔入交易：${tfdr.actionAdvice}` : '無經典版對照資料；交易員只跟上面統一信號。'}
          </div>
          {expertSummary && (
            <div className="mt-1 text-[10.5px] text-slate-400">
              {expertSummary.regimeLabel} ｜ {expertSummary.trendQuality}
            </div>
          )}
          <div className="mt-1 flex flex-wrap gap-3 text-[11px]">
            <span className="text-red-400">
              🔴 展示包絡上軌（加速度調整）: <b className="font-mono">${latestTfdrPoint ? latestTfdrPoint.band90.toFixed(2) : '--'}</b>
            </span>
            <span className="text-emerald-400">
              🟢 展示包絡下軌（加速度調整）: <b className="font-mono">${latestTfdrPoint ? latestTfdrPoint.band15.toFixed(2) : '--'}</b>
            </span>
          </div>
        </div>

        {/* 回測模式開關（雙袖版預設；現行版照舊） */}
        <div className="flex items-center gap-1.5 mb-2">
          <span className="text-[10px] text-slate-400 font-bold">回測模式：</span>
          <button
            type="button"
            onClick={() => setBacktestMode('sleeve')}
            className={`px-2 py-0.5 text-[11px] font-bold rounded ${backtestMode === 'sleeve' ? 'bg-indigo-600 text-white' : 'bg-slate-800 text-slate-300'}`}
          >
            雙袖90/10回測
          </button>
          <button
            type="button"
            onClick={() => setBacktestMode('current')}
            className={`px-2 py-0.5 text-[11px] font-bold rounded ${backtestMode === 'current' ? 'bg-indigo-600 text-white' : 'bg-slate-800 text-slate-300'}`}
          >
            經典版（非90/10）
          </button>
          <button
            type="button"
            onClick={() => setBacktestMode('rolling')}
            className={`px-2 py-0.5 text-[11px] font-bold rounded ${backtestMode === 'rolling' ? 'bg-indigo-600 text-white' : 'bg-slate-800 text-slate-300'}`}
          >
            滾動版
          </button>
          {backtestMode === 'sleeve' && !sleeveResult && (
            <span className="text-[10px] text-amber-400">雙袖版未有結果，暫顯示經典版</span>
          )}
          {backtestMode === 'rolling' && !rollingResult && (
            <span className="text-[10px] text-amber-400">滾動版未有結果，暫顯示經典版</span>
          )}
        </div>

        {/* 四合一面板＋雙袖核心狀態讀數（只做顯示，唔揸核心開關） */}
        {sleeveReadout && (
          <div className="text-xs text-slate-200 bg-slate-800/60 p-2 rounded mb-2 leading-relaxed">
            <div className="flex flex-wrap items-center gap-1.5 mb-1">
              <span className="text-indigo-400 font-bold">【四合一面板・雙袖核心狀態】</span>
              <span className="text-slate-400 text-[10.5px]">{sleeveReadout.date}</span>
            </div>
            <div className="flex flex-wrap gap-1.5 mb-1">
              {(
                [
                  ['方向・均線', sleeveReadout.pillars.ma],
                  ['方向・奇點', sleeveReadout.pillars.singularity],
                  ['參考・月季箱體50', sleeveReadout.pillars.mq50],
                  ['參考・月HA', sleeveReadout.pillars.mHa]
                ] as [string, number][]
              ).map(([name, v]) => (
                <span key={name} className="px-1.5 py-0.5 rounded bg-slate-800 text-slate-300">
                  {v === 1 ? '🟢' : v === -1 ? '🔴' : '⚪'} {name}
                </span>
              ))}
              <span className="px-1.5 py-0.5 rounded bg-indigo-900/70 text-indigo-200 font-bold">
                參考總分 {sleeveReadout.pillars.upCount}/4（唔揸開關）
              </span>
            </div>
            <div>
              核心方向：{sleeveReadout.directionUp ? '🟢 向上' : '🔴 向下'}（均線{sleeveReadout.maUp ? '🟢' : '🔴'}｜奇點{sleeveReadout.singularityUp ? '🟢' : '🔴'}）
              ｜核心目標：{sleeveReadout.coreInMarket ? '在場' : '空倉'}・實際持股 {sleeveReadout.coreHoldingShares.toLocaleString()} 股{sleeveReadout.coreInMarket && sleeveReadout.coreHoldingShares === 0 ? '（待次日開盤買入）' : !sleeveReadout.coreInMarket && sleeveReadout.coreHoldingShares > 0 ? '（待次日開盤沽出）' : ''}
              ｜10% 袖：{sleeveReadout.tMode === 'T' ? '做 T 模式' : '反彈模式'}（持股 {sleeveReadout.tHoldingShares.toLocaleString()}）
            </div>
            <div className="mt-0.5">
              沽出層：
              {sleeveReadout.sellLayer.status === 'FLAT'
                ? '核心目標空倉'
                : sleeveReadout.sellLayer.status === 'IDLE'
                ? '未武裝（未有頂確認）'
                : sleeveReadout.sellLayer.status === 'CONFIRMED_GATED'
                ? `已確認待觸發（${sleeveReadout.sellLayer.viaDiv && sleeveReadout.sellLayer.viaMacd ? '背馳＋MACD' : sleeveReadout.sellLayer.viaDiv ? '背馳路' : 'MACD 路'}）・趨勢閘 A 未過，唔沽`
                : `已確認（${sleeveReadout.sellLayer.viaDiv && sleeveReadout.sellLayer.viaMacd ? '背馳＋MACD' : sleeveReadout.sellLayer.viaDiv ? '背馳路' : 'MACD 路'}）＋閘 A 通過・奇點沽出觸發即全出`}
              ｜月均線：<b className="font-mono">${sleeveReadout.maValue != null ? sleeveReadout.maValue.toFixed(2) : '--'}</b>
              ｜現價對均線：<b className="font-mono">{sleeveReadout.closeVsMaPct != null ? `${sleeveReadout.closeVsMaPct >= 0 ? '+' : ''}${sleeveReadout.closeVsMaPct.toFixed(1)}%` : '--'}</b>
            </div>
          </div>
        )}

        {showRolling && rollingStats ? (
        <div className="grid grid-cols-3 gap-1">
          <div className="bg-black/45 p-1.5 rounded-sm text-center border border-slate-800">
            <div className="text-[9px] text-[#888] mb-0.5">總收益率（滾動版・扣供款FV）</div>
            <div className={`text-xs font-bold ${rollingStats.totalReturn >= 0 ? 'text-[#10b981]' : 'text-[#ef4444]'}`}>{rollingStats.totalReturn.toFixed(2)}%</div>
          </div>
          <div className="bg-black/45 p-1.5 rounded-sm text-center border border-slate-800">
            <div className="text-[9px] text-[#888] mb-0.5">期末淨值（扣供款FV）</div>
            <div className="text-xs font-bold text-gray-200">${Math.round(rollingStats.finalFund).toLocaleString()}</div>
          </div>
          <div className="bg-black/45 p-1.5 rounded-sm text-center border border-slate-800">
            <div className="text-[9px] text-[#888] mb-0.5">最大回撤</div>
            <div className="text-xs font-bold text-[#ef4444]">{rollingStats.maxDrawdown.toFixed(2)}%</div>
          </div>
          <div className="bg-black/45 p-1.5 rounded-sm text-center border border-slate-800">
            <div className="text-[9px] text-[#888] mb-0.5">買入成交</div>
            <div className="text-xs font-bold text-[#ffd700]">{rollingStats.buyCount}</div>
          </div>
          <div className="bg-black/45 p-1.5 rounded-sm text-center border border-slate-800">
            <div className="text-[9px] text-[#888] mb-0.5">沽出成交</div>
            <div className="text-xs font-bold text-[#ffd700]">{rollingStats.sellCount}</div>
          </div>
          <div className="bg-black/45 p-1.5 rounded-sm text-center border border-slate-800">
            <div className="text-[9px] text-[#888] mb-0.5">實際持股／市值</div>
            <div className="text-xs font-bold text-gray-200">{fmtRollingShares(rollingStats.holdingShares)} 股・${Math.round(rollingStats.holdingValue).toLocaleString()}</div>
          </div>
          <div className="bg-black/45 p-1.5 rounded-sm text-center border border-slate-800">
            <div className="text-[9px] text-[#888] mb-0.5">現金池</div>
            <div className="text-xs font-bold text-gray-200">${Math.round(rollingStats.cash).toLocaleString()}</div>
          </div>
          <div className="bg-black/45 p-1.5 rounded-sm text-center border border-slate-800">
            <div className="text-[9px] text-[#888] mb-0.5">沽出保留池</div>
            <div className="text-xs font-bold text-gray-200">${Math.round(rollingStats.reserve).toLocaleString()}</div>
          </div>
          <div className="bg-black/45 p-1.5 rounded-sm text-center border border-slate-800">
            <div className="text-[9px] text-[#888] mb-0.5">回測區間</div>
            <div className="text-[10px] font-bold text-gray-200">{rollingStats.startDate.slice(2)} ~ {rollingStats.endDate.slice(2)}</div>
          </div>
        </div>
        ) : showSleeve && sleeveStats ? (
        <div className="grid grid-cols-3 gap-1">
          <div className="bg-black/45 p-1.5 rounded-sm text-center border border-slate-800">
            <div className="text-[9px] text-[#888] mb-0.5">總收益率（雙袖）</div>
            <div className={`text-xs font-bold ${sleeveStats.totalReturn >= 0 ? 'text-[#10b981]' : 'text-[#ef4444]'}`}>
              {sleeveStats.totalReturn.toFixed(2)}%
            </div>
          </div>
          <div className="bg-black/45 p-1.5 rounded-sm text-center border border-slate-800">
            <div className="text-[9px] text-[#888] mb-0.5">期末淨值</div>
            <div className="text-xs font-bold text-gray-200">${Math.round(sleeveStats.finalFund).toLocaleString()}</div>
          </div>
          <div className="bg-black/45 p-1.5 rounded-sm text-center border border-slate-800">
            <div className="text-[9px] text-[#888] mb-0.5">最大回撤</div>
            <div className="text-xs font-bold text-[#ef4444]">{sleeveStats.maxDrawdown.toFixed(2)}%</div>
          </div>
          <div className="bg-black/45 p-1.5 rounded-sm text-center border border-slate-800">
            <div className="text-[9px] text-[#888] mb-0.5">核心成交</div>
            <div className="text-xs font-bold text-[#ffd700]">{sleeveStats.coreTradeCount}</div>
          </div>
          <div className="bg-black/45 p-1.5 rounded-sm text-center border border-slate-800">
            <div className="text-[9px] text-[#888] mb-0.5">做 T 成交</div>
            <div className="text-xs font-bold text-[#ffd700]">{sleeveStats.tTradeCount}</div>
          </div>
          <div className="bg-black/45 p-1.5 rounded-sm text-center border border-slate-800">
            <div className="text-[9px] text-[#888] mb-0.5">強制沽出</div>
            <div className="text-xs font-bold text-orange-400">{sleeveStats.overrideSellCount}</div>
          </div>
          <div className="bg-black/45 p-1.5 rounded-sm text-center border border-slate-800">
            <div className="text-[9px] text-[#888] mb-0.5">定時買回</div>
            <div className="text-xs font-bold text-emerald-400">{sleeveStats.buybackCount}</div>
          </div>
          <div className="bg-black/45 p-1.5 rounded-sm text-center border border-slate-800">
            <div className="text-[9px] text-[#888] mb-0.5">核心在場</div>
            <div className="text-xs font-bold text-gray-200">{sleeveStats.coreHeldRatio.toFixed(1)}%</div>
          </div>
          <div className="bg-black/45 p-1.5 rounded-sm text-center border border-slate-800">
            <div className="text-[9px] text-[#888] mb-0.5">核心袖期末（現佔{(sleeveStats.coreFinalEquity / sleeveStats.finalFund * 100).toFixed(1)}%）</div>
            <div className="text-xs font-bold text-gray-200">${Math.round(sleeveStats.coreFinalEquity).toLocaleString()}</div>
          </div>
          <div className="bg-black/45 p-1.5 rounded-sm text-center border border-slate-800">
            <div className="text-[9px] text-[#888] mb-0.5">T 袖期末（現佔{(sleeveStats.tFinalEquity / sleeveStats.finalFund * 100).toFixed(1)}%）</div>
            <div className="text-xs font-bold text-gray-200">${Math.round(sleeveStats.tFinalEquity).toLocaleString()}</div>
          </div>
          <div className="bg-black/45 p-1.5 rounded-sm text-center border border-slate-800">
            <div className="text-[9px] text-[#888] mb-0.5">交易日數</div>
            <div className="text-xs font-bold text-gray-200">{sleeveStats.tradingDays}</div>
          </div>
          <div className="bg-black/45 p-1.5 rounded-sm text-center border border-slate-800">
            <div className="text-[9px] text-[#888] mb-0.5">回測區間</div>
            <div className="text-[10px] font-bold text-gray-200">{sleeveStats.startDate.slice(2)} ~ {sleeveStats.endDate.slice(2)}</div>
          </div>
        </div>
        ) : (
        <>
        {/* 總收益率、勝率、盈虧比等核心回測網格 */}
        <div className="grid grid-cols-3 gap-1">
          <div className="bg-black/45 p-1.5 rounded-sm text-center border border-slate-800">
            <div className="text-[9px] text-[#888] mb-0.5">總收益率</div>
            <div className={`text-xs font-bold ${isTotalReturnProfit ? 'text-[#10b981]' : 'text-[#ef4444]'}`}>
              {stats.totalReturn}%
            </div>
          </div>

          <div className="bg-black/45 p-1.5 rounded-sm text-center border border-slate-800">
            <div className="text-[9px] text-[#888] mb-0.5">已平倉片段勝率</div>
            <div className="text-xs font-bold text-[#10b981]">{stats.winRate}%</div>
          </div>

          <div className="bg-black/45 p-1.5 rounded-sm text-center border border-slate-800">
            <div className="text-[9px] text-[#888] mb-0.5">盈虧比</div>
            <div className="text-xs font-bold text-gray-200">{stats.profitLossRatio}</div>
          </div>

          <div className="bg-black/45 p-1.5 rounded-sm text-center border border-slate-800">
            <div className="text-[9px] text-[#888] mb-0.5">最大回撤</div>
            <div className="text-xs font-bold text-[#ef4444]">{stats.maxDrawdown}%</div>
          </div>

          <div className="bg-black/45 p-1.5 rounded-sm text-center border border-slate-800">
            <div className="text-[9px] text-[#888] mb-0.5">交易次數</div>
            <div className="text-xs font-bold text-[#ffd700]">{stats.tradeCount}</div>
          </div>

          <div className="bg-black/45 p-1.5 rounded-sm text-center border border-slate-800">
            <div className="text-[9px] text-[#888] mb-0.5">年化收益</div>
            <div className="text-xs font-bold text-gray-200">{stats.annualReturn}%</div>
          </div>
        </div>
        </>
        )}

        {showRolling ? (
        <div className="text-[10px] text-center text-gray-500 mt-1.5">
          滾動版第27輪預覽（獨立模式，唔改預設90/10執行）｜90%供款滾動＋10%現有短期T｜每月外部供款1.5%（100萬計15,000）一路供下去，今次買35%、高區間延遲，每筆供款各自鎖五年逐筆解鎖，沽出只沽已解鎖股｜期末扣供款3%機會成本FV，唔用續供扮收益｜收益未過兩組同正門檻（橫行／長跌22隻細價去頭三約-80萬、大價約-145萬），Peter要求先推嚟睇，之後再提煉｜訊號次日開市・單邊0.25%・碎股・派息隱含喺調整價（冇逐次現金派息，高息港股誤差可以好大）｜交易欄股數係滾動＋做T成交後總持股，今次成交股數另列</div>
        ) : showSleeve ? (
        <div className="text-[10px] text-center text-gray-500 mt-1.5">
          雙袖90/10版｜90%核心跟 V2 大方向（奇點狀態 OR 月線 10 個月均線＋兩日確認）定目標 frac（唔再係全入/全出：方向向下時提煉零件可提前入場 50–83.75%，滿倉曾升≥50%後回吐一半封頂 25–50%）・沽出層：頂確認（背馳路／月線 MACD 路）＋奇點沽出觸發＋趨勢閘 A → 次日全出・定時 15 個交易日買回（期間方向轉下就唔入）・10% T 袖全注單腿（入場優先：引擎＞AT＞BK＞GSPT＞低吸＞峰度；同日收市價成交假設，訊號用全日數據，唔保證實盤可複製；vol085 回踩閘；BK入場閘：上次盈利BK沽價×1.11以內先准再入）・除AT沽出線同BK REB underwater出場（REB買入、持有≥38棒、蝕≥19%、峰值升幅≤5.5%、非S4，同日收市全沽）外無價格止蝕（AT最長60棒、BK／GSPT／峰度最長90棒、低吸賣1／止賺+15%／最長60棒，CONF腿另有回吐出場全沽）・T沽出全沽唔跟經典45%・單邊 0.25%・兩袖各自複利、唔互相撥款・四合一面板參考總分唔揸開關（方向由均線／奇點兩柱定）
        </div>
        ) : (
        <div className="text-[10px] text-center text-gray-500 mt-1.5">
          T-1無未來函數決策｜T日開盤驗假破成交（單邊0.25%成本・四態大勢倉位上限 S1/S2 80%・S3 30%・月線過熱（mTFDR≥85／曾觸90未真正見底反轉）買入上限20%・月線破底100%禁買・週線大陰（實體&gt;1.2倍ATR或≥3.5%＋高位背景）跌穿前兩枝100%禁買＋按大勢分級減倉（S1零減／S2減40%／S3唔減／S4全清）・解鎖後第一筆買入限倉40%（右側確認，唔係底部全倉）・強勢大升浪（季／月TFDR≥60或季月週HA齊升）分級做T（35–48買50%／≤35買100%）・逼空追擊（48–62＋三級HA齊升＋日HA轉陽破前高）買40%・買入要 ma3 拐頭向上（ma3&gt;prevMa3）＋奇點武裝後 1–7 日內＋日TFDR&lt;62／週TFDR&lt;68（禁追高；S3 收緊到日TFDR&lt;45）・ma3 刺穿 band90 拐頭＋浮盈≥5% 高拋45%・全新買入唔同波段重複加倉・弱勢期只做≤35深回調・護盾過熱期關閉・總回撤&gt;25%暫停開倉・&lt;15%解鎖・單筆 ≥ 5% 本金）
        </div>
        )}

        {!showSleeve && !showRolling && (<>
        {/* 整合於決策中樞底部的雙核回測交易紀錄 */}
        <div className="mt-3 pt-2.5 border-t border-slate-800">
          <div className="flex items-center justify-between mb-1.5">
            <span className="text-xs font-bold text-amber-400">
              📜 經典版舊對照帳本（唔執行・上下滑動檢視）
            </span>
            <span className="text-[11px] text-slate-400">共 {tradeLogs.length} 筆經典對照成交</span>
          </div>
          <div className="max-h-[520px] min-h-[450px] overflow-y-auto pr-1 space-y-1.5 overscroll-contain">
            {tradeLogs.length > 0 ? (
              tradeLogs.map((log, idx) => {
                const actionColor =
                  log.action.includes('買入') ||
                  log.action.includes('補回') ||
                  log.action.includes('低吸')
                    ? 'text-emerald-400'
                    : log.action.includes('沽空')
                    ? 'text-purple-400'
                    : log.action.includes('平空')
                    ? 'text-cyan-400'
                    : log.action.includes('鎖利')
                    ? 'text-amber-400'
                    : log.action.includes('減倉')
                    ? 'text-orange-400'
                    : 'text-red-400';

                const isCompliant = log.complianceTag?.includes('精準執行');

                return (
                  <div
                    key={idx}
                    className="text-xs p-2 rounded bg-slate-800/80 border border-slate-700/60 flex flex-col gap-1"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center flex-wrap gap-1.5 min-w-0">
                        <span className="text-slate-400 font-mono text-[10.5px]">
                          [預警 {log.signalDate || log.date} ➔ 成交 {log.execDate || log.date}]
                        </span>
                        <span className={`font-bold ${actionColor}`}>
                          {log.action} 總持股 {fmtShares(log.totalHolding)}股
                        </span>
                        {log.complianceTag && (
                          <span
                            className={`px-1.5 py-0.2 text-[10px] rounded border font-semibold ${
                              isCompliant
                                ? 'bg-emerald-950/80 text-emerald-300 border-emerald-600/40'
                                : 'bg-amber-950/80 text-amber-300 border-amber-600/40'
                            }`}
                          >
                            {log.complianceTag}
                          </span>
                        )}
                      </div>
                      <div className="font-mono text-[11px] shrink-0">
                        <span className="text-slate-200">@ ${log.price}</span>
                        {log.profitPct !== null && (
                          <span
                            className={`ml-1.5 font-bold ${
                              log.profitPct >= 0 ? 'text-emerald-400' : 'text-red-400'
                            }`}
                          >
                            {log.profitPct >= 0 ? `+${log.profitPct}%` : `${log.profitPct}%`}
                          </span>
                        )}
                      </div>
                    </div>
                    {log.puzzleHint && (
                      <div className="text-[10px] text-indigo-300/90 font-mono truncate">
                        拼圖區間：{log.puzzleHint}
                      </div>
                    )}
                    <div className="flex items-center justify-between gap-2 text-[10px] text-slate-400">
                      <span className="truncate">觸發依據：{log.source}</span>
                      {log.holdingType === 'SHORT' ? (
                        <span className="shrink-0 text-purple-400 font-medium">
                          今次成交：{fmtShares(log.shares)} 股｜操作後空單總持股：{fmtShares(log.totalHolding)} 股
                        </span>
                      ) : log.holdingType === 'LONG' ? (
                        <span className="shrink-0 text-emerald-400 font-medium">
                          今次成交：{fmtShares(log.shares)} 股｜操作後多單總持股：{fmtShares(log.totalHolding)} 股
                        </span>
                      ) : (
                        <span className="shrink-0 text-slate-400">
                          今次成交：{fmtShares(log.shares)} 股｜操作後總持股：0 股 (空倉)
                        </span>
                      )}
                    </div>
                  </div>
                );
              })
            ) : (
              <div className="text-slate-500 text-center py-4 text-xs">
                點擊「啟動分析」生成數律＋TFDR 雙向多空破梯回測紀錄...
              </div>
            )}
          </div>
        </div>
        </>)}

        {/* 雙袖版回測帳本（模式開關切換顯示，現行版帳本原封不動） */}
        {showSleeve && sleeveResult && (
        <div className="mt-3 pt-2.5 border-t border-slate-800">
          <div className="flex items-center justify-between mb-1.5">
            <span className="text-xs font-bold text-amber-400">
              📜 90/10統一執行帳本（逐筆標明決策／成交時點・上下滑動檢視）
            </span>
            <span className="text-[11px] text-slate-400">共 {sleeveResult.logs.length} 筆90/10成交</span>
          </div>
          <div className="max-h-[520px] min-h-[450px] overflow-y-auto pr-1 space-y-1.5 overscroll-contain">
            {sleeveResult.logs.length > 0 ? (
              [...sleeveResult.logs].reverse().map((log, idx) => {
                const actionColor =
                  log.reason === 'OVERRIDE_SELL'
                    ? 'text-orange-400'
                    : log.side === 'BUY'
                    ? 'text-emerald-400'
                    : 'text-red-400';
                return (
                  <div
                    key={idx}
                    className="text-xs p-2 rounded bg-slate-800/80 border border-slate-700/60 flex flex-col gap-1"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center flex-wrap gap-1.5 min-w-0">
                        <span className="text-slate-400 font-mono text-[10.5px]">
                          [決策 {log.signalDate} ➔ 成交 {log.date} {log.execKind === 'same-close' ? '同日收市' : '次日開盤'}]
                        </span>
                        <span className={`font-bold ${actionColor}`}>
                          {log.sleeveLabel} {log.actionLabel} 總持股 {fmtShares(log.totalHoldingAfter)}股
                        </span>
                      </div>
                      <div className="font-mono text-[11px] shrink-0">
                        <span className="text-slate-200">@ ${log.price.toFixed(2)}</span>
                      </div>
                    </div>
                    <div className="flex items-center justify-between gap-2 text-[10px] text-slate-400">
                      <span className="truncate">觸發依據：{log.reasonLabel}</span>
                      <span className="shrink-0 text-slate-400">
                        今次成交：{fmtShares(log.shares)} 股｜{log.sleeveLabel}持股：{fmtShares(log.holdingAfter)} 股
                      </span>
                    </div>
                  </div>
                );
              })
            ) : (
              <div className="text-slate-500 text-center py-4 text-xs">
                雙袖版未有成交紀錄...
              </div>
            )}
          </div>
        </div>
        )}
        {showRolling && rollingResult && (
        <div className="mt-3 pt-2.5 border-t border-slate-800">
          <div className="flex items-center justify-between mb-1.5">
            <span className="text-xs font-bold text-amber-400">📜 滾動版帳本（獨立模式・上下滑動檢視）</span>
            <span className="text-[11px] text-slate-400">共 {rollingResult.logs.length} 筆滾動版成交</span>
          </div>
          <div className="max-h-[520px] min-h-[450px] overflow-y-auto pr-1 space-y-1.5 overscroll-contain">
            {rollingResult.logs.length > 0 ? (
              [...rollingResult.logs].reverse().map((log, idx) => (
                <div key={idx} className="text-xs p-2 rounded bg-slate-800/80 border border-slate-700/60 flex flex-col gap-1">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center flex-wrap gap-1.5 min-w-0">
                      <span className="text-slate-400 font-mono text-[10.5px]">[決策 {log.signalDate} ➔ 成交 {log.date}]</span>
                      <span className={`font-bold ${log.side === 'BUY' ? 'text-emerald-400' : 'text-red-400'}`}>{log.actionLabel} 總持股 {fmtRollingShares(log.holdingAfter)}股</span>
                    </div>
                    <div className="font-mono text-[11px] shrink-0"><span className="text-slate-200">@ ${log.price.toFixed(2)}</span></div>
                  </div>
                  <div className="flex items-center justify-between gap-2 text-[10px] text-slate-400">
                    <span className="truncate">觸發依據：{log.reasonLabel}</span>
                    <span className="shrink-0">今次成交：{fmtRollingShares(log.shares)} 股｜操作後總持股：{fmtRollingShares(log.holdingAfter)} 股</span>
                  </div>
                </div>
              ))
            ) : (
              <div className="text-slate-500 text-center py-4 text-xs">滾動版未有成交紀錄...</div>
            )}
          </div>
        </div>
        )}
      </div>

      {/* Key Levels Tags */}
      <div className="flex flex-wrap gap-1 text-[10px] my-1">
        <span className="px-1.5 py-0.5 rounded-xs bg-[#1f2937] text-gray-300">
          圖表核心線（顯示）：${lastBar.coreGravityLine.toFixed(2)}
        </span>
        <span className="px-1.5 py-0.5 rounded-xs bg-emerald-500/20 text-emerald-400 font-bold">
          圖表強支撐（顯示）：${lastBar.supportLine1.toFixed(2)}
        </span>
        <span className="px-1.5 py-0.5 rounded-xs bg-[#1f2937] text-gray-300">
          圖表弱支撐（顯示）：${lastBar.supportLine2.toFixed(2)}
        </span>
        <span className="px-1.5 py-0.5 rounded-xs bg-purple-500/20 text-purple-300 font-bold">
          圖表阻力（顯示）：${lastBar.resistanceLine.toFixed(2)}
        </span>
      </div>

      {/* 🔮 369 + 142857 複合共振分析顯示區（預設收合為單行摘要條，撳一下展開全文） */}
      {resonance && (
        <div
          className={`mt-1.5 rounded-md border border-[#8b5cf6] bg-linear-to-br from-[#1a0b2e] to-[#0d1b2a] text-xs overflow-hidden ${
            resonanceExpanded ? '' : 'max-h-[72px]'
          }`}
        >
          <button
            type="button"
            onClick={() => setResonanceExpanded(v => !v)}
            className="w-full flex items-center justify-between gap-2 px-2 py-1.5 text-left"
            title={resonanceExpanded ? '收合複合共振分析' : '展開複合共振分析'}
          >
            <span className="text-[#8b5cf6] font-bold truncate">
              🔮 369 + 142857 複合共振分析（純顯示・唔入交易）｜{resonance.signal}｜現價 ${quote.close.toFixed(2)}
              {quote.isLive && '（即日）'}｜支撐 $
              {resonance.suggestions.strongBuy}｜阻力 ${resonance.suggestions.sellZone}
            </span>
            <span className="text-[10px] text-gray-400 font-normal shrink-0">
              {resonanceExpanded ? '▲ 收合' : '▼ 展開'}
            </span>
          </button>

          {resonanceExpanded && (
            <div className="p-2 pt-0">
          <div className="grid grid-cols-3 gap-1 mb-1.5">
            <div className="bg-[#111] p-1 rounded-sm text-center border border-[#222]">
              <div className="text-[#666] text-[9px]">現價{quote.isLive ? '（即日）' : ''}</div>
              <div className="text-white font-bold">${quote.close.toFixed(2)}</div>
              <div className="text-[#8b5cf6] text-[9px]">歸元 {resonance.guiYuan.current}</div>
            </div>
            <div className="bg-[#111] p-1 rounded-sm text-center border border-[#222]">
              <div className="text-[#666] text-[9px]">142857支撐</div>
              <div className="text-[#10b981] font-bold">${resonance.suggestions.strongBuy}</div>
              <div className="text-[#666] text-[9px]">0.71倍</div>
            </div>
            <div className="bg-[#111] p-1 rounded-sm text-center border border-[#222]">
              <div className="text-[#666] text-[9px]">142857阻力</div>
              <div className="text-[#ef4444] font-bold">${resonance.suggestions.sellZone}</div>
              <div className="text-[#666] text-[9px]">1.14倍</div>
            </div>
          </div>

          <div className="bg-[#222] p-1.5 rounded-sm mb-1.5 text-center">
            <div
              className="font-bold text-xs"
              style={{
                color: resonance.signal.includes('偏多')
                  ? '#10b981'
                  : resonance.signal.includes('偏空')
                  ? '#ef4444'
                  : '#ffd700'
              }}
            >
              {resonance.signal}
            </div>
            <div className="text-[#999] text-[10px]">{resonance.action}</div>
          </div>

          <div className="grid grid-cols-2 gap-1 mb-1.5">
            <div className="bg-[#1a2e1a] p-1.5 rounded-sm border-l-2 border-[#10b981]">
              <div className="text-[#10b981] text-[9px]">共振支撐參考區（唔入交易）</div>
              <div className="text-white font-bold text-[10px]">
                ${resonance.suggestions.strongBuy} - ${resonance.suggestions.buyZone}
              </div>
            </div>
            <div className="bg-[#2e1a1a] p-1.5 rounded-sm border-l-2 border-[#ef4444]">
              <div className="text-[#ef4444] text-[9px]">共振阻力參考區（唔入交易）</div>
              <div className="text-white font-bold text-[10px]">
                ${resonance.suggestions.sellZone} - ${resonance.suggestions.target2}
              </div>
            </div>
          </div>

          <div className="p-1.5 bg-[#111] rounded-sm text-[10px] space-y-0.5">
            <div className="text-[#666] font-semibold">共振參考水平（唔係操作指令）：</div>
            <div className="text-[#10b981]">
              支撐參考：${resonance.suggestions.strongBuy} | 阻力參考1：${resonance.suggestions.target1} | 阻力參考2：${resonance.suggestions.target2}
            </div>
            <div className="text-[#ffd700]">共振止蝕（純顯示・唔入交易）：${resonance.suggestions.stopLoss}</div>
          </div>

          {numericBuyPrice && (
            <div className="mt-1.5 p-1.5 bg-[#1a0b2e] rounded-sm text-[10px] border border-[#8b5cf6]/60">
              <div className="text-[#8b5cf6]">
                💰 你的買入價：${numericBuyPrice} (歸元 {resonance.guiYuan.buy})
              </div>
              <div
                className="font-bold mt-0.5"
                style={{ color: quote.close < numericBuyPrice ? '#10b981' : '#ef4444' }}
              >
                {quote.close < numericBuyPrice
                  ? '現價低於你輸入嘅買入價（只作比較，唔係溝貨指令）'
                  : '現價高於你輸入嘅買入價（只作比較，唔係沽出指令）'}
              </div>
            </div>
          )}
            </div>
          )}
        </div>
      )}

      {/* News Sentiment Tag */}
      {sentiment && (
        <div className="flex items-center gap-1.5 text-xs pt-0.5">
          <span className="px-2 py-0.5 rounded-xs bg-yellow-500/20 text-[#ffd700] text-[10px] font-bold">
            新聞情感：{sentiment}
          </span>
        </div>
      )}
    </div>
  );
};
