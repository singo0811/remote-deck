import React, { useEffect, useRef, useState } from 'react';
import { FRAME_KIND, MSG } from '../lib/protocol.js';

function formatBytes(bytes) {
  if (!bytes) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let val = bytes;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  return `${val.toFixed(idx === 0 ? 0 : 1)} ${units[idx]}`;
}

function isSafeSingleSegmentName(name) {
  return (
    typeof name === 'string' &&
    name.length > 0 &&
    name !== '.' &&
    name !== '..' &&
    !/[\\/:]/.test(name)
  );
}

function joinFsPath(dirPath, name) {
  const cleanDir = String(dirPath || '').replace(/[\\/]+$/, '');
  const sep = cleanDir.includes('\\') || /^[a-zA-Z]:/.test(cleanDir) ? '\\' : '/';
  if (!cleanDir) return name;
  return `${cleanDir}${sep}${name}`;
}

function CheckBox({ checked, onClick, label }) {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={checked}
      aria-label={label}
      className={`rd-check ${checked ? 'checked' : ''}`}
      onClick={(e) => {
        e.stopPropagation();
        onClick();
      }}
    >
      {checked ? (
        <svg viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="2">
          <path d="M2 6.2L4.8 9L10 3" />
        </svg>
      ) : null}
    </button>
  );
}

const UPLOAD_CHUNK = 96 * 1024;

