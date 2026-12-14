/**
 * C21 · Next best action. The facts about a lead that decide what to do next ("signals"), and a
 * deterministic rule set that turns them into at most three suggestions. Every suggestion names
 * the signal it rests on, so a rep can see *why* — "no contact for 9 days", not "the AI says so".
 *
 * The rules are the answer when AI is off, unavailable or wrong, and they run anywhere: the
 * server, and offline on a device (B16). The AI may rephrase and reorder them, but it may only
 * cite signals that are in this list (the server checks).
 */
export const SIGNAL_NAMES = [
  'last_contact', 'unanswered_inbound', 'stage_age', 'overdue_tasks', 'no_next_action', 'temperature', 'value', 'new_lead',
] as const;
export type SignalName = (typeof SIGNAL_NAMES)[number];

export interface LeadSignals {
  stage: string;
  /** Won or lost: nothing to chase. */
  closed: boolean;
  temp: string;
  valueMinor: number;
  currency: string;
  /** Days since we last reached out or heard back (message, call, note); null if never. */
  daysSinceContact: number | null;
  /** The customer wrote last and nobody has answered. */
  unansweredInbound: boolean;
  /** Hours since that unanswered message, if any. */
  hoursSinceInbound: number | null;
  /** Days in the current stage. */
  daysInStage: number | null;
  overdueTasks: number;
  hasNextAction: boolean;
  /** Days since the lead was created. */
  ageDays: number | null;
}

export type ActionKind = 'reply' | 'call' | 'follow_up' | 'set_next_action' | 'clear_tasks' | 'move_stage' | 'qualify';

export interface NextAction {
  action: ActionKind;
  /** One short sentence a rep acts on. */
  title: string;
  /** Why, in words, citing the signal's value. */
  why: string;
  signal: SignalName;
  /** Higher is more urgent; also the sort order. */
  priority: number;
}

const days = (n: number) => `${n} day${n === 1 ? '' : 's'}`;

/** At most three suggestions, most urgent first. A closed lead gets none. */
export function ruleNextActions(s: LeadSignals): NextAction[] {
  if (s.closed) return [];
  const out: NextAction[] = [];
  const hot = s.temp === 'Hot';

  if (s.unansweredInbound) {
    const h = s.hoursSinceInbound ?? 0;
    out.push({ action: 'reply', signal: 'unanswered_inbound', priority: h >= 20 ? 100 : 90,
      title: 'Reply to their WhatsApp message',
      why: h >= 20
        ? `They wrote ${Math.round(h)} hours ago and are still waiting; the 24-hour reply window closes soon.`
        : `They wrote ${h < 1 ? 'within the hour' : `${Math.round(h)} hours ago`} and nobody has answered.` });
  }
  if (s.overdueTasks > 0) {
    out.push({ action: 'clear_tasks', signal: 'overdue_tasks', priority: 80,
      title: s.overdueTasks === 1 ? 'Finish the overdue task' : `Finish the ${s.overdueTasks} overdue tasks`,
      why: `${s.overdueTasks} task${s.overdueTasks === 1 ? ' is' : 's are'} past due on this lead.` });
  }
  const quiet = hot ? 2 : s.temp === 'Warm' ? 5 : 10;
  if (s.daysSinceContact === null && (s.ageDays ?? 0) >= 1) {
    out.push({ action: 'call', signal: 'last_contact', priority: hot ? 85 : 70,
      title: 'Make first contact', why: `Nobody has contacted them since the lead came in ${days(s.ageDays ?? 0)} ago.` });
  } else if (s.daysSinceContact !== null && s.daysSinceContact >= quiet) {
    out.push({ action: hot ? 'call' : 'follow_up', signal: 'last_contact', priority: hot ? 75 : 60,
      title: hot ? 'Call them today' : 'Send a follow-up',
      why: `No contact for ${days(s.daysSinceContact)}${hot ? ' on a hot lead' : ''}.` });
  }
  if (s.daysInStage !== null && s.daysInStage >= 14) {
    out.push({ action: 'move_stage', signal: 'stage_age', priority: 50,
      title: `Move it on from ${s.stage}, or close it`,
      why: `It has been in ${s.stage} for ${days(s.daysInStage)}.` });
  }
  if (!s.hasNextAction) {
    out.push({ action: 'set_next_action', signal: 'no_next_action', priority: 30,
      title: 'Write down the next step', why: 'There is no next action on this lead, so nobody will be reminded.' });
  }
  if ((s.ageDays ?? 99) <= 1 && s.daysSinceContact === null) {
    out.push({ action: 'qualify', signal: 'new_lead', priority: 65,
      title: 'Qualify the new lead', why: 'It came in today: find out what they need and their budget while they are keen.' });
  }

  // One suggestion per action kind, most urgent first, three at most.
  const seen = new Set<ActionKind>();
  return out.sort((a, b) => b.priority - a.priority).filter((a) => !seen.has(a.action) && seen.add(a.action)).slice(0, 3);
}

