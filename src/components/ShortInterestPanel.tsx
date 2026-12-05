import React, { useEffect, useState } from 'react';

interface ShortRow {
  symbol: string;
  name: string;
  exchange?: string | null;
  price?: number | null;
  latestVolume?: number | null;
  latestVolumeDate?: string | null;
  dollarVolume?: number | null;
  marketCap?: number | null;
  marketCapRank?: number | null;
  shortPercentPointIncrease?: number | null;
  sharesShort?: number | null;
  changePercent?: number | null;
  daysToCover?: number | null;
  floatShares?: number | null;
  shortPercentFloat?: number | null;
  shortPercentOutstanding?: number | null;
  balancedScore?: number;
}

interface ShortPayload {
  status: string;
  updatedAt?: string;
  finraSettlementDate?: string;
  candidatePool?: string;
  balancedMethod?: string;
  excludedCount?: number;
  topByOutstanding?: ShortRow[];
  balanced?: ShortRow[];
  sources?: Record<string, string>;
}

const fmtShares = (v?: number | null) => {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  if (Math.abs(v) >= 1e9) return `${(v / 1e9).toFixed(2)}B`;
  if (Math.abs(v) >= 1e6) return `${(v / 1e6).toFixed(1)}M`;
  if (Math.abs(v) >= 1e3) return `${(v / 1e3).toFixed(1)}K`;
  return `${Math.round(v)}`;
};
const fmtPct = (v?: number | null) => (v === null || v === undefined ? '—' : `${v.toFixed(1)}%`);
const fmtSignedPct = (v?: number | null) =>
  v === null || v === undefined ? '—' : `${v >= 0 ? '+' : ''}${v.toFixed(1)}%`;

const Row: React.FC<{ row: ShortRow; rank: number; showScore?: boolean }> = ({ row, rank, showScore }) => (
  <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 py-1 border-b border-white/5 last:border-b-0 text-[11px]">
    <span className="font-bold text-amber-300">{rank}. {row.symbol}</span>
    <span className="text-gray-400 truncate max-w-[180px]">{row.name}</span>
    <span className="text-white font-semibold">佔已發行股數 {fmtPct(row.shortPercentOutstanding)}</span>
    <span className="text-gray-300">沽空 {fmtShares(row.sharesShort)} 股</span>
    <span className="text-gray-300">回補 {row.daysToCover?.toFixed(1) ?? '—'} 日</span>
    <span className="text-gray-300">較上期 {fmtSignedPct(row.changePercent)}</span>
    {showScore && (
      <>
        <span className="text-gray-300">市值第{row.marketCapRank ?? '—'}大 ${fmtShares(row.marketCap)}</span>
        <span className="text-gray-300">沽空率上升 {row.shortPercentPointIncrease?.toFixed(2) ?? '—'} 個百分點</span>
        <span className="text-gray-300">最新成交額 ${fmtShares(row.dollarVolume)}（{row.latestVolumeDate || '—'}）</span>
        <span className="text-sky-300">綜合分 {row.balancedScore?.toFixed(1) ?? '—'}</span>
      </>
    )}
  </div>
);

export const ShortInterestPanel: React.FC<{ onQuickLook: (symbol: string) => void }> = ({ onQuickLook }) => {
  const [data, setData] = useState<ShortPayload | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    let alive = true;
    fetch(`${import.meta.env.BASE_URL}data/short-interest.json`, { cache: 'no-cache' })
      .then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json();
      })
      .then((json) => { if (alive) setData(json); })
      .catch((e) => { if (alive) setError(String(e?.message || e)); });
    return () => { alive = false; };
  }, []);

  const ready = data?.status === 'ok' && (data.topByOutstanding?.length || 0) >= 3 && Array.isArray(data.balanced);

  return (
    <div className="bg-[#0a0a0a] p-2 rounded-md border border-[#262626]">
      <div className="text-xs font-semibold text-amber-300">
        🇺🇸 美股沽空最多（顯示參考，唔入90%核心／10%做T訊號）
      </div>
      {!ready ? (
        <div className="text-[11px] text-gray-400 mt-1">
          沽空數據未更新到可用版本{error ? `（${error}）` : ''}，唔顯示未核實排名。
        </div>
      ) : (
        <>
          <div className="text-[10px] text-gray-400 mt-0.5">
            FINRA結算日 {data.finraSettlementDate}（每月兩次、第七個工作天公布，唔係每日真數）；
            更新 {data.updatedAt?.slice(0, 10)}；剔除分母可疑 {data.excludedCount ?? 0} 隻。
          </div>
          <div className="text-[11px] font-bold text-white mt-1.5">頭三名：沽空佔已發行股數最高</div>
          {data.topByOutstanding!.map((row, i) => (
            <button key={row.symbol} onClick={() => onQuickLook(row.symbol)} className="block w-full text-left hover:bg-white/5 rounded px-1">
              <Row row={row} rank={i + 1} />
            </button>
          ))}
          <div className="text-[11px] font-bold text-white mt-1.5">市值頭50大之中：沽空突然大增（成交額計美元金額，唔用成交股數排名；唔同頭三名重複）</div>
          {data.balanced!.length === 0 && (
            <div className="text-[11px] text-gray-400 py-1">今期市值頭50大冇符合突增門檻，唔硬湊。</div>
          )}
          {data.balanced!.map((row, i) => (
            <button key={row.symbol} onClick={() => onQuickLook(row.symbol)} className="block w-full text-left hover:bg-white/5 rounded px-1">
              <Row row={row} rank={i + 1} showScore />
            </button>
          ))}
          <div className="text-[10px] text-gray-500 mt-1 leading-relaxed">
            頭三名候選池：{data.candidatePool}。大價股組：{data.balancedMethod}。
            沽空股數／回補日數／增減嚟自FINRA；已發行股數、最新價同成交股數嚟自Yahoo Finance，成交額＝最新價×最新成交股數，平衡排名只用成交額金額，唔用成交股數。
            結算後拆股會調整股數口徑，分母不一致個案會剔除；唔用定義各異嘅流通股排名。
          </div>
        </>
      )}
    </div>
  );
};
