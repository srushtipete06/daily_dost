import { memo, useCallback, useDeferredValue, useMemo, useState, type ReactNode } from 'react';
import { FlatList, Linking, Modal, Pressable, ScrollView, Text, TextInput, View } from 'react-native';
import { can, leadScore, LOST_REASONS, type SyncRow } from '@simplecrm/shared';
import { useSession } from '../../app/session-context';
import { useStages } from '../../app/settings-context';
import type { ScreenProps } from '../../app/routes';
import { card, h1, sub, t } from '../../ui/theme';
import { LeadForm } from './LeadForm';
import { LeadThread } from './LeadThread';

type LeadRow = SyncRow & {
  name: string; company?: string | null; phone?: string | null; email?: string | null; interest?: string | null;
  source?: string | null; stage: string; temp: string; valueMinor: number; currency?: string; note?: string | null;
  nextAction?: string | null; tags?: string[]; waOptIn?: boolean; ownerId?: string;
};

/** C9 · Every list row is the same height, so FlatList can place row 40 000 without measuring 39 999. */
const ROW_H = 76;
const ROW_GAP = t.s[2];

type Indexed = { lead: LeadRow; hay: string; score: number };

const LeadItem = memo(function LeadItem({ item, onOpen }: { item: Indexed; onOpen: (id: string) => void }) {
  const l = item.lead;
  return (
    <Pressable style={{ ...card(), height: ROW_H, marginBottom: ROW_GAP, justifyContent: 'center' }} accessibilityRole="button"
      accessibilityLabel={`Open ${l.name}`} onPress={() => onOpen(l.id)}>
      <Text numberOfLines={1} style={{ fontWeight: '700', color: t.ink }}>{l.name}</Text>
      <Text numberOfLines={1} style={{ color: t.muted, fontSize: t.text.sm }}>
        {[l.company, l.stage, l.temp].filter(Boolean).join(' · ')} · score {item.score}
      </Text>
    </Pressable>
  );
});

const field = () => ({
  borderWidth: 1, borderColor: t.line, borderRadius: t.r.md, padding: t.s[3],
  backgroundColor: t.surface, color: t.ink, minHeight: 44,
});

