import type { OutboundReceipt, OutboundItemDetail, Warehouse } from '../types/inventory.ts';
import { foldAsciiUpper } from './materialCodeGenerator.ts';
import { roundQty } from './additiveMerge.ts';

/**
 * Auto-generate MGMER records for Long Phú 1 receipts dated from 2026-01-01 onward
 * (covers all of 2026 including Jan–Nov 2026 and Dec 2026 without duplication).
 */
export const MGMER_START_DATE = '2026-01-01';

export const MGMER_DEFAULT_PROJECT_TITLE = 'LONG PHU 1 THERMAL POWER PLANT PROJECT';
export const MGMER_DEFAULT_RECEIVING_PARTY = 'T08 PTSC-TCC Consortium';
export const MGMER_DEFAULT_DELIVERING_PARTY_VI =
  'Ban QLDA ĐLDK Long Phú 1 (LP1PP) và PTSC Long Phú';
export const MGMER_DEFAULT_DELIVERING_PARTY_EN =
  'Long Phu 1 Management Board (LP1PP) and PTSC Long Phu';
export const MGMER_DEFAULT_LOCATION_VI = 'Cần Thơ';
export const MGMER_DEFAULT_LOCATION_EN = 'Can Tho';
export const MGMER_DEFAULT_SIGNER_SUBCONTRACTOR = 'Lê Văn Hên';
export const MGMER_DEFAULT_SIGNER_CONSORTIUM = 'Nguyễn Thành Phương';
export const MGMER_DEFAULT_SIGNER_PTSC_LP = 'Phan Đăng Khoa';
export const MGMER_DEFAULT_SIGNER_OWNER = '';

export interface MgmerSourceReceiptSummary {
  id: string;
  issueCode: string;
  issueDate: string;
  itemCount: number;
  totalQuantity: number;
  totalWeightKg: number;
  recipientName: string;
  recipientDepartment: string;
  notes?: string;
}

export interface MgmerItemDetail {
  id: string;
  drawingNo: string;
  materialCode: string;
  materialName: string;
  packageNo: string;
  batchCode?: string;
  unit: string;
  quantity: number;
  weightKg: number;
  quality: string;
  remark: string;
  category?: string;
  sourceIssueCode: string;
}

export interface MgmerRecord {
  id: string;
  mgmerCode: string;
  referencePyc: string;
  pycGroupKey: string;
  system: string;
  date: string; // YYYY-MM-DD (latest receipt date in group)
  warehouseId: string;
  warehouseName: string;
  receivingParty: string;
  recipientName: string;
  recipientDepartment: string;
  deliveringPartyVi: string;
  deliveringPartyEn: string;
  departmentName?: string;
  notes?: string;
  signerSubcontractor?: string;
  signerConsortium?: string;
  signerPtscLp?: string;
  signerOwner?: string;
  isEdited?: boolean;
  lastEditedBy?: string;
  lastEditedAt?: string;
  updatedAt?: number;
  sourceReceipts: MgmerSourceReceiptSummary[];
  items: MgmerItemDetail[];
  totalQuantity: number;
  totalWeightKg: number;
}

export interface MgmerOverride {
  pycGroupKey: string;
  mgmerCode: string;
  referencePyc: string;
  system: string;
  date: string;
  receivingParty: string;
  deliveringPartyVi: string;
  deliveringPartyEn: string;
  notes: string;
  signerSubcontractor: string;
  signerConsortium: string;
  signerPtscLp: string;
  signerOwner: string;
  items: MgmerItemDetail[];
  deleted?: boolean;
  lastEditedBy: string;
  lastEditedAt: string;
  updatedAt: number;
}

const INVALID_PYC_VALUES = new Set(['', '-', '--', 'N/A', 'NA', 'NONE', 'NULL', 'KHONG', 'KHONG CO']);

/**
 * Normalizes various date strings (YYYY-MM-DD, DD/MM/YYYY, YYYY/MM/DD, ISO) into YYYY-MM-DD.
 * Returns '' if invalid.
 */
