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

/**
 * Items the build must pass on to the newsletter's section rules even without CRE keywords:
 * the company's own news and regional CRE career moves.
 * Without this the later "no CRE context" steps dropped what buildIndustrialDrop had exempted
 * (2026-12-07: "Woodmont adds three, promotes six" and RE-NJ broker moves).
 */
export function buildKeepsForSectionRules(item: NormalizedItem): boolean {
    const title = item.title || '';
    // Keep ownership transitions in a regional CRE publication for review.
    // The final industrial requirement still needs independent asset evidence.
    const ownership = /\b(?:assumes|takes|acquires) (?:full|sole|majority) ownership\b/i.test(title)
        && /\b(?:development|redevelopment|real estate|industrial)\b/i.test(title.split(/\s[-–—|]\s/)[0])
        && /\s[-–—|]\s(?:Real Estate NJ|ROI-NJ|NJBIZ)$/i.test(title);
    return ownership || isWoodmontSubject(title) || isRegionalCrePersonnelMove(item);
}

/** `upperText` is the build's uppercased classification text (title + description, publisher removed). */
export function buildIndustrialDrop(item: NormalizedItem, upperText: string): BuildIndustrialDrop {
    const hasIndustrialContext = INDUSTRIAL_KEYWORDS_UPPER.some(k => upperText.includes(k));
    const exempt = buildKeepsForSectionRules(item);
    if (!isStrictlyIndustrial(upperText.toLowerCase()) && !exempt) return 'non-industrial';
    if (PEOPLE_FLUFF_RE.test(upperText) && !hasIndustrialContext && !exempt) return 'people fluff, no industrial';
    return null;
}

/**
 * The build's rejection log line. It carries the item's publish date so a later replay can tell
 * a fresh miss from an old article Google News resurfaced (2026-12-07 review: most rejected
 * industrial headlines were 2022-2025 stories, and the log could not show it).
 */
export function exclusionLogLine(reason: string, item: Pick<NormalizedItem, 'title'> & { pubDate?: string; date_published?: string }): string {
    const raw = item.pubDate || item.date_published || '';
    const t = raw ? new Date(raw).getTime() : NaN;
    const pub = Number.isFinite(t) ? new Date(t).toISOString().slice(0, 10) : 'unknown';
    return `EXCLUDED (${reason}) [pub ${pub}]: ${(item.title || '').substring(0, 60)}`;
}
