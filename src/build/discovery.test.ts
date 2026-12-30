import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { discoverNews, discoverOffers } from '../shared/discovery.js';
import { checkedOffer } from '../shared/broker-inventory.js';

const dir = mkdtempSync(join(tmpdir(),'discovery-'));
const time = Date.parse('2026-12-31T13:00:00Z');
const story = { title:'Example NJ warehouse approved', description:'Warehouse site plan in New Jersey.',
    pubDate:'2026-12-29', category:'relevant', link:'https://patch.com/new-jersey/example/story',
    _woodmontApprove:true, id:'override' };
const offer = { address:'45 Example Road', city:'Edison', state:'NJ', county:'Middlesex', availableSF:20000,
    offer:'lease', availableNow:true, verifiedAt:'2026-12-31T01:00:00Z',
    url:'https://www.cbre.com/properties/properties-for-lease/industrial/details/US-SMPL-123/45-example-road-edison-nj-08817' };
function put(stories: unknown[], offers: unknown[]) {
    writeFileSync(join(dir,'discovery.json'), JSON.stringify({stories, offers}));
}
try {
    assert.deepEqual(discoverNews(dir,[],time), []);
    put([story, story, null], [offer]);
    const found = discoverNews(dir,[],time);
    assert.equal(found.length,1);
    assert.ok(!('_woodmontApprove' in found[0]) && found[0].id !== story.id);
    assert.equal(discoverNews(dir,found,time).length,0);
    assert.equal(discoverNews(dir,[],time+14*86400000).length,0);
    assert.equal(discoverOffers(dir,time).length,1);
    assert.equal(discoverOffers(dir,time+86400000).length,0);
    assert.equal(discoverOffers(dir,time-86400000).length,0);
    assert.equal(checkedOffer(dir,new Set(),[],time)?.source,'CBRE');
    assert.equal(checkedOffer(dir,new Set(),['45 Example Rd, Edison'],time),null);
    put([{...story,link:'https://patch.com.example.org/not-approved'}, {...story,pubDate:'2027-01-01'},
        {...story,title:'<script>warehouse</script>'}, {...story,category:'force'}],
        [{...offer,availableNow:false}, {...offer,availableSF:0}, {...offer,city:'Newark'}]);
    assert.equal(discoverNews(dir,[],time).length,0);
    assert.equal(discoverOffers(dir,time).length,0);
    put([], [{...offer,availableSF:15000}]);
    assert.equal(checkedOffer(dir,new Set(),[],time),null);
} finally { rmSync(dir,{recursive:true,force:true}); }
