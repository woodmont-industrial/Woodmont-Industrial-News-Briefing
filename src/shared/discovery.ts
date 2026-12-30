import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import type { NormalizedItem } from '../types/index.js';
import type { BrokerListing } from './broker-inventory.js';

// The search job supplies evidence only. Never deserialize verdicts, routing overrides or IDs.
function rows(dir: string, field: 'stories' | 'offers'): any[] {
    try {
        const raw = readFileSync(join(dir, 'discovery.json'), 'utf8');
        if (raw.length > 64000) return [];
        const data = JSON.parse(raw)?.[field];
        return Array.isArray(data) ? data.slice(0, field === 'stories' ? 20 : 5) : [];
    } catch { return []; }
}
const clean = (s: unknown, max: number): s is string =>
    typeof s === 'string' && !!s.trim() && s.length <= max && !/[<>\x00-\x1f]/.test(s);
const recent = (s: unknown, now: number, span: number) => {
    if (typeof s !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(s)) return false;
    const ms = Date.parse(s);
    return ms <= now && now - ms < span && new Date(ms).toISOString().replace('.000Z','Z') === s;
};
const publishers = new Map([
    ['patch.com','Patch'], ['www.avisonyoung.us','Avison Young'], ['www.jaxdailyrecord.com','Jacksonville Daily Record'],
    ['re-nj.com','Real Estate NJ'], ['www.costar.com','CoStar'], ['commercialobserver.com','Commercial Observer'],
    ['cre-sources.com','CRE-sources'], ['www.jll.com','JLL'], ['njbiz.com','NJBIZ'], ['lvb.com','Lehigh Valley Business'],
    ['www.commercialsearch.com','Commercial Property Executive'], ['www.bisnow.com','Bisnow'],
]);
const key = (s: string) => s.toLowerCase().replace(/^news\s*\|\s*/, '').replace(/\s[-–—]\s[^-]+$/, '').replace(/[^a-z0-9]/g,'');
export function discoverNews(dir: string, existing: NormalizedItem[], now = Date.now()): NormalizedItem[] {
    const seen = new Set(existing.flatMap(a => [a.link, key(a.title || '')]));
    const result: NormalizedItem[] = [];
    for (const row of rows(dir,'stories')) {
        const { title, description, link, pubDate, category } = row || {};
        if (!clean(title,180) || !clean(description,450) || !clean(link,500) ||
            !recent(typeof pubDate === 'string' && pubDate.length === 10 ? pubDate+'T00:00:00Z' : pubDate,now,14*86400000) || !['relevant','people','transactions','availabilities'].includes(category)) continue;
        if (!/^https:\/\/[a-z0-9.-]+\/[a-zA-Z0-9_./%-]+$/.test(link)) continue;
        let url: URL;
        try { url = new URL(link); } catch { continue; }
        const source = publishers.get(url.hostname);
        if (!source || url.href !== link || url.pathname.length < 12 || seen.has(link) || seen.has(key(title))) continue;
        if (!/\b(industrial|warehouse[s]?|manufacturing|distribution cent(?:er|re)|logistics)\b/i.test(title+' '+description)) continue;
        seen.add(link); seen.add(key(title));
        result.push({ id:createHash('sha1').update(link).digest('hex'), title, description, link, pubDate, category, source, tier:'B' });
    }
    return result;
}

// Only ready-to-occupy NJ industrial leases with an unambiguous available area.
export function discoverOffers(dir: string, now: number): BrokerListing[] {
    const result: BrokerListing[] = [];
    for (const row of rows(dir,'offers')) {
        const { address, city, county, availableSF, url, verifiedAt } = row || {};
        if (!recent(verifiedAt,now,86400000) || !clean(address,100) || !clean(city,60) || !clean(county,30)
            || !clean(url,450) || !Number.isSafeInteger(availableSF) || availableSF <= 0 || row.offer !== 'lease'
            || row.state !== 'NJ' || row.availableNow !== true || !/^\d/.test(address)) continue;
        const m = /^https:\/\/www\.cbre\.com\/properties\/properties-for-lease\/industrial\/details\/US-SMPL-(\d+)\/([a-z0-9-]+)-nj-\d{5}$/.exec(url);
        if (!m || !m[2].includes(city.toLowerCase().replace(/ +/g,'-')) || !m[2].split('-').includes(address.split(' ')[0])) continue;
        result.push({id:'cbre-us-smpl-'+m[1], address, city, county, state:'NJ', availableSF, url, offer:'lease', verifiedAt, firstSeenAt:verifiedAt});
    }
    return result;
}
