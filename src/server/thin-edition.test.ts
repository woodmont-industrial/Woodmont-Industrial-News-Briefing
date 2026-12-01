import assert from 'node:assert/strict';
import { finalGateBlockReason } from './newsletter-filters.js';
import { computeNewsletterScore, sectionDepth, THIN_EDITION_STORIES, THIN_EDITION_MAX_SCORE } from './newsletter-diagnostics.js';
import type { NormalizedItem } from '../types/index.js';

// The send passes its TRUSTED_DIRECT_SOURCES; a one-domain stand-in is enough here.
const TRUSTED: ReadonlySet<string> = new Set(['globest.com']);

// 2026-12-01: the thin-send padding counted 4 reserve stories toward a 10-story edition, the
// final gate then removed them (and 4 more), and 2 stories shipped while the log read
// "Supply Rich — clean" and the score read 77/C. These checks lock the shared final-gate
// predicate the fill steps now use, and the section-depth scoring. Synthetic names only.

let pass = 0;
const ok = (name: string, cond: boolean) => { assert.ok(cond, name); console.log(`✓ ${name}`); pass++; };
const story = (title: string, description: string, link = 'https://news.google.com/rss/articles/synthetic-example'): NormalizedItem =>
    ({ id: title, title, description, link, source: 'Example Wire' } as NormalizedItem);

// ---- Shared final gate --------------------------------------------------------------
{
    const nj = story('Example Logistics buys 120,000 SF warehouse in Edison, New Jersey',
        'Example Logistics acquired a 120,000-square-foot industrial warehouse in Edison, New Jersey.');
    ok('NJ industrial story ships in every section',
        (['Relevant', 'Transactions', 'Availabilities', 'People'] as const).every(s => finalGateBlockReason(nj, s, TRUSTED) === null));

    const national = story('Example Fund breaks ground on logistics facility',
        'Example Fund started construction on a logistics warehouse facility.');
    ok('no region, no trusted source, no macro topic is blocked',
        finalGateBlockReason(national, 'Relevant', TRUSTED) === 'no target region, not trusted source, not macro');

    const trusted = { ...national, link: 'https://www.globest.com/example-fund-breaks-ground' } as NormalizedItem;
    ok('the same story from a trusted direct source ships', finalGateBlockReason(trusted, 'Relevant', TRUSTED) === null);
    ok('with no trusted list (the reserve builder) it must qualify on region or macro',
        finalGateBlockReason(trusted, 'Relevant', new Set()) === 'no target region, not trusted source, not macro');

    const macro = story('Industrial market vacancy rates rise as warehouse supply grows',
        'National industrial market report on warehouse vacancy rates and absorption.');
    ok('a national macro topic ships', finalGateBlockReason(macro, 'Relevant', TRUSTED) === null);

    // Behaviour moved unchanged from email.ts: the region guard matches the lowercase
    // OUT_OF_MARKET_KEYWORDS against un-lowercased text, so only lowercase mentions trip it.
    // Reported separately; this PR does not change what the gate admits.
    const oom = { ...story('Example REIT buys warehouse near the bay area',
        'Example REIT acquired an industrial warehouse in the san jose market.'), link: 'https://www.globest.com/x' } as NormalizedItem;
    ok('a named non-target region is blocked even from a trusted source',
        finalGateBlockReason(oom, 'Transactions', TRUSTED) === 'non-target US region, no NJ/PA/FL');

    const loopnet = story('100 Example Rd - Industrial for Lease - LoopNet',
        'Industrial warehouse space for lease. Industrial market listing.');
    ok('a LoopNet listing outside NJ/PA/FL is blocked', finalGateBlockReason(loopnet, 'Availabilities', TRUSTED) !== null);
}

