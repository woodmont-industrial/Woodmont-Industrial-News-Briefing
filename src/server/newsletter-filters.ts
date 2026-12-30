import { leaseEvidence, publisherCorrections } from '../shared/publisher-corrections.js';
import { publisherLocation } from '../shared/publisher-location.js';
import { withListingEvidence } from '../shared/listing-evidence.js';
/**
 * Shared newsletter filtering logic — used by all newsletter variants.
 * Consolidates duplicated filter functions from email.ts into one place.
 */

import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { NormalizedItem } from '../types/index.js';
import { editorialVerdictFields } from '../filter/editorial-verdict.js';
import { isCompletedHeadlineDeal, isConstructionAnnouncement, newsletterCategory } from '../shared/development-signal.js';
import { isOppositionLedDataCenterHeadline, isServiceCompanyAcquisition, isNonStoryArtifact, isCompanyRecognitionHeadline } from '../shared/editorial-headline.js';
import { hasNewsletterTargetRegion, newsletterTargetCount, newsletterTargetMatches, hasExplicitNonTargetCity } from '../shared/newsletter-geography.js';
import { hasVerifiedTargetProperty, newsletterFactFields } from '../shared/newsletter-facts.js';
import { meetsDealThreshold, getDealScore, TRANSACTION_MIN_USD } from '../shared/deal-threshold.js';
import { dealEventFromTitleKey, sameStoryHeadlines, type DealEvent } from '../shared/url-utils.js';
import type { DiagnosticContext, Section } from './newsletter-diagnostics.js';
import { normTitle, titlesSimilar, recordNearDuplicateSuppressed } from './newsletter-diagnostics.js';
import { getPublisherName } from '../shared/publisher-name.js';
import { dcPolicyVerdict, dcDollarsB, dcMW, nonTargetTokens } from '../shared/dc-policy.js';
import {
    MAJOR_EXCLUDE_REGIONS, INTERNATIONAL_EXCLUDE,
    EXCLUDE_POLITICAL, EXCLUDE_NON_INDUSTRIAL, INDUSTRIAL_PROPERTY_KEYWORDS,
    RELEVANT_KEYWORDS, PEOPLE_ACTION_KEYWORDS, INDUSTRIAL_CONTEXT_KEYWORDS,
    TRANSACTION_ACTION_WORDS, APPROVAL_KEYWORDS, EXCLUDE_FROM_PEOPLE,
    APPROVED_DOMAINS, REGIONAL_SOURCES, BROKERAGE_SOURCES,
    isStrictlyIndustrial, STRONG_INDUSTRIAL_ASSET_RE, OUT_OF_MARKET_KEYWORDS,
    hasWrongPropertyType, hasStrongIndustrialOverride, isMarketingListingEvent, isWoodmontSubject
} from '../shared/region-data.js';

/** Count the same bounded geographic phrases used by the final email gate. */
function countRegionMatches(text: string): [number, number] {
    const excludes = MAJOR_EXCLUDE_REGIONS.reduce((n,r) => n + ((/^, [A-Z]{2}$/.test(r) ? (text.match(new RegExp(r + '\\b', 'g')) || []).length : text.split(r).length - 1)),0);
    return [newsletterTargetCount(text), excludes];
}

// =====================================================================
// TEXT HELPERS
// =====================================================================

export function getText(article: NormalizedItem): string {
    return `${article.title || ''} ${article.description || ''} ${(article as any).summary || ''}`.toLowerCase();
}

export function containsAny(text: string, keywords: string[]): boolean {
    return keywords.some(kw => text.includes(kw));
}

export function isPolitical(text: string): boolean {
    return containsAny(text, EXCLUDE_POLITICAL);
}

export function isIndustrialProperty(text: string): boolean {
    return isStrictlyIndustrial(text);
}

// =====================================================================
// DATE HELPERS
// =====================================================================

export function getValidDate(article: NormalizedItem): Date | null {
    const dateStr = (article as any).date_published || article.pubDate || (article as any).date_modified || article.fetchedAt;
    if (!dateStr) return null;
    const date = new Date(dateStr);
    if (isNaN(date.getTime())) return null;
    if (date > new Date()) return null;
    if (date < new Date('2020-01-01')) return null;
    return date;
}

// =====================================================================
// REGION FILTER
// =====================================================================

// Non-target US state full names + comma-prefixed codes. These are explicitly
// non-target and should win over any target term if mentioned earlier in the title.
const NON_TARGET_US_STATE_RE = /\b(?:Alabama|Arizona|Arkansas|California|Colorado|Connecticut|Delaware|Georgia|Hawaii|Idaho|Illinois|Indiana|Iowa|Kansas|Kentucky|Louisiana|Maine|Maryland|Massachusetts|Michigan|Minnesota|Mississippi|Missouri|Montana|Nebraska|Nevada|New Hampshire|New Mexico|New York|North Carolina|North Dakota|Ohio|Oklahoma|Oregon|Rhode Island|South Carolina|South Dakota|Tennessee|Texas|Utah|Vermont|Virginia|West Virginia|Wisconsin|Wyoming)\b/i;

// Non-US country names. Anything matching these in the title means the article
// is about a foreign deal and should fail Rule (c) regardless of mentions of NJ/PA/FL.
const NON_TARGET_COUNTRY_RE = /\b(?:Norway|Sweden|Finland|Denmark|Iceland|Germany|France|Spain|Italy|U\.K\.|United Kingdom|Britain|England|Scotland|Wales|Ireland|Netherlands|Belgium|Switzerland|Austria|Poland|Greece|Portugal|Russia|Ukraine|Turkey|Israel|UAE|Saudi Arabia|Qatar|Egypt|South Africa|Nigeria|Kenya|Madagascar|Morocco|Australia|New Zealand|China|Japan|Korea|India|Pakistan|Bangladesh|Vietnam|Thailand|Malaysia|Singapore|Indonesia|Philippines|Mexico|Brazil|Argentina|Chile|Colombia|Canada)\b/i;

// Government-body pattern. "Industrial Development Agency / Authority / Commission /
// Board / Corporation / District" — these are public-sector bodies that legitimately
// have "industrial" in their name but rarely concern actual NJ/PA/FL property deals.
const GOV_INDUSTRIAL_BODY_RE = /\b(?:industrial|economic)\s+development\s+(?:agency|authority|commission|council|board|corporation|district)\b/i;

// Listing-aggregator title patterns. CommercialSearch, LoopNet, PropertyShark titles
// are property listings sourced from a national catalog — most are NOT NJ/PA/FL. The
// articles slip through generic Google News queries despite the dedicated feeds being
// deactivated. Title patterns are distinctive:
//   - "Title - CommercialSearch" / "Title - LoopNet" / "Title - PropertyShark"
//   - "FOR LEASE | X SF | ..." (generic CommercialSearch format)
//   - "City Industrial Center: X SF Industrial For Lease - CommercialSearch"
// If the title matches a listing-aggregator pattern AND no target NJ/PA/FL token is
// present, reject as SOURCE_LISTING_AGGREGATOR_NO_TARGET. Preserves the rare case
// where a listing IS in target region (Huntingdon Valley PA, etc.).
const LISTING_AGGREGATOR_SUFFIX_RE = /\s+[-–—|]\s+(?:CommercialSearch|LoopNet|PropertyShark|Traded\.co|Crexi)\s*$/i;
const GENERIC_LISTING_TITLE_RE = /^(?:For\s+Lease|For\s+Sale|FOR\s+LEASE|FOR\s+SALE)\s*\|/i;
// CommercialSearch also runs news stories, so only its listing-format titles count as listings
const LISTING_ONLY_SITE_RE = /\s+[-–—|]\s+(?:LoopNet|PropertyShark|Traded\.co|Crexi)\s*$/i;
const LISTING_TITLE_WORDS_RE = /\bfor\s+(?:lease|sale|sublease)\b/i;
const STATED_ACREAGE_RE = /\b\d[\d,.]*\s*(?:-\s*)?(?:acres?|ac)\b/i;

/** A listing-site property page rather than a reported story */
function isListingAggregatorPage(article: NormalizedItem): boolean {
    const title = article.title || '';
    const source = (article as any).source || '';
    if (LISTING_ONLY_SITE_RE.test(title) || /^(?:LoopNet|PropertyShark|Crexi)$/i.test(source)) return true;
    return GENERIC_LISTING_TITLE_RE.test(title)
        || (LISTING_AGGREGATOR_SUFFIX_RE.test(title) && LISTING_TITLE_WORDS_RE.test(title));
}

// Active ACQUISITION verbs whose grammatical subject is the buyer and whose object is the
// asset. Used by Rule (a): if a target token is the buyer (before the verb) but the asset
// (after the verb) carries no target token, the property is out-of-region. Disposition verbs
// (sells/sold) are deliberately EXCLUDED — "Industrial property in Miami-Dade sold for $51M"
// is passive, with the target token naming the ASSET, not a seller.
const ACQUISITION_VERB_RE = /\b(?:buys|bought|buying|acquires?|acquired|acquiring|purchas(?:es|ed|ing)|snaps?\s+up|snapped\s+up|picks?\s+up|picked\s+up|scoops?\s+up|scooped\s+up|nabs?|nabbed|grabs?|grabbed)\b/i;

const SITE_SEARCH_VERB_RE = /\b(?:seeks?|seeking|eyes|eyeing|scouts?|scouting|hunts?\s+for|looks?\s+for)\s+(?:a\s+|new\s+|more\s+)?(?:property|properties|site|sites|land|location|space)\b/i;

// Target-region presence test for a raw text SEGMENT (used positionally in Rule a).
// Uses the same qualified geographic evidence as the final email gate.
function segmentHasTarget(segment: string): boolean {
    return hasNewsletterTargetRegion(segment);
}

/**
 * AUTOMATIC GEOGRAPHY FAILURES — three structural rules that reject articles
 * before the positive-evidence check runs. Implements the rules from the
 * Woodmont News Briefing spec (May 2026):
 *
 *   (a) NJ/PA/FL company doing a deal in another state or country.
 *       Detected indirectly: when a non-target country/state appears in the title
 *       AND no target token appears earlier, the article is about a non-target
 *       deal even if a target term also appears (Rule c handles this).
 *
 *   (b) Government agency with "industrial" in its name unless tied to a specific
 *       NJ/PA/FL property. Pattern: "X Industrial Development Agency/Authority/etc"
 *       without an explicit NJ/PA/FL city/county nearby.
 *
 *   (c) Primary location is outside NJ/PA/FL even if NJ/PA/FL is mentioned in
 *       passing. Detected by FIRST geographic phrase position in the title.
 *
 * Returns { fails: boolean, reason: string } so callers can log the specific rule.
 */
export function hasGeographicFailure(article: NormalizedItem): { fails: boolean; reason: string } {
    const title = (article.title || '').trim();
    const description = (article as any).description || (article as any).summary || '';
    const fullText = `${title} ${description}`;

    // Rule (b): government industrial-development body without target-region property
    if (GOV_INDUSTRIAL_BODY_RE.test(fullText)) {
        if (!hasNewsletterTargetRegion(fullText)) {
            return { fails: true, reason: 'GOV_AGENCY_NO_TARGET_PROPERTY' };
        }
    }

    // Rule (d): listing-aggregator titles (CommercialSearch / LoopNet / PropertyShark
    // / Traded.co / Crexi) — reject if no target NJ/PA/FL token in title or summary.
    // Preserves Huntingdon Valley PA, Jersey City NJ, Doral FL, etc.; kills Valencia
    // CA, Torrance CA, Santa Clarita CA, Morisset NSW, Numancia Spain, etc.
    if (LISTING_AGGREGATOR_SUFFIX_RE.test(title) || GENERIC_LISTING_TITLE_RE.test(title)) {
        if (!hasNewsletterTargetRegion(fullText)) {
            return { fails: true, reason: 'SOURCE_LISTING_AGGREGATOR_NO_TARGET' };
        }
    }

    // Rule (c): primary location is non-target. Find earliest non-target country
    // or non-target US state and earliest target phrase. If non-target appears
    // before target (or no target at all), reject.
    const verbMatch = title.match(ACQUISITION_VERB_RE);
    // A buyer's qualified home city is not the location of the acquired asset.
    const assetText = verbMatch ? title.slice(verbMatch.index! + verbMatch[0].length) : title;
    if (hasExplicitNonTargetCity(assetText)) {
        return { fails: true, reason: 'PRIMARY_LOCATION_NON_TARGET' };
    }
    const targetMatch = newsletterTargetMatches(assetText)[0];
    const excludeStateMatch = assetText.match(NON_TARGET_US_STATE_RE);
    const excludeCountryMatch = assetText.match(NON_TARGET_COUNTRY_RE);

    const targetIdx = targetMatch?.index ?? Infinity;
    const excludeStateIdx = excludeStateMatch?.index ?? Infinity;
    const excludeCountryIdx = excludeCountryMatch?.index ?? Infinity;
    const earliestExclude = Math.min(excludeStateIdx, excludeCountryIdx);

    if (earliestExclude !== Infinity && earliestExclude < targetIdx) {
        return { fails: true, reason: 'PRIMARY_LOCATION_NON_TARGET' };
    }

    // Rule (a): buyer's home market is in-region but the asset is NOT. Pattern:
    //   "<Target> [company noun] buys/acquires/grabs <place> …"
    // The target token is the ACQUIRER (subject, before the deal verb). If NO target token
    // appears in the asset position (after the verb), the property is out-of-region even
    // though a target term is present — the term just names the buyer's home. Catches
    // "Miami investment group buys Temecula industrial park" and "New Jersey-based firm
    // acquires Dallas portfolio". Requiring a target token BEFORE the verb keeps headlines
    // whose subject isn't a target market untouched ("Legacy, Commerce Park grab two
    // Moonachie industrial buildings" has no target token before "grab", so it never fires).
    if (verbMatch) {
        const verbIdx = title.indexOf(verbMatch[0]);
        const buyerSeg = title.slice(0, verbIdx);
        const assetSeg = title.slice(verbIdx + verbMatch[0].length);
        if (segmentHasTarget(buyerSeg) && !segmentHasTarget(assetSeg)) {
            return { fails: true, reason: 'PRIMARY_LOCATION_NON_TARGET' };
        }
    }
    // Passive sale headlines can name only the buyer's home region.
    const soldTo = /\bsold\b[^,;]{0,60}?\bto\s+(?:an?\s+)?(?:new jersey|pennsylvania|florida|nj|pa|fl)(?:-based)?\s+(?:real estate|investment|investor|buyer|firm|group|company|developer)\b/i.exec(title);
    if (soldTo && !segmentHasTarget(title.slice(0, soldTo.index)) && !hasVerifiedTargetProperty(article)) {
        return { fails: true, reason: 'PRIMARY_LOCATION_NON_TARGET' };
    }
    // Same shape for a site search: "Florida company seeks property in South Bend" names the
    // searcher's home, not the property. Limited to a sought property/site/space, so
    // "Miami landlord seeks tenants" is untouched.
    const searchMatch = title.match(SITE_SEARCH_VERB_RE);
    if (searchMatch) {
        const buyerSeg = title.slice(0, searchMatch.index!);
        const assetSeg = title.slice(searchMatch.index! + searchMatch[0].length);
        if (segmentHasTarget(buyerSeg) && !segmentHasTarget(assetSeg)) {
            return { fails: true, reason: 'PRIMARY_LOCATION_NON_TARGET' };
        }
    }

    return { fails: false, reason: '' };
}

