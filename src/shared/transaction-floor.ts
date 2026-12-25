// Only completed, unambiguous deals with a stated metric belong here. Unknown
// evidence leaves the existing filters in charge. Never use this to veto Relevant.
const purchase = /\b(?:acquir(?:es?|ed)|acquisition of|buys?|bought|purchases?|purchased|sells?|sold|sale of|sale[- ]leaseback)\b/i;
const explicitLease = /\b(?:(?:pre[- ]?|sub)?leases?|renewals?|renews?|subleased|preleased)\b/i;
const nonDeal = /\b(?:loans?|financ\w*|refinanc\w*|refi|debt|mortgage|recapitaliz\w*|for (?:sale|lease)|seeks?|seeking|asks?|asking|lists?|listed|proposed|plans?|pending)\b/i;
const area = /\b(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)\s*(k|m|million)?[\s-]*(?:sf|sq\.?\s*ft|square[\s-]*f(?:ee|oo)t)\b/gi;
const money = /\$\s*(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)\s*(k|thousand|m|mm|million|b|billion)?\b/gi;
function single(text: string, pattern: RegExp) {
    const values = new Set([...text.matchAll(pattern)].map(m => {
        const u = (m[2] || '').toLowerCase();
        return Number(m[1].replace(/,/g,'')) * (u.startsWith('b') ? 1e9 : u.startsWith('m') ? 1e6 : u ? 1000 : 1);
    }));
    return values.size === 1 ? [...values][0] : null;
}

export function statedDealFloor(title: string): 'below' | 'above' | 'unknown' {
    const core = title.replace(/\s+[-–—|]\s+[^-–—|]*$/, '');
    if (nonDeal.test(core)) return 'unknown';
    const sale = purchase.test(core);
    // "pays $5M for an 80K SF lease" is a lease. "buys fully leased
    // warehouse" and sale-leasebacks still describe acquisitions.
    if (!sale && (explicitLease.test(core) || /\b(?:leased|takes?\s+\d)/i.test(core))) {
        if (/\b(?:leases|renewals)\b.{0,20}\b(?:totaling|totalling|across|combined)\b|\b(?:two|three|four|multiple|\d+)\s+(?:industrial )?leases\b|\blease (?:and|plus) (?:a )?renewal\b/i.test(core)) return 'unknown';
        const sf = single(core, area);
        if (!sf) return 'unknown';
        if (sf <= 15000) return 'below';
        // A quoted building size is not necessarily the leased footprint.
        if (/\b(?:at|in|within|part of|portion of|space in|of a)\s+(?:a[n]? |the )?\d|\bfully leased\b/i.test(core)) return 'unknown';
        return 'above';
    }
    if (sale || /\b(?:pays?|paid)\b/i.test(core)) {
        const price = single(core, money);
        if (!price || price < 100000 || /(?:per|\/)\s*(?:sf|sq\.?|square|acre)\b/i.test(core)) return 'unknown';
        return price > 10000000 ? 'above' : 'below';
    }
    return 'unknown';
}
