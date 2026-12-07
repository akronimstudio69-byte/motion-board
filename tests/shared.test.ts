// Пачка 3: общая папка данных для приложения Antigravity и agy.
// Всё живёт во временных папках: настоящие данные (~/.gemini/...) и серверы 4610/4611/4612 не затрагиваются.
// Серверы стартуют с MOTION_BOARD_SHARED_DIR на временную папку (по умолчанию в helpers стоит `off`).
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { makeTmp, removeTmp, sleep, startServer, type TestServer } from './helpers';

const ROOT = process.env.MB_ROOT as string;
const MERGE = path.join(ROOT, 'scripts', 'merge-shared-data.mjs');

const cleanups: Array<() => Promise<void> | void> = [];
test.after(async () => {
  for (const fn of cleanups.reverse()) await fn();
});
const tmpDir = (prefix: string) => {
  const d = makeTmp(prefix);
  cleanups.push(() => removeTmp(d));
  return d;
};

// ---------- помощники ----------

function treeHash(dir: string): string {
  const h = crypto.createHash('sha1');
  const walk = (rel: string) => {
    for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(r);
      else h.update(`${r}\0`).update(fs.readFileSync(path.join(dir, r))).update('\0');
    }
  };
  walk('');
  return h.digest('hex');
}

interface MergeResult {
  status: number | null;
  out: string;
  err: string;
}
function runMerge(args: string[]): MergeResult {
  const r = spawnSync(process.execPath, [MERGE, ...args], { encoding: 'utf8', env: { ...process.env, MOTION_BOARD_SHARED_DIR: '' } });
  return { status: r.status, out: r.stdout, err: r.stderr };
}

async function makeBoard(s: TestServer, slug: string, title: string, shotId: string, voice: string): Promise<string> {
  const r = await s.rpc('create_or_open_storyboard', { title, slug });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const dir = r.body.manifest.projectDir as string;
  const up = await s.rpc('upsert_shots', {
    projectDir: dir,
    shots: [{ id: shotId, sceneId: 'S01', startSec: 0, endSec: 2, voiceLine: voice }],
  });
  assert.equal(up.status, 200, JSON.stringify(up.body));
  return dir;
}

// Читатель SSE: копит события state, ждёт нужное
async function openSse(origin: string, project: string) {
  const ctrl = new AbortController();
  const events: any[] = [];
  const res = await fetch(`${origin}/__mb/api/events?project=${encodeURIComponent(project)}`, { signal: ctrl.signal });
  assert.equal(res.status, 200);
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = '';
  void (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        buf += dec.decode(value, { stream: true });
        let i: number;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const ev = /^event: (.*)$/m.exec(block)?.[1];
          const data = /^data: (.*)$/m.exec(block)?.[1];
          if (ev && data) events.push({ event: ev, data: JSON.parse(data) });
        }
      }
    } catch {
      // закрыто
    }
  })();
  return {
    events,
    async waitFor(pred: (e: any) => boolean, ms: number): Promise<any | null> {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        const hit = events.find(pred);
        if (hit) return hit;
        await sleep(100);
      }
      return null;
    },
    close: () => ctrl.abort(),
  };
}

// Две «старые» раздельные папки данных, созданные настоящими (временными) серверами
async function makeLegacyPair(prefix: string) {
  const tmp = tmpDir(prefix);
  const app = path.join(tmp, 'app');
  const agy = path.join(tmp, 'agy');
  const sA = await startServer(app);
  const sB = await startServer(agy);
  const dirs = {
    onlyA: await makeBoard(sA, 'only-a', 'Только в app', 'A-1', 'из приложения'),
    common: await makeBoard(sA, 'common', 'Общее имя', 'C-1', 'версия приложения'),
    onlyB: await makeBoard(sB, 'only-b', 'Только в agy', 'B-1', 'из agy'),
    commonB: await makeBoard(sB, 'common', 'Общее имя', 'C-2', 'версия agy (другая)'),
  };
  // оставляем в обеих по комментарию, чтобы было что терять
  assert.equal((await sA.rpc('add_comment', { projectDir: dirs.common, shotId: 'C-1', kind: 'note', comment: 'правка app' })).status, 200);
  assert.equal((await sB.rpc('add_comment', { projectDir: dirs.commonB, shotId: 'C-2', kind: 'note', comment: 'правка agy' })).status, 200);
  await sA.stop();
  await sB.stop();
  return { tmp, app, agy, dirs };
}

