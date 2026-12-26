import { useMemo, useState } from 'react';
import { Linking, Pressable, Text, TextInput, View } from 'react-native';
import { can, type Role, type SyncRow } from '@simplecrm/shared';
import type { ScreenProps } from '../../app/routes';
import { card, t } from '../../ui/theme';

/** WhatsApp's customer service window: free-form replies only within 24 h of the last inbound. */
export const CSW_MS = 24 * 3_600_000;

type Msg = SyncRow & { leadId: string; body: string; direction: 'in' | 'out'; status: string; error?: string | null; createdAt?: string };
type Note = SyncRow & { leadId: string; body: string; kind: string; createdAt?: string };
type Lead = SyncRow & { name: string; phone?: string | null; lastInboundAt?: string | null };

const at = (r: { createdAt?: string }) => Date.parse(r.createdAt ?? '') || 0;
const clock = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

/** Ticks for an outgoing message; `offline` means the phone could not hand it to the server yet. */
export function tickFor(m: Pick<Msg, 'direction' | 'status' | 'error'>, offline: boolean) {
  if (m.direction !== 'out') return null;
  switch (m.status) {
    case 'sent': return { icon: '✓', label: 'Sent', color: t.muted };
    case 'delivered': return { icon: '✓✓', label: 'Delivered', color: t.muted };
    case 'read': return { icon: '✓✓', label: 'Read', color: t.ok };
    case 'failed': return { icon: '!', label: m.error ? `Not sent: ${m.error.replace(/_/g, ' ')}` : 'Not sent', color: t.danger };
    default: return offline
      ? { icon: '⏱', label: 'Waiting for signal: sends when you are back online', color: t.muted }
      : { icon: '⏱', label: 'Sending', color: t.muted };
  }
}

/**
 * C6 · Notes and the WhatsApp thread on a lead. Messages and notes are written through sync, so
 * they queue offline and go out on reconnect; the ticks then follow the server's status updates.
 */
