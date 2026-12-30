/**
 * Regression tests for the 2026-12-03 coverage review. Includes public personnel headlines.
 *  - Company news: the company's own hires and deals reach the newsletter.
 *  - People: regional CRE career moves pass; unnamed, non-CRE and out-of-region moves do not.
 *  - "Distribution" in a company name is not an industrial property.
 *  - Sent memory: 60 days, with the archived editions as a fallback record.
 *  - Backfill: no automatic story older than 14 days.
 */
import { brokerSaleKey } from '../shared/edition-evidence.js';
import { applyTransactionFilter, mapFeedItemsToArticles } from './newsletter-filters.js';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import type { NormalizedItem } from '../types/index.js';
import { buildIndustrialDrop } from '../build/industrial-gate.js';
import { generateJSONFeed } from '../build/feed-generators.js';
import { isWoodmontSubject, isStrictlyIndustrial } from '../shared/region-data.js';
import {
    applyPeopleFilter, isRegionalCrePersonnelMove, isRoutableRegionalDeal, isTargetRegion,
    finalGateBlockReason, loadArchivedSends, saveSentArticles, loadSentArticles,
    withinBackfillAge, normalizeTitleKey, SENT_MEMORY_DAYS, BACKFILL_MAX_AGE_DAYS, PEOPLE_BACKFILL_MAX_AGE_DAYS,
} from './newsletter-filters.js';

const quiet = console.log;
console.log = () => {};
const item = (title: string, extra: Partial<NormalizedItem> & Record<string, unknown> = {}): NormalizedItem =>
    ({ id: title, title, link: 'https://news.google.com/rss/articles/example', source: 'Google News', category: 'people', ...extra }) as NormalizedItem;
const daysAgo = (n: number) => new Date(Date.now() - n * 24 * 60 * 60 * 1000);

