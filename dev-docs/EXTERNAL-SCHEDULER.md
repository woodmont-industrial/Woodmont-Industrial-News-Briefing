# External Scheduler Contract — newsletter build and send

The two primary weekday jobs are enabled on cron-job.org in America/New_York.

---

## Why this exists

The pipeline cron, the send cron, and the watchdog cron **all depend on GitHub's
`schedule` event**. GitHub deprioritises `schedule` for this repository: events
arrive hours late or are dropped entirely. Because every recovery layer is
triggered by the same mechanism, a scheduler-wide delay disables all of them at
once.

That is exactly what happened again on **Monday 2026-09-28**: `newsletter-pipeline.yml`
never ran, so no `workflow_run` recovery event was produced; the send crons never
arrived; the watchdog crons never arrived. Nothing was broken in the repository —
the whole class of trigger simply did not fire, and the day needed a manual
`workflow_dispatch`.

No scheduled newsletter workflow had fired by **10:01 AM ET**, and the send that
finally went out came from a manual build. Note the precise claim: the crons had
not *arrived* by then — not that they never would have. GitHub documents that
scheduled jobs may be delayed or dropped, which is why adding more native crons
cannot fix this.

`repository_dispatch` and `workflow_dispatch` are **not** subject to that
deprioritisation. They fire within seconds. So the fix is to move the *timing*
off GitHub and keep GitHub's schedules purely as backstops.

---

## Layer model

| Layer | Trigger | Timing | Role |
|---|---|---|---|
| 1 | `repository_dispatch` from the external scheduler | 7:30 AM ET build, 8:15 AM ET send | **PRIMARY** |
| 2 | `schedule` crons in `newsletter-pipeline.yml` / `send-only.yml` | build 08:00 and 08:30, send 08:25 and 08:45 | fallback |
| 3 | `workflow_run` chain (send fires when the build completes) | after build | fallback |
| 4 | `newsletter-watchdog.yml` auto-dispatch | 8:30 / 9:00 / 9:30 AM ET | last resort |

**Layers 2–4 are deliberately retained.** If the external scheduler dies, the
day still delivers — late, but it delivers. Tests
(`fallback intact: …` in `.github/scripts/gate-tests.mjs`) assert this.

---

## What the external caller must send

Two POSTs per weekday to the GitHub `repository_dispatch` API.

```
POST https://api.github.com/repos/woodmont-industrial/Woodmont-Industrial-News-Briefing/dispatches
Accept:        application/vnd.github+json
Authorization: Bearer <TOKEN>
Content-Type:  application/json
```

| Time (America/New_York) | Body | Workflow triggered |
|---|---|---|
| **07:30**, Mon–Fri | `{"event_type":"build-feed"}` | `newsletter-pipeline.yml` (Newsletter Pipeline (Build Only)) |
| **08:15**, Mon–Fri | `{"event_type":"send-newsletter"}` | `send-only.yml` (Send: Newsletter Only) |

Both `event_type` values already exist in the workflows — no workflow changes
were needed to enable this:

- `newsletter-pipeline.yml` → `repository_dispatch: types: [build-feed]`
- `send-only.yml` → `repository_dispatch: types: [send-newsletter]`

A successful call returns **HTTP 204 No Content** with an empty body. It does
**not** tell you whether the workflow succeeded — only that the event was
accepted. Treat any non-204 as a failure and retry (see *Retries* below).

### Token

A fine-grained PAT scoped to **this repository only**, with:

- **Contents: write** — the only permission `POST /dispatches` requires.
- **Actions: read** — optional, and only if the scheduler polls run status.

**Not** `Actions: write`. The external credential never commits anything: the
workflow's own `GITHUB_TOKEN` (or the dedicated GitHub App, once PR #13 lands)
writes `sent-articles.json` and the build receipt. This token's sole job is to
start a workflow, so it gets the narrowest scope that does that.

Store it in the scheduler's secret store. **Never commit it.** If it leaks,
revoke it immediately — a `repository_dispatch` token can trigger a real send
to real recipients.

---

## Timing

The build has 45 minutes to publish a fresh feed. Early completions wait for
the external send. Late completions can recover delivery through `workflow_run`.


### The build staleness gate and the external dispatch

