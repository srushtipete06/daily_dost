import { useState } from 'react';
import { Button, Text, TextInput, View } from 'react-native';
import { login, type Sess } from '../../app/session';
import { t } from '../../ui/theme';

/** M1 (mobile) · Sign-in. */
export function LoginScreen({ onDone }: { onDone: (s: Sess) => void }) {
  const [f, setF] = useState({ tenant: 'demo', email: '', password: '' });
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);

  return (
    <View style={{ padding: t.s[5], gap: t.s[3], marginTop: 60 }}>
      <Text style={{ fontSize: t.text.xxl, fontWeight: '800', color: t.ink }}>SimpleCRM</Text>
      {(['tenant', 'email', 'password'] as const).map((k) => (
        <TextInput key={k} placeholder={k} accessibilityLabel={k} autoCapitalize="none" secureTextEntry={k === 'password'}
          value={f[k]} onChangeText={(v) => setF({ ...f, [k]: v })}
          style={{ borderWidth: 1, borderColor: t.line, borderRadius: t.r.md, padding: t.s[3], backgroundColor: t.surface }} />))}
      {!!err && <Text style={{ color: t.danger }}>{err}</Text>}
      <Button title={busy ? 'Signing in…' : 'Sign in'} color={t.brand} disabled={busy} onPress={async () => {
        setErr(''); setBusy(true);
        try {
          onDone(await login(f.tenant, f.email, f.password));
        } catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
      }} />
    </View>
  );
}
