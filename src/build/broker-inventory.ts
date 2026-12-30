import * as fs from 'node:fs';
import * as path from 'node:path';
import { alreadyFeatured, inventoryFloor, BROKER_INVENTORY_FILE, type BrokerInventory, type BrokerListing, type BrokerOffer } from '../shared/broker-inventory.js';
import { BROKER_MAP, publicPage } from './listing-research.js';

const plain = (s: string) => s.replace(/<[^>]*>/g, ' ').replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&plusmn;|&#177;|&#xB1;/gi, '±').replace(/\s+/g, ' ').trim();
const same = (a: string, b: string) => plain(a).toLowerCase() === plain(b).toLowerCase();
const PROPOSED = /\b(?:proposed|to be built|build[- ]to[- ]suit|under construction|leased|sold|under contract|pending|withdrawn)\b/i;

/** The detail page must repeat the map row: number, address, size and an industrial offer. */
export function verifyDetail(row: any, html: string): { sf: number; offer: BrokerOffer } | null {
    const field = (name: string) => plain(html.match(new RegExp('class="' + name + '"[^>]*>([\\s\\S]*?)</(?:div|h2)>', 'i'))?.[1] || '');
    const headline = field('mainHeadline');
    const status = /^exclusive listing (sale\/lease|sale|lease) industrial$/i.exec(field('listStatus'));
    if (!status || PROPOSED.test(headline) || PROPOSED.test(String(row.headline || ''))) return null;
    if (field('listNum').replace(/\s/g, '') !== '#' + row.id || !same(field('listAddr'), row.address)
        || !same(field('listAddr2'), `${row.city}, ${row.state} ${row.zip}`)) return null;
    const sf = Number(row.spaceavail);
    const sublease = /^sub(?:let|lease)$/i.test(headline);
    // Ordinary pages headline the size. Sublease pages replace it, so read the detail table.
    const stated = sublease ? /Space Available\s+([\d,]+) SF/i.exec(plain(html))?.[1] : /^Available: ([\d,]+) SF$/i.exec(headline)?.[1];
    if (!Number.isSafeInteger(sf) || Number(stated?.replace(/,/g, '')) !== sf) return null;
    const kind = status[1].toLowerCase();
    return { sf, offer: sublease ? 'sublease' : kind === 'sale/lease' ? 'sale or lease' : kind as BrokerOffer };
}

/** Verify up to three unsent candidates. One read of the public map plus at most six detail pages. */
async function refreshTeamResources(dir: string, load: (url: string) => Promise<string> = publicPage, now = Date.now()) {
    const file = path.join(dir, BROKER_INVENTORY_FILE);
    let firstSeen: Record<string, string> = {};
    try { firstSeen = JSON.parse(fs.readFileSync(file, 'utf8')).firstSeen || {}; } catch { /* first run */ }
    const data = JSON.parse(await load(BROKER_MAP));
    if (!Array.isArray(data?.site)) throw Error('unknown broker map');
    const stamp = new Date(now).toISOString();
    const rows = data.site.filter((r: any) => r?.status === 'E' && r.state === 'NJ' && /^\d{1,9}$/.test(r.id));
    // Keep first-seen dates only for listings still on the map.
    const seen = Object.fromEntries(rows.map((r: any) => ['team-resources-' + r.id, firstSeen['team-resources-' + r.id] || stamp]));
    let sent: any[] = [];
    try { sent = JSON.parse(fs.readFileSync(path.join(dir, 'sent-articles.json'), 'utf8')).sent || []; } catch { /* none */ }
    const ids = new Set<string>(sent.map(s => s.id)), keys = sent.map(s => s.titleKey).filter(Boolean);
    const candidates = rows.filter((r: any) => Number(r.spaceavail) > inventoryFloor(String(r.county || '')) && !PROPOSED.test(String(r.headline || '')))
        .map((r: any) => ({ r, id: 'team-resources-' + r.id }))
        .filter(({ r, id }: any) => !alreadyFeatured({ id, address: r.address, city: r.city }, ids, keys))
        .sort((a: any, b: any) => Number(b.r.id) - Number(a.r.id));
    const listings: BrokerListing[] = [];
    let checked = 0, rejected = 0;
    for (const { r, id } of candidates) {
        if (listings.length >= 3 || checked >= 6) break;
        checked++;
        const url = 'https://teamresourcesinc.com/listing.asp?id=' + r.id;
        let detail: ReturnType<typeof verifyDetail> = null;
        try { detail = verifyDetail(r, await load(url)); } catch { /* unavailable is not verified */ }
        if (!detail) { rejected++; continue; }
        listings.push({ id, address: plain(r.address), city: plain(r.city), county: plain(r.county), state: 'NJ',
            availableSF: detail.sf, offer: detail.offer, url, firstSeenAt: seen[id], verifiedAt: stamp });
    }
    const out: BrokerInventory = { checkedAt: stamp, firstSeen: seen, listings };
    fs.writeFileSync(file, JSON.stringify(out, null, 2) + '\n');
    return { onMap: rows.length, candidates: candidates.length, checked, rejected, verified: listings.length };
}


const SADDLEBACK_MAP = 'https://saddlebacknj.com/available-properties/';
type OwnerCard = { id: string; address: string; city: string; county: string; sf: number; url: string };

/** Only simple whole-space lease cards, not combined units, office, IOS, or proposed space.
 * County scope is conservative: only the two verified northern-NJ municipalities.
 * Fairfield is ambiguous statewide, so require the locally verified Passaic Avenue corridor.
 */
