import React, { useState, useEffect, useMemo, useDeferredValue, useRef } from 'react';
import { useAuth } from '../../context/AuthContext';
import { InboundReceipt, InboundItemDetail, Warehouse, User } from '../../types/inventory';
import { StorageService } from '../../services/storage';
import { SyncService } from '../../services/syncService';
import { ExcelImportModal } from '../common/ExcelImportModal';
import { ReceiptPrintModal } from '../common/ReceiptPrintModal';
import { ConfirmDeleteModal } from '../common/ConfirmDeleteModal';
import { PaginationBar } from '../common/PaginationBar';
import { ModalGuard, ModalCloseButton } from '../../context/ModalContext';
import { InboundFormModal } from './InboundFormModal';
import { numberToVietnameseMoneyWords } from '../../utils/vietnameseMoneyWords';
import {
  buildVoucherLastModifiedSummary,
  getCurrentUserIdentifier
} from '../../utils/voucherAudit';
import {
  downloadInboundTemplate,
  exportInboundReceiptToExcel,
  exportInboundReceiptsToExcel,
  formatExcelDate,
  formatVoucherDateVi
} from '../../services/excelService';
import {
  buildNormalizedSearchTerms,
  matchesSearchField,
  roundQty,
  sumInboundItems,
  buildDeterministicItemId,
  generateNextInboundVoucherCode,
  createInboundMaterialCodeResolver,
  getAuthorizedWarehouses,
  isWarehouseAuthorized
} from '../../utils/additiveMerge';
import {
  ArrowDownLeft,
  Plus,
  FileSpreadsheet,
  Download,
  Search,
  Calendar,
  Eye,
  Printer,
  Pencil,
  Trash2,
  CheckCircle2,
  AlertCircle,
  X,
  ArrowUpDown,
  ArrowUp,
  ArrowDown,
  ShieldAlert,
  Clock,
  Layers,
  Package,
  Scale
} from 'lucide-react';

export type ReceiptSortField =
  | 'date'
  | 'code'
  | 'deliverer'
  | 'warehouse'
  | 'quantity'
  | 'weight';
export type SortOrder = 'asc' | 'desc';

function summarizeReceiptStorageLocations(items: InboundItemDetail[]): string {
  if (!Array.isArray(items) || items.length === 0) return '';
  const seen = new Set<string>();
  for (let i = 0; i < items.length; i++) {
    const raw = (items[i]?.storageLocation || '').trim();
    if (!raw) continue;
    const parts = raw.split(/\s*\|\s*/);
    for (let j = 0; j < parts.length; j++) {
      const part = parts[j].trim();
      if (!part) continue;
      const upper = part.toUpperCase();
      if (upper === 'N/A' || upper === 'NA' || upper === '-' || upper === '--') continue;
      seen.add(part);
    }
  }
  return seen.size > 0 ? Array.from(seen).join(' | ') : '';
}

export interface InboundManagerProps {
  autoOpenCreateToken?: number;
  onAutoOpenCreateConsumed?: (token: number) => void;
  quickSearchSignal?: { query: string; token: number } | null;
}

