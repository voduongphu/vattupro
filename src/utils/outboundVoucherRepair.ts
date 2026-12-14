import type { OutboundItemDetail, OutboundReceipt, Warehouse } from '../types/inventory.ts';
import {
  foldVietnameseAscii,
  generateNextOutboundVoucherCode,
  normKey,
  normUserKey,
  roundQty
} from './additiveMerge.ts';
import { normalizePycGroupKey } from './mgmerGenerator.ts';

function cleanMeaningfulToken(raw?: string | null): string {
  const s = String(raw || '').normalize('NFC').trim().replace(/\s+/g, ' ');
  if (!s) return '';
  const u = s.toUpperCase();
  if (u === 'N/A' || u === 'NA' || u === '-' || u === '--' || u === 'NONE' || u === 'NULL') {
    return '';
  }
  return s;
}

/**
 * Returns true if the voucher code explicitly follows an outbound voucher pattern
 * (PXK..., PX-..., PX_..., XK-..., 001/PXK-2026, etc.).
 */
export function looksLikeOutboundIssueCode(raw?: string | null): boolean {
  const s = String(raw || '').normalize('NFC').trim();
  if (!s) return false;
  const upper = foldVietnameseAscii(s).toUpperCase();
  if (!upper) return false;

  if (/^PXK(?:$|[-_/.\s\d])/.test(upper)) return true;
  if (/^PX(?:[-_/.\s]|\d)/.test(upper)) return true;
  if (/^XK(?:[-_/.\s]|\d)/.test(upper)) return true;
  if (/^\d{1,6}\s*\/\s*(?:PXK|PX|XK)(?:$|[-_/.\s\d])/.test(upper)) return true;
  return false;
}

/**
 * Returns true if the code matches a Material Request / PYC / PĐX / MR pattern
 * (e.g. PYC25-0001, PĐX-001, YCVT-01, LP1-T08-CDS-MR-0001, 015/PYC-2026).
 * Always returns false if the code is clearly an outbound voucher (PX / PXK / XK).
 */
export function looksLikePycCode(raw?: string | null): boolean {
  const s = String(raw || '').normalize('NFC').trim();
  if (!s) return false;
  if (looksLikeOutboundIssueCode(s)) return false;

  const upper = foldVietnameseAscii(s).toUpperCase();
  if (!upper) return false;

  // Starts with PYC, PDX, YCVT, DXVT, DX-, YC-
  if (/^(?:PYC|PDX|YCVT|DXVT)(?:$|[-_/.\s\d])/.test(upper)) return true;
  if (/^(?:DX|YC)(?:[-_/.\s]|\d)/.test(upper)) return true;

  // Delimited PYC / PDX / YCVT / DXVT anywhere in the code (e.g. LP1-PYC-001 or 001/PYC-2026)
  if (/(?:^|[-_/\s.])(?:PYC|PDX|YCVT|DXVT)(?:$|[-_/\s.\d])/.test(upper)) return true;

  // Material Request pattern such as LP1-T08-CDS-MR-0001, LP1-CDS-MR-0002, MR-0001, MR001
  if (/(?:^|[-_/\s])MR[-_/\s]?\d{1,6}(?:$|[-_/\sA-Z0-9])/.test(upper)) return true;

  return false;
}

function isNonVoucherRequestQuantityOrMetaHeader(norm: string): boolean {
  if (!norm) return true;
  if (
    norm.includes('soluong') ||
    norm.includes('tongsl') ||
    norm === 'sl' ||
    norm.startsWith('sl') ||
    norm.includes('qty') ||
    norm.includes('quantity') ||
    norm.includes('khoiluong') ||
    norm.includes('trongluong') ||
    norm.includes('weight') ||
    norm.includes('ngay') ||
    norm.includes('date') ||
    norm.includes('sochungtugoc')
  ) {
    return true;
  }
  return false;
}

/**
 * Column priority for Request / PYC / PĐX / Đề xuất (`requestNo`).
 * Higher score wins when multiple matching columns appear in an Excel sheet.
 * Strictly returns 0 for quantity headers such as "Số lượng yêu cầu".
 */
