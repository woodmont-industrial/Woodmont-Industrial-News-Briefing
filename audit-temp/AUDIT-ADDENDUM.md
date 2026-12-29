> Shared copy: some firm names, links and emails are replaced with labels such as [firm 1].

# Audit addendum: what the first report left out

Prepared by Claude, December 29, 2026. Production commit `3edcfdc`. Read this with `AUDIT-REPORT.md`, which is unchanged.
Read-only: no code, settings, workflows, PRs or emails were touched.

Labels: **Measured** (ran or counted), **Code** (read in code), **Judgment** (my read), **Constructed** (made-up test headline, not a real missed story).

## 1. What changes, and what doesn't

- **Unchanged:** the main problem is too few recent stories. AI is still not the main bottleneck.
- **New:** the AI is less consistent since mid-December. Reversals on unchanged stories rose from 5% to 17% after batch reviewing began (section 5).
- **New:** AI review is often incomplete on send mornings: 53% on Dec 28, 62% on Dec 21. I found no clearly good story lost to it.
- **New:** the deal reader uses the first size or price it finds. It can misjudge deals, though I found no in-market story lost to this.
- **New:** the repeat check can merge two different deals of similar size in the same town.
- **New:** both holiday Fridays lose the Week in Review.
- **Corrected:** the 21 HTML checks exist and pass. The first report could not find them.

## 2. Additional findings

| # | Finding | Priority | Evidence |
|---|---|---|---|
| A1 | No Week in Review on Dec 25 or Jan 1. The recap runs only on Fridays, holiday sends are blocked, and the file keeps five send days | P1 | Code: `email.ts:522`, `:1254`, `send-only.yml`. Dec 23, 24 and 29 emails contain no recap |
| A2 | Deal reader takes the first size and first price only, and misses "billion", "$68.5-million" and "one million-square-foot" | P2 | Constructed tests, section 4. `deal-threshold.ts:20` |
| A3 | Different deals can be merged as repeats | P1 | Constructed tests, section 4. `url-utils.ts` `crossDayRepeatConfirmed`, `dealEventsSameDeal` |
| A4 | AI verdicts flip on unchanged stories, more often since batching | P2 | Measured, section 5 |
| A11 | AI review is incomplete on some send mornings. Cerebras has returned a payment error (402) in nearly every build since Dec 15, so Groq carries the load and gets throttled | P2 | `editorial-review-history.csv`, section 5 |
| A5 | Public repo, unprotected `main`, secret scanning and Dependabot alerts off | P1 | Measured through the GitHub API |
| A6 | `axios` 1.13.2 and `nodemailer` 7.0.11 have high-severity advisories. The one critical advisory (`fast-xml-parser`) is only in a development package | P2 | `npm audit`, lockfile |
| A7 | The HTML safety test checks its own copy of the code and is not in CI | P2 | `tests/html-escape.test.mjs` |
| A8 | The weekly learning job does nothing: its feedback file is empty | P3 | Dec 25 run log |
| A9 | The AI on/off workflow edits only two disabled workflows | P3 | `toggle-ai-filtering.yml` |
| A10 | OpenAI and Gemini keys are stored but no workflow or `src` code on `main` uses them | P3 | Search of `main` |

## 3. Replay table with the missing columns

Last 14 sends. Fresh and older counts come from the replay output. **Repeats, non-stories, misplaced and off-topic are my hand labels, from headlines.**

| Consecutive runs | Stories | Fresh | Older | Repeats | Non-story pages | Misplaced | Off-topic | Added vs main | Lost vs main |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| Main | 74 | 51 | 23 | 4 | 4 | 3 | 1 | – | – |
| #106, #107, or both | 74 | 51 | 23 | 4 | 4 | 3 | 1 | 0 | 0 |
| #108 | 72 | 50 | 22 | 4 | 4 | 3 | 1 | 0 | 2 |
| #109, or #106 + #107 + #109 | 75 | 53 | 22 | 4 | 4 | 3 | 1 | 1 | 0 |
| #100 | 71 | 50 | 21 | 3 | 4 | 3 | 1 | 0 | 3 |
| #102 | 67 | 47 | 20 | 2 | 4 | 3 | 1 | 0 | 7 |
| My trial combination | 79 | 58 | 21 | **6** | 4 | 2 | 1 | 6 | 1 |

