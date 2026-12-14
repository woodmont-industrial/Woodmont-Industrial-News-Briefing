/**
 * Writes docs/build-receipt.json — authoritative proof that TODAY's content was
 * built. send-only.yml HOLDs unless this receipt is dated today (America/New_York)
 * and reports success, so a failed, cancelled or never-started build can never
 * deliver yesterday's feed to the department.
 *
 * The receipt also carries the build's feed coverage (from docs/feed-health.json,
 * written earlier in the same build) so the send can hold a degraded edition BEFORE
 * delivery. On 2026-12-09 the build reached 26 of 207 sources and nobody knew until
 * after the email went out. coverageRetry marks a rebuild the send gate dispatched
 * for that reason, so the gate retries once and then holds instead of looping.
 */
import * as fs from 'fs';

const ny = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/New_York' }));
const pad = (n) => String(n).padStart(2, '0');

let coverage = null;
try {
  const c = JSON.parse(fs.readFileSync('docs/feed-health.json', 'utf8')).coverage;
  if (c && (c.status === 'ok' || c.status === 'degraded')) {
    coverage = {
      status: c.status,
      successfulSources: c.successfulSources,
      enabledSources: c.enabledSources,
      failuresByHostStatus: c.failuresByHostStatus || {},
    };
  }
} catch { /* no coverage recorded: the send treats it as unknown and does not hold on it */ }

const receipt = {
  buildDate: `${ny.getFullYear()}-${pad(ny.getMonth() + 1)}-${pad(ny.getDate())}`,
  completedAt: new Date().toISOString(),
  trigger: process.env.TRIGGER || 'unknown',
  runId: process.env.RUN_ID || 'unknown',
  success: true,
  coverage,
  coverageRetry: process.env.COVERAGE_RETRY === 'true',
};
fs.writeFileSync('docs/build-receipt.json', JSON.stringify(receipt, null, 2) + '\n');
console.log('Build receipt: ' + JSON.stringify(receipt));
