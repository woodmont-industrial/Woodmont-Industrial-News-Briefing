import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { applyTransactionFilter, applyAvailabilityFilter, applyStrictFilter,
    isRoutableRegionalDeal, mapFeedItemsToArticles, normalizeTitleKey, dcVerdictOf, finalGateBlockReason } from './newsletter-filters.js';
import { dealEventFromTitleKey, dealEventsSameDeal } from '../shared/url-utils.js';
import { RELEVANT_KEYWORDS } from '../shared/region-data.js';
import { generateJSONFeed } from '../build/feed-generators.js';
import type { NormalizedItem } from '../types/index.js';

const item = (id: string, title: string, extra = {}): NormalizedItem => ({
    id, title, description: title, category: 'transactions',
    link: `https://news.google.com/synthetic-${id}`, source: 'Example Publication',
    pubDate: '2026-10-29T10:00:00Z', _woodmontApprove: true, ...extra,
} as NormalizedItem);
const listing = (id: string, extra = {}) => item(id,
    '42 Example Rd, Port Reading, NJ — 90,956 SF Warehouse / Office for Lease - LoopNet', extra);
const artifacts = [
    item('index', 'Orlando Industrial Real Estate - Orlando Commercial Listings & Brokers - LoopNet'),
    item('directory', 'Doral, FL Commercial Real Estate for Lease and Sale - PropertyShark'),
    item('stocks', 'Example Pharma stock: US distribution hub expands supply chain', { category: 'relevant' }),
    item('opposition', 'Pennsylvania residents win fight against data center planned on 37 acres', { category: 'relevant' }),
];

for (const extra of [{}, { description: 'A former owner sold a different warehouse last year.' }]) {
    const a = listing('listing', extra);
    assert.equal(mapFeedItemsToArticles([a])[0].category, 'availabilities');
    assert.equal(applyTransactionFilter([a]).length, 0, 'a headline offer is never a completed deal');
    assert.equal(applyAvailabilityFilter([a]).length, 1, 'a specific 90K listing remains eligible');
    assert.equal(isRoutableRegionalDeal(a), false, 'a rejected listing cannot escape into Relevant');
}
for (const title of [
    'Example Buyer acquires a 120,000 SF warehouse in Edison NJ; other space is for lease',
    'Example Tenant leased a 120,000 SF warehouse in Edison NJ',
    'Example Owner sells a warehouse in Edison NJ for $30M',
]) {
    const a = item('completed', title);
    assert.equal(mapFeedItemsToArticles([a])[0].category, 'transactions');
    assert.equal(applyTransactionFilter([a]).length, 1);
}
assert.equal(applyTransactionFilter([item('financing-control', 'Example Owner secures $30M financing for an Edison NJ warehouse', {
    description: 'Another industrial building in the park is for lease.',
})]).length, 1, 'a body-only availability mention must not relocate a financing story');
for (const original of artifacts) for (const verdict of [true, false, null]) {
    const a = { ...original, _woodmontApprove: verdict };
    assert.equal(applyStrictFilter([{ ...a, category: 'relevant' }], RELEVANT_KEYWORDS, 'Relevant').length, 0,
        `${a.id}: an affirmative or missing AI verdict cannot admit this artifact`);
    assert.equal(isRoutableRegionalDeal(a), false);
    if (['index', 'directory'].includes(a.id)) {
        assert.equal(applyAvailabilityFilter([a]).length, 0);
        assert.equal(applyTransactionFilter([a]).length, 0);
    }
}
for (const title of [
    'Industrial Boomtowns: warehouse demand accelerates nationwide - CommercialSearch',
    'Which trade disruptions are reshaping industrial demand? - CommercialSearch',
    'Orlando industrial real estate outlook: warehouse vacancy eases - CommercialSearch',
    'Example REIT stock: company buys a 120,000 SF warehouse in Edison NJ for $30M',
    'County data center ban overturned as construction begins in Pennsylvania',
]) {
    const a = item('editorial', title, { category: 'relevant' });
    assert.equal(applyStrictFilter([a], RELEVANT_KEYWORDS, 'Relevant').length, 1, title);
}

