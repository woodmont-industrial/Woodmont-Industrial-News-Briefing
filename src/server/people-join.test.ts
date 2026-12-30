import assert from 'node:assert/strict';
import { classifyArticle } from '../filter/classifier.js';
import { isAllowedLink } from '../feeds/link-validation.js';
import { buildIndustrialDrop } from '../build/industrial-gate.js';
import { applyPeopleFilter, reCategorizeRelevantAsPeople, qualifiesForPeopleRescue, isPersonnelJoin } from './newsletter-filters.js';

// =============================================================================
// "Joins" personnel detection (2026-10-20).
// A developer's "<Surname> joins <firm> as vice president of acquisitions" hire (2026-10-16) was
// rejected NO_PEOPLE_ACTION, so People stayed empty. Bare "joins" would also admit corporate
// stories ("<Company> joins tech firms' push …"), which the rescue paths already accepted via a
// title-level JOINS. "Joins" now counts only when a PERSON joins INTO A ROLE.
//
// Every case is asserted on EACH path separately — an OR across paths would let one path's
// pass hide another path's bug:
//   F = applyPeopleFilter (item already categorised people)
//   R = reCategorizeRelevantAsPeople (Relevant item relocated into People)
//   Q = qualifiesForPeopleRescue (post-backfill second rescue; also needs target region)
// All names are synthetic.
// =============================================================================

let pass = 0;
// Google News proxy URL, as the production item carried (an approved source for isTargetRegion).
const GN = 'https://news.google.com/rss/articles/x';
const item = (title: string, desc: string, category: string): any =>
    ({ title, description: desc, category, url: GN, link: GN });

function paths(title: string, desc: string) {
    return {
        F: applyPeopleFilter([item(title, desc, 'people')]).length > 0,
        R: reCategorizeRelevantAsPeople([item(title, desc, 'relevant')], [], []).people.length > 0,
        Q: qualifiesForPeopleRescue(item(title, desc, 'relevant')),
    };
}
function expectPaths(name: string, title: string, desc: string, want: { F: boolean; R: boolean; Q: boolean }) {
    const got = paths(title, desc);
    for (const p of ['F', 'R', 'Q'] as const) assert.equal(got[p], want[p], `${name} — path ${p}`);
    console.log(`✓ ${want.F || want.R || want.Q ? 'KEEP ' : 'BLOCK'} F=${got.F ? 1 : 0} R=${got.R ? 1 : 0} Q=${got.Q ? 1 : 0}  ${name}`);
    pass++;
}
const ALL = { F: true, R: true, Q: true };
const NONE = { F: false, R: false, Q: false };

// ---- A person joining INTO A ROLE: People on every path ----
const HIRE = 'Rosen joins Example Industrial Developers as vice president of acquisitions - Real Estate NJ';
expectPaths('VP-of-acquisitions hire, as stored in feed.json (title only)', HIRE, '', ALL);
expectPaths('VP-of-acquisitions hire with an enriched description', HIRE,
    'Example Industrial Developers, a New Jersey industrial developer, has hired Rosen to run acquisitions.', ALL);
expectPaths('joins NJ office as managing director',
    'Smith joins Sample Brokerage New Jersey office as managing director of industrial',
    'Smith will lead industrial warehouse brokerage in New Jersey.', ALL);
expectPaths('person joins a board',
    'Jane Doe joins New Jersey industrial developers association board',
    'The industrial development executive joins the board.', ALL);
// National move: People via F and R; the post-backfill rescue still requires target region.
expectPaths('role-before-verb national move (no target region)',
    'Movers: Former Sample Brokers vice chairman joins Example Advisory as vice chair of industrial and logistics occupier leasing',
    'The industrial broker moves to lead occupier leasing.', { F: true, R: true, Q: false });
// Bare "partner" appointment of a NAMED PERSON is ordinary hiring news (main accepted it everywhere).
expectPaths('named person joins a brokerage AS PARTNER',
    'Jane Doe joins a New Jersey industrial brokerage as partner',
    'Jane Doe joined the New Jersey industrial brokerage as a partner.', ALL);
// Role-before-verb with a NAME between role and verb.
expectPaths('role then name then joins',
    'Sample Brokers managing director Jane Doe joins New Jersey industrial brokerage',
    'Jane Doe will lead industrial warehouse brokerage in New Jersey.', ALL);

// Brokerage appointment announcements often use the noun "appointment of", not
// the verb "appoints". Keep the explicitly named person, not a firm's assignment.
expectPaths('named industrial brokerage appointment expressed as a noun',
    'Example Advisory bolsters industrial platform in South Florida with appointment of Jane Doe as Principal',
    '', ALL);
expectPaths('organisation appointed to a marketing assignment is not a personnel move',
    'New Jersey industrial owner confirms appointment of Example Realty as exclusive leasing broker',
    '', NONE);
expectPaths('named appointment must not gain post-backfill geographic eligibility',
    'Example Advisory bolsters industrial platform with appointment of Jane Doe as Principal',
    '', { F: true, R: true, Q: false });

// Exact Google News headline. Geography cannot be manufactured from the publisher name.
const CRE_PROXY = 'Avison Young Adds Milopoulos, Baena to Industrial TeamI - CRE-sources';
assert.equal(qualifiesForPeopleRescue(item(CRE_PROXY, '', 'relevant')), false);
expectPaths('abbreviated names with verified regional article evidence', CRE_PROXY,
    'The appointments are for South Florida industrial brokerage in Miami and Fort Lauderdale.', ALL);
