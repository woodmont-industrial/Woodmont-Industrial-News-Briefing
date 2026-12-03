import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { NormalizedItem, FeedType } from '../types/index.js';
import { OUT_OF_MARKET_KEYWORDS, MARKET_KEYWORDS } from '../shared/region-data.js';

interface ClassificationRules {
    categories: Record<string, any>;
    approvedSources: string[];
    keywords: Record<string, string[]>;
    sourceOverrides: Record<string, any>;
    scoring: Record<string, number>;
}

let rulesCache: ClassificationRules | null = null;

/**
 * Load classification rules from JSON file
 * Implements lazy-loading with caching for performance
 */
async function loadRules(): Promise<ClassificationRules> {
    if (rulesCache) {
          return rulesCache;
    }
    try {
          // Get the directory of this file and resolve the JSON path
          const __filename = fileURLToPath(import.meta.url);
          const __dirname = path.dirname(__filename);
          const rulesPath = path.join(__dirname, 'classification_rules.json');

          const rulesContent = fs.readFileSync(rulesPath, 'utf-8');
          rulesCache = JSON.parse(rulesContent);
          return rulesCache!;
    } catch (error) {
          console.error('Failed to load classification rules:', error);
          throw new Error('Could not load classification rules');
    }
}

/**
 * Check if source has an override rule
 */
function checkSourceOverride(source: string, link: string, rules: ClassificationRules): { category: string; score: number } | null {
    const sourceText = (source + ' ' + link).toLowerCase();
    for (const [domain, override] of Object.entries(rules.sourceOverrides)) {
          if (sourceText.includes(domain.toLowerCase()) && override.alwaysApply) {
                  return { category: override.category, score: 10 };
          }
    }
    return null;
}

/**
 * Check if source is approved
 */
function isApprovedSource(source: string, link: string, approvedDomains: string[]): boolean {
    const sourceText = (source + ' ' + link).toLowerCase();
    return approvedDomains.some(domain => sourceText.includes(domain.toLowerCase()));
}

/**
 * Score keyword matches with weighted system
 */
function scoreKeywords(text: string, keywords: string[], weight: number): number {
    const matches = keywords.filter(keyword => matchesKeyword(text, keyword)).length;
    return matches > 0 ? Math.min(matches * weight, 10) : 0;
}

/**
 * Check for price/money signals
 */
function hasPriceSignals(text: string): boolean {
    return /\$[\d.,]+(?:million|m|billion|b|k|thousand)/i.test(text) ||
          /\d+(?:\s*million|\s*billion|\s*thousand|\s*k)/i.test(text);
}

/**
 * Check for size signals (square feet, acres)
 */
function hasSizeSignals(text: string): boolean {
    // "sq. ft." (with a space) is RE-NJ's house style; without it a 144,000 sq. ft. lease
    // expansion and a 91,000 sq. ft. sale scored as not relevant (2026-12-04 audit).
    return /\d+(?:,\d+)*\s*(?:k\s*)?(?:sf|sq\.?\s*ft|square[\s-]*f(?:ee|oo)t|sqft)/i.test(text) ||
          /\d+(?:\.\d+)?\s*(?:acre|acres)/i.test(text);
}

// Google News links are opaque redirect codes ("…/articles/CBMi…"). Matching keywords
// inside them is chance: 11 of 63 RE-NJ stories were "excluded" because their code contained
// "uk" (2026-12-04 audit). Keywords are matched on the headline and description, plus the
// link only when it is a readable publisher URL.
export function keywordText(title: string, description: string, link: string): string {
    const readableLink = /(^|\/\/)(news\.google\.|[^/]*\.google\.com\/rss)/i.test(link) ? '' : link;
    return `${title} ${description} ${readableLink}`.toLowerCase();
}

// Short terms are whole words: as substrings "uk", "ipo" and "film" (exclusions) hit "Duke",
// "Milwaukee" and "filming", and "ios" (industrial outdoor storage) hits "studios" and "scenarios".
function matchesKeyword(text: string, keyword: string): boolean {
    const k = keyword.toLowerCase();
    if (k.length > 4) return text.includes(k);
    return new RegExp(`(^|[^a-z0-9])${k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^a-z0-9])`).test(text);
}
export function hasExclusion(text: string, keywords: string[]): boolean {
    return keywords.some(k => matchesKeyword(text, k));
}

/**
 * Main classification function using rule engine
 */
