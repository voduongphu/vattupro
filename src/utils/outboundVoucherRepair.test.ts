import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as XLSX from 'xlsx';
import { parseInboundExcel, parseOutboundExcel } from '../services/excelService.ts';
import { buildAggregatedRecords } from '../services/storage.ts';
import type {
  InboundItemDetail,
  InboundReceipt,
  OutboundItemDetail,
  OutboundReceipt,
  Warehouse
} from '../types/inventory.ts';
import {
  looksLikeOutboundIssueCode,
  looksLikePycCode,
  normalizeOutboundItemRowPycVsIssueCode,
  repairConfusedOutboundReceipts
} from './outboundVoucherRepair.ts';

function buildXlsxFile(aoa: any[][], fileName = 'outbound.xlsx', sheetName = 'XuatKho'): File {
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet(aoa);
  XLSX.utils.book_append_sheet(wb, ws, sheetName);
  const buf = XLSX.write(wb, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer;
  return new File([buf], fileName, {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  });
}

function makeOutboundItem(
  overrides: Partial<OutboundItemDetail> &
    Pick<OutboundItemDetail, 'id' | 'materialCode' | 'materialName' | 'unit' | 'quantity' | 'weightKg'>
): OutboundItemDetail {
  return {
    packingListNo: 'PL-01',
    shipment: 'SHP-01',
    packageNo: 'PKG-01',
    packageName: 'Kiện 1',
    category: 'Piping',
    drawingNo: 'DWG-01',
    manufacturer: 'NSX A',
    supplier: 'NCC A',
    warehouseName: 'Kho Long Phú 1',
    ...overrides
  };
}

function makeInboundItem(
  overrides: Partial<InboundItemDetail> &
    Pick<InboundItemDetail, 'id' | 'materialCode' | 'materialName' | 'unit' | 'quantity' | 'weightKg'>
): InboundItemDetail {
  return {
    packingListNo: 'PL-01',
    shipment: 'SHP-01',
    packageNo: 'PKG-01',
    packageName: 'Kiện 1',
    category: 'Piping',
    drawingNo: 'DWG-01',
    manufacturer: 'NSX A',
    supplier: 'NCC A',
    warehouseName: 'Kho Long Phú 1',
    ...overrides
  };
}

function makeOutboundReceipt(
  overrides: Partial<OutboundReceipt> & Pick<OutboundReceipt, 'id' | 'issueCode' | 'issueDate' | 'items'>
): OutboundReceipt {
  const totalQuantity = overrides.items.reduce((s, it) => s + it.quantity, 0);
  const totalWeightKg = overrides.items.reduce((s, it) => s + it.weightKg, 0);
  return {
    warehouseId: 'wh-lp1',
    warehouseName: 'Kho Long Phú 1',
    requestNo: '',
    recipientDepartment: 'Tổ 1',
    recipientName: 'Nguyễn Văn A',
    issuerName: 'Admin',
    createdAt: `${overrides.issueDate}T08:00:00.000Z`,
    createdBy: 'admin',
    totalQuantity,
    totalWeightKg,
    ...overrides
  };
}

const sampleWarehouses: Warehouse[] = [
  {
    id: 'wh-lp1',
    code: 'KHO-LP1',
    shortCode: 'LP1',
    name: 'Kho Long Phú 1',
    location: 'Long Phú',
    type: 'covered',
    status: 'active',
    createdAt: '2026-01-01T00:00:00.000Z'
  }
];

describe('outboundVoucherRepair & Excel PYC separation', () => {
  it('classifies PX vs PYC/PDX/MR voucher patterns accurately', () => {
    assert.equal(looksLikeOutboundIssueCode('PX-260301-LP1-001'), true);
    assert.equal(looksLikeOutboundIssueCode('PXK26-0005'), true);
    assert.equal(looksLikeOutboundIssueCode('001/PXK-2026'), true);
    assert.equal(looksLikeOutboundIssueCode('PYC26-0001'), false);

    assert.equal(looksLikePycCode('PYC26-0001'), true);
    assert.equal(looksLikePycCode('PĐX-2026-003'), true);
    assert.equal(looksLikePycCode('LP1-T08-CDS-MR-0001'), true);
    assert.equal(looksLikePycCode('YCVT-12'), true);
    assert.equal(looksLikePycCode('PX-260301-LP1-001'), false);
    assert.equal(looksLikePycCode('PXK-PYC-01'), false);
  });

  it('parseOutboundExcel keeps issueCode separate from requestNo and ignores "Số lượng yêu cầu" for requestNo', async () => {
    const file = buildXlsxFile([
      [
        'Số phiếu xuất kho (*)',
        'Số phiếu yêu cầu',
        'Kho xuất (*)',
        'Mã vật tư (*)',
        'Tên vật tư (*)',
        'ĐVT (*)',
        'Số lượng yêu cầu',
        'Số lượng thực xuất (*)',
        'Khối lượng (Kg)'
      ],
      ['PX-260310-LP1-001', 'PYC26-0088', 'Kho Long Phú 1', 'VT-01', 'Ống thép DN100', 'Ống', 10, 8, 800]
    ]);

    const res = await parseOutboundExcel(file);
    assert.equal(res.success, true);
    assert.equal(res.data.length, 1);
    const row0 = res.data[0] as any;
    assert.equal(row0.issueCode, 'PX-260310-LP1-001');
    assert.equal(row0.requestNo, 'PYC26-0088');
    assert.equal(row0.quantity, 8);
  });

  it('parseOutboundExcel extracts sheet header metadata without letting PYC overwrite issueCode', async () => {
    const file = buildXlsxFile([
      ['PHIẾU XUẤT KHO'],
      ['Số phiếu xuất:', 'PXK-2026-019', '', 'Số phiếu yêu cầu:', 'LP1-T08-CDS-MR-0042'],
      ['Kho xuất:', 'Kho Long Phú 1'],
      ['STT', 'Mã vật tư', 'Tên vật tư', 'ĐVT', 'Số lượng xuất', 'Khối lượng'],
      [1, 'PIPE-100', 'Ống thép A106', 'Cây', 5, 500]
    ]);

    const res = await parseOutboundExcel(file);
    assert.equal(res.success, true);
    assert.equal(res.data.length, 1);
    const row0 = res.data[0] as any;
    assert.equal(row0.issueCode, 'PXK-2026-019');
    assert.equal(row0.requestNo, 'LP1-T08-CDS-MR-0042');
  });

  it('parseOutboundExcel rescues swapped or PYC-polluted "Số phiếu" column cells', async () => {
    const file = buildXlsxFile([
      ['Số phiếu', 'Số PYC / PĐX', 'Kho xuất', 'Mã vật tư', 'Tên vật tư', 'ĐVT', 'Số lượng', 'Khối lượng'],
      ['PYC26-0010', 'PX-260310-LP1-002', 'Kho Long Phú 1', 'VT-A', 'Van cổng DN80', 'Cái', 2, 40],
      ['LP1-T08-CDS-MR-0099', '', 'Kho Long Phú 1', 'VT-B', 'Mặt bích DN80', 'Cái', 4, 20]
    ]);

    const res = await parseOutboundExcel(file);
    assert.equal(res.success, true);
    assert.equal(res.data.length, 2);

    const row0 = res.data[0] as any;
    const row1 = res.data[1] as any;
    assert.equal(row0.issueCode, 'PX-260310-LP1-002');
    assert.equal(row0.requestNo, 'PYC26-0010');

    assert.equal(row1.issueCode, undefined);
    assert.equal(row1.requestNo, 'LP1-T08-CDS-MR-0099');
  });

  it('parseInboundExcel keeps receiptCode separate from PYC/Đề xuất headers regardless of column order', async () => {
    const file = buildXlsxFile(
      [
        ['Số phiếu đề xuất', 'Số phiếu nhập (*)', 'Kho tiếp nhận (*)', 'Mã vật tư (*)', 'Tên vật tư (*)', 'ĐVT', 'Số lượng', 'Khối lượng'],
        ['PYC-2026-01', 'PNK-2026-07', 'Kho Long Phú 1', 'VT-01', 'Ống thép DN100', 'Ống', 10, 1000]
      ],
      'inbound.xlsx',
      'NhapKho'
    );

    const res = await parseInboundExcel(file);
    assert.equal(res.success, true);
    assert.equal(res.data.length, 1);
    const row0 = res.data[0] as any;
    assert.equal(row0.receiptCode, 'PNK-2026-07');
    assert.equal(row0.requestNo, 'PYC-2026-01');
  });

  it('normalizes item row directly when issueCode equals requestNo with non-PX code', () => {
    const row: any = { issueCode: 'REQ-CUSTOM-01', requestNo: 'REQ-CUSTOM-01' };
    normalizeOutboundItemRowPycVsIssueCode(row);
    assert.equal(row.issueCode, undefined);
    assert.equal(row.requestNo, 'REQ-CUSTOM-01');
  });

  it('repairConfusedOutboundReceipts deduplicates PYC duplicate against matching PX receipt and fixes negative stock', () => {
    const inbounds: InboundReceipt[] = [
      {
        id: 'in-1',
        receiptCode: 'PNK-001',
        receiptDate: '2026-03-01',
        warehouseId: 'wh-lp1',
        warehouseName: 'Kho Long Phú 1',
        supplier: 'NCC A',
        shipment: 'SHP-01',
        packingListNo: 'PL-01',
        delivererName: 'Giao hang',
        receiverName: 'Thu kho',
        createdBy: 'admin',
        createdAt: '2026-03-01T00:00:00.000Z',
        totalQuantity: 10,
        totalWeightKg: 1000,
        items: [
          makeInboundItem({
            id: 'in-item-1',
            materialCode: 'VT-PIPE-100',
            materialName: 'Ống thép DN100',
            unit: 'Ống',
            quantity: 10,
            weightKg: 1000,
            batchCode: 'BATCH-01'
          })
        ]
      }
    ];

    const confusedOutbounds: OutboundReceipt[] = [
      makeOutboundReceipt({
        id: 'out-valid',
        issueCode: 'PX-260305-LP1-001',
        issueDate: '2026-03-05',
        requestNo: 'PYC26-0001',
        createdAt: '2026-03-05T08:00:00.000Z',
        items: [
          makeOutboundItem({
            id: 'oi-1',
            materialCode: 'VT-PIPE-100',
            materialName: 'Ống thép DN100',
            unit: 'Ống',
            quantity: 8,
            weightKg: 800,
            batchCode: 'BATCH-01'
          })
        ]
      }),
      makeOutboundReceipt({
        id: 'out-dup-pyc',
        issueCode: 'PYC26-0001',
        issueDate: '2026-03-05',
        requestNo: '',
        createdAt: '2026-03-05T08:05:00.000Z',
        items: [
          makeOutboundItem({
            id: 'oi-2',
            materialCode: 'VT-PIPE-100',
            materialName: 'Ống thép DN100',
            unit: 'Ống',
            quantity: 8,
            weightKg: 800,
            batchCode: 'BATCH-01'
          })
        ]
      })
    ];

    const whMap = new Map<string, string>([['wh-lp1', 'Kho Long Phú 1']]);

    // Before repair: 10 in - (8 + 8) out = -6 (âm kho!)
    const brokenAgg = buildAggregatedRecords(inbounds, confusedOutbounds, whMap);
    assert.equal(brokenAgg[0].outboundQuantity, 16);
    assert.equal(brokenAgg[0].currentQuantity, -6);

    const repair = repairConfusedOutboundReceipts(confusedOutbounds, sampleWarehouses, {
      nowTs: 1700000000000
    });
    assert.equal(repair.changed, true);
    assert.equal(repair.deduplicatedCount, 1);
    assert.equal(repair.receipts.length, 1);
    assert.equal(repair.receipts[0].issueCode, 'PX-260305-LP1-001');
    assert.ok(repair.obsoleteTombstoneKeys.includes('out-dup-pyc'));
    assert.ok(repair.obsoleteTombstoneKeys.includes('PYC26-0001'));

    // After repair: 10 in - 8 out = 2 remaining
    const fixedAgg = buildAggregatedRecords(inbounds, repair.receipts, whMap);
    assert.equal(fixedAgg[0].outboundQuantity, 8);
    assert.equal(fixedAgg[0].currentQuantity, 2);

    // Idempotent on clean data
    const secondPass = repairConfusedOutboundReceipts(repair.receipts, sampleWarehouses, {
      nowTs: 1700000000100
    });
    assert.equal(secondPass.changed, false);
  });

  it('swaps reversed PX/PYC receipt and repairs standalone PYC receipt while preserving distinct PX receipts sharing one PYC', () => {
    const input: OutboundReceipt[] = [
      // Legit multiple PX receipts sharing same PYC26-0010 (different deliveries/quantities)
      makeOutboundReceipt({
        id: 'out-legit-1',
        issueCode: 'PX-260302-LP1-001',
        issueDate: '2026-03-02',
        requestNo: 'PYC26-0010',
        items: [
          makeOutboundItem({
            id: 'i1',
            materialCode: 'VT-01',
            materialName: 'Thép',
            unit: 'Cây',
            quantity: 3,
            weightKg: 300
          })
        ]
      }),
      makeOutboundReceipt({
        id: 'out-legit-2',
        issueCode: 'PX-260303-LP1-002',
        issueDate: '2026-03-03',
        requestNo: 'PYC26-0010',
        items: [
          makeOutboundItem({
            id: 'i2',
            materialCode: 'VT-01',
            materialName: 'Thép',
            unit: 'Cây',
            quantity: 4,
            weightKg: 400
          })
        ]
      }),
      // Swapped receipt
      makeOutboundReceipt({
        id: 'out-swapped',
        issueCode: 'PYC26-0077',
        issueDate: '2026-03-04',
        requestNo: 'PX-260304-LP1-007',
        items: [
          makeOutboundItem({
            id: 'i3',
            materialCode: 'VT-02',
            materialName: 'Van',
            unit: 'Cái',
            quantity: 5,
            weightKg: 500
          })
        ]
      }),
      // Standalone PYC-only receipt
      makeOutboundReceipt({
        id: 'out-pyc-only',
        issueCode: 'LP1-T08-CDS-MR-0005',
        issueDate: '2026-03-05',
        requestNo: '',
        items: [
          makeOutboundItem({
            id: 'i4',
            materialCode: 'VT-03',
            materialName: 'Co hàn',
            unit: 'Cái',
            quantity: 2,
            weightKg: 200
          })
        ]
      })
    ];

    const res = repairConfusedOutboundReceipts(input, sampleWarehouses, { nowTs: 1700000001000 });
    assert.equal(res.changed, true);
    assert.equal(res.repairedCount, 2);
    assert.equal(res.deduplicatedCount, 0);
    assert.equal(res.receipts.length, 4);

    // Both legit PX receipts sharing PYC26-0010 remain intact
    const legitForPyc10 = res.receipts.filter((r) => r.requestNo === 'PYC26-0010');
    assert.equal(legitForPyc10.length, 2);
    assert.deepEqual(
      legitForPyc10.map((r) => r.issueCode),
      ['PX-260302-LP1-001', 'PX-260303-LP1-002']
    );

    // Swapped receipt fixed cleanly
    const swappedFixed = res.receipts.find((r) => r.requestNo === 'PYC26-0077');
    assert.ok(swappedFixed);
    assert.equal(swappedFixed.issueCode, 'PX-260304-LP1-007');

    // Standalone MR receipt assigned clean PX code and preserved requestNo
    const mrFixed = res.receipts.find((r) => r.requestNo === 'LP1-T08-CDS-MR-0005');
    assert.ok(mrFixed);
    assert.equal(looksLikeOutboundIssueCode(mrFixed.issueCode), true);
    assert.equal(looksLikePycCode(mrFixed.issueCode), false);
    assert.ok(res.obsoleteTombstoneKeys.includes('out-pyc-only'));
    assert.ok(res.obsoleteTombstoneKeys.includes('LP1-T08-CDS-MR-0005'));

    // Second pass does nothing
    const second = repairConfusedOutboundReceipts(res.receipts, sampleWarehouses, {
      nowTs: 1700000002000
    });
    assert.equal(second.changed, false);
  });
});
