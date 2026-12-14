/**
 * Lease packages: one headline reporting several leases under a combined size
 * ("Example completes Lyndhurst, Edison industrial leases totaling 93,000 sq. ft.").
 *
 * The combined figure is not a lease size. A package reaches Transactions only when the
 * article states an individual lease that clears the size floor on its own. Otherwise a
 * material package, one whose headline labels a combined size at or above the floor, may run
 * in Relevant, where the headline shows the size as a total.
 */
import { TRANSACTION_MIN_SF } from './deal-threshold.js';

const NUMBER_WORDS = 'two|three|four|five|six|seven|eight|nine|ten|\\d+|several|multiple|pair\\s+of|trio\\s+of|slate\\s+of|string\\s+of';
const COUNTED_LEASES_RE = new RegExp(`\\b(?:${NUMBER_WORDS})\\s+(?:(?:new|industrial|warehouse|separate|renewal|expansion)\\s+)*leases\\b`, 'i');
const LEASES_TOTALING_RE = /\bleases\s+(?:totaling|totalling|aggregating|comprising|covering)\b/i;
const VERB_THEN_LEASES_RE = /\b(?:completes?|completed|inks?|inked|signs?|signed|lands?|landed|secures?|secured|finali[sz]es?|finali[sz]ed|announces?|announced|closes?|closed|executes?|executed|wraps?\s+up)\s+(?:[\w.,'&-]+\s+){0,5}leases\b/i;

const SF_RE = /(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)\s*(k|m)?[\s-]*(?:sf\b|sq\.?\s*f(?:ee)?t\.?|square[\s-]*(?:feet|foot))/gi;
// Words that mark a figure as the package total rather than one lease.
const TOTAL_BEFORE_RE = /\b(?:totaling|totalling|aggregating|combined|aggregate|total(?:\s+of)?|together|altogether|across|comprising)\s+(?:of\s+)?(?:about|approximately|roughly|nearly|almost|more\s+than|over|some|a\s+combined)?\s*$/i;
const TOTAL_AFTER_RE = /^\s*(?:combined|in\s+total|total|altogether|in\s+aggregate)\b/i;

const headlineOf = (title: string) => title.replace(/\s+[-–—|]\s+[^-–—|]+$/, '');

export function isLeasePackage(title: string): boolean {
    const h = headlineOf(title || '');
    return COUNTED_LEASES_RE.test(h) || LEASES_TOTALING_RE.test(h) || VERB_THEN_LEASES_RE.test(h);
}

type Figure = { value: number; total: boolean };

function sfFigures(text: string): Figure[] {
    const out: Figure[] = [];
    for (const m of text.matchAll(SF_RE)) {
        const n = parseFloat(m[1].replace(/,/g, ''));
        const unit = (m[2] || '').toLowerCase();
        const value = Math.round(unit === 'm' ? n * 1e6 : unit === 'k' ? n * 1e3 : n);
        const before = text.slice(Math.max(0, (m.index ?? 0) - 40), m.index);
        const after = text.slice((m.index ?? 0) + m[0].length, (m.index ?? 0) + m[0].length + 20);
        out.push({ value, total: TOTAL_BEFORE_RE.test(before) || TOTAL_AFTER_RE.test(after) });
    }
    return out;
}

/** The combined size the headline labels as a total, or null. */
export function labeledPackageTotal(title: string): number | null {
    const totals = sfFigures(headlineOf(title || '')).filter(f => f.total);
    return totals.length ? Math.max(...totals.map(f => f.value)) : null;
}

/**
 * Individual lease sizes the article states outside the headline. A figure marked as a total,
 * or equal to the headline's figure, is not an individual lease.
 */
export function individualLeaseSizes(title: string, body: string): number[] {
    const headlineValues = new Set(sfFigures(headlineOf(title || '')).map(f => f.value));
    return sfFigures(body || '')
        .filter(f => !f.total && !headlineValues.has(f.value))
        .map(f => f.value);
}

/** A package clears Transactions only on a stated individual lease at or above the floor. */
export function leasePackageQualifies(title: string, body: string, floorSF = TRANSACTION_MIN_SF): boolean {
    return individualLeaseSizes(title, body).some(v => v >= floorSF);
}

/** A held package may run in Relevant when its headline labels a combined size at or above the floor. */
export function isMaterialLeasePackage(title: string, floorSF = TRANSACTION_MIN_SF): boolean {
    const total = labeledPackageTotal(title);
    return isLeasePackage(title) && total !== null && total >= floorSF;
}
