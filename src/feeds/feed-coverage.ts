/**
 * Feed coverage for one build. When most sources fail, the edition is thin because of
 * the outage, not the selection rules, and the build should say so next to the content
 * grade. On 2026-12-04 the build fetched 18 of 198 sources and the send graded 65/D
 * with nothing in the log naming the outage.
 */
import * as fs from 'fs';
import type { FetchResult } from '../types/index.js';
import type { HostBackoffSnapshot } from './host-backoff.js';

export const DEGRADED_COVERAGE_LABEL = 'Degraded feed coverage';

export interface FeedCoverage {
    status: 'ok' | 'degraded';
    label: string | null;
    enabledSources: number;
    successfulSources: number;
    failedSources: number;
    /** "host status" -> failed feeds, e.g. {"news.google.com 503": 177}. */
    failuresByHostStatus: Record<string, number>;
    /** Feeds that were throttled at first and fetched on the retry pass. */
    recoveredOnRetry: number;
    hostBackoff: HostBackoffSnapshot[];
    /** Filled in by the build: whether earlier articles from feed.json were carried forward. */
    usedSavedArticles?: boolean;
    savedArticlesCarried?: number;
    freshArticlesAdded?: number;
}

function hostOf(url: string | undefined): string {
    try { return url ? new URL(url).hostname.toLowerCase() : 'unknown'; } catch { return 'unknown'; }
}

function statusLabel(result: FetchResult): string {
    const e = result.error;
    if (!e) return 'error';
    if (e.httpStatus) return String(e.httpStatus);
    if (e.type === 'host_backoff') return 'skipped-host-backoff';
    if (e.type === 'circuit_breaker') return 'cooldown';
    if (/timed out/i.test(e.message || '')) return 'timeout';
    return e.type || 'error';
}

/**
 * @param results RSS results only (no scrapers or manual articles), one per enabled feed.
 * @param urlOf maps a result's feed name to its configured URL.
 */
export function summarizeFeedCoverage(
    results: FetchResult[],
    urlOf: (feedName: string) => string | undefined,
    extra: { recoveredOnRetry?: number; hostBackoff?: HostBackoffSnapshot[] } = {},
): FeedCoverage {
    const enabledSources = results.length;
    const successfulSources = results.filter(r => r.status === 'ok').length;
    const failedSources = enabledSources - successfulSources;
    const failuresByHostStatus: Record<string, number> = {};
    for (const r of results) {
        if (r.status === 'ok') continue;
        const key = `${hostOf(urlOf(r.meta.feed))} ${statusLabel(r)}`;
        failuresByHostStatus[key] = (failuresByHostStatus[key] || 0) + 1;
    }
    const noRawArticles = !results.some(r => r.status === 'ok' && r.meta.fetchedRaw > 0);
    if (noRawArticles) failuresByHostStatus['no raw articles'] = 1;
    const degraded = noRawArticles || failedSources > enabledSources / 2;
    return {
        status: degraded ? 'degraded' : 'ok',
        label: degraded ? DEGRADED_COVERAGE_LABEL : null,
        enabledSources, successfulSources, failedSources,
        failuresByHostStatus: Object.fromEntries(Object.entries(failuresByHostStatus).sort((a, b) => b[1] - a[1])),
        recoveredOnRetry: extra.recoveredOnRetry ?? 0,
        hostBackoff: extra.hostBackoff ?? [],
    };
}

/** One line for build and send logs. */
export function coverageLine(c: Pick<FeedCoverage, 'status' | 'successfulSources' | 'enabledSources' | 'failuresByHostStatus' | 'usedSavedArticles' | 'savedArticlesCarried'>): string {
    const head = c.status === 'degraded' ? `⚠️ ${DEGRADED_COVERAGE_LABEL}` : 'Feed coverage OK';
    const failures = Object.entries(c.failuresByHostStatus).slice(0, 4).map(([k, n]) => `${k} ×${n}`).join(', ');
    const saved = c.usedSavedArticles === undefined ? ''
        : c.usedSavedArticles ? ` | saved articles used (${c.savedArticlesCarried ?? 0} carried forward)` : ' | no saved articles used';
    return `${head}: ${c.successfulSources}/${c.enabledSources} sources returned articles${failures ? ` | failures: ${failures}` : ''}${saved}`;
}

/**
 * The coverage the latest build recorded in docs/feed-health.json, if that build ran
 * within the last 24 hours. The send reads it so the outage is named next to the grade.
 */
export function readBuildCoverage(docsDir: string, nowMs: number): (FeedCoverage & { generatedAt: string }) | null {
    try {
        const report = JSON.parse(fs.readFileSync(`${docsDir}/feed-health.json`, 'utf8'));
        const generated = Date.parse(report.generatedAt);
        if (!report.coverage || !Number.isFinite(generated) || nowMs - generated > 24 * 3600_000) return null;
        return { ...report.coverage, generatedAt: report.generatedAt };
    } catch {
        return null;
    }
}

/** The note the send adds to its quality notes when the build's coverage was degraded. */
export function degradedCoverageNote(c: FeedCoverage): string {
    return `${DEGRADED_COVERAGE_LABEL}: the build fetched ${c.successfulSources} of ${c.enabledSources} sources`
        + (c.usedSavedArticles ? `; ${c.savedArticlesCarried ?? 0} saved articles carried forward` : '; no saved articles carried forward')
        + ' — a thin edition reflects the outage, not the selection rules';
}
