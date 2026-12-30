/**
 * Regression tests for the 2026-12-04 fresh-build replay. Synthetic names only.
 *  - Routine emergency-response stories (a leak, injuries) do not ship; incidents with a
 *    real-estate consequence (damage, sale, rebuild) still do.
 *  - Ordinary job ads do not ship; named regional CRE hires still reach People News.
 *  - Two differently worded reports of one event are one story: the send keeps one and the
 *    score charges a duplicate when both appear.
 */
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import type { NormalizedItem } from '../types/index.js';
import { generateJSONFeed } from '../build/feed-generators.js';
import { sameStoryHeadlines } from '../shared/url-utils.js';
import { isRoutineIncident, isJobAd, finalGateBlockReason, isNearTitleDuplicate, isRegionOnlyRubricRejection, isBelowDealFloor } from './newsletter-filters.js';
import { computeNewsletterScore } from './newsletter-diagnostics.js';

const quiet = console.log;
console.log = () => {};
const item = (title: string, extra: Record<string, unknown> = {}) =>
    ({ id: title, title, link: 'https://re-nj.com/example', source: 'Example Publication', category: 'relevant',
        description: '', ...extra }) as unknown as NormalizedItem;

try {
    // ---- Routine incidents ----
    {
        for (const t of [
            'Ammonia leak prompts hazmat response at Exampleton cold storage facility - Example TV',
            'About 12 sickened by carbon dioxide leak at Exampleton cold storage facility - Example News',
            'Worker injured in forklift crash at Exampleton distribution center - Example Radio',
        ]) assert.ok(isRoutineIncident(t), `routine incident: ${t}`);
        for (const t of [
            '3-alarm fire damages manufacturing facility in Example County; no injuries reported - Example Radio',
            'Example Owner buys fire-damaged Exampleton warehouse for $12M - Real Estate NJ',
            'Exampleton approves rebuild of warehouse destroyed in fire - Example Patch',
            'As Florida opposition explodes, data center investment keeps flowing - Example Daily',
            'Example Logistics leases 150,000 SF warehouse in Exampleton, New Jersey - Real Estate NJ',
        ]) assert.ok(!isRoutineIncident(t), `not a routine incident: ${t}`);
        const leak = item('Ammonia leak prompts hazmat response at Exampleton cold storage facility in Edison, New Jersey');
        assert.equal(finalGateBlockReason(leak, 'Relevant', new Set()), 'routine emergency incident');
    }

    // ---- Job ads ----
    {
        for (const t of [
            'Example Foods Hiring Full-Time Warehouse Selectors at Exampleton Facility in Pennsylvania - Example Newsroom',
            'Example Logistics is hiring for 200 seasonal roles at Edison warehouse',
            'Example Parcel to hold job fair at Exampleton distribution center',
        ]) assert.ok(isJobAd(t), `job ad: ${t}`);
        for (const t of [
            'Taylor Example joins NAI Example as senior vice president - Real Estate NJ',
            'Example Logistics opens Exampleton distribution center, creating 300 jobs - Example Business',
            'NAI Example hires Jordan Example to lead industrial leasing in northern New Jersey - ROI-NJ',
        ]) assert.ok(!isJobAd(t), `not a job ad: ${t}`);
        const ad = item('Example Foods Hiring Full-Time Warehouse Selectors at Exampleton Facility in Pennsylvania - Example Newsroom',
            { description: 'Warehouse selectors needed at the distribution center in Pennsylvania.' });
        assert.equal(finalGateBlockReason(ad, 'Relevant', new Set()), 'job ad');
        const hire = item('Taylor Example joins NAI Example as senior vice president - Real Estate NJ', { category: 'people',
            description: 'Taylor Example will lead leasing and sales assignments across northern New Jersey.' });
        assert.equal(finalGateBlockReason(hire, 'People', new Set()), null, 'a named regional brokerage hire still ships');
    }

    // Geography is decided by code, not the AI reviewer (2026-12-17).
    {
        const rejected = (title: string, reason: string) => item(title, { category: 'transactions',
            _woodmontApprove: false, _woodmontReason: reason });
        for (const [title, reason] of [
            ['Example Warehouse acquires trucking firm and Port Elizabeth, New Jersey warehouse assets',
                'Location of the transaction is not specified; cannot confirm it falls within the target regions (Rule 9)'],
            ['Example Developer plans industrial campus in Polk County, Florida', 'Wrong region – Polk County is outside the target area'],
        ]) assert.ok(isRegionOnlyRubricRejection(rejected(title, reason)), `region-only rejection set aside: ${title}`);
        for (const [title, reason] of [
            ['Example Buyer pays $317M for Hell\'s Kitchen distribution facility', 'Wrong region – Hell\'s Kitchen is in NYC, not NJ/PA/FL (Rule 9)'],
            ['Example Tenant leases Edison, New Jersey office building', 'Wrong region and wrong asset class – office (Rule 9)'],
            ['Example Broker adds industrial teams in Newark, New Jersey and Chicago', 'Wrong region – Chicago (Rule 9)'],
            ['Example REIT data center lease in Allentown, Pennsylvania', 'Anti-data-center framing (Rule 3)'],
        ]) assert.ok(!isRegionOnlyRubricRejection(rejected(title, reason)), `rejection stays binding: ${title}`);
    }

    // Jacob's smallest thresholds: a sale is judged on price (over $10M), a lease on space (over 15K SF).
    {
        for (const t of [
            'Example Development CEO acquires Exampleton warehouse for $1M - Example Journal',
            'Example Fund acquires warehouse for $850K in Allentown',
            'Example Buyer buys Edison warehouse for $7,500,000',
            'Owner-user buys 39,000 sq. ft. Mahwah flex industrial building for $7 million - Real Estate NJ',
            'Example Buyer buys 100,000 SF Edison warehouse for $10M',
            'Example Owner sells fully leased 200,000 SF Newark warehouse for $8M',
            'Example Tenant leases 12,500 SF in Kearny',
            'Example 3PL takes 14,000 square feet in Secaucus',
            'STRO inks 15,000 sq. ft. lease in Union Township',
        ]) assert.ok(isBelowDealFloor(t), 'below the floor: ' + t);
        for (const t of [
            // The wrong figure for the deal type never blocks it.
            'Example Buyer buys 12,000 SF Edison industrial building for $14M',
            'Example Tenant leases 80,000 SF Edison warehouse in $5M deal',
            // No price, two sizes, or a rate: not enough to judge, so existing rules decide.
            'Longtime owner sells 8,800 sq. ft. Exampleton warehouse in deal arranged by Example Group - Real Estate NJ',
            'Example Tenant leases 12,000 SF at 200,000 SF Newark warehouse',
            'Example Buyer acquires Edison warehouse at $185 per SF',
            'Example Tenant leases Edison warehouse for $3M a year',
            'Example Partners buys 18,000 sq. ft. Carlstadt facility - Real Estate NJ',
            'Investor buys Piscataway warehouse for $10.5M',
            'Example Buyer buys Edison warehouse for $12,500,000',
            'Example REIT buys $5B data center portfolio in Pennsylvania',
            'Example Tenant leases 120,000 SF in Kearny',
            'Example Tenant leases 1.2M SF in Carteret',
            // Not closed sales or leases.
            'Edison, NJ Industrial Complex Fully Leased After Renovation - Example News',
            'Example Developer lands $5M loan for 12,000 SF Newark warehouse',
            'Woodmont inks two leases at Jupiter industrial park',
            'Broker lists 12,000 SF Newark warehouse for lease',
            'Example Developer completes $8M warehouse in Carlstadt',
            'Example Builder delivers 14,000 SF flex building in Edison',
            'Industrial Investment Posts Its Strongest Third Quarter Since 2019',
        ]) assert.ok(!isBelowDealFloor(t), 'not blocked: ' + t);
        const small = item('Example Development CEO acquires Exampleton warehouse for $1M - Example Journal',
            { category: 'relevant', description: 'The warehouse is in Jacksonville, Florida.' });
        assert.equal(finalGateBlockReason(small, 'Relevant', new Set()), 'below every deal threshold');
        assert.equal(finalGateBlockReason(small, 'Transactions', new Set()), 'below every deal threshold');
    }

    // ---- Same story, different wording ----
    const reportA = 'Carbon dioxide leak associated with dry ice prompts hazmat response at cold storage facility in Exampleton, New Jersey';
    const reportB = 'About 20 sickened by carbon dioxide leak at Exampleton cold storage facility - Example News';
    {
        assert.ok(sameStoryHeadlines(reportA, reportB), 'two reports of one incident are one story');
        assert.ok(isNearTitleDuplicate(item(reportA), item(reportB)), 'the same-send duplicate filter collapses the two reports');
        assert.ok(sameStoryHeadlines('Example Maker to locate first US manufacturing facility in Pennsylvania, creating 55 jobs',
            'Example Maker to locate first US manufacturing facility in Exampleton - Example Times'));
        for (const [a, b, why] of [
            ['Alpha Pharma expands Example County, Pennsylvania, manufacturing operations',
                'Bravo Pharma expands Example County, Pennsylvania, manufacturing operations', 'different companies, same template'],
            ['4005 Example St, Tampa, FL 33610 - Industrial for Lease - LoopNet',
                '4007 Example St, Tampa, FL 33610 - Industrial for Lease - LoopNet', 'different addresses'],
            ['Alpha Capital acquires land in Jacksonville for industrial outdoor storage - Example',
                'Bravo Realty acquires two industrial outdoor storage buildings in Jacksonville - Example', 'different buyers'],
            ['Example Owner buys 120,000 SF Edison warehouse - Example', 'Example Owner leases 120,000 SF Edison warehouse - Example', 'sale vs lease'],
        ]) assert.ok(!sameStoryHeadlines(a, b), why);

        // The score charges a duplicate when both reports ship.
        const sec = (n: number) => ({ loaded: 0, inWindow: n, regionPass: n, industrialPass: 0, sectionPass: n, dedupRemoved: 0,
            stalePruned: 0, selected: n, supplyCandidates: n + 20, rejectionReasons: {}, nearMisses: [], underfilled: false, underfillReason: null,
            tierFill: { tier1_24h: n, tier2_48h_72h: 0, tier3_30d_deep: 0, tier4_reserve: 0, tier5_manual_include: 0 } });
        const sections: any = { relevant: sec(2), transactions: sec(0), availabilities: sec(0), people: sec(0) };
        const payload: any = { runId: 'x', generatedAt: '2026-12-04', isFriday: false, sections, perFeedBySection: {}, weekInReview: {} };
        const q = computeNewsletterScore(payload,
            { relevant: [{ title: reportA, description: 'Exampleton, New Jersey' }, { title: reportB, description: 'Exampleton, New Jersey' }],
                transactions: [], availabilities: [], people: [] } as any,
            { sigOf: () => [], recentSigs: new Set() });
        assert.ok(q.penalties.some((p: any) => p.type === 'duplicate_in_send'), 'the score charges the repeated incident');
    }

    // ---- Daily email, offline ----
    {
        const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'daily-cleanup-'));
        try {
            const now = '2026-12-03T13:00:20Z';
            const fresh = '2026-12-02T15:00:00Z';
            const story = (id: string, title: string, category: string, description: string) =>
                ({ id, title, category, description, link: `https://re-nj.com/${id}`, source: 'Example Publication',
                    pubDate: fresh, _woodmontApprove: true }) as unknown as NormalizedItem;
            const feed = [
                story('incident', 'Ammonia leak prompts hazmat response at cold storage warehouse in Carteret, New Jersey', 'relevant',
                    'Crews responded to an ammonia leak at a cold storage warehouse in Carteret, New Jersey.'),
                story('job-ad', 'Example Foods Hiring Full-Time Warehouse Selectors at Bethlehem Facility in Pennsylvania', 'relevant',
                    'Example Foods is hiring warehouse selectors at its distribution center in Bethlehem, Pennsylvania.'),
                story('plant-a', 'Example Maker to locate first US manufacturing facility in Pennsylvania, creating 55 jobs', 'relevant',
                    'Example Maker will open a 120,000 SF manufacturing facility in Allentown, Pennsylvania.'),
                story('plant-b', 'Example Maker to locate first US manufacturing facility in Allentown - Example Times', 'relevant',
                    'Example Maker will open a 120,000 SF manufacturing facility in Allentown, Pennsylvania.'),
                story('control', 'Example Developer completes 200,000 SF warehouse in Bethlehem, Pennsylvania', 'relevant',
                    'Example Developer completed a 200,000 SF warehouse in Bethlehem, Pennsylvania.'),
                story('hire', 'Taylor Example joins NAI Example as senior vice president - Real Estate NJ', 'people',
                    'Taylor Example will lead leasing and sales assignments across northern New Jersey.'),
            ];
            fs.mkdirSync(path.join(scratch, 'preferences'));
            fs.mkdirSync(path.join(scratch, 'newsletter-archive'));
            fs.writeFileSync(path.join(scratch, 'feed.json'), JSON.stringify(generateJSONFeed(feed)));
            fs.writeFileSync(path.join(scratch, 'included-articles.json'), JSON.stringify({ articles: [] }));
            fs.writeFileSync(path.join(scratch, 'preferences/reserve-pool.json'), JSON.stringify({ sections: {} }));
            fs.writeFileSync(path.join(scratch, 'weekly-top-articles.json'), JSON.stringify({ week: {} }));
            const output = path.join(scratch, 'result.json');
            execFileSync(process.execPath, ['--import', 'tsx', 'scripts/replay-editorial-email.ts', scratch, output, now],
                { cwd: process.cwd(), env: { PATH: process.env.PATH, TZ: 'America/New_York' }, stdio: 'pipe' });
            const result = JSON.parse(fs.readFileSync(output, 'utf8'));
            const shown: string[] = result.renderedIds;
            assert.equal(result.networkRequests, 0);
            assert.ok(!shown.includes('incident'), 'a routine incident does not ship');
            assert.ok(!shown.includes('job-ad'), 'a job ad does not ship');
            assert.equal(shown.filter(id => id === 'plant-a' || id === 'plant-b').length, 1, 'one event renders once');
            assert.ok(shown.includes('control'), 'an ordinary regional story still ships');
            assert.ok(result.sections.people.includes('hire') && shown.includes('hire'), 'a named regional CRE hire renders in People News');
        } finally {
            fs.rmSync(scratch, { recursive: true, force: true });
        }
    }
    console.log = quiet;
    console.log('daily-selection-cleanup: all checks pass');
} catch (e) {
    console.log = quiet;
    throw e;
}
