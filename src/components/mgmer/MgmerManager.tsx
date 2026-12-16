import React, { useState, useEffect, useMemo, useCallback } from 'react';
import * as XLSX from 'xlsx';
import {
  FileCheck2,
  Search,
  Calendar,
  Eye,
  Printer,
  FileSpreadsheet,
  ArrowUpDown,
  ArrowUp,
  ArrowDown,
  Layers,
  Package,
  ClipboardList,
  CheckCircle2,
  Info,
  Pencil,
  X
} from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import { ModalGuard, ModalCloseButton } from '../../context/ModalContext';
import { PaginationBar } from '../common/PaginationBar';
import { SmoothInput } from '../common/SmoothInput';
import { StorageService } from '../../services/storage';
import { FirestoreSyncService } from '../../services/firestoreSync';
import { formatVoucherDateVi } from '../../services/excelService';
import { OutboundReceipt, Warehouse } from '../../types/inventory';
import {
  buildNormalizedSearchTerms,
  getAuthorizedWarehouses,
  isWarehouseAuthorized,
  matchesSearchField,
  roundQty
} from '../../utils/additiveMerge';
import {
  generateMgmerRecords,
  applyMgmerOverrides,
  MGMER_START_DATE,
  type MgmerRecord,
  type MgmerOverride
} from '../../utils/mgmerGenerator';
import { MgmerPrintModal, exportMgmerToExcel } from './MgmerPrintModal';
import { MgmerEditModal } from './MgmerEditModal';

type MgmerSortField = 'date' | 'code' | 'pyc';
type SortOrder = 'asc' | 'desc';

export interface MgmerManagerProps {
  quickSearchSignal?: { query: string; token: number } | null;
}

