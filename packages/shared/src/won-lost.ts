/**
 * B9 · Won / Lost. A lead may only enter the workspace's lost stage with a reason, because "why
 * do we lose" is the question a lost stage exists to answer, and a reason typed later is a reason
 * nobody types. This is the one rule every client and the server apply (FR-LEAD-02).
 */
export const LOST_REASONS = [
  'Price too high',
  'Went with a competitor',
  'No budget',
  'Not the right time',
  'Stopped responding',
  'Not a real lead',
] as const;

export const LOST_REASON_MESSAGE = 'Say why this lead was lost.';

/**
 * Whether this change would leave a lead in the lost stage without a reason. Only a change that
 * moves the lead into the lost stage, or touches its reason while it is there, is judged: a lead
 * that was already lost before this rule existed can still be edited.
 */
export function missingLostReason(
  lostStage: string,
  before: { stage?: unknown; lostReason?: unknown } | undefined,
  patch: Record<string, unknown>,
): boolean {
  const stage = 'stage' in patch ? patch.stage : before?.stage;
  if (stage !== lostStage) return false;
  const entering = 'stage' in patch && before?.stage !== lostStage;
  if (!entering && !('lostReason' in patch)) return false;
  const reason = 'lostReason' in patch ? patch.lostReason : before?.lostReason;
  return typeof reason !== 'string' || !reason.trim();
}