export function isTargetRegion(article: NormalizedItem): boolean {
    const text = `${article.title || ''} ${article.description || ''} ${(article as any).summary || ''}`.toUpperCase();
    const url = ((article as any).url || article.link || '').toLowerCase();

    // GUARD: AUTOMATIC GEOGRAPHY FAILURES (Woodmont News Briefing spec rules b + c)
    if (hasGeographicFailure(article).fails) return false;

    // BLOCK: international content — always reject
    if (INTERNATIONAL_EXCLUDE.some(term => text.includes(term))) return false;

    // BLOCK: unapproved source domains
    try {
        const hostname = new URL(url).hostname.replace('www.', '');
        if (!APPROVED_DOMAINS.some(d => hostname.includes(d))) return false;
    } catch { /* keep going if URL parse fails */ }

    // The company's own news is in-market by definition (2026-12-03).
    if (isWoodmontSubject(article.title || '')) return true;

    if (hasVerifiedTargetProperty(article)) return true;

    // INCLUDE if from a NJ/PA/FL regional source
    const isFromRegionalSource = REGIONAL_SOURCES.some(s => url.includes(s));

    // Use geographic-only terms (not CRE company names) for region matching.
    // "CBRE arranges financing in Arizona" should NOT pass because of "CBRE".
    const [geoTargetCount, excludeCount] = countRegionMatches(text);

    if (isFromRegionalSource) {
        if (excludeCount > geoTargetCount && excludeCount >= 1) return false;
        return true;
    }

    if (article.regions && article.regions.length > 0) {
        const hasTarget = article.regions.some(r => hasNewsletterTargetRegion(r));
        if (hasTarget) return true;
    }

    const hasGeoTarget = hasNewsletterTargetRegion(text);
    if (hasGeoTarget && geoTargetCount >= excludeCount) return true;

    return hasGeoTarget && excludeCount === 0;
}

/**
 * Exclude-region gate for the "relevant" section.
 * Relevant articles don't need to mention NJ/PA/FL (macro/national is OK),
 * but they MUST NOT be about a specific non-target city/region.
 * - "10-Year Yield Rises" → no region → allowed (national news)
 * - "Alabama Manufacturing Plant" → excluded region, no target → blocked
 * - "NJ Industrial Market" → target region → allowed
 * - "Varda Space Expands in El Segundo" → specific non-target city → blocked
 */
// Non-target cities/areas that MAJOR_EXCLUDE_REGIONS might miss (abbreviations, neighborhoods)
const EXCLUDE_CITIES_EXTRA = [
    'EL SEGUNDO', 'DFW', 'DALLAS-FORT WORTH', 'INLAND EMPIRE', 'SOCAL',
    'NORCAL', 'BAY AREA', 'SILICON VALLEY', 'RESEARCH TRIANGLE',
    // East Bay / Tri-Valley (CA) — quarterly broker "market report" titles that carry no
    // NJ/PA/FL token slipped through the relevant-section macro allowance (2026-07-15).
    'PLEASANTON', 'TRI-VALLEY',
    'RANCHO DOMINGUEZ', 'RANCHO CUCAMONGA', 'PERRIS', 'HESPERIA',
    'CORONA', 'FONTANA', 'REDLANDS', 'RIALTO', 'MORENO VALLEY',
    // Central Valley (CA) logistics hubs, named without a state (2026-11-13: "Example Developer Adds Tracy
    // Warehouse to West Region Industrial Portfolio" ran as national news)
    'TRACY', 'LATHROP', 'MANTECA', 'CENTRAL VALLEY',
    'CADDO PARISH', 'SHREVEPORT', 'NILES', 'WALKER, LOUISIANA', 'LOUISIANA',
    'TEMPLE, TX', 'COSTA MESA', 'OTAY MESA', 'CHINO', 'ONTARIO, CA',
    'NORTH CAROLINA', 'SOUTH CAROLINA',
    'NEW YORK', 'BROOKLYN', 'MANHATTAN', 'LONG ISLAND', 'QUEENS', 'BRONX', 'STATEN ISLAND',
    'WEST VILLAGE', 'EAST VILLAGE', 'GREENWICH VILLAGE', 'DUMBO', 'WILLIAMSBURG',
    'HARLEM', 'NOHO', 'NOLITA', 'RED HOOK', 'LOWER EAST SIDE',
    'CONNECTICUT', 'MASSACHUSETTS', 'BOSTON',
    'ROCKAWAY BOULEVARD', 'ROCKAWAY BLVD', 'JAMAICA, NY', 'JAMAICA, NEW YORK',
    'OZONE PARK', 'FAR ROCKAWAY', 'HOWARD BEACH',
    'GLENDALE, AZ', 'GRANTVILLE, GA', 'GRANTVILLE', 'MIDWEST',
    'CEDAR PARK', 'LA PORTE', 'CONCORD, NC', 'CONCORD, CA',
    'PLATTE CITY', 'ROCK ISLAND', 'KOKOMO', 'HILLSBORO, OR',
    'CENLA', 'CENTRAL LOUISIANA', 'BEEVILLE',
    'GRAND RAPIDS', 'KALAMAZOO', 'STOCKTON, CA', 'BOHEMIA, NY',
    'WATERVILLE', 'MAINE', 'BANGOR',
    'BUCKEYE', 'GAINESVILLE TIMES', 'GAINESVILLE, GA', 'ORANGE COUNTY', 'SCBIZ', 'FLORENCE, SC',
    'POOLER', 'TOPEKA', 'BENTON COUNTY', 'PARISHWIDE',
    'LONG ISLAND CITY', 'LIC ', ', LIC',
];

export function isNotExcludedRegion(article: NormalizedItem): boolean {
    const text = `${article.title || ''} ${article.description || ''} ${(article as any).summary || ''}`.toUpperCase();

    // Block international
    if (INTERNATIONAL_EXCLUDE.some(term => text.includes(term))) return false;

    // A headline that places the property outside the region is not national news
    // ("Florida company seeks property in South Bend")
    if (hasGeographicFailure(article).fails) return false;

    const [geoTargetCount, excludeCount] = countRegionMatches(text);
    const extraExcludeCount = EXCLUDE_CITIES_EXTRA.reduce((count, r) => count + ((/^, [A-Z]{2}$/.test(r) ? (text.match(new RegExp(r + '\\b', 'g')) || []).length : text.split(r).length - 1)), 0);
    const totalExclude = excludeCount + extraExcludeCount;

    // If mentions excluded region(s) but no target region → block
    if (totalExclude > 0 && geoTargetCount === 0) return false;
    // If more excluded than target → block
    if (totalExclude > geoTargetCount) return false;

    return true;
}

// =====================================================================
// SECTION FILTERS
// =====================================================================

/**
 * Hard reject if the Woodmont LLM rubric rejected the article at build time.
 * Used at the top of every per-section filter so Tier 3/Tier 4 backfill
 * can't sneak rejected items past the editorial gate.
 *
 * If the article wasn't classified (LLM failed or item is from before the
 * classifier was wired in), pass through — better to ship a rule-filter-OK
 * item than block everything on infrastructure failure.
 */
// The LLM rubric (_woodmontApprove) approves ~0% of availabilities and people — it wasn't
// calibrated for structured LoopNet listings or people-move blurbs, so for THOSE TWO
// sections a `false` verdict isn't a quality signal, it just zeroes the section (verified
// on run 28940971659: 0/34 availabilities and 0/4 people approved). There the rubric is
// ADVISORY: the deterministic gates (target region, industrial/property type, availability/
// people language, finalGate, pre-send scrub, dedup) remain the real quality bar. It stays
// HARD-BLOCKING for transactions and relevant, which the LLM does discriminate.
const RUBRIC_ADVISORY_SECTIONS = new Set<Section>(['availabilities', 'people']);

// The rubric prompt still states the retired flat 100K SF / $25M floor, so some transaction
// rejections say only that a deal is too small or too old. Size and age are this code's
// decisions (applyTransactionFilter's floor and the send's date window), so such a rejection
// is set aside for a deal in our markets that states its size or price. Any editorial reason
// alongside it (asset class, listing page, personnel, excluded market, no location) keeps
// the rejection binding. Publication windows remain the send selector's responsibility.
const SIZE_OR_AGE_REASON_RE = /\b(?:threshold|below|minimum|100K|100,000|deal size|older than 7 days|stale)\b/i;
const DEAL_SIZE_REASON_RE = /\b(?:transaction size|deal size|transactions? thresholds?|below (?:the )?(?:\$[\d.,]+[MB]?\s+)?thresholds?|size (?:not disclosed|requirement)|(?:50K|100K)\s*SF)\b/i;
const PENDING_DEAL_RE = /\b(?:(?:to|will|plans to|agrees to|in talks to|seeks to)\s+(?:acquire|purchase|buy|sell|lease)|(?:proposed|potential|pending)\s+(?:sale|acquisition|lease))\b/i;
// Data-center conversions already have their own coverage policy; this fallback
// is for industrial operating properties and should not re-add conversion rewrites.
const DATA_CENTER_CONVERSION_RE = /\b(?:to (?:become|build|convert)|for (?:an? )?|into (?:an? )?)\s*(?:new\s+)?data\s*cent(?:er|re)\b/i;
const PROPERTY_ADDITION_RE = /\badds?\s+(?:an?\s+)?(?:fully\s+occupied\s+)?\d[\d,.]*\s*(?:sf|sq\.?(?:\s*ft\.?)?|square\s+feet)\s+(?:industrial\s+building|warehouses?)\b/i;
const EDITORIAL_REASON_RE = /\b(?:Rule\s*(?:4|5|7|9|13)\b|wrong asset|asset class|listing|aggregator|personnel|hire|excluded|office|retail|residential|multifamily|apartment|political|opinion|data cent|not (?:an? )?industrial|industrial focus|location\b)/i;
export function isSizeOnlyRubricRejection(article: NormalizedItem): boolean {
    if ((article as any)._woodmontApprove !== false) return false;
    const reason = String((article as any)._woodmontReason || '');
    if (!SIZE_OR_AGE_REASON_RE.test(reason) || EDITORIAL_REASON_RE.test(reason)) return false;
    const deal = meetsDealThreshold(getText(article));
    if (deal.sizeSF === null && deal.priceMillion === null) return false;
    return isTargetRegion(article) && !hasGeographicFailure(article).fails;
}

// Geography is this code's decision, not the AI reviewer's (2026-12-17: an NVIDIA model
// rejected Polk County as "wrong region"; Groq rejected Port Elizabeth NJ assets as "likely
// outside NJ/PA/FL"). A rejection whose ONLY reason is region is set aside when the code finds
// clean target-region evidence: a target place, no excluded market, no geographic failure.
// Any other editorial reason (asset class, listing, personnel, data center, political ...)
// keeps the rejection binding, and so does an excluded-market token anywhere in the text.
const REGION_REASON_RE = /\b(?:wrong region|outside (?:the )?(?:target|our|defined|core|nj|pa|fl|new jersey|pennsylvania|florida)|not in (?:nj|pa|fl|new jersey|pennsylvania|florida|(?:a |the |our )?target)|non[- ]target (?:region|market)|out[- ]of[- ](?:region|market)|fails region|region requirement|cannot confirm nj|rule\s*9)\b/i;
const NON_REGION_EDITORIAL_RE = /\b(?:Rule\s*(?:3|4|5|7|13)\b|wrong asset|asset class|listing|aggregator|personnel|hire|excluded|office|retail|residential|multifamily|apartment|political|opinion|data cent|not (?:an? )?industrial|industrial focus|threshold|below|stale|older than|duplicate|sensitive|tragedy|geopolitical)/i;
export function isRegionOnlyRubricRejection(article: NormalizedItem): boolean {
    if ((article as any)._woodmontApprove !== false) return false;
    const reason = String((article as any)._woodmontReason || '');
    if (!REGION_REASON_RE.test(reason) || NON_REGION_EDITORIAL_RE.test(reason)) return false;
    if (!isTargetRegion(article) || hasGeographicFailure(article).fails) return false;
    const [targetCount, excludeCount] = countRegionMatches(getText(article).toUpperCase());
    return targetCount > 0 && excludeCount === 0;
}

