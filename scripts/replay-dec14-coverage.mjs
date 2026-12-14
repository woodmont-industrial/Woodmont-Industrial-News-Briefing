// Frozen evidence, independent of production listing refreshes. No network or delivery.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import assert from 'node:assert/strict';

const ramsey = process.env.RAMSEY_ARTICLE_URL;
const snapshot = 'da27cd650a82c17daed36adfc2f1db0ffcbd5487';
const root = mkdtempSync(join(tmpdir(), 'newsletter-dec14-'));
const docs = join(root, 'docs');
const git = (...args) => execFileSync('git', args, {maxBuffer: 32 * 1024 * 1024});
function run(label, instant) {
    const file = join(root, label + '.json');
    execFileSync(process.execPath, ['--import','tsx','scripts/replay-editorial-email.ts',docs,file,instant], {stdio:'inherit'});
    const data = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(data.networkRequests, 0);
    console.log(label, data.score, Object.fromEntries(Object.entries(data.sections).map(([k,v]) => [k,v.length])));
    return data;
}
try {
    for (const name of git('ls-tree','-r','--name-only',snapshot,'docs').toString().trim().split('\n')) {
        const file = join(root,name);
        mkdirSync(dirname(file), {recursive:true});
        writeFileSync(file, git('show', snapshot + ':' + name));
    }
    run('original-input','2026-12-14T13:00:41Z');
    if (!ramsey) {
        console.log("Skipping illustrative hand-added scenario. Set RAMSEY_ARTICLE_URL only to compare the manual fixture.");
    } else {
        assert.ok(ramsey.startsWith("https://re-nj.com/"));
        console.log("MANUAL SCENARIO ONLY — three hand-added articles and historical listing evidence.");
        writeFileSync(join(docs,'listing-evidence.json'), git('show','67f69bca4e8010be65b946aad4e29c0fadb3f73e:docs/listing-evidence.json'));
        const feedPath = join(docs,'feed.json');
        const feed = JSON.parse(readFileSync(feedPath,'utf8'));
        function add(title,url,summary,category,date,source) {
            feed.items.push({ title, id:createHash('sha256').update(url).digest('hex'), url, content_text:summary,
                summary, category, date_published:date, _source:{name:source, website:new URL(url).origin} });
        }
        // Publisher dates do not establish availability at 8 AM.
        // Hearing date source https://berksconnect.com/news/meetings/spring-township-data-center-hearing-manager-contract-december-14-2026
        add('Investor buys Ramsey industrial property in sale-leaseback',
            ramsey,
            'The buyer purchased a 52,958 SF industrial building at 615 East Crescent Avenue in Ramsey, NJ. The seller leased it back. Terms were not disclosed.',
            'transactions', '2026-12-14', 'Real Estate NJ');
        add('Merch Pilot leases 63,000 SF at Pennsauken Logistics Center',
            'https://re-nj.com/velocity-secures-new-lease-renewal-to-fill-105000-sq-ft-at-pennsauken-logistics-center/',
            'Velocity leased warehouse space at 8600 River Road in Pennsauken, NJ to Merch Pilot. Keymar separately renewed its 42,000 SF warehouse lease.',
            'transactions', '2026-12-14', 'Real Estate NJ');
        add('Spring Township schedules public hearing on data center zoning rules in Berks County, Pennsylvania',
            'https://www.springtwpberks.org/wp-content/uploads/2026/12/12-14-26-Regular-Mtg.pdf',
            'The township agenda lists a hearing on the proposed data center ordinance at 7:15 p.m. on December 14. No adoption vote is listed.',
            'relevant', '2026-12-12', 'Spring Township');
        writeFileSync(feedPath, JSON.stringify(feed));
        const result = run('manual-demo-only','2026-12-14T15:00:00Z');
        for (const item of feed.items) if (result.renderedIds.includes(item.id)) console.log(item.title);
    }
} finally {
    rmSync(root, {recursive:true,force:true});
}
