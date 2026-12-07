// Общая папка данных для нескольких экземпляров сервера (приложение Antigravity и agy).
// Здесь только то, что не зависит от остального сервера: выбор папки, межпроцессная блокировка, карта старых путей.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';

// Файл-метка: общую папку создаёт скрипт объединения (scripts/merge-shared-data.mjs)
export const SHARED_MARKER_FILE = 'shared-meta.json';
// Карта «старая папка доски -> новая папка в общей папке». Нужна, чтобы вкладка или агент со старым путём
// попали на доску в общей папке, а не создали пустую рядом со старой.
export const LEGACY_MAP_FILE = 'legacy-map.json';

export const SHARED_DIR_ENV = 'MOTION_BOARD_SHARED_DIR';
const DISABLED_VALUES = new Set(['off', 'none', 'no', 'false', '0', 'disabled']);

export function defaultSharedDir(): string {
  return path.join(os.homedir(), '.gemini', 'motion-board-data');
}

function expandHome(p: string): string {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}

// null — общая папка отключена переменной окружения (off/none/0)
export function resolveSharedDirPath(env: NodeJS.ProcessEnv): string | null {
  const raw = (env[SHARED_DIR_ENV] ?? '').trim();
  if (!raw) return defaultSharedDir();
  if (DISABLED_VALUES.has(raw.toLowerCase())) return null;
  return path.resolve(expandHome(raw));
}

export type SharedDirState = 'ready' | 'disabled' | 'missing' | 'not_initialized' | 'unusable';

export interface SharedDirInspection {
  state: SharedDirState;
  dir: string | null;
  detail: string;
}

// Общая папка считается готовой, только если она уже есть и в ней видны следы объединения.
// Сервер НИКОГДА не создаёт её сам: пустая общая папка спрятала бы старые доски.
export function inspectSharedDir(dir: string | null): SharedDirInspection {
  if (dir === null) return { state: 'disabled', dir, detail: `отключена (${SHARED_DIR_ENV})` };
  let st: fs.Stats;
  try {
    st = fs.statSync(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { state: 'missing', dir, detail: 'папки нет, работаем со своей папкой данных' };
    }
    return { state: 'unusable', dir, detail: `папка недоступна: ${(err as Error).message}` };
  }
  if (!st.isDirectory()) return { state: 'unusable', dir, detail: 'это не папка' };
  try {
    fs.accessSync(dir, fs.constants.R_OK | fs.constants.W_OK);
  } catch {
    return { state: 'unusable', dir, detail: 'нет прав на чтение и запись' };
  }
  const hasTrace =
    fs.existsSync(path.join(dir, SHARED_MARKER_FILE)) ||
    fs.existsSync(path.join(dir, 'registry.json')) ||
    fs.existsSync(path.join(dir, 'storyboards'));
  if (!hasTrace) {
    return { state: 'not_initialized', dir, detail: 'папка пустая (объединение не запускалось), работаем со своей папкой данных' };
  }
  return { state: 'ready', dir, detail: 'готова' };
}

export interface DataLayout {
  // Папка этого экземпляра: порт (http-port.json) и указатель «последняя доска»
  pluginDataDir: string;
  // Откуда берутся доски, реестр и кэш постеров: общая папка или та же папка экземпляра
  boardDataDir: string;
  shared: boolean;
  inspection: SharedDirInspection;
}

export function resolveDataLayout(pluginDataDir: string, env: NodeJS.ProcessEnv): DataLayout {
  const inspection = inspectSharedDir(resolveSharedDirPath(env));
  const shared = inspection.state === 'ready' && inspection.dir !== null;
  return {
    pluginDataDir,
    boardDataDir: shared ? (inspection.dir as string) : pluginDataDir,
    shared,
    inspection,
  };
}

