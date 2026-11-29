'use strict';
/*
 * Кэш содержимого файлов на диске. Версия файла на сервере не меняется, поэтому скачанное однажды
 * (модели, картинки, звук) больше не качается заново: раньше каждое открытие 3D-модели тянуло
 * её целиком через функцию сервера — для моделей на сотню мегабайт это минуты.
 *  - один файл одновременно качается один раз (просмотр и превью ждут одну загрузку);
 *  - прогресс уходит в окно (holo:fileProgress), чтобы вместо вечного спиннера были проценты;
 *  - если сервер перестал отдавать данные дольше STALL_MS, загрузка обрывается с понятной ошибкой;
 *  - кэш не больше LIMIT_BYTES: старые файлы вытесняются.
 */
const fs = require('node:fs');
const path = require('node:path');
const { once } = require('node:events');

const CONTENT_RE = /^\/api\/files\/(\d+)\/content\?version=(\d+)$/;
const LIMIT_BYTES = 2 * 1024 ** 3; // 2 ГБ
const STALL_MS = 45_000;
const MAX_ATTEMPTS = 8;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function createFileCache({ app, rawRequest, readResult, networkError, send }) {
  const dir = () => path.join(app.getPath('userData'), 'file-cache');
  const fileOf = (id, ver) => path.join(dir(), `${id}-v${ver}`);
  const inflight = new Map();

  async function readCached(id, ver) {
    const f = fileOf(id, ver);
    try {
      const data = await fs.promises.readFile(f);
      const mime = await fs.promises.readFile(f + '.mime', 'utf8').catch(() => 'application/octet-stream');
      const now = new Date();
      fs.promises.utimes(f, now, now).catch(() => {}); // отметка «недавно открывали» — для вытеснения
      return { ok: true, mime, data: new Uint8Array(data.buffer, data.byteOffset, data.byteLength), cached: true };
    } catch {
      return null;
    }
  }

  async function trim() {
    try {
      const names = (await fs.promises.readdir(dir())).filter((n) => /^\d+-v\d+$/.test(n));
      const files = await Promise.all(
        names.map(async (n) => {
          const st = await fs.promises.stat(path.join(dir(), n));
          return { n, size: st.size, at: st.mtimeMs };
        }),
      );
      let total = files.reduce((s, f) => s + f.size, 0);
      for (const f of files.sort((a, b) => a.at - b.at)) {
        if (total <= LIMIT_BYTES) break;
        await fs.promises.rm(path.join(dir(), f.n), { force: true });
        await fs.promises.rm(path.join(dir(), f.n + '.mime'), { force: true });
        total -= f.size;
      }
    } catch {
      /* не критично */
    }
  }

  /**
   * Скачать с докачкой. Функция сервера на Vercel живёт не дольше 5 минут: большой файл на медленном
   * интернете обрывается на середине. Тогда просим продолжение с последнего полученного байта
   * (Range) — и так до MAX_ATTEMPTS раз. Итог сверяем с размером, который назвал сервер: обрезанный
   * файл (битый установщик!) больше не сохраняется как целый.
   * sink — куда складывать байты: reset() (начать заново), write(chunk), а мы сообщаем прогресс.
   */
  async function fetchResumable(p, sink) {
    let loaded = 0;
    let total = 0;
    let mime = 'application/octet-stream';
    let lastSent = 0;
    let lastError = null;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      if (attempt) await sleep(Math.min(5_000, 700 * attempt));
      const ctrl = new AbortController();
      let stallTimer = null;
      const stall = () => {
        clearTimeout(stallTimer);
        stallTimer = setTimeout(() => ctrl.abort(new Error('stall')), STALL_MS);
      };
      stall();
      try {
        const res = await rawRequest('GET', p, {
          timeout: 60 * 60 * 1000,
          signal: ctrl.signal,
          headers: loaded ? { Range: `bytes=${loaded}-` } : {},
        });
        if (res.status === 416 && total && loaded >= total) break;
        if (!res.ok) return await readResult(res); // 404, 401 и т.п. — повтор не поможет
        if (loaded && res.status !== 206) {
          // Сервер не умеет продолжать (старая версия) — начинаем сначала.
          loaded = 0;
          await sink.reset();
        }
        mime = res.headers.get('content-type') || mime;
        const range = /\/(\d+)\s*$/.exec(res.headers.get('content-range') || '');
        total = range ? Number(range[1]) : loaded + (Number(res.headers.get('content-length')) || 0);
        const reader = res.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          stall();
          await sink.write(value);
          loaded += value.byteLength;
          if (Date.now() - lastSent > 200) {
            lastSent = Date.now();
            send('holo:fileProgress', { path: p, loaded, total });
          }
        }
      } catch (err) {
        lastError = ctrl.signal.aborted && String(ctrl.signal.reason?.message) === 'stall' ? new Error('stall') : err;
      } finally {
        clearTimeout(stallTimer);
      }
      if (total && loaded >= total) break;
    }
    if (!total || loaded !== total) {
      const got = total ? ` (получено ${(loaded / 1048576).toFixed(1)} из ${(total / 1048576).toFixed(1)} МБ)` : '';
      const why = lastError?.message === 'stall' ? 'сервер перестал отдавать данные' : 'связь обрывалась';
      return { ok: false, status: 0, error: `Файл не скачался целиком: ${why}${got}. Попробуйте ещё раз.`, cause: lastError ? networkError(lastError) : '' };
    }
    send('holo:fileProgress', { path: p, loaded, total, done: true });
    return { ok: true, mime, size: loaded };
  }

  async function download(p, id, ver) {
    let chunks = [];
    const r = await fetchResumable(p, {
      reset: () => void (chunks = []),
      write: (chunk) => void chunks.push(chunk),
    });
    if (!r.ok) return r;
    const data = Buffer.concat(chunks, r.size);
    if (id) {
      try {
        await fs.promises.mkdir(dir(), { recursive: true });
        const f = fileOf(id, ver);
        await fs.promises.writeFile(f + '.part', data);
        await fs.promises.writeFile(f + '.mime', r.mime);
        await fs.promises.rename(f + '.part', f);
        trim();
      } catch {
        /* без кэша тоже работает */
      }
    }
    return { ok: true, mime: r.mime, data: new Uint8Array(data.buffer, data.byteOffset, data.byteLength) };
  }

  /** Скачать в файл на диске (кнопка «Скачать»): с докачкой, целиком или ошибка — никаких обрезков. */
  async function downloadToFile(p, dest) {
    const part = dest + '.part';
    let out = null;
    let outError = null;
    const open = async (flags) => {
      if (out) await new Promise((r) => out.end(r));
      outError = null;
      out = fs.createWriteStream(part, { flags });
      out.on('error', (e) => (outError = e));
      await once(out, 'open');
    };
    try {
      await open('w');
      const r = await fetchResumable(p, {
        reset: () => open('w'),
        write: async (chunk) => {
          if (outError) throw outError;
          if (!out.write(chunk)) await once(out, 'drain');
        },
      });
      await new Promise((resolve) => out.end(resolve));
      out = null;
      if (!r.ok) {
        await fs.promises.rm(part, { force: true });
        return r;
      }
      await fs.promises.rm(dest, { force: true });
      await fs.promises.rename(part, dest);
      return { ok: true, path: dest, size: r.size };
    } catch (err) {
      if (out) out.destroy();
      await fs.promises.rm(part, { force: true }).catch(() => {});
      return { ok: false, status: 0, error: networkError(err) };
    }
  }

  /** Содержимое по пути API: из кэша, из уже идущей загрузки или новой загрузкой. */
  async function fetchBinary(p) {
    const m = CONTENT_RE.exec(p);
    const id = m ? Number(m[1]) : 0;
    const ver = m ? Number(m[2]) : 0;
    if (id) {
      const hit = await readCached(id, ver);
      if (hit) return hit;
    }
    let job = inflight.get(p);
    if (!job) {
      job = download(p, id, ver).finally(() => inflight.delete(p));
      inflight.set(p, job);
    }
    return job;
  }

  /** Свой только что загруженный файл кладём в кэш сразу — он откроется без скачивания. */
  async function seed(id, ver, { localPath, data, mime }) {
    if (!id || !ver) return;
    try {
      await fs.promises.mkdir(dir(), { recursive: true });
      const f = fileOf(id, ver);
      if (localPath) await fs.promises.copyFile(localPath, f + '.part');
      else await fs.promises.writeFile(f + '.part', Buffer.from(data));
      if (mime) await fs.promises.writeFile(f + '.mime', mime);
      await fs.promises.rename(f + '.part', f);
      trim();
    } catch {
      /* не критично */
    }
  }

  return { fetchBinary, seed, downloadToFile };
}

module.exports = { createFileCache };
