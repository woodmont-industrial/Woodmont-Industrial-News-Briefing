import { discoverNews } from '../shared/discovery.js';
import { reviewedNews } from './reviewed-news.js';
import { publisherCorrections } from '../shared/publisher-corrections.js';
/**
 * Static RSS build module for GitHub Pages
 * Generates RSS/JSON feeds and static HTML for deployment
 */

import * as fs from 'fs';
import * as path from 'path';
import axios, { AxiosError } from 'axios';
import { log } from '../server/logging.js';
import { fetchAllRSSArticles, isAllowedLink, shouldRejectUrl, isFromMandatorySource, getLastFeedCoverage } from '../feeds/fetcher.js';
import { coverageLine, DEGRADED_COVERAGE_LABEL } from '../feeds/feed-coverage.js';
import { isNonArticlePage } from '../feeds/link-validation.js';
import { NormalizedItem, FetchResult } from '../types/index.js';
import { RSS_FEEDS } from '../feeds/config.js';
import { filterArticlesWithAI, AIClassificationResult } from '../filter/ai-classifier.js';
import { generateDescriptions } from '../filter/description-generator.js';
import { SCRAPER_CONFIGS } from '../scrapers/scraper-config.js';
import { normalizeTitle, normalizeUrlForDedupe, extractDealSignature } from '../shared/url-utils.js';
import { meetsDealThreshold } from '../shared/deal-threshold.js';
import { TARGET_REGIONS, MAJOR_EXCLUDE_REGIONS, EXCLUDE_POLITICAL, INTERNATIONAL_EXCLUDE, INDUSTRIAL_PROPERTY_KEYWORDS, REGIONAL_SOURCES, EXCLUDE_NON_INDUSTRIAL, isStrictlyIndustrial, hasWrongPropertyType, hasStrongIndustrialOverride, isMarketingListingEvent } from '../shared/region-data.js';
import { isTargetRegion, isNotExcludedRegion, postDescriptionRegionCheck } from '../server/newsletter-filters.js';
import { DealIndex } from '../shared/edition-evidence.js';
import { isRegionalCrePersonnelMove } from '../server/newsletter-filters.js';
import { buildIndustrialDrop, buildKeepsForSectionRules, exclusionLogLine } from './industrial-gate.js';
import { reviewEditorialCandidates, stampPredictedPublish, writeEditorialFeed } from './editorial-review.js';
import { refreshListings, publicPage, BROKER_MAP } from './listing-research.js';
import { refreshBrokerInventory } from './broker-inventory.js';
import { previewBuild, type Pages } from './briefing-preview.js';
import { approvedFactUrl } from '../shared/newsletter-facts.js';
import { enrichNewsletterFacts } from './newsletter-facts.js';
import { generateRSSXML, generateRawFeed, generateFeedHealthReport } from './feed-generators.js';
import { isCompletedHeadlineDeal } from '../shared/development-signal.js';
import { writeSiteArchive } from './site-archive.js';

// =====================================================================
// og:image extraction for articles missing real thumbnails
// =====================================================================

const OG_IMAGE_TIMEOUT_MS = 8000;
const OG_IMAGE_BATCH_SIZE = 8;
// og:image sits in <head>, but some sites put 100KB+ of inline scripts ahead of it
const OG_IMAGE_SCAN_CHARS = 400_000;
// Whole enrichment step stays under this, leaving the build its time for file writes
const OG_IMAGE_BUDGET_MS = 3 * 60 * 1000;
const IMAGE_DIAGNOSTICS_DIR = path.join(process.cwd(), '.build-diagnostics');
const BROWSER_UA ='Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';

/** Why one image lookup ended the way it did; aggregated per build for diagnosis. */
interface ImageLookup {
    image: string | null;
    /** 'ok', or a failure such as 'google:no-signature', 'publisher:http-403-cloudflare', 'publisher:no-og-tag' */
    outcome: string;
    /** Publisher host once known (Google News links resolve to it), else the link's host */
    host: string;
}

const hostOf = (url: string): string => {
    try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return 'invalid-url'; }
};

/** Classify an axios failure without retrying or working around it */
function failureReason(stage: 'google' | 'publisher', err: unknown): string {
    const e = err as AxiosError;
    const status = e?.response?.status;
    if (status) {
        const headers = (e.response?.headers || {}) as Record<string, string>;
        const cloudflare = String(headers['server'] || '').toLowerCase() === 'cloudflare' || 'cf-mitigated' in headers;
        return `${stage}:http-${status}${cloudflare ? '-cloudflare' : ''}`;
    }
    if (e?.code === 'ECONNABORTED' || e?.code === 'ETIMEDOUT' || /timeout/i.test(e?.message || '')) return `${stage}:timeout`;
    if (/maxContentLength/i.test(e?.message || '')) return `${stage}:too-large`;
    return `${stage}:network-${e?.code || 'error'}`;
}

/**
 * Google News RSS links (news.google.com/rss/articles/<id>) land on a Google page, not the
 * article. Resolve them to the publisher URL the way the Google News web app does: read the
 * signature and timestamp from the article page, then ask the batchexecute endpoint.
 * On failure, returns the reason; callers keep the placeholder.
 */
