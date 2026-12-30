import Parser from 'rss-parser';
import axios, { AxiosRequestConfig, AxiosError } from 'axios';
import * as xml2js from 'xml2js';
import { RSS_FEEDS, BROWSER_HEADERS } from './config.js';
import { classifyArticle } from '../filter/classifier.js';
import { itemStore, feedStats, fetchCache, manualArticles, pruneItemStore, archiveOldArticles } from '../store/storage.js';
import { FetchResult, FeedConfig, NormalizedItem, FeedStat, RawRSSItem, RSSLink, RSSEnclosure, RSSMediaContent } from '../types/index.js';
import { playwrightFetchRSS, isCloudflareChallenge as detectCloudflare, closeBrowser, getPlaywrightStats } from './playwright-fallback.js';
import { runAllScrapers } from '../scrapers/index.js';
import { USER_AGENT_POOL, getRotatingUserAgent, buildStealthHeaders, RSS_FEED_HEADERS, SIMPLE_RSS_HEADERS } from './stealth-headers.js';
import { HostBackoff, gatedHost, isThrottleStatus, parseRetryAfter, fetchRecoveryDeadline, fetchInBatchesWithHostRetry } from './host-backoff.js';
import { summarizeFeedCoverage, coverageLine, type FeedCoverage } from './feed-coverage.js';
import { circuitBreaker, BLOCKED_COOLDOWN_MS, MAX_FAILURES_BEFORE_BLOCK, markFeedBlocked, getBlockedFeeds as _getBlockedFeeds } from './circuit-breaker.js';
import { allowedDomains, isAllowedLink as _isAllowedLink, shouldRejectUrl as _shouldRejectUrl, isFromMandatorySource as _isFromMandatorySource, shouldIncludeArticle as _shouldIncludeArticle } from './link-validation.js';

const SIMPLE_ACCEPT_DOMAINS = ['feedblitz.com'];

// Domains that commonly block automated requests - these get stealth headers
const BLOCKED_FEED_DOMAINS = [
    'connectcre.com',
    'bizjournals.com',
    'therealdeal.com',
    'freightwaves.com',
    'njbiz.com',
    'prologis.com',
    'traded.co',
    'commercialsearch.com',
    'roi-nj.com',
    'lvb.com',
    'credaily.com'
];

// Rate limiting settings
const BATCH_SIZE = 5; // Number of feeds to fetch in parallel
const BATCH_DELAY_MS = 1000; // Delay between batches (1 second)
const REQUEST_DELAY_MS = 200; // Small delay between individual requests in a batch

let lastFeedCoverage: FeedCoverage | null = null;
export function getLastFeedCoverage(): FeedCoverage | null { return lastFeedCoverage; }

// Helper to add delay
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function needsStealthHeaders(url: string): boolean {
    return BLOCKED_FEED_DOMAINS.some(domain => url.includes(domain));
}

function needsSimpleRSSHeaders(url: string): boolean {
    return SIMPLE_ACCEPT_DOMAINS.some(domain => url.includes(domain));
}

function getHeadersForFeed(feed: FeedConfig): Record<string, string> {
    if (feed.publicOnly) return { "User-Agent": "Woodmont-Industrial-News-Briefing/1.0 RSS reader", "Accept": "application/rss+xml, application/xml, text/xml" };
    const baseUrl = new URL(feed.url);
    const origin = baseUrl.origin;

    // Priority: simple RSS for content-negotiating feeds > feed-specific > stealth > RSS headers
    if (needsSimpleRSSHeaders(feed.url)) {
        // FeedBlitz and similar - use simple headers without quality values
        return {
            ...SIMPLE_RSS_HEADERS,
            "Referer": origin + "/"
        };
    }
    if (feed.headers) {
        // Use rotating stealth headers with feed-specific overrides
        return {
            ...buildStealthHeaders(feed.url),
            ...feed.headers,
            "Referer": origin + "/",
            "Origin": origin
        };
    }
    if (needsStealthHeaders(feed.url)) {
        // Use rotating stealth headers for blocked domains
        return {
            ...buildStealthHeaders(feed.url),
            "Referer": origin + "/",
            "Origin": origin
        };
    }
    // For non-problematic feeds, use RSS-specific headers
    return {
        ...RSS_FEED_HEADERS,
        "Referer": origin + "/"
    };
}

// Check if a 403 response is a Cloudflare/WAF challenge
function isCloudflareChallenge(body: string): boolean {
    const indicators = [
        'cloudflare',
        'attention required',
        'checking your browser',
        'enable javascript',
        'bot detection',
        'captcha',
        'ray id',
        'cf-browser-verification',
        'challenge-platform'
    ];
    const lower = body.toLowerCase();
    return indicators.some(indicator => lower.includes(indicator));
}

// Re-export from extracted modules for backward compatibility
export const getBlockedFeeds = _getBlockedFeeds;

// Track last fetch information
export let lastFetchInfo = {
    timestamp: new Date().toISOString(),
    totalFetched: 0,
    totalKept: 0,
    sourcesProcessed: 0,
    lastArticle: null as NormalizedItem | null,
    recentArticles: [] as NormalizedItem[]
};

export function getLastFetchInfo() {
    return lastFetchInfo;
}

// Create RSS parser instance
const rssParser = new Parser({
    timeout: 10000,
    customFields: {
        item: ['media:content', 'enclosure', 'description', 'content:encoded', 'pubDate', 'published']
    }
});

