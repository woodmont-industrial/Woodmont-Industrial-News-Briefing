import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';

// Empty-tree, append-only remote ledger. Nothing about recipients or content
// goes into the ref. A non-fast-forward race fails before either transport.
export function reserveEdition(day: string, cwd = process.cwd()) {
    if (!/^\d{4}-\d\d-\d\d$/.test(day)) throw Error('Invalid edition date');
    const git = (...args: string[]) => execFileSync('git', args, {
        cwd, encoding: 'utf8', input: '', stdio: ['pipe','pipe','pipe'], timeout: 30000,
    }).trim();
    const ref = 'refs/heads/briefing-delivery-ledger';
    const remote = git('ls-remote', '--refs', 'origin', ref);
    const parents: string[] = [];
    if (remote) {
        git('fetch','--no-tags','--depth=1','origin',ref);
        const parent = git('rev-parse','FETCH_HEAD');
        const previous = git('show','-s','--format=%s',parent);
        if (!/^reserved \d{4}-\d\d-\d\d$/.test(previous) || previous >= 'reserved '+day)
            throw Error('Delivery reserved or unknown. Check relay history before any recovery.');
        parents.push('-p',parent);
    }
    const tree = git('mktree');
    const sha = git('-c','user.name=briefing-bot','-c','user.email=briefing@example.invalid',
        'commit-tree',tree,...parents,'-m','reserved '+day,'-m','Attempt '+randomUUID());
    git('push','origin',sha+':'+ref);
}

export function isManualSend(event: string, recovery: string | undefined) {
    return event === 'workflow_dispatch' && recovery !== 'true';
}

export function describeSupply(pool: string, age: {fresh:number;deep:number;reserve:number}) {
    return '30-day candidate pool ' + pool + ' | rendered ' + (age.fresh+age.deep+age.reserve)
        + ' (' + age.fresh + ' fresh, ' + age.deep + ' older, ' + age.reserve + ' reserve)';
}
