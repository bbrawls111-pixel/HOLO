import * as Y from 'yjs';
import { api } from './api';
import { eventBus } from './store';

/*
 * Онлайн-документ: совместное редактирование в реальном времени.
 *
 * Текст и название — Y.Text (Yjs, CRDT): правки двух людей сливаются без конфликтов, даже если
 * они печатают в одном месте одновременно. Каждая локальная правка — маленькое бинарное
 * обновление; пачками раз в 30 мс оно уходит по открытому WebSocket, сервер сохраняет его и
 * пересылает напарнику. Пока сервер не подтвердил (ack), правка считается неотправленной и
 * уходит повторно (WebSocket или HTTP) — повтор безвреден, Yjs применяет обновление один раз.
 */

const REMOTE = 'remote';
const BATCH_MS = 30;
const RETRY_AFTER_MS = 5_000;
const CURSOR_THROTTLE_MS = 120;
const CURSOR_HEARTBEAT_MS = 8_000;
const CURSOR_TTL_MS = 25_000;
const SNAPSHOT_MS = 2_000;
const COMPACT_OVER = 300;
const WS_MAX_B64 = 1_000_000;

export type SyncStatus = 'loading' | 'synced' | 'saving' | 'offline' | 'error';
export interface RemoteCursor {
  key: string;
  userId: number;
  anchor: number;
  head: number;
  /** Напарник печатал в последние ~1,5 с. */
  typing: boolean;
}
export type DocChange = { kind: 'text' | 'title'; remote: boolean } | { kind: 'status' | 'cursors' };

function toB64(u: Uint8Array) {
  let s = '';
  for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000));
  return btoa(s);
}
function fromB64(s: string) {
  const bin = atob(s);
  const u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  return u;
}

/** Заменить всё содержимое Y.Text на value минимальной правкой (общее начало и конец не трогаем). */
function applyDiff(ytext: Y.Text, value: string) {
  const old = ytext.toString();
  if (old === value) return;
  let start = 0;
  const max = Math.min(old.length, value.length);
  while (start < max && old.charCodeAt(start) === value.charCodeAt(start)) start++;
  let end = 0;
  while (end < max - start && old.charCodeAt(old.length - 1 - end) === value.charCodeAt(value.length - 1 - end)) end++;
  const del = old.length - start - end;
  const ins = value.slice(start, value.length - end);
  if (del) ytext.delete(start, del);
  if (ins) ytext.insert(start, ins);
}

type RawCursor = { by: number; a: unknown; h: unknown; at: number; typingAt: number };

export class OnlineDoc {
  readonly doc = new Y.Doc();
  readonly text = this.doc.getText('text');
  readonly title = this.doc.getText('title');
  readonly clientId = Math.random().toString(36).slice(2, 10);
  status: SyncStatus = 'loading';
  error = '';

  private batch: Uint8Array[] = [];
  private flushTimer: ReturnType<typeof setTimeout> | undefined;
  private pending = new Map<string, { u: Uint8Array; at: number; sending: boolean }>();
  private seq = 0;
  private loaded = false;
  private early: Uint8Array[] = []; // правки напарника, пришедшие во время первой загрузки
  private cursors = new Map<string, RawCursor>();
  private myCursor: { a: unknown; h: unknown } | null = null;
  private cursorTimer: ReturnType<typeof setTimeout> | undefined;
  private lastCursorSent = 0;
  private snapshotTimer: ReturnType<typeof setTimeout> | undefined;
  private listeners = new Set<(c: DocChange) => void>();
  private offs: (() => void)[] = [];
  private timers: ReturnType<typeof setInterval>[] = [];
  private disposed = false;

