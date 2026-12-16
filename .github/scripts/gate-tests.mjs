// Tests for the inline actions/github-script gate logic in send-only.yml and
// newsletter-watchdog.yml. Rather than duplicating the logic here (which would
// drift), this harness EXTRACTS the real `script: |` blocks from the YAML and
// executes them against mocks with a frozen clock — the code under test is the
// exact text GitHub will run.
//
// Run:  node .github/scripts/gate-tests.mjs
//
// Covers (2026-08-31 production-safety patch):
//   - delivery floor (8:15 AM America/New_York) on schedule + workflow_run
//   - weekend gate on automated triggers
//   - workflow_dispatch (human) bypasses every automated gate
//   - repository_dispatch is confined to Mon-Fri inside a 8:15-10:00 AM ET window
//   - freshness: an automated send HOLDs without today's successful build receipt
//   - force_send bypasses everything
//   - dedup via lastSendDate (all-backfill sends) and legacy per-entry sentAt
//   - DST correctness: same gates hold in EDT (UTC-4) and EST (UTC-5)
//   - watchdog: auto-dispatch fires only when unsent AND >=8:30 ET AND weekday
import * as fs from 'node:fs';
import * as path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
let pass = 0;
const check = (name, cond) => { assert.ok(cond, name); console.log(`✓ ${name}`); pass++; };

// ---- extract a `script: |` block from a workflow file ------------------------------
function extractScript(file, occurrence = 0) {
    const lines = fs.readFileSync(path.join(repoRoot, file), 'utf-8').split(/\r?\n/);
    let found = -1;
    for (let i = 0, seen = 0; i < lines.length; i++) {
        if (/^\s*script: \|\s*$/.test(lines[i])) {
            if (seen === occurrence) { found = i; break; }
            seen++;
        }
    }
    assert.notEqual(found, -1, `script block #${occurrence} in ${file}`);
    const bodyIndent = lines[found + 1].match(/^\s*/)[0].length;
    const body = [];
    for (let i = found + 1; i < lines.length; i++) {
        if (lines[i].trim() === '') { body.push(''); continue; }
        const indent = lines[i].match(/^\s*/)[0].length;
        if (indent < bodyIndent) break;
        body.push(lines[i].slice(bodyIndent));
    }
    return body.join('\n');
}

// ---- mock harness ------------------------------------------------------------------
function frozenDateClass(iso) {
    const FROZEN = new Date(iso).getTime();
    return class FrozenDate extends Date {
        constructor(...args) { args.length === 0 ? super(FROZEN) : super(...args); }
        static now() { return FROZEN; }
    };
}

async function runScript(script, { nowUtc, eventName, forceSend = 'false', requireFresh = 'false', sentFile, receiptFile, inProgress = false, issues = [], failDispatch = false, historyErrors = 0, payload = {}, failLookup = false, failMarker = false }) {
    // The send gate reads TWO files: docs/build-receipt.json (freshness) and
    // docs/sent-articles.json (dedup). Tests predating the freshness gate assert
    // floor/weekend/dedup behaviour, so they get a receipt dated to the frozen
    // clock by default; freshness tests override `receiptFile` explicitly
    // (null simulates a missing receipt).
    const _ny = new Date(new Date(nowUtc).toLocaleString('en-US', { timeZone: 'America/New_York' }));
    const _pad = (n) => String(n).padStart(2, '0');
    const receipt = receiptFile === undefined ? {
        buildDate: `${_ny.getFullYear()}-${_pad(_ny.getMonth() + 1)}-${_pad(_ny.getDate())}`,
        completedAt: nowUtc, trigger: 'repository_dispatch', runId: '1', success: true,
    } : receiptFile;
    const rendered = script.replaceAll('${{ inputs.force_send }}', forceSend)
        .replaceAll('${{ inputs.require_fresh_build }}', requireFresh);
    const dispatches = [];
    const repoDispatches = [];
    let historyReads = 0;
    const delays = [], failures = [];
    const issueLog = { created: [], comments: [], closed: [] };
    const openIssues = issues.map(i => ({ comments: [], ...i, comments: [...(i.comments || [])] }));
    const core = {
        outputs: {}, notices: [], warnings: [],
        setFailed(m) { failures.push(m); },
        setOutput(k, v) { this.outputs[k] = v; },
        notice(m) { this.notices.push(m); },
        warning(m) { this.warnings.push(m); },
    };
    const github = {
        async paginate(fn, args) { return (await fn(args)).data; },
        rest: {
            repos: {
                async getContent(args) {
                    if (args.path === 'docs/sent-articles.json' && ++historyReads <= historyErrors) throw new Error('503');
                    const payload = String((args && args.path) || '').includes('build-receipt') ? receipt : sentFile;
                    if (payload === undefined || payload === null) { const e = new Error('Not Found'); e.status = 404; throw e; }
                    return { data: { content: Buffer.from(JSON.stringify(payload)).toString('base64') } };
                },
                async createDispatchEvent(args) { if (failDispatch) throw new Error('403'); repoDispatches.push(args); },
            },
            issues: {
                async listForRepo(args) { if (failLookup) throw new Error('issue lookup failed'); return { data: args.state === 'all' ? openIssues : openIssues.filter(i => i.state !== 'closed') }; },
                async create(args) { if (failMarker) throw new Error('reservation failed'); const i = { number: openIssues.length + 1, title: args.title, body: args.body, comments: [] }; openIssues.push(i); issueLog.created.push(args); return { data: i }; },
                async createComment(args) { const i = openIssues.find(x => x.number === args.issue_number); i.comments.push({ body: args.body }); issueLog.comments.push(args); },
                async listComments(args) { return { data: openIssues.find(x => x.number === args.issue_number).comments }; },
                async update(args) { const i = openIssues.find(x => x.number === args.issue_number); i.state = args.state; issueLog.closed.push(args.issue_number); },
            },
            actions: {
                async listWorkflowRuns() {
                    return { data: { workflow_runs: inProgress ? [{ status: 'in_progress' }] : [] } };
                },
                async createWorkflowDispatch(args) { dispatches.push(args); },
            },
        },
    };
    const context = { eventName, payload, repo: { owner: 'woodmont-industrial', repo: 'test' } };
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
    const fn = new AsyncFunction('context', 'core', 'github', 'Date', 'console', 'setTimeout', rendered);
    const quietConsole = { log: () => {} };
    await fn(context, core, github, frozenDateClass(nowUtc), quietConsole, (resolve, delay) => { delays.push(delay); resolve(); });
    return { skip: core.outputs.skip, historyReads, failures, delays, dispatches, repoDispatches, issueLog, openIssues, notices: core.notices, warnings: core.warnings };
}

