import type { ReactNode } from 'react';

/**
 * B29 · Empty state: shown when a list or section has nothing to display.
 * Consistent plain-language copy, optional recovery action, polite ARIA so
 * screen-reader users hear the change when the view empties.
 */
export interface EmptyStateProps {
  /** Plain-language heading describing why nothing is shown. */
  title: string;
  /** Plain-language description. */
  description: string;
  /** Optional recovery action — rendered as the primary button. */
  action?: { label: string; onClick: () => void; disabled?: boolean };
  /** Extra content rendered below the description (e.g. a hint). */
  children?: ReactNode;
}

export function EmptyState({ title, description, action, children }: EmptyStateProps) {
  return (
    <div className="empty-state" role="status" aria-live="polite" aria-atomic="true">
      <h2 className="empty-title">{title}</h2>
      <p className="empty-desc">{description}</p>
      {children}
      {action && (
        <button className="btn primary" type="button" disabled={action.disabled} onClick={action.onClick}>
          {action.disabled ? `${action.label}…` : action.label}
        </button>
      )}
    </div>
  );
}

/**
 * B29 · Error state: shown when an operation failed and the person needs to recover.
 * role="alert" announces it immediately; an optional retry/dismiss action lets them
 * recover without leaving the screen.
 */
export interface ErrorStateProps {
  /** Plain-language heading describing what went wrong. */
  title: string;
  /** Plain-language description of what happened and what to do. */
  description: string;
  /** Optional recovery action. */
  action?: { label: string; onClick: () => void; disabled?: boolean };
  /** Optional dismiss action. */
  dismiss?: { label: string; onClick: () => void };
}

export function ErrorState({ title, description, action, dismiss }: ErrorStateProps) {
  return (
    <div className="error-state" role="alert" aria-live="polite" aria-atomic="true">
      <h2 className="error-title">{title}</h2>
      <p className="error-msg">{description}</p>
      <div className="error-actions">
        {action && (
          <button className="btn" type="button" disabled={action.disabled} onClick={action.onClick}>
            {action.disabled ? `${action.label}…` : action.label}
          </button>
        )}
        {dismiss && (
          <button className="btn ghost" type="button" onClick={dismiss.onClick}>
            {dismiss.label}
          </button>
        )}
      </div>
    </div>
  );
}