try {
    for (const title of [
        'Top Chicago industrial leases of 2026 - New Jersey Journal',
        'Top South Florida retail leases of 2026',
        'Investor buys SoFla industrial property for $31M',
        'Company signs industrial leases in 2026 in Pennsylvania',
    ]) {
        assert.equal(mapFeedItemsToArticles([item(title, { category: 'transactions' })])[0].category, 'transactions', title);
    }
    const roundup = {
        id: 'roundup', category: 'transactions', title: 'Office tenant leases 300K SF: The Philadelphia Deal Sheet',
        url: 'https://www.bisnow.com/news/philadelphia/deal-sheet/example',
        content_text: 'Office tenant leases 300K SF. Also in the Deal Sheet, a food importer signs a 200K SF industrial lease.',
    };
    const [lease] = mapFeedItemsToArticles([roundup]);
    assert.equal(lease.id, roundup.id);
    assert.match(lease.title, /200K SF industrial lease/);
    assert.doesNotMatch(JSON.stringify(lease), /300K/);
    assert.equal(applyTransactionFilter([lease]).length, 1);
    for (const change of [{url: 'https://example.org/'},
        {content_text: roundup.content_text.replace('signs', 'may sign')},
        {content_text: roundup.content_text.replace('industrial', 'retail')}]) {
        assert.equal(mapFeedItemsToArticles([{...roundup, ...change}])[0].title, roundup.title);
    }
    const costar = {
        title: 'News | E-commerce fulfillment provider takes full-building lease at New Jersey industrial park - CoStar',
        url: 'https://news.google.com/rss/articles/test', category: 'transactions', date_published: '2026-12-16T22:27:44Z',
    };
    assert.match(mapFeedItemsToArticles([costar])[0].description, /737,620 SF/);
    for (const change of [{date_published:'2026-12-15'}, {title: costar.title.replace('CoStar', 'Other')},
        {content_text: 'The tenant leases 7,000 SF.'}]) {
        assert.doesNotMatch(mapFeedItemsToArticles([{...costar, ...change}])[0].description, /737,620/);
    }
    const sold = brokerSaleKey('Investor buys South Florida warehouse for $74M', '249,700 SF at 123 Example Street');
    const broker = 'Broker arranges sale of 249,700-square-foot industrial facility in South Florida';
    assert.ok(sold);
    assert.equal(brokerSaleKey(broker, '123 Example St.'), sold);
    for (const evidence of ['', '124 Example St.', '123 Example St. and 124 Example St.', '123 Example St. with 200,100 SF']) {
        assert.notEqual(brokerSaleKey(broker, evidence), sold);
    }
    assert.notEqual(brokerSaleKey(broker.replace('sale', 'lease'), '123 Example St'), sold);

    // ---- Company news ----
    const hire = 'Alvarez joins Woodmont Industrial Partners as vice president of acquisitions - Real Estate NJ';
    const leases = 'Woodmont inks two leases to grow tenant roster at Example industrial park - Real Estate NJ';
    for (const t of [hire, leases, 'News | Woodmont adds two tenants at South Florida industrial property - CoStar'])
        assert.ok(isWoodmontSubject(t), `company headline: ${t}`);
    for (const t of [
        'Example Person joins Example Woodmont Hospital as COO',
        'Developer, Woodmont eye new housing choices with major project',
        'Woodmont breaks ground on 370 homes',
        'Example Woodmont High School volleyball player named player of the year',
    ]) assert.ok(!isWoodmontSubject(t), `not company news: ${t}`);

    const hireItem = item(hire);
    assert.ok(isTargetRegion(hireItem), 'company news is in-market');
    assert.equal(applyPeopleFilter([hireItem]).length, 1, 'the company hire passes People');
    assert.equal(finalGateBlockReason(hireItem, 'People', new Set()), null, 'the final gate keeps the company hire');
    assert.ok(isRoutableRegionalDeal(item(leases, {
        category: 'transactions', link: 'https://re-nj.com/example',
        description: 'Woodmont Industrial Partners signed two leases at its Jupiter, Florida industrial park.',
    })), 'the company two-lease story routes to Relevant despite the size floor');
    // The AI reviewer cannot veto company news.
    assert.equal(applyPeopleFilter([item(hire, { _woodmontApprove: false, _woodmontReason: 'not industrial' })]).length, 1);

    // ---- Regional CRE people ----
    for (const t of [
        'Example joins NAI Example as vice president - ROI-NJ',
        "NAI Example's Jordan Example elevated to managing director - Real Estate NJ",
        'CBRE’s Example promoted to vice chairman - Real Estate NJ',
        'Casey Example joins Cushman & Wakefield as brokerage director in Tampa',
    ]) assert.ok(isRegionalCrePersonnelMove(item(t)), `regional CRE move: ${t}`);
    for (const [t, why] of [
        ['Example Brokerage broker promoted to senior associate - Real Estate NJ', 'no named person'],
        ['Example joins accounting firm Example Partners as managing director - ROI-NJ', 'not a CRE firm or role'],
        ['Colliers taps veteran Example to lead Atlanta brokerage', 'no NJ/PA/FL tie'],
        ['Example joins JLL as senior managing director in Dallas', 'no NJ/PA/FL tie'],
    ]) assert.ok(!isRegionalCrePersonnelMove(item(t)), `${why}: ${t}`);

    // ---- Distribution as a company name ----
    assert.ok(!isStrictlyIndustrial("twenty years after its founding, tampa's harmonic distribution is leading its own global movement"),
        'a distributor company profile is not industrial news');
    assert.ok(isStrictlyIndustrial('example opens 1 million sq ft distribution center in the lehigh valley'));
    assert.ok(isStrictlyIndustrial('example distribution leases 120,000 square feet warehouse in edison'));

    // ---- Sent memory and the archive record ----
    assert.equal(SENT_MEMORY_DAYS, 60);
    const docs = fs.mkdtempSync(path.join(os.tmpdir(), 'coverage-v2-'));
    try {
        const archive = path.join(docs, 'newsletter-archive');
        fs.mkdirSync(archive);
        const li = (title: string, href: string) => `<li style="margin-bottom: 14px;">
            ${title.replace(/&/g, '&amp;').replace(/'/g, '&#39;')} — <span style="color: #555;">Example description.</span> <span style="color: #777;">(Example)</span> <a href="${href.replace(/\//g, '&#47;')}" style="color: #2563eb;">Source</a>
        </li>`;
        const day = (n: number) => daysAgo(n).toISOString().slice(0, 10);
        const edition = (n: number, title: string, href: string, meta: object | null) => {
            fs.writeFileSync(path.join(archive, `${day(n)}.html`), `<ul>${li(title, href)}</ul>`);
            if (meta) fs.writeFileSync(path.join(archive, `${day(n)}.json`), JSON.stringify(meta));
        };
        edition(31, 'Example Capital buys 3rd Broward warehouse this year for $33M - Example Journal', 'https://publisher.example/deal', { sentToRelay: true });
        edition(75, 'Very old example industrial story beyond the memory window', 'https://publisher.example/old', { sentToRelay: true });
        edition(20, 'Example failed-send warehouse story readers never received', 'https://publisher.example/failed', { sentToRelay: false });
        edition(19, 'Example edition with no delivery record at all', 'https://publisher.example/no-meta', null);
        const sends = loadArchivedSends(docs);
        assert.equal(sends.length, 1, 'only relay-accepted editions inside the memory window are read');
        assert.equal(sends[0].titleKey, normalizeTitleKey('Example Capital buys 3rd Broward warehouse this year for $33M - Another Publisher'),
            'a later copy under another publisher suffix has the same key');
        assert.equal(sends[0].url, 'https://publisher.example/deal');

        fs.writeFileSync(path.join(docs, 'sent-articles.json'), JSON.stringify({ sent: [
            { id: 'kept-45', sentAt: day(45) }, { id: 'pruned-61', sentAt: day(61) },
        ] }));
        saveSentArticles(docs, [{ id: 'new-today' }]);
        const ids = loadSentArticles(docs);
        assert.ok(ids.has('kept-45') && ids.has('new-today') && !ids.has('pruned-61'), 'entries are kept for 60 days');
    } finally {
        fs.rmSync(docs, { recursive: true, force: true });
    }

    // ---- Build to email, offline: People and delivery-checked memory ----
    {
        const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'coverage-v2-replay-'));
        try {
            const now = '2026-12-03T13:00:20Z';
            const fresh = '2026-12-02T15:00:00Z';
            const story = (id: string, title: string, category: string, description: string, link: string) =>
                ({ id, title, category, description, link, source: 'Example Publication', pubDate: fresh, _woodmontApprove: true }) as unknown as NormalizedItem;
            // A regional hire with no "industrial" keyword anywhere.
            const hire = story('regional-hire', 'Taylor Example joins NAI Example as senior vice president - Real Estate NJ', 'people',
                'Taylor Example will lead leasing and sales assignments across northern New Jersey.', 'https://re-nj.com/example-hire');
            // Simulate headline-only syndication. The last scrub used to reject both after selection.
            const promotion = story('promotion', 'Example named chief operating officer of NAI Hanson - Real Estate NJ',
                'people', '', 'https://news.google.com/rss/articles/promotion');
            promotion.pubDate = '2026-11-27T13:01:00Z';
            const directors = story('directors', 'Petrucci taps Elekes as director of strategic partnerships, Deibert as director of property management - Real Estate NJ',
                'people', '', 'https://news.google.com/rss/articles/directors');
            const tooOld = story('too-old', 'Meyer joins Newmark Associates as vice president - Real Estate NJ',
                'people', '', 'https://news.google.com/rss/articles/older');
            tooOld.pubDate = '2026-11-25T13:01:00Z';
            const delivered = story('delivered', 'Example Logistics leases 150,000 SF warehouse in Carteret, New Jersey', 'relevant',
                'Example Logistics signed a lease for a 150,000 SF warehouse in Carteret, New Jersey.', 'https://re-nj.com/example-delivered');
            const undelivered = story('undelivered', 'Example Developer completes 200,000 SF warehouse in Bethlehem, Pennsylvania', 'relevant',
                'Example Developer completed a 200,000 SF warehouse in Bethlehem, Pennsylvania.', 'https://re-nj.com/example-undelivered');
            const control = story('control', 'Example Owner buys 120,000 SF Edison, New Jersey warehouse for $31M', 'transactions',
                'Example Owner bought a 120,000 SF warehouse in Edison, New Jersey for $31 million.', 'https://re-nj.com/example-control');

            // The build stage keeps the regional hire, and still drops a non-CRE hire.
            const upper = (a: NormalizedItem) => `${a.title} ${a.description}`.toUpperCase();
            assert.equal(buildIndustrialDrop(hire, upper(hire)), null, 'the build keeps a regional CRE hire with no industrial keyword');
            const accountant = story('accountant', 'Example Person joins accounting firm Example Partners as managing director - ROI-NJ', 'people', '', 'https://roi-nj.com/x');
            assert.notEqual(buildIndustrialDrop(accountant, upper(accountant)), null, 'the build still drops a non-CRE hire');

            fs.mkdirSync(path.join(scratch, 'preferences'));
            fs.mkdirSync(path.join(scratch, 'newsletter-archive'));
            fs.writeFileSync(path.join(scratch, 'feed.json'), JSON.stringify(generateJSONFeed([hire, delivered, undelivered, control, promotion, directors, tooOld])));
            fs.writeFileSync(path.join(scratch, 'included-articles.json'), JSON.stringify({ articles: [] }));
            fs.writeFileSync(path.join(scratch, 'preferences/reserve-pool.json'), JSON.stringify({ sections: {} }));
            fs.writeFileSync(path.join(scratch, 'weekly-top-articles.json'), JSON.stringify({ week: {} }));
            const archived = (date: string, a: NormalizedItem, sentToRelay: boolean) => {
                fs.writeFileSync(path.join(scratch, 'newsletter-archive', `${date}.html`),
                    `<ul><li style="x">${a.title} — <span>Example.</span> <a href="${a.link}" style="x">Source</a></li></ul>`);
                fs.writeFileSync(path.join(scratch, 'newsletter-archive', `${date}.json`), JSON.stringify({ sentToRelay }));
            };
            // Same headlines under new ids: only the archive can recognize them.
            archived('2026-11-20', { ...delivered, link: 'https://publisher.example/a' } as NormalizedItem, true);
            archived('2026-11-21', { ...undelivered, link: 'https://publisher.example/b' } as NormalizedItem, false);

            const output = path.join(scratch, 'result.json');
            execFileSync(process.execPath, ['--import', 'tsx', 'scripts/replay-editorial-email.ts', scratch, output, now],
                { cwd: process.cwd(), env: { PATH: process.env.PATH, TZ: 'America/New_York' }, stdio: 'pipe' });
            const result = JSON.parse(fs.readFileSync(output, 'utf8'));
            assert.equal(result.networkRequests, 0);
            for (const id of ['promotion', 'directors']) {
                assert.ok(result.sections.people.includes(id) && result.renderedIds.includes(id), id + ' renders');
            }
            assert.ok(!result.renderedIds.includes('too-old'));
            assert.ok(result.sections.people.includes('regional-hire'), 'the regional hire is selected for People News');
            assert.ok(result.renderedIds.includes('regional-hire'), 'the regional hire renders in the People News section of the email');
            assert.ok(!result.renderedIds.includes('delivered'), 'a story readers received stays suppressed');
            assert.ok(result.renderedIds.includes('undelivered'), 'a story from a failed send is still eligible');

            // Relevant is filled before smaller deals are routed. A late fresh deal
            // displaces an old extra only if at least six stories will still render.
            const extra = (id:string, title:string, category='relevant') =>
                story(id,title,category,title,'https://news.google.com/rss/articles/'+id);
            // Preserve the live sale while routing the regional reports to Relevant.
            const reports = [
                extra('annual','Owner leads SoFla industrial sales of 2026 with $310M acquisition','transactions'),
                extra('leases','The biggest South Florida industrial leases of 2026','transactions'),
                extra('aggregate','$4B in manufacturing commitments secured across Greater Philadelphia','transactions'),
                extra('copy','The biggest South Florida industrial leases of 2026 - Yahoo Finance','transactions'),
                control,
            ];
            fs.writeFileSync(path.join(scratch,'feed.json'), JSON.stringify(generateJSONFeed(reports)));
            execFileSync(process.execPath,['--import','tsx','scripts/replay-editorial-email.ts',scratch,output,now],{stdio:'pipe'});
            const marketRun = JSON.parse(fs.readFileSync(output,'utf8'));
            assert.deepEqual(marketRun.sections.transactions, ['control']);
            assert.ok(marketRun.sections.relevant.includes('annual'));
            assert.ok(marketRun.sections.relevant.includes('aggregate'));
            assert.equal(marketRun.sections.relevant.filter((id:string) => ['leases','copy'].includes(id)).length, 1);
            assert.equal(marketRun.networkRequests, 0);
            const older = extra('older','Warehouse developers consider new zoning rules in Harrisburg, Pennsylvania');
            older.pubDate = '2026-11-27T11:00:00Z';
            const mix = [
                extra('market','Industrial vacancy rates fall in Central New Jersey'),
                extra('port','Florida warehouse demand grows near Port Miami'),
                extra('hearing','Lehigh Valley industrial park gets zoning approval in Pennsylvania'),
                extra('routed','Example signs new lease, renewal to fill 105,000 sq. ft. at Pennsauken Logistics Center - Real Estate NJ','transactions'),
                extra('sale','Example buys Edison, New Jersey industrial warehouse for $25 million','transactions'),
                older,
            ];
            for (const keepOlder of [true,false]) {
                fs.writeFileSync(path.join(scratch,'feed.json'),JSON.stringify(generateJSONFeed(keepOlder ? mix : [...mix,hire])));
                execFileSync(process.execPath,['--import','tsx','scripts/replay-editorial-email.ts',scratch,output,now],{stdio:'pipe'});
                const rerun = JSON.parse(fs.readFileSync(output,'utf8'));
                assert.equal(rerun.networkRequests,0);
                assert.ok(rerun.sections.relevant.includes('routed'),JSON.stringify(rerun.sections));
                assert.equal(rerun.renderedIds.includes('older'),keepOlder,JSON.stringify(rerun.sections));
                assert.equal(rerun.articleCount,6);
                for (const [key, ids] of Object.entries(rerun.sections))
                    assert.equal(rerun.selectionAudit.sections[key].rendered, (ids as string[]).length);
            }
            // A prior archive in scratch must never masquerade as today's empty send.
            fs.writeFileSync(path.join(scratch,'feed.json'),JSON.stringify(generateJSONFeed([])));
            const sent = path.join(scratch,'sent-articles.json');
            fs.writeFileSync(sent, JSON.stringify({sent:[]}));
            const next = path.join(scratch,'next.json');
            execFileSync(process.execPath,['--import','tsx','scripts/replay-editorial-email.ts',scratch,output,now,'-',next],{stdio:'pipe'});
            const empty = JSON.parse(fs.readFileSync(output,'utf8'));
            assert.equal(empty.status,'SKIPPED_NO_ELIGIBLE_CONTENT');
            assert.equal(empty.articleCount,0);
            assert.equal(empty.score,null);
            assert.equal(empty.networkRequests,0);
            assert.deepEqual(fs.readFileSync(next),fs.readFileSync(sent));
        } finally {
            fs.rmSync(scratch, { recursive: true, force: true });
        }
    }

    // ---- Backfill age ----
    assert.equal(BACKFILL_MAX_AGE_DAYS, 14);
    assert.ok(withinBackfillAge(item('fresh', { category: 'transactions', pubDate: daysAgo(13).toISOString() })));
    assert.ok(!withinBackfillAge(item('stale', { category: 'transactions', pubDate: daysAgo(15).toISOString() })));
    // People backfill reaches 30 days; deals stay at 14 (2026-12-16).
    assert.equal(PEOPLE_BACKFILL_MAX_AGE_DAYS, 30);
    assert.ok(withinBackfillAge(item('hire', { pubDate: daysAgo(29).toISOString() })));
    assert.ok(!withinBackfillAge(item('old hire', { pubDate: daysAgo(31).toISOString() })));
    assert.ok(!withinBackfillAge(item('undated')), 'an undated story cannot prove it is fresh');
} finally {
    console.log = quiet;
}
console.log('PASS: company news, regional CRE people, distributor names, 60-day sent memory, 14-day backfill');

