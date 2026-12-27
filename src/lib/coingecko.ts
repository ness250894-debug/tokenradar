/**
 * CoinGecko API client with built-in rate limiting and caching.
 *
 * Free-tier-aware limits:
 * - Public (no key): pace conservatively below the documented 5-15 calls/minute range
 * - Demo key: 30 calls/minute
 * - We also keep a local monthly budget for demo-tier-style usage
 *
 * This client enforces:
 * - Plan-aware delay between requests
 * - Local JSON file caching (configurable TTL)
 * - Monthly call counter with auto-pause at 9,000
 */

import * as fs from "fs";
import * as path from "path";

import { sleep, Mutex } from "./shared-utils";

import { Coingecko } from "@coingecko/coingecko-typescript";
import { fetchWithRetry } from "./fetch-with-retry";
import { resolveProviderMarketTimestamp } from "./market-data-quality";
import { MONTHLY_LIMIT } from "./reporter";
import { formatErrorForLog, writeFileAtomic } from "./utils";

// ── Constants & Configuration ───────────────────────────────

const DATA_DIR = path.resolve(process.cwd(), "data");
const CACHE_DIR = path.join(DATA_DIR, "cache");
const COUNTER_FILE = path.join(CACHE_DIR, "api-counter.json");

function getRateLimitDelayMs(): number {
  const apiKey = process.env.COINGECKO_API_KEY;

  if (!apiKey) {
    return 5000; // ~12 req/min on public plan
  }

  if (apiKey.startsWith("CG-")) {
    return 2100; // ~28.5 req/min on demo plan
  }

  return 2100; // Keep pro pacing conservative because caching already reduces pressure
}

// ── SDK Initialization ────────────────────────────────────────

/** Singleton SDK client instance. */
let _client: Coingecko | null = null;

function getClient(): Coingecko {
  if (!_client) {
    const apiKey = process.env.COINGECKO_API_KEY;
    
    if (!apiKey) {
      // Public API access (no key)
      _client = new Coingecko();
    } else {
      // Determine if it's a demo or pro key based on prefix (demo keys start with CG-)
      const isDemo = apiKey.startsWith("CG-");
      _client = new Coingecko({
        demoAPIKey: isDemo ? apiKey : undefined,
        proAPIKey: !isDemo ? apiKey : undefined,
        environment: isDemo ? "demo" : "pro",
      });
    }
  }
  return _client;
}

/** Ensure cache directory exists. */
async function ensureCacheDir(): Promise<void> {
  try {
    await fs.promises.mkdir(CACHE_DIR, { recursive: true });
  } catch (error) {
    console.warn(`  [warn] Failed to ensure CoinGecko cache directory: ${formatErrorForLog(error)}`);
  }
}

/** Get current month key (e.g., "2026-03"). */
function monthKey(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
}

interface ApiCounter {
  month: string;
  count: number;
}

/** Read monthly API call counter. */
async function readCounter(): Promise<ApiCounter> {
  await ensureCacheDir();
  if (process.env.RESET_COINGECKO_COUNTER === "true") {
    return { month: monthKey(), count: 0 };
  }
  try {
    const raw = await fs.promises.readFile(COUNTER_FILE, "utf-8");
    const parsed = JSON.parse(raw) as ApiCounter;
    if (parsed.month !== monthKey()) {
      return { month: monthKey(), count: 0 };
    }
    return parsed;
  } catch {
    return { month: monthKey(), count: 0 };
  }
}

/** Increment and persist the counter. */
async function incrementCounter(): Promise<number> {
  const counter = await readCounter();
  counter.count += 1;
  await writeFileAtomic(COUNTER_FILE, JSON.stringify(counter, null, 2));
  return counter.count;
}


const cgMutex = new Mutex();
let lastRequestTime = 0;

/**
 * Internal logic to enforce monthly limits and rate-limiting delays.
 * Call this before any SDK request.
 */
async function enforceQuotas(): Promise<number> {
  return await cgMutex.runExclusive(async () => {
    await ensureCacheDir();

    // Check monthly limit
    const counter = await readCounter();
    if (counter.count >= MONTHLY_LIMIT) {
      throw new Error(
        `Monthly CoinGecko API limit reached (${counter.count}/${MONTHLY_LIMIT}). ` +
          `Resets next month. Use cached data.`
      );
    }

    // Rate limiting — enforce 2.1s between requests
    const rateLimitDelayMs = getRateLimitDelayMs();
    const elapsed = Date.now() - lastRequestTime;
    if (elapsed < rateLimitDelayMs) {
      const waitTime = rateLimitDelayMs - elapsed;
      process.stdout.write(` [rate limit: wait ${waitTime}ms...] `);
      await sleep(waitTime);
    }

    lastRequestTime = Date.now();
    return await incrementCounter();
  });
}