function passesWoodmontRubric(article: NormalizedItem, diag: DiagnosticContext | undefined, section: Section): boolean {
    // The AI reviewer does not veto the company's own hires and deals (2026-12-03).
    if (isWoodmontSubject(article.title || '')) return true;
    const verdict = (article as any)._woodmontApprove;
    if (verdict === false && section === 'transactions' && isSizeOnlyRubricRejection(article)) {
        if (diag) diag.recordReject(section, 'RUBRIC_SIZE_ONLY_BYPASS');
        return true;
    }
    if (verdict === false && isRegionOnlyRubricRejection(article)) {
        if (diag) diag.recordReject(section, 'RUBRIC_REGION_ONLY_BYPASS');
        return true;
    }
    if (verdict === false) {
        if (RUBRIC_ADVISORY_SECTIONS.has(section)) {
            // Only OVERRIDE the LLM's 'no' when the item is CLEANLY target-region. A bypass
            // must never ship an item that also carries a non-target major market — e.g. the
            // CoStar people roundup "CBRE promotes Pittsburgh (PA ✓); JLL adds five to Chicago
            // (✗)" passes isTargetRegion on "Pittsburgh" but is off-target mixed content, which
            // is exactly what the LLM was right to reject. If any excluded-market token is
            // present, respect the rejection.
            const [, excludeCount] = countRegionMatches(getText(article).toUpperCase());
            if (excludeCount === 0) {
                // Audit trail: count how often the deterministic gates override the LLM.
                if (diag) diag.recordReject(section, 'RUBRIC_ADVISORY_BYPASS');
                return true;
            }
        }
        if (diag) diag.recordReject(section, 'WOODMONT_RUBRIC_REJECT');
        return false;
    }
    return true;
}

/** Relevant's editorial policy is independent of optional diagnostic labels. */
function generalFinanceInterview(a: NormalizedItem): boolean {
    return /\b(?:debt and equity|equity and debt|capital markets)\b/i.test(a.title || '')
        && /\b(?:on the|Q&A|interview)\b/i.test(a.title || '')
        && !STRONG_INDUSTRIAL_ASSET_RE.test(a.title || '') && !isTargetRegion(a);
}

function isCorporateFunding(title: string): boolean {
    return /\b(?:funding round|series [a-z] (?:funding|round|financing)|venture capital|valuation.*capital raise|capital raise.*valuation)\b/i.test(title)
        && !/\b(?:construction loan|project financing|refinanc(?:e|ing)|mortgage)\b/i.test(title);
}