export function normalizeMgmerIsoDate(raw?: string | null): string {
  const s = String(raw || '').trim();
  if (!s) return '';

  // YYYY-MM-DD or YYYY/MM/DD (with optional time suffix)
  const ymd = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
  if (ymd) {
    const y = Number(ymd[1]);
    const m = Number(ymd[2]);
    const d = Number(ymd[3]);
    if (y >= 1900 && y <= 2999 && m >= 1 && m <= 12 && d >= 1 && d <= 31) {
      return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    }
  }

  // DD/MM/YYYY or DD-MM-YYYY
  const dmy = s.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/);
  if (dmy) {
    const d = Number(dmy[1]);
    const m = Number(dmy[2]);
    const y = Number(dmy[3]);
    if (y >= 1900 && y <= 2999 && m >= 1 && m <= 12 && d >= 1 && d <= 31) {
      return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    }
  }

  // Pure numeric Excel serial date
  if (/^\d{5}(\.\d+)?$/.test(s)) {
    const serial = Math.floor(Number(s));
    if (serial > 20000 && serial < 100000) {
      const utcMs = (serial - 25569) * 86400 * 1000;
      const dt = new Date(utcMs);
      if (!isNaN(dt.getTime())) {
        return dt.toISOString().slice(0, 10);
      }
    }
  }

  return '';
}

/**
 * Returns true if the warehouse belongs to Long Phú 1 project (LP1 / Kho Long Phú 1).
 * Strictly excludes other projects such as Long Phú 2, Long Thành (LTIA), etc.
 */
export function isLongPhu1Warehouse(
  warehouseRef: {
    warehouseId?: string;
    warehouseName?: string;
    code?: string;
    shortCode?: string;
    name?: string;
  },
  warehouses: Warehouse[] = []
): boolean {
  const matchedWarehouse = warehouses.find(
    (w) =>
      (warehouseRef.warehouseId && w.id === warehouseRef.warehouseId) ||
      (warehouseRef.warehouseName &&
        foldAsciiUpper(w.name) === foldAsciiUpper(warehouseRef.warehouseName))
  );

  const candidates = [
    warehouseRef.warehouseName,
    warehouseRef.name,
    warehouseRef.code,
    warehouseRef.shortCode,
    matchedWarehouse?.name,
    matchedWarehouse?.code,
    matchedWarehouse?.shortCode
  ]
    .filter(Boolean)
    .map((v) => foldAsciiUpper(String(v)));

  if (candidates.length === 0) return false;

  const combined = candidates.join(' | ');

  // Explicitly match "LONG PHU 1", "LONGPHU 1", "LONGPHU1", "LP1", "LP-1", "LP1PP"
  if (/\bLONG\s*PHU\s*[-]?\s*1\b/.test(combined)) return true;
  if (/\bLP[-_]?1(?:PP)?\b/.test(combined)) return true;
  if (/(?:^|[\s|/-])LP1(?:$|[\s|/_-])/.test(combined)) return true;

  return false;
}

/**
 * Checks whether a raw PYC / requestNo string is valid (non-empty and not a placeholder like N/A or -).
 */
export function isValidPycNumber(raw?: string | null): boolean {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return false;
  const upper = foldAsciiUpper(trimmed).replace(/\s+/g, ' ');
  return !INVALID_PYC_VALUES.has(upper);
}

/**
 * Builds a canonical grouping key so minor whitespace/hyphen differences
 * (e.g. "LP1-T08-CDS-MR-0001" vs "LP1-T08-CDS-MR 0001") map to the same MGMER voucher.
 */
export function normalizePycGroupKey(rawPyc: string): string {
  return String(rawPyc || '')
    .trim()
    .toUpperCase()
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-');
}