const smallSale = item('small-sale', 'Example Buyer buys 39,000 SF Mahwah, NJ industrial building for $7 million', {
    _woodmontApprove: false, _woodmontReason: 'Transaction below thresholds: 39,000 SF and $7M, fails Rule 1 transaction size requirement',
});
const twoLeases = item('two-leases', 'Example Owner inks two leases in Jupiter, Florida industrial park', {
    _woodmontApprove: false, _woodmontReason: 'Transaction size not disclosed; cannot confirm ≥$10M or ≥50K SF threshold',
});
const delivery = item('delivery', 'Example Builder completes $51.3 million industrial development in Hialeah, Florida');
for (const a of [smallSale, twoLeases]) {
    assert.ok(isRoutableRegionalDeal(a), 'a confirmed local deal survives a size-only editorial verdict');
    assert.equal(applyTransactionFilter([a]).length, 0, 'the Transactions floor still applies');
}
assert.equal(isRoutableRegionalDeal({ ...smallSale, _woodmontReason: 'Wrong asset class and below transaction threshold' } as NormalizedItem), false);
assert.equal(isRoutableRegionalDeal(item('pending', 'Example Buyer to acquire an industrial warehouse in Edison, New Jersey')), false);
assert.equal(isRoutableRegionalDeal(item('estimate', 'A $7 million warehouse is under review in Edison, New Jersey')), false);
assert.equal(isRoutableRegionalDeal(item('foreign', 'Example Buyer buys 39,000 SF California warehouse after selling a facility in New Jersey')), false);
assert.equal(finalGateBlockReason(item('trusted-away', 'Example Buyer buys warehouse in San Jose, California', {
    link: 'https://www.globest.com/example',
}), 'Relevant', new Set(['globest.com'])), 'non-target US region, no NJ/PA/FL');
assert.equal(mapFeedItemsToArticles([delivery])[0].category, 'relevant');
assert.equal(applyTransactionFilter([delivery]).length, 0, 'the construction budget is not a sale price');
const fleetDeal = (title: string) => dealEventFromTitleKey(normalizeTitleKey(title))!;
const fleetWarehouse = fleetDeal('Example Buyer Acquires Pennsylvania Warehouse, IOS Fleet Maintenance Facility');
assert.ok(dealEventsSameDeal(fleetWarehouse, fleetDeal('Example Buyer acquires final mile warehouse and fleet maintenance facility in Middletown, Pennsylvania')));
assert.ok(!dealEventsSameDeal(fleetWarehouse, fleetDeal('Other Buyer Acquires Pennsylvania Warehouse, IOS Fleet Maintenance Facility')));
assert.ok(!dealEventsSameDeal(fleetWarehouse, fleetDeal('Example Buyer Acquires Florida Warehouse, IOS Fleet Maintenance Facility')));

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'newsletter-content-'));
assert.equal(dcVerdictOf(item('national-dc', 'Example REIT and Example Cloud form $5B data center joint venture')), 'reject-oor');
assert.equal(dcVerdictOf(item('regional-dc', 'Example REIT buys $5B data center portfolio in Pennsylvania')), 'allow-macro');
assert.equal(dcVerdictOf(item('macro-dc', 'Data center acquisition trends lift national industrial demand')), 'allow-macro');
try {
    fs.mkdirSync(path.join(scratch, 'preferences'));
    const replay = (feed: NormalizedItem[], manual: NormalizedItem[] = [], reserve: NormalizedItem[] = []) => {
        fs.writeFileSync(path.join(scratch, 'feed.json'), JSON.stringify(generateJSONFeed(feed)));
        fs.writeFileSync(path.join(scratch, 'included-articles.json'), JSON.stringify({ articles: manual.map(a =>
            ({ ...a, url: a.link, date_published: a.pubDate })) }));
        const sections: Record<string, unknown[]> = {};
        for (const a of reserve) (sections[a.category || 'relevant'] ||= []).push({ ...a, url: a.link, date_published: a.pubDate });
        fs.writeFileSync(path.join(scratch, 'preferences/reserve-pool.json'), JSON.stringify({ sections }));
        fs.writeFileSync(path.join(scratch, 'weekly-top-articles.json'), JSON.stringify({ week: { '2026-10-29':
            [...artifacts, nationalDc].map(a => ({ ...a, category: a.id === 'index' ? 'availabilities' : 'relevant' })) } }));
        const output = path.join(scratch, 'result.json');
        execFileSync(process.execPath, ['--import', 'tsx', 'scripts/replay-editorial-email.ts', scratch, output, '2026-10-30T12:00:20Z'],
            { cwd: process.cwd(), env: { PATH: process.env.PATH, TZ: 'America/New_York' }, stdio: 'pipe' });
        return JSON.parse(fs.readFileSync(output, 'utf8'));
    };
    const control = item('good-market', 'Industrial warehouse demand strengthens in New Jersey', { category: 'relevant' });
    const nationalDc = item('national-dc', 'Example REIT and Example Cloud form $5B data center joint venture', { category: 'relevant' });
    const completion = item('near-completion', 'Example Builder nears completion of 216,000 SF cold storage project in Bethlehem, Pennsylvania');
    const smallDealReplay = replay([smallSale, twoLeases, delivery]);
    assert.deepEqual(smallDealReplay.sections.relevant, [delivery.id, smallSale.id, twoLeases.id].sort());
    assert.deepEqual(smallDealReplay.sections.transactions, []);
    for (const route of ['feed', 'manual', 'reserve']) {
        const result = route === 'feed' ? replay([control, nationalDc, completion])
            : route === 'manual' ? replay([control], [nationalDc, completion]) : replay([control], [], [nationalDc, completion]);
        assert.ok(!result.renderedIds.includes(nationalDc.id), `${route}: an unlocated data-center JV cannot bypass the regional deal requirement`);
        assert.ok(!result.weekInReviewIds.includes(nationalDc.id), `${route}: an earlier bad pick cannot reappear in the weekly recap`);
        assert.ok(!result.sections.transactions.includes(completion.id), `${route}: near completion is construction, not a completed deal`);
        assert.ok(result.sections.relevant.includes(completion.id), `${route}: the construction update reaches Relevant HTML`);
    }
    for (const route of ['feed', 'reserve', 'manual']) {
        const a = listing(route + '-listing');
        const bad = artifacts.map(x => ({ ...x, id: `${route}-${x.id}` }));
        const result = route === 'feed' ? replay([control, a, ...bad])
            : route === 'manual' ? replay([control], [a, ...bad]) : replay([control], [], [a, ...bad]);
        assert.ok(result.sections.availabilities.includes(a.id), `${route}: listing reaches final Availability HTML`);
        assert.ok(!result.sections.transactions.includes(a.id));
        const selected = [...Object.values(result.sections).flat(), ...result.weekInReviewIds];
        for (const b of [...bad, ...artifacts]) assert.ok(!selected.includes(b.id), `${route}: ${b.id} cannot re-enter`);
        assert.ok(result.sections.relevant.includes(control.id));
        assert.equal(result.networkRequests, 0);
    }
    const reserveDeals = [
        item('reserve-no-region', 'Example Investors form $200M joint venture for last-mile logistics assets', {
            link: 'https://www.globest.com/synthetic-national-venture', source: 'globest.com',
            description: 'Both firms bring years of experience in industrial real estate.',
        }),
        item('reserve-below-floor', 'Example Buyer buys an Edison NJ warehouse for $4M'),
        item('reserve-ai-rejected', 'Example Buyer buys an Edison NJ warehouse for $30M', { _woodmontApprove: false }),
        item('reserve-regional-control', 'Example Buyer buys a Carteret NJ warehouse for $31M', {
            pubDate: '2026-10-20T10:00:00Z',
        }),
        // 2026-12-03: backfill is limited to 14 days by publisher date.
        item('reserve-regional-stale', 'Example Owner buys a Linden NJ warehouse for $32M', {
            pubDate: '2026-10-04T10:00:00Z',
        }),
    ];
    const reserveResult = replay([control], [], reserveDeals);
    for (const id of ['reserve-no-region', 'reserve-below-floor', 'reserve-ai-rejected']) {
        assert.ok(!reserveResult.sections.transactions.includes(id), `${id}: reserves cannot bypass Transaction gates`);
    }
    assert.ok(reserveResult.sections.transactions.includes('reserve-regional-control'),
        'a qualifying 10-day-old regional deal still renders from reserves');
    assert.ok(!Object.values(reserveResult.sections).flat().includes('reserve-regional-stale'),
        'a 26-day-old reserve deal is past the 14-day backfill limit');
    assert.equal(reserveResult.networkRequests, 0);
    // A reserve deal that already went out is not sent again, by id or by headline
    // (the same refinancing shipped on consecutive days, 2026-11-10/11)
    const sentDeal = reserveDeals[3];
    const twin = item('reserve-sent-twin', sentDeal.title, { link: 'https://news.google.com/synthetic-twin', pubDate: '2026-10-04T10:00:00Z' });
    fs.writeFileSync(path.join(scratch, 'sent-articles.json'), JSON.stringify({ sent: [
        { id: sentDeal.id, sentAt: '2026-10-29T13:00:00Z', titleKey: normalizeTitleKey(sentDeal.title || '') }] }));
    const repeatResult = replay([control], [], [sentDeal, twin]);
    fs.rmSync(path.join(scratch, 'sent-articles.json'));
    for (const id of [sentDeal.id, twin.id]) {
        assert.ok(!Object.values(repeatResult.sections).flat().includes(id), `${id}: a sent deal cannot return through reserves`);
    }
    console.log('PASS: listing/content contracts, reserve Transaction gates, reserve repeats and offline rendered paths');
} finally {
    fs.rmSync(scratch, { recursive: true, force: true });
}

