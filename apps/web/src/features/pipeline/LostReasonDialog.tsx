import { useState } from 'react';
import { LOST_REASON_MESSAGE, LOST_REASONS } from '@simplecrm/shared';
import { Modal } from '../../ui/Modal';

/**
 * B9 · Asked whenever a lead is moved to the lost stage, from the board or the drawer. The
 * common reasons are one tap; anything else is typed. Nothing is saved until there is a reason,
 * and the server refuses a lost lead without one too, so no other path can skip this.
 */
export function LostReasonDialog({ leadName, onConfirm, onCancel }: { leadName: string; onConfirm: (reason: string) => void; onCancel: () => void }) {
  const [pick, setPick] = useState('');
  const [other, setOther] = useState('');
  const [tried, setTried] = useState(false);
  const reason = (pick === 'Other' ? other : pick).trim();
  return (
    <Modal title={`Why was ${leadName} lost?`} onClose={onCancel}>
      <form className="form" onSubmit={(e) => { e.preventDefault(); setTried(true); if (reason) onConfirm(reason); }}>
        <fieldset className="reasons">
          <legend className="sr-only">Reason</legend>
          {[...LOST_REASONS, 'Other'].map((r) => (
            <label key={r} className={`fchip ${pick === r ? 'on' : ''}`}>
              <input type="radio" name="lost-reason" value={r} checked={pick === r} onChange={() => setPick(r)} /> {r}
            </label>))}
        </fieldset>
        {pick === 'Other' && (
          <div>
            <label htmlFor="lost-other">In a few words</label>
            <input id="lost-other" maxLength={300} autoFocus value={other} onChange={(e) => setOther(e.target.value)} />
          </div>)}
        {tried && !reason && <div className="err" role="alert">{LOST_REASON_MESSAGE}</div>}
        <div className="actions">
          <button type="button" className="btn" onClick={onCancel}>Keep it open</button>
          <button className="btn primary">Mark as lost</button>
        </div>
      </form>
    </Modal>
  );
}