function sanitizeSystemSegment(raw?: string | null): string {
  const folded = foldAsciiUpper(raw)
    .replace(/^(?:HANG\s+MUC|HM|SYSTEM|CATEGORY|CAT)\s*[:\-/]?\s*/, '')
    .trim();
  if (!folded || INVALID_PYC_VALUES.has(folded) || folded === 'CHUNG') return '';
  const cleaned = folded
    .replace(/[^A-Z0-9\s-]/g, ' ')
    .trim()
    .replace(/\s+/g, '-');
  return cleaned;
}

/**
 * Extracts the Hạng mục / System segment from a PYC string (e.g. "LP1-T08-CDS-MR-0001" -> "CDS"),
 * falling back to receipt/item category when not encoded in the PYC.
 */
export function extractSystemFromPyc(
  rawPyc: string,
  fallbackCategory?: string | null
): string {
  const upper = String(rawPyc || '')
    .trim()
    .toUpperCase()
    .replace(/\s+/g, '-');

  // Pattern: LP1-T08-<SYSTEM>-MR-0001 or LP1-PTSC08-<SYSTEM>-MGMER-0001
  const fullMatch = upper.match(
    /^([A-Z0-9]+)-(?:T08|PTSC08|PTSC\d+|T\d+)-([A-Z0-9]+(?:-[A-Z0-9]+)?)-(?:MR|MGMER|PYC|PDX)-?(\d+)$/
  );
  if (fullMatch && fullMatch[2]) {
    return fullMatch[2];
  }

  // Pattern without contractor code: LP1-<SYSTEM>-MR-0001
  const shortMatch = upper.match(/^LP1-([A-Z0-9]+)-(?:MR|MGMER|PYC|PDX)-?(\d+)$/);
  if (shortMatch && shortMatch[1]) {
    return shortMatch[1];
  }

  const fromFallback = sanitizeSystemSegment(fallbackCategory);
  return fromFallback || '';
}

/**
 * Converts a PYC / MR reference number into the official MGMER document number.
 * Examples:
 * - "LP1-T08-CDS-MR-0001"     -> "LP1-PTSC08-CDS-MGMER-0001"
 * - "LP1-T08-CDS-MR 0001"     -> "LP1-PTSC08-CDS-MGMER-0001"
 * - "LP1-T08-DUCT-MR-12"      -> "LP1-PTSC08-DUCT-MGMER-0012"
 * - "LP1-PTSC08-CDS-MR-0003"  -> "LP1-PTSC08-CDS-MGMER-0003"
 * - "LP1-CDS-MR-0005"         -> "LP1-PTSC08-CDS-MGMER-0005"
 * - "PYC26-0009" (cat: "CDS") -> "LP1-PTSC08-CDS-MGMER-0009"
 */
