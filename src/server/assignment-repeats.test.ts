import assert from 'node:assert/strict';
import { applyPeopleFilter, isRegionalCrePersonnelMove, qualifiesForPeopleRescue, finalGateBlockReason, reCategorizeRelevantAsPeople } from './newsletter-filters.js';
import { subjectFacilitySignature } from '../shared/url-utils.js';
import { buildWorkBriefing } from './newsletter-work.js';
for (const title of [
    'Example International hired to market building in Edison, NJ',
    'Example Associates tapped to market industrial park in Edison NJ',
    'Example Realty retained to lease warehouse in Newark NJ',
]) {
    const item: any = { title, description:'Industrial leasing brokerage in New Jersey', category:'people' };
    assert.equal(isRegionalCrePersonnelMove(item),false);
    assert.equal(qualifiesForPeopleRescue(item),false);
    assert.equal(applyPeopleFilter([item]).length,0);
    assert.equal(reCategorizeRelevantAsPeople([item],[]).people.length,0);
    assert.equal(finalGateBlockReason(item,'People',new Set()),'non-story');
}
const move: any = { title:'Taylor joins industrial brokerage as VP in Edison NJ',description:'Industrial broker in New Jersey' };
assert.ok(isRegionalCrePersonnelMove(move));
assert.equal(subjectFacilitySignature('News | Wholesale tire distributor acquires Orlando-area warehouse for expansion - Example'),null);
const headline = 'Example Logistics opens Tampa warehouse in Florida';
assert.ok(subjectFacilitySignature(headline));
assert.equal(subjectFacilitySignature('News | '+headline+' - Example'),subjectFacilitySignature(headline));
const title = 'Example Realty’s Taylor, Jones promoted to director';
const html = buildWorkBriefing([],[],[],[{title,description:'Example Realty promoted Taylor, Jones to director.',link:'https://example.invalid/story',category:'people'} as any],'Monday');
assert.ok(html.includes(title) && !html.includes('promoted Taylor, Jones'));
