import { useMemo, useState } from 'react';
import { guessImportMapping, LEAD_IMPORT_FIELDS, previewCsv, type LeadImportField } from '@simplecrm/shared';
import { api } from '../../app/session';
import { engine } from '../../sync/store';
import { Modal } from '../../ui/Modal';

interface ReportRow { row: number; action: 'create' | 'skip' | 'error'; reason?: string; duplicateOf?: string; name?: string }
interface Report { dryRun: boolean; total: number; created: number; skipped: number; errors: number; rows: ReportRow[] }

const MAX_BYTES = 5_000_000; // the API's limit (docs/openapi.yaml, /v1/leads/import)
const FIELD_LABEL: Record<LeadImportField, string> = {
  name: 'Name', company: 'Company', phone: 'Phone', email: 'Email', interest: 'Interested in', source: 'Source',
  stage: 'Stage', temp: 'Temperature', valueMinor: 'Value (in paise / cents)', note: 'Note',
};

/**
 * M4b · B10 · Import wizard over A15's endpoint: choose a file, say which column is which (with a
 * first guess from the headers), see what *would* happen — a dry run, row by row — and only then
 * write. Nothing is created until the last step, and the server's report names every row it
 * would skip or refuse and why, so a messy 5,000-row file is fixed before anything lands.
 */
export function ImportWizard({ onClose }: { onClose: () => void }) {
  const [step, setStep] = useState<'file' | 'map' | 'review' | 'done'>('file');
  const [csv, setCsv] = useState('');
  const [fileName, setFileName] = useState('');
  const [mapping, setMapping] = useState<Record<string, LeadImportField | ''>>({});
  const [report, setReport] = useState<Report | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const preview = useMemo(() => (csv ? previewCsv(csv, 6) : []), [csv]);
  const headers = preview[0] ?? [];
  const nameMapped = Object.values(mapping).includes('name');
  const dupField = LEAD_IMPORT_FIELDS.find((f) => Object.values(mapping).filter((v) => v === f).length > 1);

  const run = async (dryRun: boolean) => {
    setBusy(true); setError('');
    try {
      const r = await api<Report>('/v1/leads/import', { method: 'POST', body: JSON.stringify({ csv, mapping, dryRun }) });
      setReport(r);
      setStep(dryRun ? 'review' : 'done');
      if (!dryRun) void engine?.sync().catch(() => undefined); // bring the new leads down now
    } catch (e) {
      setError(navigator.onLine ? `The server refused the file: ${(e as Error).message}` : 'Importing needs a connection. Your file is still here; try again once you are online.');
    } finally { setBusy(false); }
  };

  return (
    <Modal title="Import leads" onClose={onClose}>
      <ol className="steps" aria-label="Steps">
        {(['file', 'map', 'review', 'done'] as const).map((s, i) => (
          <li key={s} aria-current={step === s ? 'step' : undefined} className={step === s ? 'on' : ''}>{i + 1}. {['File', 'Columns', 'Check', 'Done'][i]}</li>))}
      </ol>

      {step === 'file' && (
        <div className="form">
          <label htmlFor="imp-file">A CSV file with one lead per row and a header row</label>
          <input id="imp-file" type="file" accept=".csv,text/csv" onChange={async (e) => {
            const f = e.target.files?.[0];
            setError('');
            if (!f) return;
            if (/\.xlsx?$/i.test(f.name)) { setError('Excel files: open it, choose File → Save As → CSV, and pick that file.'); return; }
            if (f.size > MAX_BYTES) { setError(`That file is ${(f.size / 1e6).toFixed(1)} MB; the limit is 5 MB. Split it into smaller files.`); return; }
            const text = await f.text();
            const rows = previewCsv(text, 2);
            if (rows.length < 2) { setError('The file needs a header row and at least one lead.'); return; }
            setCsv(text); setFileName(f.name); setMapping(guessImportMapping(rows[0])); setStep('map');
          }} />
          <small>Up to 5 MB. Excel users: save as CSV first.</small>
        </div>)}

      {step === 'map' && (
        <div className="form">
          <div><b>{fileName}</b> — say what each column holds. Columns set to “Skip” are ignored.</div>
          <div className="map-table" role="table" aria-label="Column mapping">
            {headers.map((h, ci) => (
              <div key={h + ci} role="row" className="map-row">
                <div role="cell"><b>{h || `(column ${ci + 1})`}</b><small>{preview.slice(1, 4).map((r) => r[ci]).filter(Boolean).join(' · ') || '—'}</small></div>
                <div role="cell">
                  <select aria-label={`Field for column ${h}`} value={mapping[h] ?? ''} onChange={(e) => setMapping({ ...mapping, [h]: e.target.value as LeadImportField | '' })}>
                    <option value="">Skip</option>
                    {LEAD_IMPORT_FIELDS.map((f) => <option key={f} value={f}>{FIELD_LABEL[f]}</option>)}
                  </select>
                </div>
              </div>))}
          </div>
          {!nameMapped && <div className="err" role="alert">One column has to be the lead’s name.</div>}
          {dupField && <div className="err" role="alert">Two columns are set to {FIELD_LABEL[dupField]}; choose one.</div>}
          <div className="actions">
            <button type="button" className="btn" onClick={() => setStep('file')}>Back</button>
            <button type="button" className="btn primary" disabled={!nameMapped || !!dupField || busy} onClick={() => void run(true)}>
              {busy ? 'Checking…' : 'Check the file'}</button>
          </div>
        </div>)}

      {step === 'review' && report && (
        <div className="form">
          <div className="note">
            <b>Nothing has been imported yet.</b> Of {report.total} rows, <b>{report.created}</b> would be created,
            {' '}{report.skipped} skipped as duplicates and {report.errors} refused.
          </div>
          {(report.errors > 0 || report.skipped > 0) && (
            <details open={report.errors > 0}>
              <summary>Rows that would not be imported ({report.errors + report.skipped})</summary>
              <ul className="report">
                {report.rows.filter((r) => r.action !== 'create').slice(0, 200).map((r) => (
                  <li key={r.row}><span className={`pill ${r.action === 'error' ? 'hot' : ''}`}>line {r.row}</span> {r.name ? <b>{r.name}</b> : null} {r.reason}</li>))}
              </ul>
              {report.errors + report.skipped > 200 && <small>Showing the first 200.</small>}
            </details>)}
          <div className="actions">
            <button type="button" className="btn" onClick={() => setStep('map')}>Change columns</button>
            <button type="button" className="btn primary" disabled={!report.created || busy} onClick={() => void run(false)}>
              {busy ? 'Importing…' : `Import ${report.created} lead${report.created === 1 ? '' : 's'}`}</button>
          </div>
        </div>)}

      {step === 'done' && report && (
        <div className="form">
          <div className="note" role="status"><b>{report.created} lead{report.created === 1 ? '' : 's'} imported.</b> They appear in the list as the device syncs.</div>
          <div className="actions"><button type="button" className="btn primary" onClick={onClose}>Done</button></div>
        </div>)}

      {error && <div className="err" role="alert">{error}</div>}
    </Modal>
  );
}

/** M4b · B10 · Export what you can see, as the server writes it (scoped and audited, A15). */
export async function exportLeads(): Promise<void> {
  const r = await api<{ csv: string; filename: string; rows: number }>('/v1/leads/export');
  const url = URL.createObjectURL(new Blob([r.csv], { type: 'text/csv;charset=utf-8' }));
  const a = Object.assign(document.createElement('a'), { href: url, download: r.filename });
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