export function formatMgmerCodeFromPyc(
  rawPyc: string,
  fallbackCategory?: string | null,
  fallbackSeq = 1
): string {
  const trimmed = String(rawPyc || '').trim();
  const normalized = trimmed.toUpperCase().replace(/\s+/g, '-').replace(/-+/g, '-');

  // Already in MGMER format: LP1-PTSC08-<SYS>-MGMER-0001
  const alreadyMgmer = normalized.match(
    /^([A-Z0-9]+)-(PTSC08)-([A-Z0-9]+(?:-[A-Z0-9]+)?)-MGMER-(\d+)$/
  );
  if (alreadyMgmer) {
    const seq = alreadyMgmer[4].padStart(4, '0');
    return `${alreadyMgmer[1]}-${alreadyMgmer[2]}-${alreadyMgmer[3]}-MGMER-${seq}`;
  }

  // Standard LP1 PYC format: LP1-T08-<SYSTEM>-MR-0001 (or MR 0001 / PYC / PDX)
  const standardMatch = normalized.match(
    /^([A-Z0-9]+)-(?:T08|PTSC08)-([A-Z0-9]+(?:-[A-Z0-9]+)?)-(?:MR|MGMER|PYC|PDX)-?(\d+)$/
  );
  if (standardMatch) {
    const project = standardMatch[1] || 'LP1';
    const system = standardMatch[2];
    const seq = standardMatch[3].padStart(4, '0');
    return `${project}-PTSC08-${system}-MGMER-${seq}`;
  }

  // Format with other team/package code: LP1-<TEAM>-<SYSTEM>-MR-0001
  const genericFourPart = normalized.match(
    /^([A-Z0-9]+)-[A-Z0-9]+-([A-Z0-9]+)-(?:MR|MGMER|PYC|PDX)-?(\d+)$/
  );
  if (genericFourPart) {
    const project = genericFourPart[1] || 'LP1';
    const system = genericFourPart[2];
    const seq = genericFourPart[3].padStart(4, '0');
    return `${project}-PTSC08-${system}-MGMER-${seq}`;
  }

  // Format without T08: LP1-<SYSTEM>-MR-0001
  const shortMatch = normalized.match(/^LP1-([A-Z0-9]+)-(?:MR|MGMER|PYC|PDX)-?(\d+)$/);
  if (shortMatch) {
    const system = shortMatch[1];
    const seq = shortMatch[2].padStart(4, '0');
    return `LP1-PTSC08-${system}-MGMER-${seq}`;
  }

  // Fallback for non-standard PYC codes (e.g. PYC26-0001, MR-0004)
  const trailingDigits = normalized.match(/(\d+)$/);
  const seqNum = trailingDigits ? trailingDigits[1].padStart(4, '0') : String(fallbackSeq).padStart(4, '0');
  const sys = extractSystemFromPyc(rawPyc, fallbackCategory) || 'GEN';
  const shortSys = sys.length > 10 ? sys.slice(0, 10) : sys;
  return `LP1-PTSC08-${shortSys}-MGMER-${seqNum}`;
}

function cleanDisplayField(val?: string | null): string {
  const s = String(val || '').trim();
  if (!s || s.toUpperCase() === 'N/A') return '';
  return s;
}

function pickBestCategory(receipt: OutboundReceipt): string {
  const fromHeader = cleanDisplayField(receipt.category);
  if (fromHeader) return fromHeader;
  const items = Array.isArray(receipt.items) ? receipt.items : [];
  for (let i = 0; i < items.length; i++) {
    const c = cleanDisplayField(items[i].category);
    if (c) return c;
  }
  return '';
}

function mapOutboundItemToMgmerItem(
  item: OutboundItemDetail,
  sourceIssueCode: string,
  index: number
): MgmerItemDetail {
  const drawingNo = cleanDisplayField(item.drawingNo);
  const packageNo = cleanDisplayField(item.packageNo);
  const remark = cleanDisplayField(item.note) || cleanDisplayField(item.purpose);

  return {
    id: item.id || `mgmer-item-${sourceIssueCode}-${index}`,
    drawingNo,
    materialCode: String(item.materialCode || '').trim(),
    materialName: String(item.materialName || '').trim(),
    packageNo,
    batchCode: cleanDisplayField(item.batchCode) || undefined,
    unit: String(item.unit || '').trim() || 'Pcs',
    quantity: roundQty(item.quantity),
    weightKg: Math.round((Number(item.weightKg) || 0) * 100) / 100,
    quality: '',
    remark,
    category: cleanDisplayField(item.category) || undefined,
    sourceIssueCode
  };
}

export interface GenerateMgmerOptions {
  outbounds: OutboundReceipt[];
  warehouses?: Warehouse[];
  startDate?: string; // defaults to MGMER_START_DATE ('2026-12-01')
}

/**
 * Automatically generates MGMER records grouped by PYC (`requestNo`) from Outbound Receipts:
 * 1. Only includes receipts belonging to the Long Phú 1 project warehouse.
 * 2. Only includes receipts dated >= startDate (default '2026-12-01').
 * 3. Only includes receipts having a valid non-empty PYC (`requestNo`).
 */