import { statedDealFloor } from '../shared/transaction-floor.js';
for (const [headline, clears] of [
    ['Tenant pays $5M for an 80,000 SF warehouse lease in Edison, NJ', true],
    ['Tenant leases 80,000 SF warehouse for $5M in Edison, NJ', true],
    ['Tenant pays $14M for a 10,000 SF warehouse lease in Edison, NJ', false],
    ['Buyer acquires 12,000 SF industrial building in Edison, NJ for $14M', true],
    ['Buyer buys fully leased 80,000 SF warehouse in Edison, NJ for $10M', false],
    ['Tenant inks 15,000 sq. ft. industrial lease in Edison, NJ', false],
    ['Tenant inks 15,001 sq. ft. industrial lease in Edison, NJ', true],
] as const) {
    const a = item('deal', headline);
    assert.equal(statedDealFloor(headline), clears ? 'above' : 'below', headline);
    assert.equal(applyTransactionFilter([a]).length, Number(clears), headline);
    assert.equal(isRoutableRegionalDeal(a), true, headline);
    assert.equal(finalGateBlockReason(a,'Transactions',new Set()) === null, clears, headline);
    assert.equal(finalGateBlockReason(a,'Relevant',new Set()), null, headline);
}
for (const t of ['Buyer buys 9,000 SF warehouse', 'Investor sells warehouse at $175 per SF',
    'Investor secures $5M loan on fully leased warehouse','Tenant signs two leases totaling 65,000 SF',
    'Owner leases 8,000 SF and 25,000 SF warehouses']) assert.equal(statedDealFloor(t),'unknown',t);
const missing = 'Insufficient transaction size/dollar info to meet threshold (Rule 5)';
const acquisition = 'Local investor acquires industrial buildings in Lakeland, Florida';
const routed = (title: string, reason = missing) => isRoutableRegionalDeal(item('local',title,
    { _woodmontApprove:false, _woodmontReason:reason }));
assert.ok(routed(acquisition));
assert.ok(!routed(acquisition,missing + ' and wrong asset class'));
assert.ok(!routed('Local investor acquires industrial buildings in Denver, Colorado'));
assert.ok(!routed('Local investor may acquire industrial buildings in Lakeland, Florida'));
assert.ok(!routed('Local investor acquires office buildings in Lakeland, Florida'));
assert.equal(mapFeedItemsToArticles([item('market','New Jersey becomes an industrial landlord’s market')])[0].category,'relevant');
assert.equal(mapFeedItemsToArticles([item('sale','Florida warehouse sells for $22M as industrial rents rise')])[0].category,'transactions');
