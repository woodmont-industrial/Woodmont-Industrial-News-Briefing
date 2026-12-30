/**
 * Google News throttling (2026-12-04: 177 feeds got HTTP 503 and 2 got HTTP 429 in seven
 * minutes; the build fetched 18 of 198 sources). A simulated host and clock replay three
 * outages: a brief one the build should ride out, a sustained one it should give up on
 * quickly and flag, and a Retry-After that runs past the fetch deadline.
 */
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import axios from 'axios';
import { RSS_FEEDS } from './config.js';
import { fetchAllRSSArticles } from './fetcher.js';
import {
    HostBackoff, parseRetryAfter, gatedHost, fetchRecoveryDeadline, fetchInBatchesWithHostRetry, isHostRetryable, LATE_FETCH_FLOOR_MS,
} from './host-backoff.js';
import { summarizeFeedCoverage, coverageLine, readBuildCoverage, degradedCoverageNote, DEGRADED_COVERAGE_LABEL } from './feed-coverage.js';
import type { FetchResult } from '../types/index.js';

// ---- helpers ---------------------------------------------------------------------------
const MIN = 60_000;

/** A virtual clock: sleeping moves time forward without waiting. */
function virtualClock() {
    let now = 0;
    return {
        now: () => now,
        sleep: (ms: number) => new Promise<void>(resolve => {
            const target = now + ms;
            setImmediate(() => { now = Math.max(now, target); resolve(); });
        }),
    };
}

type Reply = { status: number; retryAfter?: string };

/** Runs a simulated build fetch: `google` feeds hit the throttled host, `other` feeds never do. */
async function simulate(opts: { googleFeeds: number; otherFeeds?: number; reply: (t: number) => Reply; deadlineMs?: number }) {
    const clock = virtualClock();
    const backoff = new HostBackoff({ deadlineMs: opts.deadlineMs ?? 12 * MIN, now: clock.now, sleep: clock.sleep });
    const feeds = [
        ...Array.from({ length: opts.googleFeeds }, (_, i) => ({ name: `GN ${i}`, url: `https://news.google.com/rss/search?q=q${i}` })),
        ...Array.from({ length: opts.otherFeeds ?? 0 }, (_, i) => ({ name: `Other ${i}`, url: `https://publisher${i}.example/feed` })),
    ];
    const hostRequests: { t: number; status: number }[] = [];
    let otherRequests = 0;
    const fetchOne = async (feed: { name: string; url: string }): Promise<FetchResult> => {
        const meta = { feed: feed.name, fetchedRaw: 0, kept: 0, filteredOut: 0, durationMs: 0 };
        const host = gatedHost(feed.url);
        if (!host) { otherRequests++; return { status: 'ok', articles: [], meta: { ...meta, fetchedRaw: 1 } }; }
        const decision = await backoff.acquire(host);
        if (!decision.ok) return { status: 'error', articles: [], error: { type: 'host_backoff', message: decision.reason || '' }, meta };
        const reply = opts.reply(clock.now());
        hostRequests.push({ t: clock.now(), status: reply.status });
        backoff.report(host, reply.status, { probe: decision.probe, retryAfterMs: parseRetryAfter(reply.retryAfter, clock.now()) });
        if (reply.status === 200) return { status: 'ok', articles: [], meta: { ...meta, fetchedRaw: 1 } };
        return { status: 'error', articles: [], error: { type: 'throttled', message: `HTTP ${reply.status}`, httpStatus: reply.status }, meta };
    };
    const run = await fetchInBatchesWithHostRetry(feeds, fetchOne, {
        batchSize: 5, batchDelayMs: 1000, requestDelayMs: 200, sleep: clock.sleep,
        canRequest: f => !backoff.isStopped(gatedHost(f.url) || ''),
    });
    const urlOf = new Map(feeds.map(f => [f.name, f.url]));
    const coverage = summarizeFeedCoverage(run.results, n => urlOf.get(n), { recoveredOnRetry: run.recovered, hostBackoff: backoff.snapshot() });
    return { ...run, coverage, hostRequests, otherRequests, elapsedMs: clock.now(), host: backoff.snapshot()[0] };
}

