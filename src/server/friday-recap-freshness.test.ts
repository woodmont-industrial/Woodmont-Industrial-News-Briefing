/**
 * Regression tests for the 2026-12-04 Friday replay review. Synthetic names only.
 *  - A deal routed into Relevant is graded by its own age, not as 30-day backfill.
 *  - The Friday recap carries one sale once, even when publishers describe the property differently.
 *  - The Friday recap does not lift an old backfill story that rode along in a daily send.
 */
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import type { NormalizedItem } from '../types/index.js';
import { generateJSONFeed } from '../build/feed-generators.js';
import { extractCounterpartyDealKey, counterpartyKeysSameDeal } from '../shared/url-utils.js';

const quiet = console.log;
console.log = () => {};

try {
    // ---- Seller/buyer key ----
    {
        const key = (t: string) => extractCounterpartyDealKey(t);
        const priced = key('Example Logistics Sells Lehigh Valley Warehouse to Example Compute for $163M - Publisher One')!;
        const vague = key('Example Logistics sells industrial facility to Example Compute for data center in Pennsylvania - Publisher Two')!;
        const reverse = key('Example Compute buys Lehigh Valley warehouse from Example Logistics - Publisher Three')!;
        assert.ok(priced && vague && reverse);
        assert.ok(counterpartyKeysSameDeal(priced, vague), 'same seller and buyer in the same state is one sale');
        assert.ok(counterpartyKeysSameDeal(priced, reverse), 'a buyer-first headline matches the seller-first one');
        const otherState = key('Example Logistics sells Orlando warehouse to Example Compute for $40M - Publisher One')!;
        assert.ok(!counterpartyKeysSameDeal(priced, otherState), 'the same parties in another state are a different deal');
        const otherPrice = key('Example Logistics sells Allentown warehouse to Example Compute for $20M - Publisher One')!;
        assert.ok(!counterpartyKeysSameDeal(priced, otherPrice), 'a conflicting price is a different deal');
        const undetailed = key('Example Logistics sells portfolio to Example Compute - Publisher Four')!;
        assert.ok(!counterpartyKeysSameDeal(priced, undetailed), 'the parties alone, with no matching detail, are not proof of one deal');
        assert.equal(key('Private user buys 58,000 SF Branchburg industrial building for $12.5 million - Publisher One'), null);
        assert.equal(key('Investor sells Kearny warehouse to developer - Publisher One'), null, 'generic parties never form a key');
    }

    // ---- Friday email, offline: freshness grading and recap ----
    {
        const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-recap-'));
        try {
            const now = '2026-12-04T13:00:20Z';            // Friday 8:00 a.m. ET
            const hoursAgo = (h: number) => new Date(Date.parse(now) - h * 3600 * 1000).toISOString();
            const story = (id: string, title: string, category: string, description: string, published: string) =>
                ({ id, title, category, description, link: `https://re-nj.com/${id}`, source: 'Example Publication',
                    pubDate: published, date_published: published, _woodmontApprove: true }) as unknown as NormalizedItem;
            // Sub-threshold regional sale, two days old: routed from Transactions into Relevant.
            // Unpriced and below the 50K SF Transactions floor, so it routes to Relevant. A stated
            // price under $10M would fail Jacob's thresholds in every market (2026-12-17).
            const routed = story('routed-deal', 'Example Owner buys 40,000 SF Edison, New Jersey warehouse', 'transactions',
                'Example Owner bought a 40,000 SF warehouse in Edison, New Jersey.', hoursAgo(46));
            fs.mkdirSync(path.join(scratch, 'preferences'));
            fs.mkdirSync(path.join(scratch, 'newsletter-archive'));
            fs.writeFileSync(path.join(scratch, 'feed.json'), JSON.stringify(generateJSONFeed([routed])));
            fs.writeFileSync(path.join(scratch, 'included-articles.json'), JSON.stringify({ articles: [] }));
            fs.writeFileSync(path.join(scratch, 'preferences/reserve-pool.json'), JSON.stringify({ sections: {} }));
            const weekly = (id: string, title: string, category: string, published: string) =>
                ({ id, title, category, link: `https://publisher.example/${id}`, source: 'Example Publication',
                    description: title, date_published: published, _woodmontApprove: true });
            fs.writeFileSync(path.join(scratch, 'weekly-top-articles.json'), JSON.stringify({ week: {
                '2026-11-30': [
                    weekly('sale-priced', 'Example Logistics Sells Lehigh Valley Warehouse to Example Compute for $163M - Publisher One', 'transactions', hoursAgo(160)),
                    weekly('lease-a', 'Example Tenant leases 300,000 SF warehouse in Carteret, New Jersey - Publisher One', 'transactions', hoursAgo(100)),
                ],
                '2026-12-02': [
                    weekly('sale-vague', 'Example Logistics sells industrial facility to Example Compute for data center in Pennsylvania - Publisher Two', 'transactions', hoursAgo(150)),
                    weekly('loan-b', 'Example Lender provides $83M loan for Broward County warehouse portfolio - Publisher One', 'transactions', hoursAgo(60)),
                    // A second, distinct deal between the same seller and buyer.
                    weekly('pair-second-deal', 'Example Logistics sells Orlando warehouse to Example Compute for $40M - Publisher One', 'transactions', hoursAgo(55)),
                ],
                '2026-12-03': [
                    // An old backfill story that rode along in Thursday's send.
                    weekly('old-backfill', 'Example Maker expands Pittsburgh, Pennsylvania manufacturing operations', 'transactions', hoursAgo(32 * 24)),
                    weekly('sale-c', 'Example Fund acquires 210,000 SF Hialeah, Florida industrial building for $51M - Publisher One', 'transactions', hoursAgo(30)),
                ],
            } }));

            const output = path.join(scratch, 'result.json');
            execFileSync(process.execPath, ['--import', 'tsx', 'scripts/replay-editorial-email.ts', scratch, output, now],
                { cwd: process.cwd(), env: { PATH: process.env.PATH, TZ: 'America/New_York' }, stdio: 'pipe' });
            const result = JSON.parse(fs.readFileSync(output, 'utf8'));
            assert.equal(result.networkRequests, 0);

            assert.ok(result.stages['routed-deal']?.includes('dealRouting'), 'the sub-threshold deal is routed into Relevant');
            assert.ok(result.renderedIds.includes('routed-deal'));
            assert.equal(result.age.fresh + result.age.deep + result.age.reserve, result.articleCount,
                'freshness is graded on exactly the stories that render');
            assert.equal(result.age.deep, 0, 'a two-day-old routed deal is not graded as 30-day backfill');
            assert.equal(result.age.fresh, result.articleCount, 'every story in this edition is graded fresh');

            const recap: string[] = result.weekInReviewIds;
            assert.equal(recap.filter(id => id === 'sale-priced' || id === 'sale-vague').length, 1,
                'one Example Logistics → Example Compute sale fills exactly one recap slot');
            assert.ok(recap.includes('pair-second-deal'), 'a different deal between the same two parties keeps its own slot');
            assert.ok(!recap.includes('old-backfill'), 'a month-old story is not in the weekly recap');
            assert.ok(recap.includes('loan-b') && recap.includes('sale-c'), 'distinct stories from the week remain');
            assert.equal(recap.length, 5);
        } finally {
            fs.rmSync(scratch, { recursive: true, force: true });
        }
    }
    console.log = quiet;
    console.log('friday-recap-freshness: all checks pass');
} catch (e) {
    console.log = quiet;
    throw e;
}
