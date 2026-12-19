/**
 * Build a per-user Windows installer from the packaged app.
 *
 * There is no NSIS/Inno Setup on the build machine, so the installer is a
 * self-contained folder with two scripts: 安装.cmd copies the app into
 * %LOCALAPPDATA%\Programs\RemoteDeck, creates shortcuts, registers an uninstall
 * entry, and launches the app. 卸载.cmd reverses all of it.
 */
import fs from 'node:fs/promises';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { buildWindowsSyso } from './make-syso.mjs';
import { buildInstallerTarZst } from './make-tar-zst.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..', '..');
const srcDir = process.argv[2] ? path.resolve(process.argv[2]) : path.join(repoRoot, 'dist', 'RemoteDeck-win32-x64');
const version = JSON.parse(await fs.readFile(path.join(repoRoot, 'package.json'), 'utf8')).version || '1.0.0';
const outRoot = path.join(repoRoot, 'dist', 'installers');
const payloadDir = path.join(outRoot, 'RemoteDeck-Setup', 'payload');
const setupDir = path.join(outRoot, 'RemoteDeck-Setup');

if (!existsSync(srcDir)) {
  console.error(`Package first: ${srcDir} is missing (npm run package:win)`);
  process.exit(1);
}

await fs.rm(setupDir, { recursive: true, force: true });
await fs.mkdir(payloadDir, { recursive: true });
await fs.cp(srcDir, payloadDir, { recursive: true });

const installCmd = `@echo off
chcp 65001 >nul
setlocal EnableExtensions
title RemoteDeck ${version} 安装
set "SRC=%~dp0payload"
set "DEST=%LOCALAPPDATA%\\Programs\\RemoteDeck-${version}"
set "EXE=%DEST%\\RemoteDeck.exe"
set "ICON=%DEST%\\resources\\app\\apps\\desktop\\assets\\remotedeck.ico"

echo.
echo   RemoteDeck ${version}
echo   ----------------------------------------
echo   安装目录: %DEST%
echo.

taskkill /IM RemoteDeck.exe /T /F >nul 2>&1
taskkill /IM remote-native.exe /T /F >nul 2>&1
taskkill /IM remote-native-rs.exe /T /F >nul 2>&1

rem A previous install can leave file handles/ACLs behind (the SYSTEM watchdog
rem may still hold the old copy). Move it aside instead of deleting in place so
rem one unreadable file cannot poison the new install.
if exist "%DEST%" (
  echo   停用旧版本...
  set "OLD=%DEST%.old-%RANDOM%%RANDOM%"
  call :retire "%DEST%"
)
mkdir "%DEST%" >nul 2>&1

echo   复制文件...
robocopy "%SRC%" "%DEST%" /E /IS /NFL /NDL /NJH /NJS /NP /COPY:DAT >nul
if errorlevel 8 (
  echo   [失败] 复制文件出错，请检查磁盘空间。
  pause
  exit /b 1
)
rem Make sure the current user really owns every installed file.
icacls "%DEST%" /grant "%USERNAME%:(OI)(CI)F" /T /C /Q >nul 2>&1

echo   更新看护服务启动路径...
powershell -NoProfile -Command "$prog = if ($env:ProgramData) { $env:ProgramData } else { 'C:\ProgramData' }; foreach ($p in @((Join-Path $prog 'RemoteDeck\service\svc-config.json'), (Join-Path $prog 'RemoteDeck\svc-config.json'))) { if (Test-Path $p) { try { $j = Get-Content $p -Raw | ConvertFrom-Json; $isPF = $j.appPath -like '*\Program Files\*'; $isUserCopy = $j.appPath -like '*\AppData\Local\Programs\RemoteDeck*'; if (-not $isPF -and ($isUserCopy -or -not (($j.systemSession -eq $true) -or (($j.args -join ' ') -match '--secure-desktop')))) { $j.appPath = '%EXE%'; [IO.File]::WriteAllText($p, ($j | ConvertTo-Json -Depth 4), (New-Object Text.UTF8Encoding($false))) } } catch {} } }" >nul 2>&1

echo   创建快捷方式...
set "PS=%TEMP%\\rd-shortcuts.ps1"
> "%PS%" echo $ws = New-Object -ComObject WScript.Shell
>>"%PS%" echo $desktop = [Environment]::GetFolderPath('Desktop')
>>"%PS%" echo $s = $ws.CreateShortcut("$desktop\\RemoteDeck.lnk")
>>"%PS%" echo $s.TargetPath = '%EXE%'
>>"%PS%" echo $s.WorkingDirectory = '%DEST%'
>>"%PS%" echo $s.IconLocation = '%ICON%,0'
>>"%PS%" echo $s.Description = 'RemoteDeck 远程桌面'
>>"%PS%" echo $s.Save()
>>"%PS%" echo $start = [Environment]::GetFolderPath('Programs')
>>"%PS%" echo $s2 = $ws.CreateShortcut("$start\\RemoteDeck.lnk")
>>"%PS%" echo $s2.TargetPath = '%EXE%'
>>"%PS%" echo $s2.WorkingDirectory = '%DEST%'
>>"%PS%" echo $s2.IconLocation = '%ICON%,0'
>>"%PS%" echo $s2.Description = 'RemoteDeck 远程桌面'
>>"%PS%" echo $s2.Save()
powershell -NoProfile -ExecutionPolicy Bypass -File "%PS%" >nul 2>&1
del "%PS%" >nul 2>&1

echo   注册卸载项...
reg add "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\RemoteDeck" /v DisplayName /d "RemoteDeck" /f >nul
reg add "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\RemoteDeck" /v DisplayVersion /d "${version}" /f >nul
reg add "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\RemoteDeck" /v Publisher /d "RemoteDeck" /f >nul
reg add "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\RemoteDeck" /v DisplayIcon /d "%ICON%,0" /f >nul
reg add "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\RemoteDeck" /v InstallLocation /d "%DEST%" /f >nul
reg add "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\RemoteDeck" /v UninstallString /d "\\"%DEST%\\卸载.cmd\\"" /f >nul
reg add "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\RemoteDeck" /v NoModify /t REG_DWORD /d 1 /f >nul
reg add "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\RemoteDeck" /v NoRepair /t REG_DWORD /d 1 /f >nul

if not exist "%DEST%\\卸载.cmd" copy /y "%~dp0卸载.cmd" "%DEST%\\卸载.cmd" >nul 2>&1

echo.
echo   安装完成，正在启动 RemoteDeck...
start "" "%EXE%"
timeout /t 2 >nul
exit /b 0

:retire
rem Best effort: move the directory aside, then try to delete it in the
rem background. If a file is not ours we simply leave the backup behind.
set "TARGET=%~1"
set "BACKUP=%OLD%"
if not defined BACKUP set "BACKUP=%TARGET%.old-%RANDOM%%RANDOM%"
move "%TARGET%" "%BACKUP%" >nul 2>&1
if exist "%BACKUP%" (
  start "" /min cmd /c "timeout /t 1 >nul & rd /s /q \"%BACKUP%\""
)
if exist "%TARGET%" (
  set "RETIRED=%TARGET%.retired-%RANDOM%"
  move "%TARGET%" "%RETIRED%" >nul 2>&1
  if exist "%RETIRED%" (
    start "" /min cmd /c "timeout /t 1 >nul & rd /s /q \"%RETIRED%\""
  )
)
exit /b 0
`;

