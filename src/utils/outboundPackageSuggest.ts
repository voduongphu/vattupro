import type { InventoryStockRecord, OutboundItemDetail } from '../types/inventory.ts';
import { foldVietnameseAscii, roundQty } from './additiveMerge.ts';

export interface StockPackageIndex {
  allInStock: InventoryStockRecord[];
  byCode: Map<string, InventoryStockRecord[]>;
  byName: Map<string, InventoryStockRecord[]>;
}

export interface PackageSuggestionItem {
  stock: InventoryStockRecord;
  inSelectedWarehouse: boolean;
  allocatedInOtherRowsQty: number;
  remainingQty: number;
  remainingWeightKg: number;
  isCurrentRowMatch: boolean;
}

export interface FindAvailablePackagesParams {
  index: StockPackageIndex;
  materialCode?: string;
  materialName?: string;
  selectedWarehouseId?: string;
  packageQuery?: string;
  filterByQuery?: boolean;
  formItems?: readonly OutboundItemDetail[];
  currentRowIndex?: number;
  currentRow?: OutboundItemDetail;
  limit?: number;
}

function normDim(v?: string | null): string {
  const trimmed = String(v || '').trim();
  return !trimmed || trimmed.toUpperCase() === 'N/A' ? 'N/A' : trimmed.toUpperCase();
}

function getStockLotMatchKey(item: {
  packingListNo?: string;
  shipment?: string;
  materialCode?: string;
  materialName?: string;
  packageNo?: string;
  drawingNo?: string;
  category?: string;
}): string {
  return [
    normDim(item.packingListNo),
    normDim(item.shipment),
    normDim(item.materialCode),
    normDim(item.materialName),
    normDim(item.packageNo),
    normDim(item.drawingNo),
    normDim(item.category)
  ].join('__');
}

function hasUsablePackageNo(pkg?: string | null): boolean {
  const trimmed = String(pkg || '').trim();
  return Boolean(trimmed && trimmed.toUpperCase() !== 'N/A');
}

export function buildStockPackageIndex(
  stockRecords: readonly InventoryStockRecord[]
): StockPackageIndex {
  const allInStock: InventoryStockRecord[] = [];
  const byCode = new Map<string, InventoryStockRecord[]>();
  const byName = new Map<string, InventoryStockRecord[]>();

  for (let i = 0; i < stockRecords.length; i++) {
    const st = stockRecords[i];
    if (!st) continue;
    const qty = roundQty(st.currentQuantity);
    const weight = Number(st.currentWeightKg) || 0;
    if (qty <= 0 && weight <= 0) continue;

    allInStock.push(st);

    const codeKey = (st.materialCode || '').trim().toLowerCase();
    if (codeKey) {
      let bucket = byCode.get(codeKey);
      if (!bucket) {
        bucket = [];
        byCode.set(codeKey, bucket);
      }
      bucket.push(st);
    }

    const nameKey = (st.materialName || '').normalize('NFC').trim().toLowerCase();
    if (nameKey) {
      let bucket = byName.get(nameKey);
      if (!bucket) {
        bucket = [];
        byName.set(nameKey, bucket);
      }
      bucket.push(st);
    }
  }

  return { allInStock, byCode, byName };
}

function collectRawMatchedStock(
  index: StockPackageIndex,
  materialCode?: string,
  materialName?: string
): InventoryStockRecord[] {
  const codeKey = (materialCode || '').trim().toLowerCase();
  const nameKey = (materialName || '').normalize('NFC').trim().toLowerCase();
  if (!codeKey && !nameKey) return [];

  // 1. Exact materialCode match (highest precision)
  if (codeKey) {
    const exactByCode = index.byCode.get(codeKey);
    if (exactByCode && exactByCode.length > 0) {
      return exactByCode;
    }
  }

  // 2. Exact materialName match
  if (nameKey) {
    const exactByName = index.byName.get(nameKey);
    if (exactByName && exactByName.length > 0) {
      return exactByName;
    }
  }

  // 3. Partial fallback (supports typing partial code or partial Vietnamese name)
  const foldedName = nameKey ? foldVietnameseAscii(nameKey) : '';
  const partials: InventoryStockRecord[] = [];
  for (let i = 0; i < index.allInStock.length; i++) {
    const st = index.allInStock[i];
    const stCode = (st.materialCode || '').trim().toLowerCase();
    const stName = (st.materialName || '').normalize('NFC').trim().toLowerCase();

    const codeHit = Boolean(codeKey && stCode.includes(codeKey));
    const nameHit = Boolean(
      nameKey &&
        (stName.includes(nameKey) ||
          (foldedName && foldVietnameseAscii(stName).includes(foldedName)))
    );

    if (codeHit || nameHit) {
      partials.push(st);
      if (partials.length >= 200) break;
    }
  }
  return partials;
}