// ---------- скрипт объединения ----------

test('объединение: просмотр ничего не пишет; конфликт имён сохраняет обе доски; пустые дубликаты склеиваются', async () => {
  const { tmp, app, agy } = await makeLegacyPair('mb-merge-preview-');
  const shared = path.join(tmp, 'shared');
  const before = [treeHash(app), treeHash(agy)];

  const r = runMerge(['--json', '--from', `app=${app}`, '--from', `agy=${agy}`, '--to', shared]);
  assert.equal(r.status, 0, r.err);
  const { plan } = JSON.parse(r.out);
  assert.equal(fs.existsSync(shared), false, 'просмотр не создаёт общую папку');
  assert.deepEqual([treeHash(app), treeHash(agy)], before, 'источники не изменены');

  const by = (src: string, name: string) => plan.boards.find((b: any) => b.source === src && b.name === name);
  assert.equal(by('app', 'only-a').action, 'copy');
  assert.equal(by('agy', 'only-b').action, 'copy');
  assert.equal(by('app', 'common').action, 'copy');
  const conflict = by('agy', 'common');
  assert.equal(conflict.action, 'conflict_copy');
  assert.equal(conflict.targetName, 'common-agy');
  assert.equal(conflict.title, 'Общее имя (agy)');
  assert.equal(conflict.slug, 'common-agy');
  // «Быстрая раскадровка» создаётся каждым сервером сама: пустые дубликаты склеены, не потеряна ни одна непустая доска
  const quick = plan.boards.filter((b: any) => b.name === 'quick-storyboard');
  if (quick.length === 2) assert.ok(['same', 'same_empty'].includes(quick[1].action), `пустой дубликат склеен: ${quick[1].action}`);

  const human = runMerge(['--from', `app=${app}`, '--from', `agy=${agy}`, '--to', shared]);
  assert.equal(human.status, 0);
  assert.match(human.out, /ПРОСМОТР \(ничего не пишется\)/);
  assert.match(human.out, /КОНФЛИКТ ИМЁН/);
});

