> Shared copy: some firm names, links and emails are replaced with labels such as [firm 1].

# Woodmont Industrial News Briefing: independent audit

Prepared by Claude, December 29, 2026. Production commit audited: `3edcfdc` (still the current `main`).
Read-only: nothing was merged, pushed, triggered, emailed or changed in production.

**How to read the evidence labels**
- **Measured**: I ran it or counted it from production data.
- **Code**: confirmed by reading the code; not seen happening in production.
- **Judgment**: my editorial read.
- **Estimate**: arithmetic or simulation, not something that happened.

---

## 1. Executive summary

**The main bottleneck is supply reaching the pool, not over-filtering.** On December 29, every unsent story that passed the current rules was sent. Nothing eligible was left behind (measured).

Five things matter most:

1. **The "14,005 articles" figure is mostly old news.** Of 2,061 "new" items after dedupe, 2,048 were deleted for being over 31 days old. Thirteen were left and seven survived. Only 3 of 183 Google News searches limit results to recent stories.
2. **83% of sent stories come through Google News.** The direct Real Estate NJ, NJBIZ, ROI-NJ, Connect CRE and Lehigh Valley Business feeds are switched off. One Google outage empties the newsletter, which has already happened on two sends.
3. **Real stories are lost to small, fixable rule errors.** Examples: a $71M Jacksonville warehouse sale was rejected because the code doesn't recognise "Jax" or "Cecil Commerce Center". An Orlando warehouse purchase was suppressed as a repeat because CoStar headlines begin with "News |".
4. **The score misses real problems.** I count 12 repeats among the 167 stories sent in the last 30 sends. The scorer penalised one.
5. **GitHub's own backup schedule does not work as a backup.** It landed inside the send window on 1 of 36 weekdays. If cron-job.org fails, nothing dependable sends the email.

**What the evidence supports:** the code fixes are worth doing for accuracy, but add only about 5 stories per 14 sends and 1.3 points. A dependable B needs new supply, especially Availabilities. One verified listing on each empty day is worth about 2 to 3.5 more points on average.

**Bottleneck ranking (A to J in the request)**

| Rank | Cause | Evidence |
|---|---|---|
| 1 | A/B. Source coverage and acquisition | 13 recent items from 2,061; Availabilities depend on listing headlines with no size |
| 2 | F. Missing article detail | 86 of 87 listings rejected by the Availabilities rules had no size in the headline |
| 3 | D. Classification and place names | About 8 in-market stories lost in 30 sends |
| 4 | I. Scoring | 12 repeats sent, 1 penalised |
| 5 | E. Deduplication, both directions | 12 repeats got through; 1 confirmed wrongly suppressed |
| 6 | G. AI decisions | 100% coverage; few wrong rejections; wrong approvals mostly caught by the rules |
| 7 | C/H. Excess filtering, ranking | No eligible story left out on Dec 29; 7 distinct events in 30 sends, 4 of them one roundup |

**How much was the holidays?** Partly. Stories under 72 hours old: 10 on Dec 29, against 21 to 39 on Dec 17 to 24. But Dec 1, 7 and 8 were also only 7 to 9. The normal baseline is thin; the holiday week exposed it.

---

## 2. ChatGPT's findings, checked one by one

| | Finding | Verdict | Severity | Confidence |
|---|---|---|---|---|
| A | Webhook timeout, then SMTP, could send twice | **Confirmed (code)**, never observed | P0 | High |
| B | Email sent before sent-state is saved | **Confirmed (code)**, narrow window | P0 | High |
| C | "Colliers International hired" read as a person | **Confirmed; wider than reported** | P1 | High |
| D | Two people summarised as one | **Partly confirmed** | P1 | Medium |
| E | NAI Hanson wrongly penalised | **Confirmed; costs about 9 points, not 3** | P1 | High |
| F | Coverage says "ok" with zero articles | **Confirmed in the function; partly guarded** | P1 | High |
| G | Watchdog sends penalised as manual | **Confirmed, with a real case** | P2 | High |
| H | Older send workflows bypass safeguards | **Confirmed; one is still active** | P0 | High |
| I | Friday recap can include unsent articles | **Confirmed but rare; the opposite is more common** | P2 | High |
| J | "Rich supply" is misleading | **Confirmed; also affects the score** | P2 | High |

