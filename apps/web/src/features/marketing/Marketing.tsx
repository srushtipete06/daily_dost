import { useEffect, useState } from 'react';
import { can } from '@simplecrm/shared';
import { aiCall } from '../../app/ai';
import { api } from '../../app/session';
import { useSession } from '../../app/session-context';

interface Usage {
  enabled: boolean; quota: number; used: number; remaining: number; resetsAt: string; costMicro: number;
  byFeature: { feature: string; runs: number; cached: number; failures: number; costMicro: number }[];
}
const FEATURE: Record<string, string> = {
  campaign_copy: 'Campaign copy', segment: 'Audience builder', reply_suggestions: 'Reply ideas', next_action: 'Next steps',
};

/** B16 · C23's meter, for the people who pay for it. */
function AiUsage() {
  const [u, setU] = useState<Usage | null>(null);
  const [err, setErr] = useState('');
  useEffect(() => { api<Usage>('/v1/marketing/ai/usage').then(setU).catch(() => setErr(navigator.onLine ? 'Could not load AI usage.' : 'Usage needs the internet.')); }, []);
  if (err) return <div className="panel"><h2>AI usage</h2><small>{err}</small></div>;
  if (!u) return null;
  const pct = u.quota ? Math.min(100, Math.round((u.used / u.quota) * 100)) : 0;
  return (
    <div className="panel"><h2>AI usage this month</h2>
      {!u.enabled && <div className="note">AI is off for this workspace. An owner can turn it on in Settings.</div>}
      <div role="meter" aria-valuemin={0} aria-valuemax={u.quota} aria-valuenow={u.used} aria-label="AI requests used" className="meter">
        <div style={{ width: `${pct}%` }} className={pct >= 90 ? 'hot' : ''} />
      </div>
      <div><b>{u.used}</b> of {u.quota} requests used · {u.remaining} left · resets {new Date(u.resetsAt).toLocaleDateString()}</div>
      <small>Cost so far: ${(u.costMicro / 1e6).toFixed(2)}. Repeated questions are answered from cache and failed calls don't count.</small>
      {u.byFeature.length > 0 && (
        <table className="usage"><thead><tr><th>Tool</th><th>Used</th><th>Cached</th><th>Failed</th><th>Cost</th></tr></thead>
          <tbody>{u.byFeature.map((f) => (
            <tr key={f.feature}><td>{FEATURE[f.feature] ?? f.feature}</td><td>{f.runs}</td><td>{f.cached}</td><td>{f.failures}</td><td>${(f.costMicro / 1e6).toFixed(2)}</td></tr>))}
          </tbody></table>)}
    </div>
  );
}

/** Online-only AI tools (the app shows a clear message when offline). */
export function Marketing() {
  const role = useSession().user.role;
  const [goal, setGoal] = useState('Festive offer for warm leads');
  const [audience, setAudience] = useState('Warm leads in Pune');
  const [lang, setLang] = useState('English');
  const [variants, setVariants] = useState<{ text: string; angle: string }[]>([]);
  const [desc, setDesc] = useState('hot leads worth more than 2 lakh');
  const [seg, setSeg] = useState<{ count: number; segment: unknown } | null>(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);

  const run = async (fn: () => Promise<void>) => {
    setErr(''); setBusy(true);
    try { await fn(); } catch (e) { setErr((e as Error).message); } // C25: aiCall's messages are already readable
    setBusy(false);
  };

  return (
    <section><h1>Marketing</h1><div className="sub">AI helps you draft — you review and approve before anything is sent.</div>
      {err && <div className="err" role="alert">{err}</div>}
      <div className="layout">
        {can(role, 'campaign:create') && (
          <div className="panel"><h2>Campaign copy</h2>
            <div className="form">
              <div><label htmlFor="g">Goal</label><input id="g" value={goal} onChange={(e) => setGoal(e.target.value)} /></div>
              <div><label htmlFor="a">Audience</label><input id="a" value={audience} onChange={(e) => setAudience(e.target.value)} /></div>
              <div><label htmlFor="l">Language</label><select id="l" value={lang} onChange={(e) => setLang(e.target.value)}><option>English</option><option>Hindi</option><option>Marathi</option></select></div>
              <button className="btn primary" disabled={busy} onClick={() => run(async () => setVariants((await aiCall<{ variants: typeof variants }>('/v1/marketing/ai/copy', { goal, audience, language: lang })).variants))}>
                {busy ? 'Thinking…' : 'Generate 3 variants'}</button>
            </div>
            {variants.map((v, i) => <div className="note" key={i}><span className="chip">{v.angle}</span><br />{v.text}</div>)}
          </div>)}
        {can(role, 'ai:use') && (
          <div className="panel"><h2>Audience builder</h2>
            <div className="form">
              <div><label htmlFor="d">Describe your audience</label><textarea id="d" value={desc} onChange={(e) => setDesc(e.target.value)} /></div>
              <button className="btn primary" disabled={busy} onClick={() => run(async () => setSeg(await aiCall('/v1/marketing/ai/segment', { description: desc })))}>Find matching leads</button>
            </div>
            {seg && <div className="note"><b>{seg.count} matching leads</b><pre style={{ whiteSpace: 'pre-wrap', fontSize: 12 }}>{JSON.stringify(seg.segment, null, 2)}</pre></div>}
          </div>)}
        {can(role, 'ai:use') && <AiUsage />}
      </div>
    </section>
  );
}
