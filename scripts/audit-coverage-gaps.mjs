/**
 * Read-only comparison of independently verified research leads to a pinned
 * newsletter feed, accepted history and logs. No fetching, grading or delivery.
 * The caller supplies event-specific headline aliases from source verification.
 * A missing log match is not proof the story was never fetched.
 *
 * Usage: node scripts/audit-coverage-gaps.mjs evidence.json
 * Evidence: { asOf, feed, sent, acceptedDates, leads, buildLog, sendLog }
 * Each lead: { label, section, source, publishedAt?, eventDate?, aliases:
 * [[required,title,terms], ...], inventory?: true }
 */
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const DAY = 86400000;
const normalize = s => String(s || '').normalize('NFKD').toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ').trim();
function matches(text, aliases) {
    const n = ' ' + normalize(text) + ' ';
    return aliases.some(group => group.length >= 2 && group.every(word => {
        const token = normalize(word);
        return token.length >= 3 && n.includes(' ' + token + ' ');
    }));
}
const day = iso => String(iso || '').slice(0, 10);
const etDay = date => new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit'
}).format(date);
export function auditCoverage({ asOf, feed, sent, acceptedDates, leads, buildLog = '', sendLog = '' }) {
    const instant = Date.parse(asOf);
    if (!Number.isFinite(instant) || !Array.isArray(feed?.items) || !Array.isArray(sent?.sent)
        || !Array.isArray(acceptedDates) || !Array.isArray(leads)) throw Error('Missing pinned audit inputs');
    const today = etDay(new Date(instant));
    const accepted = new Set(acceptedDates);
    const buildLines = buildLog.split('\n'), sendLines = sendLog.split('\n');
    return leads.map(lead => {
        if (!lead.label || !Array.isArray(lead.aliases) || !lead.aliases.length ||
            lead.aliases.some(group => !Array.isArray(group) || group.length < 2 ||
                group.some(x => normalize(x).length < 3))) throw Error('Provide event-specific match aliases');
        const find = text => matches(text, lead.aliases);
        const candidates = feed.items.filter(i => find(i.title));
        const history = sent.sent.filter(i => find(i.titleKey) && day(i.sentAt) <= today);
        const confirmed = history.filter(i => accepted.has(day(i.sentAt)));
        const before = lead.publishedAt ? Date.parse(lead.publishedAt) : NaN;
        // Date-only same-day publication cannot be established as pre-send.
        const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(lead.publishedAt || '');
        const dateUncertain = !Number.isFinite(before) || (dateOnly && day(lead.publishedAt) === today);
        const age = Number.isFinite(before) ? (instant-before)/DAY : null;
        const matchingSend = sendLines.filter(l => find(l));
        const duplicate = matchingSend.find(l => /cross-day (?:title )?dedup/i.test(l));
        const reject = buildLines.find(l => /EXCLUDED \(/.test(l) && find(l));
        const matchingBuild = buildLines.some(l => find(l));
        let status;
        if (confirmed.length) status = confirmed.some(i => day(i.sentAt) === today)
            ? 'matched_accepted_edition' : 'matched_accepted_history';
        else if (history.length) status = 'history_match_acceptance_unverified';
        else if (lead.inventory) status = 'current_inventory_only';
        else if (dateUncertain) status = 'publication_time_unverified';
        else if (age < 0) status = 'published_after_edition';
        else if (age > (lead.section === 'people' ? 30 : 14)) status = 'outside_publication_window';
        else if (duplicate) status = 'duplicate_gate_match_review';
        else if (candidates.some(i => i._woodmontApprove === false)) status = 'feed_editorial_rejection_review';
        else if (candidates.length) status = 'in_feed_selection_review';
        else if (reject) status = 'build_exclusion_logged';
        else if (matchingBuild) status = 'build_observed_missing_final_feed';
        else status = 'not_observed_in_feed_or_logs';
        return {
            label: lead.label, section: lead.section, source: lead.source, status,
            publishedAt: lead.publishedAt || null, eventDate: lead.eventDate || null,
            eventAgeDays: lead.eventDate && Number.isFinite(Date.parse(lead.eventDate))
                ? Math.floor((instant-Date.parse(lead.eventDate))/DAY) : null,
            feedMatches: candidates.map(i => ({ id: i.id, title: i.title, category: i.category,
                reason: i._predictedReason || null, editorial: i._woodmontReason || null })),
            historyMatches: history.map(i => ({ date: i.sentAt, title: i.titleKey,
                accepted: accepted.has(day(i.sentAt)) })),
            duplicateLogObserved: !!duplicate, buildExclusionObserved: !!reject, buildObserved: matchingBuild,
        };
    });
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    if (!process.argv[2]) throw Error('Usage: node scripts/audit-coverage-gaps.mjs evidence.json');
    console.log(JSON.stringify(auditCoverage(JSON.parse(readFileSync(process.argv[2], 'utf8'))), null, 2));
}
