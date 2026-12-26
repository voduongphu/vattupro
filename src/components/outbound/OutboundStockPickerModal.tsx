import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Check, Plus, Search, X } from 'lucide-react';
import type { InventoryStockRecord, Warehouse } from '../../types/inventory';
import { ModalCloseButton, ModalGuard } from '../../context/ModalContext';
import { PaginationBar } from '../common/PaginationBar';
import { SmoothInput } from '../common/SmoothInput';
import { buildNormalizedSearchTerms } from '../../utils/additiveMerge';
import {
  createInventoryStockMatcher,
  getDisplayDrawingText,
  indexInventoryStockRecord,
  type IndexedInventoryStockItem
} from '../../utils/inventoryStockSearch';

export interface OutboundStockPickerModalProps {
  isOpen: boolean;
  onClose: () => void;
  onDone: () => void;
  stockRecords: InventoryStockRecord[];
  defaultWarehouseId: string;
  authorizedWarehouses: Warehouse[];
  isAdmin: boolean;
  formItemsCount: number;
  selectedStockKeySet: Set<string>;
  getMatchKey: (item: {
    packingListNo?: string;
    shipment?: string;
    materialCode?: string;
    materialName?: string;
    packageNo?: string;
    batchCode?: string;
    drawingNo?: string;
    category?: string;
  }) => string;
  onSelectSingleStock: (st: InventoryStockRecord, closePicker: boolean) => void;
  onToggleStockItem: (st: InventoryStockRecord) => void;
  onToggleStockPage: (pageItems: InventoryStockRecord[], isAllPageSelected: boolean) => void;
  onSelectAllFiltered: (filteredItems: InventoryStockRecord[]) => void;
  onClearSelectedFiltered: (filteredKeys: Set<string>) => void;
  pickerZIndexClass: string;
  guardPriority: number;
}

