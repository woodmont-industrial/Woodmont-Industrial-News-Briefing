import { publisherLocation, municipalHearing } from '../shared/publisher-location.js';
import { finalGateBlockReason } from '../server/newsletter-filters.js';
import { classifyArticleWithRules } from '../filter/rule-engine.js';
import { applyTransactionFilter, isRegionalCrePersonnelMove } from '../server/newsletter-filters.js';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { applyStrictFilter, applyPeopleFilter, applyAvailabilityFilter, isRoutableRegionalDeal, mapFeedItemsToArticles } from '../server/newsletter-filters.js';
import { RELEVANT_KEYWORDS } from '../shared/region-data.js';
import { getEditorialReviewCandidates, reviewEditorialCandidates, writeEditorialFeed } from '../build/editorial-review.js';
import { editorialVerdictFields, indexEditorialVerdicts, withCurrentEditorialVerdict } from './editorial-verdict.js';
import { WOODMONT_RUBRIC_VERSION, WOODMONT_SYSTEM_PROMPT, buildArticleUserPrompt } from './woodmont-rubric.js';
import { isOppositionLedDataCenterHeadline, isServiceCompanyAcquisition } from '../shared/editorial-headline.js';
import type { NormalizedItem } from '../types/index.js';

const article = (id: string, extra: Record<string, unknown> = {}): NormalizedItem => ({
    id, title: 'Industrial warehouse demand strengthens in New Jersey',
    description: 'A report measures industrial warehouse leasing and vacancy in New Jersey.',
    link: `https://rebusinessonline.com/synthetic-${id}`, source: 'Example Research', category: 'relevant',
    pubDate: '2026-10-21T10:00:00Z', _woodmontApprove: false, ...extra,
} as NormalizedItem);

