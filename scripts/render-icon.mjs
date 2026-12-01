import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { WebSocket } from 'ws';

const repo = path.resolve(process.argv[2] || '.');
const svgPath = path.join(repo, 'assets', 'icon.svg');
const outDir = path.join(repo, 'assets', 'icons');
const svg = await fs.readFile(svgPath, 'utf8');
await fs.mkdir(outDir, { recursive: true });

await fs.writeFile(path.join(outDir, 'icon.svg'), svg);

const defsMatch = svg.match(/<defs>[\s\S]*?<\/defs>/);
const defs = defsMatch ? defsMatch[0] : '';

const harmonyBgSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="1024" height="1024">
  ${defs}
  <rect width="512" height="512" fill="url(#rdBg)"/>
</svg>`;

const artworkMatch = svg.match(/<!-- Back remote host deck -->[\s\S]*?(?=<\/svg>)/);
const artwork = artworkMatch ? artworkMatch[0] : '';
const harmonyFgSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="1024" height="1024">
  ${defs}
  <g transform="translate(256 256) scale(0.68) translate(-256 -256)">
    ${artwork}
  </g>
</svg>`;

const port = 9470;
const chrome = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const child = spawn(chrome, [
  '--headless=new', '--disable-gpu', '--no-first-run', '--hide-scrollbars',
  '--window-size=1024,1024',
  `--remote-debugging-port=${port}`,
  '--user-data-dir=' + process.env.TEMP + '\\rd-icon-render',
  'about:blank',
], { stdio: 'ignore' });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let list = null;
for (let i = 0; i < 30; i++) {
  await sleep(500);
  try {
    list = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
    if (list.some((t) => t.type === 'page')) break;
  } catch {}
}
const page = (list || []).find((t) => t.type === 'page');
if (!page) { console.error('no chrome page'); child.kill(); process.exit(1); }

const ws = new WebSocket(page.webSocketDebuggerUrl, { perMessageDeflate: false });
let id = 0;
const send = (method, params = {}) => new Promise((resolve) => {
  const mid = ++id;
  const onMsg = (raw) => {
    const m = JSON.parse(raw.toString());
    if (m.id === mid) { ws.off('message', onMsg); resolve(m.result || m.error); }
  };
  ws.on('message', onMsg);
  ws.send(JSON.stringify({ id: mid, method, params }));
});

await new Promise((r) => ws.on('open', r));
await send('Runtime.enable');
await send('Emulation.setDeviceMetricsOverride', { width: 1024, height: 1024, deviceScaleFactor: 1, mobile: false });
await send('Emulation.setDefaultBackgroundColorOverride', { color: { r: 0, g: 0, b: 0, a: 0 } });

async function renderSvgToPng(svgMarkup, destPath) {
  const sized = svgMarkup.replace('width="512" height="512"', 'width="1024" height="1024"');
  const html = `<!doctype html><html><body style="margin:0;background:transparent">
<div style="width:1024px;height:1024px;display:flex;align-items:center;justify-content:center;background:transparent">
${sized}
</div></body></html>`;
  await send('Page.navigate', { url: 'data:text/html;charset=utf-8,' + encodeURIComponent(html) });
  await sleep(700);
  const shot = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
  if (!shot?.data) {
    throw new Error(`failed to capture ${destPath}`);
  }
  await fs.writeFile(destPath, Buffer.from(shot.data, 'base64'));
  console.log('rendered', destPath);
}

try {
  await renderSvgToPng(svg, path.join(outDir, 'icon-1024.png'));
  await renderSvgToPng(harmonyBgSvg, path.join(outDir, 'harmony-bg-1024.png'));
  await renderSvgToPng(harmonyFgSvg, path.join(outDir, 'harmony-fg-1024.png'));
} finally {
  ws.close();
  child.kill();
}
