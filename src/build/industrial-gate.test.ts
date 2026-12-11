/**
 * Build industrial gate: deal wording and industrial roles corroborate a bare "industrial",
 * exempt people moves reach the section rules, and the rejection log is dated.
 * Synthetic names throughout. Offline.
 */
import assert from 'node:assert/strict';
import type { NormalizedItem } from '../types/index.js';
import { isStrictlyIndustrial } from '../shared/region-data.js';
import { buildIndustrialDrop, buildKeepsForSectionRules, exclusionLogLine } from './industrial-gate.js';

const item = (title: string, extra: Partial<NormalizedItem> = {}): NormalizedItem =>
    ({ id: title, title, link: 'https://news.google.com/rss/articles/x', source: 'Google News', description: '', ...extra } as unknown as NormalizedItem);
const upper = (i: NormalizedItem) => `${i.title} ${i.description || ''}`.toUpperCase();

// A bare "industrial" passes when the headline is a deal: a verb, an asset noun, a price or a size.
for (const t of [
    'example capital pays $42m for industrial park in central florida',
    'example partners sells industrial campus in lehigh valley',
    'example group buys 3-building industrial complex near port newark',
    'example reit lands 250k sf industrial lease in broward',
]) assert.ok(isStrictlyIndustrial(t), `deal wording: ${t}`);

// An industrial line of business marks a people headline as industrial.
assert.ok(isStrictlyIndustrial('example brokerage names vice president of industrial services'));
assert.ok(isStrictlyIndustrial('example firm expands industrial brokerage team with two hires'));

// Without deal wording, a bare "industrial" is still not enough.
for (const t of [
    'industrial production rose in november',
    'example heir recalls the industrial revolution',
    'industrial design award goes to example studio',
]) assert.ok(!isStrictlyIndustrial(t), `no deal or role: ${t}`);

// IOS needs a deal or property word; the phone OS doesn't qualify.
assert.ok(isStrictlyIndustrial('example fund acquires ios portfolio in northern new jersey'));
assert.ok(isStrictlyIndustrial('example yards buys 6-acre ios site for $12m'));
assert.ok(!isStrictlyIndustrial('apple releases ios update for older phones'));

// The company's own news reaches the section rules without CRE keywords, and the build no
// longer drops it at the industrial step; an unrelated hire still drops.
const ownHire = item('Woodmont Industrial Partners adds vice president - Example Publisher');
assert.ok(buildKeepsForSectionRules(ownHire));
assert.equal(buildIndustrialDrop(ownHire, upper(ownHire)), null);
const unrelated = item('Example Bakery names new head chef - Example Paper');
assert.ok(!buildKeepsForSectionRules(unrelated));
assert.notEqual(buildIndustrialDrop(unrelated, upper(unrelated)), null);

// The rejection log carries the publish date, or says it is unknown.
assert.equal(exclusionLogLine('no CRE context', item('Old deal resurfaced', { pubDate: '2022-12-29T15:00:00Z' })),
    'EXCLUDED (no CRE context) [pub 2022-12-29]: Old deal resurfaced');
assert.equal(exclusionLogLine('non-industrial', item('No date')), 'EXCLUDED (non-industrial) [pub unknown]: No date');
assert.equal(exclusionLogLine('video', item('Bad date', { pubDate: 'not a date' })), 'EXCLUDED (video) [pub unknown]: Bad date');
assert.equal(exclusionLogLine('x', item('y'.repeat(80), { pubDate: '2026-12-07' })).length,
    'EXCLUDED (x) [pub 2026-12-07]: '.length + 60, 'the title is still cut at 60 characters');

console.log('industrial-gate tests passed');
