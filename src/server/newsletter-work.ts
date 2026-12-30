import { evidenceSource } from '../shared/listing-evidence.js';
/**
 * Work Newsletter Template - Boss's Preferred Clean Style
 * Simple, professional format with minimal styling
 */

import { NormalizedItem } from '../types/index.js';
import { getPublisherName } from '../shared/publisher-name.js';
import { escapeHtml, escapeAttr, safeUrl } from '../shared/html-escape.js';
import { newsletterWebSettings } from './newsletter-web.js';
import { WORK_NEWSLETTER_LIMITS } from '../shared/newsletter-limits.js';

// Known paywalled sources
const PAYWALLED_SOURCES = [
    'wsj', 'wall street journal', 'bloomberg', 'costar', 'bisnow',
    'globest', 'commercial observer', 'therealdeal', 'the real deal',
    'bizjournals', 'business journal', 'njbiz', 'lvb'
];

function isPaywalled(source: string, url: string): boolean {
    const check = (source + ' ' + url).toLowerCase();
    return PAYWALLED_SOURCES.some(pw => check.includes(pw));
}

// Extract a readable source name from source field or URL
function getSourceName(source: string, url: string): string {
    if (source && source.length > 0 && source !== 'Unknown') {
        // Clean up common source name patterns
        return source
            .replace(/^https?:\/\/(www\.)?/, '')
            .replace(/\.com.*$/, '')
            .replace(/\.(org|net|io).*$/, '')
            .replace(/\//g, '')
            .trim() || 'Source';
    }
    // Fall back to domain from URL
    try {
        const domain = new URL(url).hostname.replace('www.', '').replace('.com', '').replace('.org', '');
        return domain || 'Source';
    } catch {
        return 'Source';
    }
}

export function buildWorkBriefing(
    relevant: NormalizedItem[],
    transactions: NormalizedItem[],
    availabilities: NormalizedItem[],
    people: NormalizedItem[],
    dateRange: string,
    weekInReview?: NormalizedItem[]
): string {
    const today = new Date();
    const formattedDate = today.toLocaleDateString('en-US', {
        year: 'numeric',
        month: 'long',
        day: 'numeric'
    });
    const recapDay = !!weekInReview?.length;

    const { dashboardUrl, logoUrl, archiveUrl } = newsletterWebSettings();

    const extractTrackKeyword = (title: string): string => {
        const companyMatch = title.match(/[A-Z][a-z]+(?:\s+[A-Z][a-z]+)+/);
        if (companyMatch) return companyMatch[0];
        const locationMatch = title.match(/(New\s+Jersey|South\s+Florida|Pennsylvania|Miami-Dade|Broward|Philadelphia|Newark)/i);
        if (locationMatch) return locationMatch[0];
        const words = title.split(' ').slice(0, 3).join(' ');
        return words.length > 5 ? words : title.substring(0, 30);
    };

    // Extract structured deal fields from combined title + description text
    const extractDealFields = (title: string, desc: string): string => {
        const text = title + ' ' + desc;
        const parts: string[] = [];

        // Location: "City, ST" or "City, State" patterns
        const locMatch = text.match(/\b([A-Z][a-z]+(?:\s+[A-Z][a-z]+)*),\s*(NJ|PA|FL|N\.J\.|New Jersey|Pennsylvania|Florida|South Florida)\b/);
        if (locMatch) parts.push(locMatch[0]);

        // Size: square footage
        const sfMatch = text.match(/(\d{1,3}(?:,\d{3})*)\s*(?:SF|sq\.?\s*ft\.?|square\s*feet)/i);
        if (sfMatch) {
            const sf = parseInt(sfMatch[1].replace(/,/g, ''));
            parts.push(sf >= 1000 ? (sf / 1000).toFixed(0) + 'K SF' : sf.toLocaleString() + ' SF');
        }

        // Dollar amount
        const dollarMatch = text.match(/\$(\d{1,3}(?:,\d{3})*(?:\.\d+)?)\s*(million|M\b|billion|B\b)/i);
        if (dollarMatch) {
            const num = dollarMatch[1].replace(/,/g, '');
            const unit = dollarMatch[2].charAt(0).toUpperCase();
            parts.push('$' + num + unit);
        }

        if (parts.length === 0) return '';
        return '<strong style="color: #1e3a5f;">' + parts.join(' · ') + '</strong> — ';
    };

    // Format a single article bullet with 1-2 sentence description
    // Detect big deals (≥100K SF or ≥$25M)
    const isBigDeal = (text: string): string | null => {
        const upper = text.toUpperCase();
        const sfMatch = upper.match(/(\d{1,3}(?:,\d{3})*)\s*(?:SF|SQ\.?\s*FT|SQUARE\s*FEET)/);
        if (sfMatch) {
            const sf = parseInt(sfMatch[1].replace(/,/g, ''));
            if (sf >= 100000) return `${(sf / 1000).toFixed(0)}K SF`;
        }
        const dollarMatch = upper.match(/\$(\d{1,3}(?:,\d{3})*(?:\.\d+)?)\s*(?:MILLION|M\b)/);
        if (dollarMatch) {
            const amount = parseFloat(dollarMatch[1].replace(/,/g, ''));
            if (amount >= 25) return `$${amount}M`;
        }
        const billionMatch = upper.match(/\$(\d{1,3}(?:\.\d+)?)\s*(?:BILLION|B\b)/);
        if (billionMatch) return `$${billionMatch[1]}B`;
        return null;
    };

    const formatBullet = (item: NormalizedItem, showPublished = false): string => {
        const title = item.title || 'Untitled';
        const url = (item as any).url || item.link || '#';
        const source = item.source || '';
        const sourceName = getSourceName(source, url);
        const hasValidUrl = url && url.startsWith('http');
        const paywalled = hasValidUrl && isPaywalled(source, url) ? ' <span style="color: #999; font-size: 11px;">(paywalled)</span>' : '';

        // Big deal badge
        const dealText = `${title} ${item.description || ''}`;
        const dealSize = isBigDeal(dealText);
        const dealBadge = dealSize
            ? ` <span style="background: #2563eb; color: white; font-size: 10px; padding: 1px 5px; border-radius: 3px; font-weight: bold;">${dealSize}</span>`
            : '';

        // Sentence/char limits depend on category:
        //   transactions / availabilities → 1-2 sentences (compact deal info)
        //   relevant / people             → 2-3 sentences (more context for trends + bio)
        const cat = (item as any).category || 'relevant';
        const maxSentences = (cat === 'relevant' || cat === 'people') ? 3 : 2;
        const charLimit = (cat === 'relevant' || cat === 'people') ? 450 : 280;

        let description = '';
        const rawDesc = (item.description || (item as any).content_text || (item as any).summary || '').trim();
        if (rawDesc && rawDesc.length > 10) {
            // Split on sentence boundaries, but protect decimal points in numbers ($1.6B, 23.5M, etc.)
            // Replace decimal points in numbers with placeholder, split, then restore
            // Also protect spaced unit/company/address abbreviations: "685,000 sq. ft. Florida
            // warehouse" split at "sq." and "ft.", and the two fragments used up a Transactions
            // summary's two-sentence budget ("Profeta sells 685,000 sq. ft." shipped 2026-10-21).
            const protectAbbreviation = (abbreviation: string, offset: number, text: string): string => {
                const following = text.slice(offset + abbreviation.length).trimStart();
                // A unit followed by a location ("ft. Florida warehouse") continues
                // the sentence. A new subject/clause ("ft. It sold...", "Inc. The
                // buyer...", "Inc. Jane Doe leased...") retains its terminal period.
                const newSubject = /^["'“‘(]*(?:It|Its|They|Their|The|This|That|These|Those|There|We|Our|He|She|A|An)\b/.test(following);
                const titleOrPlace = /^(?:mr|mrs|ms|dr|st|mt)\.$/i.test(abbreviation)
                    || (/^ft\.$/i.test(abbreviation) && !/\d[\d,]*(?:\s+sq\.?)?\s*$/i.test(text.slice(0, offset)));
                const namedClause = !titleOrPlace && /^["'“‘(]*(?:[A-Z][A-Za-z'-]*\s+){1,3}(?:is|are|was|were|has|have|will|would|plans?|paid|sold|leased|bought|acquired|starts?|begins?|closed|opened|remains?)\b/.test(following);
                const safe = abbreviation.replace(/\./g, '\u0000');
                return !following || newSubject || namedClause ? safe.slice(0, -1) + '.' : safe;
            };
            const safeDesc = rawDesc.replace(/(\d)\.(\d)/g, '$1\u0000$2')
                .replace(/\b(?:[A-Za-z]\.){2,}/g, protectAbbreviation)
                .replace(/\b(?:sq|ft|inc|corp|co|ltd|llc|st|ave|rd|blvd|hwy|rte|mt|no|nos|approx|vs|mr|mrs|ms|dr|jr|sr)\.(?=\s|$)/gi,
                    protectAbbreviation);
            const sentences = safeDesc.match(/[^.!?]+(?:[.!?]+|$)/g)?.map(s => s.replace(/\u0000/g, '.'));
            if (sentences && sentences.length > 0) {
                description = sentences.slice(0, maxSentences).join('').trim();
            } else {
                description = rawDesc;
            }
            if (description.length > charLimit) {
                description = description.substring(0, charLimit - 3).replace(/\s+\S*$/, '') + '...';
            }
        }

        // Always show the title — never replace it with the description.
        // Escape RSS-derived text BEFORE injecting into the HTML span/template.
        const titleSafe = escapeHtml(title);
        let displayText = titleSafe;
        // Avoid turning a comma-separated promotion into an ambiguous single name.
        const ambiguousPromotion = /\b([A-Z][\w'-]+,\s+[A-Z][\w'-]+)\s+(?:promoted|elevated|appointed)\b/.exec(title);
        if (ambiguousPromotion && description.includes(ambiguousPromotion[1])) description = '';
        if (description && description.length > 20) {
            const comparable = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
            const publisherText = comparable(getPublisherName(item) || sourceName);
            const withoutPublisher = (text: string): string => publisherText && text.endsWith(' ' + publisherText)
                ? text.slice(0, -publisherText.length).trim() : text;
            // Facts such as names, places and figures necessarily overlap the
            // headline. Suppress only an actual repeated headline, including
            // the publisher suffix commonly appended by RSS feeds.
            const repeatedHeadline = withoutPublisher(comparable(description)) === withoutPublisher(comparable(title));
            const remaining = Math.max(0, 500 - title.length - 3);
            if (!repeatedHeadline && remaining > 20) {
                const visibleDesc = description.length > remaining
                    ? description.slice(0, remaining - 3).replace(/\s+\S*$/, '') + '...' : description;
                displayText = `${titleSafe} — <span style="color: #555;">${escapeHtml(visibleDesc)}</span>`;
            }
        }

        // Structured deal fields prefix (Location · Size · $Amount)
        const dealPrefix = extractDealFields(title, rawDesc);

        // Action links
        const trackKeyword = extractTrackKeyword(title);
        const actionUrl = dashboardUrl ? dashboardUrl + '/index.html' : null;
        const trackUrl = actionUrl ? `${actionUrl}?action=track&keyword=${encodeURIComponent(trackKeyword)}` : null;
        const articleId = encodeURIComponent(url);
        const titleParam = encodeURIComponent(title.substring(0, 80));
        const ignoreUrl = actionUrl ? `${actionUrl}?action=ignore&articleId=${articleId}&title=${titleParam}` : null;
        const shareSubject = encodeURIComponent(`FW: ${title}`);
        const shareBody = encodeURIComponent(`Thought you'd find this relevant:\n\n${title}\n${url}`);
        const shareUrl = `mailto:?subject=${shareSubject}&body=${shareBody}`;

        // Publisher in parens before the Source link — e.g., "(WSVN) Source"
        // Uses shared getPublisherName so server + SPA agree on display value.
        const published = new Date((item as any).date_published || item.pubDate);
        const dateLabel = showPublished && Number.isFinite(published.getTime())
            ? ' <span style="color: #555; font-size: 13px;">Published ' + published.toLocaleDateString('en-US', {
                month: 'short', day: 'numeric', year: 'numeric',
                timeZone: /^\d{4}-\d{2}-\d{2}$/.test((item as any).date_published || item.pubDate) ? 'UTC' : 'America/New_York',
            }) + '</span> ' : '';
        const publisher = getPublisherName(item);
        const publisherTag = publisher ? `<span style="color: #777; font-size: 12px;">(${escapeHtml(publisher)})</span> ` : '';
        // safeUrl rejects non-http(s) (data:, javascript:, etc.) → '#'.
        const sourceHref = safeUrl(url);
        const actions = trackUrl && ignoreUrl
            ? ` <a href="${escapeAttr(trackUrl)}" style="color: #10b981; text-decoration: none;">[Track]</a> <a href="${escapeAttr(ignoreUrl)}" style="color: #dc2626; text-decoration: none;">[Ignore]</a>`
            : '';

        const evidence = (item as any)._listingEvidence;
        const evidenceLink = evidence && evidenceSource(evidence)
            ? ` <a href="${escapeAttr(safeUrl(evidence))}">Available space</a>` : '';
        return `<li style="margin-bottom: 14px; line-height: 1.5; color: #333;">
            ${displayText} ${dateLabel}${publisherTag}${hasValidUrl ? `<a href="${escapeAttr(sourceHref)}" style="color: #2563eb; text-decoration: underline;">Source</a>` : '<span style="color: #999;">(Source unavailable)</span>'}${evidenceLink}${actions}
        </li>`;
    };

    const renderSection = (items: NormalizedItem[], maxItems: number): string => {
        if (!items || items.length === 0) {
            return '<p style="color: #666; font-style: italic; margin: 10px 0 20px 0;">No updated information provided for this section.</p>';
        }
        const bullets = items.slice(0, maxItems).map(item => formatBullet(item, items === people));
        return `<ul style="margin: 10px 0 20px 0; padding-left: 25px; list-style-type: disc;">${bullets.join('')}</ul>`;
    };

    // Week-in-Review section (last scheduled weekday)
    let weekInReviewHtml = '';
    if (recapDay && weekInReview && weekInReview.length > 0) {
        const top5 = weekInReview.slice(0, 5);
        weekInReviewHtml = `
        <!-- Week-in-Review -->
        <h2 style="margin: 25px 0 10px 0; font-size: 16px; color: #1e3a5f; font-weight: bold; border-top: 2px solid #2563eb; padding-top: 15px;">
            Week in Review
        </h2>
        ${renderSection(top5, 5)}
        `;
    }

    const headerTitle = recapDay
        ? 'Woodmont Industrial Partners — Weekly Industrial News Briefing'
        : 'Woodmont Industrial Partners — Daily Industrial News Briefing';

    const html = `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>${headerTitle}</title>
</head>
<body style="font-family: 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif; background-color: #ffffff; margin: 0; padding: 30px 40px; color: #333; line-height: 1.5;">
    <div style="max-width: 800px; margin: 0 auto;">

        <!-- Logo (centered, top) -->
        <div style="text-align: center; margin: 0 0 20px 0;">
            ${logoUrl ? `<img src="${escapeAttr(logoUrl)}" alt="Woodmont Industrial Partners" width="220"
                 style="max-width: 220px; height: auto; display: inline-block; border: 0;">`
                : '<strong style="color: #1e3a5f; font-size: 17px;">Woodmont Industrial Partners</strong>'}
        </div>

        <!-- Header -->
        <h1 style="margin: 0 0 5px 0; font-size: 24px; color: #1e3a5f; font-weight: bold; text-align: center;">
            ${headerTitle}
        </h1>
        <p style="margin: 0 0 15px 0; font-size: 14px; color: #333; text-align: center;">
            <strong>Date:</strong> ${formattedDate}${archiveUrl
                ? ` · <a href="${escapeAttr(archiveUrl)}" style="color: #2563eb;">Open internal briefing archive</a>` : ''}
        </p>
        <hr style="border: none; border-top: 2px solid #2563eb; margin: 0 0 25px 0;">



        <!-- Relevant Articles -->
        <h2 style="margin: 0 0 10px 0; font-size: 16px; color: #1e3a5f; font-weight: bold;">
            Relevant Articles
        </h2>
        ${renderSection(relevant, WORK_NEWSLETTER_LIMITS.relevant)}

        <!-- Transactions -->
        <h2 style="margin: 0 0 10px 0; font-size: 16px; color: #1e3a5f; font-weight: bold;">
            Transactions
        </h2>
        ${renderSection(transactions, WORK_NEWSLETTER_LIMITS.transactions)}

        <!-- Availabilities -->
        <h2 style="margin: 0 0 10px 0; font-size: 16px; color: #1e3a5f; font-weight: bold;">
            Availabilities
        </h2>
        ${renderSection(availabilities, WORK_NEWSLETTER_LIMITS.availabilities)}

        <!-- People News -->
        <h2 style="margin: 0 0 10px 0; font-size: 16px; color: #1e3a5f; font-weight: bold;">
            People News
        </h2>
        ${renderSection(people, WORK_NEWSLETTER_LIMITS.people)}

        ${weekInReviewHtml}

        <!-- Footer -->
        <hr style="border: none; border-top: 1px solid #ddd; margin: 30px 0 15px 0;">
        <p style="font-size: 11px; color: #888; margin: 0;">
            This briefing is automatically generated for Woodmont Industrial Partners.<br>
            Curated industrial real estate news covering relevant markets, transactions, availabilities and industry developments.<br>
            Focus regions: New Jersey, Pennsylvania, Florida
        </p>

    </div>
</body>
</html>`;

    return html;
}
