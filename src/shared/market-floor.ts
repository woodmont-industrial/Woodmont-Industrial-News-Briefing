import type { NormalizedItem } from '../types/index.js';
import { summaryQuantities } from '../filter/summary-quantities.js';
import towns from './municipalities.json' with {type:'json'};

// A town alone is not reliable evidence of which side of Exit 6 it is on in
// Burlington County. Use the broader tier there unless explicitly located.
const north = new Set(['Bergen','Essex','Hudson','Hunterdon','Mercer','Middlesex','Monmouth','Morris','Ocean','Passaic','Somerset','Sussex','Union','Warren']);
const places = new Map<string,boolean>();
for (const [county, names] of Object.entries(towns.NJ)) for (const name of names) {
    places.set(name, north.has(county) && places.get(name) !== false);
}
const northernTown = new RegExp('\\b(?:'+[...places].filter(([,v])=>v).map(([n])=>n.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')).join('|')+')\\b','i');
const target = /\b(?:north of exit 6|north(?:ern)? (?:new jersey|jersey|nj)|meadowlands|avenel|port reading|lehigh valley|lehigh county|northampton county|allentown|bethlehem|easton|miami(?:[- ]dade)?|doral|hialeah|medley|broward|palm beach|pembroke pines|pompano beach|fort lauderdale|jupiter|boca raton|deerfield beach|miramar|sunrise|boynton beach|delray beach)\b/i;
const broad = /\b(?:philadelphia|philly|camden|pennsauken|south jersey|southern new jersey|nj|new jersey|i[- ]?(?:78|81)|harrisburg|scranton|wilkes.barre|reading pa|long island|rockland|tampa|orlando|polk|lakeland|pasco|seminole|volusia|lake county|fort myers|sarasota|winter haven|kissimmee|daytona beach)\b/i;
export function dealMarket(text:string) {
    const localPublisher = /\b(?:Real Estate NJ|ROI-NJ|NJBIZ)\b/i.test(text);
    const t = text.replace(/\b(?:Real Estate NJ|ROI-NJ|NJBIZ)\b/gi, '').replace(/\s+[-–—|]\s+(?:Real Estate NJ|ROI-NJ|NJBIZ|CoStar|Bisnow)$/i,'')
        .replace(/\b[\w-]+(?:, (?:NJ|FL|PA))?-based\b/ig,'');
    if (/\b(?:jacksonville|tallahassee|pensacola|gainesville|pittsburgh|erie|ocala)\b/i.test(t)) return 'national';
    if (/\b(?:philadelphia|pennsauken|camden|south jersey|south of exit 6|tampa|orlando)\b/i.test(t)) return 'broader';
    if (/\b(?:Bergen|Essex|Hudson|Hunterdon|Mercer|Middlesex|Monmouth|Morris|Somerset|Union|Warren) County\b/i.test(t) || target.test(t) || ((localPublisher || /\b(?:NJ|New Jersey)\b/i.test(t)) && northernTown.test(t))
        || /\b(?:Branchburg|Jersey City|Edison|Carteret|Linden|Kearny|Secaucus|Mahwah|Carlstadt|Lyndhurst|Newark|Woodbridge|Perth Amboy)\b/i.test(t)) return 'target';
    return broad.test(t) ? 'broader' : 'national';
}
const floors = {
    target: { sale: 10e6, lease: 15000 },
    broader: { sale: 100e6, lease: 100000 },
    national: { sale: 500e6, lease: 250000 },
};

// Undefined means this is not a property trade. Leave financing, listings,
// employment news and development milestones to their own section rules.
export function clearsMarketFloor(a: NormalizedItem, requireFigure = false): boolean | undefined {
    const title = a.title || '';
    if (/\b(?:for (?:sale|lease)|available for|seeking|asks?|financing|refinanc\w*|mortgage|loan|vacancy|lease rates|fully leased|groundbreaking|breaks ground)\b/i.test(title)
        && !/\b(?:buys|acquires|purchases|sells|sold)\b/i.test(title)) return;
    const sale = /\b(?:grabs|buys?|bought|sold|sells?|acquires?|acquired|purchases?|purchased|pays|paid|sale(?:[- ]leaseback)?|acquisition)\b/i.test(title);
    const lease = /\b(?:(?:pre[- ]?)?leas(?:es|ed|e)|renewal|renews|takes [\d,]+(?:k|m)?[ -]*(?:sf|sq))\b/i.test(title);
    if (!sale && !lease) return;
    const text = title + ' ' + (a.description || '');
    if (a.category !== 'transactions' && !/\b(?:industrial|warehouse[s]?|distribution cent\w+|logistics|building|facility|facilities|property|ios|portfolio|flex space|land|site)\b/i.test(text)) return;
    if (/\b(?:sales volume|investment sales|market report|leasing activity|sale prices|lease negotiations|plans to|to acquire|to sell|proposed)\b/i.test(title)) return;
    const floor = floors[dealMarket(text)];
    if (!sale && /\b(?:part of|portion of|within|in a|at a)\s+(?:the )?[\d,]+[ -]*k?[ -]*(?:sf|sq|square)/i.test(text)
        && !/\b[\d,]+[ -]*k?[ -]*(?:sf|sq\.? ft\.?|square feet) (?:industrial |warehouse )?lease\b/i.test(text)) return false;
    const unit = sale ? 'usd' : 'sf';
    const values = (s:string) => [...new Set(summaryQuantities(s).filter(q=>q.unit===unit).map(q=>q.value))];
    let figures = values(title);
    if (!figures.length) {
        const body = a.description || '';
        if (sale && /\b(?:loan|financing|mortgage|budget|asking price)\b/i.test(body)) return false;
        figures = values(body);
    }
    // Relevant may report a genuine regional move with undisclosed terms.
    // A small known building with no price is not sufficient evidence.
    if (!figures.length) {
        const area = summaryQuantities(text).find(q => q.unit === 'sf')?.value;
        return !requireFigure && (!sale || area === undefined || area > floor.lease);
    }
    if (sale) return figures.length === 1 && figures[0] > floor.sale;
    // Do not admit the entire building or a package total as a single lease.
    if (/\b(?:leases totaling|combined|aggregate|lease (?:and|plus) (?:a )?renewal|lease, renewal|(?:two|three|multiple|\d+) leases)\b/i.test(title)
        || figures.length > 1) {
        return [...text.matchAll(/\b[\d,.]+\s*k?[ -]*(?:sf|sq\.?\s*ft\.?|square[ -]f(?:oot|eet))\s+(?:new )?(?:lease|renewal)\b/gi)]
            .some(m=>!/(?:total|combined|aggregate|totaling|up to)\s*$/i.test(text.slice(0,m.index)) && values(m[0])[0] > floor.lease);
    }
    return figures.length === 1 && figures[0] > floor.lease;
}
