import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  extractWarehouseProjectPrefix,
  extractCategoryProjectPrefix,
  generateSequentialMaterialCode
} from './materialCodeGenerator.ts';
import {
  createInboundMaterialCodeResolver,
  generateUniqueMaterialCode
} from './additiveMerge.ts';

describe('materialCodeGenerator', () => {
  describe('extractWarehouseProjectPrefix', () => {
    it('extracts 3-4 char prefix from explicit project warehouse codes', () => {
      assert.equal(extractWarehouseProjectPrefix({ code: 'LP1', name: 'Kho Long Phú 1' }), 'LP1');
      assert.equal(extractWarehouseProjectPrefix({ code: 'WH-LP1', name: 'Kho Long Phú 1' }), 'LP1');
      assert.equal(extractWarehouseProjectPrefix({ code: 'LTIA-4.9', name: 'Kho LTIA 4.9' }), 'LTIA');
      assert.equal(extractWarehouseProjectPrefix({ code: 'KHO-NT34', name: 'Kho Nhơn Trạch 3&4' }), 'NT34');
      assert.equal(extractWarehouseProjectPrefix({ code: 'LONGPHU1', name: 'Kho Long Phú 1' }), 'LONG');
    });

    it('derives LP1 from generic KB-xx warehouse codes using shortCode or warehouse name', () => {
      assert.equal(
        extractWarehouseProjectPrefix({ code: 'KB-01', shortCode: 'LP', name: 'Kho Long Phú 1' }),
        'LP1'
      );
      assert.equal(
        extractWarehouseProjectPrefix({ code: 'KB-4821', name: 'Kho Long Phú 1' }),
        'LP1'
      );
      assert.equal(
        extractWarehouseProjectPrefix({ code: 'WH-02', shortCode: 'LP1', name: 'Kho Long Phú 1' }),
        'LP1'
      );
    });

    it('falls back to KHO when warehouse is missing or empty', () => {
      assert.equal(extractWarehouseProjectPrefix(null), 'KHO');
      assert.equal(extractWarehouseProjectPrefix(undefined), 'KHO');
      assert.equal(extractWarehouseProjectPrefix(''), 'KHO');
    });
  });

  describe('extractCategoryProjectPrefix', () => {
    it('extracts 3-4 char ASCII prefix from project categories', () => {
      assert.equal(extractCategoryProjectPrefix('DUCTING'), 'DUCT');
      assert.equal(extractCategoryProjectPrefix('PIPING'), 'PIPI');
      assert.equal(extractCategoryProjectPrefix('PIPE'), 'PIPE');
      assert.equal(extractCategoryProjectPrefix('Kết cấu thép'), 'KET');
      assert.equal(extractCategoryProjectPrefix('Điện'), 'DIEN');
      assert.equal(extractCategoryProjectPrefix('Cơ khí'), 'COKH');
      assert.equal(extractCategoryProjectPrefix('P&ID'), 'PID');
      assert.equal(extractCategoryProjectPrefix('Hạng mục: DUCTING'), 'DUCT');
    });

    it('returns MAT for empty or placeholder categories', () => {
      assert.equal(extractCategoryProjectPrefix(''), 'MAT');
      assert.equal(extractCategoryProjectPrefix(undefined), 'MAT');
      assert.equal(extractCategoryProjectPrefix('N/A'), 'MAT');
      assert.equal(extractCategoryProjectPrefix('Chung'), 'MAT');
      assert.equal(extractCategoryProjectPrefix('Hạng mục dự án'), 'MAT');
    });
  });

  describe('generateSequentialMaterialCode', () => {
    it('generates LP1-DUCT-0001 and increments sequentially per warehouse+category', () => {
      const usedCodes = new Set<string>();
      const whLp1 = { code: 'KB-01', shortCode: 'LP', name: 'Kho Long Phú 1' };

      const first = generateSequentialMaterialCode({
        usedCodes,
        warehouse: whLp1,
        category: 'DUCTING'
      });
      const second = generateSequentialMaterialCode({
        usedCodes,
        warehouse: whLp1,
        category: 'DUCTING'
      });
      const pipingFirst = generateSequentialMaterialCode({
        usedCodes,
        warehouse: whLp1,
        category: 'PIPING'
      });

      assert.equal(first, 'LP1-DUCT-0001');
      assert.equal(second, 'LP1-DUCT-0002');
      assert.equal(pipingFirst, 'LP1-PIPI-0001');
    });

    it('starts after the highest existing sequence number for the same prefix', () => {
      const usedCodes = new Set<string>(['LP1-DUCT-0001', 'LP1-DUCT-0014', 'LTIA-DUCT-0099']);
      const next = generateSequentialMaterialCode({
        usedCodes,
        warehouse: { code: 'LP1', name: 'Kho Long Phú 1' },
        category: 'DUCTING'
      });
      assert.equal(next, 'LP1-DUCT-0015');
    });

    it('keeps generateUniqueMaterialCode compatible with structured warehouse+category options', () => {
      const usedCodes = new Set<string>();
      const code = generateUniqueMaterialCode(usedCodes, 'Ống gió vuông tôn tráng kẽm', {
        warehouse: { code: 'LP1', name: 'Kho Long Phú 1' },
        category: 'DUCTING'
      });
      assert.equal(code, 'LP1-DUCT-0001');
    });
  });

  describe('createInboundMaterialCodeResolver', () => {
    it('assigns LP1-DUCT-0001 for new items, reuses code for duplicate names, and preserves catalog matches', () => {
      const resolver = createInboundMaterialCodeResolver({
        materials: [
          {
            code: 'LP1-DUCT-0001',
            name: 'Ống gió vuông 500x300'
          }
        ],
        warehouse: { code: 'KB-01', shortCode: 'LP', name: 'Kho Long Phú 1' },
        defaultCategory: 'DUCTING'
      });

      // Catalog match
      assert.equal(resolver.resolve('', 'Ống gió vuông 500x300'), 'LP1-DUCT-0001');

      // New material in same warehouse & category -> increments to 0002
      assert.equal(resolver.resolve('', 'Co gió 90 độ 500x300'), 'LP1-DUCT-0002');

      // Same new material name repeated -> shares 0002
      assert.equal(resolver.resolve('', 'Co gió 90 độ 500x300'), 'LP1-DUCT-0002');

      // Item-level category override
      assert.equal(resolver.resolve('', 'Van bướm DN150', 'PIPING'), 'LP1-PIPI-0001');

      // Manually provided code is preserved
      assert.equal(resolver.resolve('CUSTOM-09', 'Vật tư đặc thù'), 'CUSTOM-09');
    });
  });
});