// December 14: repeat confirmation, company moves and independently reviewed space.
import '../build/industrial-gate.test.js';
import { DealIndex, rewordedReport } from '../shared/edition-evidence.js';
import { withListingEvidence } from '../shared/listing-evidence.js';
import { applyAvailabilityFilter, passesRelevantEditorialVerdict } from './newsletter-filters.js';
import { buildWorkBriefing } from './newsletter-work.js';
{
    const make = (title: string) => ({ title, id: 'test', category: 'people', description: '',
        link: 'https://news.google.com/articles/x', pubDate: '2026-12-11' } as NormalizedItem);
    for (const title of [
        'Example named chief operating officer of NAI Hanson - Real Estate NJ',
        'Example Brokerage taps Elekes as director of strategic partnerships, Deibert as director of property management - Real Estate NJ',
    ]) {
        const a = make(title);
        assert.ok(isRegionalCrePersonnelMove(a));
        assert.equal(buildIndustrialDrop(a, title.toUpperCase()), null);
        assert.equal(applyPeopleFilter([a]).length, 1);
        assert.equal(finalGateBlockReason(a, 'People', new Set()), null);
    }
    for (const title of ['Hospital taps Smith to lead acquisitions in New Jersey', 'Bank names Smith head of capital markets in Florida']) {
        assert.equal(isRegionalCrePersonnelMove(make(title)), false);
    }
    const deals = new DealIndex();
    deals.add('band', 'Alpha leases 93,000 SF warehouse in Edison');
    assert.ok(!deals.matches('band', 'Beta leases 93,000 SF warehouse in Carteret'));
    assert.ok(deals.matches('band', 'Alpha leases 93,000 SF warehouse in Edison'));
    const prior = 'seller sells pembroke pines warehouse for 74m';
    assert.ok(rewordedReport('Buyer buys South Florida distribution center for $74M', 'In Pembroke Pines', prior));
    assert.ok(!rewordedReport('Buyer buys South Florida warehouse for $74M', 'In Doral', prior));
    const project = 'example joins 193 mw florida data center project';
    assert.ok(rewordedReport('Example proposes a 192.5 MW Florida data center', '', project));
    assert.ok(!rewordedReport('Another proposes a 192.5 MW Florida data center', '', project));
    assert.ok(!passesRelevantEditorialVerdict(make('Data center firm nears $2B valuation in capital raise')));
    const listing = make('10 Example St, Edison, NJ - Industrial for Lease - LoopNet');
    listing.category = 'availabilities';
    const now = Date.parse('2026-12-14');
    const row = { id: 'test', title: listing.title, availableSF: 15360, verifiedAt: '2026-12-13',
        sourceUrl: 'https://www.cityfeet.com/cont/listing/example' };
    const verified = withListingEvidence(listing, [row], now);
    assert.equal(applyAvailabilityFilter([verified]).length, 1);
    assert.equal(applyAvailabilityFilter([withListingEvidence(listing, [{ ...row, availableSF: 2700 }], now)]).length, 0);
    assert.equal(withListingEvidence(listing, [row], now + 8 * 86400000), listing);
    assert.equal(withListingEvidence(listing, [{ ...row, title: 'Other' }], now), listing);
    const html = buildWorkBriefing([], [], [verified], [], 'Review');
    assert.ok(html.includes('Available space') && html.includes('15,360 SF'));
    for (const heading of ['Relevant Articles', 'Transactions', 'Availabilities', 'People News']) {
        assert.equal(html.split('<!-- ' + heading + ' -->').length, 2);
    }
    assert.equal(html.split('No updated information provided for this section.').length - 1, 3);
    assert.equal(html.match(/font-style: italic;[^>]*>No updated information provided for this section[.]/g)?.length, 3);
    assert.equal(buildWorkBriefing([], [], [], [], 'Review').split('No updated information provided for this section.').length - 1, 4);
}

