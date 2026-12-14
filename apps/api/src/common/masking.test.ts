import { describe, expect, it } from 'vitest';
import { maskViewerSensitiveFields } from './masking';
import { rowToSync } from '../sync/row-store';

describe('A11 · viewer field-level masking', () => {
  const viewer = { id: 'v', role: 'viewer' as const, teamIds: [] };
  const owner = { id: 'o', role: 'owner' as const, teamIds: [] };
  const sales = { id: 's', role: 'sales_exec' as const, teamIds: [] };
  const marketing = { id: 'm', role: 'marketing_manager' as const, teamIds: [] };

  it('masks phone and email without mutating the source row', () => {
    const source = { phone: '+919876543210', email: 'lead@example.com', name: 'Lead' };
    const masked = maskViewerSensitiveFields(source, viewer);
    expect(masked).toEqual({ phone: '[phone]', email: '[email]', name: 'Lead' });
    expect(source.phone).toBe('+919876543210');
    expect(source.email).toBe('lead@example.com');
  });

  it('retains values for authorized roles', () => {
    const source = { phone: '+919876543210', email: 'lead@example.com' };
    expect(maskViewerSensitiveFields(source, owner)).toEqual(source);
    expect(maskViewerSensitiveFields(source, sales)).toEqual(source);
    expect(maskViewerSensitiveFields(source, marketing)).toEqual(source);
  });

  it('applies masking centrally to lead sync/REST rows', () => {
    const lead = {
      id: '11111111-1111-1111-1111-111111111111',
      name: 'Lead',
      phone: '+919876543210',
      email: 'lead@example.com',
      owner_id: 'owner-id',
      field_clocks: {},
    };
    expect(rowToSync('leads', lead, viewer)).toMatchObject({ phone: '[phone]', email: '[email]' });
    expect(rowToSync('leads', lead, owner)).toMatchObject({ phone: '+919876543210', email: 'lead@example.com' });
  });

  it('does not alter non-lead entity responses', () => {
    const task = { id: '22222222-2222-2222-2222-222222222222', title: 'Follow up', field_clocks: {} };
    expect(maskViewerSensitiveFields(task, viewer, 'tasks')).toEqual(task);
  });
});
