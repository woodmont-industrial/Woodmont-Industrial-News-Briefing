import type { NormalizedItem } from '../types/index.js';
import { meetsDealThreshold } from './deal-threshold.js';

export interface ListingEvidence {
    id: string; title: string; availableSF: number; verifiedAt: string; sourceUrl: string;
}

export function evidenceSource(url:string) {
    return /^https:\/\/(?:www\.)?(?:cityfeet\.com|colliers\.com|loopnet\.com)\/[\w./%-]+$/i.test(url)
        || /^https:\/\/teamresourcesinc\.com\/listing\.asp\?id=\d{1,9}$/.test(url);
}

// Use the offered area only. Never substitute building area or reset the listing date.
export function withListingEvidence(item: NormalizedItem, rows: ListingEvidence[], now = Date.now()): NormalizedItem {
    if (item.category !== 'availabilities' || !item.id || !item.title) return item;
    const matches = rows.filter(r => r && r.id === item.id && r.title === item.title);
    if (matches.length !== 1) return item;
    const r = matches[0];
    const checked = Date.parse(r.verifiedAt), published = Date.parse(item.pubDate || '');
    if (!(published <= checked && checked <= now && now - checked <= 7 * 86400000)) return item;
    if (!Number.isSafeInteger(r.availableSF) || r.availableSF <= 0 || r.availableSF > 10000000) return item;
    if (!evidenceSource(r.sourceUrl)) return item;
    if (/\b(?:sold|leased|withdrawn|unavailable|off market|no longer|sublease|suite|unit|proposed)\b/i.test(
        [item.title,item.description,(item as any).summary].join(' '))) return item;
    if (meetsDealThreshold([item.title, item.description, (item as any).summary].join(' ')).sizeSF !== null) return item;
    const description = r.availableSF.toLocaleString('en-US') + ' SF available for lease.';
    return { ...item, description, _listingEvidence: r.sourceUrl } as NormalizedItem;
}