const sendGate = extractScript('.github/workflows/send-only.yml', 0);
const watchdog = extractScript('.github/workflows/newsletter-watchdog.yml', 0);

// Clock fixtures. EDT = UTC-4 (Aug), EST = UTC-5 (Dec). All Mondays unless noted.
const MON_9AM_EDT   = '2026-08-31T13:00:00Z'; // 9:00 AM ET — inside window
const MON_6AM_EDT   = '2026-08-31T10:00:00Z'; // 6:00 AM ET — before floor
const MON_650AM_EDT = '2026-08-31T10:50:00Z'; // 6:50 AM ET — the OLD 10:30 UTC gate PASSED here (early send); floor must block
const SAT_9AM_EDT   = '2026-09-05T13:00:00Z'; // Saturday
const MON_710AM_EST = '2026-12-07T12:10:00Z'; // 7:10 AM EST (winter) — before floor
const MON_815AM_EST = '2026-12-07T13:15:00Z'; // 8:15 AM EST — past 8:15 floor
const MON_635AM_EST = '2026-12-07T11:35:00Z'; // 6:35 AM EST — winter drift of the 11:30 UTC watchdog cron
const MON_9AM_EST   = '2026-12-07T14:00:00Z'; // 9:00 AM EST

const EMPTY = { sent: [] };
const todayOf = (iso) => iso.split('T')[0];

// Run the actual embedded send gate with a frozen clock and no network.
{
    const morning = { nowUtc: MON_815AM_EST, eventName: 'repository_dispatch', sentFile: EMPTY };
    const backup = { ...morning, nowUtc: MON_9AM_EST };
    const good = { success: true, buildDate: '2026-12-07', runId: '42', coverageRetry: true, coverage: {status:'ok'} };
    const bad = { ...good, coverageRetry:false, coverage:{ status:'degraded' } };
    const sentFile = { sent: [], lastSendDate: good.buildDate };
    for (const receiptFile of [null, {...good, buildDate:'2026-12-06'}, {...good, success:false}]) {
        const held = await runScript(sendGate, { ...morning, receiptFile });
        check('absent, stale or failed build holds and requests one guarded build',
            held.skip === 'true' && held.repoDispatches.length === 1 &&
            held.repoDispatches[0].event_type === 'build-feed' && held.repoDispatches[0].client_payload.coverage_retry &&
            held.issueLog.created.length === 1);
        const second = await runScript(sendGate, { ...backup, receiptFile, issues:held.openIssues });
        check('backup with pending recovery cannot request it again', second.skip === 'true' && !second.repoDispatches.length);
    }
    const first = await runScript(sendGate, { ...morning, receiptFile:null });
    // Bridge the send gate to the real pipeline callback and back. Only
    // the GitHub API is simulated, including its persisted receipt.
    const callback = extractScript('.github/workflows/newsletter-pipeline.yml', 2);
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
    const requests = [];
    await new AsyncFunction('context', 'core', 'github', callback)(
        {runId:42, repo:{}}, {warning:assert.fail}, {rest:{repos:{
            getContent: async () => ({data:{content:Buffer.from(JSON.stringify(good)).toString('base64')}}),
            createDispatchEvent: async d => requests.push(d),
        }}});
    check('pipeline requests one normal send after recovery', requests.length === 1 &&
        requests[0].event_type === 'send-newsletter' && requests[0].client_payload.recovered_build_id === '42');
    const recovered = await runScript(sendGate, { ...backup, receiptFile:good, issues:first.openIssues,
        payload:requests[0] });
    check('healthy retry returns through gate and resolves missing-receipt alert',
        recovered.skip === 'false' && recovered.issueLog.closed.length === 1 && !recovered.repoDispatches.length);
    const after = await runScript(sendGate, { ...backup, receiptFile:good, sentFile, issues: recovered.openIssues });
    check('backup after recovery cannot send twice', after.skip === 'true' && !after.repoDispatches.length);
    const closed = await runScript(sendGate, { ...backup, receiptFile:null, issues:recovered.openIssues });
    check('closing the alert cannot cause another dispatch', closed.skip === 'true' && !closed.repoDispatches.length);
    const lost = await runScript(sendGate, { ...backup, receiptFile:null, payload:{client_payload:{recovered_build_id:'42'}} });
    check('a callback missing its receipt cannot loop', lost.skip === 'true' && !lost.repoDispatches.length);
    for (const receiptFile of [null, bad, good]) {
        const blocked = await runScript(sendGate, { ...backup, receiptFile, historyErrors:4 });
        check('unknown history stops all delivery and rebuild paths',
            blocked.historyReads === 4 && blocked.delays.join() === '1000,2000,4000' &&
            blocked.failures.length === 1 && blocked.skip === 'true' && !blocked.repoDispatches.length);
        const duplicate = await runScript(sendGate, { ...backup, receiptFile, historyErrors:3, sentFile });
        check('retry discovers a send even with no new entries', duplicate.skip === 'true' &&
            duplicate.historyReads === 4 && !duplicate.repoDispatches.length && !duplicate.failures.length);
    }
    const transient = await runScript(sendGate, { ...backup, historyErrors:2, receiptFile:good });
    check('transient outage resolves and unsent edition can proceed', transient.historyReads === 3 && transient.skip === 'false');
    for (const state of [{}, {sent:'bad'}, {sent:[{}]}, {sent:[],lastSendDate:'2026-02-30'}]) {
        const invalid = await runScript(sendGate, { ...backup, sentFile:state });
        check('malformed history never authorizes delivery', invalid.skip === 'true' && invalid.failures.length === 1);
    }
    for (const failure of [{failLookup:true}, {failMarker:true}]) {
        await assert.rejects(runScript(sendGate, {...backup, receiptFile:null, ...failure}), /failed/);
    }
    for (const nowUtc of [MON_710AM_EST, SAT_9AM_EDT, '2026-12-25T14:00:00Z', '2026-12-07T15:01:00Z']) {
        const outside = await runScript(sendGate, {...morning, nowUtc, receiptFile:null});
        check('no recovery on a holiday, weekend or outside the window', outside.skip === 'true' && !outside.repoDispatches.length);
    }
    const denied = await runScript(sendGate, {...morning, receiptFile:null, failDispatch:true});
    const delayed = await runScript(sendGate, {...backup, receiptFile:null, issues:denied.openIssues});
    check('unconfirmed dispatch leaves a reservation and reports failure', denied.skip === 'true' &&
        denied.failures.length === 1 && delayed.skip === 'true' && !delayed.repoDispatches.length);
}

