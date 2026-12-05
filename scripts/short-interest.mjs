#!/usr/bin/env node
/**
 * 美股沽空顯示數據（display-only，唔入 90% 核心 / 10% 做T訊號）。
 *
 * 口徑：
 * - 候選池：Yahoo screener 分別按 short_percentage_of_float.value 同
 *   short_percentage_of_shares_outstanding.value 排序各攞頭 100 隻合併，
 *   篩選美國上市、3 個月平均成交量 >= 100,000、市值 >= US$50m。
 * - 沽空股數 / 回補日數 / 較上期增減：FINRA consolidated short interest
 *   最新結算日官方數（每月兩次，第七個工作天公布，唔係每日真數）。
 * - 排名分母改用已發行股數（impliedSharesOutstanding，市值口徑），唔再用
 *   定義各異嘅 floatShares 排名；float 只保留作審計欄位。
 * - 拆股口徑：FINRA 結算後有拆股／反向拆股時，FINRA 股數係拆股前口徑，
 *   Yahoo sharesShort 係調整後口徑。兩者比例必須同公司行動拆股比例吻合，
 *   先用調整後股數；唔吻合、日期唔同或分母同市值唔吻合 → 剔除並計數。
 *   例：CAN 2026-11-13 FINRA 68.25M，12-04 1拆25後 Yahoo 調整為 2.73M，
 *   唔調整就會假報 248.8%。
 * - 頭三名：沽空佔已發行股數% 最高。
 * - 另外兩隻：唔同頭三名重複；先要求佔已發行股數 >=20%（唔夠兩隻先逐級
 *   降到 15% / 10%，實際門檻寫入輸出），再以候選池內
 *   「佔已發行股數% 百分位排名 50% + 最新成交額百分位排名 50%」綜合分排名。
 *   最新成交額 = 最新價 × 最新成交量，日期寫入輸出。
 * - 任何來源失敗 → throw，呼叫方保留舊檔，唔寫假數。
 */
import { writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUT_FILE = join(ROOT, 'public', 'data', 'short-interest.json');
const UA = 'Mozilla/5.0 (compatible; cosmic-quant-1836 short-interest bake)';

const num = (x) => {
  const v = typeof x === 'object' && x !== null ? x.raw : x;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

async function fetchJson(url, options = {}, label = url) {
  let resp;
  for (let attempt = 0; ; attempt++) {
    try {
      resp = await fetch(url, {
        ...options,
        headers: { 'User-Agent': UA, Accept: 'application/json', ...(options.headers || {}) },
        signal: AbortSignal.timeout(30000),
      });
      break;
    } catch (err) {
      if (attempt >= 2) throw err;
      await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
    }
  }
  if (!resp.ok) {
    const text = await resp.text().catch(() => '');
    let detail = '';
    try {
      const j = JSON.parse(text);
      detail = j?.finance?.error?.description || j?.quoteSummary?.error?.description || '';
    } catch { /* 非 JSON 回應唔加詳情 */ }
    throw new Error(`${label} HTTP ${resp.status}${detail ? `：${detail}` : ''}`);
  }
  return resp.json();
}

async function yahooSession() {
  const cookieResp = await fetch('https://fc.yahoo.com', {
    headers: { 'User-Agent': UA },
    signal: AbortSignal.timeout(30000),
  }).catch(() => null);
  const setCookie = cookieResp?.headers?.getSetCookie?.() || [];
  const cookie = setCookie.map((c) => c.split(';')[0]).join('; ');
  const crumbResp = await fetch('https://query1.finance.yahoo.com/v1/test/getcrumb', {
    headers: { 'User-Agent': UA, ...(cookie ? { Cookie: cookie } : {}) },
    signal: AbortSignal.timeout(30000),
  });
  if (!crumbResp.ok) throw new Error(`Yahoo crumb HTTP ${crumbResp.status}`);
  const crumb = (await crumbResp.text()).trim();
  if (!crumb || crumb.includes('<')) throw new Error('Yahoo crumb 回應異常');
  return { cookie, crumb };
}

async function yahooCandidates(session, sortField) {
  const body = {
    size: 100,
    offset: 0,
    sortField,
    sortType: 'desc',
    quoteType: 'equity',
    query: {
      operator: 'and',
      operands: [
        { operator: 'eq', operands: ['region', 'us'] },
        { operator: 'gt', operands: ['avgdailyvol3m', 100000] },
        { operator: 'gt', operands: ['intradaymarketcap', 50000000] },
      ],
    },
    userId: '',
    userIdType: 'guid',
  };
  const json = await fetchJson(
    `https://query1.finance.yahoo.com/v1/finance/screener?crumb=${encodeURIComponent(session.crumb)}`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(session.cookie ? { Cookie: session.cookie } : {}),
      },
      body: JSON.stringify(body),
    },
    'Yahoo screener',
  );
  const quotes = json?.finance?.result?.[0]?.quotes;
  if (!Array.isArray(quotes) || quotes.length < 10) {
    throw new Error(`Yahoo screener 候選不足：${Array.isArray(quotes) ? quotes.length : '冇 quotes'}`);
  }
  return quotes;
}

