import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildPrintPageMarginCss,
  escapeCssString,
  formatPrintTimestamp
} from './printPageHeaders.ts';

describe('printPageHeaders', () => {
  it('formats print timestamp cleanly as HH:mm D/M/YY', () => {
    const sample = new Date(2026, 11, 5, 16, 17, 0);
    assert.equal(formatPrintTimestamp(sample), '16:17 5/12/26');
  });

  it('escapes quotes, backslashes, and newlines safely for CSS content strings', () => {
    assert.equal(escapeCssString('Title "A" \\ B\nLine2'), 'Title \\"A\\" \\\\ B Line2');
  });

  it('places the system title in @top-right with right alignment and clears @top-center', () => {
    const css = buildPrintPageMarginCss({
      title: 'Hệ Thống Quản Lý Nhập Xuất Tồn Vật Tư Thiết Bị',
      timestamp: '16:17 5/12/26',
      origin: 'https://vattupro.ai.studio'
    });

    assert.match(css, /@top-center\s*\{\s*content:\s*none;\s*\}/);
    assert.match(
      css,
      /@top-right\s*\{[\s\S]*content:\s*"Hệ Thống Quản Lý Nhập Xuất Tồn Vật Tư Thiết Bị";[\s\S]*text-align:\s*right;/
    );
    assert.match(css, /@top-left\s*\{[\s\S]*content:\s*"16:17 5\/12\/26";/);
    assert.match(css, /@bottom-left\s*\{[\s\S]*content:\s*"https:\/\/vattupro\.ai\.studio";/);
    assert.match(css, /@bottom-right\s*\{[\s\S]*content:\s*counter\(page\)\s*"\/"\s*counter\(pages\);/);
    assert.doesNotMatch(css, /@page\s+:first/);
  });

  it('repeats form control code lines on continuation pages and avoids duplication on page 1 via @page :first', () => {
    const css = buildPrintPageMarginCss({
      title: 'Hệ Thống Quản Lý Nhập Xuất Tồn Vật Tư Thiết Bị',
      timestamp: '16:40 5/12/26',
      origin: 'https://vattupro.ai.studio',
      formHeaderLines: ['QN-OPR-PR11-FM06', 'NHL: 02/08/2024'],
      pageSize: 'A4 portrait',
      horizontalMargin: '12mm',
      firstPageTopMargin: '10mm',
      continuationTopMargin: '21mm'
    });

    assert.match(css, /size:\s*A4 portrait;/);
    assert.match(css, /margin:\s*21mm 12mm 10mm 12mm;/);
    assert.match(
      css,
      /content:\s*"Hệ Thống Quản Lý Nhập Xuất Tồn Vật Tư Thiết Bị\\A QN-OPR-PR11-FM06\\A NHL: 02\/08\/2024";/
    );
    assert.match(css, /white-space:\s*pre;/);
    assert.match(
      css,
      /@page\s+:first\s*\{[\s\S]*margin:\s*10mm 12mm 10mm 12mm;[\s\S]*@top-right\s*\{[\s\S]*content:\s*"Hệ Thống Quản Lý Nhập Xuất Tồn Vật Tư Thiết Bị";[\s\S]*white-space:\s*nowrap;/
    );
  });

  it('supports A4 landscape continuation headers for FM09 inventory report', () => {
    const css = buildPrintPageMarginCss({
      title: 'Hệ Thống Quản Lý Nhập Xuất Tồn Vật Tư Thiết Bị',
      formHeaderLines: ['QN-OPR-PR11-FM09', 'NHL: 02/08/2024'],
      pageSize: 'A4 landscape',
      horizontalMargin: '10mm'
    });

    assert.match(css, /size:\s*A4 landscape;/);
    assert.match(css, /margin:\s*21mm 10mm 10mm 10mm;/);
    assert.match(css, /QN-OPR-PR11-FM09\\A NHL: 02\/08\/2024/);
  });
});
