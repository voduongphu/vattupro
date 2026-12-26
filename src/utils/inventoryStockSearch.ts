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

const ASCII_PRINTABLE_REGEX = /^[\x20-\x7E\n]*$/;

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

export interface DirectSearchBlob {
  norm: string;
  code: string;
  folded: string;
}

export interface IndexedInventoryStockItem {
  record: InventoryStockRecord;
  matchKey: string;
  directNorm: string;
  directCode: string;
  directFolded: string;
}

const directBlobWeakCache = new WeakMap<InventoryStockRecord, DirectSearchBlob>();

function buildDirectSearchBlob(record: InventoryStockRecord): DirectSearchBlob {
  const cached = directBlobWeakCache.get(record);
  if (cached) return cached;

  const parts: string[] = [];
  const push = (val?: string | null) => {
    if (!val) return;
    const s = typeof val === 'string' ? val : String(val);
    if (s) parts.push(s);
  };

  push(record.materialName);
  push(record.materialCode);
  push(record.drawingNo);
  push(record.packingListNo);
  push(record.shipment);
  push(record.packageName);
  push(record.packageNo);
  push(record.category);
  push(record.manufacturer);
  push(record.supplier);
  push(record.storageLocation);
  push(record.warehouseName);
  push(record.unit);
  if (record.allDrawingNos) {
    for (let i = 0; i < record.allDrawingNos.length; i++) {
      push(record.allDrawingNos[i]);
    }
  }

  const joined = parts.join('\n');
  let blob: DirectSearchBlob;
  if (ASCII_PRINTABLE_REGEX.test(joined)) {
    const lower = joined.toLowerCase();
    blob = { norm: lower, code: lower, folded: lower };
  } else {
    const norm = joined
      .replace(/[\u200B-\u200D\uFEFF]/g, '')
      .normalize('NFC')
      .toLowerCase();
    const code = norm.replace(/[\u2010-\u2015\u2212]/g, '-');
    const folded = code
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/đ/g, 'd');
    blob = { norm, code, folded };
  }

  directBlobWeakCache.set(record, blob);
  return blob;
}

export function buildStockItemMatchKey(item: {
  warehouseId?: string;
  packingListNo?: string;
  shipment?: string;
  packageNo?: string;
  materialCode?: string;
  materialName?: string;
  drawingNo?: string;
  category?: string;
}): string {
  const wh = (item.warehouseId || '').trim().toUpperCase();
  const pl = (item.packingListNo || 'N/A').trim().toUpperCase();
  const shp = (item.shipment || 'N/A').trim().toUpperCase();
  const pkg = (item.packageNo || 'N/A').trim().toUpperCase();
  const code = (item.materialCode || 'N/A').trim().toUpperCase();
  const name = (item.materialName || 'N/A').trim().toUpperCase();
  const dwg = (item.drawingNo || 'N/A').trim().toUpperCase();
  const cat = (item.category || 'N/A').trim().toUpperCase();
  return `${wh}__${pl}__${shp}__${pkg}__${code}__${name}__${dwg}__${cat}`;
}

/**
 * Tạo chỉ mục tìm kiếm phẳng một lần (cache qua WeakMap theo từng bản ghi),
 * giúp lọc 50.000+ dòng chỉ mất vài mili-giây mỗi lần gõ phím.
 */
export function indexInventoryStockRecord(
  record: InventoryStockRecord,
  matchKey?: string
): IndexedInventoryStockItem {
  const blob = buildDirectSearchBlob(record);
  return {
    record,
    matchKey: matchKey ?? buildStockItemMatchKey(record),
    directNorm: blob.norm,
    directCode: blob.code,
    directFolded: blob.folded
  };
}

/**
 * Tạo hàm kiểm tra khớp nhanh cho 1 truy vấn tìm kiếm duy nhất.
 * Lưu cache kết quả theo từng chuỗi extraSearchChunks dùng chung (mỗi phiếu nhập chỉ quét 1 lần thay vì lặp lại 500–5.000 lần).
 */
export function createInventoryStockMatcher(
  terms: NormalizedSearchTerms
): (item: IndexedInventoryStockItem) => boolean {
  const raw = terms.raw;
  const code = terms.code;
  const folded = terms.folded;
  const hasDistinctCode = code !== raw;
  const hasDistinctFolded = folded !== '' && folded !== raw && folded !== code;
  const chunkHitCache = new Map<string, boolean>();

  return (item: IndexedInventoryStockItem): boolean => {
    if (item.directNorm.includes(raw)) return true;
    if (item.directCode !== item.directNorm && item.directCode.includes(code)) return true;
    if (hasDistinctCode && item.directCode.includes(code)) return true;
    if (folded) {
      if (item.directFolded !== item.directNorm || hasDistinctFolded) {
        if (item.directFolded.includes(folded)) return true;
      }
    }

    const chunks = item.record.extraSearchChunks;
    if (chunks) {
      for (let i = 0; i < chunks.length; i++) {
        const chunk = chunks[i];
        let hit = chunkHitCache.get(chunk);
        if (hit === undefined) {
          hit = matchesSearchField(chunk, terms);
          chunkHitCache.set(chunk, hit);
        }
        if (hit) return true;
      }
    }
    return false;
  };
}

export function matchesInventoryStockSearch(
  record: InventoryStockRecord,
  terms: NormalizedSearchTerms | null,
  chunkHitCache?: Map<string, boolean>
): boolean {
  if (!terms) return true;
  const blob = buildDirectSearchBlob(record);
  if (blob.norm.includes(terms.raw)) return true;
  if (blob.code !== blob.norm && blob.code.includes(terms.code)) return true;
  if (terms.code !== terms.raw && blob.code.includes(terms.code)) return true;
  if (terms.folded && blob.folded.includes(terms.folded)) return true;

  const chunks = record.extraSearchChunks;
  if (chunks) {
    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i];
      if (chunkHitCache) {
        let hit = chunkHitCache.get(chunk);
        if (hit === undefined) {
          hit = matchesSearchField(chunk, terms);
          chunkHitCache.set(chunk, hit);
        }
        if (hit) return true;
      } else if (matchesSearchField(chunk, terms)) {
        return true;
      }
    }
  }

  return false;
}
