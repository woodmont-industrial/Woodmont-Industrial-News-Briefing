/**
 * Regression tests for the 2026-12-03 coverage review. Synthetic names only.
 *  - Company news: the company's own hires and deals reach the newsletter.
 *  - People: regional CRE career moves pass; unnamed, non-CRE and out-of-region moves do not.
 *  - "Distribution" in a company name is not an industrial property.
 *  - Sent memory: 60 days, with the archived editions as a fallback record.
 *  - Backfill: no automatic story older than 14 days.
 */
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { NormalizedItem } from '../types/index.js';
import { isWoodmontSubject, isStrictlyIndustrial } from '../shared/region-data.js';
import {
    applyPeopleFilter, isRegionalCrePersonnelMove, isRoutableRegionalDeal, isTargetRegion,
    finalGateBlockReason, loadArchivedSends, saveSentArticles, loadSentArticles,
    withinBackfillAge, normalizeTitleKey, SENT_MEMORY_DAYS, BACKFILL_MAX_AGE_DAYS,
} from './newsletter-filters.js';

const quiet = console.log;
console.log = () => {};
const item = (title: string, extra: Partial<NormalizedItem> & Record<string, unknown> = {}): NormalizedItem =>
    ({ id: title, title, link: 'https://news.google.com/rss/articles/example', source: 'Google News', category: 'people', ...extra }) as NormalizedItem;
const daysAgo = (n: number) => new Date(Date.now() - n * 24 * 60 * 60 * 1000);

try {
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
        fs.writeFileSync(path.join(archive, `${day(31)}.html`), `<ul>${li("Example Capital buys 3rd Broward warehouse this year for $33M - Example Journal", 'https://publisher.example/deal')}</ul>`);
        fs.writeFileSync(path.join(archive, `${day(75)}.html`), `<ul>${li('Very old example industrial story beyond the memory window', 'https://publisher.example/old')}</ul>`);
        const sends = loadArchivedSends(docs);
        assert.equal(sends.length, 1, 'only editions inside the memory window are read');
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

    // ---- Backfill age ----
    assert.equal(BACKFILL_MAX_AGE_DAYS, 14);
    assert.ok(withinBackfillAge(item('fresh', { pubDate: daysAgo(13).toISOString() })));
    assert.ok(!withinBackfillAge(item('stale', { pubDate: daysAgo(15).toISOString() })));
    assert.ok(!withinBackfillAge(item('undated')), 'an undated story cannot prove it is fresh');
} finally {
    console.log = quiet;
}
console.log('PASS: company news, regional CRE people, distributor names, 60-day sent memory, 14-day backfill');
