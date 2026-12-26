import { lazy } from 'react';
import type { Permission } from '@simplecrm/shared';

/**
 * The one file every feature owner touches: adding a screen is a single lazy import plus a row.
 * Keep it that way — route-level logic belongs in the feature, not here.
 * `perm` drives both the nav and the route guard, so nav can never show a screen the role cannot open.
 */
export interface RouteDef {
  path: string;
  label: string;
  short: string;
  perm: Permission;
  module: string;
  Component: React.LazyExoticComponent<() => JSX.Element>;
}

export const ROUTES: RouteDef[] = [
  { path: '/', label: 'Today', short: 'Today', perm: 'report:read', module: 'M5',
    Component: lazy(() => import('../features/home/Today').then((m) => ({ default: m.Today }))) },
  { path: '/leads', label: 'Leads', short: 'Leads', perm: 'lead:read', module: 'M4b',
    Component: lazy(() => import('../features/leads/LeadList').then((m) => ({ default: m.LeadList }))) },
  { path: '/pipeline', label: 'Pipeline', short: 'Pipeline', perm: 'lead:read', module: 'M4c',
    Component: lazy(() => import('../features/pipeline/Pipeline').then((m) => ({ default: m.Pipeline }))) },
  { path: '/tasks', label: 'Tasks', short: 'Tasks', perm: 'task:read', module: 'M5',
    Component: lazy(() => import('../features/tasks/TaskList').then((m) => ({ default: m.TaskList }))) },
  { path: '/inbox', label: 'Inbox', short: 'Inbox', perm: 'message:read', module: 'M8c',
    Component: lazy(() => import('../features/inbox/Inbox').then((m) => ({ default: m.Inbox }))) },
  { path: '/marketing', label: 'Marketing', short: 'AI', perm: 'ai:use', module: 'M10',
    Component: lazy(() => import('../features/marketing/Marketing').then((m) => ({ default: m.Marketing }))) },
];
