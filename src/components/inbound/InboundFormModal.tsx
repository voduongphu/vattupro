import React, { useState, useEffect, useLayoutEffect, useMemo, useRef, useCallback } from 'react';
import { useAuth } from '../../context/AuthContext';
import { InboundReceipt, InboundItemDetail, Warehouse, MaterialItem } from '../../types/inventory';
import { StorageService } from '../../services/storage';
import { PaginationBar } from '../common/PaginationBar';
import { SmoothInput } from '../common/SmoothInput';
import { ModalGuard, ModalCloseButton, useModal } from '../../context/ModalContext';
import {
  computeInboundHeaderSnapshot,
  areInboundItemsEqual,
  hasFormSnapshotChanged
} from '../../utils/voucherFormDirty';
import {
  applyExcelPasteToInboundItems,
  parseExcelClipboardGrid,
  shouldHandleBulkExcelPaste,
  type InboundPasteField
} from '../../utils/inboundExcelPaste';
import { numberToVietnameseMoneyWords } from '../../utils/vietnameseMoneyWords';
import { getCurrentUserIdentifier } from '../../utils/voucherAudit';
import { formatExcelDate } from '../../services/excelService';
import {
  cleanMaterialCode,
  cleanMaterialText,
  normalizeMaterialNameLookupKey,
  buildNormalizedSearchTerms,
  getCachedCleanLower,
  matchesSearchField,
  normKey,
  normUserKey,
  foldVietnameseAscii,
  roundQty,
  sumInboundItems,
  generateNextInboundVoucherCode,
  resolveEditedInboundVoucherCode,
  voucherCodeHasDatePrecision,
  deriveWarehouseAbbrev,
  collectUsedMaterialCodeKeys,
  createInboundMaterialCodeResolver,
  getAuthorizedWarehouses
} from '../../utils/additiveMerge';
import { generateSequentialMaterialCode } from '../../utils/materialCodeGenerator';
import {
  ArrowDownLeft,
  Plus,
  Search,
  Pencil,
  Trash2,
  Check,
  CheckCircle2,
  AlertCircle,
  RefreshCw,
  PackageSearch,
  Hash,
  ChevronDown,
  X,
  ClipboardPaste,
  Save
} from 'lucide-react';

const FORM_ITEM_PAGE_SIZE = 100;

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

function isBlankCodeNamedRow(item: { materialCode?: string; materialName?: string }): boolean {
  return !(item.materialCode || '').trim() && (item.materialName || '').trim().length > 0;
}

function countBlankCodeNamedRows(
  items: readonly { materialCode?: string; materialName?: string }[]
): number {
  let count = 0;
  for (let i = 0; i < items.length; i++) {
    if (isBlankCodeNamedRow(items[i])) count++;
  }
  return count;
}

function computeInboundLineAmount(item: InboundItemDetail): number {
  const q = roundQty(item.quantity);
  const uPrice = Number(item.unitPrice) || 0;
  return Number(item.totalPrice) > 0 ? Number(item.totalPrice) : q * uPrice;
}

interface InboundItemRowProps {
  item: InboundItemDetail;
  realIdx: number;
  onUpdateField: (rowIdx: number, field: keyof InboundItemDetail, value: any) => void;
  onLiveEdit: (rowId: string, field: keyof InboundItemDetail, value: any) => void;
  onMaterialNameBlur: (rowIdx: number) => void;
  onAutoCode: (rowIdx: number) => void;
  onOpenCatalog: (rowIdx: number) => void;
  onPasteCell: (
    e: React.ClipboardEvent<HTMLInputElement>,
    rowIdx: number,
    field: InboundPasteField
  ) => void;
  onRemove: (rowIdx: number) => void;
}

const InboundItemRow = React.memo<InboundItemRowProps>(
  ({
    item,
    realIdx,
    onUpdateField,
    onLiveEdit,
    onMaterialNameBlur,
    onAutoCode,
    onOpenCatalog,
    onPasteCell,
    onRemove
  }) => {
    const lineTotal =
      Math.round(
        Math.max(0, roundQty(item.quantity)) *
          Math.max(0, Number(item.unitPrice) || 0) *
          100
      ) / 100;

    return (
      <tr className="hover:bg-slate-50/70">
        <td className="p-2 text-center text-slate-500 font-mono">{realIdx + 1}</td>
        <td className="p-2">
          <div className="flex items-center gap-1">
            <SmoothInput
              type="text"
              delayMs={120}
              flushOnBlur
              flushOnEnter
              value={item.materialCode}
              onLiveChange={(val) => onLiveEdit(item.id, 'materialCode', val)}
              onValueChange={(val) => onUpdateField(realIdx, 'materialCode', val)}
              onPaste={(e) => onPasteCell(e, realIdx, 'materialCode')}
              placeholder="Tự tạo theo Kho-Hạng mục"
              className="w-full px-2 py-1 bg-white border border-slate-200 rounded font-mono outline-none text-xs"
            />
            <button
              type="button"
              onClick={() => onAutoCode(realIdx)}
              className="p-1.5 bg-blue-50 hover:bg-blue-100 text-blue-700 border border-blue-200 rounded transition shrink-0"
              title="Tạo mã vật tư theo quy tắc: Mã kho - Hạng mục - STT (4 chữ số)"
            >
              <Hash className="w-3.5 h-3.5" />
            </button>
          </div>
        </td>
        <td className="p-2">
          <div className="flex items-center gap-1">
            <SmoothInput
              type="text"
              delayMs={120}
              flushOnBlur
              flushOnEnter
              value={item.materialName}
              onLiveChange={(val) => onLiveEdit(item.id, 'materialName', val)}
              onValueChange={(val) => onUpdateField(realIdx, 'materialName', val)}
              onBlur={() => onMaterialNameBlur(realIdx)}
              onPaste={(e) => onPasteCell(e, realIdx, 'materialName')}
              placeholder='20"x12m PIPE, API 5L B...'
              className="w-full px-2 py-1 bg-white border border-slate-200 rounded font-medium outline-none text-xs"
            />
            <button
              type="button"
              onClick={() => onOpenCatalog(realIdx)}
              className="p-1.5 bg-slate-100 hover:bg-blue-100 text-slate-600 hover:text-blue-700 border border-slate-200 rounded transition shrink-0"
              title="Chọn vật tư từ Danh mục cho dòng này"
            >
              <PackageSearch className="w-3.5 h-3.5" />
            </button>
          </div>
        </td>
        <td className="p-2">
          <SmoothInput
            type="text"
            delayMs={120}
            flushOnBlur
            flushOnEnter
            value={item.packageNo && item.packageNo !== 'N/A' ? item.packageNo : ''}
            onLiveChange={(val) => onLiveEdit(item.id, 'packageNo', val)}
            onValueChange={(val) => onUpdateField(realIdx, 'packageNo', val)}
            onPaste={(e) => onPasteCell(e, realIdx, 'packageNo')}
            placeholder="PKG-01/15..."
            className="w-full px-2 py-1 bg-white border border-slate-200 rounded font-mono outline-none text-xs"
          />
        </td>
        <td className="p-2">
          <SmoothInput
            type="text"
            delayMs={120}
            flushOnBlur
            flushOnEnter
            value={item.batchCode ?? ''}
            onLiveChange={(val) => onLiveEdit(item.id, 'batchCode', val)}
            onValueChange={(val) => onUpdateField(realIdx, 'batchCode', val)}
            onPaste={(e) => onPasteCell(e, realIdx, 'batchCode')}
            placeholder="183A0108"
            className="w-full px-2 py-1 bg-white border border-slate-200 rounded font-mono outline-none text-xs"
          />
        </td>
        <td className="p-2">
          <SmoothInput
            type="text"
            delayMs={120}
            flushOnBlur
            flushOnEnter
            value={item.drawingNo && item.drawingNo !== 'N/A' ? item.drawingNo : ''}
            onLiveChange={(val) => onLiveEdit(item.id, 'drawingNo', val)}
            onValueChange={(val) => onUpdateField(realIdx, 'drawingNo', val)}
            onPaste={(e) => onPasteCell(e, realIdx, 'drawingNo')}
            placeholder="DWG-..."
            className="w-full px-2 py-1 bg-white border border-slate-200 rounded font-mono outline-none text-xs"
          />
        </td>
        <td className="p-2 text-right">
          <SmoothInput
            type="number"
            min="0"
            step="any"
            delayMs={120}
            flushOnBlur
            flushOnEnter
            value={item.quantity === 0 ? '' : String(item.quantity)}
            placeholder="0"
            onLiveChange={(val) =>
              onLiveEdit(item.id, 'quantity', val === '' ? 0 : roundQty(val))
            }
            onValueChange={(val) =>
              onUpdateField(realIdx, 'quantity', val === '' ? 0 : roundQty(val))
            }
            onPaste={(e) => onPasteCell(e, realIdx, 'quantity')}
            className="w-full px-2 py-1 bg-white border border-slate-200 rounded text-right font-bold outline-none text-xs tabular-nums"
          />
        </td>
        <td className="p-2 text-center">
          <SmoothInput
            type="text"
            delayMs={120}
            flushOnBlur
            flushOnEnter
            value={item.unit}
            onLiveChange={(val) => onLiveEdit(item.id, 'unit', val)}
            onValueChange={(val) => onUpdateField(realIdx, 'unit', val)}
            onPaste={(e) => onPasteCell(e, realIdx, 'unit')}
            placeholder="Ống"
            className="w-full px-2 py-1 bg-white border border-slate-200 rounded text-center outline-none text-xs"
          />
        </td>
        <td className="p-2 text-right">
          <SmoothInput
            type="number"
            min="0"
            step="any"
            delayMs={120}
            flushOnBlur
            flushOnEnter
            value={item.weightKg === 0 ? '' : String(item.weightKg)}
            placeholder="0"
            onLiveChange={(val) =>
              onLiveEdit(item.id, 'weightKg', val === '' ? 0 : Number(val) || 0)
            }
            onValueChange={(val) =>
              onUpdateField(realIdx, 'weightKg', val === '' ? 0 : Number(val) || 0)
            }
            onPaste={(e) => onPasteCell(e, realIdx, 'weightKg')}
            className="w-full px-2 py-1 bg-white border border-slate-200 rounded text-right font-mono font-medium outline-none text-xs tabular-nums"
          />
        </td>
        <td className="p-2 text-right">
          <SmoothInput
            type="number"
            min="0"
            step="any"
            delayMs={120}
            flushOnBlur
            flushOnEnter
            value={!item.unitPrice ? '' : String(item.unitPrice)}
            placeholder="0"
            onLiveChange={(val) =>
              onLiveEdit(item.id, 'unitPrice', val === '' ? 0 : Number(val) || 0)
            }
            onValueChange={(val) =>
              onUpdateField(realIdx, 'unitPrice', val === '' ? 0 : Number(val) || 0)
            }
            onPaste={(e) => onPasteCell(e, realIdx, 'unitPrice')}
            className="w-full px-2 py-1 bg-white border border-slate-200 rounded text-right font-mono outline-none text-xs tabular-nums"
          />
        </td>
        <td className="p-2 text-right font-mono text-slate-700 tabular-nums whitespace-nowrap">
          {lineTotal > 0 ? lineTotal.toLocaleString('vi-VN') : '-'}
        </td>
        <td className="p-2">
          <SmoothInput
            type="text"
            delayMs={120}
            flushOnBlur
            flushOnEnter
            list="inbound-form-location-list"
            value={item.storageLocation ?? ''}
            onLiveChange={(val) => onLiveEdit(item.id, 'storageLocation', val)}
            onValueChange={(val) => onUpdateField(realIdx, 'storageLocation', val)}
            onPaste={(e) => onPasteCell(e, realIdx, 'storageLocation')}
            placeholder="Bãi A / Kệ B2"
            className="w-full px-2 py-1 bg-white border border-slate-200 rounded outline-none text-xs"
          />
        </td>
        <td className="p-2">
          <SmoothInput
            type="text"
            delayMs={120}
            flushOnBlur
            flushOnEnter
            value={item.note ?? item.conditionNote ?? ''}
            onLiveChange={(val) => onLiveEdit(item.id, 'note', val)}
            onValueChange={(val) => onUpdateField(realIdx, 'note', val)}
            onPaste={(e) => onPasteCell(e, realIdx, 'note')}
            placeholder="Ghi chú..."
            className="w-full px-2 py-1 bg-white border border-slate-200 rounded outline-none text-xs"
          />
        </td>
        <td className="p-2 text-center sticky right-0 bg-white/95 backdrop-blur-[2px] z-10 shadow-[-2px_0_4px_rgba(0,0,0,0.06)] border-l border-slate-100">
          <button
            type="button"
            onClick={() => onRemove(realIdx)}
            className="p-1.5 text-rose-600 bg-rose-50 hover:bg-rose-100 border border-rose-200 hover:border-rose-300 rounded-lg transition inline-flex items-center justify-center shadow-xs"
            title={`Xóa dòng vật tư ${realIdx + 1}`}
            aria-label={`Xóa dòng vật tư ${realIdx + 1}`}
          >
            <Trash2 className="w-4 h-4 text-rose-600" />
          </button>
        </td>
      </tr>
    );
  }
);
InboundItemRow.displayName = 'InboundItemRow';

export interface InboundFormModalProps {
  isOpen: boolean;
  editingReceipt: InboundReceipt | null;
  onClose: () => void;
  onSaved?: (receipt: InboundReceipt, mode: 'create' | 'edit') => void;
  onToast?: (message: string, type?: 'success' | 'error') => void;
  modalZIndexClass?: string;
  pickerZIndexClass?: string;
  guardPriority?: number;
}

