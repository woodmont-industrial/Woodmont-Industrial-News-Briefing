import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { classifyWoodmontBatch } from './llm-classifier.js';
import { resetDisabledProviders } from './ai-provider.js';
import type { NormalizedItem } from '../types/index.js';

const dir = mkdtempSync(join(tmpdir(), 'review-test-'));
const cacheFile = join(dir, 'test.json');
const input = (n: number): NormalizedItem[] => Array.from({length:n}, (_, i) => ({
    id: String(i), title: i ? 'Example tenant leases warehouse ' + i : 'Woodmont Industrial Partners leases NJ warehouse',
    link: 'https://example.test/' + i, pubDate: '2026-12-14T12:00:00Z', source: 'Example', description: '',
}));
const answer = (approve: boolean) => ({approve, confidence: 91, reason: 'Example decision'});
const reply = (value: unknown) => new Response(JSON.stringify({choices: [{message: {
    content: typeof value === 'string' ? value : JSON.stringify(value),
}}]}));
const call = (items: NormalizedItem[], file?: string, opts = {}) =>
    classifyWoodmontBatch(items, 3, 0, 5000, {batchSize: 10, cacheFile: file, ...opts});

async function main() {
    const original = globalThis.fetch;
    const env = {...process.env};
    try {
        process.env.GROQ_API_KEY = 'synthetic-test-key';
        delete process.env.CEREBRAS_API_KEY;
        delete process.env.GROQ_MODEL;
        const fixture = input(189);
        const good: typeof fetch = async (_, init) => {
            const user = JSON.parse(String(init!.body)).messages[1].content;
            if (!user.startsWith('[')) return reply(answer(true));
            const rows = JSON.parse(user);
            assert.ok(rows.length <= 10);
            return reply({results: rows.reverse().map(({id}: {id:string}) =>
                ({id, ...answer(Number(id.slice(1)) % 2 === 0)}))});
        };
        globalThis.fetch = good;
        const cold = await call(fixture, cacheFile);
        assert.equal(cold.requests, 19);
        assert.equal(cold.classified, 189);
        fixture.forEach((a:any, i) => assert.equal(a._woodmontApprove, i % 2 === 0));
        const reviewed = Date.parse((fixture[0] as any)._woodmontClassifiedAt);
        const stored = JSON.parse(readFileSync(cacheFile, 'utf8'));
        const age = (hours:number) => {
            for (const row of Object.values<any>(stored)) row.reviewedAt = new Date(reviewed - hours * 3600000).toISOString();
            writeFileSync(cacheFile, JSON.stringify(stored));
        };
        const next = input(189);
        const warm = await call(next, cacheFile, {asOf: new Date(reviewed + 86400000)});
        assert.equal(warm.cacheHits, 189);
        assert.equal(warm.requests, 0);
        assert.deepEqual(next, fixture);
        const saved = readFileSync(cacheFile, 'utf8');
        assert.ok(!saved.includes('synthetic-test-key') && !saved.includes('example.test'));
        next[0].description = 'Updated terms';
        assert.equal((await call(next, cacheFile)).cacheHits, 188);
        age(49);
        assert.equal((await call(input(2), cacheFile)).cacheHits, 0);
        assert.equal((await call(input(2), cacheFile, {rubric: {version:'next',systemPrompt:'Updated'}})).cacheHits, 0);
        process.env.GROQ_MODEL = 'different-model';
        assert.equal((await call(input(2), cacheFile)).cacheHits, 0);
        writeFileSync(cacheFile, '{broken');
        assert.equal((await call(input(2), cacheFile)).classified, 2);

        const mixed = input(5);
        const singles: string[] = [];
        globalThis.fetch = async (_, init) => {
            const user = JSON.parse(String(init!.body)).messages[1].content;
            if (!user.startsWith('[')) { singles.push(user); return reply(answer(true)); }
            return reply({results: [
                {id:'a4', ...answer(false)}, {id:'a0', ...answer(true)},
                {id:'a2', ...answer(false)}, {id:'a2', ...answer(true)},
                {id:'a3', ...answer(false), confidence:200}, {id:'unknown', ...answer(false)}
            ]});
        };
        const partial = await call(mixed);
        assert.equal(partial.singleRetries, 3);
        assert.equal(partial.classified, 5);
        assert.equal((mixed[4] as any)._woodmontApprove, false);
        assert.deepEqual(singles.map(s => s.match(/warehouse (\d)/)?.[1]), ['1','2','3']);
        globalThis.fetch = async () => reply('malformed');
        const failed = await call(mixed, join(dir,'failed'));
        assert.equal(failed.requests, 6);
        assert.equal(failed.failed, 5);
        assert.equal((mixed[4] as any)._woodmontApprove, false);
        assert.equal(readFileSync(join(dir,'failed'),'utf8'), '{}');

        process.env.CEREBRAS_API_KEY = 'synthetic-test-key';
        // Groq-first editorial pass (2026-12-17): the first provider's 402 fails over to Cerebras.
        globalThis.fetch = async (url, init) => String(url).includes('groq')
            ? new Response('', {status: 402}) : good(url, init);
        const failover = await call(input(20));
        assert.equal(failover.failureReasons['Groq:http-402'], 1);
        assert.equal(failover.classified, 20);
        let attempts = 0;
        globalThis.fetch = async (url, init) => attempts++ === 0
            ? new Response('', {status:429,headers:{'retry-after':'1'}}) : good(url, init);
        const recovered = await call(input(10));
        assert.equal(recovered.requests, 2);
        assert.equal(recovered.singleRetries, 0);
        assert.equal(recovered.classified, 10);
        globalThis.fetch = async () => new Response('', {status:429,headers:{'retry-after':'3600'}});
        const limited = await call(input(20));
        assert.equal(limited.requests, 1);
        assert.equal(limited.deferred, 20);
        console.log('PASS: 189 simulated decisions in 19 requests, zero on repeat, partial repair and failover');
    } finally {
        globalThis.fetch = original;
        process.env = env;
        resetDisabledProviders();
        rmSync(dir,{recursive:true,force:true});
    }
}
main().catch(e => { console.error(e); process.exitCode = 1; });
