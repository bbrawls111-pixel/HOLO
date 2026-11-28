import { one, q, tx } from '../db.js';
import { config } from '../config.js';
import { HttpError, readJson, requireInt, requireString } from '../http.js';
import { emit, emitEphemeral } from '../realtime.js';
import { boardDto } from '../dto.js';
import { compact, loadUpdates, requireOnlineDoc, saveUpdate } from '../collab.js';

// Состояние большого онлайн-документа в base64 может быть больше обычного лимита JSON.
const DOC_JSON_LIMIT = 8 * 1024 * 1024;

/*
 * «Доски» — графики, деревья и документы. Данные — JSON.
 *  - Общие доски видят оба участника, изменения рассылаются событиями.
 *  - Личные документы (owner_id) видит только автор; события по ним не рассылаются.
 *  - Защита от затирания: клиент присылает baseVersion; если доску уже изменили — 409.
 */
const KINDS = ['chart', 'tree', 'doc'];
const MAX_DATA = 900 * 1024;

const visible = async (id, userId) => {
  const row = await one('SELECT * FROM boards WHERE id = ? AND NOT deleted', id);
  if (!row || (row.owner_id !== null && row.owner_id !== userId)) throw new HttpError(404, 'Не найдено');
  return row;
};

const serialize = (data) => {
  const json = JSON.stringify(data ?? {});
  if (json.length > MAX_DATA) throw new HttpError(413, 'Слишком много данных');
  return json;
};

export async function listBoards(userId) {
  return (await q('SELECT * FROM boards WHERE NOT deleted AND (owner_id IS NULL OR owner_id = ?) ORDER BY updated_at DESC', userId)).map(
    (r) => boardDto(r),
  );
}