/**
 * Handle API responses, caching, and common error patterns.
 */
async function withCache<T>(
  cacheKey: string | undefined,
  cacheTtlMs: number,
  fetcher: () => Promise<T>
): Promise<T> {
  // Check cache first
  if (cacheKey) {
    const cacheFile = path.join(CACHE_DIR, `${cacheKey}.json`);
    let handle: fs.promises.FileHandle | undefined;
    try {
      handle = await fs.promises.open(cacheFile, "r");
      const stat = await handle.stat();
      const age = Date.now() - stat.mtimeMs;
      if (age < cacheTtlMs) {
        console.info(`  [cache hit] ${cacheKey} (age: ${Math.round(age / 60000)}min)`);
        const content = await handle.readFile("utf-8");
        return JSON.parse(content) as T;
      }
    } catch {
      // cache miss or invalid file
    } finally {
      await handle?.close().catch(() => {});
    }
  }

  // Enforce limits and perform fetch
  const currentCount = await enforceQuotas();
  const data = await fetcher();

  // Save to cache
  if (cacheKey) {
    const cacheFile = path.join(CACHE_DIR, `${cacheKey}.json`);
    await writeFileAtomic(cacheFile, JSON.stringify(data, null, 2));
    console.info(`  [cached] ${cacheKey} (call ${currentCount}/${MONTHLY_LIMIT} this month)`);
  }

  return data;
}

/**
 * Legacy wrapper for generic endpoints not yet covered by specific SDK methods.
 * @deprecated Use SDK methods directly via getClient() if possible.
 */
export async function fetchCoinGecko<T>(
  endpoint: string,
  params: Record<string, string | number> = {},
  cacheKey?: string,
  cacheTtlMs: number = 24 * 60 * 60 * 1000
): Promise<T | null> {
  return withCache(cacheKey, cacheTtlMs, async () => {
    // Build URL for raw fetch
    const url = new URL(`https://api.coingecko.com/api/v3${endpoint}`);
    for (const [key, value] of Object.entries(params)) {
      url.searchParams.set(key, String(value));
    }
    const headers: Record<string, string> = {
      Accept: "application/json",
      "User-Agent": "TokenRadar/1.0",
    };

    const apiKey = process.env.COINGECKO_API_KEY;
    if (apiKey) {
      headers[apiKey.startsWith("CG-") ? "x-cg-demo-api-key" : "x-cg-pro-api-key"] = apiKey;
    }

    console.info(`  [api/raw] GET ${url.pathname}${url.search}`);
    const response = await fetchWithRetry(url.toString(), {
      headers,
    });
    if (response.status === 404) {
      return null as T;
    }
    if (!response.ok) throw new Error(`API error: ${response.status} ${response.statusText}`);
    return (await response.json()) as T;
  });
}

// ── SDK Type Definitions (Exported for convenience) ──────────

import type { CoinGetIDResponse } from "@coingecko/coingecko-typescript/resources/coins/coins";
import type { MarketGetResponse } from "@coingecko/coingecko-typescript/resources/coins/markets";
import type { MarketChartGetResponse } from "@coingecko/coingecko-typescript/resources/coins/market-chart";
import type { GlobalGetResponse } from "@coingecko/coingecko-typescript/resources/global/global";
import type { CategoryGetResponse } from "@coingecko/coingecko-typescript/resources/coins/categories";
import type { TrendingGetResponse } from "@coingecko/coingecko-typescript/resources/search/trending";

export type { CoinGetIDResponse as CoinDetail, MarketChartGetResponse as MarketChartData, GlobalGetResponse, CategoryGetResponse, TrendingGetResponse };
export type CoinGeckoToken = MarketGetResponse[number];
type CoinGeckoTrendingBaseCoin = NonNullable<TrendingGetResponse["coins"]>[number];
type CoinGeckoTrendingSourceCoin = CoinGeckoTrendingBaseCoin & {
  id?: string;
  item?: {
    id?: string;
    name?: string;
    score?: number;
    symbol?: string;
  };
  name?: string;
  score?: number;
  symbol?: string;
};
export type CoinGeckoTrendingCoin = Omit<CoinGeckoTrendingBaseCoin, "id" | "name" | "score" | "symbol"> & {
  id: string;
  name: string;
  score: number;
  symbol: string;
};

export interface CoinCategoryMarketData {
  id?: string;
  content?: string;
  market_cap?: number;
  market_cap_change_24h?: number;
  name?: string;
  top_3_coins?: string[];
  top_3_coins_id?: string[];
  updated_at?: string;
  volume_24h?: number;
}