// ================= send-only.yml gate =================
{
    // Happy path
    let r = await runScript(sendGate, { nowUtc: MON_9AM_EDT, eventName: 'schedule', sentFile: EMPTY });
    check('schedule Mon 9:00 EDT, unsent -> proceeds', r.skip === 'false');

    // Delivery floor — negative tests
    r = await runScript(sendGate, { nowUtc: MON_6AM_EDT, eventName: 'schedule', sentFile: EMPTY });
    check('schedule Mon 6:00 EDT -> floor skips (old code had NO gate on this path)', r.skip === 'true');
    r = await runScript(sendGate, { nowUtc: MON_650AM_EDT, eventName: 'workflow_run', sentFile: EMPTY });
    check('workflow_run Mon 6:50 EDT -> floor skips (old 10:30 UTC gate sent 40 min early here)', r.skip === 'true');
    r = await runScript(sendGate, { nowUtc: MON_9AM_EDT, eventName: 'workflow_run', sentFile: EMPTY });
    check('workflow_run Mon 9:00 EDT, unsent -> recovery proceeds', r.skip === 'false');

    // Weekend gate
    r = await runScript(sendGate, { nowUtc: SAT_9AM_EDT, eventName: 'schedule', sentFile: EMPTY });
    check('schedule Saturday -> weekend skips', r.skip === 'true');
    r = await runScript(sendGate, { nowUtc: SAT_9AM_EDT, eventName: 'workflow_run', sentFile: EMPTY });
    check('workflow_run Saturday (stray manual build) -> weekend skips', r.skip === 'true');

    // Deliberate triggers bypass the floor but not dedup
    r = await runScript(sendGate, { nowUtc: MON_6AM_EDT, eventName: 'repository_dispatch', sentFile: EMPTY });
    // 2026-09-28 review: repository_dispatch used to bypass the floor entirely.
    // It now respects a 8:15-10:00 AM ET window, so a scheduler misconfigured to
    // fire at 6:00 holds instead of mailing early.
    check('repository_dispatch Mon 6:00 EDT -> outside delivery window, holds', r.skip === 'true');
    r = await runScript(sendGate, { nowUtc: MON_6AM_EDT, eventName: 'workflow_dispatch', sentFile: EMPTY });
    check('workflow_dispatch Mon 6:00 EDT (human) -> floor NOT applied', r.skip === 'false');
    r = await runScript(sendGate, {
        nowUtc: MON_9AM_EDT, eventName: 'repository_dispatch',
        sentFile: { sent: [], lastSendDate: todayOf(MON_9AM_EDT) },
    });
    check('repository_dispatch when already sent -> dedup still skips', r.skip === 'true');

    // Dedup: duplicate-send regression (audit finding 3)
    r = await runScript(sendGate, {
        nowUtc: MON_9AM_EDT, eventName: 'schedule',
        sentFile: { sent: [{ id: 'old', sentAt: '2026-08-14' }], lastSendDate: todayOf(MON_9AM_EDT) },
    });
    check('all-backfill send recorded only via lastSendDate -> skips (old guard was blind, re-sent)', r.skip === 'true');
    r = await runScript(sendGate, {
        nowUtc: MON_9AM_EDT, eventName: 'schedule',
        sentFile: { sent: [{ id: 'a', sentAt: todayOf(MON_9AM_EDT) }] },
    });
    check('legacy file: per-entry sentAt === today still skips (backward compatible)', r.skip === 'true');

    // force_send bypasses everything
    r = await runScript(sendGate, {
        nowUtc: SAT_9AM_EDT, eventName: 'workflow_dispatch', forceSend: 'true',
        sentFile: { sent: [], lastSendDate: todayOf(SAT_9AM_EDT) },
    });
    check('force_send bypasses dedup (and floor/weekend do not apply to dispatch)', r.skip === 'false');

    // Missing history cannot authorize a send.
    r = await runScript(sendGate, { nowUtc: MON_9AM_EDT, eventName: 'schedule', sentFile: undefined });
    check('missing send history holds after three retries', r.skip === 'true' && r.historyReads === 4 && r.failures.length === 1);

    // DST: identical ET semantics in winter
    r = await runScript(sendGate, { nowUtc: MON_710AM_EST, eventName: 'schedule', sentFile: EMPTY });
    check('EST winter: schedule Mon 7:10 AM ET -> floor skips', r.skip === 'true');
    r = await runScript(sendGate, { nowUtc: MON_815AM_EST, eventName: 'schedule', sentFile: EMPTY });
    check('EST winter: schedule Mon 8:15 AM ET -> proceeds (floor is wall-clock, not UTC)', r.skip === 'false');

    // Watchdog dispatches arrive as workflow_dispatch but must keep the freshness hold
    const STALE = { buildDate: '2026-08-28', completedAt: '2026-08-28T11:20:00Z', trigger: 'repository_dispatch', runId: '9', success: true };
    r = await runScript(sendGate, { nowUtc: MON_9AM_EDT, eventName: 'workflow_dispatch', requireFresh: 'true', sentFile: EMPTY, receiptFile: STALE });
    check('watchdog-style dispatch with a stale receipt -> HOLDs', r.skip === 'true');
    r = await runScript(sendGate, { nowUtc: MON_9AM_EDT, eventName: 'workflow_dispatch', requireFresh: 'true', sentFile: EMPTY, receiptFile: null });
    check('watchdog-style dispatch with no receipt -> HOLDs', r.skip === 'true');
    r = await runScript(sendGate, { nowUtc: MON_9AM_EDT, eventName: 'workflow_dispatch', requireFresh: 'true', sentFile: EMPTY });
    check('watchdog-style dispatch with today\'s receipt -> sends', r.skip === 'false');
    r = await runScript(sendGate, { nowUtc: MON_9AM_EDT, eventName: 'workflow_dispatch', sentFile: EMPTY, receiptFile: STALE });
    check('human workflow_dispatch with a stale receipt -> override preserved, sends', r.skip === 'false');
}