// Helper functions
function extractImage(item: RawRSSItem): string {
    if (!item) return "";
    const fields = [
        item["media:thumbnail"],
        item["media:content"],
        item.enclosure
    ].filter(Boolean) as (RSSMediaContent | RSSMediaContent[] | RSSEnclosure | RSSEnclosure[])[];
    for (const f of fields) {
        const node = Array.isArray(f) ? f[0] : f;
        if (node && (node.url || (node.$ && node.$.url))) return node.url || node.$.url || "";
    }
    const contentEncoded = item["content:encoded"];
    if (contentEncoded) {
        const content = Array.isArray(contentEncoded) ? contentEncoded[0] : contentEncoded;
        const match = content.match(/<img[^>]+src="([^"]+)"/i);
        if (match && match[1]) return match[1];
    }
    const desc = item.description;
    if (desc) {
        const description = Array.isArray(desc) ? desc[0] : desc;
        const match = description.match(/<img[^>]+src="([^"]+)"/i);
        if (match && match[1]) return match[1];
    }
    return "";
}

function stripHtmlTags(html: string): string {
    if (!html) return "";
    // Remove HTML tags but preserve content
    const cleaned = html.replace(/<[^>]*>/g, ' ');
    // Clean up extra whitespace
    return cleaned.replace(/\s+/g, ' ').trim();
}

/**
 * Safely extract text from RSS field that may be string or string[]
 */
function extractTextField(field: string | string[] | undefined): string {
    if (!field) return '';
    if (Array.isArray(field)) {
        return field[0] || '';
    }
    return field;
}

function extractLink(item: RawRSSItem): string | null {
    if (!item) return "";

    // PRIORITY 1: Feedburner original link (GlobeSt uses this for actual article URLs)
    if (item['feedburner:origLink']) {
        const origLink = Array.isArray(item['feedburner:origLink']) ? item['feedburner:origLink'][0] : item['feedburner:origLink'];
        if (origLink && typeof origLink === "string") {
            return normalizeUrl(origLink);
        }
    }

    // PRIORITY 2: RSS <link>https://...</link>
    if (Array.isArray(item.link) && typeof item.link[0] === "string") {
        return normalizeUrl(item.link[0]);
    }
    if (typeof item.link === "string") {
        return normalizeUrl(item.link);
    }

    // PRIORITY 3: Atom <link href="..."/> and <link rel="alternate">
    if (Array.isArray(item.link)) {
        for (const l of item.link) {
            if (!l) continue;
            if (typeof l === "string") return normalizeUrl(l);
            const linkObj = l as RSSLink;
            const href = linkObj.href || (linkObj.$ && linkObj.$.href);
            const rel = linkObj.rel || (linkObj.$ && linkObj.$.rel);
            if (href && (!rel || rel === "alternate")) return normalizeUrl(href);
        }
    }

    // PRIORITY 4: Handle atom:link with href
    if (item["atom:link"]) {
        const atomLinks = item["atom:link"];
        const atom = (Array.isArray(atomLinks) ? atomLinks[0] : atomLinks) as RSSLink;
        const href = atom?.$?.href;
        if (typeof href === "string") return normalizeUrl(href.trim());
    }

    // PRIORITY 5: guid as permalink (RSS permalinks)
    if (item.guid) {
        const g = item.guid;
        if (typeof g === "string" && g.startsWith("http")) return normalizeUrl(g);
        if (typeof g === "object" && g._ && g._.startsWith("http")) return normalizeUrl(g._);
    }

    return null;
}

function normalizeUrl(urlStr: string): string {
    try {
        // Use URL() constructor to validate and normalize the URL
        const u = new URL(urlStr);
        // Ensure we have a proper protocol
        if (!u.protocol.startsWith('http')) {
            throw new Error('Invalid protocol');
        }
        return u.toString();
    } catch {
        // If URL parsing fails, return empty string to indicate invalid URL
        return "";
    }
}

function stripTrackingParams(urlStr: string): string {
    try {
        const u = new URL(urlStr);
        const toDelete: string[] = [];
        u.searchParams.forEach((_, key) => {
            if (key.toLowerCase().startsWith("utm_") || ["fbclid", "gclid", "mc_cid", "mc_eid"].includes(key.toLowerCase())) {
                toDelete.push(key);
            }
        });
        toDelete.forEach(k => u.searchParams.delete(k));
        u.hash = "";
        return u.toString();
    } catch {
        return urlStr;
    }
}

function computeId({ guid, canonicalUrl }: { guid?: string; canonicalUrl?: string }): string {
    let basis = guid || canonicalUrl || '';
    // Handle case where guid/canonicalUrl might be an object
    if (typeof basis !== 'string') {
        basis = String(basis);
    }
    return require('crypto').createHash('sha1').update(basis).digest('hex');
}

// Add jitter to avoid thundering herd
function addJitter(baseDelay: number, jitterFactor: number = 0.3): number {
    const jitter = baseDelay * jitterFactor * (Math.random() * 2 - 1); // +/- 30%
    return Math.max(100, baseDelay + jitter);
}