/**
 * Đếm nhanh O(1) số kiện còn tồn của vật tư theo Mã vật tư hoặc Tên vật tư
 * trong kho đang chọn (hoặc kho khác nếu kho đang chọn chưa có tồn).
 */
export function countAvailablePackagesForRow(
  index: StockPackageIndex,
  materialCode?: string,
  materialName?: string,
  selectedWarehouseId?: string
): { count: number; inSelectedWarehouse: boolean } {
  const codeKey = (materialCode || '').trim().toLowerCase();
  const nameKey = (materialName || '').normalize('NFC').trim().toLowerCase();
  if (!codeKey && !nameKey) return { count: 0, inSelectedWarehouse: true };

  let raw: InventoryStockRecord[] | undefined;
  if (codeKey) {
    raw = index.byCode.get(codeKey);
  }
  if ((!raw || raw.length === 0) && nameKey) {
    raw = index.byName.get(nameKey);
  }
  if (!raw || raw.length === 0) {
    return { count: 0, inSelectedWarehouse: true };
  }

  if (selectedWarehouseId) {
    let whCount = 0;
    for (let i = 0; i < raw.length; i++) {
      if (raw[i].warehouseId === selectedWarehouseId) whCount++;
    }
    if (whCount > 0) {
      return { count: whCount, inSelectedWarehouse: true };
    }
    return { count: raw.length, inSelectedWarehouse: false };
  }

  return { count: raw.length, inSelectedWarehouse: true };
}

/**
 * Trả về danh sách các kiện còn tồn kho khớp với Mã vật tư hoặc Tên vật tư của dòng đang nhập.
 * Ưu tiên các kiện thuộc Kho xuất đang chọn, tự động tính phần tồn còn lại sau khi trừ
 * các dòng khác trong cùng phiếu xuất đang lập/sửa.
 */
export function findAvailablePackagesForMaterial(
  params: FindAvailablePackagesParams
): PackageSuggestionItem[] {
  const {
    index,
    materialCode,
    materialName,
    selectedWarehouseId,
    packageQuery = '',
    filterByQuery = false,
    formItems = [],
    currentRowIndex = -1,
    currentRow,
    limit = 60
  } = params;

  const rawMatches = collectRawMatchedStock(index, materialCode, materialName);
  if (rawMatches.length === 0) return [];

  // Ưu tiên kiện trong đúng kho xuất đang chọn; nếu kho xuất không có kiện nào tồn thì vẫn gợi ý kho khác (có gắn nhãn kho)
  let scopedMatches = rawMatches;
  if (selectedWarehouseId) {
    const inSelected = rawMatches.filter((st) => st.warehouseId === selectedWarehouseId);
    if (inSelected.length > 0) {
      scopedMatches = inSelected;
    }
  }

  // Tính tổng số lượng / khối lượng đã phân bổ trên các dòng khác trong cùng phiếu xuất
  const allocatedQtyByLot = new Map<string, number>();
  const allocatedWeightByLot = new Map<string, number>();
  for (let i = 0; i < formItems.length; i++) {
    if (i === currentRowIndex) continue;
    const other = formItems[i];
    if (!other) continue;
    const key = getStockLotMatchKey(other);
    allocatedQtyByLot.set(key, roundQty((allocatedQtyByLot.get(key) || 0) + roundQty(other.quantity)));
    allocatedWeightByLot.set(
      key,
      Math.round(((allocatedWeightByLot.get(key) || 0) + (Number(other.weightKg) || 0)) * 100) / 100
    );
  }

  const currentRowLotKey = currentRow ? getStockLotMatchKey(currentRow) : '';
  const currentRowPkgNorm = currentRow ? normDim(currentRow.packageNo) : 'N/A';

  const q = filterByQuery ? packageQuery.trim().toLowerCase() : '';
  const foldedQ = q ? foldVietnameseAscii(q) : '';

  const results: PackageSuggestionItem[] = [];
  for (let i = 0; i < scopedMatches.length; i++) {
    const st = scopedMatches[i];
    if (q) {
      const haystacks = [
        st.packageNo || '',
        st.packageName || '',
        st.packingListNo || '',
        st.shipment || '',
        st.drawingNo || '',
        st.storageLocation || '',
        st.warehouseName || ''
      ];
      const matchesQuery = haystacks.some((h) => {
        const low = h.toLowerCase();
        return low.includes(q) || (foldedQ && foldVietnameseAscii(low).includes(foldedQ));
      });
      if (!matchesQuery) continue;
    }

    const lotKey = getStockLotMatchKey(st);
    const allocatedQty = allocatedQtyByLot.get(lotKey) || 0;
    const allocatedWeight = allocatedWeightByLot.get(lotKey) || 0;
    const remainingQty = Math.max(0, roundQty(roundQty(st.currentQuantity) - allocatedQty));
    const remainingWeightKg = Math.max(
      0,
      Math.round(((Number(st.currentWeightKg) || 0) - allocatedWeight) * 100) / 100
    );

    const isExactLotMatch = Boolean(currentRow && currentRowLotKey === lotKey);
    const isPkgMatch =
      !isExactLotMatch &&
      Boolean(
        currentRow &&
          currentRowPkgNorm !== 'N/A' &&
          normDim(st.packageNo) === currentRowPkgNorm &&
          normDim(st.materialCode) === normDim(currentRow.materialCode)
      );

    results.push({
      stock: st,
      inSelectedWarehouse: !selectedWarehouseId || st.warehouseId === selectedWarehouseId,
      allocatedInOtherRowsQty: allocatedQty,
      remainingQty,
      remainingWeightKg,
      isCurrentRowMatch: isExactLotMatch || isPkgMatch
    });
  }

  results.sort((a, b) => {
    if (a.inSelectedWarehouse !== b.inSelectedWarehouse) {
      return a.inSelectedWarehouse ? -1 : 1;
    }
    const aHasRem = a.remainingQty > 0 || a.remainingWeightKg > 0 ? 1 : 0;
    const bHasRem = b.remainingQty > 0 || b.remainingWeightKg > 0 ? 1 : 0;
    if (aHasRem !== bHasRem) return bHasRem - aHasRem;

    const aRealPkg = hasUsablePackageNo(a.stock.packageNo) ? 1 : 0;
    const bRealPkg = hasUsablePackageNo(b.stock.packageNo) ? 1 : 0;
    if (aRealPkg !== bRealPkg) return bRealPkg - aRealPkg;

    if (b.remainingQty !== a.remainingQty) {
      return b.remainingQty - a.remainingQty;
    }
    return (a.stock.packageNo || '').localeCompare(b.stock.packageNo || '', 'vi', {
      numeric: true,
      sensitivity: 'base'
    });
  });

  return limit > 0 ? results.slice(0, limit) : results;
}

