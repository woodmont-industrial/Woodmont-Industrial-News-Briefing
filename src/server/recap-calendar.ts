import { readFileSync } from 'node:fs';

// Read only the literal list. Never execute workflow code.
function extraDates(): string[] {
    try {
        const yaml = readFileSync('.github/workflows/send-only.yml', 'utf8');
        const list = yaml.match(/const EXTRA_NO_SEND_DATES\s*=\s*\[([^\]]*)\]/)?.[1];
        if (list !== undefined) return list.match(/\d{4}-\d\d-\d\d/g) || [];
    } catch { /* standalone preview */ }
    return [];
}

export function recapCalendar(now: Date, extra = extraDates()) {
    const date = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/New_York' }).format(now);
    const today = new Date(date + 'T12:00:00Z');
    const weekday = today.getUTCDay();
    const monday = today.getTime() - (weekday - 1) * 86400000;
    const days = Array.from({length: 5}, (_, i) => new Date(monday + i * 86400000).toISOString().slice(0, 10));
    const open = days.filter(iso => {
        const d = new Date(iso + 'T12:00:00Z');
        const y = d.getUTCFullYear(), m = d.getUTCMonth(), n = d.getUTCDate(), w = d.getUTCDay();
        if (extra.includes(iso)) return false;
        for (const [year, month, day] of [[y,0,1],[y+1,0,1],[y,6,4],[y,11,25]]) {
            const fixed = new Date(Date.UTC(year, month, day));
            const dow = fixed.getUTCDay();
            fixed.setUTCDate(day + (dow === 6 ? -1 : dow === 0 ? 1 : 0));
            if (fixed.toISOString().startsWith(iso)) return false;
        }
        return !(w === 1 && ((m === 4 && n >= 25) || (m === 8 && n <= 7))
            || w === 4 && m === 10 && n >= 22 && n <= 28);
    });
    return { date, weekday, recap: open[open.length - 1] === date, prior: open.filter(s => s < date) };
}

// Legacy weekly files omit reserve picks. Prefer what the accepted edition rendered.
export function recapRows(legacy: any[], record?: { sentToRelay?: boolean; recapItems?: any[] }) {
    if (record && record.sentToRelay !== true) return [];
    return Array.isArray(record?.recapItems) ? record.recapItems : legacy;
}
