import React, { useMemo } from 'react';
import { RawKline } from '../types/quant';
import { computeTrendTrack } from '../services/trendTrack';

// 趨勢軌道分層試驗圖（display-only，唔入90%核心／10%做T訊號，無未來函數）
export const TrendTrackPanel: React.FC<{ symbol: string; dailyKlines: RawKline[] }> = ({ symbol, dailyKlines }) => {
  const pts = useMemo(() => computeTrendTrack(dailyKlines).slice(-180), [dailyKlines]);
  if (pts.length < 30) return null;
  const last = pts[pts.length - 1];
  const W = 720, H = 190, H2 = 70, pad = 6;
  const lo = Math.min(...pts.map(p => Math.min(p.lower, p.close)));
  const hi = Math.max(...pts.map(p => Math.max(p.upper, p.close)));
  const x = (i: number) => pad + (i / (pts.length - 1)) * (W - pad * 2);
  const y = (v: number) => pad + (1 - (v - lo) / (hi - lo || 1)) * (H - pad * 2);
  const y2 = (v: number) => H + 14 + (1 - v / 100) * (H2 - 10);
  const line = (f: (p: typeof pts[number]) => number, yy: (v: number) => number) =>
    pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${x(i).toFixed(1)},${yy(f(p)).toFixed(1)}`).join(' ');
  const band = `${line(p => p.upper, y)} ` + pts.map((_p, i) => `L${x(pts.length - 1 - i).toFixed(1)},${y(pts[pts.length - 1 - i].lower).toFixed(1)}`).join(' ') + ' Z';
  const state = last.close > last.upper ? '軌道上方（偏強）' : last.close < last.lower ? '軌道下方（偏弱）' : last.close > last.mid ? '中軸上方' : '中軸下方';
  return (
    <div className="bg-zinc-950 border border-white/10 rounded p-2">
      <div className="text-[12px] font-bold text-amber-300">
        🛤️ 趨勢軌道分層（試驗顯示，唔入90%核心／10%做T訊號）
        <span className="text-gray-300 font-normal"> {symbol} EMA9中軸＋ATR10×1.5軌＋MACD/KDJ/RSI/CCI歸一主線，無未來函數</span>
      </div>
      <div className="text-[11px] text-gray-300">
        {last.date} 收市 {last.close.toFixed(2)}｜中軸 {last.mid.toFixed(2)}｜上軌 {last.upper.toFixed(2)}｜下軌 {last.lower.toFixed(2)}｜
        位置 {state}（z={last.z.toFixed(2)} ATR）｜歸一主線 {last.composite.toFixed(1)}
      </div>
      <svg viewBox={`0 0 ${W} ${H + H2 + 20}`} className="w-full block" role="img" aria-label="趨勢軌道試驗圖">
        <path d={band} fill={last.close >= last.mid ? 'rgba(168,85,247,0.25)' : 'rgba(34,197,94,0.22)'} stroke="none" />
        <path d={line(p => p.upper, y)} fill="none" stroke="#eab308" strokeWidth="1.4" />
        <path d={line(p => p.lower, y)} fill="none" stroke="#22c55e" strokeWidth="1.4" />
        <path d={line(p => p.mid, y)} fill="none" stroke="#facc15" strokeWidth="1" strokeDasharray="4 3" />
        <path d={line(p => p.close, y)} fill="none" stroke="#f87171" strokeWidth="1.6" />
        {pts.map((p, i) => p.crossUp ? <circle key={i} cx={x(i)} cy={y(p.close)} r="3" fill="#22c55e" /> :
          p.crossDown ? <circle key={i} cx={x(i)} cy={y(p.close)} r="3" fill="#38bdf8" /> : null)}
        <line x1={pad} x2={W - pad} y1={y2(50)} y2={y2(50)} stroke="#52525b" strokeDasharray="3 3" />
        <path d={line(p => p.composite, y2)} fill="none" stroke={last.composite >= 50 ? '#f87171' : '#4ade80'} strokeWidth="1.6" />
        <text x={pad} y={H + 12} fill="#a1a1aa" fontSize="10">歸一主線 0–100（50中線）</text>
      </svg>
      <div className="text-[10px] text-gray-500">綠點＝收市上穿中軸、藍點＝下穿中軸（5棒限流）；原站含BACKSET未來函數，本版唔用，訊號只會喺收市後出現。</div>
    </div>
  );
};