// ================= coverage gate: no-send recovery drill (2026-12-09) =================
{
    // The 12/9 build reached 26 of 207 sources and the thin edition sent before anyone knew.
    const WED_815AM_EST = '2026-12-09T13:15:00Z';
    const WED_820AM_EST = '2026-12-09T13:20:00Z';
    const DAY = '2026-12-09';
    const DEGRADED = { status: 'degraded', successfulSources: 26, enabledSources: 207, failuresByHostStatus: { 'news.google.com skipped-host-backoff': 180 } };
    const OK = { status: 'ok', successfulSources: 206, enabledSources: 207, failuresByHostStatus: {} };
    const receipt = (coverage, coverageRetry = false, runId = '48304325724') =>
        ({ buildDate: DAY, completedAt: WED_815AM_EST, trigger: 'repository_dispatch', runId, success: true, coverage, coverageRetry });
    const TITLE = `Newsletter held ${DAY}: degraded feed coverage`;

    // 1. Degraded build -> hold, one rebuild, alert issue.
    let r = await runScript(sendGate, { nowUtc: WED_815AM_EST, eventName: 'workflow_run', sentFile: EMPTY, receiptFile: receipt(DEGRADED) });
    check('coverage: degraded build -> send HOLDS', r.skip === 'true');
    check('coverage: degraded build -> dispatches exactly one build-feed rebuild marked coverage_retry',
        r.repoDispatches.length === 1 && r.repoDispatches[0].event_type === 'build-feed' && r.repoDispatches[0].client_payload.coverage_retry === true);
    check('coverage: degraded build -> opens an alert issue naming the coverage',
        r.issueLog.created.length === 1 && r.issueLog.created[0].title === TITLE && /26 of 207/.test(r.issueLog.created[0].body));
    const afterHold = r.openIssues;

    // 2. Watchdog arrives before the rebuild lands -> no second rebuild, no second issue.
    r = await runScript(sendGate, { nowUtc: WED_820AM_EST, eventName: 'workflow_dispatch', requireFresh: 'true', sentFile: EMPTY, receiptFile: receipt(DEGRADED), issues: afterHold });
    check('coverage: watchdog while the rebuild runs -> holds without a second rebuild or issue',
        r.skip === 'true' && r.repoDispatches.length === 0 && r.issueLog.created.length === 0);

    // 3. Rebuild still degraded -> hold for a human, alert once.
    r = await runScript(sendGate, { nowUtc: WED_820AM_EST, eventName: 'workflow_run', sentFile: EMPTY, receiptFile: receipt(DEGRADED, true, '777'), issues: afterHold });
    check('coverage: failed retry -> send HOLDS, no further rebuild', r.skip === 'true' && r.repoDispatches.length === 0);
    check('coverage: failed retry -> alert comment says it will not send automatically',
        r.issueLog.comments.length === 1 && /still degraded/.test(r.issueLog.comments[0].body) && /will not send automatically/.test(r.issueLog.comments[0].body));
    const afterFail = r.openIssues;
    r = await runScript(sendGate, { nowUtc: WED_820AM_EST, eventName: 'workflow_dispatch', requireFresh: 'true', sentFile: EMPTY, receiptFile: receipt(DEGRADED, true, '777'), issues: afterFail });
    check('coverage: watchdog after a failed retry -> still holds, no duplicate alert',
        r.skip === 'true' && r.issueLog.comments.length === 0 && r.repoDispatches.length === 0);

    // 4. Rebuild recovered -> sends, closes the alert.
    r = await runScript(sendGate, { nowUtc: WED_820AM_EST, eventName: 'workflow_run', sentFile: EMPTY, receiptFile: receipt(OK, true, '778'), issues: afterHold });
    check('coverage: recovered rebuild -> sends', r.skip === 'false');
    check('coverage: recovered rebuild -> comments and closes the alert',
        r.issueLog.closed.length === 1 && /recovered/.test(r.issueLog.comments[0].body));

    // 5. No second copy: once sent, a degraded receipt never re-sends, rebuilds or alerts.
    r = await runScript(sendGate, { nowUtc: WED_820AM_EST, eventName: 'workflow_run', sentFile: { sent: [], lastSendDate: DAY }, receiptFile: receipt(DEGRADED) });
    check('coverage: already sent today -> skips with no rebuild or alert',
        r.skip === 'true' && r.repoDispatches.length === 0 && r.issueLog.created.length === 0);
    r = await runScript(sendGate, { nowUtc: WED_820AM_EST, eventName: 'workflow_run', sentFile: { sent: [], lastSendDate: DAY }, receiptFile: receipt(OK, true) });
    check('coverage: recovered rebuild after a send already went out -> dedup skips (no second copy)', r.skip === 'true');

    // 6. Healthy and legacy receipts are unaffected; a human can still override.
    r = await runScript(sendGate, { nowUtc: WED_815AM_EST, eventName: 'workflow_run', sentFile: EMPTY, receiptFile: receipt(OK) });
    check('coverage: healthy build -> sends, no rebuild, no issue',
        r.skip === 'false' && r.repoDispatches.length === 0 && r.issueLog.created.length === 0);
    const legacy = receipt(undefined); delete legacy.coverage; delete legacy.coverageRetry;
    r = await runScript(sendGate, { nowUtc: WED_815AM_EST, eventName: 'workflow_run', sentFile: EMPTY, receiptFile: legacy });
    check('coverage: receipt without coverage (pre-change build) -> sends as before', r.skip === 'false');
    r = await runScript(sendGate, { nowUtc: WED_820AM_EST, eventName: 'workflow_dispatch', sentFile: EMPTY, receiptFile: receipt(DEGRADED, true) });
    check('coverage: human workflow_dispatch -> override preserved, sends a degraded edition',
        r.skip === 'false' && r.repoDispatches.length === 0);

    // 7. Dispatch failure still holds and says so.
    r = await runScript(sendGate, { nowUtc: WED_815AM_EST, eventName: 'workflow_run', sentFile: EMPTY, receiptFile: receipt(DEGRADED), failDispatch: true });
    check('coverage: rebuild dispatch fails -> holds and the alert says to rebuild manually',
        r.skip === 'true' && r.failures.length === 1 && /could not be dispatched/.test(r.issueLog.comments[0]?.body || ''));
}

