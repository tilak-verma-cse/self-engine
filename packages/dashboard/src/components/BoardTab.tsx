import { useMemo, useState } from 'react';
import {
  parseMentions,
  type BoardMessage,
  type BoardMessageKind,
  type Department
} from '@self-engine/protocol';
import { postBoardMessage } from '../api';
import { DiffViewer } from './DiffViewer';

interface BoardTabProps {
  messages: BoardMessage[];
  departments: Department[];
  authorName: string;
  onMessagePosted: (msg: BoardMessage) => void;
  onNotify: (kind: 'info' | 'error', text: string) => void;
}

const MESSAGE_KINDS: Array<BoardMessageKind | 'all'> = [
  'all',
  'chat',
  'dispatch',
  'deliverable',
  'verification',
  'escalation',
  'approval'
];

function renderBodyWithMentions(body: string) {
  const mentions = parseMentions(body);
  if (mentions.length === 0) {
    return <span>{body}</span>;
  }

  const re = /(@[a-zA-Z0-9_:-]+)/g;
  const parts = body.split(re);
  return (
    <span>
      {parts.map((part, idx) =>
        part.startsWith('@') && mentions.includes(part) ? (
          <span key={idx} className="mention-pill">
            {part}
          </span>
        ) : (
          <span key={idx}>{part}</span>
        )
      )}
    </span>
  );
}

export function BoardTab({
  messages,
  departments,
  authorName,
  onMessagePosted,
  onNotify
}: BoardTabProps) {
  const [roomFilter, setRoomFilter] = useState('all');
  const [kindFilter, setKindFilter] = useState<BoardMessageKind | 'all'>('all');
  const [composerRoom, setComposerRoom] = useState('general');
  const [composerKind, setComposerKind] = useState<BoardMessageKind>('chat');
  const [composerBody, setComposerBody] = useState('');
  const [composerTaskId, setComposerTaskId] = useState('');
  const [posting, setPosting] = useState(false);
  const [expandedDiffs, setExpandedDiffs] = useState<Record<string, boolean>>({});

  const rooms = useMemo(() => {
    const set = new Set<string>(['general']);
    for (const d of departments) set.add(d.name);
    for (const m of messages) set.add(m.room || 'general');
    return ['all', ...Array.from(set).sort()];
  }, [departments, messages]);

  const filteredMessages = useMemo(() => {
    return messages
      .filter((m) => {
        if (roomFilter !== 'all' && m.room !== roomFilter) return false;
        if (kindFilter !== 'all' && m.kind !== kindFilter) return false;
        return true;
      })
      .slice()
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }, [messages, roomFilter, kindFilter]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!composerBody.trim() || posting) return;
    setPosting(true);
    try {
      const res = await postBoardMessage({
        room: composerRoom.trim() || 'general',
        author: authorName || 'cto',
        kind: composerKind,
        body: composerBody.trim(),
        taskId: composerTaskId.trim() || null
      });
      onMessagePosted(res.message);
      setComposerBody('');
      setComposerTaskId('');
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to post board message');
    } finally {
      setPosting(false);
    }
  };

  const toggleDiff = (msgId: string) => {
    setExpandedDiffs((prev) => ({ ...prev, [msgId]: !prev[msgId] }));
  };

  return (
    <div className="tab-stack">
      <div className="panel">
        <div className="panel-header">
          <h2>Swarm Board &amp; Live Diff Stream</h2>
          <span className="muted-note">{filteredMessages.length} messages</span>
        </div>

        <div className="board-filters">
          <div className="filter-group">
            <span className="meta-label">Room</span>
            <div className="filter-pills">
              {rooms.map((r) => (
                <button
                  key={r}
                  type="button"
                  className={`pill-btn ${roomFilter === r ? 'pill-active' : ''}`}
                  onClick={() => {
                    setRoomFilter(r);
                    if (r !== 'all') setComposerRoom(r);
                  }}
                >
                  #{r}
                </button>
              ))}
            </div>
          </div>

          <div className="filter-group">
            <span className="meta-label">Kind</span>
            <div className="filter-pills">
              {MESSAGE_KINDS.map((k) => (
                <button
                  key={k}
                  type="button"
                  className={`pill-btn ${kindFilter === k ? 'pill-active' : ''}`}
                  onClick={() => setKindFilter(k)}
                >
                  {k}
                </button>
              ))}
            </div>
          </div>
        </div>

        <form className="board-composer" onSubmit={handleSubmit}>
          <div className="composer-controls">
            <input
              type="text"
              className="input input-sm"
              style={{ width: 140 }}
              placeholder="Room (general)"
              value={composerRoom}
              onChange={(e) => setComposerRoom(e.target.value)}
            />
            <select
              className="input input-sm"
              style={{ width: 150 }}
              value={composerKind}
              onChange={(e) => setComposerKind(e.target.value as BoardMessageKind)}
            >
              <option value="chat">chat</option>
              <option value="dispatch">dispatch</option>
              <option value="approval">approval</option>
              <option value="verification">verification</option>
              <option value="escalation">escalation</option>
            </select>
            <input
              type="text"
              className="input input-sm"
              style={{ width: 180 }}
              placeholder="Optional taskId"
              value={composerTaskId}
              onChange={(e) => setComposerTaskId(e.target.value)}
            />
          </div>
          <div className="composer-row">
            <input
              type="text"
              className="input"
              placeholder="Broadcast to swarm (supports @mgr:dept, @dept:name, @role:qa, @worker)…"
              value={composerBody}
              onChange={(e) => setComposerBody(e.target.value)}
              required
            />
            <button type="submit" className="btn btn-primary" disabled={posting}>
              {posting ? 'Posting…' : 'Send'}
            </button>
          </div>
        </form>

        <div className="board-feed">
          {filteredMessages.length === 0 ? (
            <div className="empty-state">No board messages in this view yet.</div>
          ) : (
            filteredMessages.map((msg) => {
              const isExpanded = Boolean(expandedDiffs[msg.id]);
              return (
                <article key={msg.id} className={`board-msg board-kind-${msg.kind}`}>
                  <div className="board-msg-header">
                    <div className="board-msg-left">
                      <strong className="board-author">{msg.author}</strong>
                      <span className="badge badge-neutral">#{msg.room}</span>
                      <span className={`badge kind-badge-${msg.kind}`}>{msg.kind}</span>
                      {msg.taskId && (
                        <code className="mono-chip" title="Task ID">
                          task:{msg.taskId}
                        </code>
                      )}
                    </div>
                    <time className="board-time">
                      {new Date(msg.createdAt).toLocaleTimeString()}
                    </time>
                  </div>

                  <div className="board-msg-body">{renderBodyWithMentions(msg.body)}</div>

                  {msg.deliverableRef && (
                    <div className="board-deliverable-bar">
                      <code className="mono-chip">{msg.deliverableRef}</code>
                      <button
                        type="button"
                        className="btn btn-secondary btn-xs"
                        onClick={() => toggleDiff(msg.id)}
                      >
                        {isExpanded ? 'Hide Diff / Deliverable' : 'View Diff / Deliverable'}
                      </button>
                    </div>
                  )}

                  {msg.deliverableRef && isExpanded && (
                    <div className="board-inline-diff">
                      <DiffViewer
                        blobRef={msg.deliverableRef}
                        title={`Deliverable from ${msg.author}`}
                        onClose={() => toggleDiff(msg.id)}
                      />
                    </div>
                  )}
                </article>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}