// ---------- межпроцессная блокировка ----------

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function pidIsDead(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

export interface DataLockOptions {
  staleMs?: number; // блокировка, которую никто не продлевал дольше этого, считается брошенной
  waitMs?: number; // сколько ждать чужую блокировку, потом ошибка
  heartbeat?: boolean; // продлевать свою блокировку, пока держим (по умолчанию да; false только для тестов)
}

// Продление блокировки идёт из ОТДЕЛЬНОГО потока: действия сервера синхронные, и пока основной поток занят
// (медленный диск, большая доска), таймер в нём не сработал бы, а блокировку отняли бы у живого процесса.
// Поток раз в staleMs/6 обновляет время папки блокировки, но только пока она наша (сверяет токен).
const HEARTBEAT_WORKER = `
const { workerData } = require('node:worker_threads');
const fs = require('node:fs');
const st = new Int32Array(workerData.sab);
setInterval(() => {
  if (Atomics.load(st, 0) !== 1) return;
  const want = Atomics.load(st, 1) + ':' + Atomics.load(st, 2);
  try {
    if (fs.readFileSync(workerData.lockDir + '/token', 'utf8') !== want) return;
    const now = new Date();
    fs.utimesSync(workerData.lockDir, now, now);
  } catch {}
}, workerData.everyMs);
`;

class Heartbeat {
  private readonly state = new Int32Array(new SharedArrayBuffer(12)); // [включено, токен-1, токен-2]
  private worker: Worker | null = null;
  private failed = false;

  constructor(
    private readonly lockDir: string,
    private readonly everyMs: number
  ) {}

  start(tokenA: number, tokenB: number): void {
    Atomics.store(this.state, 1, tokenA);
    Atomics.store(this.state, 2, tokenB);
    Atomics.store(this.state, 0, 1);
    if (this.worker || this.failed) return;
    try {
      this.worker = new Worker(HEARTBEAT_WORKER, {
        eval: true,
        workerData: { sab: this.state.buffer, lockDir: this.lockDir, everyMs: this.everyMs },
      });
      this.worker.unref(); // не держит процесс
      this.worker.on('error', () => {
        this.failed = true;
        this.worker = null;
      });
    } catch {
      this.failed = true; // без потока остаётся прежнее правило «старше staleMs — брошена»
    }
  }

  stop(): void {
    Atomics.store(this.state, 0, 0);
  }
}

function randomInt32(): number {
  return crypto.randomBytes(4).readInt32LE(0);
}

// Блокировка = папка `<lockDir>`: mkdir атомарна и работает между процессами (и на сетевых дисках).
// Действия сервера синхронные и короткие, поэтому ждём «спин-ожиданием» с коротким сном.
// Повторный вход в том же процессе разрешён (действие зовёт реестр, тот тоже берёт блокировку).
//
// Владелец и «живость»: в папке лежат `owner` (pid) и `token` (случайный, у каждого захвата свой). Пока процесс
// держит блокировку, поток-«сердцебиение» обновляет время папки. Брошенной считается блокировка, которую
// не продлевали дольше staleMs, либо с умершим владельцем.
//
// Забор брошенной блокировки без гонки: заборщик сначала берёт короткую вспомогательную блокировку
// `<lockDir>.break`, под ней ЗАНОВО проверяет, что блокировка брошена, и только потом убирает её
// (переименованием). Владелец, снимая блокировку, тоже проходит через `.break` и снимает её только если
// токен в папке его. Поэтому заборщик не может снять свежую блокировку, взятую уже после проверки,
// и два сервера не окажутся «владельцами» одновременно.
export class DataLock {
  private depth = 0;
  private token: string | null = null;
  private heartbeat: Heartbeat | null = null;
  private readonly staleMs: number;
  private readonly waitMs: number;
  private readonly breakDir: string;
  private readonly useHeartbeat: boolean;

  constructor(
    private readonly lockDir: string,
    opts: DataLockOptions = {}
  ) {
    this.staleMs = opts.staleMs ?? 30_000;
    this.waitMs = opts.waitMs ?? 40_000;
    this.useHeartbeat = opts.heartbeat !== false;
    this.breakDir = `${lockDir}.break`;
  }

  run<T>(fn: () => T): T {
    if (this.depth > 0) {
      this.depth++;
      try {
        return fn();
      } finally {
        this.depth--;
      }
    }
    this.acquire();
    this.depth = 1;
    try {
      return fn();
    } finally {
      this.depth = 0;
      this.release();
    }
  }

  private acquire(): void {
    const deadline = Date.now() + this.waitMs;
    let tries = 0;
    for (;;) {
      try {
        fs.mkdirSync(this.lockDir);
        this.claim();
        return;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') {
          // нет родительской папки: создаём её и пробуем ещё раз (один раз)
          if (tries++ > 0) throw err;
          fs.mkdirSync(path.dirname(this.lockDir), { recursive: true });
          continue;
        }
        if (code !== 'EEXIST') throw err;
      }
      if (this.stealIfStale()) continue; // забрали брошенную: пробуем взять сразу
      if (Date.now() > deadline) {
        throw new Error('Данные сейчас заняты другим экземпляром Motion Board. Повторите через несколько секунд.');
      }
      sleepSync(15);
    }
  }

  // Только что создали папку блокировки: записываем владельца и токен, запускаем продление
  private claim(): void {
    const a = randomInt32();
    const b = randomInt32();
    try {
      fs.writeFileSync(path.join(this.lockDir, 'owner'), String(process.pid));
      fs.writeFileSync(path.join(this.lockDir, 'token'), `${a}:${b}`);
    } catch (err) {
      // без токена владение не доказать: отпускаем и сообщаем
      try {
        fs.rmSync(this.lockDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
      throw err;
    }
    this.token = `${a}:${b}`;
    if (this.useHeartbeat) {
      if (!this.heartbeat) {
        this.heartbeat = new Heartbeat(this.lockDir, Math.min(5000, Math.max(50, Math.floor(this.staleMs / 6))));
      }
      this.heartbeat.start(a, b);
    }
  }

  private readToken(dir = this.lockDir): string | null {
    try {
      return fs.readFileSync(path.join(dir, 'token'), 'utf8');
    } catch {
      return null;
    }
  }

  private inspect(): { stale: boolean } | null {
    let st: fs.Stats;
    try {
      st = fs.statSync(this.lockDir);
    } catch {
      return null; // уже освободили
    }
    const ageMs = Date.now() - st.mtimeMs;
    let stale = ageMs > this.staleMs;
    if (!stale && ageMs > 1000) {
      try {
        const pid = Number(fs.readFileSync(path.join(this.lockDir, 'owner'), 'utf8'));
        stale = Number.isInteger(pid) && pid > 0 && pidIsDead(pid);
      } catch {
        // владельца не видно: ждём, пока блокировка не устареет
      }
    }
    return { stale };
  }

  // Вспомогательная блокировка на время «проверить и убрать». Занята — false (брошенную обходит reapBreak).
  private tryEnterBreak(): boolean {
    try {
      fs.mkdirSync(this.breakDir);
      return true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') this.reapBreak();
      return false;
    }
  }

  private leaveBreak(): void {
    try {
      fs.rmdirSync(this.breakDir);
    } catch {
      // ignore
    }
  }

  // Вспомогательную блокировку держат миллисекунды; если её бросили (процесс упал внутри), снимаем через 5 с
  private reapBreak(): void {
    try {
      if (Date.now() - fs.statSync(this.breakDir).mtimeMs <= 5000) return;
      const tomb = `${this.breakDir}.stale-${process.pid}-${Date.now()}`;
      fs.renameSync(this.breakDir, tomb);
      fs.rmSync(tomb, { recursive: true, force: true });
    } catch {
      // другой процесс успел раньше
    }
  }

  // Убирает папку блокировки переименованием (атомарно: наполовину удалённой папки никто не видит)
  private removeLockDir(): void {
    const tomb = `${this.lockDir}.gone-${process.pid}-${Date.now()}-${randomInt32() >>> 0}`;
    try {
      fs.renameSync(this.lockDir, tomb);
    } catch {
      return; // уже нет
    }
    try {
      fs.rmSync(tomb, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }

  private stealIfStale(): boolean {
    if (!this.tryEnterBreak()) return false;
    try {
      // под вспомогательной блокировкой смотрим ещё раз: за это время владелец мог снять блокировку,
      // а кто-то другой взять свою (тогда она свежая и не трогаем)
      const seen = this.inspect();
      if (!seen || !seen.stale) return false;
      this.removeLockDir();
      return true;
    } finally {
      this.leaveBreak();
    }
  }

  private release(): void {
    this.heartbeat?.stop();
    const mine = this.token;
    this.token = null;
    // Снимаем под той же вспомогательной блокировкой, что и заборщик, и только если токен в папке наш:
    // если у нас её уже забрали (процесс был «заморожен» дольше staleMs), чужую блокировку не трогаем.
    const deadline = Date.now() + 1000;
    let guarded = this.tryEnterBreak();
    while (!guarded && Date.now() < deadline) {
      sleepSync(2);
      guarded = this.tryEnterBreak();
    }
    try {
      if (mine !== null && this.readToken() === mine) this.removeLockDir();
    } finally {
      if (guarded) this.leaveBreak();
    }
  }
}

// ---------- карта старых путей ----------

export type LegacyMap = Array<{ from: string; to: string }>;

export function readLegacyMap(sharedDir: string): LegacyMap {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(sharedDir, LEGACY_MAP_FILE), 'utf8')) as {
      map?: Record<string, unknown>;
    };
    const out: LegacyMap = [];
    for (const [from, to] of Object.entries(parsed.map ?? {})) {
      if (typeof to === 'string' && from) out.push({ from: path.resolve(from), to: path.resolve(to) });
    }
    return out;
  } catch {
    return [];
  }
}

// Путь внутри старой папки доски -> тот же путь внутри новой. Остальные пути без изменений.
export function remapLegacyPath(resolved: string, map: LegacyMap): string {
  for (const { from, to } of map) {
    if (resolved === from) return to;
    if (resolved.startsWith(from + path.sep)) return path.join(to, resolved.slice(from.length + 1));
  }
  return resolved;
}