// ---- Section depth in the content score ---------------------------------------------
const sec = (o: any = {}) => ({
    loaded: 0, inWindow: 0, regionPass: 0, industrialPass: 0, sectionPass: 0, dedupRemoved: 0,
    stalePruned: 0, selected: 0, supplyCandidates: 0, rejectionReasons: {}, nearMisses: [],
    tierFill: { tier1_24h: 0, tier2_48h_72h: 0, tier3_30d_deep: 0, tier4_reserve: 0, tier5_manual_include: 0 },
    underfilled: false, underfillReason: null, ...o,
});
const filled = (n: number) => sec({ selected: n, inWindow: n, regionPass: n, sectionPass: n, supplyCandidates: n + 20,
    tierFill: { tier1_24h: n, tier2_48h_72h: 0, tier3_30d_deep: 0, tier4_reserve: 0, tier5_manual_include: 0 } });
// Distinct titles so the scorer's near-title duplicate check doesn't fire between fixtures.
const WORDS = ['Alpha', 'Bravo', 'Cedar', 'Delta', 'Ember', 'Falcon', 'Granite', 'Harbor', 'Indigo', 'Juniper', 'Keystone', 'Lantern'];
let next = 0;
const item = () => { const w = WORDS[next++ % WORDS.length]; return { title: `${w} ${w}son ${w}ville ${w}stead`, description: 'Newark, New Jersey industrial warehouse', region: 'NJ' } as any; };
const items = (n: number, _p: string) => Array.from({ length: n }, () => item());
const score = (counts: Record<string, number>) => {
    const sections: any = {};
    const selected: any = {};
    for (const s of ['relevant', 'transactions', 'availabilities', 'people']) {
        const n = counts[s] || 0;
        sections[s] = n ? filled(n) : sec({ inWindow: 4, sectionPass: 0, supplyCandidates: 30 });
        selected[s] = items(n, s);
    }
    const payload: any = { runId: 'x', generatedAt: '2026-12-01', isFriday: false, sections, perFeedBySection: {}, weekInReview: {} };
    return computeNewsletterScore(payload, selected, { sigOf: () => [], recentSigs: new Set() });
};
{
    ok('one Relevant story is a quarter of the section minimum', sectionDepth('relevant', 1) === 0.25);
    ok('one Availability meets that section minimum', sectionDepth('availabilities', 1) === 1);

    // Fixtures are fully fresh and fully NJ, the best case for a thin edition.
    const dec1 = score({ relevant: 1, transactions: 1 });
    const five = score({ relevant: 4, transactions: 1 });
    const full = score({ relevant: 4, transactions: 4, availabilities: 1, people: 2 });
    ok(`the 12/1 shape (1 + 1) no longer grades C: ${dec1.score}/${dec1.grade}`, dec1.score <= THIN_EDITION_MAX_SCORE && dec1.grade === 'D');
    ok('the cap is recorded as a thin_edition penalty', dec1.penalties.some(p => p.type === 'thin_edition' && p.points > 0));
    ok(`depth alone already lowers 1 + 1 coverage to 4.5 of 30: ${dec1.breakdown.coverage}`, dec1.breakdown.coverage === 4.5);
    ok(`a 5-story edition is not capped: ${five.score}`, five.score > THIN_EDITION_MAX_SCORE && !five.penalties.some(p => p.type === 'thin_edition'));
    ok('a full edition keeps full coverage', full.breakdown.coverage === 30);
    ok('editorial coverage also scales with depth', dec1.editorialQualityScore < full.editorialQualityScore);

    ok('the 12/1 shape is flagged as a thin edition',
        dec1.edition?.thin === true && dec1.edition.stories === 2 && dec1.edition.sectionsFilled === 2);
    ok('the notes say what readers got',
        dec1.notes.includes('Thin edition: 2 stories across 2 of 4 sections'));
    ok(`an edition of ${THIN_EDITION_STORIES}+ stories is not thin`, full.edition?.thin === false);
}

console.log(`PASS: thin edition — shared final gate and section-depth scoring (${pass} checks)`);