  constructor(readonly boardId: number) {
    this.doc.on('update', this.onDocUpdate);
    this.text.observe((e) => this.emit({ kind: 'text', remote: e.transaction.origin === REMOTE }));
    this.title.observe((e) => this.emit({ kind: 'title', remote: e.transaction.origin === REMOTE }));
    const on = (type: string, fn: (p: any) => void) => {
      const h = (e: Event) => fn((e as CustomEvent).detail.payload);
      eventBus.addEventListener(type, h);
      this.offs.push(() => eventBus.removeEventListener(type, h));
    };
    on('doc.update', (p) => this.onRemoteUpdate(p));
    on('doc.cursor', (p) => this.onRemoteCursor(p));
    on('doc.leave', (p) => {
      if (p.board === this.boardId && this.cursors.delete(p.c)) this.emit({ kind: 'cursors' });
    });
    this.offs.push(
      window.holo.on('holo:wsReply', (m: { type: string; cid: string; error?: string }) => this.onReply(m)),
      window.holo.on('holo:wsHello', () => void this.resync()),
      window.holo.on('holo:connection', ({ state }: { state: string }) => {
        if (state === 'offline') this.setStatus('offline');
      }),
    );
    this.timers.push(
      setInterval(() => this.retry(), 2_000),
      setInterval(() => {
        this.sendCursor(true);
        // Курсоры, от которых давно нет вестей, убираем.
        let changed = false;
        for (const [k, c] of this.cursors) if (Date.now() - c.at > CURSOR_TTL_MS && this.cursors.delete(k)) changed = true;
        if (changed) this.emit({ kind: 'cursors' });
      }, CURSOR_HEARTBEAT_MS),
    );
  }

  // ---------------------------------------------------------------- подписка
  subscribe(fn: (c: DocChange) => void) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  private emit(c: DocChange) {
    for (const l of this.listeners) l(c);
  }
  private setStatus(s: SyncStatus, error = '') {
    if (this.status === s && this.error === error) return;
    this.status = s;
    this.error = error;
    this.emit({ kind: 'status' });
  }
  private settle() {
    if (this.status === 'error' || !this.loaded) return;
    this.setStatus(this.pending.size || this.batch.length ? 'saving' : 'synced');
  }

  // ---------------------------------------------------------------- загрузка
  async load() {
    try {
      const r = await api<{ updates: string[]; lastId: number }>('GET', `/api/boards/${this.boardId}/doc`);
      if (this.disposed) return;
      const all = [...r.updates.map(fromB64), ...this.early.splice(0)];
      if (all.length) Y.applyUpdate(this.doc, Y.mergeUpdates(all), REMOTE);
      this.loaded = true;
      this.settle();
      // Много мелких правок — сжимаем историю в одно состояние (загрузка станет быстрее).
      if (r.updates.length > COMPACT_OVER) void this.compact(r.lastId);
    } catch (e) {
      this.setStatus('error', (e as Error).message);
    }
  }

  /** Перечитать состояние с сервера (после переподключения) и дослать неподтверждённые правки. */
  private async resync() {
    if (this.disposed || !this.loaded) return;
    await this.load();
    for (const [cid, p] of this.pending) void this.send(cid, p.u);
  }

  private async compact(upto: number) {
    try {
      await api('POST', `/api/boards/${this.boardId}/doc/compact`, { state: toB64(Y.encodeStateAsUpdate(this.doc)), upto });
    } catch {
      /* не критично: попробуем при следующем открытии */
    }
  }

  // ---------------------------------------------------------------- свои правки
  /** Новое значение текста (из textarea) → минимальная правка Y.Text. */
  setText(value: string) {
    this.doc.transact(() => applyDiff(this.text, value), 'local');
  }
  setTitle(value: string) {
    this.doc.transact(() => applyDiff(this.title, value), 'local');
  }
  /** Заменить диапазон текста (вставка от Mono AI и т.п.). */
  replaceRange(start: number, end: number, piece: string) {
    this.doc.transact(() => {
      const len = this.text.length;
      const s = Math.max(0, Math.min(start, len));
      const e = Math.max(s, Math.min(end, len));
      if (e > s) this.text.delete(s, e - s);
      if (piece) this.text.insert(s, piece);
    }, 'local');
  }

