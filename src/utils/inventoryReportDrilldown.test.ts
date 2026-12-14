import test from 'node:test';
import assert from 'node:assert/strict';
import {
  InboundReceipt,
  InventoryStockRecord,
  OutboundReceipt
} from '../types/inventory';
import {
  buildAggregatedRecords,
  mergeRecordsForInventoryReport
} from '../services/storage';
import { findRelatedVouchersForStockRecord } from './inventoryReportDrilldown';

const WH_MAP = new Map<string, string>([
  ['wh-1', 'Kho Trung Tâm'],
  ['wh-2', 'Bãi Ống']
]);

function makeInbound(overrides: Partial<InboundReceipt> = {}): InboundReceipt {
  return {
    id: 'in-1',
    receiptCode: 'PN-KTT-2026-0001',
    receiptDate: '2026-03-01',
    warehouseId: 'wh-1',
    warehouseName: 'Kho Trung Tâm',
    supplier: 'Việt Xuân Mới',
    shipment: 'SHP-01',
    packingListNo: 'PL-01',
    delivererName: 'Nguyễn Văn A',
    receiverName: 'Thủ kho',
    driverVehicleNo: '76C-12345',
    items: [],
    packageCount: 1,
    totalQuantity: 0,
    totalWeightKg: 0,
    totalAmount: 0,
    createdAt: '2026-03-01T08:00:00Z',
    createdBy: 'test-user',
    ...overrides
  };
}

function makeOutbound(overrides: Partial<OutboundReceipt> = {}): OutboundReceipt {
  return {
    id: 'out-1',
    issueCode: 'PX-KTT-2026-0001',
    issueDate: '2026-03-05',
    warehouseId: 'wh-1',
    warehouseName: 'Kho Trung Tâm',
    projectName: 'LTIA-4.9',
    recipientDepartment: 'Tổ đường ống',
    recipientName: 'Trần Văn B',
    issuerName: 'Thủ kho',
    items: [],
    packingListSummary: 'PL-01',
    totalQuantity: 0,
    totalWeightKg: 0,
    createdAt: '2026-03-05T08:00:00Z',
    createdBy: 'test-user',
    ...overrides
  };
}

