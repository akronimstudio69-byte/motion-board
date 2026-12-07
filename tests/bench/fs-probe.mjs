// Подключается к серверу через `node --import`: считает синхронные вызовы fs.*Sync и (по желанию) замедляет каждый
// на MB_FS_DELAY_US микросекунд, моделируя медленный/сетевой диск. Счётчики пишутся в MB_FS_COUNT_FILE раз в 300 мс.
// Только для замеров (tests/bench), в сервер не входит.
import fs from 'node:fs';

const delayUs = Number(process.env.MB_FS_DELAY_US || 0);
const countFile = process.env.MB_FS_COUNT_FILE;
const realWrite = fs.writeFileSync;
const counts = { total: 0 };
const skip = new Set(['writeFileSync']);

for (const name of Object.keys(fs)) {
  if (!name.endsWith('Sync') || skip.has(name) || typeof fs[name] !== 'function') continue;
  const orig = fs[name];
  const wrapped = function (...args) {
    counts.total++;
    if (delayUs > 0) {
      const end = process.hrtime.bigint() + BigInt(delayUs) * 1000n;
      while (process.hrtime.bigint() < end);
    }
    return orig.apply(this, args);
  };
  try {
    fs[name] = wrapped;
  } catch {
    // свойство только для чтения
  }
}

if (countFile) {
  setInterval(() => {
    try {
      realWrite(countFile, JSON.stringify(counts));
    } catch {
      // ignore
    }
  }, 300).unref();
}
