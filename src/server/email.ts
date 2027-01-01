import { samePersonnelMove, unsuitableAsset, staleEvent } from '../shared/editorial-checks.js';
import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { NormalizedItem } from '../types/index.js';
import { recapCalendar, recapRows } from './recap-calendar.js';
import { buildBriefing } from './newsletter.js';
import { buildGothBriefing } from './newsletter-goth.js';
import { buildWorkBriefing } from './newsletter-work.js';
import { generateDescriptions, createDescriptionBudget } from '../filter/description-generator.js';
import { RELEVANT_KEYWORDS, INTERNATIONAL_EXCLUDE, EXCLUDE_NON_INDUSTRIAL, OUT_OF_MARKET_KEYWORDS, isStrictlyIndustrial, isWoodmontSubject } from '../shared/region-data.js';
import { cleanArticleUrl, extractDealSignature, extractDealSignatures, extractCrossDayDedupSignatures, extractEntityDealKey, entityKeysSameDeal, extractCounterpartyDealKey, counterpartyKeysSameDeal, type CounterpartyDealKey, dealEventClass, extractSubjectFacilityKey, subjectFacilityKeysSameStory, subjectFacilitySignature, dealEventFromTitleKey, dealEventsSameDeal, confirmedSignature } from '../shared/url-utils.js';
import {
    getText, containsAny, isRegionalCrePersonnelMove, isPolitical, isTargetRegion, isNotExcludedRegion, isRoutableRegionalDeal, isIndustrialProperty, hasGeographicFailure,
    applyStrictFilter, applyTransactionFilter, applyAvailabilityFilter, applyPeopleFilter,
    applyDataCenterPolicy, dcVerdictOf, isDcExceptionItem, type DcPolicyRecord,
    dedupeByNearTitle, isNearTitleDuplicate,
    reCategorizeRelevantAsPeople, qualifiesForPeopleRescue,
    postDescriptionRegionCheck, loadArticlesFromFeed, filterArticlesByTimeRange,
    sortByDealThenDate, getValidDate, BACKFILL_MAX_AGE_DAYS, PEOPLE_BACKFILL_MAX_AGE_DAYS, withinBackfillAge, mapFeedItemsToArticles, prepareNewsletterReservePool,
    loadIncludedArticles, clearIncludedArticles,
    loadSentArticles, loadSentSignatures, loadSentSignatureTitleKeys, saveSentArticles, loadExcludedArticles,
    loadSentTitleKeys, loadSentDealEvents, normalizeTitleKey, loadArchivedSends
} from './newsletter-filters.js';
import { readBuildCoverage, degradedCoverageNote, DEGRADED_COVERAGE_LABEL } from '../feeds/feed-coverage.js';
import { DELIVERY_TARGET, DiagnosticContext, writeNewsletterDiagnostics, computeNewsletterScore, writeQualityHistory, writeDailyLogicImpact, Section, resetLogicImpact, recordPeopleRescued, recordCrossDayPoolRepeatSuppressed } from './newsletter-diagnostics.js';
import { getActiveTracer } from './send-tracer.js';
import { editorialVerdictFields, indexEditorialVerdicts, withCurrentEditorialVerdict } from '../filter/editorial-verdict.js';
import { qualifyingSale, passesRelevantEditorialVerdict, finalGateBlockReason, type FinalGateSection } from './newsletter-filters.js';
import { isConstructionAnnouncement, newsletterCategory } from '../shared/development-signal.js';
import { isNonStoryArtifact } from '../shared/editorial-headline.js';
import { brokerSaleKey, rewordedReport } from '../shared/edition-evidence.js';
import { isUndatedInventory, checkedOffer, pickBrokerListing } from '../shared/broker-inventory.js';
import { WORK_NEWSLETTER_LIMITS } from '../shared/newsletter-limits.js';

/** Sent-state signatures: deal metrics plus the occupier subject key, written and checked alike */
function sentStateSignatures(title: string, description: string): string[] {
    const sigs = extractCrossDayDedupSignatures(title, description);
    const subject = subjectFacilitySignature(title, description);
    return subject ? [...sigs, subject] : sigs;
}

// ---------------------------------------------------------------------------
// Scoring Weights — loaded from docs/scoring-weights.json (falls back to defaults)
// ---------------------------------------------------------------------------

interface ScoringWeights {
    updatedAt?: string;
    regionWeights: Record<string, number>;
    sourceWeights: Record<string, number>;
    dealSizeThresholds: { highValue_SF: number; highValue_dollars: number };
    companyBonus: Record<string, number>;
    topicPreferences: Record<string, number>;
    learnedExclusions: string[];
}

const DEFAULT_SCORING_WEIGHTS: ScoringWeights = {
    regionWeights: { NJ: 30, PA: 25, FL: 20, National: 5 },
    sourceWeights: { 'news.google.com': 0 },
    dealSizeThresholds: { highValue_SF: 100000, highValue_dollars: 50000000 },
    companyBonus: {
        prologis: 15, amazon: 15, blackstone: 15, ares: 15, eqt: 15,
        'link logistics': 15, 'bridge industrial': 15, sagard: 15, woodmont: 15,
    },
    topicPreferences: {},
    learnedExclusions: [],
};

let _cachedWeights: ScoringWeights | null = null;

function loadScoringWeights(): ScoringWeights {
    if (_cachedWeights) return _cachedWeights;

    const __filename_email = fileURLToPath(import.meta.url);
    const __dirname_email = path.dirname(__filename_email);
    // Honour the harness's frozen docsDir so a replay uses the run-time weights too.
    const weightsPath = process.env.WOODMONT_DOCS_DIR
        ? path.join(process.env.WOODMONT_DOCS_DIR, 'scoring-weights.json')
        : path.resolve(__dirname_email, '..', '..', 'docs', 'scoring-weights.json');
    try {
        if (fs.existsSync(weightsPath)) {
            const raw = fs.readFileSync(weightsPath, 'utf-8');
            const weights: ScoringWeights = JSON.parse(raw);
            console.log(`📊 Loaded scoring weights (updated: ${weights.updatedAt || 'unknown'})`);
            _cachedWeights = weights;
            return weights;
        }
    } catch (err) {
        console.warn('⚠️ Failed to load scoring-weights.json, using defaults:', (err as Error).message);
    }

    _cachedWeights = DEFAULT_SCORING_WEIGHTS;
    return _cachedWeights;
}

// =============================================================================
// EMAIL SENDING - Power Automate Webhook (Primary) or SMTP (Fallback)
// =============================================================================

async function sendViaWebhook(to: string[], subject: string, html: string): Promise<boolean> {
    const webhookUrl = process.env.WEBHOOK_URL;
    if (!webhookUrl) {
        console.log('⚠️ WEBHOOK_URL not configured');
        return false;
    }
    try {
        console.log('📤 Sending email via Power Automate webhook...');
        console.log('   To:', to.join(', '));
        console.log('   Subject:', subject);
        console.log('   Body length:', html.length, 'characters');

        const payload = {
            to: to.join(', '),
            subject: subject,
            body: html,
            apiKey: process.env.WEBHOOK_SECRET || ''
        };

        const response = await fetch(webhookUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
        });

        if (response.ok) {
            console.log('✅ Webhook triggered successfully!');
            return true;
        } else {
            console.error('❌ Webhook failed with status:', response.status);
            const errorText = await response.text();
            console.error('   Response:', errorText);
            return false;
        }
    } catch (error) {
        console.error('❌ Failed to call webhook:', error);
        return false;
    }
}

async function sendViaSMTP(to: string[], subject: string, html: string): Promise<boolean> {
    try {
        const nodemailer = require('nodemailer');
        const transporter = nodemailer.createTransport({
            host: process.env.SMTP_HOST || '',
            port: parseInt(process.env.SMTP_PORT || '587'),
            secure: process.env.SMTP_PORT === '465',
            auth: { user: process.env.SMTP_USER || '', pass: process.env.SMTP_PASS || '' },
        });

        const mailOptions = {
            from: process.env.EMAIL_FROM || 'Woodmont Daily Briefing <operationssupport@woodmontproperties.com>',
            to: to.join(', '),
            subject,
            html,
        };

        console.log('📤 Sending email via SMTP...');
        const info = await transporter.sendMail(mailOptions);
        console.log('✅ Email sent successfully via SMTP');
        console.log('   Message ID:', info.messageId);
        return true;
    } catch (error) {
        console.error('❌ SMTP send failed:', error);
        return false;
    }
}

export async function sendEmail(to: string[], subject: string, html: string): Promise<boolean> {
    // DRY_RUN: the replay harness sets this so a past send can be re-run deterministically
    // with NOTHING actually delivered. Returns success so the rest of the pipeline (archive,
    // sent-articles write to the temp docsDir) proceeds exactly as it would live.
    if (process.env.DRY_RUN === '1') {
        console.log(`🧪 DRY_RUN: suppressing send (${to.length} recipients, ${html.length} bytes of HTML)`);
        return true;
    }
    console.log('');
    console.log('═══════════════════════════════════════════════════════════');
    console.log('📧 EMAIL SENDING');
    console.log('═══════════════════════════════════════════════════════════');

    if (process.env.WEBHOOK_URL) {
        console.log('📌 Using Power Automate Webhook (corporate O365)');
        const webhookSuccess = await sendViaWebhook(to, subject, html);
        if (webhookSuccess) return true;
        console.log('⚠️ Webhook failed, trying SMTP fallback...');
    }

    if (process.env.SMTP_HOST) {
        console.log('📌 Using SMTP fallback');
        return await sendViaSMTP(to, subject, html);
    }

    console.error('❌ No email method configured!');
    console.error('   Set WEBHOOK_URL for Power Automate or SMTP_HOST for SMTP');
    return false;
}

// =============================================================================
// HELPERS
// =============================================================================

function getRecipients(): string[] {
    const emailTo = process.env.EMAIL_TO || '';
    if (!emailTo) throw new Error('No EMAIL_TO configured in environment');
    return emailTo.split(',').map(e => e.trim()).filter(e => e);
}

function formatDate(date: Date): string {
    return date.toLocaleDateString('en-US', {
        weekday: 'long', year: 'numeric', month: 'long', day: 'numeric'
    });
}

// =============================================================================
// STANDARD NEWSLETTER (daily + weekly) — simple region filter, buildBriefing
// =============================================================================

type StandardPeriod = 'daily' | 'weekly';

async function sendStandardNewsletter(period: StandardPeriod): Promise<boolean> {
    const isWeekly = period === 'weekly';
    const label = isWeekly ? 'weekly' : 'daily';

    try {
        console.log(`📧 Preparing ${label} newsletter...`);
        const { articles: allArticles } = loadArticlesFromFeed();
        console.log(`📊 Total articles loaded: ${allArticles.length}`);

        let periodLabel: string;
        let recentArticles: NormalizedItem[];

        if (isWeekly) {
            periodLabel = '5 days';
            recentArticles = filterArticlesByTimeRange(allArticles, 5 * 24);
        } else {
            const isMonday = new Date().getDay() === 1;
            if (isMonday) {
                // Monday: look back 72 hours to cover the full weekend (Friday 9 AM → Monday 9 AM)
                console.log('📅 Monday detected — expanding lookback to 72 hours to cover the weekend');
                recentArticles = filterArticlesByTimeRange(allArticles, 72);
                periodLabel = '72 hours (weekend recap)';
            } else {
                // Adaptive time range: 24h or 48h
                const articles24h = filterArticlesByTimeRange(allArticles, 24);
                const relevant24h = articles24h.filter(a => a.category === 'relevant');
                const needsMoreContent = relevant24h.length <= 3;
                const hoursBack = needsMoreContent ? 48 : 24;
                periodLabel = needsMoreContent ? '48 hours' : '24 hours';

                if (needsMoreContent) {
                    console.log(`📈 Only ${relevant24h.length} relevant articles in 24h - expanding to 48 hours`);
                }
                recentArticles = filterArticlesByTimeRange(allArticles, hoursBack);
            }
        }
        console.log(`📅 Articles from last ${periodLabel}: ${recentArticles.length}`);

        let transactions: NormalizedItem[];
        let availabilities: NormalizedItem[];
        let relevant: NormalizedItem[];
        let people: NormalizedItem[];

        {
            // Apply strict regional + industrial filters (same as Goth/Work newsletters)
            const regionalArticles = recentArticles.filter(isTargetRegion);
            console.log(`🎯 Regional filter (NJ, PA, FL): ${recentArticles.length} → ${regionalArticles.length}`);

            relevant = applyStrictFilter(recentArticles.filter(a => a.category === 'relevant').filter(isNotExcludedRegion), RELEVANT_KEYWORDS, 'Relevant');
            transactions = applyTransactionFilter(regionalArticles.filter(a => a.category === 'transactions'));
            availabilities = applyAvailabilityFilter(regionalArticles.filter(a => a.category === 'availabilities'));
            people = applyPeopleFilter(regionalArticles.filter(a => a.category === 'people'));

            // Re-categorize: move people articles out of "relevant"/"transactions" into "people"
            const reCatStd = reCategorizeRelevantAsPeople(relevant, people, transactions);
            relevant = reCatStd.relevant;
            transactions = reCatStd.transactions;
            people = reCatStd.people;
        }

        console.log('📋 Article breakdown:');
        console.log(`  - Transactions: ${transactions.length}`);
        console.log(`  - Availabilities: ${availabilities.length}`);
        console.log(`  - Relevant: ${relevant.length}`);
        console.log(`  - People: ${people.length}`);

        const html = buildBriefing({ transactions, availabilities, relevant, people }, periodLabel);
        const recipients = getRecipients();
        const subject = isWeekly
            ? `📊 Woodmont Weekly Recap - ${formatDate(new Date())}`
            : `🏭 Woodmont Industrial News Briefing - ${formatDate(new Date())}`;
        const success = await sendEmail(recipients, subject, html);
        console.log(success ? `✅ ${label} newsletter sent successfully!` : `❌ Failed to send ${label} newsletter`);
        return success;
    } catch (error) {
        console.error(`❌ Error in send${isWeekly ? 'Weekly' : 'Daily'}Newsletter:`, error);
        return false;
    }
}

export async function sendDailyNewsletter(): Promise<boolean> {
    return sendStandardNewsletter('daily');
}

export async function sendWeeklyNewsletter(): Promise<boolean> {
    return sendStandardNewsletter('weekly');
}

// =============================================================================
// GOTH NEWSLETTER (daily + weekly) — strict filters, buildGothBriefing
// =============================================================================

type GothPeriod = 'daily' | 'weekly';

