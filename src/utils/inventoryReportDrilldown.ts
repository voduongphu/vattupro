import {
  InboundItemDetail,
  InboundReceipt,
  InventoryStockRecord,
  MaterialItem,
  OutboundItemDetail,
  OutboundReceipt,
  StockFilterParams
} from '../types/inventory';
import {
  buildPackageMergeKey,
  cleanStockCodeValue,
  cleanStockDisplayValue,
  isVoucherCodeLike,
  normStockCodeKeyPart,
  normStockKeyPart,
  stripKienXuatLabel
} from '../services/storage';
import { normKey, roundQty } from './additiveMerge';

export interface MatchedInboundVoucher {
  receipt: InboundReceipt;
  matchedItems: InboundItemDetail[];
  matchedItemsCount: number;
  matchedQuantity: number;
  matchedWeightKg: number;
  isReturn: boolean;
}

export interface MatchedOutboundVoucher {
  receipt: OutboundReceipt;
  matchedItems: OutboundItemDetail[];
  matchedItemsCount: number;
  matchedQuantity: number;
  matchedWeightKg: number;
  isTransfer: boolean;
  matchKind: 'exact' | 'fifo_fallback' | 'rebalanced';
}

export interface MaterialVouchersDrilldownResult {
  inboundVouchers: MatchedInboundVoucher[];
  outboundVouchers: MatchedOutboundVoucher[];
  summary: {
    inboundReceiptCount: number;
    outboundReceiptCount: number;
    newInboundQty: number;
    newInboundWeightKg: number;
    returnInboundQty: number;
    returnInboundWeightKg: number;
    issueOutboundQty: number;
    issueOutboundWeightKg: number;
    transferOutboundQty: number;
    transferOutboundWeightKg: number;
  };
}

interface KeyMeta {
  plKey: string;
  shpKey: string;
  pkgKey: string;
  mCodeKey: string;
  mNameKey: string;
}

interface InboundContrib {
  receipt: InboundReceipt;
  item: InboundItemDetail;
  isReturn: boolean;
  qty: number;
  weightKg: number;
}

interface OutboundContrib {
  receipt: OutboundReceipt;
  item: OutboundItemDetail;
  isTransfer: boolean;
  qty: number;
  weightKg: number;
  matchKind: 'exact' | 'fifo_fallback' | 'rebalanced';
}

interface TrackedEntry {
  warehouseId: string;
  meta: KeyMeta;
  inboundQuantity: number;
  inboundWeightKg: number;
  returnInboundQuantity: number;
  returnInboundWeightKg: number;
  outboundQuantity: number;
  outboundWeightKg: number;
  transferOutboundQuantity: number;
  transferOutboundWeightKg: number;
  inboundContribs: InboundContrib[];
  outboundContribs: OutboundContrib[];
}

function getAvailQty(e: TrackedEntry): number {
  return roundQty(
    e.inboundQuantity +
      e.returnInboundQuantity -
      (e.outboundQuantity + e.transferOutboundQuantity)
  );
}

function getAvailWeight(e: TrackedEntry): number {
  return (
    Math.round(
      (e.inboundWeightKg +
        e.returnInboundWeightKg -
        (e.outboundWeightKg + e.transferOutboundWeightKg)) *
        100
    ) / 100
  );
}

function pushIdxKey(map: Map<string, string[]>, indexKey: string, entryKey: string): void {
  const list = map.get(indexKey);
  if (!list) {
    map.set(indexKey, [entryKey]);
  } else {
    list.push(entryKey);
  }
}

export function buildInventoryReportTargetKey(record: InventoryStockRecord): string {
  const cleanPkgNo = cleanStockDisplayValue(stripKienXuatLabel(record.packageNo), 'N/A');
  const cleanPkgName = cleanStockDisplayValue(stripKienXuatLabel(record.packageName), '');
  const plKey = normStockKeyPart(record.packingListNo);
  const shpKey = normStockKeyPart(record.shipment);
  const pkgKey = buildPackageMergeKey(cleanPkgNo, cleanPkgName);
  const mCodeKey = normStockCodeKeyPart(record.materialCode);
  const mNameKey =
    record.materialName && record.materialName !== 'Vật tư'
      ? normStockKeyPart(record.materialName)
      : 'N/A';
  return `RPT__${plKey}__${shpKey}__${pkgKey}__${mCodeKey}__${mNameKey}`;
}

function compareDescVoucherDateAndCode(
  dateA: string,
  updatedA: number | undefined,
  codeA: string,
  dateB: string,
  updatedB: number | undefined,
  codeB: string
): number {
  const dA = (dateA || '').slice(0, 10);
  const dB = (dateB || '').slice(0, 10);
  if (dA !== dB) return dB.localeCompare(dA);
  const uA = Number(updatedA) || 0;
  const uB = Number(updatedB) || 0;
  if (uA !== uB) return uB - uA;
  return (codeB || '').localeCompare(codeA || '', 'vi', { numeric: true });
}

