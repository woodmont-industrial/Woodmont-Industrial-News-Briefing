import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import type { NormalizedItem } from '../types/index.js';
import { isWoodmontSubject } from '../shared/region-data.js';
import { hasNewsletterTargetRegion } from '../shared/newsletter-geography.js';
import { newsletterFactFields } from '../shared/newsletter-facts.js';
import { summaryQuantities } from '../filter/summary-quantities.js';
import { writeEditorialFeed } from './editorial-review.js';
import { applyPublisherFacts, extractNewsletterFacts } from './newsletter-facts.js';

type Preview = { score:number; renderedIds:string[]; sections:Record<string,string[]> };
export type Pages = Map<string,{url:string;html:string}>;

export function deliveryTime(now:Date) {
    const zone = {timeZone:'America/New_York'};
    const date = now.toLocaleDateString('sv-SE',zone);
    const noon = new Date(date+'T12:00:00Z');
    const hour = Number(noon.toLocaleString('en-GB',{...zone,hour:'2-digit',hourCycle:'h23'}));
    return new Date(Math.max(+now,+noon+(8.25-hour)*3600000));
}

export function gaps(items:NormalizedItem[], preview:Preview, asOf:Date) {
    const used = new Set(preview.renderedIds);
    const pending = items.filter(item=>{
        const age = (+asOf-Date.parse(item.pubDate))/86400000;
        return age>=0 && age<=(item.category==='people'?30:14) && !used.has(item.id) && item.category!=='exclude';
    });
    const regional = pending.filter(i=>hasNewsletterTargetRegion(i.title+' '+i.description)
        && /\b(lease[ds]?|acquires?|buys?|sells?|purchased|sold|sale)\b/i.test(i.title));
    return {score:preview.score, empty:Object.keys(preview.sections).filter(k=>!preview.sections[k].length),
        woodmontToCheck:pending.filter(i=>isWoodmontSubject(i.title)).length,
        regionalToCheck:regional.length, unresolved:regional.filter(i=>!newsletterFactFields(i)._newsletterFacts
            && !summaryQuantities(i.title+' '+i.description).some(q=>q.unit===(/lease/i.test(i.title)?'sf':'usd'))).length};
}

// Only reuse pages already returned by successful publisher requests during this build.
// The publisher page never becomes part of the feed, logs or replay archives.
export function recover(items:NormalizedItem[], pages:Pages, now:Date) {
    const changes = new Map<string,NormalizedItem>();
    const candidates = items.filter(i=>pages.has(i.id) && !newsletterFactFields(i)._newsletterFacts
        && ['relevant','transactions'].includes(i.category) && +now>=Date.parse(i.pubDate)
        && +now-Date.parse(i.pubDate)<=14*86400000)
        .sort((a,b)=>Number(isWoodmontSubject(b.title))-Number(isWoodmontSubject(a.title))
            || Number(hasNewsletterTargetRegion(b.title))-Number(hasNewsletterTargetRegion(a.title)));
    for (const item of candidates.slice(0,12)) {
        const page = pages.get(item.id)!;
        if (/\b(?:roundup|deal sheet|weekly digest)\b/i.test(item.title)) continue;
        const facts = extractNewsletterFacts(page.html,item,page.url,now,true);
        if (!facts?.propertyLocationEvidence) continue;
        const published = Date.parse(/["']datePublished["']\s*:\s*["']([^"']+)/i.exec(page.html)?.[1] || '');
        if (published < +now-14*86400000) continue;
        const copy = {...item};
        if (published < Date.parse(item.pubDate)) copy.pubDate = new Date(published).toISOString();
        applyPublisherFacts(copy,facts);
        changes.set(item.id,copy);
    }
    return changes;
}

type Render = Preview & { weekInReviewIds:string[] };

// A higher score or unchanged count can hide a displaced story.
export function preservesEdition(before:Render, after:Render):boolean {
    return after.score >= before.score
        && before.renderedIds.every(id=>after.renderedIds.includes(id))
        && before.weekInReviewIds.every(id=>after.weekInReviewIds.includes(id))
        && Object.entries(before.sections).every(([section,ids])=>
            ids.every(id=>after.sections[section]?.includes(id)));
}

export function previewBuild(items:NormalizedItem[], docs:string, pages:Pages, now=new Date()) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(),'briefing-check-'));
    const input = path.join(root,'docs'), output = path.join(root,'out.json');
    const asOf = deliveryTime(now);
    try {
        fs.mkdirSync(input);
        for (const file of ['newsletter-archive','sent-articles.json','preferences/reserve-pool.json',
            'included-articles.json','excluded-articles.json','weekly-top-articles.json','listing-evidence.json','broker-inventory.json',
            'scoring-weights.json','build-receipt.json']) {
            const source = path.join(docs,file);
            if (fs.existsSync(source)) fs.cpSync(source,path.join(input,file),{recursive:true});
        }
        const simulate = (pool:NormalizedItem[])=>{
            writeEditorialFeed(pool.map(i=>({...i})),path.join(input,'feed.json'));
            execFileSync(process.execPath,['--import','tsx','scripts/replay-editorial-email.ts',input,output,asOf.toISOString()],
                {timeout:8500,killSignal:'SIGKILL',stdio:'pipe',env:{PATH:process.env.PATH,TZ:'America/New_York',NEWSLETTER_WEB_MODE:'private'}});
            return JSON.parse(fs.readFileSync(output,'utf8')) as Render;
        };
        const baseline = simulate(items);
        const before = gaps(items,baseline,asOf);
        const changes = before.score<80 ? recover(items,pages,now) : new Map<string,NormalizedItem>();
        const updated = items.map(i=>changes.get(i.id) || i);
        const trial = changes.size ? simulate(updated) : baseline;
        if (!preservesEdition(baseline,trial)) {
            return {before,after:before,availablePages:pages.size,enriched:0,recoveryHeld:true};
        }
        const after = gaps(updated,trial,asOf);
        // Never replace production candidates if the verification run failed.
        for (const item of items) if (changes.has(item.id)) Object.assign(item,changes.get(item.id));
        return {before,after,availablePages:pages.size,enriched:changes.size};
    } finally { fs.rmSync(root,{recursive:true,force:true}); }
}
