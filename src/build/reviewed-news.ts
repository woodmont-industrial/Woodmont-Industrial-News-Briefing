import { createHash } from 'node:crypto';
import type { NormalizedItem } from '../types/index.js';

// Publisher dates only. These are inputs to normal review, never forced picks.
const stories = [
    {
        title: 'Lakewood, NJ planning board to consider two proposed warehouse buildings on Cedar Bridge Avenue',
        description: 'Lakewood, New Jersey scheduled January 5 consideration of resolutions for two proposed warehouse buildings with office space.',
        source: 'Patch', category: 'relevant', pubDate: '2026-12-29T21:30:00Z',
        link: 'https://patch.com/new-jersey/lakewood-nj/2-new-warehouse-buildings-planned-lakewood-whats-next',
        duplicate: /lakewood(?! ranch).*warehouse|warehouse.*lakewood(?! ranch)/i,
    },
    {
        title: 'Greg Milopoulos joins Avison Young as principal for South Florida industrial real estate',
        description: 'Christian Baena and Jake Cordes also joined the industrial brokerage team covering Miami and Fort Lauderdale, Florida.',
        source: 'Avison Young', category: 'people', pubDate: '2026-12-21',
        link: 'https://www.avisonyoung.us/w/greg-milopoulos-joins-avison-young-principal-south-florida',
        duplicate: /milopoulos.*south florida|avison young.*south florida industrial team/i,
    },
];

export function reviewedNews(existing: NormalizedItem[], now = Date.now()): NormalizedItem[] {
    return stories.flatMap(({ duplicate, ...story }) => {
        const age = now - Date.parse(story.pubDate);
        if (!(age >= 0 && age < 14 * 86400000) || existing.some(a =>
            a.link === story.link || duplicate.test(a.title))) return [];
        return [{ ...story, id: createHash('sha1').update(story.link).digest('hex'), tier: 'B' as const }];
    });
}
