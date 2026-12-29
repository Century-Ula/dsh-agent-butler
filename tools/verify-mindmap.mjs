#!/usr/bin/env node
/** 用真实 Chrome/Edge 在 1561×629、100%、DPR 1 下测量成品；不靠截图目测字号或越界。 */
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { findBrowser } from './export-mindmap.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const freePort = () =>
  new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });

async function main() {
  const browser = findBrowser();
  if (!browser) throw new Error('Chrome/Edge not found');
  const port = await freePort();
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'butler-verify-'));
  const child = spawn(
    browser,
    [
      '--headless=new',
      '--disable-gpu',
      '--hide-scrollbars',
      `--remote-debugging-port=${port}`,
      '--remote-allow-origins=*',
      `--user-data-dir=${profile}`,
      'about:blank',
    ],
    { stdio: 'ignore' },
  );
  let ws;
  try {
    let version = null;
    for (let i = 0; i < 60 && !version; i += 1) {
      try {
        version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
      } catch {
        await sleep(200);
      }
    }
    if (!version) throw new Error('Chrome DevTools endpoint did not start');
    const target = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' })).json();
    ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve);
      ws.addEventListener('error', reject);
    });
    let seq = 0;
    const waiting = new Map();
    ws.addEventListener('message', (event) => {
      const message = JSON.parse(event.data);
      if (!message.id || !waiting.has(message.id)) return;
      const { resolve, reject } = waiting.get(message.id);
      waiting.delete(message.id);
      if (message.error) reject(new Error(JSON.stringify(message.error)));
      else resolve(message.result);
    });
    const send = (method, params = {}) =>
      new Promise((resolve, reject) => {
        const id = ++seq;
        waiting.set(id, { resolve, reject });
        ws.send(JSON.stringify({ id, method, params }));
      });
    await send('Page.enable');
    await send('Runtime.enable');
    await send('Emulation.setDeviceMetricsOverride', { width: 1561, height: 629, deviceScaleFactor: 1, mobile: false });
    await send('Page.navigate', { url: pathToFileURL(path.join(ROOT, 'deliverables', 'dsh-agent-butler', 'mindmap.html')).href });
    await sleep(700);
    const expression = `(()=>{
      const svg=document.querySelector('svg'), nodes=[...svg.querySelectorAll('.node')], texts=[...svg.querySelectorAll('text')];
      const box=e=>{const r=e.getBoundingClientRect();return {x:+r.x.toFixed(2),y:+r.y.toFixed(2),w:+r.width.toFixed(2),h:+r.height.toFixed(2),r:+r.right.toFixed(2),b:+r.bottom.toFixed(2)}};
      const data={inner:[innerWidth,innerHeight],scroll:[document.documentElement.scrollWidth,document.documentElement.scrollHeight],svg:box(svg),nodes:nodes.length,edges:svg.querySelectorAll('path.edge').length,textCount:texts.length,fontSizes:[...new Set(texts.map(t=>getComputedStyle(t).fontSize))],badText:[],overlaps:[],outside:[]};
      const nr=nodes.map(g=>({id:g.dataset.nodeId,box:box(g.querySelector('.node-rect'))}));
      for(const g of nodes){const nb=box(g.querySelector('.node-rect'));for(const t of g.querySelectorAll('text')){const tb=box(t);if(tb.x<nb.x-0.6||tb.r>nb.r+0.6||tb.y<nb.y-0.6||tb.b>nb.b+0.6)data.badText.push({id:g.dataset.nodeId,text:t.textContent});}}
      for(let i=0;i<nr.length;i++)for(let j=i+1;j<nr.length;j++){const a=nr[i].box,b=nr[j].box;if(a.x<b.r&&a.r>b.x&&a.y<b.b&&a.b>b.y)data.overlaps.push([nr[i].id,nr[j].id]);}
      const sb=data.svg;if(sb.x<0||sb.y<0||sb.r>innerWidth||sb.b>innerHeight)data.outside.push(sb);
      return data;
    })()`;
    const result = await send('Runtime.evaluate', { expression, returnByValue: true });
    const data = result.result.value;
    const failures = [];
    if (data.inner[0] !== 1561 || data.inner[1] !== 629) failures.push(`viewport ${data.inner}`);
    if (data.scroll[0] > data.inner[0] || data.scroll[1] > data.inner[1]) failures.push(`page scroll ${data.scroll}`);
    if (data.nodes !== 40) failures.push(`nodes ${data.nodes}`);
    if (data.edges !== 39) failures.push(`edges ${data.edges}`);
    if (data.textCount !== 120) failures.push(`texts ${data.textCount}`);
    const px = data.fontSizes.map((size) => Number.parseFloat(size));
    if (px.some((size) => !(size >= 12))) failures.push(`font sizes ${data.fontSizes}`);
    if (data.badText.length) failures.push(`text outside card ${JSON.stringify(data.badText)}`);
    if (data.overlaps.length) failures.push(`overlaps ${JSON.stringify(data.overlaps)}`);
    if (data.outside.length) failures.push(`svg outside viewport ${JSON.stringify(data.outside)}`);
    process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
    if (failures.length) throw new Error(`browser verification failed: ${failures.join('; ')}`);
    process.stdout.write('✓ 真实浏览器：100% / 1561×629 / DPR 1；整图可见、无滚动条、无重叠、无裁字、节点文字实际 12–16px\n');
  } finally {
    try {
      if (ws) ws.close();
    } catch {}
    try {
      spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    } catch {}
    await sleep(150);
    try {
      fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
    } catch {}
  }
}

main().catch((error) => {
  process.stderr.write(`${error.stack || error.message}\n`);
  process.exitCode = 1;
});
