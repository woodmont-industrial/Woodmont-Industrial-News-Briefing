import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { reserveEdition, isManualSend, describeSupply } from './delivery-reservation.js';
import { sendEmail } from './email.js';
const dir = mkdtempSync(join(tmpdir(),'delivery-test-'));
try {
    const git = (...args: string[]) => execFileSync('git',args,{cwd:dir,stdio:'pipe'});
    git('init','--bare','ledger.git');
    for (const worker of ['first','backup']) {
        git('init',worker);
        git('-C',worker,'remote','add','origin',join(dir,'ledger.git'));
    }
    reserveEdition('2026-12-29',join(dir,'first'));
    assert.throws(()=>reserveEdition('2026-12-29',join(dir,'backup')),/reserved/);
    reserveEdition('2026-12-30',join(dir,'backup'));
    assert.throws(()=>reserveEdition('2026-12-29',join(dir,'first')),/reserved/);
    assert.ok(isManualSend('workflow_dispatch',undefined));
    assert.ok(!isManualSend('workflow_dispatch','true'));
    assert.ok(!isManualSend('repository_dispatch','false'));
} finally { rmSync(dir,{recursive:true,force:true}); }

async function transports() {
    const original = globalThis.fetch;
    const env = process.env;
    const log = console.log;
    const errors = console.error;
    let calls = 0, smtp = 0;
    try {
        process.env = {...env, DRY_RUN:'0', WEBHOOK_URL:'https://example.invalid',WEBHOOK_SECRET:''};
        Object.defineProperty(process.env,'SMTP_HOST',{get(){smtp++;return undefined;}});
        console.log = console.error = () => {};
        for (const status of [0,503,401,202]) {
            globalThis.fetch = async (_,init) => {
                calls++;
                assert.equal(JSON.parse(String(init?.body)).editionId,'test');
                if (!status) throw Error('accepted then connection lost');
                return new Response('',{status});
            };
            assert.equal(await sendEmail([], 'test','test','test'),status===202);
        }
        assert.equal(calls,4);
        assert.equal(smtp,0);
    } finally { globalThis.fetch=original; process.env=env; console.log=log; console.error=errors; }
}
transports().catch(e=>{console.error(e);process.exitCode=1;});
assert.equal(describeSupply('Rich',{fresh:0,deep:1,reserve:0}),'30-day candidate pool Rich | rendered 1 (0 fresh, 1 older, 0 reserve)');
