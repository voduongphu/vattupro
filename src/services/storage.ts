import { 
  User, 
  Warehouse, 
  MaterialItem, 
  InboundReceipt, 
  OutboundReceipt, 
  InventoryStockRecord,
  StockFilterParams,
  OsdReceipt,
  OsdStatus,
  TombstoneMap,
  LoginHistoryEntry
} from '../types/inventory';
import {
  type MgmerOverride,
  mergeMgmerOverridesMap,
  normalizePycGroupKey
} from '../utils/mgmerGenerator';
import {
  createEmptyTombstones,
  cleanMaterialText,
  cleanMaterialCode,
  buildNormalizedSearchTerms,
  getCachedCleanLower,
  normKey,
  normUserKey,
  computeEmailAuthDigest,
  isBootstrappedAdminUser,
  roundQty,
  sumInboundItems,
  sumOutboundItems,
  mergeTombstones,
  isRecordDeleted,
  mergeUsersAdditive,
  mergeWarehousesAdditive,
  mergeMaterialsAdditive,
  mergeInboundReceiptsAdditive,
  mergeOutboundReceiptsAdditive,
  mergeOsdReceiptsAdditive,
  buildLatestMaterialsFromReceipts,
  collectUsedMaterialCodeKeys,
  generateUniqueMaterialCode,
  normalizeAllowedWarehouseIds
} from '../utils/additiveMerge';
import {
  buildInboundItemExtraSearch,
  buildInboundReceiptSearchHeader,
  buildMaterialCatalogExtraSearch,
  matchesDrawingNoFilter,
  matchesInventoryStockSearch
} from '../utils/inventoryStockSearch';
import {
  cleanupLegacyInboundReceipts,
  cleanupLegacyOutboundReceipts
} from '../utils/batchPackageCleanup';
import { repairConfusedOutboundReceipts } from '../utils/outboundVoucherRepair';
import { incrementVersionVector } from '../utils/versionVector';
import {
  MAX_LOCAL_LOGIN_HISTORY,
  mergeLoginHistoryEntries
} from '../utils/loginHistory';

function getLocalActorId(): string {
  try {
    if (typeof localStorage !== 'undefined') {
      const raw = localStorage.getItem('vtp_auth_session_v5');
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed?.user?.username) return parsed.user.username;
        if (parsed?.session?.deviceId) return parsed.session.deviceId;
      }
    }
  } catch {}
  return 'local';
}

const STORAGE_KEYS = {
  USERS: 'vtp_inventory_users_v2',
  WAREHOUSES: 'vtp_inventory_warehouses_v2',
  MATERIALS: 'vtp_inventory_materials_v2',
  INBOUND: 'vtp_inventory_inbound_v2',
  OUTBOUND: 'vtp_inventory_outbound_v2',
  OSD: 'vtp_inventory_osd_v2',
  CURRENT_USER: 'vtp_inventory_current_user_v2',
  TOMBSTONES: 'vtp_inventory_tombstones_v2',
  LOGIN_HISTORY: 'vtp_inventory_login_history_v1',
  MGMER_OVERRIDES: 'vtp_inventory_mgmer_overrides_v1',
  DELETED_INBOUND: 'vtp_deleted_inbound_ids_v2',
  DELETED_OUTBOUND: 'vtp_deleted_outbound_ids_v2',
  DELETED_MATERIALS: 'vtp_deleted_material_ids_v2',
  DELETED_USERS: 'vtp_deleted_user_ids_v2'
};

const LARGE_DATA_KEYS = new Set<string>([
  STORAGE_KEYS.INBOUND,
  STORAGE_KEYS.OUTBOUND,
  STORAGE_KEYS.MATERIALS,
  STORAGE_KEYS.OSD,
  STORAGE_KEYS.MGMER_OVERRIDES
]);

const SEED_FLAG_KEY = 'vtp_inventory_seeded_flag_v4';
const AUTO_MAT_SYNC_BASELINE_KEY = 'vtp_mat_receipt_autosync_v1';
const IDB_NAME = 'vtp_inventory_idb_v2';
const IDB_STORE = 'kv_store';
const IDB_VERSION = 1;
let bootBaselineStartedAtMs = 0;

function isAutoSyncedMaterialNote(notes?: string): boolean {
  if (!notes) return false;
  const trimmed = notes.trim();
  return (
    trimmed.startsWith('Đồng bộ từ ') ||
    trimmed.startsWith('Tự động tạo ')
  );
}

// Tài khoản Quản trị gốc mặc định khi hệ thống khởi tạo lần đầu
const ROOT_ADMIN_USER: User = {
  id: 'user-admin-01',
  username: 'Võ Dương Phú',
  fullName: 'Võ Dương Phú (Tổng Quản Trị)',
  role: 'admin',
  password: '1234567',
  email: 'voduongphu@gmail.com',
  emailDigest: computeEmailAuthDigest('voduongphu@gmail.com'),
  phone: '0908 123 456',
  department: 'Ban Giám Đốc / QL Dự Án',
  isActive: true,
  createdAt: '2026-01-01T08:00:00Z',
  updatedAt: 1
};

function safeLocalGetRaw(key: string): string | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

// ============================================================================
// High-Performance In-Memory Cache + IndexedDB Persistence Engine (100k+ rows)
// ============================================================================
const memoryCache = new Map<string, any>();
let idbPromise: Promise<IDBDatabase | null> | null = null;
let initPromise: Promise<void> | null = null;
let isHydrated = false;
let pendingWrites = new Set<Promise<void>>();

export type LocalMutationKind = 'meta' | 'materials' | 'inbound' | 'outbound' | 'osd';
export interface LocalMutationDetails {
  users?: boolean;
  warehouses?: boolean;
  tombstones?: boolean;
}
const subscribers = new Set<() => void>();
const localMutationListeners = new Set<
  (kind: LocalMutationKind, codes?: string[], details?: LocalMutationDetails) => void
>();

function notifySubscribers(): void {
  subscribers.forEach((fn) => {
    try {
      fn();
    } catch (err) {
      console.error('Subscriber error:', err);
    }
  });
}

function emitLocalMutation(
  kind: LocalMutationKind,
  codes?: string[],
  details?: LocalMutationDetails
): void {
  localMutationListeners.forEach((fn) => {
    try {
      fn(kind, codes, details);
    } catch (err) {
      console.error('Local mutation listener error:', err);
    }
  });
}

// Version counter cho cache tính toán tồn kho & cache danh sách đã chuẩn hóa / lọc tombstone
let inventoryVersion = 1;
let tombstoneVersion = 1;
let inboundDataVersion = 1;
let outboundDataVersion = 1;
let materialsDataVersion = 1;
let warehousesDataVersion = 1;
let osdDataVersion = 1;
let materialsSyncDoneReceiptSig = '';

let cachedInboundVersionKey = '';
let cachedInboundReceipts: InboundReceipt[] = [];
let cachedOutboundVersionKey = '';
let cachedOutboundReceipts: OutboundReceipt[] = [];
let cachedMaterialsVersionKey = '';
let cachedMaterials: MaterialItem[] = [];
let cachedWarehousesVersionKey = '';
let cachedWarehouses: Warehouse[] = [];
let cachedOsdVersionKey = '';
let cachedOsdReceipts: OsdReceipt[] = [];

function bumpVersionForKey(key: string): void {
  if (key === STORAGE_KEYS.INBOUND || key === STORAGE_KEYS.DELETED_INBOUND) {
    inboundDataVersion++;
    inventoryVersion++;
  } else if (key === STORAGE_KEYS.OUTBOUND || key === STORAGE_KEYS.DELETED_OUTBOUND) {
    outboundDataVersion++;
    inventoryVersion++;
  } else if (key === STORAGE_KEYS.MATERIALS || key === STORAGE_KEYS.DELETED_MATERIALS) {
    materialsDataVersion++;
  } else if (key === STORAGE_KEYS.WAREHOUSES) {
    warehousesDataVersion++;
    inventoryVersion++;
  } else if (key === STORAGE_KEYS.OSD) {
    osdDataVersion++;
    inventoryVersion++;
  } else if (key === STORAGE_KEYS.TOMBSTONES) {
    tombstoneVersion++;
    inventoryVersion++;
  }
}

function getReceiptDataSig(): string {
  return `${inboundDataVersion}:${outboundDataVersion}:${tombstoneVersion}`;
}

let cachedBaseVersion = -1;
let cachedBaseRecords: InventoryStockRecord[] = [];
let cachedMergedReportVersion = -1;
let cachedMergedReportRecords: InventoryStockRecord[] = [];
let cachedFilterOptions: {
  availablePLs: string[];
  availableShipments: string[];
  availableMakers: string[];
  availableSuppliers: string[];
  availableCategories: string[];
  availableLocations: string[];
  availableDrawings: string[];
  totalPLCount: number;
  totalShipmentCount: number;
} = {
  availablePLs: [],
  availableShipments: [],
  availableMakers: [],
  availableSuppliers: [],
  availableCategories: [],
  availableLocations: [],
  availableDrawings: [],
  totalPLCount: 0,
  totalShipmentCount: 0
};

function openIDB(): Promise<IDBDatabase | null> {
  if (idbPromise) return idbPromise;
  if (typeof indexedDB === 'undefined') {
    idbPromise = Promise.resolve(null);
    return idbPromise;
  }

  idbPromise = new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      console.warn('IndexedDB open timed out, falling back to local memory/localStorage.');
      resolve(null);
    }, 5000);
    const finish = (db: IDBDatabase | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(db);
    };
    try {
      const req = indexedDB.open(IDB_NAME, IDB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE);
        }
      };
      req.onsuccess = () => finish(req.result);
      req.onblocked = () => {
        console.warn('IndexedDB open blocked on mobile browser, continuing without blocking UI.');
        finish(null);
      };
      req.onerror = () => {
        console.warn('IndexedDB unavailable, using in-memory/localStorage fallback:', req.error);
        finish(null);
      };
    } catch (e) {
      console.warn('IndexedDB open exception:', e);
      finish(null);
    }
  });
  return idbPromise;
}

async function idbGetAll(db: IDBDatabase): Promise<Map<string, any>> {
  return new Promise((resolve) => {
    const map = new Map<string, any>();
    try {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const store = tx.objectStore(IDB_STORE);
      const cursorReq = store.openCursor();
      cursorReq.onsuccess = (e) => {
        const cursor = (e.target as IDBRequest<IDBCursorWithValue | null>).result;
        if (cursor) {
          map.set(String(cursor.key), cursor.value);
          cursor.continue();
        } else {
          resolve(map);
        }
      };
      cursorReq.onerror = () => resolve(map);
    } catch {
      resolve(map);
    }
  });
}

// ============================================================================
// Batched Write Transaction & Coalescing Queue for IndexedDB
// Gom nhiều thao tác ghi đĩa liên tục vào 1 IDB Transaction duy nhất
// ============================================================================
const idbBatchQueue = new Map<string, any>();
const idbDeleteQueue = new Set<string>();
let isIdbBatchFlushing = false;
let idbBatchScheduled = false;
let activeBatchPromise: Promise<void> | null = null;

function scheduleIdbBatchFlush(delayMs = 16): void {
  if (idbBatchScheduled) return;
  idbBatchScheduled = true;

  const trigger =
    typeof queueMicrotask === 'function' && delayMs <= 0
      ? queueMicrotask
      : (cb: () => void) => setTimeout(cb, Math.max(0, delayMs));

  trigger(() => {
    idbBatchScheduled = false;
    void executeIdbBatchFlush();
  });
}

async function executeIdbBatchFlush(): Promise<void> {
  if (isIdbBatchFlushing) {
    if (activeBatchPromise) {
      try {
        await activeBatchPromise;
      } catch {
        // ignore
      }
    }
  }

  if (idbBatchQueue.size === 0 && idbDeleteQueue.size === 0) return;

  isIdbBatchFlushing = true;
  const p = (async () => {
    try {
      const db = await openIDB();
      if (!db) {
        idbBatchQueue.clear();
        idbDeleteQueue.clear();
        return;
      }

      const entries = Array.from(idbBatchQueue.entries());
      const deletes = Array.from(idbDeleteQueue.values());
      idbBatchQueue.clear();
      idbDeleteQueue.clear();

      if (entries.length === 0 && deletes.length === 0) return;

      await new Promise<void>((resolve) => {
        let settled = false;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          console.warn('IDB batch transaction timed out, continuing.');
          resolve();
        }, 5000);
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve();
        };
        try {
          // MỞ 1 TRANSACTION DUY NHẤT CHO TOÀN BỘ CÁC BẢNG/KEY CẦN GHI
          const tx = db.transaction(IDB_STORE, 'readwrite');
          const store = tx.objectStore(IDB_STORE);
          for (let i = 0; i < entries.length; i++) {
            store.put(entries[i][1], entries[i][0]);
          }
          for (let i = 0; i < deletes.length; i++) {
            store.delete(deletes[i]);
          }
          tx.oncomplete = finish;
          tx.onerror = (err) => {
            console.warn('IDB batch transaction error:', err);
            finish();
          };
          tx.onabort = (err) => {
            console.warn('IDB batch transaction aborted:', err);
            finish();
          };
        } catch (e) {
          console.warn('IDB batch transaction exception:', e);
          finish();
        }
      });
    } finally {
      isIdbBatchFlushing = false;
      if (idbBatchQueue.size > 0 || idbDeleteQueue.size > 0) {
        scheduleIdbBatchFlush(0);
      }
    }
  })();

  activeBatchPromise = p;
  pendingWrites.add(p);
  p.finally(() => {
    pendingWrites.delete(p);
    if (activeBatchPromise === p) {
      activeBatchPromise = null;
    }
  });

  await p;
}

function idbPut(key: string, value: any): Promise<void> {
  idbDeleteQueue.delete(key);
  idbBatchQueue.set(key, value);
  scheduleIdbBatchFlush(16);
  return activeBatchPromise || Promise.resolve();
}

function idbDelete(key: string): Promise<void> {
  idbBatchQueue.delete(key);
  idbDeleteQueue.add(key);
  scheduleIdbBatchFlush(16);
  return activeBatchPromise || Promise.resolve();
}

function idbPutBatch(entries: Array<[string, any]>): Promise<void> {
  for (let i = 0; i < entries.length; i++) {
    idbDeleteQueue.delete(entries[i][0]);
    idbBatchQueue.set(entries[i][0], entries[i][1]);
  }
  scheduleIdbBatchFlush(16);
  return activeBatchPromise || Promise.resolve();
}