/** M4d · Leads on mobile: search, capture, and the one lead a tap opens. */
export function LeadsScreen({ sync, openLead, openLeadId }: ScreenProps) {
  const sess = useSession();
  const role = sess.user.role;
  const { stages, lostStage } = useStages();
  const [q, setQ] = useState('');
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState(false);
  const all = sync.rowsOf<LeadRow>('leads');

  // C9 · Search text and score are worked out once per sync, not once per keystroke or per frame.
  const indexed = useMemo<Indexed[]>(() => all.map((l) => ({
    lead: l,
    hay: `${l.name} ${l.company ?? ''} ${l.phone ?? ''} ${l.email ?? ''} ${(l.tags ?? []).join(' ')}`.toLowerCase(),
    score: leadScore(l).score,
  })), [all]);
  // Typing stays responsive: the filter over 50 k rows runs at lower priority than the keystroke.
  const query = useDeferredValue(q.trim().toLowerCase());
  const leads = useMemo(() => (query ? indexed.filter((x) => x.hay.includes(query)) : indexed), [indexed, query]);
  const onOpen = useCallback((id: string) => openLead(id), [openLead]);
  const open = all.find((l) => l.id === openLeadId) ?? null;

  return (
    <View style={{ flex: 1, padding: t.s[4] }}>
      <Text style={h1()}>Leads</Text>
      <Text style={sub()}>{all.length} in your list</Text>

      <TextInput value={q} onChangeText={setQ} placeholder="Search name, company, phone or tag" accessibilityLabel="Search leads"
        style={{ ...field(), marginBottom: t.s[3] }} />

      {can(role, 'lead:create') && (
        <Pressable accessibilityRole="button" onPress={() => setAdding(true)}
          style={{ backgroundColor: t.brand, borderRadius: t.r.md, padding: t.s[3], alignItems: 'center', marginBottom: t.s[3], minHeight: 48, justifyContent: 'center' }}>
          <Text style={{ color: t.onBrand, fontWeight: '700' }}>Add a lead</Text>
        </Pressable>)}

      <FlatList
        data={leads}
        keyExtractor={(x) => x.lead.id}
        renderItem={({ item }) => <LeadItem item={item} onOpen={onOpen} />}
        getItemLayout={(_, index) => ({ length: ROW_H + ROW_GAP, offset: (ROW_H + ROW_GAP) * index, index })}
        initialNumToRender={15}
        maxToRenderPerBatch={20}
        windowSize={9}
        removeClippedSubviews
        ListEmptyComponent={<Text style={{ color: t.muted }}>
          {q ? 'Nothing matches that search.' : 'No leads yet. They appear here after the first sync.'}
        </Text>} />

      <Modal visible={adding} animationType="slide" onRequestClose={() => setAdding(false)}>
        <LeadForm ownerId={sess.user.id} onCancel={() => setAdding(false)}
          onSave={async (patch) => { await sync.create('leads', patch); setAdding(false); }} />
      </Modal>

      <Modal visible={!!open} animationType="slide" onRequestClose={() => (editing ? setEditing(false) : openLead(null))}>
        {open && (editing
          ? <LeadForm lead={open} ownerId={open.ownerId ?? sess.user.id} onCancel={() => setEditing(false)}
              onSave={async (patch) => { await sync.mutate('leads', open.id, patch); setEditing(false); }} />
          : <LeadSheet lead={open} stages={stages} lostStage={lostStage} canEdit={can(role, 'lead:update')} onEdit={() => setEditing(true)}
              onStage={(stage, lostReason) => void sync.mutate('leads', open.id, lostReason ? { stage, lostReason } : { stage })}
              onClose={() => openLead(null)}>
              <LeadThread sync={sync} lead={open} userId={sess.user.id} role={role} />
            </LeadSheet>)}
      </Modal>
    </View>
  );
}

function Row({ label, value }: { label: string; value?: string | null }) {
  return value ? (
    <View style={{ flexDirection: 'row', paddingVertical: t.s[1] }}>
      <Text style={{ color: t.muted, width: 110 }}>{label}</Text><Text style={{ color: t.ink, flex: 1 }}>{value}</Text>
    </View>) : null;
}

