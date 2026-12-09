/**
 * Host-level backoff for throttled feed hosts (Google News).
 *
 * On 2026-12-04 Google News answered 177 feeds with HTTP 503 and 2 with HTTP 429 in a
 * seven-minute window. Each feed failed on its own and went into its own 30-minute
 * cooldown, so the build fetched 18 of 198 sources. Retrying every failed feed on its
 * own would send even more requests to a host that is already refusing them.
 *
 * This gate treats the host as one unit:
 *   - after a burst of throttle responses (503/429) it pauses ALL requests to the host;
 *   - a Retry-After header, when present, sets the minimum pause;
 *   - when the pause ends, a few probe requests go first; the host reopens only after
 *     they succeed, and a failed probe starts a longer pause;
 *   - pauses are capped, and no request waits past the fetch deadline, so the
 *     build keeps its time before the 8:00 a.m. send.
 *
 * Time and sleeping are injected so tests can run a simulated outage instantly.
 */

export const THROTTLE_STATUSES = new Set([429, 503]);
export const isThrottleStatus = (status?: number): boolean => !!status && THROTTLE_STATUSES.has(status);

/** Hosts gated by this module. Other publishers keep the existing per-feed handling. */
const GATED_HOSTS = new Set(['news.google.com']);

export function gatedHost(url: string): string | null {
    try {
        const host = new URL(url).hostname.toLowerCase();
        return GATED_HOSTS.has(host) ? host : null;
    } catch {
        return null;
    }
}

/** Retry-After is either delay-seconds or an HTTP date. Returns milliseconds, or null. */
export function parseRetryAfter(value: unknown, nowMs: number): number | null {
    if (value === undefined || value === null) return null;
    const text = String(Array.isArray(value) ? value[0] : value).trim();
    if (!text) return null;
    if (/^\d+$/.test(text)) return Number(text) * 1000;
    const at = Date.parse(text);
    return Number.isFinite(at) ? Math.max(0, at - nowMs) : null;
}

export type StopReason = 'pause-past-deadline' | 'retry-after-past-deadline' | 'host-outage' | 'fetch-deadline';
/** ok=false means skip this request; reason says why. probe=true marks a recovery probe. */
export interface GateDecision { ok: boolean; probe: boolean; reason?: StopReason }

export interface HostBackoffOptions {
    /** Consecutive throttle responses that pause the host. */
    burstThreshold?: number;
    /** First pause; each later pause doubles, up to maxPauseMs. */
    basePauseMs?: number;
    maxPauseMs?: number;
    /** Probe requests that must succeed before the host reopens. */
    probeCount?: number;
    /** Pauses allowed before the host is treated as down for this build. */
    maxPauses?: number;
    /** Epoch ms. No request waits for a pause that ends after this. */
    deadlineMs: number;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
}

interface HostState {
    mode: 'open' | 'paused' | 'probing' | 'stopped';
    consecutive: number;
    pauses: number;
    pausedUntil: number;
    lastRetryAfterMs: number | null;
    probesInFlight: number;
    probeSuccesses: number;
    wake: Promise<void> | null;
    listeners: (() => void)[];
    stopReason?: StopReason;
    throttled: number;
    succeeded: number;
    resumed: number;
    skipped: number;
    waitedMs: number;
}

export interface HostBackoffSnapshot {
    host: string;
    state: HostState['mode'];
    throttled: number;
    succeeded: number;
    pauses: number;
    resumed: number;
    skipped: number;
    waitedMs: number;
    stopReason?: string;
    lastRetryAfterMs: number | null;
}

export class HostBackoff {
    private readonly hosts = new Map<string, HostState>();
    private readonly opts: Required<Omit<HostBackoffOptions, 'now' | 'sleep'>>;
    private readonly now: () => number;
    private readonly sleep: (ms: number) => Promise<void>;

    constructor(options: HostBackoffOptions) {
        this.opts = {
            burstThreshold: options.burstThreshold ?? 3,
            basePauseMs: options.basePauseMs ?? 60_000,
            maxPauseMs: options.maxPauseMs ?? 4 * 60_000,
            probeCount: options.probeCount ?? 2,
            maxPauses: options.maxPauses ?? 4,
            deadlineMs: options.deadlineMs,
        };
        this.now = options.now ?? Date.now;
        this.sleep = options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
    }

    get deadlineMs(): number { return this.opts.deadlineMs; }

    /** True once the host is treated as down for this build; its feeds are skipped. */
    isStopped(host: string): boolean { return this.now() >= this.deadlineMs || this.hosts.get(host)?.mode === 'stopped'; }

