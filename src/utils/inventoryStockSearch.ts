import type {
  InboundItemDetail,
  InboundReceipt,
  InventoryStockRecord,
  MaterialItem
} from '../types/inventory.ts';
import {
  cleanMaterialText,
  getCachedCleanLower,
  matchesSearchField,
  type NormalizedSearchTerms
} from './additiveMerge.ts';

function cleanMeaningfulValue(raw?: string | null): string {
  if (!raw) return '';
  const cleaned = cleanMaterialText(raw);
  if (!cleaned) return '';
  const upper = cleaned.toUpperCase();
  if (
    upper === 'N/A' ||
    upper === 'NA' ||
    upper === '-' ||
    upper === '--' ||
    upper === 'ĐANG CẬP NHẬT'
  ) {
    return '';
  }
  return cleaned;
}

export function formatDateYmdToDmy(raw?: string | null): string {
  if (!raw) return '';
  const m = String(raw).trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return '';
  return `${m[3]}/${m[2]}/${m[1]}`;
}

function joinUniqueMeaningful(values: Array<string | undefined | null>): string {
  const seen = new Set<string>();
  const parts: string[] = [];
  for (let i = 0; i < values.length; i++) {
    const cleaned = cleanMeaningfulValue(values[i]);
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    parts.push(cleaned);
  }
  return parts.join('\n');
}

/**
 * Xây dựng chuỗi tìm kiếm dùng chung cho 1 phiếu nhập kho (tính 1 lần/phiếu, chia sẻ tham chiếu cho mọi dòng).
 */
export function buildInboundReceiptSearchHeader(receipt: InboundReceipt): string {
  const dateYmd = (receipt.receiptDate || '').slice(0, 10);
  const dateDmy = formatDateYmdToDmy(dateYmd);
  return joinUniqueMeaningful([
    receipt.receiptCode,
    dateYmd,
    dateDmy,
    receipt.warehouseName,
    receipt.departmentName,
    receipt.contractNo,
    receipt.requestNo,
    receipt.attachedDocs,
    receipt.supplier,
    receipt.manufacturer,
    receipt.shipment,
    receipt.packingListNo,
    receipt.delivererName,
    receipt.receiverName,
    receipt.driverVehicleNo,
    receipt.category,
    receipt.notes,
    receipt.createdBy,
    receipt.lastEditedBy
  ]);
}

/**
 * Thu thập các trường phụ của dòng vật tư nhập kho (không nằm ở cột hiển thị chính của tồn kho).
 */
export function buildInboundItemExtraSearch(item: InboundItemDetail): string {
  return joinUniqueMeaningful([
    item.batchCode,
    item.conditionNote,
    item.note,
    item.warehouseName
  ]);
}

/**
 * Thu thập thông tin bổ sung từ danh mục vật tư (quy cách, ghi chú, bản vẽ, NSX/NCC...) nếu có.
 */
export function buildMaterialCatalogExtraSearch(mat?: MaterialItem | null): string {
  if (!mat) return '';
  return joinUniqueMeaningful([
    mat.drawingNo,
    mat.specification,
    mat.notes,
    mat.packageNo,
    mat.packingListNo,
    mat.shipment,
    mat.category,
    mat.manufacturer,
    mat.supplier
  ]);
}

export function getDisplayDrawingText(
  record: Pick<InventoryStockRecord, 'drawingNo' | 'allDrawingNos'>
): string {
  if (record.allDrawingNos && record.allDrawingNos.length > 0) {
    const unique: string[] = [];
    const seen = new Set<string>();
    const primary = cleanMeaningfulValue(record.drawingNo);
    if (primary) {
      seen.add(primary.toLowerCase());
      unique.push(primary);
    }
    for (let i = 0; i < record.allDrawingNos.length; i++) {
      const val = cleanMeaningfulValue(record.allDrawingNos[i]);
      if (!val) continue;
      const key = val.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      unique.push(val);
    }
    if (unique.length > 0) return unique.join(', ');
  }
  return cleanMeaningfulValue(record.drawingNo);
}

export function matchesDrawingNoFilter(
  record: Pick<InventoryStockRecord, 'drawingNo' | 'allDrawingNos'>,
  dwgQueryLower: string
): boolean {
  if (!dwgQueryLower) return true;
  if (getCachedCleanLower(record.drawingNo).includes(dwgQueryLower)) return true;
  const extras = record.allDrawingNos;
  if (extras) {
    for (let i = 0; i < extras.length; i++) {
      if (getCachedCleanLower(extras[i]).includes(dwgQueryLower)) return true;
    }
  }
  return false;
}

export function matchesInventoryStockSearch(
  record: InventoryStockRecord,
  terms: NormalizedSearchTerms | null
): boolean {
  if (!terms) return true;
  if (
    matchesSearchField(record.materialName, terms) ||
    matchesSearchField(record.materialCode, terms) ||
    matchesSearchField(record.drawingNo, terms) ||
    matchesSearchField(record.packingListNo, terms) ||
    matchesSearchField(record.shipment, terms) ||
    matchesSearchField(record.packageName, terms) ||
    matchesSearchField(record.packageNo, terms) ||
    matchesSearchField(record.category, terms) ||
    matchesSearchField(record.manufacturer, terms) ||
    matchesSearchField(record.supplier, terms) ||
    matchesSearchField(record.storageLocation, terms) ||
    matchesSearchField(record.warehouseName, terms) ||
    matchesSearchField(record.unit, terms)
  ) {
    return true;
  }

  const dwgs = record.allDrawingNos;
  if (dwgs) {
    for (let i = 0; i < dwgs.length; i++) {
      if (matchesSearchField(dwgs[i], terms)) return true;
    }
  }

  const chunks = record.extraSearchChunks;
  if (chunks) {
    for (let i = 0; i < chunks.length; i++) {
      if (matchesSearchField(chunks[i], terms)) return true;
    }
  }

  return false;
}