async function sendGothNewsletter(period: GothPeriod): Promise<boolean> {
    const isWeekly = period === 'weekly';
    const label = isWeekly ? 'Goth weekly' : 'Goth daily';

    try {
        console.log(`📧 Preparing ${label} briefing...`);
        const { articles: allArticles } = loadArticlesFromFeed();
        console.log(`📊 Total articles loaded: ${allArticles.length}`);

        let periodLabel: string;
        let recentArticles: NormalizedItem[];

        if (isWeekly) {
            periodLabel = '5 days';
            recentArticles = filterArticlesByTimeRange(allArticles, 5 * 24);
        } else {
            // Adaptive time range: 24h or 48h
            const now = new Date();
            const cutoff24h = new Date(now.getTime() - 24 * 60 * 60 * 1000);
            recentArticles = allArticles.filter(article => {
                const pubDate = getValidDate(article);
                if (!pubDate) return false;
                return pubDate >= cutoff24h;
            });
            const relevant24h = recentArticles.filter(a => a.category === 'relevant');
            periodLabel = '24 hours';

            if (relevant24h.length <= 3) {
                console.log(`📈 Only ${relevant24h.length} relevant articles in 24h - expanding to 48 hours`);
                recentArticles = filterArticlesByTimeRange(allArticles, 48);
                periodLabel = '48 hours';
            }
        }
        console.log(`📅 Articles from last ${periodLabel}: ${recentArticles.length}`);

        // Apply strict regional filter
        const regionalArticles = recentArticles.filter(isTargetRegion);
        console.log(`🎯 Regional filter (NJ, PA, FL): ${recentArticles.length} → ${regionalArticles.length}`);

        // Apply section-specific filters
        let relevant = applyStrictFilter(regionalArticles.filter(a => a.category === 'relevant'), RELEVANT_KEYWORDS, 'Relevant');
        let transactions = applyTransactionFilter(regionalArticles.filter(a => a.category === 'transactions'));
        let availabilities = applyAvailabilityFilter(regionalArticles.filter(a => a.category === 'availabilities'));
        let people = applyPeopleFilter(regionalArticles.filter(a => a.category === 'people'));

        // Re-categorize: move people articles out of "relevant"/"transactions" into "people"
        const reCatGoth = reCategorizeRelevantAsPeople(relevant, people, transactions);
        relevant = reCatGoth.relevant;
        transactions = reCatGoth.transactions;
        people = reCatGoth.people;

        // Post-description region check (catch wrong-region revealed by AI descriptions)
        relevant = relevant.filter(postDescriptionRegionCheck);
        transactions = transactions.filter(postDescriptionRegionCheck);
        availabilities = availabilities.filter(postDescriptionRegionCheck);
        people = people.filter(postDescriptionRegionCheck);

        console.log(`📋 Final article breakdown (NJ, PA, FL + industrial content):`);
        console.log(`  - Relevant: ${relevant.length}`);
        console.log(`  - Transactions: ${transactions.length}`);
        console.log(`  - Availabilities: ${availabilities.length}`);
        console.log(`  - People: ${people.length}`);

        const html = buildGothBriefing({ transactions, availabilities, relevant, people }, periodLabel, isWeekly);
        const recipients = getRecipients();
        const subject = isWeekly
            ? `📊 Woodmont Industrial News Briefing (Weekly) - ${formatDate(new Date())}`
            : `📊 Woodmont Industrial News Briefing - ${formatDate(new Date())}`;
        const success = await sendEmail(recipients, subject, html);
        console.log(success ? `✅ ${label} briefing sent successfully!` : `❌ Failed to send ${label} briefing`);
        return success;
    } catch (error) {
        console.error(`❌ Error in send${isWeekly ? 'Weekly' : 'Daily'}NewsletterGoth:`, error);
        return false;
    }
}

export async function sendDailyNewsletterGoth(): Promise<boolean> {
    return sendGothNewsletter('daily');
}

export async function sendWeeklyNewsletterGoth(): Promise<boolean> {
    return sendGothNewsletter('weekly');
}

// =============================================================================
// WORK NEWSLETTER — Boss's preferred style, distinct logic, kept separate
// =============================================================================

/**
 * Send "Work" daily newsletter - Boss's preferred clean, minimal style
 * STRICT FILTERS: Regional (NJ, PA, FL), Industrial, Political, Deal Thresholds
 * On Fridays, includes a Week-in-Review section (top 5 from last 5 days)
 */