    private state(host: string): HostState {
        let s = this.hosts.get(host);
        if (!s) {
            s = {
                mode: 'open', consecutive: 0, pauses: 0, pausedUntil: 0, lastRetryAfterMs: null,
                probesInFlight: 0, probeSuccesses: 0, wake: null, listeners: [],
                throttled: 0, succeeded: 0, resumed: 0, skipped: 0, waitedMs: 0,
            };
            this.hosts.set(host, s);
        }
        return s;
    }

    private notify(s: HostState): void {
        const listeners = s.listeners;
        s.listeners = [];
        for (const resolve of listeners) resolve();
    }

    private stop(s: HostState, reason: StopReason): void {
        s.mode = 'stopped';
        s.stopReason = reason;
        this.notify(s);
    }

    private pause(s: HostState, retryAfterMs: number | null): void {
        s.pauses++;
        s.consecutive = 0;
        s.probesInFlight = 0;
        s.probeSuccesses = 0;
        if (s.pauses > this.opts.maxPauses) return this.stop(s, 'host-outage');
        const backoff = Math.min(this.opts.basePauseMs * 2 ** (s.pauses - 1), this.opts.maxPauseMs);
        const waitMs = Math.max(backoff, retryAfterMs ?? 0);
        s.pausedUntil = this.now() + waitMs;
        s.mode = 'paused';
        if (s.pausedUntil > this.opts.deadlineMs) {
            return this.stop(s, retryAfterMs !== null && retryAfterMs >= backoff
                ? 'retry-after-past-deadline' : 'pause-past-deadline');
        }
        this.notify(s);
    }

    /** Wait until a request to this host may be sent, or learn that it should be skipped. */
    async acquire(host: string): Promise<GateDecision> {
        const s = this.state(host);
        for (;;) {
            if (s.mode !== 'stopped' && this.now() >= this.deadlineMs) this.stop(s, 'fetch-deadline');
            if (s.mode === 'stopped') { s.skipped++; return { ok: false, probe: false, reason: s.stopReason }; }
            if (s.mode === 'open') return { ok: true, probe: false };
            if (s.mode === 'paused') {
                if (!s.wake) {
                    const waitMs = Math.max(0, s.pausedUntil - this.now());
                    s.waitedMs += waitMs;
                    s.wake = this.sleep(waitMs).then(() => {
                        s.wake = null;
                        if (s.mode === 'paused' && this.now() >= s.pausedUntil) {
                            s.mode = 'probing';
                            s.probesInFlight = 0;
                            s.probeSuccesses = 0;
                        }
                        this.notify(s);
                    });
                }
                await s.wake;
                continue;
            }
            // probing
            if (s.probesInFlight + s.probeSuccesses < this.opts.probeCount) {
                s.probesInFlight++;
                return { ok: true, probe: true };
            }
            await new Promise<void>(resolve => s.listeners.push(resolve));
        }
    }

    /** Record the response to a request sent after acquire(). */
    report(host: string, status: number | undefined, opts: { probe?: boolean; retryAfterMs?: number | null } = {}): void {
        const s = this.state(host);
        if (opts.probe && s.mode === 'probing') s.probesInFlight = Math.max(0, s.probesInFlight - 1);
        const retryAfterMs = opts.retryAfterMs ?? null;
        if (isThrottleStatus(status)) {
            s.throttled++;
            if (retryAfterMs !== null) s.lastRetryAfterMs = retryAfterMs;
            if (s.mode === 'stopped') return;
            if (s.mode === 'paused') {
                if (retryAfterMs !== null) {
                    s.pausedUntil = Math.max(s.pausedUntil, this.now() + retryAfterMs);
                    if (s.pausedUntil >= this.deadlineMs) this.stop(s, 'retry-after-past-deadline');
                }
                return;
            }
            s.consecutive++;
            if ((opts.probe && s.mode === 'probing') || retryAfterMs !== null || s.consecutive >= this.opts.burstThreshold) {
                this.pause(s, retryAfterMs);
            }
            return;
        }
        if (status && status < 400) {
            s.succeeded++;
            s.consecutive = 0;
            if (opts.probe && s.mode === 'probing') {
                s.probeSuccesses++;
                if (s.probeSuccesses >= this.opts.probeCount) {
                    s.mode = 'open';
                    s.resumed++;
                }
            }
        }
        // Any other outcome (timeout, 404) says nothing about throttling; free the probe slot.
        this.notify(s);
    }

    snapshot(): HostBackoffSnapshot[] {
        return [...this.hosts.entries()].map(([host, s]) => ({
            host, state: s.mode, throttled: s.throttled, succeeded: s.succeeded, pauses: s.pauses,
            resumed: s.resumed, skipped: s.skipped, waitedMs: s.waitedMs, stopReason: s.stopReason,
            lastRetryAfterMs: s.lastRetryAfterMs,
        }));
    }
}