export const InboundManager: React.FC<InboundManagerProps> = ({
  autoOpenCreateToken = 0,
  onAutoOpenCreateConsumed,
  quickSearchSignal = null
}) => {
  const { currentUser, isAdmin } = useAuth();
  const [receipts, setReceipts] = useState<InboundReceipt[]>([]);
  const [warehouses, setWarehouses] = useState<Warehouse[]>([]);
  const [users, setUsers] = useState<User[]>([]);

  // Search, Filters & Sorting
  const [searchTerm, setSearchTerm] = useState('');
  const deferredSearch = useDeferredValue(searchTerm);
  const [filterWarehouse, setFilterWarehouse] = useState('all');
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [sortField, setSortField] = useState<ReceiptSortField>('date');
  const [sortOrder, setSortOrder] = useState<SortOrder>('desc');

  // Pagination cho bảng danh sách phiếu
  const [currentPage, setCurrentPage] = useState(1);
  const [pageSize, setPageSize] = useState(50);

  // Modals
  const [isCreateModalOpen, setIsCreateModalOpen] = useState(false);
  const [editingReceipt, setEditingReceipt] = useState<InboundReceipt | null>(null);
  const [isExcelModalOpen, setIsExcelModalOpen] = useState(false);
  const [selectedReceiptForPrint, setSelectedReceiptForPrint] = useState<InboundReceipt | null>(null);
  const [viewingReceipt, setViewingReceipt] = useState<InboundReceipt | null>(null);
  const [detailSearch, setDetailSearch] = useState('');
  const deferredDetailSearch = useDeferredValue(detailSearch);
  const [detailPage, setDetailPage] = useState(1);
  const [detailPageSize, setDetailPageSize] = useState(100);

  const [receiptToDelete, setReceiptToDelete] = useState<InboundReceipt | null>(null);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [isDeleteSelectedModalOpen, setIsDeleteSelectedModalOpen] = useState(false);
  const [toast, setToast] = useState<{ message: string; type: 'success' | 'error' } | null>(null);

  const showToast = (message: string, type: 'success' | 'error' = 'success') => {
    setToast({ message, type });
    setTimeout(() => setToast(null), 3500);
  };

  const loadData = () => {
    setReceipts(StorageService.getInboundReceipts());
    setWarehouses(StorageService.getWarehouses());
    setUsers(StorageService.getUsers());
  };

  useEffect(() => {
    loadData();
    return StorageService.subscribe(loadData);
  }, []);

  const authorizedWarehouses = useMemo(
    () => getAuthorizedWarehouses(warehouses, currentUser),
    [warehouses, currentUser]
  );

  const authorizedReceipts = useMemo(
    () =>
      isAdmin
        ? receipts
        : receipts.filter((r) =>
            isWarehouseAuthorized(r.warehouseId, r.warehouseName, warehouses, currentUser)
          ),
    [receipts, warehouses, currentUser, isAdmin]
  );

  useEffect(() => {
    if (
      !isAdmin &&
      filterWarehouse !== 'all' &&
      !authorizedWarehouses.some((w) => w.id === filterWarehouse)
    ) {
      setFilterWarehouse('all');
    }
  }, [isAdmin, authorizedWarehouses, filterWarehouse]);

  useEffect(() => {
    setCurrentPage(1);
  }, [deferredSearch, filterWarehouse, startDate, endDate, sortField, sortOrder]);

  // Đồng bộ làm sạch danh sách checkbox nếu có phiếu vừa bị xóa hoặc đổi quyền user
  useEffect(() => {
    if (!isAdmin) {
      setSelectedIds((prev) => (prev.size > 0 ? new Set() : prev));
      return;
    }
    setSelectedIds((prev) => {
      if (prev.size === 0) return prev;
      const validIds = new Set(receipts.map((r) => r.id));
      let changed = false;
      const next = new Set<string>();
      prev.forEach((id) => {
        if (validIds.has(id)) {
          next.add(id);
        } else {
          changed = true;
        }
      });
      return changed ? next : prev;
    });
  }, [receipts, isAdmin]);

  const openCreateModalRef = useRef<() => void>(() => {});
  const lastAutoOpenTokenRef = useRef<number>(0);
  const lastQuickSearchTokenRef = useRef<number>(0);

  const openCreateModal = () => {
    const whList = StorageService.getWarehouses();
    const allowedWhList = getAuthorizedWarehouses(whList, currentUser);
    if (!isAdmin && allowedWhList.length === 0) {
      showToast('Tài khoản của bạn chưa được Admin phân quyền thao tác trên kho bãi nào.', 'error');
      return;
    }
    setEditingReceipt(null);
    setIsCreateModalOpen(true);
  };
  openCreateModalRef.current = openCreateModal;

  useEffect(() => {
    if (autoOpenCreateToken > 0 && autoOpenCreateToken !== lastAutoOpenTokenRef.current) {
      lastAutoOpenTokenRef.current = autoOpenCreateToken;
      onAutoOpenCreateConsumed?.(autoOpenCreateToken);
      if (!isCreateModalOpen) {
        openCreateModalRef.current();
      }
    }
  }, [autoOpenCreateToken, isCreateModalOpen, onAutoOpenCreateConsumed]);

  useEffect(() => {
    if (quickSearchSignal && quickSearchSignal.token !== lastQuickSearchTokenRef.current) {
      lastQuickSearchTokenRef.current = quickSearchSignal.token;
      setSearchTerm(quickSearchSignal.query);
      setCurrentPage(1);
    }
  }, [quickSearchSignal]);

  const openEditModal = (rcp: InboundReceipt) => {
    if (!isAdmin) {
      showToast('Chỉ tài khoản Quản trị viên (Admin) mới có quyền sửa phiếu nhập kho.', 'error');
      return;
    }
    setEditingReceipt(rcp);
    setIsCreateModalOpen(true);
  };

  const handleExportReceiptExcel = (rcp: InboundReceipt) => {
    try {
      exportInboundReceiptToExcel(rcp);
      showToast(`Đã xuất file Excel cho phiếu nhập "${rcp.receiptCode}"!`);
    } catch (err) {
      console.error('Export Inbound Excel error:', err);
      showToast('Không thể xuất file Excel. Vui lòng thử lại.', 'error');
    }
  };

  const handleExportAllInboundExcel = () => {
    const selectedFiltered =
      selectedIds.size > 0 ? filteredReceipts.filter((r) => selectedIds.has(r.id)) : [];
    const targetReceipts =
      selectedIds.size > 0
        ? selectedFiltered.length > 0
          ? selectedFiltered
          : receipts.filter((r) => selectedIds.has(r.id))
        : filteredReceipts;

    if (targetReceipts.length === 0) {
      showToast('Không có dữ liệu phiếu nhập kho để xuất ra Excel.', 'error');
      return;
    }

    try {
      const { receiptCount, itemCount } = exportInboundReceiptsToExcel(targetReceipts);
      showToast(
        `Đã export ${receiptCount.toLocaleString('vi-VN')} phiếu nhập kho (${itemCount.toLocaleString('vi-VN')} dòng vật tư) ra file Excel!`
      );
    } catch (err) {
      console.error('Export all Inbound Excel error:', err);
      showToast('Không thể xuất file Excel danh sách phiếu nhập kho.', 'error');
    }
  };



  // Xử lý import từ file Excel tối ưu O(N) cho trên 100.000 dòng
  const handleExcelImportSuccess = async (
    importedItems: Partial<InboundItemDetail>[],
    defaultWhId?: string
  ) => {
    if (importedItems.length === 0) return;

    const allWh = StorageService.getWarehouses();
    const scopedWhList = getAuthorizedWarehouses(allWh, currentUser);
    if (!isAdmin && scopedWhList.length === 0) {
      showToast('Tài khoản của bạn chưa được Admin phân quyền thao tác trên kho bãi nào.', 'error');
      return;
    }

    const fallbackWh: Warehouse = scopedWhList[0] || {
      id: 'wh-01',
      name: 'Kho Tổng Trung Tâm',
      code: 'WH-01',
      location: 'Khu dự án',
      type: 'covered',
      status: 'active',
      createdAt: new Date().toISOString()
    };

    const selectedDefaultWh =
      defaultWhId && defaultWhId !== 'auto'
        ? scopedWhList.find((w) => w.id === defaultWhId) || fallbackWh
        : fallbackWh;

    const whResolveCache = new Map<string, Warehouse>();
    let unauthorizedWarehouseName: string | null = null;
    const resolveWarehouse = (itemWhName?: string): Warehouse => {
      if (!itemWhName) return selectedDefaultWh;
      const trimmed = itemWhName.trim().toLowerCase();
      if (!trimmed) return selectedDefaultWh;

      const cached = whResolveCache.get(trimmed);
      if (cached) return cached;

      const matchedAllowed = scopedWhList.find((w) => {
        const wName = w.name.toLowerCase();
        const wCode = w.code.toLowerCase();
        return (
          wName === trimmed ||
          wCode === trimmed ||
          wName.includes(trimmed) ||
          trimmed.includes(wName)
        );
      });

      if (!matchedAllowed && !isAdmin) {
        const matchesOtherWh = allWh.find((w) => {
          const wName = w.name.toLowerCase();
          const wCode = w.code.toLowerCase();
          return (
            wName === trimmed ||
            wCode === trimmed ||
            wName.includes(trimmed) ||
            trimmed.includes(wName)
          );
        });
        if (matchesOtherWh) {
          unauthorizedWarehouseName = matchesOtherWh.name;
        }
      }

      const matched = matchedAllowed || selectedDefaultWh;
      whResolveCache.set(trimmed, matched);
      return matched;
    };

    const groups = new Map<
      string,
      {
        warehouse: Warehouse;
        receiptCode?: string;
        receiptDate?: string;
        inboundType?: 'new' | 'return';
        departmentName?: string;
        delivererName?: string;
        contractNo?: string;
        requestNo?: string;
        notes?: string;
        driverVehicleNo?: string;
        items: Partial<InboundItemDetail>[];
      }
    >();

    for (let i = 0; i < importedItems.length; i++) {
      const item = importedItems[i] as any;
      const wh = resolveWarehouse(item.warehouseName);
      if (unauthorizedWarehouseName) {
        showToast(
          `Bạn không có quyền import phiếu nhập vào kho "${unauthorizedWarehouseName}". Vui lòng kiểm tra lại file Excel hoặc liên hệ Admin.`,
          'error'
        );
        return;
      }
      const rawCode = (item.receiptCode || '').trim();
      const customCode = rawCode || (item.packingListNo && item.packingListNo !== 'PL-CHUA-RO' ? `PNK-${item.packingListNo.trim()}` : '');
      const rowType: 'new' | 'return' = item.inboundType === 'return' ? 'return' : 'new';
      const groupKey = rawCode
        ? `RECEIPT_${rawCode.toUpperCase()}`
        : `${wh.id}__${rowType}__${customCode || 'AUTO'}`;

      let currentGroup = groups.get(groupKey);
      if (!currentGroup) {
        currentGroup = {
          warehouse: wh,
          receiptCode: rawCode || customCode,
          receiptDate: item.receiptDate,
          inboundType: item.inboundType === 'return' ? 'return' : item.inboundType === 'new' ? 'new' : undefined,
          departmentName: item.departmentName,
          delivererName: item.delivererName,
          contractNo: item.contractNo,
          requestNo: item.requestNo,
          notes: item.receiptNotes,
          driverVehicleNo: item.driverVehicleNo,
          items: []
        };
        groups.set(groupKey, currentGroup);
      } else {
        if (!currentGroup.receiptDate && item.receiptDate) currentGroup.receiptDate = item.receiptDate;
        if (item.inboundType === 'return') {
          currentGroup.inboundType = 'return';
        } else if (!currentGroup.inboundType && item.inboundType) {
          currentGroup.inboundType = item.inboundType;
        }
        if (!currentGroup.departmentName && item.departmentName) currentGroup.departmentName = item.departmentName;
        if (!currentGroup.delivererName && item.delivererName) currentGroup.delivererName = item.delivererName;
        if (!currentGroup.contractNo && item.contractNo) currentGroup.contractNo = item.contractNo;
        if (!currentGroup.requestNo && item.requestNo) currentGroup.requestNo = item.requestNo;
        if (!currentGroup.notes && item.receiptNotes) currentGroup.notes = item.receiptNotes;
        if (!currentGroup.driverVehicleNo && item.driverVehicleNo) currentGroup.driverVehicleNo = item.driverVehicleNo;
      }
      currentGroup.items.push(item);
    }

    const todayIso = new Date().toISOString();
    const todayDate = todayIso.slice(0, 10);
    const baseTs = Date.now();
    const batchSalt = Math.random().toString(36).slice(2, 6);
    const userFullName = currentUser?.fullName || 'Võ Dương Phú';
    let createdCount = 0;
    const existingForAutoNumber = StorageService.getInboundReceipts();
    const materialCodeResolver = createInboundMaterialCodeResolver({
      materials: StorageService.getMaterials(),
      inbounds: existingForAutoNumber,
      outbounds: StorageService.getOutboundReceipts(),
      osd: StorageService.getOsdReceipts(),
      extraItems: importedItems
    });
    const newReceipts: InboundReceipt[] = [];

    groups.forEach(
      ({
        warehouse: targetWh,
        receiptCode: customRcpCode,
        receiptDate: customRcpDate,
        inboundType: customInboundType,
        departmentName: customDept,
        delivererName: customDeliverer,
        contractNo: customContract,
        requestNo: customReqNo,
        notes: customNotes,
        driverVehicleNo: customVehicle,
        items: whItems
      }) => {
        const first = whItems[0] as any;
        const normalizedGroupDate = formatExcelDate(customRcpDate) || todayDate;
        const generatedCode = customRcpCode?.trim()
          ? customRcpCode.trim()
          : generateNextInboundVoucherCode(
              [...newReceipts, ...existingForAutoNumber],
              normalizedGroupDate,
              targetWh
            );

        const len = whItems.length;
        const fullItems: InboundItemDetail[] = new Array(len);
        const occurrenceMap = new Map<string, number>();

        for (let idx = 0; idx < len; idx++) {
          const item = whItems[idx] as any;
          const qty = Math.max(0, roundQty(item.quantity));
          const weight = Math.max(0, Math.round((Number(item.weightKg) || 0) * 100) / 100);
          const uPrice = Math.max(0, Number(item.unitPrice) || 0);
          const tPrice =
            Number(item.totalPrice) > 0
              ? Math.round(Number(item.totalPrice) * 100) / 100
              : Math.round(qty * uPrice * 100) / 100;
          const batchVal = String(item.batchCode || '').trim();
          const pkgNo = String(item.packageNo || '').trim();
          const matCode = materialCodeResolver.resolve(
            item.materialCode,
            item.materialName,
            item.category,
            targetWh
          );
          const plNo = String(item.packingListNo || first?.packingListNo || 'PL-EXCEL-01').trim();
          const dwgNo = String(item.drawingNo || 'N/A').trim();

          const sigSeed = `${matCode}|${batchVal}|${plNo}|${pkgNo}|${dwgNo}|${qty}|${weight}`;
          const occ = (occurrenceMap.get(sigSeed) || 0) + 1;
          occurrenceMap.set(sigSeed, occ);

          fullItems[idx] = {
            id: buildDeterministicItemId('in', generatedCode, sigSeed, occ),
            materialCode: matCode,
            materialName: item.materialName || 'Vật tư nhập Excel',
            unit: item.unit || 'Ống',
            batchCode: batchVal,
            packingListNo: plNo,
            shipment: item.shipment || first?.shipment || 'SHP-EXCEL',
            packageNo: pkgNo,
            packageName: item.packageName || (pkgNo ? `Kiện ${pkgNo}` : ''),
            category: item.category || 'Hạng mục dự án',
            drawingNo: dwgNo,
            manufacturer: item.manufacturer || first?.manufacturer || 'N/A',
            supplier: item.supplier || first?.supplier || 'N/A',
            weightKg: weight,
            quantity: qty,
            unitPrice: uPrice,
            totalPrice: tPrice,
            storageLocation: String(item.storageLocation || '').trim(),
            warehouseName: targetWh.name,
            conditionNote: item.conditionNote || '',
            note: item.note ?? item.conditionNote ?? ''
          };
        }

        const sums = sumInboundItems(fullItems);
        const normalizedRcpDate = formatExcelDate(customRcpDate) || todayDate;

        const effectiveSupplier =
          first.supplier && first.supplier !== 'Đang cập nhật' ? first.supplier : '';
        const effectiveDeliverer =
          customDeliverer || first.delivererName || effectiveSupplier || '';

        newReceipts.push({
          id: `in-rcp-${baseTs}-${batchSalt}-${createdCount}`,
          receiptCode: generatedCode,
          receiptDate: normalizedRcpDate,
          warehouseId: targetWh.id,
          warehouseName: targetWh.name,
          departmentName: customDept || '',
          contractNo: customContract || '',
          requestNo: customReqNo || '',
          inboundType: customInboundType === 'return' ? 'return' : 'new',
          supplier: effectiveSupplier || effectiveDeliverer || 'Theo phiếu nhập',
          manufacturer: first.manufacturer && first.manufacturer !== 'Đang cập nhật' ? first.manufacturer : '',
          shipment: first.shipment || 'SHP-EXCEL',
          packingListNo: first.packingListNo || 'PL-EXCEL',
          delivererName: effectiveDeliverer,
          receiverName: userFullName,
          driverVehicleNo: customVehicle || first.driverVehicleNo || '',
          notes: customNotes || '',
          items: fullItems,
          packageCount: sums.packageCount,
          totalQuantity: sums.totalQuantity,
          totalWeightKg: sums.totalWeightKg,
          totalAmount: sums.totalAmount,
          amountInWords:
            sums.totalAmount > 0 ? numberToVietnameseMoneyWords(sums.totalAmount) : '',
          createdAt: todayIso,
          createdBy: getCurrentUserIdentifier(currentUser) || userFullName
        });
        createdCount++;
      }
    );

    const result = StorageService.addInboundReceipts(newReceipts);

    setSearchTerm('');
    setFilterWarehouse('all');
    setStartDate('');
    setEndDate('');
    setCurrentPage(1);

    loadData();
    showToast(
      `Đã import thành công ${newReceipts.length.toLocaleString('vi-VN')} phiếu nhập kho (${importedItems.length.toLocaleString('vi-VN')} mục hàng)! Tự động cập nhật ${result.newMaterialsCount.toLocaleString('vi-VN')} vật tư mới.`
    );
    void SyncService.syncNow();
  };



  const handleDeleteReceipt = (rcp: InboundReceipt) => {
    if (!isAdmin) {
      showToast('Chỉ tài khoản Quản trị viên (Admin) mới có quyền xóa phiếu nhập kho.', 'error');
      return;
    }
    setReceiptToDelete(rcp);
  };

  const confirmDeleteInbound = () => {
    if (!receiptToDelete) return;
    const targetId = receiptToDelete.id;
    const targetCode = receiptToDelete.receiptCode;

    StorageService.deleteInboundReceipt(targetId);
    setReceipts((prev) => prev.filter((r) => r.id !== targetId));
    setSelectedIds((prev) => {
      if (!prev.has(targetId)) return prev;
      const next = new Set(prev);
      next.delete(targetId);
      return next;
    });
    loadData();
    showToast(`Đã xóa phiếu nhập "${targetCode}" thành công!`);
    setReceiptToDelete(null);

    if (viewingReceipt?.id === targetId) {
      setViewingReceipt(null);
    }
  };

  const confirmDeleteSelectedInbound = () => {
    if (!isAdmin || selectedIds.size === 0) return;
    const idsToDelete = Array.from(selectedIds);
    const deletedCount = StorageService.deleteInboundReceipts(idsToDelete);

    if (viewingReceipt && selectedIds.has(viewingReceipt.id)) {
      setViewingReceipt(null);
    }

    setSelectedIds(new Set());
    setIsDeleteSelectedModalOpen(false);
    loadData();
    showToast(
      `Đã xóa thành công ${deletedCount.toLocaleString('vi-VN')} phiếu nhập kho đã chọn!`
    );
  };

  const openDetailModal = (rcp: InboundReceipt) => {
    setDetailSearch('');
    setDetailPage(1);
    setViewingReceipt(rcp);
  };

  // Lọc danh sách phiếu tối ưu O(N) — đồng bộ chuẩn hóa tìm kiếm với Báo cáo Nhập - Xuất - Tồn
  const filteredReceipts = useMemo(() => {
    const searchTerms = buildNormalizedSearchTerms(deferredSearch);
    const checkWh = filterWarehouse !== 'all';

    const filtered =
      !searchTerms && !checkWh && !startDate && !endDate
        ? authorizedReceipts
        : authorizedReceipts.filter((r) => {
            if (checkWh && r.warehouseId !== filterWarehouse) return false;
            const normDate = formatExcelDate(r.receiptDate);
            if (startDate && normDate < startDate) return false;
            if (endDate && normDate > endDate) return false;

            if (searchTerms) {
              const headerMatch =
                matchesSearchField(r.receiptCode, searchTerms) ||
                matchesSearchField(r.delivererName, searchTerms) ||
                matchesSearchField(r.contractNo, searchTerms) ||
                matchesSearchField(r.requestNo, searchTerms) ||
                matchesSearchField(r.departmentName, searchTerms) ||
                matchesSearchField(r.category, searchTerms) ||
                matchesSearchField(r.notes, searchTerms) ||
                matchesSearchField(r.packingListNo, searchTerms) ||
                matchesSearchField(r.shipment, searchTerms) ||
                matchesSearchField(r.supplier, searchTerms) ||
                matchesSearchField(r.manufacturer, searchTerms) ||
                matchesSearchField(r.warehouseName, searchTerms);

              if (headerMatch) return true;

              const items = r.items || [];
              for (let i = 0; i < items.length; i++) {
                const it = items[i];
                if (
                  matchesSearchField(it.materialName, searchTerms) ||
                  matchesSearchField(it.materialCode, searchTerms) ||
                  matchesSearchField(it.batchCode, searchTerms) ||
                  matchesSearchField(it.packingListNo, searchTerms) ||
                  matchesSearchField(it.shipment, searchTerms) ||
                  matchesSearchField(it.packageNo, searchTerms) ||
                  matchesSearchField(it.packageName, searchTerms) ||
                  matchesSearchField(it.drawingNo, searchTerms) ||
                  matchesSearchField(it.category, searchTerms) ||
                  matchesSearchField(it.manufacturer, searchTerms) ||
                  matchesSearchField(it.supplier, searchTerms) ||
                  matchesSearchField(it.storageLocation, searchTerms)
                ) {
                  return true;
                }
              }
              return false;
            }

            return true;
          });

    const sorted = [...filtered];
    sorted.sort((a, b) => {
      let cmp = 0;
      if (sortField === 'date') {
        const dateA = formatExcelDate(a.receiptDate) || a.receiptDate || '';
        const dateB = formatExcelDate(b.receiptDate) || b.receiptDate || '';
        cmp = dateA.localeCompare(dateB);
        if (cmp === 0) {
          cmp = (a.receiptCode || '').localeCompare(b.receiptCode || '', 'vi', { numeric: true });
        }
      } else if (sortField === 'code') {
        cmp = (a.receiptCode || '').localeCompare(b.receiptCode || '', 'vi', { numeric: true });
        if (cmp === 0) {
          const dateA = formatExcelDate(a.receiptDate) || a.receiptDate || '';
          const dateB = formatExcelDate(b.receiptDate) || b.receiptDate || '';
          cmp = dateA.localeCompare(dateB);
        }
      } else if (sortField === 'deliverer') {
        const delA = (
          a.delivererName && a.delivererName !== 'Nhập từ File Excel tự động'
            ? a.delivererName
            : a.supplier || ''
        ).trim();
        const delB = (
          b.delivererName && b.delivererName !== 'Nhập từ File Excel tự động'
            ? b.delivererName
            : b.supplier || ''
        ).trim();
        cmp = delA.localeCompare(delB, 'vi');
      } else if (sortField === 'warehouse') {
        cmp = (a.warehouseName || '').localeCompare(b.warehouseName || '', 'vi');
      } else if (sortField === 'quantity') {
        cmp = sumInboundItems(a.items).totalQuantity - sumInboundItems(b.items).totalQuantity;
      } else if (sortField === 'weight') {
        cmp = sumInboundItems(a.items).totalWeightKg - sumInboundItems(b.items).totalWeightKg;
      }
      return sortOrder === 'asc' ? cmp : -cmp;
    });

    return sorted;
  }, [authorizedReceipts, deferredSearch, filterWarehouse, startDate, endDate, sortField, sortOrder]);

  const totalPages = Math.max(1, Math.ceil(filteredReceipts.length / pageSize));
  const safeCurrentPage = Math.min(currentPage, totalPages);

  const pagedReceipts = useMemo(() => {
    const start = (safeCurrentPage - 1) * pageSize;
    return filteredReceipts.slice(start, start + pageSize);
  }, [filteredReceipts, safeCurrentPage, pageSize]);

  const kpiSummary = useMemo(() => {
    let itemLines = 0;
    let totalQty = 0;
    let totalWeightKg = 0;
    for (let i = 0; i < filteredReceipts.length; i++) {
      const r = filteredReceipts[i];
      itemLines += r.items.length;
      const sums = sumInboundItems(r.items);
      totalQty += sums.totalQuantity;
      totalWeightKg += sums.totalWeightKg;
    }
    return {
      receiptCount: filteredReceipts.length,
      itemLines,
      totalQty: roundQty(totalQty),
      totalWeightKg: Math.round(totalWeightKg * 100) / 100
    };
  }, [filteredReceipts]);

  const toggleSort = (field: ReceiptSortField) => {
    if (sortField === field) {
      setSortOrder((prev) => (prev === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortField(field);
      setSortOrder('desc');
    }
  };

  const renderSortIcon = (field: ReceiptSortField) => {
    if (sortField !== field) return <ArrowUpDown className="w-3.5 h-3.5 text-slate-400 shrink-0" />;
    return sortOrder === 'asc' ? (
      <ArrowUp className="w-3.5 h-3.5 text-blue-600 shrink-0" />
    ) : (
      <ArrowDown className="w-3.5 h-3.5 text-blue-600 shrink-0" />
    );
  };

  // Thao tác chọn checkbox xóa nhiều phiếu nhập (chỉ dành cho Admin, O(pageSize) trên mỗi trang)
  const toggleSelectReceipt = (id: string) => {
    if (!isAdmin) return;
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  };

  const isAllPageSelected =
    isAdmin && pagedReceipts.length > 0 && pagedReceipts.every((r) => selectedIds.has(r.id));
  const isSomePageSelected =
    isAdmin && pagedReceipts.some((r) => selectedIds.has(r.id)) && !isAllPageSelected;

  const toggleSelectCurrentPage = () => {
    if (!isAdmin) return;
    if (isAllPageSelected) {
      setSelectedIds((prev) => {
        const next = new Set(prev);
        for (let i = 0; i < pagedReceipts.length; i++) {
          next.delete(pagedReceipts[i].id);
        }
        return next;
      });
    } else {
      setSelectedIds((prev) => {
        const next = new Set(prev);
        for (let i = 0; i < pagedReceipts.length; i++) {
          next.add(pagedReceipts[i].id);
        }
        return next;
      });
    }
  };

  const selectAllFiltered = () => {
    if (!isAdmin) return;
    setSelectedIds((prev) => {
      const next = new Set(prev);
      for (let i = 0; i < filteredReceipts.length; i++) {
        next.add(filteredReceipts[i].id);
      }
      return next;
    });
  };

  const selectAllTotal = () => {
    if (!isAdmin) return;
    setSelectedIds(new Set(receipts.map((r) => r.id)));
  };

  const clearSelection = () => {
    setSelectedIds(new Set());
  };

  const selectedReceiptsSummary = useMemo(() => {
    if (selectedIds.size === 0) return '';
    const sampleCodes: string[] = [];
    for (let i = 0; i < receipts.length; i++) {
      if (selectedIds.has(receipts[i].id)) {
        sampleCodes.push(receipts[i].receiptCode);
        if (sampleCodes.length >= 4) break;
      }
    }
    const extra = selectedIds.size - sampleCodes.length;
    if (extra > 0) {
      return `${sampleCodes.join(', ')} và ${extra.toLocaleString('vi-VN')} phiếu nhập khác`;
    }
    return sampleCodes.join(', ');
  }, [receipts, selectedIds]);

  const filteredDetailItems = useMemo(() => {
    if (!viewingReceipt) return [];
    const searchTerms = buildNormalizedSearchTerms(deferredDetailSearch);
    if (!searchTerms) return viewingReceipt.items;
    return viewingReceipt.items.filter(
      (it) =>
        matchesSearchField(it.materialName, searchTerms) ||
        matchesSearchField(it.materialCode, searchTerms) ||
        matchesSearchField(it.batchCode, searchTerms) ||
        matchesSearchField(it.packageNo, searchTerms) ||
        matchesSearchField(it.packageName, searchTerms) ||
        matchesSearchField(it.packingListNo, searchTerms) ||
        matchesSearchField(it.shipment, searchTerms) ||
        matchesSearchField(it.drawingNo, searchTerms) ||
        matchesSearchField(it.category, searchTerms) ||
        matchesSearchField(it.manufacturer, searchTerms) ||
        matchesSearchField(it.supplier, searchTerms) ||
        matchesSearchField(it.storageLocation, searchTerms)
    );
  }, [viewingReceipt, deferredDetailSearch]);

  const pagedDetailItems = useMemo(() => {
    const start = (detailPage - 1) * detailPageSize;
    return filteredDetailItems.slice(start, start + detailPageSize);
  }, [filteredDetailItems, detailPage, detailPageSize]);

  const detailTotals = useMemo(
    () => sumInboundItems(filteredDetailItems),
    [filteredDetailItems]
  );

  const viewingReceiptTotals = useMemo(
    () =>
      viewingReceipt
        ? sumInboundItems(viewingReceipt.items)
        : { totalQuantity: 0, totalWeightKg: 0, totalAmount: 0, packageCount: 0 },
    [viewingReceipt]
  );

  const viewingReceiptAudit = useMemo(() => {
    if (!viewingReceipt) return null;
    return buildVoucherLastModifiedSummary({
      lastEditedBy: viewingReceipt.lastEditedBy,
      lastEditedAt: viewingReceipt.lastEditedAt,
      createdBy: viewingReceipt.createdBy,
      createdAt: viewingReceipt.createdAt,
      updatedAt: viewingReceipt.updatedAt,
      users
    });
  }, [viewingReceipt, users]);



  return (
    <div className="space-y-4 sm:space-y-5">
      {/* Toast */}
      {toast && (
        <div
          className={`fixed bottom-4 right-4 z-[80] max-w-md px-4 py-3 rounded-xl shadow-lg border text-xs font-semibold flex items-center gap-2 animate-in fade-in slide-in-from-bottom-2 ${
            toast.type === 'success'
              ? 'bg-emerald-600 text-white border-emerald-500'
              : 'bg-rose-600 text-white border-rose-500'
          }`}
        >
          {toast.type === 'success' ? (
            <CheckCircle2 className="w-4 h-4 shrink-0" />
          ) : (
            <AlertCircle className="w-4 h-4 shrink-0" />
          )}
          <span>{toast.message}</span>
          <button
            type="button"
            onClick={() => setToast(null)}
            className="ml-1 opacity-80 hover:opacity-100"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Header Banner (Đồng bộ MGMER) */}
      <div className="bg-white rounded-2xl border border-slate-200/80 shadow-xs p-4 sm:p-5">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          <div className="flex items-start gap-3">
            <div className="w-11 h-11 rounded-2xl bg-gradient-to-br from-emerald-600 to-teal-700 text-white flex items-center justify-center shadow-sm shrink-0">
              <ArrowDownLeft className="w-5 h-5" />
            </div>
            <div>
              <h1 className="text-base sm:text-lg font-extrabold text-slate-900 tracking-tight">
                Quản Lý Phiếu Nhập Kho (QN-OPR-PR11-FM05.01)
              </h1>
              <p className="text-xs text-slate-500 mt-0.5 leading-relaxed">
                Lập &amp; in Phiếu Nhập Kho chuẩn PTSC Quảng Ngãi QLVT theo Mã vật tư, Mã lô, Số lượng, Khối lượng (Kg), Đơn vị giao hàng &amp; Hợp đồng.
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {isAdmin && selectedIds.size > 0 && (
              <button
                type="button"
                onClick={() => setIsDeleteSelectedModalOpen(true)}
                className="flex items-center gap-1.5 px-3 py-2 rounded-xl bg-rose-600 hover:bg-rose-700 text-white text-xs font-semibold shadow-xs transition whitespace-nowrap"
                title="Xóa các phiếu nhập kho đã đánh dấu chọn"
              >
                <Trash2 className="w-4 h-4 shrink-0" />
                <span>Xóa Đã Chọn ({selectedIds.size.toLocaleString('vi-VN')})</span>
              </button>
            )}

            <button
              type="button"
              onClick={downloadInboundTemplate}
              title="Tải tệp Excel mẫu chuẩn để chuẩn bị nhập kho"
              className="flex items-center gap-1.5 px-3 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-semibold transition whitespace-nowrap"
            >
              <Download className="w-4 h-4 text-slate-500 shrink-0" />
              <span>Mẫu Excel</span>
            </button>

            <button
              type="button"
              onClick={handleExportAllInboundExcel}
              title="Xuất danh sách phiếu nhập kho ra file Excel"
              className="flex items-center gap-1.5 px-3 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold shadow-xs transition whitespace-nowrap"
            >
              <FileSpreadsheet className="w-4 h-4 shrink-0" />
              <span>Xuất Excel</span>
            </button>

            <button
              type="button"
              onClick={() => {
                if (!isAdmin && authorizedWarehouses.length === 0) {
                  showToast('Tài khoản của bạn chưa được Admin phân quyền thao tác trên kho bãi nào.', 'error');
                  return;
                }
                setIsExcelModalOpen(true);
              }}
              className="flex items-center gap-1.5 px-3 py-2 rounded-xl bg-white hover:bg-emerald-50 text-emerald-700 border border-emerald-200 text-xs font-semibold shadow-xs transition whitespace-nowrap"
            >
              <FileSpreadsheet className="w-4 h-4 shrink-0" />
              <span>Import Excel</span>
            </button>

            <button
              type="button"
              onClick={openCreateModal}
              title="Lập Phiếu Nhập Kho Mới (Ctrl+Space)"
              className="flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold shadow-xs transition whitespace-nowrap"
            >
              <Plus className="w-4 h-4 shrink-0" />
              <span>Lập Phiếu Nhập</span>
              <kbd className="hidden sm:inline-flex items-center px-1.5 py-0.5 ml-0.5 rounded bg-blue-700/80 border border-blue-400/50 text-[10px] font-mono text-blue-100 leading-none">
                Ctrl+Space
              </kbd>
            </button>
          </div>
        </div>
      </div>

      {!isAdmin && authorizedWarehouses.length === 0 && (
        <div className="bg-amber-50 border border-amber-300 rounded-2xl p-4 flex items-start gap-3 text-xs text-amber-950 shadow-xs">
          <ShieldAlert className="w-5 h-5 text-amber-600 shrink-0 mt-0.5" />
          <div>
            <div className="font-bold text-sm text-amber-900">
              {warehouses.length === 0
                ? 'Chưa tải được dữ liệu kho từ Cloud Firestore'
                : 'Tài khoản chưa được phân quyền thao tác kho nào'}
            </div>
            <p className="mt-1 text-amber-800 leading-relaxed">
              {warehouses.length === 0
                ? 'Vui lòng nhấn nút "Đồng Bộ Cloud" trên thanh tiêu đề để tải danh mục kho và phiếu nhập kho mới nhất.'
                : 'Vui lòng liên hệ Admin để cấp quyền các kho bãi bạn được phép xem và thao tác.'}
            </p>
          </div>
        </div>
      )}

      {/* KPI Summary Cards (Đồng bộ MGMER) */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <div className="bg-white rounded-2xl border border-slate-200/80 p-3.5 sm:p-4 shadow-xs">
          <div className="flex items-center justify-between text-xs text-slate-500 font-medium">
            <span>Tổng Phiếu Nhập</span>
            <ArrowDownLeft className="w-4 h-4 text-emerald-600" />
          </div>
          <div className="mt-1.5 text-xl sm:text-2xl font-extrabold text-slate-900 font-mono tabular-nums">
            {kpiSummary.receiptCount.toLocaleString('vi-VN')}
          </div>
          <div className="text-[11px] text-slate-400 mt-0.5">Theo bộ lọc hiện tại</div>
        </div>

        <div className="bg-white rounded-2xl border border-slate-200/80 p-3.5 sm:p-4 shadow-xs">
          <div className="flex items-center justify-between text-xs text-slate-500 font-medium">
            <span>Tổng Dòng Vật Tư</span>
            <Layers className="w-4 h-4 text-indigo-600" />
          </div>
          <div className="mt-1.5 text-xl sm:text-2xl font-extrabold text-indigo-700 font-mono tabular-nums">
            {kpiSummary.itemLines.toLocaleString('vi-VN')}
          </div>
          <div className="text-[11px] text-slate-400 mt-0.5">Chi tiết vật tư nhập kho</div>
        </div>

        <div className="bg-white rounded-2xl border border-slate-200/80 p-3.5 sm:p-4 shadow-xs">
          <div className="flex items-center justify-between text-xs text-slate-500 font-medium">
            <span>Tổng Số Lượng</span>
            <Package className="w-4 h-4 text-blue-600" />
          </div>
          <div className="mt-1.5 text-xl sm:text-2xl font-extrabold text-blue-700 font-mono tabular-nums">
            {kpiSummary.totalQty.toLocaleString('vi-VN', { maximumFractionDigits: 4 })}
          </div>
          <div className="text-[11px] text-slate-400 mt-0.5">Tổng SL đã nhập kho</div>
        </div>

        <div className="bg-white rounded-2xl border border-slate-200/80 p-3.5 sm:p-4 shadow-xs">
          <div className="flex items-center justify-between text-xs text-slate-500 font-medium">
            <span>Tổng Khối Lượng</span>
            <Scale className="w-4 h-4 text-emerald-600" />
          </div>
          <div className="mt-1.5 text-xl sm:text-2xl font-extrabold text-emerald-700 font-mono tabular-nums">
            {kpiSummary.totalWeightKg.toLocaleString('vi-VN', {
              minimumFractionDigits: 0,
              maximumFractionDigits: 2
            })}
          </div>
          <div className="text-[11px] text-slate-400 mt-0.5">Đơn vị tính: Kg</div>
        </div>
      </div>

      {/* Filter & Search Toolbar (Đồng bộ MGMER) */}
      <div className="bg-white rounded-2xl border border-slate-200/80 shadow-xs p-3.5 sm:p-4">
        <div className="grid grid-cols-1 md:grid-cols-12 gap-2.5">
          <div className="md:col-span-5 relative">
            <input
              type="text"
              data-quick-search="primary"
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              placeholder="Tìm Số phiếu (PNK...), Đơn vị giao, Hợp đồng, Vị trí, Mã lô, Mã/Tên VT..."
              className="w-full pl-9 pr-14 py-2 bg-slate-50 border border-slate-200 rounded-xl text-base sm:text-xs focus:bg-white focus:ring-2 focus:ring-blue-500 outline-none"
            />
            <Search className="w-4 h-4 text-slate-400 absolute left-3 top-2.5" />
            {searchTerm ? (
              <button
                type="button"
                onClick={() => setSearchTerm('')}
                className="absolute right-2.5 top-2 text-slate-400 hover:text-slate-600 p-0.5"
                title="Xóa từ khóa"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            ) : (
              <kbd className="hidden sm:inline-flex items-center px-1.5 py-0.5 rounded bg-white border border-slate-200 text-[10px] font-mono text-slate-400 absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none">
                Ctrl+K
              </kbd>
            )}
          </div>

          <div className="md:col-span-3">
            <select
              value={filterWarehouse}
              onChange={(e) => setFilterWarehouse(e.target.value)}
              className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs font-medium text-slate-700 focus:bg-white focus:ring-2 focus:ring-blue-500 outline-none truncate"
            >
              <option value="all">Tất cả kho bãi ({authorizedWarehouses.length})</option>
              {authorizedWarehouses.map((w) => (
                <option key={w.id} value={w.id} data-user-content="true">
                  {w.name}
                </option>
              ))}
            </select>
          </div>

          <div className="md:col-span-4 grid grid-cols-2 gap-2">
            <div className="relative">
              <Calendar className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-2.5 pointer-events-none" />
              <input
                type="date"
                value={startDate}
                onChange={(e) => setStartDate(e.target.value)}
                title="Từ ngày"
                className="w-full pl-8 pr-2 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs focus:bg-white focus:ring-2 focus:ring-blue-500 outline-none"
              />
            </div>
            <div className="relative">
              <Calendar className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-2.5 pointer-events-none" />
              <input
                type="date"
                value={endDate}
                onChange={(e) => setEndDate(e.target.value)}
                title="Đến ngày"
                className="w-full pl-8 pr-2 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs focus:bg-white focus:ring-2 focus:ring-blue-500 outline-none"
              />
            </div>
          </div>
        </div>
      </div>

      {/* Thanh thao tác chọn xóa nhiều phiếu nhập (chỉ hiển thị cho Admin khi có chọn checkbox) */}
      {isAdmin && selectedIds.size > 0 && (
        <div className="bg-blue-50/90 border border-blue-200 rounded-2xl p-4 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 shadow-xs animate-in slide-in-from-top-2">
          <div className="flex items-center gap-3">
            <div className="min-w-8 px-2 h-8 rounded-xl bg-blue-600 text-white flex items-center justify-center font-bold text-xs tabular-nums">
              {selectedIds.size.toLocaleString('vi-VN')}
            </div>
            <div>
              <div className="text-sm font-bold text-blue-950 flex flex-wrap items-center gap-1.5">
                <span>
                  Đã chọn {selectedIds.size.toLocaleString('vi-VN')} /{' '}
                  {receipts.length.toLocaleString('vi-VN')} phiếu nhập kho
                </span>
                <span aria-hidden="true" className="text-blue-400">
                  ·
                </span>
                <span className="text-xs font-medium text-blue-700">
                  {selectedIds.size === receipts.length
                    ? 'Đã chọn tất cả'
                    : `${filteredReceipts.length.toLocaleString('vi-VN')} kết quả lọc`}
                </span>
              </div>
              <div className="text-xs text-blue-700">
                Xóa các phiếu nhập kho đã đánh dấu sẽ tự động trừ lại tồn kho tương ứng và đồng bộ trên toàn hệ thống.
              </div>
            </div>
          </div>

          <div className="flex items-center gap-2 flex-wrap w-full sm:w-auto">
            {filteredReceipts.length < receipts.length &&
              selectedIds.size < filteredReceipts.length && (
                <button
                  type="button"
                  onClick={selectAllFiltered}
                  className="px-3 py-1.5 bg-white hover:bg-blue-100 text-blue-700 border border-blue-300 rounded-xl text-xs font-semibold transition min-h-[36px]"
                >
                  Chọn kết quả lọc ({filteredReceipts.length.toLocaleString('vi-VN')})
                </button>
              )}

            {selectedIds.size < receipts.length && (
              <button
                type="button"
                onClick={selectAllTotal}
                className="px-3 py-1.5 bg-white hover:bg-blue-100 text-blue-700 border border-blue-300 rounded-xl text-xs font-semibold transition min-h-[36px]"
              >
                Chọn tất cả ({receipts.length.toLocaleString('vi-VN')})
              </button>
            )}

            <button
              type="button"
              onClick={clearSelection}
              className="px-3 py-1.5 bg-white hover:bg-slate-100 text-slate-700 border border-slate-300 rounded-xl text-xs font-semibold transition min-h-[36px]"
            >
              Bỏ chọn
            </button>

            <button
              type="button"
              onClick={() => setIsDeleteSelectedModalOpen(true)}
              className="flex items-center gap-1.5 px-4 py-1.5 bg-rose-600 hover:bg-rose-700 text-white rounded-xl text-xs font-bold shadow-xs transition active:scale-95 min-h-[36px]"
            >
              <Trash2 className="w-3.5 h-3.5" />
              <span>Xóa {selectedIds.size.toLocaleString('vi-VN')} phiếu đã chọn</span>
            </button>
          </div>
        </div>
      )}

      {/* Main Inbound Receipts Table (Đồng bộ MGMER) */}
      <div className="bg-white rounded-2xl border border-slate-200/80 shadow-xs overflow-clip">
        <div className="overflow-x-auto">
          <table className="w-full min-w-[1040px] text-left text-xs">
            <thead className="bg-slate-50 border-b border-slate-200 text-slate-600 font-bold">
              <tr>
                {isAdmin && (
                  <th className="w-10 p-3 text-center">
                    <input
                      type="checkbox"
                      checked={isAllPageSelected}
                      ref={(el) => {
                        if (el) el.indeterminate = isSomePageSelected;
                      }}
                      onChange={toggleSelectCurrentPage}
                      className="w-4 h-4 rounded text-blue-600 focus:ring-blue-500 border-slate-300 cursor-pointer"
                      title={
                        isAllPageSelected
                          ? 'Bỏ chọn các phiếu nhập trên trang này'
                          : 'Chọn tất cả các phiếu nhập trên trang này'
                      }
                    />
                  </th>
                )}
                <th className="p-3 w-12 text-center">STT</th>
                <th className="p-3">
                  <button
                    type="button"
                    onClick={() => toggleSort('code')}
                    className="inline-flex items-center gap-1 hover:text-slate-900 whitespace-nowrap"
                  >
                    <span>Số Phiếu Nhập</span>
                    {renderSortIcon('code')}
                  </button>
                </th>
                <th className="p-3">
                  <button
                    type="button"
                    onClick={() => toggleSort('date')}
                    className="inline-flex items-center gap-1 hover:text-slate-900 whitespace-nowrap"
                  >
                    <span>Ngày Nhập</span>
                    {renderSortIcon('date')}
                  </button>
                </th>
                <th className="p-3">
                  <button
                    type="button"
                    onClick={() => toggleSort('deliverer')}
                    className="inline-flex items-center gap-1 hover:text-slate-900 whitespace-nowrap"
                  >
                    <span>Đơn Vị Giao Hàng</span>
                    {renderSortIcon('deliverer')}
                  </button>
                </th>
                <th className="p-3">
                  <button
                    type="button"
                    onClick={() => toggleSort('warehouse')}
                    className="inline-flex items-center gap-1 hover:text-slate-900 whitespace-nowrap"
                  >
                    <span>Kho Lưu Trữ</span>
                    {renderSortIcon('warehouse')}
                  </button>
                </th>
                <th className="p-3">Nội Dung / Lô Hàng</th>
                <th className="p-3 text-right">
                  <button
                    type="button"
                    onClick={() => toggleSort('quantity')}
                    className="inline-flex items-center justify-end gap-1 hover:text-slate-900 whitespace-nowrap"
                  >
                    <span>Tổng SL</span>
                    {renderSortIcon('quantity')}
                  </button>
                </th>
                <th className="p-3 text-right">
                  <button
                    type="button"
                    onClick={() => toggleSort('weight')}
                    className="inline-flex items-center justify-end gap-1 hover:text-slate-900 whitespace-nowrap"
                  >
                    <span>Tổng KL (Kg)</span>
                    {renderSortIcon('weight')}
                  </button>
                </th>
                <th className={`p-3 text-center ${isAdmin ? 'w-36' : 'w-24'}`}>Thao Tác</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {pagedReceipts.length === 0 ? (
                <tr>
                  <td colSpan={isAdmin ? 10 : 9} className="p-10 text-center">
                    <div className="max-w-md mx-auto space-y-2">
                      <ArrowDownLeft className="w-9 h-9 text-slate-300 mx-auto" />
                      <div className="font-bold text-slate-700 text-sm">
                        Không có phiếu nhập kho nào phù hợp điều kiện lọc
                      </div>
                      <p className="text-xs text-slate-500 leading-relaxed">
                        Thử thay đổi bộ lọc tìm kiếm hoặc nhấn <strong>Lập Phiếu Nhập</strong> để tạo mới.
                      </p>
                    </div>
                  </td>
                </tr>
              ) : (
                pagedReceipts.map((r, idx) => {
                  const rowNum = (safeCurrentPage - 1) * pageSize + idx + 1;
                  const delivererDisplay =
                    r.delivererName && r.delivererName !== 'Nhập từ File Excel tự động'
                      ? r.delivererName
                      : r.supplier;
                  const rowSums = sumInboundItems(r.items);
                  const isRowSelected = isAdmin && selectedIds.has(r.id);
                  const locSummary = summarizeReceiptStorageLocations(r.items);
                  return (
                    <tr
                      key={r.id}
                      onClick={() => openDetailModal(r)}
                      className={`hover:bg-blue-50/40 transition-colors cursor-pointer ${
                        isRowSelected ? 'bg-blue-50/60' : ''
                      }`}
                    >
                      {isAdmin && (
                        <td
                          className="w-10 p-3 text-center"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <input
                            type="checkbox"
                            checked={isRowSelected}
                            onChange={() => toggleSelectReceipt(r.id)}
                            className="w-4 h-4 rounded text-blue-600 focus:ring-blue-500 border-slate-300 cursor-pointer"
                            title={`Chọn phiếu nhập ${r.receiptCode}`}
                          />
                        </td>
                      )}
                      <td className="p-3 text-center font-mono text-slate-400 tabular-nums">
                        {rowNum.toLocaleString('vi-VN')}
                      </td>
                      <td className="p-3">
                        <div className="font-mono font-bold text-blue-700 whitespace-nowrap" data-user-content="true">
                          {r.receiptCode}
                        </div>
                        <div className="text-[11px] text-slate-400">
                          {r.inboundType === 'return' ? 'Nhập trả kho' : 'Nhập mới'}
                        </div>
                      </td>
                      <td className="p-3 font-mono text-slate-700 whitespace-nowrap tabular-nums">
                        {formatVoucherDateVi(r.receiptDate)}
                      </td>
                      <td className="p-3">
                        <div className="font-semibold text-slate-900 line-clamp-1 max-w-[220px]">
                          {delivererDisplay ? (
                            <span data-user-content="true">{delivererDisplay}</span>
                          ) : (
                            <span className="text-slate-400">—</span>
                          )}
                        </div>
                        <div className="text-[11px] text-slate-500 font-mono truncate max-w-[220px]">
                          {r.contractNo ? (
                            <>HĐ: <span data-user-content="true">{r.contractNo}</span></>
                          ) : (
                            <>PL: <span data-user-content="true">{r.packingListNo || '—'}</span></>
                          )}
                          {r.requestNo && (
                            <span className="text-indigo-700"> · ĐX: <span data-user-content="true">{r.requestNo}</span></span>
                          )}
                        </div>
                      </td>
                      <td className="p-3">
                        <div className="font-medium text-slate-800 whitespace-nowrap" data-user-content="true">
                          {r.warehouseName}
                        </div>
                        {(r.departmentName && r.departmentName !== 'DỰ ÁN LTIA-4.9') || locSummary ? (
                          <div className="text-[11px] text-slate-400 truncate max-w-[190px]" title={locSummary ? `Vị trí: ${locSummary}` : undefined}>
                            {r.departmentName && r.departmentName !== 'DỰ ÁN LTIA-4.9' && (
                              <span data-user-content="true">{r.departmentName}</span>
                            )}
                            {r.departmentName && r.departmentName !== 'DỰ ÁN LTIA-4.9' && locSummary && ' · '}
                            {locSummary && (
                              <span className="text-emerald-700 font-medium" data-user-content="true">
                                {locSummary}
                              </span>
                            )}
                          </div>
                        ) : null}
                      </td>
                      <td className="p-3">
                        <div className="text-slate-700 line-clamp-1 max-w-[210px]">
                          {r.notes && !r.notes.startsWith('Import thành công ') ? (
                            <span data-user-content="true">{r.notes}</span>
                          ) : (
                            <span className="text-slate-500">
                              SHP: <span data-user-content="true">{r.shipment || '—'}</span>
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="p-3 text-right font-mono font-bold text-slate-900 tabular-nums whitespace-nowrap">
                        {rowSums.totalQuantity.toLocaleString('vi-VN', { maximumFractionDigits: 4 })}
                      </td>
                      <td className="p-3 text-right font-mono font-bold text-emerald-700 tabular-nums whitespace-nowrap">
                        {rowSums.totalWeightKg.toLocaleString('vi-VN', {
                          minimumFractionDigits: 0,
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
                            onClick={() => openDetailModal(r)}
                            className="p-1.5 rounded-lg bg-blue-50 hover:bg-blue-100 text-blue-700 transition"
                            title="Xem chi tiết phiếu nhập kho"
                          >
                            <Eye className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => setSelectedReceiptForPrint(r)}
                            className="p-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 transition"
                            title="In Phiếu Nhập Kho (Mẫu QN-OPR-PR11-FM05.01)"
                          >
                            <Printer className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => handleExportReceiptExcel(r)}
                            className="p-1.5 rounded-lg bg-emerald-50 hover:bg-emerald-100 text-emerald-700 transition"
                            title="Xuất phiếu nhập kho ra Excel (.xlsx)"
                          >
                            <FileSpreadsheet className="w-3.5 h-3.5" />
                          </button>
                          {isAdmin && (
                            <button
                              type="button"
                              onClick={() => openEditModal(r)}
                              className="p-1.5 rounded-lg bg-amber-50 hover:bg-amber-100 text-amber-700 transition"
                              title="Sửa phiếu nhập kho (Admin)"
                            >
                              <Pencil className="w-3.5 h-3.5" />
                            </button>
                          )}
                          {isAdmin && (
                            <button
                              type="button"
                              onClick={() => handleDeleteReceipt(r)}
                              className="p-1.5 rounded-lg bg-rose-50 hover:bg-rose-100 text-rose-700 transition"
                              title="Xóa phiếu nhập kho"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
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
          totalItems={filteredReceipts.length}
          pageSize={pageSize}
          onPageChange={setCurrentPage}
          onPageSizeChange={(size) => {
            setPageSize(size);
            setCurrentPage(1);
          }}
          pageSizeOptions={[25, 50, 100]}
          itemLabel="phiếu nhập"
          sticky
        />
      </div>

      <InboundFormModal
        isOpen={isCreateModalOpen}
        editingReceipt={editingReceipt}
        onClose={() => {
          setIsCreateModalOpen(false);
          setEditingReceipt(null);
        }}
        onSaved={(savedReceipt, mode) => {
          loadData();
          if (mode === 'edit' && viewingReceipt?.id === savedReceipt.id) {
            setViewingReceipt(savedReceipt);
          }
        }}
        onToast={showToast}
      />



      {/* Modal Xem Chi Tiết Phiếu Nhập (Phân trang mượt cho phiếu >100.000 dòng) */}
      {viewingReceipt && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 backdrop-blur-sm p-2 sm:p-4 overscroll-contain">
          <ModalGuard
            title={`Chi Tiết Phiếu Nhập Kho: ${viewingReceipt.receiptCode}`}
            onClose={() => setViewingReceipt(null)}
          />
          <div className="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-[92vw] 2xl:max-w-[1620px] max-h-[91dvh] flex flex-col overflow-hidden animate-in zoom-in-95">
            <div className="p-4 sm:p-5 border-b border-slate-100 bg-slate-50 space-y-3">
              <div className="flex items-start justify-between gap-3">
                <div className="flex items-center gap-2.5 min-w-0">
                  <div className="p-2 bg-blue-100 text-blue-700 rounded-xl shrink-0">
                    <Eye className="w-5 h-5" />
                  </div>
                  <div className="min-w-0">
                    <h3 className="font-bold text-slate-900 text-sm sm:text-base truncate">
                      Phiếu Nhập Kho: {viewingReceipt.receiptCode}
                    </h3>
                    <p className="text-xs text-slate-500 line-clamp-1">
                      <span>Ngày:</span> <span>{formatVoucherDateVi(viewingReceipt.receiptDate)}</span> |{' '}
                      <span>Kho:</span> <span data-user-content="true">{viewingReceipt.warehouseName}</span> |{' '}
                      <span>{viewingReceipt.items.length.toLocaleString('vi-VN')} mục hàng</span> |{' '}
                      <span>Tổng SL:</span>{' '}
                      <strong className="text-blue-700 font-mono">
                        {viewingReceiptTotals.totalQuantity.toLocaleString('vi-VN', { maximumFractionDigits: 4 })}
                      </strong>
                    </p>
                  </div>
                </div>
                <ModalCloseButton onClick={() => setViewingReceipt(null)} />
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <button
                  onClick={() => handleExportReceiptExcel(viewingReceipt)}
                  className="flex items-center gap-1.5 px-3 py-1.5 h-[36px] bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg text-xs font-semibold transition whitespace-nowrap"
                  title="Xuất phiếu nhập kho ra Excel (.xlsx)"
                >
                  <FileSpreadsheet className="w-4 h-4 shrink-0" />
                  <span>Xuất Excel</span>
                </button>
                <button
                  onClick={() => {
                    setSelectedReceiptForPrint(viewingReceipt);
                    setViewingReceipt(null);
                  }}
                  className="flex items-center gap-1.5 px-3 py-1.5 h-[36px] bg-blue-600 hover:bg-blue-700 text-white rounded-lg text-xs font-semibold transition whitespace-nowrap"
                >
                  <Printer className="w-4 h-4 shrink-0" />
                  <span>Xem & In Phiếu (FM05.01)</span>
                </button>
                {isAdmin && (
                  <button
                    onClick={() => {
                      const target = viewingReceipt;
                      setViewingReceipt(null);
                      openEditModal(target);
                    }}
                    className="flex items-center gap-1.5 px-3 py-1.5 h-[36px] bg-amber-50 hover:bg-amber-100 text-amber-800 border border-amber-200 rounded-lg text-xs font-semibold transition whitespace-nowrap"
                    title="Sửa phiếu nhập kho này (Admin)"
                  >
                    <Pencil className="w-4 h-4 shrink-0" />
                    <span>Sửa Phiếu</span>
                  </button>
                )}
                {isAdmin && (
                  <button
                    onClick={() => {
                      const toDelete = viewingReceipt;
                      setViewingReceipt(null);
                      setReceiptToDelete(toDelete);
                    }}
                    className="flex items-center gap-1.5 px-3 py-1.5 h-[36px] bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 rounded-lg text-xs font-semibold transition whitespace-nowrap"
                    title="Xóa phiếu nhập kho này"
                  >
                    <Trash2 className="w-4 h-4 shrink-0" />
                    <span>Xóa Phiếu</span>
                  </button>
                )}
                {viewingReceiptAudit && (
                  <div
                    className="flex items-center gap-1.5 px-3 min-h-[36px] sm:h-[36px] py-1.5 sm:py-0 rounded-lg bg-amber-50/80 border border-amber-200/90 text-xs text-amber-900 flex-1 min-w-[260px] overflow-hidden"
                    title={viewingReceiptAudit.message}
                  >
                    <Clock className="w-3.5 h-3.5 text-amber-600 shrink-0" />
                    <span className="leading-snug sm:truncate">{viewingReceiptAudit.message}</span>
                  </div>
                )}
              </div>
            </div>

            <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain">
              <div className="p-4 sm:p-6 space-y-4">
              <div className="grid grid-cols-2 md:grid-cols-4 gap-3 text-xs bg-slate-50 p-3.5 sm:p-4 rounded-xl border border-slate-200">
                <div>
                  <span className="text-slate-400 block">Bộ phận:</span>
                  <span className="font-bold text-slate-900" data-user-content="true">
                    {viewingReceipt.departmentName && viewingReceipt.departmentName !== 'DỰ ÁN LTIA-4.9'
                      ? viewingReceipt.departmentName
                      : '-'}
                  </span>
                </div>
                <div>
                  <span className="text-slate-400 block">Đơn vị giao hàng:</span>
                  <span className="font-bold text-slate-900" data-user-content="true">
                    {viewingReceipt.delivererName || viewingReceipt.supplier}
                  </span>
                </div>
                <div>
                  <span className="text-slate-400 block">Hợp đồng:</span>
                  <span className="font-semibold text-slate-900" data-user-content="true">
                    {viewingReceipt.contractNo || '-'}
                  </span>
                </div>
                <div>
                  <span className="text-slate-400 block">Đề xuất số:</span>
                  <span className="font-semibold text-slate-900" data-user-content="true">
                    {viewingReceipt.requestNo || '-'}
                  </span>
                </div>
                <div>
                  <span className="text-slate-400 block">Nội dung:</span>
                  <span className="font-medium text-slate-800" data-user-content="true">
                    {viewingReceipt.notes || '-'}
                  </span>
                </div>
                <div>
                  <span className="text-slate-400 block">Hạng mục:</span>
                  <span className="font-semibold text-slate-900" data-user-content="true">
                    {viewingReceipt.category || '-'}
                  </span>
                </div>
                <div>
                  <span className="text-slate-400 block">Vị trí lưu kho/bãi:</span>
                  <span className="font-semibold text-emerald-700" data-user-content="true">
                    {summarizeReceiptStorageLocations(viewingReceipt.items) || '-'}
                  </span>
                </div>
                <div>
                  <span className="text-slate-400 block">Loại nhập:</span>
                  <span className="font-semibold text-emerald-700">
                    {viewingReceipt.inboundType === 'return' ? 'Nhập trả kho' : 'Nhập mới'}
                  </span>
                </div>
              </div>

              {/* Tìm kiếm nhanh trong chi tiết phiếu */}
              <div className="relative">
                <input
                  type="text"
                  data-quick-search="modal"
                  value={detailSearch}
                  onChange={(e) => {
                    setDetailSearch(e.target.value);
                    setDetailPage(1);
                  }}
                  placeholder="Tìm nhanh Mã vật tư, Tên vật tư, Số kiện, Mã lô, Bản vẽ, Vị trí lưu kho/bãi trong phiếu..."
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
                        <th className="p-2.5">Mã Vật Tư</th>
                        <th className="p-2.5">Tên Vật Tư</th>
                        <th className="p-2.5 text-center">Số Kiện (Package No.)</th>
                        <th className="p-2.5 text-center">Mã Lô</th>
                        <th className="p-2.5">Bản vẽ</th>
                        <th className="p-2.5 text-right">Số Lượng</th>
                        <th className="p-2.5 text-center">ĐVT</th>
                        <th className="p-2.5 text-right">Khối Lượng (Kg)</th>
                        <th className="p-2.5 text-right">Thành Tiền (VNĐ)</th>
                        <th className="p-2.5">Vị trí lưu kho/bãi</th>
                        <th className="p-2.5">Ghi Chú</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {pagedDetailItems.length === 0 ? (
                        <tr>
                          <td colSpan={12} className="p-8 text-center text-slate-400">
                            Không tìm thấy mặt hàng phù hợp từ khóa.
                          </td>
                        </tr>
                      ) : (
                        pagedDetailItems.map((it, idx) => {
                          const globalIdx = (detailPage - 1) * detailPageSize + idx;
                          const pkgText = it.packageNo && it.packageNo !== 'N/A' ? it.packageNo : '-';
                          const batchText = it.batchCode && it.batchCode !== 'N/A' ? it.batchCode : '';
                          const drawingText = it.drawingNo && it.drawingNo !== 'N/A' ? it.drawingNo : '-';
                          const lineTotal =
                            it.totalPrice && it.totalPrice > 0
                              ? it.totalPrice
                              : (Number(it.quantity) || 0) * (Number(it.unitPrice) || 0);
                          return (
                            <tr key={it.id || globalIdx} className="hover:bg-slate-50">
                              <td className="p-2.5 text-center font-mono text-slate-400">
                                {(globalIdx + 1).toLocaleString('vi-VN')}
                              </td>
                              <td className="p-2.5 font-mono font-semibold text-blue-700" data-user-content="true">
                                {it.materialCode}
                              </td>
                              <td className="p-2.5 font-medium text-slate-900" data-user-content="true">
                                {it.materialName}
                              </td>
                              <td className="p-2.5 text-center font-mono font-semibold text-indigo-700" data-user-content="true">
                                {pkgText}
                              </td>
                              <td className="p-2.5 text-center font-mono text-slate-800" data-user-content="true">
                                {batchText || '-'}
                              </td>
                              <td className="p-2.5 font-mono text-slate-700" data-user-content="true">
                                {drawingText}
                              </td>
                              <td className="p-2.5 text-right font-bold font-mono text-slate-900 tabular-nums">
                                {roundQty(it.quantity) > 0
                                  ? roundQty(it.quantity).toLocaleString('vi-VN', {
                                      maximumFractionDigits: 4
                                    })
                                  : '-'}
                              </td>
                              <td className="p-2.5 text-center" data-user-content="true">{it.unit}</td>
                              <td className="p-2.5 text-right font-bold font-mono text-emerald-700 tabular-nums">
                                {Number(it.weightKg || 0).toLocaleString('vi-VN', {
                                  minimumFractionDigits: 0,
                                  maximumFractionDigits: 2
                                })}
                              </td>
                              <td className="p-2.5 text-right font-mono text-slate-700 tabular-nums">
                                {lineTotal > 0 ? lineTotal.toLocaleString('vi-VN') : '-'}
                              </td>
                              <td className="p-2.5 text-[11px] font-medium text-emerald-800">
                                {it.storageLocation ? (
                                  <span className="inline-block px-2 py-0.5 rounded bg-emerald-50 border border-emerald-200" data-user-content="true">
                                    {it.storageLocation}
                                  </span>
                                ) : (
                                  <span className="text-slate-400">-</span>
                                )}
                              </td>
                              <td className="p-2.5 text-[11px] text-slate-600" data-user-content="true">
                                {it.note ?? it.conditionNote ?? ''}
                              </td>
                            </tr>
                          );
                        })
                      )}
                    </tbody>
                    <tfoot className="bg-slate-50 font-bold border-t border-slate-200">
                      <tr>
                        <td></td>
                        <td className="p-2.5 text-center uppercase whitespace-nowrap">
                          {deferredDetailSearch.trim() ? 'TỔNG CỘNG (LỌC)' : 'TỔNG CỘNG'}
                        </td>
                        <td></td>
                        <td></td>
                        <td></td>
                        <td></td>
                        <td className="p-2.5 text-right text-blue-700 font-mono tabular-nums">
                          {detailTotals.totalQuantity > 0
                            ? detailTotals.totalQuantity.toLocaleString('vi-VN', {
                                maximumFractionDigits: 4
                              })
                            : '-'}
                        </td>
                        <td></td>
                        <td className="p-2.5 text-right text-emerald-700 font-mono tabular-nums">
                          {detailTotals.totalWeightKg.toLocaleString('vi-VN', {
                            minimumFractionDigits: 0,
                            maximumFractionDigits: 2
                          })}
                        </td>
                        <td className="p-2.5 text-right font-mono tabular-nums">
                          {detailTotals.totalAmount > 0
                            ? detailTotals.totalAmount.toLocaleString('vi-VN')
                            : '-'}
                        </td>
                        <td></td>
                        <td></td>
                      </tr>
                    </tfoot>
                  </table>
                </div>
              </div>
              </div>
            </div>

            <PaginationBar
              currentPage={detailPage}
              totalItems={filteredDetailItems.length}
              pageSize={detailPageSize}
              onPageChange={setDetailPage}
              onPageSizeChange={setDetailPageSize}
              pageSizeOptions={[50, 100, 200]}
              itemLabel="mục hàng"
              className="shrink-0 bg-slate-50 border-t border-slate-200 shadow-[0_-4px_12px_-4px_rgba(15,23,42,0.08)]"
            />
          </div>
        </div>
      )}

      {/* Modal Import Excel */}
      <ExcelImportModal
        isOpen={isExcelModalOpen}
        onClose={() => setIsExcelModalOpen(false)}
        type="inbound"
        warehouses={authorizedWarehouses}
        onImportSuccess={handleExcelImportSuccess}
      />

      {/* Modal In Phiếu */}
      <ReceiptPrintModal
        isOpen={Boolean(selectedReceiptForPrint)}
        onClose={() => setSelectedReceiptForPrint(null)}
        inbound={selectedReceiptForPrint}
      />

      {/* Modal Xác Nhận Xóa 1 Phiếu Nhập */}
      <ConfirmDeleteModal
        isOpen={Boolean(receiptToDelete)}
        onClose={() => setReceiptToDelete(null)}
        onConfirm={confirmDeleteInbound}
        title="Xác Nhận Xóa Phiếu Nhập Kho"
        itemName={
          receiptToDelete
            ? `Phiếu ${receiptToDelete.receiptCode} (${receiptToDelete.delivererName || receiptToDelete.supplier})`
            : ''
        }
        itemType="phiếu nhập kho"
        warningText="Xóa phiếu nhập kho sẽ tự động trừ lại số lượng và khối lượng tồn kho tương ứng. Bạn có chắc chắn muốn xóa không?"
      />

      {/* Modal Xác Nhận Xóa Nhiều Phiếu Nhập Đã Chọn */}
      <ConfirmDeleteModal
        isOpen={isDeleteSelectedModalOpen}
        onClose={() => setIsDeleteSelectedModalOpen(false)}
        onConfirm={confirmDeleteSelectedInbound}
        title="Xác Nhận Xóa Nhiều Phiếu Nhập Kho"
        itemName={`${selectedIds.size.toLocaleString('vi-VN')} phiếu nhập đã chọn (${selectedReceiptsSummary})`}
        itemType="danh sách phiếu nhập kho"
        warningText="Toàn bộ các phiếu nhập kho đã đánh dấu sẽ bị xóa vĩnh viễn và tự động trừ lại số lượng, khối lượng tồn kho tương ứng trên toàn hệ thống."
      />
    </div>
  );
};
