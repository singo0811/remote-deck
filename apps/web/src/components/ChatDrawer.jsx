import React, { useEffect, useRef, useState } from 'react';

const QUICK_PHRASES = ['我已连接，请操作', '正在传输文件', '已完成排查', '请确认一下弹窗'];

function formatTime(ts) {
  try {
    const d = new Date(ts);
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  } catch {
    return '';
  }
}

export function ChatDrawer({ open, onClose, messages, onSend, remoteTitle }) {
  const [draft, setDraft] = useState('');
  const endRef = useRef(null);

  useEffect(() => {
    if (open) {
      endRef.current?.scrollIntoView({ behavior: 'smooth' });
    }
  }, [open, messages.length]);

  if (!open) return null;

  const submit = (e) => {
    e.preventDefault();
    const clean = draft.trim();
    if (!clean) return;
    onSend(clean);
    setDraft('');
  };

  return (
    <aside className="chat-drawer" aria-label="实时会话聊天">
      <div className="chat-drawer-header">
        <span>消息沟通 ({remoteTitle || '远程设备'})</span>
        <button type="button" className="btn-ghost" onClick={onClose}>
          收起
        </button>
      </div>

      <div className="chat-messages">
        {messages.length === 0 ? (
          <div className="rd-empty-panel" style={{ margin: 'auto' }}>
            <p className="muted">可在这里与被控端实时沟通文字消息。</p>
          </div>
        ) : (
          messages.map((m) => (
            <div key={m.id} className={`chat-bubble-wrap ${m.mine ? 'mine' : 'theirs'}`}>
              <div className="chat-bubble">{m.text}</div>
              <span className="chat-meta">
                {m.mine ? '本机' : (m.sender || '对方')} {formatTime(m.ts)}
              </span>
            </div>
          ))
        )}
        <div ref={endRef} />
      </div>

      <div className="chat-quick-bar">
        {QUICK_PHRASES.map((phrase) => (
          <button
            key={phrase}
            type="button"
            className="tag-chip"
            onClick={() => onSend(phrase)}
            style={{ flexShrink: 0 }}
          >
            {phrase}
          </button>
        ))}
      </div>

      <form className="chat-input-bar" onSubmit={submit}>
        <input
          type="text"
          className="input-control"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder="输入消息，按 Enter 发送..."
        />
        <button type="submit" className="btn-primary" disabled={!draft.trim()}>
          发送
        </button>
      </form>
    </aside>
  );
}
