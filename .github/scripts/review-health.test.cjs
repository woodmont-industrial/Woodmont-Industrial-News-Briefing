const assert = require('node:assert/strict');
const fs = require('node:fs');
const {measure,append,describe,run} = require('./review-health.cjs');
const now = Date.parse('2026-10-16T01:00:00Z');
const ok = {candidates:100,classified:91,approved:80,rejected:11,failed:2,deferred:7,
    requests:6,singleRetries:1,cacheHits:51, failureReasons:{'Groq:http-429':2,'private data':1}};
const report = editorialReview => ({generatedAt:new Date(now).toISOString(), editorialReview});
const phase = (r,stage='final',id='10') => measure(report(r),stage,id,'1',now-5000,now);
const row = phase(ok);
assert.equal(row.dateET,'2026-10-15');
assert.equal(row.freshReviews,40);
assert.equal(row.coveragePct,91);
assert.equal(row.status,'ok');
assert.equal(row.providerErrors,'Groq:http-429 x2');
assert.equal(phase({...ok,classified:90,approved:79,deferred:8}).status,'low');
assert.equal(phase({...ok,cacheHits:92}).status,'missing');
assert.equal(phase({status:'failed-before-completion'}).status,'missing');
assert.equal(phase({candidates:0,classified:0,approved:0,rejected:0,failed:0,deferred:0}).status,'empty');
assert.equal(measure(report(ok),'final','1','1',now+1000,now+2000).status,'missing');
const scraper = phase({...ok,failureReasons:{'Cerebras:http-402':1}},'scraper');
assert.equal(describe([scraper,row]).problems.length,1);
const csv = append('',[scraper,row,phase(ok,'final','11')]);
assert.equal(append(csv,[row]),csv);
assert.equal(csv.trim().split('\n').length,4);
assert.ok(!csv.includes('private data'));

async function drill() {
    const live = r => ({...report(r), generatedAt:new Date().toISOString()});
    const root = fs.mkdtempSync(require('node:os').tmpdir()+'/review-health-');
    const cwd = process.cwd();
    const prev = {...process.env};
    try {
        process.chdir(root);
        fs.mkdirSync('docs');
        Object.assign(process.env,{RUNNER_TEMP:root,SCRAPED:'success',GITHUB_RUN_ID:'10',GITHUB_RUN_ATTEMPT:'1',
            GITHUB_STEP_SUMMARY:root+'/summary',GITHUB_SERVER_URL:'https://example.test',SCRAPER_START:'1',FINAL_START:'1'});
        const writes = [];
        const issues = {listForRepo(){},create:async x=>writes.push({...x,state:'open'}),update:async x=>writes.push(x)};
        const api = {core:{warning(){}},context:{runId:10,repo:{owner:'demo',repo:'test'}},
            github:{rest:{issues},paginate:async()=>writes.length ? [{...writes[0],user:{login:'github-actions[bot]'},number:5}] : []}};
        fs.writeFileSync('scraper-health.json',JSON.stringify(live(ok)));
        fs.writeFileSync('docs/feed-health.json',JSON.stringify(live({...ok,failureReasons:{'Cerebras:http-402':1}})));
        await run(api);
        await run(api);
        assert.equal(writes.length,2);
        assert.equal(writes[1].issue_number,5);
        assert.equal(writes[1].state,'open');
        assert.match(writes[1].body,/Cerebras:http-402/);
        assert.equal(fs.readFileSync('docs/editorial-review-history.csv','utf8').trim().split('\n').length,3);
        process.env.SCRAPED='skipped';
        process.env.GITHUB_RUN_ID='11';
        fs.writeFileSync('docs/feed-health.json',JSON.stringify(live(ok)));
        await run(api);
        assert.equal(writes[2].state,'closed');
        assert.equal(writes[2].issue_number,5);
        assert.doesNotMatch(writes[2].body,/scraper|private data/);
        assert.match(fs.readFileSync('summary','utf8'),/91\/100/);
        assert.equal(fs.readFileSync('docs/editorial-review-history.csv','utf8').trim().split('\n').length,4);
    } finally {
        process.chdir(cwd);
        process.env=prev;
        fs.rmSync(root,{recursive:true,force:true});
    }
}
drill().then(()=>console.log('PASS review tracking and alert lifecycle')).catch(e=>{console.error(e);process.exitCode=1;});
