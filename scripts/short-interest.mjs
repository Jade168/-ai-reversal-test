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
 * - 另外組：只喺美股市值頭50大入面揀，唔同頭三名重複。大價股沽空平均
 *   只係約2–3%，重點係突然大增：FINRA今期沽空股數較上期增幅 >=25%，
 *   而且沽空佔已發行股數上升 >=0.5個百分點，先算突增；冇符合就顯示冇，
 *   唔硬湊兩隻。符合者最多兩隻，以市值頭50大池內「最新成交額百分位50%
 *   + 沽空增幅百分位25% + 沽空佔已發行股數%百分位25%」綜合分排名。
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

async function yahooCandidates(session, sortField, size = 100, minMarketCap = 50000000) {
  const body = {
    size,
    offset: 0,
    sortField,
    sortType: 'desc',
    quoteType: 'equity',
    query: {
      operator: 'and',
      operands: [
        { operator: 'eq', operands: ['region', 'us'] },
        { operator: 'gt', operands: ['avgdailyvol3m', 100000] },
        { operator: 'gt', operands: ['intradaymarketcap', minMarketCap] },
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
  if (!Array.isArray(quotes) || quotes.length < Math.min(10, size)) {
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

export const LARGE_CAP_SURGE = { minChangePercent: 25, minPercentagePointIncrease: 0.5 };

export function rankShortInterest(candidates, largeCapCandidates = []) {
  const valid = candidates.filter((c) => !c.excludedReason);
  const topByOutstanding = [...valid].sort((a, b) => b.shortPercentOutstanding - a.shortPercentOutstanding).slice(0, 3);
  const topSymbols = new Set(topByOutstanding.map((c) => c.symbol));
  const largeValid = largeCapCandidates.filter((c) => !c.excludedReason && !topSymbols.has(c.symbol) && c.dollarVolume > 0);
  const pool = largeValid.filter((c) => c.changePercent >= LARGE_CAP_SURGE.minChangePercent
    && c.shortPercentPointIncrease >= LARGE_CAP_SURGE.minPercentagePointIncrease);
  const pctRank = (arr, v) => (arr.length <= 1 ? 1 : arr.filter((x) => x < v).length / (arr.length - 1));
  // 百分位以成個市值頭50大有效池計，唔係只同符合者比，成交額先有大價股尺度。
  const pcts = largeValid.map((c) => c.shortPercentOutstanding);
  const dollars = largeValid.map((c) => c.dollarVolume);
  const changes = largeValid.map((c) => c.changePercent);
  const balanced = pool
    .map((c) => ({
      ...c,
      balancedScore: Math.round((0.5 * pctRank(dollars, c.dollarVolume)
        + 0.25 * pctRank(changes, c.changePercent)
        + 0.25 * pctRank(pcts, c.shortPercentOutstanding)) * 1000) / 10,
    }))
    .sort((a, b) => b.balancedScore - a.balancedScore || b.dollarVolume - a.dollarVolume)
    .slice(0, 2);
  return {
    topByOutstanding,
    balanced,
    balancedThreshold: LARGE_CAP_SURGE,
    balancedPoolSize: pool.length,
    largeCapValidCount: largeValid.length,
  };
}

export async function bakeShortInterest() {
  const session = await yahooSession();
  const [byFloat, byOutstanding, byMarketCapRaw] = await Promise.all([
    yahooCandidates(session, 'short_percentage_of_float.value'),
    yahooCandidates(session, 'short_percentage_of_shares_outstanding.value'),
    yahooCandidates(session, 'intradaymarketcap', 80, 0),
  ]);
  // 市值頭50大只計美國交易所上市普通股/ADR，剔OTC同優先股（市值欄位亦常缺失）。
  const byMarketCap = byMarketCapRaw
    .filter((q) => ['NMS', 'NYQ', 'ASE', 'NGM', 'NCM'].includes(q.exchange)
      && num(q.marketCap) > 0 && !/-P[A-Z]?$/.test(String(q.symbol || '')))
    .slice(0, 50);
  const marketCapRankBySymbol = new Map(byMarketCap.map((q, i) => [String(q.symbol || '').toUpperCase(), i + 1]));
  const quoteBySymbol = new Map();
  for (const q of [...byFloat, ...byOutstanding]) {
    const symbol = String(q.symbol || '').toUpperCase();
    if (symbol && !quoteBySymbol.has(symbol)) quoteBySymbol.set(symbol, q);
  }
  const quotes = [...quoteBySymbol.values()];
  const symbols = [...new Set([...quoteBySymbol.keys(), ...marketCapRankBySymbol.keys()])];
  const [floats, finra] = await Promise.all([yahooFloats(session, symbols), finraLatest()]);
  const finraBySymbol = new Map(finra.rows.map((r) => [String(r.symbolCode || '').toUpperCase(), r]));

  const buildCandidates = (list, strictYahoo = true) => {
  const out = [];
  for (const q of list) {
    const symbol = String(q.symbol || '').toUpperCase();
    const f = floats.get(symbol);
    const s = finraBySymbol.get(symbol) || finraBySymbol.get(symbol.replace('-', '/')) || finraBySymbol.get(symbol.replace('-', ''));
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
    // 大價股組：結算後冇拆股就直接用FINRA原數，唔因Yahoo sharesShort
    // 個別錯誤（如BAC寫423股）剔除；有拆股先必須同Yahoo調整數吻合。
    const effectiveRatio = splitAction && basisOk ? shareBasisRatio : 1;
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
      marketCapRank: marketCapRankBySymbol.get(symbol) ?? null,
      // sharesShort 係同分母同口徑嘅調整後股數；FINRA 原數另存審計。
      sharesShort: splitAction && basisOk ? yahooSharesShort : finraSharesShort,
      finraSharesShort,
      yahooSharesShort,
      yahooShortDate: yahooDate,
      previousSharesShort: num(s?.previousShortPositionQuantity)
        ? Math.round(num(s.previousShortPositionQuantity) / effectiveRatio)
        : null,
      changePercent: num(s?.changePercent),
      averageDailyVolume: num(s?.averageDailyVolumeQuantity)
        ? Math.round(num(s.averageDailyVolumeQuantity) / effectiveRatio)
        : null,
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
    else if (strictYahoo && (!yahooSharesShort || yahooDate !== finra.settlementDate)) base.excludedReason = 'Yahoo 沽空股數日期同 FINRA 結算日唔同';
    else if ((strictYahoo || splitAction) && !basisOk) base.excludedReason = '沽空股數拆股／ADR 口徑不一致';
    else if (price && marketCap && Math.abs(marketCap / (price * base.sharesOutstanding) - 1) > 0.1) {
      base.excludedReason = '已發行股數同市值口徑不一致';
    } else if (strictYahoo && base.floatShares && base.floatShares > base.sharesOutstanding * 1.05) {
      base.excludedReason = '流通股大過已發行股數，疑似分母錯誤';
    } else if (num(s?.averageDailyVolumeQuantity) !== null && num(s.averageDailyVolumeQuantity) / effectiveRatio < 100000) {
      base.excludedReason = '平均成交量 <100,000';
    }
    base.shortPercentFloat = base.sharesShort && base.floatShares
      ? Math.round((base.sharesShort / base.floatShares) * 10000) / 100
      : null;
    base.shortPercentOutstanding = base.sharesShort && base.sharesOutstanding
      ? Math.round((base.sharesShort / base.sharesOutstanding) * 10000) / 100
      : null;
    base.previousShortPercentOutstanding = base.previousSharesShort && base.sharesOutstanding
      ? Math.round((base.previousSharesShort / base.sharesOutstanding) * 10000) / 100
      : null;
    base.shortPercentPointIncrease = base.shortPercentOutstanding !== null && base.previousShortPercentOutstanding !== null
      ? Math.round((base.shortPercentOutstanding - base.previousShortPercentOutstanding) * 100) / 100
      : null;
    if (!base.excludedReason && base.shortPercentOutstanding > 100) {
      base.excludedReason = '沽空佔已發行股數 >100%，疑似分母不一致';
    }
    out.push(base);
  }
  return out;
  };
  const candidates = buildCandidates(quotes);
  const largeCapCandidates = buildCandidates(byMarketCap, false);

  const ranked = rankShortInterest(candidates, largeCapCandidates);
  if (ranked.topByOutstanding.length < 3) {
    throw new Error(`合格候選不足：top=${ranked.topByOutstanding.length}`);
  }
  if (byMarketCap.length < 50 || ranked.largeCapValidCount < 25) {
    throw new Error(`市值頭50大有效候選不足：quotes=${byMarketCap.length} valid=${ranked.largeCapValidCount}`);
  }
  const payload = {
    status: 'ok',
    displayOnly: true,
    updatedAt: new Date().toISOString(),
    finraSettlementDate: finra.settlementDate,
    candidatePool: `Yahoo screener 按沽空佔流通股同佔已發行股數各頭100隻合併 ${quotes.length} 隻（美國上市、3個月平均成交股數>=100,000只作流動性門檻、市值>=US$50m），用拆股調整後沽空股數 ÷ 已發行股數重新計百分比`,
    balancedMethod: `市值頭50大之中（有效 ${ranked.largeCapValidCount} 隻，唔同頭三名重複）；突增門檻：FINRA今期沽空股數較上期增幅>=${LARGE_CAP_SURGE.minChangePercent}% 而且沽空佔已發行股數上升>=${LARGE_CAP_SURGE.minPercentagePointIncrease}個百分點，符合 ${ranked.balancedPoolSize} 隻，冇符合就唔硬湊；綜合分 = 最新成交額（美元金額，唔係成交股數）百分位排名×50% + 沽空增幅百分位排名×25% + 沽空佔已發行股數%百分位排名×25%（百分位以市值頭50大有效池計）`,
    balancedThreshold: ranked.balancedThreshold,
    balancedPoolSize: ranked.balancedPoolSize,
    largeCapCandidateCount: byMarketCap.length,
    largeCapValidCount: ranked.largeCapValidCount,
    largeCapExcluded: largeCapCandidates.filter((c) => c.excludedReason).map((c) => ({ symbol: c.symbol, marketCapRank: c.marketCapRank, reason: c.excludedReason, finraSharesShort: c.finraSharesShort, yahooSharesShort: c.yahooSharesShort, yahooShortDate: c.yahooShortDate, floatShares: c.floatShares, sharesOutstanding: c.sharesOutstanding })),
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
  console.log(`[沽空] FINRA 結算 ${finra.settlementDate}；頭三 ${ranked.topByOutstanding.map((c) => `${c.symbol} ${c.shortPercentOutstanding}%`).join('、')}；市值頭50大突增 ${ranked.balanced.length ? ranked.balanced.map((c) => `#${c.marketCapRank} ${c.symbol} 沽空${c.shortPercentOutstanding}% 較上期${c.changePercent}% 成交額$${Math.round(c.dollarVolume)}`).join('、') : '冇符合'}；剔除 ${payload.excludedCount} 隻`);
  return payload;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  bakeShortInterest().catch((err) => {
    console.error(`[沽空] 更新失敗，保留舊檔：${err?.message || err}`);
    process.exit(1);
  });
}