export default function register(router) {
  router.get('/api/boards', async ({ user }) => listBoards(user.id));

  router.post('/api/boards', async ({ req, user }) => {
    const body = await readJson(req, config.maxJsonBytes);
    const kind = String(body.kind);
    if (!KINDS.includes(kind)) throw new HttpError(400, 'Неизвестный тип');
    const title = requireString(body.title, 'title', { max: 200 });
    const isPrivate = kind === 'doc' && body.private !== false;
    const now = Date.now();
    const row = await one(
      `INSERT INTO boards (kind, title, data, owner_id, created_by, created_at, updated_by, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
      kind, title, serialize(body.data), isPrivate ? user.id : null, user.id, now, user.id, now,
    );
    const board = boardDto(row);
    if (!board.private) await emit('board.created', { board }, user.id);
    return board;
  });

  router.get('/api/boards/:id', async ({ params, user }) => boardDto(await visible(requireInt(params.id, 'id'), user.id)));

  router.patch('/api/boards/:id', async ({ req, params, user }) => {
    const body = await readJson(req, config.maxJsonBytes);
    const id = requireInt(params.id, 'id');
    const cur = await visible(id, user.id);
    // Текст онлайн-документа живёт в правках (doc_updates). Старый клиент, не знающий о них,
    // перезаписал бы общий документ своим снимком.
    if (cur.online && body.data !== undefined) throw new HttpError(409, 'Это онлайн-документ — обновите Holo, чтобы его редактировать');
    const baseVersion = Number(body.baseVersion);
    if (baseVersion && baseVersion !== cur.version) {
      throw new HttpError(409, 'Документ уже изменил другой участник — загружена свежая версия');
    }
    const title = body.title !== undefined ? requireString(body.title, 'title', { max: 200 }) : cur.title;
    const data = body.data !== undefined ? serialize(body.data) : cur.data;
    // Личный документ можно сделать общим (обратно — нельзя).
    const makeShared = body.shared === true && cur.owner_id !== null;
    const row = await one(
      `UPDATE boards SET title = ?, data = ?, owner_id = ?, version = version + 1, updated_by = ?, updated_at = ?
       WHERE id = ? AND version = ? RETURNING *`,
      title, data, makeShared ? null : cur.owner_id, user.id, Date.now(), id, cur.version,
    );
    if (!row) throw new HttpError(409, 'Документ уже изменил другой участник — загружена свежая версия');
    const board = boardDto(row);
    if (!board.private) await emit(makeShared ? 'board.created' : 'board.updated', { board }, user.id);
    return board;
  });

  // ---------------------------------------------------------------- онлайн-документы
  // Сделать документ онлайн и пригласить напарника. state — начальное состояние Yjs
  // (текущий текст), его готовит клиент. Повторный вызов — просто новое приглашение.
  router.post('/api/boards/:id/online', async ({ req, params, user }) => {
    const body = await readJson(req, DOC_JSON_LIMIT);
    const id = requireInt(params.id, 'id');
    const cur = await visible(id, user.id);
    if (cur.kind !== 'doc') throw new HttpError(400, 'Онлайн можно сделать только документ');
    const partner = await one('SELECT id FROM users WHERE id <> ? ORDER BY id LIMIT 1', user.id);
    const state = typeof body.state === 'string' && body.state ? Buffer.from(body.state, 'base64') : null;
    const now = Date.now();
    const row = await tx(async (t) => {
      const r = await t.one(
        `UPDATE boards SET online = TRUE, owner_id = NULL, invite_to = ?, invited_by = ?, version = version + 1,
         updated_by = ?, updated_at = ? WHERE id = ? RETURNING *`,
        partner?.id ?? null, user.id, user.id, now, id,
      );
      const has = await t.one('SELECT 1 AS x FROM doc_updates WHERE board_id = ? LIMIT 1', id);
      if (!has && state?.length) {
        await t.q('INSERT INTO doc_updates (board_id, data, user_id, created_at) VALUES (?, ?, ?, ?)', id, state, user.id, now);
      }
      return r;
    });
    const board = boardDto(row);
    // Для напарника личный документ появляется впервые — для него это «создан».
    await emit(cur.owner_id === null ? 'board.updated' : 'board.created', { board }, user.id);
    if (partner) await emit('doc.invite', { boardId: id, title: board.title, from: user.id, to: partner.id }, user.id);
    return board;
  });

  // Приглашённый открыл документ — приглашение больше не висит.
  router.post('/api/boards/:id/join', async ({ params, user }) => {
    const id = requireInt(params.id, 'id');
    const row = await one('UPDATE boards SET invite_to = NULL WHERE id = ? AND invite_to = ? RETURNING *', id, user.id);
    if (row) await emitEphemeral('board.patch', { id, inviteTo: null });
    return row ? boardDto(row) : boardDto(await visible(id, user.id));
  });

  router.get('/api/boards/:id/doc', async ({ params }) => {
    const id = requireInt(params.id, 'id');
    await requireOnlineDoc(id);
    return loadUpdates(id);
  });

  // Запасной путь для правки, если WebSocket сейчас недоступен.
  router.post('/api/boards/:id/doc/update', async ({ req, params, user }) => {
    const body = await readJson(req, DOC_JSON_LIMIT);
    const id = requireInt(params.id, 'id');
    await requireOnlineDoc(id);
    await saveUpdate(id, user.id, Buffer.from(String(body.u || ''), 'base64'), body.c);
    return { ok: true };
  });

  router.post('/api/boards/:id/doc/compact', async ({ req, params, user }) => {
    const body = await readJson(req, DOC_JSON_LIMIT);
    const id = requireInt(params.id, 'id');
    await requireOnlineDoc(id);
    const upto = Number(body.upto);
    if (!Number.isInteger(upto) || upto <= 0) throw new HttpError(400, 'Некорректное поле «upto»');
    return compact(id, user.id, Buffer.from(String(body.state || ''), 'base64'), upto);
  });

  router.delete('/api/boards/:id', async ({ params, user }) => {
    const cur = await visible(requireInt(params.id, 'id'), user.id);
    await q('UPDATE boards SET deleted = TRUE, deleted_at = ?, deleted_by = ? WHERE id = ?', Date.now(), user.id, cur.id);
    if (cur.owner_id === null) await emit('board.deleted', { id: cur.id, kind: cur.kind, title: cur.title }, user.id);
    return { ok: true };
  });
}
