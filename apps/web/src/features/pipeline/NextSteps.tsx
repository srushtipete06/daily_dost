import { useState } from 'react';
import { ruleNextActions, signalsFromRows, type NextAction } from '@simplecrm/shared';
import { AI_MESSAGES, aiCall, AiError } from '../../app/ai';
import { useStages } from '../../app/settings-context';
import { useRows } from '../../sync/store';

type Suggestion = Pick<NextAction, 'title' | 'why' | 'signal'>;
interface Result { source: 'ai' | 'rules' | 'device'; suggestions: Suggestion[]; note?: string }

/**
 * B16 · C21 in the lead view. Asks the server (AI when it can, its rules when it cannot); with no
 * connection, or if the server call fails, works it out on this device from the same rules
 * (C25), and says which it did. A suggestion is advice: nothing is changed until the rep acts.
 */
export function NextSteps({ lead }: { lead: { id: string } & Record<string, unknown> }) {
  const ws = useStages();
  const notes = useRows('notes'), messages = useRows('messages'), tasks = useRows('tasks'), stageHistory = useRows('leadStageHistory');
  const [res, setRes] = useState<Result | null>(null);
  const [busy, setBusy] = useState(false);

  const onDevice = (why: string): Result => {
    const mine = <T extends { leadId?: unknown }>(rs: T[]) => rs.filter((r) => r.leadId === lead.id);
    const s = signalsFromRows(lead as never, { notes: mine(notes), messages: mine(messages), tasks: mine(tasks), stageHistory: mine(stageHistory) } as never, ws);
    return { source: 'device', suggestions: ruleNextActions(s), note: why };
  };

  const ask = async () => {
    setBusy(true);
    try {
      const r = await aiCall<{ source: 'ai' | 'rules'; fallback?: string; suggestions: Suggestion[] }>('/v1/marketing/ai/next-action', { leadId: lead.id });
      setRes({ source: r.source, suggestions: r.suggestions, note: r.fallback ? `Rules only: ${AI_MESSAGES[r.fallback] ?? 'AI was not used.'}` : undefined });
    } catch (e) {
      setRes(onDevice(e instanceof AiError ? `Worked out on this device. ${e.message}` : 'Worked out on this device.'));
    } finally { setBusy(false); }
  };

  return (
    <div className="note" aria-live="polite">
      <b>Suggested next steps</b>{' '}
      {res && <span className="chip">{res.source === 'ai' ? 'AI' : res.source === 'rules' ? 'Rules' : 'This device'}</span>}
      {!res && <><br /><button className="btn" disabled={busy} onClick={() => void ask()}>{busy ? 'Thinking…' : 'Suggest next steps'}</button></>}
      {res && (res.suggestions.length
        ? <ol style={{ margin: '8px 0 0', paddingLeft: 18 }}>{res.suggestions.map((x) => <li key={x.signal + x.title}><b>{x.title}</b><br /><small>{x.why}</small></li>)}</ol>
        : <div><small>Nothing urgent: this lead is on track.</small></div>)}
      {res?.note && <div><small>{res.note}</small></div>}
      {res && <div><button className="btn ghost" disabled={busy} onClick={() => void ask()}>Ask again</button></div>}
    </div>
  );
}