async function idbClear(): Promise<void> {
  idbBatchQueue.clear();
  idbDeleteQueue.clear();
  const db = await openIDB();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

function getItem<T>(key: string, defaultValue: T): T {
  // Ưu tiên tuyệt đối memoryCache (O(1), không bao giờ bị ghi đè bởi dữ liệu cũ khi vượt hạn mức 5MB của localStorage)
  if (memoryCache.has(key)) {
    return memoryCache.get(key) as T;
  }
  try {
    const raw = safeLocalGetRaw(key);
    if (raw !== null && raw !== undefined) {
      const parsed = JSON.parse(raw);
      memoryCache.set(key, parsed);
      return parsed;
    }
  } catch (err) {
    console.error(`Error loading key ${key}:`, err);
  }
  return defaultValue;
}

function setItem<T>(key: string, value: T): void {
  memoryCache.set(key, value);
  bumpVersionForKey(key);

  // Ghi bất đồng bộ xuống IndexedDB (hỗ trợ hàng trăm MB / >100.000 dòng mượt mà)
  void idbPut(key, value);

  // Chỉ đồng bộ localStorage đối với dữ liệu cấu hình nhỏ; xóa bản cũ ở localStorage cho bảng lớn để tránh dữ liệu lệch
  if (LARGE_DATA_KEYS.has(key)) {
    try {
      localStorage.removeItem(key);
    } catch {
      // ignore
    }
  } else {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {
      try {
        localStorage.removeItem(key);
      } catch {
        // ignore
      }
    }
  }
}

interface AggEntry {
  warehouseId: string;
  warehouseName: string;
  warehouseNames?: Set<string>;
  materialCode: string;
  materialName: string;
  unit: string;
  packingListNo: string;
  shipment: string;
  manufacturer: string;
  supplier: string;
  packageNo: string;
  packageName: string;
  category: string;
  drawingNo: string;
  storageLocation: string;
  storageLocations?: Set<string>;
  inboundQuantity: number;
  inboundWeightKg: number;
  returnInboundQuantity: number;
  returnInboundWeightKg: number;
  outboundQuantity: number;
  outboundWeightKg: number;
  transferOutboundQuantity: number;
  transferOutboundWeightKg: number;
  lastUpdated: string;
  allDrawingNos?: Set<string>;
  extraSearchSet?: Set<string>;
}

export function stripKienXuatLabel(raw: string | undefined | null): string {
  if (!raw) return '';
  return String(raw)
    .normalize('NFC')
    .replace(/\(\s*kiện\s+xuất\s*\)|\[\s*kiện\s+xuất\s*\]/gi, ' ')
    .replace(/(?:^|[\s\-–—:;,.])kiện\s+xuất(?!\s*(?:khẩu|nhập|xứ)\b)(?=$|[\s\-–—:;,.])/gi, ' ')
    .replace(/^[\s:\-–—;,.]+|[\s:\-–—;,.]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function cleanStockDisplayValue(raw: string | undefined | null, fallback = 'N/A'): string {
  if (!raw) return fallback;
  const trimmed = cleanMaterialText(raw);
  if (!trimmed) return fallback;
  const upper = trimmed.toUpperCase();
  if (upper === 'N/A' || upper === 'NA' || upper === '-' || upper === '--') {
    return fallback;
  }
  return trimmed;
}

export function cleanStockCodeValue(raw: string | undefined | null, fallback = 'N/A'): string {
  const cleaned = cleanStockDisplayValue(raw, fallback);
  if (cleaned === fallback) return fallback;
  return cleanMaterialCode(cleaned) || fallback;
}

function collectMeaningfulLocations(target: Set<string>, raw?: string | null): void {
  if (!raw) return;
  const parts = String(raw).split(/\s*\|\s*/);
  for (let i = 0; i < parts.length; i++) {
    const cleaned = cleanStockDisplayValue(parts[i], '');
    if (cleaned) {
      target.add(cleaned);
    }
  }
}

export function normStockKeyPart(raw: string | undefined | null): string {
  const cleaned = cleanStockDisplayValue(raw, 'N/A');
  return cleaned === 'N/A' ? 'N/A' : cleaned.toUpperCase();
}

export function normStockCodeKeyPart(raw: string | undefined | null): string {
  const cleaned = cleanStockCodeValue(raw, 'N/A');
  return cleaned === 'N/A' ? 'N/A' : cleaned.toUpperCase();
}

export function buildPackageMergeKey(
  packageNo?: string | null,
  packageName?: string | null
): string {
  const resolvedPkgNo = cleanStockDisplayValue(stripKienXuatLabel(packageNo), 'N/A');
  if (resolvedPkgNo !== 'N/A') {
    const coreNo = resolvedPkgNo.replace(/^(?:kiện|lô)\s+/i, '').trim();
    if (coreNo) {
      return coreNo.toUpperCase();
    }
  }
  const cleanedPkgName = cleanStockDisplayValue(stripKienXuatLabel(packageName), '');
  if (cleanedPkgName && !/^lô\s+/i.test(cleanedPkgName)) {
    const coreName = cleanedPkgName.replace(/^kiện\s+/i, '').trim();
    if (coreName) {
      return coreName.toUpperCase();
    }
  }
  return 'N/A';
}

function isMeaningfulMetaValue(
  val: string | undefined | null,
  genericPlaceholders?: string[]
): boolean {
  const cleaned = cleanStockDisplayValue(val, '');
  if (!cleaned) return false;
  const upper = cleaned.toUpperCase();
  if (upper === 'ĐANG CẬP NHẬT') return false;
  if (genericPlaceholders) {
    for (let i = 0; i < genericPlaceholders.length; i++) {
      if (upper === genericPlaceholders[i]) return false;
    }
  }
  return true;
}

function isAutoGeneratedPackageName(packageName: string, packageNo: string): boolean {
  const strippedName = stripKienXuatLabel(packageName);
  if (!strippedName) return true;
  const normName = strippedName.toUpperCase();
  const normNo = stripKienXuatLabel(packageNo).normalize('NFC').trim().toUpperCase();
  return normName === `KIỆN ${normNo}` || normName === `LÔ ${normNo}` || normName === normNo;
}

function recordDrawingNo(entry: AggEntry, raw?: string | null): void {
  if (!isMeaningfulMetaValue(raw)) return;
  const cleaned = cleanStockDisplayValue(raw, '');
  if (!cleaned) return;
  const cleanedUpper = cleaned.toUpperCase();
  const curMeaningful = isMeaningfulMetaValue(entry.drawingNo);
  if (curMeaningful && entry.drawingNo.toUpperCase() === cleanedUpper && !entry.allDrawingNos) {
    return;
  }
  if (!entry.allDrawingNos) {
    entry.allDrawingNos = new Set<string>();
    if (curMeaningful) {
      entry.allDrawingNos.add(entry.drawingNo);
    }
  }
  for (const existing of entry.allDrawingNos) {
    if (existing.toUpperCase() === cleanedUpper) return;
  }
  entry.allDrawingNos.add(cleaned);
}

function recordDrawingNosArray(entry: AggEntry, list?: string[]): void {
  if (!list || list.length === 0) return;
  for (let i = 0; i < list.length; i++) {
    recordDrawingNo(entry, list[i]);
  }
}

function recordExtraSearchChunk(entry: AggEntry, raw?: string | null): void {
  if (!raw) return;
  if (!isMeaningfulMetaValue(raw)) return;
  if (!entry.extraSearchSet) {
    entry.extraSearchSet = new Set<string>();
  }
  entry.extraSearchSet.add(raw);
}

function recordExtraSearchChunksArray(entry: AggEntry, list?: string[]): void {
  if (!list || list.length === 0) return;
  for (let i = 0; i < list.length; i++) {
    recordExtraSearchChunk(entry, list[i]);
  }
}

function preserveIfDistinct(
  entry: AggEntry,
  prevVal: string | undefined | null,
  nextVal: string | undefined | null
): void {
  if (isMeaningfulMetaValue(prevVal) && isMeaningfulMetaValue(nextVal)) {
    const p = cleanStockDisplayValue(prevVal, '');
    const n = cleanStockDisplayValue(nextVal, '');
    if (p && n && p.toUpperCase() !== n.toUpperCase()) {
      recordExtraSearchChunk(entry, p);
      recordExtraSearchChunk(entry, n);
    }
  }
}

function mergeAggMetadata(
  entry: AggEntry,
  incoming: {
    materialCode: string;
    materialName: string;
    unit: string;
    packingListNo: string;
    shipment: string;
    packageNo: string;
    packageName: string;
    category: string;
    drawingNo: string;
    manufacturer: string;
    supplier: string;
    storageLocation?: string;
    date: string;
  }
): void {
  const isNewerOrSame = incoming.date >= entry.lastUpdated;

  preserveIfDistinct(entry, entry.materialCode, incoming.materialCode);
  preserveIfDistinct(entry, entry.packageNo, incoming.packageNo);
  if (incoming.packageNo !== 'N/A' && entry.packageNo === 'N/A') {
    entry.packageNo = incoming.packageNo;
  }

  if (incoming.packageName) {
    preserveIfDistinct(entry, entry.packageName, incoming.packageName);
    const incomingAuto = isAutoGeneratedPackageName(incoming.packageName, entry.packageNo);
    const existingAuto = isAutoGeneratedPackageName(entry.packageName, entry.packageNo);
    if (!entry.packageName || (existingAuto && !incomingAuto) || (isNewerOrSame && !incomingAuto)) {
      entry.packageName = incoming.packageName;
    }
  }

  if (isMeaningfulMetaValue(incoming.unit)) {
    preserveIfDistinct(entry, entry.unit, incoming.unit);
    if (!isMeaningfulMetaValue(entry.unit, ['BỘ']) || isNewerOrSame) {
      entry.unit = incoming.unit;
    }
  }

  if (isMeaningfulMetaValue(incoming.category, ['CHUNG'])) {
    preserveIfDistinct(entry, entry.category, incoming.category);
    if (!isMeaningfulMetaValue(entry.category, ['CHUNG']) || isNewerOrSame) {
      entry.category = incoming.category;
    }
  } else if (entry.category === 'N/A' && incoming.category !== 'N/A') {
    entry.category = incoming.category;
  }

  if (isMeaningfulMetaValue(incoming.drawingNo)) {
    if (isMeaningfulMetaValue(entry.drawingNo) && entry.drawingNo.toUpperCase() !== incoming.drawingNo.toUpperCase()) {
      recordDrawingNo(entry, entry.drawingNo);
      recordDrawingNo(entry, incoming.drawingNo);
    } else if (entry.allDrawingNos && entry.allDrawingNos.size > 0) {
      recordDrawingNo(entry, incoming.drawingNo);
    }
    if (!isMeaningfulMetaValue(entry.drawingNo) || isNewerOrSame) {
      entry.drawingNo = incoming.drawingNo;
    }
  }

  if (isMeaningfulMetaValue(incoming.manufacturer)) {
    preserveIfDistinct(entry, entry.manufacturer, incoming.manufacturer);
    if (!isMeaningfulMetaValue(entry.manufacturer) || isNewerOrSame) {
      entry.manufacturer = incoming.manufacturer;
    }
  } else if (entry.manufacturer === 'N/A' && incoming.manufacturer !== 'N/A') {
    entry.manufacturer = incoming.manufacturer;
  }

  if (isMeaningfulMetaValue(incoming.supplier)) {
    preserveIfDistinct(entry, entry.supplier, incoming.supplier);
    if (!isMeaningfulMetaValue(entry.supplier) || isNewerOrSame) {
      entry.supplier = incoming.supplier;
    }
  } else if (entry.supplier === 'N/A' && incoming.supplier !== 'N/A') {
    entry.supplier = incoming.supplier;
  }

  if (incoming.storageLocation) {
    if (!entry.storageLocations) {
      entry.storageLocations = new Set<string>();
      collectMeaningfulLocations(entry.storageLocations, entry.storageLocation);
    }
    collectMeaningfulLocations(entry.storageLocations, incoming.storageLocation);
    if (entry.storageLocations.size > 0) {
      entry.storageLocation = Array.from(entry.storageLocations).join(' | ');
    }
  }

  if (incoming.packingListNo && incoming.packingListNo !== 'N/A' && !isVoucherCodeLike(incoming.packingListNo)) {
    preserveIfDistinct(entry, entry.packingListNo, incoming.packingListNo);
    if (entry.packingListNo === 'N/A' || isVoucherCodeLike(entry.packingListNo)) {
      entry.packingListNo = incoming.packingListNo;
    }
  }
  if (incoming.shipment && incoming.shipment !== 'N/A') {
    preserveIfDistinct(entry, entry.shipment, incoming.shipment);
    if (entry.shipment === 'N/A') {
      entry.shipment = incoming.shipment;
    }
  }

  if (incoming.materialName && incoming.materialName !== 'Vật tư' && incoming.materialName !== 'N/A') {
    if (entry.materialName && entry.materialName !== 'Vật tư' && entry.materialName !== 'N/A') {
      preserveIfDistinct(entry, entry.materialName, incoming.materialName);
    }
  }

  if (isNewerOrSame) {
    entry.lastUpdated = incoming.date;
    if (incoming.materialName && incoming.materialName !== 'Vật tư' && incoming.materialName !== 'N/A') {
      entry.materialName = incoming.materialName;
    }
  } else if ((entry.materialName === 'Vật tư' || entry.materialName === 'N/A') && incoming.materialName !== 'Vật tư') {
    entry.materialName = incoming.materialName;
  }
}

export function isVoucherCodeLike(val?: string | null): boolean {
  if (!val) return false;
  const s = val.trim().toUpperCase();
  return (
    /^PNK\d{2}-/i.test(s) ||
    /^PXK\d{2}-/i.test(s) ||
    /^PNK-/i.test(s) ||
    /^PXK-/i.test(s) ||
    /^PN-(?:[A-Z0-9]+-)?\d{2,4}-/i.test(s) ||
    /^PX-(?:[A-Z0-9]+-)?\d{2,4}-/i.test(s) ||
    /^OSD\d{2}-/i.test(s) ||
    /^\d{4}[-/]\d{1,2}[-/]\d{1,2}$/.test(s)
  );
}

function finalizeAggEntries(groupMap: Map<string, AggEntry>): InventoryStockRecord[] {
  const records: InventoryStockRecord[] = new Array(groupMap.size);
  let idx = 0;
  groupMap.forEach((e, key) => {
    const inQty = roundQty(e.inboundQuantity);
    const inWeight = Math.round(e.inboundWeightKg * 100) / 100;
    const retInQty = roundQty(e.returnInboundQuantity);
    const retInWeight = Math.round(e.returnInboundWeightKg * 100) / 100;

    const outQty = roundQty(e.outboundQuantity);
    const outWeight = Math.round(e.outboundWeightKg * 100) / 100;
    const transOutQty = roundQty(e.transferOutboundQuantity);
    const transOutWeight = Math.round(e.transferOutboundWeightKg * 100) / 100;

    // Tổng SL tồn = Tổng SL nhập + Tổng SL nhập trả kho - Tổng SL xuất kho - Tổng SL tái xuất
    const currentQty = roundQty((inQty + retInQty) - (outQty + transOutQty));
    const currentWeight = Math.round(((inWeight + retInWeight) - (outWeight + transOutWeight)) * 100) / 100;

    const warehouseName =
      e.warehouseNames && e.warehouseNames.size > 1
        ? Array.from(e.warehouseNames).join(', ')
        : e.warehouseName;

    const storageLocation =
      e.storageLocations && e.storageLocations.size > 0
        ? Array.from(e.storageLocations).join(' | ')
        : cleanStockDisplayValue(e.storageLocation, '');

    records[idx++] = {
      id: key,
      warehouseId: e.warehouseId,
      warehouseName,
      materialCode: e.materialCode,
      materialName: e.materialName,
      unit: e.unit,
      packingListNo: e.packingListNo,
      shipment: e.shipment,
      manufacturer: e.manufacturer,
      supplier: e.supplier,
      packageNo: e.packageNo,
      packageName: e.packageName,
      category: e.category,
      drawingNo: e.drawingNo,
      storageLocation,
      inboundQuantity: inQty,
      inboundWeightKg: inWeight,
      returnInboundQuantity: retInQty,
      returnInboundWeightKg: retInWeight,
      outboundQuantity: outQty,
      outboundWeightKg: outWeight,
      transferOutboundQuantity: transOutQty,
      transferOutboundWeightKg: transOutWeight,
      currentQuantity: currentQty,
      currentWeightKg: currentWeight,
      lastUpdated: e.lastUpdated,
      ...(e.allDrawingNos && e.allDrawingNos.size > 0
        ? { allDrawingNos: Array.from(e.allDrawingNos) }
        : {}),
      ...(e.extraSearchSet && e.extraSearchSet.size > 0
        ? { extraSearchChunks: Array.from(e.extraSearchSet) }
        : {})
    };
  });
  return records;
}

interface AggKeyMeta {
  plKey: string;
  shpKey: string;
  pkgKey: string;
  mCodeKey: string;
  mNameKey: string;
}

function getAggAvailQty(e: AggEntry): number {
  return roundQty(
    (e.inboundQuantity + e.returnInboundQuantity) -
      (e.outboundQuantity + e.transferOutboundQuantity)
  );
}

function getAggAvailWeight(e: AggEntry): number {
  return (
    Math.round(
      ((e.inboundWeightKg + e.returnInboundWeightKg) -
        (e.outboundWeightKg + e.transferOutboundWeightKg)) *
        100
    ) / 100
  );
}

function pushIndexKey(map: Map<string, string[]>, indexKey: string, entryKey: string): void {
  let list = map.get(indexKey);
  if (!list) {
    list = [entryKey];
    map.set(indexKey, list);
  } else {
    list.push(entryKey);
  }
}

export function buildAggregatedRecords(
  inbounds: InboundReceipt[],
  outbounds: OutboundReceipt[],
  whMap: Map<string, string>,
  startDate?: string,
  endDate?: string,
  strictEndDate = false
): InventoryStockRecord[] {
  const groupMap = new Map<string, AggEntry>();
  const entryMetaByKey = new Map<string, AggKeyMeta>();
  const keysByWhPlShpMat = new Map<string, string[]>();
  const keysByWhMat = new Map<string, string[]>();
  const keysByWhCode = new Map<string, string[]>();
  const keysByWhName = new Map<string, string[]>();

  // Sắp xếp phiếu nhập/xuất theo thứ tự tất định (Ngày chứng từ -> updatedAt -> Mã phiếu) để kết quả FIFO và khối lượng tồn luôn giống hệt nhau trên mọi thiết bị
  const sortedInbounds = [...inbounds].sort((a, b) => {
    const dA = (a.receiptDate || '').slice(0, 10);
    const dB = (b.receiptDate || '').slice(0, 10);
    if (dA !== dB) return dA.localeCompare(dB);
    const uA = Number(a.updatedAt) || 0;
    const uB = Number(b.updatedAt) || 0;
    if (uA !== uB) return uA - uB;
    return normKey(a.receiptCode || a.id).localeCompare(normKey(b.receiptCode || b.id));
  });
  const sortedOutbounds = [...outbounds].sort((a, b) => {
    const dA = (a.issueDate || '').slice(0, 10);
    const dB = (b.issueDate || '').slice(0, 10);
    if (dA !== dB) return dA.localeCompare(dB);
    const uA = Number(a.updatedAt) || 0;
    const uB = Number(b.updatedAt) || 0;
    if (uA !== uB) return uA - uB;
    return normKey(a.issueCode || a.id).localeCompare(normKey(b.issueCode || b.id));
  });

  // Bản đồ tra cứu Packing List & Shipment chuẩn và thông tin danh mục cho từng mã vật tư
  const realPlByItemKey = new Map<string, { pl: string; shp: string }>();
  const realPlByMaterial = new Map<string, { pl: string; shp: string }>();
  const materialExtraChunkByCode = new Map<string, string>();
  const materialDrawingByCode = new Map<string, string>();

  // 1. Khởi tạo từ danh mục vật tư
  try {
    const allMaterials = StorageService.getMaterials();
    for (let i = 0; i < allMaterials.length; i++) {
      const m = allMaterials[i];
      const codeKey = normKey(m.code);
      if (!codeKey) continue;
      const mPl = cleanStockDisplayValue(m.packingListNo, 'N/A');
      const mShp = cleanStockDisplayValue(m.shipment, 'N/A');
      if (mPl !== 'N/A' && !isVoucherCodeLike(mPl)) {
        realPlByMaterial.set(codeKey, { pl: mPl, shp: mShp });
      }
      const extraChunk = buildMaterialCatalogExtraSearch(m);
      if (extraChunk) {
        materialExtraChunkByCode.set(codeKey, extraChunk);
      }
      const mDwg = cleanStockDisplayValue(m.drawingNo, '');
      if (isMeaningfulMetaValue(mDwg)) {
        materialDrawingByCode.set(codeKey, mDwg);
      }
    }
  } catch {
    // an toàn nếu chưa nạp storage
  }

  // 2. Tra cứu từ các phiếu nhập mua hàng thực tế (loại trừ phiếu nhập trả kho)
  for (let i = 0; i < sortedInbounds.length; i++) {
    const rcp = sortedInbounds[i];
    if (rcp.inboundType === 'return') continue;
    const rcpCodeUpper = (rcp.receiptCode || '').toUpperCase().trim();
    const items = rcp.items || [];
    for (let j = 0; j < items.length; j++) {
      const it = items[j];
      const pl = cleanStockDisplayValue(it.packingListNo, 'N/A');
      const shp = cleanStockDisplayValue(it.shipment, 'N/A');
      if (pl !== 'N/A' && !isVoucherCodeLike(pl) && pl.toUpperCase() !== rcpCodeUpper) {
        const effPkg = cleanStockDisplayValue(stripKienXuatLabel(it.packageNo), 'N/A');
        const pkgK = buildPackageMergeKey(effPkg, cleanStockDisplayValue(stripKienXuatLabel(it.packageName), ''));
        const mK = normKey(it.materialCode);
        const whId = rcp.warehouseId;
        if (mK) {
          realPlByItemKey.set(`${whId}__${mK}__${pkgK}`, { pl, shp });
          realPlByItemKey.set(`${mK}__${pkgK}`, { pl, shp });
          realPlByMaterial.set(mK, { pl, shp });
        }
      }
    }
  }

  const resolveActualPlAndShp = (
    rawPl: string | undefined | null,
    rawShp: string | undefined | null,
    mCode: string,
    pkgKey: string,
    whId: string,
    voucherCode?: string,
    isReturn?: boolean
  ): { pl: string; shp: string } => {
    let cleanPl = cleanStockDisplayValue(rawPl, 'N/A');
    let cleanShp = cleanStockDisplayValue(rawShp, 'N/A');
    const vUpper = (voucherCode || '').toUpperCase().trim();

    const isBadPl =
      cleanPl === 'N/A' ||
      isVoucherCodeLike(cleanPl) ||
      (vUpper && cleanPl.toUpperCase() === vUpper) ||
      Boolean(isReturn && isVoucherCodeLike(cleanPl));

    if (isBadPl) {
      const mK = normKey(mCode);
      const matched =
        realPlByItemKey.get(`${whId}__${mK}__${pkgKey}`) ||
        realPlByItemKey.get(`${mK}__${pkgKey}`) ||
        realPlByMaterial.get(mK);
      if (matched) {
        cleanPl = matched.pl;
        if (cleanShp === 'N/A' && matched.shp !== 'N/A') {
          cleanShp = matched.shp;
        }
      } else {
        cleanPl = 'N/A';
      }
    }
    return { pl: cleanPl, shp: cleanShp };
  };

  for (let i = 0; i < sortedInbounds.length; i++) {
    const receipt = sortedInbounds[i];
    const rDateYmd = (receipt.receiptDate || '').slice(0, 10);
    if (startDate && rDateYmd < startDate) continue;
    if (endDate && (strictEndDate ? rDateYmd >= endDate : rDateYmd > endDate)) continue;

    const whName = receipt.warehouseName || whMap.get(receipt.warehouseId) || 'Kho mặc định';
    const items = receipt.items;
    const rDate = receipt.receiptDate || '';
    const whId = receipt.warehouseId;
    const isReturn = receipt.inboundType === 'return';
    const receiptHeaderChunk = buildInboundReceiptSearchHeader(receipt);

    for (let j = 0; j < items.length; j++) {
      const item = items[j];
      const dispPkgNo = cleanStockDisplayValue(stripKienXuatLabel(item.packageNo), 'N/A');
      const dispPkgName = cleanStockDisplayValue(stripKienXuatLabel(item.packageName), '');
      const dispCode = cleanStockCodeValue(item.materialCode, 'N/A');
      const pkgKey = buildPackageMergeKey(dispPkgNo, dispPkgName);

      const resolvedPlShp = resolveActualPlAndShp(
        item.packingListNo,
        item.shipment,
        dispCode,
        pkgKey,
        whId,
        receipt.receiptCode,
        isReturn
      );
      const dispPl = resolvedPlShp.pl;
      const dispShp = resolvedPlShp.shp;

      const dispName = cleanStockDisplayValue(item.materialName, 'Vật tư');
      const dispUnit = cleanStockDisplayValue(item.unit, 'Bộ');
      const dispMaker = cleanStockDisplayValue(item.manufacturer, 'N/A');
      const dispSup = cleanStockDisplayValue(item.supplier, 'N/A');
      const dispCat = cleanStockDisplayValue(item.category, 'N/A');
      const dispDwg = cleanStockDisplayValue(item.drawingNo, 'N/A');
      const dispLoc = cleanStockDisplayValue(item.storageLocation, '');

      const plKey = dispPl === 'N/A' ? 'N/A' : dispPl.toUpperCase();
      const shpKey = dispShp === 'N/A' ? 'N/A' : dispShp.toUpperCase();
      const mCodeKey = dispCode === 'N/A' ? 'N/A' : dispCode.toUpperCase();
      const mNameKey = dispName === 'Vật tư' ? 'N/A' : dispName.toUpperCase();
      const key = `${whId}__${plKey}__${shpKey}__${pkgKey}__${mCodeKey}__${mNameKey}`;

      const itemQty = Number(item.quantity) || 0;
      const itemW = Number(item.weightKg) || 0;

      let entry = groupMap.get(key);
      if (!entry) {
        const locSet = new Set<string>();
        collectMeaningfulLocations(locSet, dispLoc);
        entry = {
          warehouseId: whId,
          warehouseName: whName,
          materialCode: dispCode,
          materialName: dispName,
          unit: dispUnit,
          packingListNo: dispPl,
          shipment: dispShp,
          manufacturer: dispMaker,
          supplier: dispSup,
          packageNo: dispPkgNo,
          packageName: dispPkgName,
          category: dispCat,
          drawingNo: dispDwg,
          storageLocation: locSet.size > 0 ? Array.from(locSet).join(' | ') : '',
          storageLocations: locSet.size > 0 ? locSet : undefined,
          inboundQuantity: isReturn ? 0 : itemQty,
          inboundWeightKg: isReturn ? 0 : itemW,
          returnInboundQuantity: isReturn ? itemQty : 0,
          returnInboundWeightKg: isReturn ? itemW : 0,
          outboundQuantity: 0,
          outboundWeightKg: 0,
          transferOutboundQuantity: 0,
          transferOutboundWeightKg: 0,
          lastUpdated: rDate
        };
        groupMap.set(key, entry);
        entryMetaByKey.set(key, { plKey, shpKey, pkgKey, mCodeKey, mNameKey });
        pushIndexKey(keysByWhPlShpMat, `${whId}__${plKey}__${shpKey}__${mCodeKey}__${mNameKey}`, key);
        pushIndexKey(keysByWhMat, `${whId}__${mCodeKey}__${mNameKey}`, key);
        if (mCodeKey !== 'N/A') {
          pushIndexKey(keysByWhCode, `${whId}__${mCodeKey}`, key);
        }
        if (mNameKey !== 'N/A') {
          pushIndexKey(keysByWhName, `${whId}__${mNameKey}`, key);
        }
      } else {
        if (isReturn) {
          entry.returnInboundQuantity += itemQty;
          entry.returnInboundWeightKg += itemW;
        } else {
          entry.inboundQuantity += itemQty;
          entry.inboundWeightKg += itemW;
        }
        mergeAggMetadata(entry, {
          materialCode: dispCode,
          materialName: dispName,
          unit: dispUnit,
          packingListNo: dispPl,
          shipment: dispShp,
          packageNo: dispPkgNo,
          packageName: dispPkgName,
          category: dispCat,
          drawingNo: dispDwg,
          manufacturer: dispMaker,
          supplier: dispSup,
          storageLocation: dispLoc,
          date: rDate
        });
      }

      recordExtraSearchChunk(entry, receiptHeaderChunk);
      const itemExtraChunk = buildInboundItemExtraSearch(item);
      if (itemExtraChunk) {
        recordExtraSearchChunk(entry, itemExtraChunk);
      }
      if (mCodeKey !== 'N/A') {
        const matKey = normKey(dispCode);
        const catExtra = materialExtraChunkByCode.get(matKey);
        if (catExtra) {
          recordExtraSearchChunk(entry, catExtra);
        }
        const catDwg = materialDrawingByCode.get(matKey);
        if (catDwg) {
          recordDrawingNo(entry, catDwg);
        }
      }
    }
  }

  for (let i = 0; i < sortedOutbounds.length; i++) {
    const receipt = sortedOutbounds[i];
    const iDateYmd = (receipt.issueDate || '').slice(0, 10);
    if (startDate && iDateYmd < startDate) continue;
    if (endDate && (strictEndDate ? iDateYmd >= endDate : iDateYmd > endDate)) continue;

    const whName = receipt.warehouseName || whMap.get(receipt.warehouseId) || 'Kho mặc định';
    const items = receipt.items;
    const iDate = receipt.issueDate || '';
    const whId = receipt.warehouseId;
    const isTransfer = receipt.outboundType === 'transfer';

    for (let j = 0; j < items.length; j++) {
      const item = items[j];
      const dispPkgNo = cleanStockDisplayValue(stripKienXuatLabel(item.packageNo), 'N/A');
      const dispPkgName = cleanStockDisplayValue(stripKienXuatLabel(item.packageName), '');
      const dispCode = cleanStockCodeValue(item.materialCode, 'N/A');
      const pkgKey = buildPackageMergeKey(dispPkgNo, dispPkgName);
      const legacyBatchKey = buildPackageMergeKey(item.batchCode, '');

      const resolvedPlShp = resolveActualPlAndShp(
        item.packingListNo,
        item.shipment,
        dispCode,
        pkgKey !== 'N/A' ? pkgKey : legacyBatchKey,
        whId,
        receipt.issueCode,
        false
      );
      const dispPl = resolvedPlShp.pl;
      const dispShp = resolvedPlShp.shp;
      const dispName = cleanStockDisplayValue(item.materialName, 'Vật tư');
      const dispUnit = cleanStockDisplayValue(item.unit, 'Bộ');
      const dispMaker = cleanStockDisplayValue(item.manufacturer, 'N/A');
      const dispSup = cleanStockDisplayValue(item.supplier, 'N/A');
      const dispCat = cleanStockDisplayValue(item.category, 'N/A');
      const dispDwg = cleanStockDisplayValue(item.drawingNo, 'N/A');

      const plKey = dispPl === 'N/A' ? 'N/A' : dispPl.toUpperCase();
      const shpKey = dispShp === 'N/A' ? 'N/A' : dispShp.toUpperCase();
      const mCodeKey = dispCode === 'N/A' ? 'N/A' : dispCode.toUpperCase();
      const mNameKey = dispName === 'Vật tư' ? 'N/A' : dispName.toUpperCase();
      const exactKey = `${whId}__${plKey}__${shpKey}__${pkgKey}__${mCodeKey}__${mNameKey}`;

      const itemQty = Number(item.quantity) || 0;
      const itemW = Number(item.weightKg) || 0;

      const outMetaPayload = {
        materialCode: dispCode,
        materialName: dispName,
        unit: dispUnit,
        packingListNo: dispPl,
        shipment: dispShp,
        packageNo: dispPkgNo,
        packageName: dispPkgName,
        category: dispCat,
        drawingNo: dispDwg,
        manufacturer: dispMaker,
        supplier: dispSup,
        storageLocation: '',
        date: iDate
      };

      const applyOutToEntry = (target: AggEntry, q: number, w: number): void => {
        if (isTransfer) {
          target.transferOutboundQuantity += q;
          target.transferOutboundWeightKg += w;
        } else {
          target.outboundQuantity += q;
          target.outboundWeightKg += w;
        }
        mergeAggMetadata(target, outMetaPayload);
      };

      let remQty = itemQty;
      let remW = itemW;
      const visitedKeys = new Set<string>();
      let lastMatchedEntry: AggEntry | undefined;

      const consumeFromEntry = (targetKey: string, target: AggEntry): void => {
        if (visitedKeys.has(targetKey)) return;
        visitedKeys.add(targetKey);

        if (remQty > 0) {
          const availQty = getAggAvailQty(target);
          if (availQty <= 0) return;
          const allocQty = Math.min(remQty, availQty);
          const allocW =
            allocQty >= remQty
              ? remW
              : Math.round(remW * (allocQty / remQty) * 100) / 100;
          applyOutToEntry(target, allocQty, allocW);
          remQty = roundQty(remQty - allocQty);
          remW = Math.round((remW - allocW) * 100) / 100;
          lastMatchedEntry = target;
        } else if (remQty === 0 && remW > 0) {
          const availW = getAggAvailWeight(target);
          if (availW <= 0) return;
          const allocW = Math.min(remW, availW);
          applyOutToEntry(target, 0, allocW);
          remW = Math.round((remW - allocW) * 100) / 100;
          lastMatchedEntry = target;
        }
      };

      const consumeFromCandidateList = (
        candidateKeys: string[] | undefined,
        preferPkgKey: string,
        strictPkgOnly: boolean
      ): void => {
        if (!candidateKeys || candidateKeys.length === 0) return;
        if (remQty <= 0 && remW <= 0) return;

        const scored: Array<{ k: string; entry: AggEntry; score: number; order: number }> = [];
        for (let c = 0; c < candidateKeys.length; c++) {
          const candKey = candidateKeys[c];
          if (visitedKeys.has(candKey)) continue;
          const candEntry = groupMap.get(candKey);
          if (!candEntry) continue;
          const meta = entryMetaByKey.get(candKey);
          if (strictPkgOnly && (!meta || meta.pkgKey !== preferPkgKey)) continue;

          const hasAvail = remQty > 0 ? getAggAvailQty(candEntry) > 0 : getAggAvailWeight(candEntry) > 0;
          if (!hasAvail) continue;

          let score = 0;
          if (meta) {
            if (preferPkgKey !== 'N/A' && meta.pkgKey === preferPkgKey) score += 4;
            if (plKey !== 'N/A' && meta.plKey === plKey) score += 2;
            if (shpKey !== 'N/A' && meta.shpKey === shpKey) score += 1;
          }
          scored.push({ k: candKey, entry: candEntry, score, order: c });
        }

        if (scored.length > 1) {
          scored.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.order - b.order));
        }

        for (let c = 0; c < scored.length; c++) {
          if (remQty <= 0 && remW <= 0) break;
          consumeFromEntry(scored[c].k, scored[c].entry);
        }
      };

      // 1. Ưu tiên khớp chính xác tuyệt đối theo khóa (Kho + PL + Shipment + Package No. + Mã VT + Tên VT)
      const exactEntry = groupMap.get(exactKey);
      if (exactEntry && (remQty > 0 || remW > 0)) {
        consumeFromEntry(exactKey, exactEntry);
      }

      // 2. Cầu nối dữ liệu cũ: phiếu xuất cũ trống Package No. nhưng mã lô lại lưu đúng Package No. của phiếu nhập
      if ((remQty > 0 || remW > 0) && pkgKey === 'N/A' && legacyBatchKey !== 'N/A') {
        consumeFromCandidateList(
          keysByWhPlShpMat.get(`${whId}__${plKey}__${shpKey}__${mCodeKey}__${mNameKey}`),
          legacyBatchKey,
          true
        );
        if (remQty > 0 || remW > 0) {
          consumeFromCandidateList(
            keysByWhMat.get(`${whId}__${mCodeKey}__${mNameKey}`),
            legacyBatchKey,
            true
          );
        }
      }

      // 3. Đối trừ FIFO cùng Kho + PL + Shipment + Mã VT + Tên VT (xử lý lệch Package No. giữa dữ liệu cũ/mới)
      if (remQty > 0 || remW > 0) {
        consumeFromCandidateList(
          keysByWhPlShpMat.get(`${whId}__${plKey}__${shpKey}__${mCodeKey}__${mNameKey}`),
          pkgKey,
          false
        );
      }

      // 4. Đối trừ FIFO cùng Kho + Mã VT + Tên VT (xử lý lệch PL / Shipment / Package No.)
      if (remQty > 0 || remW > 0) {
        consumeFromCandidateList(
          keysByWhMat.get(`${whId}__${mCodeKey}__${mNameKey}`),
          pkgKey,
          false
        );
      }

      // 5. Đối trừ FIFO cùng Kho + Mã VT (xử lý sai khác nhỏ về tên vật tư giữa phiếu nhập và phiếu xuất)
      if ((remQty > 0 || remW > 0) && mCodeKey !== 'N/A') {
        consumeFromCandidateList(keysByWhCode.get(`${whId}__${mCodeKey}`), pkgKey, false);
      }

      // 5b. Đối trừ FIFO cùng Kho + Tên VT chuẩn hóa (xử lý trường hợp phiếu xuất có mã vật tư tự sinh/lệch với phiếu nhập nhưng cùng đúng tên vật tư -> tránh báo tồn âm ảo)
      if ((remQty > 0 || remW > 0) && mNameKey !== 'N/A') {
        consumeFromCandidateList(keysByWhName.get(`${whId}__${mNameKey}`), pkgKey, false);
      }

      // 6. Phần vượt tồn thực sự hoặc kỳ lọc không có phiếu nhập tương ứng
      if (remQty > 0 || remW > 0 || (itemQty === 0 && itemW === 0)) {
        if (exactEntry) {
          applyOutToEntry(exactEntry, remQty, remW);
        } else if (lastMatchedEntry && pkgKey === 'N/A') {
          applyOutToEntry(lastMatchedEntry, remQty, remW);
        } else {
          const fallbackEntry: AggEntry = {
            warehouseId: whId,
            warehouseName: whName,
            materialCode: dispCode,
            materialName: dispName,
            unit: dispUnit,
            packingListNo: dispPl,
            shipment: dispShp,
            manufacturer: dispMaker,
            supplier: dispSup,
            packageNo: dispPkgNo,
            packageName: dispPkgName,
            category: dispCat,
            drawingNo: dispDwg,
            storageLocation: '',
            inboundQuantity: 0,
            inboundWeightKg: 0,
            returnInboundQuantity: 0,
            returnInboundWeightKg: 0,
            outboundQuantity: isTransfer ? 0 : remQty,
            outboundWeightKg: isTransfer ? 0 : remW,
            transferOutboundQuantity: isTransfer ? remQty : 0,
            transferOutboundWeightKg: isTransfer ? remW : 0,
            lastUpdated: iDate
          };
          groupMap.set(exactKey, fallbackEntry);
          entryMetaByKey.set(exactKey, { plKey, shpKey, pkgKey, mCodeKey, mNameKey });
        }
      }
    }
  }

  return finalizeAggEntries(groupMap);
}

// Gộp các bản ghi trùng 5 trường: Số Packing List + Shipment + Package (Kiện hàng) + Mã vật tư + Tên vật tư
export function mergeRecordsForInventoryReport(records: InventoryStockRecord[]): InventoryStockRecord[] {
  const reportMap = new Map<string, AggEntry>();
  const reportMetaByKey = new Map<string, AggKeyMeta>();

  for (let i = 0; i < records.length; i++) {
    const r = records[i];
    const cleanPkgNo = cleanStockDisplayValue(stripKienXuatLabel(r.packageNo), 'N/A');
    const cleanPkgName = cleanStockDisplayValue(stripKienXuatLabel(r.packageName), '');
    const plKey = normStockKeyPart(r.packingListNo);
    const shpKey = normStockKeyPart(r.shipment);
    const pkgKey = buildPackageMergeKey(cleanPkgNo, cleanPkgName);
    const mCodeKey = normStockCodeKeyPart(r.materialCode);
    const mNameKey =
      r.materialName && r.materialName !== 'Vật tư' ? normStockKeyPart(r.materialName) : 'N/A';

    const reportKey = `RPT__${plKey}__${shpKey}__${pkgKey}__${mCodeKey}__${mNameKey}`;

    let entry = reportMap.get(reportKey);
    if (!entry) {
      const whSet = new Set<string>();
      if (r.warehouseName) whSet.add(r.warehouseName);
      const locSet = new Set<string>();
      collectMeaningfulLocations(locSet, r.storageLocation);
      entry = {
        warehouseId: r.warehouseId,
        warehouseName: r.warehouseName,
        warehouseNames: whSet,
        materialCode: cleanStockCodeValue(r.materialCode, 'N/A'),
        materialName: cleanStockDisplayValue(r.materialName, 'Vật tư'),
        unit: cleanStockDisplayValue(r.unit, 'Bộ'),
        packingListNo: cleanStockDisplayValue(r.packingListNo, 'N/A'),
        shipment: cleanStockDisplayValue(r.shipment, 'N/A'),
        manufacturer: cleanStockDisplayValue(r.manufacturer, 'N/A'),
        supplier: cleanStockDisplayValue(r.supplier, 'N/A'),
        packageNo: cleanPkgNo,
        packageName: cleanPkgName,
        category: cleanStockDisplayValue(r.category, 'N/A'),
        drawingNo: cleanStockDisplayValue(r.drawingNo, 'N/A'),
        storageLocation: locSet.size > 0 ? Array.from(locSet).join(' | ') : '',
        storageLocations: locSet.size > 0 ? locSet : undefined,
        inboundQuantity: r.inboundQuantity,
        inboundWeightKg: r.inboundWeightKg,
        returnInboundQuantity: r.returnInboundQuantity || 0,
        returnInboundWeightKg: r.returnInboundWeightKg || 0,
        outboundQuantity: r.outboundQuantity,
        outboundWeightKg: r.outboundWeightKg,
        transferOutboundQuantity: r.transferOutboundQuantity || 0,
        transferOutboundWeightKg: r.transferOutboundWeightKg || 0,
        lastUpdated: r.lastUpdated || ''
      };
      reportMap.set(reportKey, entry);
      reportMetaByKey.set(reportKey, { plKey, shpKey, pkgKey, mCodeKey, mNameKey });
      recordDrawingNosArray(entry, r.allDrawingNos);
      recordExtraSearchChunksArray(entry, r.extraSearchChunks);
    } else {
      entry.inboundQuantity += r.inboundQuantity;
      entry.inboundWeightKg += r.inboundWeightKg;
      entry.returnInboundQuantity += r.returnInboundQuantity || 0;
      entry.returnInboundWeightKg += r.returnInboundWeightKg || 0;
      entry.outboundQuantity += r.outboundQuantity;
      entry.outboundWeightKg += r.outboundWeightKg;
      entry.transferOutboundQuantity += r.transferOutboundQuantity || 0;
      entry.transferOutboundWeightKg += r.transferOutboundWeightKg || 0;

      if (r.warehouseId !== entry.warehouseId) {
        entry.warehouseId = 'merged';
      }
      if (r.warehouseName && entry.warehouseNames) {
        entry.warehouseNames.add(r.warehouseName);
      }
      mergeAggMetadata(entry, {
        materialCode: cleanStockCodeValue(r.materialCode, 'N/A'),
        materialName: cleanStockDisplayValue(r.materialName, 'Vật tư'),
        unit: cleanStockDisplayValue(r.unit, 'Bộ'),
        packingListNo: cleanStockDisplayValue(r.packingListNo, 'N/A'),
        shipment: cleanStockDisplayValue(r.shipment, 'N/A'),
        packageNo: cleanPkgNo,
        packageName: cleanPkgName,
        category: cleanStockDisplayValue(r.category, 'N/A'),
        drawingNo: cleanStockDisplayValue(r.drawingNo, 'N/A'),
        manufacturer: cleanStockDisplayValue(r.manufacturer, 'N/A'),
        supplier: cleanStockDisplayValue(r.supplier, 'N/A'),
        storageLocation: r.storageLocation || '',
        date: r.lastUpdated || ''
      });
      recordDrawingNosArray(entry, r.allDrawingNos);
      recordExtraSearchChunksArray(entry, r.extraSearchChunks);
    }
  }

  // Đối trừ các dòng tồn âm do lệch Package No. / PL / Shipment giữa các kho với các dòng tồn dương cùng vật tư (bảo toàn 100% tổng nhập/xuất/tồn)
  const posByPlShpMat = new Map<string, string[]>();
  const posByMat = new Map<string, string[]>();
  const posByCode = new Map<string, string[]>();
  const posByName = new Map<string, string[]>();
  const negKeys: string[] = [];

  reportMap.forEach((entry, key) => {
    const netQty = getAggAvailQty(entry);
    const netW = getAggAvailWeight(entry);
    const meta = reportMetaByKey.get(key);
    if (!meta) return;
    if (netQty > 0 || (netQty === 0 && netW > 0)) {
      pushIndexKey(posByPlShpMat, `${meta.plKey}__${meta.shpKey}__${meta.mCodeKey}__${meta.mNameKey}`, key);
      pushIndexKey(posByMat, `${meta.mCodeKey}__${meta.mNameKey}`, key);
      if (meta.mCodeKey !== 'N/A') {
        pushIndexKey(posByCode, meta.mCodeKey, key);
      }
      if (meta.mNameKey !== 'N/A') {
        pushIndexKey(posByName, meta.mNameKey, key);
      }
    } else if (netQty < 0 || (netQty === 0 && netW < 0)) {
      negKeys.push(key);
    }
  });

  if (negKeys.length > 0 && posByMat.size > 0) {
    const keysToDelete: string[] = [];

    for (let i = 0; i < negKeys.length; i++) {
      const negKey = negKeys[i];
      const negEntry = reportMap.get(negKey);
      const negMeta = reportMetaByKey.get(negKey);
      if (!negEntry || !negMeta) continue;

      const totalOutQty = roundQty(negEntry.outboundQuantity + negEntry.transferOutboundQuantity);
      const totalOutW = Math.round((negEntry.outboundWeightKg + negEntry.transferOutboundWeightKg) * 100) / 100;
      if (totalOutQty <= 0 && totalOutW <= 0) continue;

      const candidatePools: Array<string[] | undefined> = [
        posByPlShpMat.get(`${negMeta.plKey}__${negMeta.shpKey}__${negMeta.mCodeKey}__${negMeta.mNameKey}`),
        posByMat.get(`${negMeta.mCodeKey}__${negMeta.mNameKey}`),
        negMeta.mCodeKey !== 'N/A' ? posByCode.get(negMeta.mCodeKey) : undefined,
        negMeta.mNameKey !== 'N/A' ? posByName.get(negMeta.mNameKey) : undefined
      ];

      const triedPosKeys = new Set<string>();

      for (let p = 0; p < candidatePools.length; p++) {
        const pool = candidatePools[p];
        if (!pool || pool.length === 0) continue;

        let deficitQty = roundQty(-getAggAvailQty(negEntry));
        let deficitW = Math.round(-getAggAvailWeight(negEntry) * 100) / 100;
        if (deficitQty <= 0 && deficitW <= 0) break;

        for (let c = 0; c < pool.length; c++) {
          const posKey = pool[c];
          if (posKey === negKey || triedPosKeys.has(posKey)) continue;
          triedPosKeys.add(posKey);

          const posEntry = reportMap.get(posKey);
          if (!posEntry) continue;

          deficitQty = roundQty(-getAggAvailQty(negEntry));
          deficitW = Math.round(-getAggAvailWeight(negEntry) * 100) / 100;
          if (deficitQty <= 0 && deficitW <= 0) break;

          const curOutTotal = roundQty(negEntry.outboundQuantity + negEntry.transferOutboundQuantity);
          const curOutWTotal =
            Math.round((negEntry.outboundWeightKg + negEntry.transferOutboundWeightKg) * 100) / 100;
          if (curOutTotal <= 0 && curOutWTotal <= 0) break;

          if (deficitQty > 0 && curOutTotal > 0) {
            const availPosQty = getAggAvailQty(posEntry);
            if (availPosQty <= 0) continue;

            const moveQty = Math.min(deficitQty, availPosQty, curOutTotal);
            if (moveQty <= 0) continue;

            // Tách phần xuất thường và tái xuất theo đúng tỷ lệ đang có để bảo toàn từng cột
            const moveNormalQty =
              moveQty >= curOutTotal
                ? negEntry.outboundQuantity
                : Math.min(
                    negEntry.outboundQuantity,
                    roundQty(moveQty * (negEntry.outboundQuantity / curOutTotal))
                  );
            const moveTransQty = roundQty(moveQty - moveNormalQty);

            const moveNormalW =
              negEntry.outboundQuantity > 0
                ? moveNormalQty >= negEntry.outboundQuantity
                  ? negEntry.outboundWeightKg
                  : Math.round(negEntry.outboundWeightKg * (moveNormalQty / negEntry.outboundQuantity) * 100) / 100
                : 0;
            const moveTransW =
              negEntry.transferOutboundQuantity > 0
                ? moveTransQty >= negEntry.transferOutboundQuantity
                  ? negEntry.transferOutboundWeightKg
                  : Math.round(
                      negEntry.transferOutboundWeightKg * (moveTransQty / negEntry.transferOutboundQuantity) * 100
                    ) / 100
                : 0;

            negEntry.outboundQuantity = roundQty(negEntry.outboundQuantity - moveNormalQty);
            negEntry.outboundWeightKg = Math.round((negEntry.outboundWeightKg - moveNormalW) * 100) / 100;
            negEntry.transferOutboundQuantity = roundQty(negEntry.transferOutboundQuantity - moveTransQty);
            negEntry.transferOutboundWeightKg =
              Math.round((negEntry.transferOutboundWeightKg - moveTransW) * 100) / 100;

            posEntry.outboundQuantity = roundQty(posEntry.outboundQuantity + moveNormalQty);
            posEntry.outboundWeightKg = Math.round((posEntry.outboundWeightKg + moveNormalW) * 100) / 100;
            posEntry.transferOutboundQuantity = roundQty(posEntry.transferOutboundQuantity + moveTransQty);
            posEntry.transferOutboundWeightKg =
              Math.round((posEntry.transferOutboundWeightKg + moveTransW) * 100) / 100;

            if (negEntry.warehouseId !== posEntry.warehouseId) {
              posEntry.warehouseId = 'merged';
            }
            if (negEntry.warehouseNames && posEntry.warehouseNames) {
              negEntry.warehouseNames.forEach((wn) => posEntry.warehouseNames!.add(wn));
            }
            if (negEntry.lastUpdated > posEntry.lastUpdated) {
              posEntry.lastUpdated = negEntry.lastUpdated;
            }
          } else if (deficitQty === 0 && deficitW > 0 && curOutWTotal > 0) {
            const availPosW = getAggAvailWeight(posEntry);
            if (availPosW <= 0) continue;

            const moveW = Math.min(deficitW, availPosW, curOutWTotal);
            if (moveW <= 0) continue;

            const moveNormalW =
              moveW >= curOutWTotal
                ? negEntry.outboundWeightKg
                : Math.min(
                    negEntry.outboundWeightKg,
                    Math.round(moveW * (negEntry.outboundWeightKg / curOutWTotal) * 100) / 100
                  );
            const moveTransW = Math.round((moveW - moveNormalW) * 100) / 100;

            negEntry.outboundWeightKg = Math.round((negEntry.outboundWeightKg - moveNormalW) * 100) / 100;
            negEntry.transferOutboundWeightKg =
              Math.round((negEntry.transferOutboundWeightKg - moveTransW) * 100) / 100;
            posEntry.outboundWeightKg = Math.round((posEntry.outboundWeightKg + moveNormalW) * 100) / 100;
            posEntry.transferOutboundWeightKg =
              Math.round((posEntry.transferOutboundWeightKg + moveTransW) * 100) / 100;

            if (negEntry.warehouseId !== posEntry.warehouseId) {
              posEntry.warehouseId = 'merged';
            }
            if (negEntry.warehouseNames && posEntry.warehouseNames) {
              negEntry.warehouseNames.forEach((wn) => posEntry.warehouseNames!.add(wn));
            }
          }
        }
      }

      const isCompletelyEmpty =
        roundQty(negEntry.inboundQuantity) === 0 &&
        roundQty(negEntry.returnInboundQuantity) === 0 &&
        roundQty(negEntry.outboundQuantity) === 0 &&
        roundQty(negEntry.transferOutboundQuantity) === 0 &&
        Math.abs(negEntry.inboundWeightKg) < 0.001 &&
        Math.abs(negEntry.returnInboundWeightKg) < 0.001 &&
        Math.abs(negEntry.outboundWeightKg) < 0.001 &&
        Math.abs(negEntry.transferOutboundWeightKg) < 0.001;

      if (isCompletelyEmpty) {
        keysToDelete.push(negKey);
      }
    }

    for (let i = 0; i < keysToDelete.length; i++) {
      reportMap.delete(keysToDelete[i]);
    }
  }

  return finalizeAggEntries(reportMap);
}

export function applyStockAttributeFilters(
  baseRecords: InventoryStockRecord[],
  filter?: StockFilterParams,
  skipWarehouseFilter = false
): InventoryStockRecord[] {
  if (!filter) return baseRecords;

  const hasAllowedScope = Array.isArray(filter.allowedWarehouseIds);
  const allowedSet = hasAllowedScope ? new Set(filter.allowedWarehouseIds!) : null;
  if (allowedSet && allowedSet.size === 0) {
    return [];
  }

  const whId =
    !skipWarehouseFilter && filter.warehouseId && filter.warehouseId !== 'all'
      ? filter.warehouseId
      : '';
  const plQ =
    filter.packingListNo && filter.packingListNo !== 'all'
      ? getCachedCleanLower(filter.packingListNo)
      : '';
  const shpQ =
    filter.shipment && filter.shipment !== 'all'
      ? getCachedCleanLower(filter.shipment)
      : '';
  const makerQ =
    filter.manufacturer && filter.manufacturer !== 'all'
      ? getCachedCleanLower(filter.manufacturer)
      : '';
  const supQ =
    filter.supplier && filter.supplier !== 'all'
      ? getCachedCleanLower(filter.supplier)
      : '';
  const pkgNoQ =
    filter.packageNo && filter.packageNo !== 'all'
      ? getCachedCleanLower(filter.packageNo)
      : '';
  const pkgNameQ =
    filter.packageName && filter.packageName !== 'all'
      ? getCachedCleanLower(filter.packageName)
      : '';
  const catQ =
    filter.category && filter.category !== 'all'
      ? getCachedCleanLower(filter.category)
      : '';
  const dwgQ =
    filter.drawingNo && filter.drawingNo !== 'all'
      ? getCachedCleanLower(filter.drawingNo)
      : '';
  const locQ =
    filter.storageLocation && filter.storageLocation !== 'all'
      ? getCachedCleanLower(filter.storageLocation)
      : '';
  const searchTerms = buildNormalizedSearchTerms(filter.searchQuery);

  if (
    !allowedSet &&
    !whId &&
    !plQ &&
    !shpQ &&
    !makerQ &&
    !supQ &&
    !pkgNoQ &&
    !pkgNameQ &&
    !catQ &&
    !dwgQ &&
    !locQ &&
    !searchTerms
  ) {
    return baseRecords;
  }

  const result: InventoryStockRecord[] = [];
  const chunkHitCache = searchTerms ? new Map<string, boolean>() : undefined;
  for (let i = 0; i < baseRecords.length; i++) {
    const r = baseRecords[i];
    if (allowedSet && !allowedSet.has(r.warehouseId)) continue;
    if (whId && r.warehouseId !== whId) continue;
    if (plQ && !getCachedCleanLower(r.packingListNo).includes(plQ)) continue;
    if (shpQ && !getCachedCleanLower(r.shipment).includes(shpQ)) continue;
    if (makerQ && !getCachedCleanLower(r.manufacturer).includes(makerQ)) continue;
    if (supQ && !getCachedCleanLower(r.supplier).includes(supQ)) continue;
    if (pkgNoQ && !getCachedCleanLower(r.packageNo).includes(pkgNoQ)) continue;
    if (pkgNameQ && !getCachedCleanLower(r.packageName).includes(pkgNameQ)) continue;
    if (catQ && !getCachedCleanLower(r.category).includes(catQ)) continue;
    if (dwgQ && !matchesDrawingNoFilter(r, dwgQ)) continue;
    if (locQ && !getCachedCleanLower(r.storageLocation).includes(locQ)) continue;
    if (searchTerms && !matchesInventoryStockSearch(r, searchTerms, chunkHitCache)) continue;
    result.push(r);
  }

  return result;
}

export const StorageService = {
  // Khởi tạo bất đồng bộ từ IndexedDB (tự động migrate từ localStorage nếu có)
  async init(): Promise<void> {
    if (isHydrated) return;
    if (initPromise) return initPromise;

    initPromise = (async () => {
      const db = await openIDB();
      if (db) {
        const idbMap = await idbGetAll(db);
        idbMap.forEach((val, key) => {
          memoryCache.set(key, val);
          bumpVersionForKey(key);
        });
      }

      // Migrate dữ liệu từ localStorage nếu chưa có trong IndexedDB
      const allKeys = Object.values(STORAGE_KEYS);
      for (const key of allKeys) {
        if (!memoryCache.has(key)) {
          try {
            const raw = localStorage.getItem(key);
            if (raw !== null && raw !== undefined) {
              const parsed = JSON.parse(raw);
              memoryCache.set(key, parsed);
              bumpVersionForKey(key);
              void idbPut(key, parsed);
              if (LARGE_DATA_KEYS.has(key)) {
                localStorage.removeItem(key);
              }
            }
          } catch {
            // ignore corrupted localStorage item
          }
        }
      }

      this.ensureInitialized();
      this.cleanupLegacyBatchFromPackage({
        emitMutation: false,
        notify: false
      });
      this.syncMaterialsFromReceipts({ emitMutation: false, notify: false });
      inventoryVersion++;
      isHydrated = true;
      notifySubscribers();
    })();

    return initPromise;
  },

  isHydratedReady(): boolean {
    return isHydrated;
  },

  getAuxCache<T>(key: string): T | null {
    if (!key) return null;
    if (memoryCache.has(key)) {
      const v = memoryCache.get(key);
      return v === undefined ? null : (v as T);
    }
    return null;
  },

  setAuxCache<T>(key: string, value: T): void {
    if (!key) return;
    memoryCache.set(key, value);
    void idbPut(key, value);
  },

  removeAuxCache(key: string): void {
    if (!key) return;
    memoryCache.delete(key);
    void idbDelete(key);
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.removeItem(key);
      }
    } catch {
      // ignore
    }
  },

  async flush(): Promise<void> {
    // Xả toàn bộ hàng đợi ghi IndexedDB gộp (drain coalescing queue) với giới hạn vòng lặp & timeout cho di động
    let drainAttempts = 0;
    while ((idbBatchQueue.size > 0 || idbDeleteQueue.size > 0 || isIdbBatchFlushing) && drainAttempts < 5) {
      drainAttempts++;
      await executeIdbBatchFlush();
    }
    if (pendingWrites.size > 0) {
      let timer: ReturnType<typeof setTimeout> | null = null;
      await Promise.race([
        Promise.all(Array.from(pendingWrites)),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 5000);
        })
      ]).finally(() => {
        if (timer) clearTimeout(timer);
      });
    }
  },

  // Phương thức ghi gộp (Batched Store Write) cho nhiều bảng dữ liệu cùng lúc
  saveBatch(entries: Array<{ key: string; value: any }>): void {
    if (!entries || entries.length === 0) return;
    for (let i = 0; i < entries.length; i++) {
      const { key, value } = entries[i];
      memoryCache.set(key, value);
      bumpVersionForKey(key);
      idbBatchQueue.set(key, value);
      if (LARGE_DATA_KEYS.has(key)) {
        try {
          localStorage.removeItem(key);
        } catch {
          // ignore
        }
      } else {
        try {
          localStorage.setItem(key, JSON.stringify(value));
        } catch {
          try {
            localStorage.removeItem(key);
          } catch {
            // ignore
          }
        }
      }
    }
    scheduleIdbBatchFlush(16);
  },

  subscribe(listener: () => void): () => void {
    subscribers.add(listener);
    return () => {
      subscribers.delete(listener);
    };
  },

  onLocalMutation(
    listener: (kind: LocalMutationKind, codes?: string[], details?: LocalMutationDetails) => void
  ): () => void {
    localMutationListeners.add(listener);
    return () => {
      localMutationListeners.delete(listener);
    };
  },

  getTombstones(): TombstoneMap {
    const raw = getItem<TombstoneMap | null>(STORAGE_KEYS.TOMBSTONES, null);
    if (raw && raw.inbound && raw.outbound && raw.materials && raw.warehouses && raw.users) {
      return raw;
    }
    const empty = createEmptyTombstones();
    // Migrate legacy deleted ID lists nếu có
    const legacyIn = getItem<string[]>(STORAGE_KEYS.DELETED_INBOUND, []);
    const legacyOut = getItem<string[]>(STORAGE_KEYS.DELETED_OUTBOUND, []);
    const legacyMat = getItem<string[]>(STORAGE_KEYS.DELETED_MATERIALS, []);
    const legacyUsr = getItem<string[]>(STORAGE_KEYS.DELETED_USERS, []);
    for (const id of legacyIn) {
      empty.inbound[id] = 1;
      empty.inbound[normKey(id)] = 1;
    }
    for (const id of legacyOut) {
      empty.outbound[id] = 1;
      empty.outbound[normKey(id)] = 1;
    }
    for (const id of legacyMat) {
      empty.materials[id] = 1;
      empty.materials[normKey(id)] = 1;
    }
    for (const id of legacyUsr) {
      empty.users[id] = 1;
      empty.users[normUserKey(id)] = 1;
    }
    setItem(STORAGE_KEYS.TOMBSTONES, empty);
    return empty;
  },

  saveTombstones(tombstones: TombstoneMap): void {
    setItem(STORAGE_KEYS.TOMBSTONES, tombstones);
    inventoryVersion++;
  },

  ensureInitialized(): void {
    // 1. Users: Chỉ giữ tài khoản Admin gốc làm điểm tựa ban đầu; mọi tài khoản khác đồng bộ từ Server / Đám mây
    if (!memoryCache.has(STORAGE_KEYS.USERS) && safeLocalGetRaw(STORAGE_KEYS.USERS) === null) {
      setItem(STORAGE_KEYS.USERS, [ROOT_ADMIN_USER]);
    }

    // 2. Warehouses: Khởi tạo mảng rỗng trên thiết bị mới để nhận 100% dữ liệu thực từ Server (không đẩy dữ liệu mẫu ảo)
    if (!memoryCache.has(STORAGE_KEYS.WAREHOUSES) && safeLocalGetRaw(STORAGE_KEYS.WAREHOUSES) === null) {
      setItem(STORAGE_KEYS.WAREHOUSES, []);
    }

    // 3. Materials
    if (!memoryCache.has(STORAGE_KEYS.MATERIALS) && safeLocalGetRaw(STORAGE_KEYS.MATERIALS) === null) {
      setItem(STORAGE_KEYS.MATERIALS, []);
    }

    // 4. Inbound Receipts
    if (!memoryCache.has(STORAGE_KEYS.INBOUND) && safeLocalGetRaw(STORAGE_KEYS.INBOUND) === null) {
      setItem(STORAGE_KEYS.INBOUND, []);
    }

    // 5. Outbound Receipts
    if (!memoryCache.has(STORAGE_KEYS.OUTBOUND) && safeLocalGetRaw(STORAGE_KEYS.OUTBOUND) === null) {
      setItem(STORAGE_KEYS.OUTBOUND, []);
    }

    // 6. OSD Receipts
    if (!memoryCache.has(STORAGE_KEYS.OSD) && safeLocalGetRaw(STORAGE_KEYS.OSD) === null) {
      setItem(STORAGE_KEYS.OSD, []);
    }

    // 7. Login History
    if (!memoryCache.has(STORAGE_KEYS.LOGIN_HISTORY) && safeLocalGetRaw(STORAGE_KEYS.LOGIN_HISTORY) === null) {
      setItem(STORAGE_KEYS.LOGIN_HISTORY, []);
    }

    try {
      localStorage.setItem(SEED_FLAG_KEY, 'true');
    } catch {
      // ignore
    }
  },

  // USERS
  getUsers(): User[] {
    this.ensureInitialized();
    const users = getItem<User[]>(STORAGE_KEYS.USERS, []);
    const hasAdmin = users.some(
      (u) => u.username.toLowerCase() === 'võ dương phú' || u.username.toLowerCase() === 'vo duong phu'
    );
    if (!hasAdmin && users.length === 0) {
      const next = [ROOT_ADMIN_USER, ...users];
      setItem(STORAGE_KEYS.USERS, next);
      return next;
    }
    return users;
  },

  saveUsers(users: User[]): void {
    setItem(STORAGE_KEYS.USERS, users);
  },

  addUser(user: Omit<User, 'id' | 'createdAt'>): User {
    const existingUsers = this.getUsers();
    const maxPrevTs = existingUsers.reduce((acc, u) => Math.max(acc, Number(u.updatedAt) || 0), 0);
    const now = Date.now();
    const monotonicTs = Math.max(now, maxPrevTs + 1);
    const cleanEmail = (user.email || '').trim();
    const cleanPassword = (user.password || '').trim() || '123456';
    const newUser: User = {
      ...user,
      username: user.username.normalize('NFC').trim(),
      fullName: (user.fullName || user.username).normalize('NFC').trim(),
      password: cleanPassword,
      email: cleanEmail,
      emailDigest: computeEmailAuthDigest(cleanEmail) || user.emailDigest,
      allowedWarehouseIds:
        user.role === 'admin'
          ? undefined
          : user.allowedWarehouseIds !== undefined
            ? normalizeAllowedWarehouseIds(user.allowedWarehouseIds)
            : [],
      id: `user-${now}-${Math.random().toString(36).slice(2, 6)}`,
      createdAt: new Date(now).toISOString(),
      updatedAt: monotonicTs
    };
    const tombstones = this.getTombstones();
    const uKey = normUserKey(newUser.username);
    const emDigest = newUser.emailDigest || '';
    // Nếu trước đó từng xóa tài khoản trùng username/email rồi tạo mới lại, đảm bảo updatedAt vượt tombstone
    const prevTombTs = Math.max(
      Number(tombstones.users[uKey]) || 0,
      Number(tombstones.users[newUser.id]) || 0,
      emDigest ? Number(tombstones.users[emDigest]) || 0 : 0
    );
    if (prevTombTs >= (newUser.updatedAt || 0)) {
      newUser.updatedAt = prevTombTs + 1;
    }
    const merged = mergeUsersAdditive(existingUsers, [newUser], tombstones.users);
    this.saveUsers(merged.list);
    notifySubscribers();
    emitLocalMutation('meta', [newUser.id], { users: true });
    return newUser;
  },

  upsertGoogleUser(user: User): User {
    const existingUsers = this.getUsers();
    const tombstones = this.getTombstones();
    const uKey = normUserKey(user.username);
    const emDigest = user.emailDigest || computeEmailAuthDigest(user.email) || '';
    const prevTombTs = Math.max(
      Number(tombstones.users[uKey]) || 0,
      Number(tombstones.users[user.id]) || 0,
      emDigest ? Number(tombstones.users[emDigest]) || 0 : 0
    );
    const nextUpdatedAt = Math.max(
      Date.now(),
      Number(user.updatedAt) || 0,
      prevTombTs > 0 ? prevTombTs + 1 : 0
    );
    const cleanUser: User = {
      ...user,
      emailDigest: emDigest || user.emailDigest,
      updatedAt: nextUpdatedAt
    };
    const merged = mergeUsersAdditive(existingUsers, [cleanUser], tombstones.users);
    this.saveUsers(merged.list);
    notifySubscribers();
    const matched =
      merged.list.find(
        (u) =>
          (emDigest && u.emailDigest === emDigest) ||
          u.id === cleanUser.id ||
          normUserKey(u.username) === uKey
      ) || cleanUser;
    emitLocalMutation('meta', [matched.id], { users: true });
    return matched;
  },

  updateUser(
    id: string,
    updates: Partial<User>,
    options?: { preserveUpdatedAt?: boolean; emitMutation?: boolean }
  ): User | null {
    const users = [...this.getUsers()];
    const index = users.findIndex((u) => u.id === id);
    if (index === -1) return null;
    const prev = users[index];
    const isAdminRoot = isBootstrappedAdminUser(prev);
    const nextRole = isAdminRoot ? 'admin' : updates.role !== undefined ? updates.role : prev.role;
    const nextEmail = isAdminRoot
      ? 'voduongphu@gmail.com'
      : updates.email !== undefined
        ? updates.email.trim().toLowerCase()
        : prev.email;
    const nextEmailDigest =
      computeEmailAuthDigest(nextEmail) || prev.emailDigest || undefined;
    const nextUpdatedAt = options?.preserveUpdatedAt
      ? Number(updates.updatedAt) || Number(prev.updatedAt) || 1
      : Math.max(
          Date.now(),
          (Number(prev.updatedAt) || 0) + 1,
          Number(updates.updatedAt) || 0
        );
    const nextAllowedWarehouseIds =
      isAdminRoot || nextRole === 'admin'
        ? undefined
        : updates.allowedWarehouseIds !== undefined
          ? normalizeAllowedWarehouseIds(updates.allowedWarehouseIds)
          : prev.allowedWarehouseIds !== undefined
            ? normalizeAllowedWarehouseIds(prev.allowedWarehouseIds)
            : undefined;
    users[index] = {
      ...prev,
      ...updates,
      role: nextRole,
      isActive: isAdminRoot ? true : updates.isActive !== undefined ? updates.isActive : prev.isActive,
      username: (updates.username !== undefined ? updates.username : prev.username).normalize('NFC').trim(),
      fullName: (updates.fullName !== undefined ? updates.fullName : prev.fullName).normalize('NFC').trim(),
      email: nextEmail,
      emailDigest: nextEmailDigest,
      password: updates.password !== undefined ? updates.password.trim() : prev.password,
      allowedWarehouseIds: nextAllowedWarehouseIds,
      updatedAt: nextUpdatedAt
    };
    this.saveUsers(users);
    notifySubscribers();
    if (options?.emitMutation !== false) {
      emitLocalMutation('meta', [users[index].id], { users: true });
    }
    return users[index];
  },

  deleteUser(id: string): boolean {
    const users = this.getUsers();
    const target = users.find((u) => u.id === id);
    if (target && isBootstrappedAdminUser(target)) {
      return false;
    }
    const tombTs = Math.max(Date.now(), (Number(target?.updatedAt) || 0) + 1);
    const tombstones = this.getTombstones();
    tombstones.users[id] = tombTs;
    if (target) {
      tombstones.users[normUserKey(target.username)] = tombTs;
      const emDigest = target.emailDigest || computeEmailAuthDigest(target.email);
      if (emDigest) {
        tombstones.users[emDigest] = tombTs;
      }
    }
    this.saveTombstones(tombstones);

    const filtered = users.filter((u) => u.id !== id);
    this.saveUsers(filtered);
    notifySubscribers();
    emitLocalMutation('meta', [id], { users: true, tombstones: true });
    return true;
  },

  resetPassword(userId: string, newPass: string): boolean {
    const users = [...this.getUsers()];
    const idx = users.findIndex((u) => u.id === userId);
    if (idx === -1) return false;
    const prev = users[idx];
    const nextUpdatedAt = Math.max(Date.now(), (Number(prev.updatedAt) || 0) + 1);
    users[idx] = { ...prev, password: newPass.trim(), updatedAt: nextUpdatedAt };
    this.saveUsers(users);
    notifySubscribers();
    emitLocalMutation('meta', [userId], { users: true });
    return true;
  },

  // WAREHOUSES
  getWarehouses(): Warehouse[] {
    this.ensureInitialized();
    const verKey = `${warehousesDataVersion}:${tombstoneVersion}`;
    if (cachedWarehousesVersionKey === verKey) {
      return cachedWarehouses;
    }
    const tombstones = this.getTombstones();
    const whs = getItem<Warehouse[]>(STORAGE_KEYS.WAREHOUSES, []);
    const result =
      Object.keys(tombstones.warehouses).length === 0
        ? whs
        : whs.filter((w) => !isRecordDeleted(tombstones.warehouses, [w.id, normKey(w.code)], w.updatedAt));
    cachedWarehouses = result;
    cachedWarehousesVersionKey = verKey;
    return result;
  },

  saveWarehouses(whs: Warehouse[]): void {
    setItem(STORAGE_KEYS.WAREHOUSES, whs);
  },

  addWarehouse(wh: Omit<Warehouse, 'id' | 'createdAt'>): Warehouse {
    const now = Date.now();
    const newWh: Warehouse = {
      ...wh,
      id: `wh-${now}-${Math.random().toString(36).slice(2, 6)}`,
      createdAt: new Date(now).toISOString(),
      updatedAt: now
    };
    const tombstones = this.getTombstones();
    const merged = mergeWarehousesAdditive(this.getWarehouses(), [newWh], tombstones.warehouses);
    this.saveWarehouses(merged.list);
    notifySubscribers();
    emitLocalMutation('meta', [newWh.id], { warehouses: true });
    return newWh;
  },

  updateWarehouse(id: string, updates: Partial<Warehouse>): Warehouse | null {
    const whs = [...this.getWarehouses()];
    const idx = whs.findIndex((w) => w.id === id);
    if (idx === -1) return null;
    whs[idx] = { ...whs[idx], ...updates, updatedAt: Date.now() };
    this.saveWarehouses(whs);
    notifySubscribers();
    emitLocalMutation('meta', [id], { warehouses: true });
    return whs[idx];
  },

  deleteWarehouse(id: string): boolean {
    const whs = this.getWarehouses();
    const target = whs.find((w) => w.id === id);
    const now = Date.now();
    const tombstones = this.getTombstones();
    tombstones.warehouses[id] = now;
    if (target) {
      tombstones.warehouses[normKey(target.code)] = now;
    }
    this.saveTombstones(tombstones);

    const filtered = whs.filter((w) => w.id !== id);
    this.saveWarehouses(filtered);
    notifySubscribers();
    emitLocalMutation('meta', [id], { warehouses: true, tombstones: true });
    return true;
  },

  // MATERIALS
  getMaterials(): MaterialItem[] {
    this.ensureInitialized();
    const verKey = `${materialsDataVersion}:${tombstoneVersion}`;
    if (cachedMaterialsVersionKey === verKey) {
      return cachedMaterials;
    }
    const tombstones = this.getTombstones();
    const mats = getItem<MaterialItem[]>(STORAGE_KEYS.MATERIALS, []);
    const result =
      Object.keys(tombstones.materials).length === 0
        ? mats
        : mats.filter((m) => !isRecordDeleted(tombstones.materials, [m.id, normKey(m.code)], m.updatedAt));
    cachedMaterials = result;
    cachedMaterialsVersionKey = verKey;
    return result;
  },

  saveMaterials(mats: MaterialItem[]): void {
    setItem(STORAGE_KEYS.MATERIALS, mats);
  },

  addMaterial(mat: Omit<MaterialItem, 'id'>): MaterialItem {
    const now = Date.now();
    const newMat: MaterialItem = {
      ...mat,
      id: `mat-${now}-${Math.random().toString(36).slice(2, 6)}`,
      updatedAt: now
    };
    const tombstones = this.getTombstones();
    const merged = mergeMaterialsAdditive(this.getMaterials(), [newMat], tombstones.materials);
    this.saveMaterials(merged.list);
    notifySubscribers();
    emitLocalMutation('materials', [normKey(newMat.code)]);
    return newMat;
  },

  updateMaterial(id: string, updates: Partial<MaterialItem>): MaterialItem | null {
    const mats = [...this.getMaterials()];
    const idx = mats.findIndex((m) => m.id === id);
    if (idx === -1) return null;
    mats[idx] = { ...mats[idx], ...updates, updatedAt: Date.now() };
    this.saveMaterials(mats);
    notifySubscribers();
    emitLocalMutation('materials', [normKey(mats[idx].code)]);
    return mats[idx];
  },

  deleteMaterial(id: string): boolean {
    const mats = this.getMaterials();
    const target = mats.find((m) => m.id === id);
    const tombTs = Math.max(Date.now(), (Number(target?.updatedAt) || 0) + 1);
    const tombstones = this.getTombstones();
    tombstones.materials[id] = tombTs;
    if (target) {
      tombstones.materials[normKey(target.code)] = tombTs;
    }
    this.saveTombstones(tombstones);

    const filtered = mats.filter((m) => m.id !== id);
    this.saveMaterials(filtered);
    notifySubscribers();
    emitLocalMutation('materials', target ? [normKey(target.code)] : [id], { tombstones: true });
    return true;
  },

  deleteMaterials(ids: string[]): number {
    const idSet = new Set(ids);
    const mats = this.getMaterials();
    const now = Date.now();
    const tombstones = this.getTombstones();
    const filtered: MaterialItem[] = [];
    const deletedCodes: string[] = [];
    for (let i = 0; i < mats.length; i++) {
      const m = mats[i];
      if (idSet.has(m.id)) {
        const tombTs = Math.max(now, (Number(m.updatedAt) || 0) + 1);
        tombstones.materials[m.id] = tombTs;
        tombstones.materials[normKey(m.code)] = tombTs;
        deletedCodes.push(normKey(m.code));
      } else {
        filtered.push(m);
      }
    }
    const deletedCount = mats.length - filtered.length;
    if (deletedCount > 0) {
      this.saveTombstones(tombstones);
      this.saveMaterials(filtered);
      notifySubscribers();
      emitLocalMutation('materials', deletedCodes, { tombstones: true });
    }
    return deletedCount;
  },

  deleteAllMaterials(): number {
    const mats = this.getMaterials();
    const count = mats.length;
    if (count > 0) {
      const now = Date.now();
      const tombstones = this.getTombstones();
      const deletedCodes: string[] = [];
      for (let i = 0; i < mats.length; i++) {
        const tombTs = Math.max(now, (Number(mats[i].updatedAt) || 0) + 1);
        tombstones.materials[mats[i].id] = tombTs;
        tombstones.materials[normKey(mats[i].code)] = tombTs;
        deletedCodes.push(normKey(mats[i].code));
      }
      this.saveTombstones(tombstones);
      this.saveMaterials([]);
      notifySubscribers();
      emitLocalMutation('materials', deletedCodes, { tombstones: true });
    }
    return count;
  },

  // O(N) Import danh mục vật tư cộng gộp dùng Map thay vì ghi đè toàn bộ
  importMaterials(imported: Partial<MaterialItem>[], mode: 'upsert' | 'skip' = 'upsert'): { added: number; updated: number } {
    const materials = [...this.getMaterials()];
    const codeIndexMap = new Map<string, number>();
    for (let i = 0; i < materials.length; i++) {
      codeIndexMap.set(materials[i].code.toUpperCase(), i);
    }

    const usedCodes = collectUsedMaterialCodeKeys({
      materials,
      inbounds: this.getInboundReceipts(),
      outbounds: this.getOutboundReceipts(),
      osd: this.getOsdReceipts(),
      extraCodes: imported.map((it) => it.code)
    });

    let added = 0;
    let updated = 0;
    const baseTs = Date.now();
    const salt = Math.random().toString(36).slice(2, 6);
    const touchedCodes: string[] = [];

    const defaultWarehouse = this.getWarehouses()[0] || null;
    for (let i = 0; i < imported.length; i++) {
      const item = imported[i];
      const trimmedCode = (item.code || '').trim().toUpperCase();
      const trimmedName = (item.name || '').trim();
      if (!trimmedCode && !trimmedName) continue;

      const code =
        trimmedCode ||
        generateUniqueMaterialCode(usedCodes, trimmedName, {
          warehouse: defaultWarehouse,
          category: item.category
        });
      usedCodes.add(normKey(code));
      const existingIdx = codeIndexMap.get(code);

      if (existingIdx !== undefined) {
        if (mode === 'upsert') {
          const prev = materials[existingIdx];
          materials[existingIdx] = {
            ...prev,
            name: trimmedName || prev.name,
            unit: (item.unit || '').trim() || prev.unit || 'Bộ',
            category: (item.category || '').trim() || prev.category || 'Chung',
            packageNo: (item.packageNo || '').trim() || prev.packageNo || '',
            drawingNo: (item.drawingNo || '').trim() || prev.drawingNo || '',
            manufacturer: (item.manufacturer || '').trim() || prev.manufacturer || '',
            supplier: (item.supplier || '').trim() || prev.supplier || '',
            unitWeightKg: item.unitWeightKg !== undefined && !isNaN(Number(item.unitWeightKg)) ? Number(item.unitWeightKg) : prev.unitWeightKg,
            specification: (item.specification || '').trim() || prev.specification || '',
            minStockAlert: item.minStockAlert !== undefined && !isNaN(Number(item.minStockAlert)) ? Number(item.minStockAlert) : prev.minStockAlert,
            notes: (item.notes || '').trim() || prev.notes || '',
            updatedAt: baseTs
          };
          updated++;
          touchedCodes.push(normKey(code));
        }
      } else {
        const newIdx = materials.length;
        materials.push({
          id: `mat-${baseTs}-${salt}-${i}`,
          code,
          name: trimmedName || code,
          unit: (item.unit || '').trim() || 'Bộ',
          category: (item.category || '').trim() || 'Chung',
          packageNo: (item.packageNo || '').trim() || '',
          drawingNo: (item.drawingNo || '').trim() || '',
          manufacturer: (item.manufacturer || '').trim() || '',
          supplier: (item.supplier || '').trim() || '',
          unitWeightKg: Number(item.unitWeightKg) || 0,
          specification: (item.specification || '').trim() || '',
          minStockAlert: Number(item.minStockAlert) || 0,
          notes: (item.notes || '').trim() || '',
          updatedAt: baseTs
        });
        codeIndexMap.set(code, newIdx);
        added++;
        touchedCodes.push(normKey(code));
      }
    }

    this.saveMaterials(materials);
    notifySubscribers();
    if (touchedCodes.length > 0) {
      emitLocalMutation('materials', touchedCodes);
    }
    return { added, updated };
  },

  // Tự động đồng bộ Danh mục vật tư từ toàn bộ Phiếu nhập & Phiếu xuất (trùng mã lấy dữ liệu mới nhất)
  syncMaterialsFromReceipts(options?: {
    forceFromReceipts?: boolean;
    emitMutation?: boolean;
    notify?: boolean;
    fromRemoteSync?: boolean;
    onlyIfDirty?: boolean;
    onlyInbounds?: InboundReceipt[];
    onlyOutbounds?: OutboundReceipt[];
    markCleanIfPrevClean?: boolean;
  }): { added: number; updated: number; changed: boolean } {
    const isRemoteSync = Boolean(options?.fromRemoteSync);
    const hasIncrementalScope =
      Array.isArray(options?.onlyInbounds) || Array.isArray(options?.onlyOutbounds);
    const wasBaselineDoneInitial = safeLocalGetRaw(AUTO_MAT_SYNC_BASELINE_KEY) === 'true';

    if (
      options?.onlyIfDirty &&
      !options.forceFromReceipts &&
      !hasIncrementalScope &&
      wasBaselineDoneInitial &&
      materialsSyncDoneReceiptSig === getReceiptDataSig()
    ) {
      return { added: 0, updated: 0, changed: false };
    }

    const useIncremental =
      hasIncrementalScope && !options?.forceFromReceipts && wasBaselineDoneInitial;
    const inbounds = useIncremental ? options?.onlyInbounds || [] : this.getInboundReceipts();
    const outbounds = useIncremental ? options?.onlyOutbounds || [] : this.getOutboundReceipts();
    const hasReceipts = useIncremental
      ? inbounds.length > 0 || outbounds.length > 0
      : inbounds.length > 0 || outbounds.length > 0;

    let wasBaselineDone = wasBaselineDoneInitial;
    const inBootBaselineWindow =
      !isRemoteSync &&
      bootBaselineStartedAtMs > 0 &&
      Date.now() - bootBaselineStartedAtMs < 15_000;
    const isBaselineRun = !isRemoteSync && ((!wasBaselineDone && hasReceipts) || inBootBaselineWindow);
    const forceRefresh = Boolean(options?.forceFromReceipts) || isBaselineRun;

    const rawStoredMaterials = getItem<MaterialItem[]>(STORAGE_KEYS.MATERIALS, []);
    const tombstones = this.getTombstones();

    let maxMatTombTs = 0;
    const matTombValues = Object.values(tombstones.materials);
    for (let i = 0; i < matTombValues.length; i++) {
      const v = Number(matTombValues[i]) || 0;
      if (v > maxMatTombTs) maxMatTombTs = v;
    }

    // Lưu bản ghi thô theo mã để khôi phục ID / tồn kho tối thiểu khi đồng bộ lại
    const rawByCode = new Map<string, MaterialItem>();
    for (let i = 0; i < rawStoredMaterials.length; i++) {
      const m = rawStoredMaterials[i];
      const cKey = normKey(m.code);
      if (!cKey) continue;
      const prev = rawByCode.get(cKey);
      if (!prev || (Number(m.updatedAt) || 0) >= (Number(prev.updatedAt) || 0)) {
        rawByCode.set(cKey, m);
      }
    }

    // Khử trùng lặp ngay trên danh sách vật tư đang hoạt động (giữ bản mới nhất cho mỗi mã)
    const activeRawList = this.getMaterials();
    const dedupedActive: MaterialItem[] = [];
    const activeIndexByCode = new Map<string, number>();
    let changed = false;

    for (let i = 0; i < activeRawList.length; i++) {
      const m = activeRawList[i];
      const cKey = normKey(m.code);
      if (!cKey) {
        changed = true;
        continue;
      }
      const existIdx = activeIndexByCode.get(cKey);
      if (existIdx === undefined) {
        activeIndexByCode.set(cKey, dedupedActive.length);
        dedupedActive.push(m);
      } else {
        changed = true;
        const curr = dedupedActive[existIdx];
        if ((Number(m.updatedAt) || 0) >= (Number(curr.updatedAt) || 0)) {
          dedupedActive[existIdx] = m;
        }
      }
    }

    const candidates = buildLatestMaterialsFromReceipts(inbounds, outbounds);
    let added = 0;
    let updated = 0;
    const touchedMaterialCodes: string[] = [];
    const now = Date.now();

    candidates.forEach((cand, cKey) => {
      const existIdx = activeIndexByCode.get(cKey);
      const prevRaw = rawByCode.get(cKey);
      const itemTombTs = Math.max(
        Number(tombstones.materials[cKey]) || 0,
        prevRaw?.id ? Number(tombstones.materials[prevRaw.id]) || 0 : 0
      );

      if (existIdx === undefined) {
        if (!forceRefresh && itemTombTs > 0 && itemTombTs >= cand.latestMutationTs) {
          return;
        }
        const nextUpdatedAt = forceRefresh
          ? Math.max(now, maxMatTombTs + 1, cand.latestMutationTs, (Number(prevRaw?.updatedAt) || 0) + 1)
          : Math.max(cand.latestMutationTs, itemTombTs > 0 ? itemTombTs + 1 : 1);

        const preservedCustomNote =
          prevRaw?.notes && !isAutoSyncedMaterialNote(prevRaw.notes) ? prevRaw.notes : '';
        const resolvedNotes = cand.latestItemNote || preservedCustomNote || cand.latestSourceNote;

        const newMat: MaterialItem = {
          id: prevRaw?.id || `mat-auto-${cKey.replace(/[^A-Z0-9_-]/g, '_')}`,
          code: cand.code,
          name: cand.name || cand.code,
          unit: cand.unit || 'Bộ',
          category: cand.category || 'Chung',
          packingListNo: cand.packingListNo || '',
          shipment: cand.shipment || '',
          packageNo: cand.packageNo || '',
          drawingNo: cand.drawingNo || '',
          manufacturer: cand.manufacturer || '',
          supplier: cand.supplier || '',
          unitWeightKg: cand.unitWeightKg || 0,
          specification: cand.specification || '',
          minStockAlert: prevRaw?.minStockAlert ?? 2,
          notes: resolvedNotes,
          updatedAt: nextUpdatedAt
        };
        activeIndexByCode.set(cKey, dedupedActive.length);
        dedupedActive.push(newMat);
        added++;
        changed = true;
        touchedMaterialCodes.push(cKey);
      } else {
        const curr = dedupedActive[existIdx];
        const currTs = Number(curr.updatedAt) || 0;
        const currTombTs = Math.max(
          itemTombTs,
          Number(tombstones.materials[curr.id]) || 0
        );
        const isAutoNote = isAutoSyncedMaterialNote(curr.notes);
        const shouldOverwrite = isRemoteSync
          ? cand.latestMutationTs > currTs
          : forceRefresh || cand.latestMutationTs >= currTs || isAutoNote;

        if (shouldOverwrite) {
          const nextName = cand.name || curr.name || cand.code;
          const nextUnit = cand.unit || curr.unit || 'Bộ';
          const nextCategory = cand.hasSpecificCategory
            ? cand.category
            : curr.category &&
                curr.category !== 'Chung' &&
                curr.category !== 'Vật tư dự án' &&
                curr.category !== 'Khác'
              ? curr.category
              : cand.category || curr.category || 'Chung';
          const nextPackingListNo = cand.packingListNo || curr.packingListNo || '';
          const nextShipment = cand.shipment || curr.shipment || '';
          const nextPackageNo = cand.packageNo || curr.packageNo || '';
          const nextDrawingNo = cand.drawingNo || curr.drawingNo || '';
          const nextManufacturer = cand.manufacturer || curr.manufacturer || '';
          const nextSupplier = cand.supplier || curr.supplier || '';
          const nextUnitWeightKg =
            cand.unitWeightKg > 0 ? cand.unitWeightKg : Number(curr.unitWeightKg) || 0;
          const nextSpecification = cand.specification || curr.specification || '';
          const nextNotes =
            isAutoNote || !curr.notes
              ? cand.latestItemNote || cand.latestSourceNote
              : curr.notes;

          const needTombBump = forceRefresh && currTombTs >= currTs;
          const coreFieldsDiff =
            nextName !== curr.name ||
            nextUnit !== curr.unit ||
            nextCategory !== curr.category ||
            nextPackingListNo !== (curr.packingListNo || '') ||
            nextShipment !== (curr.shipment || '') ||
            nextPackageNo !== (curr.packageNo || '') ||
            nextDrawingNo !== (curr.drawingNo || '') ||
            nextManufacturer !== (curr.manufacturer || '') ||
            nextSupplier !== (curr.supplier || '') ||
            nextUnitWeightKg !== (Number(curr.unitWeightKg) || 0) ||
            nextSpecification !== (curr.specification || '');
          const autoSourceFlipOnly =
            isAutoNote &&
            !cand.latestItemNote &&
            Boolean(curr.notes) &&
            isAutoSyncedMaterialNote(nextNotes);
          const noteDiff =
            nextNotes !== (curr.notes || '') && !(autoSourceFlipOnly && !coreFieldsDiff);
          const fieldsDiff = coreFieldsDiff || noteDiff;

          if (fieldsDiff || needTombBump) {
            const nextUpdatedAt = isRemoteSync
              ? Math.max(cand.latestMutationTs, currTs)
              : forceRefresh
                ? Math.max(now, maxMatTombTs + 1, cand.latestMutationTs, currTs + 1)
                : Math.max(cand.latestMutationTs, currTs + 1);
            dedupedActive[existIdx] = {
              ...curr,
              code: cand.code,
              name: nextName,
              unit: nextUnit,
              category: nextCategory,
              packingListNo: nextPackingListNo,
              shipment: nextShipment,
              packageNo: nextPackageNo,
              drawingNo: nextDrawingNo,
              manufacturer: nextManufacturer,
              supplier: nextSupplier,
              unitWeightKg: nextUnitWeightKg,
              specification: nextSpecification,
              notes: nextNotes,
              updatedAt: nextUpdatedAt
            };
            updated++;
            changed = true;
            touchedMaterialCodes.push(cKey);
          }
        } else if (!isRemoteSync) {
          // Trường hợp Admin vừa chỉnh tay danh mục sau ngày lập phiếu: chỉ điền bổ sung các trường đang trống
          const nextPackingListNo = curr.packingListNo || cand.packingListNo || '';
          const nextShipment = curr.shipment || cand.shipment || '';
          const nextPackageNo = curr.packageNo || cand.packageNo || '';
          const nextDrawingNo = curr.drawingNo || cand.drawingNo || '';
          const nextManufacturer = curr.manufacturer || cand.manufacturer || '';
          const nextSupplier = curr.supplier || cand.supplier || '';
          const nextUnitWeightKg =
            Number(curr.unitWeightKg) > 0 ? Number(curr.unitWeightKg) : cand.unitWeightKg || 0;
          const nextSpecification = curr.specification || cand.specification || '';

          if (
            nextPackingListNo !== (curr.packingListNo || '') ||
            nextShipment !== (curr.shipment || '') ||
            nextPackageNo !== (curr.packageNo || '') ||
            nextDrawingNo !== (curr.drawingNo || '') ||
            nextManufacturer !== (curr.manufacturer || '') ||
            nextSupplier !== (curr.supplier || '') ||
            nextUnitWeightKg !== (Number(curr.unitWeightKg) || 0) ||
            nextSpecification !== (curr.specification || '')
          ) {
            dedupedActive[existIdx] = {
              ...curr,
              packingListNo: nextPackingListNo,
              shipment: nextShipment,
              packageNo: nextPackageNo,
              drawingNo: nextDrawingNo,
              manufacturer: nextManufacturer,
              supplier: nextSupplier,
              unitWeightKg: nextUnitWeightKg,
              specification: nextSpecification,
              updatedAt: currTs + 1
            };
            updated++;
            changed = true;
            touchedMaterialCodes.push(cKey);
          }
        }
      }
    });

    if (!isRemoteSync && !wasBaselineDone && hasReceipts) {
      bootBaselineStartedAtMs = Date.now();
      try {
        localStorage.setItem(AUTO_MAT_SYNC_BASELINE_KEY, 'true');
      } catch {
        // ignore
      }
      wasBaselineDone = true;
    }

    if (changed) {
      this.saveMaterials(dedupedActive);
      if (options?.notify) {
        notifySubscribers();
      }
      if (options?.emitMutation === true) {
        emitLocalMutation(
          'materials',
          touchedMaterialCodes.length > 0 ? touchedMaterialCodes : undefined
        );
      }
    }

    if (!useIncremental || options?.markCleanIfPrevClean) {
      materialsSyncDoneReceiptSig = getReceiptDataSig();
    }

    return { added, updated, changed };
  },

  // INBOUND RECEIPTS
  getInboundReceipts(): InboundReceipt[] {
    this.ensureInitialized();
    const verKey = `${inboundDataVersion}:${tombstoneVersion}`;
    if (cachedInboundVersionKey === verKey) {
      return cachedInboundReceipts;
    }
    const inbounds = getItem<InboundReceipt[]>(STORAGE_KEYS.INBOUND, []);
    let repaired = false;
    const normalized = inbounds.map((r) => {
      const items = Array.isArray(r.items) ? r.items : [];
      const sums = sumInboundItems(items);
      if (
        r.totalQuantity !== sums.totalQuantity ||
        r.totalWeightKg !== sums.totalWeightKg ||
        (r.totalAmount ?? 0) !== sums.totalAmount
      ) {
        repaired = true;
        return {
          ...r,
          items,
          packageCount: sums.packageCount,
          totalQuantity: sums.totalQuantity,
          totalWeightKg: sums.totalWeightKg,
          totalAmount: sums.totalAmount
        };
      }
      return r;
    });
    if (repaired) {
      this.saveInboundReceipts(normalized);
    }
    const tombstones = this.getTombstones();
    const result =
      Object.keys(tombstones.inbound).length === 0
        ? normalized
        : normalized.filter(
            (r) => !isRecordDeleted(tombstones.inbound, [r.id, normKey(r.receiptCode), r.receiptCode], r.updatedAt)
          );
    cachedInboundReceipts = result;
    cachedInboundVersionKey = `${inboundDataVersion}:${tombstoneVersion}`;
    return result;
  },

  saveInboundReceipts(inbounds: InboundReceipt[]): void {
    setItem(STORAGE_KEYS.INBOUND, inbounds);
  },

  addInboundReceipt(rcp: InboundReceipt): void {
    this.addInboundReceipts([rcp]);
  },

  // O(N) thêm & cộng gộp phiếu nhập (không ghi đè mất phiếu cũ) + tự động đồng bộ danh mục vật tư lấy dữ liệu mới nhất
  addInboundReceipts(rcps: InboundReceipt[]): { addedCount: number; newMaterialsCount: number } {
    if (rcps.length === 0) return { addedCount: 0, newMaterialsCount: 0 };

    const now = Date.now();
    const wasMatSyncClean = materialsSyncDoneReceiptSig === getReceiptDataSig();
    const stampedRcps = rcps.map((r) => ({ ...r, updatedAt: now }));
    const tombstones = this.getTombstones();
    const existingInbounds = this.getInboundReceipts();
    const mergedIn = mergeInboundReceiptsAdditive(existingInbounds, stampedRcps, tombstones.inbound);
    this.saveInboundReceipts(mergedIn.list);

    const matSync = this.syncMaterialsFromReceipts({
      emitMutation: true,
      onlyInbounds: stampedRcps,
      markCleanIfPrevClean: wasMatSyncClean
    });

    notifySubscribers();
    emitLocalMutation('inbound', mergedIn.touchedCodes);
    return { addedCount: stampedRcps.length, newMaterialsCount: matSync.added + matSync.updated };
  },

  updateInboundReceipt(
    originalId: string,
    updated: InboundReceipt
  ): { success: boolean; newMaterialsCount: number } {
    const inbounds = [...this.getInboundReceipts()];
    const idx = inbounds.findIndex((r) => r.id === originalId || normKey(r.receiptCode) === normKey(originalId));
    if (idx === -1) {
      return { success: false, newMaterialsCount: 0 };
    }

    const oldRcp = inbounds[idx];
    const now = Date.now();
    const wasMatSyncClean = materialsSyncDoneReceiptSig === getReceiptDataSig();
    const oldCodeKey = normKey(oldRcp.receiptCode || oldRcp.id);
    const newCodeKey = normKey(updated.receiptCode || updated.id);
    const isCodeChanged = Boolean(oldCodeKey && newCodeKey && oldCodeKey !== newCodeKey);

    const items = Array.isArray(updated.items) ? updated.items : [];
    const sums = sumInboundItems(items);
    const salt = Math.random().toString(36).slice(2, 6);

    if (isCodeChanged) {
      const tombstones = this.getTombstones();
      const delTs = now - 1;
      tombstones.inbound[oldRcp.id] = delTs;
      tombstones.inbound[oldRcp.receiptCode] = delTs;
      tombstones.inbound[oldCodeKey] = delTs;
      this.saveTombstones(tombstones);
    }

    const savedReceipt: InboundReceipt = {
      ...oldRcp,
      ...updated,
      id: isCodeChanged ? `in-rcp-${now}-${salt}` : oldRcp.id,
      items,
      packageCount: sums.packageCount,
      totalQuantity: sums.totalQuantity,
      totalWeightKg: sums.totalWeightKg,
      totalAmount: sums.totalAmount,
      updatedAt: now,
      itemsReplacedAt: now
    };

    inbounds[idx] = savedReceipt;
    this.saveInboundReceipts(inbounds);

    const matSync = this.syncMaterialsFromReceipts({
      emitMutation: true,
      onlyInbounds: [savedReceipt],
      markCleanIfPrevClean: wasMatSyncClean
    });

    if (isCodeChanged) {
      notifySubscribers();
      emitLocalMutation('inbound', [newCodeKey, oldCodeKey], { tombstones: true });
    } else {
      notifySubscribers();
      emitLocalMutation('inbound', [newCodeKey]);
    }
    return { success: true, newMaterialsCount: matSync.added + matSync.updated };
  },

  deleteInboundReceipt(id: string): boolean {
    const inbounds = this.getInboundReceipts();
    const target = inbounds.find((i) => i.id === id || i.receiptCode === id);
    const now = Date.now();
    const tombstones = this.getTombstones();
    tombstones.inbound[id] = now;
    tombstones.inbound[normKey(id)] = now;
    if (target) {
      tombstones.inbound[target.id] = now;
      tombstones.inbound[target.receiptCode] = now;
      tombstones.inbound[normKey(target.receiptCode)] = now;
    }
    this.saveTombstones(tombstones);

    const filtered = inbounds.filter((i) => i.id !== id && i.receiptCode !== id);
    this.saveInboundReceipts(filtered);
    this.syncMaterialsFromReceipts({ emitMutation: false });
    notifySubscribers();
    emitLocalMutation('inbound', target ? [normKey(target.receiptCode)] : [normKey(id)], {
      tombstones: true
    });
    return true;
  },

  deleteInboundReceipts(ids: string[]): number {
    if (!ids || ids.length === 0) return 0;
    const idSet = new Set(ids);
    const inbounds = this.getInboundReceipts();
    const now = Date.now();
    const tombstones = this.getTombstones();
    const filtered: InboundReceipt[] = [];
    const deletedCodes: string[] = [];

    for (let i = 0; i < inbounds.length; i++) {
      const r = inbounds[i];
      if (idSet.has(r.id) || idSet.has(r.receiptCode)) {
        tombstones.inbound[r.id] = now;
        tombstones.inbound[r.receiptCode] = now;
        tombstones.inbound[normKey(r.receiptCode)] = now;
        deletedCodes.push(normKey(r.receiptCode));
      } else {
        filtered.push(r);
      }
    }

    const deletedCount = inbounds.length - filtered.length;
    if (deletedCount > 0) {
      this.saveTombstones(tombstones);
      this.saveInboundReceipts(filtered);
      this.syncMaterialsFromReceipts({ emitMutation: false });
      notifySubscribers();
      emitLocalMutation('inbound', deletedCodes, { tombstones: true });
    }
    return deletedCount;
  },

  // OUTBOUND RECEIPTS
  getOutboundReceipts(): OutboundReceipt[] {
    this.ensureInitialized();
    const verKey = `${outboundDataVersion}:${tombstoneVersion}`;
    if (cachedOutboundVersionKey === verKey) {
      return cachedOutboundReceipts;
    }
    const outbounds = getItem<OutboundReceipt[]>(STORAGE_KEYS.OUTBOUND, []);
    let repaired = false;
    const normalized = outbounds.map((o) => {
      const items = Array.isArray(o.items) ? o.items : [];
      const sums = sumOutboundItems(items);
      if (o.totalQuantity !== sums.totalQuantity || o.totalWeightKg !== sums.totalWeightKg) {
        repaired = true;
        return {
          ...o,
          items,
          totalQuantity: sums.totalQuantity,
          totalWeightKg: sums.totalWeightKg
        };
      }
      return o;
    });
    if (repaired) {
      this.saveOutboundReceipts(normalized);
    }
    const tombstones = this.getTombstones();
    const result =
      Object.keys(tombstones.outbound).length === 0
        ? normalized
        : normalized.filter(
            (o) => !isRecordDeleted(tombstones.outbound, [o.id, normKey(o.issueCode), o.issueCode], o.updatedAt)
          );
    cachedOutboundReceipts = result;
    cachedOutboundVersionKey = `${outboundDataVersion}:${tombstoneVersion}`;
    return result;
  },

  saveOutboundReceipts(outbounds: OutboundReceipt[]): void {
    setItem(STORAGE_KEYS.OUTBOUND, outbounds);
  },

  addOutboundReceipt(rcp: OutboundReceipt): void {
    this.addOutboundReceipts([rcp]);
  },

  addOutboundReceipts(rcps: OutboundReceipt[]): { addedCount: number; newMaterialsCount?: number } {
    if (rcps.length === 0) return { addedCount: 0, newMaterialsCount: 0 };

    const now = Date.now();
    const wasMatSyncClean = materialsSyncDoneReceiptSig === getReceiptDataSig();
    const stampedRcps = rcps.map((r) => ({ ...r, updatedAt: now }));
    const tombstones = this.getTombstones();
    const existingOutbounds = this.getOutboundReceipts();
    const mergedOut = mergeOutboundReceiptsAdditive(existingOutbounds, stampedRcps, tombstones.outbound);
    this.saveOutboundReceipts(mergedOut.list);

    const matSync = this.syncMaterialsFromReceipts({
      emitMutation: true,
      onlyOutbounds: stampedRcps,
      markCleanIfPrevClean: wasMatSyncClean
    });

    notifySubscribers();
    emitLocalMutation('outbound', mergedOut.touchedCodes);
    return { addedCount: stampedRcps.length, newMaterialsCount: matSync.added + matSync.updated };
  },

  updateOutboundReceipt(
    originalId: string,
    updated: OutboundReceipt
  ): { success: boolean; newMaterialsCount?: number } {
    const outbounds = [...this.getOutboundReceipts()];
    const idx = outbounds.findIndex((o) => o.id === originalId || normKey(o.issueCode) === normKey(originalId));
    if (idx === -1) {
      return { success: false, newMaterialsCount: 0 };
    }

    const oldRcp = outbounds[idx];
    const now = Date.now();
    const wasMatSyncClean = materialsSyncDoneReceiptSig === getReceiptDataSig();
    const oldCodeKey = normKey(oldRcp.issueCode || oldRcp.id);
    const newCodeKey = normKey(updated.issueCode || updated.id);
    const isCodeChanged = Boolean(oldCodeKey && newCodeKey && oldCodeKey !== newCodeKey);

    if (isCodeChanged) {
      const tombstones = this.getTombstones();
      const delTs = now - 1;
      tombstones.outbound[oldRcp.id] = delTs;
      tombstones.outbound[oldRcp.issueCode] = delTs;
      tombstones.outbound[oldCodeKey] = delTs;
      this.saveTombstones(tombstones);
    }

    const items = Array.isArray(updated.items) ? updated.items : [];
    const sums = sumOutboundItems(items);
    const salt = Math.random().toString(36).slice(2, 6);

    const savedReceipt: OutboundReceipt = {
      ...oldRcp,
      ...updated,
      id: isCodeChanged ? `out-rcp-${now}-${salt}` : oldRcp.id,
      items,
      totalQuantity: sums.totalQuantity,
      totalWeightKg: sums.totalWeightKg,
      updatedAt: now,
      itemsReplacedAt: now
    };

    outbounds[idx] = savedReceipt;
    this.saveOutboundReceipts(outbounds);

    const matSync = this.syncMaterialsFromReceipts({
      emitMutation: true,
      onlyOutbounds: [savedReceipt],
      markCleanIfPrevClean: wasMatSyncClean
    });

    if (isCodeChanged) {
      notifySubscribers();
      emitLocalMutation('outbound', [newCodeKey, oldCodeKey], { tombstones: true });
    } else {
      notifySubscribers();
      emitLocalMutation('outbound', [newCodeKey]);
    }
    return { success: true, newMaterialsCount: matSync.added + matSync.updated };
  },

  deleteOutboundReceipt(id: string): boolean {
    const outbounds = this.getOutboundReceipts();
    const target = outbounds.find((o) => o.id === id || o.issueCode === id);
    const now = Date.now();
    const tombstones = this.getTombstones();
    tombstones.outbound[id] = now;
    tombstones.outbound[normKey(id)] = now;
    if (target) {
      tombstones.outbound[target.id] = now;
      tombstones.outbound[target.issueCode] = now;
      tombstones.outbound[normKey(target.issueCode)] = now;
    }
    this.saveTombstones(tombstones);

    const filtered = outbounds.filter((o) => o.id !== id && o.issueCode !== id);
    this.saveOutboundReceipts(filtered);
    this.syncMaterialsFromReceipts({ emitMutation: false });
    notifySubscribers();
    emitLocalMutation('outbound', target ? [normKey(target.issueCode)] : [normKey(id)], {
      tombstones: true
    });
    return true;
  },

  deleteOutboundReceipts(ids: string[]): number {
    if (!ids || ids.length === 0) return 0;
    const idSet = new Set(ids);
    const outbounds = this.getOutboundReceipts();
    const now = Date.now();
    const tombstones = this.getTombstones();
    const filtered: OutboundReceipt[] = [];
    const deletedCodes: string[] = [];

    for (let i = 0; i < outbounds.length; i++) {
      const o = outbounds[i];
      if (idSet.has(o.id) || idSet.has(o.issueCode)) {
        tombstones.outbound[o.id] = now;
        tombstones.outbound[o.issueCode] = now;
        tombstones.outbound[normKey(o.issueCode)] = now;
        deletedCodes.push(normKey(o.issueCode));
      } else {
        filtered.push(o);
      }
    }

    const deletedCount = outbounds.length - filtered.length;
    if (deletedCount > 0) {
      this.saveTombstones(tombstones);
      this.saveOutboundReceipts(filtered);
      this.syncMaterialsFromReceipts({ emitMutation: false });
      notifySubscribers();
      emitLocalMutation('outbound', deletedCodes, { tombstones: true });
    }
    return deletedCount;
  },

  // ==========================================================================
  // REMOTE SYNC MERGE HANDLERS (Chỉ cộng gộp dữ liệu từ Server, KHÔNG phát ngược emitLocalMutation)
  // ==========================================================================
  applyRemoteMeta(payload: {
    users?: User[];
    warehouses?: Warehouse[];
    tombstones?: Partial<TombstoneMap>;
  }): boolean {
    let anyChanged = false;
    const tombstones = this.getTombstones();

    if (payload.tombstones && mergeTombstones(tombstones, payload.tombstones)) {
      this.saveTombstones(tombstones);
      anyChanged = true;

      // Dọn dẹp các bản ghi đã bị xóa chủ động theo tombstones
      const cleanIn = mergeInboundReceiptsAdditive(
        getItem<InboundReceipt[]>(STORAGE_KEYS.INBOUND, []),
        [],
        tombstones.inbound
      );
      if (cleanIn.changed) {
        this.saveInboundReceipts(cleanIn.list);
      }

      const cleanOut = mergeOutboundReceiptsAdditive(
        getItem<OutboundReceipt[]>(STORAGE_KEYS.OUTBOUND, []),
        [],
        tombstones.outbound
      );
      if (cleanOut.changed) {
        this.saveOutboundReceipts(cleanOut.list);
      }

      const cleanMat = mergeMaterialsAdditive(
        getItem<MaterialItem[]>(STORAGE_KEYS.MATERIALS, []),
        [],
        tombstones.materials
      );
      if (cleanMat.changed) {
        this.saveMaterials(cleanMat.list);
      }

      const matSync = this.syncMaterialsFromReceipts({ fromRemoteSync: true });
      if (matSync.changed) {
        anyChanged = true;
      }
    }

    if (Array.isArray(payload.users) && payload.users.length > 0) {
      const mergedU = mergeUsersAdditive(this.getUsers(), payload.users, tombstones.users);
      if (mergedU.changed) {
        this.saveUsers(mergedU.list);
        anyChanged = true;
      }
    }

    if (Array.isArray(payload.warehouses) && payload.warehouses.length > 0) {
      const mergedW = mergeWarehousesAdditive(this.getWarehouses(), payload.warehouses, tombstones.warehouses);
      if (mergedW.changed) {
        this.saveWarehouses(mergedW.list);
        anyChanged = true;
      }
    }

    if (anyChanged) {
      inventoryVersion++;
      notifySubscribers();
    }
    return anyChanged;
  },

  applyRemoteMaterials(items: MaterialItem[], remoteMatTombstones?: Record<string, number>): boolean {
    const tombstones = this.getTombstones();
    let changed = false;

    if (remoteMatTombstones && mergeTombstones(tombstones, { materials: remoteMatTombstones })) {
      this.saveTombstones(tombstones);
      changed = true;
    }

    if (Array.isArray(items) && items.length > 0) {
      const merged = mergeMaterialsAdditive(this.getMaterials(), items, tombstones.materials);
      if (merged.changed) {
        this.saveMaterials(merged.list);
        changed = true;
      }
    }

    const matSync = this.syncMaterialsFromReceipts({ fromRemoteSync: true });
    if (matSync.changed) {
      changed = true;
    }

    if (changed) {
      notifySubscribers();
    }
    return changed;
  },

  // Dọn sạch dữ liệu cũ: bỏ các Mã lô bị ứng dụng cũ tự sao chép từ Số kiện (Package No.)
  // và tách/khử trùng các phiếu xuất bị nhầm lẫn Số Phiếu Xuất với Số PYC vật tư
  cleanupLegacyBatchFromPackage(options?: {
    bumpTimestamp?: number;
    emitMutation?: boolean;
    notify?: boolean;
  }): { inboundChanged: boolean; outboundChanged: boolean; cleanedItems: number } {
    const rawInbounds = getItem<InboundReceipt[]>(STORAGE_KEYS.INBOUND, []);
    const rawOutbounds = getItem<OutboundReceipt[]>(STORAGE_KEYS.OUTBOUND, []);
    const materials = getItem<MaterialItem[]>(STORAGE_KEYS.MATERIALS, []);
    const warehouses = getItem<Warehouse[]>(STORAGE_KEYS.WAREHOUSES, []);

    const inClean = cleanupLegacyInboundReceipts(rawInbounds, {
      bumpTimestamp: options?.bumpTimestamp
    });
    const effectiveInbounds = inClean.changed ? inClean.receipts : rawInbounds;
    if (inClean.changed) {
      this.saveInboundReceipts(inClean.receipts);
    }

    const outClean = cleanupLegacyOutboundReceipts(rawOutbounds, effectiveInbounds, materials, {
      bumpTimestamp: options?.bumpTimestamp
    });
    const effectiveAfterBatchClean = outClean.changed ? outClean.receipts : rawOutbounds;

    const repairNow =
      options?.bumpTimestamp && options.bumpTimestamp > 0 ? options.bumpTimestamp : Date.now();
    const outVoucherRepair = repairConfusedOutboundReceipts(
      effectiveAfterBatchClean,
      warehouses,
      { nowTs: repairNow }
    );

    const finalOutbounds = outVoucherRepair.changed
      ? outVoucherRepair.receipts
      : effectiveAfterBatchClean;
    const outboundChanged = outClean.changed || outVoucherRepair.changed;

    if (outboundChanged) {
      this.saveOutboundReceipts(finalOutbounds);
    }

    let tombstonesAdded = false;
    if (outVoucherRepair.changed && outVoucherRepair.obsoleteTombstoneKeys.length > 0) {
      const tombstones = this.getTombstones();
      for (let i = 0; i < outVoucherRepair.obsoleteTombstoneKeys.length; i++) {
        const key = outVoucherRepair.obsoleteTombstoneKeys[i];
        if (!key) continue;
        const prevTs = Number(tombstones.outbound[key]) || 0;
        if (repairNow > prevTs) {
          tombstones.outbound[key] = repairNow;
          tombstonesAdded = true;
        }
      }
      if (tombstonesAdded) {
        this.saveTombstones(tombstones);
      }
    }

    if (inClean.changed || outboundChanged) {
      inventoryVersion++;
      if (options?.notify) {
        notifySubscribers();
      }
      if (options?.emitMutation) {
        if (inClean.changed && inClean.changedCodes.length > 0) {
          emitLocalMutation('inbound', inClean.changedCodes);
        }
        const mergedOutCodes = Array.from(
          new Set([...outClean.changedCodes, ...outVoucherRepair.changedCodes])
        );
        if (outboundChanged && (mergedOutCodes.length > 0 || tombstonesAdded)) {
          emitLocalMutation(
            'outbound',
            mergedOutCodes,
            tombstonesAdded ? { tombstones: true } : undefined
          );
        }
      }
    }

    return {
      inboundChanged: inClean.changed,
      outboundChanged,
      cleanedItems:
        inClean.cleanedItemCount +
        outClean.cleanedItemCount +
        outVoucherRepair.repairedCount +
        outVoucherRepair.deduplicatedCount
    };
  },

  applyRemoteInboundReceipts(
    receipts: InboundReceipt[],
    options?: { authoritativeCodes?: Set<string> }
  ): boolean {
    if (!Array.isArray(receipts) || receipts.length === 0) return false;
    const tombstones = this.getTombstones();
    const merged = mergeInboundReceiptsAdditive(
      this.getInboundReceipts(),
      receipts,
      tombstones.inbound,
      options
    );
    const cleanedIn = cleanupLegacyInboundReceipts(merged.list);
    const inChanged = merged.changed || cleanedIn.changed;
    if (inChanged) {
      this.saveInboundReceipts(cleanedIn.receipts);
    }
    // Sau khi có thêm phiếu nhập mới từ Cloud, chuẩn hóa lại phiếu xuất cũ nếu có batchCode chứa Package No.
    const rawOutbounds = getItem<OutboundReceipt[]>(STORAGE_KEYS.OUTBOUND, []);
    const cleanedOut = cleanupLegacyOutboundReceipts(
      rawOutbounds,
      cleanedIn.receipts,
      getItem<MaterialItem[]>(STORAGE_KEYS.MATERIALS, [])
    );
    if (cleanedOut.changed) {
      this.saveOutboundReceipts(cleanedOut.receipts);
    }
    const matSync = this.syncMaterialsFromReceipts({ fromRemoteSync: true });
    if (inChanged || cleanedOut.changed || matSync.changed) {
      inventoryVersion++;
      notifySubscribers();
      return true;
    }
    return false;
  },

  applyRemoteOutboundReceipts(
    receipts: OutboundReceipt[],
    options?: { authoritativeCodes?: Set<string> }
  ): boolean {
    if (!Array.isArray(receipts) || receipts.length === 0) return false;
    const tombstones = this.getTombstones();
    const merged = mergeOutboundReceiptsAdditive(
      this.getOutboundReceipts(),
      receipts,
      tombstones.outbound,
      options
    );
    const cleanedOut = cleanupLegacyOutboundReceipts(
      merged.list,
      getItem<InboundReceipt[]>(STORAGE_KEYS.INBOUND, []),
      getItem<MaterialItem[]>(STORAGE_KEYS.MATERIALS, [])
    );
    const repairNow = Date.now();
    const repairedOut = repairConfusedOutboundReceipts(
      cleanedOut.receipts,
      this.getWarehouses(),
      { nowTs: repairNow }
    );
    if (repairedOut.changed && repairedOut.obsoleteTombstoneKeys.length > 0) {
      let tombChanged = false;
      for (let i = 0; i < repairedOut.obsoleteTombstoneKeys.length; i++) {
        const key = repairedOut.obsoleteTombstoneKeys[i];
        if (!key) continue;
        const prevTs = Number(tombstones.outbound[key]) || 0;
        if (repairNow > prevTs) {
          tombstones.outbound[key] = repairNow;
          tombChanged = true;
        }
      }
      if (tombChanged) {
        this.saveTombstones(tombstones);
      }
    }
    const finalOutbounds = repairedOut.changed ? repairedOut.receipts : cleanedOut.receipts;
    const outChanged = merged.changed || cleanedOut.changed || repairedOut.changed;
    if (outChanged) {
      this.saveOutboundReceipts(finalOutbounds);
    }
    const matSync = this.syncMaterialsFromReceipts({ fromRemoteSync: true });
    if (outChanged || matSync.changed) {
      inventoryVersion++;
      notifySubscribers();
      return true;
    }
    return false;
  },

  // Đảm bảo cache tồn kho gốc luôn mới nhất (O(1) nếu dữ liệu không đổi)
  ensureBaseInventoryCache(): InventoryStockRecord[] {
    if (cachedBaseVersion === inventoryVersion) {
      return cachedBaseRecords;
    }

    const inbounds = this.getInboundReceipts();
    const outbounds = this.getOutboundReceipts();
    const warehouses = this.getWarehouses();

    const whMap = new Map<string, string>();
    for (let i = 0; i < warehouses.length; i++) {
      whMap.set(warehouses[i].id, warehouses[i].name);
    }

    const records = buildAggregatedRecords(inbounds, outbounds, whMap);

    // Precompute filter options (giới hạn 150 gợi ý mỗi loại cho datalist để không gây lag DOM)
    const plSet = new Set<string>();
    const shpSet = new Set<string>();
    const makerSet = new Set<string>();
    const supSet = new Set<string>();
    const catSet = new Set<string>();
    const locSet = new Set<string>();
    const dwgSet = new Set<string>();

    for (let i = 0; i < records.length; i++) {
      const r = records[i];
      if (r.packingListNo && r.packingListNo !== 'N/A') plSet.add(r.packingListNo);
      if (r.shipment && r.shipment !== 'N/A') shpSet.add(r.shipment);
      if (r.manufacturer && r.manufacturer !== 'N/A') makerSet.add(r.manufacturer);
      if (r.supplier && r.supplier !== 'N/A') supSet.add(r.supplier);
      if (r.category && r.category !== 'N/A') catSet.add(r.category);
      if (r.drawingNo && r.drawingNo !== 'N/A') dwgSet.add(r.drawingNo);
      if (r.allDrawingNos) {
        for (let j = 0; j < r.allDrawingNos.length; j++) {
          if (r.allDrawingNos[j] && r.allDrawingNos[j] !== 'N/A') dwgSet.add(r.allDrawingNos[j]);
        }
      }
      if (r.storageLocation) collectMeaningfulLocations(locSet, r.storageLocation);
    }

    const takeFirst = (set: Set<string>, limit: number): string[] => {
      const out: string[] = [];
      for (const val of set) {
        out.push(val);
        if (out.length >= limit) break;
      }
      return out;
    };

    cachedBaseRecords = records;
    cachedFilterOptions = {
      availablePLs: takeFirst(plSet, 150),
      availableShipments: takeFirst(shpSet, 150),
      availableMakers: takeFirst(makerSet, 150),
      availableSuppliers: takeFirst(supSet, 150),
      availableCategories: takeFirst(catSet, 150),
      availableLocations: takeFirst(locSet, 150),
      availableDrawings: takeFirst(dwgSet, 150),
      totalPLCount: plSet.size,
      totalShipmentCount: shpSet.size
    };
    cachedBaseVersion = inventoryVersion;

    return cachedBaseRecords;
  },

  getInventoryFilterOptions(allowedWarehouseIds?: string[]) {
    const baseRecords = this.ensureBaseInventoryCache();
    if (!Array.isArray(allowedWarehouseIds)) {
      return cachedFilterOptions;
    }
    const allowedSet = new Set(allowedWarehouseIds);
    const plSet = new Set<string>();
    const shpSet = new Set<string>();
    const makerSet = new Set<string>();
    const supSet = new Set<string>();
    const catSet = new Set<string>();
    const locSet = new Set<string>();
    const dwgSet = new Set<string>();

    for (let i = 0; i < baseRecords.length; i++) {
      const r = baseRecords[i];
      if (!allowedSet.has(r.warehouseId)) continue;
      if (r.packingListNo && r.packingListNo !== 'N/A') plSet.add(r.packingListNo);
      if (r.shipment && r.shipment !== 'N/A') shpSet.add(r.shipment);
      if (r.manufacturer && r.manufacturer !== 'N/A') makerSet.add(r.manufacturer);
      if (r.supplier && r.supplier !== 'N/A') supSet.add(r.supplier);
      if (r.category && r.category !== 'N/A') catSet.add(r.category);
      if (r.drawingNo && r.drawingNo !== 'N/A') dwgSet.add(r.drawingNo);
      if (r.allDrawingNos) {
        for (let j = 0; j < r.allDrawingNos.length; j++) {
          if (r.allDrawingNos[j] && r.allDrawingNos[j] !== 'N/A') dwgSet.add(r.allDrawingNos[j]);
        }
      }
      if (r.storageLocation) collectMeaningfulLocations(locSet, r.storageLocation);
    }

    const takeFirst = (set: Set<string>, limit: number): string[] => {
      const out: string[] = [];
      for (const val of set) {
        out.push(val);
        if (out.length >= limit) break;
      }
      return out;
    };

    return {
      availablePLs: takeFirst(plSet, 150),
      availableShipments: takeFirst(shpSet, 150),
      availableMakers: takeFirst(makerSet, 150),
      availableSuppliers: takeFirst(supSet, 150),
      availableCategories: takeFirst(catSet, 150),
      availableLocations: takeFirst(locSet, 150),
      availableDrawings: takeFirst(dwgSet, 150),
      totalPLCount: plSet.size,
      totalShipmentCount: shpSet.size
    };
  },

  // TÍNH TOÁN TỒN KHO THEO TỪNG KHO BÃI (Dùng cho Chọn tồn kho Xuất kho & Tổng quan)
  calculateInventoryRecords(filter?: StockFilterParams): InventoryStockRecord[] {
    if (Array.isArray(filter?.allowedWarehouseIds) && filter.allowedWarehouseIds.length === 0) {
      return [];
    }
    let baseRecords: InventoryStockRecord[];

    if (filter?.startDate || filter?.endDate) {
      const inbounds = this.getInboundReceipts();
      const outbounds = this.getOutboundReceipts();
      const warehouses = this.getWarehouses();
      const whMap = new Map<string, string>();
      for (let i = 0; i < warehouses.length; i++) {
        whMap.set(warehouses[i].id, warehouses[i].name);
      }
      baseRecords = buildAggregatedRecords(inbounds, outbounds, whMap, filter.startDate, filter.endDate);
    } else {
      baseRecords = this.ensureBaseInventoryCache();
    }

    return applyStockAttributeFilters(baseRecords, filter, false);
  },

  // BÁO CÁO NHẬP - XUẤT - TỒN VẬT TƯ THIẾT BỊ:
  // Gộp các vật tư trùng thông tin (Số Packing List, Shipment, Package/Kiện hàng, Mã vật tư, Tên vật tư)
  // và tính tổng Nhập - Xuất - Tồn sau khi gộp (tối ưu O(N) + cache cho 100.000+ dòng).
  calculateMergedInventoryReport(filter?: StockFilterParams): InventoryStockRecord[] {
    const hasDateFilter = Boolean(filter?.startDate || filter?.endDate);
    const whId = filter?.warehouseId && filter.warehouseId !== 'all' ? filter.warehouseId : '';
    const hasAllowedScope = Array.isArray(filter?.allowedWarehouseIds);
    const allowedSet = hasAllowedScope ? new Set(filter!.allowedWarehouseIds!) : null;
    if (allowedSet && allowedSet.size === 0) {
      return [];
    }

    let mergedRecords: InventoryStockRecord[];

    if (!hasDateFilter && !whId && !hasAllowedScope) {
      const baseRecords = this.ensureBaseInventoryCache();
      if (cachedMergedReportVersion !== inventoryVersion) {
        cachedMergedReportRecords = mergeRecordsForInventoryReport(baseRecords);
        cachedMergedReportVersion = inventoryVersion;
      }
      mergedRecords = cachedMergedReportRecords;
    } else {
      let scopedRecords: InventoryStockRecord[];
      if (hasDateFilter) {
        const inbounds = this.getInboundReceipts();
        const outbounds = this.getOutboundReceipts();
        const warehouses = this.getWarehouses();
        const whMap = new Map<string, string>();
        for (let i = 0; i < warehouses.length; i++) {
          whMap.set(warehouses[i].id, warehouses[i].name);
        }
        scopedRecords = buildAggregatedRecords(
          inbounds,
          outbounds,
          whMap,
          filter?.startDate,
          filter?.endDate
        );
      } else {
        scopedRecords = this.ensureBaseInventoryCache();
      }

      if (whId || allowedSet) {
        const whFiltered: InventoryStockRecord[] = [];
        for (let i = 0; i < scopedRecords.length; i++) {
          const rec = scopedRecords[i];
          if (allowedSet && !allowedSet.has(rec.warehouseId)) continue;
          if (whId && rec.warehouseId !== whId) continue;
          whFiltered.push(rec);
        }
        scopedRecords = whFiltered;
      }

      mergedRecords = mergeRecordsForInventoryReport(scopedRecords);
    }

    return applyStockAttributeFilters(mergedRecords, filter, true);
  },

  // BÁO CÁO NHẬP - XUẤT - TỒN THEO KỲ (MẪU QN-OPR-PR11-FM09):
  // Tách riêng Tồn đầu kỳ (trước startDate) và Phát sinh trong kỳ ([startDate, endDate])
  // với đầy đủ điều kiện lọc kho, Packing List, Shipment, Bản vẽ, Hạng mục, Package No., Vị trí...
  calculateFm09PeriodRecords(filter?: StockFilterParams): {
    openingRecords: InventoryStockRecord[];
    periodRecords: InventoryStockRecord[];
  } {
    const periodRecords = this.calculateMergedInventoryReport(filter);
    const startDate = filter?.startDate?.trim();
    if (!startDate) {
      return { openingRecords: [], periodRecords };
    }

    const whId = filter?.warehouseId && filter.warehouseId !== 'all' ? filter.warehouseId : '';
    const hasAllowedScope = Array.isArray(filter?.allowedWarehouseIds);
    const allowedSet = hasAllowedScope ? new Set(filter!.allowedWarehouseIds!) : null;
    if (allowedSet && allowedSet.size === 0) {
      return { openingRecords: [], periodRecords: [] };
    }

    const inbounds = this.getInboundReceipts();
    const outbounds = this.getOutboundReceipts();
    const warehouses = this.getWarehouses();
    const whMap = new Map<string, string>();
    for (let i = 0; i < warehouses.length; i++) {
      whMap.set(warehouses[i].id, warehouses[i].name);
    }

    let preRecords = buildAggregatedRecords(
      inbounds,
      outbounds,
      whMap,
      undefined,
      startDate,
      true
    );

    if (whId || allowedSet) {
      const whFiltered: InventoryStockRecord[] = [];
      for (let i = 0; i < preRecords.length; i++) {
        const rec = preRecords[i];
        if (allowedSet && !allowedSet.has(rec.warehouseId)) continue;
        if (whId && rec.warehouseId !== whId) continue;
        whFiltered.push(rec);
      }
      preRecords = whFiltered;
    }

    const mergedPre = mergeRecordsForInventoryReport(preRecords);
    const openingRecords = applyStockAttributeFilters(mergedPre, filter, true);
    return { openingRecords, periodRecords };
  },

  // ==========================================================================
  // QUẢN LÝ VẬT TƯ OSD (Overage - Shortage - Damage)
  // ==========================================================================
  getOsdReceipts(): OsdReceipt[] {
    this.ensureInitialized();
    const verKey = `${osdDataVersion}:${tombstoneVersion}`;
    if (cachedOsdVersionKey === verKey) {
      return cachedOsdReceipts;
    }
    const list = getItem<OsdReceipt[]>(STORAGE_KEYS.OSD, []);
    const tombstones = this.getTombstones();
    const result =
      !tombstones.osd || Object.keys(tombstones.osd).length === 0
        ? list
        : list.filter(
            (r) => !isRecordDeleted(tombstones.osd!, [r.id, normKey(r.osdCode), r.osdCode], r.updatedAt)
          );
    cachedOsdReceipts = result;
    cachedOsdVersionKey = verKey;
    return result;
  },

  saveOsdReceipts(receipts: OsdReceipt[]): void {
    setItem(STORAGE_KEYS.OSD, receipts);
    notifySubscribers();
  },

  addOsdReceipt(rcp: OsdReceipt): void {
    const list = this.getOsdReceipts();
    const now = Date.now();
    const actorId = rcp.createdBy || rcp.lastEditedBy || getLocalActorId();
    const vector =
      rcp.versionVector && Object.keys(rcp.versionVector).length > 0
        ? incrementVersionVector(rcp.versionVector, actorId)
        : { [actorId]: 1 };
    const stamped: OsdReceipt = { ...rcp, versionVector: vector, updatedAt: now };
    const next = [stamped, ...list];
    this.saveOsdReceipts(next);
    emitLocalMutation('osd', [rcp.osdCode]);
  },

  updateOsdReceipt(id: string, updated: OsdReceipt): boolean {
    const list = [...this.getOsdReceipts()];
    const idx = list.findIndex((r) => r.id === id || normKey(r.osdCode) === normKey(id));
    if (idx === -1) return false;
    const now = Date.now();
    const actorId = updated.lastEditedBy || getLocalActorId();
    const currentVector = updated.versionVector || list[idx].versionVector;
    const nextVector = incrementVersionVector(currentVector, actorId);
    list[idx] = { ...updated, versionVector: nextVector, updatedAt: now };
    this.saveOsdReceipts(list);
    emitLocalMutation('osd', [updated.osdCode]);
    return true;
  },

  deleteOsdReceipt(id: string): boolean {
    const list = this.getOsdReceipts();
    const target = list.find((r) => r.id === id || normKey(r.osdCode) === normKey(id));
    const next = list.filter((r) => r.id !== id && normKey(r.osdCode) !== normKey(id));
    if (next.length === list.length && !target) return false;
    const now = Date.now();
    const tombstones = this.getTombstones();
    if (!tombstones.osd) tombstones.osd = {};
    tombstones.osd[id] = now;
    tombstones.osd[normKey(id)] = now;
    if (target) {
      tombstones.osd[target.id] = now;
      tombstones.osd[target.osdCode] = now;
      tombstones.osd[normKey(target.osdCode)] = now;
    }
    this.saveTombstones(tombstones);
    this.saveOsdReceipts(next);
    emitLocalMutation('osd', target ? [target.osdCode] : undefined, { tombstones: true });
    return true;
  },

  toggleOsdStatus(
    id: string,
    status: OsdStatus,
    resolutionNotes?: string,
    resolvedBy?: string
  ): boolean {
    const list = [...this.getOsdReceipts()];
    const idx = list.findIndex((r) => r.id === id || normKey(r.osdCode) === normKey(id));
    if (idx === -1) return false;
    const curr = list[idx];
    const nowIso = new Date().toISOString();
    const actorId = resolvedBy || getLocalActorId();
    const nextVector = incrementVersionVector(curr.versionVector, actorId);
    list[idx] = {
      ...curr,
      status,
      resolutionNotes: resolutionNotes !== undefined ? resolutionNotes : curr.resolutionNotes,
      resolvedAt: status === 'closed' ? (curr.resolvedAt || nowIso) : undefined,
      resolvedBy: status === 'closed' ? (resolvedBy || curr.resolvedBy || 'Quản lý kho') : undefined,
      versionVector: nextVector,
      updatedAt: Date.now()
    };
    this.saveOsdReceipts(list);
    emitLocalMutation('osd', [curr.osdCode]);
    return true;
  },

  applyRemoteOsdReceipts(receipts: OsdReceipt[], actorId?: string): boolean {
    if (!Array.isArray(receipts)) return false;
    const tombstones = this.getTombstones();
    const merged = mergeOsdReceiptsAdditive(
      this.getOsdReceipts(),
      receipts,
      tombstones.osd,
      actorId || getLocalActorId()
    );
    if (merged.changed) {
      this.saveOsdReceipts(merged.list);
      return true;
    }
    return false;
  },

  cacheOsdPdfAttachment(id: string, dataUrl: string): boolean {
    if (!id || !dataUrl) return false;
    const list = [...this.getOsdReceipts()];
    const idx = list.findIndex((r) => r.id === id || normKey(r.osdCode) === normKey(id));
    if (idx === -1) return false;
    const curr = list[idx];
    if (!curr.pdfAttachment) return false;
    if (curr.pdfAttachment.dataUrl === dataUrl) return false;
    list[idx] = {
      ...curr,
      pdfAttachment: {
        ...curr.pdfAttachment,
        dataUrl
      }
    };
    this.saveOsdReceipts(list);
    return true;
  },

  getLoginHistory(): LoginHistoryEntry[] {
    this.ensureInitialized();
    const list = getItem<LoginHistoryEntry[]>(STORAGE_KEYS.LOGIN_HISTORY, []);
    return Array.isArray(list) ? list : [];
  },

  appendLoginHistoryEntries(entries: LoginHistoryEntry[]): LoginHistoryEntry[] {
    if (!Array.isArray(entries) || entries.length === 0) {
      return this.getLoginHistory();
    }
    const current = this.getLoginHistory();
    const merged = mergeLoginHistoryEntries(current, entries, MAX_LOCAL_LOGIN_HISTORY);
    setItem(STORAGE_KEYS.LOGIN_HISTORY, merged);
    return merged;
  },

  replaceLoginHistory(entries: LoginHistoryEntry[]): LoginHistoryEntry[] {
    const current = this.getLoginHistory();
    const merged = mergeLoginHistoryEntries(current, entries || [], MAX_LOCAL_LOGIN_HISTORY);
    setItem(STORAGE_KEYS.LOGIN_HISTORY, merged);
    return merged;
  },

  // ==========================================================================
  // QUẢN LÝ CHỈNH SỬA PHIẾU MGMER (ADMIN OVERRIDES)
  // ==========================================================================
  getMgmerOverrides(): Record<string, MgmerOverride> {
    this.ensureInitialized();
    const map = getItem<Record<string, MgmerOverride>>(STORAGE_KEYS.MGMER_OVERRIDES, {});
    return map && typeof map === 'object' ? map : {};
  },

  saveMgmerOverride(override: MgmerOverride): MgmerOverride {
    const key = normalizePycGroupKey(override.pycGroupKey);
    const current = { ...this.getMgmerOverrides() };
    const stamped: MgmerOverride = {
      ...override,
      pycGroupKey: key,
      deleted: Boolean(override.deleted),
      updatedAt: Math.max(Number(override.updatedAt) || 0, Date.now())
    };
    current[key] = stamped;
    setItem(STORAGE_KEYS.MGMER_OVERRIDES, current);
    notifySubscribers();
    return stamped;
  },

  deleteMgmerOverride(pycGroupKey: string, editedBy = ''): MgmerOverride {
    const key = normalizePycGroupKey(pycGroupKey);
    const current = { ...this.getMgmerOverrides() };
    const existing = current[key];
    const now = Date.now();
    const tombstone: MgmerOverride = {
      pycGroupKey: key,
      mgmerCode: existing?.mgmerCode || '',
      referencePyc: existing?.referencePyc || '',
      system: existing?.system || '',
      date: existing?.date || '',
      receivingParty: existing?.receivingParty || '',
      deliveringPartyVi: existing?.deliveringPartyVi || '',
      deliveringPartyEn: existing?.deliveringPartyEn || '',
      notes: '',
      signerSubcontractor: '',
      signerConsortium: '',
      signerPtscLp: '',
      signerOwner: '',
      items: [],
      deleted: true,
      lastEditedBy: editedBy || getLocalActorId(),
      lastEditedAt: new Date(now).toISOString(),
      updatedAt: now
    };
    current[key] = tombstone;
    setItem(STORAGE_KEYS.MGMER_OVERRIDES, current);
    notifySubscribers();
    return tombstone;
  },

  applyRemoteMgmerOverrides(incoming: Record<string, MgmerOverride>): boolean {
    if (!incoming || typeof incoming !== 'object') return false;
    const current = this.getMgmerOverrides();
    const merged = mergeMgmerOverridesMap(current, incoming);
    if (merged.changed) {
      setItem(STORAGE_KEYS.MGMER_OVERRIDES, merged.map);
      notifySubscribers();
      return true;
    }
    return false;
  },

  // Reset về dữ liệu gốc (cả IndexedDB và localStorage)
  async resetToDefault(): Promise<void> {
    memoryCache.clear();
    tombstoneVersion++;
    inboundDataVersion++;
    outboundDataVersion++;
    materialsDataVersion++;
    warehousesDataVersion++;
    osdDataVersion++;
    materialsSyncDoneReceiptSig = '';
    cachedInboundVersionKey = '';
    cachedOutboundVersionKey = '';
    cachedMaterialsVersionKey = '';
    cachedWarehousesVersionKey = '';
    cachedOsdVersionKey = '';
    await idbClear();
    try {
      localStorage.removeItem(SEED_FLAG_KEY);
      Object.values(STORAGE_KEYS).forEach(k => localStorage.removeItem(k));
    } catch {
      // ignore
    }
    this.ensureInitialized();
    await this.flush();
    inventoryVersion++;
  }
};
