import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { InventoryStockRecord, OutboundItemDetail } from '../types/inventory.ts';
import {
  applySuggestedPackageToOutboundRow,
  buildStockPackageIndex,
  countAvailablePackagesForRow,
  findAvailablePackagesForMaterial
} from './outboundPackageSuggest.ts';

function makeStock(overrides: Partial<InventoryStockRecord>): InventoryStockRecord {
  return {
    id: overrides.id || 'stk-1',
    warehouseId: overrides.warehouseId || 'wh-01',
    warehouseName: overrides.warehouseName || 'Kho Long Phú 1',
    materialCode: overrides.materialCode || 'PIPE-DN200-S40',
    materialName: overrides.materialName || 'Ống thép đúc DN200 SCH40',
    unit: overrides.unit || 'Cây',
    packingListNo: overrides.packingListNo || 'PL-01',
    shipment: overrides.shipment || 'SHP-01',
    manufacturer: overrides.manufacturer || 'Nippon',
    supplier: overrides.supplier || 'PTSC',
    packageNo: overrides.packageNo ?? 'PKG-01',
    packageName: overrides.packageName || '',
    category: overrides.category || 'Hạng mục lắp đặt',
    drawingNo: overrides.drawingNo || 'DWG-101',
    storageLocation: overrides.storageLocation || 'Bãi A1',
    currentQuantity: overrides.currentQuantity ?? 10,
    currentWeightKg: overrides.currentWeightKg ?? 1000,
    inboundQuantity: overrides.inboundQuantity ?? 10,
    inboundWeightKg: overrides.inboundWeightKg ?? 1000,
    returnInboundQuantity: 0,
    returnInboundWeightKg: 0,
    outboundQuantity: 0,
    outboundWeightKg: 0,
    transferOutboundQuantity: 0,
    transferOutboundWeightKg: 0,
    lastUpdated: '2026-11-30T00:00:00.000Z'
  };
}

function makeRow(overrides: Partial<OutboundItemDetail> = {}): OutboundItemDetail {
  return {
    id: overrides.id || 'row-1',
    materialCode: overrides.materialCode ?? 'PIPE-DN200-S40',
    materialName: overrides.materialName ?? 'Ống thép đúc DN200 SCH40',
    unit: overrides.unit ?? 'Cây',
    batchCode: overrides.batchCode ?? '',
    packingListNo: overrides.packingListNo ?? 'N/A',
    shipment: overrides.shipment ?? 'N/A',
    packageNo: overrides.packageNo ?? '',
    packageName: overrides.packageName ?? '',
    category: overrides.category ?? 'Vật tư dự án',
    drawingNo: overrides.drawingNo ?? '',
    manufacturer: overrides.manufacturer ?? 'N/A',
    supplier: overrides.supplier ?? 'N/A',
    quantity: overrides.quantity ?? 2,
    weightKg: overrides.weightKg ?? 0,
    purpose: '',
    note: ''
  };
}