export async function sendDailyNewsletterWork(): Promise<boolean> {
    try {
        console.log('📧 Preparing Work daily briefing (boss preferred style + strict filters)...');
        resetLogicImpact(); // start-of-send: zero the diagnostics-only logic-impact counters
        const diag = new DiagnosticContext();
        const { articles: allLoadedArticles, docsDir } = loadArticlesFromFeed();
        const currentVerdicts = indexEditorialVerdicts(allLoadedArticles);
        const passesRelevantVerdict = (article: NormalizedItem) =>
            passesRelevantEditorialVerdict(withCurrentEditorialVerdict(article, currentVerdicts), diag);
        // Would this story survive the FINAL GATE in `section`? Every fill step checks this
        // before it counts a story toward a section minimum or the thin-send total. 2026-12-01
        // padded the edition 6 -> 10, the final gate then removed 8 of the 10, and 2 shipped.
        const SECTION_GATE: Record<string, FinalGateSection> = {
            relevant: 'Relevant', transactions: 'Transactions', availabilities: 'Availabilities', people: 'People',
        };
        const fillTrustedSources = trustedDirectSources();
        const shipsIn = (a: NormalizedItem, section: FinalGateSection): boolean =>
            (section !== 'Relevant' || passesRelevantVerdict(a)) && finalGateBlockReason(a, section, fillTrustedSources) === null;
        const gateSkipped: Record<string, number> = {};
        const countGateSkip = (step: string) => { gateSkipped[step] = (gateSkipped[step] || 0) + 1; };
        const tracer = getActiveTracer();
        tracer?.markMany(allLoadedArticles, 'loaded', 'info');
        console.log(`📰 Loaded ${allLoadedArticles.length} articles from feed`);
        // Record the load count uniformly across sections (each section sees the same input pool)
        for (const sec of ['relevant', 'transactions', 'availabilities', 'people'] as Section[]) {
            diag.recordStage(sec, 'loaded', allLoadedArticles.length);
        }

        // Filter out previously sent articles to prevent day-to-day repeats.
        // ID match catches exact duplicates; signature match catches the same deal
        // reported by a different source on a later day (the Metuchen / Middlesex County /
        // N.J. area $3.5M case from 2026-04-27 and 2026-04-30).
        //
        // Cross-day sigs use the NARROW extractor (granular city/county + full-metric
        // combo, or M&A company-pair). The wide multi-sig extractor used for
        // within-newsletter dedup over-blocks across days — its state-only single-metric
        // sigs (5ac_state-nj, 95sf_state-nj) caused all NJ/FL transactions to be
        // silently dropped on 2026-05-13.
        const sentArticleIds = loadSentArticles(docsDir);
        const sentSigSet = loadSentSignatures(docsDir);
        const sentSigTitleKeys = loadSentSignatureTitleKeys(docsDir);
        const sentTitleKeys = loadSentTitleKeys(docsDir);
        const sentDealEvents = loadSentDealEvents(docsDir);
        // What readers actually received in the last SENT_MEMORY_DAYS days, from the archived
        // editions. Covers sent-state entries pruned under the old 30-day memory (BKM 11/2 and
        // Tronix3D 11/3 were mailed again on 12/3) and other copies of the same story.
        const sentUrls = new Set<string>();
        for (const sent of loadArchivedSends(docsDir)) {
            if (sent.url) sentUrls.add(sent.url);
            if (sent.titleKey.length >= 25) sentTitleKeys.add(sent.titleKey);
            const event = dealEventFromTitleKey(sent.titleKey);
            if (event) sentDealEvents.push(event);
        }
        // Sends saved before the subject signature existed carry none, so rebuild it from the
        // original article while it is still in the feed: a later copy of the same occupier
        // story is then caught (Merck, Sitex, Glenmark on 2026-11-13). Only the subject key —
        // the broad state-level signatures over-block across days (2026-05-13).
        const priorSales = new Set<string>();
        for (const a of allLoadedArticles) {
            if (!sentArticleIds.has(a.id || a.link || '')) continue;
            const subject = subjectFacilitySignature(a.title || '', (a as any).description || (a as any).summary || '');
            if (subject) sentSigSet.add(subject);
            const sale = brokerSaleKey(a.title || '', a.description);
            if (sale) priorSales.add(sale);
        }
        // Also applied to reserve-pool items: the pool is built before the previous send,
        // so it can still hold a deal already sent the previous day (Nov 10-11 regression).
        const isSentRepeat = (a: NormalizedItem, countInPool = true): boolean => {
            const record = (reason: string) => { if (countInPool) recordCrossDayPoolRepeatSuppressed(a, reason); };
            const id = a.id || a.link || '';
            if (sentArticleIds.has(id)) { record('sent_id'); return true; }
            if (sentUrls.has(a.link || '') || sentUrls.has((a as any).url || '')) { record('sent_url'); return true; }
            if (/\barranges (?:the )?sale of\b/i.test(a.title || '') && !/\$/.test(a.title || '')) {
                const key = brokerSaleKey(a.title || '', a.description);
                if (key && priorSales.has(key)) { record('sent_signature'); return true; }
            }
            if (sentSigSet.size > 0) {
                const sigs = sentStateSignatures(a.title || '', (a as any).description || (a as any).summary || '');
                const hits = sigs.filter(s => sentSigSet.has(s));
                // A size-band/region or name-pair signature only nominates a sent story; the
                // headlines must then show the same property, the same parties with a matching
                // detail, or the same story (Saddleback vs. a Carteret lease, 2026-12-07).
                const confirmed = hits.find(s => confirmedSignature(s, a.title || '', sentSigTitleKeys.get(s)));
                if (confirmed) {
                    console.log(`🔁 Cross-day dedup: "${(a.title||'').substring(0,60)}" matches sent signature`);
                    record('sent_signature');
                    return true;
                }
                if (hits.length) console.log(`↪️ Cross-day signature not confirmed (different deal): "${(a.title||'').substring(0,60)}" [${hits.join(', ')}]`);
            }
            // Cross-day TITLE dedup: catches syndicated same-headline repeats with no deal
            // signature (e.g. "Florida … data center development" across 5 sources / 3 days).
            if (sentTitleKeys.size > 0) {
                const tk = normalizeTitleKey(a.title || '');
                if (tk.length >= 25 && (sentTitleKeys.has(tk) || [...sentTitleKeys].some(k =>
                    rewordedReport(a.title || '', a.description || '', k)))) {
                    console.log(`🔁 Cross-day title dedup: "${(a.title||'').substring(0,60)}" matches a headline sent in last 30d`);
                    record('sent_title');
                    return true;
                }
            }
            // The same firm's sale, lease or financing re-reported within 30 days
            const event = dealEventFromTitleKey(normalizeTitleKey(a.title || ''));
            if (event && sentDealEvents.some(sent => dealEventsSameDeal(event, sent))) {
                console.log(`🔁 Cross-day deal dedup: "${(a.title||'').substring(0,60)}" matches a deal sent in last 30d`);
                record('sent_deal_event');
                return true;
            }
            return false;
        };
        const articles = allLoadedArticles.filter(a => !isSentRepeat(a) && !unsuitableAsset(a) && !staleEvent(a));
        tracer?.diff(allLoadedArticles, articles, 'crossDayDedup');
        const dedupRemoved = allLoadedArticles.length - articles.length;
        if (dedupRemoved > 0) console.log(`🔁 Dedup: removed ${dedupRemoved} previously sent article(s)`);

        const now = new Date();
        const today = new Date();
        const calendar = recapCalendar(today);
        const isFriday = calendar.weekday === 5;
        const recapDay = calendar.recap;
        const isMonday = today.getDay() === 1;

        // Constants for section minimums and caps
        // 2026-06-10: bumped MAX_PER_SECTION 6→10 (and availabilities 3→5) so
        // we don't drop strong industrial articles to CAP_OVERFLOW when there's
        // good supply. User wants "as many recent industrial articles as we can"
        // shipped each day. Mins unchanged so quiet days don't bloat with backfill.
        const minimumEditionWithBacklog = 6;
        const MIN_RELEVANT = 4;       // 4-10 relevant articles
        const MIN_TRANSACTIONS = 4;   // 4-10 transactions
        const MIN_AVAILABILITIES = 1; // 1-5 availabilities (fewer listing-type articles exist)
        const MIN_PEOPLE = 2;         // 2-10 people articles
        const MAX_PER_SECTION = WORK_NEWSLETTER_LIMITS.relevant;
        const MAX_AVAILABILITIES = WORK_NEWSLETTER_LIMITS.availabilities;

        // Monday: expand to 72h to catch weekend articles; otherwise 48h max
        const maxRange = isMonday ? 72 : 48;
        let timeRange = maxRange;
        let recentArticles = filterArticlesByTimeRange(articles, maxRange);
        let regionalArticles = recentArticles.filter(isTargetRegion);
        if (isMonday) console.log('📅 Monday detected — using 72h window to capture weekend articles');

        // If plenty of articles, try narrowing to 24h
        const recent24 = filterArticlesByTimeRange(articles, 24);
        const regional24 = recent24.filter(isTargetRegion);
        const sections24 = {
            relevant: applyStrictFilter(regional24.filter(a => a.category === 'relevant'), RELEVANT_KEYWORDS, 'Relevant'),
            transactions: applyTransactionFilter(regional24.filter(a => a.category === 'transactions')),
        };

        if (sections24.relevant.length >= MIN_RELEVANT && sections24.transactions.length >= MIN_TRANSACTIONS) {
            timeRange = 24;
            recentArticles = recent24;
            regionalArticles = regional24;
            console.log('📊 Enough articles in 24h, using narrower range');
        }
        console.log(`🎯 Regional filter (NJ, PA, FL): ${recentArticles.length} → ${regionalArticles.length}`);

        // Personnel moves are scarce. Use the same seven-day pool for diagnostics and selection.
        recentArticles = recentArticles.filter(a => a.category !== 'people').concat(
            filterArticlesByTimeRange(articles, 7 * 24).filter(a => a.category === 'people'));
        regionalArticles = recentArticles.filter(isTargetRegion);
        // Diagnostics: capture funnel counters for each section
        for (const sec of ['relevant', 'transactions', 'availabilities', 'people'] as Section[]) {
            diag.recordStage(sec, 'inWindow', recentArticles.filter(a => a.category === sec).length);
            const passedRegion = (sec === 'relevant')
                ? recentArticles.filter(a => a.category === sec).filter(isNotExcludedRegion).length
                : regionalArticles.filter(a => a.category === sec).length;
            diag.recordStage(sec, 'regionPass', passedRegion);
            // Region-rejects = inWindow - passedRegion
            const rejected = recentArticles.filter(a => a.category === sec).length - passedRegion;
            for (let i = 0; i < rejected; i++) diag.recordReject(sec, 'NO_TARGET_REGION_EVIDENCE');
        }

        // "Relevant" = macro/national trends (interest rates, freight, supply chain) —
        // these don't need NJ/PA/FL geography, but MUST NOT be about excluded regions.
        // Transactions/Availabilities/People must be regionally focused.
        let relevant = applyStrictFilter(recentArticles.filter(a => a.category === 'relevant').filter(isNotExcludedRegion), RELEVANT_KEYWORDS, 'Relevant', diag, 'relevant');
        let transactions = applyTransactionFilter(regionalArticles.filter(a => a.category === 'transactions'), diag);
        let availabilities = applyAvailabilityFilter(regionalArticles.filter(a => a.category === 'availabilities'), diag);
        let people = applyPeopleFilter(regionalArticles.filter(a => a.category === 'people'), diag);
        // -- replay tracer: entry-stage fates (no-op in production) --
        if (tracer) {
            tracer.diff(articles, recentArticles, 'freshnessWindow');            // dropped = outside window (still deep-eligible)
            tracer.diff(recentArticles, regionalArticles, 'regionGate');         // dropped = failed target-region (tx/avail/people path)
            tracer.diff(recentArticles.filter(a => a.category === 'relevant').filter(isNotExcludedRegion), relevant, 'relevantFilter');
            tracer.diff(regionalArticles.filter(a => a.category === 'transactions'), transactions, 'transactionFilter');
            tracer.diff(regionalArticles.filter(a => a.category === 'availabilities'), availabilities, 'availabilityFilter');
            tracer.diff(regionalArticles.filter(a => a.category === 'people'), people, 'peopleFilter');
            tracer.markMany([...relevant, ...transactions, ...availabilities, ...people], 'selected', 'add');
        }
        // -- replay tracer: section-lifecycle checkpoints. stageMark(label) records which
        // articles were ADDED (backfill/routing/reserve) or DROPPED (dedup/scrub/gate)
        // since the previous checkpoint. relevant/transactions/etc. are `let`-bound, so the
        // closure always reads their current value. No-op in production. --
        const _skey = (a: any) => String(a?.id || a?.link || a?.url || a?.title || '');
        let _prevSectionKeys = new Set<string>([...relevant, ...transactions, ...availabilities, ...people].map(_skey));
        const stageMark = (label: string) => {
            if (!tracer) return;
            const cur = [...relevant, ...transactions, ...availabilities, ...people];
            const curKeys = new Set(cur.map(_skey));
            for (const a of cur) if (!_prevSectionKeys.has(_skey(a))) tracer.mark(a, label, 'add');
            for (const k of _prevSectionKeys) if (!curKeys.has(k)) tracer.mark({ id: k }, label, 'drop');
            _prevSectionKeys = curKeys;
        };
        // Capture sectionPass counts after the section filter
        diag.recordStage('relevant', 'sectionPass', relevant.length);
        diag.recordStage('transactions', 'sectionPass', transactions.length);
        diag.recordStage('availabilities', 'sectionPass', availabilities.length);
        diag.recordStage('people', 'sectionPass', people.length);

        // Tier 1: 24h or 48-72h initial picks count as tier1/tier2
        // FRESHNESS BY STORY AGE (2026-11-25): previously every initial pick was labelled
        // tier2 whenever the window widened to 48/72h, so the 11/25 report showed zero
        // 24h stories although the CoStar Lakeland item was ~17h old. Count each pick by
        // its own timestamp; the selection window (timeRange) is unchanged.
        const ageTier = (a: NormalizedItem): 'tier1_24h' | 'tier2_48h_72h' => {
            const d = getValidDate(a);
            return d && Date.now() - d.getTime() <= 24 * 3600 * 1000 ? 'tier1_24h' : 'tier2_48h_72h';
        };
        // Stories added after the initial picks (deal routing, deep backfill) are counted by
        // their own age too: a 2-day-old deal routed into Relevant is fresh, not 30-day deep
        // (12/4 replay: deals 45h and 47h old were graded as deep backfill).
        const backfillTier = (a: NormalizedItem): 'tier1_24h' | 'tier2_48h_72h' | 'tier3_30d_deep' => {
            const t = getValidDate(a)?.getTime();
            if (t === undefined) return 'tier3_30d_deep';
            const age = Date.now() - t;
            return age <= 24 * 3600 * 1000 ? 'tier1_24h' : age <= 72 * 3600 * 1000 ? 'tier2_48h_72h' : 'tier3_30d_deep';
        };
        // How each story entered the edition. The freshness grade is recounted from the stories
        // that actually render, so a pick later removed as a duplicate no longer counts
        // (12/4 fresh-build replay: 9 graded stories for a 7-story email).
        type FillTier = 'tier1_24h' | 'tier2_48h_72h' | 'tier3_30d_deep' | 'tier4_reserve' | 'tier5_manual_include';
        const fillTier = new Map<NormalizedItem, FillTier>();
        const tierItem = (section: Section, tier: FillTier, a: NormalizedItem) => {
            diag.recordTier(section, tier, 1);
            fillTier.set(a, tier);
        };
        for (const [section, items] of [['relevant', relevant], ['transactions', transactions],
            ['availabilities', availabilities], ['people', people]] as Array<[Section, NormalizedItem[]]>) {
            for (const a of items) tierItem(section, ageTier(a), a);
        }

        // Re-categorize: move people articles out of "relevant"/"transactions" into "people"
        const reCat = reCategorizeRelevantAsPeople(relevant, people, transactions);
        relevant = reCat.relevant;
        transactions = reCat.transactions;
        people = reCat.people;

        // SAME-SEND NEAR-TITLE DEDUP (2026-07-28): collapse a syndicated story that entered a
        // section twice with near-identical titles that exact-string dedupeByTitle missed (the
        // "healthy"/"health" typo pair). Reuses the scorer's titlesSimilar; requires no conflicting
        // location/metric. Runs BEFORE backfill so the freed slot is refilled with a DISTINCT item,
        // and the dropped loser is recorded in nearTitleSuppressed so no backfill tier re-adds it.
        // Score isn't computed this early, so the survivor resolves on source-priority → cleaner/
        // longer title → order (a near-title duplicate is the same story, so article score — the
        // 3rd tiebreaker — is immaterial here). Same-send only; does not touch cross-day dedup.
        const nearTitleSuppressed = new Set<string>();
        const noScore = (_a: NormalizedItem) => 0;
        relevant = dedupeByNearTitle(relevant, noScore, 'relevant', nearTitleSuppressed);
        transactions = dedupeByNearTitle(transactions, noScore, 'transactions', nearTitleSuppressed);
        availabilities = dedupeByNearTitle(availabilities, noScore, 'availabilities', nearTitleSuppressed);
        people = dedupeByNearTitle(people, noScore, 'people', nearTitleSuppressed);

        // Drop picks the final gate would remove BEFORE the minimums are checked, so the
        // backfill tiers below see the real shortfall and fill it with stories that ship.
        {
            const keep = (items: NormalizedItem[], label: string) => items.filter(a => {
                if (shipsIn(a, SECTION_GATE[label])) return true;
                countGateSkip(`primary ${label}`);
                return false;
            });
            relevant = keep(relevant, 'relevant');
            transactions = keep(transactions, 'transactions');
            availabilities = keep(availabilities, 'availabilities');
            people = keep(people, 'people');
        }

        // Fill empty sections from ALL regional articles, restricted to the section's own
        // category so a transactions article doesn't get pushed into availabilities (or vice
        // versa) just because it matches the keyword filter.
        const usedIds = new Set([...relevant, ...transactions, ...availabilities, ...people].map(a => a.id || a.link));
        nearTitleSuppressed.forEach(id => usedIds.add(id)); // keep near-title losers out of backfill
        const addFromAllSources = (
            section: NormalizedItem[], min: number,
            filterFn: (items: NormalizedItem[]) => NormalizedItem[], label: string,
            requireCategory: string
        ) => {
            if (section.length >= min) return;
            const candidates = filterFn(regionalArticles.filter(a => !usedIds.has(a.id || a.link) && a.category === requireCategory));
            if (label === 'transactions') candidates.sort(sortByDealThenDate);
            console.log(`⚠️ Only ${section.length} ${label} — found ${candidates.length} from all sources`);
            for (const a of candidates) {
                if (section.length >= min) break;
                if (!shipsIn(a, SECTION_GATE[label])) { countGateSkip(`backfill ${label}`); continue; }
                section.push(a);
                usedIds.add(a.id || a.link);
            }
        };

        // Relevant backfill from recent articles (macro/national OK, but no excluded regions).
        // Must restrict to a.category === 'relevant' so transactions/availabilities articles
        // don't get force-pushed into Relevant just because they match RELEVANT_KEYWORDS.
        if (relevant.length < MIN_RELEVANT) {
            const relevantCandidates = applyStrictFilter(
                recentArticles.filter(a => !usedIds.has(a.id || a.link) && a.category === 'relevant').filter(isNotExcludedRegion),
                RELEVANT_KEYWORDS, 'Relevant (backfill)'
            );
            console.log(`⚠️ Only ${relevant.length} relevant — found ${relevantCandidates.length} from all sources`);
            for (const a of relevantCandidates) {
                if (relevant.length >= MIN_RELEVANT) break;
                if (!shipsIn(a, 'Relevant')) { countGateSkip('backfill relevant'); continue; }
                relevant.push(a);
                usedIds.add(a.id || a.link);
            }
        }
        addFromAllSources(transactions, MIN_TRANSACTIONS, applyTransactionFilter, 'transactions', 'transactions');
        addFromAllSources(availabilities, MIN_AVAILABILITIES, applyAvailabilityFilter, 'availabilities', 'availabilities');
        addFromAllSources(people, MIN_PEOPLE, applyPeopleFilter, 'people', 'people');

        // Deep backfill: if any section is still below minimum, expand to 30-day window
        // A month-old personnel announcement should never displace a regional
        // deal or listing that would otherwise qualify for the thin edition.
        const recentPeopleCount = () => filterArticlesByTimeRange(people, 7 * 24).length;
        const needsDeepBackfill = relevant.length < MIN_RELEVANT || transactions.length < MIN_TRANSACTIONS || availabilities.length < MIN_AVAILABILITIES || people.length < MIN_PEOPLE;
        if (needsDeepBackfill) {
            const deepArticles = filterArticlesByTimeRange(articles, BACKFILL_MAX_AGE_DAYS * 24);
            const deepRegional = deepArticles.filter(isTargetRegion).filter(a => !usedIds.has(a.id || a.link) && a.category !== 'exclude');
            // Broader pool for relevant: not excluded region (national OK, but no Alabama/Texas/etc.)
            const deepNotExcluded = deepArticles.filter(a => !usedIds.has(a.id || a.link) && a.category !== 'exclude').filter(isNotExcludedRegion);
            console.log(`📅 Deep backfill (${BACKFILL_MAX_AGE_DAYS}-day window, People ${PEOPLE_BACKFILL_MAX_AGE_DAYS}): ${deepRegional.length} regional, ${deepNotExcluded.length} not-excluded`);

            const deepFill = (section: NormalizedItem[], min: number,
                filterFn: (items: NormalizedItem[]) => NormalizedItem[], label: string,
                pool: NormalizedItem[]) => {
                if (section.length >= min) return;
                const candidates = filterFn(pool.filter(a => !usedIds.has(a.id || a.link)));
                if (label === 'transactions') candidates.sort(sortByDealThenDate);
                console.log(`🔎 Deep backfill ${label}: ${section.length} < ${min}, found ${candidates.length} in backfill pool`);
                for (const a of candidates) {
                    if (section.length >= min) break;
                    if (!shipsIn(a, SECTION_GATE[label])) { countGateSkip(`deep ${label}`); continue; }
                    section.push(a);
                    usedIds.add(a.id || a.link);
                    tierItem(label as Section, backfillTier(a), a);
                }
            };

            // Each deep backfill must restrict to its own category — otherwise an article
            // tagged as 'transactions' could be pulled into 'relevant' (or vice versa) just
            // because it matches the section's keyword filter.
            deepFill(relevant, MIN_RELEVANT,
                (items) => applyStrictFilter(items.filter(a => a.category === 'relevant'), RELEVANT_KEYWORDS, 'Relevant (deep)'), 'relevant', deepNotExcluded);
            deepFill(transactions, MIN_TRANSACTIONS,
                (items) => applyTransactionFilter(items.filter(a => a.category === 'transactions')), 'transactions', deepRegional);
            deepFill(availabilities, MIN_AVAILABILITIES,
                (items) => applyAvailabilityFilter(items.filter(a => a.category === 'availabilities')), 'availabilities', deepRegional);
            // A thin edition can carry a second independently verified offer from this
            // week. Keep the usual one-item minimum and all normal eligibility checks.
            if (relevant.length + transactions.length + recentPeopleCount() + availabilities.length < minimumEditionWithBacklog) {
                deepFill(availabilities, Math.min(2, MAX_AVAILABILITIES),
                    items => applyAvailabilityFilter(items.filter(a => a.category === 'availabilities' && (a as any)._listingEvidence)),
                    'availabilities', filterArticlesByTimeRange(deepRegional, 7 * 24));
            }
            // People reaches further back than deals (PEOPLE_BACKFILL_MAX_AGE_DAYS).
            const deepPeoplePool = filterArticlesByTimeRange(articles, PEOPLE_BACKFILL_MAX_AGE_DAYS * 24)
                .filter(isTargetRegion).filter(a => !usedIds.has(a.id || a.link) && a.category === 'people')
                .sort((a, b) => getValidDate(b)!.getTime() - getValidDate(a)!.getTime());
            deepFill(people, MIN_PEOPLE,
                (items) => applyPeopleFilter(items.filter(a => a.category === 'people')), 'people', deepPeoplePool);
        }

        stageMark('backfill');   // adds from addFromAllSources + relevant/deep backfill

        // ============================================================================
        // ROUTE SUB-THRESHOLD REGIONAL DEALS → RELEVANT (2026-07-07)
        // ============================================================================
        // Real NJ/PA/FL industrial deals that don't clear the marquee transactions floor
        // (a $10.5M Piscataway sale, a broker-named lease, a "full occupancy" with no
        // stated size) were being DROPPED entirely. Instead, route them into 'relevant'
        // so the newsletter carries genuine local deal-flow — this runs BEFORE the reserve
        // fill so real deals are preferred over macro/data-center filler. Drawn from the
        // 14-day pool (not the fresh window) so it works on thin post-weekend days.
        try {
            const dealPool = filterArticlesByTimeRange(articles, BACKFILL_MAX_AGE_DAYS * 24)
                .filter(a => a.category === 'transactions' && !usedIds.has(a.id || a.link))
                .sort((a, b) => (getValidDate(b)?.getTime() ?? 0) - (getValidDate(a)?.getTime() ?? 0));
            const freshDealCutoff = Date.now() - 72 * 60 * 60 * 1000;
            // Use older local deals to rescue a quiet edition. Fresh local deals can fill
            // the rest of Relevant; older stories stay available for the next quiet day.
            const routedDealEvents: NonNullable<ReturnType<typeof dealEventFromTitleKey>>[] = [];
            let routedCount = 0;
            for (const a of dealPool) {
                if (relevant.length >= MAX_PER_SECTION) break;
                const olderDeal = (getValidDate(a)?.getTime() ?? 0) < freshDealCutoff;
                if (olderDeal && relevant.length + transactions.length + availabilities.length + recentPeopleCount() >= minimumEditionWithBacklog) break;
                if (qualifyingSale(a) || !isRoutableRegionalDeal(a)) continue;
                if (!shipsIn(a, 'Relevant')) { countGateSkip('routed deal'); continue; }
                const event = dealEventFromTitleKey(normalizeTitleKey(a.title || ''));
                if (event && routedDealEvents.some(sent => dealEventsSameDeal(event, sent))) continue;
                if (event) routedDealEvents.push(event);
                (a as any).category = 'relevant';
                (a as any)._routedFromTransactions = true;
                relevant.push(a);
                usedIds.add(a.id || a.link);
                tierItem('relevant', backfillTier(a), a);
                routedCount++;
            }
            if (routedCount > 0) {
                console.log(`↪️  Routed ${routedCount} sub-threshold regional deals → relevant (real local deal-flow over filler)`);
            }
            stageMark('dealRouting');
        } catch (e) {
            console.warn('⚠️ Deal routing failed:', (e as Error).message);
        }

        // ============================================================================
        // TIER 4: RESERVE POOL FALLBACK
        // ============================================================================
        // If a section is STILL below minimum after the 30-day deep backfill, pull from
        // docs/preferences/reserve-pool.json — a nightly-curated stockpile of vetted
        // candidates. Items there are pre-filtered (region/industrial/category/dedup)
        // and pre-scored, so we just push them in as-is. This guarantees no section
        // ships empty even when 30 days of fresh content is exhausted (rare, but happens
        // around holidays / slow news weeks).
        const stillNeedsBackfill =
            relevant.length < MIN_RELEVANT ||
            transactions.length < MIN_TRANSACTIONS ||
            availabilities.length < MIN_AVAILABILITIES ||
            people.length < MIN_PEOPLE;
        if (stillNeedsBackfill) {
            try {
                const reservePath = path.join(docsDir, 'preferences', 'reserve-pool.json');
                if (fs.existsSync(reservePath)) {
                    const reserve = prepareNewsletterReservePool(JSON.parse(fs.readFileSync(reservePath, 'utf-8')));
                    console.log(`🏪 Tier 4 reserve pool fallback (generated ${reserve.generatedAt})`);
                    const reserveFill = (
                        section: NormalizedItem[],
                        min: number,
                        pool: any[],
                        label: string,
                    ) => {
                        if (section.length >= min || !Array.isArray(pool)) return;
                        const before = section.length;
                        const ranked = label === 'transactions'
                            ? pool.map(r => ({ ...r, pubDate: r.date_published || r.pubDate })).sort(sortByDealThenDate)
                            : pool;
                        for (const r of ranked) {
                            if (section.length >= min) break;
                            const key = r.id || r.url;
                            if (usedIds.has(key)) continue;
                            // Reserve items are NormalizedItem-compatible after this mapping.
                            // 2026-06-11: carry description from reserve pool (added in
                            // build-reserve-pool.ts) so FINAL GATE's isStrictlyIndustrial
                            // check has full text, not just title. Empty-fallback retained
                            // for legacy reserve pools written before the field was added.
                            const item: NormalizedItem = {
                                id: r.id,
                                title: r.title,
                                link: r.url,
                                description: r.description || '',
                                category: r.category,
                                source: r.source,
                                pubDate: r.date_published,
                                ...(r as any),
                            } as NormalizedItem;
                            if (!withinBackfillAge(item)) continue;
                            if (isSentRepeat(item, false)) continue;
                            if (label === 'relevant' && !passesRelevantVerdict(item)) continue;
                            // A reserve score is not proof of a regional qualifying deal.
                            // Recheck the same gates used by normal Transaction selection.
                            if (label === 'transactions' && (!isTargetRegion(item)
                                || applyTransactionFilter([item], diag).length === 0)) continue;
                            // Same for People: the reserve held a workplace-ranking item (2026-11-13)
                            if (label === 'people' && applyPeopleFilter([item], diag).length === 0) continue;
                            if (!shipsIn(item, SECTION_GATE[label])) { countGateSkip(`reserve ${label}`); continue; }
                            section.push(item);
                            fillTier.set(item, 'tier4_reserve');
                            usedIds.add(key);
                        }
                        const added = section.length - before;
                        if (added > 0) {
                            console.log(`  🏪 Reserve filled ${label}: +${added} (now ${section.length}/${min})`);
                            diag.recordTier(label as Section, 'tier4_reserve', added);
                        }
                    };
                    reserveFill(relevant, MIN_RELEVANT, reserve.sections?.relevant || [], 'relevant');
                    reserveFill(transactions, MIN_TRANSACTIONS, reserve.sections?.transactions || [], 'transactions');
                    reserveFill(availabilities, MIN_AVAILABILITIES, reserve.sections?.availabilities || [], 'availabilities');
                    reserveFill(people, MIN_PEOPLE, reserve.sections?.people || [], 'people');
                } else {
                    console.log('🏪 Reserve pool not found at', reservePath, '— skipping tier 4');
                }
            } catch (e) {
                console.warn('⚠️ Reserve pool fallback failed:', (e as Error).message);
            }
        }

        // ============================================================================
        // THIN-SEND GUARANTEE (2026-07-06)
        // ============================================================================
        // The Monday after a long weekend is structurally starved: nothing is published
        // over the weekend (tier1_24h = 0), and the recent regional deals were already
        // sent Friday. The per-section reserve fill above only tops each section up to
        // its MINIMUM, and the transactions/availabilities/people reserves are usually
        // empty (those categories are scarce and mostly already-sent) — so a section
        // that already met its min never draws on the DEEP relevant reserve, and the
        // edition ships with ~5 items (2026-07-06 shipped 5). Here, if the WHOLE edition
        // is still thin, top up `relevant` from the reserve pool (macro/industry pieces,
        // already region/industrial/dedup-vetted and always in stock) up to its cap, so
        // readers get a substantive briefing even on a dead news day. Freshness scoring
        // already discounts reserve items, so this pads volume without faking freshness.
        const TARGET_MIN_TOTAL = 10;
        const editionTotal = () => relevant.length + transactions.length + availabilities.length + people.length;
        if (editionTotal() < TARGET_MIN_TOTAL) {
            try {
                const reservePath = path.join(docsDir, 'preferences', 'reserve-pool.json');
                if (fs.existsSync(reservePath)) {
                    const reserve = prepareNewsletterReservePool(JSON.parse(fs.readFileSync(reservePath, 'utf-8')));
                    const pool: any[] = [...(reserve.sections?.relevant || [])].sort((a, b) => Number(isTargetRegion(b)) - Number(isTargetRegion(a)));
                    const before = relevant.length;
                    for (const r of pool) {
                        if (editionTotal() >= TARGET_MIN_TOTAL || relevant.length >= MAX_PER_SECTION) break;
                        const key = r.id || r.url;
                        if (usedIds.has(key)) continue;
                        const item = {
                            id: r.id, title: r.title, link: r.url, description: r.description || '',
                            category: r.category, source: r.source, pubDate: r.date_published, ...(r as any),
                        } as NormalizedItem;
                        if (isSentRepeat(item, false)) continue;
                        if (!withinBackfillAge(item)) continue;
                        if (!shipsIn(item, 'Relevant')) { countGateSkip('thin-send relevant'); continue; }
                        relevant.push(item);
                        fillTier.set(item, 'tier4_reserve');
                        usedIds.add(key);
                    }
                    const added = relevant.length - before;
                    if (added > 0) {
                        console.log(`🏪 Thin-send guarantee: padded relevant +${added} from reserve (edition ${editionTotal() - added}→${editionTotal()})`);
                        diag.recordTier('relevant', 'tier4_reserve', added);
                    } else {
                        console.log('🏪 Thin-send guarantee: edition thin but no unused relevant reserve available');
                    }
                }
            } catch (e) {
                console.warn('⚠️ Thin-send padding failed:', (e as Error).message);
            }
        }
        if (Object.keys(gateSkipped).length) {
            console.log(`🚦 Skipped before counting (final gate would remove): ${Object.entries(gateSkipped).map(([k, n]) => `${k} ${n}`).join(', ')}`);
        }
        stageMark('reserveAndThinPad');   // adds from tier-4 reserve fill + thin-send guarantee

        // Merge manually included articles from raw picks — but validate region/industrial first
        const includedArticles = loadIncludedArticles(docsDir);
        const manualIds = new Set(includedArticles.map(a => a.id || a.link));
        let includedCount = 0;
        for (const article of includedArticles) {
            const articleKey = article.id || article.link;
            if (usedIds.has(articleKey)) continue;
            // Validate: must be target region or not-excluded, and must be industrial
            const articleText = getText(article);
            if (!isTargetRegion(article) && !isNotExcludedRegion(article)) {
                console.log(`🚫 Included article skipped (wrong region): "${article.title?.substring(0, 60)}"`);
                continue;
            }
            if (isPolitical(articleText)) {
                console.log(`🚫 Included article skipped (political): "${article.title?.substring(0, 60)}"`);
                continue;
            }
            if ((article.category || 'relevant') === 'relevant' && !passesRelevantVerdict(article)) continue;
            usedIds.add(articleKey);
            const cat = article.category || 'relevant';
            if (cat === 'transactions') transactions.push(article);
            else if (cat === 'availabilities') availabilities.push(article);
            else if (cat === 'people') people.push(article);
            else relevant.push(article);
            tierItem(cat as Section, 'tier5_manual_include', article);
            includedCount++;
        }
        if (includedArticles.length > 0) {
            console.log(`📌 Merged ${includedCount}/${includedArticles.length} manually included article(s) (${includedArticles.length - includedCount} filtered out)`);
        }

        // Fuzzy dedup: remove articles about the same deal. Uses MULTI-SIGNATURE matching
        // (granular city/county + state-level) so cross-source variants for the same deal
        // collapse — e.g., "Middlesex County" + "Metuchen" + "N.J." all dedup on shared
        // state-nj signature even when their granular codes differ. Without this, the same
        // deal can ship multiple times across days (2026-04-27 and 2026-04-30 incidents).
        // WITHIN-SEND ONLY developer-project dedup: collapse multiple write-ups of the
        // same developer's project in ONE edition (2026-06-29: a Woodmont/Sagard Rahway
        // NJ redevelopment appeared 4 ways — no shared $/SF/title/signature, only the
        // company names). Emits dev_<entity>_<state>; deliberately NOT stored cross-day
        // (a developer has many distinct projects over time — only same-edition stacking
        // is the problem). Keep the list to sponsors that commonly get multi-source pickup.
        const DEV_ENTITIES = ['woodmont', 'sagard', 'prologis', 'bridge industrial', 'link logistics', 'rockefeller group', 'dermody', 'matrix development', 'crow holdings'];
        const devProjectSigs = (title: string, desc: string): string[] => {
            const text = `${title} ${desc}`.toLowerCase();
            // STATELESS on purpose (2026-06-29 v2): within ONE edition, two write-ups
            // naming the same sponsor are the same project. The earlier state-keyed
            // version missed "Woodmont … break ground" (no NJ token in its title), so a
            // 2nd Woodmont item shipped — across the People AND Transactions sections.
            // One sponsor item per edition is the intent. Within-send only (dedupeByDealSignature
            // shares seenSigs across ALL sections), NOT stored cross-day.
            return DEV_ENTITIES.filter(e => text.includes(e)).map(e => `dev_${e.replace(/\s+/g, '-')}`);
        };
        // Within-send-removed duplicates. Their cross-day signatures are persisted at
        // save time too: when two same-day rewrites of one deal collapse, the DROPPED
        // variant often carries the location token the shipped one lacked, so saving it
        // lets a later reworded rewrite be caught cross-day.
        const withinSendRemovedDupes: NormalizedItem[] = [];
        const dedupeByDealSignature = (articles: NormalizedItem[], seenSigs: Set<string>): NormalizedItem[] => {
            return articles.filter(a => {
                // Merge deal signatures with the conservative cross-day news signals
                // (dcpolicy/reit/expansion) + within-send developer-project signals so
                // same-topic-same-state AND same-developer items can't STACK in one edition.
                const sigs = [
                    ...extractDealSignatures(a.title || '', a.description || ''),
                    ...extractCrossDayDedupSignatures(a.title || '', a.description || ''),
                    ...devProjectSigs(a.title || '', a.description || ''),
                ];
                if (sigs.length === 0) return true; // no signature, keep
                const matched = sigs.find(s => seenSigs.has(s));
                if (matched) {
                    console.log(`🔁 Fuzzy dedup removed: "${a.title?.substring(0, 60)}" (same deal: ${matched})`);
                    withinSendRemovedDupes.push(a);
                    return false;
                }
                sigs.forEach(s => seenSigs.add(s));
                return true;
            });
        };
        const dealSigs = new Set<string>();
        // Dedup transactions first (highest priority for deal articles), then others
        transactions = dedupeByDealSignature(transactions, dealSigs);
        availabilities = dedupeByDealSignature(availabilities, dealSigs);
        relevant = dedupeByDealSignature(relevant, dealSigs);
        stageMark('dealSignatureDedup');

        // Title-based dedup: catch same article from different sources (e.g. GlobeSt direct + Google News)
        const dedupeByTitle = (allSections: NormalizedItem[][]): void => {
            const seenTitles: string[] = [];
            const normalize = (t: string) => t.toLowerCase().replace(/\s*[-–—|]\s*(globest|costar|msn|yahoo|bisnow|commercialsearch|rebusinessonline|connect cre|the business journals|commercial observer|ad hoc news|law360|investing\.com|finimize|nareit|loopnet|tapinto|real estate nj|roi[ -]?nj|njbiz|re[ -]?nj|cre daily|cpe|cpexecutive|the real deal|supplychainbrain|supply chain dive|mhl news|area development|tipranks|hoodline|spectrum news|the business times|stourbridge news|business recorder|sun[- ]sentinel|miami herald|tampa bay times|jacksonville\.com|colliers).*$/i, '').replace(/^news\s*\|\s*/i, '').trim();

            for (const section of allSections) {
                for (let i = section.length - 1; i >= 0; i--) {
                    const norm = normalize(section[i].title || '');
                    const isDupe = seenTitles.some(prev => {
                        if (norm === prev) return true;
                        // Check if one title contains the other (catches partial matches)
                        if (norm.length > 20 && prev.length > 20) {
                            const shorter = norm.length < prev.length ? norm : prev;
                            const longer = norm.length < prev.length ? prev : norm;
                            if (longer.includes(shorter)) return true;
                        }
                        return false;
                    });
                    if (isDupe) {
                        console.log(`🔁 Title dedup removed: "${section[i].title?.substring(0, 60)}" (duplicate title)`);
                        section.splice(i, 1);
                    } else {
                        seenTitles.push(norm);
                    }
                }
            }
        };
        dedupeByTitle([transactions, relevant, availabilities, people]);

        // Quality scoring: rank articles so the best survive the cap
        // Weights are loaded from docs/scoring-weights.json (updated by Groq learning loop)
        const weights = loadScoringWeights();

        const scoreArticle = (a: NormalizedItem): number => {
            let score = 0;
            const text = `${a.title || ''} ${a.description || ''}`.toLowerCase();
            const url = (a.link || a.url || '').toLowerCase();

            // Region bonus (dynamic weights from scoring-weights.json)
            const njWeight = weights.regionWeights['NJ'] ?? 30;
            const paWeight = weights.regionWeights['PA'] ?? 25;
            const flWeight = weights.regionWeights['FL'] ?? 20;
            if (/new jersey|nj |newark|edison|rahway|carlstadt|piscataway|meadowlands|exit \d/i.test(text)) score += njWeight;
            if (/pennsylvania|philadelphia|philly|allentown|lehigh/i.test(text)) score += paWeight;
            if (/florida|miami|orlando|doral|jacksonville|tampa|broward/i.test(text)) score += flWeight;

            // Deal size bonus (dynamic thresholds)
            const highSF = weights.dealSizeThresholds?.highValue_SF ?? 100000;
            const highDollars = weights.dealSizeThresholds?.highValue_dollars ?? 50000000;
            const sfMatch = text.match(/([\d,.]+)\s*(?:million\s*)?(?:sf|sq\.?\s*f|square\s*f)/i);
            if (sfMatch) {
                const sf = parseFloat(sfMatch[1].replace(/,/g, ''));
                if (sf >= highSF * 5) score += 25;
                else if (sf >= highSF) score += 15;
                else if (sf >= highSF * 0.5) score += 5;
            }
            const dollarMatch = text.match(/\$([\d,.]+)\s*(?:million|m(?:il|ln)?|billion|b(?:il|ln)?)\b/i);
            if (dollarMatch) {
                const amt = parseFloat(dollarMatch[1].replace(/,/g, ''));
                const mult = /billion|b(?:il|ln)?\b/i.test(dollarMatch[2]) ? 1000 : 1;
                const millions = amt * mult;
                const highM = highDollars / 1000000;
                if (millions >= highM * 2) score += 25;
                else if (millions >= highM * 0.5) score += 15;
                else if (millions >= highM * 0.2) score += 5;
            }

            // Key company bonus (dynamic from weights)
            const companies = weights.companyBonus ?? {};
            for (const [company, bonus] of Object.entries(companies)) {
                if (text.includes(company.toLowerCase())) {
                    score += bonus;
                    break; // Only count best company match
                }
            }

            // Source bonus (dynamic from weights)
            const sourceWeights = weights.sourceWeights ?? {};
            let sourceMatched = false;
            for (const [domain, bonus] of Object.entries(sourceWeights)) {
                if (url.includes(domain)) {
                    score += bonus;
                    sourceMatched = true;
                    break;
                }
            }
            // Default: non-Google-News sources get a bonus
            if (!sourceMatched && !url.includes('news.google.com')) score += 10;

            // Has description bonus (richer content)
            if ((a.description || '').length > 50) score += 5;

            // Recency bonus (newer articles score slightly higher)
            const pub = a.pubDate || a.date_published || '';
            if (pub) {
                const hoursAgo = (Date.now() - new Date(pub).getTime()) / (1000 * 60 * 60);
                if (hoursAgo < 12) score += 10;
                else if (hoursAgo < 24) score += 5;
            }

            // Learned exclusions penalty
            const exclusions = weights.learnedExclusions ?? [];
            for (const exclusion of exclusions) {
                if (text.includes(exclusion.toLowerCase())) {
                    score -= 20;
                    break;
                }
            }

            return score;
        };

        // Sort each section by quality score (highest first)
        let dcPolicyRecord: DcPolicyRecord | undefined;
        const sortByScore = (articles: NormalizedItem[]) => {
            return articles.sort((a, b) => scoreArticle(b) - scoreArticle(a));
        };
        relevant = sortByScore(relevant).sort((a, b) => Number(isTargetRegion(b)) - Number(isTargetRegion(a)));
        transactions = sortByScore(transactions).sort(sortByDealThenDate);
        availabilities = sortByScore(availabilities);
        people = sortByScore(people);

        // DATA-CENTER POLICY (2026-07-27): drop out-of-region DC projects (reject-oor), keep
        // national-scale/unknown-location DC exceptions in Relevant only (max 1, placed last so
        // the cap below prefers confirmed-regional/normal items). Runs PRE-cap. No scoring change.
        {
            const r = applyDataCenterPolicy(relevant, transactions, availabilities, people, scoreArticle);
            relevant = r.relevant; transactions = r.transactions; availabilities = r.availabilities; people = r.people;
            dcPolicyRecord = r.dc;
            if (r.dc.rejectedOutOfRegion.length) console.log(`🛰️  DC-policy dropped ${r.dc.rejectedOutOfRegion.length} out-of-region project(s): ${r.dc.rejectedOutOfRegion.map(x => x.title.slice(0, 45)).join(' | ')}`);
            if (r.dc.nationalScaleAllowed.length) console.log(`🛰️  DC-policy national-scale kept: ${r.dc.nationalScaleAllowed.map(x => `${x.title.slice(0, 40)} ($${x.dollarsB}B/${x.mw}MW)`).join(' | ')}`);
            if (r.dc.unknownLocationAllowed.length) console.log(`🛰️  DC-policy unknown-location kept: ${r.dc.unknownLocationAllowed.map(x => x.title.slice(0, 45)).join(' | ')}`);
        }

        // Log top scores for debugging
        if (relevant.length > 0) console.log(`🏆 Top relevant: "${relevant[0].title?.substring(0, 50)}" (score: ${scoreArticle(relevant[0])})`);
        if (transactions.length > 0) console.log(`🏆 Top transaction: "${transactions[0].title?.substring(0, 50)}" (score: ${scoreArticle(transactions[0])})`);

        // Cap each section (best articles survive)
        relevant = relevant.slice(0, MAX_PER_SECTION);
        transactions = transactions.slice(0, MAX_PER_SECTION);
        availabilities = availabilities.slice(0, MAX_AVAILABILITIES);
        people = people.slice(0, MAX_PER_SECTION);

        // === FINAL GATE: ALLOWLIST approach — articles must PROVE they belong ===
        // Instead of trying to block every bad region (whack-a-mole), we require articles to match
        // at least one of: target region, trusted source, or national macro topic.
        // A function declaration (hoisted to the top of this try block) so the fill steps
        // earlier in the send can apply the same allowlist before this point is reached.
        function trustedDirectSources(): Set<string> { return new Set([
            're-nj.com', 'roi-nj.com', 'bisnow.com', 'globest.com', 'commercialsearch.com',
            'commercialobserver.com', 'connectcre.com', 'credaily.com', 'supplychaindive.com',
            'freightwaves.com', 'blog.naiop.org', 'commercialcafe.com',
            'areadevelopment.com', 'rejournals.com', 'ir.prologis.com', 'lvb.com', 'njbiz.com',
            'dcvelocity.com', 'logisticsmgmt.com', 'cpexecutive.com',
        ]); }
        const TRUSTED_DIRECT_SOURCES = trustedDirectSources();

        // 2026-06-11: expanded after Capital Partners "Ft. Myers" got false-positive blocked
        // (Ft. Myers wasn't in the list, news.google.com isn't a trusted source). Added the
        // top FL/NJ/PA cities + counties + 'northeast' regional descriptor (catches GC people
        // moves like PREMIER's Trautmann named superintendent for Northeast industrial market).

        // NATIONAL_MACRO_PATTERN and the allowlist checks now live in newsletter-filters.ts
        // (finalGateBlockReason) so the fill steps share them.
        const finalGate = (articles: NormalizedItem[], sectionName: string): NormalizedItem[] => {
            return articles.filter(a => {
                if (sectionName === 'Relevant' && !passesRelevantVerdict(a)) return false;
                const block = finalGateBlockReason(a, sectionName as FinalGateSection, TRUSTED_DIRECT_SOURCES);
                if (block) {
                    if (block !== 'non-story') console.log(`🚫 FINAL GATE blocked (${block}): "${(a.title || '').substring(0, 60)}" [${sectionName}]`);
                    return false;
                }
                const url = (a.link || a.url || '').toLowerCase();

                // Fix Google News articles with no real description (title repeated as desc)
                // Instead of blocking, clean up the description so the article can still be sent
                if (url.includes('news.google.com')) {
                    const title = (a.title || '').trim();
                    const desc = (a.description || (a as any).content_text || '').trim();
                    const titleNorm = title.toLowerCase().replace(/[^\w\s]/g, '').trim();
                    const descNorm = desc.toLowerCase().replace(/[^\w\s]/g, '').trim();
                    if (descNorm.startsWith(titleNorm.substring(0, 30)) && descNorm.length < titleNorm.length + 40) {
                        // Clean up: strip source suffix from title to make a passable description
                        const cleaned = title.replace(/\s*[-–—|]\s*(CoStar|GlobeSt|MSN|Yahoo|Bisnow|CommercialSearch|REBusinessOnline|Connect CRE|The Business Journals|Commercial Observer|Supply Chain Dive|FreightWaves|Real Estate NJ|WSJ|Law360|LoopNet|AD HOC NEWS).*$/i, '').trim();
                        a.description = cleaned;
                        (a as any).content_text = cleaned;
                        console.log(`📝 FINAL GATE cleaned description: "${title.substring(0, 60)}" [${sectionName}]`);
                    }
                }

                return true;
            });
        };

        relevant = finalGate(relevant, 'Relevant');
        transactions = finalGate(transactions, 'Transactions');
        availabilities = finalGate(availabilities, 'Availabilities');
        people = finalGate(people, 'People');
        stageMark('finalGate');

        console.log(`📋 Work newsletter (${timeRange}h range, max ${MAX_PER_SECTION}/section):`);
        console.log(`  - Relevant News: ${relevant.length} (min ${MIN_RELEVANT})`);
        console.log(`  - Transactions: ${transactions.length} (min ${MIN_TRANSACTIONS})`);
        console.log(`  - Availabilities: ${availabilities.length} (min ${MIN_AVAILABILITIES})`);
        console.log(`  - People: ${people.length} (min ${MIN_PEOPLE})`);

        const totalArticles = relevant.length + transactions.length + availabilities.length + people.length;
        if (totalArticles === 0) {
            console.log('⚠️ No articles to send - skipping Work newsletter');
            return true;
        }

        // Friday Week-in-Review: TOP articles from each day this week (Mon-Fri)
        // Reads from docs/weekly-top-articles.json which stores each day's sent articles
        let weekInReview: NormalizedItem[] | undefined;
        const WEEK_IN_REVIEW_MAX_AGE_MS = 7 * 24 * 3600 * 1000;
        if (recapDay) {
            console.log('📅 Last scheduled weekday — building Week-in-Review from daily top articles');
            // Load excluded-articles.json so leaks that shipped earlier in the week (and
            // were retroactively cleaned up) don't resurface in the Week-in-Review pick.
            // Without this filter, an article we removed from feed.json + feed UI but
            // already recorded in weekly-top-articles.json would still be a candidate.
            const excludedIds = new Set<string>();
            try {
                const excludedPath = path.join(docsDir, 'excluded-articles.json');   // docsDir honors WOODMONT_DOCS_DIR (same path in prod; lets the replay harness freeze it)
                const excluded = JSON.parse(fs.readFileSync(excludedPath, 'utf-8'));
                (excluded.excludedIds || []).forEach((id: string) => excludedIds.add(id));
            } catch { /* file optional */ }
            try {
                const weeklyPath = path.join(docsDir, 'weekly-top-articles.json');   // docsDir honors WOODMONT_DOCS_DIR (same path in prod; lets the replay harness freeze the WiR source)
                let weeklyData: any = { week: {} };
                try { weeklyData = JSON.parse(fs.readFileSync(weeklyPath, 'utf-8')); } catch { /* archive below */ }
                for (const day of calendar.prior) {
                    const file = path.join(docsDir, 'newsletter-archive', day + '.json');
                    if (!fs.existsSync(file)) continue; // legacy weekly file
                    const record = JSON.parse(fs.readFileSync(file, 'utf8'));
                    weeklyData.week[day] = recapRows(weeklyData.week[day] || [], record);
                }
                const allWeekArticles: NormalizedItem[] = [];

                // Collect articles from each day this week
                const days = calendar.prior.filter(day => Array.isArray(weeklyData.week?.[day]));
                for (const day of days) {
                    const dayArticles = (weeklyData.week[day] || [])
                        .filter((a: any) => !excludedIds.has(a.id));
                    console.log(`📊 ${day}: ${dayArticles.length} articles${excludedIds.size > 0 ? ` (after excluded-IDs filter)` : ''}`);
                    for (const a of dayArticles) {
                        if (isNonStoryArtifact(a.title || '')) continue;
                        const item = {
                            id: a.id,
                            title: a.title,
                            link: a.link || a.url,
                            url: a.link || a.url,
                            category: a.category,
                            description: a.description || '',
                            source: a.source,
                            tags: a.region ? [a.region] : [],
                            date_published: a.date_published || day,
                            pubDate: a.date_published || day,
                            ...editorialVerdictFields(a),
                        } as NormalizedItem;
                        if ((item.category || 'relevant') === 'relevant' && !passesRelevantVerdict(item)) continue;
                        // The recap covers this week's news. A daily send that carried an older
                        // backfill story (12/3: a manufacturing story published 11/2) must not lift it into the
                        // Friday recap again; stories without a usable date fall back to their send day.
                        const published = Date.parse(String(item.date_published || ''));
                        if (Number.isFinite(published) && Date.now() - published > WEEK_IN_REVIEW_MAX_AGE_MS) continue;
                        allWeekArticles.push(item);
                    }
                }

                // Score all week's articles (highest first)
                allWeekArticles.sort((a, b) => scoreArticle(b) - scoreArticle(a));

                // 2026-06-26: DEDUP the Week-in-Review (it previously had none — the two
                // "Nokia $30M PA" headlines scored 55 & 45 and BOTH shipped). (a) Collapse
                // same-deal/same-story variants within the week, and (b) drop anything
                // already in today's main sections so nothing appears twice in one email.
                // Uses the same signatures as the daily dedup; sorted desc so the
                // highest-scored variant of each story is the one kept.
                const wirSigs = new Set<string>();
                const wirIds = new Set<string>();
                const sigsFor = (a: NormalizedItem) => [
                    ...extractDealSignatures(a.title || '', a.description || ''),
                    ...extractCrossDayDedupSignatures(a.title || '', a.description || ''),
                ];
                // Entity-key dedup runs HERE (before the top-5 slice) so a metric-less same-deal
                // variant is collapsed against its twin and the slice still yields 5 UNIQUE items
                // (the Sagard/Monmouth Junction PR rerun no longer eats a Week-in-Review slot).
                // Seeded from today's sections so a weekly pick already shown in a section drops.
                const wirEntityKeys: Array<{ key: string; sqft: number | null; dollars: number | null }> = [];
                const wirPairs: CounterpartyDealKey[] = [];
                for (const a of [...relevant, ...transactions, ...availabilities, ...people]) {
                    wirIds.add(a.id || a.link || '');
                    sigsFor(a).forEach(s => wirSigs.add(s));
                    const ek = extractEntityDealKey(a.title || '', a.description || '');
                    if (ek) wirEntityKeys.push(ek);
                    const pk = extractCounterpartyDealKey(a.title || '', a.description || '');
                    if (pk) wirPairs.push(pk);
                }
                const dedupedWeek = allWeekArticles.filter(a => {
                    if (wirIds.has(a.id || a.link || '')) {
                        console.log(`🔁 Week-in-Review: dropped "${(a.title || '').substring(0, 55)}" (already in today's sections)`);
                        return false;
                    }
                    const sigs = sigsFor(a);
                    if (sigs.some(s => wirSigs.has(s))) {
                        console.log(`🔁 Week-in-Review dedup removed: "${(a.title || '').substring(0, 55)}"`);
                        return false;
                    }
                    const ek = extractEntityDealKey(a.title || '', a.description || '');
                    if (ek && wirEntityKeys.some(s => entityKeysSameDeal(s, ek))) {
                        console.log(`🔁 Week-in-Review entity-key dedup removed: "${(a.title || '').substring(0, 55)}" (${ek.key})`);
                        return false;
                    }
                    const pk = extractCounterpartyDealKey(a.title || '', a.description || '');
                    if (pk && wirPairs.some(p => counterpartyKeysSameDeal(p, pk))) {
                        console.log(`🔁 Week-in-Review seller/buyer dedup removed: "${(a.title || '').substring(0, 55)}" (${pk.key})`);
                        return false;
                    }
                    sigs.forEach(s => wirSigs.add(s));
                    if (ek) wirEntityKeys.push(ek);
                    if (pk) wirPairs.push(pk);
                    return true;
                });
                weekInReview = dedupedWeek.slice(0, 5);

                weekInReview.forEach((a, i) => {
                    console.log(`📊 Week #${i + 1}: score=${scoreArticle(a)} | "${(a.title || '').substring(0, 55)}"`);
                });
                console.log(`📊 Week-in-Review: ${weekInReview.length} top from ${allWeekArticles.length} total across ${days.length} days`);
            } catch (e) {
                console.warn('Weekly archive unavailable. Skipping unverified recap candidates.');
                weekInReview = [];
            }
        }

        const dateRange = formatDate(today);

        // Clean URLs + generate AI descriptions
        const allNewsletterArticles = [...relevant, ...transactions, ...availabilities, ...people];
        allNewsletterArticles.forEach(cleanArticleUrl);
        // One summary time limit for the whole send (selected stories first, then refills).
        const summaryBudget = createDescriptionBudget();
        await generateDescriptions(allNewsletterArticles, summaryBudget);

        // Post-description regional re-check
        relevant = relevant.filter(postDescriptionRegionCheck);
        transactions = transactions.filter(postDescriptionRegionCheck);
        availabilities = availabilities.filter(postDescriptionRegionCheck);
        people = people.filter(postDescriptionRegionCheck);

        // Second backfill: post-desc filtering can drop sections below minimum,
        // so refill from unused articles that also pass post-desc check
        const usedIdsPostDesc = new Set([...relevant, ...transactions, ...availabilities, ...people].map(a => a.id || a.link));
        nearTitleSuppressed.forEach(id => usedIdsPostDesc.add(id)); // near-title losers stay out of post-desc refill too
        const regionalPostDescPool = regionalArticles
            .filter(a => !usedIdsPostDesc.has(a.id || a.link) && a.category !== 'exclude')
            .filter(postDescriptionRegionCheck);
        // Broader pool for relevant (macro/national OK, but no excluded regions)
        const allPostDescPool = recentArticles
            .filter(a => !usedIdsPostDesc.has(a.id || a.link) && a.category !== 'exclude')
            .filter(isNotExcludedRegion)
            .filter(postDescriptionRegionCheck);

        const refillSection = (
            section: NormalizedItem[], min: number,
            filterFn: (items: NormalizedItem[]) => NormalizedItem[], label: string,
            pool: NormalizedItem[]
        ) => {
            if (section.length >= min) return;
            const candidates = filterFn(pool.filter(a => !usedIdsPostDesc.has(a.id || a.link)));
            if (label === 'transactions') candidates.sort(sortByDealThenDate);
            if (candidates.length > 0) {
                console.log(`🔄 Post-desc refill ${label}: ${section.length} < ${min}, found ${candidates.length} candidates`);
            }
            for (const a of candidates) {
                if (section.length >= min) break;
                // Don't refill a slot with a same-send near-title duplicate of an already-selected
                // item (the freed slot must go to a genuinely different article) — 2026-07-28.
                if (section.some(s => isNearTitleDuplicate(s, a))) { usedIdsPostDesc.add(a.id || a.link); continue; }
                section.push(a);
                usedIdsPostDesc.add(a.id || a.link);
            }
        };

        // Each post-desc refill must restrict to its own category. Without this gate,
        // a transactions-tagged article (e.g., CenterPoint 4.3-acre sale below threshold)
        // could be pulled into the relevant array because it matches RELEVANT_KEYWORDS.
        // This was the bug that put 3 transactions articles into relevant on 2026-05-12.
        //
        // Each refill ALSO runs through finalGate. finalGate executes once at line 874
        // before descriptions are generated, but post-desc refills add NEW articles that
        // never see it. On 2026-05-13 this bypassed the LISTING_AGGREGATOR allowlist and
        // shipped 3 CommercialSearch garbage titles to subscribers.
        refillSection(relevant, MIN_RELEVANT,
            (items) => finalGate(applyStrictFilter(items.filter(a => a.category === 'relevant'), RELEVANT_KEYWORDS, 'Relevant (refill)'), 'Relevant'),
            'relevant', allPostDescPool);
        refillSection(transactions, MIN_TRANSACTIONS,
            (items) => finalGate(applyTransactionFilter(items.filter(a => a.category === 'transactions')), 'Transactions'),
            'transactions', regionalPostDescPool);
        refillSection(availabilities, MIN_AVAILABILITIES,
            (items) => finalGate(applyAvailabilityFilter(items.filter(a => a.category === 'availabilities')), 'Availabilities'),
            'availabilities', regionalPostDescPool);
        refillSection(people, MIN_PEOPLE,
            (items) => finalGate(applyPeopleFilter(items.filter(a => a.category === 'people')), 'People'),
            'people', regionalPostDescPool);

        // Deep post-desc refill: if sections still below minimum, try 30-day pool with descriptions
        const stillNeedsDeep = relevant.length < MIN_RELEVANT || transactions.length < MIN_TRANSACTIONS || availabilities.length < MIN_AVAILABILITIES || people.length < MIN_PEOPLE;
        if (stillNeedsDeep) {
            const deepArticles7d = filterArticlesByTimeRange(articles, BACKFILL_MAX_AGE_DAYS * 24);
            const deepUnused = deepArticles7d.filter(a => !usedIdsPostDesc.has(a.id || a.link) && a.category !== 'exclude');
            const deepRegional7d = deepUnused.filter(isTargetRegion);
            if (deepUnused.length > 0) {
                console.log(`📅 Deep post-desc refill: ${deepRegional7d.length} regional, ${deepUnused.length} total from ${BACKFILL_MAX_AGE_DAYS}-day pool`);
                // Generate descriptions for deep candidates before post-desc check
                const deepCandidates = [
                    ...applyStrictFilter(deepUnused.filter(isNotExcludedRegion), RELEVANT_KEYWORDS, 'Relevant (deep-pd)'),
                    ...applyTransactionFilter(deepRegional7d),
                    ...applyAvailabilityFilter(deepRegional7d),
                    ...applyPeopleFilter(deepRegional7d),
                ].filter(a => !usedIdsPostDesc.has(a.id || a.link));
                if (deepCandidates.length > 0) {
                    deepCandidates.forEach(cleanArticleUrl);
                    // Same category restriction + finalGate as the shallow post-desc
                    // refill above. Deep refill is the most leak-prone path because the
                    // 30-day pool includes all categories of stale content; finalGate
                    // here blocks listing aggregators and out-of-region items.
                    const deepSections = [
                        { section: relevant, min: MIN_RELEVANT, label: 'relevant', regional: false,
                            filterFn: (items: NormalizedItem[]) => finalGate(applyStrictFilter(items.filter(a => a.category === 'relevant'), RELEVANT_KEYWORDS, 'Relevant (deep-pd)'), 'Relevant') },
                        { section: transactions, min: MIN_TRANSACTIONS, label: 'transactions', regional: true,
                            filterFn: (items: NormalizedItem[]) => finalGate(applyTransactionFilter(items.filter(a => a.category === 'transactions')), 'Transactions').sort(sortByDealThenDate) },
                        { section: availabilities, min: MIN_AVAILABILITIES, label: 'availabilities', regional: true,
                            filterFn: (items: NormalizedItem[]) => finalGate(applyAvailabilityFilter(items.filter(a => a.category === 'availabilities')), 'Availabilities') },
                        { section: people, min: MIN_PEOPLE, label: 'people', regional: true,
                            filterFn: (items: NormalizedItem[]) => finalGate(applyPeopleFilter(items.filter(a => a.category === 'people')), 'People') },
                    ];
                    // Summarize only stories that can fill an open slot: the first few that pass
                    // their section's gates, two per open slot. 2026-11-18 summarized all 81 deep
                    // candidates (8:06 delivery) to fill two slots.
                    const renderable = new Set<NormalizedItem>();
                    for (const s of deepSections) {
                        const open = s.min - s.section.length;
                        if (open <= 0) continue;
                        const pool = (s.regional ? deepCandidates.filter(isTargetRegion) : deepCandidates)
                            .filter(a => !usedIdsPostDesc.has(a.id || a.link));
                        s.filterFn(pool).slice(0, open * 2).forEach(a => renderable.add(a));
                    }
                    await generateDescriptions([...renderable], summaryBudget);
                    const deepPostDescPool = deepCandidates.filter(postDescriptionRegionCheck);
                    const deepPostDescRegional = deepPostDescPool.filter(isTargetRegion);
                    for (const s of deepSections) {
                        refillSection(s.section, s.min, s.filterFn, s.label, s.regional ? deepPostDescRegional : deepPostDescPool);
                    }
                }
            }
        }

        // Re-run dedup after post-desc refill. The shallow + deep post-desc refills
        // can pull new articles into sections AFTER the initial dedup pass. Without
        // this second dedup, a same-deal pair refilled into the same section ships
        // twice (the CenterPoint Avenel 2026-05-12 incident).
        const postDescDealSigs = new Set<string>();
        relevant = dedupeByDealSignature(relevant, postDescDealSigs);
        transactions = dedupeByDealSignature(transactions, postDescDealSigs);
        availabilities = dedupeByDealSignature(availabilities, postDescDealSigs);
        // Re-run title dedup too — catches CenterPoint A vs CenterPoint A " - Real Estate NJ" suffix
        dedupeByTitle([transactions, relevant, availabilities, people]);

        // ENTITY-KEY cross-source dedup (2026-07-14). The signature dedup above is metric-
        // anchored: a same-deal variant with no $/SF/acre in its text emits no signature and
        // survives (that is how the Sagard/Monmouth Junction PR rerun shipped in one Week-in-
        // Review). This pass matches the metric-less twin via a distinctive ENTITY + granular
        // TOWN + EVENT class, with a metric-conflict guard (two same-entity/same-town/same-event
        // deals with DIFFERENT stated sizes are kept apart). Runs cross-section AND folds the
        // Week-in-Review block against the same seen-set so nothing duplicates across them.
        // The FIRST occurrence survives; sections are pre-sorted by deal score and the WiR by
        // score, so the stronger (metric-bearing / preferred-source) variant is the one kept.
        const entitySeen: Array<{ key: string; sqft: number | null; dollars: number | null }> = [];
        const subjectSeen: Array<NonNullable<ReturnType<typeof extractSubjectFacilityKey>>> = [];
        const dedupeByEntityKey = (articles: NormalizedItem[], label: string): NormalizedItem[] =>
            articles.filter(a => {
                const sk = extractSubjectFacilityKey(a.title || '', a.description || '');
                if (sk) {
                    if (subjectSeen.some(s => subjectFacilityKeysSameStory(s, sk))) {
                        console.log(`🔁 Subject-facility dedup removed from ${label}: "${(a.title || '').slice(0, 60)}" (${sk.key})`);
                        withinSendRemovedDupes.push(a);
                        return false;
                    }
                    subjectSeen.push(sk);
                }
                const ek = extractEntityDealKey(a.title || '', a.description || '');
                if (!ek) return true;
                if (entitySeen.some(s => entityKeysSameDeal(s, ek))) {
                    console.log(`🔁 Entity-key dedup removed from ${label}: "${(a.title || '').slice(0, 60)}" (${ek.key})`);
                    withinSendRemovedDupes.push(a);
                    return false;
                }
                entitySeen.push(ek);
                return true;
            });
        transactions = dedupeByEntityKey(transactions, 'transactions');
        availabilities = dedupeByEntityKey(availabilities, 'availabilities');
        relevant = dedupeByEntityKey(relevant, 'relevant');
        people = dedupeByEntityKey(people, 'people');
        // Week-in-Review is deduped inside its own block (before the top-5 slice) so it
        // backfills to 5 unique — not here, which would drop it back below 5 post-slice.

        // PROBABLE cross-source duplicate FLAG — diagnostic only, NEVER removes. Surfaces
        // same-deal pairs that share a town + a distinctive asset descriptor + event class but
        // have NO shared entity (e.g. the Rockaway shallow-bay sale: buyer NorthBridge vs broker
        // JLL). Auto-collapse is intentionally NOT applied to this class (too close to "city +
        // asset type"), so both articles ship and a human decides. Log-only: no scoring impact.
        const FLAG_DESCRIPTORS = ['shallow bay', 'cold storage', 'outdoor storage', 'data center', 'truck terminal', 'last mile'];
        const flagTown = (t: string): string | null => {
            // Drop the " - Publisher" suffix, collapse hyphens to spaces (so "ROI-NJ" -> the
            // multi-space boundary below terminates the town), then read the "in <town>" object.
            const m = t.toLowerCase().replace(/\s+[-–—|]\s+.*$/, '').replace(/-/g, ' ').match(/\bin ([a-z][a-z .']*?)(?:\s{2,}|,| for | to |$)/);
            return m ? m[1].trim() : null;
        };
        const flagDesc = (t: string): string | null => { const low = t.toLowerCase().replace(/-/g, ' '); return FLAG_DESCRIPTORS.find(d => low.includes(d)) || null; };
        const flagPool = [...transactions, ...relevant, ...availabilities, ...people, ...(weekInReview || [])];
        for (let i = 0; i < flagPool.length; i++) {
            for (let j = i + 1; j < flagPool.length; j++) {
                const tw = flagTown(flagPool[i].title || ''), d = flagDesc(flagPool[i].title || ''), e = dealEventClass(flagPool[i].title || '');
                if (tw && d && e && tw === flagTown(flagPool[j].title || '') && d === flagDesc(flagPool[j].title || '') && e === dealEventClass(flagPool[j].title || '')) {
                    console.log(`⚠️ Probable cross-source duplicate (FLAG ONLY — both kept for review) [town=${tw} | ${d} | ${e}]\n     • ${(flagPool[i].title || '').slice(0, 66)}\n     • ${(flagPool[j].title || '').slice(0, 66)}`);
                }
            }
        }

        const postFilterTotal = relevant.length + transactions.length + availabilities.length + people.length;
        if (postFilterTotal === 0) {
            console.log('⚠️ All articles removed by post-description region check — skipping Work newsletter');
            return true;
        }

        // Sort by deal size then date
        relevant.sort((a, b) => Number(isTargetRegion(b)) - Number(isTargetRegion(a)) || sortByDealThenDate(a, b));
        transactions.sort(sortByDealThenDate);
        availabilities.sort(sortByDealThenDate);

        // FINAL PRE-SEND SCRUB: last line of defense before delivery. Encodes EVERY leak
        // class flagged to date so they're enforced by the pipeline, not by manual review.
        // Drops a selected item for: broken/pagination titles, garbage AI meta-descriptions,
        // animal-welfare/non-RE leaks, vendor Watch:/Video: clips, student/competition fluff,
        // non-industrial / wrong-asset-class (retail/office/multifamily/pharma), and wrong US
        // region (non-target market with no NJ/PA/FL). Graceful: removes only the offending
        // item, not the edition. Runs inside the send job (cloud) — caught BEFORE delivery,
        // even with no one watching. (International is handled upstream; see the shared region guard.)
        const GARBAGE_DESC = ['no specific commercial real estate', 'is mentioned in the title', 'mentioned in the title or description', 'a general trend is implied', 'trend is implied', 'the title or description', 'no specific deal', 'no specific transaction', 'no specific real estate'];
        // NJ/PA/FL signal — used to decide a wrong-region drop (only drop an out-of-market
        // item if NO target region is present, so an on-target story that mentions another
        // market survives). International is intentionally NOT re-checked here — it's handled
        // upstream and naive substring matching (e.g. "INDIA" in "Indiana") risks false drops.
        const scrubHardProblems = (items: NormalizedItem[], section: string): NormalizedItem[] => {
            return items.filter(it => {
                const t = (it.title || '').trim();
                const d = (it.description || '');
                const text = `${t} ${d}`;
                let bad: string | null = null;
                if (t.length < 20 || /[-–—]\s*page\s+\d+\b/i.test(t)) bad = 'broken/pagination title';
                else if (GARBAGE_DESC.some(p => d.toLowerCase().includes(p))) bad = 'garbage AI description';
                else if (/\b(sloths?|wildlife|\bzoo\b|menagerie|animal (?:rescue|welfare|cruelty|shelter))\b/i.test(text)) bad = 'non-RE leak';
                // Vendor/TV multimedia clips, not RE news: "Watch: …", "WATCH Hurricane kit…",
                // "Video:/Listen:/Podcast:/Webinar:". (Known leak class — 5/19 note. The
                // 2026-06-30 "Watch Hurricane kit distribution - FOX Tampa" slipped this.)
                else if (/^\s*(watch|video|listen|podcast|webinar|live)\b[:\s]/i.test(t)) bad = 'vendor video/clip';
                // Student / academic / competition fluff with no real-estate angle.
                else if (/\b(students?\s+(named|win|compete|awarded)|named winners?|wins?\s+.*competition|university announces|student competition)\b/i.test(t)) bad = 'student/competition fluff';
                // Charity / humanitarian / nonprofit-visit fluff that only mentions a
                // "warehouse" incidentally. (2026-07-02: "Helping Venezuela: Giménez visits
                // Doral-based nonprofit GEM's warehouse - WPLG" leaked on the word warehouse.)
                // The bare "nonprofit" arm requires a charity-context word too, so a nonprofit
                // *developer* doing an actual industrial project is not dropped.
                else if (/\b(charit(?:y|ies|able)|humanitarian|food ?bank|toy drive|coat drive|donation drive|relief (?:effort|drive|mission|supplies)|fundrais(?:er|ing)|soup kitchen|homeless shelter|helping (?:venezuela|ukraine|haiti|gaza|families|victims|the poor|the needy|the community))\b/i.test(t)
                    || (/\bnon-?profit\b/i.test(t) && /\b(visit|donat|relief|charit|distribut|volunteer|drive)\b/i.test(text))) bad = 'charity/humanitarian fluff';
                // Wrong asset class / non-industrial (retail, office, multifamily, pharma, etc.)
                // — reuses the same gate the pipeline applies, so it only drops what should
                // never have reached here (e.g. a post-description refill that bypassed it).
                else if (!isStrictlyIndustrial(text)
                    && !isWoodmontSubject(t)
                    && !(section === 'people' && isRegionalCrePersonnelMove(it))) bad = 'non-industrial / wrong-asset-class';
                // Wrong US region: names a non-target market (CA/TX/etc.) and NO NJ/PA/FL.
                else if (OUT_OF_MARKET_KEYWORDS.some(k => text.toLowerCase().includes(k)) && !isTargetRegion(it)) bad = 'wrong US region (no NJ/PA/FL)';
                if (bad) {
                    console.error(`🚫 PRE-SEND SCRUB [${section}] dropped (${bad}): "${t.slice(0, 55)}"`);
                    return false;
                }
                return true;
            });
        };
        relevant = scrubHardProblems(relevant, 'relevant');
        transactions = scrubHardProblems(transactions, 'transactions');
        availabilities = scrubHardProblems(availabilities, 'availabilities');
        people = scrubHardProblems(people, 'people');
        stageMark('preSendScrub');
        if (relevant.length + transactions.length + availabilities.length + people.length === 0) {
            console.error('🚫 PRE-SEND SCRUB removed all content — holding send (better no send than a junk send)');
            return true;
        }

        // SECOND People rescue (2026-07-20). A people-move mis-tagged 'relevant' at build (the
        // categorizer requires brokerage/investor context, so a data-center/3PL/developer hire
        // falls to 'relevant') that enters via the Tier-2/3/4 backfill arrives AFTER the first
        // reCategorizeRelevantAsPeople pass (Tier-1) and is never rescued — it then ships under
        // Relevant (e.g. "PA Data Center Partners Names Grant Denham as Chief of Staff", 67h old
        // → Tier-2, shipped Relevant 2026-07-13).
        // STRICT criteria via qualifiesForPeopleRescue (newsletter-filters.ts): TITLE has an
        // explicit personnel verb AND target-region AND passes the People filter. Not a second
        // call to reCategorizeRelevantAsPeople, which is too loose for the full post-backfill set
        // (role+industrial alone moved the transaction "…brokers with Cushman" and the event promo
        // "CREFC President…"). The TITLE gate is description-independent, so a send-time AI-enriched
        // description can't make a non-personnel title qualify (regression: "HPS Floors Elevates…",
        // 2026-07-21). Net-zero MOVE: total count unchanged, no item in both sections.
        {
            const moved: NormalizedItem[] = [];
            relevant = relevant.filter(a => {
                if (!qualifiesForPeopleRescue(a)) return true;
                moved.push(a);
                return false;
            });
            if (moved.length) {
                people = [...people, ...moved];
                moved.forEach(m => recordPeopleRescued(m)); // observability only (diagnostics counter)
                console.log(`👥 Second People rescue moved ${moved.length} Relevant→People: ${moved.map(m => (m.title || '').slice(0, 48)).join(' || ')}`);
            }
        }

        // DATA-CENTER POLICY (final pass). The pre-cap pass above prefers regional when the
        // section is full; this pass re-runs on the FINAL sections so DC items that arrived via
        // post-description refill (e.g. a deep-pool national-scale project) are still capped to
        // one, kept in Relevant only, and logged. Merge rejects across both passes; take the
        // final exception set from this pass.
        {
            const r = applyDataCenterPolicy(relevant, transactions, availabilities, people, scoreArticle);
            relevant = r.relevant; transactions = r.transactions; availabilities = r.availabilities; people = r.people;
            dcPolicyRecord = {
                rejectedOutOfRegion: [...(dcPolicyRecord?.rejectedOutOfRegion ?? []), ...r.dc.rejectedOutOfRegion],
                nationalScaleAllowed: r.dc.nationalScaleAllowed,
                unknownLocationAllowed: r.dc.unknownLocationAllowed,
            };
            if (r.dc.nationalScaleAllowed.length) console.log(`🛰️  DC-policy national-scale kept: ${r.dc.nationalScaleAllowed.map(x => `${x.title.slice(0, 40)} ($${x.dollarsB}B/${x.mw}MW)`).join(' | ')}`);
            if (r.dc.unknownLocationAllowed.length) console.log(`🛰️  DC-policy unknown-location kept: ${r.dc.unknownLocationAllowed.map(x => x.title.slice(0, 45)).join(' | ')}`);
        }

        // Final section contract also covers reserve and manual-inclusion paths.
        // Age contract (2026-12-03): whatever path added it, no automatic story older than
        // BACKFILL_MAX_AGE_DAYS by its publisher date ships. Manual inclusions are exempt.
        {
            const fresh = (a: NormalizedItem) => manualIds.has(a.id || a.link) || withinBackfillAge(a);
            const stale = [...relevant, ...transactions, ...availabilities, ...people].filter(a => !fresh(a));
            for (const a of stale) console.log(`🗓️  Age contract removed (older than ${a.category === 'people' ? PEOPLE_BACKFILL_MAX_AGE_DAYS : BACKFILL_MAX_AGE_DAYS} days): "${(a.title || '').substring(0, 60)}"`);
            relevant = relevant.filter(fresh); transactions = transactions.filter(fresh);
            availabilities = availabilities.filter(fresh); people = people.filter(fresh);
        }
        const listings = transactions.filter(a => newsletterCategory(a) === 'availabilities');
        transactions = transactions.filter(a => newsletterCategory(a) !== 'availabilities');
        for (const item of listings) {
            if (!isTargetRegion(item) || !applyAvailabilityFilter([item]).length) continue;
            item.category = 'availabilities';
            if (!availabilities.some(a => (a.id || a.link) === (item.id || item.link))) availabilities.push(item);
        }
        // Construction announcements belong in Relevant under the current layout.
        const construction = [...transactions, ...availabilities].filter(isConstructionAnnouncement);
        transactions = transactions.filter(a => !isConstructionAnnouncement(a));
        availabilities = applyAvailabilityFilter(availabilities.filter(a => !isConstructionAnnouncement(a)), diag);
        for (const item of construction) {
            if (!isTargetRegion(item) || !shipsIn(item, 'Relevant')) continue;
            item.category = 'relevant';
            if (!relevant.some(a => (a.id || a.link) === (item.id || item.link))) relevant.push(item);
        }
        relevant = relevant.filter(passesRelevantVerdict);

        // POST-BACKFILL NEAR-TITLE SWEEP (2026-08-07): the early near-title pass (line ~557) runs
        // BEFORE the backfill/refill cascade, so near-title duplicates introduced BY backfill are never
        // presented to it (the 2026-08-07 Berks County pair: both copies admitted via backfill from
        // unlisted publishers, into the FINAL selected arrays). Re-run the SAME dedup on the final
        // sections — after the last refill, People rescue, and DC-policy pass — now with the real
        // scoreArticle for the survivor tiebreak. This is a final-selection-dedup correctness fix:
        // it keeps the scored selected set consistent (removing a false duplicate_in_send penalty),
        // records the deal once in sent-articles, and guarantees a duplicate can't render even when
        // both copies fall inside a section's render cap. Reuses isNearTitleDuplicate unchanged
        // (titlesSimilar + no location/metric conflict) — no threshold, survivor-ordering, or scorer
        // change. Does NOT address cross-source event-level pairs (Bridgewater) — out of scope.
        relevant = dedupeByNearTitle(relevant, scoreArticle, 'relevant');
        transactions = dedupeByNearTitle(transactions, scoreArticle, 'transactions');
        availabilities = dedupeByNearTitle(availabilities, scoreArticle, 'availabilities');
        people = dedupeByNearTitle(people, scoreArticle, 'people');
        // Prefer the primary announcement when both publishers cover one team.
        const primary = (a: NormalizedItem) => a.link?.startsWith('https://www.avisonyoung.us/');
        people = people.filter((a, i, items) => !items.some((b, j) =>
            (primary(a) === primary(b) ? j < i : primary(b)) && samePersonnelMove(a, b)));
        transactions.sort(sortByDealThenDate);
        // Refills and final re-routing may have added items after the early cap.
        // Final counts, sent-state and HTML must describe the same selected set.
        relevant = relevant.slice(0, WORK_NEWSLETTER_LIMITS.relevant);
        transactions = transactions.slice(0, WORK_NEWSLETTER_LIMITS.transactions);
        availabilities = availabilities.slice(0, WORK_NEWSLETTER_LIMITS.availabilities);
        people = people.slice(0, WORK_NEWSLETTER_LIMITS.people);
        // Deep Relevant picks fill a shortfall before the regional deal router runs.
        // Once fresh deals have filled it, save redundant older picks for a thin day.
        // Wait until the last dedup pass so a later removal cannot leave a hole.
        const currentRelevant = relevant.filter(a => backfillTier(a) !== 'tier3_30d_deep');
        if (currentRelevant.length >= MIN_RELEVANT && currentRelevant.some(a => (a as any)._routedFromTransactions)) {
            const otherCount = transactions.length + availabilities.length + recentPeopleCount();
            const spare = Math.max(0, relevant.length + otherCount - minimumEditionWithBacklog);
            const redundant = relevant.filter(a => fillTier.get(a) === 'tier3_30d_deep'
                && !(a as any)._routedFromTransactions && !manualIds.has(a.id || a.link) && !isWoodmontSubject(a.title))
                .sort((a,b) => (getValidDate(a)?.getTime() ?? 0) - (getValidDate(b)?.getTime() ?? 0))
                .slice(0, spare);
            relevant = relevant.filter(a => !redundant.includes(a));
        }

        // Verified broker inventory (2026-12-24) fills an EMPTY Availabilities section only. It is added
        // after every story is chosen, so it cannot displace news, satisfy a news minimum or start an
        // edition on its own.
        if (!availabilities.length && relevant.length + transactions.length + people.length > 0) {
            const ignored = loadExcludedArticles(docsDir);
            const unavailable = new Set([...sentArticleIds, ...ignored.ids]);
            const listing = pickBrokerListing(docsDir, unavailable, sentTitleKeys) ?? checkedOffer(docsDir, unavailable, [...sentTitleKeys]);
            if (listing && !ignored.urls.has((listing.link || '').toLowerCase())) {
                availabilities = [listing];
                console.log(`🏭 Broker inventory added to Availabilities: "${listing.title}"`);
            }
        }

        // Re-wire per-feed attribution (perFeedBySection was empty). Record which feed each
        // SELECTED item came from, by section — so we can see which feeds actually produce
        // transactions vs people vs relevant (feed-health.json has fetch/keep, but not by
        // section). Uses the article's _source.feedName stamped at fetch time.
        const recordSelectedFeed = (items: NormalizedItem[], section: Section) => {
            for (const a of items) {
                const feed = (a as any)._source?.feedName || (a as any)._source?.name || a.source || 'unknown';
                diag.recordFeedCandidate(feed, 'selected', undefined, section);
            }
        };
        // Mentions are diagnostic leads only. A state mention cannot qualify an article.
        const selected = [...relevant, ...transactions, ...availabilities, ...people];
        const recentPool = filterArticlesByTimeRange(articles, 72);
        for (const [state, pattern] of Object.entries({
            NJ: /\b(?:NJ|New Jersey|Passaic|Bayonne|Edison|Saddle Brook|Carteret|Secaucus|Parsippany)\b/i,
            PA: /\b(?:PA|Pennsylvania|Lehigh Valley|Philadelphia|Allentown|Bethlehem|Harrisburg)\b/i,
            FL: /\b(?:FL|Florida|Tampa|Miami|Orlando|Jacksonville|Pompano Beach|Broward|Palm Beach)\b/i,
        })) {
            const mentions = (a: NormalizedItem) => pattern.test((a.title || '').replace(/\s[-–—|]\s[^|–—]+$/, '')
                + ' ' + (a.description || '').replace(/Real Estate NJ/gi, ''));
            const candidates = recentPool.filter(mentions).length;
            const printed = selected.filter(mentions).length;
            const line = 'Regional mentions ' + state + ' | 72h feed ' + candidates + ' | edition ' + printed;
            console.log(candidates && !printed ? '::warning::' + line : line);
        }
        recordSelectedFeed(relevant, 'relevant');
        recordSelectedFeed(transactions, 'transactions');
        recordSelectedFeed(availabilities, 'availabilities');
        recordSelectedFeed(people, 'people');

        // Finalize diagnostics: record final selected counts + write JSON.
        // The funnel + rejection counts have been accumulating throughout the pipeline.
        diag.finalizeSection('relevant', relevant.length, MIN_RELEVANT);
        diag.finalizeSection('transactions', transactions.length, MIN_TRANSACTIONS);
        diag.finalizeSection('availabilities', availabilities.length, MIN_AVAILABILITIES);
        diag.finalizeSection('people', people.length, MIN_PEOPLE);
        if (recapDay && weekInReview) {
            diag.recordWeekInReview({
                totalCandidates: weekInReview.length,
                afterAgeFilter: weekInReview.length,
                afterDedup: weekInReview.length,
                selected: weekInReview.length,
                windowDays: 7,
            });
        }
        // ---- Supply evidence (Phase 1): full-lookback candidate count per section ----
        // Count qualifying candidates across the 30-day deep pool + reserve pool,
        // independent of what was selected. computeNewsletterScore uses this so
        // supply-aware coverage only excuses an empty section when supply is truly 0
        // (market gave nothing) — not when we simply failed to select available items.
        try {
            const supplyPool = filterArticlesByTimeRange(articles, 30 * 24);
            const supplyRegional = supplyPool.filter(isTargetRegion);
            const supplyNotExcluded = supplyPool.filter(isNotExcludedRegion);
            let reserveSections: any = {};
            try {
                const rp = path.join(docsDir, 'preferences', 'reserve-pool.json');
                if (fs.existsSync(rp)) reserveSections = prepareNewsletterReservePool(JSON.parse(fs.readFileSync(rp, 'utf-8'))).sections || {};
            } catch { /* reserve optional */ }
            // RAW qualifying gate — NOT the strict section filters. Using applyTransactionFilter
            // here made supply falsely read 0 on 2026-07-07 (run 28862837091): 15 real regional
            // deals existed but the strict $/SF floor rejected them, so supply-aware scoring
            // "excused" an empty transactions section that was actually a filter problem. Supply
            // must measure MARKET PRESENCE — category + target region + industrial/deal signal —
            // so the scorer can tell "market gave nothing" (excuse) from "our filter dropped it"
            // (do NOT excuse). Verified by the replay harness.
            const hasIndustrial = (a: any) => isIndustrialProperty(getText(a));
            const supply: Record<Section, number> = {
                relevant: supplyNotExcluded.filter(a => a.category === 'relevant').length + (reserveSections.relevant?.length || 0),
                transactions: supplyRegional.filter(a => a.category === 'transactions' && isRoutableRegionalDeal(a)).length + (reserveSections.transactions?.length || 0),
                availabilities: supplyRegional.filter(a => a.category === 'availabilities' && hasIndustrial(a)).length + (reserveSections.availabilities?.length || 0),
                people: supplyRegional.filter(a => a.category === 'people').length + (reserveSections.people?.length || 0),
            };
            (Object.keys(supply) as Section[]).forEach(s => diag.recordStage(s, 'supplyCandidates', supply[s]));
            console.log(`🧮 Supply candidates (30d+reserve): rel=${supply.relevant} tx=${supply.transactions} avail=${supply.availabilities} ppl=${supply.people}`);
        } catch (e) {
            console.warn('⚠️ Supply-candidate count failed:', (e as Error).message);
        }

        // Newsletter Quality Score — composite 0-100 grade for this send, computed
        // from the funnel + the selected items. Written into the run JSON and
        // appended to docs/quality-scores.json (the trendline data source).
        try {
            const recentSigs = loadSentSignatures(docsDir); // prior-day deal signatures (last 14d)
            // Delivery timing vs DELIVERY_TARGET, which the scoring config owns
            // (newsletter-diagnostics.ts). Read the wall-clock in America/New_York
            // (handles EDT/EST automatically) and measure minutes past it. `manual` = a
            // human/gh dispatch fired this send (the scheduled cron dropped); the
            // workflow_run auto-recovery counts as automatic.
            const nowUtc = new Date();
            const nyNow = new Date(nowUtc.toLocaleString('en-US', { timeZone: 'America/New_York' }));
            const nyTarget = new Date(nyNow); nyTarget.setHours(DELIVERY_TARGET.hour, DELIVERY_TARGET.minute, 0, 0);
            const lateMinutes = Math.round((nyNow.getTime() - nyTarget.getTime()) / 60000);
            const triggerEvent = process.env.TRIGGER_EVENT || process.env.GITHUB_EVENT_NAME || '';
            // Grade freshness on the edition readers get: one entry per rendered story, in the
            // section it renders in, by how it entered (reserve/manual) or else by its own age.
            for (const [section, items] of [['relevant', relevant], ['transactions', transactions],
                ['availabilities', availabilities], ['people', people]] as Array<[Section, NormalizedItem[]]>) {
                diag.resetTierFill(section);
                for (const a of items) {
                    if (isUndatedInventory(a)) continue; // no publication date: not part of news age
                    const how = fillTier.get(a);
                    diag.recordTier(section, how === 'tier4_reserve' || how === 'tier5_manual_include' ? how : backfillTier(a), 1);
                }
            }
            const quality = computeNewsletterScore(
                diag.toJSON(),
                { relevant, transactions, availabilities, people },
                {
                    sigOf: (it: any) => extractCrossDayDedupSignatures(it.title || '', it.description || (it as any).summary || ''),
                    recentSigs,
                    confirmedRepeat: (it, sig) => confirmedSignature(sig, it.title || '', sentSigTitleKeys.get(sig)),
                    timing: { lateMinutes, manual: triggerEvent === 'workflow_dispatch' },
                    // Reuse the routing region verdict so the scorer's region-leak agrees with the gate
                    // that admitted the item — a buyer-HQ token in a correctly-routed in-region deal is
                    // not a leak (Rule C, 2026-08-03).
                    regionOk: (it: any) => isTargetRegion(it) && !hasGeographicFailure(it).fails,
                }
            );
            // Name a feed outage next to the grade (2026-12-04: 18/198 sources, 65/D, unexplained).
            const buildCoverage = readBuildCoverage(docsDir, Date.now());
            if (buildCoverage?.status === 'degraded') quality.notes.push(degradedCoverageNote(buildCoverage));
            (quality as any).feedCoverage = buildCoverage
                ? { status: buildCoverage.status, successfulSources: buildCoverage.successfulSources, enabledSources: buildCoverage.enabledSources }
                : null;
            diag.recordQuality(quality);
            const coverageStr = buildCoverage?.status === 'degraded'
                ? ` | ⚠️ ${DEGRADED_COVERAGE_LABEL} (${buildCoverage.successfulSources}/${buildCoverage.enabledSources} sources)` : '';
            const penaltyStr = quality.penalties.length
                ? ' — ' + quality.penalties.map(p => `-${p.points} ${p.type}`).join(', ')
                : ' — no penalties';
            // "Supply" is the 30-day market; the edition line is what readers got. 12/1 logged
            // "Supply Rich — clean" for a 2-story send.
            const ed = quality.edition;
            const editionStr = ed ? ` | Edition ${ed.stories} stories, ${ed.sectionsFilled}/4 sections${ed.thin ? ' (THIN)' : ''}` : '';
            console.log(`📊 Content ${quality.score}/100 (${quality.grade}) | Delivery ${quality.delivery.score}/100 (${quality.delivery.grade})${editionStr}${coverageStr} | 30-day supply ${quality.supply}${penaltyStr}`);
            writeQualityHistory(docsDir, new Date().toISOString().split('T')[0], diag.toJSON().runId, quality);
        } catch (e) {
            console.warn('⚠️ Quality score failed:', (e as Error).message);
        }

        if (dcPolicyRecord) diag.recordDcPolicy(dcPolicyRecord);
        try {
            writeNewsletterDiagnostics(docsDir, diag.toJSON());
            console.log(`📊 Diagnostics written: docs/diagnostics/latest.json`);
            // Additive observability: append this send's row to daily-logic-impact.csv from the
            // SAME finalized diagnostics object. Isolated in its own try so a CSV hiccup can never
            // affect the send. No effect on selection/routing/scoring/dedup/delivery/HTML.
            try {
                writeDailyLogicImpact(docsDir, diag.toJSON());
                console.log(`📊 Logic-impact row appended: docs/daily-logic-impact.csv`);
            } catch (e) {
                console.warn('⚠️ Failed to append daily-logic-impact row:', (e as Error).message);
            }
        } catch (e) {
            console.warn('⚠️ Failed to write diagnostics:', (e as Error).message);
        }

        // Mark section items and Week-in-Review items DISTINCTLY so the replay harness can
        // report per-section counts that match the archive (WiR is a separate block, not part
        // of the section counts). Disjoint sets — the WiR dedup drops items already in sections.
        tracer?.markMany([...relevant, ...transactions, ...availabilities, ...people], 'presentBeforeHTML', 'info');
        tracer?.markMany(weekInReview || [], 'weekInReview', 'info');
        const html = buildWorkBriefing(relevant, transactions, availabilities, people, dateRange, weekInReview);
        tracer?.mark({ id: '__HTML__' }, 'htmlBytes', 'info', String(html.length));
        const recipients = getRecipients();
        const subject = recapDay && weekInReview?.length
            ? `Woodmont Industrial Partners — Weekly Industrial News Briefing`
            : `Woodmont Industrial Partners — Daily Industrial News Briefing`;

        console.log(`📤 Sending Work newsletter to ${recipients.length} recipient(s)...`);
        const success = await sendEmail(recipients, subject, html);
        if (success) {
            // Save sent article IDs + their deal signatures to prevent repeats in future
            // newsletters. The signatures enable cross-day fuzzy dedup so the same deal
            // reported by a different source on a later day won't slip through.
            const allSentArticles = [...relevant, ...transactions, ...availabilities, ...people];
            // Persist signatures for shipped articles PLUS the within-send-removed
            // duplicates (see note at withinSendRemovedDupes) so a differently-worded
            // rewrite of the same deal on a LATER day is caught cross-day.
            const sigSourceArticles = [...allSentArticles, ...withinSendRemovedDupes];
            const sentItems = sigSourceArticles
                .map(a => ({
                    id: a.id || a.link || '',
                    sigs: sentStateSignatures(a.title || '', (a as any).description || (a as any).summary || ''),
                    titleKey: normalizeTitleKey(a.title || ''),
                }))
                .filter(item => item.id);
            saveSentArticles(docsDir, sentItems);

            if (includedArticles.length > 0) {
                clearIncludedArticles(docsDir);
            }
        }
        // ARCHIVE (2026-07-06): snapshot the EXACT HTML we generated + a metadata sidecar,
        // every send, success or not. This is the ground truth of what GitHub produced —
        // inspect it even if Gmail/Power Automate mangles the email downstream. Dated file
        // for history + latest.{html,json} for a stable "most recent" URL.
        try {
            const archiveDir = path.join(docsDir, 'newsletter-archive');
            fs.mkdirSync(archiveDir, { recursive: true });
            const archiveDate = new Date().toISOString().slice(0, 10);
            const dq = (diag.toJSON() as any).quality;
            // Project the exact final sections, including reserve stories. No model metadata.
            const recapItems = success ? [...relevant, ...transactions, ...availabilities, ...people].map((a: any) => ({
                id: a.id, title: a.title, category: a.category, link: a.url || a.link || '',
                source: typeof a.source === 'string' ? a.source : '',
                description: String(a.description || '').slice(0, 350),
                date_published: a.date_published || a.pubDate || archiveDate,
            })) : [];
            const meta = {
                date: archiveDate,
                recapItems,
                githubRunId: process.env.GITHUB_RUN_ID || '',
                generatedAt: new Date().toISOString(),
                sentToRelay: success,
                articleCount: relevant.length + transactions.length + availabilities.length + people.length,
                score: dq?.score ?? null,
                scoringVersion: dq?.scoringVersion ?? null,
                grade: dq?.grade ?? null,
                deliveryScore: dq?.delivery?.score ?? null,
                supplyCondition: dq?.supply ?? null,
                // Telemetry-only (2026-09-02): section-fill gauge beside the
                // market-presence gauge above — FULL 4/4 / PARTIAL 2-3 / SPARSE 0-1.
                sectionSupplyCondition: dq?.sectionSupplyCondition ?? null,
                sectionsFilled: dq?.sectionsFilled ?? null,
                triggerEvent: process.env.TRIGGER_EVENT || process.env.GITHUB_EVENT_NAME || '',
                isFriday,
                recapDay,
                subject,
            };
            fs.writeFileSync(path.join(archiveDir, `${archiveDate}.html`), html, 'utf-8');
            fs.writeFileSync(path.join(archiveDir, 'latest.html'), html, 'utf-8');
            fs.writeFileSync(path.join(archiveDir, `${archiveDate}.json`), JSON.stringify(meta, null, 2) + '\n', 'utf-8');
            fs.writeFileSync(path.join(archiveDir, 'latest.json'), JSON.stringify(meta, null, 2) + '\n', 'utf-8');
            // Retention: keep the newest 90 dated snapshots (html+json), drop older.
            const dates = [...new Set(
                fs.readdirSync(archiveDir)
                    .filter(f => /^\d{4}-\d{2}-\d{2}\.(html|json)$/.test(f))
                    .map(f => f.slice(0, 10))
            )].sort();
            for (const d of dates.slice(0, Math.max(0, dates.length - 90))) {
                for (const ext of ['html', 'json']) {
                    const p = path.join(archiveDir, `${d}.${ext}`);
                    if (fs.existsSync(p)) fs.unlinkSync(p);
                }
            }
            console.log(`🗄️  Archived → docs/newsletter-archive/${archiveDate}.html (+latest, +meta, sentToRelay=${success})`);
        } catch (e) {
            console.warn('⚠️ Newsletter archive failed:', (e as Error).message);
        }

        console.log(success ? `✅ Work ${recapDay ? 'weekly' : 'daily'} newsletter sent!` : '❌ Failed to send Work newsletter');
        return success;
    } catch (error) {
        console.error('❌ Error in sendDailyNewsletterWork:', error);
        return false;
    }
}
