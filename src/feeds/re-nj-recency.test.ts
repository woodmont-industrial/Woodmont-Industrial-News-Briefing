/**
 * RE-NJ reaches the newsletter only through Google News searches. A Google News search returns
 * at most 100 results ranked by relevance, not date, so without a recency operator the RE-NJ
 * searches returned articles back to 2016 and only 0-14 from the last week. On 2026-12-03 two
 * current RE-NJ stories (a 144,000 SF Morris County lease expansion, a 45,621 SF Burlington
 * County flex warehouse approval) were never fetched; with "when:7d" both searches return them.
 */
import assert from 'node:assert/strict';
import * as fs from 'node:fs';

const raw = JSON.parse(fs.readFileSync('src/feeds/feeds.json', 'utf8'));
const feeds: any[] = Array.isArray(raw) ? raw : (raw.feeds || Object.values(raw));
const reNj = feeds.filter(f => /^Google News RE-NJ/.test(f.name) && f.enabled !== false);
assert.ok(reNj.length >= 4, 'the RE-NJ Google News searches are configured');
for (const f of reNj) {
    const q = new URL(f.url).searchParams.get('q') || '';
    assert.match(q, /\bsite:re-nj\.com\b/, `${f.name} searches RE-NJ`);
    const when = /\bwhen:(\d+)d\b/.exec(q);
    assert.ok(when, `${f.name} limits results to recent articles`);
    assert.ok(Number(when![1]) <= 14, `${f.name} looks back no further than the 14-day backfill window`);
}
console.log(`re-nj-recency: ${reNj.length} RE-NJ searches limited to recent articles`);