export function getRequestNoColPriority(norm: string): number {
  if (!norm || isNonVoucherRequestQuantityOrMetaHeader(norm)) return 0;

  if (
    norm === 'sopyc' ||
    norm === 'sopdx' ||
    norm === 'sopycpdx' ||
    norm === 'pyc' ||
    norm === 'pdx' ||
    norm === 'requestno' ||
    norm === 'requestcode' ||
    norm === 'dexuatso' ||
    norm === 'sodexuat' ||
    norm === 'soyeucau' ||
    norm === 'sophieuyeucau' ||
    norm === 'maphieuyeucau' ||
    norm === 'sophieudexuat' ||
    norm === 'maphieudexuat' ||
    norm === 'sophieupyc' ||
    norm === 'maphieupyc' ||
    norm === 'sophieupdx' ||
    norm === 'maphieupdx'
  ) {
    return 3;
  }

  if (
    norm.includes('sopyc') ||
    norm.includes('sopdx') ||
    norm.includes('sophieupyc') ||
    norm.includes('sophieupdx') ||
    norm.includes('maphieupyc') ||
    norm.includes('maphieupdx') ||
    norm.includes('sophieuyeucau') ||
    norm.includes('maphieuyeucau') ||
    norm.includes('phieuyeucau') ||
    norm.includes('soyeucau') ||
    norm.includes('mayeucau') ||
    norm.includes('sophieudexuat') ||
    norm.includes('maphieudexuat') ||
    norm.includes('phieudexuat') ||
    norm.includes('dexuatso') ||
    norm.includes('sodexuat') ||
    norm.includes('madexuat') ||
    norm.includes('ycvattu') ||
    norm.includes('yeucauvattu') ||
    norm.includes('soycvt')
  ) {
    return 3;
  }

  if (
    norm.includes('pyc') ||
    norm.includes('pdx') ||
    norm.includes('dexuat') ||
    norm.includes('requestno') ||
    norm === 'yeucau' ||
    norm === 'mrno' ||
    norm === 'mrnumber'
  ) {
    return 2;
  }

  return 0;
}

export function isRequestNoHeader(norm: string): boolean {
  return getRequestNoColPriority(norm) > 0;
}

/**
 * Column priority for Outbound voucher number (`issueCode`).
 * Strictly excludes PYC / PĐX / Đề xuất / Yêu cầu / Packing List / Loại phiếu headers.
 */
export function getOutboundIssueCodeColPriority(norm: string): number {
  if (!norm || norm === 'stt' || norm === 'no') return 0;
  if (
    norm.includes('sochungtugoc') ||
    norm.includes('packing') ||
    norm.includes('ngay') ||
    norm.includes('date') ||
    norm.includes('loai') ||
    norm.includes('hinhthuc') ||
    getRequestNoColPriority(norm) > 0
  ) {
    return 0;
  }

  if (
    norm.includes('sophieuxuat') ||
    norm.includes('maphieuxuat') ||
    norm === 'issuecode' ||
    norm === 'sophieupxk' ||
    norm === 'maphieupxk' ||
    norm === 'sopxk' ||
    norm === 'mapxk'
  ) {
    return 3;
  }

  if (norm === 'sophieu' || norm === 'maphieu') {
    return 2;
  }

  if (
    norm.includes('maphieu') ||
    norm.includes('sophieu') ||
    norm.includes('sochungtu') ||
    norm.includes('issuecode')
  ) {
    return 1;
  }

  return 0;
}

/**
 * Column priority for Inbound voucher number (`receiptCode`).
 * Strictly excludes PYC / PĐX / Đề xuất / Yêu cầu / Packing List / Loại phiếu headers.
 */
