import assert from 'node:assert/strict';
import { buildBriefing } from './newsletter.js';
import { buildGothBriefing } from './newsletter-goth.js';
import { buildWorkBriefing } from './newsletter-work.js';
import type { NormalizedItem } from '../types/index.js';

const relevant = [{
    title: 'Example buyer acquires industrial building in New Jersey',
    link: 'https://publisher.example/industrial?item=1',
    source: 'Example Publication',
    category: 'relevant',
}] as NormalizedItem[];

const renderers = [
    () => buildWorkBriefing(relevant, [], [], [], 'Pilot'),
    () => buildGothBriefing({ relevant }),
    () => buildBriefing({ relevant }),
];

const settings = ['NEWSLETTER_WEB_MODE', 'NEWSLETTER_LOGO_URL', 'NEWSLETTER_ARCHIVE_URL'];
const previous = settings.map(name => process.env[name]);
try {
    settings.forEach(name => delete process.env[name]);
    for (const render of renderers) assert.match(render(), /github\.io/);

    process.env.NEWSLETTER_WEB_MODE = 'private';
    for (const render of renderers) {
        const html = render();
        assert.doesNotMatch(html, /github\.io|\[Track\]|btn-track" target|\[Ignore\]|btn-ignore" target/);
        assert.match(html.replaceAll('&#47;', '/'), /href="https:\/\/publisher\.example\/industrial\?item=1"/);
    }
    assert.match(renderers[0](), />Woodmont Industrial Partners<\/strong>/);
    assert.doesNotMatch(renderers[0](), /<img\b|Open internal briefing archive/);

    process.env.NEWSLETTER_LOGO_URL = 'https://assets.example/brand.jpg?a=1&b=2';
    process.env.NEWSLETTER_ARCHIVE_URL = 'https://company.example/briefing';
    assert.match(renderers[0]().replaceAll('&#47;', '/'), /src="https:\/\/assets\.example\/brand\.jpg\?a=1&amp;b=2"/);
    assert.match(renderers[0]().replaceAll('&#47;', '/'), /href="https:\/\/company\.example\/briefing"[^>]*>Open internal briefing archive/);

    process.env.NEWSLETTER_LOGO_URL = 'https://old.github.io/site/logo.jpg';
    process.env.NEWSLETTER_ARCHIVE_URL = 'https://username:password@company.example/briefing';
    assert.doesNotMatch(renderers[0](), /<img\b|Open internal briefing archive|username:password/);
} finally {
    settings.forEach((name, i) => {
        if (previous[i] === undefined) delete process.env[name];
        else process.env[name] = previous[i];
    });
}
console.log('PASS: all three email layouts work without GitHub Pages in private mode');
