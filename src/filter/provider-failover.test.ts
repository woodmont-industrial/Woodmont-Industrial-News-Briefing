/**
 * Mixed-provider failure simulations for the editorial review (2026-12-17).
 * Synthetic stories and simulated provider answers only; no network.
 */
import assert from 'node:assert/strict';
import { classifyWoodmontBatch } from './llm-classifier.js';
import { getAIProviders, noteProviderOutcome, resetDisabledProviders, isProviderDisabled, CONSECUTIVE_FAILURE_LIMIT } from './ai-provider.js';
import type { NormalizedItem } from '../types/index.js';

const names = ['GROQ_API_KEY', 'CEREBRAS_API_KEY', 'NVIDIA_API_KEY', 'NVIDIA_MODEL', 'NVIDIA_ENABLED', 'GROQ_MODEL', 'CEREBRAS_MODEL'];
const saved = Object.fromEntries(names.map(n => [n, process.env[n]]));
const originalFetch = globalThis.fetch;
let passed = 0;
const check = (value: unknown, message: string) => { assert.ok(value, message); passed++; };

const stories = (n: number): NormalizedItem[] => Array.from({ length: n }, (_, i) => ({
    id: 'synthetic-' + i, title: `Example Tenant ${i} leases a 120,000 SF industrial warehouse in Edison, New Jersey`,
    description: '', source: 'Example publication', link: 'https://example.test/' + i, pubDate: new Date().toISOString(),
}));
const approve = () => new Response(JSON.stringify({ choices: [{ message: { content:
    JSON.stringify({ approve: true, reason: 'Real industrial warehouse lease', confidence: 95 }) } }] }), { status: 200 });
const garbage = () => new Response(JSON.stringify({ choices: [{ message: { content: 'not json at all' } }] }), { status: 200 });
const host = (url: unknown) => String(url).includes('groq') ? 'Groq' : String(url).includes('nvidia') ? 'NVIDIA' : 'Cerebras';

function configure(providers: string[]) {
    for (const n of names) delete process.env[n];
    resetDisabledProviders();
    if (providers.includes('Groq')) process.env.GROQ_API_KEY = 'synthetic-test-credential';
    if (providers.includes('Cerebras')) process.env.CEREBRAS_API_KEY = 'synthetic-test-credential';
    if (providers.includes('NVIDIA')) Object.assign(process.env, { NVIDIA_API_KEY: 'synthetic-test-credential',
        NVIDIA_MODEL: 'example/nvidia-model', NVIDIA_ENABLED: 'true' });
}

async function main() {
    try {
        // 1. Healthy Groq: the backup is never called, and coverage matches Groq alone.
        for (const set of [['Groq'], ['Groq', 'NVIDIA']]) {
            configure(set);
            const calls: string[] = [];
            globalThis.fetch = (async (url: unknown) => { calls.push(host(url)); return approve(); }) as typeof fetch;
            const r = await classifyWoodmontBatch(stories(12), 1, 0, 30000);
            check(r.coveragePct === 100 && r.failed === 0, `${set.join('+')}: full coverage with a healthy Groq`);
            check(calls.every(c => c === 'Groq'), `${set.join('+')}: a healthy Groq means no backup calls`);
        }

        // 2. Failing backup: NVIDIA returns unusable answers while Groq is rate-limited.
        //    Three in a row switch NVIDIA off for the run.
        configure(['Groq', 'NVIDIA']);
        {
            const calls: string[] = [];
            let groqLimited = true;
            globalThis.fetch = (async (url: unknown) => {
                const name = host(url); calls.push(name);
                if (name === 'Groq') return groqLimited ? new Response('', { status: 429, headers: { 'retry-after': '1' } }) : approve();
                return garbage();
            }) as typeof fetch;
            const first = await classifyWoodmontBatch(stories(6), 1, 0, 4000);
            check(calls.filter(c => c === 'NVIDIA').length === CONSECUTIVE_FAILURE_LIMIT, 'NVIDIA gets exactly three tries, then the breaker trips');
            check(isProviderDisabled('NVIDIA'), 'NVIDIA is off for the rest of the run');
            check(first.failureReasons['NVIDIA:no-json'] === CONSECUTIVE_FAILURE_LIMIT, 'each failed answer stays visible in diagnostics');
            groqLimited = false;
            calls.length = 0;
            const second = await classifyWoodmontBatch(stories(4), 1, 0, 30000);
            check(second.coveragePct === 100 && calls.every(c => c === 'Groq'), 'a later pass skips the tripped provider and Groq covers everything');
        }

        // 3. Failing primary with a healthy backup: Groq is switched off after three
        //    unusable answers and NVIDIA finishes the review.
        configure(['Groq', 'NVIDIA']);
        {
            const calls: string[] = [];
            globalThis.fetch = (async (url: unknown) => { const n = host(url); calls.push(n); return n === 'Groq' ? garbage() : approve(); }) as typeof fetch;
            const r = await classifyWoodmontBatch(stories(10), 1, 0, 30000);
            check(r.coveragePct === 100, 'the healthy backup completes the review');
            check(calls.filter(c => c === 'Groq').length === CONSECUTIVE_FAILURE_LIMIT, 'Groq is not retried after the breaker trips');
        }

        // 4. Sole provider: the breaker never removes the last provider, so it keeps trying.
        configure(['Groq']);
        {
            let groqCalls = 0, n = 0;
            globalThis.fetch = (async () => { groqCalls++; return ++n <= 4 ? garbage() : approve(); }) as typeof fetch;
            const r = await classifyWoodmontBatch(stories(8), 1, 0, 30000);
            check(!isProviderDisabled('Groq'), 'the only provider is never switched off by the breaker');
            check(r.classified >= 4 && groqCalls > CONSECUTIVE_FAILURE_LIMIT, 'it recovers once answers become usable');
        }

        // 5. A usable answer resets the count; 429s never count toward it.
        configure(['Groq', 'NVIDIA']);
        const both = getAIProviders();
        noteProviderOutcome('NVIDIA', false, both);
        noteProviderOutcome('NVIDIA', false, both);
        noteProviderOutcome('NVIDIA', true, both);
        noteProviderOutcome('NVIDIA', false, both);
        noteProviderOutcome('NVIDIA', false, both);
        check(!isProviderDisabled('NVIDIA'), 'failures must be consecutive');
        configure(['Groq', 'NVIDIA']);
        {
            let nvidia = 0;
            globalThis.fetch = (async (url: unknown) => host(url) === 'Groq'
                ? new Response('', { status: 503 })
                : (++nvidia, new Response('', { status: 429, headers: { 'retry-after': '0' } }))) as typeof fetch;
            await classifyWoodmontBatch(stories(3), 1, 0, 1500);
            check(!isProviderDisabled('NVIDIA'), 'rate limits pause a provider but never trip the breaker');
        }
        console.log(`PASS: ${passed} provider failover simulations`);
    } finally {
        globalThis.fetch = originalFetch;
        resetDisabledProviders();
        for (const n of names) { if (saved[n] === undefined) delete process.env[n]; else process.env[n] = saved[n]; }
    }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