import { publisherCorrections } from '../shared/publisher-corrections.js';
import { reCategorizeRelevantAsPeople } from './newsletter-filters.js';
{
    const hire = publisherCorrections(item('CenterPoint taps Columbus as senior vice president of development in east region - Real Estate NJ'));
    assert.ok(isRegionalCrePersonnelMove(hire));
    assert.equal(buildIndustrialDrop(hire, hire.title.toUpperCase()), null);
    assert.equal(finalGateBlockReason(hire, 'People', new Set()), null);
    assert.ok(!isRegionalCrePersonnelMove(item('CenterPoint taps Columbus as senior vice president in Dallas')));
    const owner = publisherCorrections(item('Example Smith assumes full ownership of namesake firm, marks new chapter focused on development and capital partnerships - Real Estate NJ', {category:'relevant',description:'New Jersey industrial warehouse developer'}));
    assert.equal(buildIndustrialDrop(owner, (owner.title + ' ' + owner.description).toUpperCase()), null);
    assert.equal(reCategorizeRelevantAsPeople([owner], []).relevant.length, 1);
    const sale = item('United Brothers Development CEO acquires Southside warehouse for $1M - The Business Journals', {category:'transactions'});
    assert.ok(isRoutableRegionalDeal(publisherCorrections(sale)));
    assert.equal(publisherCorrections({...sale, link:'https://example.com/'}).description, undefined);
    const stale = item('New Sanford Advanced Manufacturing Logistics Center Fully Leased on Day One - Orlando Economic Partnership', {pubDate:'2026-12-11'});
    assert.equal(publisherCorrections(stale).pubDate, '2026-05-06');
    assert.equal(publisherCorrections({...stale, pubDate:'2025-12-01'}).pubDate, '2025-12-01');
    const prior = 'example sells lehigh valley warehouse to fluidstack for 163m';
    const report = 'Lehigh Valley building projected to be a data center is sold for nearly $163 million';
    assert.ok(rewordedReport(report, 'Fluidstack purchased the warehouse', prior));
    assert.ok(!rewordedReport(report, 'Another buyer purchased the warehouse', prior));
    assert.equal(finalGateBlockReason(item('Interview on the debt and equity markets in CRE'), 'Relevant', new Set()), 'non-story');
}

