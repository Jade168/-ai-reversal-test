// 程序化指標（通達信公式）——KDJ 的 J（SMX）＋ 34 日隨機 %K（ZLDN）＋其平滑線（DNQSX）＋動能柱。
// SMX: RSV27=(C-LLV(L,27))/(HHV(H,27)-LLV(L,27))*100；K=SMA(RSV,5,1)，D=SMA(K,3,1)，SMX=3K-2D
// ZLDN: RSV34 用典型價 (2C+H+L)/4 對 LLV(L,34)/HHV(H,34)，EMA13 平滑
// DNQSX: EMA(0.667*REF(ZLDN,1)+0.333*ZLDN, 2)
// 通達信 SMA(X,N,1): SMA_t=(X_t+(N-1)*SMA_{t-1})/N；EMA(X,N): EMA_t=(2*X_t+(N-1)*EMA_{t-1})/(N+1)
// 全部用截至當日收市嘅數據，冇未來函數。訊號：CROSS(ZLDN,30)且DNQSX<ZLDN→介入；
// CROSS(ZLDN,60)且DNQSX<ZLDN→加持；CROSS(DNQSX,ZLDN)且DNQSX>80→調整。
export interface KdjPoint {
  date: string;
  smx: number | null;
  zldn: number | null;
  dnqsx: number | null;
  cross30: boolean; // ZLDN 上穿 30 且 DNQSX < ZLDN
  cross60: boolean; // ZLDN 上穿 60 且 DNQSX < ZLDN
  adjust: boolean; // DNQSX 上穿 ZLDN 且 DNQSX > 80
  momUp: boolean; // 短期動能線 EMA5 > 長期底線 EMA55（以 EMA6 漲跌幅為基礎速率）
  momDiff: number | null; // (短期動能線 - 長期底線) * 18
  momShort: number | null; // 短期動能線 EMA5（基礎速率）
  momMid: number | null; // 中期趨勢線 EMA26（基礎速率）
  momLong: number | null; // 長期底線 EMA55（基礎速率）
  trendUp: boolean; // 三線向上：短期 > 中期 > 長期
  momDownCross: boolean; // 動能柱轉綠：上一日 momUp，今日唔係（短期跌穿長期）
  momUpCross: boolean; // 動能柱轉紅：上一日綠柱（短期<=長期），今日紅柱（短期>長期）
  zCrossUp: boolean; // ZLDN 上穿 DNQSX（DRAWBAND 轉紅）
  zCrossDown: boolean; // DNQSX 上穿 ZLDN（DRAWBAND 轉綠）
  smxCross50Up: boolean; // SMX 上穿 50（DRAWBAND 轉色）
  smxCross50Down: boolean; // SMX 跌穿 50（DRAWBAND 轉綠）
}

function smaTDX(vals: (number | null)[], n: number): (number | null)[] {
  const out: (number | null)[] = new Array(vals.length).fill(null);
  let prev: number | null = null;
  for (let i = 0; i < vals.length; i++) {
    const x = vals[i];
    if (x == null) { out[i] = null; continue; }
    prev = prev == null ? x : (x + (n - 1) * prev) / n;
    out[i] = prev;
  }
  return out;
}
function emaTDX(vals: (number | null)[], n: number): (number | null)[] {
  const out: (number | null)[] = new Array(vals.length).fill(null);
  let prev: number | null = null;
  for (let i = 0; i < vals.length; i++) {
    const x = vals[i];
    if (x == null) { out[i] = null; continue; }
    prev = prev == null ? x : (2 * x + (n - 1) * prev) / (n + 1);
    out[i] = prev;
  }
  return out;
}

