import test from 'node:test';
import assert from 'node:assert/strict';
import type { ActiveUserSession, User } from '../types/inventory.ts';
import { computeEmailAuthDigest } from './additiveMerge.ts';
import {
  evaluateRemoteSessionState,
  getClientSessionIssuedAtMs,
  isSameSessionAccount,
  resolveConsistentSessionKey
} from './sessionLockHelpers.ts';

function makeSession(overrides: Partial<ActiveUserSession> = {}): ActiveUserSession {
  return {
    userId: 'u-1',
    username: 'nv01',
    userKey: 'nv01@gmail.com',
    sessionToken: 'cloud.1000.abc',
    issuedAtMs: 1000,
    deviceId: 'dev-pc.tab-1',
    deviceLabel: 'Chrome trên Windows',
    loginAt: '2026-12-01T00:00:00.000Z',
    lastSeenAt: 1000,
    ...overrides
  };
}

test('kicks Device A when remote force-logout writes empty sessionToken and revokedBeforeMs >= myIssued', () => {
  const pcSession = makeSession({ issuedAtMs: 1000, sessionToken: 'cloud.1000.pc' });
  const remoteData = {
    userKey: 'nv01@gmail.com',
    userId: 'u-1',
    username: 'nv01',
    sessionToken: '',
    issuedAtMs: 2000,
    revokedBeforeMs: 2000,
    deviceId: '',
    deviceLabel: '',
    forceLogoutDeviceLabel: 'Chrome trên Android',
    forceLogoutAt: '2026-12-01T00:05:00.000Z'
  };

  for (const mode of ['snapshot', 'verify', 'sync_claim'] as const) {
    const res = evaluateRemoteSessionState({
      localSession: pcSession,
      remoteData,
      mode
    });
    assert.equal(res.action, 'kick');
    assert.equal(res.reason, 'force_logout');
    assert.equal(res.deviceLabel, 'Chrome trên Android');
  }
});

test('ignores clean remote logout (empty sessionToken and revokedBeforeMs < myIssued) in snapshot and claims in verify', () => {
  const pcSession = makeSession({ issuedAtMs: 3000, sessionToken: 'cloud.3000.pc' });
  const remoteData = {
    userKey: 'nv01@gmail.com',
    sessionToken: '',
    issuedAtMs: 2000,
    revokedBeforeMs: 2000,
    deviceId: ''
  };

  assert.equal(
    evaluateRemoteSessionState({ localSession: pcSession, remoteData, mode: 'snapshot' }).action,
    'ignore'
  );
  assert.equal(
    evaluateRemoteSessionState({ localSession: pcSession, remoteData, mode: 'verify' }).action,
    'claim'
  );
});

test('kicks non-cloud fallback session (/api or static-) during sync_claim even when its local timestamp is newer', () => {
  const phoneFallbackSession = makeSession({
    deviceId: 'dev-phone.tab-1',
    deviceLabel: 'Chrome trên Android',
    sessionToken: 'static-5000-xyz',
    issuedAtMs: 5000
  });
  const pcCloudLock = {
    userKey: 'nv01@gmail.com',
    userId: 'u-1',
    username: 'nv01',
    sessionToken: 'cloud.1000.pc',
    issuedAtMs: 1000,
    deviceId: 'dev-pc.tab-1',
    deviceLabel: 'Chrome trên Windows',
    loginAt: '2026-12-01T00:00:00.000Z',
    lastSeenAt: 1000,
    revokedBeforeMs: 0
  };

  const syncRes = evaluateRemoteSessionState({
    localSession: phoneFallbackSession,
    remoteData: pcCloudLock,
    mode: 'sync_claim'
  });
  assert.equal(syncRes.action, 'kick');
  assert.equal(syncRes.reason, 'replaced');
  assert.equal(syncRes.deviceLabel, 'Chrome trên Windows');

  const verifyRes = evaluateRemoteSessionState({
    localSession: phoneFallbackSession,
    remoteData: pcCloudLock,
    mode: 'verify'
  });
  assert.equal(verifyRes.action, 'kick');
  assert.equal(verifyRes.reason, 'replaced');
});

test('keeps newer Cloud session and kicks older Cloud session', () => {
  const pcSession = makeSession({
    deviceId: 'dev-pc.tab-1',
    sessionToken: 'cloud.1000.pc',
    issuedAtMs: 1000
  });
  const phoneSession = makeSession({
    deviceId: 'dev-phone.tab-1',
    deviceLabel: 'Chrome trên Android',
    sessionToken: 'cloud.2000.phone',
    issuedAtMs: 2000
  });

  const onPc = evaluateRemoteSessionState({
    localSession: pcSession,
    remoteData: phoneSession,
    mode: 'snapshot'
  });
  assert.equal(onPc.action, 'kick');
  assert.equal(onPc.reason, 'replaced');

  const onPhone = evaluateRemoteSessionState({
    localSession: phoneSession,
    remoteData: pcSession,
    mode: 'snapshot'
  });
  assert.equal(onPhone.action, 'ignore');

  const onPhoneVerify = evaluateRemoteSessionState({
    localSession: phoneSession,
    remoteData: pcSession,
    mode: 'verify'
  });
  assert.equal(onPhoneVerify.action, 'claim');
});

test('resolves consistent session key even when non-admin account strips email in synced chunk', () => {
  const strippedUser: Partial<User> = {
    id: 'user-2',
    username: 'Nguyễn Văn A',
    emailDigest: computeEmailAuthDigest('nguyenvana@gmail.com')
  };

  assert.equal(
    resolveConsistentSessionKey({
      user: strippedUser,
      firebaseEmail: 'NguyenVanA@gmail.com'
    }),
    'nguyenvana@gmail.com'
  );

  assert.equal(
    resolveConsistentSessionKey({
      user: strippedUser,
      fallbackKey: 'nguyenvana@gmail.com'
    }),
    'nguyenvana@gmail.com'
  );

  assert.equal(
    isSameSessionAccount(
      {
        user: strippedUser,
        session: makeSession({
          userId: 'user-2',
          username: 'Nguyễn Văn A',
          userKey: 'nguyenvana@gmail.com'
        })
      },
      {
        userKey: 'nguyenvana@gmail.com',
        userId: 'user-2',
        username: 'Nguyễn Văn A'
      }
    ),
    true
  );
});

test('parses issuedAtMs from cloud, static, and signed tokens cleanly', () => {
  assert.equal(
    getClientSessionIssuedAtMs({ sessionToken: 'cloud.1700000000123.abc', issuedAtMs: undefined, loginAt: '' }),
    1700000000123
  );
  assert.equal(
    getClientSessionIssuedAtMs({ sessionToken: 'static-1700000000456-xyz', issuedAtMs: undefined, loginAt: '' }),
    1700000000456
  );
  assert.equal(
    getClientSessionIssuedAtMs({ sessionToken: 'u.1700000000789.sig', issuedAtMs: undefined, loginAt: '' }),
    1700000000789
  );
});