export function generateMgmerRecords({
  outbounds,
  warehouses = [],
  startDate = MGMER_START_DATE
}: GenerateMgmerOptions): MgmerRecord[] {
  const effectiveStartDate = normalizeMgmerIsoDate(startDate) || MGMER_START_DATE;

  const eligible = (Array.isArray(outbounds) ? outbounds : []).filter((receipt) => {
    if (!receipt) return false;
    if (!isValidPycNumber(receipt.requestNo)) return false;
    const isoDate = normalizeMgmerIsoDate(receipt.issueDate);
    if (!isoDate || isoDate < effectiveStartDate) return false;
    if (
      !isLongPhu1Warehouse(
        { warehouseId: receipt.warehouseId, warehouseName: receipt.warehouseName },
        warehouses
      )
    ) {
      return false;
    }
    return true;
  });

  // Sort deterministically oldest-first inside groups so item ordering is chronological
  const sortedEligible = [...eligible].sort((a, b) => {
    const da = normalizeMgmerIsoDate(a.issueDate);
    const db = normalizeMgmerIsoDate(b.issueDate);
    if (da !== db) return da.localeCompare(db);
    return String(a.issueCode || '').localeCompare(String(b.issueCode || ''), undefined, {
      numeric: true
    });
  });

  const groups = new Map<
    string,
    {
      pycGroupKey: string;
      referencePyc: string;
      receipts: OutboundReceipt[];
    }
  >();

  for (const rcp of sortedEligible) {
    const rawPyc = String(rcp.requestNo || '').trim();
    const key = normalizePycGroupKey(rawPyc);
    if (!key) continue;

    let grp = groups.get(key);
    if (!grp) {
      grp = {
        pycGroupKey: key,
        referencePyc: rawPyc,
        receipts: []
      };
      groups.set(key, grp);
    }
    grp.receipts.push(rcp);
  }

  const usedMgmerCodes = new Set<string>();
  const results: MgmerRecord[] = [];
  let seqFallback = 1;

  for (const grp of groups.values()) {
    const first = grp.receipts[0];
    const latest = grp.receipts[grp.receipts.length - 1];

    const fallbackCategory =
      grp.receipts.map(pickBestCategory).find(Boolean) || '';
    const system = extractSystemFromPyc(grp.referencePyc, fallbackCategory) || fallbackCategory || '';

    let mgmerCode = formatMgmerCodeFromPyc(grp.referencePyc, fallbackCategory, seqFallback++);
    if (usedMgmerCodes.has(mgmerCode.toUpperCase())) {
      let suffix = 2;
      while (usedMgmerCodes.has(`${mgmerCode}-${suffix}`.toUpperCase())) {
        suffix++;
      }
      mgmerCode = `${mgmerCode}-${suffix}`;
    }
    usedMgmerCodes.add(mgmerCode.toUpperCase());

    const items: MgmerItemDetail[] = [];
    const sourceReceipts: MgmerSourceReceiptSummary[] = [];
    let totalQuantity = 0;
    let totalWeightKg = 0;

    for (const rcp of grp.receipts) {
      const rcpItems = Array.isArray(rcp.items) ? rcp.items : [];
      let rcpQty = 0;
      let rcpWeight = 0;
      for (let i = 0; i < rcpItems.length; i++) {
        const mapped = mapOutboundItemToMgmerItem(rcpItems[i], rcp.issueCode, i);
        items.push(mapped);
        rcpQty += mapped.quantity;
        rcpWeight += mapped.weightKg;
      }
      rcpQty = roundQty(rcpQty);
      rcpWeight = Math.round(rcpWeight * 100) / 100;
      totalQuantity += rcpQty;
      totalWeightKg += rcpWeight;

      sourceReceipts.push({
        id: rcp.id,
        issueCode: rcp.issueCode,
        issueDate: normalizeMgmerIsoDate(rcp.issueDate) || rcp.issueDate,
        itemCount: rcpItems.length,
        totalQuantity: rcpQty,
        totalWeightKg: rcpWeight,
        recipientName: rcp.recipientName || '',
        recipientDepartment: rcp.recipientDepartment || '',
        notes: rcp.notes
      });
    }

    const latestIsoDate = normalizeMgmerIsoDate(latest.issueDate) || latest.issueDate;
    const combinedNotes = Array.from(
      new Set(
        grp.receipts
          .map((r) => cleanDisplayField(r.notes))
          .filter((n) => n && !n.startsWith('Import thành công '))
      )
    ).join('; ');

    results.push({
      id: `mgmer-${grp.pycGroupKey}`,
      mgmerCode,
      referencePyc: grp.referencePyc,
      pycGroupKey: grp.pycGroupKey,
      system,
      date: latestIsoDate,
      warehouseId: latest.warehouseId || first.warehouseId,
      warehouseName: latest.warehouseName || first.warehouseName,
      receivingParty: MGMER_DEFAULT_RECEIVING_PARTY,
      recipientName: latest.recipientName || first.recipientName || '',
      recipientDepartment: latest.recipientDepartment || first.recipientDepartment || '',
      deliveringPartyVi: MGMER_DEFAULT_DELIVERING_PARTY_VI,
      deliveringPartyEn: MGMER_DEFAULT_DELIVERING_PARTY_EN,
      departmentName: latest.departmentName || first.departmentName,
      notes: combinedNotes,
      sourceReceipts,
      items,
      totalQuantity: roundQty(totalQuantity),
      totalWeightKg: Math.round(totalWeightKg * 100) / 100
    });
  }

  // Default order: newest date first, then highest MGMER code
  results.sort((a, b) => {
    if (a.date !== b.date) return b.date.localeCompare(a.date);
    return b.mgmerCode.localeCompare(a.mgmerCode, undefined, { numeric: true });
  });

  return results;
}

