import React, { useState, useEffect, useMemo, useDeferredValue, useRef } from 'react';
import { useAuth } from '../../context/AuthContext';
import {
  OutboundReceipt,
  OutboundItemDetail,
  Warehouse,
  User
} from '../../types/inventory';
import { StorageService } from '../../services/storage';
import { SyncService } from '../../services/syncService';
import { ExcelImportModal } from '../common/ExcelImportModal';
import { ReceiptPrintModal } from '../common/ReceiptPrintModal';
import { ConfirmDeleteModal } from '../common/ConfirmDeleteModal';
import { PaginationBar } from '../common/PaginationBar';
import { ModalGuard, ModalCloseButton } from '../../context/ModalContext';
import { OutboundFormModal } from './OutboundFormModal';
import {
  downloadOutboundTemplate,
  exportOutboundReceiptToExcel,
  exportOutboundReceiptsToExcel,
  formatExcelDate,
  formatVoucherDateVi
} from '../../services/excelService';
import {
  buildNormalizedSearchTerms,
  matchesSearchField,
  normKey,
  normUserKey,
  roundQty,
  sumOutboundItems,
  buildDeterministicItemId,
  generateNextOutboundVoucherCode,
  getAuthorizedWarehouses,
  isWarehouseAuthorized
} from '../../utils/additiveMerge';
import {
  isBlankOutboundField,
  validateOutboundExcelImport,
  type OutboundValidatedRowEntry
} from '../../utils/outboundImportValidation';
import {
  buildOutboundItemsContentSignature,
  normalizeOutboundItemRowPycVsIssueCode
} from '../../utils/outboundVoucherRepair';
import { normalizePycGroupKey } from '../../utils/mgmerGenerator';
import {
  buildVoucherLastModifiedSummary,
  getCurrentUserIdentifier
} from '../../utils/voucherAudit';
import {
  ArrowUpRight,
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
  Package,
  ShieldAlert,
  Clock,
  Layers,
  Scale
} from 'lucide-react';

export type ReceiptSortField =
  | 'date'
  | 'code'
  | 'pyc'
  | 'recipient'
  | 'warehouse'
  | 'quantity'
  | 'weight';
export type SortOrder = 'asc' | 'desc';

function buildPackingListSummary(items: OutboundItemDetail[]): string {
  const seen = new Set<string>();
  const sample: string[] = [];
  for (let i = 0; i < items.length; i++) {
    const code = items[i].batchCode || items[i].packageNo || items[i].packingListNo;
    if (code && code !== 'N/A' && !seen.has(code)) {
      seen.add(code);
      if (sample.length < 4) sample.push(code);
    }
  }
  if (seen.size === 0) return 'N/A';
  if (seen.size <= sample.length) return sample.join(', ');
  return `${sample.join(', ')} (+${(seen.size - sample.length).toLocaleString('vi-VN')} lô)`;
}

export interface OutboundManagerProps {
  autoOpenCreateToken?: number;
  onAutoOpenCreateConsumed?: (token: number) => void;
  quickSearchSignal?: { query: string; token: number } | null;
}

