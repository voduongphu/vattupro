import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { OutboundReceipt, Warehouse } from '../types/inventory.ts';
import {
  MGMER_START_DATE,
  formatMgmerCodeFromPyc,
  extractSystemFromPyc,
  isLongPhu1Warehouse,
  generateMgmerRecords,
  formatMgmerBilingualDate
} from './mgmerGenerator.ts';
import { buildPrintPageMarginCss } from './printPageHeaders.ts';

const SAMPLE_WAREHOUSES: Warehouse[] = [
  {
    id: 'wh-lp1',
    code: 'LP1-T08-PMT',
    shortCode: 'LP1',
    name: 'Kho Long Phú 1',
    location: 'Sóc Trăng / Cần Thơ',
    type: 'covered',
    status: 'active',
    createdAt: '2026-01-01T00:00:00Z'
  },
  {
    id: 'wh-ltia',
    code: 'LTIA-4.9',
    shortCode: 'LT',
    name: 'Kho SBQT Long Thành',
    location: 'Đồng Nai',
    type: 'open_yard',
    status: 'active',
    createdAt: '2026-01-01T00:00:00Z'
  },
  {
    id: 'wh-lp2',
    code: 'LP2-MAIN',
    shortCode: 'LP2',
    name: 'Kho Long Phú 2',
    location: 'Sóc Trăng',
    type: 'covered',
    status: 'active',
    createdAt: '2026-01-01T00:00:00Z'
  }
];

function makeOutbound(overrides: Partial<OutboundReceipt>): OutboundReceipt {
  return {
    id: overrides.id || 'out-1',
    issueCode: overrides.issueCode || 'PX-LP-2026-0001',
    issueDate: overrides.issueDate || '2026-12-05',
    warehouseId: overrides.warehouseId || 'wh-lp1',
    warehouseName: overrides.warehouseName || 'Kho Long Phú 1',
    requestNo: overrides.requestNo ?? 'LP1-T08-CDS-MR-0001',
    recipientDepartment: overrides.recipientDepartment || 'Tổ thi công',
    recipientName: overrides.recipientName || 'Lê Văn Hên',
    issuerName: overrides.issuerName || 'Phan Đăng Khoa',
    category: overrides.category || 'CDS',
    items: overrides.items || [
      {
        id: 'item-1',
        materialCode: 'SOLE PLATE FOR CONDENSER',
        materialName: 'BUNDLE Nº1 SOLE PLATE FOR CONDENSER SUPPORT',
        unit: 'Pcs',
        packingListNo: 'PL-01',
        shipment: 'SH-01',
        manufacturer: 'MFR',
        supplier: 'SUP',
        packageNo: 'PKG-01',
        packageName: 'PKG',
        category: 'CDS',
        drawingNo: 'LP1-AFW-10MAG-M-M1C-DSU-0032',
        weightKg: 100,
        quantity: 4,
        note: '9270'
      }
    ],
    totalQuantity: overrides.totalQuantity ?? 4,
    totalWeightKg: overrides.totalWeightKg ?? 100,
    createdAt: '2026-12-05T08:00:00Z',
    createdBy: 'Admin',
    ...overrides
  };
}