async function yahooFloats(session, symbols) {
  const out = new Map();
  // 個別壞代號會令成批 quoteSummary 回 400；失敗就拆半重試，
  // 單一隻都失敗就跳過（之後會因冇流通股分母被剔除並計數）。
  async function fetchBatch(batch) {
    const url =
      `https://query1.finance.yahoo.com/v11/finance/quoteSummary/?symbols=${encodeURIComponent(batch.join(','))}` +
      `&modules=defaultKeyStatistics,price&crumb=${encodeURIComponent(session.crumb)}`;
    try {
      const json = await fetchJson(
        url,
        { headers: session.cookie ? { Cookie: session.cookie } : {} },
        'Yahoo quoteSummary',
      );
      return json?.quoteSummary?.result || [];
    } catch (err) {
      if (batch.length <= 1) return [];
      const mid = Math.ceil(batch.length / 2);
      const left = await fetchBatch(batch.slice(0, mid));
      const right = await fetchBatch(batch.slice(mid));
      return [...left, ...right];
    }
  }
  for (let i = 0; i < symbols.length; i += 20) {
    const batch = symbols.slice(i, i + 20);
    const results = await fetchBatch(batch);
    for (const r of results) {
      const symbol = String(r?.price?.symbol || '').toUpperCase();
      if (!symbol) continue;
      const ks = r.defaultKeyStatistics || {};
      out.set(symbol, {
        floatShares: num(ks.floatShares),
        sharesOutstanding: num(ks.sharesOutstanding),
        yahooSharesShort: num(ks.sharesShort),
        yahooShortPercentOfFloat: num(ks.shortPercentOfFloat),
        yahooShortPercentOutstanding: num(ks.sharesPercentSharesOut),
        impliedSharesOutstanding: num(ks.impliedSharesOutstanding),
        dateShortInterest: num(ks.dateShortInterest),
      });
    }
  }
  return out;
}

async function finraLatest() {
  const partitions = await fetchJson(
    'https://api.finra.org/partitions/group/otcMarket/name/consolidatedShortInterest',
    {},
    'FINRA partitions',
  );
  const settlementDate = partitions?.availablePartitions?.[0]?.partitions?.[0];
  if (!settlementDate) throw new Error('FINRA partitions 冇最新結算日');
  const rows = [];
  for (let offset = 0; ; offset += 5000) {
    const page = await fetchJson(
      'https://api.finra.org/data/group/otcMarket/name/consolidatedShortInterest',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fields: [
            'symbolCode', 'issueName', 'issuerServicesGroupExchangeCode', 'marketClassCode',
            'currentShortPositionQuantity', 'previousShortPositionQuantity',
            'averageDailyVolumeQuantity', 'daysToCoverQuantity', 'changePercent', 'settlementDate',
          ],
          domainFilters: [{ fieldName: 'settlementDate', values: [settlementDate] }],
          limit: 5000,
          offset,
        }),
      },
      'FINRA consolidatedShortInterest',
    );
    if (!Array.isArray(page)) throw new Error('FINRA 回應唔係陣列');
    rows.push(...page);
    if (page.length < 5000) break;
    if (offset > 50000) throw new Error('FINRA 分頁異常過多');
  }
  if (rows.length < 1000) throw new Error(`FINRA 最新結算行數異常：${rows.length}`);
  return { settlementDate, rows };
}

export function rankShortInterest(candidates) {
  const valid = candidates.filter((c) => !c.excludedReason);
  const topByOutstanding = [...valid].sort((a, b) => b.shortPercentOutstanding - a.shortPercentOutstanding).slice(0, 3);
  const topSymbols = new Set(topByOutstanding.map((c) => c.symbol));
  let threshold = 20;
  let pool = [];
  for (const t of [20, 15, 10]) {
    threshold = t;
    pool = valid.filter((c) => !topSymbols.has(c.symbol) && c.shortPercentOutstanding >= t && c.dollarVolume > 0);
    if (pool.length >= 2) break;
  }
  const pctRank = (arr, v) => (arr.length <= 1 ? 1 : arr.filter((x) => x < v).length / (arr.length - 1));
  const pcts = pool.map((c) => c.shortPercentOutstanding);
  const dollars = pool.map((c) => c.dollarVolume);
  const balanced = pool
    .map((c) => ({
      ...c,
      balancedScore: Math.round((0.5 * pctRank(pcts, c.shortPercentOutstanding) + 0.5 * pctRank(dollars, c.dollarVolume)) * 1000) / 10,
    }))
    .sort((a, b) => b.balancedScore - a.balancedScore || b.dollarVolume - a.dollarVolume)
    .slice(0, 2);
  return { topByOutstanding, balanced, balancedThreshold: threshold, balancedPoolSize: pool.length };
}