test('объединение: применение на копиях: пути рабочие, ничего не потеряно, старые папки не изменены, повтор отказывает', async () => {
  const { tmp, app, agy, dirs } = await makeLegacyPair('mb-merge-apply-');
  const shared = path.join(tmp, 'shared');
  const before = [treeHash(app), treeHash(agy)];

  const r = runMerge(['--apply', '--from', `app=${app}`, '--from', `agy=${agy}`, '--to', shared]);
  assert.equal(r.status, 0, r.out + r.err);
  assert.match(r.out, /ГОТОВО/);
  assert.deepEqual([treeHash(app), treeHash(agy)], before, 'старые папки не изменены ни на байт');
  assert.deepEqual(
    fs.readdirSync(path.dirname(shared)).filter((n) => n.includes('merge-tmp')),
    [],
    'временная папка убрана'
  );

  const reg = JSON.parse(fs.readFileSync(path.join(shared, 'registry.json'), 'utf8'));
  const slugs = reg.storyboards.map((e: any) => e.slug);
  assert.equal(new Set(slugs).size, slugs.length, 'slug уникальны');
  for (const slug of ['only-a', 'only-b', 'common', 'common-agy']) assert.ok(slugs.includes(slug), `в реестре есть ${slug}`);
  for (const e of reg.storyboards) {
    assert.ok(e.projectDir.startsWith(path.join(shared, 'storyboards') + path.sep), `путь ведёт в общую папку: ${e.projectDir}`);
    assert.ok(fs.existsSync(path.join(e.projectDir, 'board.json')));
    const j = JSON.parse(fs.readFileSync(path.join(e.projectDir, 'board.json'), 'utf8'));
    assert.equal(j.projectDir, e.projectDir, 'projectDir внутри board.json обновлён в копии');
  }

  // содержимое: обе версии «common» целы, комментарии на месте
  const a = JSON.parse(fs.readFileSync(path.join(shared, 'storyboards', 'common', 'board.json'), 'utf8'));
  const b = JSON.parse(fs.readFileSync(path.join(shared, 'storyboards', 'common-agy', 'board.json'), 'utf8'));
  assert.equal(a.shots[0].voiceLine, 'версия приложения');
  assert.equal(a.comments[0].comment, 'правка app');
  assert.equal(b.shots[0].voiceLine, 'версия agy (другая)');
  assert.equal(b.comments[0].comment, 'правка agy');
  assert.equal(b.title, 'Общее имя (agy)');
  assert.equal(b.slug, 'common-agy');
  // оригиналы по-прежнему с прежними данными
  assert.equal(JSON.parse(fs.readFileSync(path.join(dirs.commonB, 'board.json'), 'utf8')).title, 'Общее имя');

  // карта старых путей: старая папка -> новая
  const map = JSON.parse(fs.readFileSync(path.join(shared, 'legacy-map.json'), 'utf8')).map;
  assert.equal(map[dirs.commonB], path.join(shared, 'storyboards', 'common-agy'));
  assert.equal(map[dirs.common], path.join(shared, 'storyboards', 'common'));
  assert.ok(fs.existsSync(path.join(shared, 'shared-meta.json')));

  // повторное объединение отказывает и ничего не меняет
  const sharedBefore = treeHash(shared);
  const again = runMerge(['--apply', '--from', `app=${app}`, '--from', `agy=${agy}`, '--to', shared]);
  assert.equal(again.status, 2);
  assert.match(again.err, /ОТКАЗ/);
  assert.equal(treeHash(shared), sharedBefore);
});

test('объединение: отказывает, пока запущен сервер с одной из старых папок; --allow-running только для копий', async () => {
  const { tmp, app, agy } = await makeLegacyPair('mb-merge-running-');
  const shared = path.join(tmp, 'shared');
  const live = await startServer(app); // сервер работает со старой папкой app
  cleanups.push(() => live.stop());
  const before = treeHash(agy);

  const r = runMerge(['--apply', '--from', `app=${app}`, '--from', `agy=${agy}`, '--to', shared]);
  assert.equal(r.status, 2, r.out + r.err);
  assert.match(r.err, /закройте Antigravity и agy/);
  assert.equal(fs.existsSync(shared), false, 'общая папка не создана');
  assert.equal(treeHash(agy), before);

  await live.stop();
  const ok = runMerge(['--apply', '--from', `app=${app}`, '--from', `agy=${agy}`, '--to', shared]);
  assert.equal(ok.status, 0, ok.out + ok.err);
});

