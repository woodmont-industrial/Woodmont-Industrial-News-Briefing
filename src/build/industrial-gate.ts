/**
 * Build-stage industrial and people gate (steps 3 and 4 of shouldIncludeArticle in static.ts),
 * extracted so a test can drive the exact decision the build makes.
 *
 * The company's own hires and deals, and regional CRE career moves, are judged by the
 * newsletter's section rules rather than dropped here for lacking an "industrial" keyword
 * (2026-12-03: a company VP hire and 16 regional brokerage moves were lost at this step).
 */
import type { NormalizedItem } from '../types/index.js';
import { INDUSTRIAL_PROPERTY_KEYWORDS, isStrictlyIndustrial, isWoodmontSubject } from '../shared/region-data.js';
import { isRegionalCrePersonnelMove } from '../server/newsletter-filters.js';

const INDUSTRIAL_KEYWORDS_UPPER = INDUSTRIAL_PROPERTY_KEYWORDS.map(s => s.toUpperCase());
const PEOPLE_FLUFF_RE = /\b(WELCOMES|JOINS|APPOINTED|PROMOTED|HIRED|NEW HIRE|TAPS|RECRUITS|ELEVATED|MARKS MILESTONE|ANNIVERSARY)\b/;

export type BuildIndustrialDrop = 'non-industrial' | 'people fluff, no industrial' | null;

/** `upperText` is the build's uppercased classification text (title + description, publisher removed). */
export function buildIndustrialDrop(item: NormalizedItem, upperText: string): BuildIndustrialDrop {
    const hasIndustrialContext = INDUSTRIAL_KEYWORDS_UPPER.some(k => upperText.includes(k));
    const exempt = isWoodmontSubject(item.title || '') || isRegionalCrePersonnelMove(item);
    if (!isStrictlyIndustrial(upperText.toLowerCase()) && !exempt) return 'non-industrial';
    if (PEOPLE_FLUFF_RE.test(upperText) && !hasIndustrialContext && !exempt) return 'people fluff, no industrial';
    return null;
}

/**
 * Real-estate context a story from an NJ regional publisher (RE-NJ, NJBIZ, ROI-NJ) must show
 * when it has no industrial keyword. Uppercase text. "sell(s)", "buys" and RE-NJ's "sq. ft."
 * count: "<Seller>, <Seller> sell Bergen County shallow-bay buildings totaling 91,000 sq. ft."
 * was dropped as having no CRE context (2026-12-04 audit).
 */
export const NJ_REGIONAL_CRE_CONTEXT = /\b(COMMERCIAL|REAL ESTATE|CRE|LEASES?|SOLD|SELLS?|BUYS?|ACQUIRE[SD]?|DEVELOPMENT|CONSTRUCTION|TENANT|BROKER|REIT|PORTFOLIO|TRANSACTION|SQUARE FEET|SQ\.\s*FT|SF\b|ACRE|SHALLOW-BAY)\b/;
