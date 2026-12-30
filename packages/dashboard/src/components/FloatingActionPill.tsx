export interface NeedsYouItem {
  id: string;
  kind: 'login' | 'tool' | 'bot_check' | 'escalation';
  label: string;
  code?: string;
  seatId?: string;
}

interface FloatingActionPillProps {
  items: NeedsYouItem[];
  onResolve: (item: NeedsYouItem, approved: boolean) => void;
}

export function FloatingActionPill({ items, onResolve }: FloatingActionPillProps) {
  const hasItems = items.length > 0;

  return (
    <aside
      className={`mc-action-pill ${hasItems ? 'mc-action-pill--visible' : 'mc-action-pill--hidden'}`}
      aria-label="CEO Approval Pill"
      aria-hidden={!hasItems}
    >
      {hasItems && (
        <>
          <span className="mc-pill mc-pill-warn">
            <span className="mc-dot mc-dot-cooldown" />
            Needs you ({items.length})
          </span>

          <div className="mc-needs-items">
            {items.map((item) => (
              <div key={item.id} className="mc-needs-chip">
                <span>{item.label}</span>
                {item.code && <code>{item.code}</code>}
                <div className="mc-needs-actions">
                  <button
                    type="button"
                    className="mc-btn mc-btn-primary mc-btn-sm"
                    onClick={() => onResolve(item, true)}
                  >
                    {item.kind === 'login' ? 'Open' : 'Approve'}
                  </button>
                  <button
                    type="button"
                    className="mc-btn mc-btn-ghost mc-btn-sm"
                    onClick={() => onResolve(item, false)}
                  >
                    Dismiss
                  </button>
                </div>
              </div>
            ))}
          </div>
        </>
      )}
    </aside>
  );
}