function LeadSheet({ lead, stages, lostStage, canEdit, onStage, onEdit, onClose, children }: {
  lead: LeadRow; stages: readonly string[]; lostStage: string; canEdit: boolean;
  onStage: (stage: string, lostReason?: string) => void; onEdit: () => void; onClose: () => void; children?: ReactNode;
}) {
  const digits = (lead.phone ?? '').replace(/\D/g, '');
  const action = (label: string, onPress: () => void, primary = false) => (
    <Pressable accessibilityRole="button" onPress={onPress}
      style={{ flex: 1, minHeight: 48, borderRadius: t.r.md, alignItems: 'center', justifyContent: 'center',
        backgroundColor: primary ? t.brand : t.surface, borderWidth: 1, borderColor: primary ? t.brand : t.line }}>
      <Text style={{ color: primary ? t.onBrand : t.ink, fontWeight: '700' }}>{label}</Text>
    </Pressable>);
  const score = leadScore(lead);
  // B9: the lost stage asks why first, as on the web; the server refuses it without a reason.
  const [askWhy, setAskWhy] = useState(false);
  return (
    <ScrollView contentContainerStyle={{ padding: t.s[4], backgroundColor: t.bg, flexGrow: 1 }}>
      <Pressable accessibilityRole="button" accessibilityLabel="Close" onPress={onClose} style={{ minHeight: 44, justifyContent: 'center' }}>
        <Text style={{ color: t.brand, fontWeight: '700' }}>‹ Back</Text>
      </Pressable>
      <Text style={h1()}>{lead.name}</Text>
      <Text style={sub()}>{[lead.company, lead.interest].filter(Boolean).join(' · ') || 'No company yet'}</Text>

      <View style={{ flexDirection: 'row', gap: t.s[2], marginBottom: t.s[3] }}>
        {lead.phone ? action('Call', () => void Linking.openURL(`tel:${lead.phone}`), true) : null}
        {digits ? action('WhatsApp', () => void Linking.openURL(`https://wa.me/${digits}`)) : null}
        {canEdit ? action('Edit', onEdit) : null}
      </View>

      <View style={card()}>
        <Row label="Phone" value={lead.phone} />
        <Row label="Email" value={lead.email} />
        <Row label="Source" value={lead.source} />
        <Row label="Temperature" value={lead.temp} />
        <Row label="Value" value={lead.valueMinor ? `${lead.currency ?? ''} ${(lead.valueMinor / 100).toLocaleString('en-IN')}` : null} />
        <Row label="Next action" value={lead.nextAction} />
        <Row label="Tags" value={(lead.tags ?? []).length ? (lead.tags ?? []).map((x) => `#${x}`).join(' ') : null} />
        <Row label="WhatsApp" value={lead.waOptIn ? 'Agreed to be contacted' : null} />
      </View>

      <View style={card()}>
        <Text style={{ fontWeight: '700', color: t.ink }}>Lead score {score.score}/100</Text>
        <Text style={{ color: t.muted, fontSize: t.text.sm }}>{score.reasons.join(' · ')}</Text>
      </View>

      <Text style={{ fontWeight: '700', color: t.ink, marginBottom: t.s[2] }}>Stage</Text>
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: t.s[2] }}>
        {stages.map((s) => {
          const on = s === lead.stage;
          return (
            <Pressable key={s} disabled={!canEdit} accessibilityRole="button" accessibilityState={{ selected: on }}
              onPress={() => (s === lostStage && lead.stage !== lostStage ? setAskWhy(true) : onStage(s))}
              style={{
                paddingVertical: t.s[3], paddingHorizontal: t.s[4], borderRadius: t.r.pill, minHeight: 44, justifyContent: 'center',
                backgroundColor: on ? t.brand : t.surface, borderWidth: 1, borderColor: on ? t.brand : t.line,
              }}>
              <Text style={{ color: on ? t.onBrand : t.ink }}>{s}</Text>
            </Pressable>);
        })}
      </View>
      {askWhy && (
        <View style={{ ...card(), marginTop: t.s[3] }} accessibilityRole="radiogroup" accessibilityLabel="Why was this lead lost?">
          <Text style={{ fontWeight: '700', color: t.ink, marginBottom: t.s[2] }}>Why was it lost?</Text>
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: t.s[2] }}>
            {LOST_REASONS.map((r) => (
              <Pressable key={r} accessibilityRole="button" onPress={() => { setAskWhy(false); onStage(lostStage, r); }}
                style={{ paddingVertical: t.s[2], paddingHorizontal: t.s[3], borderRadius: t.r.pill, minHeight: 44, justifyContent: 'center', borderWidth: 1, borderColor: t.line, backgroundColor: t.surface }}>
                <Text style={{ color: t.ink }}>{r}</Text>
              </Pressable>))}
          </View>
          <Pressable accessibilityRole="button" onPress={() => setAskWhy(false)} style={{ minHeight: 44, justifyContent: 'center' }}>
            <Text style={{ color: t.muted }}>Keep it open</Text>
          </Pressable>
        </View>)}
      {!canEdit && <Text style={{ color: t.muted, fontSize: t.text.xs, marginTop: t.s[2] }}>You can see this lead but not change it.</Text>}

      {lead.note ? <View style={{ ...card(), marginTop: t.s[4] }}><Text style={{ color: t.ink }}>{lead.note}</Text></View> : null}
      {children}
    </ScrollView>
  );
}