// The SDK's GlobalMarketData is missing many currency fields in total_market_cap and total_volume
// We override it here to ensure 'usd' and other common fields are accessible
export interface GlobalMarketStats {
  active_cryptocurrencies?: number;
  upcoming_icos?: number;
  ongoing_icos?: number;
  ended_icos?: number;
  markets?: number;
  total_market_cap?: Record<string, number>;
  total_volume?: Record<string, number>;
  market_cap_percentage?: Record<string, number>;
  market_cap_change_percentage_24h_usd?: number;
  updated_at?: number;
}

/** Augmented community data because SDK type is missing twitter_followers */
export interface CommunityStats {
  twitter_followers?: number | null;
  reddit_subscribers?: number | null;
  telegram_channel_user_count?: number | null;
}

/** Developer stats structure for coins */
export interface DeveloperStats {
  stars?: number | null;
  forks?: number | null;
  commit_count_4_weeks?: number | null;
}

/** Raw coin metadata augmenting SDK types for deprecated or omitted fields */
export interface RawCoinDetailMetadata {
  community_data?: CommunityStats | null;
  developer_data?: DeveloperStats | null;
}

/** Simplified DEX data structure from GeckoTerminal */
export interface DEXPoolData {
  id: string;
  name: string;
  priceUsd: number;
  volume24h: number;
  reserveUsd: number;
  fdvUsd: number;
  dexId: string;
  poolCreatedAt: string | null;
  priceChange24h: number;
}

/** Cleaned per-token data structure used by TokenRadar */
export interface TokenDetailData {
  id: string;
  symbol: string;
  name: string;
  imageUrl?: string;
  description: string;
  categories: string[];
  genesisDate: string | null;
  links: {
    website: string | null;
    github: string | null;
    reddit: string | null;
    explorer: string | null;
  };
  market: {
    price: number;
    marketCap: number;
    marketCapRank: number;
    volume24h: number;
    high24h: number;
    low24h: number;
    priceChange24h: number;
    priceChange7d: number;
    priceChange30d: number;
    priceChange1y: number;
    ath: number;
    athChangePercentage: number;
    athDate: string;
    atl: number;
    atlDate: string;
    circulatingSupply: number;
    totalSupply: number | null;
    maxSupply: number | null;
    fdv: number | null;
  };
  community: {
    twitterFollowers: number | null;
    redditSubscribers: number | null;
  };
  developer: {
    githubStars: number | null;
    githubForks: number | null;
    commits4Weeks: number | null;
  };
  chart30d?: MarketChartGetResponse;
  chart1y?: MarketChartGetResponse;
  lastMarketUpdate?: string;
  fetchedAt: string;
}

/**
 * Fetch full token details and price history from CoinGecko.
 * This performs 3 API calls (Details, 30d Chart, 1y Chart).
 */
export async function fetchFullTokenData(tokenId: string): Promise<TokenDetailData> {
  const client = getClient();

  // 1. Fetch detailed coin info
  const detail = await withCache(
    `coin-detail-${tokenId}`,
    3 * 24 * 60 * 60 * 1000, // 3 days (72h) to stay under 9k/month quota
    () => client.coins.getID(tokenId, {
      localization: false,
      tickers: false,
      market_data: true,
      community_data: true,
      developer_data: true,
    }) as unknown as Promise<CoinGetIDResponse>
  );

  // 2. Fetch 30-day price history
  const chart30d = await withCache(
    `chart-30d-${tokenId}`,
    72 * 60 * 60 * 1000, // 3 days (72h)
    () => client.coins.marketChart.get(tokenId, {
      vs_currency: "usd",
      days: "30",
      interval: "daily",
    }) as unknown as Promise<MarketChartGetResponse>
  );

  // 3. Fetch 365-day price history
  const chart1y = await withCache(
    `chart-1y-${tokenId}`,
    72 * 60 * 60 * 1000, // 3 days (72h)
    () => client.coins.marketChart.get(tokenId, {
      vs_currency: "usd",
      days: "365",
      interval: "daily",
    }) as unknown as Promise<MarketChartGetResponse>
  );

  // 4. Transform into clean format
  return transformCoinDetail(detail, tokenId, chart30d, chart1y);
}

/**
 * Transforms a CoinGecko coin detail response into TokenRadar's TokenDetailData format.
 */