interface FeedLike { url: string }
interface ResultLike { status: 'ok' | 'error'; error?: { type: string } }

/** A gated-host feed that failed because the host was throttling or the gate held it back. */
export function isHostRetryable(feed: FeedLike, result: ResultLike): boolean {
    return !!gatedHost(feed.url) && result.status === 'error'
        && (result.error?.type === 'throttled' || result.error?.type === 'host_backoff');
}

/**
 * Fetch feeds in small batches, then give each feed that a throttled host refused ONE more
 * attempt. The retry pass goes through the same gate, so it waits for the host to recover
 * (or skips at once when the host is down for this build) instead of adding to the burst.
 */
export async function fetchInBatchesWithHostRetry<F extends FeedLike, R extends ResultLike>(
    feeds: F[],
    fetchOne: (feed: F) => Promise<R>,
    opts: {
        batchSize: number; batchDelayMs: number; requestDelayMs: number;
        sleep?: (ms: number) => Promise<void>;
        /** Whether to pace or retry a feed that can still be requested. */
        canRequest?: (feed: F) => boolean;
    },
): Promise<{ results: R[]; retried: number; recovered: number }> {
    const sleep = opts.sleep ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms)));
    const results: R[] = [];
    const runBatches = async (indexes: number[], onResult: (index: number, result: R) => void): Promise<void> => {
        for (let i = 0; i < indexes.length; i += opts.batchSize) {
            const batch = indexes.slice(i, i + opts.batchSize);
            await Promise.all(batch.map(async (feedIndex, index) => {
                const feed = feeds[feedIndex];
                if (index > 0 && (opts.canRequest?.(feed) ?? true)) await sleep(opts.requestDelayMs * index);
                onResult(feedIndex, await fetchOne(feed));
            }));
            const nextIndex = indexes[i + opts.batchSize];
            if (nextIndex !== undefined && (opts.canRequest?.(feeds[nextIndex]) ?? true)) await sleep(opts.batchDelayMs);
        }
    };
    // A Google pause must not block later batches from independent publishers.
    const google: number[] = [];
    const other: number[] = [];
    feeds.forEach((feed, index) => (gatedHost(feed.url) ? google : other).push(index));
    const save = (index: number, result: R) => { results[index] = result; };
    const recoverGoogle = async () => {
        await runBatches(google, save);
        const retryIndexes = google.filter(i =>
            isHostRetryable(feeds[i], results[i]) && (opts.canRequest?.(feeds[i]) ?? true));
        let recovered = 0;
        await runBatches(retryIndexes, (index, result) => {
            if (result.status === 'ok') recovered++;
            save(index, result);
        });
        return { retried: retryIndexes.length, recovered };
    };
    const [{ retried, recovered }] = await Promise.all([recoverGoogle(), runBatches(other, save)]);
    return { results, retried, recovered };
}

/**
 * When the feed fetch must stop waiting on a throttled host. The 6:15 a.m. build normally
 * finishes by about 6:35; the recovery budget (default 12 minutes from the start of the
 * fetch) keeps the build well clear of the 8:00 send, and no wait runs past 7:30 a.m.
 * New York time on the same morning, which leaves 30 minutes for the rest of the build.
 *
 * The cutoff limits waiting, not fetching: every build gets at least LATE_FETCH_FLOOR_MS.
 * On 2026-12-09 the fetch started at 7:49 a.m., the deadline (7:30) had already passed, and
 * all 180 Google News feeds were skipped without a request: 26 of 207 sources, 537
 * articles instead of about 14,000. A healthy fetch takes about six minutes.
 */
export const LATE_FETCH_FLOOR_MS = 8 * 60_000;
export function fetchRecoveryDeadline(startMs: number, budgetMs = Number(process.env.FEED_RECOVERY_BUDGET_MS) || 12 * 60_000): number {
    const budgetEnd = startMs + budgetMs;
    const ny = new Intl.DateTimeFormat('en-US', {
        timeZone: 'America/New_York', hour12: false, hour: '2-digit', minute: '2-digit',
    }).formatToParts(new Date(startMs));
    const hour = Number(ny.find(p => p.type === 'hour')?.value) % 24;
    const minute = Number(ny.find(p => p.type === 'minute')?.value);
    const minutesToCutoff = 7 * 60 + 30 - (hour * 60 + minute);
    if (hour >= 8) return budgetEnd; // outside the morning build window: budget only
    const cutoff = Math.floor(startMs / 60_000) * 60_000 + minutesToCutoff * 60_000;
    return Math.min(budgetEnd, Math.max(cutoff, startMs + Math.min(LATE_FETCH_FLOOR_MS, budgetMs)));
}