for (const hour of ['2026-08-31T12', '2026-12-07T13']) {
    for (const eventName of ['workflow_run', 'schedule', 'repository_dispatch', 'workflow_dispatch']) {
        for (const minute of ['00', '14', '15']) {
            const nowUtc = hour + ':' + minute + ':00Z';
            const result = await runScript(sendGate, { nowUtc, eventName, requireFresh: 'true', sentFile: EMPTY });
            check(eventName + ' automated delivery at ' + nowUtc, result.skip === (minute === '15' ? 'false' : 'true'));
        }
    }
    for (const minute of ['29', '30']) {
        const nowUtc = hour + ':' + minute + ':00Z';
        const result = await runScript(watchdog, { nowUtc, eventName: 'schedule', sentFile: EMPTY });
        check('watchdog at ' + nowUtc, result.dispatches.length === (minute === '30' ? 1 : 0));
    }
}

// ================= newsletter-watchdog.yml =================
{
    // No-send recovery: unsent past 8:30 ET -> dispatches send-only.yml
    let r = await runScript(watchdog, { nowUtc: MON_9AM_EDT, eventName: 'schedule', sentFile: EMPTY });
    check('watchdog: unsent Mon 9:00 EDT -> auto-dispatches send-only.yml',
        r.dispatches.length === 1 && r.dispatches[0].workflow_id === 'send-only.yml');
    check('watchdog: dispatch asks the send to require today\'s build',
        r.dispatches[0].inputs?.require_fresh_build === 'true');

    // Duplicate protection: any evidence of a send -> no dispatch
    r = await runScript(watchdog, {
        nowUtc: MON_9AM_EDT, eventName: 'schedule',
        sentFile: { sent: [], lastSendDate: todayOf(MON_9AM_EDT) },
    });
    check('watchdog: lastSendDate=today -> no dispatch', r.dispatches.length === 0);
    r = await runScript(watchdog, {
        nowUtc: MON_9AM_EDT, eventName: 'schedule',
        sentFile: { sent: [{ id: 'a', sentAt: todayOf(MON_9AM_EDT) }] },
    });
    check('watchdog: legacy sentAt=today -> no dispatch', r.dispatches.length === 0);
    r = await runScript(watchdog, { nowUtc: MON_9AM_EDT, eventName: 'schedule', sentFile: EMPTY, inProgress: true });
    check('watchdog: send already in progress -> no dispatch', r.dispatches.length === 0);

    // Too-early / weekend stand-downs
    r = await runScript(watchdog, { nowUtc: MON_6AM_EDT, eventName: 'schedule', sentFile: EMPTY });
    check('watchdog: 6:00 AM ET -> stands down (no dispatch)', r.dispatches.length === 0);
    r = await runScript(watchdog, { nowUtc: MON_635AM_EST, eventName: 'schedule', sentFile: EMPTY });
    check('watchdog: EST winter 6:35 AM ET (11:30 UTC cron drift) -> stands down, no early send', r.dispatches.length === 0);
    r = await runScript(watchdog, { nowUtc: MON_9AM_EST, eventName: 'schedule', sentFile: EMPTY });
    check('watchdog: EST winter 9:00 AM ET unsent -> dispatches', r.dispatches.length === 1);
    r = await runScript(watchdog, { nowUtc: SAT_9AM_EDT, eventName: 'workflow_dispatch', sentFile: EMPTY });
    check('watchdog: weekend (manual run) -> stands down', r.dispatches.length === 0);

    // 2026-11-24 incident replay: a lagged watchdog cron arrived 00:09 UTC
    // (7:09 PM ET Monday) after Monday's 8 AM send. UTC "today" had rolled to
    // Tuesday, so it dispatched an evening re-send that blocked Tuesday's send.
    const MON_709PM_EST = '2026-11-24T00:09:15Z';
    r = await runScript(watchdog, {
        nowUtc: MON_709PM_EST, eventName: 'schedule',
        sentFile: { sent: [{ id: 'm', sentAt: '2026-11-23' }], lastSendDate: '2026-11-23' },
    });
    check('watchdog: 7:09 PM ET after a morning send (UTC date rolled) -> no dispatch', r.dispatches.length === 0);
    check('watchdog: late stand-down raises a warning for a human', r.warnings.length === 1);
    r = await runScript(watchdog, { nowUtc: '2026-12-07T17:01:00Z', eventName: 'schedule', sentFile: EMPTY });
    check('watchdog: 12:01 PM ET unsent -> no auto-dispatch (past cutoff)', r.dispatches.length === 0);
    r = await runScript(watchdog, { nowUtc: '2026-12-07T16:59:00Z', eventName: 'schedule', sentFile: EMPTY });
    check('watchdog: 11:59 AM ET unsent -> still dispatches', r.dispatches.length === 1);

    // Same incident, send gate: the 8:30 PM ET build-completion trigger.
    const MON_830PM_EST = '2026-11-24T01:30:22Z';
    r = await runScript(sendGate, { nowUtc: MON_830PM_EST, eventName: 'workflow_run',
        sentFile: { sent: [], lastSendDate: '2026-11-23' } });
    check('send gate: 8:30 PM ET workflow_run (UTC date rolled) -> HOLD', r.skip === 'true');
    r = await runScript(sendGate, { nowUtc: MON_830PM_EST, eventName: 'schedule', sentFile: EMPTY });
    check('send gate: evening lagged cron -> HOLD', r.skip === 'true');
}


