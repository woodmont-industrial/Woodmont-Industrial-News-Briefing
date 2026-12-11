/** Read-only editorial coverage report. Never calls the newsletter send path. */
import assert from 'node:assert/strict';
import { readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import Parser from 'rss-parser';
import { normalizeTitleKey } from '../src/server/newsletter-filters.js';

const sections = ['transactions', 'availabilities', 'people'] as const;
type Section = typeof sections[number];
type Group = Section | 'woodmont';
type Article = { id?: string; title: string; url?: string; category?: string;
    _classificationReason?: string; _woodmontReason?: string };
type Evidence = Article & { publishedAt: string; group: Group; source: string; kind: 'woodmont-feed' | 'search' | 'reviewed' };
type Source = { name: string; group: Group; url: string; kind: 'woodmont-feed' | 'search' };
type Check = Pick<Source, 'name' | 'group'> & { status: 'ok' | 'failed'; items?: number; latestDate?: string; error?: string };
type Replay = {
    frozenNowUtc: string; dryRun: boolean; networkRequests: number;
    sections: Record<string, string[]>; renderedIds: string[];
    droppedAt?: Record<string, string[]>;
};
type Inputs = {
    replay: Replay; feed: Article[]; raw: Record<string, { id?: string; t?: string; u?: string; c?: string; r?: string; in_feed?: boolean }>;
    sent: Array<{ id?: string; titleKey?: string; sentAt: string }>;
};

const google = (q: string) => 'https://news.google.com/rss/search?' + new URLSearchParams({
    q: q + ' when:7d', hl: 'en-US', gl: 'US', ceid: 'US:en',
});
const markets = '("New Jersey" OR Pennsylvania OR Florida)';
export function coverageSources(officialFeed: string, aliases: string[]): Source[] {
    const url = new URL(officialFeed);
    assert.ok(url.protocol === 'https:' && !url.username && !url.password, 'Use a public HTTPS company RSS URL');
    const names = aliases.map(name => name.trim().replaceAll('"', '')).filter(Boolean);
    assert.ok(names.length, 'Set at least one company name for the public search');
    const companyQuery = names.map(name => `"${name}"`).join(' OR ');
    return [
        { group: 'woodmont', name: 'Official company Industrial News feed', url: url.href, kind: 'woodmont-feed' },
        { group: 'woodmont', name: 'Company entity-name search', url: google(`(${companyQuery}) (industrial OR warehouse OR logistics)`), kind: 'search' },
        { group: 'transactions', name: 'Regional industrial transactions', url: google(`${markets} (warehouse OR industrial OR "industrial outdoor storage") (signs OR leases OR acquires OR sells OR "sale leaseback")`), kind: 'search' },
        { group: 'availabilities', name: 'Regional industrial availability announcements', url: google(`${markets} (warehouse OR industrial) ("available for lease" OR "available for sale" OR "space available")`), kind: 'search' },
        { group: 'people', name: 'Regional industrial CRE appointments', url: google(`${markets} (industrial OR warehouse) (brokerage OR "commercial real estate" OR "real estate investment") (appoints OR promotes OR joins OR "new hire")`), kind: 'search' },
    ];
}


function indexes(articles: Article[]) {
    const byId = new Map(articles.filter(a => a.id).map(a => [a.id, a]));
    const byUrl = new Map(articles.filter(a => a.url).map(a => [a.url, a]));
    const byTitle = new Map<string, Article[]>();
    for (const article of articles) {
        const key = normalizeTitleKey(article.title || '');
        if (key) byTitle.set(key, [...(byTitle.get(key) ?? []), article]);
    }
    return { byId, byUrl, byTitle };
}

function matches(store: ReturnType<typeof indexes>, candidate: Evidence): Article[] {
    const known = candidate.id && store.byId.get(candidate.id) || candidate.url && store.byUrl.get(candidate.url);
    return known ? [known] : store.byTitle.get(normalizeTitleKey(candidate.title)) ?? [];
}

function candidateKey(article: Evidence) {
    return `${article.group}:${normalizeTitleKey(article.title)}`;
}

export function makeCoverageReport(input: Inputs, evidence: Evidence[], checks: Check[]) {
    const now = Date.parse(input.replay.frozenNowUtc);
    assert.ok(Number.isFinite(now), 'Replay must provide a valid frozen time');
    const threshold = now - 7 * 86_400_000;
    const dateOfReplay = new Date(now).toISOString().slice(0, 10);
    const feed = indexes(input.feed);
    const raw = indexes(Object.values(input.raw).flatMap(row =>
        row.t ? [{ id: row.id, title: row.t, url: row.u, category: row.c }] : []));
    const selected = new Set(input.replay.renderedIds);
    const grouped = new Map<string, Evidence>();
    // Keep independently reviewed evidence ahead of third-party rediscovery.
    const strength = { search: 0, 'woodmont-feed': 1, reviewed: 2 };
    for (const item of evidence) {
        const key = candidateKey(item);
        const previous = grouped.get(key);
        if (!previous || strength[item.kind] > strength[previous.kind]) grouped.set(key, item);
    }
    const outcomes = [...grouped.values()].map(item => {
        const date = Date.parse(item.publishedAt);
        const inFeed = matches(feed, item);
        const loadedRaw = matches(raw, item);
        const key = normalizeTitleKey(item.title);
        const ids = new Set([item.id, ...inFeed.map(a => a.id), ...loadedRaw.map(a => a.id)].filter(Boolean));
        const sent = input.sent.find(a => a.sentAt < dateOfReplay &&
            ((a.id && ids.has(a.id)) || (key && a.titleKey === key)));
        const drop = inFeed.flatMap(a => a.id ? input.replay.droppedAt?.[a.id] ?? [] : []);
        const base = {
            ...item,
            feedCategories: [...new Set(inFeed.map(a => a.category).filter(Boolean))],
            observedIn: inFeed.length ? 'edition-feed' : loadedRaw.length ? 'raw-build' : 'neither',
            replayDropStages: [...new Set(drop)],
            feedReasons: [...new Set(inFeed.flatMap(a => [a._classificationReason, a._woodmontReason]).filter(Boolean))],
        };
        if (inFeed.some(a => a.id && selected.has(a.id))) return { ...base, outcome: 'included', reason: 'Matched the rendered edition.' };
        if (sent) return { ...base, outcome: 'already-covered', reason: `Matched accepted-send history on ${sent.sentAt}.` };
        if (!Number.isFinite(date)) return { ...base, outcome: 'held', reason: 'Publication date is unverified.' };
        if (date > now || date < threshold) return { ...base, outcome: 'held', reason: 'Source date is outside the seven-day review window.' };
        if (item.kind === 'search') return { ...base, outcome: 'held', reason: 'Search lead needs original publication date and section facts verified.' };
        if (drop.length) return { ...base, outcome: 'held', reason: `Replay exclusion stages: ${[...new Set(drop)].join(', ')}.` };
        if (inFeed.length) return { ...base, outcome: 'held', reason: 'In the feed but absent from the rendered edition; replay has no explicit drop stage.' };
        if (loadedRaw.length) {
            const markedIncluded = loadedRaw.some(a => a.id && input.raw[a.id]?.in_feed);
            return { ...base, outcome: 'held', reason: markedIncluded
                ? 'Raw snapshot marked this in-feed, but the edition feed has no matching item.'
                : 'Present in raw build evidence but absent from the edition feed; the raw snapshot has no exclusion reason.' };
        }
        return { ...base, outcome: 'held', reason: 'No match in the saved raw or edition feed; fetch and classification history are incomplete.' };
    });
    const summarize = (group: Group) => {
        const sourceChecks = checks.filter(c => c.group === group);
        const leads = outcomes.filter(o => o.group === group);
        const current = leads.filter(o => {
            const date = Date.parse(o.publishedAt);
            return !Number.isFinite(date) || (date >= threshold && date <= now);
        });
        const status = sourceChecks.some(c => c.status === 'failed') ? 'source-check-incomplete'
            : current.some(o => o.outcome === 'held') ? 'review-needed'
            : sourceChecks.length ? 'check-completed' : 'not-checked';
        return { status, sourceChecks, currentLeadCount: current.length, outcomes: leads };
    };
    return {
        asOf: input.replay.frozenNowUtc, mode: 'advisory', woodmont: summarize('woodmont'),
        sections: Object.fromEntries(sections.map(section => {
            const selectedCount = input.replay.sections[section]?.length ?? 0;
            return [section, { selectedCount, ...summarize(section) }];
        })),
    };
}

export async function collectEvidence(sources: Source[], fetchSource: typeof fetch = fetch) {
    const parser = new Parser();
    const results = await Promise.all(sources.map(async source => {
        try {
            const response = await fetchSource(source.url, { signal: AbortSignal.timeout(12_000) });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const xml = await response.text();
            assert.ok(xml.length <= 2_000_000 && /<(?:rss|feed)\b/i.test(xml), 'Invalid or oversized RSS response');
            const parsed = await parser.parseString(xml);
            const evidence: Evidence[] = parsed.items.slice(0, 25)
                .flatMap(({ title, link, isoDate, pubDate }) => {
                    if (!title || !link) return [];
                    return [{ group: source.group, source: source.name, title, url: link,
                        publishedAt: isoDate || pubDate || '', kind: source.kind }];
                });
            const latestDate = evidence.map(item => Date.parse(item.publishedAt)).filter(Number.isFinite)
                .reduce((latest, date) => Math.max(latest, date), -Infinity);
            const check: Check = {
                name: source.name, group: source.group, status: 'ok', items: evidence.length,
                latestDate: Number.isFinite(latestDate) ? new Date(latestDate).toISOString() : undefined,
            };
            return { evidence, check };
        } catch (error) {
            const check: Check = { name: source.name, group: source.group, status: 'failed', error: String(error) };
            return { evidence: [], check };
        }
    }));
    return { evidence: results.flatMap(r => r.evidence), checks: results.map(r => r.check) };
}

async function main() {
    const [docsDir, replayFile, output, ...options] = process.argv.slice(2);
    assert.ok(output && options.every(v => v === '--live' || v.startsWith('--evidence=')),
        'Usage: newsletter-coverage-scout.ts <docs> <replay.json> <private-output.json> [--live] [--evidence=reviewed.json]');
    const read = async (file: string) => JSON.parse(await readFile(file, 'utf8'));
    const replay: Replay = await read(replayFile);
    assert.ok(replay.dryRun && replay.networkRequests === 0, 'Expected a no-send editorial replay');
    const outputPath = path.resolve(output);
    const outputDir = await realpath(path.dirname(outputPath));
    const inputDir = await realpath(docsDir);
    const publicDir = await realpath('docs');
    assert.ok([inputDir, publicDir].every(dir => outputDir !== dir && !outputDir.startsWith(dir + path.sep)),
        'Write the review outside docs so it is not published to GitHub Pages.');
    const [feed, raw, sent] = await Promise.all(['feed.json', 'raw-feed.json', 'sent-articles.json']
        .map(file => read(path.join(docsDir, file))));
    const file = options.find(v => v.startsWith('--evidence='))?.slice('--evidence='.length);
    const reviewed: Evidence[] = file ? await read(file) : [];
    const live = options.includes('--live') ? await (async () => {
        const official = process.env.NEWSLETTER_COMPANY_NEWS_FEED;
        const aliases = process.env.NEWSLETTER_COMPANY_NEWS_ALIASES;
        assert.ok(official && aliases, 'Live mode requires NEWSLETTER_COMPANY_NEWS_FEED and NEWSLETTER_COMPANY_NEWS_ALIASES');
        const sources = coverageSources(official, aliases.split(','))
            .filter(s => s.group === 'woodmont' || !replay.sections[s.group]?.length);
        return collectEvidence(sources);
    })() : { evidence: [], checks: [] };
    const rawById = Object.fromEntries((raw.items ?? []).filter((a: { id?: string }) => a.id)
        .map((a: { id: string }) => [a.id, a]));
    const outputData = makeCoverageReport({ replay, feed: feed.items, raw: rawById, sent: sent.sent },
        [...reviewed, ...live.evidence], live.checks);
    await writeFile(outputPath, JSON.stringify(outputData, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    console.log(`Coverage report saved to ${outputPath}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
    main().catch(error => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; });
}
