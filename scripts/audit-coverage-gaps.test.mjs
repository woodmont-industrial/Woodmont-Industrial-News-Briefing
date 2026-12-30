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

const matching = feeds.filter(f=>f.name==='CRE-sources South Florida industrial appointments');
assert.equal(matching.length,1);
const f=matching[0];
assert.equal(f.enabled,true);
assert.equal(f.url,'https://cre-sources.com/feed/');
assert.equal(f.publicOnly,true);
assert.equal(f.region,'US');
assert.equal(f.type,'industrial-news');
console.log('PASS: gap-diagnosis and direct publisher source configuration; no network or delivery.');