export function getInboundReceiptCodeColPriority(norm: string): number {
  if (!norm || norm === 'stt' || norm === 'no') return 0;
  if (
    norm.includes('sochungtugoc') ||
    norm.includes('packing') ||
    norm.includes('ngay') ||
    norm.includes('date') ||
    norm.includes('loai') ||
    norm.includes('hinhthuc') ||
    getRequestNoColPriority(norm) > 0
  ) {
    return 0;
  }

  if (
    norm.includes('sophieunhap') ||
    norm.includes('maphieunhap') ||
    norm === 'receiptcode' ||
    norm === 'sophieupnk' ||
    norm === 'maphieupnk' ||
    norm === 'sopnk' ||
    norm === 'mapnk'
  ) {
    return 3;
  }

  if (norm === 'sophieu' || norm === 'maphieu') {
    return 2;
  }

  if (
    norm.includes('maphieu') ||
    norm.includes('sophieu') ||
    norm.includes('sochungtu') ||
    norm.includes('receiptcode')
  ) {
    return 1;
  }

  return 0;
}

export function isSheetMetaRequestNoLabel(norm: string): boolean {
  if (!norm || isNonVoucherRequestQuantityOrMetaHeader(norm)) return false;
  return (
    norm.startsWith('dexuatso') ||
    norm.startsWith('sodexuat') ||
    norm.startsWith('sopyc') ||
    norm.startsWith('sopdx') ||
    norm.startsWith('sophieuyeucau') ||
    norm.startsWith('maphieuyeucau') ||
    norm.startsWith('sophieupyc') ||
    norm.startsWith('sophieupdx') ||
    norm.startsWith('sophieudexuat') ||
    norm.startsWith('maphieudexuat') ||
    norm.startsWith('phieuyeucau') ||
    norm.startsWith('phieudexuat') ||
    norm.startsWith('soyeucau') ||
    norm.startsWith('ycvattu') ||
    norm.startsWith('yeucauvattu') ||
    norm.startsWith('requestno')
  );
}

export function getSheetMetaVoucherCodePriority(norm: string): number {
  if (!norm) return 0;
  if (
    isSheetMetaRequestNoLabel(norm) ||
    getRequestNoColPriority(norm) > 0 ||
    norm.includes('pyc') ||
    norm.includes('pdx') ||
    norm.includes('yeucau') ||
    norm.includes('dexuat') ||
    norm.includes('soluong') ||
    norm.includes('sokien') ||
    norm.includes('loai') ||
    norm.includes('hinhthuc') ||
    norm.includes('packing')
  ) {
    return 0;
  }

  if (
    norm.startsWith('sophieuxuat') ||
    norm.startsWith('maphieuxuat') ||
    norm.startsWith('sophieunhap') ||
    norm.startsWith('maphieunhap')
  ) {
    return 3;
  }
  if (norm.startsWith('sophieu') || norm.startsWith('maphieu')) {
    return 2;
  }
  if (norm === 'so') {
    return 1;
  }
  return 0;
}

/**
 * Normalizes a parsed Excel outbound item row so a PYC / MR / PĐX value never remains in `issueCode`.
 * - If `issueCode` looks like a PYC code and `requestNo` looks like `PX...`, swaps them.
 * - If `issueCode` looks like a PYC code (or equals `requestNo` without being `PX...`),
 *   moves it to `requestNo` (when blank) and clears `issueCode` so an outbound PX code will be generated.
 */
export function normalizeOutboundItemRowPycVsIssueCode(
  item: Partial<OutboundItemDetail> & { issueCode?: string; requestNo?: string }
): void {
  if (!item) return;
  const rawIssue = String(item.issueCode || '').trim();
  const rawReq = String(item.requestNo || '').trim();
  const cleanReq = cleanMeaningfulToken(rawReq);

  if (rawIssue && cleanReq && looksLikePycCode(rawIssue) && looksLikeOutboundIssueCode(cleanReq)) {
    item.issueCode = cleanReq;
    item.requestNo = rawIssue;
    return;
  }

  if (rawIssue && looksLikePycCode(rawIssue)) {
    if (!cleanReq) {
      item.requestNo = rawIssue;
    }
    delete item.issueCode;
    return;
  }

  if (rawIssue && cleanReq && normKey(rawIssue) === normKey(cleanReq) && !looksLikeOutboundIssueCode(rawIssue)) {
    delete item.issueCode;
  }
}