// ================= EXTERNAL SCHEDULER CONTRACT =================
// The external clock (Power Automate / cron-job.org / any HTTPS caller) is the
// PRIMARY timing source: repository_dispatch `build-feed` at 7:30 AM ET and
// `send-newsletter` at 8:15 AM ET. GitHub's own schedule crons, the
// workflow_run chain and the watchdog remain in place as FALLBACK layers.
//
// The contract these tests lock down:
//   1. an 8:15 external send delivers when nothing has been sent yet
//   2. a second external send the same day is a no-op
//   3. every FALLBACK layer stands down once the external send has landed
//   4. those fallbacks still fire when the external send never arrives
// Together 2 + 3 are what make "external primary + GitHub fallback" safe:
// adding the external clock cannot produce a duplicate send.
{
    const MON_730AM_EDT = '2026-08-31T11:30:00Z';  // 7:30 AM ET — external BUILD slot
    const MON_815AM_EDT = '2026-08-31T12:15:00Z';  // 8:15 AM ET — external SEND slot
    const MON_1015AM_EDT = '2026-08-31T14:15:00Z'; // 11:30 AM ET — a late, lagged GitHub cron
    const SENT_TODAY = { sent: [], lastSendDate: todayOf(MON_815AM_EDT) };

    // (1) external send at 8:15 sends if unsent
    let r = await runScript(sendGate, { nowUtc: MON_815AM_EDT, eventName: 'repository_dispatch', sentFile: EMPTY });
    check('external 8:15 ET repository_dispatch, unsent -> SENDS', r.skip === 'false');

    // A workflow_run from the morning build cannot deliver early.
    r = await runScript(sendGate, { nowUtc: MON_730AM_EDT, eventName: 'workflow_run', sentFile: EMPTY });
    check('7:30 ET build completion -> workflow_run held by the 8:15 floor (no early send)', r.skip === 'true');

    // (2) external send after an existing successful send skips
    r = await runScript(sendGate, { nowUtc: MON_815AM_EDT, eventName: 'repository_dispatch', sentFile: SENT_TODAY });
    check('external send after a successful send -> SKIPS (external retry is safe)', r.skip === 'true');

    // (3) late workflow_run after an external send skips
    r = await runScript(sendGate, { nowUtc: MON_1015AM_EDT, eventName: 'workflow_run', sentFile: SENT_TODAY });
    check('late workflow_run after external send -> SKIPS', r.skip === 'true');

    // (4) late scheduled send after an external send skips
    r = await runScript(sendGate, { nowUtc: MON_1015AM_EDT, eventName: 'schedule', sentFile: SENT_TODAY });
    check('late lagged cron after external send -> SKIPS', r.skip === 'true');

    // (5) watchdog after an external send does nothing
    r = await runScript(watchdog, { nowUtc: MON_1015AM_EDT, eventName: 'schedule', sentFile: SENT_TODAY });
    check('watchdog after external send -> no dispatch', r.dispatches.length === 0);

    // The fallbacks must still cover a MISSED external send — otherwise moving
    // to an external clock would trade one single point of failure for another.
    r = await runScript(sendGate, { nowUtc: MON_1015AM_EDT, eventName: 'schedule', sentFile: EMPTY });
    check('fallback intact: lagged cron with no external send -> still sends', r.skip === 'false');
    r = await runScript(watchdog, { nowUtc: MON_1015AM_EDT, eventName: 'schedule', sentFile: EMPTY });
    check('fallback intact: watchdog with no external send -> dispatches', r.dispatches.length === 1);

    // Legacy per-entry state must suppress the fallbacks too, not just lastSendDate.
    const LEGACY = { sent: [{ id: 'x', sentAt: todayOf(MON_815AM_EDT) }] };
    r = await runScript(sendGate, { nowUtc: MON_1015AM_EDT, eventName: 'schedule', sentFile: LEGACY });
    check('legacy sentAt state also suppresses a late cron', r.skip === 'true');

    // A weekend external dispatch is a deliberate act by a human or a
    // misconfigured scheduler, and is NOT weekend-gated — only automated
    // triggers are. Documented in EXTERNAL-SCHEDULER.md, not a bug: the
    // external caller is responsible for firing on weekdays only.
    r = await runScript(sendGate, { nowUtc: SAT_9AM_EDT, eventName: 'repository_dispatch', sentFile: EMPTY });
    check('weekend repository_dispatch -> weekend guard blocks it (misconfigured 7-day scheduler cannot mail)', r.skip === 'true');
}
// ================= BUILD GATE: external dispatch is authoritative =================
// newsletter-pipeline.yml skips when a build succeeded < 2h ago. That gate must
// NOT suppress the 7:30 AM ET external build, or a lagged cron build landing at
// ~5:30-7:29 ET would silently cancel it and the 8:15 send would use older
// content - making the external clock primary in name only.
{
    const buildGate = extractScript('.github/workflows/newsletter-pipeline.yml', 0);
    const recentSuccess = { data: { workflow_runs: [
        { id: 999, created_at: '2026-08-31T10:55:00Z', status: 'success' } ] } };
    async function runBuildGate(eventName) {
        const core = { outputs: {}, setOutput(k, v) { this.outputs[k] = v; },
                       notice() {}, warning() {} };
        const github = { rest: { actions: {
            async listWorkflowRuns() { return recentSuccess; },
            async createWorkflowDispatch() {} },
            repos: { async getContent() { const e = new Error('Not Found'); e.status = 404; throw e; } } } };
        const context = { eventName, runId: 1, repo: { owner: 'woodmont-industrial', repo: 'test' } };
        const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
        const rendered = buildGate.replaceAll('${{ inputs.force_build }}', 'false');
        const fn = new AsyncFunction('context', 'core', 'github', 'Date', 'console', rendered);
        // 11:30Z = 7:30 AM ET, 35 minutes after the 10:55Z 'recent' build
        await fn(context, core, github, frozenDateClass('2026-08-31T11:30:00Z'), { log: () => {} });
        return core.outputs.skip;
    }
    check('build: scheduled run with a build 35 min ago -> staleness gate SKIPS (unchanged)',
          await runBuildGate('schedule') === 'true');
    check('build: external repository_dispatch with a build 35 min ago -> RUNS anyway',
          await runBuildGate('repository_dispatch') === 'false');
}

