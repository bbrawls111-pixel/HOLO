/*
 * Итог звонка в чате. Сообщение хранится обычным текстом («📞 Звонок · 1:23»), чтобы его понимали
 * и старые версии Holo, а новая показывает вместо текста карточку с SVG-иконкой.
 */

export interface CallInfo {
  kind: 'done' | 'missed' | 'declined';
  video: boolean;
  /** Длительность «м:сс» или «ч:мм:сс» — только у состоявшегося звонка. */
  duration: string | null;
}

const DONE_RE = /^📞\s*(Видеозвонок|Звонок)\s*·\s*(\d+:\d{2}(?::\d{2})?)\s*$/u;
const MISSED_RE = /^📞\s*Пропущенный\s+(видеозвонок|звонок)\s*$/iu;
const DECLINED_RE = /^📞\s*(Видеозвонок|Звонок)\s+отклонён\s*$/iu;

export function parseCallText(text: string | null | undefined): CallInfo | null {
  if (!text || !text.startsWith('📞')) return null;
  let m = DONE_RE.exec(text);
  if (m) return { kind: 'done', video: m[1] === 'Видеозвонок', duration: m[2] };
  m = MISSED_RE.exec(text);
  if (m) return { kind: 'missed', video: m[1].toLowerCase() === 'видеозвонок', duration: null };
  m = DECLINED_RE.exec(text);
  if (m) return { kind: 'declined', video: m[1] === 'Видеозвонок', duration: null };
  return null;
}

/** Текст итога звонка для чата (его пишет вызывающий). */
export function callText(info: CallInfo) {
  const what = info.video ? 'Видеозвонок' : 'Звонок';
  if (info.kind === 'done') return `📞 ${what} · ${info.duration}`;
  if (info.kind === 'declined') return `📞 ${what} отклонён`;
  return `📞 Пропущенный ${what.toLowerCase()}`;
}

/** Заголовок карточки с точки зрения читающего: mine — звонил я. */
export function callTitle(info: CallInfo, mine: boolean) {
  const what = info.video ? 'Видеозвонок' : 'Звонок';
  if (info.kind === 'done') return mine ? `Исходящий ${what.toLowerCase()}` : `Входящий ${what.toLowerCase()}`;
  if (info.kind === 'declined') return mine ? `${what} отклонён` : 'Вы отклонили звонок';
  return mine ? 'Нет ответа' : `Пропущенный ${what.toLowerCase()}`;
}

/** Строка для списка чатов и уведомлений — без смайликов. */
export function callPreview(text: string | null | undefined, mine: boolean) {
  const info = parseCallText(text);
  if (!info) return null;
  return info.duration ? `${callTitle(info, mine)} · ${info.duration}` : callTitle(info, mine);
}
