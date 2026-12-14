import type { Actor } from '@simplecrm/shared';

export function maskViewerSensitiveFields<T extends Record<string, unknown>>(row: T, actor?: Pick<Actor, 'role'>, entity = 'leads'): T {
  if (entity !== 'leads' || actor?.role !== 'viewer') return row;
  return {
    ...row,
    ...(Object.prototype.hasOwnProperty.call(row, 'phone') ? { phone: '[phone]' } : {}),
    ...(Object.prototype.hasOwnProperty.call(row, 'email') ? { email: '[email]' } : {}),
  };
}
