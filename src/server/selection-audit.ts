import type { NormalizedItem as Item } from '../types/index.js';
import { isWoodmontSubject, isStrictlyIndustrial } from '../shared/region-data.js';
import { finalGateBlockReason, isNearTitleDuplicate, isRegionalCrePersonnelMove, isTargetRegion } from './newsletter-filters.js';

const gates = { relevant: 'Relevant', transactions: 'Transactions', availabilities: 'Availabilities', people: 'People' } as const;
type Pools = Record<keyof typeof gates, Item[]>;

function sourceLink(a: Item, trusted: ReadonlySet<string>): string | undefined {
    try {
        const url = new URL(a.link);
        if (url.protocol !== 'https:' || url.username || url.password || url.pathname === '/') return;
        const host = url.hostname.replace(/^www\./, '');
        const syndicated = host === 'news.google.com' && /^\/(?:rss\/)?articles\/[^/]+/.test(url.pathname)
            && / - (Real Estate NJ|RE-NJ|CoStar|Bisnow|Commercial Observer|Connect CRE|NJBIZ|ROI-NJ|GlobeSt\.com)$/i.test(a.title);
        if (syndicated || trusted.has(host) || host === 'costar.com')
            return url.origin + url.pathname;
    } catch { /* Missing or malformed source is unverified. */ }
}

// Observe actual section filter survivors before selection mutates their arrays.
// Snapshot by reference identity, since IDs can be absent or shared by syndicated rows.
export function captureSelection(loaded: Item[], unsent: Item[], recent: Item[], pools: Pools) {
    const unseen = new Set(unsent), window = new Set(recent);
    const entries = (Object.keys(gates) as (keyof Pools)[]).map(section => ({
        section, candidates: new Set(pools[section]), rows: loaded.filter(a => a.category === section)
    }));
    return (final: Pools, trusted: ReadonlySet<string>) => {
        const selected = Object.values(final).flat();
        const omissions = new Map<string, string>();
        const sections = Object.fromEntries(entries.map(({section, candidates, rows}) => {
            const counts = { loaded: rows.length, previouslySent: 0, fresh: 0, regional: 0,
                industrial: 0, editorialApproved: 0, editorialRejected: 0, unreviewed: 0,
                passedSectionFilter: 0, eligibleUnselected: 0, rendered: final[section].length };
            for (const a of rows) {
                if (!unseen.has(a)) { counts.previouslySent++; continue; }
                if (!window.has(a) || !(Date.parse(a.pubDate) <= Date.now())) continue;
                counts.fresh++;
                const regional = isTargetRegion(a);
                if (regional) counts.regional++;
                if (isStrictlyIndustrial(a.title + ' ' + a.description) || isWoodmontSubject(a.title)
                    || (section === 'people' && isRegionalCrePersonnelMove(a))) counts.industrial++;
                const verdict = (a as Item & { _woodmontApprove?: boolean })._woodmontApprove;
                if (verdict === true) counts.editorialApproved++;
                else if (verdict === false) counts.editorialRejected++;
                else counts.unreviewed++;
                if (!candidates.has(a)) continue;
                counts.passedSectionFilter++;
                if (finalGateBlockReason(a, gates[section], trusted) !== null) continue;
                if (selected.some(b => b === a || (a.id && a.id === b.id) || (a.link && a.link === b.link)
                    || a.title === b.title || isNearTitleDuplicate(a,b))) continue;
                counts.eligibleUnselected++;
                if (!regional || !isWoodmontSubject(a.title) || /\b(may|could|rumou?red|proposes?|plans? to)\b/i.test(a.title)) continue;
                const link = sourceLink(a, trusted);
                if (link) omissions.set(link, section + ' ' + new Date(a.pubDate).toISOString() + ' ' + link);
            }
            return [section, counts];
        }));
        return { sections, omissions: [...omissions.values()] };
    };
}

export function reportSelection(audit: ReturnType<ReturnType<typeof captureSelection>>) {
    console.log('Selection audit ' + JSON.stringify(audit.sections));
    if (process.env.DRY_RUN !== '1' && process.env.GITHUB_ACTIONS === 'true') {
        for (const item of audit.omissions) {
            console.warn('::warning title=Woodmont announcement omitted::Passed section and final checks but absent from edition - '
                + item.replace(/%/g, '%25').replace(/[\r\n]/g, ' '));
        }
    }
    return { sections: audit.sections, woodmontOmissions: audit.omissions.length };
}
