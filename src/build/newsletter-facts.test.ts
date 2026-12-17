import { refreshListings } from "./listing-research.js";
import { withListingEvidence } from "../shared/listing-evidence.js";
import type { NormalizedItem } from "../types/index.js";
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { extractNewsletterFacts, enrichNewsletterFacts, loadApprovedFactPage } from './newsletter-facts.js';
import { approvedFactUrl, hasVerifiedTargetProperty } from '../shared/newsletter-facts.js';
import { isTargetRegion, applyTransactionFilter } from '../server/newsletter-filters.js';
import { generateJSONFeed } from './feed-generators.js';
import references from '../feeds/article-source-references.json' with {type:'json'};

const now=new Date('2026-10-28T12:00:20Z');
const source='https://www.businesswire.com/news/home/123456789/en/';
const article=(id='one',extra={})=>({id,title:'Example Buyer acquires three-building industrial portfolio',
    description:'Example Buyer acquires three-building industrial portfolio',category:'transactions',
    link:'https://news.google.com/rss/articles/'+id,pubDate:'2026-10-27T12:00:00Z',...extra} as any);
const page=(body:string,title=article().title)=>`<html><h1>${title}</h1><nav>Home Menu $900M 900000 SF Dallas</nav><main>
    <nav>Menu $800M 800000 SF</nav><p>${body}</p><p>About Example Buyer</p>
    <p>The company manages 999 million SF from a New Jersey headquarters.</p></main></html>`;
const html=page('Example Buyer has acquired a three-building, 182,255-square-foot industrial portfolio in Carlstadt, New Jersey, for $44.3 million.');
const facts=extractNewsletterFacts(html,article(),source,now)!;
assert.equal(extractNewsletterFacts('<script type="application/ld+json">{"datePublished":"2026-10-29T12:00:00Z"}</script>'+html,
    article(),source,now),null,'future publisher pages do not substantiate current articles');
assert.equal(facts.squareFeet,182255);assert.equal(facts.priceUsd,44300000);
assert.ok(facts.propertyLocationEvidence?.includes('Carlstadt'));
assert.ok(!facts.evidence.join(' ').includes('Menu'));assert.ok(!facts.evidence.join(' ').includes('headquarters'));
const nestedArticle=`<h1>${article().title}</h1><main><p>Other Buyer acquired a 999,000 SF industrial warehouse in Edison NJ for $900M.</p>
    <article><p>Example Buyer has acquired a 182,255-square-foot industrial portfolio in Carlstadt NJ for $44.3 million.</p></article></main>`;
assert.equal(extractNewsletterFacts(nestedArticle,article(),source,now)?.squareFeet,182255,
    'article body outranks unrelated recommendation paragraphs in the main container');
for (const aggregate of [
    'Between Q3 2024 and Q2 2026, data center-adjacent businesses leased 69M SF of large-block warehouse space, according to Example Research.',
    'Industrial tenants leased 35 million square feet nationwide during the quarter.',
    'Total industrial leasing volume reached 45 million SF as businesses leased warehouse space across the country.',
]) {
    assert.equal(extractNewsletterFacts(page(aggregate),article(),source,now),null,
        'market-wide leasing statistics are not the area of a property transaction');
}
assert.equal(extractNewsletterFacts(page('Example Tenant leased a 120,000 SF industrial warehouse in Edison NJ during the third quarter.'),
    article(),source,now)?.squareFeet,120000,'a dated lease by a specific tenant remains property evidence');
assert.equal(extractNewsletterFacts(page('Example Buyer leased 12,000 SF in a 200,000 SF industrial warehouse in Edison NJ.'),article(),source,now),null);
assert.equal(extractNewsletterFacts(page('Example Buyer has acquired a 200,000 SF industrial warehouse for $30M.','Different Retail Company Opens Shopping Mall'),article(),source,now),null);
for(const url of ['http://www.businesswire.com/a','https://businesswire.com.evil.test/a',
    'https://notbusinesswire.com/a','https://news.google.com/rss/articles/a','https://user:pass@www.businesswire.com/a',
    'https://www.businesswire.com:444/a','https://127.0.0.1/a']) assert.equal(approvedFactUrl(url),false,url);
