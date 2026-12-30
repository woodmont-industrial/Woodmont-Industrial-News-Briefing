import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { auditCoverage } from './audit-coverage-gaps.mjs';

const lead = { label: 'Example brokerage appointment', section: 'people', source: 'https://example.invalid/announcement',
    publishedAt: '2026-12-05', aliases: [['example brokerage', 'jane doe']] };
const base = { asOf: '2026-12-30T13:15:35Z', feed: {items: []}, sent:{sent:[]},
    acceptedDates:[], leads:[lead] };
const status = patch => auditCoverage({...base,...patch})[0].status;
assert.equal(status({}), 'not_observed_in_feed_or_logs');
assert.equal(status({leads:[{...lead,section:'transactions'}]}), 'outside_publication_window');
assert.equal(status({leads:[{...lead,publishedAt:'2026-12-30'}]}), 'publication_time_unverified');
assert.equal(status({leads:[{...lead,publishedAt:'2026-12-30T14:00:00Z'}]}), 'published_after_edition');
assert.equal(status({leads:[{...lead,inventory:true,publishedAt:null}]}), 'current_inventory_only');
const old = {titleKey:'Jane Doe joins Example Brokerage',sentAt:'2026-12-12'};
assert.equal(status({sent:{sent:[old]}}), 'history_match_acceptance_unverified');
assert.equal(status({sent:{sent:[old]},acceptedDates:['2026-12-12']}), 'matched_accepted_history');
assert.equal(status({sent:{sent:[{...old,sentAt:'2026-12-30'}]},acceptedDates:['2026-12-30']}), 'matched_accepted_edition');
assert.equal(status({sendLog:'Cross-day dedup: "Jane Doe joins Example Brokerage" matches sent signature'}), 'duplicate_gate_match_review');
assert.equal(status({buildLog:'EXCLUDED (non-industrial): Jane Doe joins Example Brokerage'}), 'build_exclusion_logged');
assert.equal(status({buildLog:'title: Jane Doe joins Example Brokerage'}), 'build_observed_missing_final_feed');
assert.equal(status({feed:{items:[{title:'Jane Doe joins Example Brokerage',_woodmontApprove:false}]}}), 'feed_editorial_rejection_review');
assert.equal(status({feed:{items:[{title:'Jane Doe joins Example Brokerage',_woodmontApprove:true}]}}), 'in_feed_selection_review');
assert.equal(status({sent:{sent:[{...old,titleKey:'Jane Doe joins Different Brokerage'}]},acceptedDates:['2026-12-12']}), 'not_observed_in_feed_or_logs');
assert.throws(()=>status({leads:[{...lead,aliases:[['warehouse']]}]}),/event-specific/);
const feeds = JSON.parse(readFileSync(new URL('../src/feeds/feeds.json', import.meta.url)));
for (const name of ['Google News South Florida CRE-sources industrial','Google News Central Florida CRE-sources industrial','Google News Avison Young regional industrial announcements']) {
    const matching = feeds.filter(f=>f.name===name);
    assert.equal(matching.length,1,name);
    const f = matching[0], u = new URL(f.url);
    assert.equal(f.enabled,true);
    assert.equal(u.hostname,'news.google.com');
    assert.match(u.searchParams.get('q'),/site:.*when:30d/);
    assert.equal(f.type,'industrial-news');
}
console.log('PASS: 15 gap-diagnosis assertions and 3 source configurations; no network or delivery.');
