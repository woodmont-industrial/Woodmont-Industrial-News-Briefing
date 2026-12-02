import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const [destination] = process.argv.slice(2);
if (!destination) {
    console.error('Usage: node scripts/stage-newsletter-power-bi.mjs <new-output-directory>');
    process.exitCode = 1;
} else {
    const docs = join(dirname(fileURLToPath(import.meta.url)), '..', 'docs');
    // Only the existing newsletter metrics. The archive, contact lists and source workbook
    // are outside the contract, regardless of what else is present in the checkout.
    const names = ['quality-scores.csv', 'quality-score-methods.csv', 'daily-logic-impact.csv', 'feed-health-history.csv'];
    const csvs = await Promise.all(names.map(name => readFile(join(docs, name))));
    await mkdir(destination);
    for (let i = 0; i < names.length; i++) {
        await writeFile(join(destination, names[i]), csvs[i], { flag: 'wx' });
    }
    console.log(`Staged ${names.length} reporting CSVs for restricted SharePoint storage.`);
}