export function FilePanel({ tier, transport, authSeq = 0, fsEventsRef, fsTick, onNotify, desktopApi }) {
  const dualSupported = Boolean(desktopApi?.localFsRoots && desktopApi?.localFsList);

  // Remote pane state
  const [roots, setRoots] = useState([]);
  const [currentPath, setCurrentPath] = useState('');
  const [parentPath, setParentPath] = useState(null);
  const [items, setItems] = useState([]);
  const [loading, setLoading] = useState(false);
  const [selected, setSelected] = useState(() => new Set());
  const [preview, setPreview] = useState(null);
  const [nameDialog, setNameDialog] = useState(null);

  // Local pane state (Electron desktop)
  const [localRoots, setLocalRoots] = useState([]);
  const [localPath, setLocalPath] = useState('');
  const [localParent, setLocalParent] = useState(null);
  const [localItems, setLocalItems] = useState([]);
  const [localLoading, setLocalLoading] = useState(false);
  const [localSelected, setLocalSelected] = useState(() => new Set());

  // Unified transfer queue
  const [transfers, setTransfers] = useState([]);
  const [dragging, setDragging] = useState(false);
  const [draggingLocal, setDraggingLocal] = useState(false);

  const lastSeqRef = useRef(0);
  const fileInputRef = useRef(null);
  const draggingCountRef = useRef(0);
  const localDragCountRef = useRef(0);
  const pendingStartsRef = useRef(new Map());
  const dualDownloadsRef = useRef(new Map());
  const uploadCancelRef = useRef(new Set());

  const sendFs = (type, extra = {}) => {
    const reqId = `fs-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    transport?.sendJson({ type, reqId, ...extra });
    return reqId;
  };

  const openNameDialog = ({ title, placeholder = '', initialValue = '', submitLabel = '确定', onSubmit }) => {
    setNameDialog({
      title,
      placeholder,
      value: initialValue,
      submitLabel,
      error: '',
      busy: false,
      onSubmit,
    });
  };

  const submitNameDialog = async (e) => {
    e?.preventDefault?.();
    if (!nameDialog || nameDialog.busy) return;
    const trimmed = String(nameDialog.value || '').trim();
    if (!isSafeSingleSegmentName(trimmed)) {
      setNameDialog((prev) => (prev ? { ...prev, error: '请输入有效名称（不能包含 / \\ : 且不能为 . 或 ..）' } : null));
      return;
    }
    const handler = nameDialog.onSubmit;
    setNameDialog(null);
    try {
      await handler?.(trimmed);
    } catch (err) {
      onNotify?.(`操作失败: ${err?.message || err}`);
    }
  };

  const openRemoteDir = (dirPath) => {
    setLoading(true);
    setSelected(new Set());
    sendFs(MSG.FS_LIST, { path: dirPath });
  };

  const openLocalDir = async (dirPath) => {
    if (!desktopApi?.localFsList) return;
    setLocalLoading(true);
    setLocalSelected(new Set());
    try {
      const listing = await desktopApi.localFsList(dirPath);
      setLocalPath(listing.path || dirPath);
      setLocalParent(listing.parent || null);
      setLocalItems(listing.items || []);
    } catch (err) {
      onNotify?.(`读取本机目录失败: ${err?.message || err}`);
    } finally {
      setLocalLoading(false);
    }
  };

  useEffect(() => {
    if (dualSupported) {
      desktopApi.localFsRoots()
        .then((list) => {
          const rs = list || [];
          setLocalRoots(rs);
          if (rs[0]?.path) void openLocalDir(rs[0].path);
        })
        .catch(() => {});
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!transport || authSeq <= 0) return;
    setLoading(false);
    if (currentPath) {
      openRemoteDir(currentPath);
    } else if (roots.length === 0) {
      sendFs(MSG.FS_ROOTS);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [transport, authSeq]);

  const upsertTransfer = (id, patch) => {
    setTransfers((prev) => {
      const idx = prev.findIndex((t) => t.id === id);
      if (idx >= 0) {
        const next = [...prev];
        const prevItem = next[idx];
        next[idx] = {
          ...prevItem,
          ...patch,
          startedAt: prevItem.startedAt || Date.now(),
          finishedAt: patch.status && patch.status !== 'running' ? (patch.finishedAt || Date.now()) : prevItem.finishedAt,
        };
        return next;
      }
      return [{ id, startedAt: Date.now(), ...patch }, ...prev].slice(0, 24);
    });
  };

  useEffect(() => {
    const list = fsEventsRef.current;
    if (!list?.length) return;
    const fresh = list.splice(0);

    for (const msg of fresh) {
      if (msg.kind === 'download_chunk') {
        const { meta, payload } = msg;
        const rec = dualDownloadsRef.current.get(meta.transferId);
        if (!rec) continue;
        rec.writeChain = rec.writeChain.then(async () => {
          if (uploadCancelRef.current.has(meta.transferId)) return;
          const bytes = payload instanceof Uint8Array ? payload : new Uint8Array(payload || 0);
          if (bytes.byteLength > 0 || !rec.started) {
            await desktopApi.localFsWriteChunk(rec.targetPath, rec.offset, bytes, !rec.started, rec.baseDir);
            rec.started = true;
            rec.offset += bytes.byteLength;
          }
          upsertTransfer(meta.transferId, {
            doneBytes: rec.offset,
            totalBytes: rec.total || rec.offset,
            status: meta.done ? 'done' : 'running',
          });
          if (meta.done) {
            dualDownloadsRef.current.delete(meta.transferId);
            onNotify?.(`已下载到本机: ${rec.name}`);
            if (localPath) void openLocalDir(localPath);
          }
        }).catch((err) => {
          dualDownloadsRef.current.delete(meta.transferId);
          upsertTransfer(meta.transferId, { status: 'error', error: err?.message || '写入失败' });
        });
        continue;
      }

      if (msg.type === MSG.FS_ERROR) {
        setLoading(false);
        const targetTid = msg.transferId || '';
        if (targetTid) {
          if (pendingStartsRef.current.has(targetTid)) {
            pendingStartsRef.current.delete(targetTid);
          }
          if (dualDownloadsRef.current.has(targetTid)) {
            dualDownloadsRef.current.delete(targetTid);
          }
          upsertTransfer(targetTid, { status: 'error', error: msg.error || '远端操作失败' });
        } else {
          for (const [tid] of pendingStartsRef.current) {
            upsertTransfer(tid, { status: 'error', error: msg.error || '远端拒绝上传' });
          }
          pendingStartsRef.current.clear();
        }
        onNotify?.(msg.error || '远端文件操作失败');
        continue;
      }
      if (msg.op === 'roots') {
        const r = msg.roots || [];
        setRoots(r);
        if (r[0]?.path) openRemoteDir(r[0].path);
      } else if (msg.op === 'list') {
        setLoading(false);
        setCurrentPath(msg.path || '');
        setParentPath(msg.parent || null);
        setItems(msg.items || []);
      } else if (msg.op === 'mkdir' || msg.op === 'rename' || msg.op === 'delete') {
        if (currentPath) openRemoteDir(currentPath);
      } else if (msg.op === 'read_text') {
        setPreview({ path: msg.path, content: msg.content || '', truncated: Boolean(msg.truncated) });
      } else if (msg.op === 'write_text') {
        onNotify?.('已保存远端文件');
        setPreview(null);
        if (currentPath) openRemoteDir(currentPath);
      } else if (msg.op === 'upload_ack') {
        const task = pendingStartsRef.current.get(msg.transferId);
        if (task) {
          pendingStartsRef.current.delete(msg.transferId);
          void pumpChunks(task, msg.offset || 0);
        }
      } else if (msg.op === 'upload_done') {
        if (msg.ok === false) {
          upsertTransfer(msg.transferId, { status: 'error', error: msg.error || '远端写入失败' });
          onNotify?.(msg.error || '上传写入失败');
        } else {
          upsertTransfer(msg.transferId, { status: 'done', doneBytes: msg.size || 0 });
          const doneName = String(msg.path || '').split(/[\\/]/).filter(Boolean).pop() || '';
          onNotify?.(doneName ? `已上传 ${doneName}` : '上传已完成');
          if (currentPath) openRemoteDir(currentPath);
        }
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fsTick]);

  const pumpChunks = async (task, initialOffset = 0) => {
    const { transferId, name, total } = task;
    let offset = Math.max(0, Number(initialOffset) || 0);
    upsertTransfer(transferId, {
      dir: 'up',
      name,
      doneBytes: offset,
      totalBytes: total,
      status: 'running',
    });

    try {
      while (offset < total || total === 0) {
        if (uploadCancelRef.current.has(transferId)) {
          transport?.sendBinary(FRAME_KIND.FILE_UP, { transferId, cancel: true }, new Uint8Array(0));
          upsertTransfer(transferId, { status: 'cancelled', error: '已取消' });
          return;
        }
        let chunk;
        if (task.file) {
          const end = Math.min(total, offset + UPLOAD_CHUNK);
          chunk = new Uint8Array(await task.file.slice(offset, end).arrayBuffer());
        } else if (task.localPath) {
          const res = await desktopApi.localFsReadChunk(task.localPath, offset, UPLOAD_CHUNK);
          chunk = res?.bytes instanceof Uint8Array ? res.bytes : new Uint8Array(res?.bytes || 0);
        } else {
          break;
        }
        offset += chunk.byteLength;
        const done = offset >= total || chunk.byteLength === 0;
        const sent = transport?.sendBinary(FRAME_KIND.FILE_UP, { transferId, done }, chunk);
        if (!sent) {
          throw new Error('传输通道已断开，上传中断');
        }
        upsertTransfer(transferId, { doneBytes: offset, totalBytes: total });
        if (done) break;
        while ((transport?.bufferedAmount?.() || 0) > 4 * 1024 * 1024) {
          if (uploadCancelRef.current.has(transferId)) {
            transport?.sendBinary(FRAME_KIND.FILE_UP, { transferId, cancel: true }, new Uint8Array(0));
            upsertTransfer(transferId, { status: 'cancelled', error: '已取消' });
            return;
          }
          await new Promise((r) => setTimeout(r, 8));
        }
      }
    } catch (err) {
      upsertTransfer(transferId, { status: 'error', error: err?.message || '上传失败' });
    }
  };

  const enqueueBrowserUploads = (fileList) => {
    if (!currentPath) {
      onNotify?.('请先选择远端目录');
      return;
    }
    for (const file of Array.from(fileList || [])) {
      const transferId = `up-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      pendingStartsRef.current.set(transferId, { transferId, file, name: file.name, total: file.size });
      upsertTransfer(transferId, { dir: 'up', name: file.name, doneBytes: 0, totalBytes: file.size, status: 'running' });
      transport?.sendJson({
        type: MSG.FS_UPLOAD_START,
        transferId,
        dirPath: currentPath,
        fileName: file.name,
        total: file.size,
        offset: 0,
      });
    }
  };

  const enqueueLocalToRemote = (localItem) => {
    if (!currentPath || localItem.isDir) return;
    const transferId = `up-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    pendingStartsRef.current.set(transferId, {
      transferId,
      localPath: localItem.path,
      name: localItem.name,
      total: localItem.size || 0,
    });
    upsertTransfer(transferId, { dir: 'up', name: localItem.name, doneBytes: 0, totalBytes: localItem.size || 0, status: 'running' });
    transport?.sendJson({
      type: MSG.FS_UPLOAD_START,
      transferId,
      dirPath: currentPath,
      fileName: localItem.name,
      total: localItem.size || 0,
      offset: 0,
    });
  };

  const downloadRemoteItem = (remoteItem) => {
    if (dualSupported && localPath && !remoteItem.isDir) {
      if (!isSafeSingleSegmentName(remoteItem.name)) {
        onNotify?.(`跳过非法文件名: ${remoteItem.name || '(空)'}`);
        return;
      }
      const transferId = `dual-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      const targetPath = joinFsPath(localPath, remoteItem.name);
      dualDownloadsRef.current.set(transferId, {
        name: remoteItem.name,
        targetPath,
        baseDir: localPath,
        total: remoteItem.size || 0,
        offset: 0,
        started: false,
        writeChain: Promise.resolve(),
      });
      upsertTransfer(transferId, {
        dir: 'down',
        name: remoteItem.name,
        doneBytes: 0,
        totalBytes: remoteItem.size || 0,
        status: 'running',
      });
      transport?.sendJson({ type: MSG.FS_DOWNLOAD, path: remoteItem.path, transferId });
      return;
    }

    if (remoteItem.isDir) {
      transport?.sendJson({
        type: MSG.FS_ZIP_DOWNLOAD,
        paths: [remoteItem.path],
        transferId: `zip-${Date.now()}`,
      });
      return;
    }
    transport?.sendJson({
      type: MSG.FS_DOWNLOAD,
      path: remoteItem.path,
      transferId: `dl-${Date.now()}`,
    });
  };

  const remotePane = (
    <section
      className="fs-pane"
      onDragEnter={(e) => {
        const types = e.dataTransfer?.types;
        if (types?.includes('Files') || types?.includes('application/x-rd-local-file')) {
          e.preventDefault();
          draggingCountRef.current += 1;
          setDragging(true);
        }
      }}
      onDragOver={(e) => {
        const types = e.dataTransfer?.types;
        if (types?.includes('Files') || types?.includes('application/x-rd-local-file')) e.preventDefault();
      }}
      onDragLeave={() => {
        draggingCountRef.current = Math.max(0, draggingCountRef.current - 1);
        if (draggingCountRef.current === 0) setDragging(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        draggingCountRef.current = 0;
        setDragging(false);
        if (e.dataTransfer?.files?.length) {
          enqueueBrowserUploads(e.dataTransfer.files);
          return;
        }
        const rawLocal = e.dataTransfer?.getData('application/x-rd-local-file');
        if (rawLocal) {
          try {
            const parsed = JSON.parse(rawLocal);
            if (parsed?.path) enqueueLocalToRemote(parsed);
          } catch {}
        }
      }}
    >
      <div className="fs-pane-head">
        <div className="fs-pane-title-row">
          <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
            <strong style={{ fontSize: '12.5px' }}>远程计算机</strong>
            {roots.map((r) => (
              <button
                key={r.path}
                type="button"
                className={`tag-chip ${currentPath.startsWith(r.path) ? 'active' : ''}`}
                onClick={() => openRemoteDir(r.path)}
              >
                {r.name}
              </button>
            ))}
          </div>
          <div style={{ display: 'flex', gap: '5px', flexWrap: 'wrap' }}>
            <input
              ref={fileInputRef}
              type="file"
              multiple
              hidden
              onChange={(e) => {
                if (e.target.files?.length) enqueueBrowserUploads(e.target.files);
                e.target.value = '';
              }}
            />
            {selected.size > 0 && (
              <button
                type="button"
                className="btn-secondary btn-xs"
                onClick={() => {
                  if (dualSupported && localPath) {
                    const picked = items.filter((x) => selected.has(x.path));
                    const files = picked.filter((x) => !x.isDir);
                    const dirs = picked.filter((x) => x.isDir);
                    files.forEach(downloadRemoteItem);
                    if (dirs.length > 0) {
                      transport?.sendJson({
                        type: MSG.FS_ZIP_DOWNLOAD,
                        paths: dirs.map((d) => d.path),
                        transferId: `zip-${Date.now()}`,
                      });
                    }
                  } else {
                    transport?.sendJson({ type: MSG.FS_ZIP_DOWNLOAD, paths: [...selected], transferId: `zip-${Date.now()}` });
                  }
                }}
              >
                {dualSupported && localPath ? `← 下载选中 (${selected.size})` : `ZIP 下载 (${selected.size})`}
              </button>
            )}
            <button type="button" className="btn-primary btn-xs" onClick={() => fileInputRef.current?.click()}>
              上传本机文件
            </button>
          </div>
        </div>

        <div className="fs-path-row">
          <button type="button" className="btn-secondary btn-xs" disabled={!parentPath} onClick={() => parentPath && openRemoteDir(parentPath)}>
            上级
          </button>
          <input
            type="text"
            className="input-control mono"
            style={{ height: '28px', fontSize: '12px' }}
            value={currentPath}
            onChange={(e) => setCurrentPath(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter' && currentPath.trim()) openRemoteDir(currentPath.trim()); }}
          />
          <button type="button" className="btn-ghost" onClick={() => currentPath && openRemoteDir(currentPath)}>
            刷新
          </button>
          <button
            type="button"
            className="btn-ghost"
            onClick={() => {
              if (!currentPath) return;
              openNameDialog({
                title: '新建远程文件夹',
                placeholder: '输入文件夹名称',
                submitLabel: '创建',
                onSubmit: (name) => sendFs(MSG.FS_MKDIR, { path: joinFsPath(currentPath, name) }),
              });
            }}
          >
            + 文件夹
          </button>
        </div>
      </div>

      <div className="fs-table-scroll" style={{ position: 'relative' }}>
        {dragging && (
          <div className="rd-drop-overlay" style={{ inset: '8px' }}>
            <span>松开上传到当前远程目录</span>
          </div>
        )}
        {loading ? (
          <div className="rd-empty-panel">正在读取远程目录...</div>
        ) : items.length === 0 ? (
          <div className="rd-empty-panel">目录为空</div>
        ) : (
          items.map((item) => (
            <div
              key={item.path}
              className="fs-row"
              draggable={!item.isDir}
              onDragStart={(e) => {
                if (item.isDir) return;
                e.dataTransfer?.setData('application/x-rd-remote-file', JSON.stringify(item));
              }}
              onDoubleClick={() => { if (item.isDir) openRemoteDir(item.path); }}
            >
              <CheckBox
                checked={selected.has(item.path)}
                label={`选择 ${item.name}`}
                onClick={() => {
                  setSelected((prev) => {
                    const next = new Set(prev);
                    if (next.has(item.path)) next.delete(item.path);
                    else next.add(item.path);
                    return next;
                  });
                }}
              />
              <span
                className="fs-row-name"
                style={{ cursor: item.isDir ? 'pointer' : 'default', fontWeight: item.isDir ? 600 : 400 }}
                onClick={() => { if (item.isDir) openRemoteDir(item.path); }}
              >
                {item.isDir ? '[目录] ' : ''}{item.name}
              </span>
              <span className="muted mono" style={{ width: '72px', textAlign: 'right', flexShrink: 0 }}>
                {item.isDir ? '' : formatBytes(item.size)}
              </span>
              <div style={{ display: 'flex', gap: '4px', flexShrink: 0 }}>
                {!item.isDir && (
                  <button type="button" className="btn-ghost" onClick={() => sendFs(MSG.FS_READ_TEXT, { path: item.path })}>
                    查看
                  </button>
                )}
                <button type="button" className="btn-secondary btn-xs" onClick={() => downloadRemoteItem(item)}>
                  {dualSupported && localPath && !item.isDir ? '← 下载' : item.isDir ? 'ZIP' : '下载'}
                </button>
                <button
                  type="button"
                  className="btn-ghost"
                  onClick={() => {
                    openNameDialog({
                      title: '重命名远程项目',
                      placeholder: '输入新名称',
                      initialValue: item.name,
                      submitLabel: '重命名',
                      onSubmit: (next) => {
                        if (next !== item.name) {
                          sendFs(MSG.FS_RENAME, { oldPath: item.path, newPath: joinFsPath(currentPath, next) });
                        }
                      },
                    });
                  }}
                >
                  重命名
                </button>
                <button
                  type="button"
                  className="btn-danger-ghost"
                  onClick={() => {
                    if (window.confirm(`确定删除 ${item.name}？`)) sendFs(MSG.FS_DELETE, { path: item.path });
                  }}
                >
                  删除
                </button>
              </div>
            </div>
          ))
        )}
      </div>
    </section>
  );

  const localPane = dualSupported ? (
    <section
      className="fs-pane"
      onDragEnter={(e) => {
        if (e.dataTransfer?.types?.includes('application/x-rd-remote-file')) {
          e.preventDefault();
          localDragCountRef.current += 1;
          setDraggingLocal(true);
        }
      }}
      onDragOver={(e) => {
        if (e.dataTransfer?.types?.includes('application/x-rd-remote-file')) e.preventDefault();
      }}
      onDragLeave={() => {
        localDragCountRef.current = Math.max(0, localDragCountRef.current - 1);
        if (localDragCountRef.current === 0) setDraggingLocal(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        localDragCountRef.current = 0;
        setDraggingLocal(false);
        const rawRemote = e.dataTransfer?.getData('application/x-rd-remote-file');
        if (rawRemote) {
          try {
            const parsed = JSON.parse(rawRemote);
            if (parsed?.path) downloadRemoteItem(parsed);
          } catch {}
        }
      }}
    >
      <div className="fs-pane-head">
        <div className="fs-pane-title-row">
          <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
            <strong style={{ fontSize: '12.5px' }}>本地计算机</strong>
            {localRoots.map((r) => (
              <button
                key={r.path}
                type="button"
                className={`tag-chip ${localPath.startsWith(r.path) ? 'active' : ''}`}
                onClick={() => void openLocalDir(r.path)}
              >
                {r.name}
              </button>
            ))}
          </div>
          {localSelected.size > 0 && (
            <button
              type="button"
              className="btn-primary btn-xs"
              onClick={() => {
                localItems.filter((x) => localSelected.has(x.path) && !x.isDir).forEach(enqueueLocalToRemote);
              }}
            >
              上传选中 ({localSelected.size}) →
            </button>
          )}
        </div>

        <div className="fs-path-row">
          <button type="button" className="btn-secondary btn-xs" disabled={!localParent} onClick={() => localParent && void openLocalDir(localParent)}>
            上级
          </button>
          <input
            type="text"
            className="input-control mono"
            style={{ height: '28px', fontSize: '12px' }}
            value={localPath}
            onChange={(e) => setLocalPath(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter' && localPath.trim()) void openLocalDir(localPath.trim()); }}
          />
          <button type="button" className="btn-ghost" onClick={() => localPath && void openLocalDir(localPath)}>
            刷新
          </button>
          <button
            type="button"
            className="btn-ghost"
            onClick={() => {
              if (!localPath) return;
              openNameDialog({
                title: '新建本地文件夹',
                placeholder: '输入文件夹名称',
                submitLabel: '创建',
                onSubmit: async (name) => {
                  await desktopApi.localFsMkdir(joinFsPath(localPath, name));
                  void openLocalDir(localPath);
                },
              });
            }}
          >
            + 文件夹
          </button>
        </div>
      </div>

      <div className="fs-table-scroll" style={{ position: 'relative' }}>
        {draggingLocal && (
          <div className="rd-drop-overlay" style={{ inset: '8px' }}>
            <span>松开下载到当前本地目录</span>
          </div>
        )}
        {localLoading ? (
          <div className="rd-empty-panel">正在读取本机目录...</div>
        ) : localItems.length === 0 ? (
          <div className="rd-empty-panel">目录为空</div>
        ) : (
          localItems.map((item) => (
            <div
              key={item.path}
              className="fs-row"
              draggable={!item.isDir}
              onDragStart={(e) => {
                if (item.isDir) return;
                e.dataTransfer?.setData('application/x-rd-local-file', JSON.stringify(item));
              }}
              onDoubleClick={() => { if (item.isDir) void openLocalDir(item.path); }}
            >
              <CheckBox
                checked={localSelected.has(item.path)}
                label={`选择本地 ${item.name}`}
                onClick={() => {
                  setLocalSelected((prev) => {
                    const next = new Set(prev);
                    if (next.has(item.path)) next.delete(item.path);
                    else next.add(item.path);
                    return next;
                  });
                }}
              />
              <span
                className="fs-row-name"
                style={{ cursor: item.isDir ? 'pointer' : 'default', fontWeight: item.isDir ? 600 : 400 }}
                onClick={() => { if (item.isDir) void openLocalDir(item.path); }}
              >
                {item.isDir ? '[目录] ' : ''}{item.name}
              </span>
              <span className="muted mono" style={{ width: '72px', textAlign: 'right', flexShrink: 0 }}>
                {item.isDir ? '' : formatBytes(item.size)}
              </span>
              <div style={{ display: 'flex', gap: '4px', flexShrink: 0 }}>
                {!item.isDir && (
                  <button type="button" className="btn-secondary btn-xs" onClick={() => enqueueLocalToRemote(item)}>
                    发送 →
                  </button>
                )}
                <button
                  type="button"
                  className="btn-ghost"
                  onClick={() => {
                    openNameDialog({
                      title: '重命名本地项目',
                      placeholder: '输入新名称',
                      initialValue: item.name,
                      submitLabel: '重命名',
                      onSubmit: async (next) => {
                        if (next !== item.name) {
                          await desktopApi.localFsRename(item.path, joinFsPath(localPath, next));
                          void openLocalDir(localPath);
                        }
                      },
                    });
                  }}
                >
                  重命名
                </button>
                <button
                  type="button"
                  className="btn-danger-ghost"
                  onClick={async () => {
                    if (window.confirm(`确定删除本地 ${item.name}？`)) {
                      try {
                        const res = await desktopApi.localFsDelete(item.path);
                        if (res?.ok === false) {
                          onNotify?.(res.error || `删除 ${item.name} 失败`);
                        } else {
                          void openLocalDir(localPath);
                        }
                      } catch (err) {
                        onNotify?.(err?.message || `删除 ${item.name} 失败`);
                      }
                    }
                  }}
                >
                  删除
                </button>
              </div>
            </div>
          ))
        )}
      </div>
    </section>
  ) : null;

  return (
    <div className={`file-panel tier-${tier}`}>
      {dualSupported ? (
        <div className="dual-fs-grid">
          {localPane}
          {remotePane}
        </div>
      ) : (
        <div style={{ flex: 1, minHeight: 0, display: 'flex', padding: '12px' }}>
          {remotePane}
        </div>
      )}

      {transfers.length > 0 && (
        <div className="transfer-queue">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <strong style={{ fontSize: '12px' }}>传输队列 ({transfers.length})</strong>
            <button
              type="button"
              className="btn-ghost"
              onClick={() => setTransfers((prev) => prev.filter((t) => t.status === 'running'))}
            >
              清理已完成
            </button>
          </div>
          {transfers.map((tr) => {
            const pct = tr.totalBytes > 0 ? Math.min(100, Math.round((tr.doneBytes / tr.totalBytes) * 100)) : (tr.status === 'done' ? 100 : 0);
            const sec = Math.max(0.25, ((tr.finishedAt || Date.now()) - (tr.startedAt || Date.now())) / 1000);
            const bps = tr.doneBytes > 0 ? Math.round(tr.doneBytes / sec) : 0;
            const rateLabel = tr.status === 'running' && bps > 0 ? `${pct}%  ${formatBytes(bps)}/s` : `${pct}%`;
            return (
              <div key={tr.id} className="transfer-item">
                <span className="fs-row-name">
                  {tr.dir === 'up' ? '上传 → ' : '下载 ← '}{tr.name}
                </span>
                <div className="progress-track">
                  <div className="progress-fill" style={{ width: `${pct}%` }} />
                </div>
                <span className="muted mono" style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>{rateLabel}</span>
                {tr.status === 'running' ? (
                  <button
                    type="button"
                    className="btn-ghost"
                    onClick={() => {
                      uploadCancelRef.current.add(tr.id);
                      if (dualDownloadsRef.current.has(tr.id)) {
                        dualDownloadsRef.current.delete(tr.id);
                      }
                      upsertTransfer(tr.id, { status: 'cancelled', error: '已取消' });
                    }}
                  >
                    取消
                  </button>
                ) : (
                  <span className={`badge-pill ${tr.status === 'done' ? 'ok' : 'warn'}`}>
                    {tr.status === 'done' ? '完成' : (tr.error || '失败')}
                  </span>
                )}
              </div>
            );
          })}
        </div>
      )}

      {preview && (
        <div className="modal-backdrop" onClick={() => setPreview(null)}>
          <div className="modal-card" style={{ maxWidth: '640px' }} onClick={(e) => e.stopPropagation()}>
            <div className="modal-head">
              <strong className="mono" style={{ fontSize: '12.5px', overflow: 'hidden', textOverflow: 'ellipsis' }}>{preview.path}</strong>
              <button type="button" className="btn-ghost" onClick={() => setPreview(null)}>关闭</button>
            </div>
            {preview.truncated && (
              <div className="alert-warn">文件超过 256KB，仅展示前 256KB。</div>
            )}
            <textarea
              className="preview-editor"
              value={preview.content}
              onChange={(e) => setPreview((p) => ({ ...p, content: e.target.value }))}
            />
            <div className="modal-foot">
              <button type="button" className="btn-ghost" onClick={() => setPreview(null)}>取消</button>
              {!preview.truncated && (
                <button
                  type="button"
                  className="btn-primary"
                  onClick={() => sendFs(MSG.FS_WRITE_TEXT, { path: preview.path, content: preview.content })}
                >
                  保存修改
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {nameDialog && (
        <div
          className="modal-backdrop"
          onClick={() => setNameDialog(null)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.stopPropagation();
              setNameDialog(null);
            }
          }}
        >
          <div className="modal-card" style={{ maxWidth: '400px' }} onClick={(e) => e.stopPropagation()}>
            <div className="modal-head">
              <strong>{nameDialog.title}</strong>
              <button type="button" className="btn-ghost" onClick={() => setNameDialog(null)}>关闭</button>
            </div>
            <form onSubmit={submitNameDialog}>
              <input
                type="text"
                className="input-control"
                style={{ width: '100%' }}
                autoFocus
                placeholder={nameDialog.placeholder}
                value={nameDialog.value}
                onChange={(e) => setNameDialog((prev) => (prev ? { ...prev, value: e.target.value, error: '' } : null))}
              />
              {nameDialog.error && (
                <div className="alert-warn" style={{ marginTop: '8px' }}>{nameDialog.error}</div>
              )}
              <div className="modal-foot" style={{ marginTop: '14px' }}>
                <button type="button" className="btn-ghost" onClick={() => setNameDialog(null)}>取消</button>
                <button type="submit" className="btn-primary">{nameDialog.submitLabel}</button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
