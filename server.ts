import express, { Request, Response } from 'express';
import cors from 'cors';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = 3000;
const isProduction = process.env.NODE_ENV === 'production';

app.use(cors());
app.use(express.json({ limit: '10mb' }));

// ===================== Yahoo Finance + 東方財富 復權 K 線數據代理 =====================
function toYahooSymbol(cleanSym: string, rawSymbol: string): string {
  if (/^\d+$/.test(cleanSym)) {
    if (cleanSym.length <= 5) {
      // 港股代碼轉 Yahoo 格式：00700 -> 0700.HK
      const hkNum = cleanSym.replace(/^0+/, '').padStart(4, '0');
      return `${hkNum}.HK`;
    }
    if (cleanSym.startsWith('6')) return `${cleanSym}.SS`;
    return `${cleanSym}.SZ`;
  }
  if (rawSymbol.startsWith('^')) return rawSymbol;
  return cleanSym;
}

async function fetchYahooAdjKlines(
  yahooSym: string,
  klt: string,
  timeoutMs: number = 9000
): Promise<{ klines: string[]; name: string } | null> {
  // 5min 不走 Yahoo 20y
  if (klt === '1') return null;
  const interval = klt === '103' ? '1mo' : klt === '102' ? '1wk' : '1d';
  const range = '20y';
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(
    yahooSym
  )}?range=${range}&interval=${interval}&events=div,splits`;

  try {
    const resp = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0' },
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (!resp.ok) return null;
    const json: any = await resp.json();
    const res = json?.chart?.result?.[0];
    const ts: number[] = res?.timestamp || [];
    const quote = res?.indicators?.quote?.[0];
    const adjArr: (number | null)[] | undefined = res?.indicators?.adjclose?.[0]?.adjclose;
    if (!ts.length || !quote) return null;

    const klines: string[] = [];
    for (let i = 0; i < ts.length; i++) {
      const o = quote.open?.[i];
      const h = quote.high?.[i];
      const l = quote.low?.[i];
      const c = quote.close?.[i];
      const v = quote.volume?.[i] ?? 0;
      const adj = adjArr?.[i];

      if (c == null || o == null || h == null || l == null || c <= 0 || o <= 0) continue;

      // 強制優先讀取復權收盤價 (adjclose)，並按 adjclose / close 同步等比例縮放 O/H/L
      const effectiveClose = adj != null && Number.isFinite(adj) && adj > 0 ? adj : c;
      const adjRatio = effectiveClose / c;
      const adjOpen = o * adjRatio;
      const adjHigh = h * adjRatio;
      const adjLow = l * adjRatio;

      if (![adjOpen, adjHigh, adjLow, effectiveClose].every(val => Number.isFinite(val) && val > 0)) {
        continue;
      }

      const d = new Date(ts[i] * 1000).toISOString().slice(0, 10);
      klines.push(
        `${d},${adjOpen.toFixed(4)},${effectiveClose.toFixed(4)},${adjHigh.toFixed(4)},${adjLow.toFixed(4)},${Math.round(Number(v) || 0)}`
      );
    }

    if (klines.length === 0) return null;
    const name = res?.meta?.shortName || res?.meta?.symbol || yahooSym;
    return { klines: klines.slice(-5000), name };
  } catch {
    return null;
  }
}

app.get('/api/kline', async (req: Request, res: Response) => {
  try {
    const rawSymbol = String(req.query.symbol || 'TSLA').trim().toUpperCase();
    let klt = String(req.query.klt || req.query.period || '101').toLowerCase().trim();
    if (klt === 'monthly' || klt === 'month' || klt === 'm') klt = '103';
    else if (klt === 'weekly' || klt === 'week' || klt === 'w') klt = '102';
    else if (klt === '5min' || klt === '5m') klt = '1';
    else if (klt === 'daily' || klt === 'day' || klt === 'd') klt = '101';
    const cleanSym = rawSymbol.replace('.US', '').replace('.HK', '').replace('.N', '').replace('.O', '');

    // 1. 優先讀取 Yahoo Finance 復權收盤價 (adjclose) 並等比縮放開高低（完全對齊富途前復權，杜絕 15x 未拆股天價）
    const yahooSym = toYahooSymbol(cleanSym, rawSymbol);
    const yahooData = await fetchYahooAdjKlines(yahooSym, klt, 9000);
    if (yahooData && yahooData.klines.length > 0) {
      res.json({
        code: 0,
        data: yahooData.klines,
        name: yahooData.name,
        source: 'yahoo-adjclose'
      });
      return;
    }

    // 2. 東方財富 fallback：嚴格只用 fqt=1 (前復權)，嚴禁使用 fqt=2 (後復權會把最新價放大數十倍)
    const secid = /^6\d{5}$/.test(cleanSym) ? `1.${cleanSym}`
      : /^[03]\d{5}$/.test(cleanSym) ? `0.${cleanSym}`
      : /^\d+$/.test(cleanSym) ? `116.${cleanSym.padStart(5, '0')}`
      : `105.${cleanSym}`;

    const fetchForwardAdjusted = async (id: string, timeoutMs: number) => {
      try {
        const url = `https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=${id}&fields1=f1,f2,f3&fields2=f51,f52,f53,f54,f55,f56&klt=${klt}&fqt=1&end=20500101&lmt=5000`;
        const resp = await fetch(url, {
          headers: { 'User-Agent': 'Mozilla/5.0' },
          signal: AbortSignal.timeout(timeoutMs)
        });
        const json = await resp.json();
        if (json?.data?.klines && json.data.klines.length > 0) {
          return json;
        }
      } catch {
        return null;
      }
      return null;
    };

    let data = await fetchForwardAdjusted(secid, 10000);

    if (!data?.data?.klines || data.data.klines.length === 0) {
      const suffixes = ['.N', '.O', '.A', '.K'];
      for (const suffix of suffixes) {
        const tryData = await fetchForwardAdjusted(`105.${cleanSym}${suffix}`, 5000);
        if (tryData?.data?.klines && tryData.data.klines.length > 0) {
          data = tryData;
          break;
        }
      }
    }

    if (!data?.data?.klines || data.data.klines.length === 0) {
      res.status(404).json({ code: -1, msg: `未找到 ${rawSymbol} 的有效K線數據` });
      return;
    }

    res.json({
      code: 0,
      data: data.data.klines,
      name: data.data.name || rawSymbol,
      source: 'eastmoney-fqt1'
    });
  } catch (err: any) {
    console.error('K-line proxy error:', err);
    res.status(500).json({ code: -1, msg: `數據獲取失敗: ${err.message}` });
  }
});

// ===================== AI API 代理 (避免前端 CORS) =====================
app.post('/api/ai-proxy', async (req: Request, res: Response) => {
  try {
    const { url, headers, body } = req.body;
    if (!url) {
      res.status(400).json({ error: 'URL is required' });
      return;
    }

    const aiResp = await fetch(url, {
      method: 'POST',
      headers: headers || { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(45000)
    });

    const aiData = await aiResp.json();
    res.status(aiResp.status).json(aiData);
  } catch (err: any) {
    console.error('AI proxy error:', err);
    res.status(500).json({ error: `AI調用失敗: ${err.message}` });
  }
});

// ===================== 新聞 API 代理 =====================
app.get('/api/news-proxy', async (req: Request, res: Response) => {
  try {
    const symbol = String(req.query.symbol || '^GSPC');
    const limit = String(req.query.limit || '5');
    const url = `https://api.akquant.cn/v1/market/news?symbol=${symbol}&limit=${limit}`;

    try {
      const newsResp = await fetch(url, { signal: AbortSignal.timeout(8000) });
      if (newsResp.ok) {
        const newsData = await newsResp.json();
        if (newsData && newsData.code === 0 && Array.isArray(newsData.data)) {
          res.json(newsData);
          return;
        }
      }
    } catch {
      // fallback
    }

    // 外部 API 不可用時回空清單，唔編造新聞標題／時間。
    res.json({ code: 0, data: [] });
  } catch (err: any) {
    res.status(500).json({ code: -1, msg: err.message });
  }
});

// ===================== Vite 或靜態文件服務 =====================
async function startServer() {
  if (!isProduction) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa'
    });
    app.use(vite.middlewares);
  } else {
    app.use(express.static(path.resolve(__dirname, 'dist')));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.resolve(__dirname, 'dist', 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`🚀 1836.15 數律終極量化系統 running at http://0.0.0.0:${PORT}`);
  });
}

startServer();