// ---- 2026-09-28 production-safety review -------------------------------------------
// Three additions: a weekday guard and delivery-window guard on repository_dispatch,
// and a build-receipt freshness gate so a failed/cancelled build cannot mail stale
// content. MON_9AM_EDT is 2026-08-31 (a Monday) in America/New_York.
{
    const FRESH_DATE = '2026-08-31';
    let r;

    // -- freshness gate --
    r = await runScript(sendGate, { nowUtc: MON_9AM_EDT, eventName: 'schedule', sentFile: EMPTY, receiptFile: null });
    check('no build receipt -> HOLD (cannot prove content is fresh)', r.skip === 'true');

    r = await runScript(sendGate, { nowUtc: MON_9AM_EDT, eventName: 'schedule', sentFile: EMPTY,
        receiptFile: { buildDate: '2026-08-28', completedAt: MON_9AM_EDT, trigger: 'repository_dispatch', runId: '1', success: true } });
    check("yesterday's receipt -> HOLD (stale content never mails)", r.skip === 'true');

    r = await runScript(sendGate, { nowUtc: MON_9AM_EDT, eventName: 'schedule', sentFile: EMPTY,
        receiptFile: { buildDate: FRESH_DATE, completedAt: MON_9AM_EDT, trigger: 'repository_dispatch', runId: '1', success: false } });
    check('receipt marked success:false -> HOLD (failed build cannot deliver)', r.skip === 'true');

    r = await runScript(sendGate, { nowUtc: MON_9AM_EDT, eventName: 'schedule', sentFile: EMPTY,
        receiptFile: { buildDate: FRESH_DATE, completedAt: MON_9AM_EDT, trigger: 'repository_dispatch', runId: '1', success: true } });
    check("today's successful receipt -> proceeds", r.skip === 'false');

    // A fallback cron build also proves freshness. Requiring the EXTERNAL trigger
    // specifically would leave the fallback path unable to ever deliver.
    r = await runScript(sendGate, { nowUtc: MON_9AM_EDT, eventName: 'workflow_run', sentFile: EMPTY,
        receiptFile: { buildDate: FRESH_DATE, completedAt: MON_9AM_EDT, trigger: 'schedule', runId: '2', success: true } });
    check('fallback cron build receipt also satisfies freshness', r.skip === 'false');

    // A human override must still work during an incident, even with no receipt.
    r = await runScript(sendGate, { nowUtc: MON_9AM_EDT, eventName: 'workflow_dispatch', sentFile: EMPTY, receiptFile: null });
    check('workflow_dispatch overrides the freshness gate (human emergency path)', r.skip === 'false');

    // -- delivery-window guard --
    r = await runScript(sendGate, { nowUtc: '2026-08-31T15:30:00Z', eventName: 'repository_dispatch', sentFile: EMPTY });
    check('repository_dispatch 11:30 AM ET -> past the window, holds', r.skip === 'true');

    r = await runScript(sendGate, { nowUtc: '2026-08-31T12:15:00Z', eventName: 'repository_dispatch', sentFile: EMPTY });
    check('repository_dispatch 8:15 AM ET -> inside the window, proceeds', r.skip === 'false');

    // -- weekday guard on every automated trigger --
    r = await runScript(sendGate, { nowUtc: '2026-08-29T13:00:00Z', eventName: 'repository_dispatch', sentFile: EMPTY });
    check('Saturday repository_dispatch -> blocked', r.skip === 'true');

    r = await runScript(sendGate, { nowUtc: '2026-08-30T13:00:00Z', eventName: 'repository_dispatch', sentFile: EMPTY });
    check('Sunday repository_dispatch -> blocked', r.skip === 'true');

    // Dedup must still win even when everything else is green, or today's test
    // dispatch would mail the department a second time.
    r = await runScript(sendGate, { nowUtc: '2026-08-31T12:15:00Z', eventName: 'repository_dispatch',
        sentFile: { lastSendDate: '2026-08-31', sent: [] } });
    check('fresh receipt + open window + ALREADY SENT -> dedup still blocks', r.skip === 'true');
}

