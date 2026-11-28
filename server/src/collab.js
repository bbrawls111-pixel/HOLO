import { one, q, tx } from './db.js';
import { HttpError } from './http.js';
import { emitEphemeral } from './realtime.js';

/*
 * Онлайн-документы: совместное редактирование в реальном времени.
 *
 * Документ на клиенте — Yjs (CRDT). Каждая правка — маленькое бинарное обновление; сервер его
 * сохраняет (doc_updates) и сразу рассылает напарнику через уже открытый WebSocket. Сливают
 * обновления клиенты, поэтому одновременная печать не даёт конфликтов, а повторная доставка
 * безвредна (Yjs применяет обновление один раз).
 *
 * Правки и курсоры идут по WebSocket, а не HTTP: сообщения в открытом сокете не тратят лимит
 * операций и доходят быстрее. HTTP остаётся для загрузки документа и как запасной путь.
 */

// NOTIFY ограничен 8000 байт: правку крупнее рассылаем как «перечитайте документ».
const NOTIFY_MAX_B64 = 6000;
const MAX_UPDATE_BYTES = 4 * 1024 * 1024;
const MAX_SNAPSHOT_CHARS = 800_000;

/** Онлайн-документ, доступный обоим участникам (иначе 404). */
export async function requireOnlineDoc(id) {
  const row = await one('SELECT * FROM boards WHERE id = ? AND NOT deleted', id);
  if (!row || !row.online || row.owner_id !== null) throw new HttpError(404, 'Онлайн-документ не найден');
  return row;
}

/** Сохранить правку и разослать её всем подключённым клиентам. */
export async function saveUpdate(boardId, userId, bytes, clientId) {
  if (!bytes?.length) throw new HttpError(400, 'Пустая правка');
  if (bytes.length > MAX_UPDATE_BYTES) throw new HttpError(413, 'Слишком большая правка');
  await q('INSERT INTO doc_updates (board_id, data, user_id, created_at) VALUES (?, ?, ?, ?)', boardId, bytes, userId, Date.now());
  const u = Buffer.from(bytes).toString('base64');
  const c = String(clientId || '').slice(0, 64);
  await emitEphemeral(
    'doc.update',
    u.length <= NOTIFY_MAX_B64 ? { board: boardId, u, c, by: userId } : { board: boardId, sync: true, c, by: userId },
  );
}

/** Текстовый снимок документа — для списка, поиска и счётчика слов. Редактор присылает его сам. */
export async function saveSnapshot(boardId, userId, title, text) {
  const t = typeof title === 'string' ? title.trim().slice(0, 200) || 'Без названия' : null;
  const data = JSON.stringify({ text: String(text ?? '').slice(0, MAX_SNAPSHOT_CHARS) });
  const row = await one(
    `UPDATE boards SET title = COALESCE(?, title), data = ?, version = version + 1, updated_by = ?, updated_at = ?
     WHERE id = ? AND online AND NOT deleted RETURNING id, title, version, updated_by, updated_at`,
    t, data, userId, Date.now(), boardId,
  );
  if (row) {
    await emitEphemeral('board.patch', {
      id: row.id, title: row.title, version: row.version, updatedBy: row.updated_by, updatedAt: row.updated_at,
    });
  }
}

/** Все правки документа — клиент сольёт их в одно состояние. */
export async function loadUpdates(boardId) {
  const rows = await q('SELECT id, data FROM doc_updates WHERE board_id = ? ORDER BY id', boardId);
  return {
    updates: rows.map((r) => Buffer.from(r.data).toString('base64')),
    lastId: rows.length ? rows[rows.length - 1].id : 0,
  };
}

/**
 * Сжатие истории: клиент прислал слитое состояние, в котором уже есть все правки до upto.
 * Правки новее upto не трогаем — слияние Yjs не зависит от порядка.
 */
export async function compact(boardId, userId, stateBytes, upto) {
  if (!stateBytes?.length) throw new HttpError(400, 'Пустое состояние');
  return tx(async (t) => {
    const del = await t.q('DELETE FROM doc_updates WHERE board_id = ? AND id <= ? RETURNING id', boardId, upto);
    await t.q('INSERT INTO doc_updates (board_id, data, user_id, created_at) VALUES (?, ?, ?, ?)', boardId, stateBytes, userId, Date.now());
    return { removed: del.length };
  });
}

// ---------------------------------------------------------------- сообщения из WebSocket
const ACCESS_TTL = 60_000;
const access = new WeakMap(); // client → Map(boardId → проверено до)

async function checkAccess(client, boardId) {
  let map = access.get(client);
  if (!map) access.set(client, (map = new Map()));
  if ((map.get(boardId) ?? 0) > Date.now()) return;
  await requireOnlineDoc(boardId);
  map.set(boardId, Date.now() + ACCESS_TTL);
}

const smallJson = (v) => (v && JSON.stringify(v).length <= 600 ? v : null);

/** Сообщение клиента в сокете: { t, board, … }. Ответ — ack/nack на правки. */
export async function handleClientMessage(client, raw) {
  let msg;
  try {
    msg = JSON.parse(raw);
  } catch {
    return;
  }
  const reply = (o) => {
    if (client.ws.readyState === 1) client.ws.send(JSON.stringify(o));
  };
  try {
    const board = Number(msg.board);
    if (!Number.isInteger(board) || board <= 0) throw new HttpError(400, 'Нет документа');
    await checkAccess(client, board);
    const c = String(msg.c || '').slice(0, 64);
    switch (msg.t) {
      case 'doc.update':
        await saveUpdate(board, client.userId, Buffer.from(String(msg.u || ''), 'base64'), c);
        reply({ type: 'ack', cid: msg.cid });
        break;
      case 'doc.cursor':
        await emitEphemeral('doc.cursor', { board, c, by: client.userId, a: smallJson(msg.a), h: smallJson(msg.h) });
        break;
      case 'doc.leave':
        await emitEphemeral('doc.leave', { board, c, by: client.userId });
        break;
      case 'doc.snapshot':
        await saveSnapshot(board, client.userId, msg.title, msg.text);
        break;
      default:
        throw new HttpError(400, 'Неизвестное сообщение');
    }
  } catch (err) {
    if (!(err instanceof HttpError)) console.error('[ws message]', err);
    if (msg.cid) reply({ type: 'nack', cid: msg.cid, error: err.message });
  }
}
