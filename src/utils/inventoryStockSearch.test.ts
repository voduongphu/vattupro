import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { InboundReceipt, OutboundReceipt } from '../types/inventory.ts';
import {
  applyStockAttributeFilters,
  buildAggregatedRecords,
  mergeRecordsForInventoryReport
} from '../services/storage.ts';
import { buildNormalizedSearchTerms } from './additiveMerge.ts';
import {
  createInventoryStockMatcher,
  getDisplayDrawingText,
  indexInventoryStockRecord,
  matchesInventoryStockSearch
} from './inventoryStockSearch.ts';

describe('inventoryStockSearch', () => {
  const whMap = new Map<string, string>([
    ['wh-1', 'Kho Long Phú 1'],
    ['wh-2', 'Kho Bãi Cảng']
  ]);

  const inbounds: InboundReceipt[] = [
    {
      id: 'in-1',
      receiptCode: 'PNK26-0001',
      receiptDate: '2026-03-15',
      warehouseId: 'wh-1',
      warehouseName: 'Kho Long Phú 1',
      departmentName: 'Phòng Vật tư Dự án',
      contractNo: 'HD-EP-2026-88',
      requestNo: 'PYN-2026-12',
      attachedDocs: 'CO-CQ-BILL-009',
      supplier: 'PetroSteel VN',
      manufacturer: 'Posco Korea',
      shipment: 'SHP-PAC-01',
      packingListNo: 'PL-2026-01',
      delivererName: 'Nguyễn Giao Hàng',
      receiverName: 'Trần Thủ Kho',
      driverVehicleNo: '51C-88990',
      category: 'Đường ống áp lực',
      notes: 'Hàng nhập đợt 1 nguyên kiện niêm phong',
      createdAt: '2026-03-15T08:00:00Z',
      createdBy: 'admin_lp',
      totalQuantity: 10,
      totalWeightKg: 500,
      items: [
        {
          id: 'item-1',
          materialCode: 'VT-PIPE-01',
          materialName: 'Ống thép đúc DN100',
          unit: 'Cây',
          batchCode: 'BATCH-7788',
          packingListNo: 'PL-2026-01',
          shipment: 'SHP-PAC-01',
          packageNo: 'PKG-01/10',
          packageName: 'Kiện ống áp lực số 1',
          category: 'Đường ống áp lực',
          drawingNo: 'DWG-PID-101 Rev.A',
          manufacturer: 'Posco Korea',
          supplier: 'PetroSteel VN',
          weightKg: 500,
          quantity: 10,
          storageLocation: 'Bãi A1 - Kệ 02',
          conditionNote: 'Bọc bạt chống gỉ',
          note: 'Kiểm tra siêu âm mối hàn OK'
        }
      ]
    },
    {
      id: 'in-2',
      receiptCode: 'PNK26-0002',
      receiptDate: '2026-03-20',
      warehouseId: 'wh-1',
      warehouseName: 'Kho Long Phú 1',
      supplier: 'PetroSteel VN',
      manufacturer: 'Posco Korea',
      shipment: 'SHP-PAC-01',
      packingListNo: 'PL-2026-01',
      delivererName: 'Lê Vận Tải',
      receiverName: 'Trần Thủ Kho',
      createdAt: '2026-03-20T08:00:00Z',
      createdBy: 'admin_lp',
      totalQuantity: 5,
      totalWeightKg: 250,
      items: [
        {
          id: 'item-2',
          materialCode: 'VT-PIPE-01',
          materialName: 'Ống thép đúc DN100',
          unit: 'Cây',
          packingListNo: 'PL-2026-01',
          shipment: 'SHP-PAC-01',
          packageNo: 'PKG-01/10',
          packageName: 'Kiện ống áp lực bổ sung',
          category: 'Đường ống áp lực',
          drawingNo: 'DWG-ISO-202 Rev.B',
          manufacturer: 'Posco Korea',
          supplier: 'PetroSteel VN',
          weightKg: 250,
          quantity: 5,
          storageLocation: 'Kho K2 - Ô 05'
        }
      ]
    },
    {
      id: 'in-3',
      receiptCode: 'PNK26-0003',
      receiptDate: '2026-04-02',
      warehouseId: 'wh-2',
      warehouseName: 'Kho Bãi Cảng',
      supplier: 'Hòa Phát',
      manufacturer: 'Kitz Japan',
      shipment: 'SHP-VAL-02',
      packingListNo: 'PL-2026-02',
      delivererName: 'Phạm Tài Xế',
      receiverName: 'Ngô Kho Cảng',
      createdAt: '2026-04-02T08:00:00Z',
      createdBy: 'staff_cang',
      totalQuantity: 4,
      totalWeightKg: 80,
      items: [
        {
          id: 'item-3',
          materialCode: 'VT-VAL-99',
          materialName: 'Van bi mặt bích DN50',
          unit: 'Bộ',
          packingListNo: 'PL-2026-02',
          shipment: 'SHP-VAL-02',
          packageNo: 'BOX-09',
          packageName: 'Thùng gỗ van Kitz',
          category: 'Van công nghiệp',
          drawingNo: 'BV-VALVE-900',
          manufacturer: 'Kitz Japan',
          supplier: 'Hòa Phát',
          weightKg: 80,
          quantity: 4
        }
      ]
    }
  ];

  // Phiếu xuất ghi đè drawingNo khác để xác nhận bản vẽ lúc nhập KHÔNG bị mất khỏi tìm kiếm
  const outbounds: OutboundReceipt[] = [
    {
      id: 'out-1',
      issueCode: 'PXK26-0001',
      issueDate: '2026-03-25',
      warehouseId: 'wh-1',
      warehouseName: 'Kho Long Phú 1',
      recipientDepartment: 'Tổ lắp máy 1',
      recipientName: 'Võ Lắp Máy',
      issuerName: 'Trần Thủ Kho',
      createdAt: '2026-03-25T09:00:00Z',
      createdBy: 'admin_lp',
      totalQuantity: 2,
      totalWeightKg: 100,
      items: [
        {
          id: 'out-item-1',
          materialCode: 'VT-PIPE-01',
          materialName: 'Ống thép đúc DN100',
          unit: 'Cây',
          packingListNo: 'PL-2026-01',
          shipment: 'SHP-PAC-01',
          packageNo: 'PKG-01/10',
          packageName: 'Kiện ống áp lực bổ sung',
          category: 'Đường ống áp lực',
          drawingNo: 'DWG-OUT-OVERRIDE',
          manufacturer: 'Posco Korea',
          supplier: 'PetroSteel VN',
          weightKg: 100,
          quantity: 2
        }
      ]
    }
  ];

  it('finds stock by every distinct inbound drawing number even after newer inbound/outbound overrides', () => {
    const perWh = buildAggregatedRecords(inbounds, outbounds, whMap);
    const merged = mergeRecordsForInventoryReport(perWh);

    for (const dataset of [perWh, merged]) {
      // Bản vẽ từ phiếu nhập đầu tiên (bị ghi đè bởi in-2 và out-1)
      assert.equal(
        applyStockAttributeFilters(dataset, { searchQuery: 'DWG-PID-101' }).length,
        1
      );
      // Bản vẽ từ phiếu nhập thứ hai (bị ghi đè bởi out-1)
      assert.equal(
        applyStockAttributeFilters(dataset, { searchQuery: 'DWG-ISO-202' }).length,
        1
      );
      // Bộ lọc riêng "Bản vẽ (DWG No)" cũng phải tìm ra bản vẽ cũ
      assert.equal(
        applyStockAttributeFilters(dataset, { drawingNo: 'DWG-PID-101' }).length,
        1
      );
      // Tìm bản vẽ với dấu gạch Unicode
      assert.equal(
        applyStockAttributeFilters(dataset, { searchQuery: 'DWG–PID–101' }).length,
        1
      );
    }

    const pipeRec = merged.find((r) => r.materialCode === 'VT-PIPE-01');
    assert.ok(pipeRec);
    const displayDwg = getDisplayDrawingText(pipeRec);
    assert.ok(displayDwg.includes('DWG-PID-101 Rev.A'));
    assert.ok(displayDwg.includes('DWG-ISO-202 Rev.B'));
  });

  it('finds stock by any inbound header or item metadata (receipt code, date, contract, batch, note, vehicle, packageName, etc.)', () => {
    const perWh = buildAggregatedRecords(inbounds, outbounds, whMap);
    const merged = mergeRecordsForInventoryReport(perWh);

    const queries = [
      'PNK26-0001',
      '2026-03-15',
      '15/03/2026',
      'HD-EP-2026-88',
      'PYN-2026-12',
      'CO-CQ-BILL-009',
      '51C-88990',
      'nguyen giao hang',
      'tran thu kho',
      'niêm phong',
      'BATCH-7788',
      'chong gi',
      'sieu am moi han',
      'Kiện ống áp lực số 1',
      'Kiện ống áp lực bổ sung',
      'Phong Vat tu Du an'
    ];

    for (const q of queries) {
      const reportHits = applyStockAttributeFilters(merged, { searchQuery: q });
      assert.equal(reportHits.length, 1, `Expected merged report match for "${q}"`);
      assert.equal(reportHits[0].materialCode, 'VT-PIPE-01');

      const terms = buildNormalizedSearchTerms(q);
      const pickerHits = perWh.filter((st) => matchesInventoryStockSearch(st, terms));
      assert.equal(pickerHits.length, 1, `Expected outbound picker match for "${q}"`);
      assert.equal(pickerHits[0].materialCode, 'VT-PIPE-01');
    }

    // Truy vấn không khớp trả về 0
    assert.equal(
      applyStockAttributeFilters(merged, { searchQuery: 'KHONG-TON-TAI-XYZ' }).length,
      0
    );
  });

  it('matches warehouseName and unit as well as drawingNo on distinct items', () => {
    const perWh = buildAggregatedRecords(inbounds, outbounds, whMap);
    const terms = buildNormalizedSearchTerms('BV-VALVE-900');
    const hits = perWh.filter((st) => matchesInventoryStockSearch(st, terms));
    assert.equal(hits.length, 1);
    assert.equal(hits[0].materialCode, 'VT-VAL-99');

    assert.equal(
      applyStockAttributeFilters(perWh, { searchQuery: 'Kho Bai Cang' }).length,
      1
    );
    assert.equal(
      applyStockAttributeFilters(perWh, { searchQuery: 'Cây' }).length,
      1
    );
  });

  it('matches identically and filters 50,000 stock records rapidly via createInventoryStockMatcher', () => {
    const sharedHeader = 'PNK26-9999\n2026-05-10\n10/05/2026\nHD-SUPER-50K\nNguyễn Văn Test\nHàng thép kết cấu';
    const bigStock = Array.from({ length: 50000 }, (_, i) => ({
      id: `stk-${i}`,
      warehouseId: i % 2 === 0 ? 'wh-1' : 'wh-2',
      warehouseName: i % 2 === 0 ? 'Kho Long Phú 1' : 'Kho Bãi Cảng',
      materialCode: `VT-${String(i).padStart(5, '0')}`,
      materialName: `Vật tư thép hình ${i}`,
      unit: 'Cây',
      packingListNo: `PL-${Math.floor(i / 200)}`,
      shipment: `SHP-${Math.floor(i / 500)}`,
      manufacturer: 'Posco',
      supplier: 'PetroSteel',
      packageNo: `PKG-${Math.floor(i / 50)}`,
      packageName: `Kiện ${Math.floor(i / 50)}`,
      category: 'Kết cấu thép',
      drawingNo: i === 42424 ? 'DWG-TARGET-42424 Rev.C' : `DWG-${i % 1000}`,
      storageLocation: `Bãi A${i % 20}`,
      currentQuantity: 10,
      currentWeightKg: 100,
      inboundQuantity: 10,
      inboundWeightKg: 100,
      returnInboundQuantity: 0,
      returnInboundWeightKg: 0,
      outboundQuantity: 0,
      outboundWeightKg: 0,
      transferOutboundQuantity: 0,
      transferOutboundWeightKg: 0,
      lastUpdated: '2026-05-10',
      extraSearchChunks: [sharedHeader]
    }));

    const indexed = bigStock.map((r) => indexInventoryStockRecord(r));

    const dwgTerms = buildNormalizedSearchTerms('dwg-target-42424');
    assert.ok(dwgTerms);
    const t0 = performance.now();
    const dwgMatcher = createInventoryStockMatcher(dwgTerms);
    const dwgHits = indexed.filter((entry) => dwgMatcher(entry));
    const dwgElapsedMs = performance.now() - t0;
    assert.equal(dwgHits.length, 1);
    assert.equal(dwgHits[0].record.materialCode, 'VT-42424');
    assert.ok(dwgElapsedMs < 500, `Expected fast 50k drawing search, took ${dwgElapsedMs.toFixed(1)}ms`);

    // Tìm theo thông tin phiếu nhập dùng chung (shared header chunk được cache 1 lần)
    const headerTerms = buildNormalizedSearchTerms('hd-super-50k');
    assert.ok(headerTerms);
    const t1 = performance.now();
    const headerMatcher = createInventoryStockMatcher(headerTerms);
    const headerHits = indexed.filter((entry) => headerMatcher(entry));
    const headerElapsedMs = performance.now() - t1;
    assert.equal(headerHits.length, 50000);
    assert.ok(headerElapsedMs < 500, `Expected fast 50k shared-chunk search, took ${headerElapsedMs.toFixed(1)}ms`);

    // Tìm không khớp bất kỳ dòng nào
    const missTerms = buildNormalizedSearchTerms('khong-bao-gio-khop-99999');
    assert.ok(missTerms);
    const missMatcher = createInventoryStockMatcher(missTerms);
    assert.equal(indexed.filter((entry) => missMatcher(entry)).length, 0);
  });
});