// ---- Holiday calendar (2026-12-01 review: replace the one-day Thanksgiving list) ----
// Rule-based US holidays with weekend observance, same block in the send gate and the
// watchdog. 8:15 AM ET is 13:15Z in EST and 12:15Z in EDT; the watchdog check is 9:30 AM ET.
{
    let r;
    const est8 = (d) => d + 'T13:15:00Z', edt8 = (d) => d + 'T12:15:00Z';
    const blocked = [
        ['Thanksgiving 2026 (Thu 11/26)', est8('2026-11-26')],
        ['Christmas 2026 (Fri 12/25)', est8('2026-12-25')],
        ["New Year's Day 2027 (Fri 1/1)", est8('2027-01-01')],
        ['Memorial Day 2027 (Mon 5/31)', edt8('2027-05-31')],
        ['Independence Day 2027 observed (Sun 7/4 -> Mon 7/5)', edt8('2027-07-05')],
        ['Labor Day 2027 (Mon 9/6)', edt8('2027-09-06')],
        ['Thanksgiving 2027 (Thu 11/25) — the list no longer expires', est8('2027-11-25')],
        ['Christmas 2027 observed (Sat 12/25 -> Fri 12/24)', est8('2027-12-24')],
        ["New Year's Day 2028 observed (Sat 1/1 -> Fri 12/31/2027)", est8('2027-12-31')],
    ];
    for (const [name, at] of blocked) {
        for (const ev of ['repository_dispatch', 'schedule', 'workflow_run']) {
            r = await runScript(sendGate, { nowUtc: at, eventName: ev, sentFile: EMPTY });
            check(name + ' ' + ev + ' -> blocked', r.skip === 'true');
        }
    }
    const sends = [
        ['Day after Thanksgiving 2026 (Fri 11/27) still sends', est8('2026-11-27')],
        ['Christmas Eve 2026 (Thu 12/24) still sends', est8('2026-12-24')],
        ['MLK Day 2027 (Mon 1/18) is not on the calendar, sends', est8('2027-01-18')],
        ['Mon 7/5/2027 is blocked but Fri 7/2/2027 sends', edt8('2027-07-02')],
    ];
    for (const [name, at] of sends) {
        r = await runScript(sendGate, { nowUtc: at, eventName: 'repository_dispatch', sentFile: EMPTY });
        check(name, r.skip === 'false');
    }
    r = await runScript(sendGate, { nowUtc: est8('2026-12-25'), eventName: 'workflow_dispatch', sentFile: EMPTY });
    check('Christmas human workflow_dispatch -> still allowed', r.skip === 'false');
    r = await runScript(watchdog, { nowUtc: '2026-12-25T14:30:00Z', eventName: 'schedule', sentFile: EMPTY });
    check('Christmas 9:30 AM ET watchdog unsent -> no dispatch', r.dispatches.length === 0);
    r = await runScript(watchdog, { nowUtc: '2026-12-24T14:30:00Z', eventName: 'schedule', sentFile: EMPTY });
    check('Christmas Eve 9:30 AM ET watchdog unsent -> dispatches', r.dispatches.length === 1);
    const blockOf = (f) => {
        const t = fs.readFileSync(path.join(repoRoot, f), 'utf-8').replace(/\r\n/g, '\n');
        const m = t.match(/\/\/ ---- BEGIN HOLIDAY CALENDAR[\s\S]*?\/\/ ---- END HOLIDAY CALENDAR ----/);
        return m ? m[0].split('\n').map(l => l.trim()).join('\n') : null;
    };
    const a = blockOf('.github/workflows/send-only.yml'), b = blockOf('.github/workflows/newsletter-watchdog.yml');
    check('holiday calendar is identical in send-only.yml and newsletter-watchdog.yml', !!a && a === b);
}

{
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
    const retry = new AsyncFunction('context', 'core', 'github', extractScript('.github/workflows/newsletter-pipeline.yml', 2));
    const receipt = { runId: '42', success: true, coverageRetry: true, coverage: { status: 'ok' } };
    for (const patch of [{}, {runId:'41'}, {success:false}, {coverageRetry:false}, {coverage:null}, {coverage:{status:'degraded'}}]) {
        const calls = [];
        const content = Buffer.from(JSON.stringify({...receipt, ...patch})).toString('base64');
        await retry({runId:42, repo:{}}, {warning(){}}, {rest:{repos:{
            getContent: async () => ({data:{content}}),
            createDispatchEvent: async d => calls.push(d.event_type),
        }}});
        check('Coverage recovery dispatch ' + JSON.stringify(patch),
            JSON.stringify(calls) === JSON.stringify(Object.keys(patch).length ? [] : ['send-newsletter']));
    }
}

console.log(`\n${pass} checks passed`);
