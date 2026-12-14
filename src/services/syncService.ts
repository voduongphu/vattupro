import { StorageService } from './storage';
import { FirestoreSyncService, type CloudSyncSnapshotState } from './firestoreSync';
import { getLastFirestoreQuotaMessage, isLikelyMobileDevice } from './firebase';
import type {
  User,
  Warehouse,
  MaterialItem,
  InboundReceipt,
  OutboundReceipt,
  TombstoneMap,
  ActiveUserSession,
  OsdReceipt,
  LoginHistoryEntry,
  LoginHistoryMethod
} from '../types/inventory';
import {
  normKey,
  normUserKey,
  resolveGoogleUserRecord,
  findMatchingUser,
  isPasswordMatch,
  isSessionHeartbeatFresh,
  computeMetaDigest,
  computeMaterialsDigest,
  computeInboundReceiptDigest,
  computeOutboundReceiptDigest,
  canonicalUserSessionKey,
  isUserAdmin
} from '../utils/additiveMerge';
import {
  createLoginHistoryEntry,
  enrichLoginHistoryEntriesWithUsers
} from '../utils/loginHistory';
import {
  compareVersionVectors,
  mergeVersionVectors,
  incrementVersionVector,
  resolveConcurrentOsd,
  type VersionVector,
  type VectorComparison
} from '../utils/versionVector';
import {
  shouldQueueReconcileDuringAuthTransition,
  shouldRunLocalBridgeAfterCloud,
  resolveEffectiveSkipLocalServer,
  shouldConnectSyncWebSocket,
  selectDirtyItemsForDeltaPush,
  shouldUpdateLastSyncTimestamp,
  evaluatePreSyncCheck,
  shouldSkipAutoCloudActivity,
  shouldAllowBackgroundCloudSync,
  determineCloudSyncToggleAction,
  createSyncTransferTracker,
  estimateUtf8ByteLength,
  mergeSyncTransferProgress,
  type SyncTransferProgress
} from '../utils/cloudSyncHelpers';
import {
  type DashboardLayoutConfig,
  applyRemoteDashboardLayout,
  getActiveDashboardPrefKey,
  isDashboardLayoutDirty,
  isDefaultDashboardLayout,
  loadDashboardLayoutForUser,
  markDashboardLayoutDirty,
  normalizeDashboardPrefKey,
  resolveDashboardPrefKey,
  setActiveDashboardPrefKey
} from '../utils/dashboardLayout';
import {
  evaluateRemoteSessionState,
  getClientSessionIssuedAtMs,
  isSameSessionAccount,
  resolveConsistentSessionKey
} from '../utils/sessionLockHelpers';

export {
  compareVersionVectors,
  mergeVersionVectors,
  incrementVersionVector,
  resolveConcurrentOsd,
  type VersionVector,
  type VectorComparison,
  type SyncTransferProgress
};

interface ManifestReceiptEntry {
  code: string;
  receiptCode?: string;
  issueCode?: string;
  id: string;
  itemCount: number;
  updatedAt: number;
  itemsReplacedAt?: number;
  digest: string;
}

interface ServerManifest {
  serverRevision: number;
  materialsRevision: number;
  materialsCount: number;
  materialsDigest: string;
  metaDigest: string;
  activeSessions?: Record<string, ActiveUserSession>;
  users: User[];
  warehouses: Warehouse[];
  tombstones: TombstoneMap;
  inboundManifest: ManifestReceiptEntry[];
  outboundManifest: ManifestReceiptEntry[];
  osd?: OsdReceipt[];
  dashboardPreferences?: Record<string, DashboardLayoutConfig>;
}

export interface SessionInvalidationInfo {
  reason: 'replaced' | 'disabled' | 'expired' | 'force_logout';
  username?: string;
  fullName?: string;
  deviceLabel?: string;
  loginAt?: string;
}

export interface UnifiedAuthSession {
  user: User;
  session: ActiveUserSession;
}

export interface LoginServerResult {
  success: boolean;
  message: string;
  redirected?: boolean;
  conflict?: boolean;
  cloudConnectedOnly?: boolean;
  needsCloudConnect?: boolean;
  activeSession?: ActiveUserSession;
  user?: User;
  replacedSession?: ActiveUserSession;
}

export interface SyncResult {
  success: boolean;
  message: string;
  redirected?: boolean;
  paused?: boolean;
  manualPaused?: boolean;
  isOffline?: boolean;
  cloudSynced?: boolean;
  localSynced?: boolean;
  quotaExceeded?: boolean;
  pulledChanges?: boolean;
  pushedChanges?: boolean;
  osdCount?: number;
  error?: string;
}

const CLIENT_ID = `cli-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const DEVICE_ID_STORAGE_KEY = 'vtp_device_id_v1';
const UNIFIED_SESSION_STORAGE_KEY = 'vtp_auth_session_v5';
const KICK_NOTICE_STORAGE_KEY = 'vtp_session_kick_notice_v1';
const STATIC_SESSIONS_STORAGE_KEY = 'vtp_static_active_sessions_v1';
const LAST_SYNC_TIMESTAMP_STORAGE_KEY = 'vtp_last_sync_timestamp_v1';
const STATIC_TTL_MS = 90_000;
const LEGACY_SESSION_KEYS = [
  'vtp_inventory_session_v3',
  'vtp_active_session_v1',
  'vtp_inventory_current_user_v2',
  'vtp_inventory_current_user'
];
const AUTH_BROADCAST_CHANNEL = 'vtp_single_session_v2';

// Mỗi gói HTTP tối đa 2.500 - 3.500 dòng (~1.1 - 1.4MB) đảm bảo không chạm giới hạn Vercel (4.5MB) & Cloud Run kể cả >100.000 dòng
const PUSH_ITEM_CHUNK_SIZE = 2500;
const PULL_MATERIAL_PAGE_SIZE = 3500;

let isStarted = false;
let isReconciling = false;
let isSpinnerActive = false;
let syncControlEpoch = 0;
let pendingReconcile = false;
let pendingRemoteReconcile = false;
let pendingForceManifestRefresh = false;
let activeReconcilePromise: Promise<{
  cloudSuccess: boolean;
  localSuccess: boolean;
  pulledChanges?: boolean;
  pushedChanges?: boolean;
  cloudQuotaExceeded?: boolean;
  error?: string;
}> | null = null;
let pushOsdInFlightPromise: Promise<{ success: boolean; error?: string }> | null = null;
let isVerifyingSession = false;
let authTransitionCount = 0;
const MAX_TRACKED_DIRTY_LOCAL_MATERIAL_CODES = 1000;
let metaDirty = false;
let materialsDirty = false;
let localReceiptsDirty = false;
const dirtyLocalMaterialCodes = new Set<string>();
let dirtyLocalMaterialCodesOverflow = false;
let localMaterialTombstonesDirty = false;
let hasCompletedInitialLocalSync = false;
let lastKnownServerRev = 0;
let lastPulledMaterialsRev = 0;
let lastKnownLocalMaterialsDigest = '';
let lastInteractionCheckMs = 0;
let lastLocalMutationTimestamp = 0;
let wsFailCount = 0;
let wsEverOpened = false;
let nextWsAllowedAtMs = 0;
let ws: WebSocket | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let sessionHeartbeatTimer: ReturnType<typeof setInterval> | null = null;
let pushDebounceTimer: ReturnType<typeof setTimeout> | null = null;
let startupRetryTimer: ReturnType<typeof setTimeout> | null = null;
let startupRetryAttempt = 0;
let authChannel: BroadcastChannel | null = null;
let lastKnownOsdRev = 0;
let pendingRedirectResumePromise: Promise<LoginServerResult | null> | null = null;
let isResumingRedirectFlag = FirestoreSyncService.hasPendingGoogleRedirect();
const redirectResumeListeners = new Set<(resuming: boolean) => void>();

function setResumingRedirectState(resuming: boolean): void {
  if (isResumingRedirectFlag === resuming) return;
  isResumingRedirectFlag = resuming;
  redirectResumeListeners.forEach((cb) => {
    try {
      cb(resuming);
    } catch {
      // ignore listener errors
    }
  });
}

function clearStartupRetryTimer(): void {
  if (startupRetryTimer) {
    clearTimeout(startupRetryTimer);
    startupRetryTimer = null;
  }
}

function finishAuthTransition(): void {
  authTransitionCount = Math.max(0, authTransitionCount - 1);
  if (authTransitionCount > 0) return;

  const hasSession = Boolean(getStoredUnifiedSession());
  if (!hasSession) {
    pendingReconcile = false;
    pendingForceManifestRefresh = false;
    return;
  }

  if (pendingReconcile || pendingForceManifestRefresh) {
    const drainForce = pendingForceManifestRefresh;
    pendingReconcile = false;
    pendingForceManifestRefresh = false;
    if (typeof navigator === 'undefined' || navigator.onLine) {
      setTimeout(() => {
        void reconcileInternal({
          trigger: 'startup',
          forceManifestRefresh: drainForce
        });
      }, 60);
    }
  }
}

function readStoredLastSyncTimestamp(): number {
  if (typeof window === 'undefined') return 0;
  try {
    const raw = window.localStorage.getItem(LAST_SYNC_TIMESTAMP_STORAGE_KEY);
    const num = Number(raw);
    return Number.isFinite(num) && num > 0 ? num : 0;
  } catch {
    return 0;
  }
}

let lastSyncTimestamp = readStoredLastSyncTimestamp();

function writeStoredLastSyncTimestamp(ts: number): void {
  const clean = Number.isFinite(ts) && ts > 0 ? Math.floor(ts) : 0;
  lastSyncTimestamp = clean;
  if (typeof window === 'undefined') return;
  try {
    if (clean > 0) {
      window.localStorage.setItem(LAST_SYNC_TIMESTAMP_STORAGE_KEY, String(clean));
    } else {
      window.localStorage.removeItem(LAST_SYNC_TIMESTAMP_STORAGE_KEY);
    }
  } catch {
    // ignore storage errors
  }
}

// Lưu thông báo đá phiên nếu xảy ra trong lúc Bootstrap trước khi AuthProvider kịp mount
let pendingInvalidation: SessionInvalidationInfo | null = null;

const syncStateListeners = new Set<(syncing: boolean) => void>();
const localTransferTracker = createSyncTransferTracker({ throttleMs: 80 });
let localSyncPhaseSeq = 0;

async function runTrackedLocalPhase<T>(phaseKey: string, fn: () => Promise<T>): Promise<T> {
  const startBytes = localTransferTracker.getTransferredBytes();
  try {
    return await fn();
  } finally {
    const actualDelta = Math.max(0, localTransferTracker.getTransferredBytes() - startBytes);
    localTransferTracker.setPhaseExpected(phaseKey, actualDelta);
  }
}

const sessionInvalidatedListeners = new Set<(info: SessionInvalidationInfo) => void>();
const networkStatusListeners = new Set<(online: boolean) => void>();
const osdUpdateListeners = new Set<(osdList: OsdReceipt[]) => void>();
let cachedNetworkOnline = typeof navigator !== 'undefined' ? navigator.onLine : true;

function notifyOsdListeners(osdList?: OsdReceipt[]): void {
  const current = osdList || StorageService.getOsdReceipts();
  for (const listener of osdUpdateListeners) {
    try {
      listener(current);
    } catch (err) {
      console.warn('OSD update listener error:', err);
    }
  }
}

function updateNetworkStatus(online: boolean): void {
  if (cachedNetworkOnline !== online) {
    cachedNetworkOnline = online;
    for (const listener of networkStatusListeners) {
      try {
        listener(online);
      } catch (err) {
        console.warn('Network status listener error:', err);
      }
    }
  }
}

function purgeLegacySessionKeys(): void {
  if (typeof window === 'undefined') return;
  for (const key of LEGACY_SESSION_KEYS) {
    try {
      sessionStorage.removeItem(key);
    } catch {
      // ignore
    }
    try {
      localStorage.removeItem(key);
    } catch {
      // ignore
    }
  }
}

function notifySyncState(syncing: boolean): void {
  if (isSpinnerActive === syncing) return;
  isSpinnerActive = syncing;
  syncStateListeners.forEach((cb) => {
    try {
      cb(syncing);
    } catch {
      // ignore
    }
  });
}

function notifySessionInvalidated(info: SessionInvalidationInfo): void {
  if (sessionInvalidatedListeners.size === 0) {
    pendingInvalidation = info;
    return;
  }
  pendingInvalidation = null;
  sessionInvalidatedListeners.forEach((cb) => {
    try {
      cb(info);
    } catch {
      // ignore
    }
  });
}

let memoryDeviceId: string | null = null;
let memoryUnifiedSession: UnifiedAuthSession | null = null;
let memoryKickNotice: SessionInvalidationInfo | null = null;
let memoryStaticSessions: Record<string, ActiveUserSession> = {};

const revokedLocalTokens = new Set<string>();
let inFlightLogoutPromise: Promise<void> | null = null;
let authAttemptEpoch = 0;
let lastCloudServerVerifyAtMs = 0;
const CLOUD_WAKE_VERIFY_MIN_INTERVAL_MS = 12_000;

function rememberRevokedLocalToken(token?: string | null): void {
  const clean = String(token || '').trim();
  if (!clean) return;
  if (revokedLocalTokens.size > 500) {
    const oldest = revokedLocalTokens.values().next().value;
    if (oldest) revokedLocalTokens.delete(oldest);
  }
  revokedLocalTokens.add(clean);
  FirestoreSyncService.markTokenRevoked(clean);
}

async function awaitPendingLogout(timeoutMs = 1800): Promise<void> {
  if (!inFlightLogoutPromise) return;
  await Promise.race([
    inFlightLogoutPromise.catch(() => {}),
    new Promise<void>((resolve) => setTimeout(resolve, timeoutMs))
  ]);
}

const APP_AUTH_COOKIE_PATTERN = /^(vtp|auth|session|token|login|user|g_state|g_csrf|firebase)/i;

function clearBrowserAuthCookiesAndArtifacts(userKeyToClear?: string): void {
  pendingInvalidation = null;
  memoryKickNotice = null;
  memoryUnifiedSession = null;

  if (typeof document !== 'undefined') {
    try {
      const rawCookies = document.cookie || '';
      const cookieNames = rawCookies
        .split(';')
        .map((part) => part.split('=')[0]?.trim() || '')
        .filter((name) => Boolean(name) && APP_AUTH_COOKIE_PATTERN.test(name));

      if (cookieNames.length > 0) {
        const paths = new Set<string>(['/']);
        if (typeof window !== 'undefined' && window.location?.pathname) {
          const segments = window.location.pathname.split('/').filter(Boolean);
          let acc = '';
          for (const seg of segments) {
            acc += `/${seg}`;
            paths.add(acc);
          }
        }
        const expired = 'Thu, 01 Jan 1970 00:00:00 GMT';
        const attrVariants = [
          '',
          '; SameSite=Lax',
          '; SameSite=None; Secure',
          '; SameSite=None; Secure; Partitioned'
        ];
        for (const name of cookieNames) {
          for (const p of paths) {
            for (const attr of attrVariants) {
              try {
                document.cookie = `${name}=; expires=${expired}; Max-Age=0; path=${p}${attr}`;
              } catch {
                // ignore cookie attribute restriction
              }
            }
          }
        }
      }
    } catch {
      // ignore document.cookie restriction in strict sandbox
    }
  }

  if (typeof window !== 'undefined') {
    const keysToPurge = [
      UNIFIED_SESSION_STORAGE_KEY,
      KICK_NOTICE_STORAGE_KEY,
      ...LEGACY_SESSION_KEYS
    ];
    for (const k of keysToPurge) {
      try {
        sessionStorage.removeItem(k);
      } catch {
        // ignore
      }
      try {
        localStorage.removeItem(k);
      } catch {
        // ignore
      }
    }

    try {
      const map = getStaticSessionsMap();
      let mutated = false;
      const nowMs = Date.now();
      const targetNorm = userKeyToClear ? normUserKey(userKeyToClear) : '';
      for (const [k, sess] of Object.entries(map)) {
        if (
          (targetNorm && normUserKey(k) === targetNorm) ||
          !sess ||
          revokedLocalTokens.has(sess.sessionToken) ||
          !isSessionHeartbeatFresh(nowMs, sess.lastSeenAt, STATIC_TTL_MS)
        ) {
          delete map[k];
          mutated = true;
        }
      }
      if (mutated) {
        memoryStaticSessions = map;
        localStorage.setItem(STATIC_SESSIONS_STORAGE_KEY, JSON.stringify(map));
      }
    } catch {
      // ignore
    }
  }
}

export function getDeviceId(): string {
  if (memoryDeviceId) return memoryDeviceId;
  let tabId: string | null = null;
  try {
    tabId = sessionStorage.getItem('__app_tab_instance_id__');
  } catch {
    // ignore
  }
  if (!tabId) {
    tabId =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? `tab-${crypto.randomUUID().slice(0, 8)}`
        : `tab-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    try {
      sessionStorage.setItem('__app_tab_instance_id__', tabId);
    } catch {
      // ignore
    }
  }

  let hardwareId: string | null = null;
  try {
    hardwareId = localStorage.getItem(DEVICE_ID_STORAGE_KEY);
  } catch {
    // ignore
  }
  if (!hardwareId) {
    hardwareId =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? `dev-${crypto.randomUUID().slice(0, 12)}`
        : `dev-${Date.now().toString(36)}`;
    try {
      localStorage.setItem(DEVICE_ID_STORAGE_KEY, hardwareId);
    } catch {
      // ignore
    }
  }

  const combined = `${hardwareId}.${tabId}`;
  memoryDeviceId = combined;
  return combined;
}

export function getDeviceLabel(): string {
  if (typeof navigator === 'undefined') return 'Thiết bị Web';
  const ua = navigator.userAgent || '';
  let browser = 'Trình duyệt';
  if (ua.includes('Edg/')) browser = 'Edge';
  else if (ua.includes('OPR/') || ua.includes('Opera')) browser = 'Opera';
  else if (ua.includes('CriOS/')) browser = 'Chrome';
  else if (ua.includes('FxiOS/')) browser = 'Firefox';
  else if (ua.includes('Chrome/')) browser = 'Chrome';
  else if (ua.includes('Firefox/')) browser = 'Firefox';
  else if (ua.includes('Safari/')) browser = 'Safari';

  let os = 'Máy tính';
  if (/iPhone/i.test(ua)) os = 'iPhone';
  else if (/iPad/i.test(ua)) os = 'iPad';
  else if (/Android/i.test(ua)) os = 'Android';
  else if (/Windows/i.test(ua)) os = 'Windows';
  else if (/Mac OS X|Macintosh/i.test(ua)) os = 'macOS';
  else if (/Linux/i.test(ua)) os = 'Linux';

  return `${browser} trên ${os}`;
}

function isValidUnifiedSession(parsed: UnifiedAuthSession | null | undefined): parsed is UnifiedAuthSession {
  return Boolean(
    parsed &&
      parsed.user &&
      parsed.user.id &&
      parsed.session &&
      parsed.session.userKey &&
      parsed.session.sessionToken &&
      !parsed.session.sessionToken.startsWith('offline-')
  );
}

function getStoredUnifiedSession(): UnifiedAuthSession | null {
  try {
    const raw = sessionStorage.getItem(UNIFIED_SESSION_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as UnifiedAuthSession;
      if (isValidUnifiedSession(parsed)) {
        memoryUnifiedSession = parsed;
        return parsed;
      }
      sessionStorage.removeItem(UNIFIED_SESSION_STORAGE_KEY);
    }
  } catch {
    // Trình duyệt Chrome chặn sessionStorage trong iframe / chế độ nghiêm ngặt -> dùng bộ nhớ RAM an toàn
  }
  return isValidUnifiedSession(memoryUnifiedSession) ? memoryUnifiedSession : null;
}

function saveStoredUnifiedSession(unified: UnifiedAuthSession): void {
  memoryUnifiedSession = unified;
  purgeLegacySessionKeys();
  try {
    sessionStorage.setItem(UNIFIED_SESSION_STORAGE_KEY, JSON.stringify(unified));
  } catch {
    // ignore when Web Storage is restricted by Chrome privacy settings
  }
}

function clearStoredUnifiedSession(): void {
  memoryUnifiedSession = null;
  purgeLegacySessionKeys();
  try {
    sessionStorage.removeItem(UNIFIED_SESSION_STORAGE_KEY);
  } catch {
    // ignore
  }
}

function savePersistedKickNotice(info: SessionInvalidationInfo): void {
  memoryKickNotice = info;
  if (typeof window === 'undefined') return;
  try {
    sessionStorage.setItem(KICK_NOTICE_STORAGE_KEY, JSON.stringify(info));
  } catch {
    // ignore
  }
}

function readPersistedKickNotice(): SessionInvalidationInfo | null {
  if (typeof window === 'undefined') return memoryKickNotice;
  try {
    const raw = sessionStorage.getItem(KICK_NOTICE_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as SessionInvalidationInfo;
      if (parsed && parsed.reason) {
        memoryKickNotice = parsed;
        return parsed;
      }
    }
  } catch {
    // ignore
  }
  return memoryKickNotice;
}

function clearPersistedKickNotice(): void {
  memoryKickNotice = null;
  if (typeof window === 'undefined') return;
  try {
    sessionStorage.removeItem(KICK_NOTICE_STORAGE_KEY);
  } catch {
    // ignore
  }
}

function triggerLocalKickOut(info: SessionInvalidationInfo): void {
  const current = getStoredUnifiedSession();
  if (current?.session.sessionToken) {
    rememberRevokedLocalToken(current.session.sessionToken);
  }
  const enriched: SessionInvalidationInfo = {
    ...info,
    username: info.username || current?.user.username,
    fullName: info.fullName || current?.user.fullName
  };
  FirestoreSyncService.watchActiveSession(null);
  clearStoredUnifiedSession();
  void FirestoreSyncService.disconnectGoogleAccount().catch(() => {});
  if (!current && sessionInvalidatedListeners.size === 0) {
    return;
  }
  savePersistedKickNotice(enriched);
  notifySessionInvalidated(enriched);
}

