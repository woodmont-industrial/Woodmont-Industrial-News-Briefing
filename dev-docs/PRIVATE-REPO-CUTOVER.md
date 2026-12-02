# Newsletter private-repository cutover

## Email and internal archive

Set the GitHub Actions repository variable `NEWSLETTER_WEB_MODE=private` after deploying the code. The email uses a text wordmark until an approved company image URL is ready. Publisher links still open directly. Track and Ignore are removed in private mode because they depend on the old Pages application.

Optional repository variables:

- `NEWSLETTER_LOGO_URL` points to a company-approved HTTPS image that Outlook can retrieve. Publish only the logo asset if anonymous image loading is approved. Otherwise use the text wordmark. Test from Outlook and Outlook Web with remote images disabled and enabled before adopting the asset.
- `NEWSLETTER_ARCHIVE_URL` points to a staff-only SharePoint page with a verified archive. The code displays a link and does not publish editions. Leave it unset until that archive exists. Restrict access to the briefing audience and check that a signed-out request cannot read the archive or RSS data.

The same settings apply to the daily sender and the older manual Work and Weekly workflows. For a local preview, set the environment variables and use the offline replay harness. Previously sent email contains the original URLs and cannot be updated by changing the template.

## External scheduler and Actions usage

In each Pipedream workflow, confirm the exact GitHub connection used for the 6:15 AM build and 8:00 AM send. The target is `woodmont-industrial/Woodmont-Industrial-News-Briefing`; the events are `build-feed` and `send-newsletter`. Check the app installation or token configuration for private access to this repository. For a GitHub App or fine-grained token used with repository dispatch, confirm repository **Contents: Read and write**. A classic token needs the appropriate private-repo scope and organization approval if applicable.

Use the same connection to make a read-only request for `GET /repos/woodmont-industrial/Woodmont-Industrial-News-Briefing/contents/docs/build-receipt.json` after the cutover. Check a 200 response without logging the token or body. The GET verifies read access only. Verify write permission from the connection settings. Then inspect the next ordinary build and send run, including the receipt and dedup outcome. Do not dispatch an extra production event to test.

Optional `NEWSLETTER_CI_MODE=lean` defers the live CI source/Playwright build to manual CI runs, with deterministic archive tests in the Build check on ordinary pushes and PRs. The scheduled build, send, and watchdog are outside this setting. The default CI mode still runs the live smoke build. Compare projected monthly minutes with the organization's allowance across all its private repos. Using the prior audit estimate, 2,570 projected minutes requires saving at least 570 to meet a 2,000-minute allowance. Track actual billed usage with headroom before relying on lean mode alone. Set up an organization-approved billing budget if the projection remains above the allowance.

## Power BI

Inspect the semantic model's current source paths before migrating. Use a restricted SharePoint library for the specific reporting CSVs the model consumes. Stage copies from an authorized Git checkout into a new folder:

```sh
node scripts/stage-newsletter-power-bi.mjs ./power-bi-pilot
```

The export stages four existing reporting CSVs byte-for-byte. Inspect visibility and contents before copying them to the reporting library. The archive and the source workbook are excluded. To keep refreshes current, configure a separate Power Automate flow to read the four approved GitHub files with a read-only identity and update their corresponding SharePoint files. Keep the last known good copies if GitHub reads fail and alert the flow owner. The source mapping is fixed to those filenames and should be reduced to whichever files the semantic model actually uses.

In a copy of the model, connect via the **SharePoint Folder** connector using the site root and an Organizational Account. Filter by the exact folder and filename. Preserve the existing CSV parsing, column types, relationships, and `runId` / `run_id` joins. Validate one Power BI Service refresh under the intended refresh identity and compare row counts and newest dates with the original source before swapping the production connection. This procedure does not create a SharePoint site or change an existing semantic model.

## Acceptance

- Private email preview renders source links, with zero dependency on the retired Pages site.
- The Pages website, archive, RSS and raw repo files are denied to signed-out users.
- Pipedream connections still have the intended repo scope, and the next scheduled build and send run complete once each.
- The Power BI Service refresh succeeds through SharePoint and the latest row agrees with the Git checkout.
- The remaining monthly minutes or approved budget can cover subsequent builds and sends.