function takeProportionalOutboundContribs(
  contribs: OutboundContrib[],
  wantTransfer: boolean,
  moveQty: number,
  moveWeightKg: number
): OutboundContrib[] {
  const matching = contribs.filter((c) => c.isTransfer === wantTransfer);
  if (matching.length === 0) return [];

  const totalQ = roundQty(matching.reduce((s, c) => s + c.qty, 0));
  const totalW = Math.round(matching.reduce((s, c) => s + c.weightKg, 0) * 100) / 100;

  if (moveQty > 0 && totalQ > 0) {
    const ratio = Math.min(1, moveQty / totalQ);
    let remQ = moveQty;
    let remW = moveWeightKg;
    const moved: OutboundContrib[] = [];
    for (let i = 0; i < matching.length; i++) {
      const c = matching[i];
      const isLast = i === matching.length - 1;
      const takeQ = isLast
        ? Math.min(c.qty, roundQty(remQ))
        : Math.min(c.qty, roundQty(c.qty * ratio));
      const takeW = isLast
        ? Math.min(c.weightKg, Math.round(remW * 100) / 100)
        : Math.min(c.weightKg, Math.round(c.weightKg * ratio * 100) / 100);
      if (takeQ <= 0 && takeW <= 0) continue;
      c.qty = roundQty(c.qty - takeQ);
      c.weightKg = Math.max(0, Math.round((c.weightKg - takeW) * 100) / 100);
      remQ = roundQty(remQ - takeQ);
      remW = Math.max(0, Math.round((remW - takeW) * 100) / 100);
      moved.push({
        ...c,
        qty: takeQ,
        weightKg: takeW,
        matchKind: 'rebalanced'
      });
    }
    return moved;
  }

  if (moveWeightKg > 0 && totalW > 0) {
    const ratio = Math.min(1, moveWeightKg / totalW);
    let remW = moveWeightKg;
    const moved: OutboundContrib[] = [];
    for (let i = 0; i < matching.length; i++) {
      const c = matching[i];
      const isLast = i === matching.length - 1;
      const takeW = isLast
        ? Math.min(c.weightKg, Math.round(remW * 100) / 100)
        : Math.min(c.weightKg, Math.round(c.weightKg * ratio * 100) / 100);
      if (takeW <= 0) continue;
      c.weightKg = Math.max(0, Math.round((c.weightKg - takeW) * 100) / 100);
      remW = Math.max(0, Math.round((remW - takeW) * 100) / 100);
      moved.push({
        ...c,
        qty: 0,
        weightKg: takeW,
        matchKind: 'rebalanced'
      });
    }
    return moved;
  }

  return [];
}

/**
 * Tìm tất cả phiếu nhập kho (bên trái) & phiếu xuất kho (bên phải)
 * liên quan trực tiếp đến dòng vật tư đang chọn trên Báo cáo Nhập - Xuất - Tồn.
 * Đồng bộ hoàn toàn logic gộp 5 trường, chuẩn hóa PL/Shipment/Package và phân bổ FIFO/đối trừ âm của StorageService.
 */
