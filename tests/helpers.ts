// Общие помощники интеграционных тестов: временный сервер (stdio MCP + HTTP) и headless Chrome по CDP.
// Настоящие серверы (4610 и др.) и их данные не затрагиваются: всё живёт во временных папках.
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface TestServer {
  client: Client;
  transport: StdioClientTransport;
  origin: string;
  port: number;
  dataDir: string;
  // Состояние, которое вернул open_motion_board({}) сразу после старта: на какой доске открывается сервер
  opened: any;
  mcp: (name: string, args?: Record<string, unknown>) => Promise<{ ok: boolean; text: string; structured?: any; error?: string }>;
  rpc: (action: string, args?: Record<string, unknown>) => Promise<{ status: number; body: any }>;
  stop: () => Promise<void>;
}

export function makeTmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function removeTmp(dir: string): void {
  if (dir && dir.startsWith(os.tmpdir())) fs.rmSync(dir, { recursive: true, force: true }); // только свои временные папки
}

// Запускает сервер из бандла (MB_SERVER_BUNDLE) с заданной папкой данных. env — доп. переменные (например MOTION_BOARD_HTML).
export async function startServer(dataDir: string, env: Record<string, string> = {}, nodeArgs: string[] = []): Promise<TestServer> {
  const bundle = process.env.MB_SERVER_BUNDLE;
  if (!bundle) throw new Error('MB_SERVER_BUNDLE не задан: запускайте тесты через npm test');
  fs.mkdirSync(dataDir, { recursive: true });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [...nodeArgs, bundle, `--data_dir=${dataDir}`],
    // MOTION_BOARD_SHARED_DIR=off: тестовые серверы не должны подхватывать настоящую общую папку (~/.gemini/motion-board-data)
    env: { ...(process.env as Record<string, string>), MOTION_BOARD_SHARED_DIR: 'off', ...env },
    stderr: 'ignore',
  });
  const client = new Client({ name: 'mb-test', version: '1.0.0' });
  await client.connect(transport);

  const mcp: TestServer['mcp'] = async (name, args = {}) => {
    try {
      const r: any = await client.callTool({ name, arguments: args });
      const text = (r.content || []).map((c: any) => c.text || '').join('\n');
      if (r.isError) return { ok: false, error: text, text };
      return { ok: true, text, structured: r.structuredContent };
    } catch (err) {
      return { ok: false, text: '', error: err instanceof Error ? err.message : String(err) };
    }
  };

  // Порт узнаём из ссылки в ответе тула (open_motion_board без аргументов ничего не создаёт и не переключает доску)
  const probe = await mcp('open_motion_board', {});
  const m = /http:\/\/127\.0\.0\.1:(\d+)\//.exec(probe.text);
  assert.ok(m, `порт не найден в: ${probe.text}`);
  const port = Number(m[1]);
  const origin = `http://127.0.0.1:${port}`;

  const rpc: TestServer['rpc'] = async (action, args = {}) => {
    const res = await fetch(`${origin}/__mb/api/rpc`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, args }),
    });
    return { status: res.status, body: await res.json() };
  };

  const stop = async () => {
    try {
      await client.close();
    } catch {
      // ignore
    }
    if (transport.pid) {
      try {
        process.kill(transport.pid, 'SIGKILL'); // только свой временный сервер
      } catch {
        // уже завершён
      }
    }
    await sleep(150);
  };

  return { client, transport, origin, port, dataDir, opened: probe.structured?.manifest, mcp, rpc, stop };
}

// ---------- headless Chrome по CDP (для проверки вёрстки и клавиатуры) ----------

const CHROME_CANDIDATES = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
];

export function findChrome(): string | null {
  return CHROME_CANDIDATES.find((p) => fs.existsSync(p)) ?? null;
}

export interface Page {
  send: (method: string, params?: Record<string, unknown>) => Promise<any>;
  evalJs: <T = any>(expr: string) => Promise<T>;
  key: (type: 'keyDown' | 'keyUp', key: string, code: string, opts?: { meta?: boolean; ctrl?: boolean; shift?: boolean; keyCode?: number }) => Promise<void>;
  screenshot: (file: string) => Promise<void>;
  // Подписка на событие CDP (например 'Network.requestWillBeSent'); возвращает функцию отписки
  on: (method: string, cb: (params: any) => void) => () => void;
  close: () => void;
}

export interface Browser {
  open: (url: string, width: number, height: number) => Promise<Page>;
  stop: () => void;
}