async function fetchWithRetry<T>(url: string, options: AxiosRequestConfig, attempts = 3): Promise<T> {
    let lastError: Error | AxiosError | undefined;
    for (let i = 0; i < attempts; i++) {
        try {
            const response = await axios.get<T>(url, options);
            return response.data;
        } catch (err) {
            lastError = err as AxiosError;
            const axiosErr = err as AxiosError;
            const status = axiosErr.response?.status;

            // For 403, try with different headers on retry
            if (status === 403 && i < attempts - 1) {
                console.log(`🔄 [Retry] 403 on ${url}, retrying with different UA (attempt ${i + 2}/${attempts})...`);
                // Use a different user agent on retry
                const newUA = USER_AGENT_POOL[(Math.floor(Math.random() * USER_AGENT_POOL.length))];
                options.headers = {
                    ...options.headers,
                    'User-Agent': newUA
                };
                // Exponential backoff with jitter for 403
                const backoffDelay = addJitter(2000 * Math.pow(2, i));
                await new Promise(res => setTimeout(res, backoffDelay));
                continue;
            }

            // For other 4xx (except 429), don't retry
            if (status && status >= 400 && status < 500 && status !== 429) {
                throw err;
            }

            // For 429 (rate limit), use longer backoff
            if (status === 429) {
                const retryAfter = axiosErr.response?.headers?.['retry-after'];
                const backoffDelay = retryAfter ? parseInt(retryAfter) * 1000 : addJitter(5000 * Math.pow(2, i));
                console.log(`⏳ [Rate Limited] ${url}, waiting ${backoffDelay}ms before retry...`);
                await new Promise(res => setTimeout(res, backoffDelay));
                continue;
            }

            // For timeouts or 5xx, retry with exponential backoff + jitter
            const backoffDelay = addJitter(500 * Math.pow(2, i));
            await new Promise(res => setTimeout(res, backoffDelay));
        }
    }
    throw lastError;
}

function classifyAccess(status: number, contentType?: string, bodySample = ""): string {
    if (!status) return "unknown";
    if (status === 401 || status === 402 || status === 403) return "blocked";
    if (status === 404) return "blocked";
    if (contentType && !contentType.includes("text/html")) return "unknown";
    const lower = bodySample.toLowerCase();
    if (lower.includes("subscribe") || lower.includes("paywall")) return "paywalled";
    return "ok";
}

async function validateLink(link: string): Promise<{ ok: boolean; status: number; access: string }> {
    if (!link) return { ok: false, status: 0, access: "unknown" };
    if (!isAllowedLink(link)) return { ok: false, status: 0, access: "blocked" };
    try {
        const resp = await axios.get(link, {
            maxRedirects: 3,
            timeout: 5000,
            responseType: 'arraybuffer',
            maxContentLength: 32768,
            validateStatus: (s: number) => s >= 200 && s < 500
        });
        const contentType = resp.headers['content-type'] || "";
        const bodySample = resp.data ? resp.data.toString('utf8', 0, Math.min(resp.data.length, 2048)) : "";
        const access = classifyAccess(resp.status, contentType, bodySample);
        const ok = resp.status >= 200 && resp.status < 400 && access !== "paywalled" && access !== "blocked";
        return { ok, status: resp.status, access };
    } catch (err) {
        const axiosErr = err as AxiosError;
        const status = axiosErr.response?.status || 0;
        return { ok: false, status, access: "blocked" };
    }
}

export const isAllowedLink = _isAllowedLink;

// Generate a consistent fallback thumbnail based on URL hash
function generateFallbackThumbnail(url: string): string {
    if (!url) return '';
    // Create a simple hash from the URL for consistent placeholder images
    let hash = 0;
    for (let i = 0; i < url.length; i++) {
        hash = ((hash << 5) - hash) + url.charCodeAt(i);
        hash = hash & hash; // Convert to 32bit integer
    }
    const seed = Math.abs(hash).toString(36);
    return `https://picsum.photos/seed/${seed}/640/360`;
}

/**
 * Robust date parsing for RSS articles
 * Tries multiple date fields and formats, only falls back to current time as last resort
 */
function parseArticleDate(...dateValues: (string | undefined | null)[]): string {
    for (const dateVal of dateValues) {
        if (!dateVal || dateVal === '') continue;

        try {
            const parsed = new Date(dateVal);
            // Check if valid date (not NaN and reasonable year)
            if (!isNaN(parsed.getTime()) && parsed.getFullYear() >= 2000 && parsed.getFullYear() <= 2100) {
                return parsed.toISOString();
            }
        } catch {
            // Try next value
        }
    }

    // Only use current time as absolute last resort - log this so we can diagnose
    console.warn(`[Date Parse] Could not parse any date from values: ${dateValues.filter(Boolean).join(', ')} - using current time`);
    return new Date().toISOString();
}

export const isFromMandatorySource = _isFromMandatorySource;
export const shouldRejectUrl = _shouldRejectUrl;
const shouldIncludeArticle = _shouldIncludeArticle;