async function main() {
    const google = 'https://news.google.com/rss/articles/CBMiX_ukZZ';
    const classify = (title: string, link=google) => classifyArticleWithRules(title, title, link, 'Google News RE-NJ Deals', 'industrial-news');
    const acquisition = 'Example adds Ramsey industrial building in 53,000 sq. ft. sale-leaseback deal - Real Estate NJ';
    assert.equal((await classify(acquisition)).category, 'transactions');
    assert.equal(isRegionalCrePersonnelMove(article('purchase',{title:acquisition,description:acquisition})),false);
    assert.equal(isRegionalCrePersonnelMove(article('hire',{title:'Example Realty adds Avery as director of industrial acquisitions in New Jersey'})),true);
    assert.equal((await classify('UK industrial warehouses sold for $50M')).category, 'excluded');
    assert.equal((await classify('Pennsylvania township sets public hearing on warehouse zoning')).category,'relevant');
    const packageTitle = 'Example secures new lease, renewal to fill 105,000 sq. ft. at Pennsauken Logistics Center - Real Estate NJ';
    const notice = 'East Fallowfield Sets Dec. 22 Hearing on Data Center Rules - MyChesCo';
    assert.equal(municipalHearing(notice),'East Fallowfield, Chester County, Pennsylvania.');
    assert.equal(municipalHearing(notice.replace('MyChesCo','Other News')),undefined);
    assert.equal(municipalHearing(notice.replace('MyChesCo','Montco.Today')),undefined);
    assert.equal(municipalHearing(notice.replace('Data Center','School')),undefined);
    assert.equal((await classifyArticleWithRules(notice,notice,google,'Google News Pennsylvania municipal hearings')).category,'relevant');
    const fromPublisher = (title:string, description=title) =>
        publisherLocation(article('regional',{title, description, link:google, category:'transactions'}));
    assert.equal(fromPublisher(acquisition),'Ramsey, Bergen County, New Jersey.');
    assert.equal(fromPublisher(packageTitle),'Pennsauken, Camden County, New Jersey.');
    assert.equal(fromPublisher(acquisition,'Tenant signed a 53,000 SF lease.'),undefined);
    assert.equal(fromPublisher('Example acquires warehouse in Edison - Real Estate NJ'),'Edison, Middlesex County, New Jersey.');
    assert.equal(fromPublisher('Ramsey-based buyer adds Texas industrial building - Real Estate NJ'),undefined);
    assert.equal(fromPublisher('Buyer adds industrial building in Ramsey, MN - Real Estate NJ'),undefined);
    assert.equal(fromPublisher('Example buys warehouse in Springfield - Real Estate NJ'),undefined);
    assert.equal(fromPublisher('Example buys warehouse in Edison - Other News'),undefined);
    assert.equal(finalGateBlockReason(article('event',{title:'Agency stages 200 SUVs in Doral warehouse for summit VIPs'}),'Relevant',new Set()),'non-story');
    assert.notEqual(finalGateBlockReason(article('event-deal',{title:'Agency leases Doral warehouse to park cars during summit'}),'Relevant',new Set()),'non-story');
    assert.equal((await classify(packageTitle, 'https://news.google.com/rss/articles/abc')).category,'transactions');
    // Property context is only used when supported by publisher and geography.
    const mixed = article('package',{category:'transactions',title:packageTitle,description:packageTitle,
        _woodmontApprove:null,summary:'Tenant signs 63,000 SF lease.'});
    assert.equal(applyTransactionFilter([mixed]).length,0);
    assert.equal(isRoutableRegionalDeal(mixed),true);
    assert.equal(applyTransactionFilter([{...mixed,description:'One 42,000 SF lease at the 105,000 SF facility.'}]).length,0);
    assert.equal(applyTransactionFilter([{...mixed,description:'Tenant signed a 63,000 SF lease.'}]).length,1);
    const local = article('local',{_woodmontApprove:null,pubDate:'2026-12-14T09:00:00Z'});
    const own = article('own',{_woodmontApprove:null,pubDate:'2026-12-12T12:00:00Z',
        title:'Woodmont Industrial Partners buys industrial warehouse in New Jersey for $22 million',category:'transactions'});
    assert.deepEqual(getEditorialReviewCandidates([local,own],Date.parse('2026-12-14T13:00Z')).map(a=>a.id),['own','local']);
    assert.equal(isServiceCompanyAcquisition({title:'Example Broker acquires data center equipment provider'}),true);
    assert.equal(isServiceCompanyAcquisition({title:'Example Broker expands data center footprint with $1B acquisition',
        description:'It purchased a firm that installs and services data center equipment.'}),true);
    assert.equal(isServiceCompanyAcquisition({title:'Equipment provider buys 120,000 SF industrial warehouse in Edison NJ'}),false);
    assert.equal(applyStrictFilter([article('unreviewed-services',{title:'Example Broker expands data center footprint with $1B acquisition',
        description:'It purchased a firm that installs and services data center equipment.',_woodmontApprove:null})],RELEVANT_KEYWORDS,'Relevant').length,0);
    for (const title of ['Residents spurn data center checks in Pennsylvania, calling them a bribe',
        'As Florida opposition grows, data center investment keeps flowing', 'County seeks data center moratorium']) {
        assert.equal(isOppositionLedDataCenterHeadline(title),true);
        assert.equal(applyStrictFilter([article('unreviewed-opposition',{title,_woodmontApprove:null})], RELEVANT_KEYWORDS,'Relevant').length,0);
    }
    for (const title of ['Developer opens a Pennsylvania data center despite opposition',
        'Data center investment rises nationwide', 'County data center ban overturned as construction begins',
        'New Jersey industrial outdoor storage zoning uncertainty']) assert.equal(isOppositionLedDataCenterHeadline(title),false);
    for (const label of ['Relevant', 'Relevant (backfill)', 'Relevant (deep)', 'Relevant (refill)', 'Relevant (deep-pd)', 'Reserve Relevant']) {
        assert.equal(applyStrictFilter([article(label)], RELEVANT_KEYWORDS, label).length, 0,
            `${label}: omitting diagnostics cannot bypass an explicit rejection`);
    }
    for (const verdict of [true, undefined, null]) {
        assert.equal(applyStrictFilter([article('eligible', { _woodmontApprove: verdict })], RELEVANT_KEYWORDS, 'Relevant').length, 1,
            'approved and unknown verdicts still pass the existing deterministic checks');
    }
    const deal = article('local-deal', { category: 'transactions',
        title: 'Example Tenant buys industrial warehouse in Edison, New Jersey for $10M' });
    assert.equal(isRoutableRegionalDeal(deal), false, 'router cannot revive an AI-rejected deal');
    assert.equal(isRoutableRegionalDeal({ ...deal, _woodmontApprove: true } as any), true,
        'a qualifying local deal remains routable when approved');
    assert.equal(isRoutableRegionalDeal({ ...deal, title:deal.title.replace('$10M','$4M'), _woodmontApprove:true } as any), false,
        'AI approval cannot override the sale floor');
    const people = article('person', { category: 'people',
        title: 'Jane Doe joins Example Brokerage in New Jersey as vice president of industrial acquisitions' });
    const availability = article('listing', { category: 'availabilities',
        title: '120,000 SF industrial warehouse available for lease in Edison NJ' });
    assert.equal(applyPeopleFilter([people]).length, 1, 'People retains its existing advisory policy');
    assert.equal(applyAvailabilityFilter([availability]).length, 1, 'Availability retains its existing advisory policy');

    const old = article('reconsider', { _predictedPublish: false, _woodmontRubricVersion: 'old',
        _woodmontClassifiedAt: '2026-10-20T10:00:00Z', _woodmontModel: 'old-model' });
    const overflow = article('overflow', { _predictedPublish: false, _predictedReason: 'CAP_OVERFLOW' });
    const candidates = getEditorialReviewCandidates([old, overflow, deal]);
    assert.deepEqual(new Set(candidates.map(a => a.id)), new Set(['reconsider', 'overflow', 'local-deal']),
        'rejected, capped and routed candidates are enrolled on deterministic evidence');
    assert.equal((old as any)._woodmontApprove, false, 'enrollment never clears the real stored rejection');
    const fresh = article('fresh-unreviewed', { _woodmontApprove: null, pubDate: '2026-11-12T21:00:00Z' });
    const older = article('older-unreviewed', { _woodmontApprove: undefined, pubDate: '2026-11-01T21:00:00Z' });
    assert.deepEqual(getEditorialReviewCandidates([old, older, overflow, fresh]).map(a => a.id).slice(0, 2),
        ['fresh-unreviewed', 'older-unreviewed'],
        'never-reviewed articles, freshest first, are reviewed before the legacy re-review backlog');
    const reserve = { ...article('reconsider'), ...editorialVerdictFields(old) };
    assert.equal((reserve as any)._woodmontRubricVersion, 'old', 'reserve copies preserve provenance');
    const current = { ...old, _woodmontApprove: false, _woodmontRubricVersion: WOODMONT_RUBRIC_VERSION } as any;
    const reconciled = withCurrentEditorialVerdict({ ...reserve, _woodmontApprove: true } as any, indexEditorialVerdicts([current]));
    assert.equal((reconciled as any)._woodmontApprove, false, 'an old reserve approval cannot hide the current feed rejection');
    assert.equal((reconciled as any)._woodmontRubricVersion, WOODMONT_RUBRIC_VERSION);

    const realFetch = globalThis.fetch;
    const keys = { GROQ_API_KEY: process.env.GROQ_API_KEY, CEREBRAS_API_KEY: process.env.CEREBRAS_API_KEY };
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'editorial-build-test-'));
    delete process.env.CEREBRAS_API_KEY;
    process.env.GROQ_API_KEY = 'synthetic-test-key';
    try {
        globalThis.fetch = async () => new Response(JSON.stringify({ choices: [{ message: { content: 'not a verdict' } }] }));
        await reviewEditorialCandidates([old], { maxConcurrent: 1, batchDelayMs: 0 });
        assert.equal((old as any)._woodmontApprove, false, 'malformed replies preserve the old rejection');
        assert.equal((old as any)._woodmontRubricVersion, 'old', 'failed calls never stamp the new version');
        globalThis.fetch = async (_url, init) => {
            const body = JSON.parse(String(init?.body));
            assert.equal(body.messages[0].content, WOODMONT_SYSTEM_PROMPT);
            assert.match(body.messages[1].content, /2026-10-22/);
            return new Response(JSON.stringify({ choices: [{ message: { content:
                JSON.stringify({ approve: true, reason: 'APPROVE: industrial market analysis', confidence: 90 }) } }] }));
        };
        const result = await reviewEditorialCandidates([old], { maxConcurrent: 1, batchDelayMs: 0, asOf: new Date('2026-10-22T12:00:20Z') });
        assert.equal(result.classified, 1);
        const destination = path.join(scratch, 'feed.json');
        writeEditorialFeed([old], destination);
        const stored = JSON.parse(fs.readFileSync(destination, 'utf8')).items[0];
        assert.equal(stored._woodmontApprove, true, 'the corrected verdict reaches the actual feed writer');
        assert.equal(stored._woodmontRubricVersion, WOODMONT_RUBRIC_VERSION);
        assert.ok(stored._woodmontModel && Number.isFinite(Date.parse(stored._woodmontClassifiedAt)));
        assert.equal(stored._predictedPublish, true, 'prediction is recomputed after the old rejection changes');
        const loaded = mapFeedItemsToArticles([stored])[0];
        assert.equal((loaded as any)._woodmontRubricVersion, WOODMONT_RUBRIC_VERSION, 'version survives the send-time reader');
        const stale = article('stale-model-approval', { pubDate: '2026-10-13T12:00:00Z' });
        const boundary = article('seven-day-control', { pubDate: '2026-10-15T00:00:00Z' });
        await reviewEditorialCandidates([stale, boundary], { maxConcurrent: 1, batchDelayMs: 0, asOf: new Date('2026-10-22T12:00:20Z') });
        assert.equal((stale as any)._woodmontApprove, true, 'editorial review preserves eligibility under the caller publication window');
        assert.equal((stale as any)._woodmontModelApprove, true, 'the raw model answer stays auditable');
        assert.equal((stale as any)._woodmontDateValidation, null);
        assert.equal((boundary as any)._woodmontApprove, true, 'selection retains control of publication windows');
        writeEditorialFeed([stale], destination);
        const dated = JSON.parse(fs.readFileSync(destination, 'utf8')).items[0];
        assert.equal(dated._woodmontDateValidation, null, 'no extra age override reaches the feed');
        assert.equal(dated._woodmontModelApprove, true);
    } finally {
        globalThis.fetch = realFetch;
        for (const [key, value] of Object.entries(keys)) {
            if (value === undefined) delete process.env[key]; else process.env[key] = value;
        }
        fs.rmSync(scratch, { recursive: true, force: true });
    }
    assert.match(buildArticleUserPrompt({ title: 'Data', url: 'https://example.test/story' }), /URL: https:\/\/example.test\/story/);
    console.log('PASS: Relevant enforcement, advisory controls, reconsideration, failed-call preservation and serialized rubric provenance');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