export const OutboundManager: React.FC<OutboundManagerProps> = ({
  autoOpenCreateToken = 0,
  onAutoOpenCreateConsumed,
  quickSearchSignal = null
}) => {
  const { currentUser, isAdmin } = useAuth();
  const [receipts, setReceipts] = useState<OutboundReceipt[]>([]);
  const [warehouses, setWarehouses] = useState<Warehouse[]>([]);
  const [users, setUsers] = useState<User[]>([]);

  // Search & Filter
  const [searchTerm, setSearchTerm] = useState('');
  const deferredSearch = useDeferredValue(searchTerm);
  const [filterWarehouse, setFilterWarehouse] = useState('all');
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [sortField, setSortField] = useState<ReceiptSortField>('date');
  const [sortOrder, setSortOrder] = useState<SortOrder>('desc');

  // Pagination cho bảng phiếu xuất
  const [currentPage, setCurrentPage] = useState(1);
  const [pageSize, setPageSize] = useState(50);

  // Modals
  const [isCreateModalOpen, setIsCreateModalOpen] = useState(false);
  const [editingReceipt, setEditingReceipt] = useState<OutboundReceipt | null>(null);
  const [isExcelModalOpen, setIsExcelModalOpen] = useState(false);
  const [selectedReceiptForPrint, setSelectedReceiptForPrint] = useState<OutboundReceipt | null>(null);
  const [viewingReceipt, setViewingReceipt] = useState<OutboundReceipt | null>(null);
  const [detailSearch, setDetailSearch] = useState('');
  const deferredDetailSearch = useDeferredValue(detailSearch);
  const [detailPage, setDetailPage] = useState(1);
  const [detailPageSize, setDetailPageSize] = useState(100);

  const [receiptToDelete, setReceiptToDelete] = useState<OutboundReceipt | null>(null);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [isDeleteSelectedModalOpen, setIsDeleteSelectedModalOpen] = useState(false);
  const [toast, setToast] = useState<{ message: string; type: 'success' | 'error' } | null>(null);

  const showToast = (message: string, type: 'success' | 'error' = 'success') => {
    setToast({ message, type });
    setTimeout(() => setToast(null), 3500);
  };

  const loadData = () => {
    setReceipts(StorageService.getOutboundReceipts());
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

  // Đồng bộ làm sạch danh sách checkbox nếu có phiếu xuất vừa bị xóa hoặc đổi quyền user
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

  const openEditModal = (rcp: OutboundReceipt) => {
    if (!isAdmin) {
      showToast('Chỉ tài khoản Quản trị viên (Admin) mới có quyền sửa phiếu xuất kho.', 'error');
      return;
    }
    setEditingReceipt(rcp);
    setIsCreateModalOpen(true);
  };

  const handleExportReceiptExcel = (rcp: OutboundReceipt) => {
    try {
      exportOutboundReceiptToExcel(rcp);
      showToast(`Đã xuất file Excel cho phiếu xuất "${rcp.issueCode}"!`);
    } catch (err) {
      console.error('Export Outbound Excel error:', err);
      showToast('Không thể xuất file Excel. Vui lòng thử lại.', 'error');
    }
  };

  const handleExportAllOutboundExcel = () => {
    const selectedFiltered =
      selectedIds.size > 0 ? filteredReceipts.filter((r) => selectedIds.has(r.id)) : [];
    const targetReceipts =
      selectedIds.size > 0
        ? selectedFiltered.length > 0
          ? selectedFiltered
          : receipts.filter((r) => selectedIds.has(r.id))
        : filteredReceipts;

    if (targetReceipts.length === 0) {
      showToast('Không có dữ liệu phiếu xuất kho để xuất ra Excel.', 'error');
      return;
    }

    try {
      const { receiptCount, itemCount } = exportOutboundReceiptsToExcel(targetReceipts);
      showToast(
        `Đã export ${receiptCount.toLocaleString('vi-VN')} phiếu xuất kho (${itemCount.toLocaleString('vi-VN')} dòng vật tư) ra file Excel!`
      );
    } catch (err) {
      console.error('Export all Outbound Excel error:', err);
      showToast('Không thể xuất file Excel danh sách phiếu xuất kho.', 'error');
    }
  };



  // Import từ file Excel xuất kho tối ưu O(N) cho trên 100.000 dòng
  const handleExcelImportSuccess = async (
    imported: Partial<OutboundItemDetail>[],
    defaultWhId?: string
  ) => {
    if (imported.length === 0) return;

    const allWh = StorageService.getWarehouses();
    const scopedWhList = getAuthorizedWarehouses(allWh, currentUser);
    if (!isAdmin && scopedWhList.length === 0) {
      showToast('Tài khoản của bạn chưa được Admin phân quyền thao tác trên kho bãi nào.', 'error');
      return;
    }

    const validationSummary = validateOutboundExcelImport({
      rows: imported as any[],
      allWarehouses: allWh,
      authorizedWarehouses: scopedWhList,
      isAdmin,
      defaultWarehouseId: defaultWhId || 'auto',
      materials: StorageService.getMaterials(),
      stockRecords: StorageService.ensureBaseInventoryCache(),
      inbounds: StorageService.getInboundReceipts()
    });

    if (validationSummary.validCount === 0) {
      const unauthErr = validationSummary.errorRows.find(
        (e) => e.validation.errorCode === 'UNAUTHORIZED_WAREHOUSE'
      );
      if (unauthErr?.validation.unauthorizedWarehouseName) {
        showToast(
          `Bạn không có quyền import phiếu xuất cho kho "${unauthErr.validation.unauthorizedWarehouseName}". Vui lòng kiểm tra lại file Excel hoặc liên hệ Admin.`,
          'error'
        );
      } else {
        showToast(
          `Không có dòng vật tư nào thỏa điều kiện xuất kho (${validationSummary.errorCodeCount.toLocaleString('vi-VN')} mã lỗi chưa nhập kho hoặc tồn kho < số lượng xuất).`,
          'error'
        );
      }
      return;
    }

    const existingForAutoNumber = StorageService.getOutboundReceipts();
    const existingCodeKeys = new Set(
      existingForAutoNumber.map((r) => normKey(r.issueCode)).filter(Boolean)
    );

    const groups = new Map<
      string,
      {
        warehouse: Warehouse;
        issueCode?: string;
        hasExplicitIssueCode: boolean;
        issueDate?: string;
        outboundType?: 'issue' | 'transfer';
        departmentName?: string;
        projectName?: string;
        recipientName?: string;
        recipientDepartment?: string;
        requestNo?: string;
        notes?: string;
        entries: OutboundValidatedRowEntry[];
      }
    >();

    for (let i = 0; i < validationSummary.validRows.length; i++) {
      const entry = validationSummary.validRows[i];
      const normalizedRow: any = { ...entry.row };
      normalizeOutboundItemRowPycVsIssueCode(normalizedRow);
      const normalizedEntry: OutboundValidatedRowEntry =
        normalizedRow.issueCode === (entry.row as any).issueCode &&
        normalizedRow.requestNo === (entry.row as any).requestNo
          ? entry
          : { ...entry, row: normalizedRow };

      const item = normalizedRow;
      const wh = entry.validation.resolvedWarehouse;

      const rawCode = String(item.issueCode || '').trim();
      const cleanReq = String(item.requestNo || '').trim();
      const cleanPl = String(item.packingListNo || '').trim();
      const validPlForCode =
        cleanPl && cleanPl.toUpperCase() !== 'N/A' && cleanPl.toUpperCase() !== 'PL-CHUA-RO'
          ? cleanPl
          : '';
      const candidatePlCode = validPlForCode ? `PXK-${validPlForCode}` : '';
      const usablePlCode =
        !rawCode && !cleanReq && candidatePlCode && !existingCodeKeys.has(normKey(candidatePlCode))
          ? candidatePlCode
          : '';

      const customCode = rawCode || usablePlCode;
      const rowType: 'issue' | 'transfer' = item.outboundType === 'transfer' ? 'transfer' : 'issue';
      const groupKey = rawCode
        ? `ISSUE_${rawCode.toUpperCase()}`
        : cleanReq
          ? `${wh.id}__${rowType}__REQ_${cleanReq.toUpperCase()}`
          : `${wh.id}__${rowType}__${customCode ? customCode.toUpperCase() : 'AUTO'}`;

      let currentGroup = groups.get(groupKey);
      if (!currentGroup) {
        currentGroup = {
          warehouse: wh,
          issueCode: customCode,
          hasExplicitIssueCode: Boolean(rawCode),
          issueDate: item.issueDate,
          outboundType: item.outboundType === 'transfer' ? 'transfer' : item.outboundType === 'issue' ? 'issue' : undefined,
          departmentName: item.departmentName,
          projectName: item.projectName,
          recipientName: item.recipientName,
          recipientDepartment: item.recipientDepartment,
          requestNo: item.requestNo,
          notes: item.issueNotes,
          entries: []
        };
        groups.set(groupKey, currentGroup);
      } else {
        if (rawCode) currentGroup.hasExplicitIssueCode = true;
        if (!currentGroup.issueDate && item.issueDate) currentGroup.issueDate = item.issueDate;
        if (item.outboundType === 'transfer') {
          currentGroup.outboundType = 'transfer';
        } else if (!currentGroup.outboundType && item.outboundType) {
          currentGroup.outboundType = item.outboundType;
        }
        if (!currentGroup.departmentName && item.departmentName) currentGroup.departmentName = item.departmentName;
        if (!currentGroup.projectName && item.projectName) currentGroup.projectName = item.projectName;
        if (!currentGroup.recipientName && item.recipientName) currentGroup.recipientName = item.recipientName;
        if (!currentGroup.recipientDepartment && item.recipientDepartment) {
          currentGroup.recipientDepartment = item.recipientDepartment;
        }
        if (!currentGroup.requestNo && item.requestNo) currentGroup.requestNo = item.requestNo;
        if (!currentGroup.notes && item.issueNotes) currentGroup.notes = item.issueNotes;
      }
      currentGroup.entries.push(normalizedEntry);
    }

    const todayIso = new Date().toISOString();
    const todayDate = todayIso.slice(0, 10);
    const baseTs = Date.now();
    const batchSalt = Math.random().toString(36).slice(2, 6);
    const userFullName = currentUser?.fullName || 'Võ Dương Phú';
    const actorUserCode = getCurrentUserIdentifier(currentUser) || userFullName;
    let createdCount = 0;
    let skippedDuplicateCount = 0;
    const newReceipts: OutboundReceipt[] = [];

    groups.forEach(
      ({
        warehouse: targetWh,
        issueCode: customCode,
        hasExplicitIssueCode,
        issueDate: customDate,
        outboundType: customOutboundType,
        departmentName: customDeptHeader,
        projectName: customProj,
        recipientName: customRecipient,
        recipientDepartment: customDept,
        requestNo: customReqNo,
        notes: customNotes,
        entries: whEntries
      }) => {
        const first = whEntries[0]?.row as any;
        const normalizedGroupDate = formatExcelDate(customDate) || todayDate;

        const len = whEntries.length;
        const fullItems: OutboundItemDetail[] = new Array(len);
        const itemSeeds: Array<{ sigSeed: string; occ: number }> = new Array(len);
        const occurrenceMap = new Map<string, number>();

        for (let idx = 0; idx < len; idx++) {
          const { row: item, validation } = whEntries[idx];
          const meta = validation.matchedStockMetadata;
          const qty = validation.requestedQty;
          const weight = validation.requestedWeightKg;
          const batchVal = String(item.batchCode || '').trim();
          const pkgNo = String(
            (!isBlankOutboundField(item.packageNo) ? item.packageNo : meta?.packageNo) || ''
          ).trim();
          const matCode = validation.resolvedMaterialCode;
          const matName =
            !isBlankOutboundField(item.materialName) &&
            String(item.materialName).trim().toUpperCase() !== matCode
              ? String(item.materialName).trim()
              : validation.resolvedMaterialName;
          const plNo = String(
            (!isBlankOutboundField(item.packingListNo)
              ? item.packingListNo
              : meta?.packingListNo) || 'N/A'
          ).trim();
          const shipmentVal = String(
            (!isBlankOutboundField(item.shipment)
              ? item.shipment
              : meta?.shipment) || 'N/A'
          ).trim();
          const dwgNo = String(
            (!isBlankOutboundField(item.drawingNo)
              ? item.drawingNo
              : meta?.drawingNo) || 'N/A'
          ).trim();

          const sigSeed = `${matCode}|${batchVal}|${plNo}|${pkgNo}|${dwgNo}|${qty}|${weight}`;
          const occ = (occurrenceMap.get(sigSeed) || 0) + 1;
          occurrenceMap.set(sigSeed, occ);
          itemSeeds[idx] = { sigSeed, occ };

          fullItems[idx] = {
            id: '',
            materialCode: matCode,
            materialName: matName || 'Vật tư xuất kho',
            unit: String(item.unit || meta?.unit || 'Ống').trim(),
            batchCode: batchVal,
            packingListNo: plNo,
            shipment: shipmentVal,
            packageNo: pkgNo,
            packageName: item.packageName || meta?.packageName || '',
            category: item.category || meta?.category || 'Hạng mục lắp đặt',
            drawingNo: dwgNo,
            manufacturer:
              (!isBlankOutboundField(item.manufacturer)
                ? item.manufacturer
                : meta?.manufacturer) || 'N/A',
            supplier:
              (!isBlankOutboundField(item.supplier)
                ? item.supplier
                : meta?.supplier) || 'N/A',
            warehouseName: targetWh.name,
            weightKg: weight,
            quantity: qty,
            purpose: item.purpose || '',
            note: item.note ?? item.purpose ?? ''
          };
        }

        const trimmedReqNo = String(customReqNo || '').trim();
        if (!hasExplicitIssueCode && trimmedReqNo) {
          const reqKey = normalizePycGroupKey(trimmedReqNo);
          const contentSig = buildOutboundItemsContentSignature(fullItems);
          const alreadyExistsSamePycAndItems = existingForAutoNumber.some((ex) => {
            const exReq = String(ex.requestNo || '').trim();
            if (!exReq || normalizePycGroupKey(exReq) !== reqKey) return false;
            const sameWh =
              (ex.warehouseId && targetWh.id && ex.warehouseId === targetWh.id) ||
              (ex.warehouseName &&
                targetWh.name &&
                normUserKey(ex.warehouseName) === normUserKey(targetWh.name));
            if (!sameWh) return false;
            return buildOutboundItemsContentSignature(ex.items) === contentSig;
          });
          if (alreadyExistsSamePycAndItems) {
            skippedDuplicateCount++;
            return;
          }
        }

        const generatedCode = customCode?.trim()
          ? customCode.trim()
          : generateNextOutboundVoucherCode(
              [...newReceipts, ...existingForAutoNumber],
              normalizedGroupDate,
              targetWh
            );

        for (let idx = 0; idx < len; idx++) {
          const { sigSeed, occ } = itemSeeds[idx];
          fullItems[idx].id = buildDeterministicItemId('out', generatedCode, sigSeed, occ);
        }

        const sums = sumOutboundItems(fullItems);
        const normalizedIssueDate = formatExcelDate(customDate) || todayDate;
        const effectiveDeptHeader = customDeptHeader || customProj || '';

        newReceipts.push({
          id: `out-rcp-${baseTs}-${batchSalt}-${createdCount}`,
          issueCode: generatedCode,
          issueDate: normalizedIssueDate,
          warehouseId: targetWh.id,
          warehouseName: targetWh.name,
          departmentName: effectiveDeptHeader,
          requestNo: trimmedReqNo,
          outboundType: customOutboundType === 'transfer' ? 'transfer' : 'issue',
          projectName: customProj || effectiveDeptHeader,
          recipientDepartment: customDept || first?.recipientDepartment || 'Tổ thi công',
          recipientName: customRecipient || first?.recipientName || '',
          issuerName: userFullName,
          notes: customNotes || '',
          items: fullItems,
          packingListSummary: buildPackingListSummary(fullItems),
          totalQuantity: sums.totalQuantity,
          totalWeightKg: sums.totalWeightKg,
          createdAt: todayIso,
          createdBy: actorUserCode
        });
        createdCount++;
      }
    );

    if (newReceipts.length === 0) {
      if (skippedDuplicateCount > 0) {
        showToast(
          `Không tạo thêm phiếu mới vì ${skippedDuplicateCount.toLocaleString('vi-VN')} nhóm phiếu theo PYC đã trùng khớp hoàn toàn với phiếu xuất kho hiện có.`,
          'error'
        );
      }
      return;
    }

    StorageService.addOutboundReceipts(newReceipts);

    setSearchTerm('');
    setFilterWarehouse('all');
    setStartDate('');
    setEndDate('');
    setCurrentPage(1);

    loadData();
    const skippedNote =
      skippedDuplicateCount > 0
        ? ` Đã bỏ qua ${skippedDuplicateCount.toLocaleString('vi-VN')} nhóm trùng hoàn toàn với phiếu hiện có.`
        : '';
    if (validationSummary.errorRowCount > 0) {
      showToast(
        `Đã import ${newReceipts.length.toLocaleString('vi-VN')} phiếu xuất kho (${validationSummary.validCount.toLocaleString('vi-VN')} mục hàng hợp lệ). Đã bỏ qua ${validationSummary.errorRowCount.toLocaleString('vi-VN')} dòng (${validationSummary.errorCodeCount.toLocaleString('vi-VN')} mã lỗi chưa nhập kho hoặc không đủ tồn kho).${skippedNote}`
      );
    } else {
      showToast(
        `Đã import thành công ${newReceipts.length.toLocaleString('vi-VN')} phiếu xuất kho (${validationSummary.validCount.toLocaleString('vi-VN')} mục hàng)!${skippedNote}`
      );
    }
    void SyncService.syncNow();
  };



  const handleDeleteReceipt = (rcp: OutboundReceipt) => {
    if (!isAdmin) {
      showToast('Chỉ tài khoản Quản trị viên (Admin) mới có quyền xóa phiếu xuất kho.', 'error');
      return;
    }
    setReceiptToDelete(rcp);
  };

  const confirmDeleteOutbound = () => {
    if (!receiptToDelete) return;
    const targetId = receiptToDelete.id;
    const targetCode = receiptToDelete.issueCode;

    StorageService.deleteOutboundReceipt(targetId);
    setReceipts((prev) => prev.filter((r) => r.id !== targetId));
    setSelectedIds((prev) => {
      if (!prev.has(targetId)) return prev;
      const next = new Set(prev);
      next.delete(targetId);
      return next;
    });
    loadData();
    showToast(`Đã xóa phiếu xuất "${targetCode}" thành công!`);
    setReceiptToDelete(null);

    if (viewingReceipt?.id === targetId) {
      setViewingReceipt(null);
    }
  };

  const confirmDeleteSelectedOutbound = () => {
    if (!isAdmin || selectedIds.size === 0) return;
    const idsToDelete = Array.from(selectedIds);
    const deletedCount = StorageService.deleteOutboundReceipts(idsToDelete);

    if (viewingReceipt && selectedIds.has(viewingReceipt.id)) {
      setViewingReceipt(null);
    }

    setSelectedIds(new Set());
    setIsDeleteSelectedModalOpen(false);
    loadData();
    showToast(
      `Đã xóa thành công ${deletedCount.toLocaleString('vi-VN')} phiếu xuất kho đã chọn!`
    );
  };

  const openDetailModal = (rcp: OutboundReceipt) => {
    setDetailSearch('');
    setDetailPage(1);
    setViewingReceipt(rcp);
  };

  // Lọc phiếu xuất tối ưu O(N) — đồng bộ chuẩn hóa tìm kiếm với Báo cáo Nhập - Xuất - Tồn
  const filteredReceipts = useMemo(() => {
    const searchTerms = buildNormalizedSearchTerms(deferredSearch);
    const checkWh = filterWarehouse !== 'all';

    const filtered =
      !searchTerms && !checkWh && !startDate && !endDate
        ? authorizedReceipts
        : authorizedReceipts.filter((r) => {
            if (checkWh && r.warehouseId !== filterWarehouse) return false;
            const normDate = formatExcelDate(r.issueDate);
            if (startDate && normDate < startDate) return false;
            if (endDate && normDate > endDate) return false;

            if (searchTerms) {
              const headerMatch =
                matchesSearchField(r.issueCode, searchTerms) ||
                matchesSearchField(r.recipientDepartment, searchTerms) ||
                matchesSearchField(r.recipientName, searchTerms) ||
                matchesSearchField(r.requestNo, searchTerms) ||
                matchesSearchField(r.departmentName, searchTerms) ||
                matchesSearchField(r.category, searchTerms) ||
                matchesSearchField(r.notes, searchTerms) ||
                matchesSearchField(r.projectName, searchTerms) ||
                matchesSearchField(r.packingListSummary, searchTerms) ||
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
                  matchesSearchField(it.supplier, searchTerms)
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
        const dateA = formatExcelDate(a.issueDate) || a.issueDate || '';
        const dateB = formatExcelDate(b.issueDate) || b.issueDate || '';
        cmp = dateA.localeCompare(dateB);
        if (cmp === 0) {
          cmp = (a.issueCode || '').localeCompare(b.issueCode || '', 'vi', { numeric: true });
        }
      } else if (sortField === 'code') {
        cmp = (a.issueCode || '').localeCompare(b.issueCode || '', 'vi', { numeric: true });
        if (cmp === 0) {
          const dateA = formatExcelDate(a.issueDate) || a.issueDate || '';
          const dateB = formatExcelDate(b.issueDate) || b.issueDate || '';
          cmp = dateA.localeCompare(dateB);
        }
      } else if (sortField === 'pyc') {
        cmp = (a.requestNo || '').localeCompare(b.requestNo || '', 'vi', { numeric: true });
      } else if (sortField === 'recipient') {
        const recA = `${a.recipientName || ''} ${a.recipientDepartment || ''}`.trim();
        const recB = `${b.recipientName || ''} ${b.recipientDepartment || ''}`.trim();
        cmp = recA.localeCompare(recB, 'vi');
      } else if (sortField === 'warehouse') {
        cmp = (a.warehouseName || '').localeCompare(b.warehouseName || '', 'vi');
      } else if (sortField === 'quantity') {
        cmp = sumOutboundItems(a.items).totalQuantity - sumOutboundItems(b.items).totalQuantity;
      } else if (sortField === 'weight') {
        cmp = sumOutboundItems(a.items).totalWeightKg - sumOutboundItems(b.items).totalWeightKg;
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
      const sums = sumOutboundItems(r.items);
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

  // Thao tác chọn checkbox xóa nhiều phiếu xuất (chỉ dành cho Admin, O(pageSize) trên mỗi trang)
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
        sampleCodes.push(receipts[i].issueCode);
        if (sampleCodes.length >= 4) break;
      }
    }
    const extra = selectedIds.size - sampleCodes.length;
    if (extra > 0) {
      return `${sampleCodes.join(', ')} và ${extra.toLocaleString('vi-VN')} phiếu xuất khác`;
    }
    return sampleCodes.join(', ');
  }, [receipts, selectedIds]);



  // Chi tiết phiếu xuất phân trang
  const filteredDetailItems = useMemo(() => {
    if (!viewingReceipt) return [];
    const searchTerms = buildNormalizedSearchTerms(deferredDetailSearch);
    if (!searchTerms) return viewingReceipt.items;
    return viewingReceipt.items.filter(
      (it) =>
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
        matchesSearchField(it.supplier, searchTerms)
    );
  }, [viewingReceipt, deferredDetailSearch]);

  const pagedDetailItems = useMemo(() => {
    const start = (detailPage - 1) * detailPageSize;
    return filteredDetailItems.slice(start, start + detailPageSize);
  }, [filteredDetailItems, detailPage, detailPageSize]);

  const detailTotals = useMemo(
    () => sumOutboundItems(filteredDetailItems),
    [filteredDetailItems]
  );

  const viewingReceiptTotals = useMemo(
    () =>
      viewingReceipt
        ? sumOutboundItems(viewingReceipt.items)
        : { totalQuantity: 0, totalWeightKg: 0 },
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
            <div className="w-11 h-11 rounded-2xl bg-gradient-to-br from-blue-600 to-indigo-700 text-white flex items-center justify-center shadow-sm shrink-0">
              <ArrowUpRight className="w-5 h-5" />
            </div>
            <div>
              <h1 className="text-base sm:text-lg font-extrabold text-slate-900 tracking-tight">
                Quản Lý Phiếu Xuất Kho (QN-OPR-PR11-FM06)
              </h1>
              <p className="text-xs text-slate-500 mt-0.5 leading-relaxed">
                Lập &amp; in Phiếu Xuất Kho chuẩn PTSC Quảng Ngãi QLVT theo Người nhận, Đơn vị/Tổ/Nhóm, Số PYC/PĐX, Mã lô &amp; Khối lượng (Kg).
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {isAdmin && selectedIds.size > 0 && (
              <button
                type="button"
                onClick={() => setIsDeleteSelectedModalOpen(true)}
                className="flex items-center gap-1.5 px-3 py-2 rounded-xl bg-rose-600 hover:bg-rose-700 text-white text-xs font-semibold shadow-xs transition whitespace-nowrap"
                title="Xóa các phiếu xuất kho đã đánh dấu chọn"
              >
                <Trash2 className="w-4 h-4 shrink-0" />
                <span>Xóa Đã Chọn ({selectedIds.size.toLocaleString('vi-VN')})</span>
              </button>
            )}

            <button
              type="button"
              onClick={downloadOutboundTemplate}
              title="Tải tệp Excel mẫu chuẩn để chuẩn bị xuất kho"
              className="flex items-center gap-1.5 px-3 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-semibold transition whitespace-nowrap"
            >
              <Download className="w-4 h-4 text-slate-500 shrink-0" />
              <span>Mẫu Excel</span>
            </button>

            <button
              type="button"
              onClick={handleExportAllOutboundExcel}
              title="Xuất danh sách phiếu xuất kho ra file Excel"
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
              title="Lập Phiếu Xuất Kho Mới (Ctrl+Space)"
              className="flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold shadow-xs transition whitespace-nowrap"
            >
              <Plus className="w-4 h-4 shrink-0" />
              <span>Lập Phiếu Xuất</span>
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
                ? 'Vui lòng nhấn nút "Đồng Bộ Cloud" trên thanh tiêu đề để tải danh mục kho và phiếu xuất kho mới nhất.'
                : 'Vui lòng liên hệ Admin để cấp quyền các kho bãi bạn được phép xem và thao tác.'}
            </p>
          </div>
        </div>
      )}

      {/* KPI Summary Cards (Đồng bộ MGMER) */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <div className="bg-white rounded-2xl border border-slate-200/80 p-3.5 sm:p-4 shadow-xs">
          <div className="flex items-center justify-between text-xs text-slate-500 font-medium">
            <span>Tổng Phiếu Xuất</span>
            <ArrowUpRight className="w-4 h-4 text-rose-600" />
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
          <div className="text-[11px] text-slate-400 mt-0.5">Chi tiết vật tư xuất kho</div>
        </div>

        <div className="bg-white rounded-2xl border border-slate-200/80 p-3.5 sm:p-4 shadow-xs">
          <div className="flex items-center justify-between text-xs text-slate-500 font-medium">
            <span>Tổng Số Lượng</span>
            <Package className="w-4 h-4 text-blue-600" />
          </div>
          <div className="mt-1.5 text-xl sm:text-2xl font-extrabold text-blue-700 font-mono tabular-nums">
            {kpiSummary.totalQty.toLocaleString('vi-VN', { maximumFractionDigits: 4 })}
          </div>
          <div className="text-[11px] text-slate-400 mt-0.5">Tổng SL đã xuất kho</div>
        </div>

        <div className="bg-white rounded-2xl border border-slate-200/80 p-3.5 sm:p-4 shadow-xs">
          <div className="flex items-center justify-between text-xs text-slate-500 font-medium">
            <span>Tổng Khối Lượng</span>
            <Scale className="w-4 h-4 text-rose-600" />
          </div>
          <div className="mt-1.5 text-xl sm:text-2xl font-extrabold text-rose-700 font-mono tabular-nums">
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
              placeholder="Tìm Số phiếu (PXK...), Người nhận, Đơn vị, Số PYC/PĐX, Mã lô, Bản vẽ, Mã/Tên VT..."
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
              <option value="all">Tất cả kho xuất ({authorizedWarehouses.length})</option>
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

      {/* Thanh thao tác chọn xóa nhiều phiếu xuất (chỉ hiển thị cho Admin khi có chọn checkbox) */}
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
                  {receipts.length.toLocaleString('vi-VN')} phiếu xuất kho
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
                Xóa các phiếu xuất kho đã đánh dấu sẽ tự động hoàn trả lại tồn kho tương ứng và đồng bộ trên toàn hệ thống.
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

      {/* Main Outbound Receipts Table (Đồng bộ MGMER) */}
      <div className="bg-white rounded-2xl border border-slate-200/80 shadow-xs overflow-clip">
        <div className="overflow-x-auto">
          <table className="w-full min-w-[1060px] text-left text-xs">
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
                          ? 'Bỏ chọn các phiếu xuất trên trang này'
                          : 'Chọn tất cả các phiếu xuất trên trang này'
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
                    <span>Số Phiếu Xuất</span>
                    {renderSortIcon('code')}
                  </button>
                </th>
                <th className="p-3">
                  <button
                    type="button"
                    onClick={() => toggleSort('date')}
                    className="inline-flex items-center gap-1 hover:text-slate-900 whitespace-nowrap"
                  >
                    <span>Ngày Xuất</span>
                    {renderSortIcon('date')}
                  </button>
                </th>
                <th className="p-3">
                  <button
                    type="button"
                    onClick={() => toggleSort('pyc')}
                    className="inline-flex items-center gap-1 hover:text-slate-900 whitespace-nowrap"
                  >
                    <span>Số PYC / PĐX</span>
                    {renderSortIcon('pyc')}
                  </button>
                </th>
                <th className="p-3">
                  <button
                    type="button"
                    onClick={() => toggleSort('recipient')}
                    className="inline-flex items-center gap-1 hover:text-slate-900 whitespace-nowrap"
                  >
                    <span>Người Nhận &amp; Đơn Vị</span>
                    {renderSortIcon('recipient')}
                  </button>
                </th>
                <th className="p-3">
                  <button
                    type="button"
                    onClick={() => toggleSort('warehouse')}
                    className="inline-flex items-center gap-1 hover:text-slate-900 whitespace-nowrap"
                  >
                    <span>Kho Xuất</span>
                    {renderSortIcon('warehouse')}
                  </button>
                </th>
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
                      <ArrowUpRight className="w-9 h-9 text-slate-300 mx-auto" />
                      <div className="font-bold text-slate-700 text-sm">
                        Chưa có phiếu xuất kho nào phù hợp điều kiện lọc
                      </div>
                      <p className="text-xs text-slate-500 leading-relaxed">
                        Thử thay đổi bộ lọc tìm kiếm hoặc nhấn <strong>Lập Phiếu Xuất</strong> để tạo mới.
                      </p>
                    </div>
                  </td>
                </tr>
              ) : (
                pagedReceipts.map((r, idx) => {
                  const rowNum = (safeCurrentPage - 1) * pageSize + idx + 1;
                  const plDisplay =
                    r.packingListSummary || buildPackingListSummary(r.items.slice(0, 50));
                  const rowSums = sumOutboundItems(r.items);
                  const isRowSelected = isAdmin && selectedIds.has(r.id);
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
                            title={`Chọn phiếu xuất ${r.issueCode}`}
                          />
                        </td>
                      )}
                      <td className="p-3 text-center font-mono text-slate-400 tabular-nums">
                        {rowNum.toLocaleString('vi-VN')}
                      </td>
                      <td className="p-3">
                        <div className="font-mono font-bold text-rose-700 whitespace-nowrap" data-user-content="true">
                          {r.issueCode}
                        </div>
                        <div className="text-[11px] text-slate-400">
                          {r.outboundType === 'transfer' ? 'Xuất điều chuyển' : 'Xuất kho'}
                        </div>
                      </td>
                      <td className="p-3 font-mono text-slate-700 whitespace-nowrap tabular-nums">
                        {formatVoucherDateVi(r.issueDate)}
                      </td>
                      <td className="p-3">
                        {r.requestNo ? (
                          <div className="font-mono font-semibold text-blue-700 whitespace-nowrap" data-user-content="true">
                            {r.requestNo}
                          </div>
                        ) : (
                          <div className="text-slate-400 font-mono">—</div>
                        )}
                        {plDisplay && plDisplay !== 'N/A' && (
                          <div className="text-[11px] text-slate-400 font-mono truncate max-w-[180px]" data-user-content="true">
                            PL: {plDisplay}
                          </div>
                        )}
                        {r.notes && !r.notes.startsWith('Import thành công ') && (
                          <div className="text-[11px] text-slate-400 truncate max-w-[200px]" data-user-content="true">
                            {r.notes}
                          </div>
                        )}
                      </td>
                      <td className="p-3">
                        <div className="font-semibold text-slate-900 line-clamp-1 max-w-[200px]">
                          {r.recipientName ? (
                            <span data-user-content="true">{r.recipientName}</span>
                          ) : (
                            <span className="text-slate-400">—</span>
                          )}
                        </div>
                        {r.recipientDepartment && (
                          <div className="text-[11px] text-slate-500 truncate max-w-[200px]" data-user-content="true">
                            {r.recipientDepartment}
                          </div>
                        )}
                      </td>
                      <td className="p-3">
                        <div className="font-medium text-slate-800 whitespace-nowrap" data-user-content="true">
                          {r.warehouseName}
                        </div>
                        {r.departmentName && r.departmentName !== 'DỰ ÁN LTIA-4.9' && (
                          <div className="text-[11px] text-slate-400 truncate max-w-[180px]" data-user-content="true">
                            {r.departmentName}
                          </div>
                        )}
                      </td>
                      <td className="p-3 text-right font-mono font-bold text-slate-900 tabular-nums whitespace-nowrap">
                        {rowSums.totalQuantity.toLocaleString('vi-VN', { maximumFractionDigits: 4 })}
                      </td>
                      <td className="p-3 text-right font-mono font-bold text-rose-700 tabular-nums whitespace-nowrap">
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
                            title="Xem chi tiết phiếu xuất kho"
                          >
                            <Eye className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => setSelectedReceiptForPrint(r)}
                            className="p-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 transition"
                            title="In Phiếu Xuất Kho (Mẫu QN-OPR-PR11-FM06)"
                          >
                            <Printer className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => handleExportReceiptExcel(r)}
                            className="p-1.5 rounded-lg bg-emerald-50 hover:bg-emerald-100 text-emerald-700 transition"
                            title="Xuất phiếu xuất kho ra Excel (.xlsx)"
                          >
                            <FileSpreadsheet className="w-3.5 h-3.5" />
                          </button>
                          {isAdmin && (
                            <button
                              type="button"
                              onClick={() => openEditModal(r)}
                              className="p-1.5 rounded-lg bg-amber-50 hover:bg-amber-100 text-amber-700 transition"
                              title="Sửa phiếu xuất kho (Admin)"
                            >
                              <Pencil className="w-3.5 h-3.5" />
                            </button>
                          )}
                          {isAdmin && (
                            <button
                              type="button"
                              onClick={() => handleDeleteReceipt(r)}
                              className="p-1.5 rounded-lg bg-rose-50 hover:bg-rose-100 text-rose-700 transition"
                              title="Xóa phiếu xuất kho"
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
          itemLabel="phiếu xuất"
          sticky
        />
      </div>

      <OutboundFormModal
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

      {/* Modal Xem Chi Tiết Phiếu Xuất (Phân trang mượt cho phiếu >100.000 dòng) */}
      {viewingReceipt && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 backdrop-blur-sm p-2 sm:p-4 overscroll-contain">
          <ModalGuard
            title={`Chi Tiết Phiếu Xuất Kho: ${viewingReceipt.issueCode}`}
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
                      Phiếu Xuất Kho: {viewingReceipt.issueCode}
                    </h3>
                    <p className="text-xs text-slate-500 line-clamp-1">
                      <span>Ngày:</span> <span>{formatVoucherDateVi(viewingReceipt.issueDate)}</span> |{' '}
                      <span>Kho:</span> <span data-user-content="true">{viewingReceipt.warehouseName}</span> |{' '}
                      <span>{viewingReceipt.items.length.toLocaleString('vi-VN')} mục hàng</span> |{' '}
                      <span>Tổng SL:</span>{' '}
                      <strong className="text-rose-700 font-mono">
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
                  title="Xuất phiếu xuất kho ra Excel (.xlsx)"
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
                  <span>Xem & In Phiếu (FM06)</span>
                </button>
                {isAdmin && (
                  <button
                    onClick={() => {
                      const target = viewingReceipt;
                      setViewingReceipt(null);
                      openEditModal(target);
                    }}
                    className="flex items-center gap-1.5 px-3 py-1.5 h-[36px] bg-amber-50 hover:bg-amber-100 text-amber-800 border border-amber-200 rounded-lg text-xs font-semibold transition whitespace-nowrap"
                    title="Sửa phiếu xuất kho này (Admin)"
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
                    title="Xóa phiếu xuất kho này"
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
                  <span className="text-slate-400 block">Người nhận:</span>
                  <span className="font-bold text-slate-900" data-user-content="true">{viewingReceipt.recipientName}</span>
                </div>
                <div>
                  <span className="text-slate-400 block">Đơn vị/Tổ/Nhóm:</span>
                  <span className="font-semibold text-slate-900" data-user-content="true">
                    {viewingReceipt.recipientDepartment}
                  </span>
                </div>
                <div>
                  <span className="text-slate-400 block">Số PYC/PĐX:</span>
                  <span className="font-mono font-semibold text-blue-700" data-user-content="true">
                    {viewingReceipt.requestNo || '-'}
                  </span>
                </div>
                <div className="col-span-2 md:col-span-2">
                  <span className="text-slate-400 block">Lý do xuất kho:</span>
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
                  <span className="text-slate-400 block">Loại phiếu:</span>
                  <span className="font-semibold text-rose-700">
                    {viewingReceipt.outboundType === 'transfer'
                      ? 'Phiếu xuất điều chuyển'
                      : 'Phiếu xuất kho'}
                  </span>
                </div>
              </div>

              <div className="relative">
                <input
                  type="text"
                  data-quick-search="modal"
                  value={detailSearch}
                  onChange={(e) => {
                    setDetailSearch(e.target.value);
                    setDetailPage(1);
                  }}
                  placeholder="Tìm nhanh Mã vật tư, Tên vật tư, Số kiện, Mã lô, Bản vẽ trong phiếu xuất..."
                  className="w-full pl-9 pr-4 py-2.5 sm:py-2 bg-slate-50 border border-slate-200 rounded-xl text-base sm:text-xs focus:bg-white focus:ring-2 focus:ring-blue-500 outline-none"
                />
                <Search className="w-4 h-4 text-slate-400 absolute left-3 top-3 sm:top-2.5" />
              </div>

              <div className="border border-slate-200 rounded-xl overflow-clip bg-white">
                <div className="overflow-x-auto">
                  <table className="w-full min-w-[960px] text-left text-xs">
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
                        <th className="p-2.5">Ghi Chú</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {pagedDetailItems.length === 0 ? (
                        <tr>
                          <td colSpan={10} className="p-8 text-center text-slate-400">
                            Không tìm thấy mặt hàng phù hợp từ khóa.
                          </td>
                        </tr>
                      ) : (
                        pagedDetailItems.map((it, idx) => {
                          const globalIdx = (detailPage - 1) * detailPageSize + idx;
                          const pkgText =
                            it.packageNo && it.packageNo !== 'N/A' ? it.packageNo : '-';
                          const batchText =
                            it.batchCode && it.batchCode !== 'N/A' ? it.batchCode : '-';
                          const drawingText =
                            it.drawingNo && it.drawingNo !== 'N/A' ? it.drawingNo : '-';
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
                                {batchText}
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
                              <td className="p-2.5 text-right font-bold font-mono text-rose-700 tabular-nums">
                                {Number(it.weightKg || 0).toLocaleString('vi-VN', {
                                  minimumFractionDigits: 0,
                                  maximumFractionDigits: 2
                                })}
                              </td>
                              <td className="p-2.5 text-[11px] text-slate-600" data-user-content="true">
                                {it.note ?? it.purpose ?? ''}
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
                        <td className="p-2.5 text-right text-rose-700 font-mono tabular-nums">
                          {detailTotals.totalWeightKg.toLocaleString('vi-VN', {
                            minimumFractionDigits: 0,
                            maximumFractionDigits: 2
                          })}
                        </td>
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
        type="outbound"
        warehouses={authorizedWarehouses}
        onImportSuccess={handleExcelImportSuccess}
      />

      {/* Modal In Phiếu */}
      <ReceiptPrintModal
        isOpen={Boolean(selectedReceiptForPrint)}
        onClose={() => setSelectedReceiptForPrint(null)}
        outbound={selectedReceiptForPrint}
      />

      {/* Modal Xác Nhận Xóa 1 Phiếu Xuất */}
      <ConfirmDeleteModal
        isOpen={Boolean(receiptToDelete)}
        onClose={() => setReceiptToDelete(null)}
        onConfirm={confirmDeleteOutbound}
        title="Xác Nhận Xóa Phiếu Xuất Kho"
        itemName={
          receiptToDelete
            ? `Phiếu ${receiptToDelete.issueCode} (${receiptToDelete.recipientName || receiptToDelete.recipientDepartment})`
            : ''
        }
        itemType="phiếu xuất kho"
        warningText="Xóa phiếu xuất kho sẽ tự động hoàn trả lại số lượng và khối lượng tồn kho cho các kiện hàng liên quan. Bạn có chắc chắn muốn xóa không?"
      />

      {/* Modal Xác Nhận Xóa Nhiều Phiếu Xuất Đã Chọn */}
      <ConfirmDeleteModal
        isOpen={isDeleteSelectedModalOpen}
        onClose={() => setIsDeleteSelectedModalOpen(false)}
        onConfirm={confirmDeleteSelectedOutbound}
        title="Xác Nhận Xóa Nhiều Phiếu Xuất Kho"
        itemName={`${selectedIds.size.toLocaleString('vi-VN')} phiếu xuất đã chọn (${selectedReceiptsSummary})`}
        itemType="danh sách phiếu xuất kho"
        warningText="Toàn bộ các phiếu xuất kho đã đánh dấu sẽ bị xóa vĩnh viễn và tự động hoàn trả lại số lượng, khối lượng tồn kho cho các mặt hàng liên quan trên toàn hệ thống."
      />
    </div>
  );
};
