/** Fixed-input email comparisons; optional public pages only, never AI or delivery. */
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {execFileSync} from 'node:child_process';
import {enrichNewsletterFacts} from '../src/build/newsletter-facts.js';
import {mapFeedItemsToArticles} from '../src/server/newsletter-filters.js';
import {writeEditorialFeed} from '../src/build/editorial-review.js';
import refs from '../src/feeds/article-source-references.json' with {type:'json'};

const root=fs.mkdtempSync(path.join(os.tmpdir(),'newsletter-fixed-input-'));
const baseline=path.join(root,'baseline');
const replay=path.resolve('scripts/replay-editorial-email.ts');
const live=process.argv.includes('--public-facts');
const dates=[['2026-10-27','83ab3d84aafc2ae4a12462bfeaae369abc329b36'],
    ['2026-10-28','a4ebfc468bae4d1459481c7bd0e3f795f9391029'],
    ['2026-10-30','d7af65a713937c760528c00c0a717505e17ca0d3'],
    ['2026-11-02','b6393703ebf928e2229d31bce0ae0ee9e02028d7'],
    ['2026-11-03','341ffeb1f6b34fb3175e68f21e82521060f1fbe8']];
// Optional local copy of the exact public send-time docs; CI reads the pinned git object.
const localOct30At=process.argv.indexOf('--oct30-input');
const localOct30=localOct30At<0?null:path.resolve(process.argv[localOct30At+1]);
const localHistoryAt=process.argv.indexOf('--history-input');
const localHistory=localHistoryAt<0?null:path.resolve(process.argv[localHistoryAt+1]);
const localNov2At=process.argv.indexOf('--nov2-input');
const localNov2=localNov2At<0?null:path.resolve(process.argv[localNov2At+1]);
const localNov3At=process.argv.indexOf('--nov3-input');
const localNov3=localNov3At<0?null:path.resolve(process.argv[localNov3At+1]);
const nov3Published=[
    '2d75705e68a9df33b57057ffaa162b28c170a0ec','6c0b824723b1bbf6e4bbf3bf6230ae76b1c515b4',
    'e49f1b7bec26b71fc7ddc1ee68a977d6d29a263c','fb4150a5d322c2f9287613a1f009f8a20a5a4724',
    'cabe8daf6b75f8fb147178cc47c55d3b4c16a3e5','476d638633670facc961f67e198412cb55e1960e',
].sort();
const nov2Published=[
    '0cb67cbe174c424085536bfc6a595a12270d120d','72a67868280d5f4ee29d0ecc4640ebba9035e2a2',
    '86f2658e6b9169e32fce35ef154e2af372251c92','b459ba4b50ad3cb167fd300592925fcca59c75e5',
    'b89ffe613946d6c553a5647fb8480b03a8e6ca73','b6a8017e8448e7f13ab7d5bafd720dbfbc759090',
].sort();
const oct30Published=[
    '85943a55b76053a1d16b3c1081b88b2928d1a177','a26ea4986f40226022eb7629689c2b74983482de',
    'c6439aedf30b6b28ce6a96c43c924c1f7c93aa6e','c8bd1d8cce5a3599acdf3607e8357f8236f9c291',
    '0ee38aa53ef9b71a1dc03837c8f4312d37ece80c','18a9252293dc3fb891f64c5f17174d23b9bed228',
    'e26622640adf84365e04f833184ad8567ffeeaff',
].sort();
const files=['feed.json','sent-articles.json','preferences/reserve-pool.json','scoring-weights.json',
    'included-articles.json','excluded-articles.json','weekly-top-articles.json','feed-health.json','build-receipt.json'];