assert.equal(qualifiesForPeopleRescue(item(CRE_PROXY, 'The new team works in Dallas, Texas.', 'relevant')), false);

// Original publisher RSS carries a stronger headline with the location and hiring action.
const CRE_DIRECT = 'Avison Young Expands South Florida Industrial Team With Three Key Hires';
const directUrl = 'https://cre-sources.com/avison-young-expands-south-florida-industrial-team-with-three-key-hires/';
const sourceName = 'CRE-sources South Florida industrial appointments';
const desc = 'Two incoming brokers completed significant sales in 2025, with industrial leasing and investment sales experience.';
expectPaths('publisher direct RSS headline', CRE_DIRECT, desc, ALL);
assert.ok(isAllowedLink(directUrl));
async function verifyPublisherRouting() {
    const direct = await classifyArticle(CRE_DIRECT, desc, directUrl, sourceName, 'industrial-news');
    assert.equal(direct.category, 'people'); assert.equal(direct.tier, 'A');
    assert.equal(buildIndustrialDrop({...item(CRE_DIRECT, desc, 'people'), link:directUrl,url:directUrl,source:sourceName},(CRE_DIRECT+' '+desc).toUpperCase()), null);
    for(const title of [
        'Avison Young adds Miami industrial warehouse to its portfolio',
        'Berger Lands Leasing Assignment at Lighthouse Industrial Park',
        'Cushman & Wakefield Adds CBRE Veterans to Retail Team',
        'Avison Young Expands Dallas Industrial Team With Three Key Hires',
        'Aviation Company Inks 56,000-SF Warehouse Lease In Medley',
        'Data Center Sector Tenant Inks 198,000-SF Miami Gardens Industrial Lease',
    ]) {
        assert.equal((await classifyArticle(title,'',directUrl,sourceName,'industrial-news')).tier,'C',title);
    }
    assert.equal((await classifyArticle(CRE_DIRECT,desc,'https://example.invalid/article',sourceName,'industrial-news')).tier,'C');
    console.log('PASS direct publisher routing and geographic/asset/mandate/older-deal controls.');

}

// ---- Corporate "joins": never People, on any path (all in NJ so region is not what blocks Q) ----
expectPaths('company joins an industry initiative (body says "joined")',
    "Examplecorp joins tech firms' push to standardize New Jersey data center development",
    'Examplecorp joined other technology companies in an industry initiative to standardize data center development in New Jersey.', NONE);
expectPaths('company joins a venture AS OPERATING PARTNER',
    'Example Industrial Capital joins New Jersey warehouse venture as operating partner',
    'The joint venture will develop an industrial warehouse in New Jersey.', NONE);
expectPaths('FORMER TENANT joins a coalition',
    'Former warehouse tenant joins New Jersey industrial coalition',
    'The coalition of New Jersey industrial occupiers now has a new member.', NONE);
expectPaths('company joins an advisory BOARD',
    'Example Logistics joins New Jersey industrial advisory board',
    'The New Jersey industrial advisory board now includes a logistics operator.', NONE);
expectPaths('company joins a coalition',
    'Sampleco joins coalition to electrify New Jersey warehouse truck fleets',
    'Sampleco joined a coalition of logistics firms to expand charging at New Jersey industrial warehouses.', NONE);
expectPaths('investor joins a venture',
    'Example Equity joins Sample Industrial Partners in Lehigh Valley warehouse venture',
    'The joint venture will develop an industrial warehouse in the Lehigh Valley, Pennsylvania.', NONE);
expectPaths('tenant joins a park',
    'Exampleco joins tenants at Edison logistics park as anchor occupant',
    'The industrial park in Edison, New Jersey, now has a warehouse tenant.', NONE);
// A role word BEFORE the verb must not skip the organisation check on the joiner itself.
expectPaths('role word before a COMPANY joiner ("Mortgage broker … Realty joins")',
    'Mortgage broker Example Realty joins New Jersey industrial coalition',
    'The New Jersey industrial coalition now has a mortgage brokerage member.', NONE);
// Bare "partner" with a one-word, non-name joiner stays corporate.
expectPaths('single-word company joins a venture AS PARTNER',
    'Examplecorp joins New Jersey warehouse venture as partner',
    'The joint venture will develop an industrial warehouse in New Jersey.', NONE);

// ---- The title-only helper itself ----
const helper: Array<[string, boolean]> = [
    [HIRE, true],
    ['Movers: Former Sample Brokers vice chairman joins Example Advisory', true],
    ["Examplecorp joins tech firms' push to standardize data center development", false],
    ['Example Industrial Capital joins New Jersey warehouse venture as operating partner', false],
    ['Former warehouse tenant joins New Jersey industrial coalition', false],
    ['Example Logistics joins New Jersey industrial advisory board', false],
    ['Investment manager Samplefund joins push for warehouse decarbonization', false],
    ['Mortgage broker Example Realty joins New Jersey industrial coalition', false],
    ['Jane Doe joins a New Jersey industrial brokerage as partner', true],
    ['Examplecorp joins New Jersey warehouse venture as partner', false],
    ['Sample Brokers managing director Jane Doe joins New Jersey industrial brokerage', true],
];
for (const [t, want] of helper) { assert.equal(isPersonnelJoin(t), want, `isPersonnelJoin: ${t}`); pass++; }
console.log(`✓ isPersonnelJoin: ${helper.length} title cases`);

verifyPublisherRouting().then(() => console.log(`\nAll people-join tests passed (${pass} checks).`)).catch(error => { console.error(error); process.exitCode = 1; });