export const OutboundStockPickerModal = React.memo<OutboundStockPickerModalProps>(
  ({
    isOpen,
    onClose,
    onDone,
    stockRecords,
    defaultWarehouseId,
    authorizedWarehouses,
    isAdmin,
    formItemsCount,
    selectedStockKeySet,
    getMatchKey,
    onSelectSingleStock,
    onToggleStockItem,
    onToggleStockPage,
    onSelectAllFiltered,
    onClearSelectedFiltered,
    pickerZIndexClass,
    guardPriority
  }) => {
    const [stockSearch, setStockSearch] = useState('');
    const [stockPickerWarehouseFilter, setStockPickerWarehouseFilter] = useState<string>('all');
    const [stockPage, setStockPage] = useState(1);
    const [stockPageSize, setStockPageSize] = useState(50);

    // Reset bộ lọc mỗi khi mở lại hộp thoại chọn nhiều mục
    useEffect(() => {
      if (isOpen) {
        setStockPickerWarehouseFilter(defaultWarehouseId || 'all');
        setStockSearch('');
        setStockPage(1);
      }
    }, [isOpen, defaultWarehouseId]);

    // Lập chỉ mục sẵn 1 lần duy nhất cho các bản ghi còn tồn khả dụng (lọc 50.000+ dòng trong vài ms)
    const indexedAvailableStock = useMemo<IndexedInventoryStockItem[]>(() => {
      if (!isOpen) return [];
      const out: IndexedInventoryStockItem[] = [];
      for (let i = 0; i < stockRecords.length; i++) {
        const st = stockRecords[i];
        if (st.currentQuantity <= 0 && st.currentWeightKg <= 0) continue;
        out.push(indexInventoryStockRecord(st, getMatchKey(st)));
      }
      return out;
    }, [isOpen, stockRecords, getMatchKey]);

    // Tiền lọc theo kho được chọn để khi gõ tìm kiếm không phải quét lại các kho khác
    const warehouseScopedStock = useMemo<IndexedInventoryStockItem[]>(() => {
      if (!isOpen) return [];
      if (stockPickerWarehouseFilter === 'all') return indexedAvailableStock;
      const out: IndexedInventoryStockItem[] = [];
      for (let i = 0; i < indexedAvailableStock.length; i++) {
        const item = indexedAvailableStock[i];
        if (item.record.warehouseId === stockPickerWarehouseFilter) {
          out.push(item);
        }
      }
      return out;
    }, [isOpen, indexedAvailableStock, stockPickerWarehouseFilter]);

    const filteredStockEntries = useMemo<IndexedInventoryStockItem[]>(() => {
      if (!isOpen) return [];
      const searchTerms = buildNormalizedSearchTerms(stockSearch);
      if (!searchTerms) return warehouseScopedStock;
      const matches = createInventoryStockMatcher(searchTerms);
      const out: IndexedInventoryStockItem[] = [];
      for (let i = 0; i < warehouseScopedStock.length; i++) {
        const entry = warehouseScopedStock[i];
        if (matches(entry)) {
          out.push(entry);
        }
      }
      return out;
    }, [isOpen, warehouseScopedStock, stockSearch]);

    const totalPages = Math.max(1, Math.ceil(filteredStockEntries.length / stockPageSize));
    const safePage = Math.min(stockPage, totalPages);

    const pagedStockEntries = useMemo(() => {
      const start = (safePage - 1) * stockPageSize;
      return filteredStockEntries.slice(start, start + stockPageSize);
    }, [filteredStockEntries, safePage, stockPageSize]);

    const isAllStockPageSelected =
      pagedStockEntries.length > 0 &&
      pagedStockEntries.every((entry) => selectedStockKeySet.has(entry.matchKey));

    const isSomeStockPageSelected =
      pagedStockEntries.some((entry) => selectedStockKeySet.has(entry.matchKey)) &&
      !isAllStockPageSelected;

    const selectedFilteredStockCount = useMemo(() => {
      if (!isOpen || filteredStockEntries.length === 0 || selectedStockKeySet.size === 0) {
        return 0;
      }
      let count = 0;
      for (let i = 0; i < filteredStockEntries.length; i++) {
        if (selectedStockKeySet.has(filteredStockEntries[i].matchKey)) {
          count++;
        }
      }
      return count;
    }, [isOpen, filteredStockEntries, selectedStockKeySet]);

    const handleSearchValueChange = useCallback((val: string) => {
      setStockSearch(val);
      setStockPage(1);
    }, []);

    const handleClearSearch = useCallback(() => {
      setStockSearch('');
      setStockPage(1);
    }, []);

    const handleWarehouseChange = useCallback((e: React.ChangeEvent<HTMLSelectElement>) => {
      setStockPickerWarehouseFilter(e.target.value);
      setStockPage(1);
    }, []);

    const handleTogglePage = useCallback(() => {
      if (pagedStockEntries.length === 0) return;
      onToggleStockPage(
        pagedStockEntries.map((entry) => entry.record),
        isAllStockPageSelected
      );
    }, [pagedStockEntries, isAllStockPageSelected, onToggleStockPage]);

    const handleSelectAllFiltered = useCallback(() => {
      if (filteredStockEntries.length === 0) return;
      onSelectAllFiltered(filteredStockEntries.map((entry) => entry.record));
    }, [filteredStockEntries, onSelectAllFiltered]);

    const handleClearSelectedFiltered = useCallback(() => {
      if (filteredStockEntries.length === 0) return;
      const filterKeys = new Set<string>();
      for (let i = 0; i < filteredStockEntries.length; i++) {
        filterKeys.add(filteredStockEntries[i].matchKey);
      }
      onClearSelectedFiltered(filterKeys);
    }, [filteredStockEntries, onClearSelectedFiltered]);

    if (!isOpen) return null;

    return (
      <div
        className={`fixed inset-0 ${pickerZIndexClass} flex items-center justify-center bg-slate-900/60 backdrop-blur-sm p-2 sm:p-4 overscroll-contain`}
      >
        <ModalGuard
          title="Chọn Hàng Hóa Từ Tồn Kho Khả Dụng"
          priority={guardPriority}
          onClose={onClose}
        />
        <div className="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-[95vw] 2xl:max-w-[1680px] max-h-[92dvh] flex flex-col overflow-hidden animate-in zoom-in-95">
          <div className="shrink-0 p-3.5 sm:p-4 border-b border-slate-100 bg-slate-50 flex items-center justify-between gap-2">
            <div className="min-w-0">
              <h4 className="font-bold text-slate-900 text-sm sm:text-base truncate">
                Chọn Hàng Hóa Từ Tồn Kho Khả Dụng
              </h4>
              <p className="text-xs text-slate-500 line-clamp-1">
                Tích chọn nhanh nhiều vật tư cần xuất kho — Tìm theo mọi thông tin nhập kho (Mã/Tên VT, Bản vẽ, Số phiếu nhập, Hợp đồng, Số kiện, PL, Shipment, NSX, NCC, Ghi chú...)
              </p>
            </div>
            <ModalCloseButton onClick={onClose} />
          </div>

          <div className="shrink-0 p-3.5 sm:p-4 border-b border-slate-100 flex flex-col sm:flex-row gap-2.5">
            <div className="relative flex-1">
              <SmoothInput
                type="text"
                data-quick-search="modal"
                delayMs={100}
                flushOnEnter
                value={stockSearch}
                onValueChange={handleSearchValueChange}
                placeholder="Gõ tìm nhanh mọi thông tin nhập kho (mã/tên VT, bản vẽ, số phiếu nhập, hợp đồng, vị trí, mã lô/số kiện, PL, shipment, ghi chú...)"
                className="w-full pl-9 pr-9 py-2.5 sm:py-2 bg-slate-50 border border-slate-200 rounded-xl text-base sm:text-xs focus:bg-white focus:ring-2 focus:ring-blue-500 outline-none"
              />
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-3 sm:top-2.5 pointer-events-none" />
              {stockSearch && (
                <button
                  type="button"
                  onClick={handleClearSearch}
                  aria-label="Xóa từ khóa tìm kiếm"
                  className="p-1 hover:bg-slate-200 rounded absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 cursor-pointer"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
            <div className="w-full sm:w-72 min-w-0">
              <select
                value={stockPickerWarehouseFilter}
                onChange={handleWarehouseChange}
                className="w-full min-w-0 max-w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs font-semibold focus:bg-white focus:ring-2 focus:ring-blue-500 outline-none truncate"
              >
                <option value="all">
                  {isAdmin
                    ? '🌐 Tất cả các kho'
                    : `Tất cả kho được phép (${authorizedWarehouses.length})`}
                </option>
                {authorizedWarehouses.map((w) => (
                  <option key={w.id} value={w.id}>
                    Kho: {w.name} {w.id === defaultWarehouseId ? ' (Đang chọn)' : ''}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain">
            <div className="p-3.5 sm:p-4">
              <div className="border border-slate-200 rounded-xl overflow-clip bg-white">
                <div className="overflow-x-auto">
                  <table className="w-full min-w-[1080px] text-left text-xs">
                    <thead className="bg-slate-100 text-slate-700 font-semibold border-b border-slate-200">
                      <tr>
                        <th className="p-3 whitespace-nowrap min-w-[140px]">Mã Vật Tư</th>
                        <th className="p-3 min-w-[280px]">Tên Vật Tư</th>
                        <th className="p-3 whitespace-nowrap min-w-[160px]">Mã Lô / Số Kiện</th>
                        <th className="p-3 whitespace-nowrap min-w-[170px]">Packing List / Shipment</th>
                        <th className="p-3 min-w-[170px]">Kho hàng</th>
                        <th className="p-3 text-right whitespace-nowrap w-24">Tồn SL</th>
                        <th className="p-3 text-right whitespace-nowrap w-28">Tồn KL (Kg)</th>
                        <th className="p-3 w-20 text-center whitespace-nowrap">
                          <label
                            className="inline-flex items-center justify-center gap-1.5 cursor-pointer select-none"
                            title={
                              isAllStockPageSelected
                                ? 'Bỏ chọn tất cả vật tư trên trang này'
                                : 'Chọn tất cả vật tư trên trang này'
                            }
                          >
                            <input
                              type="checkbox"
                              checked={isAllStockPageSelected}
                              disabled={pagedStockEntries.length === 0}
                              ref={(el) => {
                                if (el) el.indeterminate = isSomeStockPageSelected;
                              }}
                              onChange={handleTogglePage}
                              className="w-4 h-4 rounded text-blue-600 focus:ring-blue-500 border-slate-300 cursor-pointer disabled:opacity-40"
                            />
                            <span>Chọn</span>
                          </label>
                        </th>
                        <th className="p-3 w-28 text-center whitespace-nowrap">Thao tác</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {pagedStockEntries.length === 0 ? (
                        <tr>
                          <td colSpan={9} className="p-8 text-center text-slate-400">
                            Không tìm thấy mặt hàng tồn kho nào phù hợp.
                          </td>
                        </tr>
                      ) : (
                        pagedStockEntries.map((entry) => {
                          const st = entry.record;
                          const isChecked = selectedStockKeySet.has(entry.matchKey);
                          const dwgText = getDisplayDrawingText(st);
                          return (
                            <tr
                              key={st.id}
                              onDoubleClick={() => onSelectSingleStock(st, true)}
                              onClick={() => onToggleStockItem(st)}
                              className={`cursor-pointer select-none transition-colors ${
                                isChecked
                                  ? 'bg-blue-50/70 hover:bg-blue-100/60'
                                  : 'hover:bg-slate-50'
                              }`}
                              title="Bấm 'Chọn' hoặc Nhấp đúp chuột để đưa ngay vào phiếu xuất"
                            >
                              <td
                                className="p-3 font-mono font-bold text-blue-700 whitespace-nowrap"
                                data-user-content="true"
                              >
                                {st.materialCode}
                              </td>
                              <td className="p-3">
                                <span
                                  className="font-semibold text-slate-900 block leading-snug"
                                  data-user-content="true"
                                >
                                  {st.materialName}
                                </span>
                                <span className="text-[11px] text-slate-500 block">
                                  <span>ĐVT:</span> <span data-user-content="true">{st.unit}</span>
                                </span>
                                {dwgText && (
                                  <span className="text-[11px] text-indigo-700 font-mono block mt-0.5 break-words">
                                    <span>Bản vẽ:</span>{' '}
                                    <span data-user-content="true">{dwgText}</span>
                                  </span>
                                )}
                              </td>
                              <td
                                className="p-3 font-mono font-semibold text-slate-800 break-words"
                                data-user-content="true"
                              >
                                {st.packageNo}
                              </td>
                              <td className="p-3">
                                <span
                                  className="font-mono text-slate-700 block"
                                  data-user-content="true"
                                >
                                  {st.packingListNo}
                                </span>
                                <span
                                  className="font-mono text-slate-400 text-[11px]"
                                  data-user-content="true"
                                >
                                  {st.shipment}
                                </span>
                              </td>
                              <td className="p-3">
                                <span className="text-[11px] font-medium text-slate-600 bg-slate-100 px-2 py-0.5 rounded inline-block">
                                  {st.warehouseName ? (
                                    <span data-user-content="true">{st.warehouseName}</span>
                                  ) : (
                                    <span>Kho hiện tại</span>
                                  )}
                                </span>
                                {st.storageLocation && (
                                  <span className="block mt-1 text-[11px] font-medium text-emerald-700 bg-emerald-50 border border-emerald-200 px-2 py-0.5 rounded">
                                    <span>Vị trí:</span>{' '}
                                    <span data-user-content="true">{st.storageLocation}</span>
                                  </span>
                                )}
                              </td>
                              <td className="p-3 text-right font-bold text-slate-900 font-mono tabular-nums whitespace-nowrap">
                                {st.currentQuantity.toLocaleString('vi-VN', {
                                  maximumFractionDigits: 4
                                })}
                              </td>
                              <td className="p-3 text-right font-mono font-medium text-emerald-700 tabular-nums whitespace-nowrap">
                                {st.currentWeightKg.toLocaleString('vi-VN', {
                                  minimumFractionDigits: 0,
                                  maximumFractionDigits: 2
                                })}
                              </td>
                              <td
                                className="p-2.5 text-center"
                                onClick={(e) => e.stopPropagation()}
                              >
                                <input
                                  type="checkbox"
                                  checked={isChecked}
                                  onChange={() => onToggleStockItem(st)}
                                  className="w-4 h-4 rounded text-blue-600 focus:ring-blue-500 border-slate-300 cursor-pointer"
                                  title={
                                    isChecked
                                      ? `Bỏ chọn vật tư ${st.materialCode}`
                                      : `Chọn xuất kho vật tư ${st.materialCode}`
                                  }
                                />
                              </td>
                              <td
                                className="p-2.5 text-center"
                                onClick={(e) => e.stopPropagation()}
                              >
                                <button
                                  type="button"
                                  onClick={() => onSelectSingleStock(st, true)}
                                  className={`px-2.5 py-1 rounded-lg text-xs font-bold transition shadow-xs inline-flex items-center gap-1 ${
                                    isChecked
                                      ? 'bg-emerald-600 hover:bg-emerald-700 text-white'
                                      : 'bg-blue-600 hover:bg-blue-700 text-white'
                                  }`}
                                  title="Đưa ngay vào phiếu xuất và đóng hộp thoại"
                                >
                                  {isChecked ? (
                                    <>
                                      <Check className="w-3.5 h-3.5" />
                                      <span>Đã chọn</span>
                                    </>
                                  ) : (
                                    <>
                                      <Plus className="w-3.5 h-3.5" />
                                      <span>Chọn</span>
                                    </>
                                  )}
                                </button>
                              </td>
                            </tr>
                          );
                        })
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          </div>

          <PaginationBar
            currentPage={safePage}
            totalItems={filteredStockEntries.length}
            pageSize={stockPageSize}
            onPageChange={setStockPage}
            onPageSizeChange={setStockPageSize}
            pageSizeOptions={[50, 100, 200]}
            itemLabel="mặt hàng tồn"
            className="shrink-0 bg-white border-t border-slate-200 shadow-[0_-4px_12px_-4px_rgba(15,23,42,0.06)]"
          />

          <div className="shrink-0 p-3.5 sm:p-4 border-t border-slate-200 bg-slate-50 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
            <div className="text-xs text-slate-600 flex flex-wrap items-center gap-1.5">
              <span>
                Đã chọn trong phiếu xuất:{' '}
                <strong className="text-blue-700 font-bold tabular-nums">
                  {formItemsCount.toLocaleString('vi-VN')}
                </strong>{' '}
                mục hàng
              </span>
              {filteredStockEntries.length > 0 && (
                <span className="text-slate-400">
                  ({selectedFilteredStockCount.toLocaleString('vi-VN')}/
                  {filteredStockEntries.length.toLocaleString('vi-VN')} mục khả dụng đang hiển thị)
                </span>
              )}
            </div>

            <div className="flex flex-wrap items-center justify-end gap-2">
              {filteredStockEntries.length > pagedStockEntries.length &&
                selectedFilteredStockCount < filteredStockEntries.length && (
                  <button
                    type="button"
                    onClick={handleSelectAllFiltered}
                    className="px-3 py-2 bg-white hover:bg-blue-50 text-blue-700 border border-blue-200 rounded-xl text-xs font-semibold transition min-h-[38px]"
                  >
                    Chọn hết {filteredStockEntries.length.toLocaleString('vi-VN')} kết quả lọc
                  </button>
                )}

              {selectedFilteredStockCount > 0 && (
                <button
                  type="button"
                  onClick={handleClearSelectedFiltered}
                  className="px-3 py-2 bg-white hover:bg-slate-100 text-slate-700 border border-slate-300 rounded-xl text-xs font-semibold transition min-h-[38px]"
                >
                  Bỏ chọn ({selectedFilteredStockCount.toLocaleString('vi-VN')})
                </button>
              )}

              <button
                type="button"
                onClick={onDone}
                className="px-5 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-xl text-xs font-bold shadow-sm shadow-blue-500/20 transition active:scale-95 min-h-[38px]"
              >
                Xong ({formItemsCount.toLocaleString('vi-VN')} mục)
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  }
);

OutboundStockPickerModal.displayName = 'OutboundStockPickerModal';