const uninstallCmd = `@echo off
chcp 65001 >nul
setlocal EnableExtensions
title RemoteDeck 卸载
set "DEST=%~dp0"
if "%DEST:~-1%"=="\\" set "DEST=%DEST:~0,-1%"

echo.
echo   正在卸载 RemoteDeck...
schtasks /End /TN "RemoteDeckBoot" >nul 2>&1
schtasks /Delete /TN "RemoteDeckBoot" /F >nul 2>&1
schtasks /Delete /TN "RemoteDeckHost" /F >nul 2>&1
taskkill /IM remote-deck-svc.exe /T /F >nul 2>&1
taskkill /IM RemoteDeck.exe /T /F >nul 2>&1
taskkill /IM remote-native.exe /T /F >nul 2>&1
taskkill /IM remote-native-rs.exe /T /F >nul 2>&1
taskkill /IM remote-tsnet.exe /T /F >nul 2>&1
taskkill /IM cloudflared.exe /T /F >nul 2>&1

reg delete "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\RemoteDeck" /f >nul 2>&1

set "PS=%TEMP%\\rd-unshort.ps1"
> "%PS%" echo $desktop = [Environment]::GetFolderPath('Desktop')
>>"%PS%" echo $start = [Environment]::GetFolderPath('Programs')
>>"%PS%" echo Remove-Item -LiteralPath "$desktop\\RemoteDeck.lnk" -Force -ErrorAction SilentlyContinue
>>"%PS%" echo Remove-Item -LiteralPath "$start\\RemoteDeck.lnk" -Force -ErrorAction SilentlyContinue
powershell -NoProfile -ExecutionPolicy Bypass -File "%PS%" >nul 2>&1
del "%PS%" >nul 2>&1

echo   删除程序文件...
if "%DEST%"=="" goto :skip_rm
if "%DEST:~-1%"==":" goto :skip_rm
set "CLEAN_BAT=%TEMP%\\rd-clean-%RANDOM%%RANDOM%.cmd"
> "%CLEAN_BAT%" echo @echo off
>>"%CLEAN_BAT%" echo ping 127.0.0.1 -n 3 ^>nul
>>"%CLEAN_BAT%" echo rd /s /q "%DEST%" ^>nul 2^>^&1
>>"%CLEAN_BAT%" echo del /f /q "%CLEAN_BAT%" ^>nul 2^>^&1
start "" /min cmd /c "%CLEAN_BAT%"
:skip_rm

echo   卸载完成。
timeout /t 2 >nul
exit /b 0
`;

