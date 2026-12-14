import { useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import { draftToLeadPatch, emptyLeadDraft, normaliseTag, TEMPERATURES, type LeadDraft, type LeadFormErrors } from '@simplecrm/shared';
import { api } from '../../app/session';
import { useSettings } from '../../app/settings-context';
import type { Lead } from '../../app/types';
import { engine, useRows } from '../../sync/store';
import { Modal } from '../../ui/Modal';

interface Candidate { id: string; name: string; company: string | null; phone: string | null; stage: string; visible: boolean }

/** B6 · Chips for the tags on this lead, plus a box that suggests the workspace's own. */
function TagsEditor({ value, onChange, suggestions, error }: { value: string[]; onChange: (t: string[]) => void; suggestions: string[]; error?: string }) {
  const [text, setText] = useState('');
  const add = (raw: string) => {
    const t = normaliseTag(raw);
    if (t && !value.includes(t)) onChange([...value, t]);
    setText('');
  };
  const listId = 'lead-tag-suggestions';
  return (
    <div>
      <label htmlFor="lead-tags">Tags</label>
      <div className="tags-edit">
        {value.map((t) => (
          <button key={t} type="button" className="fchip on" aria-label={`Remove tag ${t}`} onClick={() => onChange(value.filter((x) => x !== t))}>#{t} ✕</button>))}
        <input id="lead-tags" list={listId} placeholder={value.length ? 'Add another…' : 'Type a tag, press Enter'} value={text}
          aria-invalid={!!error} aria-describedby={error ? 'lead-tags-err' : undefined}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ',') { e.preventDefault(); add(text); }
            else if (e.key === 'Backspace' && !text && value.length) onChange(value.slice(0, -1));
          }}
          onBlur={() => text && add(text)} />
        <datalist id={listId}>{suggestions.filter((s) => !value.includes(s)).map((s) => <option key={s} value={s} />)}</datalist>
      </div>
      {error && <div className="field-err" id="lead-tags-err">{error}</div>}
    </div>
  );
}

/**
 * M4b · B6 · Lead capture: the full field set, checked on the device by the same schema and in the
 * same words as the server (`draftToLeadPatch`), so a lead that saves here is never refused later.
 *
 * A13 · The duplicate check runs while the rep types, and is never in the way: it cannot fail the
 * form, it is skipped when the device is offline, and the only thing it does is say "this may
 * already be here" before the rep spends ten minutes typing a second copy.
 */
export function AddLead({ owner, onClose }: { owner: string; onClose: () => void }) {
  const settings = useSettings();
  const leads = useRows<Lead>('leads');
  const [d, setD] = useState<LeadDraft>(() => emptyLeadDraft({ stage: settings.stages[0], currency: settings.currency, ownerId: owner }));
  const [errors, setErrors] = useState<LeadFormErrors>({});
  const [tried, setTried] = useState(false);
  const [saveError, setSaveError] = useState('');
  const [dupes, setDupes] = useState<Candidate[]>([]);
  const seq = useRef(0);

  // After the first attempt, re-check on every keystroke so a fixed field clears its message.
  const set = (patch: Partial<LeadDraft>) => {
    const next = { ...d, ...patch };
    setD(next);
    if (tried) { const r = draftToLeadPatch(next, settings); setErrors(r.ok ? {} : r.errors); }
  };
  const tagSuggestions = useMemo(() => [...new Set([...settings.tags, ...leads.flatMap((l) => l.tags ?? [])])].sort(), [settings.tags, leads]);

  const phone = d.phone.trim(), email = d.email.trim(), name = d.name.trim(), company = d.company.trim();
  useEffect(() => {
    if (phone.replace(/\D/g, '').length < 7 && !email.includes('@') && !(name.length > 2 && company.length > 1)) { setDupes([]); return; }
    const mine = ++seq.current;
    const t = setTimeout(async () => {
      try {
        const r = await api<{ candidates: Candidate[] }>('/v1/leads/dedupe-check', {
          method: 'POST', body: JSON.stringify({ phone: phone || null, email: email || null, name: name || null, company: company || null }),
        });
        if (mine === seq.current) setDupes(r.candidates);
      } catch { /* offline, or no permission: the check is advisory */ }
    }, 400);
    return () => clearTimeout(t);
  }, [phone, email, name, company]);

  const field = (k: keyof LeadDraft, labelText: string, input: ReactElement) => (
    <div className={errors[k] ? 'has-err' : undefined}>
      <label htmlFor={`lead-${k}`}>{labelText}</label>
      {input}
      {errors[k] && <div className="field-err" id={`lead-${k}-err`} role="alert">{errors[k]}</div>}
    </div>
  );
  const aria = (k: keyof LeadDraft) => ({ id: `lead-${k}`, 'aria-invalid': !!errors[k], 'aria-describedby': errors[k] ? `lead-${k}-err` : undefined });
  const txt = (k: 'name' | 'company' | 'phone' | 'email' | 'interest' | 'nextAction', type = 'text', extra = {}) => (
    <input {...aria(k)} type={type} value={d[k]} onChange={(e) => set({ [k]: e.target.value } as Partial<LeadDraft>)} {...extra} />
  );

  return (
    <Modal title="Add a lead" onClose={onClose}>
      <form className="form lead-form" noValidate onSubmit={async (e) => {
        e.preventDefault();
        setTried(true); setSaveError('');
        const r = draftToLeadPatch(d, settings);
        if (!r.ok) {
          setErrors(r.errors);
          (document.querySelector('.lead-form [aria-invalid="true"]') as HTMLElement | null)?.focus();
          return;
        }
        try { await engine!.create('leads', r.patch); onClose(); }
        catch (x) { setSaveError((x as Error).message || 'Could not save the lead.'); } // B3: e.g. offline window has run out
      }}>
        <div className="grid2">
          {field('name', 'Name *', txt('name', 'text', { autoComplete: 'off', required: true }))}
          {field('company', 'Company', txt('company'))}
          {field('phone', 'Phone', txt('phone', 'tel', { inputMode: 'tel', placeholder: '+91 98765 43210' }))}
          {field('email', 'Email', txt('email', 'email', { inputMode: 'email' }))}
        </div>
        {field('interest', 'Interested in', txt('interest'))}
        <div className="grid3">
          {field('stage', 'Stage', (
            <select {...aria('stage')} value={d.stage} onChange={(e) => set({ stage: e.target.value })}>
              {settings.stages.filter((s) => s !== settings.lostStage).map((s) => <option key={s}>{s}</option>)}{/* B9: lost is set with its reason, from the lead */}
            </select>))}
          {field('temp', 'Temperature', (
            <select {...aria('temp')} value={d.temp} onChange={(e) => set({ temp: e.target.value })}>
              {TEMPERATURES.map((t) => <option key={t}>{t}</option>)}
            </select>))}
          {field('source', 'Source', (
            <select {...aria('source')} value={d.source} onChange={(e) => set({ source: e.target.value })}>
              <option value="">Not known</option>
              {settings.sources.map((s) => <option key={s}>{s}</option>)}
            </select>))}
        </div>
        <div className="grid2">
          {field('value', `Potential value (${d.currency})`, (
            <input {...aria('value')} inputMode="decimal" placeholder="0" value={d.value} onChange={(e) => set({ value: e.target.value })} />))}
          {field('nextActionAt', 'Next action on', (
            <input {...aria('nextActionAt')} type="datetime-local" value={d.nextActionAt} onChange={(e) => set({ nextActionAt: e.target.value })} />))}
        </div>
        {field('nextAction', 'Next action', txt('nextAction', 'text', { placeholder: 'e.g. Send the quote' }))}
        <TagsEditor value={d.tags} suggestions={tagSuggestions} error={errors.tags} onChange={(tags) => set({ tags })} />
        {field('note', 'Note', (
          <textarea {...aria('note')} rows={3} value={d.note} onChange={(e) => set({ note: e.target.value })} />))}
        <label className="check">
          <input type="checkbox" checked={d.waOptIn} onChange={(e) => set({ waOptIn: e.target.checked })} />
          {' '}They agreed to be contacted on WhatsApp
        </label>

        {dupes.length > 0 && (
          <div className="note" role="status">
            <b>This may already be in the workspace</b>
            <ul style={{ margin: '6px 0 0', paddingLeft: 18 }}>
              {dupes.slice(0, 3).map((x) => (
                <li key={x.id}>
                  {x.visible
                    ? <>{x.name}{x.company ? ` · ${x.company}` : ''} <span className="pill">{x.stage}</span></>
                    : <>Someone else already has this contact — ask your manager before adding it again.</>}
                </li>))}
            </ul>
            <small>You can still save it; nothing is blocked.</small>
          </div>)}
        {Object.keys(errors).length > 0 && <div className="err" role="alert">Fix the {Object.keys(errors).length === 1 ? 'field' : `${Object.keys(errors).length} fields`} marked above.</div>}
        {saveError && <div className="err" role="alert">{saveError}</div>}
        <div className="actions">
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
          <button className="btn primary">Save lead</button>
        </div>
      </form>
    </Modal>
  );
}