// Improved fetch function using axios + rss-parser (for header support)
async function fetchRSSFeedImproved(feed: FeedConfig, backoff: HostBackoff): Promise<FetchResult> {
    const start = Date.now();
    const cb = circuitBreaker.get(feed.url) || { failureCount: 0, blockedUntil: 0 };

    // Check if feed is blocked (24-hour cooldown)
    if (cb.blockedUntil > Date.now()) {
        const remainingMs = cb.blockedUntil - Date.now();
        const remainingHrs = Math.round(remainingMs / (60 * 60 * 1000) * 10) / 10;
        console.log(`⏸️ [${feed.name}] Skipping - blocked for ${remainingHrs} more hours (${cb.lastError || 'previous failures'})`);
        const oldArticles = Array.from(itemStore.values()).filter(i => i.source === feed.name);
        return {
            status: 'error',
            articles: oldArticles,
            error: { type: 'circuit_breaker', message: `Feed blocked for ${remainingHrs}h: ${cb.lastError || 'repeated failures'}`, httpStatus: 0 },
            meta: { feed: feed.name, fetchedRaw: 0, kept: oldArticles.length, filteredOut: 0, durationMs: Date.now() - start }
        };
    }

    // Throttled hosts (Google News) are gated as a unit; see host-backoff.ts.
    const gateHost = gatedHost(feed.url);
    const backoffResult = (reason: string): FetchResult => {
        const articles = Array.from(itemStore.values()).filter(i => i.source === feed.name);
        return {
            status: 'error',
            articles,
            error: { type: 'host_backoff', message: `${gateHost} backing off (${reason})` },
            meta: { feed: feed.name, fetchedRaw: 0, kept: articles.length, filteredOut: 0, durationMs: Date.now() - start }
        };
    };
    let probe = false;
    let gateReported = false;
    let deadlineSignal: AbortSignal | undefined;
    if (gateHost) {
        const decision = await backoff.acquire(gateHost);
        if (!decision.ok) return backoffResult(decision.reason ?? 'host stopped');
        probe = decision.probe;
        const remaining = backoff.deadlineMs - Date.now();
        if (remaining <= 0) {
            backoff.report(gateHost, undefined, { probe });
            return backoffResult('fetch-deadline');
        }
        deadlineSignal = AbortSignal.timeout(remaining);
    }

    try {
        pruneItemStore();

        // ============================================
        // STEP 1: Fetch XML with axios (custom headers)
        // ============================================
        const headers = getHeadersForFeed(feed);
        const timeout = feed.timeout || 15000;
        
        let xmlContent: string;
        try {
            const response = await axios.get(feed.url, {
                timeout,
                signal: deadlineSignal,
                headers,
                maxRedirects: feed.publicOnly ? 0 : 5,
                validateStatus: () => true, // Don't throw on any status
                responseType: 'text'
            });

            // DIAGNOSTIC LOGGING - capture full request/response details
            const finalUrl = response.request?.res?.responseUrl || response.config?.url || feed.url;
            const diagnosticHeaders = {
                server: response.headers['server'],
                'cf-ray': response.headers['cf-ray'],
                'cf-cache-status': response.headers['cf-cache-status'],
                location: response.headers['location'],
                'content-type': response.headers['content-type'],
                'set-cookie': response.headers['set-cookie'] ? '[present]' : undefined
            };

            if (response.status >= 400 || feed.url.includes('connectcre') || feed.url.includes('feedblitz')) {
                console.log(`\n🔍 DIAGNOSTIC [${feed.name}]:`);
                console.log(`   Request URL: ${feed.url}`);
                console.log(`   Final URL (after redirects): ${finalUrl}`);
                console.log(`   Status: ${response.status} ${response.statusText}`);
                console.log(`   Response Headers:`, JSON.stringify(diagnosticHeaders, null, 2));
                console.log(`   Request Headers Sent:`, JSON.stringify(headers, null, 2));
                console.log(`   Body (first 300 chars): ${String(response.data).slice(0, 300)}`);
                console.log(`   Followed redirects: ${feed.url !== finalUrl ? 'YES' : 'NO'}`);
            }

            if (gateHost) {
                gateReported = true;
                backoff.report(gateHost, response.status, {
                    probe,
                    retryAfterMs: parseRetryAfter(response.headers['retry-after'], Date.now()),
                });
                if (isThrottleStatus(response.status)) {
                    // The host is throttling, not this feed: leave the per-feed circuit breaker
                    // alone so the retry pass can fetch it once the host recovers.
                    console.log(`⏳ [${feed.name}] ${gateHost} returned HTTP ${response.status}${probe ? ' (probe)' : ''}`);
                    const oldArticles = Array.from(itemStore.values()).filter(i => i.source === feed.name);
                    return {
                        status: 'error',
                        articles: oldArticles,
                        error: { type: 'throttled', message: `HTTP ${response.status}`, httpStatus: response.status },
                        meta: { feed: feed.name, fetchedRaw: 0, kept: oldArticles.length, filteredOut: 0, durationMs: Date.now() - start }
                    };
                }
            }

            // Handle HTTP errors
            // Public-only feeds never retry a denied/redirected request with
            // another identity or browser. Keep saved articles and show the failure.
            if (feed.publicOnly && (response.status < 200 || response.status >= 300)) {
                const oldArticles = Array.from(itemStore.values()).filter(i => i.source === feed.name);
                markFeedBlocked(feed.url, 'Public feed returned HTTP ' + response.status);
                return {
                    status: 'error', articles: oldArticles,
                    error: { type: 'blocked', message: 'Public feed HTTP ' + response.status, httpStatus: response.status },
                    meta: { feed: feed.name, fetchedRaw: 0, kept: oldArticles.length, filteredOut: 0, durationMs: Date.now() - start }
                };
            }
            // An explicit refusal from a gated host must not start requests outside the gate.
            if (gateHost && response.status === 403) {
                return {
                    ...backoffResult('HTTP 403'),
                    error: { type: 'blocked', message: '403 Forbidden', httpStatus: 403 },
                };
            }
            if (response.status === 403) {
                const bodyPreview = String(response.data).slice(0, 500);
                const fullBody = String(response.data);
                console.log(`🔒 [${feed.name}] 403 Forbidden - Body preview: ${bodyPreview.slice(0, 250)}`);

                // SPECIAL CASE: Some feeds return 403 but still provide RSS content (anti-bot measure)
                // Check if the response body is actually valid RSS despite the 403 status
                const hasXmlDecl = fullBody.includes('<?xml');
                const hasRss = fullBody.includes('<rss');
                const hasFeed = fullBody.includes('<feed');
                const hasChannel = fullBody.includes('<channel');

                console.log(`🔍 [${feed.name}] Body analysis: xml=${hasXmlDecl}, rss=${hasRss}, feed=${hasFeed}, channel=${hasChannel}, length=${fullBody.length}`);

                if (hasXmlDecl && (hasRss || hasFeed || hasChannel)) {
                    console.log(`📰 [${feed.name}] 403 but body contains RSS - treating as valid feed`);
                    xmlContent = fullBody;
                    // Continue to parse the XML content below
                }
                // First, try retrying with different headers before falling back to Playwright
                else {
                    let retrySuccess = false;

                    // Try up to 2 retries with different User-Agents
                    for (let retryAttempt = 0; retryAttempt < 2 && !retrySuccess; retryAttempt++) {
                        const alternativeUA = USER_AGENT_POOL[Math.floor(Math.random() * USER_AGENT_POOL.length)];
                        console.log(`🔄 [${feed.name}] Retry ${retryAttempt + 1}/2 with different UA: ${alternativeUA.substring(0, 50)}...`);

                        // Wait with exponential backoff + jitter
                        await new Promise(res => setTimeout(res, addJitter(1500 * Math.pow(2, retryAttempt))));

                        try {
                            const retryResponse = await axios.get(feed.url, {
                                timeout,
                                headers: {
                                    ...buildStealthHeaders(feed.url + retryAttempt), // Different seed for different UA
                                    'User-Agent': alternativeUA,
                                    'Referer': new URL(feed.url).origin + '/',
                                    'Origin': new URL(feed.url).origin
                                },
                                maxRedirects: 5,
                                validateStatus: () => true,
                                responseType: 'text'
                            });

                            if (retryResponse.status === 200) {
                                const retryBody = String(retryResponse.data);
                                if (retryBody.includes('<?xml') || retryBody.includes('<rss') || retryBody.includes('<feed')) {
                                    console.log(`✅ [${feed.name}] Retry succeeded with different UA!`);
                                    xmlContent = retryBody;
                                    retrySuccess = true;
                                }
                            }
                        } catch (retryErr) {
                            console.log(`⚠️ [${feed.name}] Retry ${retryAttempt + 1} failed: ${(retryErr as Error).message}`);
                        }
                    }

                    if (!retrySuccess) {
                        // Check if it's Cloudflare challenge - try Playwright fallback
                        if (detectCloudflare(bodyPreview, 403)) {
                            console.log(`🎭 [${feed.name}] Cloudflare detected - attempting Playwright fallback...`);

                            const playwrightResult = await playwrightFetchRSS(feed.url, {
                                status: response.status,
                                body: bodyPreview
                            });

                            if (playwrightResult.success && playwrightResult.content) {
                                console.log(`✅ [${feed.name}] Playwright fallback succeeded${playwrightResult.fromCache ? ' (from cache)' : ''}`);
                                xmlContent = playwrightResult.content;
                                // Continue to parse the XML content below
                            } else {
                                console.log(`❌ [${feed.name}] Playwright fallback failed: ${playwrightResult.error}`);
                                markFeedBlocked(feed.url, `Cloudflare challenge - Playwright failed: ${playwrightResult.error}`, bodyPreview);

                                const oldArticles = Array.from(itemStore.values()).filter(i => i.source === feed.name);
                                return {
                                    status: 'error',
                                    articles: oldArticles,
                                    error: { type: 'blocked', message: 'Cloudflare challenge - Playwright failed', httpStatus: 403 },
                                    meta: { feed: feed.name, fetchedRaw: 0, kept: oldArticles.length, filteredOut: 0, durationMs: Date.now() - start }
                                };
                            }
                        } else {
                            // Not Cloudflare - try Playwright anyway as last resort
                            console.log(`🎭 [${feed.name}] 403 without Cloudflare indicators - trying Playwright as last resort...`);

                            const playwrightResult = await playwrightFetchRSS(feed.url, {
                                status: response.status,
                                body: bodyPreview
                            });

                            if (playwrightResult.success && playwrightResult.content) {
                                console.log(`✅ [${feed.name}] Playwright last resort succeeded${playwrightResult.fromCache ? ' (from cache)' : ''}`);
                                xmlContent = playwrightResult.content;
                                // Continue to parse the XML content below
                            } else {
                                // Regular 403 - block the feed
                                markFeedBlocked(feed.url, '403 Forbidden - feed likely blocks automated access', bodyPreview);

                                const oldArticles = Array.from(itemStore.values()).filter(i => i.source === feed.name);
                                return {
                                    status: 'error',
                                    articles: oldArticles,
                                    error: { type: 'blocked', message: '403 Forbidden', httpStatus: 403 },
                                    meta: { feed: feed.name, fetchedRaw: 0, kept: oldArticles.length, filteredOut: 0, durationMs: Date.now() - start }
                                };
                            }
                        }
                    }
                }
            }
            
            if (response.status === 404) {
                markFeedBlocked(feed.url, '404 Not Found - feed URL may have changed');
                const oldArticles = Array.from(itemStore.values()).filter(i => i.source === feed.name);
                return {
                    status: 'error',
                    articles: oldArticles,
                    error: { type: 'not_found', message: '404 Not Found', httpStatus: 404 },
                    meta: { feed: feed.name, fetchedRaw: 0, kept: oldArticles.length, filteredOut: 0, durationMs: Date.now() - start }
                };
            }
            
            if (response.status >= 400) {
                throw new Error(`HTTP ${response.status}`);
            }
            
            // Check if response is HTML (common when blocked)
            const contentType = response.headers['content-type'] || '';
            const bodyStart = String(response.data).trim().slice(0, 100).toLowerCase();
            
            if ((contentType.includes('text/html') && !contentType.includes('xml')) || 
                bodyStart.startsWith('<!doctype') || 
                bodyStart.startsWith('<html')) {
                console.log(`⚠️ [${feed.name}] Received HTML instead of RSS/XML - may be blocked`);
                markFeedBlocked(feed.url, 'HTML response instead of RSS - likely blocked or feed URL changed');
                const oldArticles = Array.from(itemStore.values()).filter(i => i.source === feed.name);
                return {
                    status: 'error',
                    articles: oldArticles,
                    error: { type: 'blocked', message: 'HTML response instead of RSS', httpStatus: response.status },
                    meta: { feed: feed.name, fetchedRaw: 0, kept: oldArticles.length, filteredOut: 0, durationMs: Date.now() - start }
                };
            }
            
            xmlContent = response.data;
            
        } catch (axiosError) {
            const err = axiosError as AxiosError;
            // A network error says nothing about throttling, but it must free a probe slot.
            if (gateHost && !gateReported) backoff.report(gateHost, undefined, { probe });
            if (deadlineSignal?.aborted) return backoffResult('fetch-deadline');
            if (err.code === 'ECONNABORTED' || err.message.includes('timeout')) {
                throw new Error(`Request timed out after ${timeout}ms`);
            }
            throw err;
        }
        
        // ============================================
        // STEP 2: Parse XML with rss-parser
        // ============================================
        const parsed = await rssParser.parseString(xmlContent);
        const items: NormalizedItem[] = [];

        for (const item of parsed.items) {
            try {
                const extractedLink = extractLink(item) || item.link || item.guid || '';
                const normalizedLink = normalizeUrl(extractedLink);
                
                // Skip if we can't get a valid link
                if (!normalizedLink) {
                    console.warn(`[${feed.name}] Skipping item with no valid link: ${item.title}`);
                    continue;
                }
                
                // Extract author - handle various formats
                let authorName = '';
                if (item.creator) {
                    authorName = typeof item.creator === 'string' ? item.creator : 
                                 (Array.isArray(item.creator) ? item.creator[0] : '');
                } else if (item.author) {
                    authorName = typeof item.author === 'string' ? item.author :
                                 (typeof item.author === 'object' && item.author.name) ? item.author.name : '';
                }
                
                // Extract image with fallback
                const imageUrl = extractImageFromItem(item) || generateFallbackThumbnail(normalizedLink);
                
                // Extract website domain for source attribution
                let websiteDomain = '';
                try {
                    const urlObj = new URL(normalizedLink);
                    websiteDomain = urlObj.hostname.replace(/^www\./, '');
                } catch { websiteDomain = ''; }
                
                // Robust date parsing - check multiple fields and formats
                const explicitDate = [item.isoDate, item.pubDate, item.published, item.date].find(value =>
                    typeof value === 'string' && Number.isFinite(Date.parse(value)) && Date.parse(value) <= Date.now()
                    && new Date(value).getUTCFullYear() >= 2000);
                if (feed.publicOnly && !explicitDate) continue;
                const parsedDate = feed.publicOnly ? new Date(explicitDate!).toISOString()
                    : parseArticleDate(item.isoDate, item.pubDate, item.published, item.date);

                // Debug: log first item's description fields for each feed
                if (items.length === 0) {
                    const extractedDesc = stripHtmlTags(
                        item.contentSnippet ||
                        item.content ||
                        extractTextField(item.description) ||
                        extractTextField(item['content:encoded']) ||
                        ''
                    );
                    console.log(`[DESC DEBUG ${feed.name}] First item:`, {
                        title: (item.title || '').substring(0, 40),
                        extractedDescLen: extractedDesc.length,
                        extractedDescPreview: extractedDesc.substring(0, 80),
                        hasContentSnippet: !!item.contentSnippet,
                        contentSnippetPreview: (item.contentSnippet || '').substring(0, 80)
                    });
                }

                const normalized: NormalizedItem = {
                    id: computeId({ guid: item.guid, canonicalUrl: normalizedLink }),
                    guid: item.guid || '',
                    canonicalUrl: normalizedLink,
                    title: item.title || '',
                    link: normalizedLink,
                    source: feed.name,
                    publisher: websiteDomain || feed.name,
                    regions: [feed.region || 'US'],
                    pubDate: parsedDate,
                    description: stripHtmlTags(
                        item.contentSnippet ||
                        item.content ||
                        extractTextField(item.description) ||
                        extractTextField(item['content:encoded']) ||
                        ''
                    ),
                    author: authorName,
                    image: imageUrl,
                    thumbnailUrl: imageUrl,
                    access: 'public',
                    status: 200,
                    fetchedAt: new Date().toISOString(),
                    topics: item.categories || [],
                    category: Array.isArray(item.categories)
                        ? item.categories.map(c => typeof c === 'string' ? c : c?._ || c?.name || '').filter(Boolean).join(', ')
                        : '',
                    tier: 'C',
                    score: 0
                };

                // Apply classification (async)
                const classification = await classifyArticle(
                    normalized.title,
                    normalized.description,
                    normalized.link,
                    normalized.source,
                    feed.type
                );
                normalized.tier = classification.tier || 'C';
                normalized.score = classification.score;
                normalized.category = classification.category; // Save the category

                // Only keep relevant articles (Tier A or B)
                if (normalized.tier !== 'C') {
                    items.push(normalized);
                }
            } catch (e) {
                console.error(`Error normalizing item from ${feed.name}:`, e);
            }
        }

        // Update circuit breaker on success
        if (cb.failureCount > 0) {
            cb.failureCount = 0;
            cb.blockedUntil = 0;
            circuitBreaker.set(feed.url, cb);
        }

        // Update feed stats
        feedStats.set(feed.url, {
            lastFetch: new Date().toISOString(),
            lastSuccess: new Date().toISOString(),
            lastError: null,
            itemsFetched: items.length
        });

        // Store items
        for (const item of items) {
            itemStore.set(item.id, item);
        }

        return {
            status: 'ok',
            articles: items,
            meta: {
                feed: feed.name,
                fetchedRaw: parsed.items.length,
                kept: items.length,
                filteredOut: parsed.items.length - items.length,
                durationMs: Date.now() - start
            }
        };

    } catch (error) {
        const err = error as Error;
        console.error(`[${feed.name}] ERROR:`, err.message);

        // Update circuit breaker on error with escalating cooldown
        cb.failureCount++;
        cb.lastError = err.message;
        
        if (cb.failureCount >= MAX_FAILURES_BEFORE_BLOCK) {
            // After 3 failures, block for 24 hours
            cb.blockedUntil = Date.now() + BLOCKED_COOLDOWN_MS;
            console.log(`🚫 [${feed.name}] Blocked for 24 hours after ${cb.failureCount} failures: ${err.message}`);
        } else {
            // Shorter cooldown for first few failures (30 min, 1 hour)
            const cooldownMs = 30 * 60 * 1000 * cb.failureCount;
            cb.blockedUntil = Date.now() + cooldownMs;
            console.log(`⏸️ [${feed.name}] Temporary cooldown for ${cooldownMs / 60000} minutes (failure ${cb.failureCount}/${MAX_FAILURES_BEFORE_BLOCK})`);
        }
        circuitBreaker.set(feed.url, cb);

        // Update feed stats
        feedStats.set(feed.url, {
            lastFetch: new Date().toISOString(),
            lastSuccess: null,
            lastError: err.message,
            itemsFetched: 0
        });

        // Return last good articles if available
        const oldArticles = Array.from(itemStore.values()).filter(i => i.source === feed.name);
        const axiosErr = error as AxiosError;
        return {
            status: 'error',
            articles: oldArticles,
            error: { type: 'fetch_error', message: err.message, httpStatus: axiosErr.response?.status },
            meta: { feed: feed.name, fetchedRaw: 0, kept: oldArticles.length, filteredOut: 0, durationMs: Date.now() - start }
        };
    }
}