export const MgmerManager: React.FC<MgmerManagerProps> = ({ quickSearchSignal = null }) => {
  const { currentUser, isAdmin, cloudState } = useAuth();
  const [outbounds, setOutbounds] = useState<OutboundReceipt[]>([]);
  const [warehouses, setWarehouses] = useState<Warehouse[]>([]);
  const [mgmerOverrides, setMgmerOverrides] = useState<Record<string, MgmerOverride>>({});

  // Search, Filter & Sort
  const [searchTerm, setSearchTerm] = useState('');
  const [startDate, setStartDate] = useState(MGMER_START_DATE);
  const [endDate, setEndDate] = useState('');
  const [systemFilter, setSystemFilter] = useState('all');
  const [sortField, setSortField] = useState<MgmerSortField>('date');
  const [sortOrder, setSortOrder] = useState<SortOrder>('desc');

  // List Pagination
  const [currentPage, setCurrentPage] = useState(1);
  const [pageSize, setPageSize] = useState(50);

  // Detail Modal, Edit Modal (Admin only) & Print Modal
  const [viewingMgmer, setViewingMgmer] = useState<MgmerRecord | null>(null);
  const [editingMgmer, setEditingMgmer] = useState<MgmerRecord | null>(null);
  const [detailSearch, setDetailSearch] = useState('');
  const [detailPage, setDetailPage] = useState(1);
  const [detailPageSize, setDetailPageSize] = useState(50);
  const [printingMgmer, setPrintingMgmer] = useState<MgmerRecord | null>(null);
  const [toastMsg, setToastMsg] = useState<{ type: 'success' | 'info'; text: string } | null>(null);

  const showToast = useCallback((text: string, type: 'success' | 'info' = 'success') => {
    setToastMsg({ type, text });
  }, []);

  useEffect(() => {
    if (!toastMsg) return;
    const t = window.setTimeout(() => setToastMsg(null), 4000);
    return () => window.clearTimeout(t);
  }, [toastMsg]);

  const loadData = useCallback(() => {
    const allWh = StorageService.getWarehouses();
    const allOut = StorageService.getOutboundReceipts();
    const allOverrides = StorageService.getMgmerOverrides();
    setWarehouses(allWh);
    setOutbounds(allOut);
    setMgmerOverrides(allOverrides);
  }, []);

  useEffect(() => {
    loadData();
    return StorageService.subscribe(loadData);
  }, [loadData]);

  // Pull & watch admin-edited MGMER overrides from Cloud Firestore when connected
  useEffect(() => {
    if (cloudState.status !== 'connected') return;
    void FirestoreSyncService.pullMgmerOverridesFromCloud();
    const unsub = FirestoreSyncService.watchMgmerOverrides();
    return () => {
      unsub();
    };
  }, [cloudState.status]);

  // Apply global quick search signal when routed here
  useEffect(() => {
    if (!quickSearchSignal || !quickSearchSignal.query) return;
    setSearchTerm(quickSearchSignal.query);
    setCurrentPage(1);
  }, [quickSearchSignal]);

  // Restrict to warehouses authorized for current user
  const authorizedWarehouses = useMemo(
    () => getAuthorizedWarehouses(warehouses, currentUser),
    [warehouses, currentUser]
  );

  const authorizedOutbounds = useMemo(() => {
    if (isAdmin) return outbounds;
    return outbounds.filter((r) =>
      isWarehouseAuthorized(r.warehouseId, r.warehouseName, authorizedWarehouses, currentUser)
    );
  }, [outbounds, authorizedWarehouses, currentUser, isAdmin]);

  // Auto-generate MGMER records for Long Phú 1 project warehouse & date >= 2026-01-01, then apply Admin overrides
  const allMgmerRecords = useMemo(() => {
    const base = generateMgmerRecords({
      outbounds: authorizedOutbounds,
      warehouses,
      startDate: MGMER_START_DATE
    });
    return applyMgmerOverrides(base, mgmerOverrides);
  }, [authorizedOutbounds, warehouses, mgmerOverrides]);

  // Keep open detail modal synced if receipts or overrides update in background
  useEffect(() => {
    if (!viewingMgmer) return;
    const updated = allMgmerRecords.find((r) => r.id === viewingMgmer.id);
    if (updated) {
      setViewingMgmer(updated);
    }
  }, [allMgmerRecords, viewingMgmer]);

  const availableSystems = useMemo(() => {
    const set = new Set<string>();
    allMgmerRecords.forEach((r) => {
      if (r.system) set.add(r.system);
    });
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [allMgmerRecords]);

  const filteredRecords = useMemo(() => {
    const searchTerms = buildNormalizedSearchTerms(searchTerm);
    const effectiveStart = startDate && startDate >= MGMER_START_DATE ? startDate : MGMER_START_DATE;

    const list = allMgmerRecords.filter((rec) => {
      if (effectiveStart && rec.date < effectiveStart) return false;
      if (endDate && rec.date > endDate) return false;
      if (systemFilter !== 'all' && rec.system !== systemFilter) return false;

      if (!searchTerms) return true;
      if (
        matchesSearchField(rec.mgmerCode, searchTerms) ||
        matchesSearchField(rec.referencePyc, searchTerms) ||
        matchesSearchField(rec.system, searchTerms) ||
        matchesSearchField(rec.warehouseName, searchTerms) ||
        matchesSearchField(rec.receivingParty, searchTerms) ||
        matchesSearchField(rec.recipientName, searchTerms) ||
        matchesSearchField(rec.recipientDepartment, searchTerms) ||
        rec.sourceReceipts.some((sr) => matchesSearchField(sr.issueCode, searchTerms))
      ) {
        return true;
      }
      return rec.items.some(
        (it) =>
          matchesSearchField(it.materialCode, searchTerms) ||
          matchesSearchField(it.materialName, searchTerms) ||
          matchesSearchField(it.drawingNo, searchTerms) ||
          matchesSearchField(it.packageNo, searchTerms) ||
          matchesSearchField(it.remark, searchTerms)
      );
    });

    const sorted = [...list].sort((a, b) => {
      let cmp = 0;
      if (sortField === 'date') {
        cmp = a.date.localeCompare(b.date);
        if (cmp === 0) {
          cmp = a.mgmerCode.localeCompare(b.mgmerCode, undefined, { numeric: true });
        }
      } else if (sortField === 'code') {
        cmp = a.mgmerCode.localeCompare(b.mgmerCode, undefined, { numeric: true });
      } else {
        cmp = a.referencePyc.localeCompare(b.referencePyc, undefined, { numeric: true });
      }
      return sortOrder === 'asc' ? cmp : -cmp;
    });

    return sorted;
  }, [allMgmerRecords, searchTerm, startDate, endDate, systemFilter, sortField, sortOrder]);

  // Reset pagination when filters change
  useEffect(() => {
    setCurrentPage(1);
  }, [searchTerm, startDate, endDate, systemFilter, sortField, sortOrder]);

  const totalPages = Math.max(1, Math.ceil(filteredRecords.length / pageSize));
  const safeCurrentPage = Math.min(currentPage, totalPages);
  const pagedRecords = useMemo(() => {
    const start = (safeCurrentPage - 1) * pageSize;
    return filteredRecords.slice(start, start + pageSize);
  }, [filteredRecords, safeCurrentPage, pageSize]);

  // KPIs
  const kpiSummary = useMemo(() => {
    let totalItems = 0;
    let totalQty = 0;
    let totalSourceVouchers = 0;
    filteredRecords.forEach((r) => {
      totalItems += r.items.length;
      totalQty += r.totalQuantity;
      totalSourceVouchers += r.sourceReceipts.length;
    });
    return {
      mgmerCount: filteredRecords.length,
      sourceCount: totalSourceVouchers,
      itemLines: totalItems,
      totalQty: roundQty(totalQty)
    };
  }, [filteredRecords]);

  // Detail modal item search & pagination
  const filteredDetailItems = useMemo(() => {
    if (!viewingMgmer) return [];
    const searchTerms = buildNormalizedSearchTerms(detailSearch);
    if (!searchTerms) return viewingMgmer.items;
    return viewingMgmer.items.filter(
      (it) =>
        matchesSearchField(it.materialCode, searchTerms) ||
        matchesSearchField(it.materialName, searchTerms) ||
        matchesSearchField(it.drawingNo, searchTerms) ||
        matchesSearchField(it.packageNo, searchTerms) ||
        matchesSearchField(it.remark, searchTerms) ||
        matchesSearchField(it.sourceIssueCode, searchTerms)
    );
  }, [viewingMgmer, detailSearch]);

  const detailTotalPages = Math.max(1, Math.ceil(filteredDetailItems.length / detailPageSize));
  const safeDetailPage = Math.min(detailPage, detailTotalPages);
  const pagedDetailItems = useMemo(() => {
    const start = (safeDetailPage - 1) * detailPageSize;
    return filteredDetailItems.slice(start, start + detailPageSize);
  }, [filteredDetailItems, safeDetailPage, detailPageSize]);

  const toggleSort = (field: MgmerSortField) => {
    if (sortField === field) {
      setSortOrder((prev) => (prev === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortField(field);
      setSortOrder('desc');
    }
  };

  const renderSortIcon = (field: MgmerSortField) => {
    if (sortField !== field) return <ArrowUpDown className="w-3.5 h-3.5 text-slate-400" />;
    return sortOrder === 'asc' ? (
      <ArrowUp className="w-3.5 h-3.5 text-blue-600" />
    ) : (
      <ArrowDown className="w-3.5 h-3.5 text-blue-600" />
    );
  };

  const handleOpenDetail = (rec: MgmerRecord) => {
    setDetailSearch('');
    setDetailPage(1);
    setViewingMgmer(rec);
  };

  const handleOpenEdit = (rec: MgmerRecord) => {
    if (!isAdmin) return;
    setEditingMgmer(rec);
  };

  const handleSaveMgmerOverride = async (override: MgmerOverride) => {
    if (!isAdmin) return;
    const saved = StorageService.saveMgmerOverride(override);
    setMgmerOverrides(StorageService.getMgmerOverrides());
    const cloudRes = await FirestoreSyncService.pushMgmerOverrideToCloud(saved);
    if (cloudRes.synced) {
      showToast(`Đã lưu và đồng bộ Cloud phiếu MGMER ${saved.mgmerCode}.`, 'success');
    } else {
      showToast(
        `Đã lưu chỉnh sửa phiếu MGMER ${saved.mgmerCode} trên thiết bị này.`,
        'info'
      );
    }
  };

  const handleResetMgmerOverride = async (pycGroupKey: string) => {
    if (!isAdmin) return;
    const editorName = currentUser?.fullName || currentUser?.username || 'Admin';
    const tombstone = StorageService.deleteMgmerOverride(pycGroupKey, editorName);
    setMgmerOverrides(StorageService.getMgmerOverrides());
    const cloudRes = await FirestoreSyncService.pushMgmerOverrideToCloud(tombstone);
    if (cloudRes.synced) {
      showToast('Đã khôi phục phiếu MGMER về dữ liệu gốc và đồng bộ Cloud.', 'success');
    } else {
      showToast('Đã khôi phục phiếu MGMER về dữ liệu gốc trên thiết bị này.', 'info');
    }
  };

  const handleExportSummaryExcel = () => {
    if (filteredRecords.length === 0) return;
    const rows = filteredRecords.map((r, idx) => ({
      STT: idx + 1,
      'Số Phiếu MGMER': r.mgmerCode,
      'Ngày': formatVoucherDateVi(r.date),
      'Số PYC Tham Chiếu': r.referencePyc,
      'Hạng Mục / System': r.system || '-',
      'Kho Dự Án': r.warehouseName,
      'Phiếu Xuất Nguồn': r.sourceReceipts.map((s) => s.issueCode).join(', '),
      'Đơn Vị Tiếp Nhận': r.receivingParty,
      'Số Dòng Vật Tư': r.items.length,
      'Tổng Số Lượng': r.totalQuantity
    }));
    const ws = XLSX.utils.json_to_sheet(rows);
    ws['!cols'] = [
      { wch: 6 },
      { wch: 28 },
      { wch: 14 },
      { wch: 24 },
      { wch: 16 },
      { wch: 20 },
      { wch: 24 },
      { wch: 26 },
      { wch: 14 },
      { wch: 14 }
    ];
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Danh_Sach_MGMER');
    XLSX.writeFile(wb, `Danh_Sach_MGMER_LP1_${new Date().toISOString().slice(0, 10)}.xlsx`);
  };

  return (
    <div className="space-y-4 sm:space-y-5">
      {toastMsg && (
        <div
          className={`fixed bottom-4 right-4 z-[80] max-w-md px-4 py-3 rounded-xl shadow-lg border text-xs font-semibold flex items-center gap-2 animate-in fade-in slide-in-from-bottom-2 ${
            toastMsg.type === 'success'
              ? 'bg-emerald-600 text-white border-emerald-500'
              : 'bg-slate-800 text-white border-slate-700'
          }`}
        >
          <CheckCircle2 className="w-4 h-4 shrink-0" />
          <span>{toastMsg.text}</span>
          <button
            type="button"
            onClick={() => setToastMsg(null)}
            className="ml-1 opacity-80 hover:opacity-100"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Header Banner */}
      <div className="bg-white rounded-2xl border border-slate-200/80 shadow-xs p-4 sm:p-5">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
          <div className="flex items-start gap-3">
            <div className="w-11 h-11 rounded-2xl bg-gradient-to-br from-rose-600 to-blue-700 text-white flex items-center justify-center shadow-sm shrink-0">
              <FileCheck2 className="w-5 h-5" />
            </div>
            <div>
              <h1 className="text-base sm:text-lg font-extrabold text-slate-900 tracking-tight">
                Quản Lý MGMER (Minutes of Goods, Materials, Equipment Receipt)
              </h1>
              <p className="text-xs text-slate-500 mt-0.5 leading-relaxed">
                Tự động sinh biên bản giao nhận MGMER từ chi tiết các PYC thuộc{' '}
                <strong className="text-slate-700">Kho Dự án Long Phú 1</strong> có ngày xuất kho từ{' '}
                <strong className="text-rose-700">01/01/2026</strong> đến nay.
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={filteredRecords.length === 0}
              onClick={handleExportSummaryExcel}
              className="flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white text-xs font-semibold shadow-xs transition whitespace-nowrap"
            >
              <FileSpreadsheet className="w-4 h-4" />
              <span>Xuất Danh Sách Excel</span>
            </button>
          </div>
        </div>

        {/* Rule Notice Strip */}
        <div className="mt-3.5 px-3.5 py-2.5 rounded-xl bg-blue-50/80 border border-blue-200/70 flex items-start gap-2 text-xs text-blue-900">
          <Info className="w-4 h-4 text-blue-600 shrink-0 mt-0.5" />
          <div className="leading-relaxed">
            Quy tắc sinh mã tự động: Ví dụ số PYC{' '}
            <span className="font-mono font-bold text-slate-800">LP1-T08-CDS-MR-0001</span> →{' '}
            <span className="font-mono font-bold text-rose-700">LP1-PTSC08-CDS-MGMER-0001</span>.
            Chỉ áp dụng riêng cho <strong>Kho Dự án Long Phú 1</strong> và các phiếu từ ngày{' '}
            <strong>01/01/2026</strong> trở đi.
          </div>
        </div>
      </div>

      {/* KPI Summary Cards */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <div className="bg-white rounded-2xl border border-slate-200/80 p-3.5 sm:p-4 shadow-xs">
          <div className="flex items-center justify-between text-xs text-slate-500 font-medium">
            <span>Tổng Phiếu MGMER</span>
            <FileCheck2 className="w-4 h-4 text-rose-600" />
          </div>
          <div className="mt-1.5 text-xl sm:text-2xl font-extrabold text-slate-900 font-mono tabular-nums">
            {kpiSummary.mgmerCount.toLocaleString('vi-VN')}
          </div>
          <div className="text-[11px] text-slate-400 mt-0.5">Kho Dự án Long Phú 1</div>
        </div>

        <div className="bg-white rounded-2xl border border-slate-200/80 p-3.5 sm:p-4 shadow-xs">
          <div className="flex items-center justify-between text-xs text-slate-500 font-medium">
            <span>Phiếu Xuất Nguồn</span>
            <ClipboardList className="w-4 h-4 text-blue-600" />
          </div>
          <div className="mt-1.5 text-xl sm:text-2xl font-extrabold text-blue-700 font-mono tabular-nums">
            {kpiSummary.sourceCount.toLocaleString('vi-VN')}
          </div>
          <div className="text-[11px] text-slate-400 mt-0.5">Đã gắn số PYC từ 01/01/2026</div>
        </div>

        <div className="bg-white rounded-2xl border border-slate-200/80 p-3.5 sm:p-4 shadow-xs">
          <div className="flex items-center justify-between text-xs text-slate-500 font-medium">
            <span>Tổng Dòng Vật Tư</span>
            <Layers className="w-4 h-4 text-indigo-600" />
          </div>
          <div className="mt-1.5 text-xl sm:text-2xl font-extrabold text-indigo-700 font-mono tabular-nums">
            {kpiSummary.itemLines.toLocaleString('vi-VN')}
          </div>
          <div className="text-[11px] text-slate-400 mt-0.5">Chi tiết vật tư bàn giao</div>
        </div>

        <div className="bg-white rounded-2xl border border-slate-200/80 p-3.5 sm:p-4 shadow-xs">
          <div className="flex items-center justify-between text-xs text-slate-500 font-medium">
            <span>Tổng Số Lượng</span>
            <Package className="w-4 h-4 text-emerald-600" />
          </div>
          <div className="mt-1.5 text-xl sm:text-2xl font-extrabold text-emerald-700 font-mono tabular-nums">
            {kpiSummary.totalQty.toLocaleString('en-US', {
              minimumFractionDigits: 2,
              maximumFractionDigits: 2
            })}
          </div>
          <div className="text-[11px] text-slate-400 mt-0.5">Tổng SL trên các MGMER</div>
        </div>
      </div>

      {/* Filter & Search Toolbar */}
      <div className="bg-white rounded-2xl border border-slate-200/80 shadow-xs p-3.5 sm:p-4 space-y-3">
        <div className="grid grid-cols-1 md:grid-cols-12 gap-2.5">
          <div className="md:col-span-5 relative">
            <SmoothInput
              type="text"
              data-quick-search="page"
              value={searchTerm}
              onValueChange={setSearchTerm}
              placeholder="Tìm số MGMER, số PYC, Hạng mục/System, Mã VT, Tên VT, Bản vẽ..."
              className="w-full pl-9 pr-8 py-2 bg-slate-50 border border-slate-200 rounded-xl text-base sm:text-xs focus:bg-white focus:ring-2 focus:ring-blue-500 outline-none"
            />
            <Search className="w-4 h-4 text-slate-400 absolute left-3 top-2.5" />
            {searchTerm && (
              <button
                type="button"
                onClick={() => setSearchTerm('')}
                className="absolute right-2.5 top-2 text-slate-400 hover:text-slate-600 p-0.5"
                title="Xóa từ khóa"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>

          <div className="md:col-span-2">
            <select
              value={systemFilter}
              onChange={(e) => setSystemFilter(e.target.value)}
              className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs font-medium text-slate-700 focus:bg-white focus:ring-2 focus:ring-blue-500 outline-none"
            >
              <option value="all">Tất cả Hạng mục</option>
              {availableSystems.map((sys) => (
                <option key={sys} value={sys}>
                  {sys}
                </option>
              ))}
            </select>
          </div>

          <div className="md:col-span-5 grid grid-cols-2 gap-2">
            <div className="relative">
              <Calendar className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-2.5 pointer-events-none" />
              <input
                type="date"
                min={MGMER_START_DATE}
                value={startDate}
                onChange={(e) =>
                  setStartDate(
                    e.target.value && e.target.value < MGMER_START_DATE
                      ? MGMER_START_DATE
                      : e.target.value
                  )
                }
                title="Từ ngày (tối thiểu 01/01/2026)"
                className="w-full pl-8 pr-2 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs focus:bg-white focus:ring-2 focus:ring-blue-500 outline-none"
              />
            </div>
            <div className="relative">
              <Calendar className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-2.5 pointer-events-none" />
              <input
                type="date"
                min={MGMER_START_DATE}
                value={endDate}
                onChange={(e) => setEndDate(e.target.value)}
                title="Đến ngày"
                className="w-full pl-8 pr-2 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs focus:bg-white focus:ring-2 focus:ring-blue-500 outline-none"
              />
            </div>
          </div>
        </div>
      </div>

      {/* Main MGMER List Table */}
      <div className="bg-white rounded-2xl border border-slate-200/80 shadow-xs overflow-clip">
        <div className="overflow-x-auto">
          <table className="w-full min-w-[1020px] text-left text-xs">
            <thead className="bg-slate-50 border-b border-slate-200 text-slate-600 font-bold">
              <tr>
                <th className="p-3 w-12 text-center">STT</th>
                <th className="p-3">
                  <button
                    type="button"
                    onClick={() => toggleSort('code')}
                    className="inline-flex items-center gap-1 hover:text-slate-900"
                  >
                    <span>Số Phiếu MGMER</span>
                    {renderSortIcon('code')}
                  </button>
                </th>
                <th className="p-3">
                  <button
                    type="button"
                    onClick={() => toggleSort('date')}
                    className="inline-flex items-center gap-1 hover:text-slate-900"
                  >
                    <span>Ngày Lập</span>
                    {renderSortIcon('date')}
                  </button>
                </th>
                <th className="p-3">
                  <button
                    type="button"
                    onClick={() => toggleSort('pyc')}
                    className="inline-flex items-center gap-1 hover:text-slate-900"
                  >
                    <span>Số PYC Tham Chiếu</span>
                    {renderSortIcon('pyc')}
                  </button>
                </th>
                <th className="p-3">Hạng Mục / System</th>
                <th className="p-3">Phiếu Xuất Nguồn</th>
                <th className="p-3">Kho Dự Án</th>
                <th className="p-3 text-center">Số Dòng VT</th>
                <th className="p-3 text-right">Tổng SL</th>
                <th className={`p-3 text-center ${isAdmin ? 'w-32' : 'w-24'}`}>Thao Tác</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {pagedRecords.length === 0 ? (
                <tr>
                  <td colSpan={10} className="p-10 text-center">
                    <div className="max-w-md mx-auto space-y-2">
                      <FileCheck2 className="w-9 h-9 text-slate-300 mx-auto" />
                      <div className="font-bold text-slate-700 text-sm">
                        Chưa có phiếu MGMER nào phù hợp điều kiện
                      </div>
                      <p className="text-xs text-slate-500 leading-relaxed">
                        Hệ thống tự động tạo MGMER từ các phiếu xuất kho thuộc{' '}
                        <strong>Kho Dự án Long Phú 1</strong> có nhập <strong>Số PYC/PĐX</strong>{' '}
                        và ngày lập từ <strong>01/01/2026</strong> trở đi.
                      </p>
                    </div>
                  </td>
                </tr>
              ) : (
                pagedRecords.map((rec, idx) => {
                  const rowNum = (safeCurrentPage - 1) * pageSize + idx + 1;
                  return (
                    <tr
                      key={rec.id}
                      className="hover:bg-blue-50/40 transition-colors cursor-pointer"
                      onClick={() => handleOpenDetail(rec)}
                    >
                      <td className="p-3 text-center font-mono text-slate-400">
                        {rowNum.toLocaleString('vi-VN')}
                      </td>
                      <td className="p-3">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <span
                            className="font-mono font-bold text-rose-700"
                            data-user-content="true"
                          >
                            {rec.mgmerCode}
                          </span>
                          {rec.isEdited && (
                            <span
                              className="px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 border border-amber-200 text-[10px] font-semibold"
                              title={
                                rec.lastEditedBy
                                  ? `Đã chỉnh sửa bởi ${rec.lastEditedBy}`
                                  : 'Phiếu đã được Admin chỉnh sửa theo thực tế'
                              }
                            >
                              Đã sửa
                            </span>
                          )}
                        </div>
                        <div className="text-[11px] text-slate-400 truncate max-w-[230px]">
                          {rec.receivingParty}
                        </div>
                      </td>
                      <td className="p-3 font-mono text-slate-700 whitespace-nowrap">
                        {formatVoucherDateVi(rec.date)}
                      </td>
                      <td className="p-3 font-mono font-semibold text-blue-700" data-user-content="true">
                        {rec.referencePyc}
                      </td>
                      <td className="p-3 font-semibold text-slate-800" data-user-content="true">
                        {rec.system || '-'}
                      </td>
                      <td className="p-3">
                        <div className="flex flex-wrap gap-1">
                          {rec.sourceReceipts.slice(0, 3).map((sr) => (
                            <span
                              key={sr.id}
                              data-user-content="true"
                              className="inline-block px-2 py-0.5 rounded bg-slate-100 text-slate-700 font-mono text-[11px] font-medium"
                            >
                              {sr.issueCode}
                            </span>
                          ))}
                          {rec.sourceReceipts.length > 3 && (
                            <span className="text-[11px] text-slate-500 font-medium">
                              +{rec.sourceReceipts.length - 3}
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="p-3 text-slate-700 font-medium" data-user-content="true">
                        {rec.warehouseName}
                      </td>
                      <td className="p-3 text-center font-mono font-semibold text-slate-700">
                        {rec.items.length.toLocaleString('vi-VN')}
                      </td>
                      <td className="p-3 text-right font-mono font-bold text-slate-900 tabular-nums">
                        {rec.totalQuantity.toLocaleString('en-US', {
                          minimumFractionDigits: 2,
                          maximumFractionDigits: 2
                        })}
                      </td>
                      <td
                        className="p-2.5"
                        onClick={(e) => {
                          e.stopPropagation();
                        }}
                      >
                        <div className="flex items-center justify-center gap-1">
                          <button
                            type="button"
                            onClick={() => handleOpenDetail(rec)}
                            className="p-1.5 rounded-lg bg-blue-50 hover:bg-blue-100 text-blue-700 transition"
                            title="Xem chi tiết phiếu MGMER"
                          >
                            <Eye className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => setPrintingMgmer(rec)}
                            className="p-1.5 rounded-lg bg-rose-50 hover:bg-rose-100 text-rose-700 transition"
                            title="Xem & In MGMER khổ A4 ngang"
                          >
                            <Printer className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => exportMgmerToExcel(rec)}
                            className="p-1.5 rounded-lg bg-emerald-50 hover:bg-emerald-100 text-emerald-700 transition"
                            title="Xuất phiếu MGMER ra Excel"
                          >
                            <FileSpreadsheet className="w-3.5 h-3.5" />
                          </button>
                          {isAdmin && (
                            <button
                              type="button"
                              onClick={() => handleOpenEdit(rec)}
                              className="p-1.5 rounded-lg bg-amber-50 hover:bg-amber-100 text-amber-700 transition"
                              title="Chỉnh sửa phiếu MGMER theo thực tế (Admin)"
                            >
                              <Pencil className="w-3.5 h-3.5" />
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        <PaginationBar
          currentPage={safeCurrentPage}
          totalItems={filteredRecords.length}
          pageSize={pageSize}
          onPageChange={setCurrentPage}
          onPageSizeChange={(size) => {
            setPageSize(size);
            setCurrentPage(1);
          }}
          pageSizeOptions={[25, 50, 100]}
          itemLabel="phiếu MGMER"
          sticky
        />
      </div>

      {/* Modal Xem Chi Tiết Phiếu MGMER (Giao diện tương đồng tab Quản Lý Xuất Kho) */}
      {viewingMgmer && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 backdrop-blur-sm p-2 sm:p-4 overscroll-contain">
          <ModalGuard
            title={`Chi Tiết Phiếu MGMER: ${viewingMgmer.mgmerCode}`}
            onClose={() => setViewingMgmer(null)}
          />
          <div className="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-[92vw] 2xl:max-w-[1620px] max-h-[91dvh] flex flex-col overflow-hidden animate-in zoom-in-95">
            <div className="p-4 sm:p-5 border-b border-slate-100 bg-slate-50 space-y-3">
              <div className="flex items-start justify-between gap-3">
                <div className="flex items-center gap-2.5 min-w-0">
                  <div className="p-2 bg-rose-100 text-rose-700 rounded-xl shrink-0">
                    <Eye className="w-5 h-5" />
                  </div>
                  <div className="min-w-0">
                    <h3 className="font-bold text-slate-900 text-sm sm:text-base truncate">
                      Phiếu MGMER:{' '}
                      <span className="font-mono text-rose-700" data-user-content="true">
                        {viewingMgmer.mgmerCode}
                      </span>
                    </h3>
                    <p className="text-xs text-slate-500 line-clamp-1">
                      <span>Ngày:</span> <span>{formatVoucherDateVi(viewingMgmer.date)}</span> |{' '}
                      <span>Kho:</span>{' '}
                      <span data-user-content="true">{viewingMgmer.warehouseName}</span> |{' '}
                      <span>{viewingMgmer.items.length.toLocaleString('vi-VN')} mục hàng</span> |{' '}
                      <span>Tổng SL:</span>{' '}
                      <strong className="text-rose-700 font-mono">
                        {viewingMgmer.totalQuantity.toLocaleString('en-US', {
                          minimumFractionDigits: 2,
                          maximumFractionDigits: 2
                        })}
                      </strong>
                    </p>
                  </div>
                </div>
                <ModalCloseButton onClick={() => setViewingMgmer(null)} />
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => exportMgmerToExcel(viewingMgmer)}
                  className="flex items-center gap-1.5 px-3 py-1.5 h-[36px] bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg text-xs font-semibold transition whitespace-nowrap"
                >
                  <FileSpreadsheet className="w-4 h-4 shrink-0" />
                  <span>Xuất Excel</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const target = viewingMgmer;
                    setViewingMgmer(null);
                    setPrintingMgmer(target);
                  }}
                  className="flex items-center gap-1.5 px-3 py-1.5 h-[36px] bg-blue-600 hover:bg-blue-700 text-white rounded-lg text-xs font-semibold transition whitespace-nowrap"
                >
                  <Printer className="w-4 h-4 shrink-0" />
                  <span>Xem &amp; In MGMER (A4)</span>
                </button>
                {isAdmin && (
                  <button
                    type="button"
                    onClick={() => {
                      const target = viewingMgmer;
                      setViewingMgmer(null);
                      handleOpenEdit(target);
                    }}
                    className="flex items-center gap-1.5 px-3 py-1.5 h-[36px] bg-amber-600 hover:bg-amber-700 text-white rounded-lg text-xs font-semibold transition whitespace-nowrap"
                  >
                    <Pencil className="w-4 h-4 shrink-0" />
                    <span>Chỉnh Sửa Phiếu (Admin)</span>
                  </button>
                )}
                <div className="flex items-center gap-1.5 px-3 min-h-[36px] py-1 rounded-lg bg-emerald-50 border border-emerald-200/80 text-xs text-emerald-900">
                  <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                  <span>
                    {viewingMgmer.isEdited
                      ? `Đã hiệu chỉnh bởi ${viewingMgmer.lastEditedBy || 'Admin'} (gốc: ${viewingMgmer.sourceReceipts.length} phiếu xuất thuộc PYC ${viewingMgmer.referencePyc})`
                      : (
                        <>
                          Tự động tổng hợp từ {viewingMgmer.sourceReceipts.length} phiếu xuất kho thuộc PYC{' '}
                          <strong className="font-mono" data-user-content="true">
                            {viewingMgmer.referencePyc}
                          </strong>
                        </>
                      )}
                  </span>
                </div>
              </div>
            </div>

            <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain">
              <div className="p-4 sm:p-6 space-y-4">
                <div className="grid grid-cols-2 md:grid-cols-4 gap-3 text-xs bg-slate-50 p-3.5 sm:p-4 rounded-xl border border-slate-200">
                  <div>
                    <span className="text-slate-400 block">Số Phiếu MGMER:</span>
                    <span className="font-mono font-bold text-rose-700" data-user-content="true">
                      {viewingMgmer.mgmerCode}
                    </span>
                  </div>
                  <div>
                    <span className="text-slate-400 block">Tài liệu tham chiếu (PYC):</span>
                    <span className="font-mono font-bold text-blue-700" data-user-content="true">
                      {viewingMgmer.referencePyc}
                    </span>
                  </div>
                  <div>
                    <span className="text-slate-400 block">Hạng mục / System:</span>
                    <span className="font-bold text-slate-900" data-user-content="true">
                      {viewingMgmer.system || '-'}
                    </span>
                  </div>
                  <div>
                    <span className="text-slate-400 block">Kho Dự Án:</span>
                    <span className="font-semibold text-slate-900" data-user-content="true">
                      {viewingMgmer.warehouseName}
                    </span>
                  </div>
                  <div className="col-span-2">
                    <span className="text-slate-400 block">Đơn vị tiếp nhận / Receiving Party:</span>
                    <span className="font-semibold text-slate-900" data-user-content="true">
                      {viewingMgmer.receivingParty}
                    </span>
                  </div>
                  <div className="col-span-2">
                    <span className="text-slate-400 block">Phiếu Xuất Kho nguồn:</span>
                    <span className="font-mono font-semibold text-slate-800" data-user-content="true">
                      {viewingMgmer.sourceReceipts.map((s) => s.issueCode).join(', ')}
                    </span>
                  </div>
                </div>

                {/* Search within MGMER items */}
                <div className="relative">
                  <SmoothInput
                    type="text"
                    data-quick-search="modal"
                    value={detailSearch}
                    onValueChange={(val) => {
                      setDetailSearch(val);
                      setDetailPage(1);
                    }}
                    placeholder="Tìm nhanh Bản vẽ số, Mã vật tư, Diễn giải, Mã kiện hàng, Ghi chú..."
                    className="w-full pl-9 pr-4 py-2.5 sm:py-2 bg-slate-50 border border-slate-200 rounded-xl text-base sm:text-xs focus:bg-white focus:ring-2 focus:ring-blue-500 outline-none"
                  />
                  <Search className="w-4 h-4 text-slate-400 absolute left-3 top-3 sm:top-2.5" />
                </div>

                <div className="border border-slate-200 rounded-xl overflow-clip bg-white">
                  <div className="overflow-x-auto">
                    <table className="w-full min-w-[980px] text-left text-xs">
                      <thead className="bg-slate-100 text-slate-700 font-semibold border-b border-slate-200">
                        <tr>
                          <th className="p-2.5 w-12 text-center">STT</th>
                          <th className="p-2.5">Bản vẽ số (Drawing No)</th>
                          <th className="p-2.5">Mã Vật Tư (Material Code)</th>
                          <th className="p-2.5">Diễn Giải (Material Descriptions)</th>
                          <th className="p-2.5 text-center">Mã Kiện Hàng (Package No)</th>
                          <th className="p-2.5 text-center">Đơn Vị (Unit)</th>
                          <th className="p-2.5 text-right">Số Lượng (Quantity)</th>
                          <th className="p-2.5 text-center">Chất Lượng (Quality)</th>
                          <th className="p-2.5">Ghi Chú (Remark)</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {pagedDetailItems.length === 0 ? (
                          <tr>
                            <td colSpan={9} className="p-8 text-center text-slate-400">
                              Không tìm thấy mặt hàng phù hợp từ khóa.
                            </td>
                          </tr>
                        ) : (
                          pagedDetailItems.map((it, idx) => {
                            const globalIdx = (safeDetailPage - 1) * detailPageSize + idx;
                            return (
                              <tr key={it.id || globalIdx} className="hover:bg-slate-50">
                                <td className="p-2.5 text-center font-mono text-slate-400">
                                  {(globalIdx + 1).toLocaleString('vi-VN')}
                                </td>
                                <td className="p-2.5 font-mono text-slate-700" data-user-content="true">
                                  {it.drawingNo || '-'}
                                </td>
                                <td className="p-2.5 font-mono font-semibold text-blue-700" data-user-content="true">
                                  {it.materialCode || '-'}
                                </td>
                                <td className="p-2.5 font-medium text-slate-900" data-user-content="true">
                                  {it.materialName}
                                </td>
                                <td className="p-2.5 text-center font-mono font-semibold text-indigo-700" data-user-content="true">
                                  {it.packageNo || '-'}
                                </td>
                                <td className="p-2.5 text-center" data-user-content="true">
                                  {it.unit}
                                </td>
                                <td className="p-2.5 text-right font-bold font-mono text-slate-900 tabular-nums">
                                  {it.quantity.toLocaleString('en-US', {
                                    minimumFractionDigits: 2,
                                    maximumFractionDigits: 2
                                  })}
                                </td>
                                <td className="p-2.5 text-center text-slate-500">
                                  {it.quality || '-'}
                                </td>
                                <td className="p-2.5 text-[11px] text-slate-600" data-user-content="true">
                                  {it.remark || '-'}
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
              currentPage={safeDetailPage}
              totalItems={filteredDetailItems.length}
              pageSize={detailPageSize}
              onPageChange={setDetailPage}
              onPageSizeChange={(size) => {
                setDetailPageSize(size);
                setDetailPage(1);
              }}
              pageSizeOptions={[50, 100, 200]}
              itemLabel="mục hàng"
              className="shrink-0 bg-slate-50 border-t border-slate-200 shadow-[0_-4px_12px_-4px_rgba(15,23,42,0.08)]"
            />
          </div>
        </div>
      )}

      {/* Official A4 Landscape MGMER Print Modal */}
      <MgmerPrintModal
        isOpen={Boolean(printingMgmer)}
        onClose={() => setPrintingMgmer(null)}
        record={printingMgmer}
      />

      {/* Admin-Only MGMER Edit Modal */}
      {isAdmin && (
        <MgmerEditModal
          isOpen={Boolean(editingMgmer)}
          record={editingMgmer}
          isAdmin={isAdmin}
          editorName={currentUser?.fullName || currentUser?.username || 'Admin'}
          onClose={() => setEditingMgmer(null)}
          onSave={handleSaveMgmerOverride}
          onResetToOriginal={handleResetMgmerOverride}
        />
      )}
    </div>
  );
};
