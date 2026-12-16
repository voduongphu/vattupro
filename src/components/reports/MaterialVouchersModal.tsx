import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDownLeft,
  ArrowUpRight,
  Calendar,
  CheckCircle2,
  AlertCircle,
  Eye,
  FileText,
  Layers,
  MapPin,
  Package,
  Pencil,
  Search,
  Warehouse as WarehouseIcon
} from 'lucide-react';
import {
  InboundReceipt,
  InventoryStockRecord,
  OutboundReceipt,
  StockFilterParams
} from '../../types/inventory';
import { StorageService } from '../../services/storage';
import { formatVoucherDateVi } from '../../services/excelService';
import {
  buildNormalizedSearchTerms,
  matchesSearchField,
  roundQty
} from '../../utils/additiveMerge';
import {
  buildInventoryReportTargetKey,
  findRelatedVouchersForStockRecord,
  MatchedInboundVoucher,
  MatchedOutboundVoucher
} from '../../utils/inventoryReportDrilldown';
import { ModalCloseButton, ModalGuard } from '../../context/ModalContext';
import { SmoothInput } from '../common/SmoothInput';
import { ReceiptDetailViewModal } from '../common/ReceiptDetailViewModal';
import { ReceiptPrintModal } from '../common/ReceiptPrintModal';
import { InboundFormModal } from '../inbound/InboundFormModal';
import { OutboundFormModal } from '../outbound/OutboundFormModal';

interface MaterialVouchersModalProps {
  isOpen: boolean;
  targetRecord: InventoryStockRecord | null;
  filter: StockFilterParams;
  isAdmin: boolean;
  syncTick: number;
  onClose: () => void;
}

function summarizeMatchedBatches(items: Array<{ batchCode?: string }>): string {
  const seen = new Set<string>();
  const list: string[] = [];
  for (let i = 0; i < items.length; i++) {
    const raw = (items[i].batchCode || '').trim();
    if (!raw || raw.toUpperCase() === 'N/A') continue;
    const key = raw.toUpperCase();
    if (!seen.has(key)) {
      seen.add(key);
      list.push(raw);
    }
  }
  return list.join(', ');
}

function summarizeMatchedLocations(items: Array<{ storageLocation?: string }>): string {
  const seen = new Set<string>();
  const list: string[] = [];
  for (let i = 0; i < items.length; i++) {
    const raw = (items[i].storageLocation || '').trim();
    if (!raw || raw.toUpperCase() === 'N/A') continue;
    const key = raw.toUpperCase();
    if (!seen.has(key)) {
      seen.add(key);
      list.push(raw);
    }
  }
  return list.join(', ');
}

function formatWeight(val: number): string {
  return (Math.round((Number(val) || 0) * 100) / 100).toLocaleString('vi-VN', {
    minimumFractionDigits: 0,
    maximumFractionDigits: 2
  });
}

