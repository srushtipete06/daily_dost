import { useState } from 'react';
import { login, type Session } from '../../app/session';

/** M1 · Sign-in. Owns nothing but the form; token handling lives in app/session.ts. */
export function Login({ onDone, notice }: { onDone: (s: Session) => void; notice?: string }) {
  const [f, setF] = useState({ tenant: 'demo', email: '', password: '' });
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);

  return (
    <form className="login" onSubmit={async (e) => {
      e.preventDefault(); setErr(''); setBusy(true);
      try { onDone(await login(f.tenant, f.email, f.password)); }
      catch (x) { setErr((x as Error).message); }
      finally { setBusy(false); }
    }}>
      <div className="logo"><span>●</span> SimpleCRM</div>
      {notice && <div className="note" role="status">{notice}</div>}
      <div className="form">
        <div><label htmlFor="t">Workspace</label><input id="t" value={f.tenant} onChange={(e) => setF({ ...f, tenant: e.target.value })} required /></div>
        <div><label htmlFor="e">Email</label><input id="e" type="email" autoComplete="username" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} required /></div>
        <div><label htmlFor="p">Password</label><input id="p" type="password" autoComplete="current-password" value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} required /></div>
        {err && <div className="err" role="alert">{err}</div>}
        <button className="btn primary" disabled={busy}>{busy ? 'Signing in…' : 'Sign in'}</button>
      </div>
    </form>
  );
}
