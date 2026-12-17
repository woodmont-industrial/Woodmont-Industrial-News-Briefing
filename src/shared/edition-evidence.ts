import { sharedSaleLocation, crossDayRepeatConfirmed } from './url-utils.js';

export class DealIndex {
    private titles = new Map<string, string[]>();
    add(sig: string, title: string) {
        const key = title.replace(/\s+[-–—|]\s+[^-–—|]*$/, '').toLowerCase()
            .replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
        const bucket = this.titles.get(sig) || [];
        bucket.push(key);
        this.titles.set(sig, bucket);
    }
    matches(sig: string, title: string) {
        return this.titles.get(sig)?.some(k => crossDayRepeatConfirmed(title, k)) ?? false;
    }
}

// Compare normalized sent headlines against the new report. Don't treat MW or price alone as an identity.
export function rewordedReport(title: string, description: string, sent: string): boolean {
    const power = (s: string) => /\b(\d{2,4}(?:[. ]\d+)?)\s*[- ]?mw\b/i.exec(s);
    const a = power(title), b = power(sent);
    if (a && b && /data center/i.test(title) && /data center/.test(sent)) {
        const mw = Number(a[1].replace(' ', '.'));
        const prior = Number(b[1].replace(' ', '.'));
        const lead = title.toLowerCase().match(/^[a-z]{4,}/)?.[0];
        const state = title.toLowerCase().match(/\b(florida|new jersey|pennsylvania)\b/)?.[0];
        return !!lead && !/^(?:data|developer|construction|company|proposed|new|florida|pennsylvania)$/.test(lead)
            && sent.startsWith(lead + ' ') && !!state && sent.includes(state)
            && Math.abs(mw - prior) <= 0.01 * prior
            && !/\b(approval|approved|breaks ground|financing|completed|opens)\b/i.test(title);
    }
    const price = /\$(\d{2,})\s*(?:m|million)\b/i.exec(title);
    if (!price || !sent.split(' ').includes(price[1] + 'm')) return false;
    const sale = /\b(buys|sells|sold|acquires|purchases|paid)\b/i;
    const warehouse = /\b(warehouse|distribution center)\b/i;
    // A conversion report can describe a sold warehouse as a future data center.
    // Require the buyer, market, matching sale price and completed sale.
    const buyer = /\bsells\b.*\bto ([a-z]{5,}) for\b/.exec(sent)?.[1];
    if (buyer && warehouse.test(sent) && sale.test(title) && /\bdata center\b/i.test(title)
        && /\blehigh valley\b/i.test(title) && /\blehigh valley\b/.test(sent)
        && description.toLowerCase().split(/[^a-z]+/).includes(buyer)) return true;
    if (![title, sent].every(t => sale.test(t) && warehouse.test(t))) return false;
    const text = title + ' ' + description;
    return sharedSaleLocation(text, sent);
}

// A broker may announce a sale with the exact area but no price. Compare to
// the full report still in the feed, only when its ID is in accepted history.
export function brokerSaleKey(title: string, description = ''): string | undefined {
    if (!/\b(?:sale of|sold|buys|acquires|purchases|sells)\b/i.test(title)
        || !/\b(?:warehouse|industrial facility|distribution center)\b/i.test(title)
        || /\b(?:portfolio|leaseback|financing|proposed|planned|pending)\b/i.test(title)) return;
    const region = title.match(/\b(?:south florida|lehigh valley|northern new jersey|central new jersey)\b/i)?.[0];
    if (!region) return;
    const text = title + ' ' + description;
    const addresses = [...text.toLowerCase().matchAll(/\b(\d{1,6} (?:[a-z]+ ){1,4})(st(?:reet)?|rd|road|ave(?:nue)?|drive|dr|blvd|boulevard)\b/g)];
    if (addresses.length !== 1) return;
    const [, street, suffix] = addresses[0];
    const sizes = new Set([...text.matchAll(/\b(\d{2,3},?\d{3})[ -]*(?:sf|square[ -]f(?:oot|eet)|sq\.? ft\.?)\b/gi)]
        .map(m => Number(m[1].replace(',', ''))));
    if (sizes.size !== 1) return;
    const [sf] = sizes;
    if (sf < 100000 || sf % 1000 === 0) return;
    return [region.toLowerCase(), street, suffix[0], sf].join(':');
}