assert.equal(approvedFactUrl(source),true);
const portfolioTitle='Example Manager closes $985M secondary industrial portfolio transaction';
const portfolioHtml=page('Example Manager announced the closing of a $985 million secondary in an 8.0 million-square-foot industrial portfolio.</p><p>The infill portfolio spans Atlanta, Chicago, Dallas and Jacksonville.',portfolioTitle);
const portfolio=extractNewsletterFacts(portfolioHtml,article('portfolio',{title:portfolioTitle}),source,now)!;
assert.equal(portfolio.squareFeet,8000000);assert.equal(portfolio.priceUsd,985000000);
assert.equal(hasVerifiedTargetProperty({_newsletterFacts:portfolio}),true);
assert.equal(isTargetRegion(article('portfolio',{title:portfolioTitle,_newsletterFacts:portfolio})),true);
assert.equal(isTargetRegion(article('outside',{title:'A Texas warehouse sells for $30M',_newsletterFacts:portfolio})),false,
    'a portfolio citation cannot relocate an explicit out-of-state asset');

async function main(){
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'newsletter-facts-'));
    try{
        {
        const now=Date.parse('2026-12-14T13:00:00Z');
        const lease = { id:'offer', title:'208 Passaic Ave, Fairfield, NJ 07004 - Industrial for Lease - LoopNet',
            category:'availabilities', pubDate:'2026-12-12', description:'', link:'https://news.google.com/rss/articles/fixture' } as NormalizedItem;
        const rows = () => JSON.parse(fs.readFileSync(path.join(root,'listing-evidence.json'),'utf8'));
        const source = {...lease, title:lease.title.replace('Ave,','Avenue,'), description:'Warehouse: 25,000 SF available for lease.',
            link:'https://www.colliers.com/listing/test', pubDate:'2026-12-13'};
        assert.equal((await refreshListings(root,[lease],[source,{...source,description:'Industrial 32,500 SF for lease'}],async()=>'',now)).conflicts,1);
        assert.ok(!fs.existsSync(path.join(root,'listing-evidence.json')));
        assert.equal((await refreshListings(root,[lease],[source],async()=>'',now)).recovered,1);
        assert.equal(rows()[0].availableSF,25000);
        assert.equal((await refreshListings(root,[{...lease,title:lease.title.replace('208','210')}],[source],async()=>'',now)).recovered,0);
        const site = {status:'E',id:'204',address:'208 Passaic Avenue',city:'Fairfield',state:'NJ',zip:'07004',spaceavail:'27000'};
        const detail = '<h2 class="mainHeadline">Available: 27,000 SF</h2><div class="listStatus">EXCLUSIVE LISTING<br>Lease<br>Industrial</div>'
            + '<div class="listNum"><span>#</span>204</div><div class="listAddr">208 Passaic Avenue</div>'
            + '<div class="listAddr2">Fairfield, NJ&nbsp; 07004</div>Building 95,000 SF';
        const broker = (record=site,html=detail) => async (url:string) => url.includes('getpropertyT')
            ? JSON.stringify({site:[record]}) : url.endsWith('listing.asp?id=204') ? html : '';
        for (const load of [broker({...site,status:'O'}),broker({...site,spaceavail:'95000'}),
            broker(site,detail.replace('Lease','Sale')),broker(site,detail.replace('208','210')),
            broker(site,detail.replace('204','201')),broker(site,detail.replace('Industrial','Office'))]) {
            assert.equal((await refreshListings(root,[lease],[],load,now)).recovered,0);
        }
        for (const description of ['Warehouse 25,000 SF available, 45,000 SF building','No 25,000 SF available for lease']) {
            assert.equal((await refreshListings(root,[lease],[{...source,description}],async()=>'',now)).recovered,0);
        }
        assert.equal((await refreshListings(root,[lease],[],broker(),now)).recovered,1);
        assert.equal(rows()[0].availableSF,27000);
        assert.equal(withListingEvidence(lease,rows(),now).pubDate,lease.pubDate);
        assert.equal((await refreshListings(root,[lease],[],async()=>{throw Error('403')},now+1000)).retained,1);
        assert.equal(rows()[0].verifiedAt,new Date(now).toISOString());
        assert.equal(rows()[0].sourceUrl,'https://teamresourcesinc.com/listing.asp?id=204');
        assert.equal(withListingEvidence({...lease,description:'No longer available'},rows(),now).description,'No longer available');
        assert.equal((await refreshListings(root,[lease],[],async()=>'',now+8*86400000)).retained,0);
        }
        const cachePath=path.join(root,'cache.json');let calls=0;
        const loader=async()=>{calls++;return{url:source,html};};
        const a=article();
        let stats=await enrichNewsletterFacts([a],{cachePath,now,sourceReferences:[{articleId:a.id,sourceUrl:source}],loader});
        assert.equal(stats.enriched,1);assert.equal(calls,1);assert.equal(applyTransactionFilter([a]).length,1);
        assert.equal(isTargetRegion(a),true);
        const feed:any=generateJSONFeed([a]);assert.equal(feed.items[0]._newsletterFacts.priceUsd,44300000);
        const copy=article();stats=await enrichNewsletterFacts([copy],{cachePath,now,sourceReferences:[{articleId:copy.id,sourceUrl:source}],loader});
        assert.equal(stats.cached,1);assert.equal(calls,1,'fresh-run cache avoids a second page fetch');
        assert.equal(copy.description,a.description,'cached enrichment is stable');
        const configured=article(references[0].articleId);
        stats=await enrichNewsletterFacts([configured],{cachePath:path.join(root,'configured.json'),now,loader});
        assert.equal(stats.enriched,1,'the configured canonical references work through the default import');
        const unresolved=article('unresolved');const text=unresolved.description;
        stats=await enrichNewsletterFacts([unresolved],{cachePath,now,sourceReferences:[],loader});
        assert.equal(stats.unresolved,1);assert.equal(unresolved.description,text,'opaque proxies stay unchanged without a verified canonical source');
        assert.equal(stats.unresolvedReasons.opaqueProxy,1);
        const accounting=await enrichNewsletterFacts([
            article('proxy'),article('direct',{link:'https://www.bisnow.com/synthetic-article'}),
            article('supported',{title:'120,000 SF industrial warehouse in Edison NJ sells for $30M'}),
            article('person',{category:'people'}),article('not-yet',{pubDate:'2026-10-29T12:00:00Z'}),
        ],{cachePath:path.join(root,'accounting.json'),now,maxPages:0,sourceReferences:[],loader:async()=>{throw Error('No requests allowed');}});
        assert.equal(accounting.inputArticles,5);assert.equal(accounting.eligible,2);
        assert.equal(accounting.alreadySupported,1);assert.equal(accounting.excluded,2);
        assert.equal(accounting.direct,1);assert.equal(accounting.unresolved,1);
        assert.equal(accounting.budgetDeferred,1);assert.equal(accounting.attempted,0);
        assert.equal(accounting.httpRequests,0);
        assert.equal(accounting.eligible,accounting.direct+accounting.referenced+accounting.unresolved);
        const legacy=article('legacy');
        const legacyPath=path.join(root,'legacy.json');
        const legacyKey=createHash('sha256').update(source+'\n'+legacy.title).digest('hex');
        fs.writeFileSync(legacyPath,JSON.stringify({[legacyKey]:{checkedAt:now.toISOString(),facts}}));
        let checkedAgain=0;
        stats=await enrichNewsletterFacts([legacy],{cachePath:legacyPath,now,
            sourceReferences:[{articleId:legacy.id,sourceUrl:source}],loader:async()=>{
                checkedAgain++;return{url:source,html:page('Industrial tenants leased 69M SF of warehouse space nationwide during the quarter.')};}});
        assert.equal(checkedAgain,1,'the revised extractor does not reuse facts accepted by the old parser');
        assert.equal(stats.enriched,0);assert.equal(legacy._newsletterFacts,undefined);
        const failed=article('failed');const refs=[{articleId:'failed',sourceUrl:source}];
        const failedPath=path.join(root,'failed.json');let failures=0;
        const bad=async()=>{failures++;throw Error('403');};
        await enrichNewsletterFacts([failed],{cachePath:failedPath,now,sourceReferences:refs,loader:bad});
        await enrichNewsletterFacts([failed],{cachePath:failedPath,now,sourceReferences:refs,loader:bad});
        assert.equal(failures,1,'publisher refusal cools down instead of being bypassed');
        const alt=article('alternate');let origin=0,syndicated=0;
        const approvedCopy='https://www.webull.com/news/123456789';
        const alternateOptions={cachePath:path.join(root,'alternate.json'),now,sourceReferences:[{
            articleId:alt.id,sourceUrl:source,alternateUrls:[approvedCopy]}],loader:async(url:string)=>{
                if(url===source){origin++;throw Error('HTTP_403');}syndicated++;return{url,html};}};
        await enrichNewsletterFacts([alt],alternateOptions);
        assert.equal(alt._newsletterFacts.sourceUrl,approvedCopy);
        await enrichNewsletterFacts([article('alternate')],alternateOptions);
        assert.equal(origin,1,'a refused origin is not re-requested when using a vetted public copy');
        assert.equal(syndicated,1,'the independently approved public copy is also cached');
        const future=article('future',{pubDate:'2026-10-29T12:00:00Z'});
        await enrichNewsletterFacts([future],{cachePath,now,sourceReferences:[{articleId:'future',sourceUrl:source}],loader});
        assert.equal(calls,2,'future articles do not get page extraction');
        let bounded=0;
        const batch=Array.from({length:10},(_,i)=>article('bounded-'+i,{title:article().title+' '+i}));
        stats=await enrichNewsletterFacts(batch,{cachePath:path.join(root,'bounded.json'),now,maxPages:2,
            sourceReferences:batch.map(a=>({articleId:a.id,sourceUrl:source})),loader:async()=>{bounded++;return{url:source,html};}});
        assert.equal(bounded,2);assert.equal(stats.attempted,2);
        const realFetch=globalThis.fetch;let requested=0;
        try{
            globalThis.fetch=async()=>{requested++;return new Response('',{status:302,headers:{location:'http://127.0.0.1/private'}});};
            await assert.rejects(()=>loadApprovedFactPage(source,AbortSignal.timeout(5000),async()=>[{address:'8.8.8.8'}]));
            assert.equal(requested,1,'unsafe redirect is rejected before a second fetch');
            requested=0;
            await assert.rejects(()=>loadApprovedFactPage(source,AbortSignal.timeout(5000),async()=>[{address:'127.0.0.1'}]));
            assert.equal(requested,0,'non-public DNS results are rejected before fetching');
        }finally{globalThis.fetch=realFetch;}
        console.log('PASS: public source evidence, unit scope, portfolio geography, cache, bounds, refusal, future date and unsafe redirects');
    }finally{fs.rmSync(root,{recursive:true,force:true});}
}
main().catch(e=>{console.error(e);process.exitCode=1;});