async function main() {
// ---- Retry-After parsing and gated hosts ------------------------------------------------
assert.equal(parseRetryAfter('120', 0), 120_000, 'delay-seconds form');
assert.equal(parseRetryAfter(new Date(90_000).toUTCString(), 0), 90_000, 'HTTP-date form');
assert.equal(parseRetryAfter(undefined, 0), null);
assert.equal(parseRetryAfter('soon', 0), null, 'an unreadable value is ignored');
assert.equal(gatedHost('https://news.google.com/rss/search?q=x'), 'news.google.com');
assert.equal(gatedHost('https://www.re-nj.com/feed'), null, 'other publishers keep per-feed handling');

// ---- fetch deadline: reserve time before the 8:15 a.m. send ------------------------------
{
    const at = (iso: string) => Date.parse(iso);
    // 6:23 a.m. EST (the 12/4 fetch): the 12-minute budget binds.
    assert.equal(fetchRecoveryDeadline(at('2026-12-04T11:23:00Z'), 12 * MIN), at('2026-12-04T11:35:00Z'));
    // 7:30 a.m. EST build. Aim to stop retries at 7:45, 30 minutes before the send.
    assert.equal(fetchRecoveryDeadline(at('2026-12-04T12:30:42.500Z'), 12 * MIN), at('2026-12-04T12:42:42.500Z'));
    assert.equal(fetchRecoveryDeadline(at('2026-12-04T12:35:00Z'), 12 * MIN), at('2026-12-04T12:45:00Z'));
    // 7:35 a.m. EDT in summer: same cutoff, one hour earlier in UTC.
    assert.equal(fetchRecoveryDeadline(at('2026-07-08T11:35:00Z'), 12 * MIN), at('2026-07-08T11:45:00Z'));
    // Near or past the cutoff the fetch still gets its floor: the cutoff limits waiting, not fetching.
    assert.equal(fetchRecoveryDeadline(at('2026-12-04T12:40:42.500Z'), 12 * MIN), at('2026-12-04T12:40:42.500Z') + LATE_FETCH_FLOOR_MS);
    // The 12/9 build: the fetch started at 7:49 a.m. and skipped every Google News feed.
    assert.equal(fetchRecoveryDeadline(at('2026-12-09T12:49:41.987Z'), 12 * MIN), at('2026-12-09T12:49:41.987Z') + LATE_FETCH_FLOOR_MS);
    // A short configured budget still binds.
    assert.equal(fetchRecoveryDeadline(at('2026-12-09T12:49:00Z'), 3 * MIN), at('2026-12-09T12:52:00Z'));
    // No morning start time yields a deadline that has already passed.
    for (let m = 0; m < 24 * 60; m += 7) {
        const start = at('2026-12-09T05:00:00Z') + m * MIN;
        assert.ok(fetchRecoveryDeadline(start, 12 * MIN) >= start + LATE_FETCH_FLOOR_MS, `floor at +${m}m`);
    }
    // An afternoon rebuild has no send behind it: the budget alone applies.
    assert.equal(fetchRecoveryDeadline(at('2026-12-04T20:30:00Z'), 12 * MIN), at('2026-12-04T20:42:00Z'));
}

// Non-Google batches can finish while Google is waiting, even when listed last.
{
    const feeds = ['https://news.google.com/rss', 'https://publisher.example/feed'].map(url => ({ url }));
    let finishGoogle!: () => void;
    const googlePaused = new Promise<void>(resolve => { finishGoogle = resolve; });
    const calls: string[] = [];
    const completion = fetchInBatchesWithHostRetry(feeds, async feed => {
        calls.push(feed.url);
        if (gatedHost(feed.url)) await googlePaused;
        return { status: 'ok' as const, url: feed.url };
    }, { batchSize: 1, batchDelayMs: 0, requestDelayMs: 0 });
    assert.deepEqual(calls, feeds.map(feed => feed.url), 'the independent publisher starts while Google waits');
    finishGoogle();
    assert.deepEqual((await completion).results.map(result => result.url), calls, 'results keep configured order');
}

// A late Retry-After from another in-flight request extends the original pause.
{
    const clock = virtualClock();
    const host = 'news.google.com';
    const gate = new HostBackoff({ deadlineMs: 12 * MIN, now: clock.now, sleep: clock.sleep });
    gate.report(host, 503, { retryAfterMs: MIN });
    const probe = gate.acquire(host);
    gate.report(host, 429, { retryAfterMs: 2 * MIN });
    assert.ok((await probe).probe);
    assert.equal(clock.now(), 2 * MIN);
}

// Exercise the actual fetcher with a request that hangs until its Axios signal aborts.
{
    const originalGet = axios.get;
    const originalNow = Date.now;
    const startedAt = originalNow();
    const originalFeeds = RSS_FEEDS.slice();
    const originalEnv = { ...process.env };
    try {
        Date.now = () => Date.parse('2026-12-04T20:00:00Z') + originalNow() - startedAt;
        process.env.FEED_RECOVERY_BUDGET_MS = '250';
        process.env.SKIP_SCRAPERS = 'true';
        process.env.SKIP_RSS = 'false';
        RSS_FEEDS.splice(0, RSS_FEEDS.length, {
            url: 'https://news.google.com/rss/search?q=deadline-test',
            name: 'Example Deadline Feed',
            timeout: 10_000,
            region: 'US',
        });
        let requests = 0;
        axios.get = async (_url, config) => {
            requests++;
            assert.ok(config?.signal?.addEventListener, 'Axios must receive the deadline signal');
            await new Promise<void>((_resolve, reject) => {
                const guard = setTimeout(() => reject(new Error('request did not abort')), 2_000);
                config.signal!.addEventListener!('abort', () => {
                    clearTimeout(guard);
                    reject(new Error('request aborted'));
                });
            });
            throw new Error('unexpected response');
        };
        const results = await fetchAllRSSArticles();
        assert.equal(requests, 1, 'the expired request is not retried');
        assert.equal(results.find(result => result.meta.feed === 'Example Deadline Feed')?.error?.type, 'host_backoff');
    } finally {
        axios.get = originalGet;
        Date.now = originalNow;
        RSS_FEEDS.splice(0, RSS_FEEDS.length, ...originalFeeds);
        for (const name of ['FEED_RECOVERY_BUDGET_MS', 'SKIP_SCRAPERS', 'SKIP_RSS']) {
            const previous = originalEnv[name];
            if (previous === undefined) delete process.env[name];
            else process.env[name] = previous;
        }
    }
}

// ---- 1. brief outage: pause, probe, resume, and recover every feed -----------------------
{
    const r = await simulate({ googleFeeds: 40, otherFeeds: 5, reply: t => ({ status: t < 90_000 ? 503 : 200 }) });
    assert.equal(r.coverage.successfulSources, 45, 'every feed is fetched once the host recovers');
    assert.equal(r.coverage.status, 'ok');
    assert.equal(r.coverage.label, null);
    assert.ok(r.retried > 0 && r.recovered === r.retried, 'feeds throttled before the pause are retried once and recover');
    assert.ok(r.host.pauses >= 1 && r.host.resumed >= 1, 'the host paused and then reopened');
    const throttledRequests = r.hostRequests.filter(q => q.status === 503).length;
    assert.ok(throttledRequests <= 10, `few requests reach the host while it throttles (${throttledRequests}, not 40)`);
    assert.ok(r.hostRequests.length <= 40 + 10, 'each feed is requested at most twice in total');
    assert.ok(r.elapsedMs < 12 * MIN, 'the recovery fits inside the fetch budget');
    assert.equal(r.otherRequests, 5, 'other publishers are fetched normally');
}

// ---- probes: a failed probe pauses longer; the host reopens only after probes succeed ----
{
    const r = await simulate({ googleFeeds: 20, reply: t => ({ status: t < 150_000 ? 503 : 200 }) });
    assert.ok(r.host.pauses >= 2, 'a probe during the outage starts a second, longer pause');
    const firstOk = r.hostRequests.find(q => q.status === 200)!;
    assert.ok(firstOk.t >= 150_000, 'nothing is fetched before the outage ends');
    const during = r.hostRequests.filter(q => q.t > 0 && q.t < 150_000 && q.status === 503);
    assert.ok(during.length <= 3 + 2 * r.host.pauses, 'during a pause only probes reach the host');
    assert.equal(r.coverage.successfulSources, 20);
}

// ---- 2. sustained outage: give up within the deadline and flag degraded coverage ---------
{
    const r = await simulate({ googleFeeds: 179, otherFeeds: 19, reply: () => ({ status: 503 }) });
    assert.equal(r.host.state, 'stopped');
    assert.ok(r.host.stopReason === 'host-outage' || r.host.stopReason === 'pause-past-deadline');
    assert.ok(r.elapsedMs <= 12 * MIN + MIN, `stops waiting by the deadline (${Math.round(r.elapsedMs / 1000)}s)`);
    assert.ok(r.hostRequests.length <= 20, `requests to the down host stay capped (${r.hostRequests.length}, not 179 or 358)`);
    assert.equal(r.coverage.status, 'degraded');
    assert.equal(r.coverage.label, DEGRADED_COVERAGE_LABEL);
    assert.equal(r.coverage.successfulSources, 19);
    assert.equal(r.coverage.enabledSources, 198);
    assert.ok(r.coverage.failuresByHostStatus['news.google.com skipped-host-backoff'] > 150, 'skipped feeds are counted by host and status');
    assert.ok(r.coverage.failuresByHostStatus['news.google.com 503'] >= 1);
    assert.match(coverageLine(r.coverage), /^⚠️ Degraded feed coverage: 19\/198 sources returned articles \| failures: news\.google\.com/);
}

// ---- a flapping host: one good probe is not enough to reopen ------------------------------
{
    let n = 0;
    const r = await simulate({ googleFeeds: 40, reply: t => ({ status: t < 60_000 ? 503 : t < 400_000 ? (n++ % 2 ? 503 : 200) : 200 }) });
    const throttled = r.hostRequests.filter(q => q.status === 503 && q.t >= 60_000).length;
    assert.ok(throttled <= 6, `while the host half-fails, only probes reach it (${throttled} throttled requests)`);
}

// ---- the pause count is capped even when the deadline is far away ------------------------
{
    const r = await simulate({ googleFeeds: 60, reply: () => ({ status: 503 }), deadlineMs: 120 * MIN });
    assert.equal(r.host.stopReason, 'host-outage');
    assert.ok(r.host.pauses <= 5, `the host is given up after a few pauses (${r.host.pauses})`);
    assert.ok(r.elapsedMs <= 15 * MIN, `a down host costs minutes, not the whole window (${Math.round(r.elapsedMs / 60000)} min)`);
}

// ---- 3. Retry-After past the deadline: stop at once instead of waiting -------------------
{
    const r = await simulate({ googleFeeds: 30, reply: () => ({ status: 429, retryAfter: '3600' }) });
    assert.equal(r.host.stopReason, 'retry-after-past-deadline');
    assert.equal(r.host.lastRetryAfterMs, 3_600_000);
    assert.ok(r.elapsedMs < MIN, `no wait for a pause the build cannot use (${Math.round(r.elapsedMs / 1000)}s)`);
    assert.ok(r.hostRequests.length <= 5, 'only the first in-flight batch reaches the host');
    assert.equal(r.coverage.status, 'degraded');
    assert.equal(r.retried, 0, 'no retry pass against a host that is down for this build');
}

// ---- Retry-After inside the deadline is honored as the minimum pause ---------------------
{
    let sent429 = false;
    const r = await simulate({
        googleFeeds: 10,
        reply: t => (!sent429 ? (sent429 = true, { status: 429, retryAfter: '300' }) : { status: t < 300_000 ? 429 : 200 }),
    });
    const after = r.hostRequests.filter(q => q.t > 0);
    assert.ok(after.length && after[0].t >= 300_000, 'no request is sent before Retry-After expires');
    assert.equal(r.coverage.successfulSources, 10);
}

// ---- retry eligibility -----------------------------------------------------------------
{
    const meta = { feed: 'x', fetchedRaw: 0, kept: 0, filteredOut: 0, durationMs: 0 };
    const gn = { url: 'https://news.google.com/rss/search?q=x' };
    assert.equal(isHostRetryable(gn, { status: 'error', error: { type: 'throttled' } }), true);
    assert.equal(isHostRetryable(gn, { status: 'error', error: { type: 'fetch_error' } }), false, 'a timeout or bad XML is not retried here');
    assert.equal(isHostRetryable({ url: 'https://x.example/feed' }, { status: 'error', error: { type: 'throttled' } }), false);
    void meta;
}

// ---- coverage threshold and the send-side note --------------------------------------------
{
    const mk = (ok: number, failed: number): FetchResult[] => [
        ...Array.from({ length: ok }, (_, i) => ({ status: 'ok' as const, articles: [], meta: { feed: `ok${i}`, fetchedRaw: 1, kept: 1, filteredOut: 0, durationMs: 0 } })),
        ...Array.from({ length: failed }, (_, i) => ({ status: 'error' as const, articles: [], error: { type: 'throttled', message: 'HTTP 503', httpStatus: 503 }, meta: { feed: `f${i}`, fetchedRaw: 0, kept: 0, filteredOut: 0, durationMs: 0 } })),
    ];
    const url = () => 'https://news.google.com/rss/search?q=x';
    assert.equal(summarizeFeedCoverage([], url).status, 'degraded');
    const empty = mk(2, 0);
    for (const result of empty) result.meta.fetchedRaw = 0;
    assert.equal(summarizeFeedCoverage(empty, url).status, 'degraded');
    assert.equal(summarizeFeedCoverage(mk(100, 100), url).status, 'ok', 'exactly half failing is not degraded');
    assert.equal(summarizeFeedCoverage(mk(99, 101), url).status, 'degraded', 'more than half failing is degraded');

    const c = summarizeFeedCoverage(mk(18, 180), url);
    Object.assign(c, { usedSavedArticles: true, savedArticlesCarried: 270 });
    assert.match(coverageLine(c), /18\/198 sources .* saved articles used \(270 carried forward\)/);
    assert.match(degradedCoverageNote(c), /^Degraded feed coverage: the build fetched 18 of 198 sources; 270 saved articles carried forward/);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coverage-'));
    const write = (generatedAt: string) => fs.writeFileSync(path.join(dir, 'feed-health.json'), JSON.stringify({ generatedAt, coverage: c }));
    write('2026-12-04T11:35:00Z');
    assert.equal(readBuildCoverage(dir, Date.parse('2026-12-04T13:00:00Z'))?.status, 'degraded', 'the send reads this morning\'s build');
    assert.equal(readBuildCoverage(dir, Date.parse('2026-12-06T13:00:00Z')), null, 'a stale build report is ignored');
    fs.writeFileSync(path.join(dir, 'feed-health.json'), JSON.stringify({ generatedAt: '2026-12-04T11:35:00Z' }));
    assert.equal(readBuildCoverage(dir, Date.parse('2026-12-04T13:00:00Z')), null, 'a report from older code has no coverage');
    fs.rmSync(dir, { recursive: true, force: true });
}

console.log('host-backoff: all checks passed');
}

main().catch(err => { console.error(err); process.exit(1); });