// ------------------------------------------------------------------ C25 · on the device

type Row = { id: string; _clocks?: Record<string, string>; deletedAt?: unknown } & Record<string, unknown>;
const DAY = 86_400_000;
const firstWrite = (r: Row) => {
  const walls = Object.values(r._clocks ?? {}).map((h) => Number(String(h).split('-')[0])).filter(Number.isFinite);
  return walls.length ? Math.min(...walls) : NaN;
};
const at = (v: unknown) => (typeof v === 'string' ? Date.parse(v) : NaN);

/**
 * C25 · The same signals the server computes (MarketingService.leadSignals), from the rows this
 * device already holds, so next steps can be suggested offline or when AI is unavailable. It can
 * be a little behind the server — it only knows what has synced — and says nothing it cannot see.
 */
export function signalsFromRows(
  lead: Row,
  rows: { notes?: Row[]; messages?: Row[]; tasks?: Row[]; stageHistory?: Row[] },
  ws: { wonStage: string; lostStage: string },
  now = Date.now(),
): LeadSignals {
  const live = (r: Row) => !r.deletedAt;
  const msgs = (rows.messages ?? []).filter(live)
    .map((m) => ({ dir: m.direction, t: Number.isFinite(at(m.createdAt)) ? at(m.createdAt) : firstWrite(m) }))
    .filter((m) => Number.isFinite(m.t)).sort((a, b) => b.t - a.t);
  const calls = (rows.notes ?? []).filter(live).filter((n) => n.kind === 'call' || n.kind === 'meeting').map(firstWrite).filter(Number.isFinite);
  const contact = Math.max(msgs[0]?.t ?? 0, ...calls, 0);
  const stageAt = Math.max(0, ...(rows.stageHistory ?? []).filter(live).map((h) => at(h.at)).filter(Number.isFinite));
  const created = firstWrite(lead);
  const inbound = msgs[0]?.dir === 'in';
  const overdue = (rows.tasks ?? []).filter(live).filter((t) => t.status !== 'done' && at(t.dueAt) < now).length;
  const days = (t: number) => (Number.isFinite(t) && t > 0 ? Math.floor((now - t) / DAY) : null);
  const stage = String(lead.stage ?? '');
  return {
    stage, closed: stage === ws.wonStage || stage === ws.lostStage, temp: String(lead.temp ?? ''),
    valueMinor: Number(lead.valueMinor ?? 0), currency: String(lead.currency ?? ''),
    daysSinceContact: contact ? days(contact) : null,
    unansweredInbound: inbound, hoursSinceInbound: inbound ? (now - msgs[0].t) / 3_600_000 : null,
    daysInStage: days(stageAt || created), overdueTasks: overdue,
    hasNextAction: typeof lead.nextAction === 'string' && !!lead.nextAction.trim(), ageDays: days(created),
  };
}