test('объединение: скрытая доска остаётся скрытой, одинаковые доски берутся один раз, файлы рядом с board.json копируются, внешний проект и битый board.json не теряются', () => {
  const tmp = tmpDir('mb-merge-fixture-');
  const mk = (data: string, name: string, board: object | string, extra: Record<string, string> = {}) => {
    const d = path.join(data, 'storyboards', name);
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'board.json'), typeof board === 'string' ? board : JSON.stringify({ projectDir: d, ...board }, null, 2));
    for (const [f, c] of Object.entries(extra)) fs.writeFileSync(path.join(d, f), c);
    return d;
  };
  const base = (title: string, shots = 1) => ({
    version: 1, slug: title, title, aspect: '16:9', fps: 30, scenes: [], comments: [], nextCommentNumber: 1,
    shots: Array.from({ length: shots }, (_, i) => ({ id: `${title}-${i}`, sceneId: 'S01' })),
  });
  const app = path.join(tmp, 'app');
  const agy = path.join(tmp, 'agy');
  const ext = path.join(tmp, 'project-x');
  fs.mkdirSync(path.join(ext, '.motion-board'), { recursive: true });
  const hiddenDir = mk(app, 'hidden-one', base('hidden-one'));
  const same1 = mk(app, 'same', base('same'));
  mk(agy, 'same', base('same'));
  mk(app, 'with-media', base('with-media'), { 'clip.txt': 'не видео, просто файл рядом' });
  mk(app, 'broken', '{"обрезан": ');
  mk(agy, 'broken', base('broken-agy'));
  mk(agy, 'nobo', base('x'));
  fs.rmSync(path.join(agy, 'storyboards', 'nobo', 'board.json'));
  const entry = (dir: string, slug: string, internal = true) => ({ slug, title: slug, aspect: '16:9', projectDir: dir, isStandalone: internal, shotCount: 1, updatedAt: '2026-11-30T10:00:00.000Z' });
  fs.writeFileSync(path.join(app, 'registry.json'), JSON.stringify({
    storyboards: [entry(same1, 'same'), entry(path.join(app, 'storyboards', 'with-media'), 'with-media'), entry(ext, 'project-x', false)],
    hiddenDirs: [hiddenDir],
  }));
  const shared = path.join(tmp, 'shared');

  const r = runMerge(['--apply', '--from', `app=${app}`, '--from', `agy=${agy}`, '--to', shared]);
  assert.equal(r.status, 0, r.out + r.err);
  const reg = JSON.parse(fs.readFileSync(path.join(shared, 'registry.json'), 'utf8'));
  assert.deepEqual(reg.hiddenDirs, [path.join(shared, 'storyboards', 'hidden-one')], 'скрытая осталась скрытой, путь новый');
  assert.ok(!reg.storyboards.some((e: any) => e.slug === 'hidden-one'));
  assert.ok(fs.existsSync(path.join(shared, 'storyboards', 'hidden-one', 'board.json')), 'файлы скрытой доски перенесены');
  assert.ok(reg.storyboards.some((e: any) => e.projectDir === ext && e.isStandalone === false), 'внешний проект в реестре на прежнем месте');
  assert.equal(fs.readFileSync(path.join(shared, 'storyboards', 'with-media', 'clip.txt'), 'utf8'), 'не видео, просто файл рядом');
  // одинаковые: одна доска, без суффикса
  assert.ok(!fs.existsSync(path.join(shared, 'storyboards', 'same-agy')));
  // битый board.json app скопирован как есть, версия agy сохранена под суффиксом
  assert.equal(fs.readFileSync(path.join(shared, 'storyboards', 'broken', 'board.json'), 'utf8'), '{"обрезан": ');
  assert.equal(JSON.parse(fs.readFileSync(path.join(shared, 'storyboards', 'broken-agy', 'board.json'), 'utf8')).title, 'broken-agy (agy)');
  assert.ok(!reg.storyboards.some((e: any) => String(e.projectDir).endsWith(`${path.sep}broken`)), 'битая доска в реестр не попадает');
  // папка без board.json не переносится
  assert.ok(!fs.existsSync(path.join(shared, 'storyboards', 'nobo')));
  const map = JSON.parse(fs.readFileSync(path.join(shared, 'legacy-map.json'), 'utf8')).map;
  assert.equal(map[path.join(agy, 'storyboards', 'same')], path.join(shared, 'storyboards', 'same'), 'старый путь дубликата ведёт на оставшуюся доску');
});

