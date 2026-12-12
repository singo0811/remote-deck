import path from 'node:path';

/**
 * Helpers for constructing Windows service staging, ACL commands, and local-fs
 * guards without importing Electron so they can be unit-tested in plain Node.
 */

export const MAX_LOCAL_READ_CHUNK = 1024 * 1024;

export function validateLocalReadChunkArgs({ filePath, offset = 0, length = 65536 } = {}) {
  if (typeof filePath !== 'string') {
    throw new Error('无效的读取路径');
  }
  const trimmed = filePath.trim();
  if (!trimmed || /^\\\\[.?][\\/]/.test(trimmed) || trimmed.includes('\0')) {
    throw new Error('无效的读取路径');
  }
  const baseNoExt = path.win32.basename(trimmed).replace(/\.[^.]*$/, '');
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(baseNoExt)) {
    throw new Error('不允许读取系统保留设备路径');
  }
  const safeOffset = Number(offset);
  if (!Number.isSafeInteger(safeOffset) || safeOffset < 0) {
    throw new Error('无效的读取偏移量');
  }
  const rawLength = length === undefined || length === null ? 65536 : Number(length);
  if (!Number.isFinite(rawLength) || rawLength < 0) {
    throw new Error('无效的读取长度');
  }
  return {
    filePath: trimmed,
    offset: safeOffset,
    length: Math.min(Math.floor(rawLength), MAX_LOCAL_READ_CHUNK),
  };
}

function escapeBatchPercent(value) {
  return String(value || '').replace(/%/g, '%%');
}

function escapePowerShellSingleQuoted(value) {
  return String(value || '').replace(/'/g, "''");
}

/**
 * Builds a robocopy directory-mirror command safe for execution inside a
 * cmd.exe `.cmd` batch block (`(${cmd})`) even when paths contain spaces, `&`,
 * parentheses, or `%`, mapping robocopy exit codes 0..7 to 0 and >=8 to 1.
 */
export function buildRobocopyStageCommand(srcDir, dstDir) {
  const psSrc = escapeBatchPercent(escapePowerShellSingleQuoted(srcDir));
  const psDst = escapeBatchPercent(escapePowerShellSingleQuoted(dstDir));
  return `powershell.exe -NoProfile -NonInteractive -Command "& robocopy.exe '${psSrc}' '${psDst}' /MIR /NFL /NDL /NJH /NJS /NP; if ($LASTEXITCODE -ge 8) { exit 1 } else { exit 0 }"`;
}

/**
 * Builds the `icacls` hardening commands for ProgramData\RemoteDeck, its
 * `service` subdirectory, and (when running as SYSTEM) `service\state`.
 * Unprivileged users (`S-1-5-11` / `S-1-5-32-545`) never receive write/modify
 * access anywhere under ProgramData\RemoteDeck, and receive zero access to
 * SYSTEM's `state` directory (`control-token`, `agent-identity.json`, `settings.json`).
 */
export function buildServiceAclCommands({ dir, serviceDir, systemStateDir = '', mode = 'user' }) {
  const cmds = [
    `icacls "${dir}" /setowner "*S-1-5-32-544" /C /Q`,
    `icacls "${dir}" /inheritance:r /grant:r "*S-1-5-18:(OI)(CI)F" "*S-1-5-32-544:(OI)(CI)F" "*S-1-5-32-545:(OI)(CI)RX" /C /Q`,
    `icacls "${serviceDir}" /setowner "*S-1-5-32-544" /T /C /Q`,
    `icacls "${serviceDir}" /inheritance:r /grant:r "*S-1-5-18:(OI)(CI)F" "*S-1-5-32-544:(OI)(CI)F" "*S-1-5-32-545:(OI)(CI)RX" /T /C /Q`,
  ];
  if (mode === 'system' && systemStateDir) {
    cmds.push(
      `icacls "${systemStateDir}" /setowner "*S-1-5-32-544" /T /C /Q`,
      `icacls "${systemStateDir}" /inheritance:r /grant:r "*S-1-5-18:(OI)(CI)F" "*S-1-5-32-544:(OI)(CI)F" /T /C /Q`,
    );
  }
  return cmds;
}
