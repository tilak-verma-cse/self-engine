import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

export interface CommandPaletteProps {
  open: boolean;
  leftSidebarOpen: boolean;
  rightStageOpen: boolean;
  planExpanded: boolean;
  onClose: () => void;
  onTogglePalette: () => void;
  onDispatchGoal: (goal: string) => void;
  onToggleLeftSidebar: () => void;
  onToggleRightStage: () => void;
  onAddSeatPrompt: () => void;
  onOpenResults: () => void;
  onTogglePlan: () => void;
  onRequestApprovalCheck: () => void;
}

interface PaletteCommand {
  id: string;
  label: string;
  kbd: string;
  keywords: string;
  run: () => void;
}

export function CommandPalette({
  open,
  leftSidebarOpen,
  rightStageOpen,
  planExpanded,
  onClose,
  onTogglePalette,
  onDispatchGoal,
  onToggleLeftSidebar,
  onToggleRightStage,
  onAddSeatPrompt,
  onOpenResults,
  onTogglePlan,
  onRequestApprovalCheck
}: CommandPaletteProps) {
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const commands = useMemo<PaletteCommand[]>(() => {
    const trimmed = query.trim();
    const baseCommands: PaletteCommand[] = [
      {
        id: 'toggle-left',
        label: `${leftSidebarOpen ? 'Hide' : 'Show'} Left Sidebar (Pool & History)`,
        kbd: 'Pool',
        keywords: 'pool sidebar history left seats',
        run: onToggleLeftSidebar
      },
      {
        id: 'toggle-right',
        label: `${rightStageOpen ? 'Hide' : 'Show'} Right Stage Pane (Live Stage)`,
        kbd: 'Stage',
        keywords: 'stage right live containers grid focus webview',
        run: onToggleRightStage
      },
      {
        id: 'add-seat',
        label: 'Add seat to pool',
        kbd: '+ Seat',
        keywords: 'add seat pool provider gemini claude chatgpt',
        run: onAddSeatPrompt
      },
      {
        id: 'open-results',
        label: 'Open Results Drawer',
        kbd: 'Results',
        keywords: 'results drawer evidence report rubric',
        run: onOpenResults
      },
      {
        id: 'toggle-plan',
        label: `${planExpanded ? 'Collapse' : 'Expand'} Plan details`,
        kbd: 'Plan',
        keywords: 'plan steps expand collapse tree',
        run: onTogglePlan
      },
      {
        id: 'request-approval',
        label: 'Request CEO Approval Check',
        kbd: 'Check',
        keywords: 'approval ceo check pill login tool',
        run: onRequestApprovalCheck
      }
    ];

    if (!trimmed) {
      return [
        {
          id: 'dispatch-sample',
          label: 'Dispatch goal: "Compare AI agent runtimes and build a benchmark"',
          kbd: '↵',
          keywords: 'dispatch goal run one mind',
          run: () => onDispatchGoal('Compare AI agent runtimes and build a benchmark')
        },
        ...baseCommands
      ];
    }

    const lower = trimmed.toLowerCase();
    const matching = baseCommands.filter(
      (cmd) =>
        cmd.label.toLowerCase().includes(lower) ||
        cmd.keywords.toLowerCase().includes(lower)
    );

    const customDispatch: PaletteCommand = {
      id: 'dispatch-custom',
      label: `Dispatch goal: "${trimmed}"`,
      kbd: '↵',
      keywords: trimmed,
      run: () => onDispatchGoal(trimmed)
    };

    return [customDispatch, ...matching];
  }, [
    query,
    leftSidebarOpen,
    rightStageOpen,
    planExpanded,
    onDispatchGoal,
    onToggleLeftSidebar,
    onToggleRightStage,
    onAddSeatPrompt,
    onOpenResults,
    onTogglePlan,
    onRequestApprovalCheck
  ]);

  const executeCommand = useCallback(
    (cmd: PaletteCommand | undefined) => {
      if (!cmd) return;
      cmd.run();
      onClose();
    },
    [onClose]
  );

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        onTogglePalette();
        return;
      }
      if (!open) return;

      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        setActiveIndex((idx) => (commands.length === 0 ? 0 : (idx + 1) % commands.length));
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        setActiveIndex((idx) =>
          commands.length === 0 ? 0 : (idx - 1 + commands.length) % commands.length
        );
      } else if (e.key === 'Enter') {
        e.preventDefault();
        executeCommand(commands[activeIndex] ?? commands[0]);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [open, commands, activeIndex, onClose, onTogglePalette, executeCommand]);

  useEffect(() => {
    if (open) {
      setQuery('');
      setActiveIndex(0);
      inputRef.current?.focus();
    }
  }, [open]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  if (!open) return null;

  return (
    <div
      className="mc-cmdk-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Command Palette"
      onClick={onClose}
    >
      <div className="mc-cmdk-dialog" onClick={(e) => e.stopPropagation()}>
        <div className="mc-cmdk-head">
          <span className="mc-prompt-chevron">&gt;</span>
          <input
            ref={inputRef}
            autoFocus
            type="text"
            className="mc-cmdk-input"
            placeholder="Type a goal to dispatch or search commands…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            aria-label="Command palette search"
          />
          <span className="mc-cmdk-kbd">Esc</span>
        </div>

        <div className="mc-cmdk-list" role="listbox" aria-label="Commands">
          {commands.map((cmd, idx) => (
            <button
              key={cmd.id}
              type="button"
              role="option"
              aria-selected={idx === activeIndex}
              className={`mc-cmdk-item ${idx === activeIndex ? 'active' : ''}`}
              onMouseEnter={() => setActiveIndex(idx)}
              onClick={() => executeCommand(cmd)}
            >
              <span>{cmd.label}</span>
              <span className="mc-cmdk-kbd">{cmd.kbd}</span>
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