export function findRelatedVouchersForStockRecord(params: {
  targetRecord: InventoryStockRecord | null | undefined;
  inbounds: InboundReceipt[];
  outbounds: OutboundReceipt[];
  materials?: MaterialItem[];
  filter?: StockFilterParams;
}): MaterialVouchersDrilldownResult {
  const emptyResult: MaterialVouchersDrilldownResult = {
    inboundVouchers: [],
    outboundVouchers: [],
    summary: {
      inboundReceiptCount: 0,
      outboundReceiptCount: 0,
      newInboundQty: 0,
      newInboundWeightKg: 0,
      returnInboundQty: 0,
      returnInboundWeightKg: 0,
      issueOutboundQty: 0,
      issueOutboundWeightKg: 0,
      transferOutboundQty: 0,
      transferOutboundWeightKg: 0
    }
  };

  const { targetRecord, inbounds, outbounds, materials = [], filter } = params;
  if (!targetRecord) return emptyResult;

  const whIdFilter = filter?.warehouseId && filter.warehouseId !== 'all' ? filter.warehouseId : '';
  const hasAllowedScope = Array.isArray(filter?.allowedWarehouseIds);
  const allowedSet = hasAllowedScope ? new Set(filter!.allowedWarehouseIds!) : null;
  if (allowedSet && allowedSet.size === 0) {
    return emptyResult;
  }

  const startDate = filter?.startDate || '';
  const endDate = filter?.endDate || '';
  const targetReportKey = buildInventoryReportTargetKey(targetRecord);

  // Sắp xếp tất định giống hệt StorageService.buildAggregatedRecords
  const sortedInbounds = [...inbounds].sort((a, b) => {
    const dA = (a.receiptDate || '').slice(0, 10);
    const dB = (b.receiptDate || '').slice(0, 10);
    if (dA !== dB) return dA.localeCompare(dB);
    const uA = Number(a.updatedAt) || 0;
    const uB = Number(b.updatedAt) || 0;
    if (uA !== uB) return uA - uB;
    return normKey(a.receiptCode || a.id).localeCompare(normKey(b.receiptCode || b.id));
  });

  const sortedOutbounds = [...outbounds].sort((a, b) => {
    const dA = (a.issueDate || '').slice(0, 10);
    const dB = (b.issueDate || '').slice(0, 10);
    if (dA !== dB) return dA.localeCompare(dB);
    const uA = Number(a.updatedAt) || 0;
    const uB = Number(b.updatedAt) || 0;
    if (uA !== uB) return uA - uB;
    return normKey(a.issueCode || a.id).localeCompare(normKey(b.issueCode || b.id));
  });

  const realPlByItemKey = new Map<string, { pl: string; shp: string }>();
  const realPlByMaterial = new Map<string, { pl: string; shp: string }>();

  for (let i = 0; i < materials.length; i++) {
    const m = materials[i];
    const mPl = cleanStockDisplayValue(m.packingListNo, 'N/A');
    const mShp = cleanStockDisplayValue(m.shipment, 'N/A');
    if (mPl !== 'N/A' && !isVoucherCodeLike(mPl)) {
      const codeKey = normKey(m.code);
      if (codeKey) {
        realPlByMaterial.set(codeKey, { pl: mPl, shp: mShp });
      }
    }
  }

  for (let i = 0; i < sortedInbounds.length; i++) {
    const rcp = sortedInbounds[i];
    if (rcp.inboundType === 'return') continue;
    const rcpCodeUpper = (rcp.receiptCode || '').toUpperCase().trim();
    const items = rcp.items || [];
    for (let j = 0; j < items.length; j++) {
      const it = items[j];
      const pl = cleanStockDisplayValue(it.packingListNo, 'N/A');
      const shp = cleanStockDisplayValue(it.shipment, 'N/A');
      if (pl !== 'N/A' && !isVoucherCodeLike(pl) && pl.toUpperCase() !== rcpCodeUpper) {
        const effPkg = cleanStockDisplayValue(stripKienXuatLabel(it.packageNo), 'N/A');
        const pkgK = buildPackageMergeKey(
          effPkg,
          cleanStockDisplayValue(stripKienXuatLabel(it.packageName), '')
        );
        const mK = normKey(it.materialCode);
        const whId = rcp.warehouseId;
        if (mK) {
          realPlByItemKey.set(`${whId}__${mK}__${pkgK}`, { pl, shp });
          realPlByItemKey.set(`${mK}__${pkgK}`, { pl, shp });
          realPlByMaterial.set(mK, { pl, shp });
        }
      }
    }
  }

  const resolveActualPlAndShp = (
    rawPl: string | undefined | null,
    rawShp: string | undefined | null,
    mCode: string,
    pkgKey: string,
    whId: string,
    voucherCode?: string,
    isReturn?: boolean
  ): { pl: string; shp: string } => {
    let cleanPl = cleanStockDisplayValue(rawPl, 'N/A');
    let cleanShp = cleanStockDisplayValue(rawShp, 'N/A');
    const vUpper = (voucherCode || '').toUpperCase().trim();

    const isBadPl =
      cleanPl === 'N/A' ||
      isVoucherCodeLike(cleanPl) ||
      (vUpper && cleanPl.toUpperCase() === vUpper) ||
      Boolean(isReturn && isVoucherCodeLike(cleanPl));

    if (isBadPl) {
      const mK = normKey(mCode);
      const matched =
        realPlByItemKey.get(`${whId}__${mK}__${pkgKey}`) ||
        realPlByItemKey.get(`${mK}__${pkgKey}`) ||
        realPlByMaterial.get(mK);
      if (matched) {
        cleanPl = matched.pl;
        if (cleanShp === 'N/A' && matched.shp !== 'N/A') {
          cleanShp = matched.shp;
        }
      } else {
        cleanPl = 'N/A';
      }
    }
    return { pl: cleanPl, shp: cleanShp };
  };

  // Giai đoạn 1: Cộng dồn theo từng Kho (giống hệt buildAggregatedRecords) kèm theo danh sách chứng từ nguồn
  const groupMap = new Map<string, TrackedEntry>();
  const keysByWhPlShpMat = new Map<string, string[]>();
  const keysByWhMat = new Map<string, string[]>();
  const keysByWhCode = new Map<string, string[]>();
  const keysByWhName = new Map<string, string[]>();

  for (let i = 0; i < sortedInbounds.length; i++) {
    const receipt = sortedInbounds[i];
    const rDateYmd = (receipt.receiptDate || '').slice(0, 10);
    if (startDate && rDateYmd < startDate) continue;
    if (endDate && rDateYmd > endDate) continue;

    const whId = receipt.warehouseId;
    const isReturn = receipt.inboundType === 'return';
    const items = receipt.items || [];

    for (let j = 0; j < items.length; j++) {
      const item = items[j];
      const dispPkgNo = cleanStockDisplayValue(stripKienXuatLabel(item.packageNo), 'N/A');
      const dispPkgName = cleanStockDisplayValue(stripKienXuatLabel(item.packageName), '');
      const dispCode = cleanStockCodeValue(item.materialCode, 'N/A');
      const pkgKey = buildPackageMergeKey(dispPkgNo, dispPkgName);

      const resolved = resolveActualPlAndShp(
        item.packingListNo,
        item.shipment,
        dispCode,
        pkgKey,
        whId,
        receipt.receiptCode,
        isReturn
      );
      const dispName = cleanStockDisplayValue(item.materialName, 'Vật tư');
      const plKey = resolved.pl === 'N/A' ? 'N/A' : resolved.pl.toUpperCase();
      const shpKey = resolved.shp === 'N/A' ? 'N/A' : resolved.shp.toUpperCase();
      const mCodeKey = dispCode === 'N/A' ? 'N/A' : dispCode.toUpperCase();
      const mNameKey = dispName === 'Vật tư' ? 'N/A' : dispName.toUpperCase();
      const key = `${whId}__${plKey}__${shpKey}__${pkgKey}__${mCodeKey}__${mNameKey}`;

      const itemQty = Number(item.quantity) || 0;
      const itemW = Number(item.weightKg) || 0;

      let entry = groupMap.get(key);
      if (!entry) {
        entry = {
          warehouseId: whId,
          meta: { plKey, shpKey, pkgKey, mCodeKey, mNameKey },
          inboundQuantity: isReturn ? 0 : itemQty,
          inboundWeightKg: isReturn ? 0 : itemW,
          returnInboundQuantity: isReturn ? itemQty : 0,
          returnInboundWeightKg: isReturn ? itemW : 0,
          outboundQuantity: 0,
          outboundWeightKg: 0,
          transferOutboundQuantity: 0,
          transferOutboundWeightKg: 0,
          inboundContribs: [
            { receipt, item, isReturn, qty: roundQty(itemQty), weightKg: itemW }
          ],
          outboundContribs: []
        };
        groupMap.set(key, entry);
        pushIdxKey(keysByWhPlShpMat, `${whId}__${plKey}__${shpKey}__${mCodeKey}__${mNameKey}`, key);
        pushIdxKey(keysByWhMat, `${whId}__${mCodeKey}__${mNameKey}`, key);
        if (mCodeKey !== 'N/A') {
          pushIdxKey(keysByWhCode, `${whId}__${mCodeKey}`, key);
        }
        if (mNameKey !== 'N/A') {
          pushIdxKey(keysByWhName, `${whId}__${mNameKey}`, key);
        }
      } else {
        if (isReturn) {
          entry.returnInboundQuantity += itemQty;
          entry.returnInboundWeightKg += itemW;
        } else {
          entry.inboundQuantity += itemQty;
          entry.inboundWeightKg += itemW;
        }
        entry.inboundContribs.push({
          receipt,
          item,
          isReturn,
          qty: roundQty(itemQty),
          weightKg: itemW
        });
      }
    }
  }

  for (let i = 0; i < sortedOutbounds.length; i++) {
    const receipt = sortedOutbounds[i];
    const iDateYmd = (receipt.issueDate || '').slice(0, 10);
    if (startDate && iDateYmd < startDate) continue;
    if (endDate && iDateYmd > endDate) continue;

    const whId = receipt.warehouseId;
    const isTransfer = receipt.outboundType === 'transfer';
    const items = receipt.items || [];

    for (let j = 0; j < items.length; j++) {
      const item = items[j];
      const dispPkgNo = cleanStockDisplayValue(stripKienXuatLabel(item.packageNo), 'N/A');
      const dispPkgName = cleanStockDisplayValue(stripKienXuatLabel(item.packageName), '');
      const dispCode = cleanStockCodeValue(item.materialCode, 'N/A');
      const pkgKey = buildPackageMergeKey(dispPkgNo, dispPkgName);
      const legacyBatchKey = buildPackageMergeKey(item.batchCode, '');

      const resolved = resolveActualPlAndShp(
        item.packingListNo,
        item.shipment,
        dispCode,
        pkgKey !== 'N/A' ? pkgKey : legacyBatchKey,
        whId,
        receipt.issueCode,
        false
      );
      const dispName = cleanStockDisplayValue(item.materialName, 'Vật tư');
      const plKey = resolved.pl === 'N/A' ? 'N/A' : resolved.pl.toUpperCase();
      const shpKey = resolved.shp === 'N/A' ? 'N/A' : resolved.shp.toUpperCase();
      const mCodeKey = dispCode === 'N/A' ? 'N/A' : dispCode.toUpperCase();
      const mNameKey = dispName === 'Vật tư' ? 'N/A' : dispName.toUpperCase();
      const exactKey = `${whId}__${plKey}__${shpKey}__${pkgKey}__${mCodeKey}__${mNameKey}`;

      const itemQty = Number(item.quantity) || 0;
      const itemW = Number(item.weightKg) || 0;

      const applyOutToEntry = (
        target: TrackedEntry,
        q: number,
        w: number,
        matchKind: 'exact' | 'fifo_fallback'
      ): void => {
        if (isTransfer) {
          target.transferOutboundQuantity += q;
          target.transferOutboundWeightKg += w;
        } else {
          target.outboundQuantity += q;
          target.outboundWeightKg += w;
        }
        target.outboundContribs.push({
          receipt,
          item,
          isTransfer,
          qty: roundQty(q),
          weightKg: w,
          matchKind
        });
      };

      let remQty = itemQty;
      let remW = itemW;
      const visitedKeys = new Set<string>();
      let lastMatchedEntry: TrackedEntry | undefined;
      let lastMatchedWasExact = false;

      const consumeFromEntry = (
        targetKey: string,
        target: TrackedEntry,
        matchKind: 'exact' | 'fifo_fallback'
      ): void => {
        if (visitedKeys.has(targetKey)) return;
        visitedKeys.add(targetKey);

        if (remQty > 0) {
          const availQty = getAvailQty(target);
          if (availQty <= 0) return;
          const allocQty = Math.min(remQty, availQty);
          const allocW =
            allocQty >= remQty
              ? remW
              : Math.round(remW * (allocQty / remQty) * 100) / 100;
          applyOutToEntry(target, allocQty, allocW, matchKind);
          remQty = roundQty(remQty - allocQty);
          remW = Math.round((remW - allocW) * 100) / 100;
          lastMatchedEntry = target;
          lastMatchedWasExact = matchKind === 'exact';
        } else if (remQty === 0 && remW > 0) {
          const availW = getAvailWeight(target);
          if (availW <= 0) return;
          const allocW = Math.min(remW, availW);
          applyOutToEntry(target, 0, allocW, matchKind);
          remW = Math.round((remW - allocW) * 100) / 100;
          lastMatchedEntry = target;
          lastMatchedWasExact = matchKind === 'exact';
        }
      };

      const consumeFromCandidateList = (
        candidateKeys: string[] | undefined,
        preferPkgKey: string,
        strictPkgOnly: boolean
      ): void => {
        if (!candidateKeys || candidateKeys.length === 0) return;
        if (remQty <= 0 && remW <= 0) return;

        const scored: Array<{ k: string; entry: TrackedEntry; score: number; order: number }> = [];
        for (let c = 0; c < candidateKeys.length; c++) {
          const candKey = candidateKeys[c];
          if (visitedKeys.has(candKey)) continue;
          const candEntry = groupMap.get(candKey);
          if (!candEntry) continue;
          const meta = candEntry.meta;
          if (strictPkgOnly && meta.pkgKey !== preferPkgKey) continue;

          const hasAvail = remQty > 0 ? getAvailQty(candEntry) > 0 : getAvailWeight(candEntry) > 0;
          if (!hasAvail) continue;

          let score = 0;
          if (preferPkgKey !== 'N/A' && meta.pkgKey === preferPkgKey) score += 4;
          if (plKey !== 'N/A' && meta.plKey === plKey) score += 2;
          if (shpKey !== 'N/A' && meta.shpKey === shpKey) score += 1;
          scored.push({ k: candKey, entry: candEntry, score, order: c });
        }

        if (scored.length > 1) {
          scored.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.order - b.order));
        }

        for (let c = 0; c < scored.length; c++) {
          if (remQty <= 0 && remW <= 0) break;
          consumeFromEntry(scored[c].k, scored[c].entry, 'fifo_fallback');
        }
      };

      const exactEntry = groupMap.get(exactKey);
      if (exactEntry && (remQty > 0 || remW > 0)) {
        consumeFromEntry(exactKey, exactEntry, 'exact');
      }

      if ((remQty > 0 || remW > 0) && pkgKey === 'N/A' && legacyBatchKey !== 'N/A') {
        consumeFromCandidateList(
          keysByWhPlShpMat.get(`${whId}__${plKey}__${shpKey}__${mCodeKey}__${mNameKey}`),
          legacyBatchKey,
          true
        );
        if (remQty > 0 || remW > 0) {
          consumeFromCandidateList(
            keysByWhMat.get(`${whId}__${mCodeKey}__${mNameKey}`),
            legacyBatchKey,
            true
          );
        }
      }

      if (remQty > 0 || remW > 0) {
        consumeFromCandidateList(
          keysByWhPlShpMat.get(`${whId}__${plKey}__${shpKey}__${mCodeKey}__${mNameKey}`),
          pkgKey,
          false
        );
      }

      if (remQty > 0 || remW > 0) {
        consumeFromCandidateList(
          keysByWhMat.get(`${whId}__${mCodeKey}__${mNameKey}`),
          pkgKey,
          false
        );
      }

      if ((remQty > 0 || remW > 0) && mCodeKey !== 'N/A') {
        consumeFromCandidateList(keysByWhCode.get(`${whId}__${mCodeKey}`), pkgKey, false);
      }

      if ((remQty > 0 || remW > 0) && mNameKey !== 'N/A') {
        consumeFromCandidateList(keysByWhName.get(`${whId}__${mNameKey}`), pkgKey, false);
      }

      if (remQty > 0 || remW > 0 || (itemQty === 0 && itemW === 0)) {
        if (exactEntry) {
          applyOutToEntry(exactEntry, remQty, remW, 'exact');
        } else if (lastMatchedEntry && pkgKey === 'N/A') {
          applyOutToEntry(
            lastMatchedEntry,
            remQty,
            remW,
            lastMatchedWasExact ? 'exact' : 'fifo_fallback'
          );
        } else {
          const existingOrNew = groupMap.get(exactKey);
          if (existingOrNew) {
            applyOutToEntry(existingOrNew, remQty, remW, 'exact');
          } else {
            const fallbackEntry: TrackedEntry = {
              warehouseId: whId,
              meta: { plKey, shpKey, pkgKey, mCodeKey, mNameKey },
              inboundQuantity: 0,
              inboundWeightKg: 0,
              returnInboundQuantity: 0,
              returnInboundWeightKg: 0,
              outboundQuantity: isTransfer ? 0 : remQty,
              outboundWeightKg: isTransfer ? 0 : remW,
              transferOutboundQuantity: isTransfer ? remQty : 0,
              transferOutboundWeightKg: isTransfer ? remW : 0,
              inboundContribs: [],
              outboundContribs: [
                {
                  receipt,
                  item,
                  isTransfer,
                  qty: roundQty(remQty),
                  weightKg: remW,
                  matchKind: 'exact'
                }
              ]
            };
            groupMap.set(exactKey, fallbackEntry);
          }
        }
      }
    }
  }

  // Giai đoạn 2 & 3: Lọc theo quyền/kho chọn, sau đó gộp RPT__ và đối trừ tồn âm giống hệt mergeRecordsForInventoryReport
  const reportMap = new Map<string, TrackedEntry>();

  groupMap.forEach((entry) => {
    if (allowedSet && !allowedSet.has(entry.warehouseId)) return;
    if (whIdFilter && entry.warehouseId !== whIdFilter) return;

    const { plKey, shpKey, pkgKey, mCodeKey, mNameKey } = entry.meta;
    const reportKey = `RPT__${plKey}__${shpKey}__${pkgKey}__${mCodeKey}__${mNameKey}`;
    const existing = reportMap.get(reportKey);

    if (!existing) {
      reportMap.set(reportKey, {
        warehouseId: entry.warehouseId,
        meta: entry.meta,
        inboundQuantity: entry.inboundQuantity,
        inboundWeightKg: entry.inboundWeightKg,
        returnInboundQuantity: entry.returnInboundQuantity,
        returnInboundWeightKg: entry.returnInboundWeightKg,
        outboundQuantity: entry.outboundQuantity,
        outboundWeightKg: entry.outboundWeightKg,
        transferOutboundQuantity: entry.transferOutboundQuantity,
        transferOutboundWeightKg: entry.transferOutboundWeightKg,
        inboundContribs: entry.inboundContribs.map((c) => ({ ...c })),
        outboundContribs: entry.outboundContribs.map((c) => ({ ...c }))
      });
    } else {
      existing.inboundQuantity += entry.inboundQuantity;
      existing.inboundWeightKg += entry.inboundWeightKg;
      existing.returnInboundQuantity += entry.returnInboundQuantity;
      existing.returnInboundWeightKg += entry.returnInboundWeightKg;
      existing.outboundQuantity += entry.outboundQuantity;
      existing.outboundWeightKg += entry.outboundWeightKg;
      existing.transferOutboundQuantity += entry.transferOutboundQuantity;
      existing.transferOutboundWeightKg += entry.transferOutboundWeightKg;
      for (let i = 0; i < entry.inboundContribs.length; i++) {
        existing.inboundContribs.push({ ...entry.inboundContribs[i] });
      }
      for (let i = 0; i < entry.outboundContribs.length; i++) {
        existing.outboundContribs.push({ ...entry.outboundContribs[i] });
      }
    }
  });

  // Đối trừ các dòng tồn âm giống mergeRecordsForInventoryReport
  const posByPlShpMat = new Map<string, string[]>();
  const posByMat = new Map<string, string[]>();
  const posByCode = new Map<string, string[]>();
  const posByName = new Map<string, string[]>();
  const negKeys: string[] = [];

  reportMap.forEach((entry, key) => {
    const netQty = getAvailQty(entry);
    const netW = getAvailWeight(entry);
    const { plKey, shpKey, mCodeKey, mNameKey } = entry.meta;
    if (netQty > 0 || (netQty === 0 && netW > 0)) {
      pushIdxKey(posByPlShpMat, `${plKey}__${shpKey}__${mCodeKey}__${mNameKey}`, key);
      pushIdxKey(posByMat, `${mCodeKey}__${mNameKey}`, key);
      if (mCodeKey !== 'N/A') {
        pushIdxKey(posByCode, mCodeKey, key);
      }
      if (mNameKey !== 'N/A') {
        pushIdxKey(posByName, mNameKey, key);
      }
    } else if (netQty < 0 || (netQty === 0 && netW < 0)) {
      negKeys.push(key);
    }
  });

  if (negKeys.length > 0 && posByMat.size > 0) {
    for (let i = 0; i < negKeys.length; i++) {
      const negKey = negKeys[i];
      const negEntry = reportMap.get(negKey);
      if (!negEntry) continue;
      const negMeta = negEntry.meta;

      const totalOutQty = roundQty(
        negEntry.outboundQuantity + negEntry.transferOutboundQuantity
      );
      const totalOutW =
        Math.round((negEntry.outboundWeightKg + negEntry.transferOutboundWeightKg) * 100) / 100;
      if (totalOutQty <= 0 && totalOutW <= 0) continue;

      const candidatePools: Array<string[] | undefined> = [
        posByPlShpMat.get(
          `${negMeta.plKey}__${negMeta.shpKey}__${negMeta.mCodeKey}__${negMeta.mNameKey}`
        ),
        posByMat.get(`${negMeta.mCodeKey}__${negMeta.mNameKey}`),
        negMeta.mCodeKey !== 'N/A' ? posByCode.get(negMeta.mCodeKey) : undefined,
        negMeta.mNameKey !== 'N/A' ? posByName.get(negMeta.mNameKey) : undefined
      ];

      const triedPosKeys = new Set<string>();

      for (let p = 0; p < candidatePools.length; p++) {
        const pool = candidatePools[p];
        if (!pool || pool.length === 0) continue;

        let deficitQty = roundQty(-getAvailQty(negEntry));
        let deficitW = Math.round(-getAvailWeight(negEntry) * 100) / 100;
        if (deficitQty <= 0 && deficitW <= 0) break;

        for (let c = 0; c < pool.length; c++) {
          const posKey = pool[c];
          if (posKey === negKey || triedPosKeys.has(posKey)) continue;
          triedPosKeys.add(posKey);

          const posEntry = reportMap.get(posKey);
          if (!posEntry) continue;

          deficitQty = roundQty(-getAvailQty(negEntry));
          deficitW = Math.round(-getAvailWeight(negEntry) * 100) / 100;
          if (deficitQty <= 0 && deficitW <= 0) break;

          const curOutTotal = roundQty(
            negEntry.outboundQuantity + negEntry.transferOutboundQuantity
          );
          const curOutWTotal =
            Math.round((negEntry.outboundWeightKg + negEntry.transferOutboundWeightKg) * 100) /
            100;
          if (curOutTotal <= 0 && curOutWTotal <= 0) break;

          if (deficitQty > 0 && curOutTotal > 0) {
            const availPosQty = getAvailQty(posEntry);
            if (availPosQty <= 0) continue;
            const moveQty = Math.min(deficitQty, availPosQty, curOutTotal);
            if (moveQty <= 0) continue;

            const moveNormalQty =
              moveQty >= curOutTotal
                ? negEntry.outboundQuantity
                : Math.min(
                    negEntry.outboundQuantity,
                    roundQty(moveQty * (negEntry.outboundQuantity / curOutTotal))
                  );
            const moveTransQty = roundQty(moveQty - moveNormalQty);

            const moveNormalW =
              negEntry.outboundQuantity > 0
                ? moveNormalQty >= negEntry.outboundQuantity
                  ? negEntry.outboundWeightKg
                  : Math.round(
                      negEntry.outboundWeightKg *
                        (moveNormalQty / negEntry.outboundQuantity) *
                        100
                    ) / 100
                : 0;
            const moveTransW =
              negEntry.transferOutboundQuantity > 0
                ? moveTransQty >= negEntry.transferOutboundQuantity
                  ? negEntry.transferOutboundWeightKg
                  : Math.round(
                      negEntry.transferOutboundWeightKg *
                        (moveTransQty / negEntry.transferOutboundQuantity) *
                        100
                    ) / 100
                : 0;

            negEntry.outboundQuantity = roundQty(negEntry.outboundQuantity - moveNormalQty);
            negEntry.outboundWeightKg =
              Math.round((negEntry.outboundWeightKg - moveNormalW) * 100) / 100;
            negEntry.transferOutboundQuantity = roundQty(
              negEntry.transferOutboundQuantity - moveTransQty
            );
            negEntry.transferOutboundWeightKg =
              Math.round((negEntry.transferOutboundWeightKg - moveTransW) * 100) / 100;

            posEntry.outboundQuantity = roundQty(posEntry.outboundQuantity + moveNormalQty);
            posEntry.outboundWeightKg =
              Math.round((posEntry.outboundWeightKg + moveNormalW) * 100) / 100;
            posEntry.transferOutboundQuantity = roundQty(
              posEntry.transferOutboundQuantity + moveTransQty
            );
            posEntry.transferOutboundWeightKg =
              Math.round((posEntry.transferOutboundWeightKg + moveTransW) * 100) / 100;

            if (moveNormalQty > 0 || moveNormalW > 0) {
              posEntry.outboundContribs.push(
                ...takeProportionalOutboundContribs(
                  negEntry.outboundContribs,
                  false,
                  moveNormalQty,
                  moveNormalW
                )
              );
            }
            if (moveTransQty > 0 || moveTransW > 0) {
              posEntry.outboundContribs.push(
                ...takeProportionalOutboundContribs(
                  negEntry.outboundContribs,
                  true,
                  moveTransQty,
                  moveTransW
                )
              );
            }
          } else if (deficitQty === 0 && deficitW > 0 && curOutWTotal > 0) {
            const availPosW = getAvailWeight(posEntry);
            if (availPosW <= 0) continue;
            const moveW = Math.min(deficitW, availPosW, curOutWTotal);
            if (moveW <= 0) continue;

            const moveNormalW =
              moveW >= curOutWTotal
                ? negEntry.outboundWeightKg
                : Math.min(
                    negEntry.outboundWeightKg,
                    Math.round(moveW * (negEntry.outboundWeightKg / curOutWTotal) * 100) / 100
                  );
            const moveTransW = Math.round((moveW - moveNormalW) * 100) / 100;

            negEntry.outboundWeightKg =
              Math.round((negEntry.outboundWeightKg - moveNormalW) * 100) / 100;
            negEntry.transferOutboundWeightKg =
              Math.round((negEntry.transferOutboundWeightKg - moveTransW) * 100) / 100;
            posEntry.outboundWeightKg =
              Math.round((posEntry.outboundWeightKg + moveNormalW) * 100) / 100;
            posEntry.transferOutboundWeightKg =
              Math.round((posEntry.transferOutboundWeightKg + moveTransW) * 100) / 100;

            if (moveNormalW > 0) {
              posEntry.outboundContribs.push(
                ...takeProportionalOutboundContribs(negEntry.outboundContribs, false, 0, moveNormalW)
              );
            }
            if (moveTransW > 0) {
              posEntry.outboundContribs.push(
                ...takeProportionalOutboundContribs(negEntry.outboundContribs, true, 0, moveTransW)
              );
            }
          }
        }
      }
    }
  }

  const targetEntry = reportMap.get(targetReportKey);
  if (!targetEntry) return emptyResult;

  // Gom theo từng Phiếu Nhập Kho
  const inboundMap = new Map<string, MatchedInboundVoucher>();
  for (let i = 0; i < targetEntry.inboundContribs.length; i++) {
    const c = targetEntry.inboundContribs[i];
    const rId = c.receipt.id;
    let bucket = inboundMap.get(rId);
    if (!bucket) {
      bucket = {
        receipt: c.receipt,
        matchedItems: [c.item],
        matchedItemsCount: 1,
        matchedQuantity: roundQty(c.qty),
        matchedWeightKg: Math.round(c.weightKg * 100) / 100,
        isReturn: c.isReturn
      };
      inboundMap.set(rId, bucket);
    } else {
      bucket.matchedItems.push(c.item);
      bucket.matchedItemsCount += 1;
      bucket.matchedQuantity = roundQty(bucket.matchedQuantity + c.qty);
      bucket.matchedWeightKg = Math.round((bucket.matchedWeightKg + c.weightKg) * 100) / 100;
    }
  }

  // Gom theo từng Phiếu Xuất Kho
  const outboundMap = new Map<string, MatchedOutboundVoucher>();
  for (let i = 0; i < targetEntry.outboundContribs.length; i++) {
    const c = targetEntry.outboundContribs[i];
    const rId = c.receipt.id;
    let bucket = outboundMap.get(rId);
    if (!bucket) {
      bucket = {
        receipt: c.receipt,
        matchedItems: [c.item],
        matchedItemsCount: 1,
        matchedQuantity: roundQty(c.qty),
        matchedWeightKg: Math.round(c.weightKg * 100) / 100,
        isTransfer: c.isTransfer,
        matchKind: c.matchKind
      };
      outboundMap.set(rId, bucket);
    } else {
      bucket.matchedItems.push(c.item);
      bucket.matchedItemsCount += 1;
      bucket.matchedQuantity = roundQty(bucket.matchedQuantity + c.qty);
      bucket.matchedWeightKg = Math.round((bucket.matchedWeightKg + c.weightKg) * 100) / 100;
      if (bucket.matchKind === 'exact' && c.matchKind !== 'exact') {
        bucket.matchKind = c.matchKind;
      }
    }
  }

  const inboundVouchers = Array.from(inboundMap.values()).sort((a, b) =>
    compareDescVoucherDateAndCode(
      a.receipt.receiptDate,
      a.receipt.updatedAt,
      a.receipt.receiptCode,
      b.receipt.receiptDate,
      b.receipt.updatedAt,
      b.receipt.receiptCode
    )
  );

  const outboundVouchers = Array.from(outboundMap.values()).sort((a, b) =>
    compareDescVoucherDateAndCode(
      a.receipt.issueDate,
      a.receipt.updatedAt,
      a.receipt.issueCode,
      b.receipt.issueDate,
      b.receipt.updatedAt,
      b.receipt.issueCode
    )
  );

  let newInboundQty = 0;
  let newInboundWeightKg = 0;
  let returnInboundQty = 0;
  let returnInboundWeightKg = 0;
  for (let i = 0; i < inboundVouchers.length; i++) {
    const v = inboundVouchers[i];
    if (v.isReturn) {
      returnInboundQty += v.matchedQuantity;
      returnInboundWeightKg += v.matchedWeightKg;
    } else {
      newInboundQty += v.matchedQuantity;
      newInboundWeightKg += v.matchedWeightKg;
    }
  }

  let issueOutboundQty = 0;
  let issueOutboundWeightKg = 0;
  let transferOutboundQty = 0;
  let transferOutboundWeightKg = 0;
  for (let i = 0; i < outboundVouchers.length; i++) {
    const v = outboundVouchers[i];
    if (v.isTransfer) {
      transferOutboundQty += v.matchedQuantity;
      transferOutboundWeightKg += v.matchedWeightKg;
    } else {
      issueOutboundQty += v.matchedQuantity;
      issueOutboundWeightKg += v.matchedWeightKg;
    }
  }

  return {
    inboundVouchers,
    outboundVouchers,
    summary: {
      inboundReceiptCount: inboundVouchers.length,
      outboundReceiptCount: outboundVouchers.length,
      newInboundQty: roundQty(newInboundQty),
      newInboundWeightKg: Math.round(newInboundWeightKg * 100) / 100,
      returnInboundQty: roundQty(returnInboundQty),
      returnInboundWeightKg: Math.round(returnInboundWeightKg * 100) / 100,
      issueOutboundQty: roundQty(issueOutboundQty),
      issueOutboundWeightKg: Math.round(issueOutboundWeightKg * 100) / 100,
      transferOutboundQty: roundQty(transferOutboundQty),
      transferOutboundWeightKg: Math.round(transferOutboundWeightKg * 100) / 100
    }
  };
}