class ApiRouteMissingError extends Error {
  constructor(url: string, status: number) {
    super(`API route missing (${status}) on ${url}`);
    this.name = 'ApiRouteMissingError';
  }
}

function getStaticSessionsMap(): Record<string, ActiveUserSession> {
  try {
    const raw = localStorage.getItem(STATIC_SESSIONS_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        memoryStaticSessions = { ...memoryStaticSessions, ...parsed };
        return memoryStaticSessions;
      }
    }
  } catch {
    // ignore
  }
  return { ...memoryStaticSessions };
}

function saveStaticSessionEntry(userKey: string, session: ActiveUserSession | null): void {
  const map = getStaticSessionsMap();
  if (session) {
    map[userKey] = session;
  } else {
    delete map[userKey];
  }
  memoryStaticSessions = map;
  try {
    localStorage.setItem(STATIC_SESSIONS_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // ignore
  }
}


async function fetchJson<T>(
  url: string,
  init?: RequestInit & { timeoutMs?: number }
): Promise<T> {
  const { timeoutMs: customTimeoutMs, ...requestInit } = init || {};
  const headers = new Headers(requestInit.headers || {});
  let sentSessionToken = '';
  if (url.startsWith('/api/sync') && !FirestoreSyncService.isCloudConnected()) {
    const current = getStoredUnifiedSession();
    if (
      current &&
      !current.session.sessionToken.startsWith('static-') &&
      !current.session.sessionToken.startsWith('cloud.')
    ) {
      sentSessionToken = current.session.sessionToken;
      headers.set('x-auth-user-key', encodeURIComponent(current.session.userKey));
      headers.set('x-auth-session-token', sentSessionToken);
      headers.set('x-auth-device-id', encodeURIComponent(current.session.deviceId));
      headers.set('x-auth-device-label', encodeURIComponent(current.session.deviceLabel));
    }
  }

  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  let abortedByTimeout = false;
  let externalSignalListener: (() => void) | null = null;
  if (controller && requestInit.signal) {
    if (requestInit.signal.aborted) {
      controller.abort();
    } else {
      externalSignalListener = () => controller.abort();
      requestInit.signal.addEventListener('abort', externalSignalListener, { once: true });
    }
  }
  const effectiveTimeoutMs =
    typeof customTimeoutMs === 'number' && Number.isFinite(customTimeoutMs) && customTimeoutMs > 0
      ? customTimeoutMs
      : 12000;
  const timeoutTimer =
    controller &&
    setTimeout(() => {
      abortedByTimeout = true;
      controller.abort();
    }, effectiveTimeoutMs);

  let res: Response;
  try {
    res = await fetch(url, {
      cache: 'no-store',
      ...requestInit,
      signal: controller ? controller.signal : requestInit.signal,
      headers
    });
  } catch (err) {
    if (abortedByTimeout) {
      throw new Error(`Kết nối máy chủ quá thời gian chờ (${url}).`);
    }
    throw err;
  } finally {
    if (timeoutTimer) clearTimeout(timeoutTimer);
    if (init?.signal && externalSignalListener) {
      init.signal.removeEventListener('abort', externalSignalListener);
    }
  }

  const invalidatedReason = res.headers.get('X-Auth-Invalidated');
  const checkedToken = res.headers.get('X-Auth-Token-Checked') || sentSessionToken;
  const latestStored = getStoredUnifiedSession();

  // Chỉ đăng xuất nếu header lỗi phiên thuộc đúng phiên hiện đang lưu và không dùng khóa Cloud Firestore
  if (
    !FirestoreSyncService.isCloudConnected() &&
    invalidatedReason &&
    invalidatedReason !== 'missing' &&
    authTransitionCount === 0 &&
    sentSessionToken &&
    latestStored &&
    latestStored.session.sessionToken === checkedToken
  ) {
    let replacedBy: ActiveUserSession | undefined;
    const rawReplaced = res.headers.get('X-Auth-Replaced-By');
    if (rawReplaced) {
      try {
        replacedBy = JSON.parse(decodeURIComponent(rawReplaced)) as ActiveUserSession;
      } catch {
        // ignore
      }
    }
    if (invalidatedReason === 'disabled') {
      triggerLocalKickOut({ reason: 'disabled' });
    } else if (invalidatedReason === 'force_logout') {
      triggerLocalKickOut({
        reason: 'force_logout',
        deviceLabel: replacedBy?.deviceLabel,
        loginAt: replacedBy?.loginAt
      });
    } else if (invalidatedReason === 'replaced') {
      triggerLocalKickOut({
        reason: 'replaced',
        deviceLabel: replacedBy?.deviceLabel,
        loginAt: replacedBy?.loginAt
      });
    }
  }

  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  if (res.status === 404 || res.status === 405 || contentType.includes('text/html')) {
    throw new ApiRouteMissingError(url, res.status);
  }

  if (!res.ok) {
    throw new Error(`HTTP ${res.status} on ${url}`);
  }
  if (localTransferTracker.isActive() && url.startsWith('/api/sync')) {
    if (typeof requestInit.body === 'string' && requestInit.body.length > 0) {
      localTransferTracker.recordUpload(estimateUtf8ByteLength(requestInit.body));
    }
    const rawText = await res.text();
    if (rawText.length > 0) {
      localTransferTracker.recordDownload(estimateUtf8ByteLength(rawText));
    }
    return (rawText ? JSON.parse(rawText) : {}) as T;
  }
  return (await res.json()) as T;
}

function sendWsAuthCheck(): void {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  const current = getStoredUnifiedSession();
  if (
    !shouldConnectSyncWebSocket({
      hasSession: Boolean(current),
      sessionToken: current?.session.sessionToken,
      manualPaused: FirestoreSyncService.isManualPaused()
    })
  ) {
    return;
  }
  if (!current) return;
  try {
    ws.send(
      JSON.stringify({
        type: 'auth:check',
        userKey: current.session.userKey,
        sessionToken: current.session.sessionToken,
        deviceId: current.session.deviceId,
        deviceLabel: current.session.deviceLabel,
        loginAt: current.session.loginAt
      })
    );
  } catch {
    // ignore
  }
}

async function verifySessionHeartbeat(
  forceImmediate = false,
  bypassCloudThrottle = false
): Promise<void> {
  if (isVerifyingSession || authTransitionCount > 0) return;
  const current = getStoredUnifiedSession();
  if (!current) return;

  const fbUser = FirestoreSyncService.getCurrentFirebaseUser();
  const watchKey = resolveConsistentSessionKey({
    user: current.user,
    fallbackKey: current.session.userKey,
    firebaseEmail: fbUser?.email
  });
  const isCloudSession =
    FirestoreSyncService.isCloudConnected() ||
    FirestoreSyncService.hasAuthenticatedCloudUser() ||
    current.session.sessionToken.startsWith('cloud.');

  // Khi dùng Cloud Firestore: lắng nghe tức thì qua onSnapshot và kiểm tra máy chủ khi khởi tạo/quay lại ứng dụng (có giãn cách tối thiểu 12 giây)
  if (isCloudSession) {
    if (FirestoreSyncService.hasAuthenticatedCloudUser()) {
      FirestoreSyncService.watchActiveSession(watchKey);
    }
    const nowMs = Date.now();
    const shouldCheckServerNow =
      forceImmediate &&
      FirestoreSyncService.hasAuthenticatedCloudUser() &&
      (bypassCloudThrottle ||
        !FirestoreSyncService.isWatchingSession(watchKey) ||
        nowMs - lastCloudServerVerifyAtMs >= CLOUD_WAKE_VERIFY_MIN_INTERVAL_MS);
    if (!shouldCheckServerNow) {
      return;
    }

    lastCloudServerVerifyAtMs = nowMs;
    isVerifyingSession = true;
    try {
      const cloudRes = await FirestoreSyncService.verifySessionWithCloud(current.session);
      const latestLocal = getStoredUnifiedSession();
      if (
        authTransitionCount > 0 ||
        !latestLocal ||
        latestLocal.session.sessionToken !== current.session.sessionToken
      ) {
        return;
      }
      if (cloudRes.handled && !cloudRes.valid) {
        if (cloudRes.reason === 'disabled') {
          triggerLocalKickOut({ reason: 'disabled' });
        } else if (cloudRes.reason === 'force_logout') {
          triggerLocalKickOut({
            reason: 'force_logout',
            deviceLabel: cloudRes.forceLogoutBy?.deviceLabel,
            loginAt: cloudRes.forceLogoutBy?.at
          });
        } else if (cloudRes.reason === 'replaced') {
          triggerLocalKickOut({
            reason: 'replaced',
            deviceLabel: cloudRes.replacedBy?.deviceLabel,
            loginAt: cloudRes.replacedBy?.loginAt
          });
        }
      }
      return;
    } catch {
      return;
    } finally {
      isVerifyingSession = false;
    }
  }

  isVerifyingSession = true;
  try {
    const mySession = current.session;

    if (mySession.sessionToken.startsWith('static-')) {
      const staticMap = getStaticSessionsMap();
      const canonicalStaticKey = resolveConsistentSessionKey({
        user: current.user,
        fallbackKey: mySession.userKey,
        firebaseEmail: fbUser?.email
      });
      const activeStatic = staticMap[mySession.userKey] || staticMap[canonicalStaticKey];
      if (!activeStatic) {
        saveStaticSessionEntry(canonicalStaticKey, { ...mySession, userKey: canonicalStaticKey });
        return;
      }
      if (activeStatic.sessionToken !== mySession.sessionToken) {
        if (getClientSessionIssuedAtMs(activeStatic) > getClientSessionIssuedAtMs(mySession)) {
          triggerLocalKickOut({
            reason: 'replaced',
            deviceLabel: activeStatic.deviceLabel,
            loginAt: activeStatic.loginAt
          });
        } else {
          saveStaticSessionEntry(canonicalStaticKey, { ...mySession, userKey: canonicalStaticKey });
        }
        return;
      }
      saveStaticSessionEntry(canonicalStaticKey, {
        ...activeStatic,
        userKey: canonicalStaticKey,
        lastSeenAt: Date.now()
      });
      return;
    }

    const res = await fetchJson<{
      valid: boolean;
      reason?: 'replaced' | 'disabled' | 'expired' | 'force_logout' | 'missing';
      session?: ActiveUserSession;
      replacedBy?: ActiveUserSession;
      forceLogoutBy?: { deviceLabel?: string; at?: string };
    }>('/api/auth/verify-session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        userId: mySession.userId,
        username: mySession.username,
        userKey: mySession.userKey,
        sessionToken: mySession.sessionToken,
        deviceId: mySession.deviceId,
        deviceLabel: mySession.deviceLabel,
        loginAt: mySession.loginAt
      })
    });

    const latestLocal = getStoredUnifiedSession();
    if (
      authTransitionCount > 0 ||
      !latestLocal ||
      latestLocal.session.sessionToken !== mySession.sessionToken
    ) {
      return;
    }

    if (!res.valid) {
      if (res.reason === 'disabled') {
        triggerLocalKickOut({ reason: 'disabled' });
      } else if (res.reason === 'force_logout') {
        triggerLocalKickOut({
          reason: 'force_logout',
          deviceLabel: res.forceLogoutBy?.deviceLabel,
          loginAt: res.forceLogoutBy?.at
        });
      } else if (res.reason === 'replaced') {
        triggerLocalKickOut({
          reason: 'replaced',
          deviceLabel: res.replacedBy?.deviceLabel,
          loginAt: res.replacedBy?.loginAt
        });
      } else if (res.reason === 'expired') {
        triggerLocalKickOut({ reason: 'expired' });
      }
      // Bỏ qua reason === 'missing' (do Serverless Lambda mới khởi tạo trên Vercel chưa có bộ nhớ tạm)
      return;
    }

    if (res.session && res.session.issuedAtMs && !latestLocal.session.issuedAtMs) {
      saveStoredUnifiedSession({
        user: latestLocal.user,
        session: {
          ...latestLocal.session,
          issuedAtMs: res.session.issuedAtMs
        }
      });
    }
  } catch {
    // Tạm thời bỏ qua lỗi mạng chập chờn, sẽ kiểm tra lại ở nhịp kế tiếp
  } finally {
    isVerifyingSession = false;
  }
}

function inspectManifestActiveSessions(
  activeSessions?: Record<string, ActiveUserSession>,
  manifestUsers?: User[]
): boolean {
  if (authTransitionCount > 0) return true;
  const current = getStoredUnifiedSession();
  if (!current) return true;

  const mySession = current.session;
  const myIssuedAt = getClientSessionIssuedAtMs(mySession);
  const myCanonical = canonicalUserSessionKey(current.user) || normUserKey(mySession.userKey);
  const remote =
    activeSessions?.[mySession.userKey] ||
    activeSessions?.[myCanonical] ||
    (current.user?.username ? activeSessions?.[normUserKey(current.user.username)] : undefined);

  let matchedUser: User | undefined;
  if (Array.isArray(manifestUsers)) {
    matchedUser = manifestUsers.find(
      (u) => normUserKey(u.username) === normUserKey(mySession.userKey) || u.id === mySession.userId
    );
    if (matchedUser && !matchedUser.isActive) {
      triggerLocalKickOut({ reason: 'disabled' });
      return false;
    }
  }

  // Khi đang kết nối Google Cloud Firestore, Firestore là nguồn sự thật duy nhất về phiên.
  // Tránh việc manifest cũ từ máy chủ nội bộ /api/sync can thiệp gây đăng xuất sai.
  if (FirestoreSyncService.isCloudConnected()) {
    return true;
  }

  // Nếu cùng đúng mã phiên hiện tại hoặc không có remote session -> giữ nguyên phiên hợp lệ
  if (!remote || remote.sessionToken === mySession.sessionToken || revokedLocalTokens.has(remote.sessionToken)) {
    return true;
  }

  const remoteIssuedAt = getClientSessionIssuedAtMs(remote);

  // CHỈ ngắt phiên nếu thiết bị khác phát hành phiên MỚI HƠN phiên này!
  // Tuyệt đối không để phiên cũ trên máy tính đá văng phiên mới vừa đăng nhập trên điện thoại!
  if (
    remote.deviceId &&
    remote.deviceId !== mySession.deviceId &&
    remoteIssuedAt > myIssuedAt
  ) {
    triggerLocalKickOut({
      reason: 'replaced',
      deviceLabel: remote.deviceLabel,
      loginAt: remote.loginAt
    });
    return false;
  }

  // Nếu phiên của thiết bị này MỚI HƠN hoặc BẰNG phiên từ server (vd máy tính chưa dọn dẹp kịp) -> bảo toàn phiên này!
  if (myIssuedAt >= remoteIssuedAt) {
    return true;
  }

  if (matchedUser) {
    const revokedAt = Number(matchedUser.sessionRevokedAt) || 0;
    if (revokedAt > 0 && myIssuedAt > 0 && myIssuedAt <= revokedAt) {
      if (remote && remoteIssuedAt > myIssuedAt) {
        triggerLocalKickOut({
          reason: 'replaced',
          deviceLabel: remote.deviceLabel,
          loginAt: remote.loginAt
        });
      } else {
        triggerLocalKickOut({ reason: 'force_logout' });
      }
      return false;
    }
  }

  return true;
  return false;
}

async function pullMissingReceipts(type: 'inbound' | 'outbound', codesToPull: string[]): Promise<void> {
  let queue = [...codesToPull];

  while (queue.length > 0) {
    const batchCodes = queue.slice(0, 80);
    const remainingAfterBatch = queue.slice(80);

    const resp = await fetchJson<{
      receipts: Array<InboundReceipt | OutboundReceipt>;
      remainingLargeCodes: Array<{ code: string; nextOffset: number; totalItems: number }>;
      unprocessedCodes: string[];
    }>('/api/sync/receipts-batch-pull', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type, codes: batchCodes })
    });

    if (resp.receipts && resp.receipts.length > 0) {
      if (type === 'inbound') {
        StorageService.applyRemoteInboundReceipts(resp.receipts as InboundReceipt[]);
      } else {
        StorageService.applyRemoteOutboundReceipts(resp.receipts as OutboundReceipt[]);
      }
    }

    if (resp.remainingLargeCodes && resp.remainingLargeCodes.length > 0) {
      for (const large of resp.remainingLargeCodes) {
        let offset = large.nextOffset;
        let hasMore = offset < large.totalItems;
        while (hasMore) {
          const chunkResp = await fetchJson<{
            receipt: InboundReceipt | OutboundReceipt;
            nextOffset: number;
            totalItems: number;
            hasMore: boolean;
          }>(`/api/sync/receipt-chunk?type=${type}&code=${encodeURIComponent(large.code)}&offset=${offset}&limit=5000`);

          if (type === 'inbound') {
            StorageService.applyRemoteInboundReceipts([chunkResp.receipt as InboundReceipt]);
          } else {
            StorageService.applyRemoteOutboundReceipts([chunkResp.receipt as OutboundReceipt]);
          }
          offset = chunkResp.nextOffset;
          hasMore = chunkResp.hasMore;
        }
      }
    }

    queue = [...(resp.unprocessedCodes || []), ...remainingAfterBatch];
  }
}

async function pushReceiptsChunked(
  type: 'inbound' | 'outbound',
  receiptsToPush: Array<InboundReceipt | OutboundReceipt>
): Promise<void> {
  if (receiptsToPush.length === 0) return;

  const batches: Array<Array<InboundReceipt | OutboundReceipt>> = [];
  let currentBatch: Array<InboundReceipt | OutboundReceipt> = [];
  let currentItemCount = 0;

  for (let i = 0; i < receiptsToPush.length; i++) {
    const rcp = receiptsToPush[i];
    const items = rcp.items || [];

    if (items.length <= PUSH_ITEM_CHUNK_SIZE) {
      if (currentItemCount > 0 && currentItemCount + items.length > PUSH_ITEM_CHUNK_SIZE) {
        batches.push(currentBatch);
        currentBatch = [];
        currentItemCount = 0;
      }
      currentBatch.push(rcp);
      currentItemCount += items.length;
    } else {
      if (currentBatch.length > 0) {
        batches.push(currentBatch);
        currentBatch = [];
        currentItemCount = 0;
      }
      for (let start = 0; start < items.length; start += PUSH_ITEM_CHUNK_SIZE) {
        const slice = items.slice(start, start + PUSH_ITEM_CHUNK_SIZE);
        batches.push([{ ...rcp, items: slice } as InboundReceipt | OutboundReceipt]);
      }
    }
  }

  if (currentBatch.length > 0) {
    batches.push(currentBatch);
  }

  for (let b = 0; b < batches.length; b++) {
    const isLast = b === batches.length - 1;
    const res = await fetchJson<{ serverRevision: number }>('/api/sync/receipts-push', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        clientId: CLIENT_ID,
        type,
        receipts: batches[b],
        suppressBroadcast: !isLast
      })
    });
    if (res.serverRevision) {
      lastKnownServerRev = Math.max(lastKnownServerRev, res.serverRevision);
    }
  }
}

async function pullAllMaterials(): Promise<void> {
  let offset = 0;
  let hasMore = true;
  let latestRev = lastPulledMaterialsRev;
  let latestDigest = lastKnownLocalMaterialsDigest;

  while (hasMore) {
    const page = await fetchJson<{
      items: MaterialItem[];
      total: number;
      hasMore: boolean;
      materialsRevision: number;
      materialsDigest?: string;
    }>(`/api/sync/materials?offset=${offset}&limit=${PULL_MATERIAL_PAGE_SIZE}`);

    if (page.items && page.items.length > 0) {
      StorageService.applyRemoteMaterials(page.items);
      offset += page.items.length;
    } else {
      break;
    }
    latestRev = page.materialsRevision;
    if (page.materialsDigest) {
      latestDigest = page.materialsDigest;
    }
    hasMore = page.hasMore;
  }

  lastPulledMaterialsRev = latestRev;
  if (latestDigest) {
    lastKnownLocalMaterialsDigest = latestDigest;
  }
}

async function pushAllMaterialsChunked(
  serverMaterialsCount = 0,
  preselectedItems?: MaterialItem[]
): Promise<void> {
  const allMats = StorageService.getMaterials();
  const tombstones = StorageService.getTombstones();
  const hasMatTombstones = Object.keys(tombstones.materials).length > 0;
  const itemsToPush =
    preselectedItems ||
    selectDirtyItemsForDeltaPush({
      items: allMats,
      dirtyCodes: dirtyLocalMaterialCodes,
      overflow: dirtyLocalMaterialCodesOverflow,
      hasCompletedInitialLocalSync,
      serverItemsCount: serverMaterialsCount,
      hasTombstoneChanges: localMaterialTombstonesDirty,
      normalizeCode: normKey
    }).itemsToPush;

  if (itemsToPush.length === 0 && !hasMatTombstones) {
    materialsDirty = false;
    dirtyLocalMaterialCodes.clear();
    dirtyLocalMaterialCodesOverflow = false;
    localMaterialTombstonesDirty = false;
    return;
  }

  if (itemsToPush.length === 0) {
    const res = await fetchJson<{
      materialsRevision: number;
      materialsDigest?: string;
      serverRevision: number;
    }>('/api/sync/materials', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        clientId: CLIENT_ID,
        items: [],
        tombstones: tombstones.materials,
        suppressBroadcast: false
      })
    });
    lastPulledMaterialsRev = res.materialsRevision;
    if (res.materialsDigest) lastKnownLocalMaterialsDigest = res.materialsDigest;
    lastKnownServerRev = Math.max(lastKnownServerRev, res.serverRevision);
    materialsDirty = false;
    dirtyLocalMaterialCodes.clear();
    dirtyLocalMaterialCodesOverflow = false;
    localMaterialTombstonesDirty = false;
    return;
  }

  const totalChunks = Math.ceil(itemsToPush.length / PUSH_ITEM_CHUNK_SIZE);
  for (let c = 0; c < totalChunks; c++) {
    const slice = itemsToPush.slice(c * PUSH_ITEM_CHUNK_SIZE, (c + 1) * PUSH_ITEM_CHUNK_SIZE);
    const isLast = c === totalChunks - 1;
    const res = await fetchJson<{
      materialsRevision: number;
      materialsDigest?: string;
      serverRevision: number;
    }>('/api/sync/materials', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        clientId: CLIENT_ID,
        items: slice,
        tombstones: c === 0 && (localMaterialTombstonesDirty || !hasCompletedInitialLocalSync) ? tombstones.materials : undefined,
        suppressBroadcast: !isLast
      })
    });
    lastPulledMaterialsRev = res.materialsRevision;
    if (res.materialsDigest) lastKnownLocalMaterialsDigest = res.materialsDigest;
    lastKnownServerRev = Math.max(lastKnownServerRev, res.serverRevision);
  }
  materialsDirty = false;
  dirtyLocalMaterialCodes.clear();
  dirtyLocalMaterialCodesOverflow = false;
  localMaterialTombstonesDirty = false;
}