test('объединение: две пустые доски с одним именем и разной камерой склеиваются; с --keep-empty-duplicates сохраняются обе', () => {
  const tmp = tmpDir('mb-merge-empty-');
  const mk = (data: string, panX: number) => {
    const d = path.join(data, 'storyboards', 'quick-storyboard');
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(
      path.join(d, 'board.json'),
      JSON.stringify({ version: 1, slug: 'bystraya-raskadrovka', title: 'Быстрая раскадровка', projectDir: d, aspect: '16:9', fps: 30, viewport: { panX, panY: 1, scale: 1 }, scenes: [], shots: [], comments: [], nextCommentNumber: 1 })
    );
  };
  mk(path.join(tmp, 'app'), 10);
  mk(path.join(tmp, 'agy'), 99);
  const args = ['--json', '--from', `app=${path.join(tmp, 'app')}`, '--from', `agy=${path.join(tmp, 'agy')}`, '--to', path.join(tmp, 'shared')];
  const plan = JSON.parse(runMerge(args).out).plan;
  assert.deepEqual(plan.boards.map((b: any) => b.action), ['copy', 'same_empty']);
  const keep = JSON.parse(runMerge([...args, '--keep-empty-duplicates']).out).plan;
  assert.deepEqual(keep.boards.map((b: any) => [b.action, b.targetName]), [['copy', 'quick-storyboard'], ['conflict_copy', 'quick-storyboard-agy']]);
});

// ---------- сервер: общая папка и её отсутствие ----------

test('общей папки нет или она пустая: сервер не падает, работает со своими данными, в общей ничего не создаёт', async () => {
  const tmp = tmpDir('mb-shared-missing-');
  const missing = path.join(tmp, 'нет-такой-папки');
  const s1 = await startServer(path.join(tmp, 'data1'), { MOTION_BOARD_SHARED_DIR: missing });
  cleanups.push(() => s1.stop());
  await makeBoard(s1, 'own', 'Своя доска', 'O-1', 'в своей папке');
  assert.equal(fs.existsSync(missing), false, 'отсутствующая общая папка не создаётся');
  assert.ok(fs.existsSync(path.join(tmp, 'data1', 'storyboards', 'own', 'board.json')), 'доска легла в свою папку данных');
  assert.ok(fs.existsSync(path.join(tmp, 'data1', 'registry.json')));
  assert.equal((await (await fetch(`${s1.origin}/`)).json()).shared, false);

  // пустая папка (например, создана вручную): тоже не считается общей и остаётся пустой
  const empty = path.join(tmp, 'empty-shared');
  fs.mkdirSync(empty);
  const s2 = await startServer(path.join(tmp, 'data2'), { MOTION_BOARD_SHARED_DIR: empty });
  cleanups.push(() => s2.stop());
  await makeBoard(s2, 'own2', 'Своя 2', 'O-2', 'тоже своя');
  assert.deepEqual(fs.readdirSync(empty), [], 'пустая общая папка осталась пустой');
  assert.ok(fs.existsSync(path.join(tmp, 'data2', 'storyboards', 'own2', 'board.json')));

  // путь, который является файлом: тоже не падаем
  const asFile = path.join(tmp, 'file-not-dir');
  fs.writeFileSync(asFile, 'x');
  const s3 = await startServer(path.join(tmp, 'data3'), { MOTION_BOARD_SHARED_DIR: asFile });
  cleanups.push(() => s3.stop());
  await makeBoard(s3, 'own3', 'Своя 3', 'O-3', 'и эта');
  assert.equal(fs.readFileSync(asFile, 'utf8'), 'x');
});