/**
 * Formats an ISO date (YYYY-MM-DD) into bilingual Can Tho date lines matching the official MGMER PDF.
 */
export function formatMgmerBilingualDate(
  isoDate?: string,
  locationVi = MGMER_DEFAULT_LOCATION_VI,
  locationEn = MGMER_DEFAULT_LOCATION_EN
): { vi: string; en: string } {
  const norm = normalizeMgmerIsoDate(isoDate);
  let dd = '';
  let mm = '';
  let yyyy = '';
  if (norm) {
    const parts = norm.split('-');
    yyyy = parts[0];
    mm = parts[1];
    dd = parts[2];
  } else {
    const now = new Date();
    dd = String(now.getDate()).padStart(2, '0');
    mm = String(now.getMonth() + 1).padStart(2, '0');
    yyyy = String(now.getFullYear());
  }
  return {
    vi: `${locationVi}, ngày ${dd} tháng ${mm} năm ${yyyy}`,
    en: `${locationEn}, date ${dd} month ${mm} year ${yyyy}`
  };
}

/**
 * Applies admin-saved MGMER overrides onto auto-generated MgmerRecord items.
 * Non-deleted overrides replace header, signer, and line item details while keeping sourceReceipts intact.
 */
export function applyMgmerOverrides(
  records: MgmerRecord[],
  overrides: Record<string, MgmerOverride> = {}
): MgmerRecord[] {
  if (!Array.isArray(records) || records.length === 0) return [];
  const hasOverrides = overrides && Object.keys(overrides).length > 0;
  if (!hasOverrides) return records;

  const merged = records.map((rec) => {
    const ov = overrides[rec.pycGroupKey] || overrides[normalizePycGroupKey(rec.referencePyc)];
    if (!ov || ov.deleted) return rec;

    const cleanItems: MgmerItemDetail[] = Array.isArray(ov.items)
      ? ov.items.map((it, idx) => ({
          id: String(it.id || `mgmer-edit-${rec.pycGroupKey}-${idx}`),
          drawingNo: String(it.drawingNo ?? '').trim(),
          materialCode: String(it.materialCode ?? '').trim(),
          materialName: String(it.materialName ?? '').trim(),
          packageNo: String(it.packageNo ?? '').trim(),
          batchCode: it.batchCode ? String(it.batchCode).trim() : undefined,
          unit: String(it.unit ?? '').trim() || 'Pcs',
          quantity: roundQty(Number(it.quantity) || 0),
          weightKg: Math.round((Number(it.weightKg) || 0) * 100) / 100,
          quality: String(it.quality ?? '').trim(),
          remark: String(it.remark ?? '').trim(),
          category: it.category ? String(it.category).trim() : undefined,
          sourceIssueCode: String(it.sourceIssueCode ?? '').trim()
        }))
      : rec.items;

    const totalQuantity = roundQty(
      cleanItems.reduce((sum, it) => sum + (Number(it.quantity) || 0), 0)
    );
    const totalWeightKg =
      Math.round(
        cleanItems.reduce((sum, it) => sum + (Number(it.weightKg) || 0), 0) * 100
      ) / 100;

    const nextDate = normalizeMgmerIsoDate(ov.date) || rec.date;

    return {
      ...rec,
      mgmerCode: String(ov.mgmerCode || '').trim() || rec.mgmerCode,
      referencePyc: String(ov.referencePyc || '').trim() || rec.referencePyc,
      system: String(ov.system ?? '').trim(),
      date: nextDate,
      receivingParty: String(ov.receivingParty ?? '').trim() || rec.receivingParty,
      deliveringPartyVi: String(ov.deliveringPartyVi ?? '').trim() || rec.deliveringPartyVi,
      deliveringPartyEn: String(ov.deliveringPartyEn ?? '').trim() || rec.deliveringPartyEn,
      notes: String(ov.notes ?? ''),
      signerSubcontractor:
        ov.signerSubcontractor !== undefined
          ? String(ov.signerSubcontractor)
          : MGMER_DEFAULT_SIGNER_SUBCONTRACTOR,
      signerConsortium:
        ov.signerConsortium !== undefined
          ? String(ov.signerConsortium)
          : MGMER_DEFAULT_SIGNER_CONSORTIUM,
      signerPtscLp:
        ov.signerPtscLp !== undefined
          ? String(ov.signerPtscLp)
          : MGMER_DEFAULT_SIGNER_PTSC_LP,
      signerOwner:
        ov.signerOwner !== undefined ? String(ov.signerOwner) : MGMER_DEFAULT_SIGNER_OWNER,
      isEdited: true,
      lastEditedBy: ov.lastEditedBy || '',
      lastEditedAt: ov.lastEditedAt || '',
      updatedAt: Number(ov.updatedAt) || 0,
      items: cleanItems,
      totalQuantity,
      totalWeightKg
    };
  });

  merged.sort((a, b) => {
    if (a.date !== b.date) return b.date.localeCompare(a.date);
    return b.mgmerCode.localeCompare(a.mgmerCode, undefined, { numeric: true });
  });

  return merged;
}

/**
 * Merges incoming remote MGMER overrides into local overrides using last-write-wins (`updatedAt`).
 */
export function mergeMgmerOverridesMap(
  local: Record<string, MgmerOverride>,
  incoming: Record<string, MgmerOverride>
): { map: Record<string, MgmerOverride>; changed: boolean } {
  const next: Record<string, MgmerOverride> = { ...(local || {}) };
  let changed = false;

  for (const [rawKey, remoteOv] of Object.entries(incoming || {})) {
    if (!remoteOv || !remoteOv.pycGroupKey) continue;
    const key = normalizePycGroupKey(remoteOv.pycGroupKey || rawKey);
    if (!key) continue;
    const cur = next[key];
    const remoteTs = Number(remoteOv.updatedAt) || 0;
    const localTs = Number(cur?.updatedAt) || 0;
    if (!cur || remoteTs > localTs) {
      next[key] = { ...remoteOv, pycGroupKey: key };
      changed = true;
    }
  }

  return { map: next, changed };
}