async function reconcileLocalServerOnly(options?: {
  onWorkDetected?: () => void;
}): Promise<boolean> {
  let pulledChanges = false;
  const passPrefix = `loc${++localSyncPhaseSeq}`;
  const tokenBeforeManifest = getStoredUnifiedSession()?.session.sessionToken || '';
  localTransferTracker.setPhaseExpected(`${passPrefix}_manifest`, 2048);
  const manifest = await runTrackedLocalPhase(`${passPrefix}_manifest`, () =>
    fetchJson<ServerManifest>(`/api/sync/manifest?t=${Date.now()}`)
  );

  if (
    authTransitionCount === 0 &&
    !FirestoreSyncService.isCloudConnected() &&
    (getStoredUnifiedSession()?.session.sessionToken || '') === tokenBeforeManifest
  ) {
    inspectManifestActiveSessions(manifest.activeSessions, manifest.users);
  }

  StorageService.applyRemoteMeta({
    users: manifest.users,
    warehouses: manifest.warehouses,
    tombstones: manifest.tombstones
  });
  if (Array.isArray(manifest.osd)) {
    const osdChanged = StorageService.applyRemoteOsdReceipts(manifest.osd);
    if (osdChanged) {
      pulledChanges = true;
      notifyOsdListeners(StorageService.getOsdReceipts());
    }
    lastKnownOsdRev = Math.max(lastKnownOsdRev, Number((manifest as any).osdRevision) || 0);
    if (osdChanged && !FirestoreSyncService.isCloudConnected() && FirestoreSyncService.hasAuthenticatedCloudUser()) {
      void FirestoreSyncService.pushOsdRealtimeToCloud().catch(() => {});
    }
  }

  if (manifest.dashboardPreferences && typeof manifest.dashboardPreferences === 'object') {
    const activePrefKey = getActiveDashboardPrefKey();
    const targetKeys = new Set<string>();
    if (activePrefKey && activePrefKey !== 'default') targetKeys.add(activePrefKey);
    const currentSessUser = getStoredUnifiedSession()?.user;
    if (currentSessUser) targetKeys.add(resolveDashboardPrefKey(currentSessUser));

    targetKeys.forEach((prefKey) => {
      const remotePref = manifest.dashboardPreferences?.[prefKey];
      if (remotePref) {
        const res = applyRemoteDashboardLayout(prefKey, remotePref);
        if (res.changed) pulledChanges = true;
      }
    });
  }

  const activePrefKeyForDirty = getActiveDashboardPrefKey();
  const hasDirtyLocalPref =
    activePrefKeyForDirty !== 'default' && isDashboardLayoutDirty(activePrefKeyForDirty);

  // Fast-path: Nếu revision máy chủ không đổi và cục bộ không phát sinh thay đổi mới -> bỏ qua toàn bộ vòng lặp băm O(N)
  if (
    hasCompletedInitialLocalSync &&
    manifest.serverRevision === lastKnownServerRev &&
    !metaDirty &&
    !hasDirtyLocalPref &&
    !materialsDirty &&
    !localReceiptsDirty
  ) {
    return pulledChanges;
  }

  const localUsers = StorageService.getUsers();
  const localWhs = StorageService.getWarehouses();
  const localTombstones = StorageService.getTombstones();
  computeMetaDigest(localUsers, localWhs, localTombstones, StorageService.getOsdReceipts());

  let metaBodyStr: string | null = null;
  if (metaDirty || hasDirtyLocalPref) {
    const localPrefPayload: Record<string, DashboardLayoutConfig> | undefined =
      hasDirtyLocalPref
        ? {
            [activePrefKeyForDirty]: loadDashboardLayoutForUser(
              getStoredUnifiedSession()?.user || { id: '', username: activePrefKeyForDirty }
            ).config
          }
        : undefined;
    metaBodyStr = JSON.stringify({
      clientId: CLIENT_ID,
      users: localUsers,
      warehouses: localWhs,
      tombstones: localTombstones,
      osd: StorageService.getOsdReceipts(),
      dashboardPreferences: localPrefPayload
    });
    localTransferTracker.setPhaseExpected(
      `${passPrefix}_meta`,
      Math.max(512, estimateUtf8ByteLength(metaBodyStr) * 2)
    );
  }

  const localInbounds = StorageService.getInboundReceipts();
  const localInMap = new Map<string, InboundReceipt>();
  for (let i = 0; i < localInbounds.length; i++) {
    localInMap.set(normKey(localInbounds[i].receiptCode || localInbounds[i].id), localInbounds[i]);
  }

  const inboundCodesToPull: string[] = [];
  const serverInMap = new Map<string, ManifestReceiptEntry>();
  let inboundPullItemEstimate = 0;
  for (let i = 0; i < manifest.inboundManifest.length; i++) {
    const entry = manifest.inboundManifest[i];
    serverInMap.set(entry.code, entry);
    const localRcp = localInMap.get(entry.code);
    const localRep = Number(localRcp?.itemsReplacedAt) || 0;
    const srvRep = Number(entry.itemsReplacedAt) || 0;
    if (!localRcp) {
      inboundCodesToPull.push(entry.code);
      inboundPullItemEstimate += Math.max(1, Number(entry.itemCount) || 1);
    } else if (localRep > srvRep) {
      continue;
    } else if (
      srvRep > localRep ||
      localRcp.items.length < entry.itemCount ||
      computeInboundReceiptDigest(localRcp) !== entry.digest
    ) {
      inboundCodesToPull.push(entry.code);
      inboundPullItemEstimate += Math.max(1, Number(entry.itemCount) || 1);
    }
  }
  if (inboundCodesToPull.length > 0) {
    localTransferTracker.setPhaseExpected(
      `${passPrefix}_in_pull`,
      Math.max(512, inboundPullItemEstimate * 260 + inboundCodesToPull.length * 160)
    );
  }

  const localOutbounds = StorageService.getOutboundReceipts();
  const localOutMap = new Map<string, OutboundReceipt>();
  for (let i = 0; i < localOutbounds.length; i++) {
    localOutMap.set(normKey(localOutbounds[i].issueCode || localOutbounds[i].id), localOutbounds[i]);
  }

  const outboundCodesToPull: string[] = [];
  const serverOutMap = new Map<string, ManifestReceiptEntry>();
  let outboundPullItemEstimate = 0;
  for (let i = 0; i < manifest.outboundManifest.length; i++) {
    const entry = manifest.outboundManifest[i];
    serverOutMap.set(entry.code, entry);
    const localRcp = localOutMap.get(entry.code);
    const localRep = Number(localRcp?.itemsReplacedAt) || 0;
    const srvRep = Number(entry.itemsReplacedAt) || 0;
    if (!localRcp) {
      outboundCodesToPull.push(entry.code);
      outboundPullItemEstimate += Math.max(1, Number(entry.itemCount) || 1);
    } else if (localRep > srvRep) {
      continue;
    } else if (
      srvRep > localRep ||
      localRcp.items.length < entry.itemCount ||
      computeOutboundReceiptDigest(localRcp) !== entry.digest
    ) {
      outboundCodesToPull.push(entry.code);
      outboundPullItemEstimate += Math.max(1, Number(entry.itemCount) || 1);
    }
  }
  if (outboundCodesToPull.length > 0) {
    localTransferTracker.setPhaseExpected(
      `${passPrefix}_out_pull`,
      Math.max(512, outboundPullItemEstimate * 260 + outboundCodesToPull.length * 160)
    );
  }

  const currentMatsSnapshot = StorageService.getMaterials();
  const prePullMatDigestSnapshot = computeMaterialsDigest(currentMatsSnapshot);
  const remoteMaterialsChanged =
    !hasCompletedInitialLocalSync ||
    !lastKnownLocalMaterialsDigest ||
    manifest.materialsDigest !== lastKnownLocalMaterialsDigest;
  const willPullMaterials =
    manifest.materialsCount > 0 &&
    (currentMatsSnapshot.length === 0 ||
      (remoteMaterialsChanged && prePullMatDigestSnapshot !== manifest.materialsDigest));
  if (willPullMaterials) {
    localTransferTracker.setPhaseExpected(
      `${passPrefix}_mat_pull`,
      Math.max(512, manifest.materialsCount * 240)
    );
  }
  const matPushPlan = materialsDirty
    ? selectDirtyItemsForDeltaPush({
        items: currentMatsSnapshot,
        dirtyCodes: dirtyLocalMaterialCodes,
        overflow: dirtyLocalMaterialCodesOverflow,
        hasCompletedInitialLocalSync,
        serverItemsCount: manifest.materialsCount,
        hasTombstoneChanges: localMaterialTombstonesDirty,
        normalizeCode: normKey
      })
    : null;
  if (materialsDirty && matPushPlan) {
    localTransferTracker.setPhaseExpected(
      `${passPrefix}_mat_push`,
      Math.max(512, matPushPlan.itemsToPush.length * 240)
    );
  }

  if (metaBodyStr !== null) {
    options?.onWorkDetected?.();
    const metaRes = await runTrackedLocalPhase(`${passPrefix}_meta`, () =>
      fetchJson<{
        serverRevision: number;
        users: User[];
        warehouses: Warehouse[];
        tombstones: TombstoneMap;
        osd?: OsdReceipt[];
        dashboardPreferences?: Record<string, DashboardLayoutConfig>;
      }>('/api/sync/meta', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: metaBodyStr!
      })
    );
    StorageService.applyRemoteMeta({
      users: metaRes.users,
      warehouses: metaRes.warehouses,
      tombstones: metaRes.tombstones
    });
    if (Array.isArray(metaRes.osd) && metaRes.osd.length > 0) {
      StorageService.applyRemoteOsdReceipts(metaRes.osd);
    }
    if (metaRes.dashboardPreferences && activePrefKeyForDirty !== 'default') {
      const mergedPref = metaRes.dashboardPreferences[activePrefKeyForDirty];
      if (mergedPref) {
        applyRemoteDashboardLayout(activePrefKeyForDirty, mergedPref);
      } else if (hasDirtyLocalPref) {
        markDashboardLayoutDirty(activePrefKeyForDirty, false);
      }
    }
    metaDirty = false;
    lastKnownServerRev = Math.max(lastKnownServerRev, metaRes.serverRevision);
  }

  if (inboundCodesToPull.length > 0) {
    options?.onWorkDetected?.();
    await runTrackedLocalPhase(`${passPrefix}_in_pull`, () =>
      pullMissingReceipts('inbound', inboundCodesToPull)
    );
    pulledChanges = true;
  }

  if (outboundCodesToPull.length > 0) {
    options?.onWorkDetected?.();
    await runTrackedLocalPhase(`${passPrefix}_out_pull`, () =>
      pullMissingReceipts('outbound', outboundCodesToPull)
    );
    pulledChanges = true;
  }

  localReceiptsDirty = false;

  const refreshedInbounds = StorageService.getInboundReceipts();
  const inboundsToPush: InboundReceipt[] = [];
  for (let i = 0; i < refreshedInbounds.length; i++) {
    const rcp = refreshedInbounds[i];
    const code = normKey(rcp.receiptCode || rcp.id);
    const srv = serverInMap.get(code);
    const localRep = Number(rcp.itemsReplacedAt) || 0;
    const srvRep = Number(srv?.itemsReplacedAt) || 0;
    if (
      !srv ||
      localRep > srvRep ||
      (localRep === srvRep && rcp.items.length > srv.itemCount) ||
      computeInboundReceiptDigest(rcp) !== srv.digest
    ) {
      inboundsToPush.push(rcp);
    }
  }

  const refreshedOutbounds = StorageService.getOutboundReceipts();
  const outboundsToPush: OutboundReceipt[] = [];
  for (let i = 0; i < refreshedOutbounds.length; i++) {
    const rcp = refreshedOutbounds[i];
    const code = normKey(rcp.issueCode || rcp.id);
    const srv = serverOutMap.get(code);
    const localRep = Number(rcp.itemsReplacedAt) || 0;
    const srvRep = Number(srv?.itemsReplacedAt) || 0;
    if (
      !srv ||
      localRep > srvRep ||
      (localRep === srvRep && rcp.items.length > srv.itemCount) ||
      computeOutboundReceiptDigest(rcp) !== srv.digest
    ) {
      outboundsToPush.push(rcp);
    }
  }

  if (inboundsToPush.length > 0) {
    const estInPush = inboundsToPush.reduce(
      (sum, r) => sum + 280 + (r.items?.length || 0) * 240,
      0
    );
    localTransferTracker.setPhaseExpected(`${passPrefix}_in_push`, Math.max(512, estInPush));
  }
  if (outboundsToPush.length > 0) {
    const estOutPush = outboundsToPush.reduce(
      (sum, r) => sum + 280 + (r.items?.length || 0) * 240,
      0
    );
    localTransferTracker.setPhaseExpected(`${passPrefix}_out_push`, Math.max(512, estOutPush));
  }

  if (inboundsToPush.length > 0) {
    options?.onWorkDetected?.();
    await runTrackedLocalPhase(`${passPrefix}_in_push`, () =>
      pushReceiptsChunked('inbound', inboundsToPush)
    );
  }

  if (outboundsToPush.length > 0) {
    options?.onWorkDetected?.();
    await runTrackedLocalPhase(`${passPrefix}_out_push`, () =>
      pushReceiptsChunked('outbound', outboundsToPush)
    );
  }

  const currentMats = StorageService.getMaterials();
  const prePullMatDigest = computeMaterialsDigest(currentMats);
  if (
    manifest.materialsCount > 0 &&
    (currentMats.length === 0 ||
      (remoteMaterialsChanged && prePullMatDigest !== manifest.materialsDigest))
  ) {
    options?.onWorkDetected?.();
    await runTrackedLocalPhase(`${passPrefix}_mat_pull`, () => pullAllMaterials());
    pulledChanges = true;
  } else if (manifest.materialsDigest) {
    lastKnownLocalMaterialsDigest = manifest.materialsDigest;
  }

  if (materialsDirty) {
    options?.onWorkDetected?.();
    await runTrackedLocalPhase(`${passPrefix}_mat_push`, () =>
      pushAllMaterialsChunked(manifest.materialsCount)
    );
    materialsDirty = false;
  }

  lastKnownServerRev = Math.max(lastKnownServerRev, manifest.serverRevision);
  hasCompletedInitialLocalSync = true;
  return pulledChanges;
}

