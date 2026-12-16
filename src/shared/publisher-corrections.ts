import type { NormalizedItem } from '../types/index.js';

// Corrections to syndicated metadata, never additional candidates. Match both
// the complete headline and publisher. Selection, age and sent checks still apply.
type Correction = { title: string; publisher: string; url: string; date?: string; context?: string };
const corrections: Correction[] = [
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
    if (c.date && Date.parse(c.date) < Date.parse(item.pubDate || (item as any).date_published)) {
        const corrected = { ...item, pubDate: c.date, date_published: c.date };
        return corrected;
    }
    if (!c.context || item.description?.includes(c.context)) return item;
    return { ...item, description: [item.description, c.context].filter(Boolean).join(' ') };
}
