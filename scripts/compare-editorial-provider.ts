/**
 * Editorial provider harness (2026-12-17). For each of the last N real sends, re-run the
 * editorial review on that morning's actual review candidates using ONE provider, then:
 *   - compare its approve/reject decisions with the ones production recorded,
 *   - render that morning's email offline with its decisions and grade it.
 * Runs in CI with the provider's secret. Never builds, commits or sends: the email render is
 * scripts/replay-editorial-email.ts, which blocks network and delivery. Groq is never called,
 * so production's Groq quota is untouched.
 *
 * node --import tsx scripts/compare-editorial-provider.ts <provider> <sends> <out.json> [mode]
 *
 * Modes (provider NVIDIA):
 *   nvidia-only     NVIDIA alone (the original comparison).
 *   groq-outage     Production order, Groq first, every Groq call simulated as HTTP 503.
 *   groq-ratelimit  Production order, every Groq call simulated as HTTP 429 (Retry-After 30s).
 * Groq is SIMULATED in every mode: no request ever reaches api.groq.com.
 * Pacing matches production (reviewEditorialCandidates: 1s caller delay, raised to the
 * provider's own batchDelayMs, 3s for NVIDIA).
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { getAIProviders, resetDisabledProviders } from '../src/filter/ai-provider.js';
import { classifyWoodmontBatch } from '../src/filter/llm-classifier.js';
import { validDecision } from '../src/filter/editorial-cache.js';
import { getEditorialReviewCandidates } from '../src/build/editorial-review.js';
import { mapFeedItemsToArticles } from '../src/server/newsletter-filters.js';

const KEYS: Record<string, string> = { Groq: 'GROQ_API_KEY', NVIDIA: 'NVIDIA_API_KEY', Cerebras: 'CEREBRAS_API_KEY' };
const VERDICT_FIELDS = ['_woodmontApprove', '_woodmontReason', '_woodmontConfidence', '_woodmontClassifier',
    '_woodmontRubricVersion', '_woodmontClassifiedAt', '_woodmontModel', '_woodmontModelApprove', '_woodmontDateValidation'];
// Production's build cap for the editorial pass (newsletter-pipeline step 3 comment: 4 min).
const BUDGET_MS = 4 * 60 * 1000;

const git = (...args: string[]) => execFileSync('git', args, { maxBuffer: 256 << 20 });

function snapshot(sha: string): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'provider-harness-'));
    for (const name of git('ls-tree', '-r', '--name-only', sha + '~1', 'docs').toString().trim().split('\n')) {
        const file = path.join(root, name);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, git('show', `${sha}~1:${name}`));
    }
    return path.join(root, 'docs');
}

function render(docs: string, when: string) {
    const out = path.join(path.dirname(docs), 'result-' + Date.now() + '.json');
    execFileSync(process.execPath, ['--import', 'tsx', 'scripts/replay-editorial-email.ts', docs, out, when],
        { env: { PATH: process.env.PATH, TZ: 'America/New_York' }, stdio: 'pipe', timeout: 120000 });
    return JSON.parse(fs.readFileSync(out, 'utf8'));
}

async function main() {
    const [, , providerName, sendsArg, outFile, modeArg] = process.argv;
    const mode = modeArg || 'nvidia-only';
    assert.ok(['nvidia-only', 'groq-outage', 'groq-ratelimit'].includes(mode), 'unknown mode');
    assert.ok(KEYS[providerName], 'provider must be Groq, NVIDIA or Cerebras');
    const key = process.env[KEYS[providerName]];
    assert.ok(key, `${KEYS[providerName]} is required`);
    for (const name of Object.values(KEYS)) if (name !== KEYS[providerName]) delete process.env[name];
    const provider = getAIProviders()[0];
    assert.ok(provider?.name === providerName, `${providerName} is not configured (is its model variable set?)`);
    let groqCalls = 0;
    if (mode !== 'nvidia-only') {
        // Groq first, as in production, but simulated: never contacts api.groq.com.
        process.env.GROQ_API_KEY = 'simulated-groq-never-sent';
        const realFetch = globalThis.fetch;
        globalThis.fetch = (async (url: any, init?: any) => {
            if (new URL(String(url)).hostname === 'api.groq.com') {
                groqCalls++;
                return mode === 'groq-outage'
                    ? new Response('simulated outage', { status: 503 })
                    : new Response('simulated rate limit', { status: 429, headers: { 'retry-after': '30' } });
            }
            return realFetch(url, init);
        }) as typeof fetch;
        assert.deepEqual(getAIProviders().map(p => p.name), ['Groq', providerName], 'production order: Groq first');
    }

    const count = Math.max(1, Math.min(14, Number(sendsArg) || 14));
    const sends = git('log', '--format=%H %cI', '--grep=Newsletter sent', '-n', String(count), 'origin/main')
        .toString().trim().split('\n').map(line => { const [sha, when] = line.split(' '); return { sha, when: new Date(when).toISOString() }; });

    const report: any = { provider: providerName, model: provider.model, mode, budgetMsPerEdition: BUDGET_MS, editions: [] };
    const save = () => { fs.mkdirSync(path.dirname(outFile), { recursive: true }); fs.writeFileSync(outFile, JSON.stringify(report, null, 2) + '\n'); };
    for (const { sha, when } of sends) {
        const docs = snapshot(sha);
        const edition: any = { date: when.slice(0, 10), sendCommit: sha.slice(0, 8) };
        try {
            const baseline = render(docs, when);
            const feedPath = path.join(docs, 'feed.json');
            const feed = JSON.parse(fs.readFileSync(feedPath, 'utf8'));
            const items = mapFeedItemsToArticles(feed.items);
            const candidates = getEditorialReviewCandidates(items, Date.parse(when));
            const recorded = new Map(candidates.filter((a: any) => validDecision({
                approve: a._woodmontApprove, reason: a._woodmontReason, confidence: a._woodmontConfidence,
            })).map((a: any) => [a.id, a._woodmontApprove as boolean]));
            const copies = candidates.map(a => {
                const c: any = { ...a };
                for (const field of VERDICT_FIELDS) delete c[field];
                return c;
            });
            resetDisabledProviders();   // each morning is its own build
            const groqBefore = groqCalls;
            const started = Date.now();
            // Production arguments (src/build/editorial-review.ts): concurrency 3, 1s delay, 4 min.
            const review = await classifyWoodmontBatch(copies, 3, 1000, BUDGET_MS, { batchSize: 10, asOf: new Date(when) });
            const ms = Date.now() - started;
            const byClassifier: Record<string, number> = {};
            for (const c of copies) if (c._woodmontClassifier) byClassifier[c._woodmontClassifier] = (byClassifier[c._woodmontClassifier] || 0) + 1;

            let agree = 0, compared = 0;
            const flips: string[] = [];
            for (const c of copies) {
                if (typeof c._woodmontApprove !== 'boolean') continue;
                // Write the provider's verdict into the feed row the send reads.
                const row = feed.items.find((r: any) => r.id === c.id);
                if (row) for (const field of VERDICT_FIELDS) row[field] = c[field];
                const prior = recorded.get(c.id);
                if (prior === undefined) continue;
                compared++;
                if (prior === c._woodmontApprove) agree++;
                else if (flips.length < 12) flips.push(`${prior ? 'approved→REJECTED' : 'rejected→APPROVED'}: ${String(c.title).slice(0, 100)} | ${String(c._woodmontReason || '').slice(0, 140)}`);
            }
            fs.writeFileSync(feedPath, JSON.stringify(feed));
            const replay = render(docs, when);
            Object.assign(edition, {
                candidates: candidates.length,
                reviewed: review.classified,
                coveragePct: candidates.length ? Math.round(1000 * review.classified / candidates.length) / 10 : 100,
                requests: review.requests,
                ms,
                budgetExhausted: review.budgetExhausted,
                failureReasons: review.failureReasons,
                byClassifier,
                simulatedGroqCalls: groqCalls - groqBefore,
                agreementPct: compared ? Math.round(1000 * agree / compared) / 10 : null,
                compared,
                flips,
                baselineScore: baseline.score,
                score: replay.score,
                baselineEditorial: baseline.editorialScore,
                editorial: replay.editorialScore,
                baselineStories: baseline.articleCount,
                stories: replay.articleCount,
                networkDuringRender: replay.networkRequests,
            });
        } catch (error) {
            edition.error = error instanceof Error ? error.message.slice(0, 300) : 'failed';
        } finally {
            fs.rmSync(path.dirname(docs), { recursive: true, force: true });
        }
        report.editions.push(edition);
        save();
        console.log(JSON.stringify({ date: edition.date, coverage: edition.coveragePct, ms: edition.ms, agreement: edition.agreementPct,
            score: `${edition.baselineScore}→${edition.score}`, failures: edition.failureReasons, error: edition.error }));
    }
    const ok = report.editions.filter((e: any) => !e.error);
    const avg = (f: (e: any) => number) => ok.length ? Math.round(10 * ok.reduce((s: number, e: any) => s + f(e), 0) / ok.length) / 10 : null;
    report.summary = {
        editions: ok.length, errors: report.editions.length - ok.length,
        avgBaselineScore: avg(e => e.baselineScore), avgScore: avg(e => e.score),
        avgCoveragePct: avg(e => e.coveragePct), avgAgreementPct: avg(e => e.agreementPct ?? 0),
        avgSecondsPerEdition: avg(e => e.ms / 1000), budgetExhaustedEditions: ok.filter((e: any) => e.budgetExhausted).length,
        at80: ok.filter((e: any) => e.score >= 80).length, baselineAt80: ok.filter((e: any) => e.baselineScore >= 80).length,
    };
    save();
    console.log('SUMMARY ' + JSON.stringify(report.summary));
}
main().catch(error => { console.error(error instanceof Error ? error.message : 'harness failed'); process.exitCode = 1; });