export function LeadThread({ sync, lead, userId, role }: { sync: ScreenProps['sync']; lead: Lead; userId: string; role: Role }) {
  const all = sync.rowsOf<Msg>('messages');
  const notesAll = sync.rowsOf<Note>('notes');
  const offline = sync.status.s === 'offline';
  const msgs = useMemo(() => all.filter((m) => m.leadId === lead.id).sort((a, b) => at(a) - at(b)), [all, lead.id]);
  const notes = useMemo(() => notesAll.filter((n) => n.leadId === lead.id).sort((a, b) => at(b) - at(a)), [notesAll, lead.id]);
  const [reply, setReply] = useState('');
  const [note, setNote] = useState('');
  const [err, setErr] = useState<string | null>(null);

  const lastIn = Math.max(0, ...msgs.filter((m) => m.direction === 'in').map(at), Date.parse(lead.lastInboundAt ?? '') || 0);
  const open = lastIn > 0 && Date.now() - lastIn < CSW_MS;
  const digits = (lead.phone ?? '').replace(/\D/g, '');
  const canSend = can(role, 'message:send');

  const send = async () => {
    const body = reply.trim();
    if (!body || !open) return;
    try { await sync.create('messages', { leadId: lead.id, body, templateName: null, templateVars: null }); setReply(''); setErr(null); }
    catch (e) { setErr((e as Error).message); }
  };
  const addNote = async () => {
    const body = note.trim();
    if (!body) return;
    try { await sync.create('notes', { leadId: lead.id, body, kind: 'note', authorId: userId }); setNote(''); setErr(null); }
    catch (e) { setErr((e as Error).message); }
  };

  const input = { borderWidth: 1, borderColor: t.line, borderRadius: t.r.md, padding: t.s[3], minHeight: 44, color: t.ink, backgroundColor: t.surface, flex: 1 } as const;
  const button = (label: string, onPress: () => void, disabled = false) => (
    <Pressable accessibilityRole="button" accessibilityState={{ disabled }} disabled={disabled} onPress={onPress}
      style={{ minHeight: 44, paddingHorizontal: t.s[4], borderRadius: t.r.md, justifyContent: 'center', backgroundColor: disabled ? t.surface2 : t.brand }}>
      <Text style={{ color: disabled ? t.muted : t.onBrand, fontWeight: '700' }}>{label}</Text>
    </Pressable>);

  return (
    <View style={{ marginTop: t.s[4] }}>
      <Text style={{ fontWeight: '700', color: t.ink, marginBottom: t.s[2] }}>WhatsApp</Text>
      <View accessibilityRole="text" style={{ padding: t.s[3], borderRadius: t.r.md, marginBottom: t.s[2], backgroundColor: open ? t.brandSoft : t.warnSoft }}>
        <Text style={{ color: t.ink, fontSize: t.text.sm }}>
          {open
            ? `You can reply here until ${clock.format(lastIn + CSW_MS)}.`
            : 'The 24-hour reply window is closed, so WhatsApp only allows approved templates. You can still message from WhatsApp on this phone.'}
        </Text>
      </View>

      {msgs.length === 0
        ? <Text style={{ color: t.muted, marginBottom: t.s[2] }}>No messages yet.</Text>
        : msgs.map((m) => {
          const tick = tickFor(m, offline);
          const mine = m.direction === 'out';
          return (
            <View key={m.id} accessibilityLabel={`${mine ? 'You' : lead.name}: ${m.body}${tick ? `. ${tick.label}` : ''}`}
              style={{ alignSelf: mine ? 'flex-end' : 'flex-start', maxWidth: '85%', marginBottom: t.s[2], padding: t.s[3],
                borderRadius: t.r.lg, backgroundColor: mine ? t.brandSoft : t.surface, borderWidth: mine ? 0 : 1, borderColor: t.line }}>
              <Text style={{ color: t.ink }}>{m.body || '[template message]'}</Text>
              <Text style={{ color: t.muted, fontSize: t.text.xs, textAlign: 'right' }}>
                {at(m) ? clock.format(at(m)) : ''}{tick ? <Text style={{ color: tick.color }}>{`  ${tick.icon}`}</Text> : null}
              </Text>
              {m.status === 'failed' && tick ? <Text style={{ color: t.danger, fontSize: t.text.xs }}>{tick.label}</Text> : null}
            </View>);
        })}

      {canSend && open && (
        <View style={{ flexDirection: 'row', gap: t.s[2], marginTop: t.s[1] }}>
          <TextInput style={input} value={reply} onChangeText={setReply} placeholder={offline ? 'Reply: sends when back online' : 'Reply on WhatsApp'}
            placeholderTextColor={t.muted} accessibilityLabel="WhatsApp reply" multiline />
          {button('Send', () => void send(), !reply.trim())}
        </View>)}
      {!open && digits ? (
        <Pressable accessibilityRole="link" onPress={() => void Linking.openURL(`https://wa.me/${digits}`)} style={{ minHeight: 44, justifyContent: 'center' }}>
          <Text style={{ color: t.brandInk, fontWeight: '700' }}>Open in WhatsApp on this phone</Text>
        </Pressable>) : null}
      {offline && msgs.some((m) => m.direction === 'out' && m.status === 'queued')
        ? <Text style={{ color: t.muted, fontSize: t.text.xs }}>No signal: queued messages send as soon as you reconnect.</Text> : null}

      <Text style={{ fontWeight: '700', color: t.ink, marginTop: t.s[4], marginBottom: t.s[2] }}>Notes</Text>
      {can(role, 'note:create') && (
        <View style={{ flexDirection: 'row', gap: t.s[2], marginBottom: t.s[2] }}>
          <TextInput style={input} value={note} onChangeText={setNote} placeholder="Add a note" placeholderTextColor={t.muted} accessibilityLabel="New note" multiline />
          {button('Add', () => void addNote(), !note.trim())}
        </View>)}
      {notes.length === 0
        ? <Text style={{ color: t.muted }}>No notes yet.</Text>
        : notes.map((n) => (
          <View key={n.id} style={{ ...card(), marginBottom: t.s[2] }}>
            <Text style={{ color: t.muted, fontSize: t.text.xs }}>{n.kind !== 'note' ? `${n.kind} · ` : ''}{at(n) ? clock.format(at(n)) : ''}</Text>
            <Text style={{ color: t.ink }}>{n.body}</Text>
          </View>))}
      {err && <Text style={{ color: t.danger, marginTop: t.s[2] }} accessibilityRole="alert">{err}</Text>}
    </View>
  );
}
