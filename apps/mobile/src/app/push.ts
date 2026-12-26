import { BASE, getToken, type Sess } from './session';

/**
 * C7 · Push-token registration for mobile.
 *
 * The push token itself comes from Expo Notifications (not yet a dependency of this app).
 * This module owns the registration half: send the token to `POST /v1/push/tokens`, refresh
 * it when the server says it is invalid, and unregister it on sign-out. When `expo-notifications`
 * is added, call `registerPushToken` with the token it returns.
 */

export type PushPlatform = 'expo' | 'fcm' | 'apns';

export interface PushRegistration {
  deviceId: string;
  token: string;
  platform: PushPlatform;
}

/** Register one push token for the signed-in user's current device. */
export async function registerPushToken(sess: Sess, deviceId: string, token: string, platform: PushPlatform = 'expo'): Promise<void> {
  const tokenValue = await getToken();
  const res = await fetch(`${BASE}/v1/push/tokens`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${tokenValue}`,
    },
    body: JSON.stringify({ deviceId, token, platform }),
  });
  if (res.status === 401) {
    // Session ended: the caller should already be handling it.
    throw new Error('push_register_session_ended');
  }
  if (!res.ok) throw new Error(`push_register_failed (${res.status})`);
}

/** Revoke one push token (called on sign-out or when the server reports it invalid). */
export async function unregisterPushToken(sess: Sess, deviceId: string, token: string): Promise<void> {
  const tokenValue = await getToken();
  const res = await fetch(`${BASE}/v1/push/tokens/revoke`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${tokenValue}`,
    },
    body: JSON.stringify({ deviceId, token }),
  });
  if (res.status === 401) throw new Error('push_unregister_session_ended');
  if (!res.ok) throw new Error(`push_unregister_failed (${res.status})`);
}

/** Revoke every active push token for the signed-in user (sign-out / device revoked). */
export async function revokeAllPushTokens(sess: Sess): Promise<void> {
  const tokenValue = await getToken();
  const res = await fetch(`${BASE}/v1/push/tokens?userId=${sess.user.id}`, {
    headers: { authorization: `Bearer ${tokenValue}` },
  });
  if (res.status === 401) throw new Error('push_revokeall_session_ended');
  if (!res.ok) throw new Error(`push_revokeall_failed (${res.status})`);
}