export function transformCoinDetail(
  detail: CoinGetIDResponse,
  tokenId: string,
  chart30d?: MarketChartGetResponse,
  chart1y?: MarketChartGetResponse
): TokenDetailData {
  const rawMetadata = detail as unknown as RawCoinDetailMetadata;

  return {
    id: detail.id || tokenId,
    symbol: detail.symbol || "",
    name: detail.name || "",
    imageUrl: detail.image?.large || detail.image?.small || detail.image?.thumb || undefined,
    description: truncateDescription(detail.description?.en || ""),
    categories: detail.categories?.filter(Boolean) || [],
    genesisDate: detail.genesis_date || null,
    links: {
      website: detail.links?.homepage?.[0] || null,
      github: detail.links?.repos_url?.github?.[0] || null,
      reddit: detail.links?.subreddit_url || null,
      explorer: detail.links?.blockchain_site?.[0] || null,
    },
    market: {
      price: detail.market_data?.current_price?.usd ?? 0,
      marketCap: detail.market_data?.market_cap?.usd ?? 0,
      marketCapRank: detail.market_cap_rank ?? 999,
      volume24h: detail.market_data?.total_volume?.usd ?? 0,
      high24h: detail.market_data?.high_24h?.usd ?? 0,
      low24h: detail.market_data?.low_24h?.usd ?? 0,
      priceChange24h: detail.market_data?.price_change_percentage_24h ?? 0,
      priceChange7d: detail.market_data?.price_change_percentage_7d ?? 0,
      priceChange30d: detail.market_data?.price_change_percentage_30d ?? 0,
      priceChange1y: detail.market_data?.price_change_percentage_1y ?? 0,
      ath: detail.market_data?.ath?.usd ?? 0,
      athChangePercentage: detail.market_data?.ath_change_percentage?.usd ?? 0,
      athDate: detail.market_data?.ath_date?.usd ?? "",
      atl: detail.market_data?.atl?.usd ?? 0,
      atlDate: detail.market_data?.atl_date?.usd ?? "",
      circulatingSupply: detail.market_data?.circulating_supply ?? 0,
      totalSupply: detail.market_data?.total_supply ?? null,
      maxSupply: detail.market_data?.max_supply ?? null,
      fdv: detail.market_data?.fully_diluted_valuation?.usd ?? null,
    },
    community: {
      twitterFollowers: rawMetadata.community_data?.twitter_followers ?? null,
      redditSubscribers: rawMetadata.community_data?.reddit_subscribers ?? null,
    },
    developer: {
      githubStars: rawMetadata.developer_data?.stars ?? null,
      githubForks: rawMetadata.developer_data?.forks ?? null,
      commits4Weeks: rawMetadata.developer_data?.commit_count_4_weeks ?? null,
    },
    chart30d,
    chart1y,
    lastMarketUpdate: resolveProviderMarketTimestamp(detail.last_updated),
    fetchedAt: new Date().toISOString(),
  };
}

/** Truncate long descriptions to stay under Claude's prompt window and save space. */
function truncateDescription(text: string, maxChars: number = 3000): string {
  if (text.length <= maxChars) return text;
  return text.substring(0, maxChars) + "... [truncated]";
}

// (Interfaces CoinGeckoToken and TrendingCoinItem removed in favor of SDK types)

/**
 * Fetch tokens ranked by market cap within a given range.
 *
 * @param startRank - Start rank (inclusive), e.g., 50
 * @param endRank - End rank (inclusive), e.g., 200
 * @returns Array of token data sorted by market_cap_rank
 */
export async function fetchTokensByRank(
  startRank: number = 50,
  endRank: number = 200,
  options: { cacheTtlMs?: number; bypassCache?: boolean } = {},
): Promise<CoinGeckoToken[]> {
  const perPage = 250;
  const startPage = Math.ceil(startRank / perPage);
  const endPage = Math.ceil(endRank / perPage);
  const client = getClient();

  const pages: CoinGeckoToken[] = [];

  for (let page = startPage; page <= endPage; page++) {
    const tokens = await withCache(
      options.bypassCache ? undefined : `tokens-page-${page}`,
      options.cacheTtlMs ?? 2 * 60 * 60 * 1000,
      () => client.coins.markets.get({
        vs_currency: "usd",
        order: "market_cap_desc",
        per_page: perPage,
        page,
        sparkline: false,
        price_change_percentage: "24h,7d,30d,1y",
      }) as unknown as Promise<MarketGetResponse>
    );

    pages.push(...(tokens || []));
  }

  return pages.filter(
    (t: CoinGeckoToken) =>
      t.market_cap_rank != null &&
      t.market_cap_rank >= startRank &&
      t.market_cap_rank <= endRank
  );
}

// ── Trending Coins ────────────────────────────────────────────

/**
 * Fetch the top trending coins from CoinGecko's search/trending endpoint.
 * This is a zero-cost endpoint based on user search volume.
 */
