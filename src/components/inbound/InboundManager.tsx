import React, { useState, useEffect, useMemo, useDeferredValue, useRef } from 'react';
import { useAuth } from '../../context/AuthContext';
import { InboundReceipt, InboundItemDetail, Warehouse, MaterialItem, User } from '../../types/inventory';
import { StorageService } from '../../services/storage';
import { SyncService } from '../../services/syncService';
import { ExcelImportModal } from '../common/ExcelImportModal';
import { ReceiptPrintModal } from '../common/ReceiptPrintModal';
import { ConfirmDeleteModal } from '../common/ConfirmDeleteModal';
import { PaginationBar } from '../common/PaginationBar';
import { ModalGuard, ModalCloseButton, useModal } from '../../context/ModalContext';
import {
  computeInboundFormSnapshot,
  hasFormSnapshotChanged
} from '../../utils/voucherFormDirty';
import {
  applyExcelPasteToInboundItems,
  parseExcelClipboardGrid,
  shouldHandleBulkExcelPaste,
  type InboundPasteField
} from '../../utils/inboundExcelPaste';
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
  normKey,
  normUserKey,
  foldVietnameseAscii,
  roundQty,
  sumInboundItems,
  buildDeterministicItemId,
  generateNextInboundVoucherCode,
  resolveEditedInboundVoucherCode,
  voucherCodeHasDatePrecision,
  deriveWarehouseAbbrev,
  collectUsedMaterialCodeKeys,
  createInboundMaterialCodeResolver,
  getAuthorizedWarehouses,
  isWarehouseAuthorized
} from '../../utils/additiveMerge';
import { generateSequentialMaterialCode } from '../../utils/materialCodeGenerator';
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
  RefreshCw,
  PackageSearch,
  Hash,
  ChevronDown,
  X,
  ArrowUpDown,
  ArrowUp,
  ArrowDown,
  ShieldAlert,
  ClipboardPaste,
  Clock,
  Layers,
  Package,
  Scale
} from 'lucide-react';

const FORM_ITEM_PAGE_SIZE = 100;

export type ReceiptSortField =
  | 'date'
  | 'code'
  | 'deliverer'
  | 'warehouse'
  | 'items'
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

function isPlaceholderMetaValue(raw: string | undefined | null): boolean {
  const s = (raw || '').trim();
  if (!s) return true;
  const lower = s.toLowerCase();
  return (
    lower === 'n/a' ||
    lower === 'na' ||
    lower === '-' ||
    lower === '--' ||
    lower === 'đang cập nhật' ||
    lower === 'theo phiếu nhập' ||
    lower === 'đơn vị giao hàng' ||
    lower === 'nhiều nhà cung cấp' ||
    lower === 'nhiều nhà sản xuất'
  );
}

