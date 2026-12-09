const PRINT_PAGE_HEADER_STYLE_ID = 'vtp-print-page-margin-boxes';
const DEFAULT_PRINT_TITLE = 'Hệ Thống Quản Lý Nhập Xuất Tồn Vật Tư Thiết Bị';

export interface PrintFormHeaderConfig {
  /** Form control lines to repeat at top-right on pages 2+ (e.g. ['QN-OPR-PR11-FM06', 'NHL: 02/08/2024']) */
  lines: string[];
  /** CSS @page size (e.g. 'A4 portrait' or 'A4 landscape') */
  pageSize?: string;
  /** Left & right page margins (default '12mm') */
  horizontalMargin?: string;
  /** Bottom page margin (default '10mm') */
  bottomMargin?: string;
  /** Top margin on page 1 (default '10mm') */
  firstPageTopMargin?: string;
  /** Top margin on pages 2+ when repeating form header lines (default '21mm') */
  continuationTopMargin?: string;
  /** Optional specialized page margin preset ('standard' | 'mgmer') */
  preset?: 'standard' | 'mgmer';
}

let activePrintFormHeader: PrintFormHeaderConfig | null = null;

export function escapeCssString(value: string): string {
  return String(value || '')
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r?\n/g, ' ');
}

export function formatPrintTimestamp(date: Date = new Date()): string {
  const hours = String(date.getHours()).padStart(2, '0');
  const minutes = String(date.getMinutes()).padStart(2, '0');
  const day = date.getDate();
  const month = date.getMonth() + 1;
  const year = String(date.getFullYear()).slice(-2);
  return `${hours}:${minutes} ${day}/${month}/${year}`;
}

export interface PrintPageMarginOptions {
  title?: string;
  timestamp?: string;
  origin?: string;
  formHeaderLines?: string[];
  pageSize?: string;
  horizontalMargin?: string;
  bottomMargin?: string;
  firstPageTopMargin?: string;
  continuationTopMargin?: string;
  preset?: 'standard' | 'mgmer';
}

/**
 * Builds CSS Paged Media (@page + @page :first margin boxes) so that in A4 print preview:
 * - Page 1 keeps its existing body form-code block with top-left timestamp & right-aligned system title.
 * - Pages 2+ automatically repeat the form control code lines (e.g. QN-OPR-PR11-FM06 / NHL: 02/08/2024)
 *   right-aligned beneath the system title as a clean running header with extra top margin so it never
 *   collides with the repeating table header.
 * - Bottom-left shows the site origin URL and bottom-right shows page numbering (e.g. 1/7).
 * - When preset === 'mgmer', renders clean A4 Landscape margins with centered "Page X of Y" footer
 *   matching the official Long Phu 1 MGMER bilingual format.
 */
