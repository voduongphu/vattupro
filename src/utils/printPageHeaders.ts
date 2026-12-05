const PRINT_PAGE_HEADER_STYLE_ID = 'vtp-print-page-margin-boxes';
const DEFAULT_PRINT_TITLE = 'Hệ Thống Quản Lý Nhập Xuất Tồn Vật Tư Thiết Bị';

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
}

/**
 * Builds CSS Paged Media (@page margin boxes) so that in A4 print preview:
 * - Top-left shows print timestamp
 * - Top-center is cleared (replacing browser default centered document title)
 * - Top-right shows the system title right-aligned for visual balance
 * - Bottom-left shows the site origin URL
 * - Bottom-right shows page numbering (e.g. 1/7)
 */
export function buildPrintPageMarginCss(options: PrintPageMarginOptions = {}): string {
  const safeTitle = escapeCssString((options.title || DEFAULT_PRINT_TITLE).trim() || DEFAULT_PRINT_TITLE);
  const safeTimestamp = escapeCssString(options.timestamp ?? formatPrintTimestamp());
  const safeOrigin = escapeCssString((options.origin || '').trim());

  const bottomLeftContent = safeOrigin ? `"${safeOrigin}"` : 'none';

  return `@page {
  @top-left {
    content: "${safeTimestamp}";
    font-family: Arial, Helvetica, sans-serif;
    font-size: 7.5pt;
    font-weight: 400;
    color: #334155;
    vertical-align: middle;
    text-align: left;
    white-space: nowrap;
  }
  @top-center {
    content: none;
  }
  @top-right {
    content: "${safeTitle}";
    font-family: Arial, Helvetica, sans-serif;
    font-size: 7.5pt;
    font-weight: 400;
    color: #334155;
    vertical-align: middle;
    text-align: right;
    white-space: nowrap;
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
    origin
  });
}
