/** Verified broker inventory: synthetic listings, simulated pages, no network. */
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { refreshBrokerInventory, verifyDetail, parseOwnerCards, verifyOwnerDetail } from '../build/broker-inventory.js';
import { alreadyFeatured, brokerListingItem, inventoryFloor, isUndatedInventory, pickBrokerListing, type BrokerListing } from '../shared/broker-inventory.js';
import { applyAvailabilityFilter, finalGateBlockReason, isTargetRegion, normalizeTitleKey, hasGeographicFailure } from './newsletter-filters.js';
import { computeNewsletterScore, DiagnosticContext } from './newsletter-diagnostics.js';
import { getPublisherName } from '../shared/publisher-name.js';
import { buildWorkBriefing } from './newsletter-work.js';

const now = Date.parse('2026-12-28T12:40:00Z');
const row = (id: string, extra: Record<string, unknown> = {}) => ({ id, status: 'E', state: 'NJ', headline: '', address: `${id} Example Drive`,
    city: 'Wood-Ridge', zip: '07075', county: 'Bergen', spaceavail: '49574', ...extra });
const page = (r: any, status = 'Lease<br>Industrial', headline = `Available: ${Number(r.spaceavail).toLocaleString('en-US')} SF`) =>
    `<h2 class="mainHeadline">${headline}</h2><div class="listStatus">EXCLUSIVE LISTING<br>${status}</div><div class="listNum"><span>#</span>${r.id}</div>`
    + `<div class="listAddr">${r.address}</div><div class="listAddr2">${r.city}, ${r.state}&nbsp; ${r.zip}</div>`
    + `<td>Space Available</td><td>${Number(r.spaceavail).toLocaleString('en-US')} SF</td><td>Total Bldg</td><td>160,199 SF</td>`;

