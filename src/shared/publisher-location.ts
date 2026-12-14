import type { NormalizedItem } from '../types/index.js';
import places from '../shared/municipalities.json' with { type: 'json' };
import { OUT_OF_MARKET_KEYWORDS, INTERNATIONAL_EXCLUDE } from '../shared/region-data.js';
import { hasExplicitNonTargetCity } from '../shared/newsletter-geography.js';

const counties = new Map<string,string | null>();
for (const [county, names] of Object.entries(places.NJ)) {
    for (const place of names) {
        counties.set(place, counties.has(place) && counties.get(place) !== county ? null : county);
    }
}
const words = (s:string) => s.toLowerCase().replace(/[^a-z0-9]+/g,' ').trim();

// Enrich headline-only syndication when an NJ publisher actually locates
// an industrial asset. Neither a buyer HQ nor a feed search region suffices.
export function publisherLocation(item: NormalizedItem): string | undefined {
    const title = item.title || '';
    if (item.source === 'Google News Pennsylvania municipal hearings' && item.category === 'relevant'
        && (!item.description || words(title) === words(item.description))) {
        const location = municipalHearing(title);
        if (location) return 'Public hearing in ' + location;
    }
    if (!/\s[-–—|]\s*(?:Real Estate NJ|ROI-NJ|NJBIZ)$/i.test(title)
        || !/^https:\/\/news\.google\.com\//i.test(item.link || '')
        || item.category !== 'transactions') return;
    const core = title.replace(/\s[-–—|]\s*[^|–—]+$/, '');
    if (item.description && ![words(core),words(title)].includes(words(item.description))) return;
    if (hasExplicitNonTargetCity(core) || /\b(?:based|headquartered|headquarters|portfolio|across|county)\b/i.test(core)
        || [...OUT_OF_MARKET_KEYWORDS,...INTERNATIONAL_EXCLUDE].some(t=>core.toLowerCase().includes(t.toLowerCase()))) return;
    const asset = /\b(?:warehouse|industrial (?:building|property|facility|park)|logistics (?:center|park)|distribution center)\b/gi;
    const hits = [...core.matchAll(asset)];
    if (hits.length !== 1) return;
    const hit = hits[0];
    const before = core.slice(0,hit.index).trim().split(/\s+/);
    const after = core.slice((hit.index || 0)+hit[0].length).match(/^\s+in\s+([A-Z][a-z]+(?: [A-Z][a-z]+){0,3})$/);
    if (!after && /^\s+(?:in|near|outside|at)\s+[a-z]/i.test(core.slice((hit.index || 0)+hit[0].length))) return;
    const candidates = after ? [after[1]] : [4,3,2,1].map(n=>before.slice(-n).join(' '));
    for (const place of candidates) {
        if (!counties.has(place)) continue;
        const county = counties.get(place);
        if (!county || /^(?:New|Union|Commercial|National|Deal|Orange|Washington|Beach|South|North|West|East|Central|Liberty)$/i.test(place)) return;
        // Only accept an asset modifier after an explicit location/deal cue.
        if (!after && !/\b(?:in|at|adds|buys|sells|acquires|leases|purchases|for|on)$/.test(
            before.slice(0, -place.split(' ').length).join(' '))) return;
        return place + ', ' + county + ' County, New Jersey.';
    }
}

// County-specific outlets plus an exact Census municipality can identify a
// local hearing. Do not infer a location from a search region alone.
const localPapers = new Map([
    ['mychesco','Chester'], ['montco.today','Montgomery'], ['bucksco.today','Bucks'],
    ['delco.today','Delaware'], ['berks weekly','Berks'],
]);
export function municipalHearing(title:string): string | undefined {
    const parts = title.split(/\s+[-–—|]\s+/);
    if (parts.length !== 2) return;
    const county = localPapers.get(parts[1].toLowerCase());
    const match = /^([A-Z][a-z]+(?: [A-Z][a-z]+){0,3}?)\s+(?:township |borough )?(?:sets|schedules|slates|plans|holds|announces)\b.{0,55}\bhearing\b.{0,60}\b(?:data centers?|warehouses?|industrial park)\b/i.exec(parts[0]);
    if (!county || !match || hasExplicitNonTargetCity(parts[0])) return;
    const pa: Record<string, string[]> = places.PA;
    if (pa[county]?.includes(match[1])) return match[1] + ', ' + county + ' County, Pennsylvania.';
}