const report:any={publicPageCheck:live,results:[]};
const run=(docs:string,cwd:string,date:string,label:string)=>{
    const output=path.join(root,date+'-'+label+'.json');
    const instant=date+(date>='2026-11-02'?'T13:00:20Z':'T12:00:20Z'); // 08:00 Eastern for these fixed dates, including the DST change.
    execFileSync(process.execPath,['--import',path.resolve('node_modules/tsx/dist/loader.mjs'),replay,docs,output,instant],
        {cwd,env:{PATH:process.env.PATH,TZ:'America/New_York'},stdio:'pipe',timeout:120000});
    const {stages,...result}=JSON.parse(fs.readFileSync(output,'utf8'));
    return result;
};
async function main(){
    execFileSync('git',['worktree','add','--detach',baseline,'ca77b937d22943407cff4392cbd23b54c3bbd84c'],{stdio:'pipe'});
    fs.symlinkSync(path.resolve('node_modules'),path.join(baseline,'node_modules'),'dir');
    const actual=JSON.parse(localOct30?fs.readFileSync(path.join(localOct30,'weekly-top-articles.json'),'utf8'):
        execFileSync('git',['show','845d27aac2cef07772fbde4f8d5b5b7464ddce98:docs/weekly-top-articles.json'],{encoding:'utf8'}));
    for(const [date,ref] of dates){
        const docs=path.join(root,date);fs.mkdirSync(docs);
        for(const file of files){const output=path.join(docs,file);fs.mkdirSync(path.dirname(output),{recursive:true});
            const localDocs=date==='2026-11-03'?localNov3:date==='2026-11-02'?localNov2:date==='2026-10-30'?localOct30:localHistory&&path.join(localHistory,date);
            fs.writeFileSync(output,localDocs?fs.readFileSync(path.join(localDocs,file)):
                execFileSync('git',['show',`${ref}:docs/${file}`],{maxBuffer:32000000}));}
        const before=run(docs,baseline,date,'before');
        assert.deepEqual(before.renderedIds,date==='2026-11-03'?nov3Published:date==='2026-11-02'?nov2Published:date==='2026-10-30'?oct30Published:actual.week[date].map((a:any)=>a.id).sort(),
            'baseline reproduces the published issue');
        const after=run(docs,process.cwd(),date,'after');
        assert.equal(before.networkRequests,0);assert.equal(after.networkRequests,0);
        const result:any={date,before,after};report.results.push(result);
        const winterSale='b796663e4839029bdbf75bcc55975083830bbb97';
        // The same $133M Winter Haven sale went out October 23 under the broker's headline
        if(date<'2026-11-01')assert.ok(!after.sections.transactions.includes(winterSale),'the Winter Haven sale sent October 23 is a repeat');
        assert.ok(!after.sections.relevant.includes('14f68ade960e1446c8f3ff94834a91b673293451'),'the rejected office/personnel item stays out');
        if (date === '2026-10-28') {
            assert.ok(after.sections.relevant.includes('7120f30eb46f5c0dc930404fbb49b745c51224e1'),
                'the real Allentown groundbreaking renders in Relevant, including its former-company wording');
        }
        if (date === '2026-10-30') {
            const listing='0ee38aa53ef9b71a1dc03837c8f4312d37ece80c';
            assert.ok(!after.sections.transactions.includes(listing),'an offer of space is not a completed transaction');
            for (const id of ['e26622640adf84365e04f833184ad8567ffeeaff',
                'c8bd1d8cce5a3599acdf3607e8357f8236f9c291','c6439aedf30b6b28ce6a96c43c924c1f7c93aa6e']) {
                assert.ok(!after.renderedIds.includes(id)&&!after.weekInReviewIds.includes(id),'catalog/stock/opposition artifact stays out');
            }
            for (const id of ['85943a55b76053a1d16b3c1081b88b2928d1a177','a26ea4986f40226022eb7629689c2b74983482de'])
                assert.ok(after.sections.relevant.includes(id),'the real industrial report and manufacturing lease survive');
        }
        if (date === '2026-11-02') {
            // Four: the opposition-led poll is a non-story, one occupier opening from two publishers ships once,
            // and a headline already sent on October 19 is still inside the 30-day pool
            assert.ok(!after.renderedIds.includes('cc3e0a316b1c4699232926e52256863ef1a08aac'),'the opposition-led poll stays out');
            assert.equal(['b459ba4b50ad3cb167fd300592925fcca59c75e5','ad329057bf3aaafc0627ae9fe3b42800f835ba91']
                .filter(id=>after.renderedIds.includes(id)).length,1,'the same distribution-center opening renders once');
            assert.ok(!after.renderedIds.includes('ec19570414edb09798a27ed5d5889c66ba47527a'),'an expansion headline sent two weeks earlier is a repeat');
            // Six since 2026-12-01: fill steps skip stories the final gate would remove before counting
            // them. Since 2026-12-03 automatic backfill is limited to 14 days by publisher date, so the
            // two older Florida stories that used to fill those slots (Lake County warehouse-park
            // zoning, 20 days old; Orlando Q3 market report, 21 days old) are excluded and six fresh
            // stories (2-6 days old) render instead.
            assert.equal(after.sections.relevant.length,7,'the November 2 replay also recovers the district approval');
            assert.ok(after.sections.relevant.includes('78ccd5c481456be44fe02bb9ee24dce2ddd0198b'),
                'a PA district approval is distinct from prior zoning challenges and moratorium news');
            assert.ok(!after.renderedIds.includes('a20e4935d98407eb22ff0d0174ca86a4adf84c11'),
                'the second version of the same district approval stays out');
            for (const id of ['c022d1cdf98fce4e8ab53f6eccb3621e5626cae6','044a94a71c7956123a1902259cb7c76e72c3cba8'])
                assert.ok(!after.renderedIds.includes(id),'stories older than the 14-day backfill limit stay out');
            assert.equal(after.articleCount,after.renderedIds.length,'every counted article is visible');
            assert.ok(!after.sections.availabilities.includes('b6a8017e8448e7f13ab7d5bafd720dbfbc759090'),
                'a construction announcement is not offered space');
            assert.ok(!after.renderedIds.includes('0cb67cbe174c424085536bfc6a595a12270d120d'),
                'the current cached editorial rejection remains blocking until a real reclassification');
        }
        if (date === '2026-11-03') {
            assert.ok(!after.sections.transactions.includes('cabe8daf6b75f8fb147178cc47c55d3b4c16a3e5'),
                'a national venture cannot re-enter Transactions through reserves without property geography');
            assert.equal(after.articleCount,after.renderedIds.length,'every counted article is visible');
            assert.equal(after.sections.people.length,0,'this fix does not claim new People supply');
        }
        if(live){
            const items=mapFeedItemsToArticles(JSON.parse(fs.readFileSync(path.join(docs,'feed.json'),'utf8')).items);
            // Audit the entire normal-day feed, with separate caches for the
            // automatic path and the explicit canonical-reference repairs.
            const automatic = structuredClone(items);
            const automaticStats = await enrichNewsletterFacts(automatic, {
                cachePath: path.join(root, 'automatic-cache.json'),
                now: new Date(), sourceReferences: [],
            });
            const automaticDocs = path.join(root, date + '-automatic-docs');
            fs.cpSync(docs, automaticDocs, {recursive: true});
            writeEditorialFeed(automatic, path.join(automaticDocs, 'feed.json'));
            result.withoutReferences = {
                stats: automaticStats,
                recovered: automatic.filter(article => article._newsletterFacts).map(article => ({id: article.id})),
                email: run(automaticDocs, process.cwd(), date, 'automatic-facts'),
            };
            assert.equal(automaticStats.referenced, 0);
            assert.equal(automaticStats.eligible,
                automaticStats.direct + automaticStats.referenced + automaticStats.unresolved);
            assert.ok(automaticStats.attempted <= 6 && automaticStats.httpRequests <= 18);
            const stats=await enrichNewsletterFacts(items,{cachePath:path.join(root,'public-cache.json'),
                now:new Date()});
            const selected=items.filter(a=>refs.some(r=>r.articleId===a.id));
            result.publicFacts={stats,recovered:selected.map((a:any)=>({id:a.id,hasFacts:!!a._newsletterFacts}))};
            const expected=selected.find(a=>a.id===refs[1].articleId) as any;
            assert.equal(expected?._newsletterFacts?.squareFeet,182255,'publisher page supplies the portfolio area');
            assert.equal(expected?._newsletterFacts?.priceUsd,44300000);
            if(date==='2026-10-28'){
                const portfolio=selected.find(a=>a.id===refs[0].articleId) as any;
                assert.equal(portfolio?._newsletterFacts?.squareFeet,8000000);
                assert.equal(portfolio?._newsletterFacts?.priceUsd,985000000);
                assert.match(portfolio?._newsletterFacts?.propertyLocationEvidence,/Jacksonville/);
            }
            writeEditorialFeed(items,path.join(docs,'feed.json'));
            const enriched=run(docs,process.cwd(),date,'public-facts');
            result.publicFacts.email=enriched;
            if(['2026-10-27','2026-10-28'].includes(date))assert.ok(enriched.sections.transactions.includes(refs[date==='2026-10-27'?1:0].articleId),'verified facts reach the final Transactions section');
        }
    }
    console.log(JSON.stringify(report));
    console.log('PASS: five published baselines and corrected final email paths'+(live?', including approved publisher pages':''));
}
main().catch(e=>{console.error(JSON.stringify(report));console.error('Replay incomplete:',e.message);process.exitCode=1;})
    .finally(()=>{const modules=path.join(baseline,'node_modules');if(fs.existsSync(modules)&&fs.lstatSync(modules).isSymbolicLink())fs.unlinkSync(modules);
        if(fs.existsSync(path.join(baseline,'.git')))try{execFileSync('git',['worktree','remove','--force',baseline],{stdio:'pipe'});}catch{}
        fs.rmSync(root,{recursive:true,force:true});});