test('два сервера на общей папке: видят одни доски, правка одного видна в окне другого, свои порты и http-port.json', async () => {
  const { tmp, app, agy, dirs } = await makeLegacyPair('mb-shared-two-');
  const shared = path.join(tmp, 'shared');
  assert.equal(runMerge(['--apply', '--from', `app=${app}`, '--from', `agy=${agy}`, '--to', shared]).status, 0);

  const env = { MOTION_BOARD_SHARED_DIR: shared };
  const sA = await startServer(app, env);
  cleanups.push(() => sA.stop());
  const sB = await startServer(agy, env);
  cleanups.push(() => sB.stop());

  // свой порт и свой http-port.json у каждого, общий реестр
  assert.notEqual(sA.port, sB.port);
  assert.equal(JSON.parse(fs.readFileSync(path.join(app, 'http-port.json'), 'utf8')).port, sA.port);
  assert.equal(JSON.parse(fs.readFileSync(path.join(agy, 'http-port.json'), 'utf8')).port, sB.port);
  assert.equal((await (await fetch(`${sA.origin}/`)).json()).shared, true);
  assert.equal(fs.existsSync(path.join(shared, 'http-port.json')), false, 'порт в общую папку не пишется');

  const slugsOf = async (s: TestServer) => {
    const st = await (await fetch(`${s.origin}/__mb/api/state`)).json();
    return st.storyboards.map((x: any) => x.slug).sort();
  };
  const expected = ['common', 'common-agy', 'only-a', 'only-b'];
  for (const s of [sA, sB]) {
    const got = await slugsOf(s);
    for (const slug of expected) assert.ok(got.includes(slug), `${slug} виден на порту ${s.port}: ${got}`);
  }

  // agy видит доску, созданную в приложении, и читает её данные
  const viaB = await sB.rpc('get_state', { projectDir: 'only-a' });
  assert.equal(viaB.status, 200);
  assert.equal(viaB.body.manifest.shots[0].voiceLine, 'из приложения');

  // окно agy открыто на доске only-a (SSE), правка идёт из приложения -> окно agy получает состояние
  const boardA = viaB.body.manifest.projectDir as string;
  assert.ok(boardA.startsWith(path.join(shared, 'storyboards')));
  const sse = await openSse(sB.origin, boardA);
  cleanups.push(() => sse.close());
  await sleep(300);
  const edit = await sA.rpc('add_comment', { projectDir: boardA, shotId: 'A-1', kind: 'note', comment: 'правка из приложения' });
  assert.equal(edit.status, 200);
  const seen = await sse.waitFor(
    (e) => e.event === 'state' && e.data.manifest.comments.some((c: any) => c.comment === 'правка из приложения'),
    8000
  );
  assert.ok(seen, 'окно agy получило правку приложения через опрос диска (до ~2 с)');

  // и в обратную сторону, плюс новая доска из agy появляется в списке приложения
  const sseA = await openSse(sA.origin, boardA);
  cleanups.push(() => sseA.close());
  await sA.rpc('get_state', { projectDir: boardA });
  await sleep(300);
  const created = await sB.rpc('create_or_open_storyboard', { title: 'Новая из agy', slug: 'new-from-agy' });
  assert.equal(created.status, 200);
  const edit2 = await sB.rpc('upsert_shots', { projectDir: boardA, shots: [{ id: 'A-2', sceneId: 'S01', startSec: 2, endSec: 4, voiceLine: 'шот из agy' }] });
  assert.equal(edit2.status, 200);
  const seenA = await sseA.waitFor((e) => e.event === 'state' && e.data.manifest.shots.some((s: any) => s.id === 'A-2'), 8000);
  assert.ok(seenA, 'окно приложения получило правку agy');
  assert.ok(seenA.data.storyboards.some((x: any) => x.slug === 'new-from-agy'), 'новая доска из agy в списке приложения');

  // камера (viewport) чужого окна не вызывает рассылку «состояния» (иначе окно дёргалось бы)
  const n = sseA.events.filter((e) => e.event === 'state').length;
  await sB.rpc('save_viewport', { projectDir: boardA, panX: 10, panY: 20, scale: 0.5 });
  await sleep(3500);
  assert.equal(sseA.events.filter((e) => e.event === 'state').length, n, 'смена камеры в другом окне не рассылается');

  // зацикливания опроса нет: в покое событий больше не приходит
  const quiet = sseA.events.length;
  await sleep(4500);
  assert.equal(sseA.events.length, quiet, 'в покое серверы не будят друг друга');

  // старый путь доски (например, вкладка со старой ссылкой) ведёт на общую доску и не плодит пустую рядом со старой
  const oldPath = dirs.onlyB;
  const viaOld = await sA.rpc('get_state', { projectDir: oldPath });
  assert.equal(viaOld.status, 200);
  assert.equal(viaOld.body.manifest.projectDir, path.join(shared, 'storyboards', 'only-b'));
  assert.equal(viaOld.body.manifest.shots[0].voiceLine, 'из agy');
  assert.equal(fs.existsSync(path.join(oldPath, '.motion-board')), false, 'в старой папке не появилась пустая доска');

  // указатель «последняя доска» у каждого свой, в своей папке (старый active-storyboard.json не трогается)
  assert.ok(fs.existsSync(path.join(app, 'active-storyboard.shared.json')));
  assert.ok(fs.existsSync(path.join(agy, 'active-storyboard.shared.json')));
  assert.equal(fs.existsSync(path.join(shared, 'active-storyboard.shared.json')), false);
});