export function computeKdjSeries(
  bars: { date: string; o: number; h: number; l: number; c: number }[]
): KdjPoint[] {
  const n = bars.length;
  const rsv27: (number | null)[] = new Array(n).fill(null);
  const rsv34: (number | null)[] = new Array(n).fill(null);
  for (let i = 0; i < n; i++) {
    if (i >= 26) {
      let lo = Infinity, hi = -Infinity;
      for (let j = i - 26; j <= i; j++) { lo = Math.min(lo, bars[j].l); hi = Math.max(hi, bars[j].h); }
      rsv27[i] = hi > lo ? ((bars[i].c - lo) / (hi - lo)) * 100 : 50;
    }
    if (i >= 33) {
      let lo = Infinity, hi = -Infinity;
      for (let j = i - 33; j <= i; j++) { lo = Math.min(lo, bars[j].l); hi = Math.max(hi, bars[j].h); }
      const typ = (2 * bars[i].c + bars[i].h + bars[i].l) / 4;
      rsv34[i] = hi > lo ? ((typ - lo) / (hi - lo)) * 100 : 50;
    }
  }
  const k = smaTDX(rsv27, 5);
  const d = smaTDX(k, 3);
  const zldn = emaTDX(rsv34, 13);
  // DNQSX: 先計混合值 b=0.667*REF(ZLDN,1)+0.333*ZLDN，再 EMA(.,2)
  const blend: (number | null)[] = new Array(n).fill(null);
  for (let i = 1; i < n; i++) {
    if (zldn[i] != null && zldn[i - 1] != null) blend[i] = 0.667 * zldn[i - 1]! + 0.333 * zldn[i]!;
  }
  const dnqsx = emaTDX(blend, 2);
  // 動能：單日漲跌幅 EMA6 為基礎速率，EMA26 中期、EMA5 短期、EMA55 長期底線
  const ret: (number | null)[] = new Array(n).fill(null);
  for (let i = 1; i < n; i++) ret[i] = ((bars[i].c - bars[i - 1].c) / bars[i - 1].c) * 100;
  const base = emaTDX(ret, 6);
  const shortM = emaTDX(base, 5);
  const midM = emaTDX(base, 26);
  const longM = emaTDX(base, 55);
  const out: KdjPoint[] = [];
  for (let i = 0; i < n; i++) {
    const z = zldn[i], dn = dnqsx[i], zp = i > 0 ? zldn[i - 1] : null;
    const cross30 = z != null && zp != null && dn != null && zp < 30 && z >= 30 && dn < z;
    const cross60 = z != null && zp != null && dn != null && zp < 60 && z >= 60 && dn < z;
    const dnp = i > 0 ? dnqsx[i - 1] : null;
    const adjust = dn != null && dnp != null && z != null && zp != null && dnp <= zp && dn > z && dn > 80;
    const momUp = shortM[i] != null && longM[i] != null && shortM[i]! > longM[i]!;
    const trendUp = shortM[i] != null && midM[i] != null && longM[i] != null && shortM[i]! > midM[i]! && midM[i]! > longM[i]!;
    const prevMomUp = i > 0 && shortM[i - 1] != null && longM[i - 1] != null && shortM[i - 1]! > longM[i - 1]!;
    const smx = k[i] != null && d[i] != null ? 3 * k[i]! - 2 * d[i]! : null;
    const smxPrev = i > 0 && k[i - 1] != null && d[i - 1] != null ? 3 * k[i - 1]! - 2 * d[i - 1]! : null;
    out.push({
      date: bars[i].date,
      smx,
      zldn: z, dnqsx: dn, cross30, cross60, adjust, momUp,
      momDiff: shortM[i] != null && longM[i] != null ? (shortM[i]! - longM[i]!) * 18 : null,
      momShort: shortM[i], momMid: midM[i], momLong: longM[i], trendUp,
      momDownCross: prevMomUp && !momUp,
      momUpCross: !prevMomUp && momUp && i > 0 && shortM[i - 1] != null && longM[i - 1] != null,
      zCrossUp: z != null && dn != null && zp != null && dnp != null && zp <= dnp && z > dn,
      zCrossDown: z != null && dn != null && zp != null && dnp != null && zp >= dnp && z < dn,
      smxCross50Up: smx != null && smxPrev != null && smxPrev <= 50 && smx > 50,
      smxCross50Down: smx != null && smxPrev != null && smxPrev >= 50 && smx < 50,
    });
  }
  return out;
}