import { deliveryTime, gaps, recover } from './briefing-preview.js';
assert.equal(deliveryTime(new Date('2026-12-17T12:30Z')).toISOString(),'2026-12-17T13:15:00.000Z');
assert.equal(deliveryTime(new Date('2026-06-17T11:30Z')).toISOString(),'2026-06-17T12:15:00.000Z');
const example = article('sample',{title:'Example Lighting signs industrial lease in Edison NJ'});
const sentence = 'Example Lighting signed a 76,912 SF industrial lease at 1 Example Street in Edison, New Jersey.';
const retry = (text:string,url='https://hoodline.com/example',date='2026-10-26')=>recover([example],
    new Map([[example.id,{url,html:page(text,example.title)+'<script>{"datePublished":"'+date+'"}</script>'}]]),now);
const recovered = retry(sentence).get('sample')!;
assert.match(recovered.description,/Example Lighting signed a 76,912 SF/);
assert.equal(recovered.pubDate,'2026-10-26T00:00:00.000Z');
assert.equal(example.description.includes('76,912'),false);
assert.equal(retry(sentence,'https://example.org/').size,0);
assert.equal(retry(sentence,undefined,'2025-02-01').size,0);
assert.equal(retry(sentence.replace('signed','may sign')).size,0);
assert.equal(retry(sentence+' Another firm leased a 20,000 SF industrial warehouse in Edison NJ.').size,0);
assert.equal(retry(sentence.replace('in Edison, New Jersey','in Dallas, Texas')).size,0);
const gap = gaps([example],{score:67,renderedIds:[],sections:{people:[],transactions:['other']}},now);
assert.deepEqual(gap.empty,['people']);
assert.equal(gap.unresolved,1);
assert.equal(retry(sentence.replace('signed','signed on October 1, 2026')).size,0);
assert.equal(retry('Edison NJ based '+sentence.replace('in Edison, New Jersey','in Dallas, Texas')).size,0);

import {preservesEdition} from './briefing-preview.js';
const originalDraft = {score:74,renderedIds:['a','b'],sections:{people:['a'],transactions:['b']},weekInReviewIds:['recap']};
assert.ok(preservesEdition(originalDraft,{...originalDraft,score:80,renderedIds:['a','b','c'],sections:{...originalDraft.sections,people:['a','c']}}));
assert.ok(!preservesEdition(originalDraft,{...originalDraft,score:90,renderedIds:['a','c'],sections:{people:['a'],transactions:['c']}}));
assert.ok(!preservesEdition(originalDraft,{...originalDraft,sections:{people:[],transactions:['a','b']}}));
assert.ok(!preservesEdition(originalDraft,{...originalDraft,weekInReviewIds:['replacement']}));
assert.ok(!preservesEdition(originalDraft,{...originalDraft,score:73}));