`newsletter-pipeline.yml` skips when a build already succeeded **less than 2
hours ago**, to avoid redundant builds. That gate is kept for `schedule` runs,
but a `repository_dispatch` now bypasses it.

The 7:30 refresh still runs if a recent manual build succeeded. If needed,
two builds can run close together. `concurrency: { group: newsletter-build }`
serialises them, so they queue rather than conflicting on the git push. Tests:
`build: scheduled run with a build 35 min ago -> staleness gate SKIPS (unchanged)`
and `build: external repository_dispatch with a build 35 min ago -> RUNS anyway`.

---

## Safety properties (all test-asserted)

These are enforced by the gate in `send-only.yml`, extracted and executed
verbatim by `.github/scripts/gate-tests.mjs`.

1. **Automated sends wait for 8:15 ET.** This includes watchdog recovery.
   Human recovery retains the explicit override.

2. **The external send does NOT bypass the sent-today dedup.** Only the
   `force_send: true` input on a manual `workflow_dispatch` does that. So a
   retrying or double-firing external scheduler cannot double-send.

3. **Every fallback stands down once the external send lands.** A late
   `workflow_run`, a late `schedule`, and the watchdog all read
   `docs/sent-articles.json` and skip when `lastSendDate === today` (or any
   legacy `sent[].sentAt === today`).

4. **Concurrency.** `send-only.yml` uses
   `concurrency: { group: send-newsletter, cancel-in-progress: false }`, so a
   second send run queues behind the first rather than racing it. The queued
   run re-reads `sent-articles.json` after the first has committed, and skips.
   This is what closes the read-then-write window between two near-simultaneous
   triggers.

---

## Caller responsibilities

- **Fire Monday–Friday only.** A `repository_dispatch` is treated as a
  deliberate act and is **not** weekend-gated — only automated triggers are.
  An external scheduler configured to run 7 days a week **will send on
  Saturday and Sunday.** Both Power Automate recurrence and cron-job.org
  support weekday-only schedules; use them.
  (Asserted by the test
  `weekend repository_dispatch is deliberate -> proceeds`.)

- **Use America/New_York, not UTC.** Configure the scheduler in ET so the
  times track the EDT/EST transition automatically. The workflows' own crons
  are already timezone-aware; the external caller must be too, or it will drift
  an hour in November.

- **Retries.** On a non-204 response, retry up to 3 times with backoff. A
  duplicate dispatch is harmless (property 2), so retrying is always safe.

- **Do not assume delivery.** A 204 means the event was accepted, not that the
  newsletter went out.

---

## Verifying it works

After the external scheduler goes live, confirm on the first weekday:

1. `gh run list --workflow=newsletter-pipeline.yml --limit 3` — the 7:30 run
   should show `event: repository_dispatch`, started within a minute of 7:30 ET.
2. `gh run list --workflow=send-only.yml --limit 3` — the 8:15 run should show
   `event: repository_dispatch`.
3. `docs/sent-articles.json` → `lastSendDate` equals today.
4. `docs/newsletter-archive/<today>.html` exists.
5. The later cron and watchdog runs should appear as **skipped**
   ("Already sent today"), not as additional sends.

If step 2 shows `event: schedule` or `workflow_dispatch` instead, the external
clock did **not** fire and a fallback layer covered for it — investigate the
scheduler rather than the repository.

---

## Running the tests

```
node .github/scripts/gate-tests.mjs
```

Extracts the real `script:` blocks from `send-only.yml` and
`newsletter-watchdog.yml` and runs them against mocks with a frozen clock, so
the code under test is the exact text GitHub executes. The
`EXTERNAL SCHEDULER CONTRACT` section covers the five required scenarios plus
fallback-intact and legacy-state cases.

---

## Known limitation

The sent-today comparison uses the **UTC** date
(`new Date().toISOString().split('T')[0]`), while the floor and weekend gates
use **America/New_York** wall-clock. For a 7:30–8:30 AM ET operating window the
two always agree (ET morning is the same calendar day in UTC). A send attempted
after 8:00 PM ET would compute tomorrow's UTC date and could bypass the dedup.
This is out of scope for this change and is recorded here rather than silently
altered; it only becomes reachable if the delivery window ever moves to the
evening.
