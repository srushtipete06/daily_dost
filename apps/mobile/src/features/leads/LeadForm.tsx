import { useState, type ComponentProps } from 'react';
import { Pressable, ScrollView, Switch, Text, TextInput, View } from 'react-native';
import {
  changedLeadFields, draftToLeadPatch, emptyLeadDraft, leadToDraft, normaliseTag, TEMPERATURES, type LeadDraft, type LeadFormErrors,
} from '@simplecrm/shared';
import { useSettings } from '../../app/settings-context';
import { h1, sub, t } from '../../ui/theme';

const input = {
  borderWidth: 1, borderColor: t.line, borderRadius: t.r.md, padding: t.s[3],
  backgroundColor: t.surface, color: t.ink, minHeight: 44,
} as const;

function Chips({ label, options, value, onChange, error, allowNone }: {
  label: string; options: readonly string[]; value: string; onChange: (v: string) => void; error?: string; allowNone?: string;
}) {
  const all = allowNone ? ['', ...options] : options;
  return (
    <View style={{ marginBottom: t.s[3] }} accessibilityRole="radiogroup" accessibilityLabel={label}>
      <Text style={{ fontWeight: '700', color: t.ink, marginBottom: t.s[1] }}>{label}</Text>
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: t.s[2] }}>
        {all.map((o) => {
          const on = o === value;
          return (
            <Pressable key={o || 'none'} accessibilityRole="radio" accessibilityState={{ checked: on }} onPress={() => onChange(o)}
              style={{ paddingVertical: t.s[2], paddingHorizontal: t.s[3], borderRadius: t.r.pill, minHeight: 40, justifyContent: 'center',
                backgroundColor: on ? t.brand : t.surface, borderWidth: 1, borderColor: on ? t.brand : t.line }}>
              <Text style={{ color: on ? t.onBrand : t.ink }}>{o || allowNone}</Text>
            </Pressable>);
        })}
      </View>
      {error ? <Text style={{ color: t.danger, marginTop: t.s[1] }} accessibilityLiveRegion="polite">{error}</Text> : null}
    </View>
  );
}

/**
 * C4 · Add or edit a lead on the phone. The same rules and the same messages as the web form and
 * the server (B6's `draftToLeadPatch`), so a lead saved here is never refused later. An edit sends
 * only the fields that changed (`changedLeadFields`), so it cannot undo a teammate's newer change
 * to a field this person never touched. Saves go to the phone first and sync when they can.
 */