### A. Duplicate delivery
- **Where:** `src/server/email.ts:116` (webhook call), `:182` (SMTP fallback).
- **Evidence:** any thrown error or non-2xx response falls through to SMTP. All four SMTP secrets exist, so the path is live. The webhook call sets no timeout of its own.
- **Reproduce:** offline, stub the webhook to accept the request and then throw; SMTP runs.
- **Impact:** the department gets two copies.
- **Fix:** treat only a clear rejection (such as 401 or 404) or a failure to connect as safe for SMTP. Treat timeouts, dropped connections and 5xx as "unknown": do not resend, and alert. Send an edition ID so the Power Automate flow can refuse repeats.
- **Regression test:** accept-then-timeout must produce zero SMTP calls.
- **Cannot verify from here:** whether the Power Automate flow already refuses repeats, or whether the SMTP login still works.

### B. Sent-state saved after delivery
- **Where:** `src/server/email.ts:1920`, then `.github/scripts/commit-send-state.sh`.
- **Evidence:** the save step is well built: 5 attempts, safe merging, and a visible failure. All 32 of its tests pass. The gap is a runner crash, or five failed pushes, after the email is accepted. The 9:00 backup would then send again.
- **Fix:** save a "sending" marker for the day before delivery. If a marker exists without a confirmation, hold and alert.
- **Trade-off:** a crash before delivery then needs a person to release the send.
- **Regression test:** marker present and no confirmation means the backup holds.

### C. Company assignment shown as People news
- **Where:** `src/server/newsletter-filters.ts:727` and `:734`; also `:695` (`hasPersonRoleSignal`).
- **Reproduced:** "Colliers International hired…" is accepted. "Colliers hired" and "Colliers Group hired" are not recognised as moves.
- **What ChatGPT missed:** fixing the surname rule alone is not enough. Any headline containing "hired" or "tapped" plus an industrial word passes another path. "Newmark Associates tapped to market industrial park in Edison, NJ" passes the People filter and final gate even though the surname rule rejects it. "Cushman & Wakefield hired to lease Newark warehouse" passes both ways.
- **Fix:** a shared check for a firm hired to market, lease, sell or manage a property, applied to every People path.
- **Regression test:** the eight headlines I used, including two real people who must still pass.

