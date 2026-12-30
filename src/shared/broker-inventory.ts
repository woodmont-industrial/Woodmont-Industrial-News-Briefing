import { discoverOffers } from './discovery.js';
/**
 * Directly sourced broker inventory (2026-12-24). Availabilities was empty in 24 of 30 sends:
 * LoopNet headlines rarely state a size, so they cannot clear the lease floor.
 *
 * These are spaces a broker lists as available NOW. The broker publishes no listing date, so
 * none is ever invented: `firstSeenAt` is when this system first saw it, `verifiedAt` is the
 * last time the broker's own detail page confirmed it. Neither is a publication date, and the
 * grader keeps this item out of freshness and out of the minimum story count.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { NormalizedItem } from '../types/index.js';

export const BROKER_INVENTORY_FILE = 'broker-inventory.json';
export type BrokerOffer = 'lease' | 'sublease' | 'sale' | 'sale or lease';
export interface BrokerListing {
    id: string; address: string; city: string; county: string; state: 'NJ';
    availableSF: number; offer: BrokerOffer; url: string; firstSeenAt: string; verifiedAt: string;
}
export interface BrokerInventory { checkedAt: string; firstSeen: Record<string, string>; listings: BrokerListing[] }

const DAY = 86400000;
// Jacob: target-market space over 15,000 SF (NJ north of Turnpike Exit 6), elsewhere in NJ over
// 100,000 SF. Only counties wholly north of Exit 6 get the lower floor; the rest wait for his map.
const NORTH = new Set(['bergen', 'essex', 'hudson', 'hunterdon', 'middlesex', 'morris', 'passaic', 'somerset', 'sussex', 'union', 'warren']);
export const inventoryFloor = (county: string): number => NORTH.has(county.trim().toLowerCase()) ? 15000 : 100000;

const STREETS: Record<string, string> = { street: 'st', avenue: 'ave', road: 'rd', drive: 'dr', boulevard: 'blvd', lane: 'ln',
    parkway: 'pkwy', court: 'ct', place: 'pl', highway: 'hwy', route: 'rt' };
const words = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().split(' ').map(w => STREETS[w] || w).join(' ');

/** Has this building already run, from any source? A second unit in it waits too. */
export function alreadyFeatured(listing: Pick<BrokerListing, 'id' | 'address' | 'city'>, ids: ReadonlySet<string>, titleKeys: Iterable<string>): boolean {
    if (ids.has(listing.id)) return true;
    const building = words(listing.address.replace(/\b(?:unit|suite|ste|bldg|building)\b.*$/i, '')) + ' ';
    const city = ' ' + words(listing.city) + ' ';
    for (const key of titleKeys) {
        const k = words(key) + ' ';
        if (k.startsWith(building) && k.includes(city)) return true;
    }
    return false;
}

export function brokerListingItem(l: BrokerListing): NormalizedItem {
    const verified = new Date(l.verifiedAt).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'America/New_York' });
    const size = l.availableSF.toLocaleString('en-US');
    // No " - " in the title: everything after one is read as a publisher name.
    return { id: l.id, title: `${l.address.replace(/\s+[-–—]\s+/g, ', ')}, ${l.city}, ${l.state}: ${size} SF industrial space for ${l.offer}`,
        link: l.url, url: l.url, source: 'Team Resources', category: 'availabilities', pubDate: '',
        description: `Verified available ${verified} on the broker's website; original listing date not published. ${l.county} County, New Jersey.`,
        _undatedInventory: true } as unknown as NormalizedItem;
}

export const isUndatedInventory = (item: any): boolean => item?._undatedInventory === true;

/** At most one listing, re-verified within a day, not featured before, newest broker listing first. */
export function pickBrokerListing(docsDir: string, ids: ReadonlySet<string>, titleKeys: Iterable<string>, now = Date.now()): NormalizedItem | null {
    let data: BrokerInventory;
    try { data = JSON.parse(fs.readFileSync(path.join(docsDir, BROKER_INVENTORY_FILE), 'utf8')); } catch { return null; }
    const keys = [...titleKeys];
    for (const l of Array.isArray(data?.listings) ? data.listings : []) {
        const age = now - Date.parse(l?.verifiedAt);
        if (!(age >= 0 && age <= DAY)) continue;
        if (!/^team-resources-\d{1,9}$/.test(l.id) || l.url !== 'https://teamresourcesinc.com/listing.asp?id=' + l.id.slice(15)) continue;
        if (!Number.isSafeInteger(l.availableSF) || l.availableSF <= inventoryFloor(l.county)) continue;
        if (alreadyFeatured(l, ids, keys)) continue;
        return brokerListingItem(l);
    }
    return null;
}

// Manually checked on the public detail page. Never renew from a build timestamp.
// The broker's stated available area differs from the warehouse-only area.
const checkedOffers: (BrokerListing & { broker: string })[] = [{
    id: 'cbre-us-smpl-215783', broker: 'CBRE',
    address: '1289 Rahway Avenue', city: 'Woodbridge Township', county: 'Middlesex', state: 'NJ',
    availableSF: 1215238, offer: 'lease',
    url: 'https://www.cbre.com/properties/properties-for-lease/industrial/details/US-SMPL-215783/avenel-distribution-center-1289-rahway-avenue-woodbridge-township-nj-07001',
    firstSeenAt: '2026-12-30T19:10:00Z', verifiedAt: '2026-12-30T19:10:00Z',
}];

export function checkedOffer(dir: string, ids: ReadonlySet<string>, keys: string[], now = Date.now()): NormalizedItem | null {
    // Verification belongs to the input snapshot. Unrelated replays have no evidence.
    for (const offer of discoverOffers(dir, now)) {
        if (offer.availableSF <= inventoryFloor(offer.county) || alreadyFeatured(offer, ids, keys)) continue;
        if (keys.some(key => words(key).includes(words(offer.address)) || (offer.id === 'cbre-us-smpl-215783' && words(key).includes('avenel distribution center')))) continue;
        return { ...brokerListingItem(offer), source: "CBRE" };
    }
    let evidence: Record<string, string>;
    try { evidence = JSON.parse(fs.readFileSync(path.join(dir, 'checked-offers.json'), 'utf8')); }
    catch { return null; }
    for (const offer of checkedOffers) {
        if (evidence?.[offer.id] !== offer.verifiedAt) continue;
        const age = now - Date.parse(offer.verifiedAt);
        if (!(age >= 0 && age <= DAY && offer.availableSF > inventoryFloor(offer.county))) continue;
        if (alreadyFeatured(offer, ids, keys) || keys.some(key =>
            /\b1289 rahway (ave|avenue)\b|\bavenel distribution center\b/i.test(words(key)))) continue;
        return { ...brokerListingItem(offer), source: offer.broker };
    }
    return null;
}