async function main() {
    // The detail page must confirm an industrial offer of exactly the mapped space.
    const base = row('900');
    assert.deepEqual(verifyDetail(base, page(base)), { sf: 49574, offer: 'lease' });
    assert.equal(verifyDetail(base, page(base, 'Sale<br>Industrial'))?.offer, 'sale');
    assert.equal(verifyDetail(base, page(base, 'Sale/Lease<br>Industrial'))?.offer, 'sale or lease');
    assert.deepEqual(verifyDetail(row('901', { headline: 'SUBLEASE', spaceavail: '80000' }), page(row('901', { spaceavail: '80000' }), undefined, 'SUBLEASE')),
        { sf: 80000, offer: 'sublease' }, 'a sublease is labeled, and sized by available space rather than the whole building');
    for (const [why, html] of Object.entries({ office: page(base, 'Sale<br>Office'), proposed: page(base, undefined, 'PROPOSED'), leased: page(base, undefined, 'LEASED'),
        size: page(row('900', { spaceavail: '5000' })), number: page(row('999', { address: base.address })), address: page(row('900', { address: '1 Other St' })), empty: '' })) {
        assert.equal(verifyDetail(base, html), null, 'not verified: ' + why);
    }

    // Jacob's floors: 15K SF where the county is certainly north of Exit 6, otherwise 100K.
    assert.equal(inventoryFloor('Bergen'), 15000);
    for (const county of ['Mercer', 'Burlington', 'Camden', '']) assert.equal(inventoryFloor(county), 100000, county);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'broker-inventory-'));
    try {
        const write = (name: string, value: unknown) => fs.writeFileSync(path.join(dir, name), JSON.stringify(value));
        const read = () => JSON.parse(fs.readFileSync(path.join(dir, 'broker-inventory.json'), 'utf8'));
        const rows = [row('100'), row('200'), row('300', { spaceavail: '15000' }), row('400', { headline: 'PROPOSED' }),
            row('500', { address: '30 Enterprise Avenue', city: 'Secaucus', county: 'Hudson' }), row('600', { county: 'Camden' }), row('700', { status: 'O' })];
        const requested: string[] = [];
        const load = async (url: string) => {
            if (url.includes('getpropertyT')) return JSON.stringify({ site: rows });
            requested.push(url);
            return page(rows.find(r => url.endsWith('=' + r.id)));
        };
        write('sent-articles.json', { sent: [{ id: 'news', sentAt: '2026-12-17', titleKey: '30 enterprise ave secaucus nj 07094 industrial for lease' }] });
        assert.equal((await refreshBrokerInventory(dir, load, now)).verified, 2);
        assert.deepEqual(read().listings.map((l: BrokerListing) => l.id), ['team-resources-200', 'team-resources-100'],
            'newest first; small, proposed, non-exclusive, south NJ and already-sent buildings are not offered');
        assert.equal(requested.length, 2, 'only viable candidates are fetched');

        // Three separate dates: first seen survives, verification moves, publication is never invented.
        await refreshBrokerInventory(dir, load, now + 86400000);
        assert.equal(read().listings[0].firstSeenAt, new Date(now).toISOString());
        assert.equal(read().listings[0].verifiedAt, new Date(now + 86400000).toISOString());
        const item: any = brokerListingItem(read().listings[0]);
        assert.equal(item.pubDate, '');
        assert.ok(isUndatedInventory(item));
        assert.match(item.description, /Verified available Dec 29, 2026.*original listing date not published/);

        // It satisfies the same gates as any availability, and a down broker ships nothing.
        assert.ok(isTargetRegion(item) && !hasGeographicFailure(item).fails);
        assert.equal(applyAvailabilityFilter([item]).length, 1);
        assert.equal(finalGateBlockReason(item, 'Availabilities', new Set()), null);
        const at = now + 86400000 + 3600000;
        assert.equal(pickBrokerListing(dir, new Set(), [], at)?.id, 'team-resources-200');
        assert.equal(pickBrokerListing(dir, new Set(), [], at + 2 * 86400000), null, 'a verification older than a day is not used');
        await assert.rejects(refreshBrokerInventory(dir, async () => { throw Error('403'); }, now + 2 * 86400000));
        assert.equal(read().listings[0].verifiedAt, new Date(now + 86400000).toISOString(), 'a failed refresh never renews a date');


        // Independent owner source. Structure follows public listing cards and detail fields;
        // use synthetic addresses in tests, and fail closed on changed fields or aggregate units.
        const ownerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owner-inventory-'));
        try {
            const url = 'https://saddlebacknj.com/asset/example-address-fairfield/';
            const card = '<h3><a href="' + url + '">321 Passaic Ave, Fairfield</a></h3><div><p>32,500± Sq. Ft. - Lease</p></div>';
            const badcard = card.replace('32,500± Sq. Ft. - Lease','32,500± Sq. Ft. - Unit A - 12,500 SF - Lease');
            const ownerDetail = '<h1>321 Passaic Ave, Fairfield</h1><p>SPECS: Loading: Tailboard</p>'
                + '<h4>CITY</h4><div><p>Fairfield</p></div><h4>Sq. Ft.</h4><div><p>32,500± sq ft</p></div>'
                + '<h4>Available For</h4><div><p>Lease</p></div><h2>Related</h2>';
            const cards = parseOwnerCards(card);
            assert.equal(cards.length, 1);
            assert.equal(parseOwnerCards(badcard).length, 0);
            assert.equal(parseOwnerCards(card.replace('32,500','15,000')).length, 0);
            assert.equal(parseOwnerCards(card.replace('Fairfield','Newark')).length, 0);
            assert.ok(verifyOwnerDetail(cards[0],ownerDetail));
            for (const changed of [ownerDetail.replace('32,500','35,000'), ownerDetail.replace('>Lease<','>Leased<'),
                ownerDetail.replace('Loading: Tailboard','Zoning: Office'), ownerDetail.replace('321 Passaic','999 Different')]) {
                assert.equal(verifyOwnerDetail(cards[0],changed),false);
            }
            const ownerLoad = async (u: string) => {
                if (u.includes('getpropertyT')) throw Error('primary unavailable');
                if (u === 'https://saddlebacknj.com/available-properties/') return card;
                if (u === url) return ownerDetail;
                throw Error('unexpected request');
            };
            assert.equal((await refreshBrokerInventory(ownerDir, ownerLoad, now)).verified,1);
            const listing = pickBrokerListing(ownerDir,new Set(),[],now);
            assert.ok(listing && isUndatedInventory(listing));
            assert.equal(listing!.source,'Saddleback Real Estate Developers');
            assert.equal(getPublisherName(listing),'Saddleback Real Estate Developers');
            assert.match(listing!.title,/Approx\. 32,500 SF/);
            assert.equal(applyAvailabilityFilter([listing!]).length,1);
            assert.equal(finalGateBlockReason(listing!,'Availabilities',new Set()),null);
            assert.equal(pickBrokerListing(ownerDir,new Set([listing!.id]),[],now),null);
            assert.equal(pickBrokerListing(ownerDir,new Set(),[],now+86400001),null);
        } finally { fs.rmSync(ownerDir,{recursive:true,force:true}); }

        // No repeats: by id, by LoopNet copy of the building, or by another unit in it.
        assert.equal(pickBrokerListing(dir, new Set(['team-resources-200']), [], at)?.id, 'team-resources-100');
        const unitG = { id: 'team-resources-1', address: '95 Example St Unit G', city: 'Saddle Brook' };
        assert.ok(alreadyFeatured(unitG, new Set(), [normalizeTitleKey('95 Example Street Unit H, Saddle Brook, NJ: 71,000 SF industrial space for lease')]));
        assert.ok(!alreadyFeatured(unitG, new Set(), ['195 example st saddle brook nj', '95 example st newark nj']));

        // Tampered rows cannot redirect readers or bypass the floor.
        const good = read().listings[0];
        for (const bad of [{ url: 'https://example.com/' }, { availableSF: 15000 }, { id: 'other-1' }]) {
            write('broker-inventory.json', { listings: [{ ...good, ...bad }] });
            assert.equal(pickBrokerListing(dir, new Set(), [], at), null);
        }
        const html = buildWorkBriefing([], [], [item], [], 'Review');
        assert.ok(html.includes('200 Example Drive, Wood-Ridge, NJ: 49,574 SF industrial space for lease') && html.includes('teamresourcesinc.com&#47;listing.asp?id=200'));

        // Grading: fills its section, adds nothing to freshness, and cannot lift a thin edition.
        const story = (n: number) => ({ id: 's' + n, title: `Example Tenant ${n} leases ${n}20,000 SF warehouse in ${['Edison', 'Newark', 'Linden', 'Carteret', 'Secaucus'][n - 1]}, New Jersey`, description: '' });
        const grade = (stories: number, listing: boolean) => {
            const d = new DiagnosticContext();
            if (stories) d.recordTier('relevant', 'tier3_30d_deep', stories);
            return computeNewsletterScore(d.toJSON(), { relevant: Array.from({ length: stories }, (_, i) => story(i + 1)), transactions: [], people: [],
                availabilities: listing ? [item] : [] } as any, { sigOf: () => [], recentSigs: new Set(), timing: { lateMinutes: 0, manual: false } } as any);
        };
        const [without, withListing] = [grade(4, false), grade(4, true)];
        assert.equal(withListing.breakdown.freshness, without.breakdown.freshness);
        assert.ok(withListing.breakdown.coverage > without.breakdown.coverage);
        assert.ok(withListing.edition!.thin && withListing.score <= 69, 'four stories plus a listing is still thin');
        assert.equal(withListing.edition!.stories, 4);
        assert.ok(!grade(5, true).edition!.thin);
        assert.equal(grade(0, true).breakdown.freshness, 0, 'an inventory-only edition has no freshness');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    console.log('broker-inventory: all checks pass');
}
main().catch(error => { console.error(error); process.exitCode = 1; });

