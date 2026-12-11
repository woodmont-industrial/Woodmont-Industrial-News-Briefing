import assert from 'node:assert/strict';
import { collectEvidence, makeCoverageReport, coverageSources } from './newsletter-coverage-scout.js';

const evidence = [
    { title: 'Woodmont Industrial Partners opens Example warehouse', id: 'in-edition', group: 'woodmont', kind: 'woodmont-feed' },
    { title: 'Woodmont Industrial Partners signs Example lease', id: 'previous', group: 'woodmont', kind: 'woodmont-feed' },
    { title: 'Example owner buys a warehouse', id: 'wrong-duplicate', group: 'transactions', kind: 'reviewed' },
    { title: 'Example broker handles a warehouse listing', id: 'raw-only', group: 'availabilities', kind: 'reviewed' },
    { title: 'Example industrial brokerage announces a hire', group: 'people', kind: 'search' },
    { title: 'Woodmont Industrial Partners wins approval for Example project', group: 'woodmont', kind: 'woodmont-feed' },
] as const;
const report = makeCoverageReport({
    replay: { frozenNowUtc: '2026-12-11T13:00:00Z', dryRun: true, networkRequests: 0,
        sections: { relevant: ['in-edition'], transactions: [], availabilities: [], people: [] },
        renderedIds: ['in-edition'], droppedAt: { 'wrong-duplicate': ['crossDayDedup'] } },
    feed: [{ id: 'in-edition', title: evidence[0].title }, { id: 'wrong-duplicate', title: evidence[2].title }],
    raw: { 'raw-only': { id: 'raw-only', t: evidence[3].title, r: 'NJ', in_feed: false } },
    sent: [{ id: 'previous', sentAt: '2026-12-10' }],
}, evidence.map(item => ({ ...item, source: 'Example source', publishedAt: '2026-12-10T15:00:00Z' })),
    [{ group: 'people', name: 'People scan', status: 'failed', error: 'HTTP 503' }]);

assert.deepEqual(report.woodmont.outcomes.map(o => o.outcome), ['included', 'already-covered', 'held']);
assert.match(report.woodmont.outcomes[2].reason, /history are incomplete/);
assert.equal(report.sections.transactions.selectedCount, 0);
assert.match(report.sections.transactions.outcomes[0].reason, /crossDayDedup/);
assert.match(report.sections.availabilities.outcomes[0].reason, /raw snapshot has no exclusion reason/);
assert.equal(report.sections.people.status, 'source-check-incomplete');
assert.match(report.sections.people.outcomes[0].reason, /needs original publication date/);

async function testSources() {
    const xml = '<rss version="2.0"><channel><title>Example</title><item><title>Example lease</title><link>https://example.com/lease</link><pubDate>Thu, 10 Dec 2026 15:00:00 GMT</pubDate></item></channel></rss>';
    const results = await collectEvidence(coverageSources('https://example.com/industrial-news/feed/', ['Example Properties']).slice(0, 3), async input => {
        const url = String(input);
        if (url.includes('industrial-news')) return new Response(xml);
        if (url.includes('Properties')) return new Response('', { status: 503 });
        return new Response('<html>not a feed</html>');
    });
    assert.equal(results.evidence[0].kind, 'woodmont-feed');
    assert.equal(results.evidence[0].publishedAt, '2026-12-10T15:00:00.000Z');
    assert.deepEqual(results.checks.map(check => check.status), ['ok', 'failed', 'failed']);
    console.log('Coverage scout checks passed.');
}
testSources().catch(error => { console.error(error); process.exitCode = 1; });