{
    const hire = item('Smith appointed COO of regional industrial developer', { pubDate: '2026-11-19' });
    const html = buildWorkBriefing([], [], [], [hire], 'Review');
    assert.equal(html.split('No updated information provided for this section.').length - 1, 3);
    assert.equal(html.match(/font-style: italic;[^>]*>No updated information provided for this section[.]/g)?.length, 3);
    assert.ok(html.includes('Published Nov 19, 2026'));
    assert.ok(!buildWorkBriefing([hire], [], [], [], 'Review').includes('Published Nov 19'));
}

{
    const prior = normalizeTitleKey('Belay Investment Group and Birtcher Anderson & Davis Acquire Roosevelt Park Industrial Center in Clearwater, Florida - StreetInsider');
    const report = 'Belay Investment Group And Birtcher Acquire 112,000-Square-Foot Florida Industrial Property - Pulse 2.0';
    assert.ok(rewordedReport(report, '', prior));
    assert.ok(!rewordedReport(report.replace('112,000', '137,000'), '', prior));
    assert.ok(!rewordedReport(report, '', prior.replace('roosevelt', 'another')));
    const opening = normalizeTitleKey('Example Technology Group opens first U.S. manufacturing facility in Florida');
    const another = 'Maritime defense firm Example opens first U.S. manufacturing facility in Flagler Beach';
    assert.ok(rewordedReport(another, '', opening));
    for (const other of ['in Pennsylvania', 'in New Jersey']) {
        assert.ok(!rewordedReport(another.replace('in Flagler Beach', other), '', opening));
    }
    assert.ok(!rewordedReport(another.replace('Example', 'Other'), '', opening));
    assert.ok(!rewordedReport(another.replace('opens', 'expands'), '', opening));
}