async function resolveGoogleNewsUrl(url: string): Promise<{ url: string } | { reason: string }> {
    try {
        const id = new URL(url).pathname.split('/').pop();
        if (!id) return { reason: 'google:no-article-id' };
        const page = await axios.get(`https://news.google.com/articles/${id}`, {
            timeout: OG_IMAGE_TIMEOUT_MS, responseType: 'text', headers: { 'User-Agent': BROWSER_UA },
        });
        const html = String(page.data);
        const sig = html.match(/data-n-a-sg="([^"]+)"/)?.[1];
        const ts = html.match(/data-n-a-ts="([^"]+)"/)?.[1];
        if (!sig || !ts) return { reason: /consent\.google|before you continue/i.test(html) ? 'google:consent-page' : 'google:no-signature' };
        const inner = JSON.stringify(['garturlreq', [['X', 'X', ['X', 'X'], null, null, 1, 1, 'US:en', null, 1, null, null, null, null, null, 0, 1], 'X', 'X', 1, [1, 1, 1], 1, 1, null, 0, 0, null, 0], id, Number(ts), sig]);
        const resp = await axios.post('https://news.google.com/_/DotsSplashUi/data/batchexecute',
            'f.req=' + encodeURIComponent(JSON.stringify([[['Fbv4je', inner, null, 'generic']]])), {
                timeout: OG_IMAGE_TIMEOUT_MS, responseType: 'text',
                headers: { 'User-Agent': BROWSER_UA, 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
            });
        const body = String(resp.data);
        const at = body.indexOf('garturlres');
        if (at < 0) return { reason: 'google:no-url-in-response' };
        const found = body.slice(at).match(/https?:[^"\\]+/);
        return found ? { url: found[0] } : { reason: 'google:no-url-in-response' };
    } catch (err) {
        return { reason: failureReason('google', err) };
    }
}

/**
 * Check if an article has a real image (not a picsum placeholder and not empty)
 */
function hasRealImage(item: NormalizedItem): boolean {
    const img = item.image || item.thumbnailUrl || '';
    return img.length > 0 && !img.includes('picsum.photos');
}

/**
 * Fetch an article page and extract its og:image (or twitter:image) meta tag.
 * A refusal (403, challenge, timeout) is recorded, never retried or worked around.
 */
async function extractOgImage(url: string, capture: (url:string, html:string)=>void): Promise<ImageLookup> {
    let host = hostOf(url);
    if (/news\.google\./i.test(url)) {
        const resolved = await resolveGoogleNewsUrl(url);
        if ('reason' in resolved) return { image: null, outcome: resolved.reason, host: 'news.google.com' };
        url = resolved.url;
        host = hostOf(url);
    }
    try {
        const resp = await axios.get(url, {
            timeout: OG_IMAGE_TIMEOUT_MS,
            headers: {
                'User-Agent': BROWSER_UA,
                'Accept': 'text/html',
            },
            // Full article pages run 100KB-1MB; a tight cap here made every fetch fail
            maxContentLength: 3_000_000,
            responseType: 'text',
            maxRedirects: 5,
            validateStatus: (s: number) => s >= 200 && s < 400,
        });

        const html = typeof resp.data === 'string' ? resp.data.substring(0, OG_IMAGE_SCAN_CHARS) : '';
        if (/<title>\s*Just a moment|cf-browser-verification|challenge-platform/i.test(html)) {
            return { image: null, outcome: 'publisher:cloudflare-challenge', host };
        }

        const finalUrl = resp.request?.res?.responseUrl;
        if (resp.status === 200 && approvedFactUrl(url) && finalUrl && approvedFactUrl(finalUrl)
            && /text\/html/i.test(resp.headers['content-type'] || '') && !/isAccessibleForFree["']?\s*:\s*["']?false/i.test(html)) {
            capture(finalUrl,html);
        }
        // Try og:image first, then twitter:image
        const ogMatch = html.match(/<meta\s+(?:[^>]*?\s+)?(?:property|name)\s*=\s*["']og:image["'][^>]*?\s+content\s*=\s*["']([^"']+)["']/i)
            || html.match(/<meta\s+(?:[^>]*?\s+)?content\s*=\s*["']([^"']+)["'][^>]*?\s+(?:property|name)\s*=\s*["']og:image["']/i);
        const twMatch = html.match(/<meta\s+(?:[^>]*?\s+)?(?:property|name)\s*=\s*["']twitter:image["'][^>]*?\s+content\s*=\s*["']([^"']+)["']/i)
            || html.match(/<meta\s+(?:[^>]*?\s+)?content\s*=\s*["']([^"']+)["'][^>]*?\s+(?:property|name)\s*=\s*["']twitter:image["']/i);
        const candidate = ((ogMatch && ogMatch[1]) || (twMatch && twMatch[1]) || '').trim();
        if (!candidate) return { image: null, outcome: 'publisher:no-og-tag', host };
        if (!candidate.startsWith('http')) return { image: null, outcome: 'publisher:relative-image-url', host };
        return { image: candidate, outcome: 'ok', host };
    } catch (err) {
        return { image: null, outcome: failureReason('publisher', err), host };
    }
}

/**
 * Batch-fetch og:image for articles that don't have real images.
 * Processes in batches to avoid overwhelming servers.
 */
async function enrichArticleImages(items: NormalizedItem[], pages: Pages): Promise<void> {
    // Articles the briefing would publish first, then newest, so the time budget goes to tiles people see
    const priority = (item: NormalizedItem) => ((item as any)._predictedPublish === false ? 1 : 0);
    const time = (item: NormalizedItem) => new Date((item as any).pubDate || (item as any).date_published || 0).getTime() || 0;
    const needsImage = items
        .filter(item => !hasRealImage(item) && item.link && item.link.startsWith('http'))
        .sort((a, b) => priority(a) - priority(b) || time(b) - time(a));
    const deadline = Date.now() + OG_IMAGE_BUDGET_MS;
    const startedAt = Date.now();

    if (needsImage.length === 0) {
        log('info', 'og:image enrichment: all articles already have real images');
        return;
    }

    log('info', `og:image enrichment: ${needsImage.length} articles need images, fetching in batches of ${OG_IMAGE_BATCH_SIZE}`);

    const outcomes: Record<string, number> = {};
    const byHost: Record<string, { ok: number; failed: Record<string, number> }> = {};
    let attempted = 0;

    for (let i = 0; i < needsImage.length; i += OG_IMAGE_BATCH_SIZE) {
        if (Date.now() > deadline) {
            log('info', `og:image enrichment: time budget reached, ${needsImage.length - i} left for the next build`);
            break;
        }
        const batch = needsImage.slice(i, i + OG_IMAGE_BATCH_SIZE);
        await Promise.allSettled(
            batch.map(async (item) => {
                const lookup = await extractOgImage(item.link, (url,html)=>{
                    if (pages.size<32) pages.set(item.id,{url,html});
                });
                attempted++;
                outcomes[lookup.outcome] = (outcomes[lookup.outcome] || 0) + 1;
                const h = (byHost[lookup.host] ||= { ok: 0, failed: {} });
                if (lookup.image) {
                    item.image = lookup.image;
                    item.thumbnailUrl = lookup.image;
                    h.ok++;
                } else {
                    h.failed[lookup.outcome] = (h.failed[lookup.outcome] || 0) + 1;
                }
            })
        );
    }

    const found = outcomes['ok'] || 0;
    log('info', `og:image enrichment complete: ${found} found, ${attempted - found} failed (still placeholder), ${items.length - needsImage.length} already had images`);
    log('info', 'og:image failure reasons', outcomes);
    const hosts = Object.entries(byHost)
        .map(([host, h]) => ({ host, ok: h.ok, failed: Object.values(h.failed).reduce((a, b) => a + b, 0), reasons: h.failed }))
        .sort((a, b) => b.failed - a.failed || b.ok - a.ok);
    log('info', 'og:image results by publisher', { hosts: hosts.slice(0, 25) });

    // Private: written outside docs/ (the public Pages site) and gitignored. The build-only
    // workflows upload this folder as an Actions artifact. One file per build step.
    try {
        fs.mkdirSync(IMAGE_DIAGNOSTICS_DIR, { recursive: true });
        const file = `image-diagnostics-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
        fs.writeFileSync(path.join(IMAGE_DIAGNOSTICS_DIR, file), JSON.stringify({
            generatedAt: new Date().toISOString(),
            durationMs: Date.now() - startedAt,
            needed: needsImage.length, attempted, found,
            alreadyHadImages: items.length - needsImage.length,
            outcomes, hosts,
        }, null, 2) + '\n', 'utf8');
    } catch (e) {
        log('warn', 'Could not write image diagnostics: ' + (e as Error).message);
    }
}

// Directory for static output
const DOCS_DIR = process.env.WOODMONT_DOCS_DIR || path.join(process.cwd(), 'docs');

/**
 * Build static RSS/JSON feeds for GitHub Pages deployment
 */
export async function buildStaticRSS(): Promise<void> {
    const startTime = Date.now();
    log('info', 'Starting RSS feed generation');

    try {
        // === STEP 1: Load existing articles from GitHub Pages feed ===
        let existingArticles: NormalizedItem[] = [];
        const feedJsonPath = path.join(DOCS_DIR, 'feed.json');

        if (fs.existsSync(feedJsonPath)) {
            try {
                const feedData = JSON.parse(fs.readFileSync(feedJsonPath, 'utf-8'));
                const rawArticles = feedData.items || [];
                // Filter out corrupted articles and map fields
                existingArticles = rawArticles
                    .filter((a: any) => {
                        const hasValidUrl = a.url && a.url.startsWith('http');
                        const hasTitle = a.title && a.title.trim();
                        // Also drops non-story pages collected before the non-article URL check existed
                        return hasValidUrl && hasTitle && !isNonArticlePage(a.url);
                    })
                    .map((a: any) => ({
                        ...a,
                        // Map feed.json fields to NormalizedItem fields
                        link: a.url || a.link,
                        pubDate: a.date_published || a.pubDate,
                        fetchedAt: a.date_modified || a.fetchedAt,
                        // Map JSON Feed content back to NormalizedItem description
                        description: a.content_text || a.content_html || a.description || a.summary || '',
                    }));
                const corruptedCount = rawArticles.length - existingArticles.length;
                if (corruptedCount > 0) {
                    log('info', `Filtered out ${corruptedCount} corrupted articles from existing feed`);
                }
                log('info', `Loaded ${existingArticles.length} valid existing articles from feed.json`);
            } catch (e) {
                log('warn', 'Could not parse existing feed.json, starting fresh');
            }
        }

        // Create sets for deduplication - by ID AND by canonical URL
        // Note: feed.json uses 'url', NormalizedItem uses 'link' - check both
        const existingGuids = new Set(existingArticles.map(a => a.id));
        const existingUrls = new Set(existingArticles.map(a => normalizeUrlForDedupe(a.link || a.url || a.canonicalUrl || '')));
        log('info', `Loaded ${existingGuids.size} existing GUIDs and ${existingUrls.size} URLs for deduplication`);

        // === STEP 2: Fetch fresh articles ===
        log('info', 'Fetching RSS feeds from sources');
        const results = await fetchAllRSSArticles();

        const fetchStats = {
            totalSources: results.length,
            successful: results.filter(r => r.status === 'ok').length,
            failed: results.filter(r => r.status === 'error').length,
            totalArticlesFetched: results.reduce((sum, r) => sum + r.meta.fetchedRaw, 0)
        };
        log('info', 'RSS fetch completed', fetchStats);

        // Get ALL freshly fetched items directly from results
        const allItems: NormalizedItem[] = [];
        for (const result of results) {
            if (result.status === 'ok' && result.articles) {
                allItems.push(...result.articles);
            }
        }
        log('info', `Got ${allItems.length} items from fetch results`);

        // === STRICT FILTERING: Regional + Content + Categorization ===

        // States/regions/cities to EXCLUDE (everything except NJ, PA, FL) — from shared module
        const excludeStates = MAJOR_EXCLUDE_REGIONS;

        // NJ/PA/FL target regions — from shared module
        const targetRegions = TARGET_REGIONS;

        // Content to EXCLUDE - political + international — from shared module
        const excludeContent = [...EXCLUDE_POLITICAL.map(s => s.toUpperCase()), ...INTERNATIONAL_EXCLUDE];

        // INDUSTRIAL-focused keywords — from shared module
        const industrialKeywords = INDUSTRIAL_PROPERTY_KEYWORDS.map(s => s.toUpperCase());

        // Broader CRE keywords (what to INCLUDE - focused on industrial CRE, no non-industrial property types)
        // Industrial keywords are already covered by industrialKeywords above
        const realEstateKeywords = [
            // Transactions & deals (CRE-specific)
            'COMMERCIAL REAL ESTATE', 'REAL ESTATE', 'CRE', 'PROPERTY', 'DEVELOPMENT', 'LEASE',
            'SOLD', 'ACQUIRED', 'TRANSACTION', 'VACANCY', 'RENT',
            'ACQUISITION', 'DISPOSITION', 'GROUND-UP', 'SPEC', 'BUILD-TO-SUIT',
            'CAP RATE', 'NOI', 'SQUARE FEET', 'SQUARE FOOT', ' SF ', 'MILLION SF',
            // Market terms
            'OCCUPANCY', 'ABSORPTION', 'CONSTRUCTION', 'GROUNDBREAKING', 'DELIVERED',
            'LEASING', 'TENANT', 'LANDLORD', 'REIT',
            // CRE people/company news
            'BROKERAGE', 'BROKER',
            // Listing/availability
            'FOR LEASE', 'FOR SALE', 'ON THE MARKET',
            // Financing (CRE-specific)
            'REFINANCING', 'MORTGAGE',
            // Also include all industrial keywords for combined CRE context check
            ...industrialKeywords
        ];

        // Deal thresholds: imported from shared/deal-threshold.ts

        // Regional sources (always include if from these) — from shared module
        const regionalSources = REGIONAL_SOURCES;

        // Boss-preferred sources - VERY LIGHT filter (only exclude political, include everything else)
        // These sources are trusted by boss - include articles from ALL states
        const bossPreferredSources = [
            'globest.com',          // GlobeSt
            'naiopnj.org',          // NAIOP NJ Chapter
            'naioppa.org',          // NAIOP PA Chapter
            'connect.media',        // Connect Media
            'bisnow.com',           // Bisnow (all regional)
            're-nj.com'             // RE-NJ
        ];

        // Title + description for keyword checks. Google News titles end in " - Publisher" and the
        // description repeats it, so a publisher such as "Connect CRE" or "Material Handling &
        // Logistics" would otherwise count as CRE/industrial context for any story it runs.
        const classificationText = (item: NormalizedItem): string => {
            const text = `${item.title || ''} ${item.description || ''}`;
            if (!/news\.google\./i.test(item.link || item.url || '')) return text;
            const parts = (item.title || '').split(' - ');
            const publisher = parts.length > 1 ? parts[parts.length - 1].trim() : '';
            return publisher ? text.split(publisher).join(' ') : text;
        };

        // Check if article should be included — WIDENED GATE, let AI handle region+relevance
        const shouldIncludeArticle = (item: NormalizedItem): boolean => {
            const text = classificationText(item).toUpperCase();
            const url = (item.link || item.url || '').toLowerCase();
            const sourceName = (item.source || '').toLowerCase();

            // 1. EXCLUDE: Political + international content (from ALL sources)
            if (excludeContent.some(c => text.includes(c))) {
                log('info', exclusionLogLine('political/intl', item));
                return false;
            }

            // 2. EXCLUDE: Video content
            if (/\/(videos?)\//i.test(url) || url.endsWith('.mp4') || url.includes('video.foxbusiness') || url.includes('video.cnbc')) {
                log('info', exclusionLogLine('video', item));
                return false;
            }

            // 2.5 EXCLUDE: Listing-aggregator titles + low-signal sources without target region.
            // Google News fuzzy-matches surface international listings (Australia Tweed Heads,
            // NSW Cardiff) and supplychainbrain Watch: videos even when queries have NJ/PA/FL
            // filters. Send-time Rule (d) catches these later, but dropping at build keeps the
            // candidate pool + reserve pool + SPA clean.
            const LISTING_AGG_TITLE = /\s+[-–—|]\s+(?:LoopNet|PropertyShark|CommercialSearch|Crexi|Traded\.co|DVIDS)\s*$/i;
            // 2026-06-01: domain-level blocks for sources that produced pure noise.
            //   supplychainbrain.com/articles  → Watch:/student fluff video pages
            //   dvids.net / dvidshub.net      → U.S. military personnel announcements
            //                                    (DVIDS = Defense Visual Information Distribution Service)
            //   defense.gov / af.mil / army.mil → same — military news, not CRE
            const LOW_SIGNAL_URL = /supplychainbrain\.com\/articles|dvidshub\.net|\bdvids\.net|defense\.gov|\baf\.mil|\barmy\.mil|\bnavy\.mil/i;
            // Use NJ/PA/FL-unambiguous tokens only. Bare county names like "Bergen" or "Hudson"
            // collide with other states (Hudson CO, Bergen Norway) and let false positives through.
            const TARGET_REGION_TOKEN = /\b(N\.?J\.?|NEW\s+JERSEY|P\.?A\.?|PENNSYLVANIA|PHILADELPHIA|F\.?L\.?|FLORIDA|MIAMI|TAMPA|ORLANDO|JACKSONVILLE|NEWARK|JERSEY\s+CITY|EDISON|ELIZABETH|TRENTON|RAHWAY|ALLENTOWN|BETHLEHEM|LEHIGH\s+VALLEY|HOBOKEN|MEADOWLANDS|FORT\s+LAUDERDALE|MIAMI-DADE|BROWARD\s+COUNTY|PALM\s+BEACH|BERGEN\s+COUNTY|HUDSON\s+COUNTY|MIDDLESEX\s+COUNTY|MONMOUTH\s+COUNTY|OCEAN\s+COUNTY|MERCER\s+COUNTY|SOMERSET\s+COUNTY|ESSEX\s+COUNTY)\b/i;
            if ((LISTING_AGG_TITLE.test(item.title || '') || LOW_SIGNAL_URL.test(url)) && !TARGET_REGION_TOKEN.test(text)) {
                log('info', exclusionLogLine('aggregator/low-signal, no target region', item));
                return false;
            }

            // 3. EXCLUDE: Non-industrial property types — uses shared unified gate
            const hasIndustrialContext = industrialKeywords.some(k => text.includes(k));
            // 4. EXCLUDE: Pure people/hire announcements without industrial context.
            // Steps 3-4 live in industrial-gate.ts so a test can drive the build's decision; the
            // company's own news and regional CRE career moves are exempt there.
            const industrialDrop = buildIndustrialDrop(item, text);
            if (industrialDrop) {
                log('info', exclusionLogLine(industrialDrop, item));
                return false;
            }
            // 4.5 The exemptions above reach the section rules: the CRE-keyword checks below
            // dropped them as "no CRE context" (2026-12-07: Woodmont's own hires, RE-NJ broker moves).
            if (buildKeepsForSectionRules(item)) return true;

            // 5. NJ regional sources — require industrial/CRE context (not just any article)
            const njRegionalSources = ['re-nj.com', 'njbiz.com', 'roi-nj.com'];
            const isNJRegional = njRegionalSources.some(s => url.includes(s) || sourceName.includes(s.replace('.com', '')));

            if (isNJRegional) {
                // Must have some CRE or industrial relevance
                const hasCREOrIndustrial = hasIndustrialContext ||
                    /\b(COMMERCIAL|REAL ESTATE|CRE|LEASE|SOLD|ACQUIRED|DEVELOPMENT|CONSTRUCTION|TENANT|BROKER|REIT|PORTFOLIO|TRANSACTION|SQUARE FEET|SF\b|ACRE)\b/.test(text);
                if (!hasCREOrIndustrial) {
                    log('info', exclusionLogLine('NJ regional, no CRE context', item));
                    return false;
                }
                return true;
            }

            // 6. INCLUDE: Boss preferred sources — but still require industrial/CRE context
            if (bossPreferredSources.some(s => url.includes(s) || sourceName.includes(s))) {
                // Even preferred sources should have some industrial/CRE relevance
                const hasCREOrIndustrial = hasIndustrialContext ||
                    /\b(COMMERCIAL REAL ESTATE|CRE|LEASE|SOLD|ACQUIRED|DEVELOPMENT|CONSTRUCTION|TENANT|REIT|PORTFOLIO|TRANSACTION|SQUARE FEET|INTEREST RATE|INFLATION|FREIGHT|SUPPLY CHAIN|CAP RATE|FOR SALE|FOR LEASE|ACQUISITION|DISPOSITION)\b/.test(text);
                if (hasCREOrIndustrial) {
                    return true;
                }
                log('info', exclusionLogLine('preferred source, no CRE context', item));
                return false;
            }

            // 7. INCLUDE: Regional sources (RE-NJ, NJBIZ, LVB, etc.) — already filtered above
            if (regionalSources.some(s => url.includes(s))) {
                return true;
            }

            // 8. INCLUDE: Any article with industrial keywords — let AI judge relevance
            if (hasIndustrialContext) {
                return true;
            }

            // 9. INCLUDE: Articles with strong CRE deal signals (not just generic "property" or "broker")
            const hasStrongCRESignal = /\b(COMMERCIAL REAL ESTATE|CRE|REIT|CAP RATE|NOI|SQUARE FEET|MILLION SF|FOR LEASE|FOR SALE|ACQUISITION|DISPOSITION|BUILD-TO-SUIT|GROUND-UP|SPEC DEVELOPMENT)\b/.test(text);
            if (hasStrongCRESignal) {
                return true;
            }

            // 8. EXCLUDE: Articles with zero CRE/industrial context
            log('info', exclusionLogLine('no CRE context', item));
            return false;
        };

        // Re-categorize articles based on content - REQUIRE CRE/INDUSTRIAL CONTEXT
        const recategorizeArticle = (item: NormalizedItem): NormalizedItem => {
            const text = classificationText(item).toLowerCase();

            // SCRAPE ARTIFACT (2026-07-30): index/archive pages from category feeds ship as
            // "Tag: Logistics Real Estate - ROI-NJ" (a tag listing, not an article). Reject on the
            // TITLE PREFIX only — matched anchored at the start, so a real article that merely
            // contains "tag"/"category"/"author" elsewhere is untouched. URL paths (/tag/, /category/)
            // are useless here because Google News RSS obscures the destination URL; body length
            // alone is unsafe (paywalled real articles are also thin), so neither is used.
            if (/^\s*(tag|category|archive|topic|author)\s*:/i.test(item.title || '')) {
                item.category = 'exclude';
                (item as any)._classificationReason = 'SCRAPE_ARTIFACT_INDEX_PAGE';
                return item;
            }

            // LOW-VALUE ROUNDUP (2026-08-03): CoStar's per-metro recognition franchise ships as
            // "News | Top industrial leases recognized for [Metro] - CoStar" — a ranking/recognition
            // page with no body and no specific deal (no SF/$), one boilerplate copy per metro. Reject
            // BEFORE the transaction/relevant fallbacks (its "leases" verb otherwise reads as a deal
            // signal). Deliberately narrow — this exact phrase only; NOT a general CoStar exclusion,
            // so ordinary CoStar deal/market/transaction reporting is untouched.
            if (/top\s+industrial\s+leases\s+recognized\s+for\b/i.test(item.title || '')) {
                item.category = 'exclude';
                (item as any)._classificationReason = 'LOW_VALUE_ROUNDUP';
                return item;
            }

            // CATEGORY STUB (2026-08-05): publisher section/index pages ship as a bare category label,
            // e.g. "Industrial - Real Estate NJ" (no body, week-stale, just the site's Industrial
            // landing page). After stripping the trailing " - Publisher" suffix, reject ONLY when the
            // remaining title is EXACTLY a single generic category term from this tiny allowlist. The
            // list is evidence-based (only "industrial" has been observed as a real index page) and
            // deliberately excludes speculative terms (logistics/warehouse/property/etc.) until proven.
            // Not a length rule and not a general Real Estate NJ exclusion — a legitimate headline is
            // never just the word "industrial".
            const CATEGORY_STUB_ALLOWLIST = new Set(['industrial']);
            // Strip the LAST " - Publisher" segment by splitting on the spaced dash, so a hyphenated
            // publisher name ("RE-NJ") is removed as a whole (a plain [^-] regex would stop at its
            // internal hyphen).
            const stubParts = (item.title || '').split(/\s+[-–—]\s+/);
            const strippedTitle = (stubParts.length > 1 ? stubParts.slice(0, -1).join(' - ') : (item.title || '')).trim().toLowerCase();
            if (CATEGORY_STUB_ALLOWLIST.has(strippedTitle)) {
                item.category = 'exclude';
                (item as any)._classificationReason = 'SCRAPE_ARTIFACT_CATEGORY_STUB';
                return item;
            }

            // Hard property-type gate (regexes in shared/region-data.ts so
            // newsletter-filters.ts uses the same set). Office / residential /
            // retail / hospitality / self-storage articles with SF signals
            // were sneaking into Transactions ("Fashion Designer Pamella Roland
            // Takes 10K-SF Office at 462 Seventh Avenue"). Reject unless the
            // article ALSO has a strong industrial-asset override term.
            if (hasWrongPropertyType(text) && !hasStrongIndustrialOverride(text)) {
                item.category = 'exclude';
                (item as any)._classificationReason = 'REJECT_WRONG_PROPERTY_TYPE';
                return item;
            }

            // CRE/Industrial context check - article must be about industrial real estate.
            // 2026-06-10: added `s?` to plural-prone terms because `\bwarehouse\b` does
            // NOT match "warehouses" (word boundary fails when trailing 's' is present).
            // Blackstone Broward $99.6M article was miscategorized as relevant because
            // its title only uses "warehouses" (plural) and hasCREContext returned false.
            const hasCREContext = /\b(warehouses?|logistics|industrials?|distribution(?:\s*centers?)?|manufacturing|cold\s*storage|fulfillment|flex\s*space|commercial\s*real\s*estate|cre|reits?|portfolios?)\b/i.test(text);
            // Exclude non-industrial property types from transaction/availability categorization
            // Uses shared EXCLUDE_NON_INDUSTRIAL list for consistency with newsletter filters
            const isNonIndustrial = EXCLUDE_NON_INDUSTRIAL.some(kw => text.includes(kw)) && !/\b(warehouses?|industrials?|logistics|distribution|manufacturing|cold\s*storage|fulfillment)\b/i.test(text);

            // Check for dollar amounts ($) or square feet (SF/sq ft)
            const hasDollarAmount = /\$[\d,]+/.test(text) || /\d+\s*(million|m)\b/i.test(text);
            const hasSquareFeet = /\d+[,\d]*\s*(sf|sq\.?\s*ft|square\s*feet)/i.test(text);

            // Transaction indicators (buyer/tenant actions) - must also have CRE context
            const hasTransactionAction = /\b(purchased|purchases?|acquires?d?|bought|buys?|signs?\s*lease|leases?d?|closed|closes|sale\s*of|sells|sold\s*(to|for)?|acquisition|disposition|refinanc|takes?\s*\d|snags?|nabs?|lands?|inks?|brokers?\s*sale|arranges?\s*sale|manages?\s*sale|secures?|scores?)/i.test(text);

            // Availability indicators - must have property type context
            const hasAvailabilityWords = /\b(available|listed|for\s*lease|for\s*sale|on\s*the\s*market|ground-?up|spec|build-?to-?suit|under\s*construction|breaks\s*ground|groundbreaking|delivers|delivered)\b/i.test(text);
            const hasPropertyType = /\b(warehouses?|industrials?|distribution|logistics|buildings?|facilit(?:y|ies)|propert(?:y|ies)|centers?|parks?|sites?|acres|square\s*feet|sf|sq\.?\s*ft|space|campus(?:es)?|complex(?:es)?|portfolios?)\b/i.test(text);

            // People News indicators - must have CRE firm/role context
            // Also catch interview/profile formats: "Person's Name on Topic", "Q&A with Name"
            const hasPeopleWords = /\b(promoted|hired|new\s*hire|joins|joined|named|appoints|appointed|taps|welcomes|recruits|elevated)\b/i.test(text);
            const hasProfileFormat = /(\w+['\u2019]s\s+\w+\s+on\s+\w|\w+\s+on\s+breaking\s+into|q\s*&\s*a\s+with|interview\s+with|in\s+conversation\s+with|women\s+of\s+influence|head\s+of\s+\w+.*answers|vice\s+president.*\b(answers|shares|discusses|explains))/i.test(text);
            const hasCREFirmContext = /\b(brokerage|broker|development|developer|real estate|industrial|cre|reit|logistics|warehouse|nai|cbre|jll|cushman|colliers|newmark|prologis|blackstone|bridge industrial|locus\s*robotics|sagard|woodmont)\b/i.test(text);

            // Apply categorization rules in order of priority:

            // 0. LOOPNET LISTINGS — always availabilities. LoopNet is a listing site, so any
            // article from LoopNet (or with the "- LoopNet" trailing source pattern) is a
            // marketed property. Without this rule, titles like "823 Newark Ave, Elizabeth, NJ
            // 07208 - 8000 SF Warehouse - LoopNet" trigger rule 3b (SF + property = transaction)
            // because the title contains no explicit "for lease/sale" wording.
            const sourceName = ((item as any)._source?.name || (item as any).source || '').toLowerCase();
            const sourceFeed = ((item as any)._source?.feedName || '').toLowerCase();
            const titleLowerForLoopNet = (item.title || '').toLowerCase();
            const isLoopNetListing = sourceName.includes('loopnet')
                || sourceFeed.includes('loopnet')
                || /\bloopnet\b/.test(titleLowerForLoopNet)
                || (item.link || (item as any).url || '').toLowerCase().includes('loopnet.com');
            if (isLoopNetListing && hasPropertyType) {
                item.category = 'availabilities';
                (item as any)._classificationReason = 'AVAIL_LOOPNET_LISTING';
                return item;
            }

            // Strong availability signals (property being marketed, not a completed deal)
            const hasStrongAvailability = /\b(for\s*lease|for\s*sale|now\s*leasing|now\s*available|seeking\s*tenants|available\s*for\s*lease|available\s*for\s*sale|for\s*sublease|on\s*the\s*market|space\s*available|build-?to-?suit|vacant)\b/i.test(text);
            const isCompletedDeal = /\b(sold|acquired|bought|purchased|leased|closed|signed|inked|secured|landed)\b/i.test(text);

            // Check if availability signal is in the TITLE (stronger signal than body)
            const titleLower = (item.title || '').toLowerCase();
            const titleHasAvailability = /\b(for\s*lease|for\s*sale|now\s*leasing|now\s*available|for\s*sublease|on\s*the\s*market|space\s*available|vacant|delivers|delivered|breaks\s*ground|groundbreaking|under\s*construction)\b/i.test(titleLower);
            const titleHasCompletedDeal = /\b(sold|acquired|bought|purchased|leased|closed|signed|inked|secured|landed)\b/i.test(titleLower)
                || isCompletedHeadlineDeal(item.title || ''); // present tense: "Buyer grabs vacant warehouse"

            // 1. STRONG AVAILABILITIES - Title says "for lease/sale" and title doesn't say "sold/leased"
            if (titleHasAvailability && hasPropertyType && !titleHasCompletedDeal) {
                item.category = 'availabilities';
                (item as any)._classificationReason = 'AVAIL_TITLE_LEASE_SALE';
                return item;
            }

            // 1b. STRONG AVAILABILITIES in body - Clearly marketed property, not a completed deal
            if (hasStrongAvailability && hasPropertyType && !isCompletedDeal) {
                item.category = 'availabilities';
                (item as any)._classificationReason = 'AVAIL_BODY_LEASE_SALE';
                return item;
            }

            // 1c. CONSTRUCTION/DELIVERY = AVAILABILITY (new supply coming to market)
            const isNewSupply = /\b(breaks\s*ground|groundbreaking|under\s*construction|starts?\s*work|starts?\s*construction|delivers|delivered|spec\s*(industrial|warehouse|building|development)|plans\s*(to\s*build|construction|development|facility|warehouse|logistics|distribution)|proposed\s*(warehouse|industrial|logistics|distribution)|new\s*(warehouse|industrial|logistics|distribution)\s*(facility|building|center|park|development))\b/i.test(text);
            if (isNewSupply && hasPropertyType && hasCREContext) {
                item.category = 'availabilities';
                (item as any)._classificationReason = 'AVAIL_NEW_SUPPLY';
                return item;
            }

            // 1d. PEOPLE in TITLE — strong personnel signal or profile/interview format
            const titleUpper = (item.title || '').toUpperCase();
            const titleHasPeopleSignal = /\b(HIRED|APPOINTED|PROMOTED|NAMED|JOINS|JOINED|TAPS|WELCOMES|HIRES|APPOINTS|PROMOTES|NAMES)\b/.test(titleUpper);
            if ((titleHasPeopleSignal && hasCREFirmContext) || isRegionalCrePersonnelMove(item)) {
                item.category = 'people';
                (item as any)._classificationReason = 'PEOPLE_TITLE_SIGNAL';
                return item;
            }
            // Profile/interview articles about named CRE people
            if (hasProfileFormat && hasCREFirmContext) {
                item.category = 'people';
                (item as any)._classificationReason = 'PEOPLE_PROFILE_FORMAT';
                return item;
            }

            // 1e. LISTING EVENT = AVAILABILITY (2026-07-29). A present-tense listing verb governing a
            // concrete asset ("CPN lists Mercer County development site") means a property is being
            // brought to market — an availability, NOT a transaction. Placed before the TXN branches so
            // it overrides TXN_SF_IN_TITLE and the SF+context deal fallback. The completed-deal guard is
            // inside isMarketingListingEvent, so a genuine deal ("sells and lists") still falls through.
            if ((isMarketingListingEvent(item.title || '', { headline: true }) || isMarketingListingEvent(text)) && hasPropertyType && !isNonIndustrial) {
                item.category = 'availabilities';
                (item as any)._classificationReason = 'AVAIL_LISTING_EVENT';
                return item;
            }

            // 2. TRANSACTIONS - Deal signals WITH CRE context, NOT non-industrial
            // Also accept: transaction action + SF (e.g., "Leases 16,515 Square Feet") even without explicit "warehouse"
            if (!isNonIndustrial && ((hasCREContext && (hasTransactionAction || (hasDollarAmount && hasSquareFeet) || (hasDollarAmount && hasPropertyType))) || (hasTransactionAction && hasSquareFeet))) {
                item.category = 'transactions';
                (item as any)._classificationReason = 'TXN_DEAL_SIGNAL';
                return item;
            }

            // 3. SOFTER AVAILABILITIES - Property coming to market WITH property type context (may overlap with deals)
            if (hasAvailabilityWords && hasPropertyType && !isCompletedDeal) {
                item.category = 'availabilities';
                (item as any)._classificationReason = 'AVAIL_SOFT_MARKETING';
                return item;
            }

            // 3. PEOPLE NEWS - Personnel moves WITH CRE firm context
            if (hasPeopleWords && hasCREFirmContext) {
                item.category = 'people';
                (item as any)._classificationReason = 'PEOPLE_BODY_SIGNAL';
                return item;
            }

            // 3b. SF in title = transaction (deal involving specific square footage)
            // "Sitex Group Buys 26,000 SF Warehouse" → transaction, not relevant
            if (hasSquareFeet && hasPropertyType && !hasStrongAvailability) {
                item.category = 'transactions';
                (item as any)._classificationReason = 'TXN_SF_IN_TITLE';
                return item;
            }

            // 4. RELEVANT ARTICLES - only if article has some CRE/industrial signal
            const strictIndustrial = isStrictlyIndustrial(text);
            const hasAnyCRESignal = hasCREContext || hasTransactionAction || hasAvailabilityWords || hasPeopleWords || hasCREFirmContext || hasDollarAmount || hasSquareFeet || strictIndustrial;
            if (hasAnyCRESignal) {
                item.category = 'relevant';
                (item as any)._classificationReason = 'RELEVANT_CRE_SIGNAL';
            } else {
                item.category = 'exclude';
                (item as any)._classificationReason = 'EXCLUDE_NO_CRE_SIGNAL';
            }
            return item;
        };

        // Apply URL validity filter first
        if (process.env.SKIP_RSS !== 'true') {
            const found = discoverNews(DOCS_DIR, allItems);
            log('info', 'Supplemental discovery before editorial review', { candidates: found.length });
            allItems.push(...found);
            allItems.push(...reviewedNews(allItems));
        }
        const urlFilteredItems = allItems.filter(item => {
            if (!item.link || !item.title) return false;
            if (shouldRejectUrl(item.link)) return false;
            return isAllowedLink(item.link);
        });

        // Apply strict regional + content filter
        const filteredNewItems = urlFilteredItems.map(publisherCorrections).filter(shouldIncludeArticle).map(recategorizeArticle);

        log('info', `Filtered to ${filteredNewItems.length} articles after strict regional/content checks`, {
            beforeFiltering: allItems.length,
            afterUrlFilter: urlFilteredItems.length,
            afterStrictFilter: filteredNewItems.length,
            fromMandatorySources: filteredNewItems.filter(i => isFromMandatorySource(i)).length
        });

        // === AI FILTERING (if CEREBRAS_API_KEY or GROQ_API_KEY is set) ===
        let aiFilteredItems = filteredNewItems;
        if (process.env.NVIDIA_API_KEY || process.env.CEREBRAS_API_KEY || process.env.GROQ_API_KEY) {
            const aiProvider = process.env.GROQ_API_KEY ? 'Groq' : process.env.NVIDIA_API_KEY ? 'NVIDIA' : 'Cerebras';
            log('info', `Running AI classification on articles using ${aiProvider}...`);
            try {
                // Timeout AI classification after 5 minutes to prevent build hangs (e.g. Cerebras rate limits)
                const AI_TIMEOUT_MS = 5 * 60 * 1000;
                const aiPromise = filterArticlesWithAI(filteredNewItems, 40); // 40% minimum relevance - tighter filter for industrial focus
                const timeoutPromise = new Promise<never>((_, reject) =>
                    setTimeout(() => reject(new Error(`AI classification timed out after ${AI_TIMEOUT_MS / 1000}s`)), AI_TIMEOUT_MS)
                );
                const aiResult = await Promise.race([aiPromise, timeoutPromise]);
                aiFilteredItems = aiResult.included;

                // === POST-AI CATEGORY CORRECTION ===
                // The AI categorizer sometimes mis-labels obvious industrial transactions
                // as "relevant" (e.g. "Blackstone sells nine Broward warehouses for $99.6M"
                // → AI said relevant). Force-correct these so they land in the right
                // newsletter section. Conservative — only overrides when the title has all
                // three signals: industrial property type + transaction verb + price/SF.
                let forcedToTxn = 0;
                for (const item of aiFilteredItems) {
                    if (item.category === 'transactions' || item.category === 'people') continue;
                    const title = (item.title || '').toLowerCase();
                    const hasIndustrial = /\b(warehouses?|industrials?|distribution(?:\s+centers?)?|logistics(?:\s+centers?)?|fulfillment\s+centers?|manufacturing\s+facilit(?:y|ies)|cold\s+storage|industrial\s+(?:park|building|portfolio|outdoor\s+storage))\b/i.test(title);
                    const hasTxnVerb = /\b(sells?|sold|acquires?|acquired|bought|buys?|purchases?|purchased|closes?(?:\s+on)?|signs?\s+lease|leases?|leased|inks?|nabs?|brokers?\s+(?:sale|deal)|arranges?\s+sale|secures?\s+(?:sale|deal|refi|financing)|refinanc)\b/i.test(title);
                    const hasPriceOrSF = /(\$\d|\bm\s+sale\b|\d+\s*(?:k|m)?\s*[- ]?(?:sf|square\s*feet|sq\.?\s*ft))/i.test(title);
                    if (hasIndustrial && hasTxnVerb && hasPriceOrSF) {
                        (item as any).category = 'transactions';
                        (item as any)._classificationReason = 'TXN_POSTAI_OVERRIDE';
                        forcedToTxn++;
                    }
                }
                if (forcedToTxn > 0) log('info', `Post-AI override: forced ${forcedToTxn} obvious transactions out of 'relevant'`);

                // Log AI filtering stats
                const excludedByAI = aiResult.excluded.length;
                const categoryBreakdown: Record<string, number> = {};
                for (const [_, classification] of aiResult.classifications) {
                    categoryBreakdown[classification.category] = (categoryBreakdown[classification.category] || 0) + 1;
                }

                log('info', `AI classification complete`, {
                    totalClassified: aiResult.classifications.size,
                    included: aiFilteredItems.length,
                    excludedByAI,
                    categories: categoryBreakdown
                });

                // Log some examples of excluded articles
                const excludedExamples = aiResult.excluded.slice(0, 3).map(a => ({
                    title: (a.title || '').substring(0, 50),
                    reason: (a as any)._aiClassification?.reason || 'unknown'
                }));
                if (excludedExamples.length > 0) {
                    log('info', 'AI excluded examples', { examples: excludedExamples });
                }
            } catch (error) {
                log('warn', 'AI classification failed, using rule-based filtering only', { error: String(error) });
                aiFilteredItems = filteredNewItems;
            }
        } else {
            log('info', 'No AI API key set (CEREBRAS_API_KEY or GROQ_API_KEY), skipping AI classification');
        }

        // === AI DESCRIPTION GENERATION — DISABLED (produces inaccurate descriptions e.g. "$163" instead of "$163M") ===
        // TODO: Re-enable once description quality is fixed
        if (false && (process.env.CEREBRAS_API_KEY || process.env.GROQ_API_KEY)) {
            const aiProvider = process.env.GROQ_API_KEY ? 'Groq' : process.env.NVIDIA_API_KEY ? 'NVIDIA' : 'Cerebras';
            log('info', `Generating AI descriptions using ${aiProvider}...`);
            try {
                // Timeout description generation after 5 minutes to prevent build hangs
                const DESC_TIMEOUT_MS = 5 * 60 * 1000;
                const descPromise = generateDescriptions(aiFilteredItems);
                const descTimeoutPromise = new Promise<never>((_, reject) =>
                    setTimeout(() => reject(new Error(`AI description generation timed out after ${DESC_TIMEOUT_MS / 1000}s`)), DESC_TIMEOUT_MS)
                );
                await Promise.race([descPromise, descTimeoutPromise]);
                const withDesc = aiFilteredItems.filter(a => a.description && a.description.length >= 20).length;
                log('info', `AI description generation complete`, { articlesWithDescriptions: withDesc, total: aiFilteredItems.length });
            } catch (error) {
                log('warn', 'AI description generation failed, continuing with existing descriptions', { error: String(error) });
            }
        }

        // === POST-DESCRIPTION REGIONAL RE-CHECK ===
        // Now that AI descriptions are generated, re-check regions using full text
        {
            const beforePostDesc = aiFilteredItems.length;
            aiFilteredItems = aiFilteredItems.filter(item => postDescriptionRegionCheck(item));
            const removedByPostDesc = beforePostDesc - aiFilteredItems.length;
            if (removedByPostDesc > 0) {
                log('info', `Post-description region check removed ${removedByPostDesc} article(s) with wrong-region descriptions`);
            }
        }

        // === USER EXCLUDE LIST ===
        // Remove articles the user has explicitly excluded via docs/excluded-articles.json
        // Matches by ID, URL, AND normalized title (catches same article from different sources)
        try {
            const excludePath = path.join(DOCS_DIR, 'excluded-articles.json');
            if (fs.existsSync(excludePath)) {
                const excludeData = JSON.parse(fs.readFileSync(excludePath, 'utf-8'));
                const excludedIds = new Set(excludeData.excludedIds || []);
                const excludedUrls = new Set((excludeData.excludedUrls || []).map((u: string) => u.toLowerCase()));
                const excludedTitles = new Set((excludeData.excludedTitles || []).map((t: string) => normalizeTitle(t)));
                const beforeExclude = aiFilteredItems.length;
                aiFilteredItems = aiFilteredItems.filter(a => {
                    if (a.id && excludedIds.has(a.id)) return false;
                    const url = (a.link || '').toLowerCase();
                    if (url && excludedUrls.has(url)) return false;
                    // Title match — catches same article from Google News vs direct source
                    const normTitle = normalizeTitle(a.title || '');
                    if (normTitle && excludedTitles.has(normTitle)) {
                        log('info', `Excluded by title match: "${(a.title || '').substring(0, 60)}"`);
                        return false;
                    }
                    // Partial title match — catches "Title - SourceName" variants
                    for (const excludedTitle of excludedTitles) {
                        if (excludedTitle.length > 15 && normTitle.includes(excludedTitle)) {
                            log('info', `Excluded by partial title match: "${(a.title || '').substring(0, 60)}"`);
                            return false;
                        }
                    }
                    return true;
                });
                const removed = beforeExclude - aiFilteredItems.length;
                if (removed > 0) log('info', `User exclude list: removed ${removed} article(s)`);
            }
        } catch (e) { log('warn', 'Could not load excluded-articles.json', { error: String(e) }); }

        // === USER INCLUDE LIST (raw picks synced from UI) ===
        // Add articles the user manually picked via docs/included-articles.json
        try {
            const includePath = path.join(DOCS_DIR, 'included-articles.json');
            if (fs.existsSync(includePath)) {
                const includeData = JSON.parse(fs.readFileSync(includePath, 'utf-8'));
                const pickedArticles = includeData.articles || [];
                if (pickedArticles.length > 0) {
                    const existingIds = new Set(aiFilteredItems.map(a => a.id));
                    let added = 0;
                    for (const pick of pickedArticles) {
                        if (pick.id && !existingIds.has(pick.id)) {
                            aiFilteredItems.push({
                                id: pick.id,
                                title: pick.title || 'Untitled',
                                link: pick.url || '',
                                source: pick.source || 'Unknown',
                                pubDate: pick.date_published || new Date().toISOString(),
                                description: pick.description || '',
                                category: pick.category || 'relevant',
                                regions: pick.region ? [pick.region] : [],
                            } as NormalizedItem);
                            existingIds.add(pick.id);
                            added++;
                        }
                    }
                    if (added > 0) log('info', `User include list: added ${added} article(s) from raw picks`);
                }
            }
        } catch (e) { log('warn', 'Could not load included-articles.json', { error: String(e) }); }

        // === POST-AI REGIONAL VALIDATION ===
        // Light pass: AI already scored relevance — only exclude strong wrong-city signals
        const wrongCityKeywords = [
            'dallas', 'houston', 'austin', 'los angeles', 'chicago', 'atlanta', 'phoenix',
            'denver', 'seattle', 'las vegas', 'nashville', 'charlotte', 'indianapolis',
            'birmingham', 'memphis', 'st. louis', 'san antonio', 'san francisco'
        ];

        const regionallyValidated = aiFilteredItems.filter(item => {
            const text = ((item.title || '') + ' ' + (item.description || '')).toLowerCase();
            const url = (item.link || (item as any).url || '').toLowerCase();
            const sourceName = (item.source || '').toLowerCase();

            // Boss preferred sources — always pass
            if (bossPreferredSources.some(s => url.includes(s) || sourceName.includes(s))) {
                return true;
            }

            // If article has industrial context, always keep (national trends are valuable)
            if (/\b(warehouses?|logistics|industrials?|distribution|manufacturing|cold\s*storage|fulfillment|last.?mile|supply\s*chain|freight)\b/i.test(text)) {
                return true;
            }

            // If article has CRE context (people, transactions, availability, macro), keep
            if (/\b(promoted|hired|named|appointed|acquired|sold|purchased|leased|for lease|for sale|cap rate|vacancy|absorption|rent growth)\b/i.test(text)) {
                return true;
            }

            // Only exclude if article mentions specific wrong cities with NO NJ/PA/FL reference
            const hasWrongCity = wrongCityKeywords.some(c => text.includes(c));
            if (hasWrongCity) {
                const hasRightState = TARGET_REGIONS.some(r => text.toUpperCase().includes(r));
                if (!hasRightState) {
                    log('info', `POST-AI EXCLUDED (wrong city): ${(item.title || '').substring(0, 50)}`);
                    return false;
                }
            }

            return true;
        });

        log('info', `Post-AI regional validation: ${aiFilteredItems.length} -> ${regionallyValidated.length} articles`);
        aiFilteredItems = regionallyValidated;

        // Deduplication - only keep truly new items (check ID, URL, AND title)
        const seenUrls = new Set<string>();
        const seenTitles = new Set<string>();
        const existingTitles = new Set(existingArticles.map(a => normalizeTitle(a.title || '')));

        // Build deal signatures for existing articles (for same-story dedup)
        const seenDealSigs = new DealIndex();
        for (const a of existingArticles) {
            const sig = extractDealSignature(a.title || '', a.description || '');
            if (sig) seenDealSigs.add(sig, a.title || '');
        }


        const newItems = aiFilteredItems.filter(item => {
            const normalizedUrl = normalizeUrlForDedupe(item.link || item.canonicalUrl || '');
            const normalizedTitle = normalizeTitle(item.title || '');

            // Skip if we've already seen this URL in this batch
            if (seenUrls.has(normalizedUrl)) {
                return false;
            }

            // Skip if we've already seen this title in this batch (same article from different sources)
            if (seenTitles.has(normalizedTitle)) {
                return false;
            }

            // Skip if exists in previous feed (by ID, URL, or title)
            if (existingGuids.has(item.id) || existingUrls.has(normalizedUrl) || existingTitles.has(normalizedTitle)) {
                return false;
            }

            // Skip if same deal signature already exists (same SF + location from different source)
            const dealSig = extractDealSignature(item.title || '', item.description || '');
            if (dealSig && seenDealSigs.matches(dealSig, item.title || '')) {
                log('info', `DEDUP (same deal): ${(item.title || '').substring(0, 60)} [sig: ${dealSig}]`);
                return false;
            }

            seenUrls.add(normalizedUrl);
            seenTitles.add(normalizedTitle);
            if (dealSig) seenDealSigs.add(dealSig, item.title || '');
            return true;
        });
        
        log('info', `Found ${newItems.length} NEW unique articles`, {
            beforeDedupe: aiFilteredItems.length,
            duplicatesRemoved: aiFilteredItems.length - newItems.length
        });

        // === STEP 3: Merge new + existing articles ===
        // First dedupe existing articles by title (in case duplicates exist from before)
        const dedupedExisting: NormalizedItem[] = [];
        const existingSeenTitles = new Set<string>();
        const existingSeenUrls = new Set<string>();
        
        for (const article of existingArticles) {
            const normTitle = normalizeTitle(article.title || '');
            // feed.json uses 'url', NormalizedItem uses 'link' - check both
            const normUrl = normalizeUrlForDedupe(article.link || article.url || '');

            if (!existingSeenTitles.has(normTitle) && !existingSeenUrls.has(normUrl)) {
                existingSeenTitles.add(normTitle);
                existingSeenUrls.add(normUrl);
                dedupedExisting.push(article);
            }
        }
        
        if (dedupedExisting.length < existingArticles.length) {
            log('info', `Removed ${existingArticles.length - dedupedExisting.length} duplicates from existing articles`);
        }

        // Also apply exclude list to existing articles (catches articles that were excluded after being added to feed)
        let cleanedExisting = dedupedExisting;
        try {
            const excludePath2 = path.join(DOCS_DIR, 'excluded-articles.json');
            if (fs.existsSync(excludePath2)) {
                const exData = JSON.parse(fs.readFileSync(excludePath2, 'utf-8'));
                const exIds = new Set(exData.excludedIds || []);
                const exUrls = new Set((exData.excludedUrls || []).map((u: string) => u.toLowerCase()));
                const exTitles = new Set((exData.excludedTitles || []).map((t: string) => normalizeTitle(t)));
                const beforeClean = cleanedExisting.length;
                cleanedExisting = cleanedExisting.filter(a => {
                    if (a.id && exIds.has(a.id)) return false;
                    const url = (a.link || a.url || '').toLowerCase();
                    if (url && exUrls.has(url)) return false;
                    const nt = normalizeTitle(a.title || '');
                    if (nt && exTitles.has(nt)) return false;
                    for (const et of exTitles) {
                        if (et.length > 15 && nt.includes(et)) return false;
                    }
                    return true;
                });
                const removedEx = beforeClean - cleanedExisting.length;
                if (removedEx > 0) log('info', `Exclude list cleaned ${removedEx} existing article(s)`);
            }
        } catch { /* ignore */ }

        // Apply recategorization to ALL articles (including existing ones)
        const recategorizedExisting = cleanedExisting.map(publisherCorrections).map(recategorizeArticle);
        const mergedArticles = [...newItems, ...recategorizedExisting];
        log('info', `Merged: ${newItems.length} new + ${recategorizedExisting.length} existing = ${mergedArticles.length} total`);

        // Clean merged articles — light pass, articles already passed AI classification
        const politicalKeywords = [
            'trump', 'biden', 'election', 'executive order', 'tariff war', 'trade war',
            'congress', 'senate', 'republican', 'democrat', 'political'
        ];
        const junkPatterns = [
            'cryptocurrency', 'bitcoin', 'crypto', 'nft',
            'student loan', 'student debt',
            'super bowl', 'world series', 'playoffs', 'championship',
            'horoscope', 'weather forecast', 'cookies settings', 'cookie policy',
            'recipe', 'restaurant review',
            'elon musk', 'spacex', 'jeff bezos', 'mark zuckerberg',
            'skip to content', 'skip to main', 'privacy policy', 'terms of service',
            'subscribe now', 'sign up for', 'newsletter signup'
        ];
        // Use city/state names from MAJOR_EXCLUDE_REGIONS, but skip short state abbreviations
        // (e.g. ", GA" → "ga" would match inside "logistics", "industrial", etc.)
        const cleanWrongCities = MAJOR_EXCLUDE_REGIONS
            .filter(r => r.replace(/^,\s*/, '').trim().length > 4)
            .map(r => r.toLowerCase().trim());

        const cleanMerged = mergedArticles.filter(item => {
            const title = (item.title || '').trim();
            const text = (title + ' ' + (item.description || '')).toLowerCase();
            const url = (item.link || (item as any).url || '').toLowerCase();

            // Short title filter
            if (title.length < 15) {
                log('info', `CLEANED (short title): "${title}"`);
                return false;
            }

            // Political content exclusion
            if (politicalKeywords.some(kw => text.includes(kw))) {
                log('info', `CLEANED (political): ${title.substring(0, 50)}`);
                return false;
            }

            // Junk pattern exclusion
            if (junkPatterns.some(kw => text.includes(kw))) {
                log('info', `CLEANED (junk): ${title.substring(0, 50)}`);
                return false;
            }

            // Non-industrial content gate — retroactively clean existing articles too
            if (!isStrictlyIndustrial(text) && !buildKeepsForSectionRules(item)) {
                log('info', `CLEANED (non-industrial): ${title.substring(0, 50)}`);
                return false;
            }

            // Video exclusion
            if (/\/(videos?)\//i.test(url) || url.endsWith('.mp4')) {
                log('info', `CLEANED (video): ${title.substring(0, 50)}`);
                return false;
            }

            // Wrong-city exclusion — only strong city-name signals, not state names
            const hasWrongCity = cleanWrongCities.some(c => text.includes(c));
            if (hasWrongCity) {
                const hasRightState = TARGET_REGIONS.some(r => text.toUpperCase().includes(r));
                if (!hasRightState) {
                    log('info', `CLEANED (wrong city): ${title.substring(0, 50)}`);
                    return false;
                }
            }

            return true;
        });
        if (cleanMerged.length < mergedArticles.length) {
            log('info', `Cleaned ${mergedArticles.length - cleanMerged.length} bad articles from feed`);
        }

        // === STEP 4: Apply 31-day cleanup ===
        const thirtyOneDaysAgo = new Date();
        thirtyOneDaysAgo.setDate(thirtyOneDaysAgo.getDate() - 31);

        const cleanedArticles = cleanMerged.filter(item => {
            const pubDate = new Date(item.pubDate || item.date_published || item.fetchedAt || Date.now());
            return pubDate >= thirtyOneDaysAgo;
        });

        const removedCount = cleanMerged.length - cleanedArticles.length;
        if (removedCount > 0) {
            log('info', `Auto-deleted ${removedCount} articles older than 31 days`);
        }

        // Sort by publication date (newest first)
        const sortedItems = cleanedArticles.sort((a, b) =>
            new Date(b.pubDate || b.date_published || b.fetchedAt || 0).getTime() -
            new Date(a.pubDate || a.date_published || a.fetchedAt || 0).getTime()
        );

        // Recover bounded publisher facts before geography, routing and AI review.
        // Page bodies/cache stay outside the published docs tree.
        try {
            const facts = await enrichNewsletterFacts(sortedItems, {
                cachePath: path.join(process.cwd(), '.cache/newsletter-facts.json'),
            });
            log('info', 'Publisher fact recovery', facts);
        } catch { log('warn', 'Publisher fact recovery unavailable; original feed facts retained'); }

        // Region filter: only keep NJ/PA/FL regional articles + national/macro (no excluded regions)
        // Also re-apply postDescriptionRegionCheck on existing articles that now have descriptions
        const regionFiltered = sortedItems.filter(a => {
            const text = ((a.title || '') + ' ' + (a.description || '') + ' ' + ((a as any).content_text || '')).toUpperCase();

            // Hard block: international content never gets in
            if (INTERNATIONAL_EXCLUDE.some(term => text.includes(term))) {
                log('info', `REGION FILTER (international): ${(a.title || '').substring(0, 60)}`);
                return false;
            }

            // Hard block: explicit excluded regions with no target region mention
            const hasExcluded = MAJOR_EXCLUDE_REGIONS.some(r => text.includes(r));
            const hasTarget = TARGET_REGIONS.some(r => text.includes(r));
            if (hasExcluded && !hasTarget) {
                log('info', `REGION FILTER (excluded region): ${(a.title || '').substring(0, 60)}`);
                return false;
            }

            if (!postDescriptionRegionCheck(a)) return false;
            return isTargetRegion(a) || isNotExcludedRegion(a);
        });
        log('info', `Region filter: ${sortedItems.length} → ${regionFiltered.length} (removed ${sortedItems.length - regionFiltered.length} non-target articles)`);

        // No cap — 31-day cleanup + region filter keeps the feed manageable
        const rssItems = regionFiltered;
        log('info', `Final feed: ${rssItems.length} articles`);

        // Feed coverage: when most sources failed, say so next to the grade (2026-12-04:
        // 18 of 198 sources, graded 65/D with nothing in the log naming the outage).
        const feedCoverage = getLastFeedCoverage();
        if (feedCoverage) {
            const carried = rssItems.filter(i => existingGuids.has(i.id)).length;
            feedCoverage.usedSavedArticles = carried > 0;
            feedCoverage.savedArticlesCarried = carried;
            feedCoverage.freshArticlesAdded = rssItems.length - carried;
            const line = coverageLine(feedCoverage);
            log(feedCoverage.status === 'degraded' ? 'warn' : 'info', line, {
                failuresByHostStatus: feedCoverage.failuresByHostStatus,
                recoveredOnRetry: feedCoverage.recoveredOnRetry,
                hostBackoff: feedCoverage.hostBackoff,
            });
            if (feedCoverage.status === 'degraded' && process.env.GITHUB_ACTIONS) {
                console.log(`::warning title=${DEGRADED_COVERAGE_LABEL}::${line.replace(/^⚠️\s*/, '')}`);
            }
        }

        // Keep evidence separate from feed descriptions so it cannot reset a publication
        // date, become permanent in the stored feed or survive its verification window.
        // One read of the broker map serves both the LoopNet size lookup and the direct inventory.
        let brokerMap: Promise<string> | undefined;
        const brokerPage = (url: string) => url === BROKER_MAP ? (brokerMap ??= publicPage(url)) : publicPage(url);
        const listingResearch = process.env.SKIP_RSS === 'true' ? null
            : await refreshListings(DOCS_DIR, rssItems, allItems, brokerPage).catch(() => {
                log('warn', 'Availability evidence refresh failed. Keeping the previous file.');
                return { status: 'failed' };
            });
        if (listingResearch) {
            log('info', 'Availability evidence', listingResearch);
            if ('status' in listingResearch || listingResearch.broker === 'unavailable') {
                const message = 'Industrial listing verification unavailable. Check feed-health.json for unverified offers.';
                log('warn', message);
                if (process.env.GITHUB_ACTIONS) console.log('::warning title=Availability coverage::' + message);
            }
        }

        if (process.env.SKIP_RSS !== 'true') {
            // On failure the previous file stays; its verification dates expire within a day.
            await refreshBrokerInventory(DOCS_DIR, brokerPage)
                .then(result => log('info', 'Broker inventory', result))
                .catch(() => log('warn', 'Broker inventory unavailable. No unverified listing will ship.'));
        }

        // Region count summary
        const regionCounts = { NJ: 0, PA: 0, FL: 0, National: 0 };
        for (const item of rssItems) {
            const text = ((item.title || '') + ' ' + (item.description || '')).toUpperCase();
            if (TARGET_REGIONS.some(r => text.includes(r) && (r.includes('NJ') || r.includes('NEW JERSEY') || r.includes('NEWARK') || r.includes('JERSEY CITY') || r.includes('LINDEN') || r.includes('SECAUCUS')))) regionCounts.NJ++;
            else if (TARGET_REGIONS.some(r => text.includes(r) && (r.includes('PA') || r.includes('PENNSYLVANIA') || r.includes('PHILADELPHIA') || r.includes('LEHIGH') || r.includes('ALLENTOWN')))) regionCounts.PA++;
            else if (TARGET_REGIONS.some(r => text.includes(r) && (r.includes('FL') || r.includes('FLORIDA') || r.includes('MIAMI') || r.includes('ORLANDO') || r.includes('TAMPA') || r.includes('JACKSONVILLE') || r.includes('BROWARD')))) regionCounts.FL++;
            else regionCounts.National++;
        }
        log('info', `Region breakdown: NJ=${regionCounts.NJ} PA=${regionCounts.PA} FL=${regionCounts.FL} National=${regionCounts.National}`);

        // === STEP 4.5: Predicted-publish simulation (Path A) ===
        // For every item, simulate whether it would survive the send-time per-section
        // publishing filters + section caps. Stamps:
        //   _predictedPublish: boolean
        //   _predictedReason: string  (WOULD_PUBLISH / CAP_OVERFLOW / FAILED_PUBLISH_FILTER /
        //                              REJECT_WRONG_PROPERTY_TYPE / EXCLUDED / ...)
        //   _tier: 'A' | 'B' | 'C' | 'D'
        // The SPA reads these to show predicted-publishable items by default and reveal
        // reasons with ?debug=1.
        try {
            const publishedCount = stampPredictedPublish(rssItems);
            for (const item of rssItems) {
                // Source-tier lookup: derive from feeds.json entry that produced this item.
                const feedName = ((item as any)._source?.feedName || (item as any).source || '').toLowerCase();
                let tier = 'C';
                for (const feed of (RSS_FEEDS as any[])) {
                    const fname = (feed.name || '').toLowerCase();
                    if (fname && (feedName.includes(fname) || fname.includes(feedName))) {
                        tier = feed.tier || 'C';
                        break;
                    }
                }
                (item as any)._tier = tier;
            }
            log('info', `Predicted publish: ${publishedCount} of ${rssItems.length} items would ship today (capped)`);
        } catch (e) {
            log('warn', 'Predicted-publish simulation failed: ' + (e as Error).message);
        }

        // === STEP 4.6: Woodmont rubric LLM second-pass ===
        // Enrollment ignores stored verdicts on copies only. Rejected and overflow
        // candidates can be reconsidered; failed calls preserve their old verdicts.
        // The four-minute budget, providers and delivery policy are unchanged.
        let editorialReview: Awaited<ReturnType<typeof reviewEditorialCandidates>> | undefined;
        try {
            editorialReview = await reviewEditorialCandidates(rssItems);
            log('info', 'Woodmont LLM classification complete', editorialReview);
            if (process.env.GITHUB_ACTIONS && editorialReview.remaining > editorialReview.candidates / 2) {
                console.log('::warning title=Editorial review degraded::' + editorialReview.classified
                    + ' of ' + editorialReview.candidates + ' candidates reviewed. Check provider availability in feed health.');
            }
        } catch (e) {
            log('warn', 'Woodmont LLM classification failed: ' + (e as Error).message);
        }

        // === STEP 5: Enrich articles with og:image thumbnails ===
        const pages: Pages = new Map();
        await enrichArticleImages(rssItems,pages);
        if (process.env.SKIP_SCRAPERS === 'true' && process.env.SKIP_RSS !== 'true'
            && feedCoverage?.status !== 'degraded' && Date.now()-startTime < 13*60000) {
            try {
                log('info','Briefing preview (unselected candidates may include repeats)',previewBuild(rssItems,DOCS_DIR,pages));
            } catch { log('warn','Briefing preview unavailable. Keeping original candidates.'); }
        }
        pages.clear();

        // Ensure docs directory exists
        if (!fs.existsSync(DOCS_DIR)) {
            fs.mkdirSync(DOCS_DIR, { recursive: true });
        }

        // Generate and write RSS XML
        const rssXML = generateRSSXML(rssItems);
        fs.writeFileSync(path.join(DOCS_DIR, 'rss.xml'), rssXML, 'utf8');
        log('info', 'Generated docs/rss.xml', { itemCount: rssItems.length });

        // Generate and write JSON feed
        // Debug: Check how many items have descriptions
        const withDesc = rssItems.filter(i => i.description && i.description.trim().length > 0).length;
        const withoutDesc = rssItems.filter(i => !i.description || i.description.trim().length === 0).length;
        log('info', `Description check before JSON generation`, { withDesc, withoutDesc, sample: rssItems.slice(0, 3).map(i => ({ title: (i.title || '').substring(0, 30), descLen: (i.description || '').length })) });

        const feedJSON = writeEditorialFeed(rssItems, path.join(DOCS_DIR, 'feed.json'));
        log('info', 'Generated docs/feed.json', { itemCount: rssItems.length });

        // Website-only 90-day archive; the newsletter keeps reading feed.json alone.
        // A failure leaves the last valid archive.json untouched and is reported as an
        // error, but does not stop the build: the send workflow runs this same build.
        try {
            const archive = writeSiteArchive(DOCS_DIR, (feedJSON as any).items || []);
            log('info', 'Updated docs/archive.json', { itemCount: archive.count, oldestArticle: archive.oldest });
        } catch (e) {
            const message = 'Website archive NOT updated; the previous archive.json is unchanged: ' + (e as Error).message;
            log('error', message);
            if (process.env.GITHUB_ACTIONS) console.log(`::error title=Website archive not updated::${message.replace(/\r?\n/g, ' ')}`);
        }

        // Generate Feed Health Report
        // Load previous health report for reliability history
        let previousHealthReport: any = undefined;
        try {
            const prevPath = path.join(DOCS_DIR, 'feed-health.json');
            if (fs.existsSync(prevPath)) {
                previousHealthReport = JSON.parse(fs.readFileSync(prevPath, 'utf-8'));
            }
        } catch { /* ignore */ }
        const feedHealthReport = generateFeedHealthReport(results, previousHealthReport);
        Object.assign(feedHealthReport, {
            editorialReview: editorialReview ?? { status: 'failed-before-completion' },
            aiDegraded: !editorialReview || editorialReview.failed > 0 || editorialReview.remaining > 0,
            // null on a scraper-only build (SKIP_RSS); the send reads this to flag an outage.
            coverage: feedCoverage ?? null,
            listingResearch,
        });
        fs.writeFileSync(path.join(DOCS_DIR, 'feed-health.json'), JSON.stringify(feedHealthReport, null, 2), 'utf8');
        log('info', 'Generated docs/feed-health.json', { feedCount: feedHealthReport.feeds.length });

        // Archive a daily feed-health summary to a flat CSV for Power BI time-series
        // (feed-health.json itself is overwritten each build, so it's only "today").
        // One row per day; a rebuild replaces that day's row.
        try {
            const fh = feedHealthReport as any;
            const day = (fh.generatedAt || new Date().toISOString()).slice(0, 10);
            const rs = fh.regionSummary || {};
            const ss = fh.scraperSummary || {};
            const header = 'date,totalFeeds,successfulFeeds,failedFeeds,totalFetched,totalKept,scrapersTotal,scrapersOk,scrapersFailed,njKept,paKept,flKept,usKept';
            const row = [day, fh.totalFeeds || 0, fh.successfulFeeds || 0, fh.failedFeeds || 0,
                fh.totalArticlesFetched || 0, fh.totalArticlesKept || 0,
                ss.total || 0, ss.successful || 0, ss.failed || 0,
                rs.NJ?.articlesKept || 0, rs.PA?.articlesKept || 0, rs.FL?.articlesKept || 0, rs.US?.articlesKept || 0
            ].join(',');
            const csvPath = path.join(DOCS_DIR, 'feed-health-history.csv');
            let rows: string[] = [];
            try { rows = fs.readFileSync(csvPath, 'utf8').trim().split('\n').filter(l => l && !l.startsWith('date,')); } catch { /* first run */ }
            rows = rows.filter(l => !l.startsWith(day + ',')); // replace same-day row on rebuild
            rows.push(row);
            rows.sort();
            fs.writeFileSync(csvPath, [header, ...rows].join('\n') + '\n', 'utf8');
            log('info', 'Appended feed-health-history.csv', { day, totalRows: rows.length });
        } catch (e) { log('warn', 'feed-health archive failed', { err: (e as Error).message }); }

        // Generate Raw Feed for the Raw Articles tab (all fetched items, 72h, cap 500)
        const feedItemIds = new Set(rssItems.map(item => item.id));
        const rawFeed = generateRawFeed(allItems, feedItemIds);
        fs.writeFileSync(path.join(DOCS_DIR, 'raw-feed.json'), JSON.stringify(rawFeed), 'utf8');
        log('info', 'Generated docs/raw-feed.json', {
            rawCount: (rawFeed as any).stats.included_in_raw,
            totalFetched: (rawFeed as any).stats.total_fetched
        });

        // NOTE: docs/index.html is a separate vanilla JS implementation
        // Do NOT auto-copy frontend/index.html (React version) to docs/
        // The docs version is maintained separately for GitHub Pages

        const duration = Date.now() - startTime;
        log('info', 'Static build completed successfully', {
            durationMs: duration,
            totalArticles: rssItems.length,
            sourcesProcessed: fetchStats.totalSources
        });

    } catch (error) {
        log('error', 'Static build failed', {
            error: String(error),
            stack: error instanceof Error ? error.stack : undefined
        });
        throw error;
    }
}

// Feed generators (generateRSSXML, generateJSONFeed, generateRawFeed, generateFeedHealthReport)
// imported from ./feed-generators.ts
