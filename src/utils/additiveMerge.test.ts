import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  createInboundMaterialCodeResolver,
  mergeInboundReceiptsAdditive,
  mergeOutboundReceiptsAdditive,
  normalizeMaterialNameLookupKey
} from './additiveMerge.ts';
import { buildAggregatedRecords } from '../services/storage.ts';
import type { InboundReceipt, OutboundReceipt } from '../types/inventory.ts';

describe('createInboundMaterialCodeResolver', () => {
  it('reuses existing material code from app catalog when materialName matches (case/space/NFC-insensitive)', () => {
    const resolver = createInboundMaterialCodeResolver({
      materials: [
        { code: 'ONG-API-100', name: 'Ống thép API 5L DN100', updatedAt: 1000 },
        { code: 'VAN-BI-50', name: 'Van bi mặt bích DN50', updatedAt: 2000 }
      ]
    });

    const r1 = resolver.resolveWithSource('', '  ống   thép API 5L DN100 ');
    assert.deepEqual(r1, { code: 'ONG-API-100', source: 'catalog' });

    const r2 = resolver.resolveWithSource(undefined, 'VAN BI MẶT BÍCH DN50');
    assert.deepEqual(r2, { code: 'VAN-BI-50', source: 'catalog' });

    // Second blank row with the same catalog name still reuses the exact same catalog code
    const r3 = resolver.resolveWithSource('', 'Ống thép API 5L DN100');
    assert.deepEqual(r3, { code: 'ONG-API-100', source: 'catalog' });
  });

  it('generates the exact same code for identical material names not yet in catalog, and distinct codes for different names', () => {
    const resolver = createInboundMaterialCodeResolver({
      materials: [{ code: 'MAT-01', name: 'Vật tư có sẵn', updatedAt: 100 }]
    });

    const first = resolver.resolveWithSource('', 'Van bi mặt bích DN80');
    const secondSameName = resolver.resolveWithSource('', '  van bi   mặt bích DN80  ');
    const differentNameSameSlug = resolver.resolveWithSource('', 'Van bi mặt bích DN100');

    assert.equal(first.source, 'generated');
    assert.equal(secondSameName.source, 'generated');
    assert.equal(differentNameSameSlug.source, 'generated');

    assert.equal(first.code, secondSameName.code);
    assert.notEqual(first.code, differentNameSameSlug.code);
  });

  it('reuses explicit code from another row in the same import batch when name is not in catalog, while catalog still takes precedence', () => {
    const resolver = createInboundMaterialCodeResolver({
      materials: [{ code: 'CAT-001', name: 'Bulong M16', updatedAt: 500 }],
      extraItems: [
        { materialCode: 'CUSTOM-77', materialName: 'Gioăng cao su DN50' },
        { materialCode: '', materialName: 'Gioăng cao su DN50' },
        { materialCode: 'OVERRIDE-M16', materialName: 'Bulong M16' },
        { materialCode: '', materialName: 'Bulong M16' }
      ]
    });

    assert.equal(resolver.resolve('', 'Gioăng cao su DN50'), 'CUSTOM-77');
    assert.equal(resolver.resolve('OVERRIDE-M16', 'Bulong M16'), 'OVERRIDE-M16');
    assert.equal(resolver.resolve('', 'Bulong M16'), 'CAT-001');
  });

  it('keeps distinct Vietnamese diacritic words separate under normalizeMaterialNameLookupKey', () => {
    assert.notEqual(
      normalizeMaterialNameLookupKey('Đầu nối thép'),
      normalizeMaterialNameLookupKey('Dấu nối thép')
    );
    assert.equal(
      normalizeMaterialNameLookupKey('  Ống   Thép\u0020 '),
      normalizeMaterialNameLookupKey('ống thép')
    );
  });
});