export async function fetchTrendingCoins(): Promise<CoinGeckoTrendingCoin[]> {
  const client = getClient();
  try {
    const raw = await withCache(
      "trending-coins",
      30 * 60 * 1000, 
      () => client.search.trending.get() as unknown as Promise<TrendingGetResponse>
    );
    const coins = (raw.coins || []) as CoinGeckoTrendingSourceCoin[];

    return coins
      .flatMap((coin, index): CoinGeckoTrendingCoin[] => {
        const source = coin.item || coin;
        if (!source.id) return [];
        return [{
          ...coin,
          ...coin.item,
          id: source.id,
          name: source.name || source.id,
          score: typeof source.score === "number" ? source.score : index,
          symbol: source.symbol || "",
        }];
      })
      .sort((a, b) => a.score - b.score);
  } catch (error) {
    console.warn(`  ⚠ Failed to fetch trending coins: ${error instanceof Error ? error.message : String(error)}`);
    return [];
  }
}

/**
 * Search for a token's CoinGecko ID by its symbol or name.
 * 
 * @param query - The symbol or name to search for (e.g. "sol")
 * @returns The best matching token ID or null
 */
export async function searchTokenId(query: string): Promise<string | null> {
  const client = getClient();
  try {
    const response = await withCache(
      `search-${query}`,
      24 * 60 * 60 * 1000, // 24h cache is fine for search results
      () => client.search.get({ query })
    );

    if (response?.coins && response.coins.length > 0) {
      // Find exact symbol match first
      const exactMatch = response.coins.find(c => c.symbol?.toLowerCase() === query.toLowerCase());
      if (exactMatch) return exactMatch.id || null;
      
      // Fallback to first result
      return response.coins[0].id || null;
    }
    return null;
  } catch (error) {
    console.warn(`  ⚠ Search failed for "${query}": ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

// ── Global Market Data ────────────────────────────────────────

/**
 * Fetch global cryptocurrency market statistics.
 */
export async function fetchGlobalMarketData(): Promise<GlobalMarketStats | undefined> {
  const client = getClient();
  const response = await withCache(
    "global-market-data",
    60 * 60 * 1000, // 1 hour cache
    () => client.global.get() as unknown as Promise<GlobalGetResponse>
  );
  return response?.data as unknown as GlobalMarketStats;
}

// ── Sector / Category Data ────────────────────────────────────

/**
 * Fetch the top performing coin categories (sectors).
 */
export async function fetchTrendingCategories(limit: number = 5): Promise<CoinCategoryMarketData[]> {
  const client = getClient();
  const categories = await withCache(
    "trending-categories",
    2 * 60 * 60 * 1000, // 2 hour cache
    () => client.coins.categories.get({ order: "market_cap_change_24h_desc" }) as unknown as Promise<CoinCategoryMarketData[]>
  );
  return (categories || []).slice(0, limit);
}

// ── GeckoTerminal (On-Chain Discovery) ────────────────────────

/**
 * Search GeckoTerminal for DEX pools matching a token symbol.
 * Useful for TGE tokens that aren't on the main CoinGecko site yet.
 */
export async function searchGeckoTerminalPools(query: string): Promise<DEXPoolData[]> {
  return withCache(`gt-search-${query}`, 60 * 60 * 1000, async () => {
    const url = `https://api.geckoterminal.com/api/v2/search/pools?query=${encodeURIComponent(query)}`;

    console.info(`  [GT/api] GET ${url}`);
    const response = await fetchWithRetry(url, {
      headers: { Accept: "application/json", "User-Agent": "TokenRadar/1.0" },
    });

    if (!response.ok) {
      if (response.status === 404) return [];
      throw new Error(`GeckoTerminal error: ${response.status}`);
    }
    const json = await response.json();
    const pools = json.data || [];
    
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return pools.map((p: any) => ({
      id: p.id,
      name: p.attributes.name,
      priceUsd: parseFloat(p.attributes.base_token_price_usd || "0"),
      volume24h: parseFloat(p.attributes.volume_usd?.h24 || "0"),
      reserveUsd: parseFloat(p.attributes.reserve_in_usd || "0"),
      fdvUsd: parseFloat(p.attributes.fdv_usd || "0"),
      dexId: p.relationships?.dex?.data?.id || "unknown",
      poolCreatedAt: p.attributes.pool_created_at || null,
      priceChange24h: parseFloat(p.attributes.price_change_percentage?.h24 || "0"),
    })).sort((a: DEXPoolData, b: DEXPoolData) => b.reserveUsd - a.reserveUsd); // Sort by highest liquidity
  });
}