function isPlaceholderCategoryValue(raw: string | undefined | null): boolean {
  const s = (raw || '').trim();
  if (!s) return true;
  const lower = s.toLowerCase();
  return (
    lower === 'n/a' ||
    lower === 'na' ||
    lower === '-' ||
    lower === '--' ||
    lower === 'chung' ||
    lower === 'vật tư dự án' ||
    lower === 'hạng mục dự án' ||
    lower === 'hạng mục lắp đặt'
  );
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
  const { requestClose } = useModal();
  const [receipts, setReceipts] = useState<InboundReceipt[]>([]);
  const [warehouses, setWarehouses] = useState<Warehouse[]>([]);
  const [materials, setMaterials] = useState<MaterialItem[]>([]);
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

  // Form New Inbound State (Theo mẫu QN-OPR-PR11-FM05.01 + Logistics)
  const [receiptCode, setReceiptCode] = useState('');
  const [isCodeManuallyEdited, setIsCodeManuallyEdited] = useState(false);
  const [receiptDate, setReceiptDate] = useState(new Date().toISOString().slice(0, 10));
  const [selectedWarehouseId, setSelectedWarehouseId] = useState('');
  const [formDepartmentName, setFormDepartmentName] = useState('');
  const [formDeliverer, setFormDeliverer] = useState('');
  const [formContractNo, setFormContractNo] = useState('');
  const [formRequestNo, setFormRequestNo] = useState('');
  const [formNotes, setFormNotes] = useState('');
  const [formCategory, setFormCategory] = useState('');
  const [formInboundType, setFormInboundType] = useState<'new' | 'return'>('new');
  const [formAttachedDocs, setFormAttachedDocs] = useState('');

  // Trường Logistics bổ sung
  const [formSupplier, setFormSupplier] = useState('');
  const [formManufacturer, setFormManufacturer] = useState('');
  const [formShipment, setFormShipment] = useState('');
  const [formPackingListNo, setFormPackingListNo] = useState('');
  const [formDriverVehicle, setFormDriverVehicle] = useState('');
  const [formStorageLocation, setFormStorageLocation] = useState('');

  // Chế độ chỉnh sửa phiếu nhập kho (chỉ dành cho Admin; null = lập phiếu mới)
  const [editingReceipt, setEditingReceipt] = useState<InboundReceipt | null>(null);
  const lastEditScopeRef = useRef<{
    year: string;
    whId: string;
    date: string;
    origWhId: string;
  } | null>(null);
  const initialEditSupplierRef = useRef<string>('');
  const initialEditManufacturerRef = useRef<string>('');
  const initialEditCategoryRef = useRef<string>('');
  const initialFormSnapshotRef = useRef<string | null>(null);
  const voucherFormRef = useRef<HTMLFormElement | null>(null);
  const voucherSubmitBtnRef = useRef<HTMLButtonElement | null>(null);

  // Danh sách dòng vật tư trong phiếu + tìm kiếm/phân trang cho phiếu lớn
  const [formItems, setFormItems] = useState<InboundItemDetail[]>([]);
  const formItemsRef = useRef<InboundItemDetail[]>([]);
  formItemsRef.current = formItems;
  const [formItemSearch, setFormItemSearch] = useState('');
  const [formItemPage, setFormItemPage] = useState(1);
  const [formError, setFormError] = useState('');
  const [pasteNotice, setPasteNotice] = useState<string | null>(null);
  const pasteNoticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Ghi nhớ các dòng đang sử dụng mã vật tư tạo tự động theo quy tắc Kho-Hạng mục-STT
  const autoCodedRowIdsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    if (!isCreateModalOpen) {
      autoCodedRowIdsRef.current.clear();
    }
  }, [isCreateModalOpen]);

  // Trường chọn nhanh & hộp thoại chọn nhiều từ Danh mục vật tư có sẵn
  const [quickCatalogQuery, setQuickCatalogQuery] = useState('');
  const [isQuickCatalogOpen, setIsQuickCatalogOpen] = useState(false);
  const [isCatalogModalOpen, setIsCatalogModalOpen] = useState(false);
  const [catalogTargetRowIdx, setCatalogTargetRowIdx] = useState<number | null>(null);
  const [catalogSearch, setCatalogSearch] = useState('');
  const deferredCatalogSearch = useDeferredValue(catalogSearch);
  const [catalogCategoryFilter, setCatalogCategoryFilter] = useState('all');
  const [catalogPage, setCatalogPage] = useState(1);
  const [catalogPageSize, setCatalogPageSize] = useState(50);

  const showToast = (message: string, type: 'success' | 'error' = 'success') => {
    setToast({ message, type });
    setTimeout(() => setToast(null), 3500);
  };

  const loadData = () => {
    setReceipts(StorageService.getInboundReceipts());
    setWarehouses(StorageService.getWarehouses());
    setMaterials(StorageService.getMaterials());
    setUsers(StorageService.getUsers());
  };

  useEffect(() => {
    loadData();
    return StorageService.subscribe(loadData);
  }, []);

  useEffect(() => {
    if (!isCreateModalOpen) {
      setPasteNotice(null);
      if (pasteNoticeTimerRef.current) {
        clearTimeout(pasteNoticeTimerRef.current);
        pasteNoticeTimerRef.current = null;
      }
    }
    return () => {
      if (pasteNoticeTimerRef.current) {
        clearTimeout(pasteNoticeTimerRef.current);
        pasteNoticeTimerRef.current = null;
      }
    };
  }, [isCreateModalOpen]);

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

  // Map tra cứu nhanh danh mục vật tư O(1) khi mở form lập phiếu
  const materialMap = useMemo(() => {
    const map = new Map<string, MaterialItem>();
    for (let i = 0; i < materials.length; i++) {
      map.set(materials[i].code.toLowerCase(), materials[i]);
    }
    return map;
  }, [materials]);

  const materialNameMap = useMemo(() => {
    const map = new Map<string, MaterialItem>();
    for (let i = 0; i < materials.length; i++) {
      const key = (materials[i].name || '').normalize('NFC').trim().toLowerCase();
      if (key && !map.has(key)) {
        map.set(key, materials[i]);
      }
    }
    return map;
  }, [materials]);

  const availableStorageLocations = useMemo(() => {
    const set = new Set<string>();
    for (let i = 0; i < receipts.length; i++) {
      const items = receipts[i].items || [];
      for (let j = 0; j < items.length; j++) {
        const raw = (items[j]?.storageLocation || '').trim();
        if (!raw) continue;
        const parts = raw.split(/\s*\|\s*/);
        for (let k = 0; k < parts.length; k++) {
          const p = parts[k].trim();
          if (p && p.toUpperCase() !== 'N/A' && p !== '-') {
            set.add(p);
          }
        }
      }
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b, 'vi')).slice(0, 200);
  }, [receipts]);

  const availableManufacturers = useMemo(() => {
    const set = new Set<string>();
    for (let i = 0; i < receipts.length; i++) {
      const rMaker = (receipts[i].manufacturer || '').trim();
      if (!isPlaceholderMetaValue(rMaker)) set.add(rMaker);
      const items = receipts[i].items || [];
      for (let j = 0; j < items.length; j++) {
        const m = (items[j]?.manufacturer || '').trim();
        if (!isPlaceholderMetaValue(m)) set.add(m);
      }
    }
    for (let i = 0; i < materials.length; i++) {
      const m = (materials[i].manufacturer || '').trim();
      if (!isPlaceholderMetaValue(m)) set.add(m);
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b, 'vi')).slice(0, 200);
  }, [receipts, materials]);

  const availableSuppliers = useMemo(() => {
    const set = new Set<string>();
    for (let i = 0; i < receipts.length; i++) {
      const rSup = (receipts[i].supplier || '').trim();
      if (!isPlaceholderMetaValue(rSup)) set.add(rSup);
      const items = receipts[i].items || [];
      for (let j = 0; j < items.length; j++) {
        const s = (items[j]?.supplier || '').trim();
        if (!isPlaceholderMetaValue(s)) set.add(s);
      }
    }
    for (let i = 0; i < materials.length; i++) {
      const s = (materials[i].supplier || '').trim();
      if (!isPlaceholderMetaValue(s)) set.add(s);
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b, 'vi')).slice(0, 200);
  }, [receipts, materials]);

  const availableCategories = useMemo(() => {
    const set = new Set<string>();
    for (let i = 0; i < receipts.length; i++) {
      const rCat = (receipts[i].category || '').trim();
      if (!isPlaceholderCategoryValue(rCat)) set.add(rCat);
      const items = receipts[i].items || [];
      for (let j = 0; j < items.length; j++) {
        const c = (items[j]?.category || '').trim();
        if (!isPlaceholderCategoryValue(c)) set.add(c);
      }
    }
    for (let i = 0; i < materials.length; i++) {
      const c = (materials[i].category || '').trim();
      if (!isPlaceholderCategoryValue(c)) set.add(c);
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b, 'vi')).slice(0, 200);
  }, [receipts, materials]);

  const createBlankInboundItem = (idxOffset = 0): InboundItemDetail => ({
    id: `item-${Date.now()}-${idxOffset}-${Math.random().toString(36).substring(2, 6)}`,
    materialCode: '',
    materialName: '',
    unit: 'Ống',
    batchCode: '',
    packingListNo: formPackingListNo || '',
    shipment: formShipment || '',
    packageNo: '',
    packageName: '',
    category: '',
    drawingNo: '',
    manufacturer: formManufacturer || '',
    supplier: formSupplier || '',
    weightKg: 0,
    quantity: 1,
    unitPrice: 0,
    totalPrice: 0,
    storageLocation: formStorageLocation.trim(),
    conditionNote: '',
    note: ''
  });

  const buildInboundItemFromMaterial = (
    mat: MaterialItem,
    idxOffset = 0
  ): InboundItemDetail => {
    const defaultQty = 1;
    const unitW = Number(mat.unitWeightKg) || 0;
    const defaultWeight = unitW > 0 ? Math.round(unitW * defaultQty * 100) / 100 : 0;
    const matPkg = (mat.packageNo && mat.packageNo !== 'N/A' ? mat.packageNo : '').trim();

    return {
      id: `item-${Date.now()}-${idxOffset}-${Math.random().toString(36).substring(2, 6)}`,
      materialCode: mat.code || '',
      materialName: mat.name || '',
      unit: mat.unit || 'Ống',
      batchCode: '',
      packingListNo: mat.packingListNo || formPackingListNo || '',
      shipment: mat.shipment || formShipment || '',
      packageNo: matPkg,
      packageName: matPkg ? `Kiện ${matPkg}` : '',
      category: mat.category && mat.category !== 'Chung' ? mat.category : '',
      drawingNo: mat.drawingNo && mat.drawingNo !== 'N/A' ? mat.drawingNo : '',
      manufacturer:
        (mat.manufacturer && mat.manufacturer !== 'N/A' ? mat.manufacturer : '') ||
        formManufacturer ||
        '',
      supplier:
        (mat.supplier && mat.supplier !== 'N/A' ? mat.supplier : '') ||
        formSupplier ||
        '',
      weightKg: defaultWeight,
      quantity: defaultQty,
      unitPrice: 0,
      totalPrice: 0,
      storageLocation: formStorageLocation.trim(),
      conditionNote: '',
      note: ''
    };
  };

  const applyMaterialToRow = (targetIdx: number, mat: MaterialItem) => {
    setFormItems((prev) => {
      if (targetIdx < 0 || targetIdx >= prev.length) return prev;
      const copy = [...prev];
      const existing = copy[targetIdx];
      const qty = existing.quantity > 0 ? roundQty(existing.quantity) : 1;
      const uPrice = Math.max(0, Number(existing.unitPrice) || 0);
      const unitW = Number(mat.unitWeightKg) || 0;
      const matPkg = (mat.packageNo && mat.packageNo !== 'N/A' ? mat.packageNo : '').trim();
      const resolvedPkg = (existing.packageNo || '').trim() || matPkg;

      copy[targetIdx] = {
        ...existing,
        materialCode: mat.code || '',
        materialName: mat.name || '',
        unit: mat.unit || existing.unit || 'Ống',
        batchCode: (existing.batchCode || '').trim(),
        packingListNo: existing.packingListNo || mat.packingListNo || formPackingListNo || '',
        shipment: existing.shipment || mat.shipment || formShipment || '',
        packageNo: resolvedPkg,
        packageName: existing.packageName || (resolvedPkg ? `Kiện ${resolvedPkg}` : ''),
        category:
          (mat.category && mat.category !== 'Chung' ? mat.category : '') ||
          existing.category ||
          '',
        drawingNo:
          (mat.drawingNo && mat.drawingNo !== 'N/A' ? mat.drawingNo : '') ||
          existing.drawingNo ||
          '',
        manufacturer:
          (mat.manufacturer && mat.manufacturer !== 'N/A' ? mat.manufacturer : '') ||
          existing.manufacturer ||
          formManufacturer ||
          '',
        supplier:
          (mat.supplier && mat.supplier !== 'N/A' ? mat.supplier : '') ||
          existing.supplier ||
          formSupplier ||
          '',
        quantity: qty,
        weightKg:
          unitW > 0
            ? Math.round(unitW * qty * 100) / 100
            : Number(existing.weightKg) || 0,
        totalPrice: Math.round(qty * uPrice * 100) / 100
      };
      return copy;
    });
    setFormError('');
  };

  const handleQuickPickMaterial = (mat: MaterialItem) => {
    setFormItemSearch('');
    setFormItems((prev) => {
      const blankIdx = prev.findIndex(
        (it) => !it.materialCode.trim() && !it.materialName.trim()
      );
      if (blankIdx !== -1) {
        const copy = [...prev];
        copy[blankIdx] = buildInboundItemFromMaterial(mat, blankIdx);
        setFormItemPage(Math.max(1, Math.ceil((blankIdx + 1) / FORM_ITEM_PAGE_SIZE)));
        return copy;
      }
      const next = [...prev, buildInboundItemFromMaterial(mat, prev.length)];
      setFormItemPage(Math.max(1, Math.ceil(next.length / FORM_ITEM_PAGE_SIZE)));
      return next;
    });
    setQuickCatalogQuery('');
    setIsQuickCatalogOpen(false);
    setFormError('');
  };

  const openCatalogPicker = (rowIdx: number | null = null) => {
    StorageService.syncMaterialsFromReceipts();
    setMaterials(StorageService.getMaterials());
    setCatalogTargetRowIdx(rowIdx);
    setCatalogSearch('');
    setCatalogCategoryFilter('all');
    setCatalogPage(1);
    setIsQuickCatalogOpen(false);
    setIsCatalogModalOpen(true);
  };

  const toggleCatalogMaterialSelection = (mat: MaterialItem) => {
    if (catalogTargetRowIdx !== null) {
      applyMaterialToRow(catalogTargetRowIdx, mat);
      setIsCatalogModalOpen(false);
      setCatalogTargetRowIdx(null);
      return;
    }

    const codeKey = normKey(mat.code);
    setFormItemSearch('');
    setFormItems((prev) => {
      const exists = prev.some((it) => normKey(it.materialCode) === codeKey);
      if (exists) {
        const filtered = prev.filter((it) => normKey(it.materialCode) !== codeKey);
        return filtered.length > 0 ? filtered : [createBlankInboundItem(0)];
      }
      const nonBlank = prev.filter(
        (it) => it.materialCode.trim() || it.materialName.trim()
      );
      const next = [...nonBlank, buildInboundItemFromMaterial(mat, nonBlank.length)];
      setFormItemPage(Math.max(1, Math.ceil(next.length / FORM_ITEM_PAGE_SIZE)));
      return next;
    });
    setFormError('');
  };

  const generateNextPnkCode = (
    existingList: InboundReceipt[],
    targetDateStr?: string,
    targetWh?: Warehouse | null
  ): string => {
    return generateNextInboundVoucherCode(existingList, targetDateStr, targetWh);
  };

  // Tự động nhảy sang số phiếu kế tiếp theo Kho đang chọn & Ngày/Tháng/Năm lập phiếu (cả khi lập mới và khi sửa phiếu)
  useEffect(() => {
    if (!isCreateModalOpen || isCodeManuallyEdited) return;
    const normDate = formatExcelDate(receiptDate) || receiptDate;
    const parsedYear = parseInt((normDate || '').slice(0, 4), 10);
    if (!normDate || isNaN(parsedYear) || parsedYear < 1990 || parsedYear > 2099) return;

    const activeWhList = isAdmin ? warehouses : authorizedWarehouses;
    const targetWh = activeWhList.find((w) => w.id === selectedWarehouseId) || activeWhList[0];
    const curYear = String(parsedYear);
    const curWhId = targetWh?.id || selectedWarehouseId || '';

    if (!editingReceipt) {
      const nextCode = generateNextPnkCode(receipts, normDate, targetWh);
      setReceiptCode((prev) => (prev !== nextCode ? nextCode : prev));
      return;
    }

    const prevScope = lastEditScopeRef.current;
    const isDateGranular = voucherCodeHasDatePrecision(editingReceipt.receiptCode);
    if (prevScope) {
      const sameRelevantScope = isDateGranular
        ? prevScope.date === normDate && prevScope.whId === curWhId
        : prevScope.year === curYear && prevScope.whId === curWhId;
      if (sameRelevantScope) return;
    }

    const origWhId = prevScope?.origWhId || curWhId;
    lastEditScopeRef.current = {
      year: curYear,
      whId: curWhId,
      date: normDate,
      origWhId
    };
    const nextCode = resolveEditedInboundVoucherCode(
      receipts,
      editingReceipt,
      normDate,
      targetWh,
      origWhId
    );
    setReceiptCode((prev) => (prev !== nextCode ? nextCode : prev));
  }, [
    receipts,
    warehouses,
    authorizedWarehouses,
    isAdmin,
    selectedWarehouseId,
    isCreateModalOpen,
    editingReceipt,
    isCodeManuallyEdited,
    receiptDate
  ]);

  const openCreateModalRef = useRef<() => void>(() => {});
  const lastAutoOpenTokenRef = useRef<number>(0);
  const lastQuickSearchTokenRef = useRef<number>(0);

  const openCreateModal = () => {
    StorageService.syncMaterialsFromReceipts();
    const mats = StorageService.getMaterials();
    const currentReceipts = StorageService.getInboundReceipts();
    const whList = StorageService.getWarehouses();
    const allowedWhList = getAuthorizedWarehouses(whList, currentUser);
    if (!isAdmin && allowedWhList.length === 0) {
      showToast('Tài khoản của bạn chưa được Admin phân quyền thao tác trên kho bãi nào.', 'error');
      return;
    }
    const defaultWh = allowedWhList[0] || null;
    const initialWhId = defaultWh?.id || '';
    const todayDate = new Date().toISOString().slice(0, 10);
    const initialItems: InboundItemDetail[] = [
      {
        id: `item-${Date.now()}`,
        materialCode: '',
        materialName: '',
        unit: 'Ống',
        batchCode: '',
        packingListNo: '',
        shipment: '',
        packageNo: '',
        packageName: '',
        category: '',
        drawingNo: '',
        manufacturer: '',
        supplier: '',
        weightKg: 0,
        quantity: 1,
        unitPrice: 0,
        totalPrice: 0,
        storageLocation: '',
        conditionNote: '',
        note: ''
      }
    ];
    lastEditScopeRef.current = null;
    setReceipts(currentReceipts);
    setWarehouses(whList);
    setEditingReceipt(null);
    setMaterials(mats);
    setIsCodeManuallyEdited(false);
    setSelectedWarehouseId(initialWhId);
    setReceiptDate(todayDate);
    setReceiptCode(generateNextPnkCode(currentReceipts, todayDate, defaultWh));

    setFormDepartmentName('');
    setFormDeliverer('');
    setFormContractNo('');
    setFormRequestNo('');
    setFormNotes('');
    setFormCategory('');
    setFormInboundType('new');
    setFormAttachedDocs('');

    setFormSupplier('');
    setFormManufacturer('');
    initialEditSupplierRef.current = '';
    initialEditManufacturerRef.current = '';
    initialEditCategoryRef.current = '';
    setFormShipment('');
    setFormPackingListNo('');
    setFormDriverVehicle('');
    setFormStorageLocation('');
    setFormError('');
    setFormItemSearch('');
    setFormItemPage(1);
    setQuickCatalogQuery('');
    setIsQuickCatalogOpen(false);
    setFormItems(initialItems);

    initialFormSnapshotRef.current = computeInboundFormSnapshot({
      receiptCode: '',
      receiptDate: todayDate,
      selectedWarehouseId: initialWhId,
      formDepartmentName: '',
      formDeliverer: '',
      formContractNo: '',
      formRequestNo: '',
      formNotes: '',
      formCategory: '',
      formInboundType: 'new',
      formAttachedDocs: '',
      formSupplier: '',
      formManufacturer: '',
      formShipment: '',
      formPackingListNo: '',
      formDriverVehicle: '',
      formStorageLocation: '',
      formItems: initialItems
    });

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

    StorageService.syncMaterialsFromReceipts();
    const mats = StorageService.getMaterials();
    const currentReceipts = StorageService.getInboundReceipts();
    const whList = StorageService.getWarehouses();
    const matchedWh =
      whList.find((w) => w.id === rcp.warehouseId) ||
      whList.find((w) => normUserKey(w.name) === normUserKey(rcp.warehouseName)) ||
      whList[0] ||
      null;
    const initialWhId = matchedWh?.id || rcp.warehouseId || '';
    const initialDate = formatExcelDate(rcp.receiptDate) || new Date().toISOString().slice(0, 10);

    lastEditScopeRef.current = {
      year: initialDate.slice(0, 4),
      whId: initialWhId,
      date: initialDate,
      origWhId: initialWhId
    };
    const initialCode = rcp.receiptCode || '';
    const initialDepartmentName =
      rcp.departmentName && rcp.departmentName !== 'DỰ ÁN LTIA-4.9' ? rcp.departmentName : '';
    const rawDeliverer =
      rcp.delivererName && rcp.delivererName !== 'Nhập từ File Excel tự động'
        ? rcp.delivererName
        : rcp.supplier &&
            rcp.supplier !== 'Nhiều nhà cung cấp' &&
            rcp.supplier !== 'Theo phiếu nhập' &&
            rcp.supplier !== 'Đơn vị giao hàng'
          ? rcp.supplier
          : rcp.delivererName || '';
    const initialContractNo = rcp.contractNo || '';
    const initialRequestNo = rcp.requestNo || '';
    const initialNotes =
      rcp.notes && !rcp.notes.startsWith('Import thành công ') ? rcp.notes : '';
    const distinctEditCategories = new Set(
      (rcp.items || [])
        .map((it) => (it.category || '').trim())
        .filter((c) => !isPlaceholderCategoryValue(c))
    );
    const initialCategory = !isPlaceholderCategoryValue(rcp.category)
      ? (rcp.category || '').trim()
      : distinctEditCategories.size === 1
        ? Array.from(distinctEditCategories)[0]
        : '';
    const initialInboundType: 'new' | 'return' = rcp.inboundType || 'new';
    const initialAttachedDocs = rcp.attachedDocs || '';

    const distinctEditSuppliers = new Set(
      (rcp.items || [])
        .map((it) => (it.supplier || '').trim())
        .filter((s) => !isPlaceholderMetaValue(s))
    );
    const resolvedEditSupplier = !isPlaceholderMetaValue(rcp.supplier)
      ? (rcp.supplier || '').trim()
      : distinctEditSuppliers.size === 1
        ? Array.from(distinctEditSuppliers)[0]
        : '';
    const distinctEditManufacturers = new Set(
      (rcp.items || [])
        .map((it) => (it.manufacturer || '').trim())
        .filter((m) => !isPlaceholderMetaValue(m))
    );
    const resolvedEditManufacturer = !isPlaceholderMetaValue(rcp.manufacturer)
      ? (rcp.manufacturer || '').trim()
      : distinctEditManufacturers.size === 1
        ? Array.from(distinctEditManufacturers)[0]
        : '';
    const initialShipment =
      rcp.shipment && rcp.shipment !== 'N/A' && rcp.shipment !== 'SHP-EXCEL' ? rcp.shipment : '';
    const initialPackingListNo =
      rcp.packingListNo && rcp.packingListNo !== 'PL-EXCEL' ? rcp.packingListNo : '';
    const initialDriverVehicle = rcp.driverVehicleNo || '';
    const distinctEditLocations = new Set(
      (rcp.items || [])
        .map((it) => (it.storageLocation || '').trim())
        .filter((loc) => loc && loc.toUpperCase() !== 'N/A')
    );
    const initialStorageLocation =
      distinctEditLocations.size === 1 ? Array.from(distinctEditLocations)[0] : '';

    const clonedItems: InboundItemDetail[] = (rcp.items || []).map((it, idx) => ({
      ...it,
      id: it.id || `item-edit-${Date.now()}-${idx}`,
      packageNo: it.packageNo ?? '',
      batchCode: it.batchCode ?? '',
      drawingNo: it.drawingNo && it.drawingNo !== 'N/A' ? it.drawingNo : '',
      storageLocation: (it.storageLocation || '').trim(),
      note: it.note ?? it.conditionNote ?? ''
    }));
    const initialItems: InboundItemDetail[] =
      clonedItems.length > 0
        ? clonedItems
        : [
            {
              id: `item-${Date.now()}`,
              materialCode: '',
              materialName: '',
              unit: 'Ống',
              batchCode: '',
              packingListNo: '',
              shipment: '',
              packageNo: '',
              packageName: '',
              category: '',
              drawingNo: '',
              manufacturer: '',
              supplier: '',
              weightKg: 0,
              quantity: 1,
              unitPrice: 0,
              totalPrice: 0,
              storageLocation: '',
              conditionNote: '',
              note: ''
            }
          ];

    setReceipts(currentReceipts);
    setWarehouses(whList);
    setMaterials(mats);
    setEditingReceipt(rcp);
    setIsCodeManuallyEdited(false);
    setReceiptCode(initialCode);
    setReceiptDate(initialDate);
    setSelectedWarehouseId(initialWhId);
    setFormDepartmentName(initialDepartmentName);
    setFormDeliverer(rawDeliverer);
    setFormContractNo(initialContractNo);
    setFormRequestNo(initialRequestNo);
    setFormNotes(initialNotes);
    setFormCategory(initialCategory);
    setFormInboundType(initialInboundType);
    setFormAttachedDocs(initialAttachedDocs);
    setFormSupplier(resolvedEditSupplier);
    setFormManufacturer(resolvedEditManufacturer);
    initialEditSupplierRef.current = resolvedEditSupplier;
    initialEditManufacturerRef.current = resolvedEditManufacturer;
    initialEditCategoryRef.current = initialCategory;
    setFormShipment(initialShipment);
    setFormPackingListNo(initialPackingListNo);
    setFormDriverVehicle(initialDriverVehicle);
    setFormStorageLocation(initialStorageLocation);
    setFormError('');
    setFormItemSearch('');
    setFormItemPage(1);
    setQuickCatalogQuery('');
    setIsQuickCatalogOpen(false);
    setFormItems(initialItems);

    initialFormSnapshotRef.current = computeInboundFormSnapshot({
      receiptCode: initialCode,
      receiptDate: initialDate,
      selectedWarehouseId: initialWhId,
      formDepartmentName: initialDepartmentName,
      formDeliverer: rawDeliverer,
      formContractNo: initialContractNo,
      formRequestNo: initialRequestNo,
      formNotes: initialNotes,
      formCategory: initialCategory,
      formInboundType: initialInboundType,
      formAttachedDocs: initialAttachedDocs,
      formSupplier: resolvedEditSupplier,
      formManufacturer: resolvedEditManufacturer,
      formShipment: initialShipment,
      formPackingListNo: initialPackingListNo,
      formDriverVehicle: initialDriverVehicle,
      formStorageLocation: initialStorageLocation,
      formItems: initialItems
    });

    setIsCreateModalOpen(true);
  };

  const currentFormSnapshot = useMemo(() => {
    if (!isCreateModalOpen) return '';
    return computeInboundFormSnapshot({
      receiptCode: editingReceipt || isCodeManuallyEdited ? receiptCode : '',
      receiptDate,
      selectedWarehouseId,
      formDepartmentName,
      formDeliverer,
      formContractNo,
      formRequestNo,
      formNotes,
      formCategory,
      formInboundType,
      formAttachedDocs,
      formSupplier,
      formManufacturer,
      formShipment,
      formPackingListNo,
      formDriverVehicle,
      formStorageLocation,
      formItems
    });
  }, [
    isCreateModalOpen,
    editingReceipt,
    isCodeManuallyEdited,
    receiptCode,
    receiptDate,
    selectedWarehouseId,
    formDepartmentName,
    formDeliverer,
    formContractNo,
    formRequestNo,
    formNotes,
    formCategory,
    formInboundType,
    formAttachedDocs,
    formSupplier,
    formManufacturer,
    formShipment,
    formPackingListNo,
    formDriverVehicle,
    formStorageLocation,
    formItems
  ]);

  const isFormDirty = useMemo(
    () =>
      isCreateModalOpen &&
      hasFormSnapshotChanged(initialFormSnapshotRef.current, currentFormSnapshot),
    [isCreateModalOpen, currentFormSnapshot]
  );

  const closeFormModalImmediately = () => {
    setIsCreateModalOpen(false);
    setEditingReceipt(null);
    initialFormSnapshotRef.current = null;
  };

  const triggerFormSubmit = () => {
    const formEl = voucherFormRef.current;
    if (formEl && typeof formEl.requestSubmit === 'function') {
      formEl.requestSubmit();
      return;
    }
    voucherSubmitBtnRef.current?.click();
  };

  const formModalGuardTitle = editingReceipt
    ? `Chỉnh Sửa Phiếu Nhập Kho: ${editingReceipt.receiptCode}`
    : 'Lập Phiếu Nhập Kho Mới';

  const handleRequestCloseFormModal = () => {
    if (isFormDirty) {
      requestClose({
        title: formModalGuardTitle,
        trigger: 'close',
        onConfirmClose: closeFormModalImmediately,
        onSave: triggerFormSubmit
      });
      return;
    }
    closeFormModalImmediately();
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

  const addNewItemRow = () => {
    setFormItemSearch('');
    setFormItems((prev) => {
      const next: InboundItemDetail[] = [...prev, createBlankInboundItem(prev.length)];
      setFormItemPage(Math.max(1, Math.ceil(next.length / FORM_ITEM_PAGE_SIZE)));
      return next;
    });
  };

  const removeItemRow = (idx: number) => {
    setFormItems((prev) => {
      const next = prev.filter((_, i) => i !== idx);
      return next.length > 0 ? next : [createBlankInboundItem(0)];
    });
  };

  const getActiveFormWarehouse = () => {
    const availableWhList = isAdmin ? warehouses : authorizedWarehouses;
    return (
      availableWhList.find((w) => w.id === selectedWarehouseId) ||
      warehouses.find((w) => w.id === selectedWarehouseId) ||
      availableWhList[0] ||
      warehouses[0]
    );
  };

  const collectAllUsedCodesForForm = (
    itemsSnapshot: InboundItemDetail[],
    excludeRowIds?: string | Set<string>
  ) =>
    collectUsedMaterialCodeKeys({
      materials: StorageService.getMaterials(),
      inbounds: StorageService.getInboundReceipts(),
      outbounds: StorageService.getOutboundReceipts(),
      osd: StorageService.getOsdReceipts(),
      extraCodes: itemsSnapshot
        .filter((it) => {
          if (!excludeRowIds) return true;
          if (typeof excludeRowIds === 'string') return it.id !== excludeRowIds;
          return !excludeRowIds.has(it.id);
        })
        .map((it) => it.materialCode)
    });

  // Cập nhật lại mã tự động cho các dòng mới khi người dùng đổi Kho hoặc Hạng mục trên phiếu
  useEffect(() => {
    if (!isCreateModalOpen || autoCodedRowIdsRef.current.size === 0) return;
    const autoIds = autoCodedRowIdsRef.current;
    const wh = getActiveFormWarehouse();
    const headerCat = formCategory.trim();

    setFormItems((prev) => {
      const hasAnyAutoRow = prev.some((it) => autoIds.has(it.id) && it.materialName.trim().length > 0);
      if (!hasAnyAutoRow) return prev;

      const usedCodes = collectAllUsedCodesForForm(prev, autoIds);
      const nameToCode = new Map<string, string>();
      for (const row of prev) {
        if (autoIds.has(row.id)) continue;
        const nKey = row.materialName.normalize('NFC').trim().toLowerCase();
        const cVal = row.materialCode.trim();
        if (nKey && cVal && !nameToCode.has(nKey)) {
          nameToCode.set(nKey, cVal);
        }
      }

      let changed = false;
      const next = prev.map((it) => {
        if (!autoIds.has(it.id)) return it;
        const cleanName = it.materialName.trim();
        if (!cleanName) return it;

        const nameKey = cleanName.normalize('NFC').toLowerCase();
        let nextCode = nameToCode.get(nameKey);
        if (!nextCode) {
          const effCat = (it.category || '').trim() || headerCat;
          nextCode = generateSequentialMaterialCode({
            usedCodes,
            warehouse: wh,
            category: effCat
          });
          nameToCode.set(nameKey, nextCode);
        }

        if (nextCode !== it.materialCode) {
          changed = true;
          return { ...it, materialCode: nextCode };
        }
        return it;
      });

      return changed ? next : prev;
    });
  }, [selectedWarehouseId, formCategory, isCreateModalOpen]);

  const generateCodeForRowById = (
    rowId: string,
    options?: { forceNew?: boolean }
  ) => {
    const snapshot = formItemsRef.current;
    const targetRow = snapshot.find((it) => it.id === rowId);
    if (!targetRow) return;

    const cleanName = (targetRow.materialName || '').trim();
    const nameKey = cleanName ? cleanName.normalize('NFC').toLowerCase() : '';

    if (!options?.forceNew && nameKey) {
      const existingCatalog = materialNameMap.get(nameKey);
      if (existingCatalog?.code) {
        setFormItems((prev) =>
          prev.map((it) =>
            it.id === rowId
              ? {
                  ...it,
                  materialCode: existingCatalog.code,
                  unit: it.unit || existingCatalog.unit || 'Ống',
                  category: it.category || existingCatalog.category || it.category,
                  drawingNo:
                    (!it.drawingNo || it.drawingNo === 'N/A') && existingCatalog.drawingNo
                      ? existingCatalog.drawingNo
                      : it.drawingNo
                }
              : it
          )
        );
        autoCodedRowIdsRef.current.delete(rowId);
        return;
      }

      const sameNameRow = snapshot.find(
        (it) =>
          it.id !== rowId &&
          it.materialCode.trim().length > 0 &&
          it.materialName.normalize('NFC').trim().toLowerCase() === nameKey
      );
      if (sameNameRow) {
        setFormItems((prev) =>
          prev.map((it) =>
            it.id === rowId ? { ...it, materialCode: sameNameRow.materialCode.trim() } : it
          )
        );
        autoCodedRowIdsRef.current.add(rowId);
        setFormError('');
        return;
      }
    }

    const usedCodes = collectAllUsedCodesForForm(snapshot, rowId);
    const wh = getActiveFormWarehouse();
    const effectiveCategory = (targetRow.category || '').trim() || formCategory.trim();
    const generatedCode = generateSequentialMaterialCode({
      usedCodes,
      warehouse: wh,
      category: effectiveCategory
    });

    setFormItems((prev) =>
      prev.map((it) => (it.id === rowId ? { ...it, materialCode: generatedCode } : it))
    );
    autoCodedRowIdsRef.current.add(rowId);
    setFormError('');
  };

  const generateCodesForBlankRows = (
    itemsSnapshot?: InboundItemDetail[],
    options?: { silentIfNone?: boolean }
  ): Map<string, string> => {
    const sourceItems = itemsSnapshot || formItemsRef.current;
    const targets = sourceItems.filter(
      (it) => !it.materialCode.trim() && it.materialName.trim().length > 0
    );
    if (targets.length === 0) {
      if (!options?.silentIfNone) {
        showPasteNotice('Tất cả dòng vật tư có tên đều đã có Mã vật tư.');
      }
      return new Map();
    }

    const wh = getActiveFormWarehouse();
    const headerCat = formCategory.trim();
    const usedCodes = collectAllUsedCodesForForm(sourceItems);
    const sameNameCodes = new Map<string, string>();
    for (const row of sourceItems) {
      const nKey = row.materialName.normalize('NFC').trim().toLowerCase();
      const cVal = row.materialCode.trim();
      if (nKey && cVal && !sameNameCodes.has(nKey)) {
        sameNameCodes.set(nKey, cVal);
      }
    }

    const resolvedById = new Map<string, string>();
    let newlyGeneratedCount = 0;

    for (const row of targets) {
      const nameKey = row.materialName.normalize('NFC').trim().toLowerCase();
      const cat = materialNameMap.get(nameKey);
      if (cat?.code) {
        resolvedById.set(row.id, cat.code);
        usedCodes.add(normKey(cat.code));
        continue;
      }

      const existingSameName = sameNameCodes.get(nameKey);
      if (existingSameName) {
        resolvedById.set(row.id, existingSameName);
        autoCodedRowIdsRef.current.add(row.id);
        newlyGeneratedCount++;
        continue;
      }

      const effCat = (row.category || '').trim() || headerCat;
      const generated = generateSequentialMaterialCode({
        usedCodes,
        warehouse: wh,
        category: effCat
      });
      resolvedById.set(row.id, generated);
      sameNameCodes.set(nameKey, generated);
      autoCodedRowIdsRef.current.add(row.id);
      newlyGeneratedCount++;
    }

    if (resolvedById.size > 0) {
      setFormItems((prev) =>
        prev.map((it) => {
          const generated = resolvedById.get(it.id);
          if (!generated || it.materialCode.trim()) return it;
          return { ...it, materialCode: generated };
        })
      );
      setFormError('');
      if (newlyGeneratedCount > 0 && !options?.silentIfNone) {
        showPasteNotice(
          `Đã tự động tạo mã vật tư (Kho-Hạng mục-STT) cho ${newlyGeneratedCount.toLocaleString('vi-VN')} dòng vật tư.`
        );
      }
    }

    return resolvedById;
  };

  const updateItemRow = (idx: number, field: keyof InboundItemDetail, val: any) => {
    setFormItems((prev) => {
      const copy = [...prev];
      const prevRow = prev[idx];
      if (!prevRow) return prev;
      copy[idx] = { ...prevRow, [field]: val };

      if (field === 'materialCode') {
        const nextCode = String(val || '').trim();
        if (nextCode) {
          autoCodedRowIdsRef.current.delete(prevRow.id);
        }
        const found = materialMap.get(nextCode.toLowerCase());
        if (found) {
          copy[idx].materialName = found.name;
          copy[idx].unit = found.unit;
          if (found.packageNo && found.packageNo !== 'N/A' && !(copy[idx].packageNo || '').trim()) {
            copy[idx].packageNo = found.packageNo;
          }
          if (found.category) copy[idx].category = found.category;
          if (found.drawingNo && found.drawingNo !== 'N/A') copy[idx].drawingNo = found.drawingNo;
          if (found.manufacturer) copy[idx].manufacturer = found.manufacturer;
          if (found.supplier) copy[idx].supplier = found.supplier;
          if (found.unitWeightKg && copy[idx].quantity) {
            copy[idx].weightKg = Math.round(found.unitWeightKg * roundQty(copy[idx].quantity) * 100) / 100;
          }
        }
      }

      if (field === 'materialName') {
        const nextName = String(val || '');
        const cleanName = nextName.trim();
        const canAutoFillCode =
          !prevRow.materialCode.trim() || autoCodedRowIdsRef.current.has(prevRow.id);

        if (canAutoFillCode) {
          const nameKey = cleanName ? cleanName.normalize('NFC').toLowerCase() : '';
          const foundByName = nameKey ? materialNameMap.get(nameKey) : undefined;

          if (foundByName) {
            copy[idx].materialCode = foundByName.code;
            if (!copy[idx].unit.trim() && foundByName.unit) copy[idx].unit = foundByName.unit;
            if (!copy[idx].category && foundByName.category) copy[idx].category = foundByName.category;
            if ((!copy[idx].drawingNo || copy[idx].drawingNo === 'N/A') && foundByName.drawingNo) {
              copy[idx].drawingNo = foundByName.drawingNo;
            }
            autoCodedRowIdsRef.current.delete(prevRow.id);
          } else if (!cleanName) {
            if (autoCodedRowIdsRef.current.has(prevRow.id)) {
              copy[idx].materialCode = '';
              autoCodedRowIdsRef.current.delete(prevRow.id);
            }
          } else {
            const sameNameRow = copy.find(
              (other, otherIdx) =>
                otherIdx !== idx &&
                other.materialCode.trim().length > 0 &&
                other.materialName.normalize('NFC').trim().toLowerCase() === nameKey
            );
            if (sameNameRow) {
              copy[idx].materialCode = sameNameRow.materialCode.trim();
              autoCodedRowIdsRef.current.add(prevRow.id);
            } else if (!prevRow.materialCode.trim()) {
              const usedCodes = collectAllUsedCodesForForm(copy, prevRow.id);
              const wh = getActiveFormWarehouse();
              const effCat = (copy[idx].category || '').trim() || formCategory.trim();
              copy[idx].materialCode = generateSequentialMaterialCode({
                usedCodes,
                warehouse: wh,
                category: effCat
              });
              autoCodedRowIdsRef.current.add(prevRow.id);
            }
          }
        }
      }

      if (field === 'quantity') {
        const nextQty = Math.max(0, roundQty(val));
        const found = materialMap.get(String(copy[idx].materialCode || '').trim().toLowerCase());
        if (found && found.unitWeightKg && found.unitWeightKg > 0) {
          const prevAutoW = Math.round(found.unitWeightKg * roundQty(prevRow.quantity) * 100) / 100;
          const currW = Number(prevRow.weightKg) || 0;
          if (currW === 0 || Math.abs(currW - prevAutoW) < 0.05) {
            copy[idx].weightKg = Math.round(found.unitWeightKg * nextQty * 100) / 100;
          }
        }
      }

      if (field === 'quantity' || field === 'unitPrice') {
        const qty = Math.max(0, roundQty(field === 'quantity' ? val : copy[idx].quantity));
        const price = Math.max(0, Number(field === 'unitPrice' ? val : copy[idx].unitPrice) || 0);
        copy[idx].totalPrice = Math.round(qty * price * 100) / 100;
      }

      return copy;
    });
  };

  const showPasteNotice = (message: string) => {
    setPasteNotice(message);
    if (pasteNoticeTimerRef.current) {
      clearTimeout(pasteNoticeTimerRef.current);
    }
    pasteNoticeTimerRef.current = setTimeout(() => {
      setPasteNotice(null);
      pasteNoticeTimerRef.current = null;
    }, 6500);
  };

  const executeExcelPasteAt = (
    rawText: string,
    startRowIndex: number,
    startField: InboundPasteField
  ): boolean => {
    if (!shouldHandleBulkExcelPaste(rawText)) return false;
    const grid = parseExcelClipboardGrid(rawText);
    if (grid.length === 0) return false;

    const result = applyExcelPasteToInboundItems({
      existingItems: formItems,
      startRowIndex,
      startField,
      grid,
      createBlankRow: (idxOffset) => createBlankInboundItem(idxOffset),
      findMaterialByCode: (code) => materialMap.get(code.trim().toLowerCase()),
      findMaterialByName: (name) =>
        materialNameMap.get(name.normalize('NFC').trim().toLowerCase())
    });

    if (result.pastedRowCount === 0) return false;

    setFormItems(result.items);
    setFormError('');
    if (formItemSearch.trim()) {
      setFormItemSearch('');
    }
    const targetPage = Math.max(1, Math.ceil((startRowIndex + 1) / FORM_ITEM_PAGE_SIZE));
    setFormItemPage(targetPage);

    const details: string[] = [];
    if (result.addedRowCount > 0) {
      details.push(`tự động thêm ${result.addedRowCount.toLocaleString('vi-VN')} dòng mới`);
    }
    if (result.matchedCatalogCount > 0) {
      details.push(`khớp ${result.matchedCatalogCount.toLocaleString('vi-VN')} vật tư từ Danh mục`);
    }
    const blankCodePastedCount = result.items.filter(
      (it) => !it.materialCode.trim() && it.materialName.trim().length > 0
    ).length;

    if (blankCodePastedCount > 0) {
      generateCodesForBlankRows(result.items, { silentIfNone: true });
      details.push(`tự tạo mã cho ${blankCodePastedCount.toLocaleString('vi-VN')} vật tư mới`);
    }

    const suffix = details.length > 0 ? ` (${details.join(' · ')})` : '';
    showPasteNotice(
      `Đã dán ${result.pastedRowCount.toLocaleString('vi-VN')} dòng từ Excel${suffix}.`
    );
    return true;
  };

  const handleItemCellPaste = (
    e: React.ClipboardEvent<HTMLInputElement>,
    realIdx: number,
    field: InboundPasteField
  ) => {
    const rawText = e.clipboardData?.getData('text/plain') || '';
    if (!shouldHandleBulkExcelPaste(rawText)) return;
    e.preventDefault();
    executeExcelPasteAt(rawText, realIdx, field);
  };

  const handleQuickCatalogPaste = (e: React.ClipboardEvent<HTMLInputElement>) => {
    const rawText = e.clipboardData?.getData('text/plain') || '';
    if (!shouldHandleBulkExcelPaste(rawText)) return;
    const grid = parseExcelClipboardGrid(rawText);
    if (grid.length === 0) return;
    e.preventDefault();

    const firstColValues = grid.map((r) => (r[0] || '').trim()).filter(Boolean);
    const hasMultiCol = grid.some((r) => r.length > 1);
    const matchedCodeHits = firstColValues.filter((v) => materialMap.has(v.toLowerCase())).length;
    const matchedNameHits = firstColValues.filter((v) =>
      materialNameMap.has(v.normalize('NFC').toLowerCase())
    ).length;

    let inferredField: InboundPasteField = 'materialCode';
    if (!hasMultiCol) {
      if (matchedNameHits > matchedCodeHits) {
        inferredField = 'materialName';
      } else if (matchedCodeHits === 0 && matchedNameHits === 0) {
        // Nếu các dòng chứa nhiều khoảng trắng (mô tả tên vật tư) thì điền vào cột Tên vật tư
        const looksLikeNames = firstColValues.some((v) => v.includes(' '));
        inferredField = looksLikeNames ? 'materialName' : 'materialCode';
      }
    }

    const firstBlankIdx = formItems.findIndex(
      (it) => !it.materialCode.trim() && !it.materialName.trim()
    );
    const startIdx = firstBlankIdx !== -1 ? firstBlankIdx : formItems.length;
    setQuickCatalogQuery('');
    setIsQuickCatalogOpen(false);
    executeExcelPasteAt(rawText, startIdx, inferredField);
  };

  const handleAutoGenerateRowMaterialCode = (rowIdx: number) => {
    const row = formItemsRef.current[rowIdx];
    if (!row) return;
    generateCodeForRowById(row.id, { forceNew: true });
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

  const handleSaveCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedCode = receiptCode.trim();
    if (!trimmedCode) {
      setFormError('Số phiếu nhập không được để trống.');
      return;
    }
    if (!editingReceipt && !formDeliverer.trim()) {
      setFormError('Vui lòng nhập Đơn vị giao hàng.');
      return;
    }
    if (formItems.length === 0) {
      setFormError('Vui lòng thêm ít nhất một dòng vật tư vào phiếu nhập kho.');
      return;
    }

    if (editingReceipt && !isAdmin) {
      setFormError('Chỉ tài khoản Quản trị viên (Admin) mới có quyền sửa phiếu nhập kho.');
      return;
    }

    const existingDuplicate = receipts.find(
      (r) =>
        (!editingReceipt || r.id !== editingReceipt.id) &&
        normKey(r.receiptCode) === normKey(trimmedCode)
    );
    if (existingDuplicate) {
      setFormError(
        `Số phiếu "${trimmedCode}" đã tồn tại trong hệ thống. Vui lòng nhập số phiếu khác.`
      );
      return;
    }

    for (let i = 0; i < formItems.length; i++) {
      const it = formItems[i];
      if (!it.materialName.trim()) {
        setFormError(`Dòng số ${i + 1}: Vui lòng nhập Tên vật tư.`);
        return;
      }
      const q = roundQty(it.quantity);
      const w = Number(it.weightKg) || 0;
      if (q < 0 || w < 0) {
        setFormError(`Dòng số ${i + 1}: Số lượng và Khối lượng không được là số âm.`);
        return;
      }
      if (q <= 0 && w <= 0) {
        setFormError(`Dòng số ${i + 1}: Vui lòng nhập Số lượng (> 0) hoặc Khối lượng (> 0).`);
        return;
      }
    }

    const availableWhList = isAdmin ? warehouses : authorizedWarehouses;
    const wh = availableWhList.find((w) => w.id === selectedWarehouseId) || availableWhList[0];
    if (!wh && !isAdmin) {
      setFormError('Tài khoản của bạn chưa được phân quyền thao tác trên kho bãi này.');
      return;
    }

    // Tự động cấp mã vật tư (Kho-Hạng mục-STT) cho các dòng còn trống mã trước khi lưu
    let workingFormItems = formItems;
    const hasBlankCodes = workingFormItems.some(
      (it) => !it.materialCode.trim() && it.materialName.trim().length > 0
    );
    if (hasBlankCodes) {
      const resolvedMap = generateCodesForBlankRows(workingFormItems, { silentIfNone: true });
      workingFormItems = workingFormItems.map((it) => {
        const gen = resolvedMap.get(it.id);
        return gen && !it.materialCode.trim() ? { ...it, materialCode: gen } : it;
      });
    }

    const isVoucherLike = (val?: string | null): boolean => {
      if (!val) return false;
      const s = val.trim().toUpperCase();
      return (
        s === trimmedCode.toUpperCase() ||
        /^PNK\d{2}-/i.test(s) ||
        /^PXK\d{2}-/i.test(s) ||
        /^PNK-/i.test(s) ||
        /^PXK-/i.test(s) ||
        /^PN-(?:[A-Z0-9]+-)?\d{2,4}-/i.test(s) ||
        /^PX-(?:[A-Z0-9]+-)?\d{2,4}-/i.test(s) ||
        /^OSD\d{2}-/i.test(s)
      );
    };

    const headerPl =
      formPackingListNo.trim() ||
      (editingReceipt?.packingListNo && !isVoucherLike(editingReceipt.packingListNo)
        ? editingReceipt.packingListNo
        : '');
    const headerShp =
      formShipment.trim() || editingReceipt?.shipment || 'N/A';
    const trimmedFormSup = formSupplier.trim();
    const trimmedFormMaker = formManufacturer.trim();
    const trimmedFormCat = formCategory.trim();
    const supplierEdited = Boolean(editingReceipt) && trimmedFormSup !== initialEditSupplierRef.current;
    const manufacturerEdited =
      Boolean(editingReceipt) && trimmedFormMaker !== initialEditManufacturerRef.current;
    const categoryEdited =
      Boolean(editingReceipt) && trimmedFormCat !== initialEditCategoryRef.current;

    const headerSup =
      trimmedFormSup ||
      formDeliverer.trim() ||
      (!supplierEdited && !isPlaceholderMetaValue(editingReceipt?.supplier)
        ? (editingReceipt?.supplier || '').trim()
        : '') ||
      'N/A';
    const headerMaker =
      trimmedFormMaker ||
      (!manufacturerEdited && !isPlaceholderMetaValue(editingReceipt?.manufacturer)
        ? (editingReceipt?.manufacturer || '').trim()
        : '') ||
      'N/A';

    const materialCodeResolver = createInboundMaterialCodeResolver({
      materials: StorageService.getMaterials(),
      inbounds: StorageService.getInboundReceipts(),
      outbounds: StorageService.getOutboundReceipts(),
      osd: StorageService.getOsdReceipts(),
      extraItems: workingFormItems,
      warehouse: wh,
      defaultCategory: trimmedFormCat
    });

    const normalizedItems: InboundItemDetail[] = workingFormItems.map((it) => {
      const batch = (it.batchCode || '').trim();
      const pkg = (it.packageNo || '').trim();
      const qty = Math.max(0, roundQty(it.quantity));
      const uPrice = Math.max(0, Number(it.unitPrice) || 0);
      const tPrice =
        Number(it.totalPrice) > 0
          ? Math.round(Number(it.totalPrice) * 100) / 100
          : Math.round(qty * uPrice * 100) / 100;
      const noteText = (it.note ?? it.conditionNote ?? '').trim();

      const resolvedMaterialCode = materialCodeResolver.resolve(
        it.materialCode,
        it.materialName,
        (it.category || '').trim() || trimmedFormCat,
        wh
      );

      const itemPl = (it.packingListNo || '').trim();
      let resolvedPl = '';
      if (itemPl && !isVoucherLike(itemPl)) {
        resolvedPl = itemPl;
      } else if (headerPl && !isVoucherLike(headerPl)) {
        resolvedPl = headerPl;
      } else {
        const mat = materialMap.get(normKey(resolvedMaterialCode));
        if (mat?.packingListNo && !isVoucherLike(mat.packingListNo)) {
          resolvedPl = mat.packingListNo;
        }
      }

      const itemShp = (it.shipment || '').trim();
      let resolvedShp = itemShp && itemShp !== 'N/A' ? itemShp : headerShp;
      if (resolvedShp === 'N/A') {
        const mat = materialMap.get(normKey(resolvedMaterialCode));
        if (mat?.shipment && mat.shipment !== 'N/A') {
          resolvedShp = mat.shipment;
        }
      }

      const rawItemSup = (it.supplier || '').trim();
      const itemSupMatchesOldHeader =
        supplierEdited &&
        ((initialEditSupplierRef.current &&
          normUserKey(rawItemSup) === normUserKey(initialEditSupplierRef.current)) ||
          (editingReceipt?.supplier &&
            normUserKey(rawItemSup) === normUserKey(editingReceipt.supplier)));
      const resolvedItemSup =
        supplierEdited && trimmedFormSup
          ? isPlaceholderMetaValue(rawItemSup) || itemSupMatchesOldHeader
            ? trimmedFormSup
            : rawItemSup
          : isPlaceholderMetaValue(rawItemSup) || itemSupMatchesOldHeader
            ? headerSup
            : rawItemSup;

      const rawItemMaker = (it.manufacturer || '').trim();
      const itemMakerMatchesOldHeader =
        manufacturerEdited &&
        ((initialEditManufacturerRef.current &&
          normUserKey(rawItemMaker) === normUserKey(initialEditManufacturerRef.current)) ||
          (editingReceipt?.manufacturer &&
            normUserKey(rawItemMaker) === normUserKey(editingReceipt.manufacturer)));
      const resolvedItemMaker =
        manufacturerEdited && trimmedFormMaker
          ? isPlaceholderMetaValue(rawItemMaker) || itemMakerMatchesOldHeader
            ? trimmedFormMaker
            : rawItemMaker
          : isPlaceholderMetaValue(rawItemMaker) || itemMakerMatchesOldHeader
            ? headerMaker
            : rawItemMaker;

      const rawItemCat = (it.category || '').trim();
      const itemCatMatchesOldHeader =
        categoryEdited &&
        ((initialEditCategoryRef.current &&
          normUserKey(rawItemCat) === normUserKey(initialEditCategoryRef.current)) ||
          (editingReceipt?.category &&
            normUserKey(rawItemCat) === normUserKey(editingReceipt.category)));
      const resolvedItemCategory =
        categoryEdited && trimmedFormCat
          ? isPlaceholderCategoryValue(rawItemCat) || itemCatMatchesOldHeader
            ? trimmedFormCat
            : rawItemCat
          : isPlaceholderCategoryValue(rawItemCat) || itemCatMatchesOldHeader
            ? trimmedFormCat || formNotes.trim() || 'Vật tư dự án'
            : rawItemCat;

      return {
        ...it,
        materialCode: resolvedMaterialCode,
        materialName: it.materialName.trim(),
        unit: it.unit.trim() || 'Ống',
        batchCode: batch,
        packageNo: pkg,
        packageName: it.packageName?.trim() || (pkg ? `Kiện ${pkg}` : ''),
        packingListNo: resolvedPl || '',
        shipment: resolvedShp || 'N/A',
        supplier: resolvedItemSup,
        manufacturer: resolvedItemMaker,
        category: resolvedItemCategory,
        drawingNo: it.drawingNo?.trim() || 'N/A',
        warehouseName: wh?.name || it.warehouseName || 'Kho Dự Án',
        quantity: qty,
        weightKg: Math.max(0, Math.round((Number(it.weightKg) || 0) * 100) / 100),
        unitPrice: uPrice,
        totalPrice: tPrice,
        storageLocation: (it.storageLocation || '').trim() || formStorageLocation.trim(),
        conditionNote: noteText,
        note: noteText
      };
    });

    const sums = sumInboundItems(normalizedItems);
    const receiverFullName = currentUser?.fullName || 'Võ Dương Phú';
    const actorUserCode = getCurrentUserIdentifier(currentUser) || receiverFullName;
    const autoAmountInWords =
      sums.totalAmount > 0 ? numberToVietnameseMoneyWords(sums.totalAmount) : '';

    if (editingReceipt) {
      const updatedReceipt: InboundReceipt = {
        ...editingReceipt,
        receiptCode: trimmedCode,
        receiptDate,
        warehouseId: wh?.id || editingReceipt.warehouseId || 'wh-01',
        warehouseName: wh?.name || editingReceipt.warehouseName || 'Kho Dự Án',
        departmentName: formDepartmentName.trim(),
        contractNo: formContractNo.trim(),
        requestNo: formRequestNo.trim(),
        inboundType: formInboundType,
        amountInWords: autoAmountInWords,
        attachedDocs: formAttachedDocs.trim(),
        supplier:
          trimmedFormSup ||
          formDeliverer.trim() ||
          (!supplierEdited ? editingReceipt.supplier : '') ||
          'Đơn vị giao hàng',
        manufacturer: trimmedFormMaker,
        shipment: headerShp,
        packingListNo: headerPl,
        delivererName: formDeliverer.trim() || trimmedFormSup,
        receiverName: editingReceipt.receiverName || receiverFullName,
        driverVehicleNo: formDriverVehicle.trim(),
        category: trimmedFormCat,
        notes: formNotes.trim(),
        items: normalizedItems,
        packageCount: sums.packageCount,
        totalQuantity: sums.totalQuantity,
        totalWeightKg: sums.totalWeightKg,
        totalAmount: sums.totalAmount,
        lastEditedBy: actorUserCode,
        lastEditedAt: new Date().toISOString()
      };

      StorageService.updateInboundReceipt(editingReceipt.id, updatedReceipt);
      loadData();
      setIsCreateModalOpen(false);
      setEditingReceipt(null);
      if (viewingReceipt?.id === editingReceipt.id) {
        const refreshed = StorageService.getInboundReceipts().find(
          (r) => normKey(r.receiptCode) === normKey(trimmedCode)
        );
        if (refreshed) setViewingReceipt(refreshed);
      }
      showToast(`Đã cập nhật phiếu nhập kho "${trimmedCode}" thành công!`);
      return;
    }

    const newReceipt: InboundReceipt = {
      id: `in-rcp-${Date.now()}`,
      receiptCode: trimmedCode,
      receiptDate,
      warehouseId: wh?.id || 'wh-01',
      warehouseName: wh?.name || 'Kho Dự Án',
      departmentName: formDepartmentName.trim(),
      contractNo: formContractNo.trim(),
      requestNo: formRequestNo.trim(),
      inboundType: formInboundType,
      amountInWords: autoAmountInWords,
      attachedDocs: formAttachedDocs.trim(),
      supplier: formSupplier.trim() || formDeliverer.trim() || 'Đơn vị giao hàng',
      manufacturer: formManufacturer.trim(),
      shipment: headerShp,
      packingListNo: headerPl,
      delivererName: formDeliverer.trim() || formSupplier.trim(),
      receiverName: receiverFullName,
      driverVehicleNo: formDriverVehicle.trim(),
      category: trimmedFormCat,
      notes: formNotes.trim(),
      items: normalizedItems,
      packageCount: sums.packageCount,
      totalQuantity: sums.totalQuantity,
      totalWeightKg: sums.totalWeightKg,
      totalAmount: sums.totalAmount,
      createdAt: new Date().toISOString(),
      createdBy: actorUserCode
    };

    StorageService.addInboundReceipt(newReceipt);
    loadData();
    setIsCreateModalOpen(false);
    showToast(`Đã lập phiếu nhập kho "${trimmedCode}" thành công!`);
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

  // Lọc danh sách phiếu tối ưu O(N)
  const filteredReceipts = useMemo(() => {
    const q = deferredSearch.trim().toLowerCase();
    const checkWh = filterWarehouse !== 'all';

    const filtered =
      !q && !checkWh && !startDate && !endDate
        ? authorizedReceipts
        : authorizedReceipts.filter((r) => {
            if (checkWh && r.warehouseId !== filterWarehouse) return false;
            const normDate = formatExcelDate(r.receiptDate);
            if (startDate && normDate < startDate) return false;
            if (endDate && normDate > endDate) return false;

            if (q) {
              const headerMatch =
                r.receiptCode.toLowerCase().includes(q) ||
                (r.delivererName && r.delivererName.toLowerCase().includes(q)) ||
                (r.contractNo && r.contractNo.toLowerCase().includes(q)) ||
                (r.requestNo && r.requestNo.toLowerCase().includes(q)) ||
                (r.departmentName && r.departmentName.toLowerCase().includes(q)) ||
                (r.category && r.category.toLowerCase().includes(q)) ||
                (r.notes && r.notes.toLowerCase().includes(q)) ||
                r.packingListNo.toLowerCase().includes(q) ||
                r.shipment.toLowerCase().includes(q) ||
                r.supplier.toLowerCase().includes(q) ||
                (r.manufacturer && r.manufacturer.toLowerCase().includes(q));

              if (headerMatch) return true;

              const items = r.items;
              for (let i = 0; i < items.length; i++) {
                const it = items[i];
                if (
                  it.materialName.toLowerCase().includes(q) ||
                  it.materialCode.toLowerCase().includes(q) ||
                  (it.batchCode && it.batchCode.toLowerCase().includes(q)) ||
                  it.packageNo.toLowerCase().includes(q) ||
                  it.packageName.toLowerCase().includes(q) ||
                  it.drawingNo.toLowerCase().includes(q) ||
                  (it.storageLocation && it.storageLocation.toLowerCase().includes(q))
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
      } else if (sortField === 'items') {
        cmp = a.items.length - b.items.length;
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
    const q = deferredDetailSearch.trim().toLowerCase();
    if (!q) return viewingReceipt.items;
    return viewingReceipt.items.filter(
      (it) =>
        it.materialName.toLowerCase().includes(q) ||
        it.materialCode.toLowerCase().includes(q) ||
        (it.batchCode && it.batchCode.toLowerCase().includes(q)) ||
        it.packageNo.toLowerCase().includes(q) ||
        it.packageName.toLowerCase().includes(q) ||
        it.packingListNo.toLowerCase().includes(q) ||
        it.drawingNo.toLowerCase().includes(q) ||
        it.category.toLowerCase().includes(q) ||
        (it.storageLocation && it.storageLocation.toLowerCase().includes(q))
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

  // Lọc & phân trang các dòng vật tư trong form Lập / Sửa Phiếu (hỗ trợ mượt mà cả phiếu nhiều nghìn dòng)
  const indexedFormItems = useMemo(() => {
    const q = formItemSearch.trim().toLowerCase();
    const out: { item: InboundItemDetail; realIdx: number }[] = [];
    for (let i = 0; i < formItems.length; i++) {
      const it = formItems[i];
      if (q) {
        const hit =
          (it.materialCode || '').toLowerCase().includes(q) ||
          (it.materialName || '').toLowerCase().includes(q) ||
          (it.batchCode || '').toLowerCase().includes(q) ||
          (it.packageNo || '').toLowerCase().includes(q) ||
          (it.drawingNo || '').toLowerCase().includes(q) ||
          (it.storageLocation || '').toLowerCase().includes(q) ||
          (it.note || '').toLowerCase().includes(q);
        if (!hit) continue;
      }
      out.push({ item: it, realIdx: i });
    }
    return out;
  }, [formItems, formItemSearch]);

  const totalFormItemPages = Math.max(1, Math.ceil(indexedFormItems.length / FORM_ITEM_PAGE_SIZE));
  const safeFormItemPage = Math.min(formItemPage, totalFormItemPages);

  const visibleFormItems = useMemo(() => {
    const start = (safeFormItemPage - 1) * FORM_ITEM_PAGE_SIZE;
    return indexedFormItems.slice(start, start + FORM_ITEM_PAGE_SIZE);
  }, [indexedFormItems, safeFormItemPage]);

  const formTotals = useMemo(() => sumInboundItems(formItems), [formItems]);

  // Danh sách vật tư gợi ý cho trường Chọn nhanh từ Danh mục vật tư có sẵn (tối đa 40 kết quả tức thì)
  const quickCatalogMatches = useMemo(() => {
    if (materials.length === 0) return [];
    const q = quickCatalogQuery.trim().toLowerCase();
    const qFolded = foldVietnameseAscii(quickCatalogQuery);
    const out: MaterialItem[] = [];
    for (let i = 0; i < materials.length; i++) {
      const m = materials[i];
      if (q) {
        const hit =
          m.code.toLowerCase().includes(q) ||
          m.name.toLowerCase().includes(q) ||
          (m.category && m.category.toLowerCase().includes(q)) ||
          (m.packageNo && m.packageNo.toLowerCase().includes(q)) ||
          (m.drawingNo && m.drawingNo.toLowerCase().includes(q)) ||
          (m.supplier && m.supplier.toLowerCase().includes(q)) ||
          (qFolded &&
            (foldVietnameseAscii(m.name).includes(qFolded) ||
              foldVietnameseAscii(m.category).includes(qFolded)));
        if (!hit) continue;
      }
      out.push(m);
      if (out.length >= 40) break;
    }
    return out;
  }, [materials, quickCatalogQuery]);

  // Bộ lọc & phân trang cho Hộp thoại Chọn từ Danh mục vật tư có sẵn
  const catalogCategories = useMemo(() => {
    const set = new Set<string>();
    for (let i = 0; i < materials.length; i++) {
      const c = (materials[i].category || '').trim();
      if (c) set.add(c);
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b, 'vi'));
  }, [materials]);

  const filteredCatalogMaterials = useMemo(() => {
    const q = deferredCatalogSearch.trim().toLowerCase();
    const qFolded = foldVietnameseAscii(deferredCatalogSearch);
    const checkCat = catalogCategoryFilter !== 'all';
    if (!q && !checkCat) return materials;

    return materials.filter((m) => {
      if (checkCat && (m.category || '').trim() !== catalogCategoryFilter) return false;
      if (q) {
        return (
          m.code.toLowerCase().includes(q) ||
          m.name.toLowerCase().includes(q) ||
          (m.packingListNo && m.packingListNo.toLowerCase().includes(q)) ||
          (m.shipment && m.shipment.toLowerCase().includes(q)) ||
          (m.category && m.category.toLowerCase().includes(q)) ||
          (m.packageNo && m.packageNo.toLowerCase().includes(q)) ||
          (m.drawingNo && m.drawingNo.toLowerCase().includes(q)) ||
          (m.supplier && m.supplier.toLowerCase().includes(q)) ||
          (m.manufacturer && m.manufacturer.toLowerCase().includes(q)) ||
          (qFolded &&
            (foldVietnameseAscii(m.name).includes(qFolded) ||
              foldVietnameseAscii(m.category).includes(qFolded) ||
              foldVietnameseAscii(m.packingListNo || '').includes(qFolded) ||
              foldVietnameseAscii(m.shipment || '').includes(qFolded)))
        );
      }
      return true;
    });
  }, [materials, deferredCatalogSearch, catalogCategoryFilter]);

  const pagedCatalogMaterials = useMemo(() => {
    const start = (catalogPage - 1) * catalogPageSize;
    return filteredCatalogMaterials.slice(start, start + catalogPageSize);
  }, [filteredCatalogMaterials, catalogPage, catalogPageSize]);

  const selectedFormCodeSet = useMemo(() => {
    const set = new Set<string>();
    for (let i = 0; i < formItems.length; i++) {
      const k = normKey(formItems[i].materialCode);
      if (k) set.add(k);
    }
    return set;
  }, [formItems]);

  const isAllCatalogPageSelected =
    catalogTargetRowIdx === null &&
    pagedCatalogMaterials.length > 0 &&
    pagedCatalogMaterials.every((m) => selectedFormCodeSet.has(normKey(m.code)));

  const isSomeCatalogPageSelected =
    catalogTargetRowIdx === null &&
    pagedCatalogMaterials.some((m) => selectedFormCodeSet.has(normKey(m.code))) &&
    !isAllCatalogPageSelected;

  const selectedFilteredCatalogCount = useMemo(() => {
    if (catalogTargetRowIdx !== null) return 0;
    let count = 0;
    for (let i = 0; i < filteredCatalogMaterials.length; i++) {
      if (selectedFormCodeSet.has(normKey(filteredCatalogMaterials[i].code))) {
        count++;
      }
    }
    return count;
  }, [filteredCatalogMaterials, selectedFormCodeSet, catalogTargetRowIdx]);

  const toggleSelectCatalogPage = () => {
    if (catalogTargetRowIdx !== null || pagedCatalogMaterials.length === 0) return;
    setFormItemSearch('');
    if (isAllCatalogPageSelected) {
      const pageKeys = new Set(pagedCatalogMaterials.map((m) => normKey(m.code)));
      setFormItems((prev) => {
        const next = prev.filter((it) => !pageKeys.has(normKey(it.materialCode)));
        return next.length > 0 ? next : [createBlankInboundItem(0)];
      });
    } else {
      setFormItems((prev) => {
        const nonBlank = prev.filter(
          (it) => it.materialCode.trim() || it.materialName.trim()
        );
        const existingKeys = new Set(nonBlank.map((it) => normKey(it.materialCode)));
        const added: InboundItemDetail[] = [];
        for (let i = 0; i < pagedCatalogMaterials.length; i++) {
          const mat = pagedCatalogMaterials[i];
          const k = normKey(mat.code);
          if (!existingKeys.has(k)) {
            existingKeys.add(k);
            added.push(buildInboundItemFromMaterial(mat, nonBlank.length + added.length));
          }
        }
        const next = [...nonBlank, ...added];
        setFormItemPage(Math.max(1, Math.ceil(next.length / FORM_ITEM_PAGE_SIZE)));
        return next.length > 0 ? next : [createBlankInboundItem(0)];
      });
    }
  };

  const selectAllFilteredCatalog = () => {
    if (catalogTargetRowIdx !== null || filteredCatalogMaterials.length === 0) return;
    setFormItemSearch('');
    setFormItems((prev) => {
      const nonBlank = prev.filter(
        (it) => it.materialCode.trim() || it.materialName.trim()
      );
      const existingKeys = new Set(nonBlank.map((it) => normKey(it.materialCode)));
      const added: InboundItemDetail[] = [];
      for (let i = 0; i < filteredCatalogMaterials.length; i++) {
        const mat = filteredCatalogMaterials[i];
        const k = normKey(mat.code);
        if (!existingKeys.has(k)) {
          existingKeys.add(k);
          added.push(buildInboundItemFromMaterial(mat, nonBlank.length + added.length));
        }
      }
      const next = [...nonBlank, ...added];
      setFormItemPage(Math.max(1, Math.ceil(next.length / FORM_ITEM_PAGE_SIZE)));
      return next.length > 0 ? next : [createBlankInboundItem(0)];
    });
  };

  const clearSelectedFilteredCatalog = () => {
    if (catalogTargetRowIdx !== null || filteredCatalogMaterials.length === 0) return;
    const targetKeys = new Set(filteredCatalogMaterials.map((m) => normKey(m.code)));
    setFormItems((prev) => {
      const next = prev.filter((it) => !targetKeys.has(normKey(it.materialCode)));
      return next.length > 0 ? next : [createBlankInboundItem(0)];
    });
  };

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
            {kpiSummary.totalQty.toLocaleString('vi-VN')}
          </div>
          <div className="text-[11px] text-slate-400 mt-0.5">Tổng SL đã nhập kho</div>
        </div>

        <div className="bg-white rounded-2xl border border-slate-200/80 p-3.5 sm:p-4 shadow-xs">
          <div className="flex items-center justify-between text-xs text-slate-500 font-medium">
            <span>Tổng Khối Lượng</span>
            <Scale className="w-4 h-4 text-emerald-600" />
          </div>
          <div className="mt-1.5 text-xl sm:text-2xl font-extrabold text-emerald-700 font-mono tabular-nums">
            {kpiSummary.totalWeightKg.toLocaleString('en-US', {
              minimumFractionDigits: 2,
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
                <th className="p-3 text-center">
                  <button
                    type="button"
                    onClick={() => toggleSort('items')}
                    className="inline-flex items-center gap-1 hover:text-slate-900 whitespace-nowrap"
                  >
                    <span>Số Dòng VT</span>
                    {renderSortIcon('items')}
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
                  <td colSpan={isAdmin ? 11 : 10} className="p-10 text-center">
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
                      <td className="p-3 text-center font-mono font-semibold text-slate-700 tabular-nums">
                        {r.items.length.toLocaleString('vi-VN')}
                      </td>
                      <td className="p-3 text-right font-mono font-bold text-slate-900 tabular-nums whitespace-nowrap">
                        {rowSums.totalQuantity.toLocaleString('vi-VN')}
                      </td>
                      <td className="p-3 text-right font-mono font-bold text-emerald-700 tabular-nums whitespace-nowrap">
                        {rowSums.totalWeightKg.toLocaleString('en-US', {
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

      {/* Modal Lập / Chỉnh Sửa Phiếu Nhập Kho (Chuẩn QN-OPR-PR11-FM05.01) */}
      {isCreateModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 backdrop-blur-sm p-2 sm:p-4 lg:p-5 overscroll-contain">
          <ModalGuard
            title={formModalGuardTitle}
            confirmOnEsc
            hasUnsavedChanges={isFormDirty}
            onClose={closeFormModalImmediately}
            onSave={triggerFormSubmit}
          />
          <div className="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-[96vw] 2xl:max-w-[1760px] max-h-[94dvh] flex flex-col overflow-hidden animate-in zoom-in-95">
            <div className="flex items-center justify-between p-4 sm:p-5 border-b border-slate-100 bg-slate-50 gap-2">
              <div className="flex items-center gap-2.5 min-w-0">
                <div
                  className={`p-2 rounded-xl shrink-0 ${
                    editingReceipt
                      ? 'bg-amber-100 text-amber-800'
                      : 'bg-emerald-100 text-emerald-800'
                  }`}
                >
                  {editingReceipt ? (
                    <Pencil className="w-5 h-5" />
                  ) : (
                    <ArrowDownLeft className="w-5 h-5" />
                  )}
                </div>
                <div className="min-w-0">
                  <h3 className="font-bold text-slate-900 text-sm sm:text-base truncate">
                    {editingReceipt
                      ? `Chỉnh Sửa Phiếu Nhập Kho: ${editingReceipt.receiptCode} (Mẫu QN-OPR-PR11-FM05.01)`
                      : 'Lập Phiếu Nhập Kho (Mẫu QN-OPR-PR11-FM05.01)'}
                  </h3>
                  <p className="text-xs text-slate-500 line-clamp-1">
                    {editingReceipt
                      ? 'Quyền Quản trị viên (Admin) — Mọi thay đổi số lượng/khối lượng sẽ tự động cập nhật lại tồn kho & đồng bộ thiết bị'
                      : 'CÔNG TY CỔ PHẦN DỊCH VỤ DẦU KHÍ QUẢNG NGÃI PTSC — Nhập đầy đủ thông tin để in phiếu A4 chuẩn'}
                  </p>
                </div>
              </div>
              <ModalCloseButton onClick={handleRequestCloseFormModal} />
            </div>

            <form
              ref={voucherFormRef}
              onSubmit={handleSaveCreate}
              className="overflow-y-auto overscroll-contain flex-1"
            >
              <div className="p-4 sm:p-6 space-y-4">
              {formError && (
                <div className="p-3 bg-rose-50 border border-rose-200 rounded-xl text-rose-700 text-xs flex items-center gap-2">
                  <AlertCircle className="w-4 h-4 shrink-0" />
                  <span>{formError}</span>
                </div>
              )}

              {/* Thông tin đầu phiếu theo mẫu QN-OPR-PR11-FM05.01 */}
              <div className="bg-slate-50 p-4 rounded-xl border border-slate-200/80 space-y-3 text-xs">
                <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-4 gap-3">
                  <div>
                    <div className="flex items-center justify-between gap-1 mb-1">
                      <label className="block font-semibold text-slate-700 uppercase">
                        Số phiếu (*)
                      </label>
                      <button
                        type="button"
                        onClick={() => {
                          const latest = StorageService.getInboundReceipts().filter(
                            (r) => !editingReceipt || r.id !== editingReceipt.id
                          );
                          const activeWh =
                            warehouses.find((w) => w.id === selectedWarehouseId) || warehouses[0];
                          const normDate = formatExcelDate(receiptDate) || receiptDate;
                          if (editingReceipt) {
                            lastEditScopeRef.current = {
                              year: normDate.slice(0, 4),
                              whId: activeWh?.id || selectedWarehouseId || '',
                              date: normDate,
                              origWhId:
                                lastEditScopeRef.current?.origWhId ||
                                activeWh?.id ||
                                selectedWarehouseId ||
                                ''
                            };
                          }
                          setIsCodeManuallyEdited(false);
                          setReceiptCode(generateNextPnkCode(latest, normDate, activeWh));
                        }}
                        className="inline-flex items-center gap-1 text-[11px] font-medium text-blue-600 hover:text-blue-800 transition"
                        title="Tự động lấy số phiếu nhập kế tiếp theo kho và năm lập phiếu"
                      >
                        <RefreshCw className="w-3 h-3" />
                        <span>Số kế tiếp</span>
                      </button>
                    </div>
                    <input
                      type="text"
                      value={receiptCode}
                      onChange={(e) => {
                        setIsCodeManuallyEdited(true);
                        setReceiptCode(e.target.value);
                      }}
                      placeholder={`PN-${deriveWarehouseAbbrev(warehouses.find((w) => w.id === selectedWarehouseId) || warehouses[0])}-${(receiptDate || '').slice(0, 4) || new Date().getFullYear()}-0001`}
                      className="w-full px-2.5 py-1.5 bg-white border border-slate-300 rounded-lg font-mono font-bold text-blue-700 outline-none focus:border-blue-500"
                      required
                    />
                  </div>

                  <div>
                    <label className="block font-semibold text-slate-700 uppercase mb-1">
                      Ngày lập phiếu (*)
                    </label>
                    <input
                      type="date"
                      value={receiptDate}
                      onChange={(e) => setReceiptDate(e.target.value)}
                      className="w-full px-2.5 py-1.5 bg-white border border-slate-300 rounded-lg outline-none focus:border-blue-500"
                      required
                    />
                  </div>

                  <div>
                    <label className="block font-semibold text-slate-700 uppercase mb-1">
                      Bộ phận
                    </label>
                    <input
                      type="text"
                      value={formDepartmentName}
                      onChange={(e) => setFormDepartmentName(e.target.value)}
                      placeholder="Để trống sẽ in BỘ PHẬN:"
                      className="w-full px-2.5 py-1.5 bg-white border border-slate-300 rounded-lg font-semibold outline-none focus:border-blue-500"
                    />
                  </div>

                  <div>
                    <label className="block font-semibold text-slate-700 uppercase mb-1">
                      Kho tiếp nhận (*)
                    </label>
                    <select
                      value={selectedWarehouseId}
                      onChange={(e) => setSelectedWarehouseId(e.target.value)}
                      className="w-full px-2.5 py-1.5 bg-white border border-slate-300 rounded-lg outline-none focus:border-blue-500"
                    >
                      {authorizedWarehouses.map((w) => (
                        <option key={w.id} value={w.id} data-user-content="true">
                          {w.name}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-4 gap-3">
                  <div className="sm:col-span-2">
                    <label className="block font-semibold text-slate-700 uppercase mb-1">
                      Đơn vị giao hàng {!editingReceipt && '(*)'}
                    </label>
                    <input
                      type="text"
                      value={formDeliverer}
                      onChange={(e) => setFormDeliverer(e.target.value)}
                      placeholder="Ví dụ: Việt Xuân Mới"
                      className="w-full px-2.5 py-1.5 bg-white border border-slate-300 rounded-lg font-semibold outline-none focus:border-blue-500"
                      required={!editingReceipt}
                    />
                  </div>

                  <div>
                    <label className="block font-semibold text-slate-700 uppercase mb-1">
                      Hợp đồng
                    </label>
                    <input
                      type="text"
                      value={formContractNo}
                      onChange={(e) => setFormContractNo(e.target.value)}
                      placeholder="Số hợp đồng..."
                      className="w-full px-2.5 py-1.5 bg-white border border-slate-300 rounded-lg outline-none focus:border-blue-500"
                    />
                  </div>

                  <div>
                    <label className="block font-semibold text-slate-700 uppercase mb-1">
                      Đề xuất số
                    </label>
                    <input
                      type="text"
                      value={formRequestNo}
                      onChange={(e) => setFormRequestNo(e.target.value)}
                      placeholder="Số đề xuất..."
                      className="w-full px-2.5 py-1.5 bg-white border border-slate-300 rounded-lg outline-none focus:border-blue-500"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-3 gap-3 items-end">
                  <div>
                    <label className="block font-semibold text-slate-700 uppercase mb-1">
                      Nội dung nhập kho
                    </label>
                    <input
                      type="text"
                      value={formNotes}
                      onChange={(e) => setFormNotes(e.target.value)}
                      placeholder="Ví dụ: Phục vụ thi công hạng mục PIPING"
                      className="w-full px-2.5 py-1.5 bg-white border border-slate-300 rounded-lg outline-none focus:border-blue-500"
                    />
                  </div>

                  <div>
                    <label className="block font-semibold text-slate-700 uppercase mb-1">
                      Hạng mục
                    </label>
                    <input
                      type="text"
                      list="inbound-category-list"
                      value={formCategory}
                      onChange={(e) => setFormCategory(e.target.value)}
                      placeholder="Ví dụ: Piping, Kết cấu thép, Điện..."
                      className="w-full px-2.5 py-1.5 bg-white border border-slate-300 rounded-lg outline-none focus:border-blue-500"
                    />
                    <datalist id="inbound-category-list">
                      {availableCategories.map((cat) => (
                        <option key={cat} value={cat} />
                      ))}
                    </datalist>
                  </div>

                  <div className="flex items-center gap-5 py-1.5 px-3 bg-white rounded-lg border border-slate-300">
                    <label className="inline-flex items-center gap-1.5 cursor-pointer font-semibold text-slate-800">
                      <input
                        type="radio"
                        name="inboundType"
                        checked={formInboundType === 'new'}
                        onChange={() => setFormInboundType('new')}
                        className="text-blue-600"
                      />
                      <span>Nhập mới</span>
                    </label>
                    <label className="inline-flex items-center gap-1.5 cursor-pointer font-semibold text-slate-800">
                      <input
                        type="radio"
                        name="inboundType"
                        checked={formInboundType === 'return'}
                        onChange={() => setFormInboundType('return')}
                        className="text-blue-600"
                      />
                      <span>Nhập trả kho</span>
                    </label>
                  </div>
                </div>

                {/* Vị trí lưu kho/bãi, Nhà sản xuất, Nhà cung cấp trên cùng 1 dòng */}
                <div className="grid grid-cols-1 md:grid-cols-3 gap-3 items-end">
                  <div>
                    <div className="flex flex-wrap items-center justify-between gap-1.5 mb-1">
                      <label className="block font-semibold text-emerald-800 uppercase">
                        Vị trí lưu kho/bãi
                      </label>
                      {formStorageLocation.trim() && formItems.length > 0 && (
                        <button
                          type="button"
                          onClick={() => {
                            const targetLoc = formStorageLocation.trim();
                            setFormItems((prev) =>
                              prev.map((it) => ({ ...it, storageLocation: targetLoc }))
                            );
                            showToast(`Đã áp dụng vị trí "${targetLoc}" cho tất cả dòng vật tư.`);
                          }}
                          className="text-[11px] font-semibold text-emerald-700 hover:text-emerald-900 bg-emerald-50 border border-emerald-300 hover:bg-emerald-100 px-2 py-0.5 rounded-md transition"
                        >
                          Áp dụng tất cả
                        </button>
                      )}
                    </div>
                    <input
                      type="text"
                      list="inbound-storage-location-list"
                      value={formStorageLocation}
                      onChange={(e) => setFormStorageLocation(e.target.value)}
                      placeholder="VD: Bãi A - Khu 01, K1 - Kệ B2..."
                      className="w-full px-2.5 py-1.5 bg-emerald-50/40 border border-emerald-300 rounded-lg font-medium text-slate-800 outline-none focus:border-emerald-500"
                    />
                    <datalist id="inbound-storage-location-list">
                      {availableStorageLocations.map((loc) => (
                        <option key={loc} value={loc} />
                      ))}
                    </datalist>
                  </div>

                  <div>
                    <label className="block font-semibold text-slate-700 uppercase mb-1">
                      Nhà sản xuất
                    </label>
                    <input
                      type="text"
                      list="inbound-manufacturer-list"
                      value={formManufacturer}
                      onChange={(e) => setFormManufacturer(e.target.value)}
                      placeholder="VD: Siemens, Posco, ABB..."
                      className="w-full px-2.5 py-1.5 bg-white border border-slate-300 rounded-lg font-medium text-slate-800 outline-none focus:border-blue-500"
                    />
                    <datalist id="inbound-manufacturer-list">
                      {availableManufacturers.map((maker) => (
                        <option key={maker} value={maker} />
                      ))}
                    </datalist>
                  </div>

                  <div>
                    <label className="block font-semibold text-slate-700 uppercase mb-1">
                      Nhà cung cấp
                    </label>
                    <input
                      type="text"
                      list="inbound-supplier-list"
                      value={formSupplier}
                      onChange={(e) => setFormSupplier(e.target.value)}
                      placeholder="VD: Hòa Phát, PetroSteel..."
                      className="w-full px-2.5 py-1.5 bg-white border border-slate-300 rounded-lg font-medium text-slate-800 outline-none focus:border-blue-500"
                    />
                    <datalist id="inbound-supplier-list">
                      {availableSuppliers.map((sup) => (
                        <option key={sup} value={sup} />
                      ))}
                    </datalist>
                  </div>
                </div>

                {/* Thông tin chứng từ & Logistics bổ trợ (tùy chọn) */}
                <div className="pt-2 border-t border-slate-200/80 grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div>
                    <label className="block font-medium text-slate-500 mb-1">
                      Số Packing List (nếu có)
                    </label>
                    <input
                      type="text"
                      value={formPackingListNo}
                      onChange={(e) => setFormPackingListNo(e.target.value)}
                      placeholder="PL-..."
                      className="w-full px-2.5 py-1.5 bg-white border border-slate-200 rounded-lg font-mono outline-none"
                    />
                  </div>

                  <div>
                    <label className="block font-medium text-slate-500 mb-1">
                      Shipment / Lô tàu (nếu có)
                    </label>
                    <input
                      type="text"
                      value={formShipment}
                      onChange={(e) => setFormShipment(e.target.value)}
                      placeholder="SHP-..."
                      className="w-full px-2.5 py-1.5 bg-white border border-slate-200 rounded-lg font-mono outline-none"
                    />
                  </div>

                  <div>
                    <label className="block font-medium text-slate-500 mb-1">
                      Số chứng từ gốc kèm theo
                    </label>
                    <input
                      type="text"
                      value={formAttachedDocs}
                      onChange={(e) => setFormAttachedDocs(e.target.value)}
                      placeholder="BBBG, CO/CQ..."
                      className="w-full px-2.5 py-1.5 bg-white border border-slate-200 rounded-lg outline-none"
                    />
                  </div>
                </div>
              </div>

              {/* Danh sách 10 cột vật tư chuẩn theo mẫu PNK QLVT */}
              <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h4 className="font-bold text-sm text-slate-800">
                    Chi Tiết Vật Tư Nhập Kho ({formItems.length.toLocaleString('vi-VN')} mục hàng)
                  </h4>
                  <div className="flex flex-wrap items-center gap-2">
                    <div className="relative">
                      <input
                        type="text"
                        data-quick-search="modal"
                        value={formItemSearch}
                        onChange={(e) => {
                          setFormItemSearch(e.target.value);
                          setFormItemPage(1);
                        }}
                        placeholder="Lọc dòng vật tư..."
                        className="pl-7 pr-7 py-1.5 bg-slate-50 border border-slate-200 rounded-lg text-xs outline-none focus:bg-white focus:border-blue-500 min-h-[38px] w-48 sm:w-56"
                      />
                      <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                      {formItemSearch && (
                        <button
                          type="button"
                          onClick={() => {
                            setFormItemSearch('');
                            setFormItemPage(1);
                          }}
                          className="p-0.5 text-slate-400 hover:text-slate-600 rounded absolute right-2 top-1/2 -translate-y-1/2"
                          title="Xóa bộ lọc"
                        >
                          <X className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                    {formItems.some((it) => !it.materialCode.trim() && it.materialName.trim().length > 0) && (
                      <button
                        type="button"
                        onClick={() => generateCodesForBlankRows()}
                        className="flex items-center gap-1.5 px-3 py-2 sm:py-1.5 bg-blue-50 text-blue-700 hover:bg-blue-100 rounded-lg text-xs font-semibold border border-blue-200 transition min-h-[38px]"
                        title="Tự động tạo mã theo quy tắc Mã kho - Hạng mục - STT (4 chữ số) cho các dòng đang trống mã"
                      >
                        <Hash className="w-3.5 h-3.5" />
                        <span>
                          {`Tạo Mã (${formItems.filter((it) => !it.materialCode.trim() && it.materialName.trim().length > 0).length})`}
                        </span>
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={addNewItemRow}
                      className="flex items-center gap-1 px-3 py-2 sm:py-1.5 bg-slate-100 text-slate-700 hover:bg-slate-200 rounded-lg text-xs font-semibold border border-slate-200 transition min-h-[38px]"
                    >
                      <Plus className="w-3.5 h-3.5" />
                      <span>Thêm Dòng Thủ Công</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => openCatalogPicker(null)}
                      className="flex items-center gap-1.5 px-3.5 py-2 sm:py-1.5 bg-blue-600 text-white hover:bg-blue-700 rounded-lg text-xs font-semibold shadow-sm transition min-h-[38px]"
                    >
                      <PackageSearch className="w-3.5 h-3.5" />
                      <span>Chọn Nhiều Từ Danh Mục ({materials.length.toLocaleString('vi-VN')})</span>
                    </button>
                  </div>
                </div>

                {/* Trường chọn nhanh từ Danh mục vật tư có sẵn */}
                <div className="bg-blue-50/50 border border-blue-200/80 rounded-xl p-3 space-y-1.5 relative z-20">
                  <div className="flex flex-wrap items-center justify-between gap-1 text-xs">
                    <label className="font-semibold text-slate-800 flex items-center gap-1.5">
                      <PackageSearch className="w-4 h-4 text-blue-600 shrink-0" />
                      <span>Chọn vật tư từ Danh mục vật tư có sẵn</span>
                    </label>
                    <span className="text-slate-500">
                      Có sẵn {materials.length.toLocaleString('vi-VN')} vật tư · Chọn để tự điền Mã VT, Tên VT, ĐVT, Mã lô & Khối lượng
                    </span>
                  </div>

                  <div className="relative">
                    <input
                      type="text"
                      data-quick-search="modal"
                      value={quickCatalogQuery}
                      onFocus={() => setIsQuickCatalogOpen(true)}
                      onBlur={() => {
                        setTimeout(() => setIsQuickCatalogOpen(false), 180);
                      }}
                      onChange={(e) => {
                        setQuickCatalogQuery(e.target.value);
                        setIsQuickCatalogOpen(true);
                      }}
                      onPaste={handleQuickCatalogPaste}
                      placeholder={
                        materials.length > 0
                          ? 'Gõ Mã vật tư, Tên vật tư, Quy cách hoặc nhấp vào đây để chọn từ Danh mục vật tư có sẵn...'
                          : 'Danh mục vật tư hiện đang trống — bạn có thể nhập dòng vật tư mới trực tiếp bên dưới...'
                      }
                      className="w-full pl-8 pr-9 py-2 bg-white border border-blue-200 rounded-lg text-xs font-medium text-slate-800 outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-500/20"
                    />
                    <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-2.5 pointer-events-none" />
                    <button
                      type="button"
                      onMouseDown={(e) => {
                        e.preventDefault();
                        setIsQuickCatalogOpen((prev) => !prev);
                      }}
                      className="absolute right-2 top-1.5 p-1 text-slate-400 hover:text-slate-700 rounded"
                      title="Mở danh sách vật tư có sẵn"
                    >
                      <ChevronDown className="w-4 h-4" />
                    </button>

                    {isQuickCatalogOpen && (
                      <div className="absolute left-0 right-0 top-full mt-1 bg-white border border-slate-200 rounded-xl shadow-xl max-h-64 overflow-y-auto divide-y divide-slate-100 z-30">
                        {materials.length === 0 ? (
                          <div className="p-4 text-center text-xs text-slate-500">
                            Chưa có vật tư nào trong Danh mục. Khi bạn lưu phiếu nhập mới, vật tư sẽ tự động đồng bộ vào Danh mục.
                          </div>
                        ) : quickCatalogMatches.length === 0 ? (
                          <div className="p-4 text-center text-xs text-slate-500">
                            Không tìm thấy vật tư khớp từ khóa "{quickCatalogQuery}". Bạn có thể nhập thủ công ở bảng dưới.
                          </div>
                        ) : (
                          quickCatalogMatches.map((mat) => (
                            <button
                              key={mat.id || mat.code}
                              type="button"
                              onMouseDown={(e) => {
                                e.preventDefault();
                                handleQuickPickMaterial(mat);
                              }}
                              className="w-full text-left px-3 py-2 hover:bg-blue-50/80 transition flex items-start justify-between gap-3 text-xs"
                            >
                              <div className="min-w-0 flex-1">
                                <div className="flex items-center gap-2">
                                  <span className="font-mono font-bold text-blue-700 shrink-0" data-user-content="true">
                                    {mat.code}
                                  </span>
                                  <span className="font-semibold text-slate-900 truncate" data-user-content="true">
                                    {mat.name}
                                  </span>
                                </div>
                                <div className="text-[11px] text-slate-500 mt-0.5 truncate">
                                  <span>ĐVT:</span> <span data-user-content="true">{mat.unit || 'Ống'}</span>
                                  {mat.category && (
                                    <>
                                      {' · '}
                                      <span data-user-content="true">{mat.category}</span>
                                    </>
                                  )}
                                  {mat.packageNo && mat.packageNo !== 'N/A' && (
                                    <>
                                      {' · '}
                                      <span>Kiện/Lô:</span>{' '}
                                      <span data-user-content="true">{mat.packageNo}</span>
                                    </>
                                  )}
                                  {Number(mat.unitWeightKg) > 0 && (
                                    <>
                                      {' · '}
                                      <span>KL đơn vị:</span>{' '}
                                      <span>{Number(mat.unitWeightKg).toLocaleString('en-US')} Kg</span>
                                    </>
                                  )}
                                </div>
                              </div>
                              <span className="text-[11px] font-semibold text-blue-600 shrink-0 pt-0.5">
                                + Chọn
                              </span>
                            </button>
                          ))
                        )}
                      </div>
                    )}
                  </div>
                </div>

                {/* Hướng dẫn dán nhanh nhiều dòng từ Excel & thông báo kết quả dán */}
                <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 bg-slate-50 border border-slate-200/90 rounded-xl text-[11px] text-slate-600">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <ClipboardPaste className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                    <span>
                      Mẹo dán nhanh từ Excel: Copy nhiều dòng (hoặc nhiều cột) Mã vật tư, Tên vật tư, Số kiện, Số lượng... rồi nhấn Ctrl+V trực tiếp vào ô trong bảng — hệ thống tự động thêm dòng &amp; điền dữ liệu.
                    </span>
                  </div>
                </div>

                {pasteNotice && (
                  <div className="flex items-center justify-between gap-2 px-3 py-2 bg-emerald-50 border border-emerald-200 rounded-xl text-xs text-emerald-800 font-medium">
                    <div className="flex items-center gap-1.5 min-w-0">
                      <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
                      <span>{pasteNotice}</span>
                    </div>
                    <button
                      type="button"
                      onClick={() => setPasteNotice(null)}
                      className="p-0.5 text-emerald-600 hover:text-emerald-900 rounded transition shrink-0"
                      aria-label="Đóng thông báo dán dữ liệu"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>
                )}

                <div className="border border-slate-200 rounded-xl overflow-clip bg-white">
                  <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs min-w-[1620px]">
                    <thead className="bg-slate-100 text-slate-700 font-semibold border-b border-slate-200">
                      <tr>
                        <th className="p-2 w-11 text-center">STT</th>
                        <th className="p-2 min-w-[235px]">Mã vật tư</th>
                        <th className="p-2 min-w-[260px]">Tên vật tư (*)</th>
                        <th className="p-2 min-w-[170px]">Số kiện (Package No.)</th>
                        <th className="p-2 min-w-[160px]">Mã lô</th>
                        <th className="p-2 min-w-[160px]">Bản vẽ</th>
                        <th className="p-2 min-w-[110px] text-right">Số lượng (cây/tấm)</th>
                        <th className="p-2 min-w-[84px] text-center">ĐVT</th>
                        <th className="p-2 min-w-[125px] text-right">Khối lượng (Kg)</th>
                        <th className="p-2 min-w-[125px] text-right">Đơn giá (VNĐ)</th>
                        <th className="p-2 min-w-[125px] text-right">Thành tiền (VNĐ)</th>
                        <th className="p-2 min-w-[185px]">Vị trí lưu kho/bãi</th>
                        <th className="p-2 min-w-[160px]">Ghi chú</th>
                        <th className="p-2 w-14 text-center sticky right-0 bg-slate-100 z-10 shadow-[-2px_0_4px_rgba(0,0,0,0.06)] border-l border-slate-200">
                          Xóa
                        </th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {visibleFormItems.length === 0 ? (
                        <tr>
                          <td colSpan={14} className="p-6 text-center text-slate-400">
                            Không có dòng vật tư nào khớp từ khóa lọc.
                          </td>
                        </tr>
                      ) : (
                        visibleFormItems.map(({ item, realIdx }) => (
                          <tr key={item.id || realIdx} className="hover:bg-slate-50/70">
                            <td className="p-2 text-center text-slate-500 font-mono">
                              {realIdx + 1}
                            </td>
                            <td className="p-2">
                              <div className="flex items-center gap-1">
                                <input
                                  type="text"
                                  value={item.materialCode}
                                  onChange={(e) =>
                                    updateItemRow(realIdx, 'materialCode', e.target.value)
                                  }
                                  onPaste={(e) => handleItemCellPaste(e, realIdx, 'materialCode')}
                                  placeholder="Tự tạo theo Kho-Hạng mục"
                                  className="w-full px-2 py-1 bg-white border border-slate-200 rounded font-mono outline-none text-xs focus:border-blue-500"
                                />
                                <button
                                  type="button"
                                  onClick={() => handleAutoGenerateRowMaterialCode(realIdx)}
                                  className="p-1.5 bg-blue-50 hover:bg-blue-100 text-blue-700 border border-blue-200 rounded transition shrink-0"
                                  title="Tạo mã vật tư theo quy tắc: Mã kho - Hạng mục - STT (4 chữ số)"
                                >
                                  <Hash className="w-3.5 h-3.5" />
                                </button>
                                {materials.length > 0 && (
                                  <button
                                    type="button"
                                    onClick={() => openCatalogPicker(realIdx)}
                                    className="p-1.5 bg-blue-50 hover:bg-blue-100 text-blue-700 border border-blue-200 rounded transition shrink-0"
                                    title={`Chọn vật tư từ Danh mục cho dòng ${realIdx + 1}`}
                                  >
                                    <PackageSearch className="w-3.5 h-3.5" />
                                  </button>
                                )}
                              </div>
                            </td>
                            <td className="p-2">
                              <input
                                type="text"
                                value={item.materialName}
                                onChange={(e) =>
                                  updateItemRow(realIdx, 'materialName', e.target.value)
                                }
                                onPaste={(e) => handleItemCellPaste(e, realIdx, 'materialName')}
                                placeholder='20"x12m PIPE, API 5L B...'
                                className="w-full px-2 py-1 bg-white border border-slate-200 rounded font-medium outline-none text-xs focus:border-blue-500"
                              />
                            </td>
                            <td className="p-2">
                              <input
                                type="text"
                                value={item.packageNo ?? ''}
                                onChange={(e) =>
                                  updateItemRow(realIdx, 'packageNo', e.target.value)
                                }
                                onPaste={(e) => handleItemCellPaste(e, realIdx, 'packageNo')}
                                placeholder="PKG-01/15..."
                                className="w-full px-2 py-1 bg-white border border-slate-200 rounded font-mono outline-none text-xs focus:border-blue-500"
                              />
                            </td>
                            <td className="p-2">
                              <input
                                type="text"
                                value={item.batchCode ?? ''}
                                onChange={(e) =>
                                  updateItemRow(realIdx, 'batchCode', e.target.value)
                                }
                                onPaste={(e) => handleItemCellPaste(e, realIdx, 'batchCode')}
                                placeholder="183A0108"
                                className="w-full px-2 py-1 bg-white border border-slate-200 rounded font-mono outline-none text-xs"
                              />
                            </td>
                            <td className="p-2">
                              <input
                                type="text"
                                value={item.drawingNo && item.drawingNo !== 'N/A' ? item.drawingNo : ''}
                                onChange={(e) =>
                                  updateItemRow(realIdx, 'drawingNo', e.target.value)
                                }
                                onPaste={(e) => handleItemCellPaste(e, realIdx, 'drawingNo')}
                                placeholder="DWG-..."
                                className="w-full px-2 py-1 bg-white border border-slate-200 rounded font-mono outline-none text-xs focus:border-blue-500"
                              />
                            </td>
                            <td className="p-2 text-right">
                              <input
                                type="number"
                                min="0"
                                step="any"
                                value={item.quantity === 0 ? '' : item.quantity}
                                placeholder="0"
                                onChange={(e) =>
                                  updateItemRow(
                                    realIdx,
                                    'quantity',
                                    e.target.value === '' ? 0 : roundQty(e.target.value)
                                  )
                                }
                                onPaste={(e) => handleItemCellPaste(e, realIdx, 'quantity')}
                                className="w-full px-2 py-1 bg-white border border-slate-200 rounded text-right font-bold outline-none text-xs tabular-nums"
                              />
                            </td>
                            <td className="p-2">
                              <input
                                type="text"
                                value={item.unit}
                                onChange={(e) => updateItemRow(realIdx, 'unit', e.target.value)}
                                onPaste={(e) => handleItemCellPaste(e, realIdx, 'unit')}
                                placeholder="Ống"
                                className="w-full px-2 py-1 bg-white border border-slate-200 rounded text-center outline-none text-xs"
                              />
                            </td>
                            <td className="p-2 text-right">
                              <input
                                type="number"
                                min="0"
                                step="0.01"
                                value={item.weightKg === 0 ? '' : item.weightKg}
                                placeholder="0"
                                onChange={(e) =>
                                  updateItemRow(
                                    realIdx,
                                    'weightKg',
                                    e.target.value === '' ? 0 : Number(e.target.value)
                                  )
                                }
                                onPaste={(e) => handleItemCellPaste(e, realIdx, 'weightKg')}
                                className="w-full px-2 py-1 bg-white border border-slate-200 rounded text-right font-mono font-medium outline-none text-xs tabular-nums"
                              />
                            </td>
                            <td className="p-2 text-right">
                              <input
                                type="number"
                                min="0"
                                step="any"
                                value={item.unitPrice || ''}
                                onChange={(e) =>
                                  updateItemRow(realIdx, 'unitPrice', Number(e.target.value))
                                }
                                onPaste={(e) => handleItemCellPaste(e, realIdx, 'unitPrice')}
                                placeholder="-"
                                className="w-full px-2 py-1 bg-white border border-slate-200 rounded text-right font-mono outline-none text-xs tabular-nums"
                              />
                            </td>
                            <td className="p-2 text-right font-mono font-semibold text-slate-700 tabular-nums">
                              {Number(item.totalPrice) > 0
                                ? Number(item.totalPrice).toLocaleString('en-US')
                                : '-'}
                            </td>
                            <td className="p-2">
                              <input
                                type="text"
                                list="inbound-storage-location-list"
                                value={item.storageLocation ?? ''}
                                onChange={(e) =>
                                  updateItemRow(realIdx, 'storageLocation', e.target.value)
                                }
                                onPaste={(e) => handleItemCellPaste(e, realIdx, 'storageLocation')}
                                placeholder={
                                  formStorageLocation.trim()
                                    ? formStorageLocation.trim()
                                    : 'VD: Bãi A - Kệ 01'
                                }
                                className="w-full px-2 py-1 bg-white border border-slate-200 rounded outline-none text-xs focus:border-emerald-500"
                              />
                            </td>
                            <td className="p-2">
                              <input
                                type="text"
                                value={item.note ?? ''}
                                onChange={(e) => updateItemRow(realIdx, 'note', e.target.value)}
                                onPaste={(e) => handleItemCellPaste(e, realIdx, 'note')}
                                placeholder="Ghi chú..."
                                className="w-full px-2 py-1 bg-white border border-slate-200 rounded outline-none text-xs"
                              />
                            </td>
                            <td className="p-2 text-center sticky right-0 bg-white/95 backdrop-blur-[2px] z-10 shadow-[-2px_0_4px_rgba(0,0,0,0.06)] border-l border-slate-100">
                              <button
                                type="button"
                                onClick={() => removeItemRow(realIdx)}
                                className="p-1.5 text-rose-600 bg-rose-50 hover:bg-rose-100 border border-rose-200 hover:border-rose-300 rounded-lg transition inline-flex items-center justify-center shadow-xs"
                                title={`Xóa dòng vật tư ${realIdx + 1}`}
                                aria-label={`Xóa dòng vật tư ${realIdx + 1}`}
                              >
                                <Trash2 className="w-4 h-4 text-rose-600" />
                              </button>
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                  </div>

                  {totalFormItemPages > 1 && (
                    <PaginationBar
                      currentPage={safeFormItemPage}
                      totalItems={indexedFormItems.length}
                      pageSize={FORM_ITEM_PAGE_SIZE}
                      onPageChange={setFormItemPage}
                      itemLabel="dòng vật tư"
                      sticky
                    />
                  )}
                </div>

                {/* Tóm tắt TỔNG CỘNG */}
                <div className="bg-slate-50 p-3 rounded-xl border border-slate-200 flex flex-col sm:flex-row sm:justify-between sm:items-center gap-2 text-xs font-semibold">
                  <span>TỔNG CỘNG: {formItems.length.toLocaleString('vi-VN')} mục hàng</span>
                  <div className="flex flex-wrap gap-4">
                    <span>
                      Tổng số lượng:{' '}
                      <strong className="text-blue-700 tabular-nums">
                        {formTotals.totalQuantity.toLocaleString('vi-VN')}
                      </strong>
                    </span>
                    <span>
                      Tổng khối lượng:{' '}
                      <strong className="text-emerald-700 tabular-nums">
                        {formTotals.totalWeightKg.toLocaleString('en-US', {
                          minimumFractionDigits: 2,
                          maximumFractionDigits: 2
                        })}{' '}
                        Kg
                      </strong>
                    </span>
                  </div>
                </div>
              </div>

              <div className="pt-3 flex gap-2">
                <button
                  ref={voucherSubmitBtnRef}
                  type="submit"
                  className={`flex-1 py-2.5 text-white font-semibold text-sm rounded-xl transition shadow-md flex items-center justify-center gap-2 ${
                    editingReceipt
                      ? 'bg-amber-600 hover:bg-amber-700 shadow-amber-600/20'
                      : 'bg-blue-600 hover:bg-blue-700 shadow-blue-500/20'
                  }`}
                >
                  <span>
                    {editingReceipt
                      ? 'Lưu Cập Nhật Phiếu Nhập Kho'
                      : 'Lưu Phiếu Nhập Kho'}
                  </span>
                </button>
                <button
                  type="button"
                  onClick={handleRequestCloseFormModal}
                  className="py-2.5 px-5 bg-slate-100 hover:bg-slate-200 text-slate-700 text-sm font-semibold rounded-xl transition"
                >
                  Hủy
                </button>
              </div>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Modal Chọn Vật Tư Từ Danh Mục Có Sẵn (Hỗ trợ cả chọn cho 1 dòng & chọn checkbox nhiều mục) */}
      {isCatalogModalOpen && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-slate-900/60 backdrop-blur-sm p-2 sm:p-4 overscroll-contain">
          <ModalGuard
            title="Chọn Vật Tư Từ Danh Mục Có Sẵn"
            priority={60}
            onClose={() => {
              setIsCatalogModalOpen(false);
              setCatalogTargetRowIdx(null);
            }}
          />
          <div className="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-5xl max-h-[90dvh] flex flex-col overflow-hidden animate-in zoom-in-95">
            <div className="flex items-center justify-between gap-3 p-4 sm:p-5 border-b border-slate-100 bg-slate-50">
              <div className="flex items-center gap-2.5 min-w-0">
                <div className="p-2 bg-blue-100 text-blue-700 rounded-xl shrink-0">
                  <PackageSearch className="w-5 h-5" />
                </div>
                <div className="min-w-0">
                  <h3 className="font-bold text-slate-900 text-sm sm:text-base truncate">
                    {catalogTargetRowIdx !== null
                      ? `Chọn Vật Tư Từ Danh Mục Cho Dòng Số ${catalogTargetRowIdx + 1}`
                      : 'Chọn Vật Tư Từ Danh Mục Vật Tư Có Sẵn'}
                  </h3>
                  <p className="text-xs text-slate-500 line-clamp-1">
                    {catalogTargetRowIdx !== null
                      ? 'Nhấp vào một vật tư bên dưới để điền tự động thông tin vào dòng đang chọn'
                      : `Tích chọn nhanh một hoặc nhiều vật tư từ ${materials.length.toLocaleString('vi-VN')} danh mục có sẵn để đưa vào phiếu nhập kho`}
                  </p>
                </div>
              </div>
              <ModalCloseButton
                onClick={() => {
                  setIsCatalogModalOpen(false);
                  setCatalogTargetRowIdx(null);
                }}
              />
            </div>

            <div className="p-4 border-b border-slate-100 flex flex-col sm:flex-row gap-2.5 bg-white">
              <div className="relative flex-1">
                <input
                  type="text"
                  data-quick-search="modal"
                  value={catalogSearch}
                  onChange={(e) => {
                    setCatalogSearch(e.target.value);
                    setCatalogPage(1);
                  }}
                  placeholder="Tìm nhanh theo Mã vật tư, Tên vật tư, Packing List, Shipment, Mã kiện, Bản vẽ, Nhà cung cấp..."
                  className="w-full pl-9 pr-4 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs sm:text-sm outline-none focus:bg-white focus:border-blue-500"
                  autoFocus
                />
                <Search className="w-4 h-4 text-slate-400 absolute left-3 top-2.5" />
              </div>

              <select
                value={catalogCategoryFilter}
                onChange={(e) => {
                  setCatalogCategoryFilter(e.target.value);
                  setCatalogPage(1);
                }}
                className="w-full min-w-0 max-w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs sm:text-sm outline-none focus:bg-white focus:border-blue-500 sm:w-56 truncate"
              >
                <option value="all">Tất cả hạng mục ({materials.length.toLocaleString('vi-VN')})</option>
                {catalogCategories.map((cat) => (
                  <option key={cat} value={cat} data-user-content="true">
                    {cat}
                  </option>
                ))}
              </select>
            </div>

            <div className="flex-1 overflow-y-auto overscroll-contain">
              <div className="p-3 sm:p-4">
              <div className="border border-slate-200 rounded-xl overflow-clip bg-white">
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs min-w-[760px]">
                    <thead className="bg-slate-100 text-slate-700 font-semibold border-b border-slate-200">
                      <tr>
                        <th className="p-2.5 w-40">Mã vật tư</th>
                        <th className="p-2.5 min-w-[240px]">Tên vật tư & Quy cách</th>
                        <th className="p-2.5 w-20 text-center">ĐVT</th>
                        <th className="p-2.5 w-44">Số packing list/Shipment</th>
                        <th className="p-2.5 w-32">Kiện / Lô</th>
                        <th className="p-2.5 w-28 text-right">KL đơn vị (Kg)</th>
                        <th className="p-2.5 w-20 text-center">
                          {catalogTargetRowIdx !== null ? (
                            'Chọn'
                          ) : (
                            <input
                              type="checkbox"
                              checked={isAllCatalogPageSelected}
                              ref={(el) => {
                                if (el) el.indeterminate = isSomeCatalogPageSelected;
                              }}
                              onChange={toggleSelectCatalogPage}
                              className="w-4 h-4 rounded text-blue-600 focus:ring-blue-500 border-slate-300 cursor-pointer"
                              title="Chọn / Bỏ chọn tất cả vật tư trên trang hiện tại"
                            />
                          )}
                        </th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {pagedCatalogMaterials.length === 0 ? (
                        <tr>
                          <td colSpan={7} className="p-8 text-center text-slate-400">
                            Không tìm thấy vật tư nào phù hợp trong Danh mục.
                          </td>
                        </tr>
                      ) : (
                        pagedCatalogMaterials.map((mat) => {
                          const isChecked =
                            catalogTargetRowIdx === null &&
                            selectedFormCodeSet.has(normKey(mat.code));
                          return (
                            <tr
                              key={mat.id || mat.code}
                              onClick={() => toggleCatalogMaterialSelection(mat)}
                              className={`cursor-pointer select-none transition-colors ${
                                isChecked
                                  ? 'bg-blue-50/70 hover:bg-blue-100/60'
                                  : 'hover:bg-slate-50'
                              }`}
                            >
                              <td className="p-2.5 font-mono font-bold text-blue-700" data-user-content="true">
                                {mat.code}
                              </td>
                              <td className="p-2.5">
                                <span className="font-semibold text-slate-900 block" data-user-content="true">
                                  {mat.name}
                                </span>
                                {(mat.drawingNo && mat.drawingNo !== 'N/A') ||
                                (mat.supplier && mat.supplier !== 'N/A') ? (
                                  <span className="text-[11px] text-slate-500">
                                    {mat.drawingNo && mat.drawingNo !== 'N/A' && (
                                      <>
                                        <span>Bản vẽ:</span> <span data-user-content="true">{mat.drawingNo}</span>
                                      </>
                                    )}
                                    {mat.drawingNo &&
                                    mat.drawingNo !== 'N/A' &&
                                    mat.supplier &&
                                    mat.supplier !== 'N/A'
                                      ? ' · '
                                      : ''}
                                    {mat.supplier && mat.supplier !== 'N/A' && (
                                      <>
                                        <span>NCC:</span> <span data-user-content="true">{mat.supplier}</span>
                                      </>
                                    )}
                                  </span>
                                ) : null}
                              </td>
                              <td className="p-2.5 text-center font-medium text-slate-700" data-user-content="true">
                                {mat.unit || 'Ống'}
                              </td>
                              <td className="p-2.5 font-mono text-xs">
                                <span className="font-semibold text-blue-700 block" data-user-content="true">
                                  {mat.packingListNo && mat.packingListNo !== 'N/A'
                                    ? mat.packingListNo
                                    : '-'}
                                </span>
                                <span className="text-[11px] text-slate-500 block" data-user-content="true">
                                  {mat.shipment && mat.shipment !== 'N/A' ? mat.shipment : '-'}
                                </span>
                              </td>
                              <td className="p-2.5 font-mono text-slate-700" data-user-content="true">
                                {mat.packageNo && mat.packageNo !== 'N/A' ? mat.packageNo : '-'}
                              </td>
                              <td className="p-2.5 text-right font-mono font-medium text-emerald-700 tabular-nums">
                                {Number(mat.unitWeightKg) > 0
                                  ? Number(mat.unitWeightKg).toLocaleString('en-US', {
                                      minimumFractionDigits: 2,
                                      maximumFractionDigits: 2
                                    })
                                  : '-'}
                              </td>
                              <td
                                className="p-2.5 text-center"
                                onClick={(e) => e.stopPropagation()}
                              >
                                {catalogTargetRowIdx !== null ? (
                                  <button
                                    type="button"
                                    onClick={() => toggleCatalogMaterialSelection(mat)}
                                    className="px-2.5 py-1 bg-blue-600 hover:bg-blue-700 text-white rounded-lg text-xs font-semibold transition"
                                  >
                                    Chọn
                                  </button>
                                ) : (
                                  <input
                                    type="checkbox"
                                    checked={isChecked}
                                    onChange={() => toggleCatalogMaterialSelection(mat)}
                                    className="w-4 h-4 rounded text-blue-600 focus:ring-blue-500 border-slate-300 cursor-pointer"
                                    title={
                                      isChecked
                                        ? `Bỏ chọn vật tư ${mat.code}`
                                        : `Chọn nhập kho vật tư ${mat.code}`
                                    }
                                  />
                                )}
                              </td>
                            </tr>
                          );
                        })
                      )}
                    </tbody>
                  </table>
                </div>

                <PaginationBar
                  currentPage={catalogPage}
                  totalItems={filteredCatalogMaterials.length}
                  pageSize={catalogPageSize}
                  onPageChange={setCatalogPage}
                  onPageSizeChange={setCatalogPageSize}
                  pageSizeOptions={[50, 100, 200]}
                  itemLabel="vật tư trong danh mục"
                  sticky
                />
              </div>
              </div>
            </div>

            <div className="p-3.5 sm:p-4 border-t border-slate-200 bg-slate-50 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
              <div className="text-xs text-slate-600 flex flex-wrap items-center gap-1.5">
                {catalogTargetRowIdx !== null ? (
                  <span>
                    Đang chọn vật tư cho{' '}
                    <strong className="text-blue-700">Dòng số {catalogTargetRowIdx + 1}</strong>
                  </span>
                ) : (
                  <>
                    <span>
                      Đã có trong phiếu nhập:{' '}
                      <strong className="text-blue-700 font-bold tabular-nums">
                        {
                          formItems.filter(
                            (it) => it.materialCode.trim() || it.materialName.trim()
                          ).length.toLocaleString('vi-VN')
                        }
                      </strong>{' '}
                      mục hàng
                    </span>
                    {filteredCatalogMaterials.length > 0 && (
                      <span className="text-slate-400">
                        ({selectedFilteredCatalogCount.toLocaleString('vi-VN')}/
                        {filteredCatalogMaterials.length.toLocaleString('vi-VN')} danh mục đang hiển thị)
                      </span>
                    )}
                  </>
                )}
              </div>

              <div className="flex flex-wrap items-center justify-end gap-2">
                {catalogTargetRowIdx === null &&
                  filteredCatalogMaterials.length > pagedCatalogMaterials.length &&
                  selectedFilteredCatalogCount < filteredCatalogMaterials.length && (
                    <button
                      type="button"
                      onClick={selectAllFilteredCatalog}
                      className="px-3 py-2 bg-white hover:bg-blue-50 text-blue-700 border border-blue-200 rounded-xl text-xs font-semibold transition min-h-[38px]"
                    >
                      Chọn hết {filteredCatalogMaterials.length.toLocaleString('vi-VN')} kết quả lọc
                    </button>
                  )}

                {catalogTargetRowIdx === null && selectedFilteredCatalogCount > 0 && (
                  <button
                    type="button"
                    onClick={clearSelectedFilteredCatalog}
                    className="px-3 py-2 bg-white hover:bg-slate-100 text-slate-700 border border-slate-300 rounded-xl text-xs font-semibold transition min-h-[38px]"
                  >
                    Bỏ chọn ({selectedFilteredCatalogCount.toLocaleString('vi-VN')})
                  </button>
                )}

                <button
                  type="button"
                  onClick={() => {
                    setIsCatalogModalOpen(false);
                    setCatalogTargetRowIdx(null);
                  }}
                  className="px-5 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-xl text-xs font-bold shadow-sm shadow-blue-500/20 transition active:scale-95 min-h-[38px]"
                >
                  {catalogTargetRowIdx !== null
                    ? 'Đóng'
                    : `Xong (${formItems
                        .filter((it) => it.materialCode.trim() || it.materialName.trim())
                        .length.toLocaleString('vi-VN')} mục)`}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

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
                        {viewingReceiptTotals.totalQuantity.toLocaleString('vi-VN')}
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
                                  ? roundQty(it.quantity).toLocaleString('vi-VN')
                                  : '-'}
                              </td>
                              <td className="p-2.5 text-center" data-user-content="true">{it.unit}</td>
                              <td className="p-2.5 text-right font-bold font-mono text-emerald-700 tabular-nums">
                                {Number(it.weightKg || 0).toLocaleString('en-US', {
                                  minimumFractionDigits: 2,
                                  maximumFractionDigits: 2
                                })}
                              </td>
                              <td className="p-2.5 text-right font-mono text-slate-700 tabular-nums">
                                {lineTotal > 0 ? lineTotal.toLocaleString('en-US') : '-'}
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
                            ? detailTotals.totalQuantity.toLocaleString('vi-VN')
                            : '-'}
                        </td>
                        <td></td>
                        <td className="p-2.5 text-right text-emerald-700 font-mono tabular-nums">
                          {detailTotals.totalWeightKg.toLocaleString('en-US', {
                            minimumFractionDigits: 2,
                            maximumFractionDigits: 2
                          })}
                        </td>
                        <td className="p-2.5 text-right font-mono tabular-nums">
                          {detailTotals.totalAmount > 0
                            ? detailTotals.totalAmount.toLocaleString('en-US')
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
