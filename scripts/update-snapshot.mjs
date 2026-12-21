/**
 * ============================================================================
 * 오늘의 시총 - 서버리스(GitHub Actions) 하루 1회 자동 갱신 스크립트
 * - 외부 npm 패키지 설치 불필요 (Node.js 20+ 내장 fetch 사용)
 * - 수집 대상:
 *   1) 원/달러 환율 (Yahoo Finance KRW=X / open.er-api.com 폴백)
 *   2) 한국 지수 (코스피·코스닥) 및 한국 시총 TOP 100 (네이버 증권 모바일 API)
 *   3) 미국 3대 지수 (S&P 500·나스닥·다우, Yahoo Finance Chart API)
 *   4) 전세계 시총 TOP 100 (CompaniesMarketCap CSV + HTML 등락률 보완)
 * - 어떤 항목이 일시적으로 실패해도 기존 snapshot.json 값을 유지해 무중단 보장
 * ============================================================================
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const OUTPUT_PATH = path.resolve(process.cwd(), 'snapshot.json');

const DEFAULT_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Accept-Language': 'ko-KR,ko;q=0.9,en-US;q=0.8,en;q=0.7',
};

/** KST(한국표준시) YYYY-MM-DD 날짜 키 생성 */
function getKstDateKey() {
  const kst = new Date(Date.now() + 9 * 60 * 60 * 1000);
  const y = kst.getUTCFullYear();
  const m = String(kst.getUTCMonth() + 1).padStart(2, '0');
  const d = String(kst.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/** 안전한 JSON fetch 래퍼 */
async function fetchJson(url, extraHeaders = {}) {
  const res = await fetch(url, {
    headers: { ...DEFAULT_HEADERS, Accept: 'application/json', ...extraHeaders },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.json();
}

/** 안전한 Text fetch 래퍼 */
async function fetchText(url, extraHeaders = {}) {
  const res = await fetch(url, {
    headers: { ...DEFAULT_HEADERS, ...extraHeaders },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.text();
}

/** 콤마 문자열을 숫자로 안전 변환 */
function toNum(val, fallback = 0) {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'string') {
    const cleaned = val.replace(/,/g, '').replace(/%/g, '').trim();
    const n = Number(cleaned);
    return Number.isFinite(n) ? n : fallback;
  }
  return fallback;
}

/** 기존 snapshot.json 로드 (실패 시 null) */
async function loadPreviousSnapshot() {
  try {
    const raw = await fs.readFile(OUTPUT_PATH, 'utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/**
 * 1. 원/달러 환율 수집
 */
async function fetchUsdToKrw(fallback = 1345.54) {
  try {
    const data = await fetchJson(
      'https://query1.finance.yahoo.com/v8/finance/chart/KRW=X?interval=1d&range=5d'
    );
    const price = data?.chart?.result?.[0]?.meta?.regularMarketPrice;
    if (price && Number.isFinite(price) && price > 900 && price < 2500) {
      return Number(price.toFixed(2));
    }
  } catch (err) {
    console.warn('[환율 1차 실패]', err.message);
  }

  try {
    const data = await fetchJson('https://open.er-api.com/v6/latest/USD');
    const rate = data?.rates?.KRW;
    if (rate && Number.isFinite(rate)) {
      return Number(rate.toFixed(2));
    }
  } catch (err) {
    console.warn('[환율 2차 실패]', err.message);
  }

  return fallback;
}

/**
 * 2. 한국 지수 (코스피 / 코스닥) 수집 - 네이버 증권 모바일 API
 */
async function fetchKrIndex(code, name) {
  const basic = await fetchJson(`https://m.stock.naver.com/api/index/${code}/basic`);
  const priceHistory = await fetchJson(`https://m.stock.naver.com/api/index/${code}/price?pageSize=7&page=1`);

  const closeVal = basic.closePrice || '0';
  const compareVal = toNum(basic.compareToPreviousClosePrice, 0);
  const pctVal = toNum(basic.fluctuationsRatio, 0);
  const sign = compareVal > 0 ? '+' : '';

  const points = Array.isArray(priceHistory) && priceHistory.length >= 2
    ? priceHistory
        .slice(0, 7)
        .reverse()
        .map((row) => toNum(row.closePrice, 0))
        .filter((n) => n > 0)
    : [toNum(closeVal, 100), toNum(closeVal, 100)];

  return {
    id: code,
    name,
    sub: code,
    value: closeVal,
    diff: `${sign}${compareVal.toFixed(2)}`,
    pct: Number(pctVal.toFixed(2)),
    points,
  };
}

/**
 * 3. 미국 3대 지수 (S&P 500 / 나스닥 / 다우) 수집 - Yahoo Finance Chart API
 */
async function fetchUsIndex(symbol, id, name) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1d&range=1mo`;
  const data = await fetchJson(url);
  const result = data?.chart?.result?.[0];
  if (!result) throw new Error(`No chart result for ${symbol}`);

  const meta = result.meta || {};
  const closes = (result.indicators?.quote?.[0]?.close || []).filter(
    (v) => typeof v === 'number' && Number.isFinite(v)
  );

  const current = meta.regularMarketPrice || closes[closes.length - 1] || 0;
  // range=1mo 의 chartPreviousClose는 '한 달 전 종가'라서 쓰면 안 됨 → 일봉 기준 전일 종가 사용
  const last = closes[closes.length - 1];
  const prevClose = closes.length >= 2
    ? (Math.abs(last - current) / current < 0.0005 ? closes[closes.length - 2] : last)
    : current;
  const diffVal = current - prevClose;
  const pct = prevClose > 0 ? (diffVal / prevClose) * 100 : 0;
  const points = closes.slice(-7).map((n) => Number(n.toFixed(2)));

  return {
    id,
    name,
    value: Number(current).toLocaleString('en-US', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }),
    diff: `${diffVal > 0 ? '+' : ''}${diffVal.toFixed(2)}`,
    pct: Number(pct.toFixed(2)),
    points: points.length >= 2 ? points : [current, current],
  };
}

/**
 * 한국 주요 종목 섹터 매핑 (신규 진입 종목은 기본 '코스피'/'코스닥' 업종으로 자동 분류)
 */
export const KR_SECTOR_MAP = {
  '005930': '반도체', '005935': '반도체', '000660': '반도체', '042700': '반도체', '058470': '반도체',
  '403870': '반도체', '039030': '반도체', '373220': '2차전지', '006400': '2차전지', '003670': '2차전지',
  '247540': '2차전지', '086520': '2차전지', '207940': '바이오', '068270': '바이오', '196170': '바이오',
  '000100': '바이오', '028300': '바이오', '141080': '바이오', '145020': '바이오', '214150': '바이오',
  '214450': '바이오', '087010': '바이오', '000250': '바이오', '005380': '자동차', '000270': '자동차',
  '012330': '자동차', '105560': '금융', '055550': '금융', '086790': '금융', '032830': '금융',
  '000810': '금융', '316140': '금융', '138040': '금융', '024110': '금융', '006800': '금융',
  '323410': '금융', '005830': '금융', '005940': '금융', '016360': '금융', '071050': '금융',
  '039490': '금융', '001450': '금융', '035420': 'IT·플랫폼', '035720': 'IT·플랫폼', '402340': 'IT·플랫폼',
  '018260': 'IT·플랫폼', '377300': 'IT·플랫폼', '012450': '조선·방산', '329180': '조선·방산',
  '009540': '조선·방산', '042660': '조선·방산', '010140': '조선·방산', '272210': '조선·방산',
  '047810': '조선·방산', '079550': '조선·방산', '064350': '조선·방산', '443060': '조선·방산',
  '034020': '전력·에너지', '010120': '전력·에너지', '298040': '전력·에너지', '267260': '전력·에너지',
  '015760': '전력·에너지', '096770': '전력·에너지', '010950': '전력·에너지', '009830': '전력·에너지',
  '009150': '전자·부품', '066570': '전자·부품', '011070': '전자·부품', '034220': '전자·부품',
  '028260': '지주·상사', '034730': '지주·상사', '003550': '지주·상사', '267250': '지주·상사',
  '000150': '지주·상사', '006260': '지주·상사', '078930': '지주·상사', '005490': '소재·화학',
  '010130': '소재·화학', '051910': '소재·화학', '017670': '통신', '030200': '통신', '032640': '통신',
  '011200': '운송·물류', '086280': '운송·물류', '003490': '운송·물류', '259960': '게임·엔터',
  '352820': '게임·엔터', '036570': '게임·엔터', '251270': '게임·엔터', '035900': '게임·엔터',
  '277810': '로봇·기계', '454910': '로봇·기계', '033780': '소비재·유통', '090430': '소비재·유통',
  '003230': '소비재·유통', '021240': '소비재·유통', '271560': '소비재·유통', '097950': '소비재·유통',
  '004370': '소비재·유통', '192820': '소비재·유통', '278470': '소비재·유통',
  '028050': '건설', '000720': '건설', '307950': 'IT·플랫폼', '064400': 'IT·플랫폼',
  '180640': '지주·상사', '047050': '지주·상사', '0126Z0': '바이오', '326030': '바이오',
  '128940': '바이오', '161390': '자동차', '036930': '반도체', '000500': '전력·에너지',
  '007660': '전자·부품', '005385': '자동차', '005387': '자동차', '029780': '금융',
  '000880': '지주·상사', '047040': '건설', '088980': '금융', '241560': '로봇·기계',
};

/** ETF·ETN·스팩 등 '회사'가 아닌 상품 제외 */
const FUND_NAME_RE = /^(KODEX|TIGER|RISE|KBSTAR|ACE|SOL|PLUS|HANARO|KOSEF|ARIRANG|TIMEFOLIO|KIWOOM|WON|1Q|BNK|TRUSTON|HK|UNICORN|마이다스|에셋플러스|파워|히어로즈|흥국|DAISHIN343|ITF|KoAct|VITA|FOCUS|TREX)\s|ETN|스팩/;
function isFundLike(item) {
  const type = String(item.stockEndType || '').toLowerCase();
  if (type && type !== 'stock') return true;
  return FUND_NAME_RE.test(String(item.stockName || '').trim());
}

/**
 * 4. 한국 시가총액 TOP 100 수집 (코스피 + 코스닥 통합 정렬)
 */
async function fetchKrTop100(prevKr = []) {
  const prevSectorByCode = new Map(prevKr.map((s) => [s.ticker, s.sector]));

  // ETF·ETN이 상위권을 차지하므로 넉넉히 받아온 뒤 걸러냄
  const [kospi1, kospi2, kospi3, kosdaq1] = await Promise.all([
    fetchJson('https://m.stock.naver.com/api/stocks/marketValue/KOSPI?page=1&pageSize=60'),
    fetchJson('https://m.stock.naver.com/api/stocks/marketValue/KOSPI?page=2&pageSize=60'),
    fetchJson('https://m.stock.naver.com/api/stocks/marketValue/KOSPI?page=3&pageSize=60'),
    fetchJson('https://m.stock.naver.com/api/stocks/marketValue/KOSDAQ?page=1&pageSize=60'),
  ]);

  const parseMarket = (list, marketName) =>
    (list?.stocks || []).filter((item) => !isFundLike(item)).map((item) => {
      const code = String(item.itemCode || '').trim();
      const mcapEok = Math.round(toNum(item.marketValue, 0));
      const change = Number(toNum(item.fluctuationsRatio, 0).toFixed(2));
      return {
        id: `KR_${code}`,
        name: String(item.stockName || '').trim(),
        ticker: code,
        market: marketName,
        sector: KR_SECTOR_MAP[code] || prevSectorByCode.get(code) || '기타',
        mcapEok,
        change,
      };
    });

  const merged = [
    ...parseMarket(kospi1, '코스피'),
    ...parseMarket(kospi2, '코스피'),
    ...parseMarket(kospi3, '코스피'),
    ...parseMarket(kosdaq1, '코스닥'),
  ].filter((item) => item.ticker && item.mcapEok > 0);

  // 종목코드 중복 제거 후 시가총액 내림차순 TOP 100
  const uniqueMap = new Map();
  for (const item of merged) {
    if (!uniqueMap.has(item.ticker)) uniqueMap.set(item.ticker, item);
  }

  const sorted = Array.from(uniqueMap.values())
    .sort((a, b) => b.mcapEok - a.mcapEok)
    .slice(0, 100)
    .map((item, idx) => ({ rank: idx + 1, ...item }));

  if (sorted.length < 50) {
    throw new Error(`한국 TOP 100 수집 건수 부족 (${sorted.length}건)`);
  }
  return sorted;
}

/** 국가명 영문 → { flag, country } 변환 테이블 */
const COUNTRY_MAP = {
  'United States': ['🇺🇸', '미국'],
  'USA': ['🇺🇸', '미국'],
  'South Korea': ['🇰🇷', '한국'],
  'Taiwan': ['🇹🇼', '대만'],
  'Saudi Arabia': ['🇸🇦', '사우디'],
  'China': ['🇨🇳', '중국'],
  'Hong Kong': ['🇭🇰', '홍콩'],
  'Japan': ['🇯🇵', '일본'],
  'France': ['🇫🇷', '프랑스'],
  'Germany': ['🇩🇪', '독일'],
  'United Kingdom': ['🇬🇧', '영국'],
  'UK': ['🇬🇧', '영국'],
  'Switzerland': ['🇨🇭', '스위스'],
  'Netherlands': ['🇳🇱', '네덜란드'],
  'Denmark': ['🇩🇰', '덴마크'],
  'Ireland': ['🇮🇪', '아일랜드'],
  'India': ['🇮🇳', '인도'],
  'Canada': ['🇨🇦', '캐나다'],
  'Australia': ['🇦🇺', '호주'],
  'Spain': ['🇪🇸', '스페인'],
  'Italy': ['🇮🇹', '이탈리아'],
  'Sweden': ['🇸🇪', '스웨덴'],
  'Brazil': ['🇧🇷', '브라질'],
  'Uruguay': ['🇺🇾', '우루과이'],
  'Singapore': ['🇸🇬', '싱가포르'],
  'Norway': ['🇳🇴', '노르웨이'],
  'Belgium': ['🇧🇪', '벨기에'],
  'Mexico': ['🇲🇽', '멕시코'],
  'UAE': ['🇦🇪', 'UAE'],
  'United Arab Emirates': ['🇦🇪', 'UAE'],
};

/** 전세계 TOP 100 섹터 매핑 (없으면 이전 값 → '기타') */
export const GLOBAL_SECTOR_MAP = {
  AAPL: '빅테크', GOOG: '빅테크', GOOGL: '빅테크', MSFT: '빅테크', AMZN: '빅테크', META: '빅테크',
  TCEHY: '빅테크', BABA: '빅테크',
  NVDA: '반도체', AVGO: '반도체', TSM: '반도체', MU: '반도체', '005930.KS': '반도체', AMD: '반도체',
  '000660.KS': '반도체', ASML: '반도체', '688825.SS': '반도체', INTC: '반도체', TXN: '반도체',
  AMAT: '반도체', LRCX: '반도체', ARM: '반도체', KLAC: '반도체', '2454.TW': '반도체', QCOM: '반도체',
  ANT: 'IT·소프트웨어', PLTR: 'IT·소프트웨어', PANW: 'IT·소프트웨어', ORCL: 'IT·소프트웨어',
  CRWD: 'IT·소프트웨어', IBM: 'IT·소프트웨어', SAP: 'IT·소프트웨어', SHOP: 'IT·소프트웨어', CRM: 'IT·소프트웨어',
  CSCO: 'IT·하드웨어', ANET: 'IT·하드웨어', DELL: 'IT·하드웨어', APH: 'IT·하드웨어',
  'BRK-B': '금융', JPM: '금융', V: '금융', MA: '금융', '601939.SS': '금융', '601288.SS': '금융',
  '1398.HK': '금융', '601988.SS': '금융', BAC: '금융', MS: '금융', HSBC: '금융', RY: '금융', GS: '금융',
  WFC: '금융', MUFG: '금융', AXP: '금융', 'ALV.DE': '금융', C: '금융',
  LLY: '헬스케어', JNJ: '헬스케어', ABBV: '헬스케어', 'RO.SW': '헬스케어', MRK: '헬스케어', UNH: '헬스케어',
  NVS: '헬스케어', AZN: '헬스케어', TMO: '헬스케어', AMGN: '헬스케어', GILD: '헬스케어', ABT: '헬스케어',
  NVO: '헬스케어',
  '2222.SR': '에너지', XOM: '에너지', CVX: '에너지', SHEL: '에너지', '0857.HK': '에너지', 'RELIANCE.NS': '에너지',
  WMT: '소비재·유통', COST: '소비재·유통', PG: '소비재·유통', KO: '소비재·유통', HD: '소비재·유통',
  '600519.SS': '소비재·유통', PM: '소비재·유통', 'OR.PA': '소비재·유통', 'NESN.SW': '소비재·유통',
  MCD: '소비재·유통', 'ITX.MC': '소비재·유통', 'MC.PA': '소비재·유통', PEP: '소비재·유통',
  TSLA: '자동차', TM: '자동차',
  SPCX: '산업재', GE: '산업재', RTX: '산업재', CAT: '산업재', GEV: '산업재', 'SIE.DE': '산업재',
  'IHC.AE': '산업재',
  NFLX: '통신·미디어', DIS: '통신·미디어', '0941.HK': '통신·미디어', VZ: '통신·미디어', TMUS: '통신·미디어',
  LIN: '소재', BHP: '소재',
  WELL: '부동산',
};

/** 간단한 CSV 한 줄 파서 (쌍따옴표 내 쉼표 안전 처리) */
function parseCsvLine(line) {
  const cols = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      cols.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  cols.push(cur.trim());
  return cols;
}

/**
 * CompaniesMarketCap 메인 HTML에서 티커별 일간 등락률(%) 추출
 */
async function fetchGlobalChangesMap() {
  const changeMap = new Map();
  try {
    const html = await fetchText('https://companiesmarketcap.com/');
    // 행 단위로 티커와 등락률(percentage-green / percentage-red) 매칭
    const rowRegex = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
    let match;
    while ((match = rowRegex.exec(html)) !== null) {
      const row = match[1];
      const symMatch = row.match(/class="company-code"[^>]*>([^<]+)</i);
      const pctMatch = row.match(/class="percentage-(green|red)"[^>]*>[\s\S]*?([0-9]+(?:\.[0-9]+)?)%/i);
      if (symMatch && pctMatch) {
        const ticker = symMatch[1].trim().toUpperCase();
        const isDown = pctMatch[1].toLowerCase() === 'red';
        const val = Number(pctMatch[2]);
        if (Number.isFinite(val)) {
          changeMap.set(ticker, isDown ? -val : val);
        }
      }
    }
  } catch (err) {
    console.warn('[글로벌 등락률 HTML 파싱 스킵]', err.message);
  }
  return changeMap;
}

/** 동시 실행 개수 제한 map */
async function mapLimit(list, limit, fn) {
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, list.length) }, async () => {
    while (i < list.length) {
      const item = list[i++];
      try { await fn(item); } catch { /* 개별 실패 무시 */ }
    }
  });
  await Promise.all(workers);
}

/**
 * Yahoo 일봉으로 전일 대비 등락률(%) 계산
 * - 주식(EQUITY)이 아니면 null (예: 비상장사 티커가 다른 ETF와 겹치는 경우)
 * - USD 상장 종목은 CSV 가격과 ±20% 이상 차이 나면 다른 종목으로 보고 null
 */
async function fetchYahooDailyChange(ticker, priceUsd) {
  try {
    const data = await fetchJson(
      `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ticker)}?interval=1d&range=5d`
    );
    const result = data?.chart?.result?.[0];
    const meta = result?.meta;
    if (!meta || (meta.instrumentType && meta.instrumentType !== 'EQUITY')) return null;
    const current = meta.regularMarketPrice;
    if (meta.currency === 'USD' && priceUsd > 0 && Math.abs(current - priceUsd) / priceUsd > 0.2) return null;
    const closes = (result.indicators?.quote?.[0]?.close || []).filter((v) => Number.isFinite(v));
    if (!current || closes.length < 2) return null;
    const last = closes[closes.length - 1];
    const prev = Math.abs(last - current) / current < 0.0005 ? closes[closes.length - 2] : last;
    return prev > 0 ? Number((((current - prev) / prev) * 100).toFixed(2)) : null;
  } catch {
    return null;
  }
}

/**
 * 5. 전세계 시가총액 TOP 100 수집 (CompaniesMarketCap 공식 CSV + 등락률)
 */
async function fetchGlobalTop100(prevGlobal = []) {
  const prevSectorByTicker = new Map(
    prevGlobal.filter((s) => s.sector && s.sector !== '글로벌').map((s) => [s.ticker.toUpperCase(), s.sector])
  );

  const [csvText, changeMap] = await Promise.all([
    fetchText('https://companiesmarketcap.com/?download=csv'),
    fetchGlobalChangesMap(),
  ]);

  const lines = csvText.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length < 50) {
    throw new Error(`전세계 CSV 행 부족 (${lines.length}줄)`);
  }

  // 헤더: Rank,Name,Symbol,marketcap,price (USD),country
  const items = [];
  for (let i = 1; i < lines.length && items.length < 100; i++) {
    const cols = parseCsvLine(lines[i]);
    if (cols.length < 6) continue;

    const name = cols[1];
    const ticker = cols[2].toUpperCase();
    const rawMcapUsd = toNum(cols[3], 0);
    const priceUsd = toNum(cols[4], 0);
    const rawCountry = cols[5];

    if (!name || !ticker || rawMcapUsd <= 0) continue;

    const [flag, country] = COUNTRY_MAP[rawCountry] || ['🌐', rawCountry || '글로벌'];
    const mcapB = Number((rawMcapUsd / 1e9).toFixed(1));
    items.push({
      id: `GL_${ticker}`,
      rank: items.length + 1,
      name,
      ticker,
      flag,
      country,
      sector: GLOBAL_SECTOR_MAP[ticker] || prevSectorByTicker.get(ticker) || '기타',
      mcapB,
      change: changeMap.has(ticker) ? Number(changeMap.get(ticker).toFixed(2)) : null,
      _priceUsd: priceUsd,
    });
  }

  // HTML에서 등락률을 못 찾은 종목은 Yahoo 일봉으로 보완 (비상장·티커 불일치는 null → 화면에 '–')
  const missing = items.filter((it) => it.change === null);
  await mapLimit(missing, 6, async (it) => {
    it.change = await fetchYahooDailyChange(it.ticker, it._priceUsd);
  });
  for (const it of items) delete it._priceUsd;
  console.log(`- 전세계 등락률: HTML ${changeMap.size}건, 미확보 ${items.filter((it) => it.change === null).length}건`);

  if (items.length < 50) {
    throw new Error(`전세계 TOP 100 파싱 건수 부족 (${items.length}건)`);
  }
  return items;
}

/**
 * 메인 실행부
 */
async function main() {
  const dateKey = getKstDateKey();
  const prev = await loadPreviousSnapshot();

  console.log(`[오늘의 시총] ${dateKey} 스냅샷 자동 갱신 시작...`);

  // 1) 환율
  const usdToKrw = await fetchUsdToKrw(prev?.usdToKrw || 1345.54);

  // 2) 한국 지수
  let krIndices = prev?.indices?.kr || null;
  try {
    krIndices = await Promise.all([
      fetchKrIndex('KOSPI', '코스피'),
      fetchKrIndex('KOSDAQ', '코스닥'),
    ]);
  } catch (err) {
    console.warn('[한국 지수 갱신 실패 -> 이전 값 유지]', err.message);
  }

  // 3) 미국 3대 지수
  let globalIndices = prev?.indices?.global || null;
  try {
    globalIndices = await Promise.all([
      fetchUsIndex('^GSPC', 'SP500', 'S&P 500'),
      fetchUsIndex('^IXIC', 'NASDAQ', '나스닥'),
      fetchUsIndex('^DJI', 'DOW', '다우'),
    ]);
  } catch (err) {
    console.warn('[미국 지수 갱신 실패 -> 이전 값 유지]', err.message);
  }

  // 4) 한국 TOP 100
  let krTop100 = prev?.kr || [];
  try {
    krTop100 = await fetchKrTop100(prev?.kr || []);
    console.log(`- 한국 TOP 100 갱신 완료 (1위: ${krTop100[0]?.name})`);
  } catch (err) {
    console.warn('[한국 TOP 100 갱신 실패 -> 이전 값 유지]', err.message);
  }

  // 5) 전세계 TOP 100
  let globalTop100 = prev?.global || [];
  try {
    globalTop100 = await fetchGlobalTop100(prev?.global || []);
    console.log(`- 전세계 TOP 100 갱신 완료 (1위: ${globalTop100[0]?.name})`);
  } catch (err) {
    console.warn('[전세계 TOP 100 갱신 실패 -> 이전 값 유지]', err.message);
  }

  if (!krTop100.length || !globalTop100.length) {
    throw new Error('유효한 시가총액 데이터를 확보하지 못해 snapshot.json을 덮어쓰지 않았습니다.');
  }

  const nextSnapshot = {
    dateKey,
    source: 'remote',
    usdToKrw,
    indices: {
      kr: krIndices || prev?.indices?.kr || [],
      global: globalIndices || prev?.indices?.global || [],
    },
    kr: krTop100,
    global: globalTop100,
  };

  await fs.writeFile(OUTPUT_PATH, JSON.stringify(nextSnapshot, null, 2) + '\n', 'utf8');
  console.log(`[완료] ${OUTPUT_PATH} 저장 완료 (환율: ${usdToKrw}원)`);
}

// 다른 스크립트에서 import 할 때는 실행하지 않음
if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  main().catch((err) => {
    console.error('[치명적 오류]', err);
    process.exit(1);
  });
}