export function buildOutboundItemsContentSignature(items?: OutboundItemDetail[] | null): string {
  if (!Array.isArray(items) || items.length === 0) return 'EMPTY';
  const lines: string[] = [];
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (!it) continue;
    const code = normKey(it.materialCode);
    const matKey = code || foldVietnameseAscii(it.materialName || '').toUpperCase();
    const qty = roundQty(it.quantity);
    const weightCents = Math.round((Number(it.weightKg) || 0) * 100);
    const pkg = cleanMeaningfulToken(it.packageNo).toUpperCase();
    const batch = cleanMeaningfulToken(it.batchCode).toUpperCase();
    lines.push(`${matKey}|${qty}|${weightCents}|${pkg}|${batch}`);
  }
  if (lines.length === 0) return 'EMPTY';
  lines.sort();
  return lines.join('\n');
}

function sameOutboundWarehouse(a: OutboundReceipt, b: OutboundReceipt): boolean {
  if (a.warehouseId && b.warehouseId && a.warehouseId === b.warehouseId) {
    return true;
  }
  if (a.warehouseName && b.warehouseName && normUserKey(a.warehouseName) === normUserKey(b.warehouseName)) {
    return true;
  }
  return false;
}

function isConfusedOutboundReceipt(r: OutboundReceipt): boolean {
  const issue = String(r.issueCode || '').trim();
  if (!issue) return true;
  if (looksLikePycCode(issue)) return true;

  const req = cleanMeaningfulToken(r.requestNo);
  if (req && normKey(issue) === normKey(req) && !looksLikeOutboundIssueCode(issue)) {
    return true;
  }
  return false;
}

function makeRepairedOutboundReceiptId(newIssueCode: string, ts: number, saltSeed: string): string {
  const safeCode = normKey(newIssueCode).replace(/[^A-Z0-9_-]/g, '_') || 'PX';
  const tail = String(saltSeed || '').replace(/[^a-zA-Z0-9]/g, '').slice(-6) || 'fix';
  return `out-rcp-${safeCode}-${ts}-${tail}`;
}

export interface OutboundVoucherRepairResult {
  receipts: OutboundReceipt[];
  changed: boolean;
  changedCodes: string[];
  obsoleteTombstoneKeys: string[];
  repairedCount: number;
  deduplicatedCount: number;
}

/**
 * Safely repairs or deduplicates persisted outbound receipts whose `issueCode` was confused with a PYC/PĐX/MR number:
 * 1. If `issueCode` is PYC and `requestNo` is `PX...` (swapped), swaps or deduplicates against the valid `PX...` receipt.
 * 2. If a PYC-coded receipt duplicates an existing valid `PX...` receipt (same warehouse, same PYC `requestNo`,
 *    identical item quantities/weights signature), removes the PYC-coded duplicate to stop double stock deduction.
 * 3. Otherwise, preserves the transaction by moving the PYC into `requestNo` and assigning a sequential `PX-...` code.
 * 4. Strictly preserves multiple distinct legitimate `PX-...` receipts sharing the same `requestNo` (`PYC`).
 */
