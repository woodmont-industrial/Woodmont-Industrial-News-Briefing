"""Offline, independently researched scenario. Requires the Dec 14 pre-send Git snapshot."""
import os
import hashlib
import json
from pathlib import Path
import subprocess
import tempfile

# Supply the public RE-NJ Ramsey sale-leaseback article URL externally.
if not os.getenv('RAMSEY_ARTICLE_URL', '').startswith('https://re-nj.com/'):
    raise SystemExit('Set RAMSEY_ARTICLE_URL to the Dec 14 RE-NJ Ramsey sale-leaseback report')

with tempfile.TemporaryDirectory() as work:
    root = Path(work)
    docs = root / 'docs'
    # Restore historical inputs into scratch only. No workflow or delivery process starts.
    for name in subprocess.check_output(['git', 'ls-tree', '-r', '--name-only', 'da27cd650a82c17daed36adfc2f1db0ffcbd5487', 'docs'], text=True).splitlines():
        path = root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(subprocess.check_output(['git', 'show', 'da27cd650a82c17daed36adfc2f1db0ffcbd5487:' + name]))

    def run(label, instant):
        result = root / (label + '.json')
        subprocess.run(['node', '--import', 'tsx', 'scripts/replay-editorial-email.ts',
                        str(docs), str(result), instant], check=True)
        data = json.loads(result.read_text())
        assert data['networkRequests'] == 0
        print(label, data['score'], {k: len(v) for k, v in data['sections'].items()})
        return data

    run('original-input', '2026-12-14T13:00:41Z')
    feed = json.loads((docs / 'feed.json').read_text())
    # Public listing evidence checked after delivery. Original publication dates stay unchanged.
    (docs / 'listing-evidence.json').write_bytes(Path('docs/listing-evidence.json').read_bytes())
    # Date-only publisher datelines do not establish availability at 8 AM.
    # The hearing's reporting date comes from https://berksconnect.com/news/meetings/spring-township-data-center-hearing-manager-contract-december-14-2026
    # The link in the replay is the township's actual agenda.
    def add(title, url, summary, category, date, source):
        feed['items'].append(dict(title=title, id=hashlib.sha256(url.encode()).hexdigest(),
            url=url, content_text=summary, summary=summary, category=category, date_published=date,
            _source={'name': source, 'website': '/'.join(url.split('/')[:3])}))

    add('Investor buys Ramsey industrial property in sale-leaseback',
        os.environ['RAMSEY_ARTICLE_URL'],
        'The buyer purchased a 52,958 SF industrial building at 615 East Crescent Avenue in Ramsey, NJ. The seller leased it back. Terms were not disclosed.',
        'transactions', '2026-12-14', 'Real Estate NJ')
    add('Merch Pilot leases 63,000 SF at Pennsauken Logistics Center',
        'https://re-nj.com/velocity-secures-new-lease-renewal-to-fill-105000-sq-ft-at-pennsauken-logistics-center/',
        'Velocity leased warehouse space at 8600 River Road in Pennsauken, NJ to Merch Pilot. Keymar separately renewed its 42,000 SF warehouse lease.',
        'transactions', '2026-12-14', 'Real Estate NJ')
    add('Spring Township schedules public hearing on data center zoning rules in Berks County, Pennsylvania',
        'https://www.springtwpberks.org/wp-content/uploads/2026/12/12-14-26-Regular-Mtg.pdf',
        'The township agenda lists a hearing on the proposed data center ordinance at 7:15 p.m. on December 14. No adoption vote is listed.',
        'relevant', '2026-12-12', 'Spring Township')
    (docs / 'feed.json').write_text(json.dumps(feed))
    result = run('researched', '2026-12-14T15:00:00Z')
    for item in feed['items']:
        if item['id'] in result['renderedIds']:
            print(item['title'])
