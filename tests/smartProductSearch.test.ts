import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildSmartProductIndex,
  searchSmartProducts,
} from '../src/app/core/smartProductSearch.ts';

function makeTestCatalog() {
  const master = [
    {
      sku: 'SKU-SOFA-01',
      barcode: '899000100001',
      nama: 'SOFA MINIMALIS 3 SEATER GREY',
      alias: 'Couch Abu Minimalis, Sofa Ruang Tamu',
      kategori: 'Furniture',
    },
    {
      sku: 'SKU-SOFA-02',
      barcode: '899000100002',
      nama: 'SOFA MINIMALIS 2 SEATER BEIGE',
      kategori: 'Furniture',
    },
    {
      sku: 'SCR-BL-JLY',
      barcode: '8997236030012',
      nama: 'Scarlett Fragrance Brightening Body Lotion Jolly 300ml',
      aliases: ['Lotion Jolly', 'Handbody Jolly'],
      kategori: 'Body Care',
    },
    {
      sku: 'SCR-BL-ROM',
      barcode: '8997236030013',
      nama: 'Scarlett Fragrance Brightening Body Lotion Romansa 300ml',
      kategori: 'Body Care',
    },
    {
      sku: 'SCR-SR-BRT',
      barcode: '8997236030055',
      nama: 'Scarlett Brightly Ever After Serum 15ml',
      kategori: 'Face Care',
    },
    {
      sku: 'SCR-FW-01',
      barcode: '8997236030099',
      nama: 'Scarlett Facial Wash 100ml',
      kategori: 'Face Care',
    },
  ];

  const stockMap: Record<string, any> = {
    'RACK A01|SKU-SOFA-01|899000100001': {
      lok: 'RACK A01',
      sku: 'SKU-SOFA-01',
      barcode: '899000100001',
      nama: 'SOFA MINIMALIS 3 SEATER GREY',
      qty: 10,
    },
    'RACK A02|SKU-SOFA-01|899000100001': {
      lok: 'RACK A02',
      sku: 'SKU-SOFA-01',
      barcode: '899000100001',
      nama: 'SOFA MINIMALIS 3 SEATER GREY',
      qty: 15,
    },
    'RACK B01|SKU-SOFA-01|899000100001': {
      lok: 'RACK B01',
      sku: 'SKU-SOFA-01',
      barcode: '899000100001',
      nama: 'SOFA MINIMALIS 3 SEATER GREY',
      qty: 20,
    },
    'RACK C01|SCR-BL-JLY|8997236030012': {
      lok: 'RACK C01',
      sku: 'SCR-BL-JLY',
      barcode: '8997236030012',
      nama: 'Scarlett Fragrance Brightening Body Lotion Jolly 300ml',
      qty: 40,
    },
    'RACK C02|SCR-BL-JLY|8997236030012': {
      lok: 'RACK C02',
      sku: 'SCR-BL-JLY',
      barcode: '8997236030012',
      nama: 'Scarlett Fragrance Brightening Body Lotion Jolly 300ml',
      qty: 25,
    },
    'RACK D01|SCR-SR-BRT|8997236030055': {
      lok: 'RACK D01',
      sku: 'SCR-SR-BRT',
      barcode: '8997236030055',
      nama: 'Scarlett Brightly Ever After Serum 15ml',
      qty: 18,
    },
  };

  return buildSmartProductIndex(master, stockMap, [], 7);
}

test('Smart Search aggregates all warehouse locations & total stock per product', () => {
  const index = makeTestCatalog();
  const res = searchSmartProducts(index, 'SOFA MINIMALIS 3 SEATER GREY');
  assert.equal(res.totalMatches, 1);
  const top = res.items[0];
  assert.equal(top.matchTier, 1);
  assert.equal(top.matchLabel, 'Cocok Persis');
  assert.equal(top.entry.sku, 'SKU-SOFA-01');
  assert.equal(top.entry.totalStock, 45);
  assert.equal(top.entry.locationCount, 3);
  assert.deepEqual(
    top.entry.locations.map((l) => [l.lok, l.qty]),
    [
      ['RACK B01', 20],
      ['RACK A02', 15],
      ['RACK A01', 10],
    ]
  );
});

test('Smart Search handles partial, out-of-order, case-insensitive, extra spaces, and light typos', () => {
  const index = makeTestCatalog();
  const queries = [
    'sofa minimalis',
    '  SOFA    grey  ',
    'minimalis grey',
    'sofa minmalis',
    'soffa minimalis',
    'sofa 3 seater',
  ];

  for (const q of queries) {
    const res = searchSmartProducts(index, q);
    assert.ok(res.items.length >= 1, `Expected match for query "${q}"`);
    assert.equal(
      res.items[0].entry.sku,
      'SKU-SOFA-01',
      `Expected SKU-SOFA-01 as top match for "${q}", got ${res.items[0].entry.sku}`
    );
  }

  // Cosmetic typo tests
  const typoLotion = searchSmartProducts(index, 'body loton joly');
  assert.ok(typoLotion.items.length >= 1);
  assert.equal(typoLotion.items[0].entry.sku, 'SCR-BL-JLY');
  assert.equal(typoLotion.items[0].matchTier, 4);

  const typoSerum = searchSmartProducts(index, 'scarlet brigtly serm');
  assert.ok(typoSerum.items.length >= 1);
  assert.equal(typoSerum.items[0].entry.sku, 'SCR-SR-BRT');
});

test('Smart Search returns all similar products so user can choose accurately and supports aliases', () => {
  const index = makeTestCatalog();
  const similar = searchSmartProducts(index, 'body lotion');
  assert.equal(similar.totalMatches, 2);
  const skus = similar.items.map((h) => h.entry.sku);
  assert.ok(skus.includes('SCR-BL-JLY'));
  assert.ok(skus.includes('SCR-BL-ROM'));

  // Alias match
  const aliasHit = searchSmartProducts(index, 'handbody jolly');
  assert.equal(aliasHit.items.length, 1);
  assert.equal(aliasHit.items[0].entry.sku, 'SCR-BL-JLY');
  assert.equal(aliasHit.items[0].matchTier, 5);
  assert.equal(aliasHit.items[0].matchedAlias, 'Handbody Jolly');
});

test('Smart Search enforces priority tiers, rejects unrelated queries, and supports pagination', () => {
  const index = makeTestCatalog();

  // Unrelated typo query must NOT falsely return random items
  const noise = searchSmartProducts(index, 'meja makan kayu jati');
  assert.equal(noise.totalMatches, 0);

  // Numeric mismatch guard: "sofa 5 seater" must NOT match "SOFA MINIMALIS 3 SEATER GREY"
  const wrongNum = searchSmartProducts(index, 'sofa 5 seater');
  assert.equal(wrongNum.totalMatches, 0);

  // Pagination test
  const page1 = searchSmartProducts(index, 'scarlett', { limit: 2, offset: 0 });
  assert.equal(page1.totalMatches, 4);
  assert.equal(page1.items.length, 2);
  assert.equal(page1.hasMore, true);

  const page2 = searchSmartProducts(index, 'scarlett', { limit: 2, offset: page1.nextOffset });
  assert.equal(page2.items.length, 2);
  assert.equal(page2.hasMore, false);
});