import { captureSelection } from './selection-audit.js';
{
    const a = item('Woodmont signs warehouse lease in Edison, NJ - Real Estate NJ',
        { category: 'transactions', pubDate: daysAgo(1).toISOString(), _woodmontApprove: true });
    const none = { relevant: [], transactions: [], availabilities: [], people: [] };
    const check = (row = a, unsent = [row], recent = [row], eligible = [row], printed: NormalizedItem[] = []) =>
        captureSelection([row], unsent, recent, { ...none, transactions: eligible })(
            { ...none, relevant: printed }, new Set(['re-nj.com']));
    assert.equal(check().omissions.length, 1);
    assert.equal(check().sections.transactions.eligibleUnselected, 1);
    assert.equal(check(a, []).sections.transactions.previouslySent, 1);
    for (const result of [check(a, []), check(a,[a],[]), check(a,[a],[a],[]),
        check(a,[a],[a],[a],[{...a,id:'syndication',link:'https://re-nj.com/same'}]),
        check({...a,link:'https://re-nj.com.example.com/lease'}),
        check({...a,pubDate:daysAgo(-1).toISOString()}),
        check({...a,title:'Woodmont completes apartments in Edison, NJ'}),
        check({...a,title:'Example acquires warehouse near Woodmont in Edison, NJ'})])
        assert.deepEqual(result.omissions, []);
}
