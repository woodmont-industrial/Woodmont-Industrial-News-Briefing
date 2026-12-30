import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { reviewedNews } from './reviewed-news.js';
import { pickBrokerListing } from '../shared/broker-inventory.js';
import { publisherCorrections } from '../shared/publisher-corrections.js';

const time = Date.parse('2026-12-31T13:00:00Z');
const input = reviewedNews([], time);
assert.equal(input.length, 2);
assert.equal(reviewedNews(input, time).length, 0);
assert.equal(reviewedNews([], time + 15 * 86400000).length, 0);
assert.equal(reviewedNews([], time - 15 * 86400000).length, 0);
const sale = { ...input[0], link: 'https://news.google.com/articles/example',
    title: 'News | Wholesale tire distributor acquires Orlando-area warehouse for expansion - CoStar',
    pubDate: '2026-12-28T16:18:50Z', description: '' };
assert.match(publisherCorrections(sale).description, /16\.27 million/);
for (const other of [{...sale, pubDate:'2026-12-20'}, {...sale, title:sale.title+' update'},
    {...sale, description:'A different price was reported.'}]) assert.equal(publisherCorrections(other), other);
const dir = mkdtempSync(join(tmpdir(), 'inventory-test-'));
try {
    const pick = (now: number, ids: string[] = [], keys: string[] = []) =>
        pickBrokerListing(dir, new Set(ids), keys, now);
    const listing = pick(time);
    assert.ok(listing && listing.source === 'CBRE' && listing.pubDate === '');
    assert.equal(pick(time, [listing.id]), null);
    assert.equal(pick(time, [], ['Warehouse at 1289 Rahway Ave in Avenel']), null);
    assert.equal(pick(time - 86400000), null);
    assert.equal(pick(time + 86400000), null);
} finally { rmSync(dir, {recursive:true, force:true}); }
