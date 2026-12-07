// Разовый замер раскладки: размеры карточек, число строк и «вписать всё» для разных размеров сцен и форматов.
// Не входит в npm test (см. tests/bench/bench120.ts про запуск).
import path from 'node:path';
import fs from 'node:fs';
import { makeTmp, sleep, startChrome, startServer } from '../helpers';

const tmp = makeTmp('mb-probe-');
const HTML = process.env.MB_HTML!;
const out = process.env.PROBE_OUT || tmp;

(async () => {
  const server = await startServer(path.join(tmp, 'data'), { MOTION_BOARD_HTML: HTML });
  const browser = await startChrome(path.join(tmp, 'chrome'));
  const results: any[] = [];
  for (const aspect of ['16:9', '9:16']) {
    for (const [scenes, per] of [[1, 5], [1, 12], [1, 40], [1, 120], [12, 10]] as const) {
      const dir = path.join(tmp, `p-${aspect.replace(':', 'x')}-${scenes}x${per}`);
      fs.mkdirSync(dir, { recursive: true });
      await server.rpc('create_or_open_storyboard', { title: `p${scenes}x${per}`, slug: `p-${aspect.replace(':', 'x')}-${scenes}x${per}`, projectDir: dir, aspect });
      const shots: any[] = [];
      for (let sc = 1; sc <= scenes; sc++)
        for (let i = 1; i <= per; i++)
          shots.push({ id: `S${sc}-${i}`, sceneId: `S${sc}`, sceneTitle: `Сцена ${sc}`, startSec: i * 3, endSec: i * 3 + 3, voiceLine: `Реплика ${sc}-${i}` });
      await server.rpc('upsert_shots', { projectDir: dir, shots, aspect });
      const page = await browser.open(`${server.origin}/__mb/board?project=${encodeURIComponent(dir)}`, 1440, 900);
      for (let i = 0; i < 100; i++) {
        if ((await page.evalJs<number>(`document.querySelectorAll('.mb-shot-card').length`)) >= shots.length) break;
        await sleep(100);
      }
      await page.evalJs(`document.querySelector('.mb-pill-btn[title^="Вписать"]').click()`);
      await sleep(400);
      const m = await page.evalJs<any>(`(() => {
        const strips = [...document.querySelectorAll('.mb-shots-strip')];
        const per = strips.map((st) => {
          const cards = [...st.querySelectorAll('.mb-shot-card')];
          const tops = [...new Set(cards.map((c) => Math.round(c.offsetTop)))];
          return { cards: cards.length, rows: tops.length, stripW: st.offsetWidth, h: Math.max(...cards.map((c) => c.offsetHeight)), w: cards[0]?.offsetWidth };
        });
        const world = document.querySelector('.mb-world');
        return { per: per.slice(0, 2), worldW: world.scrollWidth, worldH: world.scrollHeight, zoom: document.querySelector('.mb-pill-btn[title="Масштаб холста"] span').textContent };
      })()`);
      results.push({ aspect, scenes, per, ...m });
      await page.screenshot(path.join(out, `probe-${aspect.replace(':', 'x')}-${scenes}x${per}.png`));
      page.close();
    }
  }
  console.log(JSON.stringify(results, null, 1));
  browser.stop();
  await server.stop();
  process.exit(0);
})();
