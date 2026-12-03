import type { ActiveUserSession, User } from '../types/inventory.ts';
import {
  BOOTSTRAPPED_ADMIN_EMAIL,
  canonicalUserSessionKey,
  computeEmailAuthDigest,
  isBootstrappedAdminUser,
  normUserKey
} from './additiveMerge.ts';

export interface RemoteSessionEvaluationResult {
  action: 'ignore' | 'valid' | 'claim' | 'kick';
  reason?: 'replaced' | 'disabled' | 'force_logout';
  deviceLabel?: string;
  loginAt?: string;
  replacedBy?: ActiveUserSession;
}

export function getClientSessionIssuedAtMs(
  sess?: Pick<ActiveUserSession, 'issuedAtMs' | 'sessionToken' | 'loginAt'> | null
): number {
  if (!sess) return 0;
  if (Number(sess.issuedAtMs) > 0) return Number(sess.issuedAtMs);
  const token = String(sess.sessionToken || '');
  if (token.startsWith('static-')) {
    const parts = token.split('-');
    const ts = Number(parts[1]);
    if (Number.isFinite(ts) && ts > 0) return ts;
  } else if (token.startsWith('cloud.')) {
    const parts = token.split('.');
    const ts = Number(parts[1]);
    if (Number.isFinite(ts) && ts > 0) return ts;
  } else {
    const parts = token.split('.');
    if (parts.length >= 3) {
      const ts = Number(parts[1]);
      if (Number.isFinite(ts) && ts > 0) return ts;
    }
  }
  const parsedLogin = sess.loginAt ? Date.parse(sess.loginAt) : 0;
  return Number.isFinite(parsedLogin) && parsedLogin > 0 ? parsedLogin : 0;
}

export function resolveConsistentSessionKey(input: {
  email?: string | null;
  firebaseEmail?: string | null;
  user?: Partial<User> | null;
  fallbackKey?: string | null;
}): string {
  const directEmail = String(input.email || input.user?.email || '').trim().toLowerCase();
  if (directEmail.includes('@')) {
    return normUserKey(directEmail);
  }

  if (input.user && isBootstrappedAdminUser(input.user)) {
    return normUserKey(BOOTSTRAPPED_ADMIN_EMAIL);
  }

  const fbEmail = String(input.firebaseEmail || '').trim().toLowerCase();
  const fallback = String(input.fallbackKey || '').trim();
  if (fallback.includes('@')) {
    return normUserKey(fallback);
  }

  if (fbEmail.includes('@')) {
    if (!input.user) {
      return normUserKey(fbEmail);
    }
    if (isBootstrappedAdminUser({ email: fbEmail }) && isBootstrappedAdminUser(input.user)) {
      return normUserKey(BOOTSTRAPPED_ADMIN_EMAIL);
    }
    const fbDigest = computeEmailAuthDigest(fbEmail);
    if (
      (fbDigest && input.user.emailDigest && input.user.emailDigest === fbDigest) ||
      (input.user.username && normUserKey(input.user.username) === normUserKey(fbEmail)) ||
      String(input.user.id || '').startsWith('user-g-')
    ) {
      return normUserKey(fbEmail);
    }
  }

  if (input.user) {
    return canonicalUserSessionKey(input.user);
  }
  if (fallback) {
    return canonicalUserSessionKey(fallback);
  }
  return 'user';
}

export function isSameSessionAccount(
  local: { user?: Partial<User> | null; session: ActiveUserSession },
  remoteData: Record<string, any> | null | undefined
): boolean {
  if (!remoteData) return false;
  const remoteUserKeyRaw = String(remoteData.userKey || remoteData.username || '').trim();
  const remoteEmailRaw = String(remoteData.email || '').trim();
  const remoteUserId = String(remoteData.userId || '').trim();
  const remoteUsername = String(remoteData.username || '').trim();

  if (!remoteUserKeyRaw && !remoteUserId && !remoteUsername && !remoteEmailRaw) {
    return true;
  }

  const myCanonical = resolveConsistentSessionKey({
    user: local.user,
    fallbackKey: local.session.userKey
  });
  const remoteCanonical = resolveConsistentSessionKey({
    email: remoteEmailRaw || (remoteUserKeyRaw.includes('@') ? remoteUserKeyRaw : undefined),
    user: {
      id: remoteUserId || undefined,
      username: remoteUsername || remoteUserKeyRaw || undefined,
      email: remoteEmailRaw || undefined
    },
    fallbackKey: remoteUserKeyRaw || remoteUsername
  });

  if (myCanonical && remoteCanonical && myCanonical === remoteCanonical) {
    return true;
  }
  if (local.session.userId && remoteUserId && local.session.userId === remoteUserId) {
    return true;
  }
  if (remoteUserKeyRaw && normUserKey(local.session.userKey) === normUserKey(remoteUserKeyRaw)) {
    return true;
  }
  if (remoteUsername && normUserKey(local.session.username) === normUserKey(remoteUsername)) {
    return true;
  }
  return false;
}

