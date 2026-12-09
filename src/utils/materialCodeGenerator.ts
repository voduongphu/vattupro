import type { Warehouse } from '../types/inventory.ts';

export type WarehouseCodeSource = Pick<Warehouse, 'code' | 'shortCode' | 'name'>;

const PLACEHOLDER_CATEGORIES = new Set([
  '',
  'N/A',
  'NA',
  '-',
  '--',
  'CHUNG',
  'VAT TU DU AN',
  'HANG MUC DU AN',
  'HANG MUC LAP DAT',
  'GENERAL',
  'DEFAULT'
]);

export function foldAsciiUpper(raw: string | null | undefined): string {
  return String(raw || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'D')
    .toUpperCase();
}

export function normCodeKey(raw: string | null | undefined): string {
  return String(raw || '').trim().toUpperCase();
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function extractStandaloneProjectNumber(rawName?: string | null): string {
  const folded = foldAsciiUpper(rawName)
    .replace(/[^A-Z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!folded) return '';
  const tokens = folded.split(' ').filter(Boolean);
  for (let i = tokens.length - 1; i >= 0; i--) {
    const t = tokens[i];
    if (/^\d{1,2}$/.test(t)) {
      return t;
    }
  }
  return '';
}

function extractPrefixFromExplicitCode(rawCode?: string | null, fallbackName?: string | null): string {
  const folded = foldAsciiUpper(rawCode).trim();
  if (!folded) return '';

  // Auto-generated generic codes like KB-01, KB-4821, WH-01, KHO-02 should defer to shortCode/name first
  if (/^(?:KB|WH|KHO|BAI)[-_/\s]*\d+$/.test(folded)) {
    return '';
  }

  // Strip leading generic prefix (WH-, KHO-, KB-, BAI-) only if followed by alphabetic content
  let working = folded;
  const stripped = working.replace(/^(?:KB|WH|KHO|BAI)[-_/\s]+/, '');
  if (stripped !== working && /[A-Z]/.test(stripped)) {
    working = stripped;
  }

  const segments = working
    .split(/[^A-Z0-9]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (segments.length === 0) return '';

  const first = segments[0];
  if (first.length >= 3 && first.length <= 4) {
    return first;
  }
  if (first.length > 4) {
    return first.slice(0, 4);
  }

  // first.length < 3 (e.g., LP-1 -> LP1, NT-34 -> NT34)
  const joined = segments.join('');
  if (joined.length >= 3) {
    return joined.slice(0, 4);
  }

  const numFromName = extractStandaloneProjectNumber(fallbackName);
  if (numFromName && !joined.endsWith(numFromName)) {
    return `${joined}${numFromName}`.slice(0, 4);
  }
  return joined;
}

function extractPrefixFromWarehouseName(rawName?: string | null): string {
  const folded = foldAsciiUpper(rawName)
    .replace(/[^A-Z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!folded) return '';

  const cleaned = folded
    .replace(
      /\b(KHO BAI|KHO HANG|KHO VAT TU|KHO THIET BI|KHO CHUYEN DUNG|KHO TIEU CHUAN|KHO HOA CHAT|KHO LUU TRU|KHO TRUNG CHUYEN|KHO TONG|BAI TRUNG CHUYEN|BAI NGOAI TROI|BAI CANG)\b/g,
      ' '
    )
    .replace(
      /\b(DU AN|CONG TRINH|TRUNG TAM|CHI NHANH|KHU VUC|NHA MAY|KHU CONG NGHIEP|KCN|CCN|VIET NAM|MAC DINH)\b/g,
      ' '
    )
    .replace(/^(?:(?:KHO|BAI|CANG)\s+)+/g, '')
    .replace(/\s+(?:KHO|BAI|CANG)\s+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!cleaned) return '';

  const tokens = cleaned.split(' ').filter(Boolean);
  const wordTokens = tokens.filter((t) => /[A-Z]/.test(t));
  const numToken = tokens.find((t) => /^\d{1,2}$/.test(t)) || '';

  if (wordTokens.length >= 2) {
    const initials = `${wordTokens.map((w) => w[0]).join('')}${numToken}`;
    if (initials.length >= 3 && initials.length <= 4) {
      return initials;
    }
    if (initials.length > 4) {
      return initials.slice(0, 4);
    }
    // 2 words with no number (e.g., "LONG PHU" -> "LPHU", "CAT LAI" -> "CLAI")
    return `${wordTokens[0][0]}${wordTokens[1]}`.slice(0, 4);
  }

  if (wordTokens.length === 1) {
    const combined = `${wordTokens[0]}${numToken}`;
    if (combined.length >= 3) {
      return combined.slice(0, 4);
    }
    return combined;
  }

  return '';
}

/**
 * Extracts 3–4 leading alphanumeric characters representing the project warehouse code.
 * Example: Kho Long Phú 1 (code: "LP1" / "WH-LP1" / "KB-01") -> "LP1"
 *          Kho LTIA-4.9 (code: "LTIA-4.9") -> "LTIA"
 */
export function extractWarehouseProjectPrefix(
  warehouse?: WarehouseCodeSource | string | null
): string {
  if (!warehouse) return 'KHO';

  if (typeof warehouse === 'string') {
    const trimmed = warehouse.trim();
    if (!trimmed) return 'KHO';
    const fromCode = extractPrefixFromExplicitCode(trimmed, trimmed);
    if (fromCode.length >= 3) return fromCode;
    const fromName = extractPrefixFromWarehouseName(trimmed);
    if (fromName.length >= 3) return fromName;
    const clean = foldAsciiUpper(trimmed).replace(/[^A-Z0-9]/g, '');
    return clean ? clean.slice(0, 4) : 'KHO';
  }

  const fromExplicitCode = extractPrefixFromExplicitCode(warehouse.code, warehouse.name);
  if (fromExplicitCode.length >= 3) {
    return fromExplicitCode;
  }

  const cleanShortCode = foldAsciiUpper(warehouse.shortCode).replace(/[^A-Z0-9]/g, '');
  if (cleanShortCode.length >= 3 && cleanShortCode.length <= 4) {
    return cleanShortCode;
  }
  if (cleanShortCode.length > 4) {
    return cleanShortCode.slice(0, 4);
  }
  if (cleanShortCode.length >= 2) {
    const numFromName = extractStandaloneProjectNumber(warehouse.name);
    if (numFromName && !cleanShortCode.endsWith(numFromName)) {
      return `${cleanShortCode}${numFromName}`.slice(0, 4);
    }
  }

  const fromName = extractPrefixFromWarehouseName(warehouse.name);
  if (fromName.length >= 3) {
    return fromName;
  }

  if (fromExplicitCode) {
    return fromExplicitCode;
  }

  if (cleanShortCode) {
    return cleanShortCode;
  }

  const rawCodeClean = foldAsciiUpper(warehouse.code).replace(/[^A-Z0-9]/g, '');
  if (rawCodeClean) {
    return rawCodeClean.slice(0, 4);
  }

  return 'KHO';
}

/**
 * Extracts 3–4 leading alphanumeric characters from the project category ("Hạng mục").
 * Examples:
 * - "DUCTING" -> "DUCT"
 * - "PIPING" -> "PIPI"
 * - "PIPE" -> "PIPE"
 * - "Kết cấu thép" -> "KET"
 * - "Điện" -> "DIEN"
 * - "Cơ khí" -> "COKH"
 * - "P&ID" -> "PID"
 * - "" / "N/A" / "Chung" -> "MAT"
 */
export function extractCategoryProjectPrefix(category?: string | null): string {
  const folded = foldAsciiUpper(category)
    .replace(/\s+/g, ' ')
    .trim();

  if (PLACEHOLDER_CATEGORIES.has(folded)) {
    return 'MAT';
  }

  // Strip optional leading Vietnamese/English label ("Hạng mục:", "HM-", "Category:")
  const strippedLabel = folded.replace(/^(?:HANG\s+MUC|HM|CATEGORY|CAT)\s*[:\-/]?\s*/, '').trim();
  const effective = strippedLabel || folded;
  if (PLACEHOLDER_CATEGORIES.has(effective)) {
    return 'MAT';
  }

  const tokens = effective
    .split(/[\s/\\,\-_;:()[\]]+/)
    .map((t) => t.replace(/[^A-Z0-9]/g, ''))
    .filter(Boolean);

  if (tokens.length === 0) return 'MAT';

  const first = tokens[0];
  if (first.length >= 3 && first.length <= 4) {
    return first;
  }
  if (first.length > 4) {
    return first.slice(0, 4);
  }

  // First token has 1–2 chars (e.g., "UG PIPING" -> "UGPI", "Cơ khí" -> "COKH", "Tự động hóa" -> "TUDO")
  const joined = tokens.join('');
  if (joined.length >= 4) {
    return joined.slice(0, 4);
  }
  return joined || 'MAT';
}

export interface SequentialMaterialCodeOptions {
  usedCodes: Set<string>;
  warehouse?: WarehouseCodeSource | string | null;
  category?: string | null;
}

/**
 * Generates a sequential material code following the standard rule:
 *   <3-4 char Warehouse/Project Prefix>-<3-4 char Category Prefix>-<4-digit sequence>
 * Example: LP1-DUCT-0001
 *
 * Scans `usedCodes` for existing codes under the same `<WH>-<CAT>-` prefix,
 * increments from the highest existing sequence number, ensures uniqueness,
 * and adds the newly generated code key to `usedCodes`.
 */
export function generateSequentialMaterialCode(options: SequentialMaterialCodeOptions): string {
  const whPrefix = extractWarehouseProjectPrefix(options.warehouse);
  const catPrefix = extractCategoryProjectPrefix(options.category);
  const stem = `${whPrefix}-${catPrefix}`;
  const pattern = new RegExp(`^${escapeRegExp(stem)}-(\\d+)$`, 'i');

  let maxSeq = 0;
  options.usedCodes.forEach((rawCode) => {
    const match = String(rawCode || '').trim().match(pattern);
    if (match) {
      const num = parseInt(match[1], 10);
      if (Number.isFinite(num) && num > maxSeq) {
        maxSeq = num;
      }
    }
  });

  let seq = maxSeq + 1;
  let candidate = `${stem}-${String(seq).padStart(4, '0')}`;
  while (options.usedCodes.has(normCodeKey(candidate))) {
    seq++;
    candidate = `${stem}-${String(seq).padStart(4, '0')}`;
  }

  options.usedCodes.add(normCodeKey(candidate));
  return candidate;
}
