export interface ResultsEvidenceItem {
  id: string;
  claim: string;
  source: string;
  confidence: number;
}

export interface ResultsMissionData {
  id: string;
  goal: string;
  summary: string;
  evidence: ResultsEvidenceItem[];
  contradictions: string[];
  savedToKb?: boolean;
}

interface ResultsDrawerProps {
  open: boolean;
  mission: ResultsMissionData;
  onClose: () => void;
  onHandoffToBuild: () => void;
  onSaveToKb: () => void;
}

export function ResultsDrawer({
  open,
  mission,
  onClose,
  onHandoffToBuild,
  onSaveToKb
}: ResultsDrawerProps) {
  if (!open) return null;

  return (
    <div
      className="mc-drawer-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Results Drawer"
      onClick={onClose}
    >
      <div className="mc-drawer" onClick={(e) => e.stopPropagation()}>
        <div className="mc-drawer-head">
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <span className="mc-pane-kicker">Results</span>
              <span className="mc-telemetry-badge">Rubric 4.8/5</span>
            </div>
            <div
              style={{
                fontSize: 14,
                fontWeight: 600,
                marginTop: 6,
                color: 'var(--text-primary)',
                lineHeight: 1.4
              }}
            >
              {mission.goal}
            </div>
          </div>

          <button
            type="button"
            className="mc-btn mc-btn-ghost mc-btn-sm"
            onClick={onClose}
            aria-label="Close results drawer"
          >
            ✕
          </button>
        </div>

        <div className="mc-drawer-body">
          <div className="mc-drawer-section">
            <span className="mc-drawer-section-title">Discovery Summary</span>
            <div className="mc-report-card">{mission.summary}</div>
          </div>

          <div className="mc-drawer-section">
            <span className="mc-drawer-section-title">
              Verified Evidence ({mission.evidence.length})
            </span>
            {mission.evidence.map((ev) => (
              <div key={ev.id} className="mc-evidence-item">
                <div
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    gap: 8
                  }}
                >
                  <span className="mc-pill mc-pill-ready">
                    {Math.round(ev.confidence * 100)}% confidence
                  </span>
                  <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                    {ev.source}
                  </span>
                </div>
                <div style={{ fontSize: 12.5, lineHeight: 1.5, color: 'var(--text-primary)' }}>
                  {ev.claim}
                </div>
              </div>
            ))}
          </div>

          <div className="mc-drawer-section">
            <span className="mc-drawer-section-title">
              Contradictions Found ({mission.contradictions.length})
            </span>
            {mission.contradictions.map((c, idx) => (
              <div key={idx} className="mc-contradiction-item">
                {c}
              </div>
            ))}
          </div>
        </div>

        <div className="mc-drawer-foot">
          <button
            type="button"
            className="mc-btn mc-btn-primary"
            onClick={onHandoffToBuild}
          >
            Hand off to build
          </button>
          <button type="button" className="mc-btn" onClick={onSaveToKb}>
            {mission.savedToKb ? 'Saved to knowledge base ✓' : 'Save to knowledge base'}
          </button>
        </div>
      </div>
    </div>
  );
}
