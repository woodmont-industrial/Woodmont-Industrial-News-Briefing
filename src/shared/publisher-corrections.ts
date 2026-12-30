import type { NormalizedItem } from '../types/index.js';

// Corrections to syndicated metadata, never additional candidates. Match both
// the complete headline and publisher. Selection, age and sent checks still apply.
type Correction = { title: string; publisher: string; url: string; publishedOn?: string; date?: string; context?: string };
const corrections: Correction[] = [
    {
        title: 'News - Wholesale tire distributor acquires Orlando-area warehouse for expansion',
        publisher: 'CoStar', publishedOn: '2026-12-28',
        context: "Lucy's Tire acquired a warehouse in Groveland, Florida for $16.27 million.",
        url: 'https://www.costar.com/article/553497098/wholesale-tire-distributor-acquires-orlando-area-warehouse-for-expansion',
    },
    {
        title: 'News - E-commerce fulfillment provider takes full-building lease at New Jersey industrial park',
        publisher: 'CoStar', publishedOn: '2026-12-16',
        context: 'Elogistek leased the entire 737,620 SF industrial building at 1005 W. Middlesex Ave. in Port Reading, New Jersey.',
        url: 'https://www.costar.com/article/1860522826/e-commerce-fulfillment-provider-takes-full-building-lease-at-new-jersey-industrial-park',
    },
    {
        title: 'JLL arranges the sale of high-quality, 249,700-square-foot industrial facility in South Florida',
        publisher: 'JLL', publishedOn: '2026-12-16',
        context: 'The building is at 20351 Sheridan Street in Pembroke Pines, Florida.',
        url: 'https://www.jll.com/en-us/newsroom/jll-arranges-sale-of-south-florida-distribution-center-building-',
    },
    {
        title: 'New Sanford Advanced Manufacturing Logistics Center Fully Leased on Day One',
        publisher: 'Orlando Economic Partnership', date: '2026-05-06',
        url: 'https://news.orlando.org/blog/new-sanford-advanced-manufacturing-logistics-center-fully-leased-on-day-one/',
    },
    {
        title: 'Hernon Manufacturing Inc. Expands Operations in Sanford with New Facility',
        publisher: 'Orlando Economic Partnership', date: '2026-08-24',
        url: 'https://news.orlando.org/blog/hernon-manufacturing-inc-expands-operations-in-sanford-with-new-facility/',
    },
    {
        title: 'United Brothers Development CEO acquires Southside warehouse for $1M',
        publisher: 'The Business Journals', context: 'The warehouse is on the Southside of Jacksonville, Florida.',
        url: 'https://www.bizjournals.com/jacksonville/news/2026/12/15/united-brothers-development-ceo-acquires-southside.html',
    },
    {
        title: 'CenterPoint taps Columbus as senior vice president of development in east region',
        publisher: 'Real Estate NJ', context: 'Mikki Columbus joins the industrial development team in Saddle Brook, New Jersey.',
        url: 'https://re-nj.com/centerpoint-taps-columbus-as-senior-vice-president-of-development-in-east-region/',
    },
    {
        title: 'A large Lehigh Valley building projected to be a data center is sold for nearly $163 million',
        publisher: 'The Morning Call', context: 'Fluidstack purchased the Lehigh Valley warehouse in Pennsylvania.',
        url: 'https://www.mcall.com/2026/12/07/a-large-lehigh-valley-building-projected-to-be-a-data-center-is-sold-for-nearly-163-million/',
    },
];
export function publisherCorrections(item: NormalizedItem): NormalizedItem {
    const link = item.link || (item as any).url || '';
    const title = (item.title || '').trim().replace(/ [–—|] /g, ' - ');
    const c = corrections.find(row =>
        (link.split(/[?#]/)[0] === row.url && title === row.title)
        || (/^https:\/\/news\.google\.com\//.test(link) && title === row.title + ' - ' + row.publisher));
    if (!c) return item;
    if (c.publishedOn) {
        const normalized = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
        if (!String(item.pubDate).startsWith(c.publishedOn)
            || (item.description && normalized(item.description) !== normalized(title))) return item;
        return { ...item, description: c.context };
    }
    if (c.date && Date.parse(c.date) < Date.parse(item.pubDate || (item as any).date_published)) {
        const corrected = { ...item, pubDate: c.date, date_published: c.date };
        return corrected;
    }
    if (!c.context || item.description?.includes(c.context)) return item;
    return { ...item, description: [item.description, c.context].filter(Boolean).join(' ') };
}

// Keep the original story identity, date, exclusions and review decision.
// Never transfer the size of a roundup's lead office deal to a secondary lease.
export function leaseEvidence(item: NormalizedItem): NormalizedItem {
    if (item.category !== 'transactions') return item;
    const title = item.title || '';
    const link = item.link || '';
    const text = item.description || '';
    if (!/^https:\/\/www\.bisnow\.com\/news\/philadelphia\/deal-sheet\//.test(link)
        || !/The Philadelphia Deal Sheet$/i.test(title)) return item;
    const lease = /\bAlso in the Deal Sheet, ([\w &'-]{2,70}) (signs|signed|inks|inked) (?:a |an )?([\d,]+K? SF) (industrial|warehouse) lease\.$/i.exec(text);
    if (!lease || /\b(?:not|never|could|if|may|reportedly|possibly)\b/i.test(lease[1])) return item;
    const headline = lease[1][0].toUpperCase() + lease[1].slice(1) + ' ' + lease[2] + ' ' + lease[3] + ' ' + lease[4] + ' lease';
    return { ...item, title: headline + ' — Philadelphia Deal Sheet', description: headline + '.',
        content_text: headline + '.', summary: headline + '.', content_html: '' } as NormalizedItem;
}