export async function classifyArticleWithRules(
    title: string,
    description: string,
    link: string,
    source?: string,
    feedType?: FeedType
  ): Promise<{ isRelevant: boolean; category: string; score: number; tier?: 'A' | 'B' | 'C' }> {
    try {
          const rules = await loadRules();
          const text = keywordText(title, description, link);

      // 1. Check source overrides first (highest priority)
      const override = checkSourceOverride(source || '', link, rules);
          if (override) {
                  return {
                            isRelevant: true,
                            category: override.category,
                            score: override.score,
                            tier: 'A'
                  };
          }

      // 2. Check approved sources
      if (!isApprovedSource(source || '', link, rules.approvedSources)) {
              return {
                        isRelevant: false,
                        category: 'unapproved source',
                        score: 0
              };
      }

      // 3. Check exclusions
          if (hasExclusion(text, rules.keywords.exclusions || [])) {
                  return {
                            isRelevant: false,
                            category: 'excluded',
                            score: 0
                  };
          }

      // 3b. Check out-of-market regions (exclude if no target market mention)
      const hasOutOfMarket = OUT_OF_MARKET_KEYWORDS.some(kw => text.includes(kw.toLowerCase()));
      const hasTargetMarket = MARKET_KEYWORDS.some(kw => text.includes(kw.toLowerCase()));
      if (hasOutOfMarket && !hasTargetMarket) {
              return {
                        isRelevant: false,
                        category: 'out of market',
                        score: 0
              };
      }

      // 4. Calculate industrial focus
      const industrialScore = scoreKeywords(text, rules.keywords.industrial, 1.2);
          const creScore = scoreKeywords(text, rules.keywords.creIntent, 1.1);

      // 5. Score each category - ORDER MATTERS: more specific categories first
      let bestMatch = { category: 'not relevant', score: 0, tier: 'C' as const };

      // Check for availability signals FIRST (to exclude from transactions)
      const availabilityKeywords = ['for sale', 'for lease', 'available', 'listing', 'on the market', 'now available', 'space available'];
      const isAvailability = availabilityKeywords.some(kw => text.includes(kw));

      // PEOPLE NEWS - Check first for NAI, investor, brokerage mentions
      const peopleKeywords = [
          'appointed', 'named', 'joined', 'hired', 'promoted', 'executive', 'ceo', 'president',
          'taps', 'nabs', 'welcomes', 'adds', 'brings on', 'recruits', 'partner', 'vice president',
          'managing director', 'director', 'chairman', 'board', 'leadership', 'movers', 'shakers'
      ];
      const brokerageKeywords = ['nai', 'cbre', 'jll', 'cushman', 'colliers', 'newmark', 'marcus', 'millichap', 'sior', 'ccim'];
      const investorKeywords = ['investor', 'buys', 'buyer', 'acquires', 'sells', 'seller', 'portfolio'];

      const hasPeopleAction = peopleKeywords.some(kw => text.includes(kw));
      const hasBrokerageContext = brokerageKeywords.some(kw => text.includes(kw));
      const hasInvestorContext = investorKeywords.some(kw => text.includes(kw)) && !isAvailability;

      // NAI or investor mentions with action words → People News
      if ((hasBrokerageContext || hasInvestorContext) && hasPeopleAction) {
          bestMatch = { category: 'people', score: 8, tier: 'A' };
      }

      // TRANSACTIONS - Any article with SF/SQ feet (unless it's availability)
      const hasSizeInText = hasSizeSignals(text);
      const transactionKeywords = ['sells', 'sold', 'acquires', 'acquired', 'lease', 'leased', 'leases',
                                   'sale', 'transaction', 'closes on', 'closed deal', 'signs', 'signed',
                                   'deal', 'tenant', 'occupies', 'moves into', 'relocates'];
      const hasTransactionWord = transactionKeywords.some(kw => text.includes(kw));

      // Exclude non-real estate transactions
      const nonRealEstateSignals = ['stock', 'shares', 'software', 'technology', 'retail sales', 'consumer spending', 'revenue', 'earnings'];
      const hasNonRealEstate = nonRealEstateSignals.some(signal => text.includes(signal));

      // SF/SQ feet + transaction words (not availability) → Transactions
      if (!hasNonRealEstate && !isAvailability && bestMatch.category !== 'people') {
          if (hasSizeInText && hasTransactionWord) {
              const txScore = 9;
              bestMatch = { category: 'transactions', score: txScore, tier: 'A' };
          } else if (hasSizeInText && (industrialScore > 0 || creScore > 0)) {
              // Size signal with industrial/CRE context → likely a transaction
              bestMatch = { category: 'transactions', score: 7, tier: 'B' };
          } else if (hasTransactionWord && industrialScore > 0 && (hasPriceSignals(text) || hasSizeInText)) {
              const txScore = 6 + (hasPriceSignals(text) ? 2 : 0) + (hasSizeInText ? 2 : 0);
              bestMatch = { category: 'transactions', score: Math.min(txScore, 9), tier: txScore >= 8 ? 'A' : 'B' };
          }
      }

      // AVAILABILITIES (For Lease, For Sale) - only if not already categorized
      if (bestMatch.category === 'not relevant' && isAvailability && industrialScore > 0) {
          bestMatch = { category: 'availabilities', score: 7, tier: 'B' };
      }

      // RELEVANT ARTICLES (Macro + Industrial) - fallback for uncategorized
      if (bestMatch.category === 'not relevant' && industrialScore > 0 && creScore > 0) {
          const relevantScore = (industrialScore + creScore) / 2;
          bestMatch = { category: 'relevant', score: relevantScore, tier: 'A' };
      }

      // Final fallback for people news without brokerage context
      if (bestMatch.category === 'not relevant' && hasPeopleAction && (industrialScore > 0 || creScore > 0)) {
          bestMatch = { category: 'people', score: 6, tier: 'B' };
      }

      return {
              isRelevant: bestMatch.score > rules.scoring.defaultThreshold,
              category: bestMatch.category,
              score: bestMatch.score,
              tier: bestMatch.tier
      };
    } catch (error) {
          console.error('Error in rule engine classification:', error);
          // Fallback to basic scoring if rules fail to load
      return {
              isRelevant: false,
              category: 'error',
              score: 0
      };
    }
}

export default { classifyArticleWithRules, loadRules };