test('findRelatedVouchersForStockRecord finds exact inbound (new + return) and outbound (issue + transfer) vouchers matching report numbers', () => {
  const inbounds: InboundReceipt[] = [
    makeInbound({
      id: 'in-new',
      receiptCode: 'PN-KTT-2026-0001',
      receiptDate: '2026-03-01',
      inboundType: 'new',
      items: [
        {
          id: 'ii-1',
          materialCode: 'VT-001',
          materialName: 'Ống thép đúc 10 inch',
          unit: 'Ống',
          packingListNo: 'PL-2026-01',
          shipment: 'SHP-A',
          packageNo: 'PKG-01 (Kiện xuất)',
          packageName: 'Kiện PKG-01',
          category: 'Piping',
          drawingNo: 'DWG-01',
          manufacturer: 'Nippon',
          supplier: 'VXM',
          quantity: 10,
          weightKg: 1000
        },
        {
          id: 'ii-other',
          materialCode: 'VT-OTHER',
          materialName: 'Van bi 4 inch',
          unit: 'Cái',
          packingListNo: 'PL-OTHER',
          shipment: 'SHP-A',
          packageNo: 'PKG-99',
          packageName: 'Kiện PKG-99',
          category: 'Piping',
          drawingNo: 'DWG-99',
          manufacturer: 'Kitz',
          supplier: 'VXM',
          quantity: 5,
          weightKg: 50
        }
      ]
    }),
    makeInbound({
      id: 'in-ret',
      receiptCode: 'PN-KTT-2026-0002',
      receiptDate: '2026-03-10',
      inboundType: 'return',
      items: [
        {
          id: 'ii-2',
          materialCode: 'VT-001',
          materialName: 'Ống thép đúc 10 inch',
          unit: 'Ống',
          packingListNo: 'PN-KTT-2026-0002', // Voucher-like PL should resolve back to PL-2026-01!
          shipment: 'N/A',
          packageNo: 'PKG-01',
          packageName: 'Kiện PKG-01',
          category: 'Piping',
          drawingNo: 'DWG-01',
          manufacturer: 'Nippon',
          supplier: 'VXM',
          quantity: 2,
          weightKg: 200
        }
      ]
    })
  ];

  const outbounds: OutboundReceipt[] = [
    makeOutbound({
      id: 'out-issue',
      issueCode: 'PX-KTT-2026-0001',
      issueDate: '2026-03-04',
      outboundType: 'issue',
      items: [
        {
          id: 'oi-1',
          materialCode: 'VT-001',
          materialName: 'Ống thép đúc 10 inch',
          unit: 'Ống',
          packingListNo: 'PL-2026-01',
          shipment: 'SHP-A',
          packageNo: 'PKG-01',
          packageName: 'Kiện PKG-01',
          category: 'Piping',
          drawingNo: 'DWG-01',
          manufacturer: 'Nippon',
          supplier: 'VXM',
          quantity: 4,
          weightKg: 400
        }
      ]
    }),
    makeOutbound({
      id: 'out-transfer',
      issueCode: 'PX-KTT-2026-0002',
      issueDate: '2026-03-12',
      outboundType: 'transfer',
      items: [
        {
          id: 'oi-2',
          materialCode: 'VT-001',
          materialName: 'Ống thép đúc 10 inch',
          unit: 'Ống',
          packingListNo: 'PL-2026-01',
          shipment: 'SHP-A',
          packageNo: 'Kiện PKG-01',
          packageName: '',
          category: 'Piping',
          drawingNo: 'DWG-01',
          manufacturer: 'Nippon',
          supplier: 'VXM',
          quantity: 1,
          weightKg: 100
        }
      ]
    })
  ];

  const reportRecords = mergeRecordsForInventoryReport(
    buildAggregatedRecords(inbounds, outbounds, WH_MAP)
  );
  const target = reportRecords.find((r) => r.materialCode === 'VT-001') as InventoryStockRecord;
  assert.ok(target);
  assert.equal(target.inboundQuantity, 10);
  assert.equal(target.returnInboundQuantity, 2);
  assert.equal(target.outboundQuantity, 4);
  assert.equal(target.transferOutboundQuantity, 1);

  const drill = findRelatedVouchersForStockRecord({
    targetRecord: target,
    inbounds,
    outbounds
  });

  assert.equal(drill.inboundVouchers.length, 2);
  assert.equal(drill.inboundVouchers[0].receipt.id, 'in-ret'); // newest first
  assert.equal(drill.inboundVouchers[1].receipt.id, 'in-new');
  assert.equal(drill.inboundVouchers[1].matchedQuantity, 10);
  assert.equal(drill.inboundVouchers[1].matchedItemsCount, 1);

  assert.equal(drill.outboundVouchers.length, 2);
  assert.equal(drill.outboundVouchers[0].receipt.id, 'out-transfer');
  assert.equal(drill.outboundVouchers[1].receipt.id, 'out-issue');

  assert.equal(drill.summary.newInboundQty, 10);
  assert.equal(drill.summary.returnInboundQty, 2);
  assert.equal(drill.summary.issueOutboundQty, 4);
  assert.equal(drill.summary.transferOutboundQty, 1);
});

