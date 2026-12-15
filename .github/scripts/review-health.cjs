// Capture aggregates only. Never publish prompts, provider payloads, keys or headlines.
const fs = require('node:fs');
const historyPath = 'docs/editorial-review-history.csv';
const columns = 'dateET,runId,attempt,phase,completedUTC,candidates,reviewed,coveragePct,freshReviews,cacheHits,approved,rejected,failed,deferred,requests,singleRetries,budgetExhausted,providerErrors,status';
const title = 'Newsletter AI review needs attention';
const marker = '<!-- newsletter-review-health-v1 -->';
const count = n => Number.isSafeInteger(n) && n >= 0;

function measure(report, phase, runId, attempt, started, now = Date.now()) {
    const r = report?.editorialReview;
    const timestamp = Date.parse(report?.generatedAt);
    const valid = timestamp >= started && timestamp <= now && r &&
        [r.candidates,r.classified,r.failed,r.deferred,r.approved,r.rejected].every(count) &&
        r.classified + r.failed + r.deferred === r.candidates &&
        r.approved + r.rejected === r.classified &&
        (r.cacheHits === undefined || (count(r.cacheHits) && r.cacheHits <= r.classified));
    const at = new Date(valid ? timestamp : now);
    const fields = {
        dateET: at.toLocaleDateString('sv-SE',{timeZone:'America/New_York'}),
        runId, attempt, phase, completedUTC: at.toISOString(),
    };
    if (!valid) return {...fields, status:'missing'};
    const errors = Object.entries(r.failureReasons || {}).filter(([key,n]) =>
        /^(Groq|Cerebras|NVIDIA):[a-z0-9:-]{1,50}$/i.test(key) && count(n) && n > 0);
    const hits = r.cacheHits ?? 0;
    const pct = r.candidates ? Math.round(1000*r.classified/r.candidates)/10 : null;
    return {...fields, candidates:r.candidates, reviewed:r.classified, coveragePct:pct,
        freshReviews:r.classified-hits, cacheHits:hits, approved:r.approved, rejected:r.rejected,
        failed:r.failed, deferred:r.deferred, requests:count(r.requests) ? r.requests : null,
        singleRetries:count(r.singleRetries) ? r.singleRetries : null, budgetExhausted:r.budgetExhausted === true,
        providerErrors:errors.map(([key,n])=>key+' x'+n).join(' | '),
        status:!r.candidates ? 'empty' : r.classified*10 <= r.candidates*9 ? 'low' : 'ok'};
}

function append(csv, rows) {
    const lines = csv.trim().split(/\r?\n/).filter(Boolean);
    if (lines.length && lines.shift() !== columns) throw Error('Unexpected review history schema');
    const key = line => line.split(',').slice(1,4).join(',');
    const byRun = new Map(lines.map(line => [key(line),line]));
    for (const row of rows) {
        const line = columns.split(',').map(k => row[k] ?? '').join(',');
        byRun.set(key(line),line);
    }
    return [columns,...[...byRun.values()].sort((a,b)=>a.split(',')[4].localeCompare(b.split(',')[4]))].join('\n')+'\n';
}

function describe(rows) {
    const last = rows.at(-1);
    const summary = rows.map(r => {
        const rate = r.coveragePct == null ? r.status : r.reviewed+'/'+r.candidates+' ('+r.coveragePct+'%)';
        return '- '+r.phase+' — '+rate+' · new '+(r.freshReviews ?? '–')+' · cached '+(r.cacheHits ?? '–')+
            ' · failed '+(r.failed ?? '–')+' · deferred '+(r.deferred ?? '–')+' · requests '+(r.requests ?? '–')+
            (r.providerErrors ? ' · '+r.providerErrors : '');
    }).join('\n');
    const problems = [];
    if (last.status !== 'ok') problems.push('Final review '+last.status+' (target above 90%)');
    if (rows.some(r=>/http-(401|402|403|404|410)\b/.test(r.providerErrors || ''))) problems.push('Provider access, billing or model failure');
    return {summary, problems};
}

async function alert({github, context, core}, rows) {
    const {summary,problems} = describe(rows);
    const repo = context.repo;
    const url = process.env.GITHUB_SERVER_URL+'/'+repo.owner+'/'+repo.repo+'/actions/runs/'+context.runId;
    const message = problems.length ? problems.join('. ') : 'Final review above target with no hard provider errors';
    const body = [marker,'[Build '+context.runId+']('+url+')',message,summary,
        'The two passes overlap. Use the final pass for coverage. Cached decisions count separately from new model calls.',
        'Check provider credits for 402, rate limits for 429, and model access for 401/403/404/410. This alert does not block delivery.'].join('\n\n');
    if (problems.length) core.warning(message);
    const issues = github.rest.issues;
    const open = await github.paginate(issues.listForRepo,{...repo,state:'open',creator:'github-actions[bot]',per_page:100});
    const prior = open.find(i=>!i.pull_request && i.user?.login==='github-actions[bot]' && i.title===title && i.body?.startsWith(marker));
    if (prior) await issues.update({...repo,issue_number:prior.number,body,state:problems.length?'open':'closed'});
    else if (problems.length) await issues.create({...repo,title,body});
}

async function run(api) {
    const {GITHUB_RUN_ID:id,GITHUB_RUN_ATTEMPT:attempt,RUNNER_TEMP:dir} = process.env;
    if (!/^\d+$/.test(id) || !/^\d+$/.test(attempt)) throw Error('Invalid review run identity');
    const rows = [];
    for (const phase of ['scraper','final']) {
        if (phase==='scraper' && process.env.SCRAPED!=='success') continue;
        let report;
        try { report = JSON.parse(fs.readFileSync(phase==='final'?'docs/feed-health.json':dir+'/scraper-health.json','utf8')); }
        catch { /* record missing data instead of inferring 100% */ }
        rows.push(measure(report,phase,id,attempt,Number(process.env[phase.toUpperCase()+'_START'])*1000));
    }
    const csv = fs.existsSync(historyPath) ? fs.readFileSync(historyPath,'utf8') : '';
    fs.writeFileSync(historyPath+'.tmp',append(csv,rows));
    fs.renameSync(historyPath+'.tmp',historyPath);
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY,'## Editorial review coverage\n\n'+describe(rows).summary+'\n\nTarget above 90% on the final pass. Do not add overlapping passes.\n');
    await alert(api,rows);
}
module.exports = {measure,append,describe,alert,run};