async function reconcileInternal(options?: {
  forceManifestRefresh?: boolean;
  skipLocalServer?: boolean;
  trigger?: 'mutation' | 'remote' | 'startup' | 'manual';
  followUpDepth?: number;
}): Promise<{
  cloudSuccess: boolean;
  localSuccess: boolean;
  pulledChanges?: boolean;
  pushedChanges?: boolean;
  cloudQuotaExceeded?: boolean;
  error?: string;
}> {
  if (pushDebounceTimer) {
    clearTimeout(pushDebounceTimer);
    pushDebounceTimer = null;
  }

  if (
    shouldSkipAutoCloudActivity({
      connectionPaused: FirestoreSyncService.isManualPaused(),
      isManualTrigger: options?.trigger === 'manual'
    })
  ) {
    clearStartupRetryTimer();
    pendingReconcile = false;
    pendingRemoteReconcile = false;
    pendingForceManifestRefresh = false;
    return {
      cloudSuccess: false,
      localSuccess: false,
      error: FirestoreSyncService.getState().errorMessage || undefined
    };
  }

  // Chỉ chạy đồng bộ khi người dùng đã có phiên đăng nhập hợp lệ và không đang trong thao tác đăng nhập
  if (
    !shouldAllowBackgroundCloudSync({
      hasUnifiedSession: Boolean(getStoredUnifiedSession()),
      connectionPaused: FirestoreSyncService.isManualPaused(),
      isManualTrigger: options?.trigger === 'manual',
      isInteractiveAuth: authTransitionCount > 0
    })
  ) {
    if (authTransitionCount > 0 && shouldQueueReconcileDuringAuthTransition(options)) {
      pendingReconcile = true;
      if (options?.forceManifestRefresh) pendingForceManifestRefresh = true;
    }
    return {
      cloudSuccess: false,
      localSuccess: false,
      error:
        authTransitionCount > 0
          ? 'Đang hoàn tất xác thực đăng nhập, vui lòng thử lại sau giây lát.'
          : 'Chưa đăng nhập phiên làm việc.'
    };
  }

  if (isReconciling && activeReconcilePromise) {
    const isStrongTrigger =
      Boolean(options?.forceManifestRefresh) ||
      options?.trigger === 'mutation' ||
      metaDirty ||
      materialsDirty ||
      localReceiptsDirty;
    if (isStrongTrigger) {
      pendingReconcile = true;
      if (options?.forceManifestRefresh) pendingForceManifestRefresh = true;
    } else if (options?.trigger === 'remote') {
      pendingRemoteReconcile = true;
    }
    return await activeReconcilePromise;
  }

  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    updateNetworkStatus(false);
    return {
      cloudSuccess: false,
      localSuccess: false,
      error: 'Thiết bị đang ngoại tuyến (Mất kết nối mạng)'
    };
  }

  if (!StorageService.isHydratedReady()) {
    await StorageService.init();
  }

  // Trên điện thoại, Firebase Auth IndexedDB thường mất 200-1000ms mới khôi phục xong sau khi mở app.
  // Chờ Auth sẵn sàng trước khi quyết định isCloudActive để tránh rớt về fallback cục bộ hoặc bỏ lỡ đám mây.
  const bootSess = getStoredUnifiedSession();
  if (
    (options?.trigger === 'startup' || options?.trigger === 'manual') &&
    (!FirestoreSyncService.getState().authReady || Boolean(bootSess?.session.sessionToken.startsWith('cloud.'))) &&
    !FirestoreSyncService.isCloudConnected() &&
    !FirestoreSyncService.isConnectionPaused()
  ) {
    await FirestoreSyncService.ensureReadyForAuth(isLikelyMobileDevice() ? 8000 : 5000);
  }

  if (authTransitionCount > 0) {
    if (shouldQueueReconcileDuringAuthTransition(options)) {
      pendingReconcile = true;
      if (options?.forceManifestRefresh) pendingForceManifestRefresh = true;
    }
    return {
      cloudSuccess: false,
      localSuccess: false,
      error: 'Đang hoàn tất xác thực đăng nhập, vui lòng thử lại sau giây lát.'
    };
  }

  if (isReconciling && activeReconcilePromise) {
    const isStrongTrigger =
      Boolean(options?.forceManifestRefresh) ||
      options?.trigger === 'mutation' ||
      metaDirty ||
      materialsDirty ||
      localReceiptsDirty;
    if (isStrongTrigger) {
      pendingReconcile = true;
      if (options?.forceManifestRefresh) pendingForceManifestRefresh = true;
    } else if (options?.trigger === 'remote') {
      pendingRemoteReconcile = true;
    }
    return await activeReconcilePromise;
  }

  // Bước kiểm tra lastSyncTimestamp trước khi bắt đầu chu kỳ đồng bộ:
  // Chỉ kích hoạt trạng thái quay vòng tải khi thực sự có thay đổi cục bộ hoặc dữ liệu mới từ máy chủ
  const hasLocalDirtyFlags =
    metaDirty ||
    materialsDirty ||
    localReceiptsDirty ||
    FirestoreSyncService.hasPendingLocalChanges();
  const remoteUpdatedAtMs = FirestoreSyncService.getLatestRemoteUpdatedAtMs();
  const hasRemoteManifestChanges = FirestoreSyncService.hasUnappliedRemoteChanges();
  const isCloudPaused = FirestoreSyncService.isConnectionPaused();
  const isCloudHealthy =
    !isCloudPaused &&
    (FirestoreSyncService.isCloudConnected() || FirestoreSyncService.hasAuthenticatedCloudUser());
  const effectiveSkipLocalServer = resolveEffectiveSkipLocalServer({
    explicitSkipLocalServer: options?.skipLocalServer,
    isCloudActive: isCloudHealthy,
    sessionToken: bootSess?.session.sessionToken,
    cloudPaused: isCloudPaused
  });

  const preCheck = evaluatePreSyncCheck({
    lastSyncTimestamp,
    lastLocalMutationTimestamp,
    hasLocalDirtyFlags,
    hasRemoteManifestChanges,
    remoteUpdatedAtMs,
    forceCheckRemote:
      Boolean(options?.forceManifestRefresh) ||
      options?.trigger === 'manual' ||
      options?.trigger === 'startup' ||
      options?.trigger === 'remote' ||
      !isCloudHealthy ||
      !FirestoreSyncService.isRealtimeWorkspaceAttached()
  });

  if (!preCheck.shouldProceedWithSync) {
    return {
      cloudSuccess: isCloudHealthy,
      localSuccess: false,
      pulledChanges: false,
      pushedChanges: false
    };
  }

  clearStartupRetryTimer();
  pendingReconcile = false;
  pendingRemoteReconcile = false;
  pendingForceManifestRefresh = false;
  isReconciling = true;
  const mySyncControlEpoch = syncControlEpoch;
  let spinnerActivated = false;
  const activateSpinner = () => {
    if (mySyncControlEpoch !== syncControlEpoch || FirestoreSyncService.isManualPaused()) {
      return;
    }
    if (!spinnerActivated) {
      spinnerActivated = true;
      notifySyncState(true);
    }
  };
  if (preCheck.shouldSpinImmediately) {
    activateSpinner();
  }

  let runPromise: typeof activeReconcilePromise = null;
  runPromise = (async () => {
    FirestoreSyncService.resetTransferProgressIfIdle();
    localTransferTracker.begin();
    let cloudSuccess = false;
    let localSuccess = false;
    let pulledChanges = false;
    let pushedChanges = false;
    let cloudQuotaExceeded = false;
    let syncError: string | undefined;
    const passStartedAt = Date.now();

    try {
      // Đảm bảo xả sạch hàng đợi ghi đĩa cục bộ IndexedDB trước khi đọc và đẩy dữ liệu
      await StorageService.flush();

      // 1. Ưu tiên đồng bộ 2 chiều thời gian thực qua Cloud Firestore khi Cloud không bị tạm dừng
      if (
        authTransitionCount === 0 &&
        !FirestoreSyncService.isConnectionPaused() &&
        (FirestoreSyncService.isCloudConnected() || FirestoreSyncService.hasAuthenticatedCloudUser())
      ) {
        const cloudRes = await FirestoreSyncService.reconcileWithCloudDetailed({
          forceManifestRefresh: Boolean(options?.forceManifestRefresh),
          onWorkDetected: activateSpinner,
          isManualTrigger: options?.trigger === 'manual'
        });
        cloudSuccess = cloudRes.ok;
        pulledChanges = Boolean(cloudRes.pulledChanges);
        pushedChanges = Boolean(cloudRes.pushedChanges);
        cloudQuotaExceeded = Boolean(cloudRes.quotaExceeded || FirestoreSyncService.isQuotaExhausted());
        if (cloudRes.ok) {
          startupRetryAttempt = 0;
          updateNetworkStatus(true);
          metaDirty = false;
          materialsDirty = false;
          localReceiptsDirty = false;
          dirtyLocalMaterialCodes.clear();
          dirtyLocalMaterialCodesOverflow = false;
          localMaterialTombstonesDirty = false;
          if (!pulledChanges && !pushedChanges) {
            hasCompletedInitialLocalSync = true;
          }
        } else if (cloudRes.errorMessage) {
          syncError = cloudRes.errorMessage;
        }
        // Khi đang dùng phiên Google Cloud Firestore: bỏ qua cầu nối /api/sync để tránh đẩy lại toàn bộ dữ liệu lên container Cloud Run tạm thời
        if (
          shouldRunLocalBridgeAfterCloud({
            skipLocalServer: effectiveSkipLocalServer,
            cloudSuccess: cloudRes.ok,
            pulledChanges,
            pushedChanges,
            hasCompletedInitialLocalSync
          })
        ) {
          try {
            const localBridgePulled = await reconcileLocalServerOnly({
              onWorkDetected: activateSpinner
            });
            if (localBridgePulled) pulledChanges = true;
            localSuccess = true;
          } catch {
            // bỏ qua nếu máy chủ cục bộ không khả dụng
          }
        }
      } else {
        if (FirestoreSyncService.isQuotaExhausted()) {
          cloudQuotaExceeded = true;
          syncError = getLastFirestoreQuotaMessage();
        }
        // 2. Fallback đồng bộ máy chủ ứng dụng (/api/sync + WebSocket) khi chưa kết nối hoặc Cloud đang tự động tạm dừng
        try {
          const localOnlyPulled = await reconcileLocalServerOnly({
            onWorkDetected: activateSpinner
          });
          if (localOnlyPulled) pulledChanges = true;
          localSuccess = true;
          updateNetworkStatus(true);
        } catch (localErr) {
          syncError = syncError || (localErr instanceof Error ? localErr.message : String(localErr));
          if (!FirestoreSyncService.isCloudConnected()) {
            console.warn('Local server sync unavailable:', localErr);
          }
        }
      }

      if (
        shouldUpdateLastSyncTimestamp({
          isCloudSession: isCloudHealthy,
          cloudSuccess,
          localSuccess,
          cloudQuotaExceeded: cloudQuotaExceeded && !localSuccess
        })
      ) {
        const latestRemoteTs = FirestoreSyncService.getLatestRemoteUpdatedAtMs();
        const nextSyncedAt =
          lastLocalMutationTimestamp <= passStartedAt
            ? Math.max(Date.now(), latestRemoteTs || 0)
            : passStartedAt;
        writeStoredLastSyncTimestamp(nextSyncedAt);
      }

      await StorageService.flush();
    } catch (err) {
      syncError = err instanceof Error ? err.message : String(err);
      console.warn('Background sync skipped or deferred:', err);
    } finally {
      localTransferTracker.end();
      const isCurrentRun = activeReconcilePromise === runPromise;
      if (isCurrentRun) {
        isReconciling = false;
        activeReconcilePromise = null;
        if (spinnerActivated) {
          notifySyncState(false);
        }
      }

      const isSuperseded = mySyncControlEpoch !== syncControlEpoch;
      const isPausedNow = FirestoreSyncService.isManualPaused();
      if (isSuperseded) {
        // Bị thay thế bởi thao tác Bật/Tắt đồng bộ mới hơn -> không ghi đè trạng thái hay đặt lịch chạy tiếp
      } else {
        const shouldRunFollowUp =
          !isPausedNow &&
          (pendingReconcile ||
            (pendingRemoteReconcile &&
              (!isCloudHealthy || FirestoreSyncService.hasUnappliedRemoteChanges()))) &&
          (options?.followUpDepth || 0) < 2;

        if (shouldRunFollowUp) {
          const followUpForce = pendingForceManifestRefresh;
          if (authTransitionCount === 0) {
            pendingReconcile = false;
            pendingRemoteReconcile = false;
            pendingForceManifestRefresh = false;
            void reconcileInternal({
              forceManifestRefresh: followUpForce,
              skipLocalServer: effectiveSkipLocalServer,
              followUpDepth: (options?.followUpDepth || 0) + 1
            });
          } else {
            pendingRemoteReconcile = false;
            if (pendingReconcile) {
              schedulePush(180);
            }
          }
        } else {
          pendingReconcile = false;
          pendingRemoteReconcile = false;
          pendingForceManifestRefresh = false;

          if (isPausedNow) {
            clearStartupRetryTimer();
            startupRetryAttempt = 0;
          } else {
            const isCloudSessionRecoveryNeeded =
              isCloudHealthy &&
              !cloudSuccess &&
              !cloudQuotaExceeded &&
              (options?.trigger === 'startup' || options?.trigger === 'manual' || options?.trigger === 'remote') &&
              (typeof navigator === 'undefined' || navigator.onLine) &&
              Boolean(getStoredUnifiedSession() || FirestoreSyncService.hasAuthenticatedCloudUser());

            if (isCloudSessionRecoveryNeeded && startupRetryAttempt < 1) {
              const delayMs = 3000;
              startupRetryAttempt += 1;
              clearStartupRetryTimer();
              startupRetryTimer = setTimeout(() => {
                startupRetryTimer = null;
                if (!FirestoreSyncService.isManualPaused()) {
                  void reconcileInternal({
                    trigger: 'startup',
                    skipLocalServer: effectiveSkipLocalServer,
                    forceManifestRefresh: true
                  });
                }
              }, delayMs);
            } else if (cloudSuccess || localSuccess) {
              startupRetryAttempt = 0;
            }
          }
        }
      }
    }

    return {
      cloudSuccess,
      localSuccess,
      pulledChanges,
      pushedChanges,
      cloudQuotaExceeded,
      error: syncError
    };
  })();

  activeReconcilePromise = runPromise;
  return await runPromise;
}

function schedulePush(delayMs = 350): void {
  if (pushDebounceTimer) clearTimeout(pushDebounceTimer);
  if (FirestoreSyncService.isManualPaused()) {
    pushDebounceTimer = null;
    return;
  }
  pushDebounceTimer = setTimeout(() => {
    void reconcileInternal({ trigger: 'mutation' });
  }, delayMs);
}

function setupBroadcastChannel(): void {
  if (typeof window === 'undefined' || typeof BroadcastChannel === 'undefined' || authChannel) return;
  try {
    authChannel = new BroadcastChannel(AUTH_BROADCAST_CHANNEL);
    authChannel.onmessage = (ev) => {
      const data = ev.data;
      if (!data) return;
      if (data.type === 'auth:session_replaced') {
        const current = getStoredUnifiedSession();
        if (
          current &&
          data.activeSessionToken &&
          !revokedLocalTokens.has(String(data.activeSessionToken)) &&
          current.session.sessionToken !== data.activeSessionToken
        ) {
          const myCanonical =
            canonicalUserSessionKey(current.user) || canonicalUserSessionKey(current.session.userKey);
          const dataCanonical = canonicalUserSessionKey(data.userKey);
          const isUserMatch =
            myCanonical === dataCanonical ||
            (current.session.userId && data.userId && current.session.userId === data.userId) ||
            normUserKey(current.session.userKey) === normUserKey(data.userKey);

          if (isUserMatch) {
            const myIssued = getClientSessionIssuedAtMs(current.session);
            const remoteIssued = Number(data.issuedAtMs) || 0;
            // Chỉ ngắt phiên hiện tại nếu thiết bị khác phát hành phiên MỚI HƠN phiên này!
            if (
              data.deviceId !== current.session.deviceId &&
              data.sessionToken !== current.session.sessionToken &&
              remoteIssued > myIssued
            ) {
              triggerLocalKickOut({
                reason: 'replaced',
                username: current.user.username,
                fullName: current.user.fullName,
                deviceLabel: data.deviceLabel,
                loginAt: data.loginAt
              });
            }
          }
        }
      } else if (data.type === 'sync:osd_mutation') {
        if (Array.isArray(data.osd)) {
          StorageService.applyRemoteOsdReceipts(data.osd, SyncService.getActorId());
          notifyOsdListeners(StorageService.getOsdReceipts());
        }
      } else if (data.type === 'auth:session_force_logout') {
        const current = getStoredUnifiedSession();
        if (
          current &&
          isSameSessionAccount(current, data) &&
          (!data.exceptSessionToken || current.session.sessionToken !== data.exceptSessionToken)
        ) {
          const myIssued = getClientSessionIssuedAtMs(current.session);
          const revokedBefore = Number(data.revokedBeforeMs) || 0;
          if (!revokedBefore || !myIssued || myIssued <= revokedBefore) {
            triggerLocalKickOut({
              reason: 'force_logout',
              username: current.user.username,
              fullName: current.user.fullName,
              deviceLabel: data.deviceLabel,
              loginAt: data.at
            });
          }
        }
      } else if (data.type === 'sync:local_changed') {
        void reconcileInternal();
      } else if (data.type === 'sync:dashboard_layout' && data.userKey && data.config) {
        applyRemoteDashboardLayout(String(data.userKey), data.config);
      }
    };
  } catch {
    // ignore if BroadcastChannel unsupported
  }
}

function resetWsReconnectBudget(): void {
  wsFailCount = 0;
  nextWsAllowedAtMs = 0;
}

function closeWebSocketCleanly(): void {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  const active = ws;
  ws = null;
  if (active) {
    try {
      active.close();
    } catch {
      // ignore
    }
  }
}

function connectWebSocket(force = false): void {
  if (typeof window === 'undefined') return;
  const currentSess = getStoredUnifiedSession();
  if (
    !shouldConnectSyncWebSocket({
      hasSession: Boolean(currentSess),
      sessionToken: currentSess?.session.sessionToken,
      manualPaused: FirestoreSyncService.isManualPaused()
    })
  ) {
    return;
  }
  if (!force && !wsEverOpened && wsFailCount >= 3) {
    return;
  }
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    return;
  }
  if (!force && Date.now() < nextWsAllowedAtMs) {
    return;
  }

  try {
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${protocol}//${window.location.host}/api/ws-sync`;
    const socket = new WebSocket(wsUrl);
    ws = socket;

    socket.onopen = () => {
      wsEverOpened = true;
      wsFailCount = 0;
      nextWsAllowedAtMs = 0;
      sendWsAuthCheck();
    };

    socket.onmessage = (event) => {
      try {
        const msg = JSON.parse(String(event.data));
        if (msg.type === 'auth:session_replaced') {
          const current = getStoredUnifiedSession();
          if (
            current &&
            msg.activeSessionToken &&
            !revokedLocalTokens.has(String(msg.activeSessionToken)) &&
            current.session.sessionToken !== msg.activeSessionToken
          ) {
            if (isSameSessionAccount(current, msg)) {
              const myIssued = getClientSessionIssuedAtMs(current.session);
              const remoteIssued = Number(msg.issuedAtMs) || 0;
              // Chỉ ngắt phiên nếu thiết bị khác phát hành phiên MỚI HƠN phiên này!
              if (
                msg.deviceId !== current.session.deviceId &&
                msg.activeSessionToken !== current.session.sessionToken &&
                remoteIssued > myIssued
              ) {
                triggerLocalKickOut({
                  reason: 'replaced',
                  username: current.user.username,
                  fullName: current.user.fullName,
                  deviceLabel: msg.deviceLabel,
                  loginAt: msg.loginAt
                });
              }
            }
          }
          return;
        }

        if (msg.type === 'sync:osd_updated') {
          if (Array.isArray(msg.osd)) {
            StorageService.applyRemoteOsdReceipts(msg.osd, SyncService.getActorId());
            notifyOsdListeners(StorageService.getOsdReceipts());
          }
          return;
        }

        if (msg.type === 'auth:user_disabled') {
          const current = getStoredUnifiedSession();
          if (current && isSameSessionAccount(current, msg)) {
            triggerLocalKickOut({ reason: 'disabled' });
          }
          return;
        }

        if (msg.type === 'auth:session_force_logout') {
          const current = getStoredUnifiedSession();
          if (!current || !isSameSessionAccount(current, msg)) {
            return;
          }
          if (msg.exceptSessionToken && current.session.sessionToken === msg.exceptSessionToken) {
            return;
          }
          if (msg.expiredSessionToken && current.session.sessionToken !== msg.expiredSessionToken) {
            return;
          }
          const myIssued = getClientSessionIssuedAtMs(current.session);
          const revokedBefore = Number(msg.revokedBeforeMs) || 0;
          if (!revokedBefore || !myIssued || myIssued <= revokedBefore) {
            triggerLocalKickOut({
              reason: 'force_logout',
              username: current.user.username,
              fullName: current.user.fullName,
              deviceLabel: msg.deviceLabel,
              loginAt: msg.at
            });
          }
          return;
        }

        if (msg.type === 'auth:session_expired') {
          if (FirestoreSyncService.isCloudConnected()) {
            return;
          }
          const current = getStoredUnifiedSession();
          if (!current || !isSameSessionAccount(current, msg)) {
            return;
          }
          // Chỉ thoát nếu đúng mã phiên bị hết hạn, tuyệt đối không đá nhầm phiên mới!
          if (msg.expiredSessionToken && current.session.sessionToken !== msg.expiredSessionToken) {
            return;
          }
          triggerLocalKickOut({ reason: 'expired' });
          return;
        }

        if (msg.type === 'sync:hello') {
          if (msg.activeSessions && authTransitionCount === 0) {
            inspectManifestActiveSessions(msg.activeSessions);
          }
          const currentSess = getStoredUnifiedSession();
          const isCloudHealthy =
            !FirestoreSyncService.isConnectionPaused() &&
            (FirestoreSyncService.isCloudConnected() ||
              FirestoreSyncService.hasAuthenticatedCloudUser() ||
              Boolean(currentSess?.session.sessionToken.startsWith('cloud.')));
          if (!isCloudHealthy) {
            const srvRev = Number(msg.serverRevision) || 0;
            const matRev = Number(msg.materialsRevision) || 0;
            if (
              !hasCompletedInitialLocalSync ||
              srvRev > lastKnownServerRev ||
              matRev > lastPulledMaterialsRev
            ) {
              void reconcileInternal({ trigger: 'remote', forceManifestRefresh: true });
            }
          }
          return;
        }

        if (msg.type === 'sync:updated') {
          if (msg.senderClientId && msg.senderClientId === CLIENT_ID) {
            return;
          }
          void reconcileInternal({ trigger: 'remote', forceManifestRefresh: true });
        }
      } catch {
        // ignore malformed message
      }
    };

    socket.onclose = () => {
      if (ws === socket) {
        ws = null;
      }
      if (FirestoreSyncService.isManualPaused() || !getStoredUnifiedSession()) {
        if (reconnectTimer) clearTimeout(reconnectTimer);
        reconnectTimer = null;
        return;
      }
      wsFailCount++;
      if (!wsEverOpened && wsFailCount >= 3) {
        if (reconnectTimer) clearTimeout(reconnectTimer);
        reconnectTimer = null;
        return;
      }
      const delayMs = wsEverOpened
        ? Math.min(30_000, 3000 * Math.pow(2, Math.min(wsFailCount - 1, 3)))
        : wsFailCount <= 1
          ? 3000
          : 10000;
      nextWsAllowedAtMs = Date.now() + delayMs;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      reconnectTimer = setTimeout(() => connectWebSocket(true), delayMs);
    };

    socket.onerror = () => {
      try {
        socket.close();
      } catch {
        // ignore
      }
    };
  } catch {
    if (FirestoreSyncService.isManualPaused() || !getStoredUnifiedSession()) {
      if (reconnectTimer) clearTimeout(reconnectTimer);
      reconnectTimer = null;
      return;
    }
    wsFailCount++;
    if (!wsEverOpened && wsFailCount >= 3) {
      if (reconnectTimer) clearTimeout(reconnectTimer);
      reconnectTimer = null;
      return;
    }
    const delayMs = wsEverOpened
      ? Math.min(30_000, 3000 * Math.pow(2, Math.min(wsFailCount - 1, 3)))
      : wsFailCount <= 1
        ? 4000
        : 12000;
    nextWsAllowedAtMs = Date.now() + delayMs;
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(() => connectWebSocket(true), delayMs);
  }
}

