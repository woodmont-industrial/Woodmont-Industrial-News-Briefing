import * as fs from 'node:fs';
import * as path from 'node:path';
import { alreadyFeatured, inventoryFloor, BROKER_INVENTORY_FILE, type BrokerInventory, type BrokerListing, type BrokerOffer } from '../shared/broker-inventory.js';
import { BROKER_MAP, publicPage } from './listing-research.js';

const plain = (s: string) => s.replace(/<[^>]*>/g, ' ').replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/\s+/g, ' ').trim();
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
export async function refreshBrokerInventory(dir: string, load: (url: string) => Promise<string> = publicPage, now = Date.now()) {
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