describe('cross-device receipt & stock convergence', () => {
  it('authoritativeCodes replaces stale local receipt items & inflated itemsReplacedAt cleanly', () => {
    const staleMobileOutbound: OutboundReceipt = {
      id: 'out-1',
      issueCode: 'PX-001',
      issueDate: '2026-11-20',
      warehouseId: 'wh-1',
      warehouseName: 'Kho 1',
      recipientDepartment: 'Tổ 1',
      recipientName: 'A',
      issuerName: 'B',
      items: [
        {
          id: 'item-1',
          materialCode: 'VT-01',
          materialName: 'Ống thép',
          unit: 'Cây',
          packingListNo: 'PL1',
          shipment: 'S1',
          manufacturer: '',
          supplier: '',
          packageNo: 'K1',
          packageName: '',
          category: 'Chung',
          drawingNo: '',
          weightKg: 200,
          quantity: 2
        }
      ],
      totalQuantity: 2,
      totalWeightKg: 200,
      createdAt: '2026-11-20T00:00:00Z',
      createdBy: 'admin',
      updatedAt: 99999999,
      itemsReplacedAt: 99999999 // e.g., inflated timestamp from old init cleanup
    };

    const cloudAuthoritativeOutbound: OutboundReceipt = {
      ...staleMobileOutbound,
      items: [
        {
          ...staleMobileOutbound.items[0],
          weightKg: 100,
          quantity: 1
        }
      ],
      totalQuantity: 1,
      totalWeightKg: 100,
      updatedAt: 5000,
      itemsReplacedAt: undefined
    };

    const res = mergeOutboundReceiptsAdditive(
      [staleMobileOutbound],
      [cloudAuthoritativeOutbound],
      {},
      { authoritativeCodes: new Set(['PX-001']) }
    );
    assert.equal(res.changed, true);
    assert.equal(res.list[0].totalQuantity, 1);
    assert.equal(res.list[0].totalWeightKg, 100);
    assert.equal(res.list[0].itemsReplacedAt, undefined);

    const staleIn: InboundReceipt = {
      id: 'in-1',
      receiptCode: 'PN-001',
      receiptDate: '2026-11-19',
      warehouseId: 'wh-1',
      warehouseName: 'Kho 1',
      supplier: 'NCC',
      shipment: 'S1',
      packingListNo: 'PL1',
      delivererName: 'D',
      receiverName: 'R',
      items: [
        {
          id: 'i1',
          materialCode: 'VT-01',
          materialName: 'Ống thép',
          unit: 'Cây',
          packingListNo: 'PL1',
          shipment: 'S1',
          manufacturer: '',
          supplier: 'NCC',
          packageNo: 'K1',
          packageName: '',
          category: 'Chung',
          drawingNo: '',
          weightKg: 100,
          quantity: 1
        }
      ],
      packageCount: 1,
      totalQuantity: 1,
      totalWeightKg: 100,
      createdAt: '2026-11-19T00:00:00Z',
      createdBy: 'admin',
      updatedAt: 99999999,
      itemsReplacedAt: 99999999
    };
    const cloudIn: InboundReceipt = {
      ...staleIn,
      items: [{ ...staleIn.items[0], weightKg: 150, quantity: 2 }],
      totalQuantity: 2,
      totalWeightKg: 150,
      updatedAt: 3000,
      itemsReplacedAt: 3000
    };
    const inRes = mergeInboundReceiptsAdditive(
      [staleIn],
      [cloudIn],
      {},
      { authoritativeCodes: new Set(['PN-001']) }
    );
    assert.equal(inRes.changed, true);
    assert.equal(inRes.list[0].totalQuantity, 2);
    assert.equal(inRes.list[0].totalWeightKg, 150);
    assert.equal(inRes.list[0].itemsReplacedAt, 3000);
  });

  it('produces identical aggregated stock records regardless of inbound/outbound receipt array order', () => {
    const in1: InboundReceipt = {
      id: 'in-1',
      receiptCode: 'PN-001',
      receiptDate: '2026-10-01',
      warehouseId: 'wh-1',
      warehouseName: 'Kho 1',
      supplier: 'NCC',
      shipment: 'S1',
      packingListNo: 'PL1',
      delivererName: 'D',
      receiverName: 'R',
      items: [
        {
          id: 'i1',
          materialCode: 'VT-01',
          materialName: 'Van bi',
          unit: 'Cái',
          packingListNo: 'PL1',
          shipment: 'S1',
          manufacturer: '',
          supplier: 'NCC',
          packageNo: 'K1',
          packageName: '',
          category: 'Chung',
          drawingNo: '',
          weightKg: 50,
          quantity: 5
        }
      ],
      packageCount: 1,
      totalQuantity: 5,
      totalWeightKg: 50,
      createdAt: '2026-10-01',
      createdBy: 'admin',
      updatedAt: 100
    };
    const in2: InboundReceipt = {
      ...in1,
      id: 'in-2',
      receiptCode: 'PN-002',
      receiptDate: '2026-10-05',
      items: [{ ...in1.items[0], id: 'i2', packageNo: 'K2', weightKg: 80, quantity: 4 }],
      totalQuantity: 4,
      totalWeightKg: 80,
      updatedAt: 200
    };
    const out1: OutboundReceipt = {
      id: 'out-1',
      issueCode: 'PX-001',
      issueDate: '2026-10-10',
      warehouseId: 'wh-1',
      warehouseName: 'Kho 1',
      recipientDepartment: 'Tổ 1',
      recipientName: 'A',
      issuerName: 'B',
      items: [
        {
          id: 'o1',
          materialCode: 'VT-01',
          materialName: 'Van bi',
          unit: 'Cái',
          packingListNo: 'PL1',
          shipment: 'S1',
          manufacturer: '',
          supplier: '',
          packageNo: 'N/A',
          packageName: '',
          category: 'Chung',
          drawingNo: '',
          weightKg: 60,
          quantity: 6
        }
      ],
      totalQuantity: 6,
      totalWeightKg: 60,
      createdAt: '2026-10-10',
      createdBy: 'admin',
      updatedAt: 300
    };
    const out2: OutboundReceipt = {
      ...out1,
      id: 'out-2',
      issueCode: 'PX-002',
      issueDate: '2026-10-12',
      items: [{ ...out1.items[0], id: 'o2', weightKg: 20, quantity: 1 }],
      totalQuantity: 1,
      totalWeightKg: 20,
      updatedAt: 400
    };

    const whMap = new Map([['wh-1', 'Kho 1']]);
    const recDesktop = buildAggregatedRecords([in1, in2], [out1, out2], whMap);
    const recMobile = buildAggregatedRecords([in2, in1], [out2, out1], whMap);

    const normalizeForCompare = (list: ReturnType<typeof buildAggregatedRecords>) =>
      list
        .map((r) => ({
          id: r.id,
          currentQuantity: r.currentQuantity,
          currentWeightKg: r.currentWeightKg
        }))
        .sort((a, b) => a.id.localeCompare(b.id));

    assert.deepEqual(normalizeForCompare(recDesktop), normalizeForCompare(recMobile));
  });
});