// Helper function to extract image from rss-parser item
function extractImageFromItem(item: RawRSSItem & { content?: string }): string {
    const enclosure = item.enclosure;
    if (enclosure) {
        const enc = Array.isArray(enclosure) ? enclosure[0] : enclosure;
        if (enc?.url && enc.type?.startsWith('image/')) {
            return enc.url;
        }
    }
    const mediaContent = item['media:content'];
    if (mediaContent) {
        const mc = Array.isArray(mediaContent) ? mediaContent[0] : mediaContent;
        if (mc?.url) return mc.url;
        if (mc?.$?.url) return mc.$.url;
    }
    const mediaThumbnail = item['media:thumbnail'];
    if (mediaThumbnail) {
        const mt = Array.isArray(mediaThumbnail) ? mediaThumbnail[0] : mediaThumbnail;
        if (mt?.url) return mt.url;
        if (mt?.$?.url) return mt.$.url;
    }

    const contentEncoded = item['content:encoded'];
    const desc = item.description;
    const content = item.content ||
        (Array.isArray(contentEncoded) ? contentEncoded[0] : contentEncoded) ||
        (Array.isArray(desc) ? desc[0] : desc) || '';
    const imgMatch = content.match(/<img[^>]+src="([^"]+)"/);
    return imgMatch ? imgMatch[1] : '';
}