export function repairConfusedOutboundReceipts(
  outbounds: OutboundReceipt[],
  warehouses: Warehouse[] = [],
  options?: { nowTs?: number }
): OutboundVoucherRepairResult {
  if (!Array.isArray(outbounds) || outbounds.length === 0) {
    return {
      receipts: outbounds || [],
      changed: false,
      changedCodes: [],
      obsoleteTombstoneKeys: [],
      repairedCount: 0,
      deduplicatedCount: 0
    };
  }

  const confusedInput: OutboundReceipt[] = [];
  const validList: OutboundReceipt[] = [];

  for (let i = 0; i < outbounds.length; i++) {
    const r = outbounds[i];
    if (!r) continue;
    if (isConfusedOutboundReceipt(r)) {
      confusedInput.push(r);
    } else {
      validList.push(r);
    }
  }

  if (confusedInput.length === 0) {
    return {
      receipts: outbounds,
      changed: false,
      changedCodes: [],
      obsoleteTombstoneKeys: [],
      repairedCount: 0,
      deduplicatedCount: 0
    };
  }

  const nowTs = options?.nowTs && options.nowTs > 0 ? options.nowTs : Date.now();
  const changedCodeSet = new Set<string>();
  const obsoleteTombstoneSet = new Set<string>();
  let repairedCount = 0;
  let deduplicatedCount = 0;

  const markObsoleteKeys = (r: OutboundReceipt) => {
    if (r.id) obsoleteTombstoneSet.add(r.id);
    if (r.issueCode) {
      obsoleteTombstoneSet.add(r.issueCode);
      const nk = normKey(r.issueCode);
      if (nk) obsoleteTombstoneSet.add(nk);
    }
  };

  const validIndexByCode = new Map<string, number>();
  const validByReqKey = new Map<string, OutboundReceipt[]>();

  const registerValidReceipt = (r: OutboundReceipt, idx: number) => {
    const cKey = normKey(r.issueCode);
    if (cKey && !validIndexByCode.has(cKey)) {
      validIndexByCode.set(cKey, idx);
    }
    const cleanReq = cleanMeaningfulToken(r.requestNo);
    if (cleanReq) {
      const reqKey = normalizePycGroupKey(cleanReq);
      if (reqKey) {
        let bucket = validByReqKey.get(reqKey);
        if (!bucket) {
          bucket = [];
          validByReqKey.set(reqKey, bucket);
        }
        bucket.push(r);
      }
    }
  };

  for (let i = 0; i < validList.length; i++) {
    registerValidReceipt(validList[i], i);
  }

  const resolveWarehouseForReceipt = (r: OutboundReceipt): Pick<Warehouse, 'id' | 'code' | 'name' | 'shortCode'> => {
    const matched =
      warehouses.find((w) => r.warehouseId && w.id === r.warehouseId) ||
      warehouses.find((w) => r.warehouseName && normUserKey(w.name) === normUserKey(r.warehouseName));
    if (matched) return matched;
    return {
      id: r.warehouseId || 'wh-01',
      code: r.warehouseId || 'KHO',
      name: r.warehouseName || 'Kho Dự Án'
    };
  };

  const findDuplicateInValid = (
    reqKeyCandidates: string[],
    target: OutboundReceipt
  ): OutboundReceipt | undefined => {
    const targetSig = buildOutboundItemsContentSignature(target.items);
    for (let c = 0; c < reqKeyCandidates.length; c++) {
      const reqKey = reqKeyCandidates[c];
      if (!reqKey) continue;
      const bucket = validByReqKey.get(reqKey);
      if (!bucket || bucket.length === 0) continue;
      for (let i = 0; i < bucket.length; i++) {
        const cand = bucket[i];
        if (!sameOutboundWarehouse(target, cand)) continue;
        if (buildOutboundItemsContentSignature(cand.items) === targetSig) {
          return cand;
        }
      }
    }
    return undefined;
  };

  // Sort deterministically so sequential outbound numbers are reproducible across reloads/devices
  confusedInput.sort((a, b) => {
    const dCmp = (a.issueDate || '').localeCompare(b.issueDate || '');
    if (dCmp !== 0) return dCmp;
    const cCmp = (a.createdAt || '').localeCompare(b.createdAt || '');
    if (cCmp !== 0) return cCmp;
    return (a.id || '').localeCompare(b.id || '');
  });

  for (let i = 0; i < confusedInput.length; i++) {
    const r = confusedInput[i];
    const rawIssue = String(r.issueCode || '').trim();
    const cleanReq = cleanMeaningfulToken(r.requestNo);
    const issueReqKey = rawIssue ? normalizePycGroupKey(rawIssue) : '';
    const existingReqKey = cleanReq ? normalizePycGroupKey(cleanReq) : '';

    // Case 1: Swapped (`issueCode` = PYC, `requestNo` = `PX...`)
    if (cleanReq && looksLikeOutboundIssueCode(cleanReq)) {
      const targetCodeKey = normKey(cleanReq);
      const existingCodeIdx = validIndexByCode.get(targetCodeKey);

      if (existingCodeIdx !== undefined) {
        const existingValid = validList[existingCodeIdx];
        if (
          sameOutboundWarehouse(r, existingValid) &&
          buildOutboundItemsContentSignature(r.items) === buildOutboundItemsContentSignature(existingValid.items)
        ) {
          // Exact duplicate of the already-existing PX receipt
          if (!cleanMeaningfulToken(existingValid.requestNo) && rawIssue && !looksLikeOutboundIssueCode(rawIssue)) {
            const nextTs = Math.max(nowTs, (Number(existingValid.updatedAt) || 0) + 1);
            const updatedExisting: OutboundReceipt = {
              ...existingValid,
              requestNo: rawIssue,
              updatedAt: nextTs
            };
            validList[existingCodeIdx] = updatedExisting;
            registerValidReceipt(updatedExisting, existingCodeIdx);
            changedCodeSet.add(targetCodeKey);
          }
          markObsoleteKeys(r);
          deduplicatedCount++;
          continue;
        }
      }

      // Check whether it duplicates another valid receipt under the same PYC
      if (issueReqKey && findDuplicateInValid([issueReqKey], r)) {
        markObsoleteKeys(r);
        deduplicatedCount++;
        continue;
      }

      // If target `PX` code is free, swap directly; otherwise generate a clean non-colliding `PX` code
      const finalIssueCode =
        existingCodeIdx === undefined
          ? cleanReq
          : generateNextOutboundVoucherCode(validList, r.issueDate, resolveWarehouseForReceipt(r));
      const finalReqNo = rawIssue && !looksLikeOutboundIssueCode(rawIssue) ? rawIssue : '';

      markObsoleteKeys(r);
      const nextTs = Math.max(nowTs + i, (Number(r.updatedAt) || 0) + 1, (Number(r.itemsReplacedAt) || 0) + 1);
      const repaired: OutboundReceipt = {
        ...r,
        id: makeRepairedOutboundReceiptId(finalIssueCode, nextTs, r.id),
        issueCode: finalIssueCode,
        requestNo: finalReqNo,
        updatedAt: nextTs,
        itemsReplacedAt: nextTs
      };
      const newIdx = validList.length;
      validList.push(repaired);
      registerValidReceipt(repaired, newIdx);
      changedCodeSet.add(normKey(finalIssueCode));
      repairedCount++;
      continue;
    }

    // Case 2: Duplicate PYC-keyed receipt matching an existing valid PX receipt
    const reqCandidates = [issueReqKey, existingReqKey].filter(Boolean);
    if (reqCandidates.length > 0 && findDuplicateInValid(reqCandidates, r)) {
      markObsoleteKeys(r);
      deduplicatedCount++;
      continue;
    }

    // Case 3: Standalone confused receipt -> move PYC to `requestNo` and assign sequential `PX` code
    const wh = resolveWarehouseForReceipt(r);
    const nextIssueCode = generateNextOutboundVoucherCode(validList, r.issueDate, wh);
    const nextRequestNo = cleanReq && !looksLikeOutboundIssueCode(cleanReq) ? cleanReq : rawIssue;

    markObsoleteKeys(r);
    const nextTs = Math.max(nowTs + i, (Number(r.updatedAt) || 0) + 1, (Number(r.itemsReplacedAt) || 0) + 1);
    const repaired: OutboundReceipt = {
      ...r,
      id: makeRepairedOutboundReceiptId(nextIssueCode, nextTs, r.id),
      issueCode: nextIssueCode,
      requestNo: nextRequestNo,
      updatedAt: nextTs,
      itemsReplacedAt: nextTs
    };
    const newIdx = validList.length;
    validList.push(repaired);
    registerValidReceipt(repaired, newIdx);
    changedCodeSet.add(normKey(nextIssueCode));
    repairedCount++;
  }

  return {
    receipts: validList,
    changed: repairedCount > 0 || deduplicatedCount > 0,
    changedCodes: Array.from(changedCodeSet),
    obsoleteTombstoneKeys: Array.from(obsoleteTombstoneSet),
    repairedCount,
    deduplicatedCount
  };
}
