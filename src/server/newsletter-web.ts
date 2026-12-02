const pagesHome = 'https://woodmont-industrial.github.io/Woodmont-Industrial-News-Briefing';

function independentHttpsUrl(value: string | undefined): string | null {
    if (!value) return null;
    try {
        const url = new URL(value);
        if (url.protocol !== 'https:' || url.username || url.password || url.hostname.endsWith('.github.io')) return null;
        return url.href;
    } catch {
        return null;
    }
}

/** Email links and images must work independently of Pages after a private cutover. */
export function newsletterWebSettings() {
    const privateMode = process.env.NEWSLETTER_WEB_MODE?.trim().toLowerCase() === 'private';
    return {
        dashboardUrl: privateMode ? null : pagesHome,
        logoUrl: privateMode
            ? independentHttpsUrl(process.env.NEWSLETTER_LOGO_URL)
            : pagesHome + '/assets/woodmont-logo.jpg',
        archiveUrl: privateMode ? independentHttpsUrl(process.env.NEWSLETTER_ARCHIVE_URL) : null,
    };
}
