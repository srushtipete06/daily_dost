import { useEffect, useState } from 'react';
import { Button, Pressable, Text, TextInput, View } from 'react-native';
import { checkPin, deviceCanAuthenticate, hasPin, MAX_PIN_FAILURES, setPin, unlockWithDevice } from '../../app/lock';
import { t } from '../../ui/theme';

const input = { borderWidth: 1, borderColor: t.line, borderRadius: t.r.md, padding: t.s[3], backgroundColor: t.surface, fontSize: t.text.lg, letterSpacing: 6 } as const;
const PIN_OK = /^\d{4,8}$/;

/** C2 · Shown whenever the app is locked. Asks the phone first, then the app PIN if there is one. */
export function LockScreen({ onUnlocked, onLockedOut, onSignOut }: { onUnlocked: () => void; onLockedOut: () => void; onSignOut: () => void }) {
  const [device, setDevice] = useState(false);
  const [pinSet, setPinSet] = useState(false);
  const [pin, setPinText] = useState('');
  const [err, setErr] = useState('');

  const tryDevice = async () => { if (await unlockWithDevice()) onUnlocked(); };
  useEffect(() => {
    void (async () => {
      const [d, p] = await Promise.all([deviceCanAuthenticate(), hasPin()]);
      setDevice(d); setPinSet(p);
      if (d) await tryDevice();
    })();
  }, []);

  return (
    <View style={{ padding: t.s[5], gap: t.s[3], marginTop: 60 }}>
      <Text style={{ fontSize: t.text.xxl, fontWeight: '800', color: t.ink }}>SimpleCRM is locked</Text>
      {device && <Button title="Unlock" color={t.brand} onPress={() => void tryDevice()} />}
      {pinSet && (
        <>
          <TextInput accessibilityLabel="App PIN" placeholder="App PIN" keyboardType="number-pad" secureTextEntry maxLength={8}
            value={pin} onChangeText={setPinText} style={input} />
          <Button title="Unlock with PIN" color={t.brand} disabled={!PIN_OK.test(pin)} onPress={async () => {
            const r = await checkPin(pin);
            setPinText('');
            if (r === 'ok') onUnlocked();
            else if (r === 'locked_out') onLockedOut();
            else setErr(`Wrong PIN. After ${MAX_PIN_FAILURES} wrong tries this phone signs out and clears its data.`);
          }} />
        </>)}
      {!device && !pinSet && <Text style={{ color: t.muted }}>This phone has no way to unlock the app. Sign out and sign in again.</Text>}
      {!!err && <Text style={{ color: t.danger }}>{err}</Text>}
      <Pressable accessibilityRole="button" onPress={onSignOut} style={{ minHeight: 44, justifyContent: 'center', alignItems: 'center' }}>
        <Text style={{ color: t.danger, fontWeight: '700' }}>Sign out</Text>
      </Pressable>
    </View>
  );
}

/** C2 · Right after sign-in on a phone with no biometrics or passcode: choose an app PIN. */
export function PinSetupScreen({ onDone }: { onDone: () => void }) {
  const [a, setA] = useState('');
  const [b, setB] = useState('');
  const [err, setErr] = useState('');
  return (
    <View style={{ padding: t.s[5], gap: t.s[3], marginTop: 60 }}>
      <Text style={{ fontSize: t.text.xl, fontWeight: '800', color: t.ink }}>Choose an app PIN</Text>
      <Text style={{ color: t.muted }}>This phone has no screen lock, so SimpleCRM needs its own. 4 to 8 digits.</Text>
      <TextInput accessibilityLabel="New PIN" placeholder="New PIN" keyboardType="number-pad" secureTextEntry maxLength={8} value={a} onChangeText={setA} style={input} />
      <TextInput accessibilityLabel="Repeat PIN" placeholder="Repeat PIN" keyboardType="number-pad" secureTextEntry maxLength={8} value={b} onChangeText={setB} style={input} />
      {!!err && <Text style={{ color: t.danger }}>{err}</Text>}
      <Button title="Save PIN" color={t.brand} disabled={!PIN_OK.test(a)} onPress={async () => {
        if (a !== b) { setErr('The two PINs do not match.'); return; }
        await setPin(a);
        onDone();
      }} />
    </View>
  );
}