export async function startChrome(profileDir: string): Promise<Browser> {
  const bin = findChrome();
  if (!bin) throw new Error('Chrome не найден');
  const child: ChildProcess = spawn(
    bin,
    ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profileDir}`, '--no-first-run', '--disable-gpu', 'about:blank'],
    { stdio: 'ignore' }
  );
  const portFile = path.join(profileDir, 'DevToolsActivePort');
  let debugPort = 0;
  for (let i = 0; i < 100 && !debugPort; i++) {
    try {
      debugPort = Number(fs.readFileSync(portFile, 'utf8').split('\n')[0]);
    } catch {
      await sleep(150);
    }
  }
  assert.ok(debugPort, 'Chrome не открыл порт отладки');
  const pages: Array<() => void> = [];

  const open: Browser['open'] = async (url, width, height) => {
    const target = await (await fetch(`http://127.0.0.1:${debugPort}/json/new?${url}`, { method: 'PUT' })).json();
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    let id = 0;
    const pending = new Map<number, (d: any) => void>();
    const listeners = new Map<string, Set<(params: any) => void>>();
    ws.onmessage = (m) => {
      const d = JSON.parse(String(m.data));
      if (d.id && pending.has(d.id)) {
        pending.get(d.id)!(d);
        pending.delete(d.id);
      } else if (d.method && listeners.has(d.method)) {
        for (const cb of listeners.get(d.method)!) cb(d.params);
      }
    };
    const on: Page['on'] = (method, cb) => {
      if (!listeners.has(method)) listeners.set(method, new Set());
      listeners.get(method)!.add(cb);
      return () => listeners.get(method)?.delete(cb);
    };
    await new Promise<void>((r) => (ws.onopen = () => r()));
    const send: Page['send'] = (method, params = {}) =>
      new Promise((res) => {
        const i = ++id;
        pending.set(i, res);
        ws.send(JSON.stringify({ id: i, method, params }));
      });
    const evalJs: Page['evalJs'] = async (expr) => {
      const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
      if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails));
      return r.result.result.value;
    };
    await send('Page.enable');
    await send('Page.bringToFront');
    await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    const key: Page['key'] = async (type, k, code, opts = {}) => {
      const modifiers = (opts.meta ? 4 : 0) | (opts.ctrl ? 2 : 0) | (opts.shift ? 8 : 0); // shift — v1.2.0 (Shift+←/→)
      await send('Input.dispatchKeyEvent', {
        type,
        key: k,
        code,
        modifiers,
        windowsVirtualKeyCode: opts.keyCode ?? 0,
        text: type === 'keyDown' && !(modifiers & 6) && k.length === 1 ? k : undefined,
      });
    };
    const screenshot: Page['screenshot'] = async (file) => {
      const r = await send('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(file, Buffer.from(r.result.data, 'base64'));
    };
    const close = () => {
      try {
        ws.close();
      } catch {
        // ignore
      }
      // Закрываем вкладку: каждая открытая доска держит SSE-соединение, а у Chrome лимит ~6 соединений на адрес
      void fetch(`http://127.0.0.1:${debugPort}/json/close/${target.id}`).catch(() => undefined);
    };
    pages.push(close);
    return { send, evalJs, key, screenshot, on, close };
  };

  return {
    open,
    stop: () => {
      for (const c of pages) c();
      try {
        child.kill('SIGKILL'); // только свой временный Chrome
      } catch {
        // ignore
      }
    },
  };
}

// ---------- видео и ffmpeg для проверок постеров (пачка 5) ----------

export const FFMPEG_REAL = ['/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg'].find((p) => fs.existsSync(p)) ?? null;

// n коротких mp4 (одно настоящее видео, скопированное под разными именами: у каждого свой путь и свой кадр в кэше)
export function makeSampleVideos(dir: string, n: number, size = '320x180'): string[] {
  if (!FFMPEG_REAL) throw new Error('ffmpeg не найден');
  fs.mkdirSync(dir, { recursive: true });
  const base = path.join(dir, 'base.mp4');
  const r = spawnSync(
    FFMPEG_REAL,
    ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', `testsrc2=size=${size}:rate=24:duration=2`, '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-preset', 'ultrafast', base]
  );
  if (r.status !== 0) throw new Error(`ffmpeg не собрал тестовое видео: ${String(r.stderr)}`);
  const files: string[] = [];
  for (let i = 0; i < n; i++) {
    const f = path.join(dir, `shot-${String(i + 1).padStart(3, '0')}.mp4`);
    fs.copyFileSync(base, f);
    files.push(f);
  }
  return files;
}

// Обёртка над ffmpeg: пишет в log строки «S pid время» (старт) и «E pid время» (конец), перед запуском ждёт delayMs.
// Подключается через MOTION_BOARD_FFMPEG; путь к журналу — переменная FFLOG.
export function makeFfmpegWrapper(dir: string, delayMs: number): string {
  if (!FFMPEG_REAL) throw new Error('ffmpeg не найден');
  const file = path.join(dir, 'ffmpeg-wrapper.mjs');
  fs.writeFileSync(
    file,
    `#!${process.execPath}
import { spawn } from 'node:child_process';
import fs from 'node:fs';
const log = process.env.FFLOG;
if (log) fs.appendFileSync(log, 'S ' + process.pid + ' ' + Date.now() + '\\n');
setTimeout(() => {
  const c = spawn(${JSON.stringify(FFMPEG_REAL)}, process.argv.slice(2), { stdio: 'inherit' });
  c.on('exit', (code) => {
    if (log) fs.appendFileSync(log, 'E ' + process.pid + ' ' + Date.now() + '\\n');
    process.exit(code ?? 1);
  });
}, ${delayMs});
`
  );
  fs.chmodSync(file, 0o755);
  return file;
}

// По журналу обёртки: сколько запусков ffmpeg было всего и какое наибольшее число работало одновременно
export function readFfmpegLog(logFile: string): { starts: number; maxParallel: number } {
  let text = '';
  try {
    text = fs.readFileSync(logFile, 'utf8');
  } catch {
    return { starts: 0, maxParallel: 0 };
  }
  const events = text
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      const [kind, pid, t] = l.split(' ');
      return { kind, pid, t: Number(t) };
    })
    .sort((a, b) => a.t - b.t || (a.kind === 'E' ? -1 : 1));
  let cur = 0;
  let max = 0;
  let starts = 0;
  for (const e of events) {
    if (e.kind === 'S') {
      cur++;
      starts++;
      max = Math.max(max, cur);
    } else cur--;
  }
  return { starts, maxParallel: max };
}