test('старые доски в старых папках после работы на общей остаются ровно как были', async () => {
  const { tmp, app, agy } = await makeLegacyPair('mb-shared-oldintact-');
  const shared = path.join(tmp, 'shared');
  const before = [treeHash(path.join(app, 'storyboards')), treeHash(path.join(agy, 'storyboards'))];
  assert.equal(runMerge(['--apply', '--from', `app=${app}`, '--from', `agy=${agy}`, '--to', shared]).status, 0);
  const env = { MOTION_BOARD_SHARED_DIR: shared };
  const sA = await startServer(app, env);
  cleanups.push(() => sA.stop());
  const st = await sA.rpc('get_state', { projectDir: 'common' });
  await sA.rpc('add_comment', { projectDir: st.body.manifest.projectDir, shotId: 'C-1', kind: 'note', comment: 'уже в общей' });
  assert.deepEqual([treeHash(path.join(app, 'storyboards')), treeHash(path.join(agy, 'storyboards'))], before);
});

// ---------- одновременная запись ----------

test('два сервера пишут одну доску одновременно: ни одна правка не потеряна, номера комментариев уникальны, файл целый', async () => {
  const { tmp, app, agy } = await makeLegacyPair('mb-shared-race-');
  const shared = path.join(tmp, 'shared');
  assert.equal(runMerge(['--apply', '--from', `app=${app}`, '--from', `agy=${agy}`, '--to', shared]).status, 0);
  const env = { MOTION_BOARD_SHARED_DIR: shared };
  const sA = await startServer(app, env);
  cleanups.push(() => sA.stop());
  const sB = await startServer(agy, env);
  cleanups.push(() => sB.stop());

  const board = (await sA.rpc('get_state', { projectDir: 'common' })).body.manifest.projectDir as string;
  const N = 25;
  const jobs: Array<Promise<{ status: number; body: any }>> = [];
  for (let i = 0; i < N; i++) {
    jobs.push(sA.rpc('add_comment', { projectDir: board, shotId: 'C-1', kind: 'note', comment: `A-${i}` }));
    jobs.push(sB.rpc('add_comment', { projectDir: board, shotId: 'C-1', kind: 'note', comment: `B-${i}` }));
    if (i % 5 === 0) {
      jobs.push(sA.rpc('upsert_shots', { projectDir: board, shots: [{ id: `NEW-A-${i}`, sceneId: 'S02', startSec: 0, endSec: 1 }] }));
      jobs.push(sB.rpc('upsert_shots', { projectDir: board, shots: [{ id: `NEW-B-${i}`, sceneId: 'S03', startSec: 0, endSec: 1 }] }));
    }
  }
  const results = await Promise.all(jobs);
  const failed = results.filter((r) => r.status !== 200);
  assert.equal(failed.length, 0, `все запросы прошли: ${JSON.stringify(failed[0]?.body)}`);

  const raw = fs.readFileSync(path.join(board, 'board.json'), 'utf8');
  const j = JSON.parse(raw); // файл не повреждён
  const texts = j.comments.map((c: any) => c.comment);
  // 1 комментарий «правка app» уже был
  assert.equal(j.comments.length, 1 + 2 * N, `потерянных комментариев нет (есть ${j.comments.length})`);
  for (let i = 0; i < N; i++) {
    assert.ok(texts.includes(`A-${i}`), `есть A-${i}`);
    assert.ok(texts.includes(`B-${i}`), `есть B-${i}`);
  }
  const numbers = j.comments.map((c: any) => c.number);
  assert.equal(new Set(numbers).size, numbers.length, 'номера комментариев не повторяются');
  const shotIds = j.shots.map((s: any) => s.id);
  for (let i = 0; i < N; i += 5) {
    assert.ok(shotIds.includes(`NEW-A-${i}`) && shotIds.includes(`NEW-B-${i}`), `шоты добавлены обоими серверами (${i})`);
  }
  // реестр цел и знает обе доски; временных файлов и блокировки не осталось
  const reg = JSON.parse(fs.readFileSync(path.join(shared, 'registry.json'), 'utf8'));
  assert.ok(reg.storyboards.some((e: any) => e.slug === 'common'));
  const left = fs.readdirSync(shared).concat(fs.readdirSync(board)).filter((n) => n.endsWith('.tmp') || n === '.write.lock');
  assert.deepEqual(left, []);
});