  private onDocUpdate = (u: Uint8Array, origin: unknown) => {
    if (origin === REMOTE || this.disposed) return;
    this.batch.push(u);
    this.settle();
    this.flushTimer ??= setTimeout(() => this.flush(), BATCH_MS);
    clearTimeout(this.snapshotTimer);
    this.snapshotTimer = setTimeout(() => this.sendSnapshot(), SNAPSHOT_MS);
  };

  private flush() {
    this.flushTimer = undefined;
    if (!this.batch.length) return;
    const u = this.batch.length === 1 ? this.batch[0] : Y.mergeUpdates(this.batch);
    this.batch = [];
    const cid = `${this.clientId}-${++this.seq}`;
    this.pending.set(cid, { u, at: Date.now(), sending: false });
    void this.send(cid, u);
  }

  private async send(cid: string, u: Uint8Array) {
    const p = this.pending.get(cid);
    if (!p || p.sending) return;
    p.sending = true;
    p.at = Date.now();
    try {
      const b64 = toB64(u);
      const viaWs =
        b64.length <= WS_MAX_B64 && (await window.holo.wsSend({ t: 'doc.update', board: this.boardId, u: b64, cid, c: this.clientId }));
      if (!viaWs) {
        // Сокета нет (или правка огромная) — запасной путь, подтверждение в ответе.
        await api('POST', `/api/boards/${this.boardId}/doc/update`, { u: b64, c: this.clientId });
        this.pending.delete(cid);
      }
    } catch (e) {
      if (this.status !== 'offline') this.setStatus('offline', (e as Error).message);
    } finally {
      p.sending = false;
      this.settle();
    }
  }

  private onReply(m: { type: string; cid: string; error?: string }) {
    if (!m.cid?.startsWith(this.clientId + '-')) return;
    if (m.type === 'ack') this.pending.delete(m.cid);
    else {
      this.pending.delete(m.cid);
      this.setStatus('error', m.error || 'Сервер не принял правку');
    }
    this.settle();
  }

  /** Правки без подтверждения дольше RETRY_AFTER_MS — отправляем ещё раз. */
  private retry() {
    for (const [cid, p] of this.pending) if (!p.sending && Date.now() - p.at > RETRY_AFTER_MS) void this.send(cid, p.u);
  }

  private sendSnapshot() {
    if (this.disposed) return;
    void window.holo.wsSend({
      t: 'doc.snapshot',
      board: this.boardId,
      title: this.title.toString(),
      text: this.text.toString(),
    });
  }

  /** Есть неотправленные правки (не закрываем документ, пока они не дошли). */
  get dirty() {
    return this.batch.length > 0 || this.pending.size > 0;
  }

  // ---------------------------------------------------------------- правки напарника
  private onRemoteUpdate(p: { board: number; u?: string; c: string; by: number; sync?: boolean }) {
    if (p.board !== this.boardId || p.c === this.clientId) return;
    // Пришло во время загрузки: в ответе сервера этой правки может ещё не быть — применим после.
    if (!this.loaded) {
      if (p.u && !p.sync) this.early.push(fromB64(p.u));
      return;
    }
    const c = this.cursors.get(p.c);
    if (c) c.typingAt = Date.now();
    if (p.sync || !p.u) void this.load();
    else Y.applyUpdate(this.doc, fromB64(p.u), REMOTE);
    if (c) this.emit({ kind: 'cursors' });
  }

