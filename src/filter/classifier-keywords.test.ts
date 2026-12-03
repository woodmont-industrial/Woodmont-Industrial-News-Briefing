/**
 * Fetch-time classifier regressions from the 2026-12-04 source audit. Synthetic headlines.
 *  - Keywords are matched on the headline and description, never inside an opaque Google
 *    News link (a link code containing "uk" excluded a 45,621 SF flex warehouse approval).
 *  - Short keywords are whole words ("Duke" is not "uk"; "studios" is not "ios").
 *  - "sq. ft." with a space is a size (RE-NJ house style).
 *  - "shallow-bay" is industrial.
 */
import assert from 'node:assert/strict';
import { classifyArticle } from './classifier.js';
import { keywordText, hasExclusion } from './rule-engine.js';
import { extractDealSignature, isMetroDealSignature } from '../shared/url-utils.js';
import { NJ_REGIONAL_CRE_CONTEXT } from '../build/industrial-gate.js';
import { isStrictlyIndustrial } from '../shared/region-data.js';
import { hasNewsletterTargetRegion } from '../shared/newsletter-geography.js';

const quiet = console.log;
console.log = () => {};
const GN = (code: string) => `https://news.google.com/rss/articles/${code}?oc=5`;
const kept = (c: { tier?: string }) => c.tier === 'A' || c.tier === 'B';

(async () => {
    try {
        // Opaque Google News link is ignored; a readable publisher URL still counts.
        assert.equal(keywordText('Title', 'Desc', GN('CBMiXukQ')), 'title desc ');
        assert.ok(keywordText('Title', 'Desc', 'https://re-nj.com/example-warehouse-deal/').includes('warehouse'));

        // Whole-word short exclusions.
        assert.ok(hasExclusion('example logistics opens uk distribution hub', ['uk']), '"UK" as a word is excluded');
        assert.ok(!hasExclusion('duke street warehouse in milwaukee', ['uk']), '"Duke" and "Milwaukee" are not "uk"');
        assert.ok(!hasExclusion('filming studio', ['film']), '"filming" is not the word "film"');
        assert.ok(hasExclusion('the film industry', ['film']));

        const feed = 'Google News Example Deals';
        // The same approval story with a link code that contains "uk": kept.
        const approval = await classifyArticle(
            'Exampleton planning board OKs 46,000 sq. ft. flex warehouse project, Example Architecture says - Real Estate NJ',
            'Exampleton planning board OKs 46,000 sq. ft. flex warehouse project  Real Estate NJ',
            GN('CBMiukQWxYz'), feed, 'industrial-news');
        assert.ok(kept(approval), `a flex warehouse approval is kept whatever its link code (${approval.category})`);

        // "sq. ft." sizes are deal signals.
        const sale = await classifyArticle(
            'Alpha, Bravo sell Bergen County shallow-bay buildings totaling 91,000 sq. ft. - Real Estate NJ',
            'Alpha, Bravo sell Bergen County shallow-bay buildings totaling 91,000 sq. ft.  Real Estate NJ',
            GN('CBMiAbCd'), feed, 'industrial-news');
        assert.ok(kept(sale) && sale.category === 'transactions', `a 91,000 sq. ft. shallow-bay sale is a transaction (${sale.category})`);
        // No size and no other industrial word: "shallow-bay" is what makes it industrial.
        const priced = await classifyArticle('Example REIT buys shallow-bay portfolio in Exampleton for $40 million',
            'Example REIT buys shallow-bay portfolio in Exampleton for $40 million', GN('CBMiQrSt'), feed, 'industrial-news');
        assert.ok(kept(priced), `a priced shallow-bay portfolio sale is industrial (${priced.category})`);
        const expansion = await classifyArticle(
            'Example firm expands HQ to 144,000 sq. ft. in multiphase Exampleton deal - Real Estate NJ',
            'Example firm expands HQ to 144,000 sq. ft. in multiphase Exampleton deal  Real Estate NJ',
            GN('CBMiEfGh'), feed, 'industrial-news');
        assert.ok(kept(expansion), 'a 144,000 sq. ft. expansion reaches the later gates');

        // Still excluded: a real exclusion word in the headline.
        const uk = await classifyArticle('Example Logistics opens UK warehouse in Example City', '', GN('CBMiIjKl'), feed, 'industrial-news');
        assert.ok(!kept(uk), 'a UK story is still excluded');
        // Not industrial: "studios" does not contain the keyword "ios".
        const studio = await classifyArticle('Example Studios opens new production campus', 'Example Studios opens new production campus',
            GN('CBMiMnOp'), feed, 'industrial-news');
        assert.ok(!kept(studio), 'a studio campus is not industrial');

        // Build-time deal dedup: a state-only signature is not specific enough to drop a story.
        const approvalSig = extractDealSignature('Exampleton planning board OKs 46,000 sq. ft. flex warehouse project in New Jersey')!;
        const otherSig = extractDealSignature('Example Builder breaks ground on new 50,000 sq. ft. industrial building in New Jersey')!;
        assert.equal(approvalSig, otherSig, 'two different NJ projects share the coarse state-only signature');
        assert.ok(!isMetroDealSignature(approvalSig), 'so a state-only signature never drops a story at build');
        assert.ok(isMetroDealSignature(extractDealSignature('Example Owner buys 120,000 SF Edison warehouse for $31M')!),
            'a metro signature still dedups');

        // NJ regional publisher stories need real-estate context; RE-NJ wording counts.
        assert.ok(NJ_REGIONAL_CRE_CONTEXT.test('ALPHA, BRAVO SELL BERGEN COUNTY SHALLOW-BAY BUILDINGS TOTALING 91,000 SQ. FT.'));
        assert.ok(!NJ_REGIONAL_CRE_CONTEXT.test('EXAMPLE TOWN HOSTS HOLIDAY TREE LIGHTING'));

        // More fetched supply exposed two later-gate gaps (2026-12-04 fresh build).
        assert.ok(!isStrictlyIndustrial('example: alpha capital sells 202,000 sq. ft. trophy portfolio in summit in state’s largest office deal since early 2025'),
            'an office portfolio sale is not industrial');
        assert.ok(isStrictlyIndustrial('example: alpha capital sells 202,000 sq. ft. warehouse portfolio in edison, largest industrial deal of the year'),
            'a warehouse portfolio sale is still industrial');
        assert.ok(!hasNewsletterTargetRegion('New development could add millions of square feet of industrial space in the Miami Valley'),
            'the Miami Valley (Ohio) is not Miami, Florida');
        assert.ok(hasNewsletterTargetRegion('Example buys 120,000 SF warehouse in Miami for $30M'), 'Miami itself is still Florida');

        console.log = quiet;
        console.log('classifier-keywords: all checks pass');
    } catch (e) {
        console.log = quiet;
        console.error(e);
        process.exitCode = 1;
    }
})();