describe('outboundPackageSuggest', () => {
  const records: InventoryStockRecord[] = [
    makeStock({
      id: 'stk-pkg-01',
      warehouseId: 'wh-01',
      packageNo: 'PKG-01',
      packingListNo: 'PL-2026-01',
      shipment: 'SHP-01',
      drawingNo: 'DWG-A1',
      currentQuantity: 12,
      currentWeightKg: 1200
    }),
    makeStock({
      id: 'stk-pkg-02',
      warehouseId: 'wh-01',
      packageNo: 'PKG-02',
      packingListNo: 'PL-2026-02',
      shipment: 'SHP-02',
      drawingNo: 'DWG-A2',
      currentQuantity: 5,
      currentWeightKg: 500
    }),
    makeStock({
      id: 'stk-pkg-zero',
      warehouseId: 'wh-01',
      packageNo: 'PKG-EMPTY',
      currentQuantity: 0,
      currentWeightKg: 0
    }),
    makeStock({
      id: 'stk-pkg-other-wh',
      warehouseId: 'wh-02',
      warehouseName: 'Kho Long Thành',
      packageNo: 'PKG-LT-09',
      currentQuantity: 20,
      currentWeightKg: 2000
    }),
    makeStock({
      id: 'stk-valve-01',
      warehouseId: 'wh-02',
      warehouseName: 'Kho Long Thành',
      materialCode: 'VLV-DN100-600',
      materialName: 'Van cầu áp lực cao DN100',
      unit: 'Cái',
      packageNo: 'BOX-99',
      currentQuantity: 4,
      currentWeightKg: 160
    })
  ];

  const index = buildStockPackageIndex(records);

  it('suggests only in-stock packages in the selected warehouse when matching by materialCode', () => {
    const suggestions = findAvailablePackagesForMaterial({
      index,
      materialCode: 'PIPE-DN200-S40',
      materialName: '',
      selectedWarehouseId: 'wh-01'
    });

    assert.equal(suggestions.length, 2);
    assert.deepEqual(
      suggestions.map((s) => s.stock.packageNo),
      ['PKG-01', 'PKG-02']
    );
    assert.equal(suggestions[0].remainingQty, 12);
    assert.equal(suggestions[0].inSelectedWarehouse, true);
  });

  it('suggests in-stock packages when matching by materialName (exact or Vietnamese partial)', () => {
    const exact = findAvailablePackagesForMaterial({
      index,
      materialCode: '',
      materialName: 'Ống thép đúc DN200 SCH40',
      selectedWarehouseId: 'wh-01'
    });
    assert.equal(exact.length, 2);

    const partialNoAccent = findAvailablePackagesForMaterial({
      index,
      materialCode: '',
      materialName: 'van cau ap luc',
      selectedWarehouseId: 'wh-01'
    });
    // Not in wh-01, falls back to wh-02 marked as inSelectedWarehouse: false
    assert.equal(partialNoAccent.length, 1);
    assert.equal(partialNoAccent[0].stock.packageNo, 'BOX-99');
    assert.equal(partialNoAccent[0].inSelectedWarehouse, false);
  });

  it('shows all packages on focus even if input already has a value, and filters when filterByQuery is true', () => {
    const onFocusAll = findAvailablePackagesForMaterial({
      index,
      materialCode: 'PIPE-DN200-S40',
      selectedWarehouseId: 'wh-01',
      packageQuery: 'PKG-01',
      filterByQuery: false
    });
    assert.equal(onFocusAll.length, 2);

    const filtered = findAvailablePackagesForMaterial({
      index,
      materialCode: 'PIPE-DN200-S40',
      selectedWarehouseId: 'wh-01',
      packageQuery: 'PKG-02',
      filterByQuery: true
    });
    assert.equal(filtered.length, 1);
    assert.equal(filtered[0].stock.packageNo, 'PKG-02');
  });

  it('deducts quantity already allocated on other rows of the same form', () => {
    const row0 = makeRow({
      id: 'row-0',
      packageNo: 'PKG-01',
      packingListNo: 'PL-2026-01',
      shipment: 'SHP-01',
      drawingNo: 'DWG-A1',
      category: 'Hạng mục lắp đặt',
      quantity: 9,
      weightKg: 900
    });
    const row1 = makeRow({ id: 'row-1', packageNo: '', quantity: 1 });

    const suggestions = findAvailablePackagesForMaterial({
      index,
      materialCode: 'PIPE-DN200-S40',
      selectedWarehouseId: 'wh-01',
      formItems: [row0, row1],
      currentRowIndex: 1,
      currentRow: row1
    });

    const pkg01 = suggestions.find((s) => s.stock.packageNo === 'PKG-01');
    const pkg02 = suggestions.find((s) => s.stock.packageNo === 'PKG-02');
    assert.ok(pkg01 && pkg02);
    assert.equal(pkg01.allocatedInOtherRowsQty, 9);
    assert.equal(pkg01.remainingQty, 3);
    assert.equal(pkg02.remainingQty, 5);
    // PKG-02 has higher remainingQty (5 > 3), so it sorts first
    assert.equal(suggestions[0].stock.packageNo, 'PKG-02');
  });

  it('counts in-stock packages accurately and applies selected package metadata cleanly', () => {
    const countWh1 = countAvailablePackagesForRow(index, 'PIPE-DN200-S40', '', 'wh-01');
    assert.deepEqual(countWh1, { count: 2, inSelectedWarehouse: true });

    const updated = applySuggestedPackageToOutboundRow(
      makeRow({ materialCode: '', materialName: 'Ống thép đúc DN200 SCH40', quantity: 3, weightKg: 0 }),
      records[1],
      5
    );
    assert.equal(updated.materialCode, 'PIPE-DN200-S40');
    assert.equal(updated.packageNo, 'PKG-02');
    assert.equal(updated.packingListNo, 'PL-2026-02');
    assert.equal(updated.shipment, 'SHP-02');
    assert.equal(updated.drawingNo, 'DWG-A2');
    assert.equal(updated.quantity, 3);
    assert.equal(updated.weightKg, 300);
  });
});