export async function bakeShortInterest() {
  const session = await yahooSession();
  const [byFloat, byOutstanding] = await Promise.all([
    yahooCandidates(session, 'short_percentage_of_float.value'),
    yahooCandidates(session, 'short_percentage_of_shares_outstanding.value'),
  ]);
  const quoteBySymbol = new Map();
  for (const q of [...byFloat, ...byOutstanding]) {
    const symbol = String(q.symbol || '').toUpperCase();
    if (symbol && !quoteBySymbol.has(symbol)) quoteBySymbol.set(symbol, q);
  }
  const quotes = [...quoteBySymbol.values()];
  const symbols = [...quoteBySymbol.keys()];
  const [floats, finra] = await Promise.all([yahooFloats(session, symbols), finraLatest()]);
  const finraBySymbol = new Map(finra.rows.map((r) => [String(r.symbolCode || '').toUpperCase(), r]));

  const candidates = [];
  for (const q of quotes) {
    const symbol = String(q.symbol || '').toUpperCase();
    const f = floats.get(symbol);
    const s = finraBySymbol.get(symbol);
    const price = num(q.regularMarketPrice);
    const latestVolume = num(q.regularMarketVolume);
    const marketCap = num(q.marketCap);
    const finraSharesShort = num(s?.currentShortPositionQuantity);
    const yahooSharesShort = f?.yahooSharesShort ?? null;
    const yahooDate = f?.dateShortInterest
      ? new Date(f.dateShortInterest * 1000).toISOString().slice(0, 10)
      : null;
    // FINRA/Yahoo 股數比例：正常約 1；結算後拆股就等於拆股分母/分子
    // （1拆25 → 25；2拆1 → 0.5）。有公司行動證據先准用調整後股數。
    const shareBasisRatio = finraSharesShort && yahooSharesShort
      ? finraSharesShort / yahooSharesShort
      : null;
    const splitAction = (q.corporateActions || []).find((a) => a?.meta?.eventType === 'SPLIT'
      && a.meta.dateEpochMs > Date.parse(`${finra.settlementDate}T00:00:00Z`));
    let expectedRatio = 1;
    if (splitAction?.meta?.splitRatio) {
      const [a, b] = String(splitAction.meta.splitRatio).split(':').map(Number);
      if (a > 0 && b > 0) expectedRatio = b / a;
    }
    const basisOk = shareBasisRatio !== null
      && Math.abs(shareBasisRatio / expectedRatio - 1) <= 0.02;
    const denominator = num(q.impliedSharesOutstanding) ?? f?.impliedSharesOutstanding ?? null;
    const base = {
      symbol,
      name: q.shortName || q.longName || s?.issueName || symbol,
      exchange: s?.issuerServicesGroupExchangeCode || q.fullExchangeName || q.exchange || null,
      price,
      latestVolume,
      latestVolumeDate: q.regularMarketTime ? new Date(q.regularMarketTime * 1000).toISOString().slice(0, 10) : null,
      dollarVolume: price && latestVolume ? price * latestVolume : null,
      marketCap,
      // sharesShort 係同分母同口徑嘅調整後股數；FINRA 原數另存審計。
      sharesShort: basisOk ? yahooSharesShort : finraSharesShort,
      finraSharesShort,
      previousSharesShort: num(s?.previousShortPositionQuantity) && shareBasisRatio
        ? Math.round(num(s.previousShortPositionQuantity) / shareBasisRatio)
        : num(s?.previousShortPositionQuantity),
      changePercent: num(s?.changePercent),
      averageDailyVolume: num(s?.averageDailyVolumeQuantity) && shareBasisRatio
        ? Math.round(num(s.averageDailyVolumeQuantity) / shareBasisRatio)
        : num(s?.averageDailyVolumeQuantity),
      daysToCover: num(s?.daysToCoverQuantity),
      floatShares: f?.floatShares ?? null,
      sharesOutstanding: denominator,
      yahooSharesOutstanding: f?.sharesOutstanding ?? null,
      splitAdjustment: splitAction
        ? `${splitAction.meta.splitRatio}（${new Date(splitAction.meta.dateEpochMs).toISOString().slice(0, 10)}）`
        : null,
      excludedReason: null,
    };
    if (!s) base.excludedReason = 'FINRA 最新結算冇呢隻';
    else if (!base.sharesOutstanding || base.sharesOutstanding <= 0) base.excludedReason = '冇已發行股數分母';
    else if (!finraSharesShort || finraSharesShort <= 0) base.excludedReason = 'FINRA 沽空股數異常';
    else if (!yahooSharesShort || yahooDate !== finra.settlementDate) base.excludedReason = 'Yahoo 沽空股數日期同 FINRA 結算日唔同';
    else if (!basisOk) base.excludedReason = '沽空股數拆股／ADR 口徑不一致';
    else if (price && marketCap && Math.abs(marketCap / (price * base.sharesOutstanding) - 1) > 0.1) {
      base.excludedReason = '已發行股數同市值口徑不一致';
    } else if (base.floatShares && base.floatShares > base.sharesOutstanding * 1.05) {
      base.excludedReason = '流通股大過已發行股數，疑似分母錯誤';
    } else if (num(s?.averageDailyVolumeQuantity) !== null && num(s.averageDailyVolumeQuantity) / shareBasisRatio < 100000) {
      base.excludedReason = '平均成交量 <100,000';
    }
    base.shortPercentFloat = base.sharesShort && base.floatShares
      ? Math.round((base.sharesShort / base.floatShares) * 10000) / 100
      : null;
    base.shortPercentOutstanding = base.sharesShort && base.sharesOutstanding
      ? Math.round((base.sharesShort / base.sharesOutstanding) * 10000) / 100
      : null;
    if (!base.excludedReason && base.shortPercentOutstanding > 100) {
      base.excludedReason = '沽空佔已發行股數 >100%，疑似分母不一致';
    }
    candidates.push(base);
  }

  const ranked = rankShortInterest(candidates);
  if (ranked.topByOutstanding.length < 3 || ranked.balanced.length < 2) {
    throw new Error(`合格候選不足：top=${ranked.topByOutstanding.length} balanced=${ranked.balanced.length}`);
  }
  const payload = {
    status: 'ok',
    displayOnly: true,
    updatedAt: new Date().toISOString(),
    finraSettlementDate: finra.settlementDate,
    candidatePool: `Yahoo screener 按沽空佔流通股同佔已發行股數各頭100隻合併 ${quotes.length} 隻（美國上市、3個月平均成交股數>=100,000只作流動性門檻、市值>=US$50m），用拆股調整後沽空股數 ÷ 已發行股數重新計百分比`,
    balancedMethod: `唔同頭三名重複；佔已發行股數>=${ranked.balancedThreshold}% 候選池 ${ranked.balancedPoolSize} 隻；綜合分 = 佔已發行股數%百分位排名×50% + 最新成交額（美元金額，唔係成交股數）百分位排名×50%`,
    balancedThreshold: ranked.balancedThreshold,
    candidateCount: candidates.length,
    excludedCount: candidates.filter((c) => c.excludedReason).length,
    excluded: candidates.filter((c) => c.excludedReason).map((c) => ({ symbol: c.symbol, reason: c.excludedReason })),
    topByOutstanding: ranked.topByOutstanding,
    balanced: ranked.balanced,
    sources: {
      sharesShort: 'FINRA consolidated short interest（每月兩次，第七個工作天公布）',
      sharesOutstanding: 'Yahoo Finance impliedSharesOutstanding（市值口徑）；拆股後用 Yahoo 調整後 sharesShort 同口徑',
      latestVolume: 'Yahoo Finance regularMarketVolume',
    },
  };
  mkdirSync(dirname(OUT_FILE), { recursive: true });
  const tmp = `${OUT_FILE}.tmp`;
  writeFileSync(tmp, JSON.stringify(payload, null, 1));
  renameSync(tmp, OUT_FILE);
  console.log(`[沽空] FINRA 結算 ${finra.settlementDate}；頭三 ${ranked.topByOutstanding.map((c) => `${c.symbol} ${c.shortPercentOutstanding}%`).join('、')}；平衡兩隻 ${ranked.balanced.map((c) => `${c.symbol} ${c.shortPercentOutstanding}%`).join('、')}；剔除 ${payload.excludedCount} 隻`);
  return payload;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  bakeShortInterest().catch((err) => {
    console.error(`[沽空] 更新失敗，保留舊檔：${err?.message || err}`);
    process.exit(1);
  });
}