// A completed sale cannot use a different section to escape a disclosed shortfall.
// Preserve leases, listings and truly undisclosed amounts under their existing rules.
export function belowSaleFloor(a: NormalizedItem): boolean {
    const title = a.title || '';
    const link = a.link || (a as any).url || '';
    // This publisher's headline carries neither figure. The deed and property
    // records in the article establish $4.35M and 32,857 SF.
    if (/^https:\/\/(?:www\.)?jaxdailyrecord\.com\/news\/2026\/dec\/29\/west-jacksonville-freight-facility-sold\/?(?:[?#]|$)/i.test(link)) return true;
    if (PENDING_DEAL_RE.test(title) || /\b(?:for sale|sale[- ]leaseback financing|listed for|asking price)\b/i.test(title)) return false;
    if (!/\b(?:buys?|bought|sells?|sold|acquires?|acquired|purchases?|purchased|acquisition|sale|changes? hands|changed hands|snaps? up|picks? up|nabbed|nabs|trades? for)\b/i.test(title)) return false;
    const text = getText(a) + ' ' + ((a as any).content_text || '');
    const deal = meetsDealThreshold(text);
    if (deal.meetsSF || deal.meetsDollar || /\$[\d,.]+\s*(?:billion|bn|b)\b/i.test(text)) return false;
    const dollars = text.match(/\$([1-9]\d{0,2}(?:,\d{3}){1,3}|\d{5,})(?![\d,])/);
    if (dollars && Number(dollars[1].replace(/,/g, '')) >= TRANSACTION_MIN_USD) return false;
    return deal.priceMillion !== null || deal.sizeSF !== null || !!dollars;
}

export function passesRelevantEditorialVerdict(article: NormalizedItem, diag?: DiagnosticContext): boolean {
    if (belowSaleFloor(article) || generalFinanceInterview(article) || isCorporateFunding(article.title || '') || isNonStoryArtifact(article.title || '') || isOppositionLedDataCenterHeadline(article.title || '') || isServiceCompanyAcquisition(article)
        || dcVerdictOf(article) === 'reject-oor') {
        if (diag) diag.recordReject('relevant', 'SECTION_RULE_FAILED');
        return false;
    }
    if ((article.category === 'transactions' || (article as any)._routedFromTransactions)
        && (article as any)._woodmontApprove === false) {
        const reason = String((article as any)._woodmontReason || '');
        if (DEAL_SIZE_REASON_RE.test(reason) && !EDITORIAL_REASON_RE.test(reason) && hasRegionalDealEvidence(article)) {
            if (diag) diag.recordReject('relevant', 'RUBRIC_SIZE_ONLY_BYPASS');
            return true;
        }
    }
    return passesWoodmontRubric(article, diag, 'relevant');
}

export function applyStrictFilter(items: NormalizedItem[], keywords: string[], sectionName: string, diag?: DiagnosticContext, diagSection?: Section): NormalizedItem[] {
    const filtered = items.filter(article => {
        if (!passesRelevantEditorialVerdict(article, diag)) return false;
        const text = getText(article);
        if (isPolitical(text)) {
            if (diag && diagSection) diag.recordReject(diagSection, 'POLITICAL_CONTENT');
            return false;
        }
        // Industrial gate — reject apartments, retail, office, etc.
        if (!isStrictlyIndustrial(text)) {
            if (diag && diagSection) diag.recordReject(diagSection, 'NOT_INDUSTRIAL');
            return false;
        }
        if (!containsAny(text, keywords)) {
            if (diag && diagSection) diag.recordReject(diagSection, 'NO_RELEVANT_KEYWORDS');
            return false;
        }
        return true;
    });
    console.log(`🔍 ${sectionName}: ${items.length} → ${filtered.length} (strict filter)`);
    return filtered;
}

// A new lease and a renewal can fill one property together. Its area does
// not establish either tenant's footprint. Require a publisher-stated unit.
const MIXED_LEASE = /\b(?:new\s+)?lease\s*(?:,\s*(?:and\s+)?|and\s+|&\s*|plus\s+)(?:a\s+)?(?:lease\s+)?renewal\b/i;
function hasIndividualLease(article: NormalizedItem): boolean {
    const evidence = (newsletterFactFields(article)._newsletterFacts as { evidence?: string[] } | undefined)?.evidence || [];
    const text = [article.description || '', ...evidence].join(' ');
    const units = /\b[\d,]+(?:\.\d+)?\s*k?[ -]*(?:sf|sq\.?\s*ft\.?|square[ -](?:feet|foot))\s+(?:new\s+)?(?:lease|renewal)\b/gi;
    return [...text.matchAll(units)].some(m => {
        const prefix = text.slice(0, m.index).trimEnd();
        return !/\b(?:total|combined|totaling|aggregate|across|up to)$/i.test(prefix) && meetsDealThreshold(m[0]).meetsSF;
    });
}

export function applyTransactionFilter(items: NormalizedItem[], diag?: DiagnosticContext): NormalizedItem[] {
    const filtered = items.filter(article => {
        if (isNonStoryArtifact(article.title || '') || isConstructionAnnouncement(article)) {
            if (diag) diag.recordReject('transactions', 'SECTION_RULE_FAILED');
            return false;
        }
        if (!passesWoodmontRubric(article, diag, 'transactions')) return false;
        const text = getText(article);
        if (isPolitical(text)) { if (diag) diag.recordReject('transactions', 'POLITICAL_CONTENT'); return false; }
        // Hard property-type guard. Office/residential/retail/hospitality/self-storage
        // articles get rejected here even if description is empty (paywalled/title-only
        // items where isIndustrialProperty's EXCLUDE_NON_INDUSTRIAL check would miss them).
        if (hasWrongPropertyType(text) && !hasStrongIndustrialOverride(text)) {
            if (diag) diag.recordReject('transactions', 'WRONG_PROPERTY_TYPE');
            return false;
        }
        if (!isIndustrialProperty(text)) { if (diag) diag.recordReject('transactions', 'NOT_INDUSTRIAL'); return false; }
        // LISTING EVENT (2026-07-29): a property/site being listed/marketed/offered is an
        // availability, not a transaction — reject it here BEFORE the approval-keyword bypass and
        // the SF threshold so neither can re-admit it. Completed deals are excluded inside the helper.
        if (isMarketingListingEvent(article.title || '', { headline: true }) || isMarketingListingEvent(text)) {
            if (diag) diag.recordReject('transactions', 'LISTING_EVENT_NOT_DEAL');
            return false;
        }
        if (MIXED_LEASE.test(article.title || '') && !hasIndividualLease(article)) {
            if (diag) diag.recordReject('transactions', 'SECTION_RULE_FAILED');
            return false;
        }
        // Project approvals/zoning are ALWAYS relevant (no threshold needed)
        if (containsAny(text, APPROVAL_KEYWORDS)) return true;
        // Transaction must clear the deal-size floor stated in the newsletter footer
        // (≥50K SF or ≥$10M). Previously a TRANSACTION_ACTION_WORDS match alone bypassed
        // this — that's how a $3.5M Metuchen sale slipped through on 2026-04-30.
        const hasAction = containsAny(text, TRANSACTION_ACTION_WORDS);
        const threshold = meetsDealThreshold(text);
        const meetsThreshold = threshold.meetsSF || threshold.meetsDollar;
        if (meetsThreshold) return true;
        // Below threshold but action-worded: only allow if SF is at least half the floor
        // (so a clearly real but smaller deal can still come through, not random mentions)
        if (hasAction && threshold.sizeSF !== null && threshold.sizeSF >= 50000) return true;
        if (diag) diag.recordReject('transactions', 'BELOW_DEAL_THRESHOLD');
        return false;
    });
    console.log(`🔍 Transactions: ${items.length} → ${filtered.length} (threshold filter)`);
    return filtered;
}

// A local fallback needs a closed deal in the headline. A price or size alone
// can be a construction budget, asking price, or forecast.
function hasRegionalDealEvidence(article: NormalizedItem): boolean {
    const title = article.title || '';
    const text = getText(article);
    if (PENDING_DEAL_RE.test(title) || DATA_CENTER_CONVERSION_RE.test(title) || isConstructionAnnouncement(article)) return false;
    if (isMarketingListingEvent(title, { headline: true }) || isMarketingListingEvent(text)) return false;
    if (!isTargetRegion(article) || isPolitical(text)) return false;
    if (hasWrongPropertyType(text) && !hasStrongIndustrialOverride(text)) return false;
    if (!isIndustrialProperty(text)) return false;
    // isIndustrialProperty passes general CRE terms such as "REIT", so a deal routed here must also
    // name an industrial asset (2026-12-10: "Flagship REIT ... $5 Million Purchase Of Lake Erie-Area
    // Community", a residential community, shipped in Relevant on the size-only bypass).
    // A plain building or facility still counts: hasWrongPropertyType above has already ruled out
    // office, retail and housing ("Terreno buys 18,000 sq. ft. Carlstadt facility" must stay).
    if (!STRONG_INDUSTRIAL_ASSET_RE.test(text) && !/\b(?:facilit(?:y|ies)|buildings?|data\s+cent(?:er|re)s?)\b/i.test(text)) return false;
    // The company's own leases and purchases route to Relevant whatever their size (2026-12-03:
    // "Woodmont inks two leases … Jupiter industrial park" fell below the Transactions floor).
    if (isWoodmontSubject(title) && /\b(?:leases?|tenants?|acquires?|buys|sells|sold|lands?|signs?|inks?|secures?|completes?)\b/i.test(title)) return true;
    if (MIXED_LEASE.test(title) && /\b(?:secures?|signs?|executes?|inks?|completes?)\b/i.test(title)) return true;
    return isCompletedHeadlineDeal(title)
        || PROPERTY_ADDITION_RE.test(title)
        || /\b(?:lands?|secures?|obtains?)\b.{0,65}\b(?:loan|financing)\b/i.test(title)
        || /\b(?:facilitates?|brokers?|arranges?)\s+(?:a\s+)?new\s+(?:industrial\s+)?lease\b/i.test(title)
        // A brokered sale is a completed deal even without a price (2026-12-03: "Cushman & Wakefield
        // arranges sale of shallow-bay industrial properties in Englewood and Carlstadt" was dropped).
        || /\b(?:arranges?|arranged|brokers?|brokered|facilitates?|facilitated|negotiates?|negotiated)\s+(?:the\s+)?(?:\$[\d.,]+\s*[MB]\s+)?(?:sale|purchase|acquisition)\s+of\b/i.test(title);
}

export function isRoutableRegionalDeal(article: NormalizedItem): boolean {
    return hasRegionalDealEvidence(article) && passesRelevantEditorialVerdict(article);
}

export function applyAvailabilityFilter(items: NormalizedItem[], diag?: DiagnosticContext): NormalizedItem[] {
    const filtered = items.filter(article => {
        if (isNonStoryArtifact(article.title || '')) {
            if (diag) diag.recordReject('availabilities', 'SECTION_RULE_FAILED');
            return false;
        }
        if (isConstructionAnnouncement(article)) {
            if (diag) diag.recordReject('availabilities', 'CATEGORY_MISMATCH');
            return false;
        }
        const statedSize = meetsDealThreshold(getText(article)).sizeSF;
        // The smallest qualifying target-market lease/availability exceeds 15K SF.
        // A known smaller space fails in every market; unknown-size entitled land
        // and other existing availability policies are left to their own gates.
        if (statedSize !== null && statedSize <= 15000) {
            if (diag) diag.recordReject('availabilities', 'BELOW_DEAL_THRESHOLD');
            return false;
        }
        // A bare listing-site page carries only an address; without a size or acreage the
        // threshold can't be checked (260 Walsh Dr / 905 E 129th Ave, 2026-11-10/11).
        if (statedSize === null && isListingAggregatorPage(article) && !STATED_ACREAGE_RE.test(getText(article))) {
            if (diag) diag.recordReject('availabilities', 'SECTION_RULE_FAILED');
            return false;
        }
        if (!passesWoodmontRubric(article, diag, 'availabilities')) return false;
        const text = getText(article);
        if (isPolitical(text)) { if (diag) diag.recordReject('availabilities', 'POLITICAL_CONTENT'); return false; }
        // LISTING EVENT (2026-07-29): a property/site being listed/marketed/offered is an
        // availability even when the present-tense verb ("lists") isn't in availabilityWords and
        // even if no size is stated (entitled land being marketed). Still requires industrial.
        if (isMarketingListingEvent(text) && isIndustrialProperty(text)) return true;
        // Accept availability-specific language
        const availabilityWords = [
            'available', 'for sale', 'for lease', 'listing', 'on the market',
            'seeking buyer', 'buyer wanted', 'now leasing', 'now available',
            'seeking tenants', 'for sublease', 'sublease', 'space available',
            'build-to-suit', 'vacant', 'vacancy', 'spec', 'coming to market',
        ];
        if (containsAny(text, availabilityWords)) return true;
        if (!isIndustrialProperty(text)) { if (diag) diag.recordReject('availabilities', 'NOT_INDUSTRIAL'); return false; }
        const threshold = meetsDealThreshold(text);
        if (threshold.meetsSF || (threshold.sizeSF !== null && threshold.sizeSF > 0)) return true;
        if (diag) diag.recordReject('availabilities', 'SECTION_RULE_FAILED');
        return false;
    });
    console.log(`🔍 Availabilities: ${items.length} → ${filtered.length} (threshold filter)`);
    return filtered;
}

// =====================================================================
// PEOPLE-ACTION GATING (2026-07-24)
// =====================================================================

// Ambiguous verbs a COMPANY (not a person) can trigger — "wins an AWARD", "is SELECTED",
// "ANNOUNCED news". Counted as a people-action ONLY when a person/role signal is present.
const PEOPLE_ACTION_AMBIGUOUS = ['award', 'awarded', 'selected', 'recognized', 'honored', 'announces', 'announced'];

// Title/role keywords — presence strongly signals a real person. (Kept here so the
// people-action gate below and the re-categorization pass both use one definition.)
const PERSON_ROLE_KEYWORDS = [
    'ceo', 'cfo', 'coo', 'cio', 'cto', 'president', 'chairman', 'chairwoman',
    'vice president', 'vp ', 'svp ', 'evp ', 'managing director',
    'director', 'principal', 'partner', 'executive', 'officer',
    'broker', 'head of', 'chief', 'senior advisor',
    'board of directors', 'board member', 'to board', 'advisory board',
];

// Word-bounded EDA — avoids the "NJEDA" substring false positive the bare 'eda' token caused.
const EDA_TOKEN_RE = /\beda\b/i;

// "Joins" is a personnel verb ONLY when a PERSON joins INTO A ROLE (2026-10-20).
// A developer's "<Surname> joins <firm> as vice president of acquisitions" hire was rejected
// NO_PEOPLE_ACTION (no 'joins' in the action list), while a bare title-level JOINS — and the body
// word "joined" — were already accepted elsewhere, so "<Company> joins tech firms' push to
// standardize data center development" could be relocated into People. Companies join ventures,
// coalitions and boards too, so the JOINER must look like a person, not just the role words.
// Title-only: the subject of a headline is reliable, an enriched description is not.
const PERSONAL_ROLE = 'ceo|cfo|coo|cio|cto|president|vice[- ]president|vice[- ]chair(?:man|woman)?|chair(?:man|woman)?|vp|svp|evp|managing director|executive director|director|principal|managing partner|senior partner|founding partner|chief|head of|broker|officer|general counsel|counsel|senior advisor';
// "<role> [name…] joins". Group 1 is what sits between the role and the verb — the joiner's name,
// which must ALSO pass the organisation check ("Mortgage broker <X> Realty joins …" is a company).
// Words BEFORE the role describe a prior employer ("Former <firm> vice chairman joins") and are not checked.
const ROLE_THEN_JOINS_RE = /\b(?:president|vice[- ]president|vice[- ]chair(?:man|woman)?|chair(?:man|woman)|managing director|executive director|principal|broker|ceo|cfo|coo)((?:\s+[\w.'&-]+){0,3})\s+join(?:s|ed)\b/i;
const JOINS_AS_ROLE_RE = new RegExp(`\\bjoin(?:s|ed|ing)?\\b[^|]{0,80}?\\bas\\s+(?:(?:a|an|the|its|their|new)\\s+)?(?:[\\w&'-]+\\s+){0,3}?(?:${PERSONAL_ROLE})\\b`, 'i');
// Bare "partner" is also a corporate role ("joins venture as partner"), so it counts only when the
// joiner is a capitalised personal name ("Jane Doe joins <brokerage> as partner").
const JOINS_AS_PARTNER_RE = /\bjoin(?:s|ed|ing)?\b[^|]{0,80}?\bas\s+(?:(?:a|an|the|its|their|new)\s+)?partner\b/i;
const JOINS_BOARD_RE = /\bjoin(?:s|ed)\b[^|]{0,60}?\bboard\b/i;
// A joiner containing any of these is an organisation or a thing, not a person.
const NON_PERSON_JOINER_RE = /\b(?:capital|industrial|logistics|partners|group|realty|properties|property|holdings|trust|funds?|ventures?|investments?|investors?|advisors|management|llc|inc|corp|corporation|company|companies|co|reit|development|developers?|associates|bank|equity|global|estate|tenants?|firms?|owners?|landlords?|operators?|lenders?|retailers?|manufacturers?|startups?|brands?|coalition|alliance|council|county|city|township|authority|agency|university|warehouse|distribution|technologies|technology|tech|systems|solutions|services|energy|power|foods?|former)\b/i;

// The headline's subject: text before the join verb, minus a leading label ("Movers:", "People |").
function joinerOf(title: string): string | null {
    const m = /\bjoin(?:s|ed|ing)?\b/i.exec(title);
    return m ? title.slice(0, m.index).split(/[:|]/).pop()!.trim() : null;
}
function isPersonLike(phrase: string): boolean {
    const words = phrase.split(/\s+/).filter(Boolean);
    return words.length >= 1 && words.length <= 4 && !NON_PERSON_JOINER_RE.test(phrase);
}
// Stricter: two or three capitalised name words ("Jane Doe", "Jane Q. Doe").
function isPersonalName(phrase: string): boolean {
    const words = phrase.split(/\s+/).filter(Boolean);
    return words.length >= 2 && words.length <= 3 && words.every(w => /^[A-Z][A-Za-z'.-]*$/.test(w))
        && !NON_PERSON_JOINER_RE.test(phrase);
}

export function isPersonnelJoin(title: string): boolean {
    const roleThen = ROLE_THEN_JOINS_RE.exec(title);
    if (roleThen && !NON_PERSON_JOINER_RE.test(roleThen[1])) return true;
    const joiner = joinerOf(title);
    if (!joiner || !isPersonLike(joiner)) return false;
    if (JOINS_AS_ROLE_RE.test(title) || JOINS_BOARD_RE.test(title)) return true;
    return JOINS_AS_PARTNER_RE.test(title) && isPersonalName(joiner);
}

// Confirm explicit industrial personnel moves without mistaking a property or a
// brokerage assignment for a new hire. Geography is checked separately.
function isNamedPersonnelAppointment(title: string): boolean {
    const match = /\bappointment\s+of\s+([A-Z][A-Za-z.'’-]+(?:\s+[A-Z][A-Za-z.'’-]+){1,2})\s+as\s+(?:(?:a|an|the)\s+)?(?:(?:senior|executive)\s+)?(?:principal|vice[- ]president|managing director|executive director|director|CEO|CFO|COO|VP|president|managing partner|senior partner)\b/i.exec(title);
    return !!match && isPersonalName(match[1]) && !hasNewsletterTargetRegion(match[1])
        && !hasExplicitNonTargetCity(match[1]);
}

// A brokerage may announce a group rather than put one person's full name
// in its headline. Require explicit hiring grammar or two surname tokens.
function isBrokerageTeamHire(title: string): boolean {
    const core = title.replace(/\s[-–—|]\s[^\n]+$/, '');
    const firm = new RegExp('^(?:' + CRE_FIRMS + ')\\b', 'i').exec(core);
    if (!firm) return false;
    const rest = core.slice(firm[0].length);
    if (/\b(?:retail|office|multifamily|residential|hospitality|assignment|mandate)\b/i.test(rest)) return false;
    if (/^\s+expands?\b.{0,70}\bindustrial\s+(?:brokerage\s+)?team\s+with\s+(?:(?:two|three|four|five|six|seven|eight|nine|ten|\d+)\s+)?(?:key\s+|new\s+)?hires\b/i.test(rest)) return true;
    const added = /^\s+adds?\s+([A-Z][a-z'’.-]{2,}),\s*([A-Z][a-z'’.-]{2,})\s+to\s+(?:its\s+)?industrial\s+(?:brokerage\s+)?team(?:I)?$/i.exec(rest);
    if (!added) return false;
    return added.slice(1).every(name => /^[A-Z][a-z'’.-]{2,}$/.test(name)
        && !NON_PERSON_JOINER_RE.test(name) && !NOT_A_PERSON_RE.test(name)
        && !CRE_FIRM_NAME_RE.test(name) && !/^(?:retail|office|flex|leasing|sales|space|land|service|brokerage|team|resources)$/i.test(name)
        && !hasNewsletterTargetRegion(name) && !hasExplicitNonTargetCity(name));
}

function isPersonnelMoveTitle(title: string): boolean {
    return isPersonnelJoin(title) || isNamedPersonnelAppointment(title) || isBrokerageTeamHire(title);
}

// A real person/role signal: an explicit title-level personnel verb, or a role/title keyword.
function hasPersonRoleSignal(article: NormalizedItem): boolean {
    const titleUpper = (article.title || '').toUpperCase();
    if (/\b(HIRED|APPOINTED|PROMOTED|NAMED|TAPS|WELCOMES|HIRES|APPOINTS|PROMOTES|NAMES|RECRUITS|ELEVATES?|ELEVATED)\b/.test(titleUpper) || isPersonnelMoveTitle(article.title || '')) return true;
    return containsAny(getText(article), PERSON_ROLE_KEYWORDS);
}

// A people-action is present when a CLEAR verb matches, OR an AMBIGUOUS verb matches AND a
// person/role signal is also present. `actionList` is the caller's action vocabulary.
function hasGatedPeopleAction(article: NormalizedItem, actionList: string[]): boolean {
    const text = getText(article);
    if (isPersonnelMoveTitle(article.title || '')) return true;
    if (containsAny(text, actionList.filter(k => !PEOPLE_ACTION_AMBIGUOUS.includes(k)))) return true;
    const ambiguous = actionList.filter(k => PEOPLE_ACTION_AMBIGUOUS.includes(k));
    return ambiguous.length > 0 && containsAny(text, ambiguous) && hasPersonRoleSignal(article);
}

// Industrial context for People filtering — the keyword list plus word-bounded EDA.
function hasIndustrialContextForPeople(text: string): boolean {
    return containsAny(text, INDUSTRIAL_CONTEXT_KEYWORDS) || EDA_TOKEN_RE.test(text);
}

/**
 * A regional CRE career move (2026-12-03). Brokerage and developer hires rarely say "industrial",
 * so the industrial-keyword test emptied People (16 regional moves dropped on 12/3, including NAI
 * Hanson, Cushman & Wakefield and JLL). All four must hold: a named person, a confirmed move, a CRE
 * firm or role, and an NJ/PA/FL tie (target-region text or a regional publisher).
 */
const CRE_FIRMS = 'CenterPoint|Velocity\\s+Venture\\s+Partners|Petrucci|Saddleback\\s+Real\\s+Estate|CBRE|JLL|Jones\\s+Lang|Cushman|Colliers|Newmark|NAI|Avison\\s+Young|Marcus\\s*&\\s*Millichap|Lee\\s*&\\s*Associates|Savills|Transwestern|Kidder\\s+Mathews|Bergman|Kislak|Binswanger|SIOR|Woodmont';
// "Real estate" alone is not enough: it matched "hot real estate market" and a state commission seat.
const CRE_FIRM_OR_ROLE_RE = new RegExp(`\\b(?:${CRE_FIRMS}|brokerage|broker|commercial\\s+real\\s+estate|CRE|industrial|leasing|capital\\s+markets|acquisitions|asset\\s+management)\\b`, 'i');
const CRE_FIRM_NAME_RE = new RegExp(`^(?:${CRE_FIRMS})$`, 'i');
const MOVE_VERB = '(?:joins|promoted|named|appointed|elevated|hired|tapped)';
const NAMED_MOVER_RE = new RegExp(`\\b[A-Z][a-zA-Z'’.-]{2,}(?:['’]s)?\\s+${MOVE_VERB}\\b`);
const HIRES_NAMED_RE = /\b(?:taps|hires|welcomes|names|appoints|promotes|elevates|adds|recruits)\s+(?:[A-Z]\.\s*)?[A-Z][a-z'’-]{2,}\b/;
const NOT_A_PERSON_RE = /^(?:Broker|Firm|Company|Team|Group|Office|Partners|Associates|Former|Veteran|Senior|New|The)$/i;
const REGIONAL_PUBLISHER_RE = /\s[-–—|]\s*(?:Real Estate NJ|ROI-NJ|NJBIZ|Philadelphia Business Journal|South Florida Business Journal|Tampa Bay Business Journal|Jacksonville Business Journal|Orlando Business Journal|Lehigh Valley Business|Commercial Observer)\s*$/i;
// A marketing mandate names a brokerage, even if its last word looks like a surname.
export function isFirmAssignment(title: string): boolean {
    return /\b(?:International|Associates|Partners|Group|Realty|Properties|Advisors|Wakefield|Lang LaSalle|CBRE|JLL|Colliers|Newmark|Cushman|Savills|Hanson)\s+(?:(?:is|was|has been)\s+)?(?:hired|tapped|selected|appointed|retained|chosen)\s+to\s+(?:market|lease|sell|represent|manage|broker)\b/i.test(title);
}

export function isRegionalCrePersonnelMove(article: NormalizedItem): boolean {
    if (isFirmAssignment(article.title || '')) return false;
    const title = article.title || '';
    if (/\b(?:hospital|bank|healthcare|medical center|university|software)\b/i.test(title)) return false;
    const mover = NAMED_MOVER_RE.exec(title)?.[0].split(/\s+/)[0].replace(/['’]s$/, '');
    // "Adds [town] industrial building" describes an asset, not a new employee.
    const addsProperty = /\badds\s+(?:[\w.’'-]+\s+){0,5}(?:(?:industrial|logistics|distribution)\s+(?:building|facility|park|center|property|portfolio)|warehouse)\b/i.test(title);
    const hired = addsProperty ? undefined : HIRES_NAMED_RE.exec(title)?.[0].split(/\s+/).pop();
    // A firm being hired ("Newmark hired to lease …") or a place ("Dallas") is not a person.
    const isPerson = (token?: string) => !!token && !NOT_A_PERSON_RE.test(token) && !CRE_FIRM_NAME_RE.test(token)
        && !hasNewsletterTargetRegion(token) && !hasExplicitNonTargetCity(token);
    // A surname can also be a city. Require explicit appointment grammar,
    // an executive title and a separate regional anchor for that interpretation.
    const appointment = /\b(?:taps|hires|appoints|names)\s+([A-Z][a-z'’-]+)\s+as\s+(?:senior |executive )?(?:vice president|director|president|CEO|COO|CFO|VP)\b/.exec(title);
    const locationText = appointment ? title.replace(appointment[0], ' ') : title;
    const named = (!!appointment && !NOT_A_PERSON_RE.test(appointment[1]) && !CRE_FIRM_NAME_RE.test(appointment[1])
        && hasNewsletterTargetRegion(article.description || '') && !hasExplicitNonTargetCity(article.description || '')) || isPersonnelMoveTitle(title) || isPerson(mover) || isPerson(hired);
    if (!named) return false;
    // A roundup that also covers another market is not a regional move.
    if (hasExplicitNonTargetCity(locationText) || countRegionMatches(locationText.toUpperCase())[1] > 0) return false;
    // Judge the headline without its publisher suffix: "- Real Estate NJ" is not a CRE role.
    const headline = title.replace(/\s+[-–—|]\s+[^-–—|]*$/, '');
    if (!CRE_FIRM_OR_ROLE_RE.test(`${headline} ${article.description || ''}`)) return false;
    return isTargetRegion(article) || REGIONAL_PUBLISHER_RE.test(title)
        || /\b(?:re-nj|roi-nj|njbiz)\.com\b/i.test((article as any).url || article.link || '');
}

function ownershipChange(title: string): boolean {
    return /\b(?:assumes|takes|acquires) (?:full|sole|majority) ownership\b/i.test(title);
}

export function applyPeopleFilter(items: NormalizedItem[], diag?: DiagnosticContext): NormalizedItem[] {
    const filtered = items.filter(article => {
        if (isFirmAssignment(article.title || '') || ownershipChange(article.title || '') || !passesWoodmontRubric(article, diag, 'people')) return false;
        const text = getText(article);
        const url = ((article as any).url || article.link || '').toLowerCase();
        if (isPolitical(text)) { if (diag) diag.recordReject('people', 'POLITICAL_CONTENT'); return false; }
        if (containsAny(text, EXCLUDE_FROM_PEOPLE)) { if (diag) diag.recordReject('people', 'EXCLUDED_BY_LIST'); return false; }
        if (isCompanyRecognitionHeadline(article.title || '')) { if (diag) diag.recordReject('people', 'RECOGNITION_NOT_PERSONNEL'); return false; }
        // Ambiguous corporate verbs (award/selected/announced/…) only count with a person/role
        // signal, so a company winning an award isn't a people item.
        const hasAction = hasGatedPeopleAction(article, PEOPLE_ACTION_KEYWORDS);
        const hasIndustrial = hasIndustrialContextForPeople(text) || isRegionalCrePersonnelMove(article)
            || isWoodmontSubject(article.title || '');
        // If title OR body has strong people signal, allow even if body mentions transactions
        const titleUpper = (article.title || '').toUpperCase();
        const titleHasPeopleSignal = /\b(HIRED|APPOINTED|PROMOTED|NAMED|TAPS|WELCOMES|HIRES|APPOINTS|PROMOTES|NAMES)\b/.test(titleUpper)
            || isPersonnelMoveTitle(article.title || '') || titleUpper.startsWith('PEOPLE:') || titleUpper.startsWith('PEOPLE |');
        const bodyHasPeopleAction = containsAny(text, ['hired', 'appointed', 'promoted', 'named', 'elevated', 'tapped']);
        // If it's primarily a transaction (and neither title nor body indicate people), skip
        if (!titleHasPeopleSignal && !bodyHasPeopleAction && containsAny(text, TRANSACTION_ACTION_WORDS)) {
            if (diag) diag.recordReject('people', 'CATEGORY_MISMATCH');
            return false;
        }
        if (!hasAction) { if (diag) diag.recordReject('people', 'NO_PEOPLE_ACTION'); return false; }
        if (!hasIndustrial) { if (diag) diag.recordReject('people', 'NOT_INDUSTRIAL'); return false; }
        return true;
    });
    console.log(`🔍 People News: ${items.length} → ${filtered.length} (people filter)`);
    return filtered;
}

// =====================================================================
// PEOPLE RE-CATEGORIZATION PASS
// =====================================================================

/**
 * Second pass: move articles from "relevant" to "people" if they're primarily
 * about a person (contain people action keywords + industrial context).
 * Returns { relevant, people } with articles moved as needed.
 */
// Strong people action words — these unambiguously indicate personnel news
// (excludes generic words like "nabs", "leads", "heads" that trigger false positives)
const STRONG_PEOPLE_ACTIONS = [
    'hired', 'appointed', 'promoted', 'named', 'elevated', 'tapped',
    'hires', 'appoints', 'promotes', 'names',
    'movers', 'shakers', 'power broker', 'rising star', 'top producer',
    'recognized', 'award', 'honored', 'featured', 'profile', 'spotlight',
    'milestone', 'anniversary', 'marks milestone', 'retirement', 'retiring',
];

// (PERSON_ROLE_KEYWORDS is defined above, next to the people-action gating helpers.)

export function reCategorizeRelevantAsPeople(
    relevant: NormalizedItem[],
    people: NormalizedItem[],
    transactions?: NormalizedItem[]
): { relevant: NormalizedItem[]; people: NormalizedItem[]; transactions: NormalizedItem[] } {
    const movedToPeople: NormalizedItem[] = [];
    const keptRelevant: NormalizedItem[] = [];
    const keptTransactions: NormalizedItem[] = [];

    const rescueArticle = (article: NormalizedItem): boolean => {
        if (isFirmAssignment(article.title || '') || ownershipChange(article.title || '')) return false;
        const text = getText(article);
        if (containsAny(text, EXCLUDE_FROM_PEOPLE)) return false;
        // Gated: ambiguous corporate verbs (award/recognized/honored) only count with a
        // person/role signal — so a company award/announcement isn't a "strong action".
        const hasStrongAction = hasGatedPeopleAction(article, STRONG_PEOPLE_ACTIONS);
        const hasRole = containsAny(text, PERSON_ROLE_KEYWORDS);
        const hasIndustrial = hasIndustrialContextForPeople(text);
        const isPeoplePuff = containsAny(text, ['milestone', 'anniversary', 'retirement', 'retiring', 'marks milestone']);
        // Title-level people signal — very strong indicator
        const titleUpper = (article.title || '').toUpperCase();
        const titleHasPeopleSignal = /\b(HIRED|APPOINTED|PROMOTED|NAMED|TAPS|WELCOMES|HIRES|APPOINTS|PROMOTES|NAMES)\b/.test(titleUpper) || isPersonnelMoveTitle(article.title || '');
        // An ACTION signal is now NECESSARY (2026-07-24), not just 2-of-3. Role + industrial
        // ALONE used to rescue "Greek Real Estate Partners Expands Bucks County …" — a company
        // whose NAME contains "Partners" (matched PERSON_ROLE_KEYWORDS) with a warehouse project,
        // no personnel move at all. Require a real action, plus one of role/industrial.
        const hasAction = hasStrongAction || titleHasPeopleSignal;
        const conditionsMet = [hasAction, hasRole, hasIndustrial].filter(Boolean).length;
        if ((hasAction && conditionsMet >= 2) || (isPeoplePuff && hasRole)) {
            console.log(`👤 Re-categorized to People: "${article.title?.substring(0, 60)}"`);
            return true;
        }
        return false;
    };

    for (const article of relevant) {
        const text = getText(article);
        // If it's a transaction AND doesn't have title-level people signal, keep in relevant
        const titleUpper = (article.title || '').toUpperCase();
        const titleHasPeopleSignal = /\b(HIRED|APPOINTED|PROMOTED|NAMED|TAPS|WELCOMES|HIRES|APPOINTS|PROMOTES|NAMES)\b/.test(titleUpper) || isPersonnelMoveTitle(article.title || '');
        if (!titleHasPeopleSignal && containsAny(text, TRANSACTION_ACTION_WORDS)) {
            keptRelevant.push(article);
            continue;
        }
        if (rescueArticle(article)) {
            movedToPeople.push(article);
        } else {
            keptRelevant.push(article);
        }
    }

    // Also rescue misclassified people articles from transactions
    if (transactions) {
        for (const article of transactions) {
            const titleUpper = (article.title || '').toUpperCase();
            const titleHasPeopleSignal = /\b(HIRED|APPOINTED|PROMOTED|NAMED|TAPS|WELCOMES|HIRES|APPOINTS|PROMOTES|NAMES)\b/.test(titleUpper) || isPersonnelMoveTitle(article.title || '');
            if (titleHasPeopleSignal && rescueArticle(article)) {
                movedToPeople.push(article);
            } else {
                keptTransactions.push(article);
            }
        }
    }

    return {
        relevant: keptRelevant,
        transactions: transactions ? keptTransactions : [],
        people: [...people, ...movedToPeople]
    };
}

// =====================================================================
// SECOND PEOPLE RESCUE (post-backfill) — strict predicate
// =====================================================================

/**
 * Explicit personnel-action verbs allowed to promote a Relevant item into People in the
 * post-backfill second rescue. Kept deliberately TIGHT.
 *
 * 'elevat*' is intentionally NOT here: it matched the marketing verb in "HPS Floors Elevates
 * New Jersey Industrial Facilities … Epoxy" and — with a send-time AI description that passed
 * applyPeopleFilter — relocated a vendor-PR item into People (2026-07-21). "Elevates <product/
 * facility>" marketing is more common than "elevated <to role>" personnel usage, so it's out.
 */
export const PEOPLE_TITLE_ACTION = /\b(hires?|hired|appoints?|appointed|promotes?|promoted|names?|named|taps?|tapped|welcomes?|recruits?)\b/i;

/**
 * Does a Relevant item qualify to be relocated into People by the post-backfill second rescue?
 * ALL THREE must hold, so a false personnel signal in any one gate can't carry an item in:
 *   (1) the TITLE carries an explicit personnel-action verb (PEOPLE_TITLE_ACTION),
 *   (2) it is target-region, and
 *   (3) it passes the existing People filter.
 * Gate (1) is title-only and description-independent, so an AI-enriched description that adds
 * industrial/facility/company/action language cannot make a non-personnel TITLE qualify.
 */
export function qualifiesForPeopleRescue(article: NormalizedItem): boolean {
    const title = article.title || '';
    if (!PEOPLE_TITLE_ACTION.test(title) && !isPersonnelMoveTitle(title)) return false;
    if (!isTargetRegion(article)) return false;
    return applyPeopleFilter([article]).length > 0;
}

// =====================================================================
// DATA-CENTER POLICY ROUTING (2026-07-27)
// =====================================================================
// Specific out-of-region DC projects are wrong-region leaks UNLESS they are national
// megaprojects (>=$5B or >=500MW). Genuine DC macro (trend/policy/financing/power) is allowed.
// Verdicts (src/shared/dc-policy.ts): allow-macro | allow-regional | allow-national-scale |
// reject-oor | allow-unknown-location. Routing rules enforced here (NO scoring change):
//   - reject-oor           -> dropped from ALL sections
//   - national-scale/unknown-> Relevant ONLY; at most ONE combined per send; placed LAST so
//                              the section cap prefers confirmed-regional/normal items; and
//                              they do not count toward NJ/PA/FL regional coverage (see
//                              isDcExceptionItem, used by coverage logic).

export interface DcPolicyRecord {
    nationalScaleAllowed: Array<{ id: string; title: string; dollarsB: number | null; mw: number | null }>;
    unknownLocationAllowed: Array<{ id: string; title: string; unresolvedLocationTokens: string[] }>;
    rejectedOutOfRegion: Array<{ id: string; title: string; nonTargetTokens: string[] }>;
}
const DC_EXCEPTION_VERDICTS = new Set(['allow-national-scale', 'allow-unknown-location']);

export function dcVerdictOf(article: NormalizedItem): string {
    // A specific asset purchase/JV is a deal, not sector analysis. A large dollar
    // amount or a national buyer does not establish a property in our markets.
    const title = article.title || '';
    const specificDeal = /\bdata[\s-]*cent(?:er|re)s?\b/i.test(title)
        && /\b(?:acquir(?:es?|ed|ing)|acquisition|buys?|bought|sells?|sold|purchase[sd]?|forms?|formed|joint venture)\b/i.test(title)
        && !/\b(?:trends?|analysis|outlook|survey)\b/i.test(title)
        && /\$\s*\d|\b\d[\d,]*\s*(?:MW|GW|SF)|\b(?:stake|portfolio|campus|campuses|facility|facilities)\b/i.test(getText(article));
    if (specificDeal && !isTargetRegion(article)) return 'reject-oor';
    return dcPolicyVerdict(getText(article));
}
/** A national-scale or unknown-location DC exception item — allowed in Relevant but NOT counted
 *  as NJ/PA/FL regional coverage. Consumed by section-fill / coverage logic. */
export function isDcExceptionItem(article: NormalizedItem): boolean {
    return DC_EXCEPTION_VERDICTS.has(dcVerdictOf(article));
}

/**
 * Enforce the DC routing policy over the assembled sections. Returns filtered sections plus a
 * diagnostics record. Must run on the PRE-cap Relevant list: exception items are placed LAST so
 * the subsequent section cap trims them first (confirmed-regional/normal items outrank them).
 */
export function applyDataCenterPolicy(
    relevant: NormalizedItem[],
    transactions: NormalizedItem[],
    availabilities: NormalizedItem[],
    people: NormalizedItem[],
    scoreFn: (a: NormalizedItem) => number,
): { relevant: NormalizedItem[]; transactions: NormalizedItem[]; availabilities: NormalizedItem[]; people: NormalizedItem[]; dc: DcPolicyRecord } {
    const dc: DcPolicyRecord = { nationalScaleAllowed: [], unknownLocationAllowed: [], rejectedOutOfRegion: [] };
    const info = (a: NormalizedItem) => ({ id: (a as any).id || a.link || '', title: a.title || '' });

    const dropRejects = (arr: NormalizedItem[]): NormalizedItem[] => arr.filter(a => {
        if (dcVerdictOf(a) === 'reject-oor') {
            dc.rejectedOutOfRegion.push({ ...info(a), nonTargetTokens: nonTargetTokens(getText(a)) });
            return false;
        }
        return true;
    });

    // reject-oor dropped from every section; exception items removed from non-Relevant (Relevant-only).
    transactions = dropRejects(transactions).filter(a => !isDcExceptionItem(a));
    availabilities = dropRejects(availabilities).filter(a => !isDcExceptionItem(a));
    people = dropRejects(people).filter(a => !isDcExceptionItem(a));

    relevant = dropRejects(relevant);
    const exceptions = relevant.filter(a => isDcExceptionItem(a)).sort((a, b) => scoreFn(b) - scoreFn(a));
    const normal = relevant.filter(a => !isDcExceptionItem(a));
    const keptException = exceptions.slice(0, 1); // cap: ONE combined national-scale/unknown per send
    for (const a of keptException) {
        const t = getText(a);
        if (dcVerdictOf(a) === 'allow-national-scale') dc.nationalScaleAllowed.push({ ...info(a), dollarsB: dcDollarsB(t), mw: dcMW(t) });
        else dc.unknownLocationAllowed.push({ ...info(a), unresolvedLocationTokens: nonTargetTokens(t) });
    }
    // Exception placed LAST so the caller's section cap prefers confirmed-regional/normal items.
    relevant = [...normal, ...keptException];
    return { relevant, transactions, availabilities, people, dc };
}

// =====================================================================
// SAME-SEND NEAR-TITLE DEDUP (2026-07-28)
// =====================================================================
// Catches a syndicated story that ships twice in ONE send with near-identical titles that the
// exact-string dedupeByTitle misses (Jul 28: "…remains HEALTHY across the region" [Central Penn]
// vs "…remains HEALTH across the region" [Lehigh Valley] — a one-char typo across two publishers,
// no deal signature). Reuses the scorer's titlesSimilar/normTitle. NEVER collapses on title
// similarity alone — requires NO conflicting location and NO conflicting deal metric. Same-send
// only; leaves exact-title / signature / entity-key / cross-day dedup untouched.

const NT_STRIP_PUB = (t: string) => t.replace(/\s+[-–—|]\s+[^-–—|]*$/, '');
// Location tokens (curated; publisher suffix stripped first). Only used to DETECT a conflict —
// if both titles name a place and the sets are disjoint, they are different stories.
const NT_LOC_RE = /\b(new jersey|\bnj\b|pennsylvania|\bpa\b|florida|\bfl\b|newark|jersey city|edison|piscataway|elizabeth|trenton|camden|woodbridge|carteret|linden|secaucus|kearny|bayonne|paterson|clifton|hoboken|union city|new brunswick|south brunswick|perth amboy|sayreville|south plainfield|moonachie|carlstadt|rockaway|parsippany|hamilton|robbinsville|cranbury|meadowlands|philadelphia|philly|allentown|bethlehem|easton|lehigh valley|pittsburgh|harrisburg|lancaster|reading|scranton|king of prussia|conshohocken|bucks county|montgomery county|chester county|delaware county|miami|doral|hialeah|medley|fort lauderdale|pompano|broward|west palm|palm beach|miami-dade|orlando|tampa|jacksonville|ocala|winter park|savannah|columbus|phoenix|atlanta|dallas|houston|austin|chicago|denver|seattle|nashville|charlotte|memphis|richmond|louisville|new york|brooklyn|boston|los angeles|san francisco|las vegas)\b/gi;
function ntLocations(title: string): Set<string> {
    return new Set((NT_STRIP_PUB(title).toLowerCase().match(NT_LOC_RE) || []).map(s => s.trim()));
}
function ntLocationConflict(a: string, b: string): boolean {
    const la = ntLocations(a), lb = ntLocations(b);
    if (la.size === 0 || lb.size === 0) return false;
    for (const x of la) if (lb.has(x)) return false; // share at least one location → no conflict
    return true;                                     // both name places, none shared → conflict
}
// Deal-metric extraction per type, for conflict detection ($ millions, SF, acres, MW).
function ntMetrics(title: string): { price: Set<number>; sf: Set<number>; acre: Set<number>; mw: Set<number> } {
    const t = NT_STRIP_PUB(title).toLowerCase();
    const price = new Set<number>(), sf = new Set<number>(), acre = new Set<number>(), mw = new Set<number>();
    const n = (s: string) => parseFloat(s.replace(/,/g, ''));
    for (const m of t.matchAll(/\$\s*(\d[\d,]*(?:\.\d+)?)\s*(b|bn|billion|m|mm|million)?\b/g)) price.add(Math.round(n(m[1]) * (/b/.test(m[2] || '') ? 1000 : 1)));
    for (const m of t.matchAll(/(\d[\d,]*(?:\.\d+)?)\s*(?:k)?\s*(?:sf|sq\.?\s*ft|square[\s-]*f(?:ee|oo)t)\b/g)) sf.add(Math.round(n(m[1]) * (/k/.test(m[0]) ? 1000 : 1) / 1000));
    for (const m of t.matchAll(/(\d[\d,]*(?:\.\d+)?)\s*-?\s*acres?\b/g)) acre.add(Math.round(n(m[1])));
    for (const m of t.matchAll(/(\d[\d,]*(?:\.\d+)?)\s*-?\s*(gw|gigawatts?|mw|megawatts?)\b/g)) mw.add(Math.round(n(m[1]) * (/g/.test(m[2]) ? 1000 : 1)));
    return { price, sf, acre, mw };
}
function ntMetricConflict(a: string, b: string): boolean {
    const ma = ntMetrics(a), mb = ntMetrics(b);
    for (const k of ['price', 'sf', 'acre', 'mw'] as const) {
        const sa = ma[k], sb = mb[k];
        if (sa.size && sb.size) { let shared = false; for (const x of sa) if (sb.has(x)) shared = true; if (!shared) return true; }
    }
    return false;
}

// Direct/preferred sources rank above Google-News-syndicated for survivor selection.
const NT_PREFERRED_SOURCES = ['re-nj.com', 'roi-nj.com', 'njbiz.com', 'lvb.com', 'bisnow.com', 'globest.com', 'costar.com', 'bizjournals.com', 'rebusinessonline.com', 'connectcre.com', 'commercialobserver.com', 'therealdeal.com'];
function ntSourcePriority(a: NormalizedItem): number {
    const src = (((a as any)._source?.website) || a.source || (a as any).url || a.link || '').toLowerCase();
    return NT_PREFERRED_SOURCES.some(s => src.includes(s)) ? 1 : 0;
}

/** Pairwise near-title duplicate test: titlesSimilar AND no conflicting location AND no
 *  conflicting deal metric. The single definition used by both dedupeByNearTitle (initial
 *  collapse) and the post-desc refill (so a freed slot isn't refilled with the same dup). */
export function isNearTitleDuplicate(a: NormalizedItem, b: NormalizedItem): boolean {
    const ta = a.title || '', tb = b.title || '';
    if (!titlesSimilar(normTitle(ta), normTitle(tb)) && !sameStoryHeadlines(ta, tb)) return false;
    if (ntLocationConflict(ta, tb)) return false;
    if (ntMetricConflict(ta, tb)) return false;
    return true;
}

/**
 * Collapse same-send near-title duplicates within a section. A pair collapses ONLY when
 * titlesSimilar passes AND there is no conflicting location AND no conflicting deal metric.
 * Survivor is deterministic: (1) preferred/direct source, (2) cleaner/more-complete title
 * (longer normalized title — a truncated/typo copy is shorter), (3) higher score, (4) original
 * order. Returns the filtered array; logs removed items. When `removedIds` is passed, each
 * dropped item's id/link is added to it so callers can keep the loser out of later backfill.
 */
export function dedupeByNearTitle(items: NormalizedItem[], scoreFn: (a: NormalizedItem) => number, label: string, removedIds?: Set<string>): NormalizedItem[] {
    const removed = new Set<number>();
    for (let i = 0; i < items.length; i++) {
        if (removed.has(i)) continue;
        for (let j = i + 1; j < items.length; j++) {
            if (removed.has(j)) continue;
            if (!isNearTitleDuplicate(items[i], items[j])) continue;
            // Same story. Pick survivor deterministically; drop the other.
            const better = (x: number, y: number): number => {
                const sp = ntSourcePriority(items[x]) - ntSourcePriority(items[y]); if (sp) return sp > 0 ? x : y;
                const lg = normTitle(items[x].title || '').length - normTitle(items[y].title || '').length; if (lg) return lg > 0 ? x : y;
                const sc = scoreFn(items[x]) - scoreFn(items[y]); if (sc) return sc > 0 ? x : y;
                return x; // stable original order
            };
            const winner = better(i, j), loser = winner === i ? j : i;
            removed.add(loser);
            recordNearDuplicateSuppressed(items[loser]); // observability only (diagnostics counter)
            if (removedIds) { const lid = items[loser].id || items[loser].link; if (lid) removedIds.add(lid); }
            console.log(`🔁 Near-title dedup [${label}] removed: "${(items[loser].title || '').slice(0, 55)}" (kept "${(items[winner].title || '').slice(0, 40)}")`);
            if (winner === j) break; // i was dropped; move to next i
        }
    }
    return items.filter((_, idx) => !removed.has(idx));
}

// =====================================================================
// POST-DESCRIPTION REGIONAL RE-CHECK
// =====================================================================

export function postDescriptionRegionCheck(article: NormalizedItem): boolean {
    const desc = (article.description || '').toUpperCase();
    if (!desc) return true;

    // Never filter out Woodmont's own articles
    const text = `${article.title || ''} ${article.source || ''}`.toLowerCase();
    if (text.includes('woodmont')) return true;

    // "Relevant" category allows macro/national news, but still block if description
    // reveals a specific excluded region (e.g., AI description says "in Houston, Texas")
    if (article.category === 'relevant') {
        if (INTERNATIONAL_EXCLUDE.some(t => desc.includes(t))) {
            console.log(`🚫 Post-desc filter removed relevant: "${article.title?.substring(0, 50)}" (international in description)`);
            return false;
        }
        const fullText = `${article.title || ''} ${desc}`.toUpperCase();
        const [geoTargetCount, excludeCount] = countRegionMatches(fullText);
        // Only block relevant articles if they clearly reference excluded regions with no target
        if (excludeCount > 0 && geoTargetCount === 0) {
            console.log(`🚫 Post-desc filter removed relevant: "${article.title?.substring(0, 50)}" (excluded region in description, no target)`);
            return false;
        }
        return true;
    }

    // International content — always reject
    if (INTERNATIONAL_EXCLUDE.some(t => desc.includes(t))) {
        console.log(`🚫 Post-desc filter removed: "${article.title?.substring(0, 50)}" (international in description)`);
        return false;
    }

    // A verified portfolio location is asset evidence even when the other
    // properties are in more numerous US markets. Preserve the headline guard.
    if (hasVerifiedTargetProperty(article) && !hasGeographicFailure(article).fails) return true;

    // Compare target vs exclude mentions in full text (title + description).
    // An article about "Wynwood, Miami" from a "NY brokerage" should pass because
    // FL target mentions outweigh the NY exclude mention.
    const fullText = `${article.title || ''} ${desc}`.toUpperCase();
    const [geoTargetCount, excludeCount] = countRegionMatches(fullText);

    if (excludeCount > 0 && excludeCount > geoTargetCount) {
        console.log(`🚫 Post-desc filter removed: "${article.title?.substring(0, 50)}" (exclude=${excludeCount} > target=${geoTargetCount})`);
        return false;
    }
    return true;
}

// =====================================================================
// ARTICLE LOADING & TIME RANGE
// =====================================================================

/**
 * Map feed.json items to NormalizedItem with proper description field
 */
export function mapFeedItemsToArticles(feedItems: any[]): NormalizedItem[] {
    return feedItems.map((a: any) => ({
        ...a,
        ...newsletterFactFields(a),
        category: newsletterCategory(a),
        link: a.url || a.link,
        pubDate: a.date_published || a.pubDate,
        fetchedAt: a.date_modified || a.fetchedAt,
        description: a.content_text || a.content_html || a.description || a.summary || '',
        source: a._source?.name || a.source || '',
        publisher: a._source?.website || a.publisher || '',
    })).map(publisherCorrections).map(leaseEvidence).map(item => {
        const location = publisherLocation(item);
        return location ? { ...item, description: location } : item;
    });
}

/** Re-route old reserve entries before section minima and caps are applied. */
export function prepareNewsletterReservePool(reserve: {
    generatedAt?: string; sections?: Partial<Record<Section, NormalizedItem[]>>;
}): { generatedAt?: string; sections: Record<Section, NormalizedItem[]> } {
    const sections: Record<Section, NormalizedItem[]> = { relevant: [], transactions: [], availabilities: [], people: [] };
    for (const [category, pool] of Object.entries(reserve.sections || {})) {
        if (!(category in sections) || !Array.isArray(pool)) continue;
        for (const article of mapFeedItemsToArticles(pool.map(a => ({ ...a, category: a.category || category })))) {
            if (belowSaleFloor(article) || isNonStoryArtifact(article.title || '')) continue;
            const destination = (article.category || category) as Section;
            if (destination in sections) sections[destination].push(article);
        }
    }
    return { ...reserve, sections };
}

/**
 * Load user-excluded article IDs/URLs from docs/excluded-articles.json
 */
export function loadExcludedArticles(docsDir: string): { ids: Set<string>; urls: Set<string> } {
    const excludePath = path.join(docsDir, 'excluded-articles.json');
    try {
        if (fs.existsSync(excludePath)) {
            const data = JSON.parse(fs.readFileSync(excludePath, 'utf-8'));
            return {
                ids: new Set(data.excludedIds || []),
                urls: new Set((data.excludedUrls || []).map((u: string) => u.toLowerCase()))
            };
        }
    } catch (e) { console.warn('Could not load excluded-articles.json:', e); }
    return { ids: new Set(), urls: new Set() };
}

export function loadArticlesFromFeed(): { articles: NormalizedItem[]; feedPath: string; docsDir: string } {
    const __filename = fileURLToPath(import.meta.url);
    const __dirname = path.dirname(__filename);
    // WOODMONT_DOCS_DIR override lets the dry-run replay harness point the whole pipeline
    // at a temp dir of FROZEN run-time inputs. Unset in production → real docs/.
    const docsDir = process.env.WOODMONT_DOCS_DIR || path.join(__dirname, '../../docs');
    const feedPath = path.join(docsDir, 'feed.json');

    if (!fs.existsSync(feedPath)) {
        throw new Error(`Feed file not found: ${feedPath}`);
    }

    const feedData = JSON.parse(fs.readFileSync(feedPath, 'utf-8'));
    let articles = mapFeedItemsToArticles(feedData.items || []);
    const evidence = path.join(docsDir, 'listing-evidence.json');
    if (fs.existsSync(evidence)) {
        try {
            const rows = JSON.parse(fs.readFileSync(evidence, 'utf8'));
            if (Array.isArray(rows)) articles = articles.map(a => withListingEvidence(a, rows));
        } catch { console.warn('Listing evidence unavailable. Original listings retained.'); }
    }

    // Filter out user-excluded articles
    const excluded = loadExcludedArticles(docsDir);
    if (excluded.ids.size > 0 || excluded.urls.size > 0) {
        const before = articles.length;
        articles = articles.filter(a => {
            if (a.id && excluded.ids.has(a.id)) return false;
            const url = ((a as any).url || a.link || '').toLowerCase();
            if (url && excluded.urls.has(url)) return false;
            return true;
        });
        const removed = before - articles.length;
        if (removed > 0) console.log(`🚫 Excluded ${removed} article(s) from user exclude list`);
    }

    return { articles: articles.filter(a => !belowSaleFloor(a)), feedPath, docsDir };
}

/**
 * Oldest story any automatic backfill may use, by the publisher's date (2026-12-03). Thin days
 * used to reach back 30 days, which shipped month-old stories as news (11/3 items on 12/2) and,
 * with the old 30-day sent memory, re-sent them. Manually included stories are exempt.
 */
export const BACKFILL_MAX_AGE_DAYS = 14;
// Older regional appointments may fill an empty People section. Deals retain their own age limit.
export const PEOPLE_BACKFILL_MAX_AGE_DAYS = 30;
export function backfillMaxAgeDays(article: NormalizedItem): number {
    return article.category === 'people' ? PEOPLE_BACKFILL_MAX_AGE_DAYS : BACKFILL_MAX_AGE_DAYS;
}
export function withinBackfillAge(article: NormalizedItem): boolean {
    const date = getValidDate(article);
    return !!date && Date.now() - date.getTime() <= backfillMaxAgeDays(article) * 24 * 60 * 60 * 1000;
}

export function filterArticlesByTimeRange(articles: NormalizedItem[], hours: number): NormalizedItem[] {
    const cutoff = new Date(Date.now() - hours * 60 * 60 * 1000);
    return articles.filter(a => {
        const pubDate = getValidDate(a);
        if (!pubDate) return false;
        return pubDate >= cutoff;
    });
}

// =====================================================================
// INCLUDED ARTICLES (manually picked from raw feed)
// =====================================================================

export function loadIncludedArticles(docsDir: string): NormalizedItem[] {
    const includePath = path.join(docsDir, 'included-articles.json');
    try {
        if (!fs.existsSync(includePath)) return [];
        const data = JSON.parse(fs.readFileSync(includePath, 'utf-8'));
        const articles = data.articles || [];
        if (articles.length === 0) return [];
        console.log(`📌 Loaded ${articles.length} manually included article(s)`);
        return mapFeedItemsToArticles(articles.map((a: any) => ({
            id: a.id || a.url || '',
            title: a.title || '',
            link: a.url || '',
            pubDate: a.date_published || '',
            description: a.description || '',
            source: a.source || '',
            category: a.category || 'relevant',
            regions: a.region ? [a.region] : [],
            keywords: a.keywords || [],
            ...editorialVerdictFields(a),
        } as NormalizedItem)));
    } catch (e) {
        console.warn('Could not load included-articles.json:', e);
        return [];
    }
}

export function clearIncludedArticles(docsDir: string): void {
    const includePath = path.join(docsDir, 'included-articles.json');
    try {
        const content = {
            _comment: 'Articles manually picked from raw feed for newsletter inclusion.',
            articles: []
        };
        fs.writeFileSync(includePath, JSON.stringify(content, null, 2) + '\n', 'utf-8');
        console.log('🧹 Cleared included-articles.json');
    } catch (e) {
        console.warn('Could not clear included-articles.json:', e);
    }
}

// =====================================================================
// SENT-ARTICLE DEDUP TRACKING
// =====================================================================

interface SentEntry { id: string; sentAt: string; sigs?: string[]; titleKey?: string }

/**
 * How long a sent story is remembered (2026-12-03). It must be well beyond the 14-day backfill
 * limit and the 30-day supply window: with a 30-day memory, BKM's Broward purchase (sent 11/2)
 * and Tronix3D (sent 11/3) were forgotten on the morning of 12/3 and mailed again.
 */
export const SENT_MEMORY_DAYS = 60;
function sentMemoryCutoff(): Date {
    const d = new Date();
    d.setDate(d.getDate() - SENT_MEMORY_DAYS);
    return d;
}

function decodeArchiveHtml(text: string): string {
    return text.replace(/&#(\d+);/g, (_m, n) => String.fromCharCode(Number(n)))
        .replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

export interface ArchivedSend { date: string; title: string; titleKey: string; url: string }

/**
 * Stories in the archived editions of the last SENT_MEMORY_DAYS days, read from
 * newsletter-archive/YYYY-MM-DD.html when the matching YYYY-MM-DD.json records sentToRelay: true.
 * This is the record of what readers actually received, so it also covers sends whose
 * sent-articles.json entries were pruned under the old 30-day memory.
 */
export function loadArchivedSends(docsDir: string): ArchivedSend[] {
    const dir = path.join(docsDir, 'newsletter-archive');
    const cutoff = sentMemoryCutoff().toISOString().slice(0, 10);
    const out: ArchivedSend[] = [];
    let files: string[] = [];
    try { files = fs.readdirSync(dir); } catch { return out; }
    for (const file of files) {
        const date = /^(\d{4}-\d{2}-\d{2})\.html$/.exec(file)?.[1];
        if (!date || date < cutoff) continue;
        // Only editions the relay accepted count as sent. The sender archives a failed attempt
        // too; without this check its stories would be suppressed for 60 days unseen by readers.
        try {
            const meta = JSON.parse(fs.readFileSync(path.join(dir, `${date}.json`), 'utf-8'));
            if (meta?.sentToRelay !== true) continue;
        } catch { continue; }
        let html = '';
        try { html = fs.readFileSync(path.join(dir, file), 'utf-8'); } catch { continue; }
        for (const li of html.match(/<li\b[^>]*>[\s\S]*?<\/li>/g) || []) {
            const href = /<a href="([^"]+)"[^>]*>Source<\/a>/.exec(li)?.[1];
            if (!href) continue;
            const body = li.replace(/^<li\b[^>]*>/, '');
            const title = decodeArchiveHtml(body.split(/\s—\s<span|<span|<a\s/)[0].replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
            if (!title) continue;
            out.push({ date, title, titleKey: normalizeTitleKey(title), url: decodeArchiveHtml(href) });
        }
    }
    return out;
}

interface SentArticlesData {
    sent: SentEntry[];
    // Date (UTC YYYY-MM-DD) of the most recent successful send, stamped on EVERY
    // send — including one composed entirely of previously-seen article ids, which
    // appends no new `sent` entries. The workflow dedup guard reads this first;
    // per-entry `sentAt` alone cannot prove "sent today" on an all-backfill day
    // (2026-08-31 audit finding: that gap let every later trigger re-send).
    lastSendDate?: string;
}

/**
 * Normalize a headline for cross-day title dedup: strip the trailing " - Publisher"
 * suffix Google News/aggregators append, lowercase, drop punctuation. Two copies of
 * the same syndicated story (e.g. "Florida's … data center development - KPVI" vs
 * "… - AOL.com") collapse to the same key. 2026-06-26.
 */
export function normalizeTitleKey(title: string): string {
    return (title || '')
        .replace(/\s+[-–—|]\s+[^-–—|]*$/, '')
        .toLowerCase()
        .replace(/[^a-z0-9 ]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

/**
 * Load normalized title keys from articles sent in the last SENT_MEMORY_DAYS days. Used for
 * cross-day title dedup — catches syndicated same-headline repeats that carry no
 * deal signature (the recurring "Florida data center development" story).
 */
export function loadSentTitleKeys(docsDir: string): Set<string> {
    const sentPath = path.join(docsDir, 'sent-articles.json');
    try {
        if (!fs.existsSync(sentPath)) return new Set();
        const data: SentArticlesData = JSON.parse(fs.readFileSync(sentPath, 'utf-8'));
        const cutoff = sentMemoryCutoff();
        const keys = new Set<string>();
        for (const e of data.sent || []) {
            if (new Date(e.sentAt) < cutoff) continue;
            if (e.titleKey && e.titleKey.length >= 25) keys.add(e.titleKey);
        }
        console.log(`📋 Loaded ${keys.size} sent title-keys (last ${SENT_MEMORY_DAYS} days)`);
        return keys;
    } catch (e) {
        console.warn('Could not load sent title keys:', e);
        return new Set();
    }
}

/**
 * Deal events (named firm + sale/lease/financing + figures) sent in the last SENT_MEMORY_DAYS days. Wider
 * than the 14-day signature window because a publisher can re-report a sale weeks later
 * (East Rutherford $25M: sent 2026-10-19, re-reported as "Meadowlands" and sent again 11-02).
 */
export function loadSentDealEvents(docsDir: string): DealEvent[] {
    try {
        const data: SentArticlesData = JSON.parse(fs.readFileSync(path.join(docsDir, 'sent-articles.json'), 'utf-8'));
        const cutoff = sentMemoryCutoff();
        return (data.sent || []).filter(e => e.titleKey && new Date(e.sentAt) >= cutoff)
            .map(e => dealEventFromTitleKey(e.titleKey!)).filter((e): e is DealEvent => e !== null);
    } catch {
        return [];
    }
}

/**
 * Load previously sent article IDs from docs/sent-articles.json.
 * Returns a Set of article IDs that were sent in the last SENT_MEMORY_DAYS days.
 */
export function loadSentArticles(docsDir: string): Set<string> {
    const sentPath = path.join(docsDir, 'sent-articles.json');
    try {
        if (!fs.existsSync(sentPath)) return new Set();
        const data: SentArticlesData = JSON.parse(fs.readFileSync(sentPath, 'utf-8'));
        const cutoff = sentMemoryCutoff();
        const recentIds = (data.sent || [])
            .filter(e => new Date(e.sentAt) >= cutoff)
            .map(e => e.id);
        console.log(`📋 Loaded ${recentIds.length} previously sent article IDs (last ${SENT_MEMORY_DAYS} days)`);
        return new Set(recentIds);
    } catch (e) {
        console.warn('Could not load sent-articles.json:', e);
        return new Set();
    }
}

/**
 * Load deal signatures from previously sent articles (last SENT_MEMORY_DAYS days; was 14, which
 * let a re-reported deal ship again once the backfill reached back past it). Used for cross-day dedup so the same deal reported by a
 * different source on a later day doesn't ship a second time.
 */
export function loadSentSignatures(docsDir: string): Set<string> {
    const sentPath = path.join(docsDir, 'sent-articles.json');
    try {
        if (!fs.existsSync(sentPath)) return new Set();
        const data: SentArticlesData = JSON.parse(fs.readFileSync(sentPath, 'utf-8'));
        const cutoff = sentMemoryCutoff();
        const sigs = new Set<string>();
        for (const e of data.sent || []) {
            if (new Date(e.sentAt) < cutoff) continue;
            for (const s of e.sigs || []) sigs.add(s);
        }
        console.log(`📋 Loaded ${sigs.size} sent deal-signatures (last ${SENT_MEMORY_DAYS} days)`);
        return sigs;
    } catch (e) {
        console.warn('Could not load sent signatures:', e);
        return new Set();
    }
}

/**
 * Sent headline keys by signature, for confirming a weak signature match against the headline
 * that produced it (crossDayRepeatConfirmed). Same window as loadSentSignatures.
 */
export function loadSentSignatureTitleKeys(docsDir: string): Map<string, string[]> {
    const byKey = new Map<string, string[]>();
    try {
        const sentPath = path.join(docsDir, 'sent-articles.json');
        if (!fs.existsSync(sentPath)) return byKey;
        const data: SentArticlesData = JSON.parse(fs.readFileSync(sentPath, 'utf-8'));
        const cutoff = sentMemoryCutoff();
        for (const e of data.sent || []) {
            if (new Date(e.sentAt) < cutoff || !e.titleKey) continue;
            for (const s of e.sigs || []) byKey.set(s, [...(byKey.get(s) || []), e.titleKey]);
        }
    } catch (e) {
        console.warn('Could not load sent signature headlines:', e);
    }
    return byKey;
}

/**
 * Save current article IDs (and their deal signatures) to docs/sent-articles.json.
 * Storing signatures alongside IDs enables cross-day fuzzy dedup so the same deal
 * reported by a different source on a later day won't ship twice.
 */
export function saveSentArticles(docsDir: string, sentItems: Array<{ id: string; sigs?: string[]; titleKey?: string }>): void {
    const sentPath = path.join(docsDir, 'sent-articles.json');
    const today = new Date().toISOString().split('T')[0]; // YYYY-MM-DD
    const cutoff = sentMemoryCutoff();

    let existing: SentEntry[] = [];
    try {
        if (fs.existsSync(sentPath)) {
            const data: SentArticlesData = JSON.parse(fs.readFileSync(sentPath, 'utf-8'));
            existing = data.sent || [];
        }
    } catch { /* start fresh */ }

    // Prune old entries
    const pruned = existing.filter(e => new Date(e.sentAt) >= cutoff);
    const prunedCount = existing.length - pruned.length;
    if (prunedCount > 0) console.log(`🧹 Pruned ${prunedCount} sent-article entries older than ${SENT_MEMORY_DAYS} days`);

    // Append new IDs
    const existingIds = new Set(pruned.map(e => e.id));
    const newEntries: SentEntry[] = sentItems
        .filter(item => !existingIds.has(item.id))
        .map(item => ({
            id: item.id,
            sentAt: today,
            ...(item.sigs && item.sigs.length > 0 ? { sigs: item.sigs } : {}),
            ...(item.titleKey ? { titleKey: item.titleKey } : {}),
        }));

    // lastSendDate is stamped unconditionally: it is the send-happened marker,
    // independent of whether any article id was new. See SentArticlesData.
    const updated: SentArticlesData = { sent: [...pruned, ...newEntries], lastSendDate: today };
    fs.writeFileSync(sentPath, JSON.stringify(updated, null, 2) + '\n', 'utf-8');
    console.log(`💾 Saved ${newEntries.length} new sent-article entries (total: ${updated.sent.length}, lastSendDate: ${today})`);
}

export function sortByDealThenDate(a: NormalizedItem, b: NormalizedItem): number {
    const scoreA = getDealScore(a);
    const scoreB = getDealScore(b);
    if (scoreB !== scoreA) return scoreB - scoreA;
    return new Date(b.pubDate || 0).getTime() - new Date(a.pubDate || 0).getTime();
}

// === FINAL GATE (shared) ===
// The allowlist a story must pass to ship: target region, trusted source, or national
// macro topic, plus the industrial, data-center and LoopNet checks. It lives here so the
// fill steps (backfill, reserve, thin-send padding) can apply it BEFORE they count a story
// toward a section minimum. 2026-12-01 padded the edition 6 -> 10 with reserve stories that
// the final gate then removed, and the send shipped 2 stories.

export const NATIONAL_MACRO_PATTERN = /\b(interest rates?|cap rates?|vacancy rates?|absorption|industrial market|warehouse market|warehouse demand|logistics market|reit|industrial reit|supply chain|freight market|e-commerce|automation|robotics|build-to-suit|spec development|industrial outlook|market report|quarterly report|national industrial|us industrial|u\.s\. industrial|industrial sector|logistics sector|warehouse sector|industrial fund|industrial portfolio|industrial real estate|warehouse real estate|big.?box|shallow.?bay|last.?mile|cold storage market)\b/i;

export type FinalGateSection = 'Relevant' | 'Transactions' | 'Availabilities' | 'People';
export type FinalGateBlock =
    | 'below sale floor'
    | 'non-story'
    | 'DC out-of-region project'
    | 'DC exception outside Relevant'
    | 'not industrial'
    | 'non-target US region, no NJ/PA/FL'
    | 'no target region, not trusted source, not macro'
    | 'LoopNet non-target'
    | 'routine emergency incident'
    | 'job ad';

// Routine emergency response: the headline is the incident (a leak, fire, injuries) and says
// nothing about the property's ownership, use, size, value or future. 12/4 fresh-build replay:
// a cold-storage CO2 leak ran twice in Relevant. Judged on the headline alone; a headline that
// reports a sale, lease, rebuild, closure or zoning step is real-estate news and ships.
const INCIDENT_RE = /\b(?:hazmat|leaks?|fire|blaze|explosions?|evacuat\w*|sickened|injur\w*|killed|dies|died|deaths?|fatal\w*|shootings?|stabbing|crash(?:es|ed)?|collaps\w*|rescue[ds]?|firefighters?|police|arrest\w*|spills?|ammonia|carbon (?:dioxide|monoxide))\b/i;
const MATERIAL_RE = /\b(?:sells?|sold|sale|acquir\w*|buys?|bought|leases?|leased|tenant|sq\.?\s*ft|square[- ]f(?:ee|oo)t|\d[\d,.]*\s*(?:k\s*)?sf\b|\$\s*\d|million|billion|rebuil\w*|demoli\w*|redevelop\w*|zoning|rezon\w*|approv\w*|permits?|closes|closing|closure|shut(?:s|ting)? down|relocat\w*|insur\w*|damag\w*|destroy\w*|gutted|lawsuits?|sues?|fined|fines|violations?|osha|lays? off|layoffs?)\b/i;
export function isRoutineIncident(title: string): boolean {
    const t = title.replace(/\s+[-–—|]\s+[^-–—|]*$/, '');
    return INCIDENT_RE.test(t) && !MATERIAL_RE.test(t);
}

// Ordinary job ads and hiring notices. A named CRE hire ("<Name> joins <firm>") is a People
// story and is decided by isRegionalCrePersonnelMove, which the caller checks first.
const JOB_AD_RE = /\b(?:now hiring|(?:is|are) hiring|hiring (?:full[- ]time|part[- ]time|seasonal|temporary|immediately|now)|job fairs?|career fairs?|hiring events?|recruiting|recruitment (?:event|drive)|apply (?:now|today)|job openings?|open positions)\b|\bhiring\b[^-–—|]{0,60}\b(?:selectors|workers|associates|drivers|operators|technicians|employees|staff|positions|team members)\b/i;
export function isJobAd(title: string): boolean {
    return JOB_AD_RE.test(title.replace(/\s+[-–—|]\s+[^-–—|]*$/, ''));
}

/** Why the final gate would remove this story from `section`, or null if it ships.
 *  Pure: no logging, no description cleanup. The Relevant editorial verdict is checked
 *  by the caller (it depends on the send's current verdict index). `trustedSources` is the
 *  send's TRUSTED_DIRECT_SOURCES (kept in email.ts); pass an empty set to admit a story only
 *  on region or macro grounds. */
export function finalGateBlockReason(a: NormalizedItem, section: FinalGateSection,
    trustedSources: ReadonlySet<string>): FinalGateBlock | null {
    if (belowSaleFloor(a)) return 'below sale floor';
    if (section === 'People' && isFirmAssignment(a.title || '')) return 'non-story';
    if (generalFinanceInterview(a) || isCorporateFunding(a.title || '') || isNonStoryArtifact(a.title || '')) return 'non-story';
    const text = `${a.title || ''} ${a.description || ''} ${(a as any).content_text || ''}`;
    const url = (a.link || (a as any).url || '').toLowerCase();
    const source = (a.source || (a as any)._source?.website || '').toLowerCase();

    if (dcVerdictOf(a) === 'reject-oor') return 'DC out-of-region project';
    if (isDcExceptionItem(a) && section !== 'Relevant') return 'DC exception outside Relevant';
    if (/\b(?:stages?|staging|parks?|parking|stores?|storing)\b.{0,55}\b(?:vehicles?|suvs?|cars?|buses|trucks?)\b/i.test(a.title || '')
        && /\b(?:summit|motorcade|events?|parade|vips?|festival)\b/i.test(a.title || '') && !MATERIAL_RE.test(a.title || '')) return 'non-story';
    if (isRoutineIncident(a.title || '')) return 'routine emergency incident';
    if (isJobAd(a.title || '') && !isRegionalCrePersonnelMove(a)) return 'job ad';
    if (!isStrictlyIndustrial(text) && !isWoodmontSubject(a.title || '')
        && !(section === 'People' && isRegionalCrePersonnelMove(a))) return 'not industrial';

    const hasTargetRegion = isTargetRegion(a);
    const isTrustedSource = trustedSources.has(source) ||
        [...trustedSources].some(d => url.includes(d));
    const isNationalMacro = NATIONAL_MACRO_PATTERN.test(text);

    if (!hasTargetRegion && OUT_OF_MARKET_KEYWORDS.some(kw => text.toLowerCase().includes(kw))) return 'non-target US region, no NJ/PA/FL';
    if (!hasTargetRegion && !isTrustedSource && !isNationalMacro) return 'no target region, not trusted source, not macro';
    if (/loopnet/i.test(a.title || '') && !hasTargetRegion) return 'LoopNet non-target';
    return null;
}
