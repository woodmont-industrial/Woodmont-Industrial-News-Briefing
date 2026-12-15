/** Offline transport regression. Reuse recorded answers only, never invent missing decisions.
 * node --import tsx scripts/replay-editorial-batches.ts <pre-send docs> <ISO send time>
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { classifyWoodmontBatch } from '../src/filter/llm-classifier.js';
import { validDecision } from '../src/filter/editorial-cache.js';
import { getEditorialReviewCandidates } from '../src/build/editorial-review.js';
import { mapFeedItemsToArticles } from '../src/server/newsletter-filters.js';
import { isWoodmontSubject } from '../src/shared/region-data.js';

async function main() {
    const [, , docs, instant] = process.argv;
    assert.ok(docs && Number.isFinite(Date.parse(instant)), 'Specify pre-send docs and ISO timestamp');
    const temp = mkdtempSync(join(tmpdir(),'batch-replay-'));
    const build = join(temp,'docs');
    const fetch = globalThis.fetch;
    const env = {...process.env};
    try {
        cpSync(docs, build, {recursive:true});
        const render = () => {
            const out = join(temp,'result.json');
            execFileSync(process.execPath,['--import','tsx','scripts/replay-editorial-email.ts',build,out,instant],
                {env:{PATH:process.env.PATH,TZ:'America/New_York'},stdio:'pipe',timeout:90000});
            return JSON.parse(readFileSync(out,'utf8'));
        };
        const original = render();
        const filename = join(build,'feed.json');
        const feed = JSON.parse(readFileSync(filename,'utf8'));
        const items = mapFeedItemsToArticles(feed.items);
        const candidates = getEditorialReviewCandidates(items, Date.parse(instant));
        const recorded = candidates.filter((a:any) => validDecision({
            approve:a._woodmontApprove, reason:a._woodmontReason, confidence:a._woodmontConfidence
        }));
        assert.ok(recorded.length > 0);
        const decisions = recorded.map((a:any) => ({
            approve:a._woodmontApprove, reason:a._woodmontReason, confidence:a._woodmontConfidence,
        }));
        process.env.GROQ_API_KEY = 'offline';
        delete process.env.CEREBRAS_API_KEY;
        let single = 0;
        globalThis.fetch = async (_,init) => {
            const prompt = JSON.parse(String(init!.body)).messages[1].content;
            const result = prompt.startsWith('[') ? {results:JSON.parse(prompt).reverse().map(({id}:{id:string}) =>
                ({id, ...decisions[Number(id.slice(1))]}))} : decisions[single++];
            return Response.json({choices:[{message:{content:JSON.stringify(result)}}]});
        };
        async function replay(batchSize:number, cacheFile?:string) {
            single = batchSize === 1 ? 0 : recorded.length - 1;
            const copy = recorded.map(a => ({...a, _woodmontApprove: undefined, _woodmontReason: undefined,
                _woodmontConfidence: undefined}));
            const stats = await classifyWoodmontBatch(copy,1,0,30000,{batchSize,cacheFile});
            assert.equal(stats.classified, copy.length);
            copy.forEach((a,i) => {
                const row = feed.items[items.indexOf(recorded[i])];
                assert.equal(a._woodmontApprove, decisions[i].approve);
                assert.equal(a._woodmontReason, decisions[i].reason.slice(0,300));
                assert.equal(a._woodmontConfidence, decisions[i].confidence);
                Object.assign(row,{_woodmontApprove:a._woodmontApprove,_woodmontReason:a._woodmontReason,
                    _woodmontConfidence:a._woodmontConfidence});
            });
            return stats;
        }
        const cache = join(temp,'cache.json');
        const previous = await replay(1);
        const cold = await replay(10,cache);
        const warm = await replay(10,cache);
        assert.equal(warm.requests,0);
        writeFileSync(filename,JSON.stringify(feed));
        const after = render();
        assert.deepEqual(after.sections,original.sections);
        assert.deepEqual(after.renderedIds,original.renderedIds);
        assert.equal(after.score,original.score);
        assert.equal(after.editorialScore,original.editorialScore);
        console.log(JSON.stringify({mode:'recorded decisions only',candidates:candidates.length,
            recorded:recorded.length,companyCandidates:candidates.filter(a=>isWoodmontSubject(a.title)).length,
            companyRecorded:recorded.filter(a=>isWoodmontSubject(a.title)).length,
            singleRequests:previous.requests,batchRequests:cold.requests,warmRequests:warm.requests,
            rendered:after.articleCount,score:after.score,editorial:after.editorialScore,network:after.networkRequests}));
    } finally {
        globalThis.fetch = fetch;
        process.env = env;
        rmSync(temp,{recursive:true,force:true});
    }
}
main().catch(err => {console.error(err);process.exitCode=1;});