### D. NAI Hanson summary
- **Evidence:** the feed carried only the headline, so the AI had nothing else to go on and wrote "promoted Avanzato, Todd".
- **Two people:** earlier coverage names both [Jordan Avanzato](https://re-nj.com/investment-sales-broker-avanzato-joins-nai-hanson-as-part-of-new-institutional-services-team/) and [Christopher Todd](https://re-nj.com/nai-hanson-promotes-todd-to-managing-director-institutional-services/) at the firm.
- **Not verified:** I found no open source confirming this specific promotion.
- **Fix:** when only a headline is available, print the headline and no generated sentence.

### E. People penalty
- **Where:** `src/server/newsletter-diagnostics.ts:311` and `:506`.
- **Evidence:** the story lost 3 points as "weak" and also scored zero for region, because the scorer ignores the publisher name. That cost another 6.25 of 25 regional points. Colliers, the wrong story, received full regional credit from the word "Pittsburgh".
- **Pattern:** the [firm 4] appointment on Dec 17 was penalised the same way.
- **Fix:** let the scorer accept a story that already passed the regional People check.

### F. Coverage health
- **Where:** `src/feeds/feed-coverage.ts:62`.
- **Reproduced:** an empty result list is "ok", and so is a successful feed with no articles.
- **What already protects us:** the send is held when most feeds *fail*, or when the build receipt is missing. Neither checks for feeds that succeed but return nothing.
- **Real exposure on Dec 29:** one feed returned zero items, so it did not matter that day.
- **Fix:** mark coverage degraded if there are no sources, or if total fetched items fall below about half of the recent median.

### G. Watchdog penalty
- **Where:** `src/server/email.ts:1861`; the watchdog dispatch is at `newsletter-watchdog.yml:141`.
- **Real case:** the watchdog's 00:09 UTC send on November 24 got delivery score 85: 10 for lateness and 5 for "manual". The 5 was wrong.
- **Effect:** delivery score only; the content grade is unaffected.
- **Fix:** pass a "recovery" flag from the workflow.

### H. Older send workflows
| Workflow | State | Shared lock | Sent-today check | Freshness check |
|---|---|---|---|---|
| Send: Newsletter Only | Active, normal path | Yes | Yes | Yes |
| **Send Newsletter (Work - Weekly)** | **Active, manual button** | **No** | **No** | **No** |
| Send Newsletter (Work) | Disabled | No | Only its own runs, last 2 hours | No |

One click on the weekly workflow emails the department, even if the day's email already went out. **Fix:** delete both files.

### I. Friday recap
- **Where:** `src/server/email.ts:1929`; `send-only.yml:352`.
- **Evidence:** I compared the recap file with the archived email for 31 sends. One story suppressed as a duplicate got into the recap file (November 19).
- **What ChatGPT missed:** the reverse is more common. **Nine stories that were sent never reached the recap file**, across six days (Nov 23, 26, 27, Dec 3, 9, 10). The step looks stories up only in `feed.json`, so stories added from the reserve pool are lost.
- **Fix:** build the recap file from the rendered edition.

### J. "Rich" supply
- **Where:** `src/server/newsletter-diagnostics.ts:422`.
- **Evidence:** the label counts a 30-day pool plus reserves. Dec 29 showed 71 Availabilities candidates; none could be used.
- **It affects the score:** an empty section gets half credit when that count is zero and none when it isn't. Seventy-one unusable listings therefore cost 3 points.
- **Fix:** report three numbers: fresh, eligible and sent. Keep the old one for trend only.

---

## 3. Issues ChatGPT missed

| # | Issue | Severity | Evidence |
|---|---|---|---|
| N1 | **GitHub's backup schedule does not work.** The send schedule landed in the 8:15 to noon window on 1 of 36 weekdays. Recent runs arrive between 1 PM and 11 PM. None of the last 12 watchdog or build runs were in time. | **P0** | Measured from run history |
| N2 | **CoStar's "News \|" prefix is read as a company name.** One sent CoStar warehouse story blocks other CoStar stories of the same type in that state for 60 days. The markers are live now for FL (Nov 25) and NJ (Dec 18). | **P1** | `url-utils.ts:761`, `:943`. Suppressed the Orlando tire-distributor purchase on Dec 28 to 29 |
| N3 | **Repeats reach readers and are not scored.** 12 in 30 sends; 1 penalised. | **P1** | List below |
| N4 | **Searches return old stories.** 180 of 183 Google News searches have no date limit, and 80 return exactly 100 results. | **P1** | Dec 29 build log |
| N5 | **Dedupe runs before the age cut-off.** An expired story can suppress a new one. The build logged 149 "same deal" removals. | P2 | Code: `static.ts:943` before `:1084`. Stories lost: not measurable, dates are not logged |
| N6 | **National industrial reports are lost** if classed as a transaction, because that section requires a local place. | P2 | "Industrial Construction Rebounds…", two reports |
| N7 | **The type check in CI always passes.** Main has about 92 existing errors. | P2 | `ci.yml:29` ends in `\|\| echo` |
| N8 | **A status update rewrites the last commit on `main` with a force push.** Protected against most races, but unnecessary. | P2 | `send-only.yml:385` |
| N9 | **The Colliers scraper has failed in all 78 builds checked.** | P3 | Feed health history |
| N10 | **Google News disallows automated access in its robots file**, and it carries 83% of sent stories. | Decision | See section 14 |

**The 12 repeats readers received (judgment, from headlines)**

| Story | Sent |
|---|---|
| [firm 2] / PGIM campus | Nov 13, Nov 18 |
| [firm 1] / Fluidstack, $163M | Nov 27, Nov 30, Dec 16 (2 repeats) |
| South Brunswick warehouse zone order | Dec 1, Dec 9 |
| Branchburg, 58,000 SF, $12.5M | Dec 4, Dec 7 |
| CoreWeave Florida data center | Dec 11, Dec 14 |
| Pembroke Pines, $74M | Dec 11, Dec 14 (probable: same price, different headline) |
| Kraken factory | Dec 17, Dec 18, Dec 23 (2 repeats) |
| Pennsylvania Industrial Development Authority | Twice on Dec 21 |
| Vineland, Vantage Commercial | Dec 21, Dec 22 (probable) |
| Belay / Birtcher Clearwater | Dec 23, Dec 24 |

Some have since been fixed on `main`, such as Belay and Branchburg.

**Off-target items that also ran (judgment):** a $71M Naples *mansion* in Transactions (Nov 23), an Ohio facility (Nov 20), a music distributor (Dec 3), a residential community (Dec 10), a Farmingdale site reported by Newsday (Dec 14), and four index or landing pages such as "Latest News" (Nov 23, Dec 21, Dec 28). The scorer recorded no off-target penalty in this period. The residential and music cases already have fixes.

---

## 4. Why sections are empty

Share of the last 30 sends that were empty, and what stopped the candidates:

| Section | Empty | Main cause |
|---|---|---|
| Availabilities | 24 of 30 | Listings arrive as Google News headlines with only an address. 86 of 87 rule rejections were LoopNet items; 86 had no size. LoopNet blocks page access, so the size can't be added. |
| People | 23 of 30 | Very little supply. Only 14 other People items appeared in 30 sends, mostly out-of-market logistics hires. |
| Transactions | 5 of 30 | Usually filled, but thinly. Misses come from place names and missing sizes. |

**Dec 29 specifically**
- Availabilities: 22 regional candidates. 21 had no usable size and 1 was under the size floor.
- Transactions: only 3 regional candidates were left. All were small or unsized leases, two of them the same Union Township lease.

---

## 5. Source performance

Last 30 sends, 167 daily stories.

| Source | Sent stories | Note |
|---|---|---|
| Google News (183 searches) | 138 (83%) | All 6 Availabilities, 32 of 38 Transactions |
| Bisnow direct | 8 | Healthy |
| GlobeSt scraper | 5 | Relevant only |
| Commercial Observer | 4 | Healthy |
| CRE Daily, Area Development | 3 each | Relevant only |
| CommercialSearch | 2 | |
| Commercial Cafe | 1 | |
| CoStar, Cushman, AP, CBRE, LVB scrapers | 0 | Load successfully, contribute nothing |
| Colliers scraper | 0 | Fails every time |

- **Top publishers behind Google News:** Real Estate NJ (23 stories, 5 of 8 People), The Business Journals (12), CoStar and Bisnow (8 each).
- **Unproductive searches:** 74 Google News searches were never credited with a single pool item.
- **Outages:** Google News failed almost completely in builds on Nov 28, Nov 29, Dec 4, Dec 9 and Dec 16. The Dec 4 and Dec 9 sends used that data, and both graded D.
- **Not computable:** regional yield and duplicate rate per source. The diagnostics record zeros for those fields.

**Tested new sources.** All loaded from this PC, and their robots files allow the path. None has been tested from GitHub, which some publishers block.

| Source | Helps | Real example not in our data |
|---|---|---|
| [MAREJ feed](https://www.marejournal.com/blog-feed.xml) | Transactions, People | Randolph NJ industrial sale, $30.9M, 165,380 SF (Dec 8) |
| [NAI Summit feed](https://www.naisummit.com/feed/) | Transactions (PA) | Allentown industrial lease (Dec 11) |
| [Link Logistics listings](link-removed) | **Availabilities** | 400 Cabot Dr, Hamilton NJ, 396,510 SF; 12400 Presidents Ct, Jacksonville, 400,000 SF |
| [Jacksonville Daily Record](https://www.jaxdailyrecord.com/rss/headlines/) | Relevant, Transactions (FL) | Cecil Commerce Center plans (Dec 28) |
| [Lee & Associates Eastern PA](https://www.lee-associates.com/easternpa/) | People (PA) | New COO and managing director (Dec 1) |
| [Lehigh Valley Economic Development](https://www.lehighvalley.org/news/) | Relevant (PA) | Industrial construction report (December) |

These examples were found by hand. They are not automatic recoveries.

---

## 6. The Dec 29 funnel

These counts are **not one sequence**. 14,005 and 5,063 are per-feed totals with heavy overlap. 314 is ordinary carry-over from the previous build. 214 is a subset of the final 321.

| Step (main pass, 201 RSS feeds) | Left | Removed |
|---|---:|---:|
| Fetched | 13,905 | |
| Passed the first classifier | 4,963 | 8,942 |
| Valid links | 4,945 | 18 |
| Passed content rules | 3,887 | 1,058 |
| Passed AI and region checks | 3,679 | 208 |
| Not already in the pool | 2,061 | 1,618 |
| **Under 31 days old** | **13** | **2,048** |
| Kept in the final pool | 7 | 6 across the whole pool |

The other 100 of the 14,005 came from scrapers, whose 3 accepted items were all duplicates. "201 successful" means the feeds answered, not that they had anything new.

**From the 321-story pool to 4 sent**

| Reason | Stories |
|---|---:|
| Older than the lookback (14 days; People 30) | 119 |
| Already sent, by ID | 92 |
| Outside NJ/PA/FL | 26 |
| AI rejected (28) or not reviewed (3) | 31 |
| Listing rule: no size or not a real listing | 21 |
| Matched as a repeat | 15 |
| Final check: no local place or not industrial | 8 |
| Below the size threshold | 4 |
| Excluded category | 1 |
| **Sent** | **4** |
| Eligible but not chosen | **0** |

**AI rejections looked at by hand:** of those shown over 30 sends, 26 were anti-data-center stories, 16 were out of region, 6 were job ads and 27 were other. I found few that should have run. The AI is not the bottleneck, and I do not recommend changing models. On Dec 29 it covered 214 of 214 stories, 210 from cache, despite the Groq 429 and Cerebras 402.

---

## 7. Replay results, last 14 sends (Dec 9 to 29)

**Method:** each day's real saved inputs and time, with the network blocked. Independent runs use the real sent history. Consecutive runs carry forward each version's own history. Inputs existed for all 14 dates.

**Fidelity warning:** only 4 of 14 replays on today's `main` reproduce the exact sent stories (Dec 9, 11, 28, 29), mainly because the code has changed since. The others are what today's code *would* have sent.

**As actually sent:** 84 stories, average 72.3, 2 editions at B or better.

| Version (independent runs) | Stories | Rel | Trans | Avail | People | Empty sections | Score | Editorial |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| Current main | 92 | 62 | 17 | 5 | 8 | 21 | 73.6 | 74.1 |
| #106 alone | 92 | 62 | 17 | 5 | 8 | 21 | 73.6 | 74.1 |
| #107 alone | 92 | 62 | 17 | 5 | 8 | 21 | 73.6 | 74.1 |
| #108 alone | 89 | 59 | 17 | 5 | 8 | 21 | 73.4 | 73.9 |
| #109 alone | 96 | 66 | 17 | 5 | 8 | 21 | 74.0 | 74.6 |
| #106 + #107 | 92 | 62 | 17 | 5 | 8 | 21 | 73.6 | 74.1 |
| #106 + #107 + #109 | 96 | 66 | 17 | 5 | 8 | 21 | 74.0 | 74.6 |
| My combination | 105 | 69 | 24 | 5 | 7 | 20 | 74.0 | 74.9 |

| Version (consecutive runs) | Stories | Rel | Trans | Avail | People | Empty sections | Score |
|---|---:|---:|---:|---:|---:|---:|---:|
| Current main | 74 | 49 | 14 | 5 | 6 | 24 | 72.1 |
| #106 + #107 + #109 | 75 | 50 | 14 | 5 | 6 | 24 | 72.6 |
| My combination | 79 | 54 | 15 | 5 | 5 | 24 | 73.4 |

**Trust the consecutive table for real gains.** Independent runs count the same recovered story on several days.

**My combination** is #106 + #107 + #109 plus five small trial fixes: the CoStar prefix, four place names, the People assignment rule, national reports, and one same-deal rule. All of its test files pass, apart from one that needed a data file missing from the first copy. **It is a simulation, not finished code.**

**Its flaws, so far:**
- Hillwood ran on Dec 18 and again on Dec 21 under another headline. The construction report also ran twice (Dec 23 and 24). The duplicate rule needs to work across days.
- It does not reduce empty sections. Only new supply does that.

**#107 cannot be judged from history.** No past build had saved listings, so its results match main by design.

**Dec 29, checking ChatGPT's replay:** all of its numbers reproduce: 4 stories at 64 on main, 4 at 64 with #106 + #107, 5 at 66 with #109 added. One difference: with git's normal merge, #109 combined with #106 and #107 with **no conflict or adjustment**.

**Correction to my earlier message:** the 69 and 73 I gave for Dec 29 assumed a listing I had verified on Dec 24. With real Dec 29 conditions, the results are **64 and 66**. My "77 for Monday" also assumed #107 was merged and the broker site was up. Neither was true, and Monday scored 70.

---

## 8. Missed stories that can be recovered

| Story | Published | Why it was missed | Fix |
|---|---|---|---|
| [Hillwood sells 615,718 SF Cecil Commerce Center building, Jacksonville, $71.25M](https://www.connectcre.com/stories/hillwood-spins-off-615k-sf-jax-warehouse/) | Dec 17 to 18 | "Jax" and "Cecil" not recognised | Automatic in simulation |
| Tire distributor buys Orlando-area warehouse (CoStar) | Dec 28 | Wrongly matched as a repeat | Automatic in simulation |
| Industrial construction starts, 363M to 400M SF | Dec 22 to 23 | National report classed as a deal | Automatic in simulation |
| Mapletree logistics facility, Manalapan NJ (ROI-NJ) | Nov 17 | Town not recognised | Another version was sent Nov 18 |
| VeeCor 6M SF industrial park, Daytona Beach (Connect CRE) | Nov 10 | Town not recognised | Automatic, but too old now |
| Philadelphia Bellwether District build-to-suit | Nov 12 | Place not recognised | Needs a place-name fix |
| VanTrust 1M SF Sunbridge site, Orlando | Dec 10 | Size written in words | Needs a size-reading fix |
| [P5 Infra buys Hudson Tank Terminals, Port Newark](https://njbiz.com/p5-infra-acquires-hudson-tank-terminals-port-newark/) | Dec 28 | Never collected; NJBIZ feed is off | Source access |
| [Leiters Health $49M plant, Buena Vista Twp NJ](https://njbiz.com/leiters-health-nj-pharmaceutical-manufacturing-plant/) | Dec 28 | Never collected | Source access |

"Another version" and "too old" mean the fix would not add a new story today.

### The STRO lease (15,000 SF, Union Township)
- **Path:** it is classed as a transaction, fails the Transactions size rule, then is offered to Relevant. On main it stops there, because "inks a lease" is not recognised as a completed deal. #109 adds that wording, so it enters Relevant.
- **Verdict:** a deliberate design choice in #109, not a defect. It does let deals that fail the size rule appear in another section.
- **Threshold:** under "more than 15,000 SF" it fails; under "15,000 SF or more" it passes. This is the only story in the 14 sends that turns on that boundary.
- **Needs Jacob's answer.**

### Team Resources
- **Status:** matched in builds from Dec 15 to 22, reachable with no matches on Dec 23 and 24, and unavailable in builds since Dec 26. From here the name resolves, but the connection times out.
- **Broken, blocked or temporary?** Unknown. It fails from both GitHub and this PC, which suggests the site itself. A few more days will tell.
- **Dates and sizes:** the #107 code uses available space rather than building size, labels the date it verified, never invents a publication date, and rejects a check older than one day.
- **Does #107 solve the problem?** Only while that one site is up. It needs a second source; Link Logistics is the best candidate.

---

## 9. Open pull requests

All 18 are still open. "Clean" means git can merge it into today's `main` without a conflict.

**None of the 14 older PRs should be merged as it stands.**

| PR | Merges? | Disposition | Why |
|---|---|---|---|
| **#107** | Clean | **Merge after review** | Correct and safe, but does nothing while Team Resources is down |
| **#106** | Clean | **Merge after review** | Monitoring only. Identical results across 14 replays |
| **#108** (mine) | Clean | **Hold for Jacob** | Removes small out-of-threshold deals. Conflicts with #109 |
| **#109** | Clean | **Hold for Jacob** | Gains 1 story in 14 consecutive sends. Lets sub-threshold deals into Relevant |
| **#100** (mine) | Clean | **Harmful; close** | Blocks a $14M sale of a small building and an 80,000 SF lease. Fixed by #108 |
| **#102** | Clean | **Harmful as written; needs Jacob** | Treats Homestead and "South Florida" as national and blocks valid sales. Loses 7 stories in 14 sends and leaves Dec 24 empty |
| **#83** | Clean | Valuable, optional | Finds missed stories; touches no send path. Conflicts with #106 |
| **#79** | Conflict | Rebuild | Still needed: "leases totaling 93,000 SF" passes even when every stated lease is small |
| **#62** | Conflict | Rebuild | Still needed: finds deal sizes for headline-only stories. Adds Google News calls |
| **#57** | Conflict | Rebuild | Still needed: main repeats 3 of its 4 construction test pairs |
| **#56** | Conflict | Rebuild | Still needed: a company acquisition that mentions a factory still passes as a Transaction |
| **#73** | Conflict | Take the leftovers | Mostly on main. Still missing: 7-day limits on RE-NJ searches, "shallow-bay" deals, and Ohio's "Miami Valley" read as Florida |
| **#39** | Conflict | Take pieces | "$68.5-million" is misread, a one-line fix. Some duplicate matching is useful |
| **#36** | Conflict | Take pieces | Main reads names such as "Elizabeth Chen" as places |
| **#38** | Conflict | Superseded; close | All 7 of its wanted hires already pass the build step |
| **#94** | Conflict | Superseded; close | Replaced by #96 |
| **#93** | Conflict | Superseded; close | Replaced by #95, which is stricter |
| **#60** | Conflict | Superseded; close | Replaced by #76 |

**Safe sequence**
1. #107, then #106. They merge together cleanly; the only failed test file in that stack was missing a data file from my copy.
2. Close #60, #93, #94, #38 and #100.
3. Jacob chooses #108 **or** #109. They conflict in `newsletter-filters.ts`.
4. Small new PRs for the leftovers of #73, #39 and #36.
5. Rebuild #79, #56, #57, then #62, on current `main`.
6. #102 only after Jacob supplies the county lists.

**Overlap:** `newsletter-filters.ts` is changed by 11 of the 18 and `email.ts` by 8, so merge these one at a time and rerun the replay after each.

**Older PRs that merge cleanly, replayed on the same 14 sends**

| Version | Independent: stories / score | Consecutive: stories / score |
|---|---|---|
| Main | 92 / 73.6 | 74 / 72.1 |
| #100 | 89 / 73.4 | 71 / 71.5 |
| #102 | 84 / 72.6 | 67 / 71.3 (Dec 24 had nothing to send) |

#83 doesn't change selection, so it wasn't replayed. The others conflict with main and could not be replayed fairly.

---

## 10. Recommended fixes

| Order | Fix | Priority | Expected effect | Risk | Effort |
|---|---|---|---|---|---|
| 1 | Second external scheduler for build and send, separate from cron-job.org | P0 | Removes the single scheduling failure point | Low; the sent-today check prevents a second email | Small, plus your account setup |
| 2 | Delete the two older send workflows | P0 | Removes a way to double-send | Very low | Very small |
| 3 | No SMTP resend after an unclear webhook result; edition ID | P0 | Prevents duplicate emails | An unclear failure may need a person | Small, plus a Power Automate change |
| 4 | "Sending" marker before delivery | P0 | Closes the crash window | A crash needs manual release | Medium |
| 5 | CoStar prefix, People assignments, place names, national reports | P1 | About 5 more stories per 14 sends, with #109 | Low; tested on 765 real stories | Small |
| 6 | Date limits on Google News searches, and age cut before dedupe | P1 | More recent stories; size unknown until tested live | Some searches may return less | Small, plus a live trial |
| 7 | New sources: MAREJ, NAI Summit, Jacksonville Daily Record | P1 | More Transactions and PA/FL coverage | Must be tested from GitHub | Medium |
| 8 | Link Logistics listings, as a second source for #107 | P1 | Up to 6 points on days with no listing | Undated listings; needs approval | Medium |
| 9 | Same-deal matching across days | P1 | Most of the 12 repeats | Could suppress a different deal; needs the false-match test below | Medium |
| 10 | Scoring corrections (section 12) | P1 | Honest grades | Some grades fall | Small |
| 11 | Recap from the rendered edition; coverage volume check; watchdog flag | P2 | [firm 3] recap and alerts | Low | Small |
| 12 | Make the CI type check count new errors | P2 | Catches crashes before merge | Low | Small |
| 13 | Turn off the Colliers scraper and prune unproductive searches | P3 | Faster builds, fewer throttles | Low; watch for a month first | Small |

**Operating cost:** no new AI spend. A second scheduler may be free, depending on the service.

---

## 11. Tests and acceptance criteria

**ChatGPT's reported tests, rerun on main:** 52 TypeScript test files pass, 168 scheduling checks pass, 32 send-state checks pass, and the Capital Markets suite completes without a failure. **The 21 HTML escaping checks:** I found no separate suite by that name, so I could not confirm that count.

**Where tests pass but real behaviour is wrong:** company assignments in People, CoStar prefixes, the CI type check, empty-feed health, and the GitHub schedule, whose tests check the logic but not when GitHub actually runs it.

**A fix is accepted only if:**
1. On the last 30 sends, no story that runs today is lost without a named reason.
2. No added story is a repeat, out of market or non-industrial, checked by headline.
3. A same-deal rule is run against all story pairs in 30 sends, and every match is reviewed. My trial rule matched 8 pairs out of 765 stories, and all 8 looked correct.
4. No email, network call or AI call happens during tests.
5. The score is reported alongside the story list, never alone.

---

## 12. Scoring review and expected improvement

**Can a B be reached with empty sections?** Estimate, using today's formula and a typical mix of fresh and older stories:

| Edition | Score |
|---|---:|
| 4 Relevant, 1 Transaction | 73 |
| 4 Relevant, 4 Transactions | 81 |
| 4 Relevant, 2 Transactions, 1 listing | 82 |
| 4 Relevant, 2 Transactions, 1 listing, 1 People | 85 |
| 4 Relevant, 3 Transactions, 1 listing, 2 People | 90 |

One listing is the cheapest route to a B. An A needs all four sections.

**What the score gets wrong**
- One good story can still earn 69, as on Dec 24, when it was a repeat.
- Known repeats are rarely penalised.
- Adding real but older stories can lower the grade. In an early simulation, Dec 29 gained four real stories and fell from 64 to 62, because duplicates counted against it and freshness is averaged.
- Legitimate People news loses points for lacking property words.

**Proposed cap, shown beside the current score (Dec 24 and 29)**

| Date | Stories | New stories | Current | ChatGPT's cap | My proposal |
|---|---:|---:|---:|---:|---:|
| Dec 23 | 3 | 2 | 69 | 40 | 40 |
| Dec 24 | 1 | 0 | 69 | 0 | "No new stories", ungraded |
| Dec 28 | 8 | 7 | 70 | 70 | 70 |
| Dec 29 | 4 | 4 (3 correctly placed) | 64 | 64 | 64 |

I agree with ChatGPT's caps of 20, 40, 55 and 69 for 1 to 4 new stories. I would leave an all-repeat edition ungraded, because a zero looks like a system failure. Listings should not count toward the total. No weights should change yet.

**Expected improvement (estimate, consecutive runs over 14 sends)**

| Step | Average | Editions at B or better |
|---|---:|---:|
| Current main | 72.1 | 2 |
| My code fixes | 73.4 | 3 |
| Plus one verified listing on each empty day | 75.9 | 5 |

The last row is arithmetic and assumes a listing source works every day. **Code fixes alone will not deliver a consistent B.** I can't estimate the gain from new article sources without a live trial.

---

## 13. Effort, dependencies and risk

- **Needs you:** a second scheduler account, any Power Automate change, and publisher permissions.
- **Needs Jacob:** items 1 to 3 in section 14.
- **Biggest risk:** loosening filters to fill sections. The evidence does not support that, since nothing eligible was left out on Dec 29.
- **Second risk:** relying on one broker site. It has been unreachable in every build since Dec 26.

---

## 14. Decisions needed

**Jacob**
1. Is a 15,000 SF lease in or out: "more than" or "at least"?
2. May smaller local deals run in Relevant when they miss the Transactions threshold? This chooses between #108 and #109.
3. Should small sales with no stated price run?
4. Do the Capital Markets thresholds and market tiers apply to this newsletter at all? #102 waits on this.

**Management**
5. Are you comfortable relying on Google News, whose robots file disallows automated access? The alternative is asking Real Estate NJ, NJBIZ and others for permission or a licensed feed.
6. May undated broker listings run, labelled "Verified available" with the check date?

---

## 15. Final recommendation

1. **This week, reliability:** second scheduler, delete the two older send workflows, and stop the SMTP resend after an unclear result.
2. **Next, accuracy:** one small PR with the CoStar prefix, People assignments, place names and national reports. Merge #107 and #106 after review.
3. **Then, supply:** date-limited searches, MAREJ, NAI Summit, and Link Logistics as a second listing source, tried live without sending.
4. **After Jacob answers:** #108 or #109, never both.
5. **Last:** score caps and cross-day duplicate matching.

| Topic | Current production | ChatGPT | Claude | Supported by evidence |
|---|---|---|---|---|
| Main problem | Treated as filtering | Supply, plus several bugs | Supply; old search results; one upstream source | Supply first, then targeted fixes |
| Duplicate-send risk | Open in 3 places | Found all 3 | Confirmed; one workflow is still active | Fix all 3 |
| Backup schedule | Assumed to work | Not raised in the findings supplied | Works 1 day in 36 | Add a second external scheduler |
| People errors | Company shown as a person | Fix the surname rule | Fix every People path | Claude's wider fix |
| Repeats | 12 in 30 sends | General duplicate rule | Same, plus the CoStar false match | Both directions |
| Small deals | Mixed | #109 | #108, or #109 if Jacob agrees | Wait for Jacob |
| Availabilities | 24 of 30 empty | #107 | #107 plus a second source | #107 plus Link Logistics |
| AI model | Groq, cached | No switch without evidence | No switch | No switch |
| Scoring | Overstates thin days | Caps by new stories | Same caps; repeat-only editions ungraded | Caps, weights unchanged |

---

## Limits and disclosures

- Power Automate, SMTP login, Outlook delivery and cron-job.org settings can't be checked from here.
- Repeats and off-target items were judged from headlines, not full articles.
- **Robots files:** I fetched the public feeds of Real Estate NJ, NJBIZ, ROI-NJ, Connect CRE, The Real Deal and LVB once each before checking their robots files. NJBIZ and LVB disallow the feed path, and others bar AI crawlers. The source review made a similar mistake once. Neither was repeated, and I do not recommend using those feeds without permission.
- Source rankings credit a story to whichever search found it first, which understates overlapping searches.
