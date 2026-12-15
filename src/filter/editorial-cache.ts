import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export type Decision = { approve: boolean; confidence: number; reason: string };
export type Review = Decision & { classifier: string; model: string; reviewedAt: string };

export function validDecision(row: any): row is Decision {
    return typeof row?.approve === 'boolean' && typeof row.reason === 'string'
        && !!row.reason.trim() && Number.isFinite(row.confidence)
        && row.confidence >= 0 && row.confidence <= 100;
}

const digest = (value: string) => createHash('sha256').update(value).digest('hex');

// Publication windows and send history are always enforced downstream. Reuse only
// editorial decisions for identical inputs, independent of the build's calendar date.
export function editorialCache(file: string | undefined, rubric: string, providers: {name: string; model: string}[], now: number) {
    const namespace = digest(rubric);
    const entries = new Map<string, Review>();
    if (file) {
        try {
            const rows = JSON.parse(readFileSync(file, 'utf8'));
            for (const [key, row] of Object.entries<any>(rows)) {
                const age = now - Date.parse(row?.reviewedAt);
                if (/^[a-f0-9]{64}$/.test(key) && age >= 0 && age < 48 * 3600_000
                    && providers.some(p => p.name.toLowerCase() === row.classifier && p.model === row.model)
                    && validDecision(row) && row.reason.length <= 300) entries.set(key, row);
            }
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== 'ENOENT') console.warn('Ignoring unreadable editorial cache');
        }
    }
    return {
        key: (prompt: string) => digest(namespace + prompt.replace(/^TODAY'S DATE: \d{4}-\d{2}-\d{2}\n/, '')),
        entries,
        save() {
            if (!file) return;
            try {
                mkdirSync(dirname(file), {recursive: true});
                const tmp = file + '.' + process.pid + '.tmp';
                const recent = [...entries].sort((a,b) => Date.parse(b[1].reviewedAt) - Date.parse(a[1].reviewedAt)).slice(0, 1500);
                writeFileSync(tmp, JSON.stringify(Object.fromEntries(recent)), {mode: 0o600});
                renameSync(tmp, file);
            } catch { console.warn('Could not persist editorial cache'); }
        }
    };
}
