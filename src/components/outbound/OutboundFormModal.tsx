import React, { useState, useEffect, useLayoutEffect, useMemo, useRef, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { useAuth } from '../../context/AuthContext';
import {
  OutboundReceipt,
  OutboundItemDetail,
  Warehouse,
  InventoryStockRecord,
  MaterialItem
} from '../../types/inventory';
import { StorageService } from '../../services/storage';
import { PaginationBar } from '../common/PaginationBar';
import { SmoothInput } from '../common/SmoothInput';
import { ModalGuard, ModalCloseButton, useModal } from '../../context/ModalContext';
import {
  computeOutboundHeaderSnapshot,
  areOutboundItemsEqual,
  hasFormSnapshotChanged
} from '../../utils/voucherFormDirty';
import { formatExcelDate } from '../../services/excelService';
import {
  cleanMaterialCode,
  cleanMaterialText,
  normalizeMaterialNameLookupKey,
  buildNormalizedSearchTerms,
  matchesSearchField,
  normKey,
  normUserKey,
  roundQty,
  sumOutboundItems,
  generateNextOutboundVoucherCode,
  resolveEditedOutboundVoucherCode,
  voucherCodeHasDatePrecision,
  deriveWarehouseAbbrev,
  collectUsedMaterialCodeKeys,
  generateUniqueMaterialCode,
  getAuthorizedWarehouses,
  isWarehouseAuthorized
} from '../../utils/additiveMerge';
import {
  getDisplayDrawingText,
  matchesInventoryStockSearch
} from '../../utils/inventoryStockSearch';
import { generateSequentialMaterialCode } from '../../utils/materialCodeGenerator';
import { looksLikePycCode } from '../../utils/outboundVoucherRepair';
import {
  applyExcelPasteToOutboundItems,
  parseExcelClipboardGrid,
  shouldHandleBulkExcelPaste,
  type OutboundPasteField
} from '../../utils/inboundExcelPaste';
import { getCurrentUserIdentifier } from '../../utils/voucherAudit';
import {
  applySuggestedPackageToOutboundRow,
  buildStockPackageIndex,
  countAvailablePackagesForRow,
  findAvailablePackagesForMaterial,
  type PackageSuggestionItem
} from '../../utils/outboundPackageSuggest';
import {
  ArrowUpRight,
  Plus,
  Search,
  Pencil,
  Trash2,
  CheckCircle2,
  AlertCircle,
  RefreshCw,
  X,
  Package,
  Check,
  ClipboardPaste,
  Hash,
  ChevronDown,
  MapPin
} from 'lucide-react';

const FORM_ITEM_PAGE_SIZE = 100;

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

function getStockItemMatchKey(item: {
  packingListNo?: string;
  shipment?: string;
  materialCode?: string;
  materialName?: string;
  packageNo?: string;
  batchCode?: string;
  drawingNo?: string;
  category?: string;
}): string {
  const norm = (v?: string) => {
    const trimmed = (v || '').trim();
    return !trimmed || trimmed.toUpperCase() === 'N/A' ? 'N/A' : trimmed.toUpperCase();
  };
  const pl = norm(item.packingListNo);
  const shp = norm(item.shipment);
  const code = norm(item.materialCode);
  const name = norm(item.materialName);
  const pkg = norm(item.packageNo);
  const dwg = norm(item.drawingNo);
  const cat = norm(item.category);
  return `${pl}__${shp}__${code}__${name}__${pkg}__${dwg}__${cat}`;
}

function buildOutboundItemFromStock(st: InventoryStockRecord, idxOffset = 0): OutboundItemDetail {
  const defaultQty = st.currentQuantity > 0 ? roundQty(st.currentQuantity) : 0;
  const defaultWeight = Math.max(0, Math.round((Number(st.currentWeightKg) || 0) * 100) / 100);

  return {
    id: `out-item-${Date.now()}-${idxOffset}-${Math.random().toString(36).substring(2, 6)}`,
    materialCode: st.materialCode,
    materialName: st.materialName,
    unit: st.unit,
    batchCode: '',
    packingListNo: st.packingListNo,
    shipment: st.shipment,
    packageNo: st.packageNo,
    packageName: st.packageName,
    category: st.category,
    drawingNo: st.drawingNo,
    manufacturer: st.manufacturer,
    supplier: st.supplier,
    quantity: defaultQty,
    weightKg: defaultWeight,
    purpose: '',
    note: ''
  };
}

function computeRestoredStockRecords(
  editingReceipt: OutboundReceipt | null,
  isAdmin: boolean,
  allowedWarehouseIds?: string[]
): InventoryStockRecord[] {
  const baseStock = StorageService.calculateInventoryRecords(
    isAdmin ? undefined : { allowedWarehouseIds }
  ).map((r) => ({ ...r }));

  // Khi Admin đang sửa một phiếu xuất cũ, cộng hoàn tạm thời số lượng/khối lượng của chính phiếu đó
  // để mặt hàng đã xuất bởi phiếu này vẫn hiển thị đúng tồn kho khả dụng trước khi xuất
  if (editingReceipt) {
    const stockIndexMap = new Map<string, number>();
    for (let i = 0; i < baseStock.length; i++) {
      const s = baseStock[i];
      const key = `${s.warehouseId}__${s.packingListNo}__${s.shipment}__${s.materialCode}__${s.materialName}__${s.packageNo}__${s.drawingNo}__${s.category}`;
      stockIndexMap.set(key, i);
    }
    for (let j = 0; j < (editingReceipt.items || []).length; j++) {
      const it = editingReceipt.items[j];
      const key = `${editingReceipt.warehouseId}__${it.packingListNo || 'N/A'}__${it.shipment || 'N/A'}__${it.materialCode || 'N/A'}__${it.materialName || 'N/A'}__${it.packageNo || 'N/A'}__${it.drawingNo || 'N/A'}__${it.category || 'N/A'}`;
      const idx = stockIndexMap.get(key);
      if (idx !== undefined) {
        baseStock[idx].currentQuantity = roundQty(
          baseStock[idx].currentQuantity + roundQty(it.quantity)
        );
        baseStock[idx].currentWeightKg =
          Math.round((baseStock[idx].currentWeightKg + (Number(it.weightKg) || 0)) * 100) / 100;
      }
    }
  }

  return baseStock;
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

interface OutboundItemRowProps {
  item: OutboundItemDetail;
  realIdx: number;
  selectedWarehouseId: string;
  stockPackageIndex: ReturnType<typeof buildStockPackageIndex>;
  isPkgDropdownOpen: boolean;
  onUpdateField: (rowIdx: number, field: keyof OutboundItemDetail, value: any) => void;
  onLiveEdit: (rowId: string, field: keyof OutboundItemDetail, value: any) => void;
  onMaterialNameBlur: (rowIdx: number) => void;
  onAutoCode: (rowIdx: number) => void;
  onOpenPkgDropdown: (rowIdx: number, inputEl: HTMLInputElement | null, filterByQuery?: boolean) => void;
  onPkgKeyDown: (e: React.KeyboardEvent<HTMLInputElement>, rowIdx: number, isThisRowOpen: boolean) => void;
  onTogglePkgDropdown: (rowIdx: number, inputEl: HTMLInputElement | null, isThisRowOpen: boolean) => void;
  onPasteCell: (
    e: React.ClipboardEvent<HTMLInputElement>,
    rowIdx: number,
    field: OutboundPasteField
  ) => void;
  onRemove: (rowIdx: number) => void;
}

const OutboundItemRow = React.memo<OutboundItemRowProps>(
  ({
    item,
    realIdx,
    selectedWarehouseId,
    stockPackageIndex,
    isPkgDropdownOpen,
    onUpdateField,
    onLiveEdit,
    onMaterialNameBlur,
    onAutoCode,
    onOpenPkgDropdown,
    onPkgKeyDown,
    onTogglePkgDropdown,
    onPasteCell,
    onRemove
  }) => {
    const pkgCountInfo = countAvailablePackagesForRow(
      stockPackageIndex,
      item.materialCode,
      item.materialName,
      selectedWarehouseId
    );
    const pkgPlaceholder =
      pkgCountInfo.count > 1
        ? `Chọn kiện (${pkgCountInfo.count} tồn)...`
        : pkgCountInfo.count === 1
          ? '1 kiện còn tồn...'
          : 'PKG-01/15...';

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
          {item.packingListNo && item.packingListNo !== 'N/A' && (
            <span className="text-[10px] text-slate-400 font-mono block mt-0.5 truncate">
              PL: {item.packingListNo}
              {item.shipment && item.shipment !== 'N/A' ? ` • Sh: ${item.shipment}` : ''}
            </span>
          )}
        </td>
        <td className="p-2">
          <div className="relative flex items-center">
            <SmoothInput
              type="text"
              delayMs={120}
              flushOnBlur
              flushOnEnter
              value={item.packageNo && item.packageNo !== 'N/A' ? item.packageNo : ''}
              onFocus={(e) => onOpenPkgDropdown(realIdx, e.currentTarget, false)}
              onClick={(e) => onOpenPkgDropdown(realIdx, e.currentTarget, false)}
              onLiveChange={(val) => onLiveEdit(item.id, 'packageNo', val)}
              onValueChange={(val) => onUpdateField(realIdx, 'packageNo', val)}
              onKeyDown={(e) => onPkgKeyDown(e, realIdx, isPkgDropdownOpen)}
              onPaste={(e) => onPasteCell(e, realIdx, 'packageNo')}
              placeholder={pkgPlaceholder}
              autoComplete="off"
              className={`w-full pl-2 py-1 bg-white border rounded font-mono outline-none text-xs transition ${
                pkgCountInfo.count > 0 ? 'pr-12' : 'pr-2'
              } ${
                isPkgDropdownOpen
                  ? 'border-blue-500 ring-2 ring-blue-500/20'
                  : pkgCountInfo.count > 1 && (!item.packageNo || item.packageNo === 'N/A')
                    ? 'border-emerald-400 bg-emerald-50/30 focus:border-blue-500'
                    : 'border-slate-200 focus:border-blue-500'
              }`}
            />
            {pkgCountInfo.count > 0 && (
              <button
                type="button"
                tabIndex={-1}
                onMouseDown={(e) => e.preventDefault()}
                onClick={(e) => {
                  const inputEl = e.currentTarget
                    .previousElementSibling as HTMLInputElement | null;
                  onTogglePkgDropdown(realIdx, inputEl, isPkgDropdownOpen);
                }}
                title={`Có ${pkgCountInfo.count} kiện còn tồn kho cho vật tư này — Bấm để chọn kiện`}
                className={`absolute right-1 top-1/2 -translate-y-1/2 inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[10px] font-bold transition cursor-pointer ${
                  pkgCountInfo.inSelectedWarehouse
                    ? 'bg-emerald-50 hover:bg-emerald-100 text-emerald-700 border border-emerald-200'
                    : 'bg-amber-50 hover:bg-amber-100 text-amber-700 border border-amber-200'
                }`}
              >
                <span>{pkgCountInfo.count}</span>
                <ChevronDown
                  className={`w-3 h-3 transition-transform ${
                    isPkgDropdownOpen ? 'rotate-180' : ''
                  }`}
                />
              </button>
            )}
          </div>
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
            placeholder="76C-061.35"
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
            className="w-full px-2 py-1 bg-white border border-slate-200 rounded font-mono outline-none text-xs focus:border-blue-500"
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
        <td className="p-2">
          <SmoothInput
            type="text"
            delayMs={120}
            flushOnBlur
            flushOnEnter
            value={item.note ?? item.purpose ?? ''}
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
OutboundItemRow.displayName = 'OutboundItemRow';

export interface OutboundFormModalProps {
  isOpen: boolean;
  editingReceipt: OutboundReceipt | null;
  onClose: () => void;
  onSaved?: (receipt: OutboundReceipt, mode: 'create' | 'edit') => void;
  onToast?: (message: string, type?: 'success' | 'error') => void;
  modalZIndexClass?: string;
  pickerZIndexClass?: string;
  guardPriority?: number;
}

export const OutboundFormModal: React.FC<OutboundFormModalProps> = ({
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

  const [receipts, setReceipts] = useState<OutboundReceipt[]>([]);
  const [warehouses, setWarehouses] = useState<Warehouse[]>([]);
  const [stockRecords, setStockRecords] = useState<InventoryStockRecord[]>([]);
  const [materials, setMaterials] = useState<MaterialItem[]>([]);

  // Form Outbound (Theo mẫu QN-OPR-PR11-FM06)
  const [issueCode, setIssueCode] = useState('');
  const [isCodeManuallyEdited, setIsCodeManuallyEdited] = useState(false);
  const [issueDate, setIssueDate] = useState(new Date().toISOString().slice(0, 10));
  const [selectedWarehouseId, setSelectedWarehouseId] = useState('');
  const [formDepartmentName, setFormDepartmentName] = useState('');
  const [recipientName, setRecipientName] = useState('');
  const [recipientDepartment, setRecipientDepartment] = useState('');
  const [formRequestNo, setFormRequestNo] = useState('');
  const [formNotes, setFormNotes] = useState('');
  const [formCategory, setFormCategory] = useState('');

  const lastEditScopeRef = useRef<{
    year: string;
    whId: string;
    date: string;
    origWhId: string;
  } | null>(null);
  const initialHeaderSnapshotRef = useRef<string | null>(null);
  const initialItemsRef = useRef<OutboundItemDetail[]>([]);
  const initialItemByIdRef = useRef<Map<string, OutboundItemDetail>>(new Map());
  const dirtyItemIdsRef = useRef<Set<string>>(new Set());
  const structuralItemsDirtyRef = useRef<boolean>(false);
  const [itemsDirty, setItemsDirty] = useState(false);
  const [blankCodeNamedCount, setBlankCodeNamedCount] = useState(0);
  const totalsAccRef = useRef({ totalQuantity: 0, totalWeightKg: 0 });
  const [formTotals, setFormTotals] = useState({ totalQuantity: 0, totalWeightKg: 0 });
  const liveHeaderRef = useRef<Record<string, string>>({});
  const liveRowEditsRef = useRef<Map<string, Partial<OutboundItemDetail>>>(new Map());
  const voucherFormRef = useRef<HTMLFormElement | null>(null);
  const voucherSubmitBtnRef = useRef<HTMLButtonElement | null>(null);

  const [formOutboundType, setFormOutboundType] = useState<'issue' | 'transfer'>('issue');
  const [formItems, setFormItems] = useState<OutboundItemDetail[]>([]);
  const formItemsRef = useRef<OutboundItemDetail[]>([]);
  formItemsRef.current = formItems;
  const [formItemSearch, setFormItemSearch] = useState('');
  const [formItemPage, setFormItemPage] = useState(1);
  const [formError, setFormError] = useState('');

  // Hộp thoại chọn từ tồn kho (lazy-loaded & phân trang)
  const [isPickStockOpen, setIsPickStockOpen] = useState(false);
  const [stockSearch, setStockSearch] = useState('');
  const [stockPickerWarehouseFilter, setStockPickerWarehouseFilter] = useState<string>('all');
  const [stockPage, setStockPage] = useState(1);
  const [stockPageSize, setStockPageSize] = useState(50);

  // Thanh tìm kiếm nhanh từ tồn kho trực tiếp trong Form lập phiếu
  const [quickStockQuery, setQuickStockQuery] = useState('');
  const [isQuickStockOpen, setIsQuickStockOpen] = useState(false);
  const quickStockInputWrapRef = useRef<HTMLDivElement | null>(null);
  const quickStockDropdownRef = useRef<HTMLDivElement | null>(null);
  const [pasteNotice, setPasteNotice] = useState<string | null>(null);
  const pasteNoticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Gợi ý Số kiện (Package No.) còn tồn kho theo Mã/Tên vật tư trên từng dòng phiếu xuất
  const [activePkgDropdown, setActivePkgDropdown] = useState<{
    rowIdx: number;
    filterByQuery: boolean;
  } | null>(null);
  const [highlightedPkgIdx, setHighlightedPkgIdx] = useState(0);
  const activePkgInputRef = useRef<HTMLInputElement | null>(null);
  const pkgDropdownPortalRef = useRef<HTMLDivElement | null>(null);

  // Ghi nhớ các dòng đang sử dụng mã vật tư tạo tự động theo quy tắc Kho-Hạng mục-STT
  const autoCodedRowIdsRef = useRef<Set<string>>(new Set());

  const authorizedWarehouses = useMemo(
    () => getAuthorizedWarehouses(warehouses, currentUser),
    [warehouses, currentUser]
  );

  const allowedWarehouseIds = useMemo(
    () => (isAdmin ? undefined : authorizedWarehouses.map((w) => w.id)),
    [isAdmin, authorizedWarehouses]
  );

  const syncTotalsFromItems = useCallback((items: readonly OutboundItemDetail[]) => {
    let totalQty = 0;
    let totalWeight = 0;
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      totalQty += roundQty(it.quantity);
      totalWeight += Number(it.weightKg) || 0;
    }
    totalsAccRef.current = { totalQuantity: totalQty, totalWeightKg: totalWeight };
    setFormTotals({
      totalQuantity: roundQty(totalQty),
      totalWeightKg: Math.round(totalWeight * 100) / 100
    });
  }, []);

  const applyTotalsDeltaForRow = useCallback(
    (prevRow: OutboundItemDetail, nextRow: OutboundItemDetail) => {
      const dQty = roundQty(nextRow.quantity) - roundQty(prevRow.quantity);
      const dWeight = (Number(nextRow.weightKg) || 0) - (Number(prevRow.weightKg) || 0);
      if (dQty === 0 && dWeight === 0) return;

      const acc = totalsAccRef.current;
      acc.totalQuantity += dQty;
      acc.totalWeightKg += dWeight;
      setFormTotals({
        totalQuantity: roundQty(acc.totalQuantity),
        totalWeightKg: Math.round(acc.totalWeightKg * 100) / 100
      });
    },
    []
  );

  const resetItemsBaseline = useCallback(
    (items: OutboundItemDetail[]) => {
      initialItemsRef.current = items;
      const byId = new Map<string, OutboundItemDetail>();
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

  const syncItemDirtyForRow = useCallback((nextRow: OutboundItemDetail) => {
    if (structuralItemsDirtyRef.current) return;
    const orig = initialItemByIdRef.current.get(nextRow.id);
    if (!orig || !areOutboundItemsEqual(orig, nextRow)) {
      dirtyItemIdsRef.current.add(nextRow.id);
    } else {
      dirtyItemIdsRef.current.delete(nextRow.id);
    }
    const nextDirty = dirtyItemIdsRef.current.size > 0;
    setItemsDirty((prev) => (prev !== nextDirty ? nextDirty : prev));
  }, []);

  const recomputeStructuralItemsDirty = useCallback((nextItems: readonly OutboundItemDetail[]) => {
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
      if (!areOutboundItemsEqual(initial[i], nextItems[i])) {
        dirtySet.add(nextItems[i].id);
      }
    }
    structuralItemsDirtyRef.current = false;
    dirtyItemIdsRef.current = dirtySet;
    const nextDirty = dirtySet.size > 0;
    setItemsDirty((prev) => (prev !== nextDirty ? nextDirty : prev));
  }, []);

  const syncDerivedForBatchItems = useCallback(
    (nextItems: OutboundItemDetail[]) => {
      recomputeStructuralItemsDirty(nextItems);
      setBlankCodeNamedCount(countBlankCodeNamedRows(nextItems));
      syncTotalsFromItems(nextItems);
    },
    [recomputeStructuralItemsDirty, syncTotalsFromItems]
  );

  const handleLiveRowEdit = useCallback(
    (rowId: string, field: keyof OutboundItemDetail, value: any) => {
      let patch = liveRowEditsRef.current.get(rowId);
      if (!patch) {
        patch = {};
        liveRowEditsRef.current.set(rowId, patch);
      }
      (patch as Record<string, any>)[field] = value;
    },
    []
  );

  const closePackageDropdown = useCallback(() => {
    setActivePkgDropdown(null);
    setHighlightedPkgIdx(0);
    activePkgInputRef.current = null;
  }, []);

  const positionPackageDropdown = useCallback(() => {
    const inputEl = activePkgInputRef.current;
    const portalEl = pkgDropdownPortalRef.current;
    if (!inputEl || !portalEl) return;

    const rect = inputEl.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const margin = 8;
    const width = Math.min(460, Math.max(290, vw - margin * 2));
    const left = Math.max(margin, Math.min(rect.left, vw - width - margin));

    const spaceBelow = vh - rect.bottom - margin;
    const spaceAbove = rect.top - margin;
    const preferredMaxH = 320;
    const openUpward = spaceBelow < 220 && spaceAbove > spaceBelow;

    portalEl.style.left = `${Math.round(left)}px`;
    portalEl.style.width = `${Math.round(width)}px`;

    if (openUpward) {
      const maxH = Math.max(160, Math.min(preferredMaxH, spaceAbove - 4));
      portalEl.style.top = 'auto';
      portalEl.style.bottom = `${Math.round(vh - rect.top + 4)}px`;
      portalEl.style.maxHeight = `${Math.round(maxH)}px`;
    } else {
      const maxH = Math.max(160, Math.min(preferredMaxH, spaceBelow - 4));
      portalEl.style.bottom = 'auto';
      portalEl.style.top = `${Math.round(rect.bottom + 4)}px`;
      portalEl.style.maxHeight = `${Math.round(maxH)}px`;
    }
  }, []);

  const openPackageDropdown = useCallback(
    (rowIdx: number, inputEl: HTMLInputElement | null, filterByQuery = false) => {
      activePkgInputRef.current = inputEl;
      setHighlightedPkgIdx(0);
      setActivePkgDropdown((prev) => {
        if (prev && prev.rowIdx === rowIdx && prev.filterByQuery === filterByQuery) {
          return prev;
        }
        return { rowIdx, filterByQuery };
      });
    },
    []
  );

  // Đồng bộ dữ liệu tham chiếu khi modal đang mở
  useEffect(() => {
    if (!isOpen) {
      autoCodedRowIdsRef.current.clear();
      closePackageDropdown();
      setIsQuickStockOpen(false);
      setIsPickStockOpen(false);
      setPasteNotice(null);
      if (pasteNoticeTimerRef.current) {
        clearTimeout(pasteNoticeTimerRef.current);
        pasteNoticeTimerRef.current = null;
      }
      return;
    }

    const syncLists = () => {
      const whList = StorageService.getWarehouses();
      const allowedWhIds = isAdmin
        ? undefined
        : getAuthorizedWarehouses(whList, currentUser).map((w) => w.id);
      setReceipts(StorageService.getOutboundReceipts());
      setWarehouses(whList);
      setMaterials(StorageService.getMaterials());
      setStockRecords(computeRestoredStockRecords(editingReceipt, isAdmin, allowedWhIds));
    };
    syncLists();
    return StorageService.subscribe(syncLists);
  }, [isOpen, editingReceipt, isAdmin, currentUser, closePackageDropdown]);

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
    if (!isQuickStockOpen) return;
    const handleOutsidePointerDown = (event: MouseEvent | TouchEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (quickStockInputWrapRef.current?.contains(target)) return;
      if (quickStockDropdownRef.current?.contains(target)) return;
      setIsQuickStockOpen(false);
    };
    document.addEventListener('mousedown', handleOutsidePointerDown, true);
    document.addEventListener('touchstart', handleOutsidePointerDown, true);
    return () => {
      document.removeEventListener('mousedown', handleOutsidePointerDown, true);
      document.removeEventListener('touchstart', handleOutsidePointerDown, true);
    };
  }, [isQuickStockOpen]);

  // Khởi tạo toàn bộ trường form mỗi khi mở modal lập mới hoặc sửa phiếu
  useEffect(() => {
    if (!isOpen) return;

    const currentReceipts = StorageService.getOutboundReceipts();
    const whList = StorageService.getWarehouses();
    const allowedWhList = getAuthorizedWarehouses(whList, currentUser);
    const allowedWhIds = isAdmin ? undefined : allowedWhList.map((w) => w.id);

    setReceipts(currentReceipts);
    setWarehouses(whList);
    setMaterials(StorageService.getMaterials());
    autoCodedRowIdsRef.current.clear();
    closePackageDropdown();
    setIsPickStockOpen(false);
    setPasteNotice(null);

    if (!editingReceipt) {
      const defaultWhObj = allowedWhList[0] || null;
      const initialWhId = defaultWhObj?.id || '';
      const todayDate = new Date().toISOString().slice(0, 10);
      lastEditScopeRef.current = null;
      setStockRecords(computeRestoredStockRecords(null, isAdmin, allowedWhIds));
      setIsCodeManuallyEdited(false);
      setSelectedWarehouseId(initialWhId);
      setIssueDate(todayDate);
      setIssueCode(generateNextOutboundVoucherCode(currentReceipts, todayDate, defaultWhObj));

      setFormDepartmentName('');
      setRecipientName('');
      setRecipientDepartment('');
      setFormRequestNo('');
      setFormNotes('');
      setFormCategory('');
      setFormOutboundType('issue');
      setFormError('');
      setFormItemSearch('');
      setFormItemPage(1);
      setFormItems([]);
      resetItemsBaseline([]);
      setQuickStockQuery('');
      setIsQuickStockOpen(false);

      initialHeaderSnapshotRef.current = computeOutboundHeaderSnapshot({
        issueCode: '',
        issueDate: todayDate,
        selectedWarehouseId: initialWhId,
        formDepartmentName: '',
        recipientName: '',
        recipientDepartment: '',
        formRequestNo: '',
        formNotes: '',
        formCategory: '',
        formOutboundType: 'issue'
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
    const initialDate = formatExcelDate(rcp.issueDate) || new Date().toISOString().slice(0, 10);

    lastEditScopeRef.current = {
      year: initialDate.slice(0, 4),
      whId: initialWhId,
      date: initialDate,
      origWhId: initialWhId
    };
    setIsCodeManuallyEdited(false);
    setIssueCode(rcp.issueCode || '');
    setIssueDate(initialDate);
    setSelectedWarehouseId(initialWhId);
    setStockRecords(computeRestoredStockRecords(rcp, true));

    const initialCode = rcp.issueCode || '';
    const savedDept =
      rcp.departmentName && rcp.departmentName !== 'DỰ ÁN LTIA-4.9'
        ? rcp.departmentName
        : rcp.projectName &&
            rcp.projectName !== 'DỰ ÁN LTIA-4.9' &&
            !rcp.projectName.includes('(Import Excel)')
          ? rcp.projectName
          : '';
    const initialRecipientName = rcp.recipientName || '';
    const initialRecipientDept = rcp.recipientDepartment || '';
    const initialRequestNo = rcp.requestNo || '';
    const initialNotes =
      rcp.notes && !rcp.notes.startsWith('Import thành công ') ? rcp.notes : '';
    const isPlaceholderCat = (raw?: string | null): boolean => {
      const s = (raw || '').trim().toLowerCase();
      return (
        !s ||
        s === 'n/a' ||
        s === 'na' ||
        s === '-' ||
        s === '--' ||
        s === 'chung' ||
        s === 'vật tư dự án' ||
        s === 'hạng mục dự án' ||
        s === 'hạng mục lắp đặt'
      );
    };
    const distinctEditCategories = new Set(
      (rcp.items || [])
        .map((it) => (it.category || '').trim())
        .filter((c) => !isPlaceholderCat(c))
    );
    const initialCategory = !isPlaceholderCat(rcp.category)
      ? (rcp.category || '').trim()
      : distinctEditCategories.size === 1
        ? Array.from(distinctEditCategories)[0]
        : '';
    const initialOutboundType: 'issue' | 'transfer' = rcp.outboundType || 'issue';
    const initialItems: OutboundItemDetail[] = (rcp.items || []).map((it, idx) => ({
      ...it,
      id: it.id || `out-edit-${Date.now()}-${idx}`,
      packageNo: it.packageNo && it.packageNo !== 'N/A' ? it.packageNo : '',
      batchCode: it.batchCode && it.batchCode !== 'N/A' ? it.batchCode : '',
      drawingNo: it.drawingNo && it.drawingNo !== 'N/A' ? it.drawingNo : '',
      note: it.note ?? it.purpose ?? ''
    }));

    setFormDepartmentName(savedDept);
    setRecipientName(initialRecipientName);
    setRecipientDepartment(initialRecipientDept);
    setFormRequestNo(initialRequestNo);
    setFormNotes(initialNotes);
    setFormCategory(initialCategory);
    setFormOutboundType(initialOutboundType);
    setFormError('');
    setFormItemSearch('');
    setFormItemPage(1);
    setQuickStockQuery('');
    setIsQuickStockOpen(false);
    setFormItems(initialItems);
    resetItemsBaseline(initialItems);

    initialHeaderSnapshotRef.current = computeOutboundHeaderSnapshot({
      issueCode: initialCode,
      issueDate: initialDate,
      selectedWarehouseId: initialWhId,
      formDepartmentName: savedDept,
      recipientName: initialRecipientName,
      recipientDepartment: initialRecipientDept,
      formRequestNo: initialRequestNo,
      formNotes: initialNotes,
      formCategory: initialCategory,
      formOutboundType: initialOutboundType
    });
  }, [isOpen, editingReceipt, currentUser, isAdmin, closePackageDropdown, resetItemsBaseline]);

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

  const { stockByCodeMap, stockByNameMap } = useMemo(() => {
    const byCode = new Map<string, InventoryStockRecord>();
    const byName = new Map<string, InventoryStockRecord>();

    const scoreStock = (st: InventoryStockRecord): number => {
      let score = 0;
      if (selectedWarehouseId && st.warehouseId === selectedWarehouseId) score += 4;
      if (st.currentQuantity > 0) score += 2;
      if (st.currentWeightKg > 0) score += 1;
      return score;
    };

    for (let i = 0; i < stockRecords.length; i++) {
      const st = stockRecords[i];
      const nextScore = scoreStock(st);

      const codeKey = normKey(st.materialCode);
      if (codeKey) {
        const existing = byCode.get(codeKey);
        if (
          !existing ||
          nextScore > scoreStock(existing) ||
          (nextScore === scoreStock(existing) && st.currentQuantity > existing.currentQuantity)
        ) {
          byCode.set(codeKey, st);
        }
      }

      const nameKey = normalizeMaterialNameLookupKey(st.materialName);
      if (nameKey) {
        const existing = byName.get(nameKey);
        if (
          !existing ||
          nextScore > scoreStock(existing) ||
          (nextScore === scoreStock(existing) && st.currentQuantity > existing.currentQuantity)
        ) {
          byName.set(nameKey, st);
        }
      }
    }

    return { stockByCodeMap: byCode, stockByNameMap: byName };
  }, [stockRecords, selectedWarehouseId]);

  const stockPackageIndex = useMemo(
    () => buildStockPackageIndex(stockRecords),
    [stockRecords]
  );

  const materialMapRef = useRef(materialMap);
  materialMapRef.current = materialMap;
  const materialNameMapRef = useRef(materialNameMap);
  materialNameMapRef.current = materialNameMap;
  const stockByCodeMapRef = useRef(stockByCodeMap);
  stockByCodeMapRef.current = stockByCodeMap;
  const stockByNameMapRef = useRef(stockByNameMap);
  stockByNameMapRef.current = stockByNameMap;
  const stockPackageIndexRef = useRef(stockPackageIndex);
  stockPackageIndexRef.current = stockPackageIndex;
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

  const activePkgRow =
    activePkgDropdown !== null ? formItems[activePkgDropdown.rowIdx] || null : null;

  const activePkgSuggestions = useMemo<PackageSuggestionItem[]>(() => {
    if (!isOpen || !activePkgDropdown || !activePkgRow) return [];
    return findAvailablePackagesForMaterial({
      index: stockPackageIndex,
      materialCode: activePkgRow.materialCode,
      materialName: activePkgRow.materialName,
      selectedWarehouseId,
      packageQuery:
        activePkgRow.packageNo && activePkgRow.packageNo !== 'N/A'
          ? activePkgRow.packageNo
          : '',
      filterByQuery: activePkgDropdown.filterByQuery,
      formItems,
      currentRowIndex: activePkgDropdown.rowIdx,
      currentRow: activePkgRow,
      limit: 60
    });
  }, [
    isOpen,
    activePkgDropdown,
    activePkgRow,
    stockPackageIndex,
    selectedWarehouseId,
    formItems
  ]);

  useLayoutEffect(() => {
    if (!activePkgDropdown || !isOpen) return;
    positionPackageDropdown();
  }, [activePkgDropdown, isOpen, activePkgSuggestions.length, positionPackageDropdown]);

  useEffect(() => {
    if (!activePkgDropdown || !isOpen) return;

    const handleReposition = () => {
      positionPackageDropdown();
    };
    const handlePointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (activePkgInputRef.current?.contains(target)) return;
      if (pkgDropdownPortalRef.current?.contains(target)) return;
      closePackageDropdown();
    };

    window.addEventListener('scroll', handleReposition, true);
    window.addEventListener('resize', handleReposition);
    document.addEventListener('pointerdown', handlePointerDown, true);
    return () => {
      window.removeEventListener('scroll', handleReposition, true);
      window.removeEventListener('resize', handleReposition);
      document.removeEventListener('pointerdown', handlePointerDown, true);
    };
  }, [activePkgDropdown, isOpen, positionPackageDropdown, closePackageDropdown]);

  useEffect(() => {
    if (highlightedPkgIdx >= activePkgSuggestions.length) {
      setHighlightedPkgIdx(0);
    }
  }, [activePkgSuggestions.length, highlightedPkgIdx]);

  // Tự động nhảy sang số phiếu kế tiếp theo Kho đang chọn & Ngày/Tháng/Năm lập phiếu (cả khi lập mới và khi sửa phiếu)
  useEffect(() => {
    if (!isOpen || isCodeManuallyEdited) return;
    const normDate = formatExcelDate(issueDate) || issueDate;
    const parsedYear = parseInt((normDate || '').slice(0, 4), 10);
    if (!normDate || isNaN(parsedYear) || parsedYear < 1990 || parsedYear > 2099) return;

    const activeWhList = isAdmin ? warehouses : authorizedWarehouses;
    const targetWh = activeWhList.find((w) => w.id === selectedWarehouseId) || activeWhList[0];
    const curYear = String(parsedYear);
    const curWhId = targetWh?.id || selectedWarehouseId || '';

    if (!editingReceipt) {
      const nextCode = generateNextOutboundVoucherCode(receipts, normDate, targetWh);
      setIssueCode((prev) => (prev !== nextCode ? nextCode : prev));
      return;
    }

    const prevScope = lastEditScopeRef.current;
    const isDateGranular = voucherCodeHasDatePrecision(editingReceipt.issueCode);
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
    const nextCode = resolveEditedOutboundVoucherCode(
      receipts,
      editingReceipt,
      normDate,
      targetWh,
      origWhId
    );
    setIssueCode((prev) => (prev !== nextCode ? nextCode : prev));
  }, [
    receipts,
    warehouses,
    authorizedWarehouses,
    isAdmin,
    selectedWarehouseId,
    isOpen,
    editingReceipt,
    isCodeManuallyEdited,
    issueDate
  ]);

  const openStockPicker = () => {
    const baseStock = computeRestoredStockRecords(
      editingReceipt,
      isAdmin,
      allowedWarehouseIds
    );
    setStockRecords(baseStock);
    setStockPickerWarehouseFilter(selectedWarehouseId || 'all');
    setStockSearch('');
    setStockPage(1);
    setIsPickStockOpen(true);
  };

  const currentHeaderSnapshot = useMemo(() => {
    if (!isOpen) return '';
    return computeOutboundHeaderSnapshot({
      issueCode: editingReceipt || isCodeManuallyEdited ? issueCode : '',
      issueDate,
      selectedWarehouseId,
      formDepartmentName,
      recipientName,
      recipientDepartment,
      formRequestNo,
      formNotes,
      formCategory,
      formOutboundType
    });
  }, [
    isOpen,
    editingReceipt,
    isCodeManuallyEdited,
    issueCode,
    issueDate,
    selectedWarehouseId,
    formDepartmentName,
    recipientName,
    recipientDepartment,
    formRequestNo,
    formNotes,
    formCategory,
    formOutboundType
  ]);

  const hasLiveUnsavedChanges = () => {
    if (!isOpen) return false;
    if (itemsDirty || liveRowEditsRef.current.size > 0) return true;
    const live = liveHeaderRef.current;
    const liveSnap = computeOutboundHeaderSnapshot({
      issueCode:
        editingReceipt || isCodeManuallyEdited ? live.issueCode ?? issueCode : '',
      issueDate,
      selectedWarehouseId,
      formDepartmentName: live.formDepartmentName ?? formDepartmentName,
      recipientName: live.recipientName ?? recipientName,
      recipientDepartment: live.recipientDepartment ?? recipientDepartment,
      formRequestNo: live.formRequestNo ?? formRequestNo,
      formNotes: live.formNotes ?? formNotes,
      formCategory: live.formCategory ?? formCategory,
      formOutboundType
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
    ? `Chỉnh Sửa Phiếu Xuất Kho: ${editingReceipt.issueCode}`
    : 'Lập Phiếu Xuất Kho Mới';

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
    const isPlaceholderCat = (raw?: string | null): boolean => {
      const s = (raw || '').trim().toLowerCase();
      return (
        !s ||
        s === 'n/a' ||
        s === 'na' ||
        s === '-' ||
        s === '--' ||
        s === 'chung' ||
        s === 'vật tư dự án' ||
        s === 'hạng mục dự án' ||
        s === 'hạng mục lắp đặt'
      );
    };
    const set = new Set<string>();
    for (let i = 0; i < receipts.length; i++) {
      const rCat = (receipts[i].category || '').trim();
      if (!isPlaceholderCat(rCat)) set.add(rCat);
      const items = receipts[i].items || [];
      for (let j = 0; j < items.length; j++) {
        const c = (items[j]?.category || '').trim();
        if (!isPlaceholderCat(c)) set.add(c);
      }
    }
    for (let i = 0; i < materials.length; i++) {
      const c = (materials[i].category || '').trim();
      if (!isPlaceholderCat(c)) set.add(c);
    }
    for (let i = 0; i < stockRecords.length; i++) {
      const c = (stockRecords[i].category || '').trim();
      if (!isPlaceholderCat(c)) set.add(c);
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b, 'vi')).slice(0, 200);
  }, [receipts, materials, stockRecords]);

  const createBlankOutboundItem = (idxOffset = 0): OutboundItemDetail => ({
    id: `out-item-${Date.now()}-${idxOffset}-${Math.random().toString(36).substring(2, 6)}`,
    materialCode: '',
    materialName: '',
    unit: 'Ống',
    batchCode: '',
    packingListNo: 'N/A',
    shipment: 'N/A',
    packageNo: '',
    packageName: '',
    category: formCategory.trim() || 'Vật tư dự án',
    drawingNo: 'N/A',
    manufacturer: 'N/A',
    supplier: 'N/A',
    quantity: 1,
    weightKg: 0,
    purpose: '',
    note: ''
  });

  const addManualItemRow = () => {
    setFormItemSearch('');
    const prev = formItemsRef.current;
    const next: OutboundItemDetail[] = [...prev, createBlankOutboundItem(prev.length)];
    setFormItems(next);
    setFormItemPage(Math.max(1, Math.ceil(next.length / FORM_ITEM_PAGE_SIZE)));
    syncDerivedForBatchItems(next);
  };

  const selectSingleStockItem = (st: InventoryStockRecord, closePicker = true) => {
    if (st.currentQuantity <= 0 && st.currentWeightKg <= 0) {
      onToast?.('Mặt hàng này hiện không còn tồn kho khả dụng!', 'error');
      return;
    }

    const prev = formItemsRef.current;
    if (!selectedWarehouseId || prev.length === 0) {
      if (st.warehouseId && st.warehouseId !== selectedWarehouseId) {
        setSelectedWarehouseId(st.warehouseId);
      }
    }

    const targetKey = getStockItemMatchKey(st);
    const existingIndex = prev.findIndex((it) => getStockItemMatchKey(it) === targetKey);

    setFormItemSearch('');
    const next = [...prev, buildOutboundItemFromStock(st, prev.length)];
    setFormItems(next);
    setFormItemPage(Math.max(1, Math.ceil(next.length / FORM_ITEM_PAGE_SIZE)));
    syncDerivedForBatchItems(next);

    const itemLabel = st.materialCode
      ? `${st.materialCode} - ${st.materialName}`
      : st.materialName || 'Vật tư';

    if (existingIndex !== -1) {
      onToast?.(`Đã thêm dòng xuất mới cho "${itemLabel}"!`, 'success');
    } else {
      onToast?.(`Đã thêm "${itemLabel}" vào phiếu xuất kho!`, 'success');
    }

    setQuickStockQuery('');
    setIsQuickStockOpen(false);
    setFormError('');
    if (closePicker) {
      setIsPickStockOpen(false);
    }
  };

  const toggleStockItemSelection = (st: InventoryStockRecord) => {
    const targetKey = getStockItemMatchKey(st);
    const prev = formItemsRef.current;
    const alreadySelected = prev.some((it) => getStockItemMatchKey(it) === targetKey);

    if (alreadySelected) {
      const next = prev.filter((it) => getStockItemMatchKey(it) !== targetKey);
      setFormItems(next);
      syncDerivedForBatchItems(next);
      return;
    }

    if (st.currentQuantity <= 0 && st.currentWeightKg <= 0) {
      setFormError('Mặt hàng này hiện không còn tồn kho khả dụng!');
      return;
    }

    if (!selectedWarehouseId && st.warehouseId) {
      setSelectedWarehouseId(st.warehouseId);
    }

    setFormItemSearch('');
    const next: OutboundItemDetail[] = [...prev, buildOutboundItemFromStock(st, prev.length)];
    setFormItems(next);
    setFormItemPage(Math.max(1, Math.ceil(next.length / FORM_ITEM_PAGE_SIZE)));
    syncDerivedForBatchItems(next);
    setFormError('');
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
    itemsSnapshot: OutboundItemDetail[],
    excludeRowIds?: string | Set<string>
  ) =>
    collectUsedMaterialCodeKeys({
      materials: StorageService.getMaterials(),
      inbounds: StorageService.getInboundReceipts(),
      outbounds: receipts,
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
        const stockMatch = stockByNameMapRef.current.get(nameKey);
        const catalogMatch = materialNameMapRef.current.get(nameKey);
        const matchedCode = stockMatch?.materialCode || catalogMatch?.code;
        if (matchedCode) {
          applyCodeToRow(matchedCode);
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
        inbounds: StorageService.getInboundReceipts(),
        outbounds: receiptsRef.current,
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
    itemsSnapshot?: OutboundItemDetail[],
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
      const stockMatch = stockByNameMap.get(nameKey);
      const catMatch = materialNameMap.get(nameKey);
      const existingCode = stockMatch?.materialCode || catMatch?.code;
      if (existingCode) {
        resolvedById.set(row.id, existingCode);
        usedCodes.add(normKey(existingCode));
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
    (idx: number, field: keyof OutboundItemDetail, val: any) => {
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

      let nextRow: OutboundItemDetail = { ...prevRow, [field]: val };
      const curMaterialMap = materialMapRef.current;
      const curMaterialNameMap = materialNameMapRef.current;
      const curStockByCodeMap = stockByCodeMapRef.current;
      const curStockByNameMap = stockByNameMapRef.current;
      const curStockPackageIndex = stockPackageIndexRef.current;
      const curWhId = selectedWarehouseIdRef.current;

      if (field === 'materialCode') {
        const nextCode = cleanMaterialCode(String(val || ''));
        if (nextCode) {
          autoCodedRowIdsRef.current.delete(prevRow.id);
        }
        const found = curMaterialMap.get(normKey(nextCode));
        const stockHit = curStockByCodeMap.get(normKey(nextCode));
        const pkgMatches = nextCode
          ? findAvailablePackagesForMaterial({
              index: curStockPackageIndex,
              materialCode: nextCode,
              selectedWarehouseId: curWhId,
              limit: 2
            })
          : [];

        if (found) {
          nextRow.materialName = found.name;
          nextRow.unit = found.unit;
          if (found.category) nextRow.category = found.category;
          if (found.drawingNo && found.drawingNo !== 'N/A') nextRow.drawingNo = found.drawingNo;
          if (found.unitWeightKg && nextRow.quantity) {
            nextRow.weightKg = Math.round(found.unitWeightKg * roundQty(nextRow.quantity) * 100) / 100;
          }
        } else if (stockHit) {
          nextRow.materialName = stockHit.materialName;
          nextRow.unit = stockHit.unit;
          if (stockHit.category) nextRow.category = stockHit.category;
          if (stockHit.drawingNo && stockHit.drawingNo !== 'N/A') nextRow.drawingNo = stockHit.drawingNo;
        }

        if (pkgMatches.length === 1 && pkgMatches[0].inSelectedWarehouse) {
          nextRow = applySuggestedPackageToOutboundRow(
            nextRow,
            pkgMatches[0].stock,
            pkgMatches[0].remainingQty
          );
        } else if (
          pkgMatches.length === 0 &&
          found?.packageNo &&
          found.packageNo !== 'N/A' &&
          (!nextRow.packageNo || nextRow.packageNo === 'N/A')
        ) {
          nextRow.packageNo = found.packageNo;
        }
      }

      if (field === 'materialName') {
        const nextName = String(val || '');
        const cleanName = cleanMaterialText(nextName);
        const canAutoFillCode =
          !prevRow.materialCode.trim() || autoCodedRowIdsRef.current.has(prevRow.id);

        if (canAutoFillCode) {
          const nameKey = normalizeMaterialNameLookupKey(cleanName);
          const stockByName = nameKey ? curStockByNameMap.get(nameKey) : undefined;
          const catByName = nameKey ? curMaterialNameMap.get(nameKey) : undefined;

          if (stockByName) {
            nextRow.materialCode = stockByName.materialCode;
            if (!nextRow.unit.trim() && stockByName.unit) nextRow.unit = stockByName.unit;
            const pkgMatches = findAvailablePackagesForMaterial({
              index: curStockPackageIndex,
              materialCode: stockByName.materialCode,
              materialName: stockByName.materialName,
              selectedWarehouseId: curWhId,
              limit: 2
            });
            if (pkgMatches.length === 1 && pkgMatches[0].inSelectedWarehouse) {
              nextRow = applySuggestedPackageToOutboundRow(
                nextRow,
                pkgMatches[0].stock,
                pkgMatches[0].remainingQty
              );
            } else if ((!nextRow.drawingNo || nextRow.drawingNo === 'N/A') && stockByName.drawingNo) {
              nextRow.drawingNo = stockByName.drawingNo;
            }
            autoCodedRowIdsRef.current.delete(prevRow.id);
          } else if (catByName) {
            nextRow.materialCode = catByName.code;
            if (!nextRow.unit.trim() && catByName.unit) nextRow.unit = catByName.unit;
            const pkgMatches = findAvailablePackagesForMaterial({
              index: curStockPackageIndex,
              materialCode: catByName.code,
              materialName: catByName.name,
              selectedWarehouseId: curWhId,
              limit: 2
            });
            if (pkgMatches.length === 1 && pkgMatches[0].inSelectedWarehouse) {
              nextRow = applySuggestedPackageToOutboundRow(
                nextRow,
                pkgMatches[0].stock,
                pkgMatches[0].remainingQty
              );
            } else {
              if (
                pkgMatches.length === 0 &&
                (!nextRow.packageNo || nextRow.packageNo === 'N/A') &&
                catByName.packageNo &&
                catByName.packageNo !== 'N/A'
              ) {
                nextRow.packageNo = catByName.packageNo;
              }
              if ((!nextRow.drawingNo || nextRow.drawingNo === 'N/A') && catByName.drawingNo) {
                nextRow.drawingNo = catByName.drawingNo;
              }
            }
            autoCodedRowIdsRef.current.delete(prevRow.id);
          } else if (!cleanName && autoCodedRowIdsRef.current.has(prevRow.id)) {
            nextRow.materialCode = '';
            autoCodedRowIdsRef.current.delete(prevRow.id);
          }
          // Tra cứu trùng tên trong phiếu sẽ chạy khi rời ô (onBlur)
          // để tránh quét 50.000 dòng trong mỗi nhịp gõ phím.
        }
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
          } else if (prevQty > 0 && currW > 0 && nextQty > 0) {
            nextRow.weightKg = Math.round((currW / prevQty) * nextQty * 100) / 100;
          }
        } else if (prevQty > 0 && currW > 0 && nextQty > 0) {
          nextRow.weightKg = Math.round((currW / prevQty) * nextQty * 100) / 100;
        }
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
        field === 'materialCode' ||
        field === 'materialName'
      ) {
        applyTotalsDeltaForRow(prevRow, nextRow);
      }

      if (field === 'packageNo' && activePkgInputRef.current) {
        openPackageDropdown(idx, activePkgInputRef.current, true);
      }
    },
    [syncItemDirtyForRow, applyTotalsDeltaForRow, openPackageDropdown]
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
      if (
        !nameKey ||
        stockByNameMapRef.current.has(nameKey) ||
        materialNameMapRef.current.has(nameKey)
      ) {
        return;
      }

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
      } else if (autoCodedRowIdsRef.current.has(row.id) && row.materialCode) {
        const copy = [...snapshot];
        const nextRow = { ...row, materialCode: '' };
        copy[idx] = nextRow;
        autoCodedRowIdsRef.current.delete(row.id);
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

  const handleSelectSuggestedPackage = useCallback(
    (rowIdx: number, suggestion: PackageSuggestionItem) => {
      const prev = formItemsRef.current;
      const targetRow = prev[rowIdx];
      if (!targetRow) return;
      if (suggestion.stock.materialCode) {
        autoCodedRowIdsRef.current.delete(targetRow.id);
      }
      const livePatch = liveRowEditsRef.current.get(targetRow.id);
      if (livePatch) {
        delete (livePatch as Record<string, any>).packageNo;
        if (Object.keys(livePatch).length === 0) {
          liveRowEditsRef.current.delete(targetRow.id);
        }
      }

      const nextRow = applySuggestedPackageToOutboundRow(
        targetRow,
        suggestion.stock,
        suggestion.remainingQty
      );
      const copy = [...prev];
      copy[rowIdx] = nextRow;
      setFormItems(copy);
      syncItemDirtyForRow(nextRow);
      applyTotalsDeltaForRow(targetRow, nextRow);
      const blankDelta =
        (isBlankCodeNamedRow(nextRow) ? 1 : 0) - (isBlankCodeNamedRow(targetRow) ? 1 : 0);
      if (blankDelta !== 0) {
        setBlankCodeNamedCount((c) => Math.max(0, c + blankDelta));
      }

      if (
        !suggestion.inSelectedWarehouse &&
        suggestion.stock.warehouseId &&
        (!selectedWarehouseIdRef.current || prev.length <= 1)
      ) {
        setSelectedWarehouseId(suggestion.stock.warehouseId);
      }

      setFormError('');
      closePackageDropdown();
    },
    [syncItemDirtyForRow, applyTotalsDeltaForRow, closePackageDropdown]
  );

  const handleTogglePkgDropdown = useCallback(
    (rowIdx: number, inputEl: HTMLInputElement | null, isThisRowOpen: boolean) => {
      if (isThisRowOpen) {
        closePackageDropdown();
      } else {
        inputEl?.focus();
        openPackageDropdown(rowIdx, inputEl, false);
      }
    },
    [closePackageDropdown, openPackageDropdown]
  );

  const activePkgSuggestionsRef = useRef<PackageSuggestionItem[]>([]);
  activePkgSuggestionsRef.current = activePkgSuggestions;
  const highlightedPkgIdxRef = useRef(highlightedPkgIdx);
  highlightedPkgIdxRef.current = highlightedPkgIdx;

  const handlePkgKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLInputElement>, rowIdx: number, isThisRowOpen: boolean) => {
      if (!isThisRowOpen) {
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          openPackageDropdown(rowIdx, e.currentTarget, false);
        }
        return;
      }
      const suggestions = activePkgSuggestionsRef.current;
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        if (suggestions.length > 0) {
          setHighlightedPkgIdx((prev) => (prev + 1) % suggestions.length);
        }
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        if (suggestions.length > 0) {
          setHighlightedPkgIdx((prev) => (prev - 1 + suggestions.length) % suggestions.length);
        }
      } else if (e.key === 'Enter' && suggestions.length > 0) {
        e.preventDefault();
        const chosen = suggestions[highlightedPkgIdxRef.current] || suggestions[0];
        if (chosen) {
          handleSelectSuggestedPackage(rowIdx, chosen);
        }
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closePackageDropdown();
      } else if (e.key === 'Tab') {
        closePackageDropdown();
      }
    },
    [openPackageDropdown, handleSelectSuggestedPackage, closePackageDropdown]
  );

  const executeExcelPasteAt = useCallback(
    (
      rawText: string,
      startRowIndex: number,
      startField: OutboundPasteField
    ): boolean => {
      if (!shouldHandleBulkExcelPaste(rawText)) return false;
      const grid = parseExcelClipboardGrid(rawText);
      if (grid.length === 0) return false;

      const curStockByCodeMap = stockByCodeMapRef.current;
      const curStockByNameMap = stockByNameMapRef.current;
      const curMaterialMap = materialMapRef.current;
      const curMaterialNameMap = materialNameMapRef.current;

      const result = applyExcelPasteToOutboundItems({
        existingItems: formItemsRef.current,
        startRowIndex,
        startField,
        grid,
        createBlankRow: (idxOffset) => ({
          id: `out-item-${Date.now()}-${idxOffset}-${Math.random().toString(36).substring(2, 6)}`,
          materialCode: '',
          materialName: '',
          unit: 'Ống',
          batchCode: '',
          packingListNo: 'N/A',
          shipment: 'N/A',
          packageNo: '',
          packageName: '',
          category: (liveHeaderRef.current.formCategory ?? formCategory).trim() || 'Vật tư dự án',
          drawingNo: 'N/A',
          manufacturer: 'N/A',
          supplier: 'N/A',
          quantity: 1,
          weightKg: 0,
          purpose: '',
          note: ''
        }),
        findStockByCode: (code) => curStockByCodeMap.get(normKey(code)),
        findStockByName: (name) =>
          curStockByNameMap.get(normalizeMaterialNameLookupKey(name)),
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
      if (result.matchedStockCount > 0) {
        details.push(`khớp ${result.matchedStockCount.toLocaleString('vi-VN')} vật tư từ Tồn kho`);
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
    [formCategory, formItemSearch, syncDerivedForBatchItems]
  );

  const handleItemCellPaste = useCallback(
    (
      e: React.ClipboardEvent<HTMLInputElement>,
      realIdx: number,
      field: OutboundPasteField
    ) => {
      const rawText = e.clipboardData?.getData('text/plain') || '';
      if (!shouldHandleBulkExcelPaste(rawText)) return;
      e.preventDefault();
      executeExcelPasteAt(rawText, realIdx, field);
    },
    [executeExcelPasteAt]
  );

  const handleQuickStockPaste = (e: React.ClipboardEvent<HTMLInputElement>) => {
    const rawText = e.clipboardData?.getData('text/plain') || '';
    if (!shouldHandleBulkExcelPaste(rawText)) return;
    const grid = parseExcelClipboardGrid(rawText);
    if (grid.length === 0) return;
    e.preventDefault();

    const firstColValues = grid.map((r) => (r[0] || '').trim()).filter(Boolean);
    const hasMultiCol = grid.some((r) => r.length > 1);
    const matchedCodeHits = firstColValues.filter((v) => {
      const key = normKey(v);
      return stockByCodeMap.has(key) || materialMap.has(key);
    }).length;
    const matchedNameHits = firstColValues.filter((v) => {
      const key = normalizeMaterialNameLookupKey(v);
      return stockByNameMap.has(key) || materialNameMap.has(key);
    }).length;

    let inferredField: OutboundPasteField = 'materialCode';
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
      setQuickStockQuery('');
      setIsQuickStockOpen(false);
    }
  };

  const handleSaveCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    const liveH = liveHeaderRef.current;
    const effIssueCode = liveH.issueCode ?? issueCode;
    const effDept = liveH.formDepartmentName ?? formDepartmentName;
    const effRecipientName = liveH.recipientName ?? recipientName;
    const effRecipientDept = liveH.recipientDepartment ?? recipientDepartment;
    const effRequestNo = liveH.formRequestNo ?? formRequestNo;
    const effNotes = liveH.formNotes ?? formNotes;
    const effCategory = liveH.formCategory ?? formCategory;

    const trimmedCode = effIssueCode.trim();
    if (!trimmedCode) {
      setFormError('Số phiếu xuất không được để trống.');
      return;
    }
    if (looksLikePycCode(trimmedCode)) {
      setFormError(
        `Mã "${trimmedCode}" là Số PYC / Đề xuất vật tư. Vui lòng nhập Số Phiếu Xuất (ví dụ: PX-...) ở ô Số Phiếu Xuất và điền mã PYC vào ô Số PYC/PĐX.`
      );
      return;
    }
    const trimmedReqNo = effRequestNo.trim();
    if (trimmedReqNo && normKey(trimmedCode) === normKey(trimmedReqNo)) {
      setFormError('Số Phiếu Xuất không được trùng với Số PYC/PĐX.');
      return;
    }
    if (!editingReceipt && !effRecipientName.trim()) {
      setFormError('Vui lòng nhập họ tên Người nhận.');
      return;
    }

    let currentItems = formItemsRef.current;
    if (liveRowEditsRef.current.size > 0) {
      currentItems = currentItems.map((it) => {
        const patch = liveRowEditsRef.current.get(it.id);
        return patch ? { ...it, ...patch } : it;
      });
    }

    if (currentItems.length === 0) {
      setFormError('Vui lòng chọn từ tồn kho hoặc thêm ít nhất một dòng vật tư xuất.');
      return;
    }

    if (editingReceipt && !isAdmin) {
      setFormError('Chỉ tài khoản Quản trị viên (Admin) mới có quyền sửa phiếu xuất kho.');
      return;
    }

    const latestReceipts = StorageService.getOutboundReceipts();
    const existingDuplicate = latestReceipts.find(
      (r) =>
        (!editingReceipt || r.id !== editingReceipt.id) &&
        normKey(r.issueCode) === normKey(trimmedCode)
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
      if (q < 0 || w < 0) {
        setFormError(`Dòng số ${i + 1}: Số lượng và Khối lượng xuất không được là số âm.`);
        return;
      }
      if (q <= 0 && w <= 0) {
        setFormError(`Dòng số ${i + 1}: Vui lòng nhập Số lượng xuất (> 0) hoặc Khối lượng (> 0).`);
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

    const usedMaterialCodes = collectUsedMaterialCodeKeys({
      materials: StorageService.getMaterials(),
      inbounds: StorageService.getInboundReceipts(),
      outbounds: latestReceipts,
      osd: StorageService.getOsdReceipts(),
      extraCodes: workingFormItems.map((it) => it.materialCode)
    });
    const headerCat = effCategory.trim();
    const normalizedItems: OutboundItemDetail[] = workingFormItems.map((it) => {
      const batch = cleanMaterialText(it.batchCode);
      const pkg = cleanMaterialText(it.packageNo);
      const noteText = (it.note ?? it.purpose ?? '').trim();
      const cleanedName = cleanMaterialText(it.materialName);
      const nameLookupKey = normalizeMaterialNameLookupKey(cleanedName);
      let rawMatCode = cleanMaterialCode(it.materialCode);
      if (!rawMatCode && nameLookupKey) {
        const matchedFromStock = stockByNameMap.get(nameLookupKey);
        const matchedFromCatalog = materialNameMap.get(nameLookupKey);
        rawMatCode = cleanMaterialCode(matchedFromStock?.materialCode || matchedFromCatalog?.code);
      }
      const rawDwg = cleanMaterialText(it.drawingNo);
      return {
        ...it,
        materialCode: rawMatCode
          ? rawMatCode
          : generateUniqueMaterialCode(usedMaterialCodes, cleanedName, {
              warehouse: wh,
              category: (it.category || '').trim() || headerCat
            }),
        materialName: cleanedName,
        unit: cleanMaterialText(it.unit) || 'Ống',
        batchCode: batch,
        packageNo: pkg && pkg.toUpperCase() !== 'N/A' ? pkg : 'N/A',
        drawingNo: rawDwg && rawDwg.toUpperCase() !== 'N/A' ? rawDwg : 'N/A',
        warehouseName: wh?.name || it.warehouseName || 'Kho Dự Án',
        quantity: Math.max(0, roundQty(it.quantity)),
        weightKg: Math.max(0, Math.round((Number(it.weightKg) || 0) * 100) / 100),
        purpose: noteText,
        note: noteText
      };
    });

    const sums = sumOutboundItems(normalizedItems);
    const deptHeader = effDept.trim();
    const editorName = currentUser?.fullName || 'Võ Dương Phú';
    const actorUserCode = getCurrentUserIdentifier(currentUser) || editorName;

    if (editingReceipt) {
      const updatedReceipt: OutboundReceipt = {
        ...editingReceipt,
        issueCode: trimmedCode,
        issueDate,
        warehouseId: wh?.id || editingReceipt.warehouseId || 'wh-01',
        warehouseName: wh?.name || editingReceipt.warehouseName || 'Kho Dự Án',
        departmentName: deptHeader,
        requestNo: effRequestNo.trim(),
        outboundType: formOutboundType,
        projectName: deptHeader || editingReceipt.projectName || '',
        recipientDepartment:
          effRecipientDept.trim() || editingReceipt.recipientDepartment || 'Tổ thi công',
        recipientName: effRecipientName.trim(),
        issuerName: editingReceipt.issuerName || editorName,
        category: effCategory.trim(),
        notes: effNotes.trim(),
        items: normalizedItems,
        packingListSummary: buildPackingListSummary(normalizedItems),
        totalQuantity: sums.totalQuantity,
        totalWeightKg: sums.totalWeightKg,
        lastEditedBy: actorUserCode,
        lastEditedAt: new Date().toISOString()
      };

      StorageService.updateOutboundReceipt(editingReceipt.id, updatedReceipt);
      clearDirtyBaselines();
      const refreshed =
        StorageService.getOutboundReceipts().find((r) => r.id === editingReceipt.id) ||
        StorageService.getOutboundReceipts().find(
          (r) => normKey(r.issueCode) === normKey(trimmedCode)
        ) ||
        updatedReceipt;
      onToast?.(`Đã cập nhật phiếu xuất kho "${trimmedCode}" thành công!`, 'success');
      onSaved?.(refreshed, 'edit');
      onClose();
      return;
    }

    const newReceipt: OutboundReceipt = {
      id: `out-rcp-${Date.now()}`,
      issueCode: trimmedCode,
      issueDate,
      warehouseId: wh?.id || 'wh-01',
      warehouseName: wh?.name || 'Kho Dự Án',
      departmentName: deptHeader,
      requestNo: effRequestNo.trim(),
      outboundType: formOutboundType,
      projectName: deptHeader,
      recipientDepartment: effRecipientDept.trim() || 'Tổ thi công',
      recipientName: effRecipientName.trim(),
      issuerName: editorName,
      category: effCategory.trim(),
      notes: effNotes.trim(),
      items: normalizedItems,
      packingListSummary: buildPackingListSummary(normalizedItems),
      totalQuantity: sums.totalQuantity,
      totalWeightKg: sums.totalWeightKg,
      createdAt: new Date().toISOString(),
      createdBy: actorUserCode
    };

    StorageService.addOutboundReceipt(newReceipt);
    clearDirtyBaselines();
    onToast?.(`Đã lập phiếu xuất kho "${trimmedCode}" thành công!`, 'success');
    onSaved?.(newReceipt, 'create');
    onClose();
  };

  // Tồn kho lọc cho modal chọn vật tư xuất
  const availableStockForPicker = useMemo(() => {
    if (!isPickStockOpen) return [];
    const searchTerms = buildNormalizedSearchTerms(stockSearch);
    return stockRecords.filter((st) => {
      if (stockPickerWarehouseFilter !== 'all' && st.warehouseId !== stockPickerWarehouseFilter) {
        return false;
      }
      if (st.currentQuantity <= 0 && st.currentWeightKg <= 0) return false;
      if (searchTerms) {
        return matchesInventoryStockSearch(st, searchTerms);
      }
      return true;
    });
  }, [isPickStockOpen, stockRecords, stockPickerWarehouseFilter, stockSearch]);

  // Danh sách gợi ý tồn kho khả dụng cho Quick Combobox trên Form lập phiếu xuất (dừng sớm ở 10 kết quả)
  const quickStockSuggestions = useMemo(() => {
    if (!isOpen || !isQuickStockOpen) return [];
    const searchTerms = buildNormalizedSearchTerms(quickStockQuery);
    const records =
      stockRecords.length > 0
        ? stockRecords
        : StorageService.calculateInventoryRecords(
            isAdmin ? undefined : { allowedWarehouseIds }
          );
    const out: InventoryStockRecord[] = [];
    for (let i = 0; i < records.length; i++) {
      const st = records[i];
      if (!isAdmin && !isWarehouseAuthorized(st.warehouseId, st.warehouseName, warehouses, currentUser)) {
        continue;
      }
      if (selectedWarehouseId && st.warehouseId !== selectedWarehouseId) continue;
      if (st.currentQuantity <= 0 && st.currentWeightKg <= 0) continue;
      const matched = !searchTerms || matchesInventoryStockSearch(st, searchTerms);
      if (matched) {
        out.push(st);
        if (out.length >= 10) break;
      }
    }
    return out;
  }, [isOpen, isQuickStockOpen, quickStockQuery, stockRecords, selectedWarehouseId, isAdmin, allowedWarehouseIds, warehouses, currentUser]);

  const quickStockAddedKeySet = useMemo(() => {
    const matched = new Set<string>();
    if (!isOpen || !isQuickStockOpen || quickStockSuggestions.length === 0) return matched;
    const needed = new Set<string>();
    for (let i = 0; i < quickStockSuggestions.length; i++) {
      needed.add(getStockItemMatchKey(quickStockSuggestions[i]));
    }
    for (let i = 0; i < formItems.length && matched.size < needed.size; i++) {
      const k = getStockItemMatchKey(formItems[i]);
      if (needed.has(k)) matched.add(k);
    }
    return matched;
  }, [isOpen, isQuickStockOpen, quickStockSuggestions, formItems]);

  const pagedStockForPicker = useMemo(() => {
    const start = (stockPage - 1) * stockPageSize;
    return availableStockForPicker.slice(start, start + stockPageSize);
  }, [availableStockForPicker, stockPage, stockPageSize]);

  const selectedStockKeySet = useMemo(() => {
    if (!isPickStockOpen) return new Set<string>();
    const set = new Set<string>();
    for (let i = 0; i < formItems.length; i++) {
      set.add(getStockItemMatchKey(formItems[i]));
    }
    return set;
  }, [isPickStockOpen, formItems]);

  const isAllStockPageSelected =
    pagedStockForPicker.length > 0 &&
    pagedStockForPicker.every((st) => selectedStockKeySet.has(getStockItemMatchKey(st)));

  const isSomeStockPageSelected =
    pagedStockForPicker.some((st) => selectedStockKeySet.has(getStockItemMatchKey(st))) &&
    !isAllStockPageSelected;

  const selectedFilteredStockCount = useMemo(() => {
    if (!isPickStockOpen || availableStockForPicker.length === 0) return 0;
    let count = 0;
    for (let i = 0; i < availableStockForPicker.length; i++) {
      if (selectedStockKeySet.has(getStockItemMatchKey(availableStockForPicker[i]))) {
        count++;
      }
    }
    return count;
  }, [isPickStockOpen, availableStockForPicker, selectedStockKeySet]);

  const toggleSelectStockPage = () => {
    if (pagedStockForPicker.length === 0) return;
    const prev = formItemsRef.current;

    if (isAllStockPageSelected) {
      const pageKeys = new Set<string>();
      for (let i = 0; i < pagedStockForPicker.length; i++) {
        pageKeys.add(getStockItemMatchKey(pagedStockForPicker[i]));
      }
      const next = prev.filter((it) => !pageKeys.has(getStockItemMatchKey(it)));
      setFormItems(next);
      syncDerivedForBatchItems(next);
    } else {
      setFormItemSearch('');
      const existingKeys = new Set<string>();
      for (let i = 0; i < prev.length; i++) {
        existingKeys.add(getStockItemMatchKey(prev[i]));
      }
      const additions: OutboundItemDetail[] = [];
      for (let i = 0; i < pagedStockForPicker.length; i++) {
        const st = pagedStockForPicker[i];
        if (st.currentQuantity <= 0 && st.currentWeightKg <= 0) continue;
        const k = getStockItemMatchKey(st);
        if (!existingKeys.has(k)) {
          existingKeys.add(k);
          additions.push(buildOutboundItemFromStock(st, prev.length + additions.length));
        }
      }
      if (additions.length === 0) return;
      const next = [...prev, ...additions];
      setFormItems(next);
      setFormItemPage(Math.max(1, Math.ceil(next.length / FORM_ITEM_PAGE_SIZE)));
      syncDerivedForBatchItems(next);
      setFormError('');
    }
  };

  const selectAllFilteredStock = () => {
    if (availableStockForPicker.length === 0) return;
    setFormItemSearch('');
    const prev = formItemsRef.current;
    const existingKeys = new Set<string>();
    for (let i = 0; i < prev.length; i++) {
      existingKeys.add(getStockItemMatchKey(prev[i]));
    }
    const additions: OutboundItemDetail[] = [];
    for (let i = 0; i < availableStockForPicker.length; i++) {
      const st = availableStockForPicker[i];
      if (st.currentQuantity <= 0 && st.currentWeightKg <= 0) continue;
      const k = getStockItemMatchKey(st);
      if (!existingKeys.has(k)) {
        existingKeys.add(k);
        additions.push(buildOutboundItemFromStock(st, prev.length + additions.length));
      }
    }
    if (additions.length === 0) return;
    const next = [...prev, ...additions];
    setFormItems(next);
    setFormItemPage(Math.max(1, Math.ceil(next.length / FORM_ITEM_PAGE_SIZE)));
    syncDerivedForBatchItems(next);
    setFormError('');
  };

  const clearSelectedFilteredStock = () => {
    if (availableStockForPicker.length === 0) return;
    const filterKeys = new Set<string>();
    for (let i = 0; i < availableStockForPicker.length; i++) {
      filterKeys.add(getStockItemMatchKey(availableStockForPicker[i]));
    }
    const next = formItemsRef.current.filter((it) => !filterKeys.has(getStockItemMatchKey(it)));
    setFormItems(next);
    syncDerivedForBatchItems(next);
  };

  // Lọc & phân trang các dòng vật tư trong form Lập / Sửa Phiếu Xuất (chỉ quét khi có từ khóa lọc)
  const filteredItemIndices = useMemo<number[] | null>(() => {
    const searchTerms = buildNormalizedSearchTerms(formItemSearch);
    if (!searchTerms) return null;
    const out: number[] = [];
    for (let i = 0; i < formItems.length; i++) {
      const it = formItems[i];
      const hit =
        matchesSearchField(it.materialCode, searchTerms) ||
        matchesSearchField(it.materialName, searchTerms) ||
        matchesSearchField(it.batchCode, searchTerms) ||
        matchesSearchField(it.packageNo, searchTerms) ||
        matchesSearchField(it.drawingNo, searchTerms) ||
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
    const out: { item: OutboundItemDetail; realIdx: number }[] = [];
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
      {/* Modal Lập / Chỉnh Sửa Phiếu Xuất Kho (Chuẩn QN-OPR-PR11-FM06) */}
      <div className={`fixed inset-0 ${modalZIndexClass} flex items-center justify-center bg-slate-900/60 backdrop-blur-sm p-2 sm:p-4 lg:p-5 overscroll-contain`}>
        <ModalGuard
          title={formModalGuardTitle}
          priority={guardPriority}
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
                  editingReceipt ? 'bg-amber-100 text-amber-800' : 'bg-blue-100 text-blue-800'
                }`}
              >
                {editingReceipt ? (
                  <Pencil className="w-5 h-5" />
                ) : (
                  <ArrowUpRight className="w-5 h-5" />
                )}
              </div>
              <div className="min-w-0">
                <h3 className="font-bold text-slate-900 text-sm sm:text-base truncate">
                  {editingReceipt
                    ? `Chỉnh Sửa Phiếu Xuất Kho: ${editingReceipt.issueCode} (Mẫu QN-OPR-PR11-FM06)`
                    : 'Lập Phiếu Xuất Kho (Mẫu QN-OPR-PR11-FM06)'}
                </h3>
                <p className="text-xs text-slate-500 line-clamp-1">
                  {editingReceipt
                    ? 'Quyền Quản trị viên (Admin) — Mọi thay đổi số lượng/khối lượng xuất sẽ tự động cập nhật tồn kho & đồng bộ thiết bị'
                    : 'CÔNG TY CỔ PHẦN DỊCH VỤ DẦU KHÍ QUẢNG NGÃI PTSC — Chọn từ tồn kho hoặc thêm dòng vật tư xuất'}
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

              {/* Thông tin đầu phiếu theo mẫu QN-OPR-PR11-FM06 */}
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
                          const latest = StorageService.getOutboundReceipts().filter(
                            (r) => !editingReceipt || r.id !== editingReceipt.id
                          );
                          const activeWh =
                            warehouses.find((w) => w.id === selectedWarehouseId) || warehouses[0];
                          const normDate = formatExcelDate(issueDate) || issueDate;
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
                          delete liveHeaderRef.current.issueCode;
                          setIsCodeManuallyEdited(false);
                          setIssueCode(generateNextOutboundVoucherCode(latest, normDate, activeWh));
                        }}
                        className="inline-flex items-center gap-1 text-[11px] font-medium text-blue-600 hover:text-blue-800 transition"
                        title="Tự động lấy số phiếu xuất kế tiếp theo kho và năm lập phiếu"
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
                      value={issueCode}
                      onLiveChange={(val) => {
                        liveHeaderRef.current.issueCode = val;
                      }}
                      onValueChange={(val) => {
                        delete liveHeaderRef.current.issueCode;
                        setIsCodeManuallyEdited(true);
                        setIssueCode(val);
                      }}
                      placeholder={`PX-${deriveWarehouseAbbrev(warehouses.find((w) => w.id === selectedWarehouseId) || warehouses[0])}-${(issueDate || '').slice(0, 4) || new Date().getFullYear()}-0001`}
                      className="w-full px-2.5 py-1.5 bg-white border border-slate-300 rounded-lg font-mono font-bold text-rose-700 outline-none focus:border-blue-500"
                      required
                    />
                  </div>

                  <div>
                    <label className="block font-semibold text-slate-700 uppercase mb-1">
                      Ngày lập phiếu (*)
                    </label>
                    <input
                      type="date"
                      value={issueDate}
                      onChange={(e) => {
                        delete liveHeaderRef.current.issueCode;
                        setIssueDate(e.target.value);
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
                      Kho xuất hàng (*)
                    </label>
                    <select
                      value={selectedWarehouseId}
                      onChange={(e) => {
                        delete liveHeaderRef.current.issueCode;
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
                  <div className="sm:col-span-2">
                    <label className="block font-semibold text-slate-700 uppercase mb-1">
                      Người nhận {!editingReceipt && '(*)'}
                    </label>
                    <SmoothInput
                      type="text"
                      delayMs={120}
                      flushOnBlur
                      flushOnEnter
                      value={recipientName}
                      onLiveChange={(val) => {
                        liveHeaderRef.current.recipientName = val;
                      }}
                      onValueChange={(val) => {
                        delete liveHeaderRef.current.recipientName;
                        setRecipientName(val);
                      }}
                      placeholder="Ví dụ: Nguyễn Văn Long"
                      className="w-full px-2.5 py-1.5 bg-white border border-slate-300 rounded-lg font-semibold outline-none focus:border-blue-500"
                      required={!editingReceipt}
                    />
                  </div>

                  <div>
                    <label className="block font-semibold text-slate-700 uppercase mb-1">
                      Đơn vị/Tổ/Nhóm {!editingReceipt && '(*)'}
                    </label>
                    <SmoothInput
                      type="text"
                      delayMs={120}
                      flushOnBlur
                      flushOnEnter
                      value={recipientDepartment}
                      onLiveChange={(val) => {
                        liveHeaderRef.current.recipientDepartment = val;
                      }}
                      onValueChange={(val) => {
                        delete liveHeaderRef.current.recipientDepartment;
                        setRecipientDepartment(val);
                      }}
                      placeholder="Ví dụ: Tổ thi công"
                      className="w-full px-2.5 py-1.5 bg-white border border-slate-300 rounded-lg outline-none focus:border-blue-500"
                      required={!editingReceipt}
                    />
                  </div>

                  <div>
                    <label className="block font-semibold text-slate-700 uppercase mb-1">
                      Số PYC/PĐX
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
                      placeholder="Ví dụ: PYC25-0001"
                      className="w-full px-2.5 py-1.5 bg-white border border-slate-300 rounded-lg font-mono outline-none focus:border-blue-500"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-3 gap-3 items-end">
                  <div>
                    <label className="block font-semibold text-slate-700 uppercase mb-1">
                      Lý do xuất kho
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
                      placeholder="Ví dụ: Phục vụ công tác thi công UG piping"
                      className="w-full px-2.5 py-1.5 bg-white border border-slate-300 rounded-lg outline-none focus:border-blue-500"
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
                      list="outbound-form-category-list"
                      value={formCategory}
                      onLiveChange={(val) => {
                        liveHeaderRef.current.formCategory = val;
                      }}
                      onValueChange={(val) => {
                        delete liveHeaderRef.current.formCategory;
                        setFormCategory(val);
                      }}
                      placeholder="Ví dụ: Piping, Kết cấu thép, Điện..."
                      className="w-full px-2.5 py-1.5 bg-white border border-slate-300 rounded-lg outline-none focus:border-blue-500"
                    />
                    <datalist id="outbound-form-category-list">
                      {availableCategories.map((cat) => (
                        <option key={cat} value={cat} />
                      ))}
                    </datalist>
                  </div>

                  <div className="flex items-center gap-4 py-1.5 px-3 bg-white rounded-lg border border-slate-300">
                    <label className="inline-flex items-center gap-1.5 cursor-pointer font-semibold text-slate-800">
                      <input
                        type="radio"
                        name="outboundType"
                        checked={formOutboundType === 'issue'}
                        onChange={() => setFormOutboundType('issue')}
                        className="text-blue-600"
                      />
                      <span>Phiếu xuất kho</span>
                    </label>
                    <label className="inline-flex items-center gap-1.5 cursor-pointer font-semibold text-slate-800">
                      <input
                        type="radio"
                        name="outboundType"
                        checked={formOutboundType === 'transfer'}
                        onChange={() => setFormOutboundType('transfer')}
                        className="text-blue-600"
                      />
                      <span>Xuất điều chuyển</span>
                    </label>
                  </div>
                </div>
              </div>

              {/* Danh sách 8 cột vật tư xuất theo mẫu PXK QLVT */}
              <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h4 className="font-bold text-sm text-slate-800">
                      Chi Tiết Vật Tư Xuất Kho ({formItems.length.toLocaleString('vi-VN')} mục hàng)
                    </h4>
                    <p className="text-xs text-slate-500">
                      Tìm & chọn nhanh từ tồn kho bên dưới hoặc thêm dòng thủ công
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
                      onClick={addManualItemRow}
                      className="flex items-center gap-1 px-3 py-2 sm:py-1.5 bg-slate-100 text-slate-700 hover:bg-slate-200 rounded-lg text-xs font-semibold border border-slate-200 transition min-h-[38px]"
                    >
                      <Plus className="w-3.5 h-3.5" />
                      <span>Thêm Dòng Thủ Công</span>
                    </button>
                  </div>
                </div>

                {/* Thanh tìm kiếm & chọn nhanh từ tồn kho trực tiếp */}
                <div className="relative bg-blue-50/70 p-2.5 rounded-xl border border-blue-200/80">
                  <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
                    <div ref={quickStockInputWrapRef} className="relative flex-1">
                      <SmoothInput
                        type="text"
                        data-quick-search="modal"
                        delayMs={80}
                        value={quickStockQuery}
                        onFocus={() => setIsQuickStockOpen(true)}
                        onValueChange={(val) => {
                          setQuickStockQuery(val);
                          setIsQuickStockOpen(true);
                        }}
                        onPaste={handleQuickStockPaste}
                        placeholder="Tìm nhanh vật tư từ Tồn kho (mã/tên VT, bản vẽ, số phiếu nhập, hợp đồng, mã lô/số kiện, PL, shipment, ghi chú...)"
                        className="w-full pl-9 pr-9 py-2 bg-white border border-blue-200 rounded-xl text-xs font-medium focus:ring-2 focus:ring-blue-500 outline-none shadow-xs"
                      />
                      <Search className="w-4 h-4 text-blue-600 absolute left-3 top-2.5 pointer-events-none" />
                      {quickStockQuery && (
                        <button
                          type="button"
                          onClick={() => {
                            setQuickStockQuery('');
                            setIsQuickStockOpen(false);
                          }}
                          className="p-1 hover:bg-slate-200 rounded absolute right-2.5 top-1.5 text-slate-400"
                        >
                          <X className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                    <button
                      type="button"
                      onClick={openStockPicker}
                      className="inline-flex items-center justify-center gap-1 px-3 py-2 bg-white hover:bg-blue-50 text-blue-700 border border-blue-300 rounded-xl text-xs font-semibold shadow-xs transition whitespace-nowrap min-h-[36px]"
                    >
                      <Package className="w-3.5 h-3.5" />
                      <span>Chọn nhiều mục</span>
                    </button>
                  </div>

                  {/* Dropdown gợi ý tồn kho khả dụng */}
                  {isQuickStockOpen && (
                    <div
                      ref={quickStockDropdownRef}
                      className="absolute left-2.5 right-2.5 top-full mt-1.5 bg-white rounded-xl shadow-2xl border border-slate-200 z-30 max-h-80 overflow-y-auto animate-in fade-in slide-in-from-top-1"
                    >
                      <div className="p-2.5 bg-slate-50 border-b border-slate-100 flex items-center justify-between text-[11px] text-slate-600 font-semibold sticky top-0 bg-slate-50/95 backdrop-blur-xs z-10">
                        <span>
                          Gợi ý tồn kho khả dụng ({quickStockSuggestions.length} kết quả
                          {quickStockQuery ? ` cho "${quickStockQuery}"` : ''})
                        </span>
                        <button
                          type="button"
                          onClick={() => setIsQuickStockOpen(false)}
                          className="text-slate-400 hover:text-slate-700 p-1 rounded"
                        >
                          <X className="w-3.5 h-3.5" />
                        </button>
                      </div>
                      {quickStockSuggestions.length === 0 ? (
                        <div className="p-6 text-center text-xs text-slate-400">
                          {quickStockQuery
                            ? `Không tìm thấy vật tư nào trong tồn kho khớp với từ khóa "${quickStockQuery}".`
                            : 'Không có mặt hàng tồn kho khả dụng nào trong kho này.'}
                        </div>
                      ) : (
                        <div className="divide-y divide-slate-100">
                          {quickStockSuggestions.map((st) => {
                            const isAdded = quickStockAddedKeySet.has(getStockItemMatchKey(st));
                            return (
                              <div
                                key={st.id}
                                onClick={() => {
                                  selectSingleStockItem(st, false);
                                  setIsQuickStockOpen(false);
                                }}
                                className={`p-3 hover:bg-blue-50/70 cursor-pointer transition flex items-center justify-between gap-3 text-xs ${
                                  isAdded ? 'bg-blue-50/30' : ''
                                }`}
                              >
                                <div className="min-w-0 flex-1">
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    <span className="font-mono font-bold text-blue-700 text-xs" data-user-content="true">
                                      {st.materialCode}
                                    </span>
                                    {st.packageNo && st.packageNo !== 'N/A' && (
                                      <span className="px-1.5 py-0.5 bg-slate-100 text-slate-700 rounded text-[10px] font-mono font-semibold">
                                        <span>Kiện:</span> <span data-user-content="true">{st.packageNo}</span>
                                      </span>
                                    )}
                                    {st.packingListNo && st.packingListNo !== 'N/A' && (
                                      <span className="text-slate-400 text-[10px] font-mono">
                                        PL: <span data-user-content="true">{st.packingListNo}</span>
                                      </span>
                                    )}
                                    {isAdded && (
                                      <span className="px-1.5 py-0.5 bg-emerald-100 text-emerald-800 rounded text-[10px] font-bold">
                                        ✓ Đã có trong phiếu
                                      </span>
                                    )}
                                  </div>
                                  <div className="text-slate-800 font-semibold truncate mt-1" data-user-content="true">
                                    {st.materialName}
                                  </div>
                                  <div className="text-[11px] text-slate-500 flex flex-wrap items-center gap-2 mt-0.5">
                                    <span>
                                      <span>Kho:</span>{' '}
                                      {st.warehouseName ? (
                                        <span data-user-content="true">{st.warehouseName}</span>
                                      ) : (
                                        <span>Hiện tại</span>
                                      )}
                                    </span>
                                    {st.storageLocation && (
                                      <>
                                        <span>•</span>
                                        <span className="text-emerald-700 font-semibold">
                                          <span>Vị trí:</span> <span data-user-content="true">{st.storageLocation}</span>
                                        </span>
                                      </>
                                    )}
                                    <span>•</span>
                                    <span>
                                      <span>ĐVT:</span> <span data-user-content="true">{st.unit}</span>
                                    </span>
                                    {(() => {
                                      const dwgText = getDisplayDrawingText(st);
                                      if (!dwgText) return null;
                                      return (
                                        <>
                                          <span>•</span>
                                          <span className="font-mono text-[10px] text-indigo-700 font-medium">
                                            <span>Bản vẽ:</span> <span data-user-content="true">{dwgText}</span>
                                          </span>
                                        </>
                                      );
                                    })()}
                                  </div>
                                </div>
                                <div className="text-right shrink-0">
                                  <div className="font-bold text-slate-900 font-mono text-sm tabular-nums">
                                    {st.currentQuantity.toLocaleString('vi-VN', {
                                      maximumFractionDigits: 4
                                    })}{' '}
                                    <span data-user-content="true">{st.unit}</span>
                                  </div>
                                  <div className="text-[11px] font-mono text-emerald-700 tabular-nums">
                                    {st.currentWeightKg.toLocaleString('vi-VN', {
                                      minimumFractionDigits: 0,
                                      maximumFractionDigits: 2
                                    })}{' '}
                                    kg
                                  </div>
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      selectSingleStockItem(st, false);
                                      setIsQuickStockOpen(false);
                                    }}
                                    className="mt-1.5 px-2.5 py-1 rounded-lg font-bold text-[11px] transition shadow-xs inline-flex items-center gap-1 bg-blue-600 hover:bg-blue-700 text-white"
                                  >
                                    <Plus className="w-3.5 h-3.5" />
                                    <span>{isAdded ? 'Thêm dòng' : 'Chọn xuất'}</span>
                                  </button>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  )}
                </div>

                {/* Hướng dẫn dán nhanh nhiều dòng từ Excel & thông báo kết quả dán */}
                <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 bg-slate-50 border border-slate-200/90 rounded-xl text-[11px] text-slate-600">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <ClipboardPaste className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                    <span>
                      Mẹo dán nhanh từ Excel: Copy nhiều dòng (hoặc nhiều cột) Mã vật tư, Tên vật tư, Mã lô / Số kiện, Số lượng... rồi nhấn Ctrl+V vào ô tìm nhanh hoặc trực tiếp vào ô trong bảng — hệ thống tự động thêm dòng &amp; điền dữ liệu.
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
                    <table className="w-full text-left text-xs min-w-[1560px]">
                      <thead className="bg-slate-100 text-slate-700 font-semibold border-b border-slate-200">
                        <tr>
                          <th className="p-2 w-11 text-center">STT</th>
                          <th className="p-2 min-w-[220px]">Mã vật tư</th>
                          <th className="p-2 min-w-[300px]">Tên vật tư (*)</th>
                          <th className="p-2 min-w-[205px]">Số kiện (Package No.)</th>
                          <th className="p-2 min-w-[165px]">Mã lô</th>
                          <th className="p-2 min-w-[160px]">Bản vẽ</th>
                          <th className="p-2 min-w-[130px] text-right">Số lượng (cây/tấm)</th>
                          <th className="p-2 min-w-[90px] text-center">ĐVT</th>
                          <th className="p-2 min-w-[140px] text-right">Khối lượng (Kg)</th>
                          <th className="p-2 min-w-[200px]">Ghi chú</th>
                          <th className="p-2 w-14 text-center sticky right-0 bg-slate-100 z-10 shadow-[-2px_0_4px_rgba(0,0,0,0.06)] border-l border-slate-200">
                            Xóa
                          </th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {formItems.length === 0 ? (
                          <tr>
                            <td colSpan={11} className="p-8 text-center text-slate-400">
                              Chưa có vật tư xuất. Bấm <strong>"Chọn nhiều mục"</strong> hoặc{' '}
                              <strong>"Thêm Dòng Thủ Công"</strong> để lập phiếu xuất kho.
                            </td>
                          </tr>
                        ) : visibleFormItems.length === 0 ? (
                          <tr>
                            <td colSpan={11} className="p-6 text-center text-slate-400">
                              Không có dòng vật tư nào khớp từ khóa lọc.
                            </td>
                          </tr>
                        ) : (
                          visibleFormItems.map(({ item, realIdx }) => (
                            <OutboundItemRow
                              key={item.id || realIdx}
                              item={item}
                              realIdx={realIdx}
                              selectedWarehouseId={selectedWarehouseId}
                              stockPackageIndex={stockPackageIndex}
                              isPkgDropdownOpen={activePkgDropdown?.rowIdx === realIdx}
                              onUpdateField={updateItemRow}
                              onLiveEdit={handleLiveRowEdit}
                              onMaterialNameBlur={handleMaterialNameBlur}
                              onAutoCode={handleAutoGenerateRowMaterialCode}
                              onOpenPkgDropdown={openPackageDropdown}
                              onPkgKeyDown={handlePkgKeyDown}
                              onTogglePkgDropdown={handleTogglePkgDropdown}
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
                        Tổng số lượng xuất:{' '}
                        <strong className="text-rose-700 tabular-nums">
                          {formTotals.totalQuantity.toLocaleString('vi-VN', {
                            maximumFractionDigits: 4
                          })}
                        </strong>
                      </span>
                      <span>
                        Tổng khối lượng xuất:{' '}
                        <strong className="text-rose-700 tabular-nums">
                          {formTotals.totalWeightKg.toLocaleString('vi-VN', {
                            minimumFractionDigits: 0,
                            maximumFractionDigits: 2
                          })}{' '}
                          Kg
                        </strong>
                      </span>
                    </div>
                  </div>
                )}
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
                      ? 'Lưu Cập Nhật Phiếu Xuất Kho'
                      : 'Lưu Phiếu Xuất Kho'}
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

        {activePkgDropdown &&
          activePkgRow &&
          typeof document !== 'undefined' &&
          createPortal(
            <div
              ref={pkgDropdownPortalRef}
              role="listbox"
              aria-label="Gợi ý kiện hàng còn tồn kho"
              onMouseDown={(e) => e.preventDefault()}
              className="fixed z-[90] bg-white rounded-xl border border-slate-200 shadow-2xl flex flex-col overflow-hidden"
            >
              <div className="px-3 py-2 bg-slate-50 border-b border-slate-200 flex items-center justify-between gap-2 shrink-0">
                <div className="flex items-center gap-1.5 min-w-0">
                  <Package className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                  <span className="text-[11px] font-bold text-slate-800 truncate">
                    Kiện còn tồn kho
                  </span>
                  {activePkgSuggestions.length > 0 && (
                    <span className="px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-800 font-mono text-[10px] font-bold shrink-0">
                      {activePkgSuggestions.length} kiện
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  {activePkgDropdown.filterByQuery && (
                    <button
                      type="button"
                      onClick={() =>
                        setActivePkgDropdown((prev) =>
                          prev ? { ...prev, filterByQuery: false } : null
                        )
                      }
                      className="text-[10px] font-semibold text-blue-600 hover:text-blue-800 cursor-pointer"
                    >
                      Hiện tất cả
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={closePackageDropdown}
                    className="p-0.5 text-slate-400 hover:text-slate-700 rounded cursor-pointer"
                    aria-label="Đóng danh sách gợi ý kiện"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>

              {!activePkgRow.materialCode.trim() && !activePkgRow.materialName.trim() ? (
                <div className="p-4 text-center text-xs text-slate-500">
                  Nhập <strong>Mã vật tư</strong> hoặc <strong>Tên vật tư</strong> ở cột bên trái để hệ thống tự gợi ý các kiện còn tồn kho.
                </div>
              ) : activePkgSuggestions.length === 0 ? (
                <div className="p-4 text-center space-y-1.5">
                  <div className="text-xs font-semibold text-slate-700">
                    {activePkgDropdown.filterByQuery
                      ? 'Không tìm thấy kiện nào khớp từ khóa đang gõ.'
                      : 'Không tìm thấy kiện nào còn tồn kho cho vật tư này.'}
                  </div>
                  <div className="text-[11px] text-slate-500">
                    {activePkgDropdown.filterByQuery
                      ? 'Bạn có thể bấm "Hiện tất cả" để xem toàn bộ các kiện còn tồn của vật tư.'
                      : 'Bạn vẫn có thể tự nhập Số kiện thủ công hoặc kiểm tra lại Kho xuất / Mã vật tư.'}
                  </div>
                </div>
              ) : (
                <>
                  {!activePkgSuggestions[0].inSelectedWarehouse && (
                    <div className="px-3 py-1.5 bg-amber-50 border-b border-amber-200 text-[11px] text-amber-800 flex items-center gap-1.5 shrink-0">
                      <AlertCircle className="w-3.5 h-3.5 text-amber-600 shrink-0" />
                      <span>
                        Kho xuất hiện tại chưa có tồn vật tư này — đang hiển thị kiện còn tồn ở kho khác.
                      </span>
                    </div>
                  )}

                  <div className="overflow-y-auto overscroll-contain divide-y divide-slate-100 flex-1 min-h-0">
                    {activePkgSuggestions.map((sug, sIdx) => {
                      const st = sug.stock;
                      const pkgDisplay =
                        st.packageNo && st.packageNo !== 'N/A'
                          ? st.packageNo
                          : 'Chưa gắn số kiện (N/A)';
                      const isHighlighted = sIdx === highlightedPkgIdx;

                      return (
                        <button
                          key={st.id}
                          type="button"
                          role="option"
                          aria-selected={sug.isCurrentRowMatch}
                          onMouseEnter={() => setHighlightedPkgIdx(sIdx)}
                          onClick={() =>
                            handleSelectSuggestedPackage(activePkgDropdown.rowIdx, sug)
                          }
                          className={`w-full text-left px-3 py-2 transition flex items-start justify-between gap-2.5 cursor-pointer ${
                            isHighlighted
                              ? 'bg-blue-50/90'
                              : sug.isCurrentRowMatch
                                ? 'bg-emerald-50/60 hover:bg-blue-50/70'
                                : 'bg-white hover:bg-slate-50'
                          }`}
                        >
                          <div className="min-w-0 flex-1 space-y-0.5">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span
                                className="font-mono font-bold text-xs text-slate-900"
                                data-user-content="true"
                              >
                                {pkgDisplay}
                              </span>
                              {sug.isCurrentRowMatch && (
                                <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-800 text-[10px] font-bold">
                                  <Check className="w-2.5 h-2.5" />
                                  <span>Đang chọn</span>
                                </span>
                              )}
                              {!sug.inSelectedWarehouse && (
                                <span
                                  className="px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 text-[10px] font-semibold truncate max-w-[140px]"
                                  data-user-content="true"
                                >
                                  {st.warehouseName}
                                </span>
                              )}
                            </div>

                            {st.packageName && (
                              <div
                                className="text-[11px] text-slate-600 truncate"
                                data-user-content="true"
                              >
                                {st.packageName}
                              </div>
                            )}

                            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[10px] font-mono text-slate-500">
                              {st.packingListNo && st.packingListNo !== 'N/A' && (
                                <span>
                                  PL: <strong className="text-blue-700">{st.packingListNo}</strong>
                                </span>
                              )}
                              {st.shipment && st.shipment !== 'N/A' && (
                                <span>Sh: {st.shipment}</span>
                              )}
                              {st.drawingNo && st.drawingNo !== 'N/A' && (
                                <span>BV: {st.drawingNo}</span>
                              )}
                              {st.storageLocation && (
                                <span className="inline-flex items-center gap-0.5 text-slate-600">
                                  <MapPin className="w-2.5 h-2.5 text-slate-400" />
                                  <span data-user-content="true">{st.storageLocation}</span>
                                </span>
                              )}
                            </div>

                            {sug.allocatedInOtherRowsQty > 0 && (
                              <div className="text-[10px] text-amber-700 font-medium">
                                Đã chọn trên dòng khác trong phiếu:{' '}
                                {sug.allocatedInOtherRowsQty.toLocaleString('vi-VN')} {st.unit}
                              </div>
                            )}
                          </div>

                          <div className="text-right shrink-0 font-mono">
                            <div
                              className={`text-xs font-extrabold tabular-nums ${
                                sug.remainingQty > 0 ? 'text-emerald-700' : 'text-rose-600'
                              }`}
                            >
                              {sug.remainingQty.toLocaleString('vi-VN')} {st.unit}
                            </div>
                            <div className="text-[10px] text-slate-500 tabular-nums">
                              {sug.remainingWeightKg.toLocaleString('vi-VN')} kg
                            </div>
                          </div>
                        </button>
                      );
                    })}
                  </div>

                  <div className="px-3 py-1.5 bg-slate-50 border-t border-slate-200 text-[10px] text-slate-500 shrink-0">
                    Chọn kiện để tự động đồng bộ Số kiện, Packing List, Shipment &amp; Bản vẽ xuất kho.
                  </div>
                </>
              )}
            </div>,
            document.body
          )}
      </div>

      {/* Modal Chọn Từ Tồn Kho (Phân trang mượt cho 100.000+ bản ghi, tích chọn nhanh bằng Checkbox) */}
      {isPickStockOpen && (
        <div className={`fixed inset-0 ${pickerZIndexClass} flex items-center justify-center bg-slate-900/60 backdrop-blur-sm p-2 sm:p-4 overscroll-contain`}>
          <ModalGuard
            title="Chọn Hàng Hóa Từ Tồn Kho Khả Dụng"
            priority={guardPriority + 10}
            onClose={() => setIsPickStockOpen(false)}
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
              <ModalCloseButton onClick={() => setIsPickStockOpen(false)} />
            </div>

            <div className="shrink-0 p-3.5 sm:p-4 border-b border-slate-100 flex flex-col sm:flex-row gap-2.5">
              <div className="relative flex-1">
                <SmoothInput
                  type="text"
                  data-quick-search="modal"
                  value={stockSearch}
                  onValueChange={(val) => {
                    setStockSearch(val);
                    setStockPage(1);
                  }}
                  placeholder="Gõ tìm nhanh mọi thông tin nhập kho (mã/tên VT, bản vẽ, số phiếu nhập, hợp đồng, vị trí, mã lô/số kiện, PL, shipment, ghi chú...)"
                  className="w-full pl-9 pr-4 py-2.5 sm:py-2 bg-slate-50 border border-slate-200 rounded-xl text-base sm:text-xs focus:bg-white focus:ring-2 focus:ring-blue-500 outline-none"
                />
                <Search className="w-4 h-4 text-slate-400 absolute left-3 top-3 sm:top-2.5" />
              </div>
              <div className="w-full sm:w-72 min-w-0">
                <select
                  value={stockPickerWarehouseFilter}
                  onChange={(e) => {
                    setStockPickerWarehouseFilter(e.target.value);
                    setStockPage(1);
                  }}
                  className="w-full min-w-0 max-w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs font-semibold focus:bg-white focus:ring-2 focus:ring-blue-500 outline-none truncate"
                >
                  <option value="all">
                    {isAdmin
                      ? '🌐 Tất cả các kho'
                      : `Tất cả kho được phép (${authorizedWarehouses.length})`}
                  </option>
                  {authorizedWarehouses.map((w) => (
                    <option key={w.id} value={w.id}>
                      Kho: {w.name} {w.id === selectedWarehouseId ? ' (Đang chọn)' : ''}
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
                                disabled={pagedStockForPicker.length === 0}
                                ref={(el) => {
                                  if (el) el.indeterminate = isSomeStockPageSelected;
                                }}
                                onChange={toggleSelectStockPage}
                                className="w-4 h-4 rounded text-blue-600 focus:ring-blue-500 border-slate-300 cursor-pointer disabled:opacity-40"
                              />
                              <span>Chọn</span>
                            </label>
                          </th>
                          <th className="p-3 w-28 text-center whitespace-nowrap">Thao tác</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {pagedStockForPicker.length === 0 ? (
                          <tr>
                            <td colSpan={9} className="p-8 text-center text-slate-400">
                              Không tìm thấy mặt hàng tồn kho nào phù hợp.
                            </td>
                          </tr>
                        ) : (
                          pagedStockForPicker.map((st) => {
                            const isChecked = selectedStockKeySet.has(getStockItemMatchKey(st));
                            return (
                              <tr
                                key={st.id}
                                onDoubleClick={() => selectSingleStockItem(st, true)}
                                onClick={() => toggleStockItemSelection(st)}
                                className={`cursor-pointer select-none transition-colors ${
                                  isChecked
                                    ? 'bg-blue-50/70 hover:bg-blue-100/60'
                                    : 'hover:bg-slate-50'
                                }`}
                                title="Bấm 'Chọn' hoặc Nhấp đúp chuột để đưa ngay vào phiếu xuất"
                              >
                                <td className="p-3 font-mono font-bold text-blue-700 whitespace-nowrap" data-user-content="true">
                                  {st.materialCode}
                                </td>
                                <td className="p-3">
                                  <span className="font-semibold text-slate-900 block leading-snug" data-user-content="true">
                                    {st.materialName}
                                  </span>
                                  <span className="text-[11px] text-slate-500 block">
                                    <span>ĐVT:</span> <span data-user-content="true">{st.unit}</span>
                                  </span>
                                  {(() => {
                                    const dwgText = getDisplayDrawingText(st);
                                    if (!dwgText) return null;
                                    return (
                                      <span className="text-[11px] text-indigo-700 font-mono block mt-0.5 break-words">
                                        <span>Bản vẽ:</span> <span data-user-content="true">{dwgText}</span>
                                      </span>
                                    );
                                  })()}
                                </td>
                                <td className="p-3 font-mono font-semibold text-slate-800 break-words" data-user-content="true">
                                  {st.packageNo}
                                </td>
                                <td className="p-3">
                                  <span className="font-mono text-slate-700 block" data-user-content="true">
                                    {st.packingListNo}
                                  </span>
                                  <span className="font-mono text-slate-400 text-[11px]" data-user-content="true">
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
                                      <span>Vị trí:</span> <span data-user-content="true">{st.storageLocation}</span>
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
                                    onChange={() => toggleStockItemSelection(st)}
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
                                    onClick={() => selectSingleStockItem(st, true)}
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
              currentPage={stockPage}
              totalItems={availableStockForPicker.length}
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
                    {formItems.length.toLocaleString('vi-VN')}
                  </strong>{' '}
                  mục hàng
                </span>
                {availableStockForPicker.length > 0 && (
                  <span className="text-slate-400">
                    ({selectedFilteredStockCount.toLocaleString('vi-VN')}/
                    {availableStockForPicker.length.toLocaleString('vi-VN')} mục khả dụng đang hiển thị)
                  </span>
                )}
              </div>

              <div className="flex flex-wrap items-center justify-end gap-2">
                {availableStockForPicker.length > pagedStockForPicker.length &&
                  selectedFilteredStockCount < availableStockForPicker.length && (
                    <button
                      type="button"
                      onClick={selectAllFilteredStock}
                      className="px-3 py-2 bg-white hover:bg-blue-50 text-blue-700 border border-blue-200 rounded-xl text-xs font-semibold transition min-h-[38px]"
                    >
                      Chọn hết {availableStockForPicker.length.toLocaleString('vi-VN')} kết quả lọc
                    </button>
                  )}

                {selectedFilteredStockCount > 0 && (
                  <button
                    type="button"
                    onClick={clearSelectedFilteredStock}
                    className="px-3 py-2 bg-white hover:bg-slate-100 text-slate-700 border border-slate-300 rounded-xl text-xs font-semibold transition min-h-[38px]"
                  >
                    Bỏ chọn ({selectedFilteredStockCount.toLocaleString('vi-VN')})
                  </button>
                )}

                <button
                  type="button"
                  onClick={() => {
                    setIsPickStockOpen(false);
                    setFormItemSearch('');
                    if (formItems.length > 0) {
                      setFormItemPage(Math.max(1, Math.ceil(formItems.length / FORM_ITEM_PAGE_SIZE)));
                      onToast?.(`Đã cập nhật ${formItems.length.toLocaleString('vi-VN')} mục vào phiếu xuất kho!`, 'success');
                    }
                  }}
                  className="px-5 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-xl text-xs font-bold shadow-sm shadow-blue-500/20 transition active:scale-95 min-h-[38px]"
                >
                  Xong ({formItems.length.toLocaleString('vi-VN')} mục)
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </>
  );
};
