# Newsletter coverage scout

This pilot checks what the newsletter missed. It runs separately from the live send and writes a private review file. It sends no email and changes no selection rules.

## Run a preview

Use a feed snapshot from before the edition was sent. Keep the feed and accepted-send history from the same snapshot.

```sh
NEWSLETTER_WEB_MODE=private node --import tsx scripts/replay-editorial-email.ts \
  /tmp/newsletter-input/docs /tmp/newsletter-replay.json 2026-12-11T15:00:40Z --allow-empty

NEWSLETTER_COMPANY_NEWS_FEED='<public Industrial News RSS URL>' \
NEWSLETTER_COMPANY_NEWS_ALIASES='<industrial arm>,<parent company>' \
node --import tsx scripts/newsletter-coverage-scout.ts \
  /tmp/newsletter-input/docs /tmp/newsletter-replay.json /tmp/newsletter-coverage.json --live
```

The scout always checks Woodmont’s official Industrial News feed and runs a separate entity-name search. It runs a focused search for each empty Transactions, Availabilities or People section. A search hit is a lead. Verify the underlying publication date, property, market and deal or appointment facts before deciding whether it belongs. The official archive sometimes republishes coverage, so its timestamp is the Woodmont posting date.

Leave off `--live` for offline operation. Add `--evidence=/tmp/reviewed.json` to compare independently verified articles, including misses found in a deeper scan. Supply a JSON array with one row per lead:

```json
[
  {
    "title": "Example industrial property changes hands",
    "url": "https://example.com/industrial-sale",
    "publishedAt": "2026-12-10T14:30:00Z",
    "group": "transactions",
    "kind": "reviewed",
    "source": "Example publisher"
  }
]
```

Groups are `woodmont`, `transactions`, `availabilities` and `people`. Supply `id` when it is known. Keep the report outside public docs and do not add report output or private feedback to Git.

## Review a miss

- **Included** means a matching item actually rendered. **Already covered** means it matches an earlier accepted send. Comparisons use item ID, URL or normalized headline. Reworded coverage can require manual confirmation.
- **Held** includes searches awaiting verification, stale or undated records, and saved feed candidates that did not ship. Use the recorded replay stages and feed classification reasons to investigate. Raw feed retention is incomplete, so an absent record does not establish why it was missed.
- A failed source is **source-check-incomplete**. A completed search without a lead establishes only what that search found. The three section queries are discovery inputs and do not guarantee coverage of broker sites or listings.
- A replay held before rendering can still be assessed with `--allow-empty`. A successful coverage run never triggers delivery.

For the first review, record independently verified Woodmont announcements and classified misses such as Saddleback, same-deal coverage such as Branchburg, and listings where the original page verifies size. Replay equivalent old and new rules on the same pre-send snapshots. Require correct scope, placement, and deduplication before considering a production change.