describe('mgmerGenerator', () => {
  it('converts PYC codes into official LP1-PTSC08-<SYS>-MGMER-XXXX format', () => {
    assert.equal(formatMgmerCodeFromPyc('LP1-T08-CDS-MR-0001'), 'LP1-PTSC08-CDS-MGMER-0001');
    assert.equal(formatMgmerCodeFromPyc('LP1-T08-CDS-MR 0001'), 'LP1-PTSC08-CDS-MGMER-0001');
    assert.equal(formatMgmerCodeFromPyc('LP1-T08-DUCT-MR-12'), 'LP1-PTSC08-DUCT-MGMER-0012');
    assert.equal(formatMgmerCodeFromPyc('LP1-PTSC08-CDS-MR-0003'), 'LP1-PTSC08-CDS-MGMER-0003');
    assert.equal(formatMgmerCodeFromPyc('LP1-CDS-MR-0005'), 'LP1-PTSC08-CDS-MGMER-0005');
    assert.equal(formatMgmerCodeFromPyc('PYC26-0009', 'PIPING'), 'LP1-PTSC08-PIPING-MGMER-0009');
  });

  it('extracts system/category accurately from PYC or fallback', () => {
    assert.equal(extractSystemFromPyc('LP1-T08-CDS-MR-0001'), 'CDS');
    assert.equal(extractSystemFromPyc('LP1-T08-DUCTING-MR 0004'), 'DUCTING');
    assert.equal(extractSystemFromPyc('PYC-0001', 'PIPING'), 'PIPING');
  });

  it('matches ONLY Long Phu 1 project warehouses and excludes other warehouses', () => {
    assert.equal(isLongPhu1Warehouse({ warehouseId: 'wh-lp1', warehouseName: 'Kho Long Phú 1' }, SAMPLE_WAREHOUSES), true);
    assert.equal(isLongPhu1Warehouse({ warehouseName: 'Dự án Long Phu 1' }), true);
    assert.equal(isLongPhu1Warehouse({ code: 'LP1-T08-PMT' }), true);

    assert.equal(isLongPhu1Warehouse({ warehouseId: 'wh-ltia', warehouseName: 'Kho SBQT Long Thành' }, SAMPLE_WAREHOUSES), false);
    assert.equal(isLongPhu1Warehouse({ warehouseId: 'wh-lp2', warehouseName: 'Kho Long Phú 2' }, SAMPLE_WAREHOUSES), false);
    assert.equal(isLongPhu1Warehouse({ warehouseName: 'Kho Cát Lái' }), false);
  });

  it('enforces 2026-01-01 date cutoff (all of 2026) and Long Phu 1 warehouse filter', () => {
    const outbounds: OutboundReceipt[] = [
      // Excluded: before 2026-01-01
      makeOutbound({
        id: 'old-lp1-2025',
        issueCode: 'PX-LP-2025-0999',
        issueDate: '2025-12-31',
        requestNo: 'LP1-T08-CDS-MR-0000'
      }),
      // Excluded: wrong warehouse (LTIA)
      makeOutbound({
        id: 'other-wh',
        issueCode: 'PX-LT-2026-0001',
        issueDate: '2026-05-12',
        warehouseId: 'wh-ltia',
        warehouseName: 'Kho SBQT Long Thành',
        requestNo: 'LTIA-T08-CDS-MR-0001'
      }),
      // Excluded: wrong warehouse (Long Phu 2)
      makeOutbound({
        id: 'lp2-wh',
        issueCode: 'PX-LP2-2026-0001',
        issueDate: '2026-08-03',
        warehouseId: 'wh-lp2',
        warehouseName: 'Kho Long Phú 2',
        requestNo: 'LP2-T08-CDS-MR-0001'
      }),
      // Excluded: missing PYC
      makeOutbound({
        id: 'no-pyc',
        issueCode: 'PX-LP-2026-0102',
        issueDate: '2026-10-04',
        requestNo: ''
      }),
      // Included: Jan-Nov 2026 receipt in Long Phu 1 (exact start date 2026-01-01)
      makeOutbound({
        id: 'ok-jan',
        issueCode: 'PX-LP-2026-0010',
        issueDate: MGMER_START_DATE,
        requestNo: 'LP1-T08-PIPE-MR-0001',
        category: 'PIPE'
      }),
      // Included: Oct 2026 receipt in Long Phu 1
      makeOutbound({
        id: 'ok-1',
        issueCode: 'PX-LP-2026-0201',
        issueDate: '2026-10-06',
        requestNo: 'LP1-T08-CDS-MR-0001',
        items: [
          {
            id: 'a1',
            materialCode: 'M-01',
            materialName: 'Plate A',
            unit: 'Pcs',
            packingListNo: 'PL1',
            shipment: 'S1',
            manufacturer: '',
            supplier: '',
            packageNo: 'PK1',
            packageName: '',
            category: 'CDS',
            drawingNo: 'DWG-01',
            weightKg: 10,
            quantity: 4,
            note: '9270'
          }
        ]
      }),
      // Included & grouped with ok-1 (same PYC with space vs hyphen)
      makeOutbound({
        id: 'ok-2',
        issueCode: 'PX-LP-2026-0202',
        issueDate: '2026-10-08',
        requestNo: 'LP1-T08-CDS-MR 0001',
        items: [
          {
            id: 'a2',
            materialCode: 'M-02',
            materialName: 'Bolt B',
            unit: 'Pcs',
            packingListNo: 'PL1',
            shipment: 'S1',
            manufacturer: '',
            supplier: '',
            packageNo: 'PK2',
            packageName: '',
            category: 'CDS',
            drawingNo: 'DWG-02',
            weightKg: 20,
            quantity: 96,
            note: '9262B'
          }
        ]
      }),
      // Included: Dec 2026 receipt in Long Phu 1 (remains included without duplication)
      makeOutbound({
        id: 'ok-3',
        issueCode: 'PX-LP-2026-0203',
        issueDate: '2026-12-08',
        requestNo: 'LP1-T08-DUCT-MR-0002',
        category: 'DUCT'
      })
    ];

    const records = generateMgmerRecords({ outbounds, warehouses: SAMPLE_WAREHOUSES });
    assert.equal(records.length, 3);

    // Sorted newest first: DUCT-0002 (Dec 8), CDS-0001 (Oct 8), PIPE-0001 (Jan 1)
    assert.equal(records[0].mgmerCode, 'LP1-PTSC08-DUCT-MGMER-0002');
    assert.equal(records[0].system, 'DUCT');

    assert.equal(records[1].mgmerCode, 'LP1-PTSC08-CDS-MGMER-0001');
    assert.equal(records[1].system, 'CDS');
    assert.equal(records[1].date, '2026-10-08');
    assert.equal(records[1].sourceReceipts.length, 2);
    assert.equal(records[1].items.length, 2);
    assert.equal(records[1].totalQuantity, 100);

    assert.equal(records[2].mgmerCode, 'LP1-PTSC08-PIPE-MGMER-0001');
    assert.equal(records[2].date, '2026-01-01');
  });

  it('formats bilingual Can Tho date lines and MGMER landscape @page CSS', () => {
    const dt = formatMgmerBilingualDate('2026-12-06');
    assert.equal(dt.vi, 'Cần Thơ, ngày 06 tháng 12 năm 2026');
    assert.equal(dt.en, 'Can Tho, date 06 month 12 year 2026');

    const css = buildPrintPageMarginCss({
      pageSize: 'A4 landscape',
      horizontalMargin: '10mm',
      firstPageTopMargin: '8mm',
      bottomMargin: '12mm',
      preset: 'mgmer'
    });
    assert.match(css, /size:\s*A4 landscape/);
    assert.match(css, /@top-center\s*\{\s*content:\s*"";\s*\}/);
    assert.match(css, /"Page " counter\(page\) " of " counter\(pages\)/);
  });
});