- **My combination adds two repeats** (Hillwood and the construction report). Its net gain is 5 stories, of which 2 are repeats. It is not ready to ship.
- **Non-story pages:** two Pennsylvania Industrial Development Authority pages, one "Latest News" page, one Traded company page.
- **Misplaced:** an office lease and a state grant in Transactions, and the Colliers assignment in People.
- **Repeats in main:** South Brunswick zoning, the two PIDA pages, Vineland, and probably one Middletown, PA warehouse sale under two headlines.
- **Off-market:** none seen in these 14 replays. The first report lists off-target items from the wider 30 sends.
- **Delivery score:** not applicable. A replay sends nothing.
- **Not separately replayed:** new sources (scenario I). No historical snapshots of them exist, so any backtest would be invented.

## 4. Transactions: deal types

**Last 30 sends (measured from headlines):**

| Type | Found | Outcome |
|---|---:|---|
| Sale-leaseback | 4 | 2 sent, 2 outside the region. None lost |
| Loans and refinancing | 11 | 5 sent (2 in this period, 3 before it). 3 were classed as transactions, although no property was sold |
| Portfolio | 21 | 8 sent (1 in this period, 7 before it); the rest were out of region, too old, or repeats |
| Several leases in one story | 3 | All sent |
| "Undisclosed" price | 0 | No example in the period |

**Constructed tests on production code: 22 deal types.** What went wrong:

