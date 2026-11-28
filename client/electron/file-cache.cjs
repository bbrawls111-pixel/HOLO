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

const CONTENT_RE = /^\/api\/files\/(\d+)\/content\?version=(\d+)$/;
const LIMIT_BYTES = 2 * 1024 ** 3; // 2 ГБ
const STALL_MS = 45_000;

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

  async function download(p, id, ver) {
    const ctrl = new AbortController();
    let stallTimer = null;
    const stall = () => {
      clearTimeout(stallTimer);
      stallTimer = setTimeout(() => ctrl.abort(new Error('stall')), STALL_MS);
    };
    stall();
    try {
      const res = await rawRequest('GET', p, { timeout: 60 * 60 * 1000, signal: ctrl.signal });
      if (!res.ok) return await readResult(res);
      const total = Number(res.headers.get('content-length')) || 0;
      const mime = res.headers.get('content-type') || 'application/octet-stream';
      const chunks = [];
      let loaded = 0;
      let lastSent = 0;
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        stall();
        chunks.push(value);
        loaded += value.byteLength;
        if (Date.now() - lastSent > 200) {
          lastSent = Date.now();
          send('holo:fileProgress', { path: p, loaded, total });
        }
      }
      if (total && loaded < total) throw new Error('Сервер оборвал загрузку файла — попробуйте ещё раз');
      send('holo:fileProgress', { path: p, loaded, total: total || loaded, done: true });
      const data = Buffer.concat(chunks, loaded);
      if (id) {
        try {
          await fs.promises.mkdir(dir(), { recursive: true });
          const f = fileOf(id, ver);
          await fs.promises.writeFile(f + '.part', data);
          await fs.promises.writeFile(f + '.mime', mime);
          await fs.promises.rename(f + '.part', f);
          trim();
        } catch {
          /* без кэша тоже работает */
        }
      }
      return { ok: true, mime, data: new Uint8Array(data.buffer, data.byteOffset, data.byteLength) };
    } catch (err) {
      if (ctrl.signal.aborted && String(ctrl.signal.reason?.message) === 'stall')
        return { ok: false, status: 0, error: 'Сервер перестал отдавать файл (45 с без данных) — попробуйте открыть ещё раз' };
      return { ok: false, status: 0, error: err?.message?.startsWith('Сервер') ? err.message : networkError(err) };
    } finally {
      clearTimeout(stallTimer);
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

  return { fetchBinary, seed };
}

module.exports = { createFileCache };
