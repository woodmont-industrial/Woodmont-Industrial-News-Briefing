/**
 * Lease packages: a combined size can't qualify a package for Transactions. One individual
 * lease stated at or above the floor can. A material package runs in Relevant with its
 * combined size labeled in the headline. Synthetic names. Offline.
 */
import assert from 'node:assert/strict';
import type { NormalizedItem } from '../types/index.js';
import { isLeasePackage, individualLeaseSizes, labeledPackageTotal, leasePackageQualifies, isMaterialLeasePackage } from '../shared/lease-package.js';
import { applyTransactionFilter, isRoutableRegionalDeal } from './newsletter-filters.js';

const PKG = 'Example Developers completes Lyndhurst, Edison, N.J. industrial leases totaling 93,000 sq. ft. - Example Publisher';
const item = (title: string, description = ''): NormalizedItem =>
    ({ id: title, title, link: 'https://news.google.com/rss/articles/x', source: 'Google News', description, region: 'NJ', category: 'transactions' } as unknown as NormalizedItem);

// Package headlines.
for (const t of [
    PKG,
    'Example Partners inks three leases at Carlstadt industrial park - Example NJ',
    'Example REIT signs two new industrial leases in Kearny - Example NJ',
    'Example Group lands trio of leases totaling 120K SF in Secaucus - Example NJ',
]) assert.ok(isLeasePackage(t), `package: ${t}`);
// Single leases are not packages, including "leases" used as a verb.
for (const t of [
    'Example Logistics leases 120,000 SF warehouse in Edison - Example NJ',
    'Example Foods signs lease for 60,000 sq. ft. in Kearny - Example NJ',
    'Example Co. leases two buildings totaling 200,000 SF in Linden - Example NJ',
]) assert.ok(!isLeasePackage(t), `single lease: ${t}`);

assert.equal(labeledPackageTotal(PKG), 93000);

// Body figures: individual leases count; the total and the headline figure do not.
assert.deepEqual(individualLeaseSizes(PKG,
    'The leases total 93,000 sq. ft. Example Silk expanded to 56,518 sq. ft., a truck dealer renewed 17,026 sq. ft. and a beverage firm took 19,800 sq. ft.'),
    [56518, 17026, 19800]);
assert.deepEqual(individualLeaseSizes(PKG, 'Together the leases cover a combined 93,000 square feet.'), []);

// Transactions: held when no individual lease clears the floor (50K SF); passes when one does.
const smallLeases = 'Example Silk took 17,790 sq. ft., a truck dealer renewed 17,026 sq. ft. and a beverage firm took 19,800 sq. ft.';
assert.ok(!leasePackageQualifies(PKG, ''), 'headline total alone does not qualify');
assert.ok(!leasePackageQualifies(PKG, smallLeases), 'no individual lease clears the floor');
assert.ok(leasePackageQualifies(PKG, 'Example Silk leased 60,000 sq. ft. and a beverage firm 19,800 sq. ft.'));
assert.equal(applyTransactionFilter([item(PKG)]).length, 0, 'headline-only package is held out of Transactions');
assert.equal(applyTransactionFilter([item(PKG, smallLeases)]).length, 0, 'sub-floor leases are held');
assert.equal(applyTransactionFilter([item(PKG, 'Example Silk leased 60,000 sq. ft. and a beverage firm 19,800 sq. ft.')]).length, 1,
    'one verified lease above the floor qualifies the package');
// A single large lease is unaffected.
assert.equal(applyTransactionFilter([item('Example Logistics leases 120,000 SF warehouse in Edison, NJ - Example NJ')]).length, 1);

// Relevant: a material package with a labeled combined size routes there.
assert.ok(isMaterialLeasePackage(PKG));
assert.ok(isRoutableRegionalDeal(item(PKG)), 'the held package can run in Relevant');
assert.ok(!isMaterialLeasePackage('Example Partners inks three leases totaling 30,000 SF in Kearny - Example NJ'), 'below the floor is not material');
assert.ok(!isMaterialLeasePackage('Example Partners inks three leases at Carlstadt industrial park - Example NJ'), 'no labeled total');

console.log('lease-package tests passed');