// Fetch articles from all feeds with rate limiting
export async function fetchAllRSSArticles(): Promise<FetchResult[]> {
    const startTime = Date.now();
    const enabledFeeds = RSS_FEEDS.filter(f => f.enabled !== false);
    const results: FetchResult[] = [];
    lastFeedCoverage = null;

    // Allow skipping RSS feeds (for scraper-only builds)
    if (process.env.SKIP_RSS === 'true') {
        console.log('[RSS] Skipping RSS feeds (SKIP_RSS=true) — scraper-only build');
    } else {

    // Fetch in batches to avoid triggering rate limits. Google News is gated as one host
    // (host-backoff.ts); feeds it throttled get one retry after it recovers.
    const backoff = new HostBackoff({ deadlineMs: fetchRecoveryDeadline(startTime) });
    const rss = await fetchInBatchesWithHostRetry(enabledFeeds, feed => fetchRSSFeedImproved(feed, backoff), {
        batchSize: BATCH_SIZE, batchDelayMs: BATCH_DELAY_MS, requestDelayMs: REQUEST_DELAY_MS,
        canRequest: feed => {
            const host = gatedHost(feed.url);
            return !host || !backoff.isStopped(host);
        },
    });
    results.push(...rss.results);
    if (rss.retried) {
        console.log(`🔁 Throttled-host retry pass: ${rss.recovered}/${rss.retried} feeds recovered`);
    }
    const feedUrls = new Map(enabledFeeds.map(f => [f.name, f.url]));
    lastFeedCoverage = summarizeFeedCoverage(rss.results, name => feedUrls.get(name), {
        recoveredOnRetry: rss.recovered,
        hostBackoff: backoff.snapshot(),
    });
    for (const h of lastFeedCoverage.hostBackoff) {
        if (h.pauses || h.skipped) {
            console.log(`⏸️ Host backoff ${h.host}: ${h.throttled} throttled, ${h.pauses} pause(s), resumed ${h.resumed}×, waited ${Math.round(h.waitedMs / 1000)}s, skipped ${h.skipped}${h.stopReason ? `, stopped: ${h.stopReason}` : ''}`);
        }
    }
    console.log(coverageLine(lastFeedCoverage));
    if (manualArticles.length) {
        results.unshift({
            status: 'ok',
            articles: manualArticles,
            meta: { feed: 'Manual Articles', fetchedRaw: manualArticles.length, kept: manualArticles.length, filteredOut: 0, durationMs: 0 }
        });
    }

    } // end SKIP_RSS else block

    // ============================================
    // STEP: Run web scrapers for boss-priority sources
    // ============================================
    try {
        // Build RSS result counts per domain for supplementary scraper threshold
        const rssResultCounts = new Map<string, number>();
        for (const result of results) {
            for (const article of result.articles) {
                try {
                    const domain = new URL(article.link).hostname.replace(/^www\./, '');
                    rssResultCounts.set(domain, (rssResultCounts.get(domain) || 0) + 1);
                } catch { /* skip invalid URLs */ }
            }
        }

        const scraperResults = await runAllScrapers(rssResultCounts);
        results.push(...scraperResults);

        const scraperArticleCount = scraperResults.reduce((sum, r) => sum + r.articles.length, 0);
        if (scraperArticleCount > 0) {
            console.log(`[Scrapers] Added ${scraperArticleCount} articles from web scrapers`);
        }
    } catch (scraperErr) {
        console.error('[Scrapers] Error running scrapers:', (scraperErr as Error).message);
        // Scraper failure should never break the RSS pipeline
    }

    // Clean up old articles that no longer pass current filtering
    const allCurrentItems = Array.from(itemStore.values());
    let cleanupCount = 0;

    // Archive articles older than 180 days (don't delete, just log)
    archiveOldArticles();

    // Update last fetch info
    const totalFetched = results.reduce((sum, r) => sum + r.meta.fetchedRaw, 0);
    const totalKept = results.reduce((sum, r) => sum + r.meta.kept, 0);
    const sourcesProcessed = results.length;

    // Get all current items to find the most recent one
    const allItems = Array.from(itemStore.values());
    const sortedItems = allItems.sort((a, b) =>
        new Date(b.fetchedAt || b.pubDate || 0).getTime() -
        new Date(a.fetchedAt || a.pubDate || 0).getTime()
    );

    lastFetchInfo = {
        timestamp: new Date().toISOString(),
        totalFetched,
        totalKept,
        sourcesProcessed,
        lastArticle: sortedItems[0] || null,
        recentArticles: sortedItems.slice(0, 5) // Keep track of 5 most recent
    };

    console.log(`Fetch completed: ${totalFetched} fetched, ${totalKept} kept from ${sourcesProcessed} sources`);

    // Log Playwright stats and cleanup
    try {
        const pwStats = getPlaywrightStats();
        const usedDomains = Object.entries(pwStats.rateLimits)
            .filter(([_, stats]) => stats.used > 0)
            .map(([domain, stats]) => `${domain}: ${stats.used}/${stats.used + stats.remaining}`);

        if (usedDomains.length > 0) {
            console.log(`🎭 Playwright usage today: ${usedDomains.join(', ')}`);
        }
        if (pwStats.cacheSize > 0) {
            console.log(`🗄️ Playwright cache: ${pwStats.cacheSize} cached feeds`);
        }

        // Close browser to free resources
        await closeBrowser();
    } catch (e) {
        // Playwright stats/cleanup is optional, don't fail on error
    }

    return results;
}