export function LeadForm({ lead, ownerId, onSave, onCancel }: {
  lead?: Record<string, unknown> & { id: string };
  ownerId: string;
  onSave: (patch: Record<string, unknown>) => Promise<void>;
  onCancel: () => void;
}) {
  const settings = useSettings();
  const [d, setD] = useState<LeadDraft>(() => lead ? leadToDraft(lead) : emptyLeadDraft({ stage: settings.stages[0], currency: settings.currency, ownerId }));
  const [errors, setErrors] = useState<LeadFormErrors>({});
  const [tried, setTried] = useState(false);
  const [tagText, setTagText] = useState(d.tags.join(', '));
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState('');

  const set = (p: Partial<LeadDraft>) => {
    const next = { ...d, ...p };
    setD(next);
    if (tried) { const r = draftToLeadPatch(next, settings); setErrors(r.ok ? {} : r.errors); }
  };
  const text = (k: 'name' | 'company' | 'phone' | 'email' | 'interest' | 'value' | 'nextAction' | 'note', label: string,
    extra: Partial<ComponentProps<typeof TextInput>> = {}) => (
    <View style={{ marginBottom: t.s[3] }}>
      <Text style={{ fontWeight: '700', color: t.ink, marginBottom: t.s[1] }}>{label}</Text>
      <TextInput value={d[k]} onChangeText={(v) => set({ [k]: v } as Partial<LeadDraft>)} accessibilityLabel={label}
        style={{ ...input, borderColor: errors[k] ? t.danger : t.line }} {...extra} />
      {errors[k] ? <Text style={{ color: t.danger, marginTop: t.s[1] }} accessibilityLiveRegion="polite">{errors[k]}</Text> : null}
    </View>
  );

  const save = async () => {
    setTried(true); setFailed('');
    const draft = { ...d, tags: tagText.split(',').map(normaliseTag).filter(Boolean) };
    const r = draftToLeadPatch(draft, settings);
    if (!r.ok) { setErrors(r.errors); return; }
    const patch = lead ? changedLeadFields(lead, r.patch) : r.patch;
    if (lead && !Object.keys(patch).length) { onCancel(); return; }
    setSaving(true);
    try { await onSave(patch); }
    catch (e) { setFailed((e as Error).message || 'Could not save.'); }
    finally { setSaving(false); }
  };
  const nErr = Object.keys(errors).length;

  return (
    <ScrollView contentContainerStyle={{ padding: t.s[4], backgroundColor: t.bg, flexGrow: 1 }} keyboardShouldPersistTaps="handled">
      <Text style={h1}>{lead ? `Edit ${String(lead.name ?? 'lead')}` : 'Add a lead'}</Text>
      <Text style={sub}>Saved on this phone straight away, synced or not.</Text>
      {text('name', 'Name *', { autoFocus: !lead, autoCapitalize: 'words' })}
      {text('company', 'Company')}
      {text('phone', 'Phone', { keyboardType: 'phone-pad', placeholder: '+91 98765 43210' })}
      {text('email', 'Email', { keyboardType: 'email-address', autoCapitalize: 'none' })}
      {text('interest', 'Interested in')}
      <Chips label="Stage" options={settings.stages.filter((s) => s !== settings.lostStage || s === lead?.stage)} value={d.stage} onChange={(stage) => set({ stage })} error={errors.stage} />
      <Chips label="Temperature" options={TEMPERATURES} value={d.temp} onChange={(temp) => set({ temp })} error={errors.temp} />
      <Chips label="Source" options={settings.sources} value={d.source} onChange={(source) => set({ source })} error={errors.source} allowNone="Not known" />
      {text('value', `Potential value (${d.currency})`, { keyboardType: 'decimal-pad', placeholder: '0' })}
      {text('nextAction', 'Next action', { placeholder: 'e.g. Send the quote' })}
      <View style={{ marginBottom: t.s[3] }}>
        <Text style={{ fontWeight: '700', color: t.ink, marginBottom: t.s[1] }}>Tags</Text>
        <TextInput value={tagText} onChangeText={setTagText} accessibilityLabel="Tags, separated by commas" placeholder="vip, mumbai"
          autoCapitalize="none" style={{ ...input, borderColor: errors.tags ? t.danger : t.line }} />
        {errors.tags ? <Text style={{ color: t.danger, marginTop: t.s[1] }}>{errors.tags}</Text> : null}
      </View>
      {text('note', 'Note', { multiline: true, style: { ...input, minHeight: 88, textAlignVertical: 'top' } })}
      <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', minHeight: 48, marginBottom: t.s[3] }}>
        <Text style={{ color: t.ink, flex: 1 }}>They agreed to be contacted on WhatsApp</Text>
        <Switch value={d.waOptIn} onValueChange={(waOptIn) => set({ waOptIn })} accessibilityLabel="WhatsApp consent" />
      </View>

      {nErr > 0 && <Text style={{ color: t.danger, marginBottom: t.s[2] }} accessibilityLiveRegion="assertive">Fix the {nErr === 1 ? 'field' : `${nErr} fields`} marked above.</Text>}
      {failed ? <Text style={{ color: t.danger, marginBottom: t.s[2] }}>{failed}</Text> : null}
      <View style={{ flexDirection: 'row', gap: t.s[3] }}>
        <Pressable accessibilityRole="button" onPress={onCancel} style={{ flex: 1, alignItems: 'center', minHeight: 48, justifyContent: 'center' }}>
          <Text style={{ color: t.muted, fontWeight: '700' }}>Cancel</Text>
        </Pressable>
        <Pressable accessibilityRole="button" disabled={saving} onPress={() => void save()}
          style={{ flex: 1, backgroundColor: t.brand, borderRadius: t.r.md, alignItems: 'center', minHeight: 48, justifyContent: 'center', opacity: saving ? 0.6 : 1 }}>
          <Text style={{ color: t.onBrand, fontWeight: '700' }}>{saving ? 'Saving…' : 'Save'}</Text>
        </Pressable>
      </View>
    </ScrollView>
  );
}