/**
 * Áp dụng kiện hàng tồn kho đã chọn vào dòng vật tư của Phiếu Xuất Kho.
 * Đồng bộ toàn bộ thông tin truy xuất nguồn gốc (Số kiện, Packing List, Shipment,
 * Bản vẽ, Hạng mục, NSX, NCC, ĐVT...) để trừ tồn kho chính xác đúng kiện.
 */
export function applySuggestedPackageToOutboundRow(
  prevRow: OutboundItemDetail,
  st: InventoryStockRecord,
  remainingQty?: number
): OutboundItemDetail {
  const pkgVal = hasUsablePackageNo(st.packageNo) ? st.packageNo.trim() : '';
  const dwgVal =
    st.drawingNo && st.drawingNo.trim() && st.drawingNo.trim().toUpperCase() !== 'N/A'
      ? st.drawingNo.trim()
      : '';

  const prevQty = roundQty(prevRow.quantity);
  const effectiveAvailable =
    typeof remainingQty === 'number' && remainingQty > 0 ? remainingQty : roundQty(st.currentQuantity);
  const nextQty = prevQty > 0 ? prevQty : effectiveAvailable > 0 ? effectiveAvailable : 1;

  let nextWeight = Number(prevRow.weightKg) || 0;
  if (st.currentQuantity > 0 && st.currentWeightKg > 0 && nextQty > 0) {
    const unitWeight = st.currentWeightKg / st.currentQuantity;
    nextWeight = Math.round(unitWeight * nextQty * 100) / 100;
  } else if (nextWeight === 0 && st.currentWeightKg > 0) {
    nextWeight = Math.round(st.currentWeightKg * 100) / 100;
  }

  return {
    ...prevRow,
    materialCode: st.materialCode || prevRow.materialCode,
    materialName: st.materialName || prevRow.materialName,
    unit: st.unit || prevRow.unit,
    packageNo: pkgVal,
    packageName: st.packageName || prevRow.packageName || '',
    packingListNo: st.packingListNo || 'N/A',
    shipment: st.shipment || 'N/A',
    drawingNo: dwgVal,
    category: st.category || prevRow.category || 'Vật tư dự án',
    manufacturer: st.manufacturer || prevRow.manufacturer || 'N/A',
    supplier: st.supplier || prevRow.supplier || 'N/A',
    warehouseName: st.warehouseName || prevRow.warehouseName,
    quantity: nextQty,
    weightKg: Math.max(0, nextWeight)
  };
}
