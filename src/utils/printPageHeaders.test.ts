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
  });
});