export function parseOwnerCards(html: string): OwnerCard[] {
    const cards: OwnerCard[] = [];
    const headings = [...html.matchAll(/<h3\b[^>]*>\s*<a\b[^>]*href="(https:\/\/saddlebacknj\.com\/asset\/([a-z0-9-]+)\/)"[^>]*>([\s\S]*?)<\/a>\s*<\/h3>/gi)];
    for (const h of headings) {
        const label = plain(h[3]);
        const location = /^(\d[\w -]*\s[^,]+),\s*(Fairfield|Montville)$/i.exec(label);
        if (!location) continue;
        const [, address, city] = location;
        const county = /^montville$/i.test(city) ? 'Morris'
            : /\bPassaic Ave(?:nue)?$/i.test(address) ? 'Essex' : '';
        if (!county) continue;
        const after = html.slice(h.index! + h[0].length, h.index! + h[0].length + 1600).split(/<h[1-4]\b/i)[0];
        const detail = plain(after.match(/<p\b[^>]*>([\s\S]*?)<\/p>/i)?.[1] || '');
        const n = /^([\d,]+)\s*±\s*Sq\. Ft\.\s*-\s*Lease$/i.exec(detail);
        if (!n) continue;
        const sf = Number(n[1].replace(/,/g, ''));
        if (!Number.isSafeInteger(sf) || sf <= inventoryFloor(county)) continue;
        cards.push({ id: 'saddleback-' + h[2], address, city, county, sf, url: h[1] });
    }
    return cards;
}

export function verifyOwnerDetail(c: OwnerCard, html: string): boolean {
    const title = plain(html.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i)?.[1] || '');
    if (!same(title, c.address + ', ' + c.city)) return false;
    const detailHtml = html.slice(html.indexOf('<h1')).split(/<h2\b[^>]*>\s*Related\s*<\/h2>/i)[0];
    const fields = new Map<string, string>();
    for (const m of detailHtml.matchAll(/<h4\b[^>]*>([\s\S]*?)<\/h4>(?:(?!<h[1-4]\b)[\s\S]){0,1600}?<p\b[^>]*>([\s\S]*?)<\/p>/gi)) {
        const value = plain(m[2]);
        const key = plain(m[1]).toLowerCase();
        if (fields.has(key) && fields.get(key) !== value) return false;
        fields.set(key, value);
    }
    const n = /^([\d,]+)\s*±(?:\s*sq\.?\s*ft\.?)?$/i.exec(fields.get('sq. ft.') || '');
    const body = plain(detailHtml);
    return same(fields.get('city') || '', c.city) && /^lease$/i.test(fields.get('available for') || '')
        && Number(n?.[1]?.replace(/,/g, '')) === c.sf && !PROPOSED.test(title)
        && !/\b(?:under contract|pending|leased|sold|proposed|unavailable)\b/i.test(body)
        && /\b(?:Zoning:\s*Industrial|Loading:\s*(?:Tailboard|Drive-in|Dock))\b/i.test(body);
}

/** Fall back to a second owner's public website only if the primary has no verified candidates.
 * No redirects, browser retry, alternative identity or stale timestamps. At most 3 detail reads.
 */
export async function refreshBrokerInventory(dir: string, load: (url: string) => Promise<string> = publicPage, now = Date.now()) {
    const file = path.join(dir, BROKER_INVENTORY_FILE);
    let previous: Record<string, string> = {};
    try { previous = JSON.parse(fs.readFileSync(file, 'utf8')).firstSeen || {}; } catch { /* first run */ }
    let primary: Awaited<ReturnType<typeof refreshTeamResources>> | undefined;
    try { primary = await refreshTeamResources(dir, load, now); if (primary.verified) return { ...primary, provider:'team-resources' }; } catch { /* try independent owner */ }
    try {
        const cards = parseOwnerCards(await load(SADDLEBACK_MAP));
        let sent: any[] = [];
        try { sent = JSON.parse(fs.readFileSync(path.join(dir, 'sent-articles.json'), 'utf8')).sent || []; } catch { /* none */ }
        const ids = new Set<string>(sent.map(s => s.id)), keys = sent.map(s => s.titleKey).filter(Boolean);
        const stamp = new Date(now).toISOString();
        const seen = Object.fromEntries(cards.map(c => [c.id, previous[c.id] || stamp]));
        const candidates = cards.filter(c => !alreadyFeatured(c, ids, keys)).sort((a,b) => b.sf-a.sf);
        const listings: BrokerListing[] = [];
        let checked = 0;
        for (const c of candidates.slice(0,3)) {
            checked++;
            try {
                if (!verifyOwnerDetail(c, await load(c.url))) continue;
                listings.push({ id:c.id, address:c.address, city:c.city, county:c.county, state:'NJ',
                    availableSF:c.sf, approximate:true, offer:'lease', url:c.url, firstSeenAt:seen[c.id], verifiedAt:stamp });
            } catch { /* unavailable is not verified */ }
        }
        // If no valid card was parsed, treat as unverified rather than refreshing a saved date.
        if (!cards.length) throw Error('No recognized owner inventory');
        fs.writeFileSync(file, JSON.stringify({ checkedAt:stamp, firstSeen:seen, listings }, null, 2) + '\n');
        return { onMap:cards.length, candidates:candidates.length, checked, rejected:checked-listings.length, verified:listings.length, provider:'saddleback' };
    } catch (error) {
        if (primary) return { ...primary, provider:'team-resources' };
        throw error;
    }
}