| Situation | Result | Should be |
|---|---|---|
| "$1.2 billion" or "$1.2B" portfolio | Kept out of Transactions; can still run in Relevant | Transactions |
| "$68.5-million" warehouse sale | Dropped entirely | Transactions |
| "Bought for $8 million in 2015 sells for $52 million" | Dropped entirely | Transactions |
| Leases of 9,000 and 210,000 SF, small one first | Dropped entirely | Transactions |
| Portfolio listing 40,000, 90,000 and 110,000 SF | Kept out of Transactions; can still run in Relevant | Transactions |
| "One million-square-foot" warehouse | Kept out of Transactions; can still run in Relevant | Transactions |
| 12,000 SF lease in a 600,000 SF building, building named first | **Accepted as large** | Below the size rule |
| $45M loan on a 30,000 SF building | Accepted as a deal | A business choice: is financing a transaction? |
| $100M company takeover that mentions a warehouse | Accepted as a deal | Not a property sale (#56 covers this) |
| Sale-leaseback with no figures | Dropped entirely | Relevant |

These are possible failures, not observed losses. I scanned the headlines of all 775 pool stories: 10 transaction headlines were misread, mostly billion-dollar national deals. None was an NJ, PA or FL property deal lost for that reason. "Dropped entirely" can also depend on the headline's wording, not only the number.

**Different deals wrongly merged (constructed):**
- Two [firm 1] leases in one Edison park, 100,000 and 101,000 SF, with different tenants.
- Two Edison warehouses of 100,000 and 100,500 SF with different buyers.

**Correctly kept apart:** same broker in two towns; same broker and town with different sizes.

**Real repeats on current code:** Kraken and CoreWeave are now caught. In the consecutive replay of `main`, four got through: Vineland, the two PIDA pages, South Brunswick, and probably Middletown. Hillwood repeats only in my trial combination, because `main` never sends either version.

## 5. AI decisions

- **Staleness is not a problem.** Saved decisions expire after 48 hours (`editorial-cache.ts`). On Dec 29, 214 of 218 were under 3 days old. No story's text changed while its old decision was kept.
- **Consistency got worse in mid-December.** For stories whose title, text, rule version and model had not changed:

| Period | Repeat reviews | Reversed | Rate |
|---|---:|---:|---:|
| Nov 19 to Dec 15 | 611 | 29 | 5% |
| Dec 16 to Dec 29 | 767 | 129 | 17% |

  Batch reviewing (#89) merged on Dec 15, so it is the likely cause. That is not proven: #96 also changed the filter code on Dec 16, and in a batch the model sees other stories too. In all, 98 stories were affected. I found 17 pairs where near-identical headlines got opposite answers; a few pairs are different stories.
- **Did it cost stories?** 34 reversed stories were blocked by the AI on some morning and never sent. I read all 34 headlines and found none that clearly should have run. Most were out of region, opinion, or below the size rule.
- **Some reasons are plainly wrong:** it placed Port Elizabeth, NJ in South Africa, and said Lake County is not in Florida.
- **Completeness is a capacity problem.** Coverage in the send-morning build: Dec 17 85%, Dec 18 100%, Dec 21 62%, Dec 22 95%, Dec 23 86%, Dec 24 95.5%, Dec 28 53%, Dec 29 100%. Both Mondays were the lowest, because decisions expire after 48 hours and the weekend clears them.
- **What that cost:** three or four Relevant stories a day were blocked for having no decision. I read them all; most were data-center bans or older opinion pieces. An unreviewed story can still enter the other sections, so the larger risk is a weak story getting in.
- **Fix:** first test single against batch review on the same stories. Then keep decisions longer than 48 hours so Mondays start covered, and either fund Cerebras or remove it. Switching models is still not justified.
- **Not tested:** other models, including Kimi. That needs paid or live calls and your approval. I also did not repeat the publisher-lookup experiment.

## 6. Sources

Full table: `source-performance-30-sends.csv` (fetch success, raw and kept per run, unique stories, fresh, sent, last sent, sections).

- **97 of 209 feeds were never credited with a pool story, and 153 never with a sent one,** across 30 sends. Do not use this as a removal list: a story is credited only to the first feed that found it.
- **Google News feeds** mostly succeeded in 27 or 28 of 30 builds, failing together. They are one point of failure.
- **LoopNet** supplied the most pool stories of any feed (118) and only 4 sent.

| Source you named | Last 30 sends |
|---|---|
| NAIOP | 1 sent, through Google News. The NAIOP blog feed loads but kept nothing |
| Traded | 1 sent (a company page, not a story). Direct access is blocked by a captcha |
| CityFeet | Not a feed. Used only as evidence for two listings on Dec 14 |
| Planning and zoning | NJ search: 4 sent. PA hearings: 1. PA zoning: 0. FL zoning: 0 |
| Economic development | 1 sent (NJ search) |
| REITs and developers | [firm 1] investor feed: 0 sent. REIT searches: 1 |

**Municipal gap (found by hand, not automatic):** a web search showed a [Nutley warehouse application moved to January 6](https://nutleynjgovthruline.substack.com/p/washington-avenue-warehouse-waits-160) and a [Woodbridge warehouse or fleet building hearing](https://www.noticeregistry.com/new-jersey/notice/public-hearing-woodbridge-1750937). Neither is in the pool. I read search results only, and have not checked those sites' access rules.

**Limits:** stories are credited to the search that found them first. GlobeSt, CRE Daily, CoStar, Commercial Search and Commercial Observer stories are credited to a separate name or the author, so their scraper or feed rows wrongly show zero. Use the first report's source table for those. Duplicate rate per source is not recorded.

## 7. Availabilities: dates and current rules

- **Automatically recovered:** two listings, Bayonne (270,000 SF) and Secaucus (37,838 SF), rechecked daily from Dec 15 to Dec 22.
- **Added in code, not automatic:** Clifton (15,360 SF) and Haskell (2,700 SF), both stamped Dec 14 through #84. Clifton ran on Dec 15 and should not count as automatic recovery.
- **How old can a check be?** Production accepts one up to 7 days old. The one-day limit in the first report applies only to #107.
- **Correction to the first report:** it said no past build had saved listings. Builds did save these two; the statement should be limited to #107's own listing data.
- **Dates:** production keeps the publication and last-verified dates. It does not store a first-seen date or a current status.

## 8. Size rules the newsletter uses today

- **Transactions:** at least 50,000 SF or at least $10M (`deal-threshold.ts:8`).
- **Availabilities:** more than 15,000 SF. Exactly 15,000 is already rejected (`newsletter-filters.ts`, `applyAvailabilityFilter`).
- **"More than" or "at least" 15,000 SF:** only one story in the 30-send pool states exactly 15,000 SF, the STRO lease. Either answer changes one story.

## 9. Recommendations in the format you asked for

| Fix | Problem and evidence | Root cause | Expected effect | Risk | Effort | How to verify |
|---|---|---|---|---|---|---|
| **P0** Second scheduler | GitHub's backup landed in time on 1 of 36 weekdays | One outside scheduler | No missed day if one fails | Low; sent-today check | Small, plus account | Offline gate tests, then one supervised morning |
| **P0** Remove two older send workflows | One is active with no sent-today check | Left over from the old design | Removes a double-send path | Very low | Very small | List workflows able to send |
| **P0** No email resend after an unclear result | Any webhook error triggers SMTP | Timeout treated as failure | No duplicate email | Unclear failures need a person | Small | Accept-then-timeout test gives zero SMTP calls |
| **P0** "Sending" marker | Crash after delivery leaves no record | State saved after sending | Closes that gap | Crash needs manual release | Medium | Marker without confirmation holds the send |
| **P1** Holiday recap | A1 | Fixed to Friday | Recap runs on the week's last send day | Low | Small | Tests for Dec 24, Dec 31 and a normal Friday |
| **P1** Repo protection | A5 | Settings never turned on | Alerts and safer merges | Could block the bot's own commits to `main` if set too strictly | Small | Test bot commits before enforcing |
| **P2** Deal reader | A2 | First number wins | Correct section and size | Could accept building size | Medium | The 22 tests plus a 30-send replay |
| **P1** Repeat check | A3, and 12 repeats in 30 sends | Size and town treated as proof | Fewer repeats, fewer wrong merges | Rules pull in opposite directions | Medium | The 12 pairs in section 4 plus all pairs in 30 sends |
| **P1** People, CoStar, place names | First report, C and N2 | Narrow patterns | About 3 new non-repeat stories in 14 sends | Low | Small | Replay with named gains and losses |
| **P1** Recent-only searches | 180 of 183 have no date limit | Search design | More recent stories; amount unknown | Fewer results | Small | Live build with no send |
| **P1** Second listing source | 24 of 30 sends had no listing | One broker site | Up to 6 points on empty days | Needs permission check | Medium | Live build with no send |
| **P2** Steadier, complete AI review | A4, A11 | Batching (likely), 48-hour expiry, one working provider | Same story, same answer; Mondays covered | A wrong answer lasts longer | Small to medium | Single-against-batch test; coverage on two Mondays |
| **P2** Package updates, real HTML test | A6, A7 | No alerts; copied test code | Known warnings cleared | `nodemailer` is a major update | Small | Full test run, SMTP stub |
| **P3** Remove dead jobs and keys | A8 to A10 | Leftovers | Less to maintain | Very low | Very small | Workflow and key search |

## 10. Still not verified

- Power Automate, Outlook delivery, SMTP login and cron-job.org settings. You would need to check or share those.
- Whether new sources load from GitHub. That needs an approved test build with no send.
- Full-article accuracy of summaries. I checked only the numbers in 161 summaries: no confirmed errors, a few untraced.
- Whether batching caused the AI reversals. That needs approved AI calls.
- Whether the Middletown stories are the same sale.

## 11. Your brief, section by section

| Section | Status |
|---|---|
| 1 to 3. Context, bottleneck, Dec 29 | Done (report sections 1, 4, 6) |
| 4. ChatGPT's ten findings | Done (report section 2). Findings F, G, I and J have fixes but no written regression test |
| 5. Open PRs | Done (report section 9) |
| 6. ChatGPT's replay | Done, reproduced (report section 7) |
| 7. Jacob's rules | Done (report section 14, addendum section 8). His answers are still needed |
| 8. Sources | Mostly done. Regional yield is approximate; duplicate rate per source is not recorded |
| 9. Availabilities | Mostly done. Why Team Resources is down is still unknown |
| 10. Transactions | Done (addendum section 4) |
| 11. AI | Mostly done. No model comparison, because that needs live calls |
| 12. Replays | Done, except new sources: no historical copies exist |
| 13. Engineering | Mostly done. Outside services can't be checked from here |
| 14. Scoring | Done (report section 12) |
| 15 and 16. Deliverable and success criteria | Delivered across both files. The success criteria are **not met**: they need the fixes |