export const SyncService = {
  start(): void {
    if (isStarted) return;
    isStarted = true;

    purgeLegacySessionKeys();
    setupBroadcastChannel();
    const initialSess = getStoredUnifiedSession();
    if (initialSess?.user) {
      const prefKey = resolveDashboardPrefKey(initialSess.user);
      setActiveDashboardPrefKey(prefKey);
      loadDashboardLayoutForUser(initialSess.user);
    }

    FirestoreSyncService.init({
      isLocalSessionStillActive: (token: string) =>
        Boolean(
          token &&
            !revokedLocalTokens.has(token) &&
            getStoredUnifiedSession()?.session.sessionToken === token
        ),
      onRemoteWorkspaceChange: () => {
        void reconcileInternal({ trigger: 'remote', skipLocalServer: true });
      },
      onRemoteOsdChange: (remoteOsd) => {
        if (Array.isArray(remoteOsd)) {
          StorageService.applyRemoteOsdReceipts(remoteOsd, SyncService.getActorId());
        }
        const currentList = StorageService.getOsdReceipts();
        notifyOsdListeners(currentList);
      },
      onCloudSessionReady: () => {
        resetWsReconnectBudget();
        connectWebSocket(true);
        sendWsAuthCheck();
        void verifySessionHeartbeat(true, true);
      },
      onForceKickSession: (kick) => {
        if (authTransitionCount > 0) return;
        triggerLocalKickOut(kick);
      },
      onRemoteSessionSnapshot: (remoteData) => {
        if (authTransitionCount > 0) return;
        const current = getStoredUnifiedSession();
        if (!current) return;
        if (!isSameSessionAccount(current, remoteData)) return;

        const evalRes = evaluateRemoteSessionState({
          localSession: current.session,
          localUser: current.user,
          remoteData,
          revokedTokens: revokedLocalTokens,
          mode: 'snapshot'
        });

        if (evalRes.action === 'kick') {
          triggerLocalKickOut({
            reason: evalRes.reason || 'replaced',
            deviceLabel: evalRes.deviceLabel,
            loginAt: evalRes.loginAt
          });
        }
      }
    });

    StorageService.onLocalMutation((kind, codes, details) => {
      lastLocalMutationTimestamp = Date.now();
      if (kind === 'materials') {
        materialsDirty = true;
        if (details?.tombstones) {
          localMaterialTombstonesDirty = true;
        }
        if (!dirtyLocalMaterialCodesOverflow) {
          if (Array.isArray(codes) && codes.length > 0) {
            for (let i = 0; i < codes.length; i++) {
              const k = normKey(codes[i]);
              if (k) dirtyLocalMaterialCodes.add(k);
            }
            if (dirtyLocalMaterialCodes.size > MAX_TRACKED_DIRTY_LOCAL_MATERIAL_CODES) {
              dirtyLocalMaterialCodesOverflow = true;
              dirtyLocalMaterialCodes.clear();
            }
          } else {
            dirtyLocalMaterialCodesOverflow = true;
            dirtyLocalMaterialCodes.clear();
          }
        }
      } else if (kind === 'meta' || kind === 'osd') {
        metaDirty = true;
        if (details?.tombstones) {
          localMaterialTombstonesDirty = true;
        }
      } else if (kind === 'inbound' || kind === 'outbound') {
        localReceiptsDirty = true;
      }
      FirestoreSyncService.markLocalMutation(kind, codes, details);
      if (kind === 'osd') {
        notifyOsdListeners(StorageService.getOsdReceipts());
        try {
          authChannel?.postMessage({
            type: 'sync:osd_mutation',
            osd: StorageService.getOsdReceipts()
          });
        } catch {
          // ignore
        }
        if (
          !FirestoreSyncService.isConnectionPaused() &&
          (FirestoreSyncService.isCloudConnected() || FirestoreSyncService.hasAuthenticatedCloudUser())
        ) {
          void FirestoreSyncService.pushOsdRealtimeToCloud().catch(() => {});
        } else if (!FirestoreSyncService.isManualPaused()) {
          schedulePush(350);
        }
        return;
      }
      // Debounce gom cụm các đột biến liên tiếp (nhất là khi import hàng loạt ~1000 dòng)
      schedulePush(350);
      try {
        authChannel?.postMessage({ type: 'sync:local_changed' });
      } catch {
        // ignore
      }
    });

    connectWebSocket();
    if (getStoredUnifiedSession()) {
      void verifySessionHeartbeat(true);
    }
    setTimeout(() => {
      void reconcileInternal({ trigger: 'startup' });
    }, 80);

    if (typeof window !== 'undefined') {
      const wakeCheck = () => {
        if (FirestoreSyncService.isManualPaused()) {
          return;
        }
        connectWebSocket();
        sendWsAuthCheck();
        const current = getStoredUnifiedSession();
        const isCloudMode =
          !FirestoreSyncService.isConnectionPaused() &&
          (FirestoreSyncService.isCloudConnected() ||
            FirestoreSyncService.hasAuthenticatedCloudUser() ||
            Boolean(current?.session.sessionToken.startsWith('cloud.')));
        if (isCloudMode) {
          if (current && FirestoreSyncService.hasAuthenticatedCloudUser()) {
            const watchKey = resolveConsistentSessionKey({
              user: current.user,
              fallbackKey: current.session.userKey,
              firebaseEmail: FirestoreSyncService.getCurrentFirebaseUser()?.email
            });
            FirestoreSyncService.watchActiveSession(watchKey);
            void verifySessionHeartbeat(true);
          }
          if (
            current &&
            FirestoreSyncService.hasAuthenticatedCloudUser() &&
            !FirestoreSyncService.isQuotaExhausted()
          ) {
            const cloudSnap = FirestoreSyncService.getState();
            if (
              cloudSnap.status === 'error' ||
              FirestoreSyncService.hasUnappliedRemoteChanges() ||
              !FirestoreSyncService.isRealtimeWorkspaceAttached()
            ) {
              void reconcileInternal({ trigger: 'startup', skipLocalServer: true });
            }
          }
          return;
        }
        void verifySessionHeartbeat(true);
        if (current && (!hasCompletedInitialLocalSync || !ws || ws.readyState !== WebSocket.OPEN)) {
          void reconcileInternal({ trigger: 'startup', forceManifestRefresh: true });
        }
      };

      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') {
          wakeCheck();
        }
      });

      window.addEventListener('focus', wakeCheck);
      window.addEventListener('pageshow', wakeCheck);
      window.addEventListener('online', () => {
        updateNetworkStatus(true);
        resetWsReconnectBudget();
        if (FirestoreSyncService.isManualPaused()) {
          return;
        }
        if (FirestoreSyncService.isConnectionPaused()) {
          connectWebSocket(true);
          void reconcileInternal({ trigger: 'startup', forceManifestRefresh: true });
          return;
        }
        wakeCheck();
        void reconcileInternal({ trigger: 'startup', forceManifestRefresh: true });
      });
      window.addEventListener('offline', () => {
        clearStartupRetryTimer();
        updateNetworkStatus(false);
      });
      window.addEventListener('storage', (ev) => {
        if (ev.key === STATIC_SESSIONS_STORAGE_KEY) {
          void verifySessionHeartbeat();
        }
      });

      const handleInteraction = () => {
        const now = Date.now();
        if (now - lastInteractionCheckMs < 15000) return;
        lastInteractionCheckMs = now;
        const current = getStoredUnifiedSession();
        if (!current) return;
        if (ws && ws.readyState === WebSocket.OPEN) {
          sendWsAuthCheck();
          return;
        }
        connectWebSocket();
        if (
          !FirestoreSyncService.isConnectionPaused() &&
          (FirestoreSyncService.isCloudConnected() || current.session.sessionToken.startsWith('cloud.'))
        ) {
          return;
        }
        void verifySessionHeartbeat();
      };
      window.addEventListener('pointerdown', handleInteraction, { passive: true });
      window.addEventListener('keydown', handleInteraction, { passive: true });

      sessionHeartbeatTimer = setInterval(() => {
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
        const current = getStoredUnifiedSession();
        if (!current || authTransitionCount > 0) return;
        if (ws && ws.readyState === WebSocket.OPEN) {
          sendWsAuthCheck();
          return;
        }
        connectWebSocket();
        // Khi sử dụng Cloud Firestore: hoàn toàn đồng bộ theo sự kiện thay đổi (onSnapshot / mutation), không kiểm tra định kỳ HTTP
        if (
          !FirestoreSyncService.isConnectionPaused() &&
          (FirestoreSyncService.isCloudConnected() || current.session.sessionToken.startsWith('cloud.'))
        ) {
          return;
        }
        void verifySessionHeartbeat();
      }, 15000);
    }
  },

  isOnline(): boolean {
    if (typeof navigator !== 'undefined') {
      return Boolean(navigator.onLine);
    }
    return true;
  },

  async checkNetworkOnline(): Promise<boolean> {
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      updateNetworkStatus(false);
      return false;
    }
    if (FirestoreSyncService.isCloudConnected()) {
      updateNetworkStatus(true);
      return true;
    }
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 2500);
      const res = await fetch('/api/sync/manifest', {
        method: 'GET',
        cache: 'no-store',
        signal: controller.signal
      });
      clearTimeout(timer);
      const ok = res.ok || res.status === 401 || res.status === 403;
      updateNetworkStatus(ok);
      return ok;
    } catch {
      if (FirestoreSyncService.isCloudConnected()) {
        updateNetworkStatus(true);
        return true;
      }
      updateNetworkStatus(false);
      return false;
    }
  },

  subscribeNetworkStatus(listener: (online: boolean) => void): () => void {
    networkStatusListeners.add(listener);
    listener(this.isOnline());
    return () => {
      networkStatusListeners.delete(listener);
    };
  },

  async initialSync(timeoutMs = 4500): Promise<void> {
    await Promise.race([
      Promise.all([verifySessionHeartbeat(true), reconcileInternal()]),
      new Promise<void>((resolve) => setTimeout(resolve, timeoutMs))
    ]);
  },

  async syncNow(options?: { forceManifestRefresh?: boolean; requireCloud?: boolean }): Promise<SyncResult> {
    const isOnline = typeof navigator !== 'undefined' ? navigator.onLine : this.isOnline();
    if (!isOnline) {
      return {
        success: false,
        isOffline: true,
        message: 'Thiết bị đang ngoại tuyến. Dữ liệu hệ thống và OSD đã được lưu an toàn tại máy.',
        osdCount: StorageService.getOsdReceipts().length
      };
    }

    if (pushDebounceTimer) {
      clearTimeout(pushDebounceTimer);
      pushDebounceTimer = null;
    }

    resetWsReconnectBudget();
    connectWebSocket(true);

    FirestoreSyncService.resetTransferProgressIfIdle();
    localTransferTracker.begin();
    try {
      // Đảm bảo commit toàn bộ hàng đợi ghi IndexedDB trước khi phân tán luồng đồng bộ
      await StorageService.flush();

      let serverOk = false;
      let cloudOk = false;
      let pulledChanges = false;
      let pushedChanges = false;
      let cloudQuotaExceeded = false;
      let cloudErrorMsg: string | undefined;

      const currentSess = getStoredUnifiedSession();
      const isCloudPaused = FirestoreSyncService.isConnectionPaused();
      const isCloudSessionMode =
        FirestoreSyncService.isCloudConnected() ||
        FirestoreSyncService.hasAuthenticatedCloudUser() ||
        Boolean(currentSess?.session.sessionToken.startsWith('cloud.'));
      const shouldTryCloud = Boolean(options?.requireCloud) || (isCloudSessionMode && !isCloudPaused);

      const syncTasks: Promise<any>[] = [
        // Đồng bộ dữ liệu thay đổi theo từng miền (Cloud Firestore hoặc Server nội bộ /api/sync + WebSocket)
        (async () => {
          try {
            const reconRes = await reconcileInternal({
              forceManifestRefresh: Boolean(options?.forceManifestRefresh),
              skipLocalServer: shouldTryCloud && !isCloudPaused,
              trigger: 'manual'
            });
            if (reconRes.cloudSuccess) cloudOk = true;
            if (reconRes.localSuccess) serverOk = true;
            if (reconRes.pulledChanges) pulledChanges = true;
            if (reconRes.pushedChanges) pushedChanges = true;
            if (reconRes.cloudQuotaExceeded) cloudQuotaExceeded = true;
            if (reconRes.error) cloudErrorMsg = reconRes.error;
          } catch {}
        })()
      ];

      // Đồng bộ thêm /api/sync/osd & nhịp tim HTTP khi dùng chế độ máy chủ nội bộ hoặc khi Cloud đang tự động tạm dừng
      if (!shouldTryCloud) {
        syncTasks.push(
          (async () => {
            try {
              const localOsd = StorageService.getOsdReceipts();
              const localTombstones = StorageService.getTombstones();
              const res = await fetchJson<{
                ok: boolean;
                osdRevision: number;
                osd: OsdReceipt[];
                tombstones?: Record<string, number>;
              }>('/api/sync/osd', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  clientId: CLIENT_ID,
                  osd: localOsd,
                  tombstones: localTombstones.osd || {}
                })
              });

              if (res.ok && Array.isArray(res.osd)) {
                const pulledFromLocal = StorageService.applyRemoteOsdReceipts(res.osd, this.getActorId());
                if (res.tombstones && typeof res.tombstones === 'object') {
                  const tombs = StorageService.getTombstones();
                  tombs.osd = { ...(tombs.osd || {}), ...res.tombstones };
                  StorageService.saveTombstones(tombs);
                }
                if (pulledFromLocal) {
                  notifyOsdListeners(StorageService.getOsdReceipts());
                }
                serverOk = true;
                lastKnownOsdRev = Math.max(lastKnownOsdRev, Number(res.osdRevision) || 0);
              }
            } catch {
              try {
                const fb = await fetchJson<{ ok: boolean; osd: OsdReceipt[] }>('/api/sync/osd');
                if (fb.ok && Array.isArray(fb.osd)) {
                  const pulledFromLocal = StorageService.applyRemoteOsdReceipts(fb.osd, this.getActorId());
                  if (pulledFromLocal) {
                    notifyOsdListeners(StorageService.getOsdReceipts());
                  }
                  serverOk = true;
                }
              } catch {}
            }
          })()
        );
        syncTasks.push(verifySessionHeartbeat(true).catch(() => {}));
      } else {
        syncTasks.push(verifySessionHeartbeat(true, true).catch(() => {}));
      }

      await Promise.all(syncTasks);
      await StorageService.flush();

      const finalOsdCount = StorageService.getOsdReceipts().length;
      const finalMatCount = StorageService.getMaterials().length;
      const latestCloudState = FirestoreSyncService.getState();
      const hitQuota =
        !cloudOk &&
        (Boolean(options?.requireCloud) || !serverOk || !isCloudPaused) &&
        (cloudQuotaExceeded || Boolean(latestCloudState.quotaExceeded) || FirestoreSyncService.isQuotaExhausted());

      if (hitQuota) {
        const quotaMsg = getLastFirestoreQuotaMessage();
        return {
          success: false,
          quotaExceeded: true,
          cloudSynced: false,
          localSynced: serverOk,
          osdCount: finalOsdCount,
          error: quotaMsg,
          message: quotaMsg
        };
      }

      if (!cloudOk && (Boolean(options?.requireCloud) || (isCloudSessionMode && !isCloudPaused))) {
        const errText =
          cloudErrorMsg ||
          latestCloudState.errorMessage ||
          'Chưa thể đồng bộ với Google Cloud Firestore. Vui lòng kết nối tài khoản Google và thử lại.';
        return {
          success: false,
          cloudSynced: false,
          localSynced: serverOk,
          osdCount: finalOsdCount,
          error: errText,
          message: errText
        };
      }

      return {
        success: true,
        message:
          !cloudOk && serverOk && isCloudPaused
            ? `Đã đồng bộ dữ liệu & OSD qua máy chủ ứng dụng (${finalOsdCount} biên bản OSD, ${finalMatCount} vật tư).`
            : `Đồng bộ dữ liệu & OSD thành công (${finalOsdCount} biên bản OSD, ${finalMatCount} vật tư)!`,
        cloudSynced: cloudOk,
        localSynced: serverOk,
        pulledChanges,
        pushedChanges,
        osdCount: finalOsdCount
      };
    } catch (err: any) {
      return {
        success: false,
        error: err?.message || String(err),
        message: `Đồng bộ bị gián đoạn: ${err?.message || 'Lỗi mạng'}. Dữ liệu trên máy vẫn an toàn.`,
        osdCount: StorageService.getOsdReceipts().length
      };
    } finally {
      localTransferTracker.end();
      if (isSpinnerActive && !isReconciling) {
        notifySyncState(false);
      }
    }
  },

  pauseCloudSync(): SyncResult {
    syncControlEpoch += 1;
    if (pushDebounceTimer) {
      clearTimeout(pushDebounceTimer);
      pushDebounceTimer = null;
    }
    clearStartupRetryTimer();
    startupRetryAttempt = 0;
    pendingReconcile = false;
    pendingRemoteReconcile = false;
    pendingForceManifestRefresh = false;
    isReconciling = false;
    activeReconcilePromise = null;
    wsEverOpened = false;
    closeWebSocketCleanly();
    notifySyncState(false);

    const notice = FirestoreSyncService.pauseManually();
    return {
      success: true,
      paused: true,
      manualPaused: true,
      cloudSynced: false,
      message: notice,
      osdCount: StorageService.getOsdReceipts().length
    };
  },

  async toggleCloudSync(): Promise<SyncResult> {
    const cloudSnap = FirestoreSyncService.getState();
    const action = determineCloudSyncToggleAction({
      isPaused:
        cloudSnap.status === 'paused' ||
        Boolean(cloudSnap.connectionPaused) ||
        FirestoreSyncService.isConnectionPaused(),
      isSyncing: isSpinnerActive || isReconciling,
      status: cloudSnap.status,
      hasAuthenticatedCloudUser:
        FirestoreSyncService.hasAuthenticatedCloudUser() ||
        FirestoreSyncService.canAttemptCloudAuth(),
      hasError: cloudSnap.status === 'error',
      quotaExceeded: Boolean(cloudSnap.quotaExceeded || FirestoreSyncService.isQuotaExhausted())
    });

    if (action === 'pause') {
      return this.pauseCloudSync();
    }
    return await this.syncCloudChangesOnly();
  },

  async syncCloudChangesOnly(): Promise<SyncResult> {
    const isOnline = typeof navigator !== 'undefined' ? navigator.onLine : this.isOnline();
    if (!isOnline) {
      return {
        success: false,
        isOffline: true,
        paused: FirestoreSyncService.isConnectionPaused(),
        manualPaused: FirestoreSyncService.isManualPaused(),
        message: 'Thiết bị đang ngoại tuyến. Vui lòng kiểm tra kết nối mạng và nhấn nút "Đồng Bộ Cloud" để thử lại.',
        osdCount: StorageService.getOsdReceipts().length
      };
    }

    const mySyncControlEpoch = ++syncControlEpoch;
    const wasManualPaused = FirestoreSyncService.isManualPaused();

    if (pushDebounceTimer) {
      clearTimeout(pushDebounceTimer);
      pushDebounceTimer = null;
    }
    clearStartupRetryTimer();
    startupRetryAttempt = 0;

    // Cho phép thử kết nối lại ngay khi người dùng bấm nút Đồng Bộ Cloud thủ công
    FirestoreSyncService.resetCircuitForManualRetry();
    resetWsReconnectBudget();
    connectWebSocket(true);
    void verifySessionHeartbeat(true, true);

    if (!FirestoreSyncService.isCloudConnected() && !FirestoreSyncService.hasAuthenticatedCloudUser()) {
      const connRes = await this.connectCloudSync({
        reuseExistingIfAvailable: true,
        forceSelectAccount: false,
        redirectMode: getStoredUnifiedSession() ? 'cloud_connect' : 'login'
      });
      if (mySyncControlEpoch !== syncControlEpoch) {
        return {
          success: true,
          paused: FirestoreSyncService.isConnectionPaused(),
          manualPaused: FirestoreSyncService.isManualPaused(),
          cloudSynced: false,
          message: FirestoreSyncService.getState().pauseReason || '',
          osdCount: StorageService.getOsdReceipts().length
        };
      }
      if (connRes.redirected) {
        return {
          success: false,
          redirected: true,
          cloudSynced: false,
          message: connRes.message || 'Đang chuyển hướng sang trang đăng nhập Google...'
        };
      }
      if (!connRes.success) {
        const hitQuota = FirestoreSyncService.isQuotaExhausted();
        const quotaMsg = getLastFirestoreQuotaMessage();
        return {
          success: false,
          paused: Boolean(connRes.paused || FirestoreSyncService.isConnectionPaused()),
          quotaExceeded: hitQuota,
          cloudSynced: false,
          message: hitQuota ? quotaMsg : connRes.message,
          error: hitQuota ? quotaMsg : connRes.message
        };
      }
      if (FirestoreSyncService.isQuotaExhausted()) {
        const quotaMsg = getLastFirestoreQuotaMessage();
        return {
          success: false,
          paused: FirestoreSyncService.isConnectionPaused(),
          quotaExceeded: true,
          cloudSynced: false,
          message: quotaMsg,
          error: quotaMsg
        };
      }
      await StorageService.flush();
      return {
        success: true,
        cloudSynced: true,
        message: 'Đã kết nối & đồng bộ dữ liệu thay đổi từ Cloud Firestore thành công!',
        osdCount: StorageService.getOsdReceipts().length
      };
    }

    const reconRes = await reconcileInternal({
      forceManifestRefresh: true,
      skipLocalServer: true,
      trigger: 'manual'
    });
    const osdCount = StorageService.getOsdReceipts().length;
    if (mySyncControlEpoch !== syncControlEpoch) {
      return {
        success: true,
        paused: FirestoreSyncService.isConnectionPaused(),
        manualPaused: FirestoreSyncService.isManualPaused(),
        cloudSynced: false,
        message: FirestoreSyncService.getState().pauseReason || '',
        osdCount
      };
    }
    if (!reconRes.cloudSuccess) {
      const cloudState = FirestoreSyncService.getState();
      if (reconRes.cloudQuotaExceeded || cloudState.quotaExceeded || FirestoreSyncService.isQuotaExhausted()) {
        const quotaMsg = getLastFirestoreQuotaMessage();
        return {
          success: false,
          paused: FirestoreSyncService.isConnectionPaused(),
          quotaExceeded: true,
          cloudSynced: false,
          localSynced: reconRes.localSuccess,
          error: quotaMsg,
          message: quotaMsg,
          osdCount
        };
      }
      const errMsg =
        reconRes.error ||
        cloudState.errorMessage ||
        'Chưa thể đồng bộ với Google Cloud Firestore. Vui lòng thử lại.';
      return {
        success: false,
        paused: FirestoreSyncService.isConnectionPaused(),
        cloudSynced: false,
        localSynced: reconRes.localSuccess,
        error: errMsg,
        message: errMsg,
        osdCount
      };
    }

    const currentSess = getStoredUnifiedSession();
    if (currentSess && FirestoreSyncService.hasAuthenticatedCloudUser()) {
      const watchKey = canonicalUserSessionKey(currentSess.user) || currentSess.session.userKey;
      if (!FirestoreSyncService.isWatchingSession(watchKey)) {
        FirestoreSyncService.watchActiveSession(watchKey);
      }
    }

    const hasDelta = Boolean(reconRes.pulledChanges || reconRes.pushedChanges);
    return {
      success: true,
      cloudSynced: true,
      localSynced: reconRes.localSuccess,
      pulledChanges: reconRes.pulledChanges,
      pushedChanges: reconRes.pushedChanges,
      osdCount,
      message: wasManualPaused
        ? hasDelta
          ? `Đã bật lại tự động đồng bộ Cloud và cập nhật dữ liệu thay đổi thành công (${StorageService.getMaterials().length} vật tư, ${osdCount} OSD).`
          : 'Đã bật lại tự động đồng bộ Cloud (dữ liệu đã khớp, không có thay đổi mới).'
        : hasDelta
          ? `Đã đồng bộ phần dữ liệu thay đổi lên/từ Cloud Firestore thành công (${StorageService.getMaterials().length} vật tư, ${osdCount} OSD).`
          : 'Dữ liệu đã khớp với Cloud Firestore (không có thay đổi mới, không phát sinh lượt đồng bộ thừa).'
    };
  },

  async syncOsd(): Promise<SyncResult> {
    return this.syncNow();
  },

  async pushOsdImmediately(): Promise<{ success: boolean; error?: string }> {
    if (pushOsdInFlightPromise) {
      return await pushOsdInFlightPromise;
    }
    pushOsdInFlightPromise = (async () => {
      try {
        const localOsd = StorageService.getOsdReceipts();
        notifyOsdListeners(localOsd);

        try {
          authChannel?.postMessage({
            type: 'sync:osd_mutation',
            osd: localOsd
          });
        } catch {
          // ignore
        }

        if (FirestoreSyncService.isManualPaused()) {
          return { success: true };
        }

        if (
          !FirestoreSyncService.isConnectionPaused() &&
          (FirestoreSyncService.isCloudConnected() || FirestoreSyncService.hasAuthenticatedCloudUser())
        ) {
          const ok = await FirestoreSyncService.pushOsdRealtimeToCloud();
          if (!ok && FirestoreSyncService.isQuotaExhausted()) {
            return { success: false, error: getLastFirestoreQuotaMessage() };
          }
          return {
            success: ok,
            error: ok ? undefined : FirestoreSyncService.getState().errorMessage || undefined
          };
        }

        const localTombstones = StorageService.getTombstones();
        const res = await fetchJson<{
          ok: boolean;
          osdRevision: number;
          osd: OsdReceipt[];
        }>('/api/sync/osd', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            clientId: CLIENT_ID,
            osd: localOsd,
            tombstones: localTombstones.osd || {}
          })
        });
        if (res.ok && Array.isArray(res.osd)) {
          StorageService.applyRemoteOsdReceipts(res.osd, this.getActorId());
          notifyOsdListeners(res.osd);
          lastKnownOsdRev = Math.max(lastKnownOsdRev, Number(res.osdRevision) || 0);
        }
        return { success: true };
      } catch (err: any) {
        return { success: false, error: err?.message || String(err) };
      } finally {
        pushOsdInFlightPromise = null;
      }
    })();
    return await pushOsdInFlightPromise;
  },

  getCloudState(): CloudSyncSnapshotState {
    return FirestoreSyncService.getState();
  },

  hasAuthenticatedCloudUser(): boolean {
    return FirestoreSyncService.hasAuthenticatedCloudUser();
  },

  subscribeCloudState(listener: (state: CloudSyncSnapshotState) => void): () => void {
    return FirestoreSyncService.subscribeState(listener);
  },

  async autoConnectAndSyncIfPossible(): Promise<{ success: boolean; email?: string | null }> {
    const res = await FirestoreSyncService.autoConnectIfPossible();
    if (res.success) {
      const current = getStoredUnifiedSession();
      if (current) {
        const prefKey = resolveDashboardPrefKey(current.user);
        setActiveDashboardPrefKey(prefKey);
        const migrated = loadDashboardLayoutForUser(current.user);
        FirestoreSyncService.watchDashboardPreferences(prefKey);
        if (migrated.migratedFromLegacy || isDashboardLayoutDirty(prefKey)) {
          void FirestoreSyncService.syncDashboardPreferences(prefKey);
        }
        void FirestoreSyncService.syncActiveSessionToCloudIfConnected(current.session);
        const fbUid = FirestoreSyncService.getCurrentFirebaseUser()?.uid || current.user.authUid;
        const entry = createLoginHistoryEntry({
          user: current.user,
          userKey: current.session.userKey,
          deviceId: current.session.deviceId,
          deviceLabel: current.session.deviceLabel,
          loginAt: current.session.loginAt,
          loginAtMs: Date.parse(current.session.loginAt) || current.session.issuedAtMs || Date.now(),
          authUid: fbUid || undefined,
          method: 'google'
        });
        StorageService.appendLoginHistoryEntries([entry]);
        const myCloudEntries = StorageService.getLoginHistory().filter(
          (e) =>
            (fbUid && e.authUid === fbUid) ||
            normUserKey(e.username) === normUserKey(current.user.username)
        );
        void FirestoreSyncService.recordLoginHistoryToCloud(
          myCloudEntries.length > 0 ? myCloudEntries.slice(0, 20) : [entry]
        );
      }
    }
    return res;
  },

  async connectCloudSync(options?: {
    reuseExistingIfAvailable?: boolean;
    forceSelectAccount?: boolean;
    redirectMode?: 'login' | 'cloud_connect';
  }): Promise<{
    success: boolean;
    redirected?: boolean;
    paused?: boolean;
    message: string;
    email?: string | null;
  }> {
    notifySyncState(true);
    try {
      const res = await FirestoreSyncService.connectGoogleAccount(options);
      if (res.success) {
        const current = getStoredUnifiedSession();
        if (current) {
          await FirestoreSyncService.syncActiveSessionToCloudIfConnected(current.session);
        }
      }
      return res;
    } finally {
      notifySyncState(false);
    }
  },

  async resumePendingCloudConnectRedirectIfAny(): Promise<{
    handled: boolean;
    success?: boolean;
    message?: string;
  }> {
    if (!FirestoreSyncService.hasPendingGoogleRedirect()) {
      return { handled: false };
    }
    const redirectRes = await FirestoreSyncService.consumePendingGoogleRedirect();
    if (!redirectRes.hasResult || !redirectRes.fbUser || !redirectRes.fbUser.email) {
      return { handled: false };
    }
    const connRes = await this.connectCloudSync({
      reuseExistingIfAvailable: true,
      forceSelectAccount: false,
      redirectMode: 'cloud_connect'
    });
    return {
      handled: true,
      success: connRes.success,
      message: connRes.message
    };
  },

  async syncUsersToCloudImmediately(): Promise<{ success: boolean; message: string; count?: number }> {
    metaDirty = true;
    if (pushDebounceTimer) {
      clearTimeout(pushDebounceTimer);
      pushDebounceTimer = null;
    }
    FirestoreSyncService.markLocalMutation('meta', undefined, { users: true });

    if (FirestoreSyncService.isManualPaused()) {
      return {
        success: true,
        count: StorageService.getUsers().length,
        message: 'Đồng bộ đang tạm dừng thủ công. Thay đổi tài khoản đã lưu tại máy.'
      };
    }

    if (
      !FirestoreSyncService.isConnectionPaused() &&
      (FirestoreSyncService.isCloudConnected() || FirestoreSyncService.hasAuthenticatedCloudUser())
    ) {
      const res = await FirestoreSyncService.forcePushUsersOnlyToCloud();
      if (res.success) {
        metaDirty = false;
      }
      return res;
    }

    // Fallback bắc cầu xuống /api/sync/meta khi chưa kết nối Google Cloud
    void fetch('/api/sync/meta', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        clientId: CLIENT_ID,
        users: StorageService.getUsers(),
        warehouses: StorageService.getWarehouses(),
        tombstones: StorageService.getTombstones(),
        osd: StorageService.getOsdReceipts()
      })
    }).catch(() => {});

    return {
      success: true,
      count: StorageService.getUsers().length,
      message: 'Đã lưu tài khoản người dùng tại máy và máy chủ nội bộ. Vui lòng bấm "Đồng Bộ Cloud" để đồng bộ sang thiết bị khác.'
    };
  },

  async forcePushAllLocalDataToCloud(): Promise<{
    success: boolean;
    message: string;
    stats?: {
      users: number;
      warehouses: number;
      materials: number;
      inbound: number;
      outbound: number;
      osd: number;
    };
  }> {
    notifySyncState(true);
    try {
      // Sao lưu đồng thời xuống máy chủ nội bộ Express
      void fetch('/api/sync/meta', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          clientId: CLIENT_ID,
          users: StorageService.getUsers(),
          warehouses: StorageService.getWarehouses(),
          tombstones: StorageService.getTombstones(),
          osd: StorageService.getOsdReceipts()
        })
      }).catch(() => {});

      if (!FirestoreSyncService.isCloudConnected() && !FirestoreSyncService.hasAuthenticatedCloudUser()) {
        const connRes = await this.connectCloudSync({ reuseExistingIfAvailable: true, forceSelectAccount: false });
        if (!connRes.success) {
          return {
            success: false,
            message: connRes.message || 'Chưa thể kết nối Google Cloud để đồng bộ dữ liệu.'
          };
        }
      }
      return await FirestoreSyncService.forcePushAllLocalDataToCloud();
    } finally {
      notifySyncState(false);
    }
  },

  async disconnectCloudSync(): Promise<void> {
    await FirestoreSyncService.disconnectGoogleAccount();
  },

  async loginWithGoogleCloud(options?: {
    forceLogoutOtherDevice?: boolean;
    forceSelectAccount?: boolean;
    reuseExistingAccount?: boolean;
  }): Promise<LoginServerResult> {
    authTransitionCount++;
    FirestoreSyncService.beginInteractiveAuth();
    ++authAttemptEpoch;
    const forceFlag = Boolean(options?.forceLogoutOtherDevice);

    // Dọn dẹp đồng bộ phiên cũ trong RAM/sessionStorage ngay trước khi gọi Google Popup (không await mạng để tránh Chrome chặn Popup)
    const prevUnified = getStoredUnifiedSession();
    if (prevUnified) {
      rememberRevokedLocalToken(prevUnified.session.sessionToken);
      FirestoreSyncService.watchActiveSession(null);
      clearStoredUnifiedSession();
      void FirestoreSyncService.logoutFromCloud(prevUnified.session).catch(() => {});
      if (
        !prevUnified.session.sessionToken.startsWith('static-') &&
        !prevUnified.session.sessionToken.startsWith('cloud.')
      ) {
        void fetch('/api/auth/logout', {
          method: 'POST',
          keepalive: true,
          cache: 'no-store',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            userKey: prevUnified.session.userKey,
            sessionToken: prevUnified.session.sessionToken,
            deviceId: prevUnified.session.deviceId
          })
        }).catch(() => {});
      }
    }
    clearBrowserAuthCookiesAndArtifacts(prevUnified?.session.userKey);

    try {
      // Khởi động nạp IndexedDB song song ngay trong lúc hộp thoại Google Popup đang mở (không await trước popup để tránh bị trình duyệt chặn)
      const storageInitTask = StorageService.init();

      const authRes = await FirestoreSyncService.authenticateGooglePopup({
        forceSelectAccount: Boolean(options?.forceSelectAccount),
        reuseExistingIfAvailable: Boolean(options?.reuseExistingAccount || forceFlag),
        forceLogoutOtherDevice: forceFlag
      });

      if (authRes.redirected) {
        return {
          success: false,
          redirected: true,
          message: authRes.message || 'Đang chuyển hướng sang trang đăng nhập Google...'
        };
      }

      if (!authRes.success || !authRes.email) {
        return {
          success: false,
          message: authRes.message || 'Không thể xác thực tài khoản Google.'
        };
      }

      await storageInitTask;

      const emailLower = authRes.email.trim().toLowerCase();
      const displayName = authRes.displayName || null;
      const uid = authRes.uid || null;
      const deviceId = getDeviceId();
      const deviceLabel = getDeviceLabel();

      // 1. Ưu tiên cấp phiên tốc độ cao & khóa 1 thiết bị nguyên tử trên Cloud Firestore
      const cloudAuthTimeoutMs = isLikelyMobileDevice() ? 25000 : 14000;
      if (authRes.cloudReady && authRes.fbUser && !FirestoreSyncService.isQuotaExhausted()) {
        const cloudAttemptStartMs = Date.now();
        let cloudRes = await FirestoreSyncService.loginWithGoogleIdentityOnCloud(
          authRes.fbUser,
          deviceId,
          deviceLabel,
          forceFlag,
          cloudAuthTimeoutMs
        );

        if (
          !cloudRes.handled &&
          Date.now() - cloudAttemptStartMs < 8000 &&
          !FirestoreSyncService.isQuotaExhausted() &&
          (typeof navigator === 'undefined' || navigator.onLine)
        ) {
          cloudRes = await FirestoreSyncService.loginWithGoogleIdentityOnCloud(
            authRes.fbUser,
            deviceId,
            deviceLabel,
            forceFlag,
            cloudAuthTimeoutMs
          );
        }

        if (
          cloudRes.handled &&
          cloudRes.conflict &&
          !forceFlag &&
          cloudRes.activeSession &&
          revokedLocalTokens.has(cloudRes.activeSession.sessionToken)
        ) {
          cloudRes = await FirestoreSyncService.loginWithGoogleIdentityOnCloud(
            authRes.fbUser,
            deviceId,
            deviceLabel,
            true,
            cloudAuthTimeoutMs
          );
        }

        if (cloudRes.handled) {
          if (!cloudRes.success || !cloudRes.user || !cloudRes.session) {
            if (!cloudRes.conflict) {
              await FirestoreSyncService.disconnectGoogleAccount().catch(() => {});
            }
            return {
              success: false,
              conflict: cloudRes.conflict,
              activeSession: cloudRes.activeSession,
              user: cloudRes.user,
              message: cloudRes.message || 'Không thể đăng nhập bằng tài khoản Google này.'
            };
          }

          pendingInvalidation = null;
          clearPersistedKickNotice();
          saveStoredUnifiedSession({
            user: cloudRes.user,
            session: cloudRes.session
          });
          {
            const prefKey = resolveDashboardPrefKey(cloudRes.user);
            setActiveDashboardPrefKey(prefKey);
            loadDashboardLayoutForUser(cloudRes.user);
            FirestoreSyncService.watchDashboardPreferences(prefKey);
            void FirestoreSyncService.syncDashboardPreferences(prefKey, { forcePull: true });
          }

          const loginEntry = createLoginHistoryEntry({
            user: cloudRes.user,
            userKey: cloudRes.session.userKey,
            deviceId: cloudRes.session.deviceId,
            deviceLabel: cloudRes.session.deviceLabel,
            loginAt: cloudRes.session.loginAt,
            loginAtMs: Date.parse(cloudRes.session.loginAt) || cloudRes.session.issuedAtMs || Date.now(),
            authUid: uid || cloudRes.user.authUid || undefined,
            method: 'google',
            replacedDeviceLabel: cloudRes.replacedSession?.deviceLabel
          });
          StorageService.appendLoginHistoryEntries([loginEntry]);
          void FirestoreSyncService.recordLoginHistoryToCloud([loginEntry]);

          // Đồng bộ ngầm tài khoản Google lên máy chủ /api để luôn đồng nhất dữ liệu
          void fetch('/api/auth/google-login', {
            method: 'POST',
            cache: 'no-store',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              email: emailLower,
              displayName,
              uid,
              deviceId,
              deviceLabel,
              sessionToken: cloudRes.session.sessionToken,
              issuedAtMs: cloudRes.session.issuedAtMs,
              localUsers: StorageService.getUsers(),
              forceLogoutOtherDevice: true
            })
          }).catch(() => {});

          try {
            authChannel?.postMessage({
              type: 'auth:session_replaced',
              userId: cloudRes.user.id,
              userKey: cloudRes.session.userKey,
              deviceId: cloudRes.session.deviceId,
              activeSessionToken: cloudRes.session.sessionToken,
              issuedAtMs: cloudRes.session.issuedAtMs,
              deviceLabel: cloudRes.session.deviceLabel,
              loginAt: cloudRes.session.loginAt
            });
          } catch {
            // ignore
          }

          resetWsReconnectBudget();
          connectWebSocket(true);
          sendWsAuthCheck();

          // Nhường trình duyệt render giao diện chính ngay lập tức rồi mới kiểm tra đồng bộ Cloud dưới nền
          setTimeout(() => {
            void reconcileInternal({
              trigger: 'startup',
              skipLocalServer: true,
              forceManifestRefresh: true
            });
          }, 120);

          return {
            success: true,
            user: cloudRes.user,
            replacedSession: cloudRes.replacedSession,
            message: cloudRes.message
          };
        }

        // TUYỆT ĐỐI không hạ xuống máy chủ cục bộ /api hoặc static- khi đang online và Cloud không hết quota,
        // tránh trường hợp thiết bị thứ 2 vượt qua khóa phiên 1 thiết bị trên Cloud!
        if ((typeof navigator === 'undefined' || navigator.onLine) && !FirestoreSyncService.isQuotaExhausted()) {
          return {
            success: false,
            message:
              'Không thể xác minh trạng thái đăng nhập trên Cloud Firestore do mạng chậm hoặc gián đoạn. Vui lòng thử lại sau giây lát.'
          };
        }
      }

      // 2. Fallback qua máy chủ /api/auth/google-login (chỉ khi ngoại tuyến hoặc Cloud Firestore chạm hạn mức/giới hạn gói)
      try {
        const localUsers = StorageService.getUsers();
        const attemptGoogleServerLogin = (forceOther: boolean) =>
          fetchJson<{
            success: boolean;
            conflict?: boolean;
            activeSession?: ActiveUserSession;
            message: string;
            user?: User;
            session?: ActiveUserSession;
            replacedSession?: ActiveUserSession;
            users?: User[];
          }>('/api/auth/google-login', {
            method: 'POST',
            timeoutMs: 4000,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              email: emailLower,
              displayName,
              uid,
              deviceId,
              deviceLabel,
              localUsers,
              forceLogoutOtherDevice: forceOther
            })
          });

        let res = await attemptGoogleServerLogin(forceFlag);
        if (
          res.conflict &&
          !forceFlag &&
          res.activeSession &&
          revokedLocalTokens.has(res.activeSession.sessionToken)
        ) {
          res = await attemptGoogleServerLogin(true);
        }

        if (!res.success || !res.user || !res.session) {
          if (!res.conflict) {
            await FirestoreSyncService.disconnectGoogleAccount().catch(() => {});
          }
          return {
            success: false,
            conflict: Boolean(res.conflict),
            activeSession: res.activeSession,
            user: res.user,
            message: res.message || 'Không thể đăng nhập bằng tài khoản Google này.'
          };
        }

        pendingInvalidation = null;
        clearPersistedKickNotice();
        const issuedServerSession = res.session;
        saveStoredUnifiedSession({
          user: res.user,
          session: issuedServerSession
        });

        const serverLoginEntry = createLoginHistoryEntry({
          user: res.user,
          userKey: issuedServerSession.userKey,
          deviceId: issuedServerSession.deviceId,
          deviceLabel: issuedServerSession.deviceLabel,
          loginAt: issuedServerSession.loginAt,
          loginAtMs: Date.parse(issuedServerSession.loginAt) || issuedServerSession.issuedAtMs || Date.now(),
          authUid: uid || res.user.authUid || undefined,
          method: 'google',
          replacedDeviceLabel: res.replacedSession?.deviceLabel
        });
        StorageService.appendLoginHistoryEntries([serverLoginEntry]);
        if (authRes.fbUser && !FirestoreSyncService.isQuotaExhausted()) {
          void FirestoreSyncService.recordLoginHistoryToCloud([serverLoginEntry]);
        }

        if (Array.isArray(res.users) && res.users.length > 0) {
          StorageService.applyRemoteMeta({ users: res.users });
        } else {
          StorageService.applyRemoteMeta({ users: [res.user] });
        }

        try {
          authChannel?.postMessage({
            type: 'auth:session_replaced',
            userKey: issuedServerSession.userKey,
            activeSessionToken: issuedServerSession.sessionToken,
            issuedAtMs: issuedServerSession.issuedAtMs,
            deviceLabel: issuedServerSession.deviceLabel,
            loginAt: issuedServerSession.loginAt
          });
        } catch {
          // ignore
        }

        connectWebSocket();
        sendWsAuthCheck();

        // Mở giao diện chính ngay tức thì, đồng bộ phiên lên Cloud và dữ liệu kho hoàn toàn dưới nền (bỏ qua Cloud nếu đang tạm dừng do Spark/Quota)
        setTimeout(() => {
          if (
            authRes.fbUser &&
            !FirestoreSyncService.isQuotaExhausted() &&
            FirestoreSyncService.hasAuthenticatedCloudUser()
          ) {
            void FirestoreSyncService.syncActiveSessionToCloudIfConnected(issuedServerSession)
              .catch(() => {})
              .finally(() => {
                void reconcileInternal({ trigger: 'startup', forceManifestRefresh: true });
              });
          } else {
            void reconcileInternal({ trigger: 'startup' });
          }
        }, 120);

        return {
          success: true,
          user: res.user,
          replacedSession: res.replacedSession,
          message: res.message
        };
      } catch {
        // 3. Fallback cục bộ an toàn khi triển khai tĩnh không có /api
        const nowMs = Date.now();
        const resolved = resolveGoogleUserRecord(StorageService.getUsers(), {
          email: emailLower,
          displayName,
          uid,
          nowMs
        });
        if (!resolved.allowed) {
          await FirestoreSyncService.disconnectGoogleAccount().catch(() => {});
          return {
            success: false,
            message: resolved.message || 'Tài khoản Google này đang bị khóa truy cập.'
          };
        }

        const matched =
          resolved.isNew || resolved.mutated
            ? StorageService.upsertGoogleUser(resolved.user)
            : resolved.user;
        const userKey = resolveConsistentSessionKey({
          user: matched,
          email: emailLower,
          firebaseEmail: authRes.email
        });
        const staticMap = getStaticSessionsMap();
        const prevStatic = staticMap[userKey];

        if (
          prevStatic &&
          prevStatic.deviceId !== deviceId &&
          !revokedLocalTokens.has(prevStatic.sessionToken) &&
          isSessionHeartbeatFresh(nowMs, prevStatic.lastSeenAt, STATIC_TTL_MS) &&
          !forceFlag
        ) {
          return {
            success: false,
            conflict: true,
            activeSession: prevStatic,
            user: matched,
            message: `Tài khoản Google "${emailLower}" hiện đang mở trên ${prevStatic.deviceLabel || 'thiết bị khác'}. Nhấn nút bên dưới để đăng xuất thiết bị kia và tiếp tục.`
          };
        }

        const issuedAtMs = Math.max(
          nowMs,
          (Number(matched.sessionRevokedAt) || 0) + 2,
          (Number(prevStatic?.issuedAtMs) || 0) + 2
        );
        const nowIso = new Date(issuedAtMs).toISOString();
        const staticSession: ActiveUserSession = {
          userId: matched.id,
          username: matched.username,
          userKey,
          sessionToken: `static-${issuedAtMs}-${Math.random().toString(36).slice(2, 10)}`,
          issuedAtMs,
          deviceId,
          deviceLabel,
          loginAt: nowIso,
          lastSeenAt: nowMs
        };

        saveStaticSessionEntry(userKey, staticSession);
        pendingInvalidation = null;
        clearPersistedKickNotice();
        saveStoredUnifiedSession({
          user: matched,
          session: staticSession
        });

        const fallbackLoginEntry = createLoginHistoryEntry({
          user: matched,
          userKey: staticSession.userKey,
          deviceId: staticSession.deviceId,
          deviceLabel: staticSession.deviceLabel,
          loginAt: staticSession.loginAt,
          loginAtMs: staticSession.issuedAtMs || nowMs,
          authUid: uid || matched.authUid || undefined,
          method: 'google',
          replacedDeviceLabel: prevStatic && prevStatic.deviceId !== deviceId ? prevStatic.deviceLabel : undefined
        });
        StorageService.appendLoginHistoryEntries([fallbackLoginEntry]);
        if (authRes.fbUser && !FirestoreSyncService.isQuotaExhausted()) {
          void FirestoreSyncService.recordLoginHistoryToCloud([fallbackLoginEntry]);
        }

        setTimeout(() => {
          if (!FirestoreSyncService.isQuotaExhausted()) {
            void reconcileInternal({ trigger: 'startup', forceManifestRefresh: true });
          }
        }, 120);

        return {
          success: true,
          user: matched,
          replacedSession: prevStatic && prevStatic.deviceId !== deviceId ? prevStatic : undefined,
          message: `Đăng nhập thành công với ${emailLower}!`
        };
      }
    } finally {
      FirestoreSyncService.endInteractiveAuth();
      finishAuthTransition();
    }
  },

  isResumingGoogleRedirect(): boolean {
    return isResumingRedirectFlag;
  },

  subscribeRedirectResumeState(listener: (resuming: boolean) => void): () => void {
    redirectResumeListeners.add(listener);
    try {
      listener(isResumingRedirectFlag);
    } catch {
      // ignore
    }
    return () => {
      redirectResumeListeners.delete(listener);
    };
  },

  async resumePendingGoogleRedirectLogin(): Promise<LoginServerResult | null> {
    if (pendingRedirectResumePromise) {
      return pendingRedirectResumePromise;
    }

    const runResume = async (): Promise<LoginServerResult | null> => {
      const hadPendingFlag = FirestoreSyncService.hasPendingGoogleRedirect();
      setResumingRedirectState(hadPendingFlag);
      authTransitionCount++;
      FirestoreSyncService.beginInteractiveAuth();
      try {
        const redirectRes = await FirestoreSyncService.consumePendingGoogleRedirect();
        if (!redirectRes.hasResult || !redirectRes.fbUser || !redirectRes.fbUser.email) {
          return null;
        }
        setResumingRedirectState(true);
        const forceFlag = Boolean(redirectRes.forceLogoutOtherDevice);

        await StorageService.init();
        const fbUser = redirectRes.fbUser;
        const emailLower = fbUser.email!.trim().toLowerCase();
        const displayName = fbUser.displayName || null;
        const uid = fbUser.uid || null;
        const deviceId = getDeviceId();
        const deviceLabel = getDeviceLabel();

        const cloudAuthTimeoutMs = isLikelyMobileDevice() ? 25000 : 14000;
        const cloudAttemptStartMs = Date.now();
        let cloudRes = await FirestoreSyncService.loginWithGoogleIdentityOnCloud(
          fbUser,
          deviceId,
          deviceLabel,
          forceFlag,
          cloudAuthTimeoutMs
        );
        if (
          !cloudRes.handled &&
          Date.now() - cloudAttemptStartMs < 8000 &&
          !FirestoreSyncService.isQuotaExhausted() &&
          (typeof navigator === 'undefined' || navigator.onLine)
        ) {
          cloudRes = await FirestoreSyncService.loginWithGoogleIdentityOnCloud(
            fbUser,
            deviceId,
            deviceLabel,
            forceFlag,
            cloudAuthTimeoutMs
          );
        }
      if (
        cloudRes.handled &&
        cloudRes.conflict &&
        !forceFlag &&
        cloudRes.activeSession &&
        revokedLocalTokens.has(cloudRes.activeSession.sessionToken)
      ) {
        cloudRes = await FirestoreSyncService.loginWithGoogleIdentityOnCloud(
          fbUser,
          deviceId,
          deviceLabel,
          true,
          cloudAuthTimeoutMs
        );
      }

      if (cloudRes.handled) {
        if (!cloudRes.success || !cloudRes.user || !cloudRes.session) {
          if (!cloudRes.conflict) {
            await FirestoreSyncService.disconnectGoogleAccount().catch(() => {});
          }
          return {
            success: false,
            conflict: cloudRes.conflict,
            activeSession: cloudRes.activeSession,
            user: cloudRes.user,
            message: cloudRes.message || 'Không thể đăng nhập bằng tài khoản Google này.'
          };
        }

        pendingInvalidation = null;
        clearPersistedKickNotice();
        saveStoredUnifiedSession({
          user: cloudRes.user,
          session: cloudRes.session
        });

        const redirectLoginEntry = createLoginHistoryEntry({
          user: cloudRes.user,
          userKey: cloudRes.session.userKey,
          deviceId: cloudRes.session.deviceId,
          deviceLabel: cloudRes.session.deviceLabel,
          loginAt: cloudRes.session.loginAt,
          loginAtMs: Date.parse(cloudRes.session.loginAt) || cloudRes.session.issuedAtMs || Date.now(),
          authUid: uid || cloudRes.user.authUid || undefined,
          method: 'google',
          replacedDeviceLabel: cloudRes.replacedSession?.deviceLabel
        });
        StorageService.appendLoginHistoryEntries([redirectLoginEntry]);
        void FirestoreSyncService.recordLoginHistoryToCloud([redirectLoginEntry]);

        resetWsReconnectBudget();
        connectWebSocket(true);
        sendWsAuthCheck();

        setTimeout(() => {
          void reconcileInternal({
            trigger: 'startup',
            skipLocalServer: true,
            forceManifestRefresh: true
          });
        }, 120);

        return {
          success: true,
          user: cloudRes.user,
          replacedSession: cloudRes.replacedSession,
          message: cloudRes.message
        };
      }

      if ((typeof navigator === 'undefined' || navigator.onLine) && !FirestoreSyncService.isQuotaExhausted()) {
        return {
          success: false,
          message:
            'Không thể xác minh trạng thái đăng nhập trên Cloud Firestore do mạng chậm hoặc gián đoạn. Vui lòng thử lại sau giây lát.'
        };
      }

      // Fallback cục bộ qua máy chủ hoặc Storage chỉ khi ngoại tuyến hoặc Cloud chạm hạn mức
      try {
        const res = await fetchJson<{
          success: boolean;
          conflict?: boolean;
          activeSession?: ActiveUserSession;
          message: string;
          user?: User;
          session?: ActiveUserSession;
          replacedSession?: ActiveUserSession;
          users?: User[];
        }>('/api/auth/google-login', {
          method: 'POST',
          timeoutMs: 4000,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            email: emailLower,
            displayName,
            uid,
            deviceId,
            deviceLabel,
            localUsers: StorageService.getUsers(),
            forceLogoutOtherDevice: forceFlag
          })
        });

        if (res.success && res.user && res.session) {
          pendingInvalidation = null;
          clearPersistedKickNotice();
          saveStoredUnifiedSession({
            user: res.user,
            session: res.session
          });
          const redirectServerEntry = createLoginHistoryEntry({
            user: res.user,
            userKey: res.session.userKey,
            deviceId: res.session.deviceId,
            deviceLabel: res.session.deviceLabel,
            loginAt: res.session.loginAt,
            loginAtMs: Date.parse(res.session.loginAt) || res.session.issuedAtMs || Date.now(),
            authUid: uid || res.user.authUid || undefined,
            method: 'google',
            replacedDeviceLabel: res.replacedSession?.deviceLabel
          });
          StorageService.appendLoginHistoryEntries([redirectServerEntry]);
          if (!FirestoreSyncService.isQuotaExhausted()) {
            void FirestoreSyncService.recordLoginHistoryToCloud([redirectServerEntry]);
          }
          if (Array.isArray(res.users) && res.users.length > 0) {
            StorageService.applyRemoteMeta({ users: res.users });
          } else {
            StorageService.applyRemoteMeta({ users: [res.user] });
          }
          resetWsReconnectBudget();
          connectWebSocket(true);
          sendWsAuthCheck();
          setTimeout(() => {
            void FirestoreSyncService.syncActiveSessionToCloudIfConnected(res.session!)
              .catch(() => {})
              .finally(() => {
                void reconcileInternal({ trigger: 'startup', forceManifestRefresh: true });
              });
          }, 120);
          return {
            success: true,
            user: res.user,
            replacedSession: res.replacedSession,
            message: res.message
          };
        }
        return {
          success: false,
          conflict: Boolean(res.conflict),
          activeSession: res.activeSession,
          user: res.user,
          message: res.message || 'Không thể đăng nhập bằng tài khoản Google này.'
        };
      } catch {
        const resolved = resolveGoogleUserRecord(StorageService.getUsers(), {
          email: emailLower,
          displayName,
          uid,
          nowMs: Date.now()
        });
        if (!resolved.allowed) {
          await FirestoreSyncService.disconnectGoogleAccount().catch(() => {});
          return {
            success: false,
            message: resolved.message || 'Tài khoản Google này đang bị khóa truy cập.'
          };
        }
        const matched =
          resolved.isNew || resolved.mutated
            ? StorageService.upsertGoogleUser(resolved.user)
            : resolved.user;
        const userKey = resolveConsistentSessionKey({
          user: matched,
          email: emailLower,
          firebaseEmail: fbUser.email
        });
        const nowMs = Date.now();
        const staticSession: ActiveUserSession = {
          userId: matched.id,
          username: matched.username,
          userKey,
          sessionToken: `static-${nowMs}-${Math.random().toString(36).slice(2, 10)}`,
          issuedAtMs: nowMs,
          deviceId,
          deviceLabel,
          loginAt: new Date(nowMs).toISOString(),
          lastSeenAt: nowMs
        };
        saveStaticSessionEntry(userKey, staticSession);
        pendingInvalidation = null;
        clearPersistedKickNotice();
        saveStoredUnifiedSession({ user: matched, session: staticSession });
        setTimeout(() => {
          void reconcileInternal({ trigger: 'startup', forceManifestRefresh: true });
        }, 120);
        return {
          success: true,
          user: matched,
          message: `Đăng nhập thành công với ${emailLower}!`
        };
      }
      } finally {
        FirestoreSyncService.endInteractiveAuth();
        finishAuthTransition();
        setResumingRedirectState(false);
        pendingRedirectResumePromise = null;
      }
    };

    pendingRedirectResumePromise = runResume();
    return pendingRedirectResumePromise;
  },

  async requestLogoutOtherDeviceWithGoogle(): Promise<{ success: boolean; message: string }> {
    authTransitionCount++;
    FirestoreSyncService.beginInteractiveAuth();
    const deviceId = getDeviceId();
    const deviceLabel = getDeviceLabel();

    try {
      let fbUser = FirestoreSyncService.getCurrentFirebaseUser();
      if (!fbUser || !fbUser.email) {
        const authRes = await FirestoreSyncService.authenticateGooglePopup({
          forceSelectAccount: true,
          reuseExistingIfAvailable: false
        });
        if (!authRes.success || !authRes.fbUser || !authRes.email) {
          return {
            success: false,
            message: authRes.message || 'Vui lòng xác thực tài khoản Google để đăng xuất thiết bị kia.'
          };
        }
        fbUser = authRes.fbUser;
      }

      await StorageService.init();
      const emailLower = (fbUser.email || '').trim().toLowerCase();
      if (!emailLower) {
        return {
          success: false,
          message: 'Không đọc được địa chỉ email từ tài khoản Google.'
        };
      }

      const cloudRes = await FirestoreSyncService.requestLogoutOtherDeviceByGoogleWithCloud(
        fbUser,
        deviceLabel
      );
      if (cloudRes.handled && cloudRes.success) {
        void fetch('/api/auth/force-logout', {
          method: 'POST',
          cache: 'no-store',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            googleEmail: emailLower,
            deviceId,
            deviceLabel,
            localUsers: StorageService.getUsers()
          })
        }).catch(() => {});
        return {
          success: true,
          message: cloudRes.message
        };
      }
      if (cloudRes.handled && !cloudRes.success) {
        return {
          success: false,
          message: cloudRes.message
        };
      }

      const res = await fetchJson<{
        success: boolean;
        message: string;
        users?: User[];
      }>('/api/auth/force-logout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          googleEmail: emailLower,
          deviceId,
          deviceLabel,
          localUsers: StorageService.getUsers()
        })
      });

      if (Array.isArray(res.users) && res.users.length > 0) {
        StorageService.applyRemoteMeta({ users: res.users });
      }
      return {
        success: res.success,
        message:
          res.message ||
          (res.success
            ? 'Đã đăng xuất phiên trên thiết bị kia thành công!'
            : 'Không thể gửi yêu cầu đăng xuất thiết bị kia.')
      };
    } catch {
      return {
        success: false,
        message: 'Không thể kết nối để đăng xuất thiết bị kia. Bạn có thể nhấn trực tiếp "Đăng xuất thiết bị kia & Tiếp tục".'
      };
    } finally {
      FirestoreSyncService.endInteractiveAuth();
      finishAuthTransition();
    }
  },

  getUnifiedSession(): UnifiedAuthSession | null {
    return getStoredUnifiedSession();
  },

  updateUnifiedSessionUser(updatedUser: User): void {
    const current = getStoredUnifiedSession();
    if (!current) return;
    if (
      current.user.id === updatedUser.id ||
      normUserKey(current.user.username) === normUserKey(updatedUser.username)
    ) {
      saveStoredUnifiedSession({
        user: updatedUser,
        session: current.session
      });
    }
  },

  async verifyCurrentSession(): Promise<void> {
    await verifySessionHeartbeat(true);
  },

  getPersistedKickNotice(): SessionInvalidationInfo | null {
    return readPersistedKickNotice();
  },

  clearPersistedKickNotice(): void {
    clearPersistedKickNotice();
  },

  async loginWithServer(
    username: string,
    password: string,
    options?: { forceLogoutOtherDevice?: boolean; preferLocalOnly?: boolean }
  ): Promise<LoginServerResult> {
    authTransitionCount++;
    const cleanUsername = String(username || '').normalize('NFC').trim();
    const deviceId = getDeviceId();
    const deviceLabel = getDeviceLabel();
    const forceLogoutOtherDevice = Boolean(options?.forceLogoutOtherDevice);
    const preferLocalOnly = Boolean(options?.preferLocalOnly);

    try {
      await awaitPendingLogout(1800);

      // Nếu trình duyệt còn kẹt phiên cũ trong RAM/sessionStorage, thu hồi ngay trước khi tạo phiên mới
      const prevUnified = getStoredUnifiedSession();
      if (prevUnified) {
        rememberRevokedLocalToken(prevUnified.session.sessionToken);
        FirestoreSyncService.watchActiveSession(null);
        clearStoredUnifiedSession();
        void FirestoreSyncService.logoutFromCloud(prevUnified.session).catch(() => {});
        if (
          !prevUnified.session.sessionToken.startsWith('static-') &&
          !prevUnified.session.sessionToken.startsWith('cloud.')
        ) {
          void fetch('/api/auth/logout', {
            method: 'POST',
            keepalive: true,
            cache: 'no-store',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              userKey: prevUnified.session.userKey,
              sessionToken: prevUnified.session.sessionToken,
              deviceId: prevUnified.session.deviceId
            })
          }).catch(() => {});
        }
      }

      clearBrowserAuthCookiesAndArtifacts(cleanUsername);

      // Đảm bảo IndexedDB cục bộ đã sẵn sàng trước khi xác thực
      await StorageService.init();

      // Đường đi nhanh ưu tiên cục bộ (dự phòng khi Cloud/Spark gián đoạn hoặc người dùng chọn đăng nhập cục bộ):
      // Nếu tài khoản đã tồn tại trong IndexedDB cục bộ, xác thực tức thì mà không chờ mạng hay Firebase!
      if (preferLocalOnly) {
        const localUsersFast = StorageService.getUsers();
        const fastMatched = findMatchingUser(localUsersFast, cleanUsername);
        if (fastMatched) {
          if (!fastMatched.isActive) {
            return {
              success: false,
              message: 'Tài khoản này hiện đang bị khóa hoặc ngừng kích hoạt. Vui lòng liên hệ Admin.'
            };
          }
          if (!isPasswordMatch(fastMatched.password, password)) {
            return {
              success: false,
              message: 'Mật khẩu đăng nhập không chính xác. Vui lòng kiểm tra lại.'
            };
          }
          const nowMs = Date.now();
          const userKey = resolveConsistentSessionKey({
            user: fastMatched,
            fallbackKey: cleanUsername
          });
          const staticMap = getStaticSessionsMap();
          const prevStatic = staticMap[userKey];
          if (
            prevStatic &&
            prevStatic.deviceId !== deviceId &&
            !revokedLocalTokens.has(prevStatic.sessionToken) &&
            isSessionHeartbeatFresh(nowMs, prevStatic.lastSeenAt, STATIC_TTL_MS) &&
            !forceLogoutOtherDevice
          ) {
            return {
              success: false,
              conflict: true,
              activeSession: prevStatic,
              message: `Tài khoản "${fastMatched.username}" hiện đang đăng nhập trên ${prevStatic.deviceLabel || 'thiết bị khác'}. Vui lòng nhấn "Đăng xuất thiết bị kia & Đăng nhập tại đây" để tiếp tục.`
            };
          }
          const issuedAtMs = Math.max(
            nowMs,
            (Number(fastMatched.sessionRevokedAt) || 0) + 2,
            (Number(prevStatic?.issuedAtMs) || 0) + 2
          );
          const nowIso = new Date(issuedAtMs).toISOString();
          const staticSession: ActiveUserSession = {
            userId: fastMatched.id,
            username: fastMatched.username,
            userKey,
            sessionToken: `static-${issuedAtMs}-${Math.random().toString(36).slice(2, 10)}`,
            issuedAtMs,
            deviceId,
            deviceLabel,
            loginAt: nowIso,
            lastSeenAt: nowMs
          };
          saveStaticSessionEntry(userKey, staticSession);
          pendingInvalidation = null;
          clearPersistedKickNotice();
          saveStoredUnifiedSession({
            user: fastMatched,
            session: staticSession
          });
          try {
            authChannel?.postMessage({
              type: 'auth:session_replaced',
              userKey,
              activeSessionToken: staticSession.sessionToken,
              issuedAtMs,
              deviceLabel,
              loginAt: nowIso
            });
          } catch {
            // ignore
          }
          return {
            success: true,
            message: 'Đăng nhập cục bộ thành công! Toàn bộ dữ liệu lưu trên máy đã sẵn sàng.',
            user: fastMatched,
            replacedSession: prevStatic && prevStatic.deviceId !== deviceId ? prevStatic : undefined
          };
        }
      }

      if (!preferLocalOnly && !FirestoreSyncService.isQuotaExhausted()) {
        await FirestoreSyncService.ensureReadyForAuth(1800);
      }

      // Ưu tiên Cloud Firestore nếu thiết bị có phiên Google Đám mây hợp lệ và Cloud không bị giới hạn; nếu lỗi tự động chuyển tiếp xuống /api/auth/login
      if (
        !preferLocalOnly &&
        !FirestoreSyncService.isQuotaExhausted() &&
        FirestoreSyncService.canAttemptCloudAuth()
      ) {
        try {
          let cloudRes = await FirestoreSyncService.loginWithCloud(
            cleanUsername,
            password,
            deviceId,
            deviceLabel,
            forceLogoutOtherDevice
          );
          if (
            cloudRes.handled &&
            cloudRes.conflict &&
            !forceLogoutOtherDevice &&
            cloudRes.activeSession &&
            revokedLocalTokens.has(cloudRes.activeSession.sessionToken)
          ) {
            cloudRes = await FirestoreSyncService.loginWithCloud(
              cleanUsername,
              password,
              deviceId,
              deviceLabel,
              true
            );
          }
          if (cloudRes.handled) {
            if (!cloudRes.success || !cloudRes.user || !cloudRes.session) {
              return {
                success: false,
                conflict: Boolean(cloudRes.conflict),
                activeSession: cloudRes.activeSession,
                message: cloudRes.message || 'Đăng nhập không thành công.'
              };
            }

            pendingInvalidation = null;
            clearPersistedKickNotice();
            saveStoredUnifiedSession({
              user: cloudRes.user,
              session: cloudRes.session
            });

            const accountCloudEntry = createLoginHistoryEntry({
              user: cloudRes.user,
              userKey: cloudRes.session.userKey,
              deviceId: cloudRes.session.deviceId,
              deviceLabel: cloudRes.session.deviceLabel,
              loginAt: cloudRes.session.loginAt,
              loginAtMs: Date.parse(cloudRes.session.loginAt) || cloudRes.session.issuedAtMs || Date.now(),
              authUid: FirestoreSyncService.getCurrentFirebaseUser()?.uid || cloudRes.user.authUid || undefined,
              method: 'account' as LoginHistoryMethod,
              replacedDeviceLabel: cloudRes.replacedSession?.deviceLabel
            });
            StorageService.appendLoginHistoryEntries([accountCloudEntry]);
            void FirestoreSyncService.recordLoginHistoryToCloud([accountCloudEntry]);

            try {
              authChannel?.postMessage({
                type: 'auth:session_replaced',
                userKey: cloudRes.session.userKey,
                activeSessionToken: cloudRes.session.sessionToken,
                issuedAtMs: cloudRes.session.issuedAtMs,
                deviceLabel: cloudRes.session.deviceLabel,
                loginAt: cloudRes.session.loginAt
              });
            } catch {
              // ignore
            }

            resetWsReconnectBudget();
            connectWebSocket(true);
            sendWsAuthCheck();

            queueMicrotask(() => {
              void reconcileInternal({
                trigger: 'startup',
                skipLocalServer: true,
                forceManifestRefresh: true
              });
            });

            return {
              success: true,
              message: cloudRes.message,
              user: cloudRes.user,
              replacedSession: cloudRes.replacedSession
            };
          }
        } catch (cloudLoginErr) {
          console.warn('Cloud login skipped, falling back to /api/auth/login:', cloudLoginErr);
        }
      }

      const localUsers = StorageService.getUsers();
      const attemptLogin = (forceFlag: boolean) =>
        fetchJson<{
          success: boolean;
          conflict?: boolean;
          code?: string;
          activeSession?: ActiveUserSession;
          message: string;
          user?: User;
          session?: ActiveUserSession;
          replacedSession?: ActiveUserSession;
          users?: User[];
        }>('/api/auth/login', {
          method: 'POST',
          timeoutMs: 4000,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            username: cleanUsername,
            password,
            deviceId,
            deviceLabel,
            localUsers,
            forceLogoutOtherDevice: forceFlag
          })
        });

      let res = await attemptLogin(forceLogoutOtherDevice);

      if (
        res.conflict &&
        !forceLogoutOtherDevice &&
        res.activeSession &&
        revokedLocalTokens.has(res.activeSession.sessionToken)
      ) {
        res = await attemptLogin(true);
      }

      if (!res.success || !res.user || !res.session) {
        const isNotFoundErr =
          !res.conflict &&
          Boolean(res.message) &&
          res.message.toLowerCase().includes('không tồn tại');
        const cloudDisconnected = !FirestoreSyncService.isCloudConnected();

        if (isNotFoundErr && cloudDisconnected) {
          return {
            success: false,
            needsCloudConnect: true,
            message: `Tài khoản "${cleanUsername}" chưa được đồng bộ về trình duyệt Chrome này. Hãy nhấn nút "Kết nối Đám mây & Đăng nhập ngay" bên dưới (chỉ cần 1 lần trên máy tính này) để tải danh sách tài khoản mới nhất từ đám mây và tự động đăng nhập!`
          };
        }

        return {
          success: false,
          conflict: Boolean(res.conflict),
          activeSession: res.activeSession,
          message: res.message || 'Đăng nhập không thành công.'
        };
      }

      pendingInvalidation = null;
      clearPersistedKickNotice();
      saveStoredUnifiedSession({
        user: res.user,
        session: res.session
      });

      if (Array.isArray(res.users) && res.users.length > 0) {
        StorageService.applyRemoteMeta({ users: res.users });
      } else {
        StorageService.applyRemoteMeta({ users: [res.user] });
      }

      try {
        authChannel?.postMessage({
          type: 'auth:session_replaced',
          userKey: res.session.userKey,
          activeSessionToken: res.session.sessionToken,
          issuedAtMs: res.session.issuedAtMs,
          deviceLabel: res.session.deviceLabel,
          loginAt: res.session.loginAt
        });
      } catch {
        // ignore
      }

      connectWebSocket();
      sendWsAuthCheck();
      queueMicrotask(() => {
        void reconcileInternal();
      });

      return {
        success: true,
        message: res.message,
        user: res.user,
        replacedSession: res.replacedSession
      };
    } catch {
      // Fallback xác thực an toàn trên dữ liệu cục bộ nếu máy chủ /api chưa phản hồi (vd: môi trường tĩnh hoặc mạng chập chờn)
      const localUsers = StorageService.getUsers();
      const matched = findMatchingUser(localUsers, cleanUsername);
      if (!matched) {
        return {
          success: false,
          needsCloudConnect: !FirestoreSyncService.isCloudConnected(),
          message: `Tài khoản "${cleanUsername}" chưa có trên trình duyệt Chrome này. Hãy nhấn "Kết nối Đám mây & Đăng nhập ngay" bên dưới để tải danh sách tài khoản từ đám mây về máy tính!`
        };
      }
      if (!matched.isActive) {
        return {
          success: false,
          message: 'Tài khoản này hiện đang bị khóa hoặc ngừng kích hoạt. Vui lòng liên hệ Admin.'
        };
      }
      if (!isPasswordMatch(matched.password, password)) {
        return {
          success: false,
          message: 'Mật khẩu đăng nhập không chính xác. Vui lòng kiểm tra lại.'
        };
      }

      const nowMs = Date.now();
      const userKey = resolveConsistentSessionKey({
        user: matched,
        fallbackKey: cleanUsername
      });
      const staticMap = getStaticSessionsMap();
      const prevStatic = staticMap[userKey];

      if (
        prevStatic &&
        prevStatic.deviceId !== deviceId &&
        !revokedLocalTokens.has(prevStatic.sessionToken) &&
        isSessionHeartbeatFresh(nowMs, prevStatic.lastSeenAt, STATIC_TTL_MS) &&
        !forceLogoutOtherDevice
      ) {
        return {
          success: false,
          conflict: true,
          activeSession: prevStatic,
          message: `Tài khoản "${matched.username}" hiện đang đăng nhập trên ${prevStatic.deviceLabel || 'thiết bị khác'}. Vui lòng nhấn "Yêu cầu đăng xuất trên thiết bị kia" để tiếp tục.`
        };
      }

      const issuedAtMs = Math.max(
        nowMs,
        (Number(matched.sessionRevokedAt) || 0) + 2,
        (Number(prevStatic?.issuedAtMs) || 0) + 2
      );
      const nowIso = new Date(issuedAtMs).toISOString();

      const staticSession: ActiveUserSession = {
        userId: matched.id,
        username: matched.username,
        userKey,
        sessionToken: `static-${issuedAtMs}-${Math.random().toString(36).slice(2, 10)}`,
        issuedAtMs,
        deviceId,
        deviceLabel,
        loginAt: nowIso,
        lastSeenAt: nowMs
      };

      saveStaticSessionEntry(userKey, staticSession);
      pendingInvalidation = null;
      clearPersistedKickNotice();
      saveStoredUnifiedSession({
        user: matched,
        session: staticSession
      });

      try {
        authChannel?.postMessage({
          type: 'auth:session_replaced',
          userKey,
          activeSessionToken: staticSession.sessionToken,
          issuedAtMs,
          deviceLabel,
          loginAt: nowIso
        });
      } catch {
        // ignore
      }

      return {
        success: true,
        message: 'Đăng nhập thành công!',
        user: matched,
        replacedSession: prevStatic
      };
    } finally {
      finishAuthTransition();
    }
  },

  async requestLogoutOtherDevice(
    username: string,
    password: string
  ): Promise<{ success: boolean; message: string }> {
    authTransitionCount++;
    const deviceId = getDeviceId();
    const deviceLabel = getDeviceLabel();

    try {
      await StorageService.init();
      if (!FirestoreSyncService.isQuotaExhausted()) {
        await FirestoreSyncService.ensureReadyForAuth(1800);
      }

      if (!FirestoreSyncService.isQuotaExhausted() && FirestoreSyncService.canAttemptCloudAuth()) {
        const cloudRes = await FirestoreSyncService.requestLogoutOtherDeviceWithCloud(
          username,
          password,
          deviceLabel
        );
        if (cloudRes.handled) {
          if (cloudRes.success) {
            const matchedCloud = findMatchingUser(StorageService.getUsers(), username);
            const targetKey = resolveConsistentSessionKey({
              user: matchedCloud,
              fallbackKey: username,
              firebaseEmail: FirestoreSyncService.getCurrentFirebaseUser()?.email
            });
            const current = getStoredUnifiedSession();
            if (current && isSameSessionAccount(current, { userKey: targetKey, userId: matchedCloud?.id, username: matchedCloud?.username || username })) {
              clearStoredUnifiedSession();
            }
          }
          return {
            success: cloudRes.success,
            message: cloudRes.message
          };
        }
      }

      const localUsers = StorageService.getUsers();
      const res = await fetchJson<{
        success: boolean;
        message: string;
        users?: User[];
      }>('/api/auth/force-logout', {
        method: 'POST',
        timeoutMs: 4000,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username,
          password,
          deviceId,
          deviceLabel,
          localUsers
        })
      });

      if (!res.success) {
        return {
          success: false,
          message: res.message || 'Không thể gửi yêu cầu đăng xuất thiết bị kia.'
        };
      }

      if (Array.isArray(res.users) && res.users.length > 0) {
        StorageService.applyRemoteMeta({ users: res.users });
      }

      const matchedLocal = findMatchingUser(StorageService.getUsers(), username);
      const targetKey = resolveConsistentSessionKey({
        user: matchedLocal,
        fallbackKey: username
      });
      const current = getStoredUnifiedSession();
      if (current && isSameSessionAccount(current, { userKey: targetKey, userId: matchedLocal?.id, username: matchedLocal?.username || username })) {
        clearStoredUnifiedSession();
      }

      try {
        authChannel?.postMessage({
          type: 'auth:session_force_logout',
          userKey: targetKey,
          userId: matchedLocal?.id,
          username: matchedLocal?.username || username,
          deviceLabel,
          at: new Date().toISOString()
        });
      } catch {
        // ignore
      }

      queueMicrotask(() => {
        void reconcileInternal();
      });

      return {
        success: true,
        message:
          res.message ||
          'Đã yêu cầu đăng xuất trên thiết bị kia thành công! Bạn có thể đăng nhập ngay bây giờ.'
      };
    } catch {
      const localUsers = StorageService.getUsers();
      const matched = findMatchingUser(localUsers, username);
      if (!matched) {
        return {
          success: false,
          message: `Tài khoản "${username}" không tồn tại trong hệ thống.`
        };
      }
      if (!isPasswordMatch(matched.password, password)) {
        return {
          success: false,
          message: 'Mật khẩu xác thực không chính xác.'
        };
      }
      const userKey = resolveConsistentSessionKey({
        user: matched,
        fallbackKey: username
      });
      saveStaticSessionEntry(userKey, null);
      try {
        authChannel?.postMessage({
          type: 'auth:session_force_logout',
          userKey,
          userId: matched.id,
          username: matched.username,
          deviceLabel,
          at: new Date().toISOString()
        });
      } catch {
        // ignore
      }
      return {
        success: true,
        message: 'Đã đăng xuất phiên trên thiết bị kia thành công! Bạn có thể đăng nhập ngay.'
      };
    } finally {
      finishAuthTransition();
    }
  },

  async forceLogoutOtherDevicesKeepCurrent(): Promise<{ success: boolean; message: string }> {
    const current = getStoredUnifiedSession();
    if (!current) {
      return { success: false, message: 'Chưa đăng nhập tài khoản.' };
    }

    authTransitionCount++;
    try {
      if (FirestoreSyncService.isCloudConnected()) {
        const cloudRes = await FirestoreSyncService.forceLogoutOthersKeepCurrentWithCloud(current);
        if (cloudRes.handled) {
          if (cloudRes.success && cloudRes.session) {
            saveStoredUnifiedSession({
              user: current.user,
              session: cloudRes.session
            });
          }
          return {
            success: cloudRes.success,
            message: cloudRes.message
          };
        }
      }

      if (current.session.sessionToken.startsWith('static-')) {
        const nowMs = Date.now();
        const refreshed: ActiveUserSession = {
          ...current.session,
          sessionToken: `static-${nowMs}-${Math.random().toString(36).slice(2, 10)}`,
          issuedAtMs: nowMs,
          lastSeenAt: nowMs
        };
        saveStaticSessionEntry(current.session.userKey, refreshed);
        saveStoredUnifiedSession({
          user: current.user,
          session: refreshed
        });
        try {
          authChannel?.postMessage({
            type: 'auth:session_force_logout',
            userKey: current.session.userKey,
            exceptSessionToken: refreshed.sessionToken,
            deviceLabel: current.session.deviceLabel,
            at: new Date(nowMs).toISOString()
          });
        } catch {
          // ignore
        }
        return {
          success: true,
          message: 'Đã yêu cầu đăng xuất trên mọi thiết bị khác thành công!'
        };
      }

      const res = await fetchJson<{
        success: boolean;
        message: string;
        user?: User;
        session?: ActiveUserSession;
        users?: User[];
      }>('/api/auth/force-logout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          keepCurrentSession: true,
          userKey: current.session.userKey,
          username: current.user.username,
          userId: current.user.id,
          sessionToken: current.session.sessionToken,
          deviceId: current.session.deviceId,
          deviceLabel: current.session.deviceLabel
        })
      });

      if (!res.success || !res.session) {
        return {
          success: false,
          message: res.message || 'Không thể yêu cầu đăng xuất thiết bị kia.'
        };
      }

      saveStoredUnifiedSession({
        user: res.user || current.user,
        session: res.session
      });

      if (Array.isArray(res.users) && res.users.length > 0) {
        StorageService.applyRemoteMeta({ users: res.users });
      }

      try {
        authChannel?.postMessage({
          type: 'auth:session_force_logout',
          userKey: res.session.userKey,
          exceptSessionToken: res.session.sessionToken,
          deviceLabel: res.session.deviceLabel,
          at: new Date().toISOString()
        });
      } catch {
        // ignore
      }

      sendWsAuthCheck();
      queueMicrotask(() => {
        void reconcileInternal();
      });

      return {
        success: true,
        message: res.message || 'Đã gửi yêu cầu đăng xuất thành công tới mọi thiết bị khác!'
      };
    } catch {
      return {
        success: false,
        message: 'Không thể kết nối máy chủ để gửi yêu cầu đăng xuất thiết bị kia.'
      };
    } finally {
      finishAuthTransition();
    }
  },

  async logoutFromServer(): Promise<void> {
    const logoutEpoch = ++authAttemptEpoch;
    const current = getStoredUnifiedSession();
    if (current?.session.sessionToken) {
      rememberRevokedLocalToken(current.session.sessionToken);
    }
    FirestoreSyncService.watchActiveSession(null);
    closeWebSocketCleanly();
    clearStoredUnifiedSession();
    clearBrowserAuthCookiesAndArtifacts(current?.session.userKey);
    writeStoredLastSyncTimestamp(0);
    lastLocalMutationTimestamp = 0;
    hasCompletedInitialLocalSync = false;
    clearStartupRetryTimer();
    startupRetryAttempt = 0;
    pendingReconcile = false;
    pendingRemoteReconcile = false;
    pendingForceManifestRefresh = false;
    lastKnownServerRev = 0;

    let releaseTask: Promise<void> | null = null;
    releaseTask = (async () => {
      authTransitionCount++;
      try {
        if (current) {
          // Giải phóng khóa phiên trên Cloud Firestore TRƯỚC khi signOut Firebase Auth để đảm bảo quyền ghi hợp lệ
          await Promise.race([
            FirestoreSyncService.logoutFromCloud(current.session),
            new Promise<void>((resolve) => setTimeout(resolve, 1200))
          ]);

          const staticMap = getStaticSessionsMap();
          if (staticMap[current.session.userKey]?.sessionToken === current.session.sessionToken) {
            saveStaticSessionEntry(current.session.userKey, null);
          }

          // Luôn dọn dẹp phiên trên máy chủ Express nội bộ để không bị kẹt phiên cũ khi đổi sang điện thoại
          if (!current.session.sessionToken.startsWith('static-')) {
            await Promise.race([
              fetch('/api/auth/logout', {
                method: 'POST',
                keepalive: true,
                cache: 'no-store',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  userKey: current.session.userKey,
                  sessionToken: current.session.sessionToken,
                  deviceId: current.session.deviceId
                })
              }).then(() => {}),
              new Promise<void>((resolve) => setTimeout(resolve, 1200))
            ]).catch(() => {});
          }
        }

        // Luôn đăng xuất hoàn toàn tài khoản Google khỏi Firebase Auth nếu người dùng chưa bấm phiên đăng nhập mới
        if (authAttemptEpoch === logoutEpoch) {
          await FirestoreSyncService.disconnectGoogleAccount().catch(() => {});
        }
      } finally {
        finishAuthTransition();
        if (releaseTask && inFlightLogoutPromise === releaseTask) {
          inFlightLogoutPromise = null;
        }
      }
    })();

    inFlightLogoutPromise = releaseTask;
    await releaseTask;
  },

  async resetBrowserAuthState(): Promise<{ success: boolean; message: string }> {
    authTransitionCount++;
    const resetEpoch = ++authAttemptEpoch;
    try {
      await this.logoutFromServer();
      memoryStaticSessions = {};
      if (typeof window !== 'undefined') {
        try {
          localStorage.removeItem(STATIC_SESSIONS_STORAGE_KEY);
        } catch {
          // ignore
        }
      }
      clearBrowserAuthCookiesAndArtifacts();

      if (authAttemptEpoch >= resetEpoch) {
        await FirestoreSyncService.disconnectGoogleAccount().catch(() => {});
      }

      return {
        success: true,
        message:
          'Đã thoát hoàn toàn phiên Google cũ và dọn sạch dữ liệu đăng nhập trên trình duyệt. Bạn có thể đăng nhập bằng Google ngay!'
      };
    } finally {
      finishAuthTransition();
    }
  },

  onSessionInvalidated(listener: (info: SessionInvalidationInfo) => void): () => void {
    sessionInvalidatedListeners.add(listener);
    if (pendingInvalidation) {
      const buffered = pendingInvalidation;
      pendingInvalidation = null;
      queueMicrotask(() => {
        try {
          listener(buffered);
        } catch {
          // ignore
        }
      });
    }
    return () => {
      sessionInvalidatedListeners.delete(listener);
    };
  },

  subscribeSyncState(listener: (syncing: boolean) => void): () => void {
    syncStateListeners.add(listener);
    try {
      listener(isSpinnerActive);
    } catch {
      // ignore
    }
    return () => {
      syncStateListeners.delete(listener);
    };
  },

  getSyncProgress(): SyncTransferProgress {
    return mergeSyncTransferProgress(
      FirestoreSyncService.getTransferProgress(),
      localTransferTracker.getSnapshot()
    );
  },

  subscribeSyncProgress(listener: (progress: SyncTransferProgress) => void): () => void {
    let latestCloud = FirestoreSyncService.getTransferProgress();
    let latestLocal = localTransferTracker.getSnapshot();
    const emitMerged = () => {
      try {
        listener(mergeSyncTransferProgress(latestCloud, latestLocal));
      } catch {
        // ignore
      }
    };
    const unsubCloud = FirestoreSyncService.subscribeTransferProgress((p) => {
      latestCloud = p;
      emitMerged();
    });
    const unsubLocal = localTransferTracker.subscribe((p) => {
      latestLocal = p;
      emitMerged();
    });
    emitMerged();
    return () => {
      unsubCloud();
      unsubLocal();
    };
  },

  getLastSyncTimestamp(): number {
    return lastSyncTimestamp;
  },

  subscribeOsd(listener: (osdList: OsdReceipt[]) => void): () => void {
    osdUpdateListeners.add(listener);
    try {
      listener(StorageService.getOsdReceipts());
    } catch {
      // ignore
    }
    return () => {
      osdUpdateListeners.delete(listener);
    };
  },

  getActorId(): string {
    const current = getStoredUnifiedSession();
    return current?.user?.username || current?.session?.deviceId || CLIENT_ID;
  },

  compareVersionVectors(v1?: VersionVector, v2?: VersionVector): VectorComparison {
    return compareVersionVectors(v1, v2);
  },

  mergeVersionVectors(v1?: VersionVector, v2?: VersionVector): VersionVector {
    return mergeVersionVectors(v1, v2);
  },

  incrementVersionVector(v: VersionVector | undefined, actorId?: string): VersionVector {
    return incrementVersionVector(v, actorId || this.getActorId());
  },

  resolveConcurrentOsd(curr: OsdReceipt, inc: OsdReceipt, actorId?: string): OsdReceipt {
    return resolveConcurrentOsd(curr, inc, actorId || this.getActorId());
  },

  getCachedLoginHistory(actingUser?: User | null): LoginHistoryEntry[] {
    const current = getStoredUnifiedSession();
    const actor = actingUser || current?.user || null;
    if (!isUserAdmin(actor)) return [];
    return enrichLoginHistoryEntriesWithUsers(
      StorageService.getLoginHistory(),
      StorageService.getUsers()
    );
  },

  async fetchAllUsersLoginHistory(
    actingUser?: User | null
  ): Promise<{ success: boolean; entries: LoginHistoryEntry[]; message?: string }> {
    const current = getStoredUnifiedSession();
    const actor = actingUser || current?.user || null;
    if (!isUserAdmin(actor)) {
      return {
        success: false,
        entries: [],
        message: 'Chỉ tài khoản Quản trị viên (Admin) mới được phép xem lịch sử đăng nhập của tất cả người dùng.'
      };
    }
    const res = await FirestoreSyncService.fetchAllUsersLoginHistoryFromCloud(actor);
    return {
      ...res,
      entries: enrichLoginHistoryEntriesWithUsers(res.entries, StorageService.getUsers())
    };
  },

  async saveAndSyncDashboardLayout(
    user: Pick<User, 'id' | 'username' | 'email'> | null | undefined,
    config: DashboardLayoutConfig
  ): Promise<void> {
    const prefKey = resolveDashboardPrefKey(user || getStoredUnifiedSession()?.user);
    setActiveDashboardPrefKey(prefKey);
    if (prefKey === 'default') return;

    markDashboardLayoutDirty(prefKey, true);
    try {
      authChannel?.postMessage({
        type: 'sync:dashboard_layout',
        userKey: prefKey,
        config
      });
    } catch {
      // ignore broadcast errors
    }

    if (
      !FirestoreSyncService.isConnectionPaused() &&
      (FirestoreSyncService.isCloudConnected() || FirestoreSyncService.hasAuthenticatedCloudUser())
    ) {
      await FirestoreSyncService.syncDashboardPreferences(prefKey, { pushConfig: config });
      return;
    }

    try {
      const metaRes = await fetchJson<{
        ok: boolean;
        serverRevision: number;
        dashboardPreferences?: Record<string, DashboardLayoutConfig>;
      }>('/api/sync/meta', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          clientId: CLIENT_ID,
          dashboardPreferences: { [prefKey]: config }
        })
      });
      if (metaRes.serverRevision) {
        lastKnownServerRev = Math.max(lastKnownServerRev, metaRes.serverRevision);
      }
      if (metaRes.dashboardPreferences?.[prefKey]) {
        applyRemoteDashboardLayout(prefKey, metaRes.dashboardPreferences[prefKey]);
      } else {
        markDashboardLayoutDirty(prefKey, false);
      }
    } catch {
      // keep dirty flag for next sync cycle
    }
  },

  async syncActiveDashboardLayout(
    user: Pick<User, 'id' | 'username' | 'email'> | null | undefined
  ): Promise<void> {
    const targetUser = user || getStoredUnifiedSession()?.user;
    if (!targetUser) return;
    const prefKey = resolveDashboardPrefKey(targetUser);
    setActiveDashboardPrefKey(prefKey);
    const loaded = loadDashboardLayoutForUser(targetUser);
    const needPushLocal =
      loaded.migratedFromLegacy ||
      isDashboardLayoutDirty(prefKey) ||
      (!isDefaultDashboardLayout(loaded.config) && (Number(loaded.config.updatedAt) || 0) > 0);

    if (
      !FirestoreSyncService.isConnectionPaused() &&
      (FirestoreSyncService.isCloudConnected() || FirestoreSyncService.hasAuthenticatedCloudUser())
    ) {
      FirestoreSyncService.watchDashboardPreferences(prefKey);
      await FirestoreSyncService.syncDashboardPreferences(prefKey, { forcePull: true });
      return;
    }

    try {
      const manifest = await fetchJson<ServerManifest>(`/api/sync/manifest?t=${Date.now()}`);
      const remotePref = manifest.dashboardPreferences?.[normalizeDashboardPrefKey(prefKey)];
      if (remotePref) {
        const res = applyRemoteDashboardLayout(prefKey, remotePref);
        if (res.needsPushLocal) {
          await this.saveAndSyncDashboardLayout(targetUser, res.merged);
        }
      } else if (needPushLocal) {
        await this.saveAndSyncDashboardLayout(targetUser, loaded.config);
      }
    } catch {
      // ignore transient network errors
    }
  },

  stop(): void {
    if (sessionHeartbeatTimer) clearInterval(sessionHeartbeatTimer);
    closeWebSocketCleanly();
    isStarted = false;
  }
};