test('findRelatedVouchersForStockRecord surfaces FIFO blank-package outbounds and respects cross-warehouse merge & date/warehouse filters', () => {
  const inbounds: InboundReceipt[] = [
    makeInbound({
      id: 'in-wh1',
      receiptCode: 'PN-KTT-2026-0001',
      receiptDate: '2026-03-01',
      warehouseId: 'wh-1',
      warehouseName: 'Kho Trung Tâm',
      items: [
        {
          id: 'i1',
          materialCode: 'VT-STEEL',
          materialName: 'Thép tấm 12mm',
          unit: 'Tấm',
          packingListNo: 'PL-ST',
          shipment: 'SHP-ST',
          packageNo: 'PKG-ST-01',
          packageName: 'Kiện PKG-ST-01',
          category: 'Kết cấu',
          drawingNo: 'DWG-S1',
          manufacturer: 'Posco',
          supplier: 'Posco VN',
          quantity: 10,
          weightKg: 5000
        }
      ]
    }),
    makeInbound({
      id: 'in-wh2',
      receiptCode: 'PN-BO-2026-0001',
      receiptDate: '2026-03-03',
      warehouseId: 'wh-2',
      warehouseName: 'Bãi Ống',
      items: [
        {
          id: 'i2',
          materialCode: 'VT-STEEL',
          materialName: 'Thép tấm 12mm',
          unit: 'Tấm',
          packingListNo: 'PL-ST',
          shipment: 'SHP-ST',
          packageNo: 'PKG-ST-01',
          packageName: 'Kiện PKG-ST-01',
          category: 'Kết cấu',
          drawingNo: 'DWG-S1',
          manufacturer: 'Posco',
          supplier: 'Posco VN',
          quantity: 6,
          weightKg: 3000
        }
      ]
    })
  ];

  const outbounds: OutboundReceipt[] = [
    // Outbound in wh-1 missing packageNo -> FIFO-allocated to PKG-ST-01
    makeOutbound({
      id: 'out-fifo',
      issueCode: 'PX-KTT-2026-0003',
      issueDate: '2026-03-08',
      warehouseId: 'wh-1',
      warehouseName: 'Kho Trung Tâm',
      items: [
        {
          id: 'o1',
          materialCode: 'VT-STEEL',
          materialName: 'Thép tấm 12mm',
          unit: 'Tấm',
          packingListNo: 'N/A',
          shipment: 'N/A',
          packageNo: '',
          packageName: '',
          category: 'Kết cấu',
          drawingNo: 'DWG-S1',
          manufacturer: 'Posco',
          supplier: 'Posco VN',
          quantity: 3,
          weightKg: 1500
        }
      ]
    })
  ];

  const mergedReport = mergeRecordsForInventoryReport(
    buildAggregatedRecords(inbounds, outbounds, WH_MAP)
  );
  const mergedRow = mergedReport.find((r) => r.materialCode === 'VT-STEEL')!;
  assert.equal(mergedRow.warehouseId, 'merged');
  assert.equal(mergedRow.inboundQuantity, 16);
  assert.equal(mergedRow.outboundQuantity, 3);

  const drillAll = findRelatedVouchersForStockRecord({
    targetRecord: mergedRow,
    inbounds,
    outbounds
  });
  assert.equal(drillAll.inboundVouchers.length, 2);
  assert.equal(drillAll.outboundVouchers.length, 1);
  assert.equal(drillAll.outboundVouchers[0].matchedQuantity, 3);
  assert.equal(drillAll.outboundVouchers[0].matchKind, 'fifo_fallback');

  // Scoped to wh-2 only -> only sees in-wh2 (6) and no wh-1 outbound
  const drillWh2 = findRelatedVouchersForStockRecord({
    targetRecord: mergedRow,
    inbounds,
    outbounds,
    filter: { warehouseId: 'wh-2' }
  });
  assert.equal(drillWh2.inboundVouchers.length, 1);
  assert.equal(drillWh2.inboundVouchers[0].receipt.id, 'in-wh2');
  assert.equal(drillWh2.outboundVouchers.length, 0);

  // Respects allowedWarehouseIds empty (restricted user with 0 warehouses)
  const drillDenied = findRelatedVouchersForStockRecord({
    targetRecord: mergedRow,
    inbounds,
    outbounds,
    filter: { allowedWarehouseIds: [] }
  });
  assert.equal(drillDenied.inboundVouchers.length, 0);
  assert.equal(drillDenied.outboundVouchers.length, 0);
});