export function evaluateRemoteSessionState(params: {
  localSession: ActiveUserSession;
  localUser?: Partial<User> | null;
  remoteData: Record<string, any> | null | undefined;
  revokedTokens?: ReadonlySet<string>;
  mode: 'snapshot' | 'verify' | 'sync_claim';
}): RemoteSessionEvaluationResult {
  const { localSession, localUser, remoteData, revokedTokens, mode } = params;

  if (localUser && localUser.isActive === false) {
    return { action: 'kick', reason: 'disabled' };
  }

  if (!remoteData) {
    return { action: mode === 'snapshot' ? 'ignore' : 'claim' };
  }

  const myIssued = getClientSessionIssuedAtMs(localSession);
  const remoteToken = String(remoteData.sessionToken || '').trim();
  const remoteIssued = Number(remoteData.issuedAtMs) || 0;
  const revokedBefore = Math.max(
    Number(remoteData.revokedBeforeMs) || 0,
    Number(localUser?.sessionRevokedAt) || 0
  );
  const remoteDeviceId = String(remoteData.deviceId || '').trim();
  const isSameDevice = Boolean(
    remoteDeviceId && localSession.deviceId && remoteDeviceId === localSession.deviceId
  );
  const isMyRevoked = revokedBefore > 0 && (myIssued <= 0 || myIssued <= revokedBefore);
  const forceLabel = String(
    remoteData.forceLogoutDeviceLabel || remoteData.deviceLabel || ''
  ).trim();
  const forceAt = String(remoteData.forceLogoutAt || remoteData.loginAt || '').trim();

  if (remoteToken && remoteToken === localSession.sessionToken) {
    if (isMyRevoked) {
      return {
        action: 'kick',
        reason: 'force_logout',
        deviceLabel: forceLabel || 'Thiết bị khác',
        loginAt: forceAt || undefined
      };
    }
    return { action: 'valid' };
  }

  // Kiểm tra mốc thu hồi TRƯỚC khi kiểm tra !remoteToken để lệnh đăng xuất từ xa (sessionToken: '') luôn có hiệu lực
  if (isMyRevoked) {
    return {
      action: 'kick',
      reason: 'force_logout',
      deviceLabel: forceLabel || 'Thiết bị khác',
      loginAt: forceAt || undefined
    };
  }

  if (!remoteToken) {
    return { action: mode === 'snapshot' ? 'ignore' : 'claim' };
  }

  if (revokedTokens && revokedTokens.has(remoteToken)) {
    return { action: mode === 'snapshot' ? 'ignore' : 'claim' };
  }

  const userKey = resolveConsistentSessionKey({
    user: localUser,
    fallbackKey: String(remoteData.userKey || localSession.userKey || localSession.username)
  });

  const buildReplacedSession = (): ActiveUserSession => ({
    userId: String(remoteData.userId || localSession.userId),
    username: String(remoteData.username || localSession.username),
    userKey,
    sessionToken: remoteToken,
    issuedAtMs: remoteIssued,
    deviceId: remoteDeviceId,
    deviceLabel: String(remoteData.deviceLabel || 'Thiết bị khác'),
    loginAt: String(remoteData.loginAt || ''),
    lastSeenAt: Number(remoteData.lastSeenAt) || Date.now()
  });

  if (!isSameDevice) {
    if (remoteIssued > myIssued) {
      return {
        action: 'kick',
        reason: 'replaced',
        deviceLabel: forceLabel || 'Thiết bị khác',
        loginAt: forceAt || undefined,
        replacedBy: buildReplacedSession()
      };
    }

    // Phiên fallback cục bộ/máy chủ (/api hoặc static-) không bao giờ được ghi đè hoặc đồng tồn tại với khóa Cloud đang hoạt động
    if (!localSession.sessionToken.startsWith('cloud.') && mode !== 'snapshot') {
      return {
        action: 'kick',
        reason: 'replaced',
        deviceLabel: forceLabel || 'Thiết bị khác',
        loginAt: forceAt || undefined,
        replacedBy: buildReplacedSession()
      };
    }

    return { action: mode === 'snapshot' ? 'ignore' : 'claim' };
  }

  // Cùng deviceId nhưng token trên Cloud mới hơn (ví dụ đăng nhập lại trên cùng tab/thiết bị)
  if (remoteIssued > myIssued) {
    return {
      action: 'kick',
      reason: 'replaced',
      deviceLabel: forceLabel || 'Thiết bị khác',
      loginAt: forceAt || undefined,
      replacedBy: buildReplacedSession()
    };
  }

  return { action: mode === 'snapshot' ? 'ignore' : 'claim' };
}