export const MaterialVouchersModal: React.FC<MaterialVouchersModalProps> = ({
  isOpen,
  targetRecord,
  filter,
  isAdmin,
  syncTick,
  onClose
}) => {
  const [voucherSearch, setVoucherSearch] = useState('');
  const [localRefreshTick, setLocalRefreshTick] = useState(0);

  const [viewingInbound, setViewingInbound] = useState<InboundReceipt | null>(null);
  const [viewingOutbound, setViewingOutbound] = useState<OutboundReceipt | null>(null);
  const [editingInbound, setEditingInbound] = useState<InboundReceipt | null>(null);
  const [editingOutbound, setEditingOutbound] = useState<OutboundReceipt | null>(null);
  const [printingInbound, setPrintingInbound] = useState<InboundReceipt | null>(null);
  const [printingOutbound, setPrintingOutbound] = useState<OutboundReceipt | null>(null);

  const [toast, setToast] = useState<{ message: string; type: 'success' | 'error' } | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const targetKey = targetRecord ? buildInventoryReportTargetKey(targetRecord) : '';

  const showToast = (message: string, type: 'success' | 'error' = 'success') => {
    setToast({ message, type });
    if (toastTimerRef.current) {
      clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = setTimeout(() => {
      setToast(null);
      toastTimerRef.current = null;
    }, 3500);
  };

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) {
        clearTimeout(toastTimerRef.current);
        toastTimerRef.current = null;
      }
    };
  }, []);

  // Reset search & sub-modals only when modal closes or user opens a different material row
  useEffect(() => {
    if (!isOpen || !targetKey) {
      setVoucherSearch('');
      setViewingInbound(null);
      setViewingOutbound(null);
      setEditingInbound(null);
      setEditingOutbound(null);
      setPrintingInbound(null);
      setPrintingOutbound(null);
      return;
    }
    setVoucherSearch('');
    setViewingInbound(null);
    setViewingOutbound(null);
    setEditingInbound(null);
    setEditingOutbound(null);
    setPrintingInbound(null);
    setPrintingOutbound(null);
  }, [isOpen, targetKey]);

  const { users, drilldown } = useMemo(() => {
    if (!isOpen || !targetRecord) {
      return {
        users: [],
        drilldown: {
          inboundVouchers: [] as MatchedInboundVoucher[],
          outboundVouchers: [] as MatchedOutboundVoucher[],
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
        }
      };
    }

    const inbounds = StorageService.getInboundReceipts();
    const outbounds = StorageService.getOutboundReceipts();
    const materials = StorageService.getMaterials();
    const userList = StorageService.getUsers();

    const scopedFilter: StockFilterParams = {
      warehouseId: filter.warehouseId,
      allowedWarehouseIds: filter.allowedWarehouseIds,
      startDate: filter.startDate,
      endDate: filter.endDate
    };

    const result = findRelatedVouchersForStockRecord({
      targetRecord,
      inbounds,
      outbounds,
      materials,
      filter: scopedFilter
    });

    return { users: userList, drilldown: result };
  }, [
    isOpen,
    targetRecord,
    filter.warehouseId,
    filter.allowedWarehouseIds,
    filter.startDate,
    filter.endDate,
    syncTick,
    localRefreshTick
  ]);

  const filteredInbounds = useMemo(() => {
    const searchTerms = buildNormalizedSearchTerms(voucherSearch);
    if (!searchTerms) return drilldown.inboundVouchers;
    return drilldown.inboundVouchers.filter((entry) => {
      const r = entry.receipt;
      if (
        matchesSearchField(r.receiptCode, searchTerms) ||
        matchesSearchField(r.warehouseName, searchTerms) ||
        matchesSearchField(r.delivererName, searchTerms) ||
        matchesSearchField(r.supplier, searchTerms) ||
        matchesSearchField(r.contractNo, searchTerms) ||
        matchesSearchField(r.requestNo, searchTerms) ||
        matchesSearchField(r.notes, searchTerms)
      ) {
        return true;
      }
      return entry.matchedItems.some(
        (it) =>
          matchesSearchField(it.batchCode, searchTerms) ||
          matchesSearchField(it.storageLocation, searchTerms) ||
          matchesSearchField(it.packageNo, searchTerms)
      );
    });
  }, [drilldown.inboundVouchers, voucherSearch]);

  const filteredOutbounds = useMemo(() => {
    const searchTerms = buildNormalizedSearchTerms(voucherSearch);
    if (!searchTerms) return drilldown.outboundVouchers;
    return drilldown.outboundVouchers.filter((entry) => {
      const r = entry.receipt;
      if (
        matchesSearchField(r.issueCode, searchTerms) ||
        matchesSearchField(r.warehouseName, searchTerms) ||
        matchesSearchField(r.recipientName, searchTerms) ||
        matchesSearchField(r.recipientDepartment, searchTerms) ||
        matchesSearchField(r.requestNo, searchTerms) ||
        matchesSearchField(r.notes, searchTerms)
      ) {
        return true;
      }
      return entry.matchedItems.some(
        (it) =>
          matchesSearchField(it.batchCode, searchTerms) ||
          matchesSearchField(it.packageNo, searchTerms)
      );
    });
  }, [drilldown.outboundVouchers, voucherSearch]);

  if (!isOpen || !targetRecord) return null;

  const { summary } = drilldown;
  const totalInboundQty = roundQty(summary.newInboundQty + summary.returnInboundQty);
  const totalInboundWeight =
    Math.round((summary.newInboundWeightKg + summary.returnInboundWeightKg) * 100) / 100;
  const totalOutboundQty = roundQty(summary.issueOutboundQty + summary.transferOutboundQty);
  const totalOutboundWeight =
    Math.round((summary.issueOutboundWeightKg + summary.transferOutboundWeightKg) * 100) / 100;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="material-vouchers-modal-title"
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 backdrop-blur-sm p-2 sm:p-4 overscroll-contain"
    >
      <ModalGuard
        title={`Phiếu Nhập / Xuất Liên Quan: ${targetRecord.materialName}`}
        onClose={onClose}
        priority={50}
        isOpen={isOpen}
      />

      {toast && (
        <div
          className={`fixed top-4 right-4 z-[95] flex items-center gap-2 px-4 py-3 rounded-xl shadow-xl border text-xs font-semibold animate-in fade-in slide-in-from-top-2 ${
            toast.type === 'error'
              ? 'bg-rose-50 text-rose-800 border-rose-200'
              : 'bg-emerald-50 text-emerald-800 border-emerald-200'
          }`}
        >
          {toast.type === 'error' ? (
            <AlertCircle className="w-4 h-4 shrink-0 text-rose-600" />
          ) : (
            <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-600" />
          )}
          <span>{toast.message}</span>
        </div>
      )}

      <div className="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-[95vw] 2xl:max-w-[1620px] h-[92dvh] sm:h-auto sm:max-h-[91dvh] flex flex-col overflow-hidden animate-in zoom-in-95">
        {/* Header */}
        <div className="p-4 sm:p-5 border-b border-slate-200 bg-slate-50/95 space-y-3 shrink-0">
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-start gap-3 min-w-0">
              <div className="p-2.5 bg-blue-100 text-blue-700 rounded-xl shrink-0">
                <Layers className="w-5 h-5" />
              </div>
              <div className="min-w-0 space-y-1">
                <h3
                  id="material-vouchers-modal-title"
                  className="font-bold text-slate-900 text-sm sm:text-base leading-snug"
                  data-user-content="true"
                >
                  {targetRecord.materialName}
                </h3>
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-600">
                  <span>
                    Mã VT:{' '}
                    <strong className="font-mono text-slate-900" data-user-content="true">
                      {targetRecord.materialCode || 'N/A'}
                    </strong>
                  </span>
                  <span className="text-slate-300">|</span>
                  <span>
                    Packing List:{' '}
                    <strong className="font-mono text-blue-700" data-user-content="true">
                      {targetRecord.packingListNo || 'N/A'}
                    </strong>
                  </span>
                  <span className="text-slate-300">|</span>
                  <span>
                    Shipment:{' '}
                    <strong className="font-mono text-slate-800" data-user-content="true">
                      {targetRecord.shipment || 'N/A'}
                    </strong>
                  </span>
                  <span className="text-slate-300">|</span>
                  <span>
                    Package No.:{' '}
                    <strong className="font-mono text-indigo-700" data-user-content="true">
                      {targetRecord.packageNo || 'N/A'}
                    </strong>
                  </span>
                  <span className="text-slate-300">|</span>
                  <span>
                    ĐVT:{' '}
                    <strong className="text-slate-800" data-user-content="true">
                      {targetRecord.unit || '-'}
                    </strong>
                  </span>
                  {targetRecord.storageLocation && (
                    <>
                      <span className="text-slate-300">|</span>
                      <span className="inline-flex items-center gap-1 text-emerald-700 font-medium">
                        <MapPin className="w-3.5 h-3.5 shrink-0" />
                        <span data-user-content="true">{targetRecord.storageLocation}</span>
                      </span>
                    </>
                  )}
                </div>
              </div>
            </div>
            <ModalCloseButton onClick={onClose} />
          </div>

          {/* Summary Bar + Search */}
          <div className="flex flex-col xl:flex-row xl:items-center justify-between gap-2.5">
            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-2 flex-1 text-xs">
              <div className="px-3 py-2 rounded-xl bg-blue-50/80 border border-blue-200/80">
                <div className="text-[10px] font-semibold uppercase text-blue-700">Nhập mới</div>
                <div className="font-mono font-bold text-blue-900 mt-0.5 tabular-nums">
                  {summary.newInboundQty.toLocaleString('vi-VN')} {targetRecord.unit}
                  <span className="text-[11px] font-normal text-blue-700 ml-1">
                    ({formatWeight(summary.newInboundWeightKg)} kg)
                  </span>
                </div>
              </div>

              <div className="px-3 py-2 rounded-xl bg-indigo-50/80 border border-indigo-200/80">
                <div className="text-[10px] font-semibold uppercase text-indigo-700">Nhập trả kho</div>
                <div className="font-mono font-bold text-indigo-900 mt-0.5 tabular-nums">
                  {summary.returnInboundQty.toLocaleString('vi-VN')} {targetRecord.unit}
                  <span className="text-[11px] font-normal text-indigo-700 ml-1">
                    ({formatWeight(summary.returnInboundWeightKg)} kg)
                  </span>
                </div>
              </div>

              <div className="px-3 py-2 rounded-xl bg-rose-50/80 border border-rose-200/80">
                <div className="text-[10px] font-semibold uppercase text-rose-700">Xuất công trình</div>
                <div className="font-mono font-bold text-rose-900 mt-0.5 tabular-nums">
                  {summary.issueOutboundQty.toLocaleString('vi-VN')} {targetRecord.unit}
                  <span className="text-[11px] font-normal text-rose-700 ml-1">
                    ({formatWeight(summary.issueOutboundWeightKg)} kg)
                  </span>
                </div>
              </div>

              <div className="px-3 py-2 rounded-xl bg-amber-50/80 border border-amber-200/80">
                <div className="text-[10px] font-semibold uppercase text-amber-800">Tái xuất / Đ.Chuyển</div>
                <div className="font-mono font-bold text-amber-900 mt-0.5 tabular-nums">
                  {summary.transferOutboundQty.toLocaleString('vi-VN')} {targetRecord.unit}
                  <span className="text-[11px] font-normal text-amber-700 ml-1">
                    ({formatWeight(summary.transferOutboundWeightKg)} kg)
                  </span>
                </div>
              </div>

              <div className="px-3 py-2 rounded-xl bg-emerald-50/90 border border-emerald-200 col-span-2 sm:col-span-1">
                <div className="text-[10px] font-semibold uppercase text-emerald-800">Tồn hiện tại</div>
                <div className="font-mono font-extrabold text-emerald-800 mt-0.5 tabular-nums">
                  {targetRecord.currentQuantity.toLocaleString('vi-VN')} {targetRecord.unit}
                  <span className="text-[11px] font-normal text-emerald-700 ml-1">
                    ({formatWeight(targetRecord.currentWeightKg)} kg)
                  </span>
                </div>
              </div>
            </div>

            <div className="relative xl:w-80 shrink-0">
              <SmoothInput
                type="text"
                data-quick-search="modal"
                value={voucherSearch}
                onValueChange={setVoucherSearch}
                placeholder="Lọc số phiếu, người giao/nhận, kho, PYC..."
                className="w-full pl-9 pr-3 py-2 bg-white border border-slate-200 rounded-xl text-base sm:text-xs focus:ring-2 focus:ring-blue-500 outline-none"
              />
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-2.5" />
            </div>
          </div>
        </div>

        {/* Two-Column Split Body: Inbound (Left) & Outbound (Right) */}
        <div className="flex-1 min-h-0 grid grid-cols-1 lg:grid-cols-2 divide-y lg:divide-y-0 lg:divide-x divide-slate-200 overflow-hidden bg-slate-50/40">
          {/* LEFT: INBOUND VOUCHERS */}
          <div className="flex flex-col min-h-0 overflow-hidden">
            <div className="px-4 py-3 bg-blue-50/70 border-b border-blue-100 flex items-center justify-between gap-2 shrink-0">
              <div className="flex items-center gap-2 min-w-0">
                <div className="p-1.5 rounded-lg bg-blue-600 text-white shrink-0">
                  <ArrowDownLeft className="w-4 h-4" />
                </div>
                <div className="min-w-0">
                  <h4 className="font-bold text-slate-900 text-xs sm:text-sm truncate">
                    Phiếu Nhập Kho ({filteredInbounds.length.toLocaleString('vi-VN')})
                  </h4>
                  <p className="text-[11px] text-slate-600 font-mono">
                    Tổng cộng: {totalInboundQty.toLocaleString('vi-VN')} {targetRecord.unit} (
                    {formatWeight(totalInboundWeight)} kg)
                  </p>
                </div>
              </div>
              <span className="text-[11px] text-blue-700 font-medium hidden sm:inline">
                Nhấp phiếu để xem{isAdmin ? ' / sửa' : ''}
              </span>
            </div>

            <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain p-3 sm:p-4 space-y-2.5">
              {filteredInbounds.length === 0 ? (
                <div className="bg-white border border-dashed border-slate-200 rounded-xl p-8 text-center text-xs text-slate-400">
                  {drilldown.inboundVouchers.length === 0
                    ? 'Không có phiếu nhập kho nào liên quan đến vật tư này trong phạm vi lọc.'
                    : 'Không có phiếu nhập kho nào khớp từ khóa tìm kiếm.'}
                </div>
              ) : (
                filteredInbounds.map((entry) => {
                  const r = entry.receipt;
                  const batches = summarizeMatchedBatches(entry.matchedItems);
                  const locs = summarizeMatchedLocations(entry.matchedItems);
                  return (
                    <div
                      key={r.id}
                      role="button"
                      tabIndex={0}
                      onClick={() => setViewingInbound(r)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          setViewingInbound(r);
                        }
                      }}
                      className="group bg-white hover:bg-blue-50/40 border border-slate-200 hover:border-blue-300 rounded-xl p-3.5 shadow-2xs transition cursor-pointer space-y-2.5 focus:outline-none focus:ring-2 focus:ring-blue-500"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0 space-y-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span
                              className="font-mono font-bold text-sm text-blue-700 group-hover:underline"
                              data-user-content="true"
                            >
                              {r.receiptCode}
                            </span>
                            <span
                              className={`px-2 py-0.5 rounded-md text-[10px] font-semibold border ${
                                entry.isReturn
                                  ? 'bg-indigo-50 text-indigo-700 border-indigo-200'
                                  : 'bg-blue-50 text-blue-700 border-blue-200'
                              }`}
                            >
                              {entry.isReturn ? 'Nhập trả kho' : 'Nhập mới'}
                            </span>
                            {entry.matchedItemsCount > 1 && (
                              <span className="px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 text-[10px] font-mono">
                                {entry.matchedItemsCount} dòng
                              </span>
                            )}
                          </div>

                          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-slate-500">
                            <span className="inline-flex items-center gap-1">
                              <Calendar className="w-3 h-3 text-slate-400" />
                              {formatVoucherDateVi(r.receiptDate)}
                            </span>
                            <span className="inline-flex items-center gap-1" data-user-content="true">
                              <WarehouseIcon className="w-3 h-3 text-slate-400" />
                              {r.warehouseName}
                            </span>
                          </div>
                        </div>

                        <div className="flex items-center gap-1.5 shrink-0">
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              setViewingInbound(r);
                            }}
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-100 hover:bg-blue-100 text-slate-700 hover:text-blue-800 text-[11px] font-semibold transition"
                            title="Xem chi tiết phiếu nhập kho"
                          >
                            <Eye className="w-3.5 h-3.5" />
                            <span>Xem</span>
                          </button>

                          {isAdmin && (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                setEditingInbound(r);
                              }}
                              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-amber-50 hover:bg-amber-100 text-amber-800 border border-amber-200 text-[11px] font-semibold transition"
                              title="Chỉnh sửa phiếu nhập kho (Admin)"
                            >
                              <Pencil className="w-3.5 h-3.5" />
                              <span>Sửa</span>
                            </button>
                          )}
                        </div>
                      </div>

                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 pt-2 border-t border-slate-100 text-xs">
                        <div className="space-y-0.5 text-[11px] text-slate-600 min-w-0">
                          <div className="truncate">
                            <span className="text-slate-400">Giao hàng: </span>
                            <span className="font-medium text-slate-800" data-user-content="true">
                              {r.delivererName || r.supplier || '-'}
                            </span>
                          </div>
                          {(r.requestNo || r.contractNo) && (
                            <div className="truncate">
                              <span className="text-slate-400">
                                {r.requestNo ? 'Đề xuất: ' : 'Hợp đồng: '}
                              </span>
                              <span className="font-mono text-slate-700" data-user-content="true">
                                {r.requestNo || r.contractNo}
                              </span>
                            </div>
                          )}
                          {(batches || locs) && (
                            <div className="truncate">
                              {batches && (
                                <span className="text-slate-500 mr-2" data-user-content="true">
                                  Lô: <strong className="font-mono">{batches}</strong>
                                </span>
                              )}
                              {locs && (
                                <span className="text-emerald-700" data-user-content="true">
                                  Vị trí: <strong>{locs}</strong>
                                </span>
                              )}
                            </div>
                          )}
                        </div>

                        <div className="sm:text-right flex sm:flex-col items-baseline sm:items-end justify-between sm:justify-center">
                          <span className="text-[10px] uppercase font-semibold text-slate-400">
                            SL / KL vật tư này
                          </span>
                          <div className="font-mono font-bold text-blue-700 text-xs sm:text-sm tabular-nums">
                            +{entry.matchedQuantity.toLocaleString('vi-VN')} {targetRecord.unit}
                            <span className="text-[11px] font-normal text-slate-500 ml-1.5">
                              ({formatWeight(entry.matchedWeightKg)} kg)
                            </span>
                          </div>
                        </div>
                      </div>

                      {r.notes && (
                        <div
                          className="text-[11px] text-slate-500 truncate pt-1 border-t border-slate-100/80"
                          title={r.notes}
                          data-user-content="true"
                        >
                          <FileText className="w-3 h-3 inline mr-1 text-slate-400" />
                          {r.notes}
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          </div>

          {/* RIGHT: OUTBOUND VOUCHERS */}
          <div className="flex flex-col min-h-0 overflow-hidden">
            <div className="px-4 py-3 bg-rose-50/70 border-b border-rose-100 flex items-center justify-between gap-2 shrink-0">
              <div className="flex items-center gap-2 min-w-0">
                <div className="p-1.5 rounded-lg bg-rose-600 text-white shrink-0">
                  <ArrowUpRight className="w-4 h-4" />
                </div>
                <div className="min-w-0">
                  <h4 className="font-bold text-slate-900 text-xs sm:text-sm truncate">
                    Phiếu Xuất Kho ({filteredOutbounds.length.toLocaleString('vi-VN')})
                  </h4>
                  <p className="text-[11px] text-slate-600 font-mono">
                    Tổng cộng: {totalOutboundQty.toLocaleString('vi-VN')} {targetRecord.unit} (
                    {formatWeight(totalOutboundWeight)} kg)
                  </p>
                </div>
              </div>
              <span className="text-[11px] text-rose-700 font-medium hidden sm:inline">
                Nhấp phiếu để xem{isAdmin ? ' / sửa' : ''}
              </span>
            </div>

            <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain p-3 sm:p-4 space-y-2.5">
              {filteredOutbounds.length === 0 ? (
                <div className="bg-white border border-dashed border-slate-200 rounded-xl p-8 text-center text-xs text-slate-400">
                  {drilldown.outboundVouchers.length === 0
                    ? 'Chưa có phiếu xuất kho nào liên quan đến vật tư này trong phạm vi lọc.'
                    : 'Không có phiếu xuất kho nào khớp từ khóa tìm kiếm.'}
                </div>
              ) : (
                filteredOutbounds.map((entry) => {
                  const r = entry.receipt;
                  const batches = summarizeMatchedBatches(entry.matchedItems);
                  return (
                    <div
                      key={r.id}
                      role="button"
                      tabIndex={0}
                      onClick={() => setViewingOutbound(r)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          setViewingOutbound(r);
                        }
                      }}
                      className="group bg-white hover:bg-rose-50/40 border border-slate-200 hover:border-rose-300 rounded-xl p-3.5 shadow-2xs transition cursor-pointer space-y-2.5 focus:outline-none focus:ring-2 focus:ring-rose-500"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0 space-y-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span
                              className="font-mono font-bold text-sm text-rose-700 group-hover:underline"
                              data-user-content="true"
                            >
                              {r.issueCode}
                            </span>
                            <span
                              className={`px-2 py-0.5 rounded-md text-[10px] font-semibold border ${
                                entry.isTransfer
                                  ? 'bg-amber-50 text-amber-800 border-amber-200'
                                  : 'bg-rose-50 text-rose-700 border-rose-200'
                              }`}
                            >
                              {entry.isTransfer ? 'Xuất điều chuyển' : 'Xuất kho'}
                            </span>
                            {entry.matchKind === 'fifo_fallback' && (
                              <span
                                className="px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 border border-slate-200 text-[10px]"
                                title="Phiếu xuất không ghi rõ số kiện nên được phân bổ FIFO vào kiện này"
                              >
                                Phân bổ FIFO
                              </span>
                            )}
                            {entry.matchKind === 'rebalanced' && (
                              <span
                                className="px-1.5 py-0.5 rounded bg-amber-50 text-amber-700 border border-amber-200 text-[10px]"
                                title="Phiếu xuất được đối trừ từ dòng âm sang dòng tồn dương cùng mã vật tư"
                              >
                                Đối trừ tồn
                              </span>
                            )}
                            {entry.matchedItemsCount > 1 && (
                              <span className="px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 text-[10px] font-mono">
                                {entry.matchedItemsCount} dòng
                              </span>
                            )}
                          </div>

                          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-slate-500">
                            <span className="inline-flex items-center gap-1">
                              <Calendar className="w-3 h-3 text-slate-400" />
                              {formatVoucherDateVi(r.issueDate)}
                            </span>
                            <span className="inline-flex items-center gap-1" data-user-content="true">
                              <WarehouseIcon className="w-3 h-3 text-slate-400" />
                              {r.warehouseName}
                            </span>
                          </div>
                        </div>

                        <div className="flex items-center gap-1.5 shrink-0">
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              setViewingOutbound(r);
                            }}
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-100 hover:bg-rose-100 text-slate-700 hover:text-rose-800 text-[11px] font-semibold transition"
                            title="Xem chi tiết phiếu xuất kho"
                          >
                            <Eye className="w-3.5 h-3.5" />
                            <span>Xem</span>
                          </button>

                          {isAdmin && (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                setEditingOutbound(r);
                              }}
                              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-amber-50 hover:bg-amber-100 text-amber-800 border border-amber-200 text-[11px] font-semibold transition"
                              title="Chỉnh sửa phiếu xuất kho (Admin)"
                            >
                              <Pencil className="w-3.5 h-3.5" />
                              <span>Sửa</span>
                            </button>
                          )}
                        </div>
                      </div>

                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 pt-2 border-t border-slate-100 text-xs">
                        <div className="space-y-0.5 text-[11px] text-slate-600 min-w-0">
                          <div className="truncate">
                            <span className="text-slate-400">Người nhận: </span>
                            <span className="font-medium text-slate-800" data-user-content="true">
                              {r.recipientName || '-'}
                              {r.recipientDepartment ? ` (${r.recipientDepartment})` : ''}
                            </span>
                          </div>
                          {r.requestNo && (
                            <div className="truncate">
                              <span className="text-slate-400">Số PYC/PĐX: </span>
                              <span className="font-mono text-blue-700" data-user-content="true">
                                {r.requestNo}
                              </span>
                            </div>
                          )}
                          {batches && (
                            <div className="truncate">
                              <span className="text-slate-500" data-user-content="true">
                                <Package className="w-3 h-3 inline mr-1 text-slate-400" />
                                Lô: <strong className="font-mono">{batches}</strong>
                              </span>
                            </div>
                          )}
                        </div>

                        <div className="sm:text-right flex sm:flex-col items-baseline sm:items-end justify-between sm:justify-center">
                          <span className="text-[10px] uppercase font-semibold text-slate-400">
                            SL / KL vật tư này
                          </span>
                          <div className="font-mono font-bold text-rose-700 text-xs sm:text-sm tabular-nums">
                            -{entry.matchedQuantity.toLocaleString('vi-VN')} {targetRecord.unit}
                            <span className="text-[11px] font-normal text-slate-500 ml-1.5">
                              ({formatWeight(entry.matchedWeightKg)} kg)
                            </span>
                          </div>
                        </div>
                      </div>

                      {r.notes && (
                        <div
                          className="text-[11px] text-slate-500 truncate pt-1 border-t border-slate-100/80"
                          title={r.notes}
                          data-user-content="true"
                        >
                          <FileText className="w-3 h-3 inline mr-1 text-slate-400" />
                          {r.notes}
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          </div>
        </div>

        {/* Footer */}
        <div className="px-4 py-2.5 bg-slate-50 border-t border-slate-200 flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500 shrink-0">
          <span>
            Nhấp vào bất kỳ phiếu nhập hoặc phiếu xuất để xem chi tiết vật tư trong phiếu, xuất Excel hoặc in A4.
          </span>
          {isAdmin && (
            <span className="text-amber-700 font-medium">
              Quyền Admin: có thể bấm &ldquo;Sửa&rdquo; trực tiếp hoặc trong chi tiết phiếu để chỉnh sửa số liệu.
            </span>
          )}
        </div>
      </div>

      {/* Modal Xem Chi Tiết Phiếu (Layer 2: z-[60]) */}
      <ReceiptDetailViewModal
        inbound={viewingInbound}
        outbound={viewingOutbound}
        users={users}
        isAdmin={isAdmin}
        zIndexClass="z-[60]"
        guardPriority={60}
        onClose={() => {
          setViewingInbound(null);
          setViewingOutbound(null);
        }}
        onPrint={({ inbound, outbound }) => {
          setPrintingInbound(inbound || null);
          setPrintingOutbound(outbound || null);
        }}
        onEdit={({ inbound, outbound }) => {
          if (inbound) setEditingInbound(inbound);
          if (outbound) setEditingOutbound(outbound);
        }}
      />

      {/* Modal Sửa Phiếu Nhập Kho cho Admin (Layer 3: z-[70], picker z-[80]) */}
      <InboundFormModal
        isOpen={Boolean(editingInbound)}
        editingReceipt={editingInbound}
        modalZIndexClass="z-[70]"
        pickerZIndexClass="z-[80]"
        guardPriority={70}
        onClose={() => setEditingInbound(null)}
        onSaved={(savedReceipt, mode) => {
          setLocalRefreshTick((t) => t + 1);
          if (mode === 'edit' && viewingInbound?.id === savedReceipt.id) {
            setViewingInbound(savedReceipt);
          }
          if (mode === 'edit' && printingInbound?.id === savedReceipt.id) {
            setPrintingInbound(savedReceipt);
          }
        }}
        onToast={showToast}
      />

      {/* Modal Sửa Phiếu Xuất Kho cho Admin (Layer 3: z-[70], picker z-[80]) */}
      <OutboundFormModal
        isOpen={Boolean(editingOutbound)}
        editingReceipt={editingOutbound}
        modalZIndexClass="z-[70]"
        pickerZIndexClass="z-[80]"
        guardPriority={70}
        onClose={() => setEditingOutbound(null)}
        onSaved={(savedReceipt, mode) => {
          setLocalRefreshTick((t) => t + 1);
          if (mode === 'edit' && viewingOutbound?.id === savedReceipt.id) {
            setViewingOutbound(savedReceipt);
          }
          if (mode === 'edit' && printingOutbound?.id === savedReceipt.id) {
            setPrintingOutbound(savedReceipt);
          }
        }}
        onToast={showToast}
      />

      {/* Modal Xem Trước & In A4 (Layer 3: z-[70]) */}
      <ReceiptPrintModal
        isOpen={Boolean(printingInbound || printingOutbound)}
        onClose={() => {
          setPrintingInbound(null);
          setPrintingOutbound(null);
        }}
        inbound={printingInbound}
        outbound={printingOutbound}
        zIndexClass="z-[70]"
        guardPriority={70}
      />
    </div>
  );
};
