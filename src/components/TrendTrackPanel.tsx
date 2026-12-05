import React, { useMemo } from 'react';
import { RawKline } from '../types/quant';
import { computeTrendTrack, TrendTrackPoint } from '../services/trendTrack';

// 趨勢軌道分層試驗圖（原圖視覺還原，display-only，唔入90%核心／10%做T訊號，無未來函數）
export const TrendTrackPanel: React.FC<{ symbol: string; dailyKlines: RawKline[] }> = ({ symbol, dailyKlines }) => {
  const pts = useMemo(() => computeTrendTrack(dailyKlines).slice(-260), [dailyKlines]);
  if (pts.length < 30) return null;
  const last = pts[pts.length - 1];
  const W = 720, H = 230, H2 = 70, pad = 6;
  const lo = Math.min(...pts.map(p => Math.min(p.lower, p.close)));
  const hi = Math.max(...pts.map(p => Math.max(p.upper, p.close)));
  const x = (i: number) => pad + (i / (pts.length - 1)) * (W - pad * 2);
  const y = (v: number) => pad + (1 - (v - lo) / (hi - lo || 1)) * (H - pad * 2);
  const y2 = (v: number) => H + 14 + (1 - v / 100) * (H2 - 10);
  // 成段色帶：同一紫/綠狀態連續段畫一個 polygon，轉勢先變色
  const runs: { up: boolean; from: number; to: number }[] = [];
  pts.forEach((p, i) => {
    const r = runs[runs.length - 1];
    if (r && r.up === p.up) r.to = i; else runs.push({ up: p.up, from: Math.max(0, i - 1), to: i });
  });
  const bandPath = (from: number, to: number) => {
    let d = '';
    for (let i = from; i <= to; i++) d += `${i === from ? 'M' : 'L'}${x(i).toFixed(1)},${y(pts[i].upper).toFixed(1)} `;
    for (let i = to; i >= from; i--) d += `L${x(i).toFixed(1)},${y(pts[i].lower).toFixed(1)} `;
    return d + 'Z';
  };
  const segLine = (f: (p: TrendTrackPoint) => number, yy: (v: number) => number, colorOf: (p: TrendTrackPoint, prev: TrendTrackPoint) => string, width: number) =>
    pts.slice(1).map((p, i) => (
      <line key={i} x1={x(i)} y1={yy(f(pts[i]))} x2={x(i + 1)} y2={yy(f(p))}
        stroke={colorOf(p, pts[i])} strokeWidth={width} />
    ));
  const widthAvg20 = pts.slice(-20).reduce((a, p) => a + p.widthPct, 0) / Math.min(20, pts.length);
  const widthState = last.widthPct < widthAvg20 * 0.8 ? '收窄中（收集區形態）'
    : last.widthPct > widthAvg20 * 1.2 ? '擴張中' : '平穩';
  const state = last.up ? '紫帶（上升段）' : '黃帶（下跌段）';
  const pricePos = last.close > last.upper ? '價格喺帶上方' : last.close < last.lower ? '價格喺帶下方' : '價格喺帶入面';
  return (
    <div className="bg-zinc-950 border border-white/10 rounded p-2">
      <div className="text-[12px] font-bold text-amber-300">
        🛤️ 趨勢軌道分層（還原試驗顯示，唔入90%核心／10%做T訊號）
        <span className="text-gray-300 font-normal"> {symbol} EMA13／EMA55平移13棒雲帶，紫升黃跌＋MACD/KDJ/RSI/CCI歸一主線，無未來函數</span>
      </div>
      <div className="text-[11px] text-gray-300">
        {last.date} 收市 {last.close.toFixed(2)}｜{state}｜{pricePos}｜帶闊 {last.widthPct.toFixed(1)}%（{widthState}）｜歸一主線 {last.composite.toFixed(1)}
      </div>
      <svg viewBox={`0 0 ${W} ${H + H2 + 20}`} className="w-full block" role="img" aria-label="趨勢軌道試驗圖">
        {runs.map((r, i) => (
          <path key={i} d={bandPath(r.from, r.to)}
            fill={r.up ? 'rgba(147,51,234,0.55)' : 'rgba(22,163,74,0.45)'} stroke="none" />
        ))}
        {segLine(p => p.upper, y, p => p.up ? '#c084fc' : '#4ade80', 1)}
        {segLine(p => p.lower, y, p => p.up ? '#c084fc' : '#4ade80', 1)}
        {segLine(p => p.close, y, p => p.close >= p.mid ? '#f87171' : '#60a5fa', 1.7)}
        {pts.map((p, i) => p.crossUp ? <circle key={i} cx={x(i)} cy={y(p.close)} r="3.5" fill="#e9d5ff" stroke="#9333ea" /> :
          p.crossDown ? <circle key={i} cx={x(i)} cy={y(p.close)} r="3.5" fill="#bbf7d0" stroke="#16a34a" /> : null)}
        <line x1={pad} x2={W - pad} y1={y2(50)} y2={y2(50)} stroke="#52525b" strokeDasharray="3 3" />
        {segLine(p => p.composite, y2, (p, prev) => p.composite >= prev.composite ? '#f87171' : '#4ade80', 1.6)}
        <text x={pad} y={H + 12} fill="#a1a1aa" fontSize="10">歸一主線 0–100（50中線，紅升綠跌）</text>
      </svg>
      <div className="text-[10px] text-gray-500">紫帶＝上升段、黃帶＝下跌段；升穿帶頂走強唔好太早沽、帶內橫行未定向、跌穿帶底非常虛弱，圓點＝成段轉色位，按趨勢跟隨理解：低位沽咗冇貨，轉紫向上要追貨買入；揸貨轉黃向下要沽，唔好死揸；帶闊收窄＝兩線收攏（收集區形態），擴張＝趨勢拉開。變色係滯後確認：開始變色時價格可能已升／跌好多，唔係即時買賣位。原站含BACKSET未來函數，本版唔用，轉色只會喺收市後出現。</div>
    </div>
  );
};
