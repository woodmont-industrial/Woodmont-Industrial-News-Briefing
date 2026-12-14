import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { extractCrossDayDedupSignatures, sentSignatureNeedsConfirmation, crossDayRepeatConfirmed } from '../shared/url-utils.js';
import { normalizeTitleKey, loadSentSignatureTitleKeys } from './newsletter-filters.js';

// Company names are synthetic; the headline shapes, towns and sizes are the ones from the
// December 7 build, where a Lyndhurst/Edison lease package was blocked as a repeat of a
// different Carteret lease sent November 9.
const lyndhurstEdison = 'Example Partners completes Lyndhurst, Edison industrial leases totaling 93,000 sq. ft. - Real Estate NJ';
const carteretSent = normalizeTitleKey('Example moving firm takes 94,000 sq ft at new Example Logistics warehouse in Carteret - Real Estate NJ');

const sigs = (title: string) => extractCrossDayDedupSignatures(title, '');
const shared = sigs(lyndhurstEdison).filter(s => sigs('Example moving firm takes 94,000 sq ft at new Example Logistics warehouse in Carteret').includes(s));
assert.deepEqual(shared, ['9sf_0m_0ac_nj-central'], 'the two leases share only a size band and a region');
assert.equal(sentSignatureNeedsConfirmation(shared[0]), true, 'a size band and region only nominate a sent story');

// 1. Different towns, different deal: the Lyndhurst/Edison leases survive the Carteret match
assert.equal(crossDayRepeatConfirmed(lyndhurstEdison, carteretSent), false,
    'a 93,000 SF Lyndhurst/Edison package is not the 94,000 SF Carteret lease');

// 2. Two publishers covering the same lease package still collapse
const otherPublisher = normalizeTitleKey('Example Partners lands 93,000 SF of industrial leases in Lyndhurst and Edison - NJBIZ');
assert.deepEqual(sigs(lyndhurstEdison).filter(s => sigs('Example Partners lands 93,000 SF of industrial leases in Lyndhurst and Edison').includes(s)),
    ['9sf_0m_0ac_nj-central'], 'the second publisher produces the same signature');
assert.equal(crossDayRepeatConfirmed(lyndhurstEdison, otherPublisher), true, 'same parties, same size, same towns');

// The evidence rules, one at a time
const confirmed = (title: string, sent: string) => crossDayRepeatConfirmed(title, normalizeTitleKey(sent));
assert.equal(confirmed('Example Holdings buys 95,000 SF Edison warehouse', 'Other Buyer signs 96,500 SF lease in Edison'), false,
    'a shared town alone is not the same deal, and a sale is not a lease');
assert.equal(confirmed('Example Holdings leases warehouse in Edison to food distributor', 'Other Tenant signs lease at Edison warehouse'), false,
    'a shared town and deal type with no agreeing figure or party is not the same deal');
assert.equal(confirmed('Example Holdings leases 52,000 SF in Edison', 'Other Tenant takes 52,000 SF at Edison warehouse'), true,
    'same town with an agreeing size is the same property');
assert.equal(confirmed('Tenant signs lease at 300 Example Drive in Edison', 'Example Partners completes lease at 300 Example Drive'), true,
    'the same street address is the same property');
assert.equal(confirmed('Example Partners signs 52,000 SF lease in Edison', 'Example Partners signs 81,000 SF lease in Edison'), false,
    'the same parties with a conflicting size are two deals');
assert.equal(confirmed('Example Partners signs 52,000 SF lease', 'Example Partners lands 52,000-square-foot lease'), true,
    'the same parties with an agreeing size are one deal');
assert.equal(confirmed('Example Partners signs 52,000 SF lease in Edison', 'Example Partners signs 52,000 SF lease in Kearny'), false,
    'different towns are different properties');

// The confirming headlines come from sent-state, inside the sent-memory window
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xday-'));
const today = new Date().toISOString().slice(0, 10);
fs.writeFileSync(path.join(tmp, 'sent-articles.json'), JSON.stringify({ sent: [
    { id: 'a', sentAt: today, titleKey: carteretSent, sigs: ['9sf_0m_0ac_nj-central'] },
    { id: 'b', sentAt: '2020-01-01', titleKey: 'old story', sigs: ['9sf_0m_0ac_nj-central'] },
] }));
const byKey = loadSentSignatureTitleKeys(tmp);
assert.deepEqual(byKey.get('9sf_0m_0ac_nj-central'), [carteretSent], 'only headlines inside the memory window');
fs.rmSync(tmp, { recursive: true, force: true });

console.log('PASS: cross-day signature matches need the same property, parties or story');

import { confirmedSignature } from '../shared/url-utils.js';
const statePolicy = 'Pennsylvania lawmakers introduce data center zoning legislation';
const rewrite = 'New PA bill would limit development of data centers';
const hearing = 'Spring Township sets hearing on data center ordinance in Pennsylvania';
const policyKey = (t: string) => sigs(t).find(s => s.startsWith('dcpolicy_'))!;
assert.equal(policyKey(statePolicy), 'dcpolicy_pa');
assert.equal(policyKey(rewrite), policyKey(statePolicy));
assert.ok(confirmedSignature('dcpolicy_pa', rewrite, ['pennsylvania proposal ties data center zoning to grid access']));
assert.ok(confirmedSignature(policyKey(rewrite), rewrite, [normalizeTitleKey(statePolicy)]));
assert.ok(!confirmedSignature('dcpolicy_pa', 'PA HB 100 data center zoning bill', ['pa house bill 101 on data center zoning']));
assert.ok(confirmedSignature('dcpolicy_pa', 'PA HB 100 data center zoning bill', ['pa house bill 100 on data center zoning']));
assert.equal(policyKey(hearing), 'dcpolicy_pa_spring-township');
assert.notEqual(policyKey(hearing), policyKey(statePolicy));
assert.notEqual(policyKey(hearing), policyKey(hearing.replace('Spring', 'Upper Allen')));
assert.ok(!confirmedSignature('dcpolicy_pa', statePolicy, ['a data center district approved in pennsylvania town']));