// ---------- блокировка ----------

// Собранный run-tests.mjs модуль блокировки (server/shared.ts)
const buildSharedModule = (): string => process.env.MB_SHARED_MODULE as string;

test('блокировка: два процесса увеличивают один счётчик без потерь', async () => {
  const mod = buildSharedModule();
  const tmp = tmpDir('mb-lock-race-');
  const counter = path.join(tmp, 'counter.txt');
  fs.writeFileSync(counter, '0');
  const child = `
    import fs from 'node:fs';
    import { DataLock } from ${JSON.stringify(mod)};
    const lock = new DataLock(${JSON.stringify(path.join(tmp, '.lock'))});
    for (let i = 0; i < 150; i++) {
      lock.run(() => {
        const n = Number(fs.readFileSync(${JSON.stringify(counter)}, 'utf8'));
        fs.writeFileSync(${JSON.stringify(counter)}, String(n + 1));
      });
    }
  `;
  const file = path.join(tmp, 'child.mjs');
  fs.writeFileSync(file, child);
  const runChild = () =>
    new Promise<number | null>((resolve) => {
      const p = spawn(process.execPath, [file], { stdio: 'inherit' });
      p.on('exit', resolve);
    });
  const codes = await Promise.all([runChild(), runChild(), runChild()]);
  assert.deepEqual(codes, [0, 0, 0]);
  assert.equal(Number(fs.readFileSync(counter, 'utf8')), 450, 'ни одно увеличение не потеряно');
  assert.equal(fs.existsSync(path.join(tmp, '.lock')), false, 'блокировка снята');
});

test('блокировка: брошенная (процесс умер) забирается, повторный вход в том же процессе работает', async () => {
  const mod = await import(buildSharedModule());
  const tmp = tmpDir('mb-lock-stale-');
  const lockDir = path.join(tmp, '.lock');
  // «умерший владелец»: pid завершённого процесса
  const dead = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' });
  fs.mkdirSync(lockDir);
  fs.writeFileSync(path.join(lockDir, 'owner'), dead.stdout.trim());
  const past = new Date(Date.now() - 5000);
  fs.utimesSync(lockDir, past, past);

  const lock = new mod.DataLock(lockDir, { waitMs: 3000 });
  const started = Date.now();
  const value = lock.run(() => lock.run(() => 42)); // вложенный вызов не зависает
  assert.equal(value, 42);
  assert.ok(Date.now() - started < 1500, 'брошенная блокировка забрана сразу');
  assert.equal(fs.existsSync(lockDir), false);

  // живая блокировка не забирается: ждём и получаем понятную ошибку
  fs.mkdirSync(lockDir);
  fs.writeFileSync(path.join(lockDir, 'owner'), String(process.pid));
  const quick = new mod.DataLock(lockDir, { waitMs: 300, staleMs: 60_000 });
  assert.throws(() => quick.run(() => 1), /заняты другим экземпляром/);
  assert.equal(fs.existsSync(lockDir), true, 'чужая живая блокировка не тронута');
  fs.rmSync(lockDir, { recursive: true });
});