await fs.writeFile(path.join(setupDir, '安装.cmd'), installCmd.replace(/\r?\n/g, '\r\n'), 'utf8');
await fs.writeFile(path.join(setupDir, '卸载.cmd'), uninstallCmd.replace(/\r?\n/g, '\r\n'), 'utf8');
await fs.writeFile(
  path.join(setupDir, '使用说明.txt'),
  [
    `RemoteDeck ${version}`,
    '',
    '安装：双击「安装.cmd」，会把程序装到 %LOCALAPPDATA%\\Programs\\RemoteDeck-<版本>，',
    '      并在桌面和开始菜单创建 RemoteDeck 快捷方式，然后自动启动。',
    '',
    '卸载：双击「卸载.cmd」，或从 Windows「设置 → 应用」里卸载 RemoteDeck。',
    '',
    '程序是免登录的用户安装，不需要管理员权限。',
  ].join('\r\n'),
  'utf8',
);

const zipPath = path.join(outRoot, `RemoteDeck-${version}-Setup-win-x64.zip`);
await fs.rm(zipPath, { force: true });
execFileSync('powershell.exe', [
  '-NoProfile',
  '-Command',
  `$ErrorActionPreference = 'Stop'; $min = [DateTime]'1980-01-02'; $now = Get-Date; Get-ChildItem -LiteralPath '${setupDir}' -Recurse -File | Where-Object { $_.LastWriteTimeUtc -lt $min } | ForEach-Object { $_.LastWriteTimeUtc = $now }; Compress-Archive -Path '${setupDir}\\*' -DestinationPath '${zipPath}' -CompressionLevel Optimal`,
], { stdio: 'inherit' });

const installerDir = path.resolve(here, '..', 'installer');
const sysoPath = path.join(installerDir, 'rsrc_windows_amd64.syso');
const stubPath = path.join(outRoot, 'RemoteDeck-installer-stub.exe');
const tarZstPath = path.join(outRoot, 'RemoteDeck-payload.tar.zst');
const exePath = path.join(outRoot, `RemoteDeck-${version}-Setup-win-x64.exe`);
await fs.rm(sysoPath, { force: true });
await fs.rm(stubPath, { force: true });
await fs.rm(tarZstPath, { force: true });
await fs.rm(exePath, { force: true });

try {
  await buildWindowsSyso({
    icoPath: path.resolve(here, '..', 'assets', 'remotedeck.ico'),
    outSysoPath: sysoPath,
    productName: 'RemoteDeck.Setup',
    version,
  });
  execFileSync(
    'go',
    [
      'build',
      `-ldflags=-H=windowsgui -s -w -X main.installerVersion=${version}`,
      '-o',
      stubPath,
      '.',
    ],
    {
      cwd: installerDir,
      env: { ...process.env, GOOS: 'windows', GOARCH: 'amd64' },
      stdio: 'inherit',
    },
  );
  const { fileCount, compressedBytes } = await buildInstallerTarZst({
    setupDir,
    outPath: tarZstPath,
  });
  const trailer = Buffer.alloc(24);
  trailer.write('RDECKZST', 0, 'ascii');
  trailer.writeBigUInt64LE(BigInt(compressedBytes), 8);
  trailer.writeBigUInt64LE(BigInt(fileCount), 16);

  const outStream = createWriteStream(exePath);
  try {
    await pipeline(createReadStream(stubPath), outStream, { end: false });
    await pipeline(createReadStream(tarZstPath), outStream, { end: false });
    await new Promise((resolve, reject) => {
      outStream.end(trailer, (err) => (err ? reject(err) : resolve()));
    });
  } finally {
    outStream.destroy();
  }
} finally {
  await fs.rm(sysoPath, { force: true }).catch(() => {});
  await fs.rm(stubPath, { force: true }).catch(() => {});
  await fs.rm(tarZstPath, { force: true }).catch(() => {});
}

console.log(`Installer folder: ${setupDir}`);
console.log(`Installer zip:    ${zipPath}`);
console.log(`Installer exe:    ${exePath}`);