export const InboundFormModal: React.FC<InboundFormModalProps> = ({
  isOpen,
  editingReceipt,
  onClose,
  onSaved,
  onToast,
  modalZIndexClass = 'z-50',
  pickerZIndexClass = 'z-[60]',
  guardPriority = 50
}) => {
  const { currentUser, isAdmin } = useAuth();
  const { requestClose } = useModal();

  const [receipts, setReceipts] = useState<InboundReceipt[]>([]);
  const [warehouses, setWarehouses] = useState<Warehouse[]>([]);
  const [materials, setMaterials] = useState<MaterialItem[]>([]);

  // Form State (Theo mẫu QN-OPR-PR11-FM05.01 + Logistics)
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
  const [showLogisticsFields, setShowLogisticsFields] = useState(false);

  const lastEditScopeRef = useRef<{
    year: string;
    whId: string;
    date: string;
    origWhId: string;
  } | null>(null);
  const initialEditSupplierRef = useRef<string>('');
  const initialEditManufacturerRef = useRef<string>('');
  const initialEditCategoryRef = useRef<string>('');
  const initialHeaderSnapshotRef = useRef<string | null>(null);
  const initialItemsRef = useRef<InboundItemDetail[]>([]);
  const initialItemByIdRef = useRef<Map<string, InboundItemDetail>>(new Map());
  const dirtyItemIdsRef = useRef<Set<string>>(new Set());
  const structuralItemsDirtyRef = useRef<boolean>(false);
  const [itemsDirty, setItemsDirty] = useState(false);
  const [blankCodeNamedCount, setBlankCodeNamedCount] = useState(0);
  const totalsAccRef = useRef({
    totalQuantity: 0,
    totalWeightKg: 0,
    totalAmount: 0,
    packageCount: 0
  });
  const [formTotals, setFormTotals] = useState({
    totalQuantity: 0,
    totalWeightKg: 0,
    totalAmount: 0,
    packageCount: 0
  });
  const liveHeaderRef = useRef<Record<string, string>>({});
  const liveRowEditsRef = useRef<Map<string, Partial<InboundItemDetail>>>(new Map());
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

  // Trường chọn nhanh & hộp thoại chọn nhiều từ Danh mục vật tư có sẵn
  const [quickCatalogQuery, setQuickCatalogQuery] = useState('');
  const [isQuickCatalogOpen, setIsQuickCatalogOpen] = useState(false);
  const quickCatalogInputWrapRef = useRef<HTMLDivElement | null>(null);
  const quickCatalogDropdownRef = useRef<HTMLDivElement | null>(null);
  const [isCatalogModalOpen, setIsCatalogModalOpen] = useState(false);
  const [catalogTargetRowIdx, setCatalogTargetRowIdx] = useState<number | null>(null);
  const [catalogSearch, setCatalogSearch] = useState('');
  const [catalogCategoryFilter, setCatalogCategoryFilter] = useState('all');
  const [catalogPage, setCatalogPage] = useState(1);
  const [catalogPageSize, setCatalogPageSize] = useState(50);

  const authorizedWarehouses = useMemo(
    () => getAuthorizedWarehouses(warehouses, currentUser),
    [warehouses, currentUser]
  );

  const syncTotalsFromItems = useCallback((items: readonly InboundItemDetail[]) => {
    let totalQty = 0;
    let totalWeight = 0;
    let totalAmt = 0;
    let pkgCount = 0;
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      totalQty += roundQty(it.quantity);
      totalWeight += Number(it.weightKg) || 0;
      totalAmt += computeInboundLineAmount(it);
      if (it.batchCode || it.packageNo) pkgCount++;
    }
    totalsAccRef.current = {
      totalQuantity: totalQty,
      totalWeightKg: totalWeight,
      totalAmount: totalAmt,
      packageCount: pkgCount
    };
    setFormTotals({
      totalQuantity: roundQty(totalQty),
      totalWeightKg: Math.round(totalWeight * 100) / 100,
      totalAmount: Math.round(totalAmt * 100) / 100,
      packageCount: pkgCount
    });
  }, []);

  const applyTotalsDeltaForRow = useCallback(
    (prevRow: InboundItemDetail, nextRow: InboundItemDetail) => {
      const dQty = roundQty(nextRow.quantity) - roundQty(prevRow.quantity);
      const dWeight = (Number(nextRow.weightKg) || 0) - (Number(prevRow.weightKg) || 0);
      const dAmt = computeInboundLineAmount(nextRow) - computeInboundLineAmount(prevRow);
      const hadPkg = Boolean(prevRow.batchCode || prevRow.packageNo);
      const hasPkg = Boolean(nextRow.batchCode || nextRow.packageNo);
      const dPkg = (hasPkg ? 1 : 0) - (hadPkg ? 1 : 0);
      if (dQty === 0 && dWeight === 0 && dAmt === 0 && dPkg === 0) return;

      const acc = totalsAccRef.current;
      acc.totalQuantity += dQty;
      acc.totalWeightKg += dWeight;
      acc.totalAmount += dAmt;
      acc.packageCount += dPkg;
      setFormTotals({
        totalQuantity: roundQty(acc.totalQuantity),
        totalWeightKg: Math.round(acc.totalWeightKg * 100) / 100,
        totalAmount: Math.round(acc.totalAmount * 100) / 100,
        packageCount: acc.packageCount
      });
    },
    []
  );

  const resetItemsBaseline = useCallback(
    (items: InboundItemDetail[]) => {
      initialItemsRef.current = items;
      const byId = new Map<string, InboundItemDetail>();
      for (let i = 0; i < items.length; i++) {
        byId.set(items[i].id, items[i]);
      }
      initialItemByIdRef.current = byId;
      dirtyItemIdsRef.current.clear();
      structuralItemsDirtyRef.current = false;
      liveRowEditsRef.current.clear();
      liveHeaderRef.current = {};
      setItemsDirty(false);
      setBlankCodeNamedCount(countBlankCodeNamedRows(items));
      syncTotalsFromItems(items);
    },
    [syncTotalsFromItems]
  );

  const clearDirtyBaselines = useCallback(() => {
    initialHeaderSnapshotRef.current = null;
    initialItemsRef.current = [];
    initialItemByIdRef.current.clear();
    dirtyItemIdsRef.current.clear();
    structuralItemsDirtyRef.current = false;
    liveRowEditsRef.current.clear();
    liveHeaderRef.current = {};
    setItemsDirty(false);
  }, []);

  const syncItemDirtyForRow = useCallback((nextRow: InboundItemDetail) => {
    if (structuralItemsDirtyRef.current) return;
    const orig = initialItemByIdRef.current.get(nextRow.id);
    if (!orig || !areInboundItemsEqual(orig, nextRow)) {
      dirtyItemIdsRef.current.add(nextRow.id);
    } else {
      dirtyItemIdsRef.current.delete(nextRow.id);
    }
    const nextDirty = dirtyItemIdsRef.current.size > 0;
    setItemsDirty((prev) => (prev !== nextDirty ? nextDirty : prev));
  }, []);

  const recomputeStructuralItemsDirty = useCallback((nextItems: readonly InboundItemDetail[]) => {
    const initial = initialItemsRef.current;
    if (nextItems.length !== initial.length) {
      structuralItemsDirtyRef.current = true;
      setItemsDirty((prev) => (prev ? prev : true));
      return;
    }
    const dirtySet = new Set<string>();
    for (let i = 0; i < nextItems.length; i++) {
      if (nextItems[i].id !== initial[i].id) {
        structuralItemsDirtyRef.current = true;
        setItemsDirty((prev) => (prev ? prev : true));
        return;
      }
      if (!areInboundItemsEqual(initial[i], nextItems[i])) {
        dirtySet.add(nextItems[i].id);
      }
    }
    structuralItemsDirtyRef.current = false;
    dirtyItemIdsRef.current = dirtySet;
    const nextDirty = dirtySet.size > 0;
    setItemsDirty((prev) => (prev !== nextDirty ? nextDirty : prev));
  }, []);

  const syncDerivedForBatchItems = useCallback(
    (nextItems: InboundItemDetail[]) => {
      recomputeStructuralItemsDirty(nextItems);
      setBlankCodeNamedCount(countBlankCodeNamedRows(nextItems));
      syncTotalsFromItems(nextItems);
    },
    [recomputeStructuralItemsDirty, syncTotalsFromItems]
  );

  const handleLiveRowEdit = useCallback(
    (rowId: string, field: keyof InboundItemDetail, value: any) => {
      let patch = liveRowEditsRef.current.get(rowId);
      if (!patch) {
        patch = {};
        liveRowEditsRef.current.set(rowId, patch);
      }
      (patch as Record<string, any>)[field] = value;
    },
    []
  );

  const isClosingAfterSaveRef = useRef(false);

  // Theo dõi thay đổi từ StorageService khi modal đang mở để giữ danh sách tham chiếu luôn mới
  useEffect(() => {
    if (!isOpen) {
      isClosingAfterSaveRef.current = false;
      autoCodedRowIdsRef.current.clear();
      setIsCatalogModalOpen(false);
      setIsQuickCatalogOpen(false);
      setCatalogTargetRowIdx(null);
      setPasteNotice(null);
      if (pasteNoticeTimerRef.current) {
        clearTimeout(pasteNoticeTimerRef.current);
        pasteNoticeTimerRef.current = null;
      }
      return;
    }

    isClosingAfterSaveRef.current = false;
    const syncLists = () => {
      if (isClosingAfterSaveRef.current) return;
      setReceipts(StorageService.getInboundReceipts());
      setWarehouses(StorageService.getWarehouses());
      setMaterials(StorageService.getMaterials());
    };
    syncLists();
    return StorageService.subscribe(syncLists);
  }, [isOpen]);

  useEffect(() => {
    return () => {
      autoCodedRowIdsRef.current.clear();
      if (pasteNoticeTimerRef.current) {
        clearTimeout(pasteNoticeTimerRef.current);
        pasteNoticeTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (!isQuickCatalogOpen) return;
    const handleOutsidePointerDown = (event: MouseEvent | TouchEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (quickCatalogInputWrapRef.current?.contains(target)) return;
      if (quickCatalogDropdownRef.current?.contains(target)) return;
      setIsQuickCatalogOpen(false);
    };
    document.addEventListener('mousedown', handleOutsidePointerDown, true);
    document.addEventListener('touchstart', handleOutsidePointerDown, true);
    return () => {
      document.removeEventListener('mousedown', handleOutsidePointerDown, true);
      document.removeEventListener('touchstart', handleOutsidePointerDown, true);
    };
  }, [isQuickCatalogOpen]);

  // Khởi tạo toàn bộ trường form trước khi trình duyệt paint để tránh nháy/giãn khung hộp thoại
  useLayoutEffect(() => {
    if (!isOpen) return;

    StorageService.syncMaterialsFromReceipts();
    const mats = StorageService.getMaterials();
    const currentReceipts = StorageService.getInboundReceipts();
    const whList = StorageService.getWarehouses();
    const allowedWhList = getAuthorizedWarehouses(whList, currentUser);

    setReceipts(currentReceipts);
    setWarehouses(whList);
    setMaterials(mats);
    autoCodedRowIdsRef.current.clear();
    setIsCatalogModalOpen(false);
    setCatalogTargetRowIdx(null);
    setPasteNotice(null);

    if (!editingReceipt) {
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
      initialEditSupplierRef.current = '';
      initialEditManufacturerRef.current = '';
      initialEditCategoryRef.current = '';

      setIsCodeManuallyEdited(false);
      setSelectedWarehouseId(initialWhId);
      setReceiptDate(todayDate);
      setReceiptCode(generateNextInboundVoucherCode(currentReceipts, todayDate, defaultWh));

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
      setFormShipment('');
      setFormPackingListNo('');
      setFormDriverVehicle('');
      setFormStorageLocation('');
      setShowLogisticsFields(false);

      setFormError('');
      setFormItemSearch('');
      setFormItemPage(1);
      setQuickCatalogQuery('');
      setIsQuickCatalogOpen(false);
      setFormItems(initialItems);
      resetItemsBaseline(initialItems);

      initialHeaderSnapshotRef.current = computeInboundHeaderSnapshot({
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
        formStorageLocation: ''
      });
      return;
    }

    const rcp = editingReceipt;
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
    setIsCodeManuallyEdited(false);
    setReceiptCode(rcp.receiptCode || '');
    setReceiptDate(initialDate);
    setSelectedWarehouseId(initialWhId);

    const savedDept =
      rcp.departmentName && rcp.departmentName !== 'DỰ ÁN LTIA-4.9'
        ? rcp.departmentName
        : '';
    const rawDeliverer = !isPlaceholderMetaValue(rcp.delivererName)
      ? rcp.delivererName || ''
      : !isPlaceholderMetaValue(rcp.supplier)
        ? rcp.supplier || ''
        : '';
    const initialContractNo = rcp.contractNo || '';
    const initialRequestNo = rcp.requestNo || '';
    const initialNotes =
      rcp.notes && !rcp.notes.startsWith('Import thành công ') ? rcp.notes : '';
    const initialInboundType: 'new' | 'return' = rcp.inboundType || 'new';
    const initialAttachedDocs = rcp.attachedDocs || '';

    const rawItems = Array.isArray(rcp.items) ? rcp.items : [];
    const distinctSuppliers = new Set(
      rawItems
        .map((it) => (it.supplier || '').trim())
        .filter((v) => !isPlaceholderMetaValue(v))
    );
    const initialSupplier = !isPlaceholderMetaValue(rcp.supplier)
      ? (rcp.supplier || '').trim()
      : distinctSuppliers.size === 1
        ? Array.from(distinctSuppliers)[0]
        : '';

    const distinctMakers = new Set(
      rawItems
        .map((it) => (it.manufacturer || '').trim())
        .filter((v) => !isPlaceholderMetaValue(v))
    );
    const initialManufacturer = !isPlaceholderMetaValue(rcp.manufacturer)
      ? (rcp.manufacturer || '').trim()
      : distinctMakers.size === 1
        ? Array.from(distinctMakers)[0]
        : '';

    const distinctCategories = new Set(
      rawItems
        .map((it) => (it.category || '').trim())
        .filter((c) => !isPlaceholderCategoryValue(c))
    );
    const initialCategory = !isPlaceholderCategoryValue(rcp.category)
      ? (rcp.category || '').trim()
      : distinctCategories.size === 1
        ? Array.from(distinctCategories)[0]
        : '';

    const initialShipment = !isPlaceholderMetaValue(rcp.shipment) ? rcp.shipment || '' : '';
    const initialPackingListNo = !isPlaceholderMetaValue(rcp.packingListNo)
      ? rcp.packingListNo || ''
      : '';
    const initialDriverVehicle = !isPlaceholderMetaValue(rcp.driverVehicleNo)
      ? rcp.driverVehicleNo || ''
      : '';

    const distinctLocations = new Set(
      rawItems
        .map((it) => (it.storageLocation || '').trim())
        .filter((loc) => !isPlaceholderMetaValue(loc))
    );
    const initialStorageLocation =
      distinctLocations.size === 1 ? Array.from(distinctLocations)[0] : '';

    initialEditSupplierRef.current = initialSupplier;
    initialEditManufacturerRef.current = initialManufacturer;
    initialEditCategoryRef.current = initialCategory;

    const initialItems: InboundItemDetail[] = rawItems.map((it, idx) => {
      const qty = Math.max(0, roundQty(it.quantity));
      const uPrice = Math.max(0, Number(it.unitPrice) || 0);
      const tPrice =
        Number(it.totalPrice) > 0
          ? Math.round(Number(it.totalPrice) * 100) / 100
          : Math.round(qty * uPrice * 100) / 100;
      return {
        ...it,
        id: it.id || `in-edit-${Date.now()}-${idx}`,
        packageNo: it.packageNo && it.packageNo !== 'N/A' ? it.packageNo : '',
        batchCode: it.batchCode && it.batchCode !== 'N/A' ? it.batchCode : '',
        drawingNo: it.drawingNo && it.drawingNo !== 'N/A' ? it.drawingNo : '',
        storageLocation:
          it.storageLocation && it.storageLocation.toUpperCase() !== 'N/A'
            ? it.storageLocation
            : '',
        unitPrice: uPrice,
        totalPrice: tPrice,
        note: it.note ?? it.conditionNote ?? ''
      };
    });

    setFormDepartmentName(savedDept);
    setFormDeliverer(rawDeliverer);
    setFormContractNo(initialContractNo);
    setFormRequestNo(initialRequestNo);
    setFormNotes(initialNotes);
    setFormCategory(initialCategory);
    setFormInboundType(initialInboundType);
    setFormAttachedDocs(initialAttachedDocs);

    setFormSupplier(initialSupplier);
    setFormManufacturer(initialManufacturer);
    setFormShipment(initialShipment);
    setFormPackingListNo(initialPackingListNo);
    setFormDriverVehicle(initialDriverVehicle);
    setFormStorageLocation(initialStorageLocation);
    setShowLogisticsFields(
      Boolean(
        initialSupplier ||
          initialManufacturer ||
          initialShipment ||
          initialPackingListNo ||
          initialDriverVehicle ||
          initialStorageLocation
      )
    );

    setFormError('');
    setFormItemSearch('');
    setFormItemPage(1);
    setQuickCatalogQuery('');
    setIsQuickCatalogOpen(false);
    setFormItems(initialItems);
    resetItemsBaseline(initialItems);

    initialHeaderSnapshotRef.current = computeInboundHeaderSnapshot({
      receiptCode: rcp.receiptCode || '',
      receiptDate: initialDate,
      selectedWarehouseId: initialWhId,
      formDepartmentName: savedDept,
      formDeliverer: rawDeliverer,
      formContractNo: initialContractNo,
      formRequestNo: initialRequestNo,
      formNotes: initialNotes,
      formCategory: initialCategory,
      formInboundType: initialInboundType,
      formAttachedDocs: initialAttachedDocs,
      formSupplier: initialSupplier,
      formManufacturer: initialManufacturer,
      formShipment: initialShipment,
      formPackingListNo: initialPackingListNo,
      formDriverVehicle: initialDriverVehicle,
      formStorageLocation: initialStorageLocation
    });
  }, [isOpen, editingReceipt, currentUser, resetItemsBaseline]);

  const materialMap = useMemo(() => {
    const map = new Map<string, MaterialItem>();
    for (let i = 0; i < materials.length; i++) {
      const codeKey = normKey(materials[i].code);
      if (codeKey) map.set(codeKey, materials[i]);
    }
    return map;
  }, [materials]);

  const materialNameMap = useMemo(() => {
    const map = new Map<string, MaterialItem>();
    for (let i = 0; i < materials.length; i++) {
      const key = normalizeMaterialNameLookupKey(materials[i].name);
      if (key && !map.has(key)) {
        map.set(key, materials[i]);
      }
    }
    return map;
  }, [materials]);

  const materialMapRef = useRef(materialMap);
  materialMapRef.current = materialMap;
  const materialNameMapRef = useRef(materialNameMap);
  materialNameMapRef.current = materialNameMap;
  const warehousesRef = useRef(warehouses);
  warehousesRef.current = warehouses;
  const authorizedWarehousesRef = useRef(authorizedWarehouses);
  authorizedWarehousesRef.current = authorizedWarehouses;
  const isAdminRef = useRef(isAdmin);
  isAdminRef.current = isAdmin;
  const selectedWarehouseIdRef = useRef(selectedWarehouseId);
  selectedWarehouseIdRef.current = selectedWarehouseId;
  const formCategoryRef = useRef(formCategory);
  formCategoryRef.current = formCategory;
  const receiptsRef = useRef(receipts);
  receiptsRef.current = receipts;

  // Tự động nhảy sang số phiếu kế tiếp theo Kho đang chọn & Ngày/Tháng/Năm lập phiếu
  useEffect(() => {
    if (!isOpen || isCodeManuallyEdited) return;
    const normDate = formatExcelDate(receiptDate) || receiptDate;
    const parsedYear = parseInt((normDate || '').slice(0, 4), 10);
    if (!normDate || isNaN(parsedYear) || parsedYear < 1990 || parsedYear > 2099) return;

    const activeWhList = isAdmin ? warehouses : authorizedWarehouses;
    const targetWh = activeWhList.find((w) => w.id === selectedWarehouseId) || activeWhList[0];
    const curYear = String(parsedYear);
    const curWhId = targetWh?.id || selectedWarehouseId || '';

    if (!editingReceipt) {
      const nextCode = generateNextInboundVoucherCode(receipts, normDate, targetWh);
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
    isOpen,
    editingReceipt,
    isCodeManuallyEdited,
    receiptDate
  ]);

  const currentHeaderSnapshot = useMemo(() => {
    if (!isOpen) return '';
    return computeInboundHeaderSnapshot({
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
      formStorageLocation
    });
  }, [
    isOpen,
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
    formStorageLocation
  ]);

  const hasLiveUnsavedChanges = () => {
    if (!isOpen) return false;
    if (itemsDirty || liveRowEditsRef.current.size > 0) return true;
    const live = liveHeaderRef.current;
    const liveSnap = computeInboundHeaderSnapshot({
      receiptCode:
        editingReceipt || isCodeManuallyEdited
          ? live.receiptCode ?? receiptCode
          : '',
      receiptDate,
      selectedWarehouseId,
      formDepartmentName: live.formDepartmentName ?? formDepartmentName,
      formDeliverer: live.formDeliverer ?? formDeliverer,
      formContractNo: live.formContractNo ?? formContractNo,
      formRequestNo: live.formRequestNo ?? formRequestNo,
      formNotes: live.formNotes ?? formNotes,
      formCategory: live.formCategory ?? formCategory,
      formInboundType,
      formAttachedDocs: live.formAttachedDocs ?? formAttachedDocs,
      formSupplier: live.formSupplier ?? formSupplier,
      formManufacturer: live.formManufacturer ?? formManufacturer,
      formShipment: live.formShipment ?? formShipment,
      formPackingListNo: live.formPackingListNo ?? formPackingListNo,
      formDriverVehicle: live.formDriverVehicle ?? formDriverVehicle,
      formStorageLocation: live.formStorageLocation ?? formStorageLocation
    });
    return hasFormSnapshotChanged(initialHeaderSnapshotRef.current, liveSnap);
  };

  const isFormDirty = useMemo(
    () =>
      isOpen &&
      (itemsDirty ||
        hasFormSnapshotChanged(initialHeaderSnapshotRef.current, currentHeaderSnapshot)),
    [isOpen, itemsDirty, currentHeaderSnapshot]
  );

  const closeFormModalImmediately = () => {
    clearDirtyBaselines();
    onClose();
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
    if (isFormDirty || hasLiveUnsavedChanges()) {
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

  const availableCategories = useMemo(() => {
    const set = new Set<string>();
    for (let i = 0; i < materials.length; i++) {
      const c = (materials[i].category || '').trim();
      if (!isPlaceholderCategoryValue(c)) set.add(c);
    }
    for (let i = 0; i < receipts.length; i++) {
      const rCat = (receipts[i].category || '').trim();
      if (!isPlaceholderCategoryValue(rCat)) set.add(rCat);
      const items = receipts[i].items || [];
      for (let j = 0; j < items.length; j++) {
        const c = (items[j]?.category || '').trim();
        if (!isPlaceholderCategoryValue(c)) set.add(c);
      }
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b, 'vi')).slice(0, 200);
  }, [materials, receipts]);

  const logisticsSuggestions = useMemo(() => {
    if (!isOpen) {
      return {
        suppliers: [] as string[],
        deliverers: [] as string[],
        manufacturers: [] as string[],
        storageLocations: [] as string[],
        packingLists: [] as string[],
        shipments: [] as string[],
        vehicles: [] as string[]
      };
    }
    const suppliersMap = new Map<string, string>();
    const deliverersMap = new Map<string, string>();
    const manufacturersMap = new Map<string, string>();
    const locationsMap = new Map<string, string>();
    const packingListsMap = new Map<string, string>();
    const shipmentsMap = new Map<string, string>();
    const vehiclesMap = new Map<string, string>();

    const addMeta = (target: Map<string, string>, raw: string | undefined | null) => {
      const val = (raw || '').trim();
      if (isPlaceholderMetaValue(val)) return;
      const key = val.toLowerCase();
      if (!target.has(key)) target.set(key, val);
    };

    const addLocations = (raw: string | undefined | null) => {
      const text = (raw || '').trim();
      if (!text) return;
      const parts = text.split(/\s*\|\s*/);
      for (let k = 0; k < parts.length; k++) {
        const part = parts[k].trim();
        if (isPlaceholderMetaValue(part)) continue;
        const key = part.toLowerCase();
        if (!locationsMap.has(key)) locationsMap.set(key, part);
      }
    };

    for (let i = 0; i < materials.length; i++) {
      const m = materials[i];
      addMeta(suppliersMap, m.supplier);
      addMeta(deliverersMap, m.supplier);
      addMeta(manufacturersMap, m.manufacturer);
      addMeta(packingListsMap, m.packingListNo);
      addMeta(shipmentsMap, m.shipment);
    }

    for (let i = 0; i < receipts.length; i++) {
      const r = receipts[i];
      addMeta(suppliersMap, r.supplier);
      addMeta(deliverersMap, r.delivererName);
      addMeta(deliverersMap, r.supplier);
      addMeta(manufacturersMap, r.manufacturer);
      addMeta(packingListsMap, r.packingListNo);
      addMeta(shipmentsMap, r.shipment);
      addMeta(vehiclesMap, r.driverVehicleNo);

      const items = r.items || [];
      for (let j = 0; j < items.length; j++) {
        const it = items[j];
        if (!it) continue;
        addMeta(suppliersMap, it.supplier);
        addMeta(deliverersMap, it.supplier);
        addMeta(manufacturersMap, it.manufacturer);
        addMeta(packingListsMap, it.packingListNo);
        addMeta(shipmentsMap, it.shipment);
        addLocations(it.storageLocation);
      }
    }

    const toSortedList = (map: Map<string, string>) =>
      Array.from(map.values())
        .sort((a, b) => a.localeCompare(b, 'vi'))
        .slice(0, 200);

    return {
      suppliers: toSortedList(suppliersMap),
      deliverers: toSortedList(deliverersMap),
      manufacturers: toSortedList(manufacturersMap),
      storageLocations: toSortedList(locationsMap),
      packingLists: toSortedList(packingListsMap),
      shipments: toSortedList(shipmentsMap),
      vehicles: toSortedList(vehiclesMap)
    };
  }, [isOpen, materials, receipts]);

  const handleApplyStorageLocationToAll = () => {
    const loc = (liveHeaderRef.current.formStorageLocation ?? formStorageLocation).trim();
    if (!loc) {
      showPasteNotice('Vui lòng nhập hoặc chọn Vị trí lưu kho trước khi áp dụng cho tất cả dòng.');
      return;
    }
    const prev = formItemsRef.current;
    if (prev.length === 0) return;
    const next = prev.map((it) => ({ ...it, storageLocation: loc }));
    setFormItems(next);
    recomputeStructuralItemsDirty(next);
    showPasteNotice(
      `Đã áp dụng vị trí lưu kho "${loc}" cho toàn bộ ${next.length.toLocaleString('vi-VN')} dòng vật tư.`
    );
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
      inbounds: receipts,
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
    if (!isOpen || autoCodedRowIdsRef.current.size === 0) return;
    const autoIds = autoCodedRowIdsRef.current;
    const prev = formItemsRef.current;
    const hasAnyAutoRow = prev.some((it) => autoIds.has(it.id) && it.materialName.trim().length > 0);
    if (!hasAnyAutoRow) return;

    const wh = getActiveFormWarehouse();
    const headerCat = formCategory.trim();
    const usedCodes = collectAllUsedCodesForForm(prev, autoIds);
    const nameToCode = new Map<string, string>();
    for (const row of prev) {
      if (autoIds.has(row.id)) continue;
      const nKey = normalizeMaterialNameLookupKey(row.materialName);
      const cVal = cleanMaterialCode(row.materialCode);
      if (nKey && cVal && !nameToCode.has(nKey)) {
        nameToCode.set(nKey, cVal);
      }
    }

    let changed = false;
    const next = prev.map((it) => {
      if (!autoIds.has(it.id)) return it;
      const cleanName = cleanMaterialText(it.materialName);
      if (!cleanName) return it;

      const nameKey = normalizeMaterialNameLookupKey(cleanName);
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

    if (changed) {
      setFormItems(next);
      syncDerivedForBatchItems(next);
    }
  }, [selectedWarehouseId, formCategory, isOpen, syncDerivedForBatchItems]);

  const createBlankInboundItem = (idxOffset = 0): InboundItemDetail => ({
    id: `in-item-${Date.now()}-${idxOffset}-${Math.random().toString(36).substring(2, 6)}`,
    materialCode: '',
    materialName: '',
    unit: 'Ống',
    batchCode: '',
    packingListNo: formPackingListNo.trim(),
    shipment: formShipment.trim(),
    packageNo: '',
    packageName: '',
    category: formCategory.trim(),
    drawingNo: '',
    manufacturer: formManufacturer.trim(),
    supplier: formSupplier.trim(),
    weightKg: 0,
    quantity: 1,
    unitPrice: 0,
    totalPrice: 0,
    storageLocation: formStorageLocation.trim(),
    conditionNote: '',
    note: ''
  });

  const buildInboundItemFromCatalog = (mat: MaterialItem, idxOffset = 0): InboundItemDetail => {
    const qty = 1;
    const weight =
      mat.unitWeightKg && mat.unitWeightKg > 0
        ? Math.round(mat.unitWeightKg * qty * 100) / 100
        : 0;
    const pkgNo = mat.packageNo && mat.packageNo !== 'N/A' ? mat.packageNo : '';
    return {
      id: `in-item-${Date.now()}-${idxOffset}-${Math.random().toString(36).substring(2, 6)}`,
      materialCode: mat.code,
      materialName: mat.name,
      unit: mat.unit || 'Ống',
      batchCode: '',
      packingListNo:
        formPackingListNo.trim() ||
        (mat.packingListNo && mat.packingListNo !== 'N/A' ? mat.packingListNo : ''),
      shipment:
        formShipment.trim() ||
        (mat.shipment && mat.shipment !== 'N/A' ? mat.shipment : ''),
      packageNo: pkgNo,
      packageName: pkgNo ? `Kiện ${pkgNo}` : '',
      category:
        formCategory.trim() ||
        (mat.category && !isPlaceholderCategoryValue(mat.category) ? mat.category : ''),
      drawingNo: mat.drawingNo && mat.drawingNo !== 'N/A' ? mat.drawingNo : '',
      manufacturer:
        formManufacturer.trim() ||
        (mat.manufacturer && !isPlaceholderMetaValue(mat.manufacturer) ? mat.manufacturer : ''),
      supplier:
        formSupplier.trim() ||
        (mat.supplier && !isPlaceholderMetaValue(mat.supplier) ? mat.supplier : ''),
      weightKg: weight,
      quantity: qty,
      unitPrice: 0,
      totalPrice: 0,
      storageLocation: formStorageLocation.trim(),
      conditionNote: '',
      note: ''
    };
  };

  const addItemRow = () => {
    setFormItemSearch('');
    const prev = formItemsRef.current;
    const next = [...prev, createBlankInboundItem(prev.length)];
    setFormItems(next);
    setFormItemPage(Math.max(1, Math.ceil(next.length / FORM_ITEM_PAGE_SIZE)));
    syncDerivedForBatchItems(next);
  };

  const removeItemRow = useCallback(
    (idx: number) => {
      const prev = formItemsRef.current;
      const removed = prev[idx];
      if (!removed) return;
      autoCodedRowIdsRef.current.delete(removed.id);
      liveRowEditsRef.current.delete(removed.id);
      const next = prev.filter((_, i) => i !== idx);
      setFormItems(next);
      syncDerivedForBatchItems(next);
    },
    [syncDerivedForBatchItems]
  );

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

  const generateCodeForRowById = useCallback(
    (rowId: string, options?: { forceNew?: boolean }) => {
      const snapshot = formItemsRef.current;
      const rowIdx = snapshot.findIndex((it) => it.id === rowId);
      if (rowIdx === -1) return;
      const targetRow = snapshot[rowIdx];

      const applyCodeToRow = (nextCode: string) => {
        const copy = [...snapshot];
        const nextRow = { ...targetRow, materialCode: nextCode };
        copy[rowIdx] = nextRow;
        setFormItems(copy);
        syncItemDirtyForRow(nextRow);
        const delta =
          (isBlankCodeNamedRow(nextRow) ? 1 : 0) - (isBlankCodeNamedRow(targetRow) ? 1 : 0);
        if (delta !== 0) {
          setBlankCodeNamedCount((c) => Math.max(0, c + delta));
        }
      };

      const cleanName = cleanMaterialText(targetRow.materialName);
      const nameKey = normalizeMaterialNameLookupKey(cleanName);

      if (!options?.forceNew && nameKey) {
        const catalogMatch = materialNameMapRef.current.get(nameKey);
        if (catalogMatch?.code) {
          applyCodeToRow(catalogMatch.code);
          autoCodedRowIdsRef.current.delete(rowId);
          return;
        }

        const sameNameRow = snapshot.find(
          (it) =>
            it.id !== rowId &&
            cleanMaterialCode(it.materialCode).length > 0 &&
            normalizeMaterialNameLookupKey(it.materialName) === nameKey
        );
        if (sameNameRow) {
          applyCodeToRow(cleanMaterialCode(sameNameRow.materialCode));
          autoCodedRowIdsRef.current.add(rowId);
          setFormError('');
          return;
        }
      }

      const usedCodes = collectUsedMaterialCodeKeys({
        materials: StorageService.getMaterials(),
        inbounds: receiptsRef.current,
        outbounds: StorageService.getOutboundReceipts(),
        osd: StorageService.getOsdReceipts(),
        extraCodes: snapshot
          .filter((it) => it.id !== rowId)
          .map((it) => it.materialCode)
      });
      const activeWhList = isAdminRef.current
        ? warehousesRef.current
        : authorizedWarehousesRef.current;
      const wh =
        activeWhList.find((w) => w.id === selectedWarehouseIdRef.current) ||
        warehousesRef.current.find((w) => w.id === selectedWarehouseIdRef.current) ||
        activeWhList[0] ||
        warehousesRef.current[0];
      const effectiveCategory =
        (targetRow.category || '').trim() || formCategoryRef.current.trim();
      const generatedCode = generateSequentialMaterialCode({
        usedCodes,
        warehouse: wh,
        category: effectiveCategory
      });

      applyCodeToRow(generatedCode);
      autoCodedRowIdsRef.current.add(rowId);
      setFormError('');
    },
    [syncItemDirtyForRow]
  );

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
      const nKey = normalizeMaterialNameLookupKey(row.materialName);
      const cVal = cleanMaterialCode(row.materialCode);
      if (nKey && cVal && !sameNameCodes.has(nKey)) {
        sameNameCodes.set(nKey, cVal);
      }
    }

    const resolvedById = new Map<string, string>();
    let newlyGeneratedCount = 0;

    for (const row of targets) {
      const nameKey = normalizeMaterialNameLookupKey(row.materialName);
      const catMatch = materialNameMap.get(nameKey);
      if (catMatch?.code) {
        resolvedById.set(row.id, catMatch.code);
        usedCodes.add(normKey(catMatch.code));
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
      const next = sourceItems.map((it) => {
        const generated = resolvedById.get(it.id);
        if (!generated || it.materialCode.trim()) return it;
        return { ...it, materialCode: generated };
      });
      setFormItems(next);
      recomputeStructuralItemsDirty(next);
      setBlankCodeNamedCount(countBlankCodeNamedRows(next));
      setFormError('');
      if (newlyGeneratedCount > 0 && !options?.silentIfNone) {
        showPasteNotice(
          `Đã tự động tạo mã vật tư (Kho-Hạng mục-STT) cho ${newlyGeneratedCount.toLocaleString('vi-VN')} dòng vật tư.`
        );
      }
    }

    return resolvedById;
  };

  const handleAutoGenerateRowMaterialCode = useCallback(
    (rowIdx: number) => {
      const row = formItemsRef.current[rowIdx];
      if (!row) return;
      generateCodeForRowById(row.id, { forceNew: true });
    },
    [generateCodeForRowById]
  );

  const updateItemRow = useCallback(
    (idx: number, field: keyof InboundItemDetail, val: any) => {
      const prev = formItemsRef.current;
      const prevRow = prev[idx];
      if (!prevRow) return;

      const livePatch = liveRowEditsRef.current.get(prevRow.id);
      if (livePatch && field in livePatch) {
        delete (livePatch as Record<string, any>)[field];
        if (Object.keys(livePatch).length === 0) {
          liveRowEditsRef.current.delete(prevRow.id);
        }
      }

      const nextRow: InboundItemDetail = { ...prevRow, [field]: val };
      const curMaterialMap = materialMapRef.current;
      const curMaterialNameMap = materialNameMapRef.current;

      if (field === 'materialCode') {
        const nextCode = cleanMaterialCode(String(val || ''));
        if (nextCode) {
          autoCodedRowIdsRef.current.delete(prevRow.id);
        }
        const found = curMaterialMap.get(normKey(nextCode));
        if (found) {
          nextRow.materialName = found.name;
          nextRow.unit = found.unit || nextRow.unit;
          if (found.category && !isPlaceholderCategoryValue(found.category)) {
            nextRow.category = found.category;
          }
          if (found.drawingNo && found.drawingNo !== 'N/A') nextRow.drawingNo = found.drawingNo;
          if (found.manufacturer && found.manufacturer !== 'N/A') {
            nextRow.manufacturer = found.manufacturer;
          }
          if (found.supplier && found.supplier !== 'N/A') nextRow.supplier = found.supplier;
          if (found.packageNo && found.packageNo !== 'N/A' && !nextRow.packageNo) {
            nextRow.packageNo = found.packageNo;
            nextRow.packageName = `Kiện ${found.packageNo}`;
          }
          if (found.unitWeightKg && nextRow.quantity) {
            nextRow.weightKg =
              Math.round(found.unitWeightKg * roundQty(nextRow.quantity) * 100) / 100;
          }
        }
      }

      if (field === 'materialName') {
        const nextName = String(val || '');
        const cleanName = cleanMaterialText(nextName);
        const canAutoFillCode =
          !prevRow.materialCode.trim() || autoCodedRowIdsRef.current.has(prevRow.id);

        if (canAutoFillCode) {
          const nameKey = normalizeMaterialNameLookupKey(cleanName);
          const catByName = nameKey ? curMaterialNameMap.get(nameKey) : undefined;

          if (catByName) {
            nextRow.materialCode = catByName.code;
            if (!nextRow.unit.trim() && catByName.unit) nextRow.unit = catByName.unit;
            if (catByName.packageNo && catByName.packageNo !== 'N/A' && !nextRow.packageNo) {
              nextRow.packageNo = catByName.packageNo;
              nextRow.packageName = `Kiện ${catByName.packageNo}`;
            }
            if (catByName.drawingNo && catByName.drawingNo !== 'N/A' && !nextRow.drawingNo) {
              nextRow.drawingNo = catByName.drawingNo;
            }
            autoCodedRowIdsRef.current.delete(prevRow.id);
          } else if (!cleanName && autoCodedRowIdsRef.current.has(prevRow.id)) {
            nextRow.materialCode = '';
            autoCodedRowIdsRef.current.delete(prevRow.id);
          }
          // Tra cứu trùng tên trong phiếu / sinh mã tự động sẽ chạy khi rời ô (onBlur)
          // để tránh quét 50.000 dòng trong mỗi nhịp gõ phím.
        }
      }

      if (field === 'packageNo') {
        const nextPkg = String(val || '').trim();
        nextRow.packageName = nextPkg ? `Kiện ${nextPkg}` : '';
      }

      if (field === 'quantity') {
        const nextQty = Math.max(0, roundQty(val));
        const prevQty = roundQty(prevRow.quantity);
        const currW = Number(prevRow.weightKg) || 0;
        const found = curMaterialMap.get(normKey(nextRow.materialCode));
        if (found && found.unitWeightKg && found.unitWeightKg > 0) {
          const prevAutoW = Math.round(found.unitWeightKg * prevQty * 100) / 100;
          if (currW === 0 || Math.abs(currW - prevAutoW) < 0.05) {
            nextRow.weightKg = Math.round(found.unitWeightKg * nextQty * 100) / 100;
          }
        }
      }

      if (field === 'quantity' || field === 'unitPrice') {
        const qty = Math.max(0, roundQty(nextRow.quantity));
        const uPrice = Math.max(0, Number(nextRow.unitPrice) || 0);
        nextRow.totalPrice = Math.round(qty * uPrice * 100) / 100;
      }

      const copy = [...prev];
      copy[idx] = nextRow;
      setFormItems(copy);
      syncItemDirtyForRow(nextRow);

      const blankDelta =
        (isBlankCodeNamedRow(nextRow) ? 1 : 0) - (isBlankCodeNamedRow(prevRow) ? 1 : 0);
      if (blankDelta !== 0) {
        setBlankCodeNamedCount((c) => Math.max(0, c + blankDelta));
      }

      if (
        field === 'quantity' ||
        field === 'weightKg' ||
        field === 'unitPrice' ||
        field === 'totalPrice' ||
        field === 'batchCode' ||
        field === 'packageNo' ||
        field === 'materialCode'
      ) {
        applyTotalsDeltaForRow(prevRow, nextRow);
      }
    },
    [syncItemDirtyForRow, applyTotalsDeltaForRow]
  );

  const handleMaterialNameBlur = useCallback(
    (idx: number) => {
      const snapshot = formItemsRef.current;
      const row = snapshot[idx];
      if (!row) return;
      const cleanName = cleanMaterialText(row.materialName);
      if (!cleanName) return;
      const canAutoFillCode =
        !row.materialCode.trim() || autoCodedRowIdsRef.current.has(row.id);
      if (!canAutoFillCode) return;

      const nameKey = normalizeMaterialNameLookupKey(cleanName);
      if (!nameKey || materialNameMapRef.current.has(nameKey)) return;

      const sameNameRow = snapshot.find(
        (other, otherIdx) =>
          otherIdx !== idx &&
          cleanMaterialCode(other.materialCode).length > 0 &&
          normalizeMaterialNameLookupKey(other.materialName) === nameKey
      );
      if (sameNameRow) {
        const nextCode = cleanMaterialCode(sameNameRow.materialCode);
        if (nextCode === row.materialCode) return;
        const copy = [...snapshot];
        const nextRow = { ...row, materialCode: nextCode };
        copy[idx] = nextRow;
        autoCodedRowIdsRef.current.add(row.id);
        setFormItems(copy);
        syncItemDirtyForRow(nextRow);
        const blankDelta =
          (isBlankCodeNamedRow(nextRow) ? 1 : 0) - (isBlankCodeNamedRow(row) ? 1 : 0);
        if (blankDelta !== 0) {
          setBlankCodeNamedCount((c) => Math.max(0, c + blankDelta));
        }
        return;
      }

      if (!row.materialCode.trim()) {
        const usedCodes = collectUsedMaterialCodeKeys({
          materials: StorageService.getMaterials(),
          inbounds: receiptsRef.current,
          outbounds: StorageService.getOutboundReceipts(),
          osd: StorageService.getOsdReceipts(),
          extraCodes: snapshot
            .filter((it) => it.id !== row.id)
            .map((it) => it.materialCode)
        });
        const activeWhList = isAdminRef.current
          ? warehousesRef.current
          : authorizedWarehousesRef.current;
        const wh =
          activeWhList.find((w) => w.id === selectedWarehouseIdRef.current) ||
          warehousesRef.current.find((w) => w.id === selectedWarehouseIdRef.current) ||
          activeWhList[0] ||
          warehousesRef.current[0];
        const effCat = (row.category || '').trim() || formCategoryRef.current.trim();
        const generatedCode = generateSequentialMaterialCode({
          usedCodes,
          warehouse: wh,
          category: effCat
        });
        const copy = [...snapshot];
        const nextRow = { ...row, materialCode: generatedCode };
        copy[idx] = nextRow;
        autoCodedRowIdsRef.current.add(row.id);
        setFormItems(copy);
        syncItemDirtyForRow(nextRow);
        const blankDelta =
          (isBlankCodeNamedRow(nextRow) ? 1 : 0) - (isBlankCodeNamedRow(row) ? 1 : 0);
        if (blankDelta !== 0) {
          setBlankCodeNamedCount((c) => Math.max(0, c + blankDelta));
        }
      }
    },
    [syncItemDirtyForRow]
  );

  const handleOpenCatalogForRow = useCallback((rowIdx: number) => {
    setCatalogTargetRowIdx(rowIdx);
    setCatalogSearch('');
    setCatalogCategoryFilter('all');
    setCatalogPage(1);
    setIsCatalogModalOpen(true);
  }, []);

  const applyCatalogMaterialToTargetOrAppend = (mat: MaterialItem, closeModalAfter = false) => {
    const prev = formItemsRef.current;
    if (catalogTargetRowIdx !== null && prev[catalogTargetRowIdx]) {
      const targetRow = prev[catalogTargetRowIdx];
      autoCodedRowIdsRef.current.delete(targetRow.id);
      const qty = Math.max(0, roundQty(targetRow.quantity || 1));
      const uPrice = Math.max(0, Number(targetRow.unitPrice) || 0);
      const autoW =
        mat.unitWeightKg && mat.unitWeightKg > 0
          ? Math.round(mat.unitWeightKg * qty * 100) / 100
          : targetRow.weightKg;
      const pkgNo =
        targetRow.packageNo ||
        (mat.packageNo && mat.packageNo !== 'N/A' ? mat.packageNo : '');
      const nextRow: InboundItemDetail = {
        ...targetRow,
        materialCode: mat.code,
        materialName: mat.name,
        unit: mat.unit || targetRow.unit || 'Ống',
        packageNo: pkgNo,
        packageName: pkgNo ? `Kiện ${pkgNo}` : targetRow.packageName,
        drawingNo:
          targetRow.drawingNo ||
          (mat.drawingNo && mat.drawingNo !== 'N/A' ? mat.drawingNo : ''),
        category:
          targetRow.category ||
          (mat.category && !isPlaceholderCategoryValue(mat.category) ? mat.category : ''),
        manufacturer:
          targetRow.manufacturer ||
          (mat.manufacturer && !isPlaceholderMetaValue(mat.manufacturer)
            ? mat.manufacturer
            : ''),
        supplier:
          targetRow.supplier ||
          (mat.supplier && !isPlaceholderMetaValue(mat.supplier) ? mat.supplier : ''),
        weightKg: autoW,
        totalPrice: Math.round(qty * uPrice * 100) / 100
      };
      const copy = [...prev];
      copy[catalogTargetRowIdx] = nextRow;
      setFormItems(copy);
      syncItemDirtyForRow(nextRow);
      applyTotalsDeltaForRow(targetRow, nextRow);
      const blankDelta =
        (isBlankCodeNamedRow(nextRow) ? 1 : 0) - (isBlankCodeNamedRow(targetRow) ? 1 : 0);
      if (blankDelta !== 0) {
        setBlankCodeNamedCount((c) => Math.max(0, c + blankDelta));
      }
      setFormError('');
      setCatalogTargetRowIdx(null);
      setIsCatalogModalOpen(false);
      onToast?.(`Đã cập nhật vật tư "${mat.code} - ${mat.name}" vào dòng #${catalogTargetRowIdx + 1}.`);
      return;
    }

    setFormItemSearch('');
    const singleBlank =
      prev.length === 1 && !prev[0].materialCode.trim() && !prev[0].materialName.trim();
    const nextItem = buildInboundItemFromCatalog(mat, prev.length);
    const next = singleBlank ? [{ ...nextItem, id: prev[0].id }] : [...prev, nextItem];
    setFormItems(next);
    setFormItemPage(Math.max(1, Math.ceil(next.length / FORM_ITEM_PAGE_SIZE)));
    syncDerivedForBatchItems(next);
    setFormError('');
    setQuickCatalogQuery('');
    setIsQuickCatalogOpen(false);
    if (closeModalAfter) {
      setIsCatalogModalOpen(false);
    }
    onToast?.(`Đã thêm "${mat.code} - ${mat.name}" vào phiếu nhập kho!`);
  };

  const executeExcelPasteAt = useCallback(
    (
      rawText: string,
      startRowIndex: number,
      startField: InboundPasteField
    ): boolean => {
      if (!shouldHandleBulkExcelPaste(rawText)) return false;
      const grid = parseExcelClipboardGrid(rawText);
      if (grid.length === 0) return false;

      const curMaterialMap = materialMapRef.current;
      const curMaterialNameMap = materialNameMapRef.current;

      const result = applyExcelPasteToInboundItems({
        existingItems: formItemsRef.current,
        startRowIndex,
        startField,
        grid,
        createBlankRow: (idxOffset) => ({
          id: `in-item-${Date.now()}-${idxOffset}-${Math.random().toString(36).substring(2, 6)}`,
          materialCode: '',
          materialName: '',
          unit: 'Ống',
          batchCode: '',
          packingListNo: (liveHeaderRef.current.formPackingListNo ?? formPackingListNo).trim(),
          shipment: (liveHeaderRef.current.formShipment ?? formShipment).trim(),
          packageNo: '',
          packageName: '',
          category: (liveHeaderRef.current.formCategory ?? formCategory).trim(),
          drawingNo: '',
          manufacturer: (liveHeaderRef.current.formManufacturer ?? formManufacturer).trim(),
          supplier: (liveHeaderRef.current.formSupplier ?? formSupplier).trim(),
          weightKg: 0,
          quantity: 1,
          unitPrice: 0,
          totalPrice: 0,
          storageLocation: (liveHeaderRef.current.formStorageLocation ?? formStorageLocation).trim(),
          conditionNote: '',
          note: ''
        }),
        findMaterialByCode: (code) => curMaterialMap.get(normKey(code)),
        findMaterialByName: (name) =>
          curMaterialNameMap.get(normalizeMaterialNameLookupKey(name))
      });

      if (result.pastedRowCount === 0) return false;

      setFormItems(result.items);
      syncDerivedForBatchItems(result.items);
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

      const blankCodePastedCount = countBlankCodeNamedRows(result.items);
      if (blankCodePastedCount > 0) {
        generateCodesForBlankRows(result.items, { silentIfNone: true });
        details.push(`tự tạo mã cho ${blankCodePastedCount.toLocaleString('vi-VN')} vật tư mới`);
      }

      const suffix = details.length > 0 ? ` (${details.join(' · ')})` : '';
      showPasteNotice(
        `Đã dán ${result.pastedRowCount.toLocaleString('vi-VN')} dòng từ Excel${suffix}.`
      );
      return true;
    },
    [
      formPackingListNo,
      formShipment,
      formCategory,
      formManufacturer,
      formSupplier,
      formStorageLocation,
      formItemSearch,
      syncDerivedForBatchItems
    ]
  );

  const handleItemCellPaste = useCallback(
    (
      e: React.ClipboardEvent<HTMLInputElement>,
      realIdx: number,
      field: InboundPasteField
    ) => {
      const rawText = e.clipboardData?.getData('text/plain') || '';
      if (!shouldHandleBulkExcelPaste(rawText)) return;
      e.preventDefault();
      executeExcelPasteAt(rawText, realIdx, field);
    },
    [executeExcelPasteAt]
  );

  const handleQuickCatalogPaste = (e: React.ClipboardEvent<HTMLInputElement>) => {
    const rawText = e.clipboardData?.getData('text/plain') || '';
    if (!shouldHandleBulkExcelPaste(rawText)) return;
    const grid = parseExcelClipboardGrid(rawText);
    if (grid.length === 0) return;
    e.preventDefault();

    const firstColValues = grid.map((r) => (r[0] || '').trim()).filter(Boolean);
    const hasMultiCol = grid.some((r) => r.length > 1);
    const matchedCodeHits = firstColValues.filter((v) =>
      materialMap.has(normKey(v))
    ).length;
    const matchedNameHits = firstColValues.filter((v) =>
      materialNameMap.has(normalizeMaterialNameLookupKey(v))
    ).length;

    let inferredField: InboundPasteField = 'materialCode';
    if (!hasMultiCol) {
      if (matchedNameHits > matchedCodeHits) {
        inferredField = 'materialName';
      } else if (matchedCodeHits === 0 && matchedNameHits === 0) {
        const looksLikeNames = firstColValues.some((v) => v.includes(' '));
        inferredField = looksLikeNames ? 'materialName' : 'materialCode';
      }
    }

    const firstBlankIdx = formItems.findIndex(
      (it) => !it.materialCode.trim() && !it.materialName.trim()
    );
    const targetStartIdx = firstBlankIdx >= 0 ? firstBlankIdx : formItems.length;

    if (executeExcelPasteAt(rawText, targetStartIdx, inferredField)) {
      setQuickCatalogQuery('');
      setIsQuickCatalogOpen(false);
    }
  };

  const handleSaveCreate = (e: React.FormEvent) => {
    e.preventDefault();
    const liveH = liveHeaderRef.current;
    const effReceiptCode = liveH.receiptCode ?? receiptCode;
    const effDept = liveH.formDepartmentName ?? formDepartmentName;
    const effDeliverer = liveH.formDeliverer ?? formDeliverer;
    const effContractNo = liveH.formContractNo ?? formContractNo;
    const effRequestNo = liveH.formRequestNo ?? formRequestNo;
    const effNotes = liveH.formNotes ?? formNotes;
    const effCategory = liveH.formCategory ?? formCategory;
    const effAttachedDocs = liveH.formAttachedDocs ?? formAttachedDocs;
    const effSupplier = liveH.formSupplier ?? formSupplier;
    const effManufacturer = liveH.formManufacturer ?? formManufacturer;
    const effShipment = liveH.formShipment ?? formShipment;
    const effPackingListNo = liveH.formPackingListNo ?? formPackingListNo;
    const effDriverVehicle = liveH.formDriverVehicle ?? formDriverVehicle;
    const effStorageLocation = liveH.formStorageLocation ?? formStorageLocation;

    const trimmedCode = effReceiptCode.trim();
    if (!trimmedCode) {
      setFormError('Số phiếu nhập không được để trống.');
      return;
    }

    let currentItems = formItemsRef.current;
    if (liveRowEditsRef.current.size > 0) {
      currentItems = currentItems.map((it) => {
        const patch = liveRowEditsRef.current.get(it.id);
        if (!patch) return it;
        const merged: InboundItemDetail = { ...it, ...patch };
        if ('packageNo' in patch) {
          const pkg = String(patch.packageNo || '').trim();
          merged.packageName = pkg ? `Kiện ${pkg}` : '';
        }
        if ('quantity' in patch || 'unitPrice' in patch) {
          const qty = Math.max(0, roundQty(merged.quantity));
          const uPrice = Math.max(0, Number(merged.unitPrice) || 0);
          merged.totalPrice = Math.round(qty * uPrice * 100) / 100;
        }
        return merged;
      });
    }

    if (currentItems.length === 0) {
      setFormError('Phiếu nhập phải có ít nhất một dòng vật tư.');
      return;
    }

    if (editingReceipt && !isAdmin) {
      setFormError('Chỉ tài khoản Quản trị viên (Admin) mới có quyền sửa phiếu nhập kho.');
      return;
    }

    const latestReceipts = StorageService.getInboundReceipts();
    const existingDuplicate = latestReceipts.find(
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

    for (let i = 0; i < currentItems.length; i++) {
      const it = currentItems[i];
      if (!it.materialName.trim()) {
        setFormError(`Dòng số ${i + 1}: Vui lòng nhập Tên vật tư.`);
        return;
      }
      const q = roundQty(it.quantity);
      const w = Number(it.weightKg) || 0;
      const p = Number(it.unitPrice) || 0;
      if (q < 0 || w < 0 || p < 0) {
        setFormError(`Dòng số ${i + 1}: Số lượng, Khối lượng và Đơn giá không được là số âm.`);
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

    let workingFormItems = currentItems;
    const hasBlankCodes = workingFormItems.some(isBlankCodeNamedRow);
    if (hasBlankCodes) {
      const resolvedMap = generateCodesForBlankRows(workingFormItems, { silentIfNone: true });
      workingFormItems = workingFormItems.map((it) => {
        const gen = resolvedMap.get(it.id);
        return gen && !it.materialCode.trim() ? { ...it, materialCode: gen } : it;
      });
    }

    let cachedCodeResolver: ReturnType<typeof createInboundMaterialCodeResolver> | null = null;
    const getCodeResolver = () => {
      if (!cachedCodeResolver) {
        cachedCodeResolver = createInboundMaterialCodeResolver({
          materials: StorageService.getMaterials(),
          inbounds: latestReceipts,
          outbounds: StorageService.getOutboundReceipts(),
          osd: StorageService.getOsdReceipts(),
          extraItems: workingFormItems,
          warehouse: wh,
          defaultCategory: effCategory.trim()
        });
      }
      return cachedCodeResolver;
    };

    const headerSupplier = effSupplier.trim();
    const headerMaker = effManufacturer.trim();
    const headerCat = effCategory.trim();
    const headerShipment = effShipment.trim();
    const headerPl = effPackingListNo.trim();
    const headerLoc = effStorageLocation.trim();

    const supplierChanged = editingReceipt
      ? headerSupplier !== initialEditSupplierRef.current
      : true;
    const makerChanged = editingReceipt
      ? headerMaker !== initialEditManufacturerRef.current
      : true;
    const catChanged = editingReceipt
      ? headerCat !== initialEditCategoryRef.current
      : true;

    const normalizedItems: InboundItemDetail[] = workingFormItems.map((it) => {
      const qty = Math.max(0, roundQty(it.quantity));
      const weight = Math.max(0, Math.round((Number(it.weightKg) || 0) * 100) / 100);
      const uPrice = Math.max(0, Number(it.unitPrice) || 0);
      const tPrice = Math.round(qty * uPrice * 100) / 100;
      const pkg = (it.packageNo || '').trim();
      const batch = (it.batchCode || '').trim();
      const dwg = (it.drawingNo || '').trim();
      const noteText = (it.note ?? it.conditionNote ?? '').trim();

      const itemCat = (it.category || '').trim();
      const effectiveCat =
        catChanged && headerCat
          ? headerCat
          : itemCat && !isPlaceholderCategoryValue(itemCat)
            ? itemCat
            : headerCat || itemCat || 'Hạng mục dự án';

      const itemSup = (it.supplier || '').trim();
      const effectiveSup =
        supplierChanged && headerSupplier
          ? headerSupplier
          : itemSup && !isPlaceholderMetaValue(itemSup)
            ? itemSup
            : headerSupplier || effDeliverer.trim() || 'N/A';

      const itemMaker = (it.manufacturer || '').trim();
      const effectiveMaker =
        makerChanged && headerMaker
          ? headerMaker
          : itemMaker && !isPlaceholderMetaValue(itemMaker)
            ? itemMaker
            : headerMaker || 'N/A';

      const explicitMatCode = cleanMaterialCode(it.materialCode);
      const resolvedMatCode = explicitMatCode
        ? explicitMatCode
        : getCodeResolver().resolve(
            explicitMatCode,
            cleanMaterialText(it.materialName),
            effectiveCat,
            wh
          );

      const plVal = cleanMaterialText(it.packingListNo) || headerPl || 'N/A';
      const shpVal = cleanMaterialText(it.shipment) || headerShipment || 'N/A';
      const locVal = cleanMaterialText(it.storageLocation) || headerLoc;

      return {
        ...it,
        materialCode: cleanMaterialCode(resolvedMatCode),
        materialName: cleanMaterialText(it.materialName),
        unit: cleanMaterialText(it.unit) || 'Ống',
        batchCode: batch,
        packingListNo: plVal,
        shipment: shpVal,
        packageNo: pkg && pkg.toUpperCase() !== 'N/A' ? pkg : '',
        packageName: pkg && pkg.toUpperCase() !== 'N/A' ? it.packageName || `Kiện ${pkg}` : '',
        category: effectiveCat,
        drawingNo: dwg && dwg.toUpperCase() !== 'N/A' ? dwg : 'N/A',
        manufacturer: effectiveMaker,
        supplier: effectiveSup,
        quantity: qty,
        weightKg: weight,
        unitPrice: uPrice,
        totalPrice: tPrice,
        storageLocation: locVal,
        warehouseName: wh?.name || it.warehouseName || 'Kho Dự Án',
        conditionNote: noteText,
        note: noteText
      };
    });

    const sums = sumInboundItems(normalizedItems);
    const deptHeader = effDept.trim();
    const editorName = currentUser?.fullName || 'Võ Dương Phú';
    const actorUserCode = getCurrentUserIdentifier(currentUser) || editorName;
    const effectiveDeliverer = effDeliverer.trim() || headerSupplier || '';
    const effectiveSupplier = headerSupplier || effectiveDeliverer || 'Theo phiếu nhập';

    if (editingReceipt) {
      const updatedReceipt: InboundReceipt = {
        ...editingReceipt,
        receiptCode: trimmedCode,
        receiptDate,
        warehouseId: wh?.id || editingReceipt.warehouseId || 'wh-01',
        warehouseName: wh?.name || editingReceipt.warehouseName || 'Kho Dự Án',
        departmentName: deptHeader,
        contractNo: effContractNo.trim(),
        requestNo: effRequestNo.trim(),
        inboundType: formInboundType,
        attachedDocs: effAttachedDocs.trim(),
        supplier: effectiveSupplier,
        manufacturer: headerMaker || editingReceipt.manufacturer || '',
        shipment: headerShipment || editingReceipt.shipment || 'N/A',
        packingListNo: headerPl || editingReceipt.packingListNo || 'N/A',
        delivererName: effectiveDeliverer,
        receiverName: editingReceipt.receiverName || editorName,
        driverVehicleNo: effDriverVehicle.trim(),
        category: headerCat,
        notes: effNotes.trim(),
        items: normalizedItems,
        packageCount: sums.packageCount,
        totalQuantity: sums.totalQuantity,
        totalWeightKg: sums.totalWeightKg,
        totalAmount: sums.totalAmount,
        amountInWords:
          sums.totalAmount > 0 ? numberToVietnameseMoneyWords(sums.totalAmount) : '',
        lastEditedBy: actorUserCode,
        lastEditedAt: new Date().toISOString()
      };

      isClosingAfterSaveRef.current = true;
      StorageService.updateInboundReceipt(editingReceipt.id, updatedReceipt);
      clearDirtyBaselines();
      const afterSaveReceipts = StorageService.getInboundReceipts();
      const targetCodeKey = normKey(trimmedCode);
      const refreshed =
        afterSaveReceipts.find(
          (r) => r.id === editingReceipt.id || normKey(r.receiptCode) === targetCodeKey
        ) || updatedReceipt;
      onToast?.(`Đã cập nhật phiếu nhập kho "${trimmedCode}" thành công!`, 'success');
      onSaved?.(refreshed, 'edit');
      onClose();
      return;
    }

    const newReceipt: InboundReceipt = {
      id: `in-rcp-${Date.now()}`,
      receiptCode: trimmedCode,
      receiptDate,
      warehouseId: wh?.id || 'wh-01',
      warehouseName: wh?.name || 'Kho Dự Án',
      departmentName: deptHeader,
      contractNo: effContractNo.trim(),
      requestNo: effRequestNo.trim(),
      inboundType: formInboundType,
      attachedDocs: effAttachedDocs.trim(),
      supplier: effectiveSupplier,
      manufacturer: headerMaker,
      shipment: headerShipment || 'N/A',
      packingListNo: headerPl || 'N/A',
      delivererName: effectiveDeliverer,
      receiverName: editorName,
      driverVehicleNo: effDriverVehicle.trim(),
      category: headerCat,
      notes: effNotes.trim(),
      items: normalizedItems,
      packageCount: sums.packageCount,
      totalQuantity: sums.totalQuantity,
      totalWeightKg: sums.totalWeightKg,
      totalAmount: sums.totalAmount,
      amountInWords:
        sums.totalAmount > 0 ? numberToVietnameseMoneyWords(sums.totalAmount) : '',
      createdAt: new Date().toISOString(),
      createdBy: actorUserCode
    };

    isClosingAfterSaveRef.current = true;
    StorageService.addInboundReceipt(newReceipt);
    clearDirtyBaselines();
    onToast?.(`Đã lập phiếu nhập kho "${trimmedCode}" thành công!`, 'success');
    onSaved?.(newReceipt, 'create');
    onClose();
  };

  // Gợi ý nhanh từ Danh mục vật tư (dừng sớm ở 10 kết quả)
  const quickCatalogSuggestions = useMemo(() => {
    if (!isOpen || !isQuickCatalogOpen) return [];
    const searchTerms = buildNormalizedSearchTerms(quickCatalogQuery);
    const out: MaterialItem[] = [];
    for (let i = 0; i < materials.length; i++) {
      const m = materials[i];
      const matched =
        !searchTerms ||
        matchesSearchField(m.code, searchTerms) ||
        matchesSearchField(m.name, searchTerms) ||
        matchesSearchField(m.packageNo, searchTerms) ||
        matchesSearchField(m.packingListNo, searchTerms) ||
        matchesSearchField(m.drawingNo, searchTerms) ||
        matchesSearchField(m.category, searchTerms);
      if (matched) {
        out.push(m);
        if (out.length >= 10) break;
      }
    }
    return out;
  }, [isOpen, isQuickCatalogOpen, quickCatalogQuery, materials]);

  // Danh mục lọc cho Catalog Modal Picker
  const filteredCatalogMaterials = useMemo(() => {
    if (!isCatalogModalOpen) return [];
    const searchTerms = buildNormalizedSearchTerms(catalogSearch);
    const catFilterKey = catalogCategoryFilter !== 'all' ? getCachedCleanLower(catalogCategoryFilter) : '';
    return materials.filter((m) => {
      if (catFilterKey && getCachedCleanLower(m.category) !== catFilterKey) {
        return false;
      }
      if (!searchTerms) return true;
      return (
        matchesSearchField(m.code, searchTerms) ||
        matchesSearchField(m.name, searchTerms) ||
        matchesSearchField(m.packageNo, searchTerms) ||
        matchesSearchField(m.packingListNo, searchTerms) ||
        matchesSearchField(m.drawingNo, searchTerms) ||
        matchesSearchField(m.manufacturer, searchTerms) ||
        matchesSearchField(m.category, searchTerms)
      );
    });
  }, [isCatalogModalOpen, materials, catalogCategoryFilter, catalogSearch]);

  const pagedCatalogMaterials = useMemo(() => {
    const start = (catalogPage - 1) * catalogPageSize;
    return filteredCatalogMaterials.slice(start, start + catalogPageSize);
  }, [filteredCatalogMaterials, catalogPage, catalogPageSize]);

  const getCatalogItemMatchKey = (item: {
    code?: string;
    materialCode?: string;
    name?: string;
    materialName?: string;
  }): string => {
    const codeKey = normKey(item.code ?? item.materialCode);
    if (codeKey) return `C:${codeKey}`;
    const nameKey = normalizeMaterialNameLookupKey(item.name ?? item.materialName);
    return nameKey ? `N:${nameKey}` : '';
  };

  const selectedCatalogCodeSet = useMemo(() => {
    if (!isCatalogModalOpen) return new Set<string>();
    const set = new Set<string>();
    for (let i = 0; i < formItems.length; i++) {
      const k = getCatalogItemMatchKey(formItems[i]);
      if (k) set.add(k);
    }
    return set;
  }, [isCatalogModalOpen, formItems]);

  const nonBlankFormItemsCount = useMemo(() => {
    if (!isCatalogModalOpen) return 0;
    let count = 0;
    for (let i = 0; i < formItems.length; i++) {
      if (formItems[i].materialCode.trim() || formItems[i].materialName.trim()) {
        count++;
      }
    }
    return count;
  }, [isCatalogModalOpen, formItems]);

  const isAllCatalogPageSelected =
    pagedCatalogMaterials.length > 0 &&
    pagedCatalogMaterials.every((m) => selectedCatalogCodeSet.has(getCatalogItemMatchKey(m)));

  const isSomeCatalogPageSelected =
    pagedCatalogMaterials.some((m) => selectedCatalogCodeSet.has(getCatalogItemMatchKey(m))) &&
    !isAllCatalogPageSelected;

  const selectedFilteredCatalogCount = useMemo(() => {
    if (!isCatalogModalOpen || filteredCatalogMaterials.length === 0) return 0;
    let count = 0;
    for (let i = 0; i < filteredCatalogMaterials.length; i++) {
      if (selectedCatalogCodeSet.has(getCatalogItemMatchKey(filteredCatalogMaterials[i]))) {
        count++;
      }
    }
    return count;
  }, [isCatalogModalOpen, filteredCatalogMaterials, selectedCatalogCodeSet]);

  const toggleCatalogItemSelection = (mat: MaterialItem) => {
    if (catalogTargetRowIdx !== null) {
      applyCatalogMaterialToTargetOrAppend(mat, true);
      return;
    }
    const targetKey = getCatalogItemMatchKey(mat);
    if (!targetKey) return;
    const prev = formItemsRef.current;
    const alreadySelected = prev.some((it) => getCatalogItemMatchKey(it) === targetKey);
    if (alreadySelected) {
      const next = prev.filter((it) => getCatalogItemMatchKey(it) !== targetKey);
      setFormItems(next);
      syncDerivedForBatchItems(next);
      return;
    }
    setFormItemSearch('');
    const singleBlank =
      prev.length === 1 && !prev[0].materialCode.trim() && !prev[0].materialName.trim();
    const nextItem = buildInboundItemFromCatalog(mat, prev.length);
    const next = singleBlank ? [{ ...nextItem, id: prev[0].id }] : [...prev, nextItem];
    setFormItems(next);
    setFormItemPage(Math.max(1, Math.ceil(next.length / FORM_ITEM_PAGE_SIZE)));
    syncDerivedForBatchItems(next);
    setFormError('');
  };

  const toggleSelectCatalogPage = () => {
    if (pagedCatalogMaterials.length === 0) return;
    const prev = formItemsRef.current;

    if (isAllCatalogPageSelected) {
      const pageKeys = new Set<string>();
      for (let i = 0; i < pagedCatalogMaterials.length; i++) {
        const k = getCatalogItemMatchKey(pagedCatalogMaterials[i]);
        if (k) pageKeys.add(k);
      }
      const next = prev.filter((it) => !pageKeys.has(getCatalogItemMatchKey(it)));
      setFormItems(next);
      syncDerivedForBatchItems(next);
    } else {
      setFormItemSearch('');
      const singleBlank =
        prev.length === 1 && !prev[0].materialCode.trim() && !prev[0].materialName.trim();
      const base = singleBlank ? [] : prev;
      const existingKeys = new Set<string>();
      for (let i = 0; i < base.length; i++) {
        const k = getCatalogItemMatchKey(base[i]);
        if (k) existingKeys.add(k);
      }
      const additions: InboundItemDetail[] = [];
      for (let i = 0; i < pagedCatalogMaterials.length; i++) {
        const mat = pagedCatalogMaterials[i];
        const k = getCatalogItemMatchKey(mat);
        if (k && !existingKeys.has(k)) {
          existingKeys.add(k);
          additions.push(buildInboundItemFromCatalog(mat, base.length + additions.length));
        }
      }
      if (additions.length === 0) return;
      const next = [...base, ...additions];
      setFormItems(next);
      setFormItemPage(Math.max(1, Math.ceil(next.length / FORM_ITEM_PAGE_SIZE)));
      syncDerivedForBatchItems(next);
      setFormError('');
    }
  };

  const selectAllFilteredCatalog = () => {
    if (filteredCatalogMaterials.length === 0) return;
    setFormItemSearch('');
    const prev = formItemsRef.current;
    const singleBlank =
      prev.length === 1 && !prev[0].materialCode.trim() && !prev[0].materialName.trim();
    const base = singleBlank ? [] : prev;
    const existingKeys = new Set<string>();
    for (let i = 0; i < base.length; i++) {
      const k = getCatalogItemMatchKey(base[i]);
      if (k) existingKeys.add(k);
    }
    const additions: InboundItemDetail[] = [];
    for (let i = 0; i < filteredCatalogMaterials.length; i++) {
      const mat = filteredCatalogMaterials[i];
      const k = getCatalogItemMatchKey(mat);
      if (k && !existingKeys.has(k)) {
        existingKeys.add(k);
        additions.push(buildInboundItemFromCatalog(mat, base.length + additions.length));
      }
    }
    if (additions.length === 0) return;
    const next = [...base, ...additions];
    setFormItems(next);
    setFormItemPage(Math.max(1, Math.ceil(next.length / FORM_ITEM_PAGE_SIZE)));
    syncDerivedForBatchItems(next);
    setFormError('');
  };

  const clearSelectedFilteredCatalog = () => {
    if (filteredCatalogMaterials.length === 0) return;
    const filterKeys = new Set<string>();
    for (let i = 0; i < filteredCatalogMaterials.length; i++) {
      const k = getCatalogItemMatchKey(filteredCatalogMaterials[i]);
      if (k) filterKeys.add(k);
    }
    const next = formItemsRef.current.filter((it) => !filterKeys.has(getCatalogItemMatchKey(it)));
    setFormItems(next);
    syncDerivedForBatchItems(next);
  };

  // Lọc & phân trang các dòng vật tư trong form (chỉ quét khi có từ khóa lọc)
  const filteredItemIndices = useMemo<number[] | null>(() => {
    const searchTerms = buildNormalizedSearchTerms(formItemSearch);
    if (!searchTerms) return null;
    const out: number[] = [];
    for (let i = 0; i < formItems.length; i++) {
      const it = formItems[i];
      const hit =
        matchesSearchField(it.materialCode, searchTerms) ||
        matchesSearchField(it.materialName, searchTerms) ||
        matchesSearchField(it.packageNo, searchTerms) ||
        matchesSearchField(it.batchCode, searchTerms) ||
        matchesSearchField(it.drawingNo, searchTerms) ||
        matchesSearchField(it.storageLocation, searchTerms) ||
        matchesSearchField(it.note, searchTerms);
      if (hit) out.push(i);
    }
    return out;
  }, [formItems, formItemSearch]);

  const totalFilteredFormItems =
    filteredItemIndices !== null ? filteredItemIndices.length : formItems.length;
  const totalFormItemPages = Math.max(1, Math.ceil(totalFilteredFormItems / FORM_ITEM_PAGE_SIZE));
  const safeFormItemPage = Math.min(formItemPage, totalFormItemPages);

  const visibleFormItems = useMemo(() => {
    const start = (safeFormItemPage - 1) * FORM_ITEM_PAGE_SIZE;
    const end = start + FORM_ITEM_PAGE_SIZE;
    const out: { item: InboundItemDetail; realIdx: number }[] = [];
    if (filteredItemIndices !== null) {
      const sliceEnd = Math.min(end, filteredItemIndices.length);
      for (let i = start; i < sliceEnd; i++) {
        const realIdx = filteredItemIndices[i];
        const item = formItems[realIdx];
        if (item) out.push({ item, realIdx });
      }
    } else {
      const sliceEnd = Math.min(end, formItems.length);
      for (let i = start; i < sliceEnd; i++) {
        out.push({ item: formItems[i], realIdx: i });
      }
    }
    return out;
  }, [formItems, filteredItemIndices, safeFormItemPage]);

  if (!isOpen) return null;

  return (
    <>
      <div className={`fixed inset-0 ${modalZIndexClass} flex items-center justify-center bg-slate-900/60 backdrop-blur-sm p-2 sm:p-4 lg:p-5 overscroll-contain`}>
        <ModalGuard
          title={formModalGuardTitle}
          priority={guardPriority}
          confirmOnEsc
          hasUnsavedChanges={isFormDirty}
          onClose={closeFormModalImmediately}
          onSave={triggerFormSubmit}
        />

        <div className="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-[96vw] 2xl:max-w-[1760px] h-[94dvh] flex flex-col overflow-hidden">
          {/* Header */}
          <div className="shrink-0 flex items-center justify-between p-4 sm:p-5 border-b border-slate-100 bg-slate-50 gap-2">
            <div className="flex items-center gap-2.5 min-w-0">
              <div
                className={`p-2 rounded-xl shrink-0 ${
                  editingReceipt ? 'bg-amber-100 text-amber-800' : 'bg-blue-100 text-blue-800'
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
                    ? 'Quyền Quản trị viên (Admin) — Mọi thay đổi số lượng/khối lượng nhập sẽ tự động cập nhật tồn kho & đồng bộ thiết bị'
                    : 'CÔNG TY CỔ PHẦN DỊCH VỤ DẦU KHÍ QUẢNG NGÃI PTSC — Chọn từ danh mục hoặc nhập/dán từ Excel'}
                </p>
              </div>
            </div>
            <ModalCloseButton onClick={handleRequestCloseFormModal} />
          </div>

          <form
            ref={voucherFormRef}
            onSubmit={handleSaveCreate}
            className="flex flex-col flex-1 min-h-0 overflow-hidden"
          >
            <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain p-4 sm:p-6 space-y-4">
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
                          delete liveHeaderRef.current.receiptCode;
                          setIsCodeManuallyEdited(false);
                          setReceiptCode(
                            generateNextInboundVoucherCode(latest, normDate, activeWh)
                          );
                        }}
                        className="inline-flex items-center gap-1 text-[11px] font-medium text-blue-600 hover:text-blue-800 transition"
                        title="Tự động lấy số phiếu nhập kế tiếp theo kho và năm lập phiếu"
                      >
                        <RefreshCw className="w-3 h-3" />
                        <span>Số kế tiếp</span>
                      </button>
                    </div>
                    <SmoothInput
                      type="text"
                      delayMs={120}
                      flushOnBlur
                      flushOnEnter
                      value={receiptCode}
                      onLiveChange={(val) => {
                        liveHeaderRef.current.receiptCode = val;
                      }}
                      onValueChange={(val) => {
                        delete liveHeaderRef.current.receiptCode;
                        setIsCodeManuallyEdited(true);
                        setReceiptCode(val);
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
                      onChange={(e) => {
                        delete liveHeaderRef.current.receiptCode;
                        setReceiptDate(e.target.value);
                      }}
                      className="w-full px-2.5 py-1.5 bg-white border border-slate-300 rounded-lg outline-none focus:border-blue-500"
                      required
                    />
                  </div>

                  <div>
                    <label className="block font-semibold text-slate-700 uppercase mb-1">
                      Bộ phận
                    </label>
                    <SmoothInput
                      type="text"
                      delayMs={120}
                      flushOnBlur
                      flushOnEnter
                      value={formDepartmentName}
                      onLiveChange={(val) => {
                        liveHeaderRef.current.formDepartmentName = val;
                      }}
                      onValueChange={(val) => {
                        delete liveHeaderRef.current.formDepartmentName;
                        setFormDepartmentName(val);
                      }}
                      placeholder="Để trống sẽ in BỘ PHẬN:"
                      className="w-full px-2.5 py-1.5 bg-white border border-slate-300 rounded-lg font-semibold outline-none focus:border-blue-500"
                    />
                  </div>

                  <div>
                    <label className="block font-semibold text-slate-700 uppercase mb-1">
                      Kho nhập hàng (*)
                    </label>
                    <select
                      value={selectedWarehouseId}
                      onChange={(e) => {
                        delete liveHeaderRef.current.receiptCode;
                        setSelectedWarehouseId(e.target.value);
                      }}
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
                  <div>
                    <label className="block font-semibold text-slate-700 uppercase mb-1">
                      Đơn vị giao hàng
                    </label>
                    <SmoothInput
                      type="text"
                      delayMs={120}
                      flushOnBlur
                      flushOnEnter
                      list="inbound-form-deliverer-list"
                      value={formDeliverer}
                      onLiveChange={(val) => {
                        liveHeaderRef.current.formDeliverer = val;
                      }}
                      onValueChange={(val) => {
                        delete liveHeaderRef.current.formDeliverer;
                        setFormDeliverer(val);
                      }}
                      placeholder="Tên NCC / Người giao hàng..."
                      className="w-full px-2.5 py-1.5 bg-white border border-slate-300 rounded-lg font-semibold outline-none focus:border-blue-500"
                    />
                  </div>

                  <div>
                    <label className="block font-semibold text-slate-700 uppercase mb-1">
                      Hợp đồng
                    </label>
                    <SmoothInput
                      type="text"
                      delayMs={120}
                      flushOnBlur
                      flushOnEnter
                      value={formContractNo}
                      onLiveChange={(val) => {
                        liveHeaderRef.current.formContractNo = val;
                      }}
                      onValueChange={(val) => {
                        delete liveHeaderRef.current.formContractNo;
                        setFormContractNo(val);
                      }}
                      placeholder="Số hợp đồng..."
                      className="w-full px-2.5 py-1.5 bg-white border border-slate-300 rounded-lg outline-none focus:border-blue-500"
                    />
                  </div>

                  <div>
                    <label className="block font-semibold text-slate-700 uppercase mb-1">
                      Đề xuất số
                    </label>
                    <SmoothInput
                      type="text"
                      delayMs={120}
                      flushOnBlur
                      flushOnEnter
                      value={formRequestNo}
                      onLiveChange={(val) => {
                        liveHeaderRef.current.formRequestNo = val;
                      }}
                      onValueChange={(val) => {
                        delete liveHeaderRef.current.formRequestNo;
                        setFormRequestNo(val);
                      }}
                      placeholder="Số đề xuất..."
                      className="w-full px-2.5 py-1.5 bg-white border border-slate-300 rounded-lg font-mono outline-none focus:border-blue-500"
                    />
                  </div>

                  <div>
                    <label className="block font-semibold text-slate-700 uppercase mb-1">
                      Hạng mục
                    </label>
                    <SmoothInput
                      type="text"
                      delayMs={120}
                      flushOnBlur
                      flushOnEnter
                      list="inbound-form-category-list"
                      value={formCategory}
                      onLiveChange={(val) => {
                        liveHeaderRef.current.formCategory = val;
                      }}
                      onValueChange={(val) => {
                        delete liveHeaderRef.current.formCategory;
                        setFormCategory(val);
                      }}
                      placeholder="Piping, Kết cấu thép, Điện..."
                      className="w-full px-2.5 py-1.5 bg-white border border-slate-300 rounded-lg outline-none focus:border-blue-500"
                    />
                    <datalist id="inbound-form-category-list">
                      {availableCategories.map((cat) => (
                        <option key={cat} value={cat} />
                      ))}
                    </datalist>
                  </div>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-3 gap-3 items-end">
                  <div>
                    <label className="block font-semibold text-slate-700 uppercase mb-1">
                      Nội dung nhập kho
                    </label>
                    <SmoothInput
                      type="text"
                      delayMs={120}
                      flushOnBlur
                      flushOnEnter
                      value={formNotes}
                      onLiveChange={(val) => {
                        liveHeaderRef.current.formNotes = val;
                      }}
                      onValueChange={(val) => {
                        delete liveHeaderRef.current.formNotes;
                        setFormNotes(val);
                      }}
                      placeholder="Ví dụ: Nhập vật tư theo Packing List..."
                      className="w-full px-2.5 py-1.5 bg-white border border-slate-300 rounded-lg outline-none focus:border-blue-500"
                    />
                  </div>

                  <div>
                    <label className="block font-semibold text-slate-700 uppercase mb-1">
                      Số chứng từ gốc kèm theo
                    </label>
                    <SmoothInput
                      type="text"
                      delayMs={120}
                      flushOnBlur
                      flushOnEnter
                      value={formAttachedDocs}
                      onLiveChange={(val) => {
                        liveHeaderRef.current.formAttachedDocs = val;
                      }}
                      onValueChange={(val) => {
                        delete liveHeaderRef.current.formAttachedDocs;
                        setFormAttachedDocs(val);
                      }}
                      placeholder="Hóa đơn, Packing List, CO/CQ..."
                      className="w-full px-2.5 py-1.5 bg-white border border-slate-300 rounded-lg outline-none focus:border-blue-500"
                    />
                  </div>

                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-4 py-1.5 px-3 bg-white rounded-lg border border-slate-300 flex-1">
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

                    <button
                      type="button"
                      onClick={() => setShowLogisticsFields((v) => !v)}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-white hover:bg-slate-100 border border-slate-300 text-[11px] font-semibold text-slate-700 whitespace-nowrap"
                    >
                      <span>Thông tin Logistics</span>
                      <ChevronDown
                        className={`w-3.5 h-3.5 transition-transform ${
                          showLogisticsFields ? 'rotate-180' : ''
                        }`}
                      />
                    </button>
                  </div>
                </div>

                {showLogisticsFields && (
                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5 pt-2 border-t border-slate-200/80">
                    <div>
                      <label className="block text-[11px] font-semibold text-slate-600 mb-1">
                        Packing List
                      </label>
                      <SmoothInput
                        type="text"
                        delayMs={120}
                        flushOnBlur
                        flushOnEnter
                        list="inbound-form-pl-list"
                        value={formPackingListNo}
                        onLiveChange={(val) => {
                          liveHeaderRef.current.formPackingListNo = val;
                        }}
                        onValueChange={(val) => {
                          delete liveHeaderRef.current.formPackingListNo;
                          setFormPackingListNo(val);
                        }}
                        placeholder="PL-2026..."
                        className="w-full px-2.5 py-1.5 bg-white border border-slate-300 rounded-lg font-mono outline-none focus:border-blue-500"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] font-semibold text-slate-600 mb-1">
                        Shipment
                      </label>
                      <SmoothInput
                        type="text"
                        delayMs={120}
                        flushOnBlur
                        flushOnEnter
                        list="inbound-form-shipment-list"
                        value={formShipment}
                        onLiveChange={(val) => {
                          liveHeaderRef.current.formShipment = val;
                        }}
                        onValueChange={(val) => {
                          delete liveHeaderRef.current.formShipment;
                          setFormShipment(val);
                        }}
                        placeholder="SHP-..."
                        className="w-full px-2.5 py-1.5 bg-white border border-slate-300 rounded-lg font-mono outline-none focus:border-blue-500"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] font-semibold text-slate-600 mb-1">
                        Nhà cung cấp
                      </label>
                      <SmoothInput
                        type="text"
                        delayMs={120}
                        flushOnBlur
                        flushOnEnter
                        list="inbound-form-supplier-list"
                        value={formSupplier}
                        onLiveChange={(val) => {
                          liveHeaderRef.current.formSupplier = val;
                        }}
                        onValueChange={(val) => {
                          delete liveHeaderRef.current.formSupplier;
                          setFormSupplier(val);
                        }}
                        placeholder="Chọn hoặc nhập tên nhà cung cấp..."
                        className="w-full px-2.5 py-1.5 bg-white border border-slate-300 rounded-lg outline-none focus:border-blue-500"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] font-semibold text-slate-600 mb-1">
                        Nhà sản xuất
                      </label>
                      <SmoothInput
                        type="text"
                        delayMs={120}
                        flushOnBlur
                        flushOnEnter
                        list="inbound-form-manufacturer-list"
                        value={formManufacturer}
                        onLiveChange={(val) => {
                          liveHeaderRef.current.formManufacturer = val;
                        }}
                        onValueChange={(val) => {
                          delete liveHeaderRef.current.formManufacturer;
                          setFormManufacturer(val);
                        }}
                        placeholder="Chọn hoặc nhập tên nhà sản xuất..."
                        className="w-full px-2.5 py-1.5 bg-white border border-slate-300 rounded-lg outline-none focus:border-blue-500"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] font-semibold text-slate-600 mb-1">
                        Biển số xe / Tàu
                      </label>
                      <SmoothInput
                        type="text"
                        delayMs={120}
                        flushOnBlur
                        flushOnEnter
                        list="inbound-form-vehicle-list"
                        value={formDriverVehicle}
                        onLiveChange={(val) => {
                          liveHeaderRef.current.formDriverVehicle = val;
                        }}
                        onValueChange={(val) => {
                          delete liveHeaderRef.current.formDriverVehicle;
                          setFormDriverVehicle(val);
                        }}
                        placeholder="76C-..."
                        className="w-full px-2.5 py-1.5 bg-white border border-slate-300 rounded-lg font-mono outline-none focus:border-blue-500"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] font-semibold text-emerald-700 mb-1">
                        Vị trí lưu kho mặc định
                      </label>
                      <div className="flex items-center gap-1.5">
                        <SmoothInput
                          type="text"
                          delayMs={120}
                          flushOnBlur
                          flushOnEnter
                          list="inbound-form-location-list"
                          value={formStorageLocation}
                          onLiveChange={(val) => {
                            liveHeaderRef.current.formStorageLocation = val;
                          }}
                          onValueChange={(val) => {
                            delete liveHeaderRef.current.formStorageLocation;
                            setFormStorageLocation(val);
                          }}
                          placeholder="Chọn hoặc nhập Bãi A / Kệ B2..."
                          className="flex-1 min-w-0 px-2.5 py-1.5 bg-white border border-emerald-300 rounded-lg outline-none focus:border-emerald-500"
                        />
                        <button
                          type="button"
                          onClick={handleApplyStorageLocationToAll}
                          disabled={!formStorageLocation.trim() || formItems.length === 0}
                          title="Áp dụng vị trí lưu kho này cho toàn bộ các dòng vật tư trong phiếu"
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 disabled:bg-emerald-300 disabled:cursor-not-allowed text-white text-[11px] font-semibold whitespace-nowrap transition shrink-0"
                        >
                          <CheckCircle2 className="w-3.5 h-3.5" />
                          <span>Áp dụng cho tất cả</span>
                        </button>
                      </div>
                    </div>
                  </div>
                )}

                <datalist id="inbound-form-deliverer-list">
                  {logisticsSuggestions.deliverers.map((val) => (
                    <option key={val} value={val} />
                  ))}
                </datalist>
                <datalist id="inbound-form-pl-list">
                  {logisticsSuggestions.packingLists.map((val) => (
                    <option key={val} value={val} />
                  ))}
                </datalist>
                <datalist id="inbound-form-shipment-list">
                  {logisticsSuggestions.shipments.map((val) => (
                    <option key={val} value={val} />
                  ))}
                </datalist>
                <datalist id="inbound-form-supplier-list">
                  {logisticsSuggestions.suppliers.map((val) => (
                    <option key={val} value={val} />
                  ))}
                </datalist>
                <datalist id="inbound-form-manufacturer-list">
                  {logisticsSuggestions.manufacturers.map((val) => (
                    <option key={val} value={val} />
                  ))}
                </datalist>
                <datalist id="inbound-form-vehicle-list">
                  {logisticsSuggestions.vehicles.map((val) => (
                    <option key={val} value={val} />
                  ))}
                </datalist>
                <datalist id="inbound-form-location-list">
                  {logisticsSuggestions.storageLocations.map((val) => (
                    <option key={val} value={val} />
                  ))}
                </datalist>
              </div>

              {/* Chi tiết vật tư nhập kho */}
              <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h4 className="font-bold text-sm text-slate-800">
                      Chi Tiết Vật Tư Nhập Kho ({formItems.length.toLocaleString('vi-VN')} mục hàng)
                    </h4>
                    <p className="text-xs text-slate-500">
                      Chọn nhanh từ Danh mục vật tư, dán từ Excel hoặc nhập từng dòng
                    </p>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <div className="relative">
                      <SmoothInput
                        type="text"
                        data-quick-search="modal"
                        value={formItemSearch}
                        onValueChange={(val) => {
                          setFormItemSearch(val);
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

                    {blankCodeNamedCount > 0 && (
                      <button
                        type="button"
                        onClick={() => generateCodesForBlankRows()}
                        className="flex items-center gap-1.5 px-3 py-2 sm:py-1.5 bg-blue-50 text-blue-700 hover:bg-blue-100 rounded-lg text-xs font-semibold border border-blue-200 transition min-h-[38px]"
                        title="Tự động tạo mã theo quy tắc Mã kho - Hạng mục - STT (4 chữ số) cho các dòng đang trống mã"
                      >
                        <Hash className="w-3.5 h-3.5" />
                        <span>
                          {`Tạo Mã (${blankCodeNamedCount.toLocaleString('vi-VN')})`}
                        </span>
                      </button>
                    )}

                    <button
                      type="button"
                      onClick={addItemRow}
                      className="flex items-center gap-1 px-3 py-2 sm:py-1.5 bg-slate-100 text-slate-700 hover:bg-slate-200 rounded-lg text-xs font-semibold border border-slate-200 transition min-h-[38px]"
                    >
                      <Plus className="w-3.5 h-3.5" />
                      <span>Thêm Dòng</span>
                    </button>
                  </div>
                </div>

                {/* Tìm nhanh từ Danh mục vật tư */}
                <div className="relative bg-blue-50/70 p-2.5 rounded-xl border border-blue-200/80">
                  <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
                    <div ref={quickCatalogInputWrapRef} className="relative flex-1">
                      <SmoothInput
                        type="text"
                        data-quick-search="modal"
                        delayMs={80}
                        value={quickCatalogQuery}
                        onFocus={() => setIsQuickCatalogOpen(true)}
                        onValueChange={(val) => {
                          setQuickCatalogQuery(val);
                          setIsQuickCatalogOpen(true);
                        }}
                        onPaste={handleQuickCatalogPaste}
                        placeholder="Tìm nhanh vật tư từ Danh mục (gõ Mã VT, Tên VT, Số kiện, Packing List hoặc Ctrl+V từ Excel)..."
                        className="w-full pl-9 pr-9 py-2 bg-white border border-blue-200 rounded-xl text-xs font-medium focus:ring-2 focus:ring-blue-500 outline-none shadow-xs"
                      />
                      <Search className="w-4 h-4 text-blue-600 absolute left-3 top-2.5 pointer-events-none" />
                      {quickCatalogQuery && (
                        <button
                          type="button"
                          onClick={() => {
                            setQuickCatalogQuery('');
                            setIsQuickCatalogOpen(false);
                          }}
                          className="p-1 hover:bg-slate-200 rounded absolute right-2.5 top-1.5 text-slate-400"
                        >
                          <X className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        setCatalogTargetRowIdx(null);
                        setCatalogSearch('');
                        setCatalogCategoryFilter('all');
                        setCatalogPage(1);
                        setIsCatalogModalOpen(true);
                      }}
                      className="inline-flex items-center justify-center gap-1.5 px-3 py-2 bg-white hover:bg-blue-50 text-blue-700 border border-blue-300 rounded-xl text-xs font-semibold shadow-xs transition whitespace-nowrap min-h-[36px]"
                    >
                      <PackageSearch className="w-3.5 h-3.5" />
                      <span>Chọn từ Danh mục ({materials.length.toLocaleString('vi-VN')})</span>
                    </button>
                  </div>

                  {isQuickCatalogOpen && (
                    <div
                      ref={quickCatalogDropdownRef}
                      className="absolute left-2.5 right-2.5 top-full mt-1.5 bg-white rounded-xl shadow-2xl border border-slate-200 z-40 max-h-72 overflow-y-auto animate-in fade-in slide-in-from-top-1"
                    >
                      <div className="p-2.5 bg-slate-50 border-b border-slate-100 flex items-center justify-between text-[11px] text-slate-600 font-semibold sticky top-0 z-10">
                        <span>
                          Danh mục vật tư ({quickCatalogSuggestions.length} kết quả
                          {quickCatalogQuery ? ` cho "${quickCatalogQuery}"` : ''})
                        </span>
                        <button
                          type="button"
                          onClick={() => setIsQuickCatalogOpen(false)}
                          className="text-slate-400 hover:text-slate-700 p-1 rounded"
                        >
                          <X className="w-3.5 h-3.5" />
                        </button>
                      </div>
                      {quickCatalogSuggestions.length === 0 ? (
                        <div className="p-6 text-center text-xs text-slate-400">
                          Không tìm thấy vật tư nào trong Danh mục. Bạn có thể nhập trực tiếp ở bảng bên dưới.
                        </div>
                      ) : (
                        <div className="divide-y divide-slate-100">
                          {quickCatalogSuggestions.map((m) => (
                            <div
                              key={m.id}
                              onClick={() => applyCatalogMaterialToTargetOrAppend(m, false)}
                              className="p-3 hover:bg-blue-50/70 cursor-pointer transition flex items-center justify-between gap-3 text-xs"
                            >
                              <div className="min-w-0 flex-1">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <span className="font-mono font-bold text-blue-700" data-user-content="true">
                                    {m.code}
                                  </span>
                                  {m.packageNo && m.packageNo !== 'N/A' && (
                                    <span className="px-1.5 py-0.5 bg-slate-100 text-slate-700 rounded text-[10px] font-mono">
                                      Kiện: {m.packageNo}
                                    </span>
                                  )}
                                  {m.category && !isPlaceholderCategoryValue(m.category) && (
                                    <span className="px-1.5 py-0.5 bg-indigo-50 text-indigo-700 rounded text-[10px]">
                                      {m.category}
                                    </span>
                                  )}
                                </div>
                                <div className="text-slate-800 font-semibold truncate mt-0.5" data-user-content="true">
                                  {m.name}
                                </div>
                              </div>
                              <div className="text-right shrink-0">
                                <div className="text-[11px] text-slate-500">ĐVT: {m.unit}</div>
                                <span className="mt-1 inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-blue-600 text-white text-[11px] font-bold">
                                  <Plus className="w-3 h-3" />
                                  <span>Thêm</span>
                                </span>
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 bg-slate-50 border border-slate-200/90 rounded-xl text-[11px] text-slate-600">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <ClipboardPaste className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                    <span>
                      Mẹo dán nhanh từ Excel: Copy nhiều dòng (hoặc nhiều cột) Mã VT, Tên VT, Số kiện, Mã lô, Bản vẽ, SL, ĐVT, KL, Đơn giá, Vị trí... rồi Ctrl+V trực tiếp vào ô trong bảng.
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
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>
                )}

                <div className="border border-slate-200 rounded-xl overflow-clip bg-white">
                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-xs min-w-[1760px]">
                      <thead className="bg-slate-100 text-slate-700 font-semibold border-b border-slate-200">
                        <tr>
                          <th className="p-2 w-11 text-center">STT</th>
                          <th className="p-2 min-w-[220px]">Mã vật tư</th>
                          <th className="p-2 min-w-[290px]">Tên vật tư (*)</th>
                          <th className="p-2 min-w-[165px]">Số kiện (Package No.)</th>
                          <th className="p-2 min-w-[140px]">Mã lô</th>
                          <th className="p-2 min-w-[145px]">Bản vẽ</th>
                          <th className="p-2 min-w-[115px] text-right">Số lượng</th>
                          <th className="p-2 min-w-[85px] text-center">ĐVT</th>
                          <th className="p-2 min-w-[125px] text-right">Khối lượng (Kg)</th>
                          <th className="p-2 min-w-[130px] text-right">Đơn giá (VNĐ)</th>
                          <th className="p-2 min-w-[130px] text-right">Thành tiền</th>
                          <th className="p-2 min-w-[155px]">Vị trí lưu kho/bãi</th>
                          <th className="p-2 min-w-[180px]">Ghi chú</th>
                          <th className="p-2 w-14 text-center sticky right-0 bg-slate-100 z-10 shadow-[-2px_0_4px_rgba(0,0,0,0.06)] border-l border-slate-200">
                            Xóa
                          </th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {formItems.length === 0 ? (
                          <tr>
                            <td colSpan={14} className="p-8 text-center text-slate-400">
                              Chưa có dòng vật tư nào. Bấm <strong>"Chọn từ Danh mục"</strong> hoặc{' '}
                              <strong>"Thêm Dòng"</strong>.
                            </td>
                          </tr>
                        ) : visibleFormItems.length === 0 ? (
                          <tr>
                            <td colSpan={14} className="p-6 text-center text-slate-400">
                              Không có dòng vật tư nào khớp từ khóa lọc.
                            </td>
                          </tr>
                        ) : (
                          visibleFormItems.map(({ item, realIdx }) => (
                            <InboundItemRow
                              key={item.id || realIdx}
                              item={item}
                              realIdx={realIdx}
                              onUpdateField={updateItemRow}
                              onLiveEdit={handleLiveRowEdit}
                              onMaterialNameBlur={handleMaterialNameBlur}
                              onAutoCode={handleAutoGenerateRowMaterialCode}
                              onOpenCatalog={handleOpenCatalogForRow}
                              onPasteCell={handleItemCellPaste}
                              onRemove={removeItemRow}
                            />
                          ))
                        )}
                      </tbody>
                    </table>
                  </div>

                  {totalFormItemPages > 1 && (
                    <PaginationBar
                      currentPage={safeFormItemPage}
                      totalItems={totalFilteredFormItems}
                      pageSize={FORM_ITEM_PAGE_SIZE}
                      onPageChange={setFormItemPage}
                      itemLabel="dòng vật tư"
                      sticky
                    />
                  )}
                </div>

                {formItems.length > 0 && (
                  <div className="bg-slate-50 p-3 rounded-xl border border-slate-200 flex flex-col sm:flex-row sm:justify-between sm:items-center gap-2 text-xs font-semibold">
                    <span>TỔNG CỘNG: {formItems.length.toLocaleString('vi-VN')} mục hàng</span>
                    <div className="flex flex-wrap gap-4">
                      <span>
                        Tổng số lượng nhập:{' '}
                        <strong className="text-blue-700 tabular-nums">
                          {formTotals.totalQuantity.toLocaleString('vi-VN', {
                            maximumFractionDigits: 4
                          })}
                        </strong>
                      </span>
                      <span>
                        Tổng khối lượng nhập:{' '}
                        <strong className="text-emerald-700 tabular-nums">
                          {formTotals.totalWeightKg.toLocaleString('vi-VN', {
                            minimumFractionDigits: 0,
                            maximumFractionDigits: 2
                          })}{' '}
                          Kg
                        </strong>
                      </span>
                      {formTotals.totalAmount > 0 && (
                        <span>
                          Tổng thành tiền:{' '}
                          <strong className="text-slate-900 tabular-nums">
                            {formTotals.totalAmount.toLocaleString('vi-VN')} VNĐ
                          </strong>
                        </span>
                      )}
                    </div>
                  </div>
                )}
              </div>

            </div>

            <div className="px-4 sm:px-6 py-3.5 border-t border-slate-200 bg-slate-50 flex flex-wrap items-center justify-end gap-2 shrink-0">
              <button
                type="button"
                onClick={handleRequestCloseFormModal}
                className="px-4 py-2 rounded-xl border border-slate-300 bg-white hover:bg-slate-100 text-slate-700 text-xs font-semibold transition"
              >
                Hủy
              </button>
              <button
                ref={voucherSubmitBtnRef}
                type="submit"
                className={`inline-flex items-center gap-1.5 px-4 py-2 rounded-xl text-white text-xs font-bold shadow-sm transition ${
                  editingReceipt
                    ? 'bg-amber-600 hover:bg-amber-700'
                    : 'bg-blue-600 hover:bg-blue-700'
                }`}
              >
                <Save className="w-4 h-4" />
                <span>
                  {editingReceipt
                    ? 'Lưu Cập Nhật Phiếu Nhập Kho'
                    : 'Lưu Phiếu Nhập Kho'}
                </span>
              </button>
            </div>
          </form>
        </div>
      </div>

      {/* Modal Chọn Vật Tư Từ Danh Mục */}
      {isCatalogModalOpen && (
        <div className={`fixed inset-0 ${pickerZIndexClass} flex items-center justify-center bg-slate-900/60 backdrop-blur-sm p-2 sm:p-4 overscroll-contain`}>
          <ModalGuard
            title="Chọn Vật Tư Từ Danh Mục"
            priority={guardPriority + 10}
            onClose={() => {
              setIsCatalogModalOpen(false);
              setCatalogTargetRowIdx(null);
            }}
          />
          <div className="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-[95vw] 2xl:max-w-[1520px] max-h-[90dvh] flex flex-col overflow-hidden animate-in zoom-in-95">
            <div className="shrink-0 p-3.5 sm:p-4 border-b border-slate-100 bg-slate-50 flex items-center justify-between gap-2">
              <div className="min-w-0">
                <h4 className="font-bold text-slate-900 text-sm sm:text-base truncate">
                  {catalogTargetRowIdx !== null
                    ? `Chọn Vật Tư Cho Dòng #${catalogTargetRowIdx + 1}`
                    : 'Chọn Vật Tư Từ Danh Mục Có Sẵn'}
                </h4>
                <p className="text-xs text-slate-500 line-clamp-1">
                  Tích chọn nhanh nhiều vật tư hoặc nhấp đúp để đưa vào phiếu nhập kho
                </p>
              </div>
              <ModalCloseButton
                onClick={() => {
                  setIsCatalogModalOpen(false);
                  setCatalogTargetRowIdx(null);
                }}
              />
            </div>

            <div className="shrink-0 p-3.5 sm:p-4 border-b border-slate-100 flex flex-col sm:flex-row gap-2.5">
              <div className="relative flex-1">
                <SmoothInput
                  type="text"
                  data-quick-search="modal"
                  value={catalogSearch}
                  onValueChange={(val) => {
                    setCatalogSearch(val);
                    setCatalogPage(1);
                  }}
                  placeholder="Tìm nhanh Mã vật tư, Tên vật tư, Số kiện, Packing List, Bản vẽ..."
                  className="w-full pl-9 pr-4 py-2.5 sm:py-2 bg-slate-50 border border-slate-200 rounded-xl text-base sm:text-xs focus:bg-white focus:ring-2 focus:ring-blue-500 outline-none"
                />
                <Search className="w-4 h-4 text-slate-400 absolute left-3 top-3 sm:top-2.5" />
              </div>

              <div className="w-full sm:w-64 min-w-0">
                <select
                  value={catalogCategoryFilter}
                  onChange={(e) => {
                    setCatalogCategoryFilter(e.target.value);
                    setCatalogPage(1);
                  }}
                  className="w-full min-w-0 px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs font-semibold focus:bg-white focus:ring-2 focus:ring-blue-500 outline-none truncate"
                >
                  <option value="all">Tất cả hạng mục ({availableCategories.length})</option>
                  {availableCategories.map((c) => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="flex-1 min-h-0 p-3.5 sm:p-4 flex flex-col">
              <div className="flex-1 min-h-0 border border-slate-200 rounded-xl overflow-hidden bg-white flex flex-col">
                <div className="flex-1 min-h-0 overflow-x-auto overflow-y-auto overscroll-contain">
                  <table
                    data-no-sticky-header="true"
                    className="w-full min-w-[960px] text-left text-xs border-separate border-spacing-0"
                  >
                    <thead className="bg-slate-100 text-slate-700 font-semibold">
                      <tr>
                        <th className="p-3 whitespace-nowrap sticky top-0 z-20 bg-slate-100 border-b border-slate-200">Mã Vật Tư</th>
                        <th className="p-3 min-w-[260px] sticky top-0 z-20 bg-slate-100 border-b border-slate-200">Tên Vật Tư</th>
                        <th className="p-3 text-center sticky top-0 z-20 bg-slate-100 border-b border-slate-200">ĐVT</th>
                        <th className="p-3 sticky top-0 z-20 bg-slate-100 border-b border-slate-200">Số Kiện</th>
                        <th className="p-3 sticky top-0 z-20 bg-slate-100 border-b border-slate-200">Hạng Mục</th>
                        <th className="p-3 sticky top-0 z-20 bg-slate-100 border-b border-slate-200">Bản Vẽ</th>
                        {catalogTargetRowIdx === null && (
                          <th className="p-3 w-20 text-center whitespace-nowrap sticky top-0 z-20 bg-slate-100 border-b border-slate-200">
                            <label
                              className="inline-flex items-center justify-center gap-1.5 cursor-pointer select-none"
                              title={
                                isAllCatalogPageSelected
                                  ? 'Bỏ chọn tất cả vật tư trên trang này'
                                  : 'Chọn tất cả vật tư trên trang này'
                              }
                            >
                              <input
                                type="checkbox"
                                checked={isAllCatalogPageSelected}
                                disabled={pagedCatalogMaterials.length === 0}
                                ref={(el) => {
                                  if (el) el.indeterminate = isSomeCatalogPageSelected;
                                }}
                                onChange={toggleSelectCatalogPage}
                                className="w-4 h-4 rounded text-blue-600 focus:ring-blue-500 border-slate-300 cursor-pointer disabled:opacity-40"
                              />
                              <span>Chọn</span>
                            </label>
                          </th>
                        )}
                        <th className="p-3 w-28 text-center whitespace-nowrap sticky top-0 z-20 bg-slate-100 border-b border-slate-200">Thao tác</th>
                      </tr>
                    </thead>
                    <tbody className="[&_td]:border-b [&_td]:border-slate-100">
                      {pagedCatalogMaterials.length === 0 ? (
                        <tr>
                          <td
                            colSpan={catalogTargetRowIdx === null ? 8 : 7}
                            className="p-8 text-center text-slate-400"
                          >
                            Không tìm thấy vật tư nào trong Danh mục.
                          </td>
                        </tr>
                      ) : (
                        pagedCatalogMaterials.map((mat) => {
                          const isSelected = selectedCatalogCodeSet.has(getCatalogItemMatchKey(mat));
                          return (
                            <tr
                              key={mat.id}
                              onDoubleClick={() => applyCatalogMaterialToTargetOrAppend(mat, true)}
                              onClick={() => toggleCatalogItemSelection(mat)}
                              className={`cursor-pointer select-none transition-colors ${
                                isSelected ? 'bg-blue-50/70 hover:bg-blue-100/60' : 'hover:bg-slate-50'
                              }`}
                              title={
                                catalogTargetRowIdx !== null
                                  ? `Bấm để chọn vật tư cho dòng #${catalogTargetRowIdx + 1}`
                                  : "Tích chọn nhiều mục hoặc nhấp đúp để đưa ngay vào phiếu nhập"
                              }
                            >
                              <td className="p-3 font-mono font-bold text-blue-700 whitespace-nowrap" data-user-content="true">
                                {mat.code}
                              </td>
                              <td className="p-3 font-semibold text-slate-900" data-user-content="true">
                                {mat.name}
                              </td>
                              <td className="p-3 text-center" data-user-content="true">
                                {mat.unit}
                              </td>
                              <td className="p-3 font-mono text-slate-700" data-user-content="true">
                                {mat.packageNo && mat.packageNo !== 'N/A' ? mat.packageNo : '-'}
                              </td>
                              <td className="p-3 text-slate-600" data-user-content="true">
                                {mat.category && !isPlaceholderCategoryValue(mat.category)
                                  ? mat.category
                                  : '-'}
                              </td>
                              <td className="p-3 font-mono text-slate-600" data-user-content="true">
                                {mat.drawingNo && mat.drawingNo !== 'N/A' ? mat.drawingNo : '-'}
                              </td>
                              {catalogTargetRowIdx === null && (
                                <td
                                  className="p-2.5 text-center"
                                  onClick={(e) => e.stopPropagation()}
                                >
                                  <input
                                    type="checkbox"
                                    checked={isSelected}
                                    onChange={() => toggleCatalogItemSelection(mat)}
                                    className="w-4 h-4 rounded text-blue-600 focus:ring-blue-500 border-slate-300 cursor-pointer"
                                    title={
                                      isSelected
                                        ? `Bỏ chọn vật tư ${mat.code}`
                                        : `Chọn nhập kho vật tư ${mat.code}`
                                    }
                                  />
                                </td>
                              )}
                              <td
                                className="p-2.5 text-center"
                                onClick={(e) => e.stopPropagation()}
                              >
                                <button
                                  type="button"
                                  onClick={() => applyCatalogMaterialToTargetOrAppend(mat, true)}
                                  className={`px-2.5 py-1 rounded-lg text-xs font-bold transition shadow-xs inline-flex items-center gap-1 ${
                                    isSelected && catalogTargetRowIdx === null
                                      ? 'bg-emerald-600 hover:bg-emerald-700 text-white'
                                      : 'bg-blue-600 hover:bg-blue-700 text-white'
                                  }`}
                                  title="Đưa ngay vào phiếu nhập và đóng hộp thoại"
                                >
                                  {isSelected && catalogTargetRowIdx === null ? (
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

            <PaginationBar
              currentPage={catalogPage}
              totalItems={filteredCatalogMaterials.length}
              pageSize={catalogPageSize}
              onPageChange={setCatalogPage}
              onPageSizeChange={setCatalogPageSize}
              pageSizeOptions={[50, 100, 200]}
              itemLabel="vật tư"
              className="shrink-0 bg-white border-t border-slate-200 shadow-[0_-4px_12px_-4px_rgba(15,23,42,0.06)]"
            />

            {catalogTargetRowIdx === null && (
              <div className="shrink-0 p-3.5 sm:p-4 border-t border-slate-200 bg-slate-50 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
                <div className="text-xs text-slate-600 flex flex-wrap items-center gap-1.5">
                  <span>
                    Đã chọn trong phiếu nhập:{' '}
                    <strong className="text-blue-700 font-bold tabular-nums">
                      {nonBlankFormItemsCount.toLocaleString('vi-VN')}
                    </strong>{' '}
                    mục hàng
                  </span>
                  {filteredCatalogMaterials.length > 0 && (
                    <span className="text-slate-400">
                      ({selectedFilteredCatalogCount.toLocaleString('vi-VN')}/
                      {filteredCatalogMaterials.length.toLocaleString('vi-VN')} vật tư đang hiển thị)
                    </span>
                  )}
                </div>

                <div className="flex flex-wrap items-center justify-end gap-2">
                  {filteredCatalogMaterials.length > pagedCatalogMaterials.length &&
                    selectedFilteredCatalogCount < filteredCatalogMaterials.length && (
                      <button
                        type="button"
                        onClick={selectAllFilteredCatalog}
                        className="px-3 py-2 bg-white hover:bg-blue-50 text-blue-700 border border-blue-200 rounded-xl text-xs font-semibold transition min-h-[38px]"
                      >
                        Chọn hết {filteredCatalogMaterials.length.toLocaleString('vi-VN')} kết quả lọc
                      </button>
                    )}

                  {selectedFilteredCatalogCount > 0 && (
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
                      setFormItemSearch('');
                      if (nonBlankFormItemsCount > 0) {
                        setFormItemPage(
                          Math.max(1, Math.ceil(formItems.length / FORM_ITEM_PAGE_SIZE))
                        );
                        onToast?.(
                          `Đã cập nhật ${nonBlankFormItemsCount.toLocaleString('vi-VN')} mục vào phiếu nhập kho!`,
                          'success'
                        );
                      }
                    }}
                    className="px-5 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-xl text-xs font-bold shadow-sm shadow-blue-500/20 transition active:scale-95 min-h-[38px]"
                  >
                    Xong ({nonBlankFormItemsCount.toLocaleString('vi-VN')} mục)
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </>
  );
};
