import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { NormalizedItem } from '../types/index.js';
import { withListingEvidence, type ListingEvidence } from '../shared/listing-evidence.js';

const DAY = 86400000;
const streets: Record<string, string> = { street:'st', avenue:'ave', road:'rd', drive:'dr', boulevard:'blvd',
    lane:'ln', parkway:'pkwy', way:'way', court:'ct', place:'pl', highway:'hwy' };
const normalize = (s: string) => s.toLowerCase().replace(/\./g,'').replace(/\s+/g,' ').trim()
    .split(' ').map(w => streets[w] || w).join(' ');
function address(title: string) {
    const m = /^(\d+(?:-\d+)? [a-z0-9 .'-]+),\s*([a-z .'-]+),\s*(NJ|PA|FL)\s+\d{5}\b/i.exec(title);
    if (!m || /\b(?:suite|unit|floor|ste|bldg|building)\b/i.test(title)) return '';
    return normalize(m[1] + ' ' + m[2] + ' ' + m[3]);
}
const plain = (s: string) => s.replace(/<[^>]*>/g,' ').replace(/&nbsp;/gi,' ').replace(/&plusmn;|&#177;/gi,'±').replace(/\s+/g,' ').trim();
type Offer = { key:string; sf:number; url:string; verifiedAt:string };


// Same public map as the brokerage's "show all" view. Only public exclusive
// cards can nominate a detail page. Never follow URLs supplied by the feed.
export const BROKER_MAP = 'https://teamresourcesinc.com/getpropertyT.asp?pp=1000&ofs=0&aid=0&sqlo=0&sqhi=0&splo=0&sphi=0&whlo=0&whhi=0&oslo=0&oshi=0&acresl=0&acresh=0&rail=0&frz=0&crane=0&loadDI=0&loadTB=0&rail=0&chmin=0&region=&tt=&county=&cat=&county=&city=&zip=&street=&so=0&idlist=&stat=&otmdate1=&otmdate2=&otmbyus=0';
async function brokerOffers(keys:Set<string>, load:(url:string)=>Promise<string>, now:number) {
    const data = JSON.parse(await load(BROKER_MAP));
    if (!Array.isArray(data.site)) throw Error('unknown broker map');
    const matches = data.site.filter(r => r?.status === 'E' && /^\d{1,9}$/.test(r.id)
        && keys.has(address(r.address+', '+r.city+', '+r.state+' '+r.zip)));
    const offers:Offer[] = [];
    // Avoid attributing a suite to the whole campus. Bound work even on large feeds.
    const keyOf = (r:any) => address(r.address+', '+r.city+', '+r.state+' '+r.zip);
    const unique = matches.filter(r => matches.filter(b => keyOf(b) === keyOf(r)).length === 1);
    for (const r of unique.slice(0,3)) {
        const url = 'https://teamresourcesinc.com/listing.asp?id='+r.id;
        const html = await load(url);
        const field = (name:string) => plain(html.match(new RegExp('class="'+name+'"[^>]*>([\\s\\S]*?)</(?:div|h2)>','i'))?.[1] || '');
        const sf = Number(field('mainHeadline').match(/^Available: ([\d,]+) SF$/i)?.[1].replace(/,/g,''));
        if (!sf || sf !== Number(r.spaceavail) || field('listNum').replace(/\s/g,'') !== '#'+r.id
            || !/^exclusive listing lease industrial$/i.test(field('listStatus'))
            || address(field('listAddr')+', '+field('listAddr2')) !== keyOf(r)) continue;
        offers.push({key:keyOf(r),sf,url,verifiedAt:new Date(now).toISOString()});
    }
    return offers;
}

export async function publicPage(url:string) {
    const response = await fetch(url,{redirect:'error', signal:AbortSignal.timeout(8500),
        headers:{'User-Agent':'Woodmont-Industrial-News-Briefing/1.0','Accept':url === BROKER_MAP ? 'application/json' : 'text/html'}});
    if (!response.ok || !response.headers.get('content-type')?.includes(url === BROKER_MAP ? 'application/json' : 'text/html') || !response.body) {
        await response.body?.cancel();
        throw Error('broker unavailable');
    }
    const reader = response.body.getReader();
    const parts:Uint8Array[] = [];
    let bytes = 0;
    for (;;) {
        const {done,value} = await reader.read();
        if (done) break;
        bytes += value.length;
        if (bytes > 1000000) { await reader.cancel(); throw Error('size limit'); }
        parts.push(value);
    }
    return Buffer.concat(parts).toString('utf8');
}

export async function refreshListings(dir:string, listings:NormalizedItem[], raw:NormalizedItem[],
    load = publicPage, now = Date.now()) {
    const file = join(dir,'listing-evidence.json');
    const previous: ListingEvidence[] = existsSync(file) ? JSON.parse(readFileSync(file,'utf8')) : [];
    const targets = listings.filter(a => a.category === 'availabilities' && address(a.title)
        && /\bindustrial for lease\b/i.test(a.title) && Date.parse(a.pubDate) <= now
        && Date.parse(a.pubDate) >= now - 14*DAY);
    const offers: Offer[] = [];
    let broker = 'not-needed';
    if (targets.some(a => address(a.title).endsWith(' nj'))) {
        try {
            const cards = await brokerOffers(new Set(targets.map(a => address(a.title))),load,now);
            offers.push(...cards);
            broker = cards.length ? 'matched' : 'no-matches';
        } catch { broker = 'unavailable'; }
    }
    for (const item of raw) {
        const key = address(item.title);
        const stamp = Date.parse(item.pubDate);
        if (!key || !(stamp <= now && stamp >= now - 7*DAY)) continue;
        if (!/^https:\/\/(?:www\.)?(?:colliers|loopnet|cityfeet)\.com\/[\w./%-]+$/i.test(item.link)) continue;
        const text = plain(item.title+' '+(item.description || ''));
        if (!/\b(warehouse|industrial)\b/i.test(text) || /\b(suite|unit|office|proposed|leased|sold|building size|up to|divisible|sublease|acres?)\b/i.test(text)) continue;
        const sizes = [...text.matchAll(/\b([\d,]+)\s*(?:sf|sq\.?\s*ft\.?)\s*(available(?: for lease)?|for lease)\b/gi)];
        if (sizes.length !== 1 || (text.match(/\b(?:sf|sq\.?\s*ft|square feet)\b/gi)||[]).length !== 1
            || /\b(?:no|not|unavailable|pending|to|total|from|under contract)\b/i.test(text) || /\d\s*[-–—+]\s*\d|\d\.\d/.test(text)) continue;
        offers.push({key, sf:Number(sizes[0][1].replace(/,/g,'')),url:item.link,verifiedAt:new Date(stamp).toISOString()});
    }
    const rows:ListingEvidence[] = [];
    let conflicts = 0, recovered = 0;
    for (const a of targets) {
        const key = address(a.title);
        const old = previous.filter(r => (broker === "unavailable" || !r?.sourceUrl?.startsWith("https://teamresourcesinc.com/")) && withListingEvidence(a,[r],now) !== a);
        const current = offers.filter(o => o.key === key).map(o => ({
            id:a.id,title:a.title,availableSF:o.sf,sourceUrl:o.url,verifiedAt:o.verifiedAt
        })).filter(r => withListingEvidence(a,[r],now) !== a);
        const candidates = [...current,...old];
        if (new Set(candidates.map(c => c.availableSF)).size > 1) { conflicts++; continue; }
        if (candidates.length) rows.push(candidates[0]);
        if (current.length) recovered++;
    }
    if (rows.length || existsSync(file)) writeFileSync(file,JSON.stringify(rows,null,2)+'\n');
    return {targets:targets.length, broker, offers:offers.length, recovered, retained:rows.length-recovered,
        conflicts, unresolved:targets.length-rows.length};
}