export function buildPrintPageMarginCss(options: PrintPageMarginOptions = {}): string {
  const pageSize = (options.pageSize || 'A4 portrait').trim();
  const hMargin = (options.horizontalMargin || '12mm').trim();
  const bottomMargin = (options.bottomMargin || '10mm').trim();
  const firstTopMargin = (options.firstPageTopMargin || '10mm').trim();

  if (options.preset === 'mgmer') {
    return `@page {
  size: ${pageSize};
  margin: ${firstTopMargin} ${hMargin} ${bottomMargin} ${hMargin};
  @top-left { content: none; }
  @top-center { content: none; }
  @top-right { content: none; }
  @bottom-left { content: none; }
  @bottom-right { content: none; }
  @bottom-center {
    content: "Page " counter(page) " of " counter(pages);
    font-family: "Times New Roman", Times, serif;
    font-size: 9pt;
    font-weight: 400;
    color: #000000;
    vertical-align: top;
    padding-top: 2mm;
    text-align: center;
    white-space: nowrap;
  }
}`;
  }

  const safeTitle = escapeCssString(
    (options.title || DEFAULT_PRINT_TITLE).trim() || DEFAULT_PRINT_TITLE
  );
  const safeTimestamp = escapeCssString(options.timestamp ?? formatPrintTimestamp());
  const safeOrigin = escapeCssString((options.origin || '').trim());

  const cleanFormLines = (options.formHeaderLines || [])
    .map((line) => escapeCssString(String(line || '').trim()))
    .filter(Boolean);

  const continuationTopMargin = (options.continuationTopMargin || '21mm').trim();

  const bottomLeftContent = safeOrigin ? `"${safeOrigin}"` : 'none';
  const hasContinuationFormHeader = cleanFormLines.length > 0;

  // In CSS strings, "\A " (with a single trailing space) safely terminates the newline hex escape
  // even when the following line starts with a hex character or digit (e.g. "02/08/2024").
  const continuationTopRightContent = hasContinuationFormHeader
    ? `"${[safeTitle, ...cleanFormLines].join('\\A ')}"`
    : `"${safeTitle}"`;

  const baseTopMargin = hasContinuationFormHeader ? continuationTopMargin : firstTopMargin;

  const baseRule = `@page {
  size: ${pageSize};
  margin: ${baseTopMargin} ${hMargin} ${bottomMargin} ${hMargin};
  @top-left {
    content: "${safeTimestamp}";
    font-family: Arial, Helvetica, sans-serif;
    font-size: 7.5pt;
    font-weight: 400;
    color: #334155;
    vertical-align: top;
    padding-top: 3mm;
    text-align: left;
    white-space: nowrap;
  }
  @top-center {
    content: none;
  }
  @top-right {
    content: ${continuationTopRightContent};
    font-family: Arial, Helvetica, sans-serif;
    font-size: 7.5pt;
    font-weight: 400;
    line-height: 1.5;
    color: #334155;
    vertical-align: top;
    padding-top: 3mm;
    text-align: right;
    white-space: ${hasContinuationFormHeader ? 'pre' : 'nowrap'};
  }
  @bottom-left {
    content: ${bottomLeftContent};
    font-family: Arial, Helvetica, sans-serif;
    font-size: 7.5pt;
    font-weight: 400;
    color: #334155;
    vertical-align: middle;
    text-align: left;
    white-space: nowrap;
  }
  @bottom-center {
    content: none;
  }
  @bottom-right {
    content: counter(page) "/" counter(pages);
    font-family: Arial, Helvetica, sans-serif;
    font-size: 7.5pt;
    font-weight: 400;
    color: #334155;
    vertical-align: middle;
    text-align: right;
    white-space: nowrap;
  }
}`;

  if (!hasContinuationFormHeader) {
    return baseRule;
  }

  // Page 1 already renders the official form control code block inside the sheet body,
  // so @page :first keeps the standard 10mm top margin and single-line system title.
  return `${baseRule}

@page :first {
  margin: ${firstTopMargin} ${hMargin} ${bottomMargin} ${hMargin};
  @top-right {
    content: "${safeTitle}";
    font-family: Arial, Helvetica, sans-serif;
    font-size: 7.5pt;
    font-weight: 400;
    line-height: 1.5;
    color: #334155;
    vertical-align: top;
    padding-top: 3mm;
    text-align: right;
    white-space: nowrap;
  }
}`;
}

export function getActivePrintFormHeader(): PrintFormHeaderConfig | null {
  return activePrintFormHeader;
}

export function setActivePrintFormHeader(config: PrintFormHeaderConfig | null): void {
  activePrintFormHeader = config;
  syncPrintPageMarginStyle();
}

export function syncPrintPageMarginStyle(title?: string): void {
  if (typeof document === 'undefined' || !document.head) return;

  const effectiveTitle = (title || document.title || DEFAULT_PRINT_TITLE).trim();
  const origin =
    typeof window !== 'undefined' && window.location?.origin && window.location.origin !== 'null'
      ? window.location.origin
      : '';

  let styleEl = document.getElementById(PRINT_PAGE_HEADER_STYLE_ID) as HTMLStyleElement | null;
  if (!styleEl) {
    styleEl = document.createElement('style');
    styleEl.id = PRINT_PAGE_HEADER_STYLE_ID;
    styleEl.setAttribute('media', 'print');
    document.head.appendChild(styleEl);
  }

  styleEl.textContent = buildPrintPageMarginCss({
    title: effectiveTitle,
    timestamp: formatPrintTimestamp(),
    origin,
    formHeaderLines: activePrintFormHeader?.lines,
    pageSize: activePrintFormHeader?.pageSize,
    horizontalMargin: activePrintFormHeader?.horizontalMargin,
    bottomMargin: activePrintFormHeader?.bottomMargin,
    firstPageTopMargin: activePrintFormHeader?.firstPageTopMargin,
    continuationTopMargin: activePrintFormHeader?.continuationTopMargin,
    preset: activePrintFormHeader?.preset
  });
}
