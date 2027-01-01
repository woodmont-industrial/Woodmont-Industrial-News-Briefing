type Story = { title?: string; link?: string; description?: string; pubDate?: string };

// A planning action is distinct from a closing on an already approved site.
export function planningNews(a: Story): boolean {
    const t = a.title || '';
    return /\b(?:warehouses?|industrial park|distribution center)\b/i.test(t)
        && /\b(?:approves?|approved|approval|proposes?|proposed|planned|rezoning|planning board|to consider resolutions)\b/i.test(t)
        && !/\b(?:sold|sells?|acquire[ds]?|acquisition|buys?|purchased?|leases?|leased|for sale|financing|loan|available)\b/i.test(t);
}

export function unsuitableAsset(a: Story): boolean {
    const t = a.title || '';
    if (/\bself[- ]storage\b/i.test(t)) return true;
    if (/\bmini[- ]warehouse\b/i.test(t) && !/\b(?:micro[- ]?bay|fulfillment|business suites|last[- ]mile)\b/i.test(t + ' ' + (a.description || ''))) return true;
    // Syndicated "commercial portfolio" headlines can hide retail and office assets.
    return /\bcommercial portfolio\b/i.test(t)
        && !/\b(?:industrial|warehouse|distribution center|logistics)\b/i.test(t + ' ' + (a.description || ''));
}

// Known older event dates from the publisher. Never change the publication date.
// https://www.jaxdailyrecord.com/news/2026/dec/10/900000-project-to-create-tiny-warehousing-units/
// https://www.jaxdailyrecord.com/news/2026/dec/18/allianceflorida-warehouse-sells-for-7125-million/
export function staleEvent(a: Story, now = Date.now()): boolean {
    const t = a.title || '';
    const day = /^Development Today: Portal Warehousing approved to build-out a 70-unit mini warehouse\b/i.test(t) ? '2026-12-16'
        : /AllianceFlorida warehouse sells for \$71\.25 million|Hillwood Spins Off 615K-SF Jax Warehouse/i.test(t) ? '2026-12-17' : '';
    return !!day && a.pubDate?.slice(0,7) === '2026-12' && now >= Date.parse(day + 'T05:00:00Z') + 14 * 86400000;
}

// The syndicated headline omits all three names. Bind only these verified URLs.
const team = new Set([
    'https://cre-sources.com/avison-young-expands-south-florida-industrial-team-with-three-key-hires/',
    'https://www.avisonyoung.us/w/greg-milopoulos-joins-avison-young-principal-south-florida',
]);
export function samePersonnelMove(a: Story, b: Story): boolean {
    if (team.has(a.link || '') && team.has(b.link || '')) return true;
    // Compare named appointments, never a shared employer or city alone.
    const identity = (t: string) => {
        const m = /^(.{2,45}?) (hires|appoints|names|promotes|adds) ([A-Z][\w'-]+ [A-Z][\w'-]+)\b/.exec(t);
        const j = /^([A-Z][\w'-]+ [A-Z][\w'-]+) joins (.+?)(?: as | in |,|$)/.exec(t);
        if (m) return [m[1], m[3], m[2] === 'promotes' ? 'promotion' : 'hire'];
        if (j) return [j[2], j[1], 'hire'];
        return null;
    };
    const x = identity(a.title || ''), y = identity(b.title || '');
    return !!x && !!y && x.every((v,i) => v === y[i]) &&
        Math.abs(Date.parse(a.pubDate || '') - Date.parse(b.pubDate || '')) < 7 * 86400000;
}