  // ---------------------------------------------------------------- курсоры
  /** Относительная позиция переживает чужие правки: после них её можно перевести обратно в индекс. */
  relative(index: number) {
    return Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(this.text, index));
  }
  absolute(rel: unknown): number | null {
    if (!rel) return null;
    try {
      return Y.createAbsolutePositionFromRelativePosition(Y.createRelativePositionFromJSON(rel), this.doc)?.index ?? null;
    } catch {
      return null;
    }
  }

  /** Своё выделение — напарнику (не чаще CURSOR_THROTTLE_MS). */
  setSelection(start: number, end: number) {
    this.myCursor = { a: this.relative(start), h: this.relative(end) };
    const wait = CURSOR_THROTTLE_MS - (Date.now() - this.lastCursorSent);
    clearTimeout(this.cursorTimer);
    if (wait <= 0) this.sendCursor();
    else this.cursorTimer = setTimeout(() => this.sendCursor(), wait);
  }
  private sendCursor(heartbeat = false) {
    if (!this.myCursor || this.disposed) return;
    if (heartbeat && Date.now() - this.lastCursorSent < CURSOR_HEARTBEAT_MS - 500) return;
    this.lastCursorSent = Date.now();
    void window.holo.wsSend({ t: 'doc.cursor', board: this.boardId, c: this.clientId, a: this.myCursor.a, h: this.myCursor.h });
  }
  private onRemoteCursor(p: { board: number; c: string; by: number; a: unknown; h: unknown }) {
    if (p.board !== this.boardId || p.c === this.clientId) return;
    const prev = this.cursors.get(p.c);
    this.cursors.set(p.c, { by: p.by, a: p.a, h: p.h, at: Date.now(), typingAt: prev?.typingAt ?? 0 });
    this.emit({ kind: 'cursors' });
  }
  remoteCursors(): RemoteCursor[] {
    const out: RemoteCursor[] = [];
    for (const [key, c] of this.cursors) {
      const head = this.absolute(c.h);
      if (head === null) continue;
      out.push({ key, userId: c.by, head, anchor: this.absolute(c.a) ?? head, typing: Date.now() - c.typingAt < 1_500 });
    }
    return out;
  }

  // ---------------------------------------------------------------- закрытие
  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    clearTimeout(this.flushTimer);
    clearTimeout(this.cursorTimer);
    clearTimeout(this.snapshotTimer);
    this.timers.forEach(clearInterval);
    this.offs.forEach((off) => off());
    void window.holo.wsSend({ t: 'doc.leave', board: this.boardId, c: this.clientId });
    this.doc.destroy();
  }

  /** Закрыть, дождавшись отправки правок (не дольше минуты). */
  closeWhenSent() {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flush();
    }
    this.sendSnapshot();
    const started = Date.now();
    const tick = () => {
      if (!this.dirty || Date.now() - started > 60_000) this.dispose();
      else setTimeout(tick, 500);
    };
    tick();
  }
}

// ---------------------------------------------------------------- общий экземпляр на документ
// Один OnlineDoc на документ: повторное открытие (и двойной эффект React в разработке) не плодит
// копии, а закрытие ждёт, пока все правки дойдут до сервера.
const open = new Map<number, { doc: OnlineDoc; refs: number; closeTimer?: ReturnType<typeof setTimeout> }>();

export function acquireOnlineDoc(boardId: number) {
  let e = open.get(boardId);
  if (!e) {
    e = { doc: new OnlineDoc(boardId), refs: 0 };
    open.set(boardId, e);
    void e.doc.load();
  }
  clearTimeout(e.closeTimer);
  e.refs++;
  return e.doc;
}

export function releaseOnlineDoc(doc: OnlineDoc) {
  const e = open.get(doc.boardId);
  if (!e || e.doc !== doc) return;
  e.refs--;
  if (e.refs > 0) return;
  e.closeTimer = setTimeout(() => {
    if (e.refs > 0) return;
    open.delete(doc.boardId);
    doc.closeWhenSent();
  }, 3_000);
}

/** Начальное состояние Yjs для документа, который делаем онлайн (текущий текст и название). */
export function initialState(title: string, text: string) {
  const d = new Y.Doc();
  d.getText('title').insert(0, title);
  d.getText('text').insert(0, text);
  const s = toB64(Y.encodeStateAsUpdate(d));
  d.destroy();
  return s;
}
