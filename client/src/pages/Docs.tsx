import { FileText, Loader2, Lock, Radio, Trash2, Users, UsersRound } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { api } from '../api';
import { createBoard, deleteBoard, STATUS_TEXT, useBoardEditor } from '../boards';
import { acquireOnlineDoc, initialState, releaseOnlineDoc, type DocChange, type OnlineDoc, type RemoteCursor, type SyncStatus } from '../collab';
import { Avatar } from '../components/Avatar';
import { BoardList } from '../components/BoardList';
import { MonoAiButton } from '../components/MonoAi';
import { RemoteCarets, userColor } from '../components/RemoteCarets';
import { confirmAction, toast, upsertBoard, useStore } from '../store';
import type { Board, DocData, User } from '../types';
import { cx, formatDateTime } from '../util';
import styles from './Editors.module.css';

const usePartner = () => {
  const me = useStore((s) => s.me)!;
  const users = useStore((s) => s.users);
  return Object.values(users).find((u) => u.id !== me.id);
};

const countWords = (t: string) => (t.trim() ? t.trim().split(/\s+/).length : 0);

/** Сделать документ онлайн и пригласить напарника. Начальное состояние — текущие название и текст. */
async function makeOnline(boardId: number, title: string, text: string, partner?: User) {
  const b = await api<Board>('POST', `/api/boards/${boardId}/online`, { state: initialState(title, text) });
  upsertBoard(b);
  toast(partner ? `Приглашение отправлено — ${partner.nickname} увидит документ в «Документах»` : 'Документ стал онлайн', 'info');
  return b;
}

export function Docs() {
  const me = useStore((s) => s.me)!;
  const openId = useStore((s) => s.openBoard.doc);
  const board = useStore((s) => (openId ? s.boards[openId] : undefined)) as Board<DocData> | undefined;
  const partner = usePartner();

  const create = async () => {
    try {
      await createBoard<DocData>('doc', 'Новый документ', { text: '' }, true);
    } catch (e) {
      toast((e as Error).message);
    }
  };

  // Новый онлайн-документ: создаётся и сразу уходит приглашением напарнику.
  const createOnline = async () => {
    try {
      const title = 'Онлайн-документ';
      const b = await createBoard<DocData>('doc', title, { text: '' }, true);
      await makeOnline(b.id, title, '', partner);
    } catch (e) {
      toast((e as Error).message);
    }
  };

  return (
    <div className={cx(styles.page, 'page-enter')}>
      <BoardList
        kind="doc"
        title="Документы"
        newLabel="Новый"
        icon={<FileText size={17} />}
        onCreate={create}
        actions={
          <button className="btn sm" onClick={createOnline} title={`Документ, который вы пишете вместе с ${partner?.nickname ?? 'напарником'} в реальном времени`}>
            <Radio size={15} /> Онлайн
          </button>
        }
        tabs={[
          { id: 'mine', label: 'Мои', filter: (b) => b.private && b.ownerId === me.id },
          { id: 'online', label: 'Онлайн', filter: (b) => !!b.online },
          { id: 'shared', label: 'Общие', filter: (b) => !b.private && !b.online },
        ]}
      />
      {board ? (
        board.online ? (
          <OnlineDocEditor key={`${board.id}-online`} board={board} />
        ) : (
          <DocEditor key={board.id} board={board} />
        )
      ) : (
        <section className={cx('card', styles.placeholder)}>
          <FileText size={52} strokeWidth={1.1} />
          <h2>Документы</h2>
          <p>
            Заметки, спецификации, TODO. Новый документ — личный: его видите только вы. Онлайн-документ вы пишете вместе с
            {partner ? ` ${partner.nickname}` : ' напарником'}: он получит приглашение, и правки будут видны сразу, с курсором
            каждого.
          </p>
          <div className={styles.placeholderBtns}>
            <button className="btn primary" onClick={create}>
              Создать документ
            </button>
            <button className="btn" onClick={createOnline}>
              <Radio size={16} /> Онлайн-документ
            </button>
          </div>
        </section>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- обычный документ
function DocEditor({ board }: { board: Board<DocData> }) {
  const users = useStore((s) => s.users);
  const partner = usePartner();
  const { draft, update, status, saveNow } = useBoardEditor<DocData>(board);
  const textRef = useRef<HTMLTextAreaElement>(null);
  if (!draft) return null;
  const words = countWords(draft.data.text);

  const together = async () => {
    const who = partner?.nickname ?? 'напарником';
    const ok = await confirmAction(
      `Редактировать вместе с ${who}?`,
      `Документ станет онлайн-документом: ${who} получит приглашение, и вы будете писать в нём одновременно — правки и курсор каждого видны сразу. Вернуть документ в личные будет нельзя.`,
      'Пригласить',
    );
    if (!ok) return;
    try {
      await saveNow();
      await makeOnline(board.id, draft.title, draft.data.text, partner);
    } catch (e) {
      toast((e as Error).message);
    }
  };

  const remove = async () => {
    if (!(await confirmAction(`Удалить «${board.title}»?`, 'Документ переместится в корзину — его можно будет вернуть.', 'В корзину'))) return;
    try {
      await deleteBoard(board);
    } catch (e) {
      toast((e as Error).message);
    }
  };

  return (
    <section className={cx('card', styles.editor)}>
      <div className={styles.toolbar}>
        <span className={cx(styles.scope, !board.private && styles.scopeShared)}>
          {board.private ? <Lock size={13} /> : <Users size={13} />}
          {board.private ? 'Личный' : 'Общий'}
        </span>
        <span className={cx(styles.status, styles[status])}>{STATUS_TEXT[status]}</span>
        <div className={styles.spacer} />
        {partner && (
          <button className="btn sm" onClick={together} title="Пригласить напарника и писать вместе в реальном времени">
            <UsersRound size={15} /> Редактировать вместе
          </button>
        )}
        <button className="btn sm icon ghost danger" onClick={remove} title="Удалить">
          <Trash2 size={16} />
        </button>
        <MonoAiButton
          title={draft.title}
          text={draft.data.text}
          textarea={textRef}
          onInsert={(start, end, piece) => {
            const t = draft.data.text;
            update({ data: { text: t.slice(0, start) + piece + t.slice(end) } });
          }}
        />
      </div>
      <div className={styles.docBody}>
        <input
          className={styles.docTitle}
          value={draft.title}
          placeholder="Без названия"
          onChange={(e) => update({ title: e.target.value })}
        />
        <div className={styles.docMeta}>
          Изменён {formatDateTime(board.updatedAt)}
          {users[board.updatedBy ?? 0] ? ` · ${users[board.updatedBy ?? 0].nickname}` : ''} · слов: {words}
        </div>
        <textarea
          ref={textRef}
          className={styles.docText}
          value={draft.data.text}
          placeholder="Начните писать…"
          spellCheck={false}
          onChange={(e) => update({ data: { text: e.target.value } })}
          onKeyDown={(e) => {
            if (e.key === 'Tab') {
              e.preventDefault();
              const t = e.currentTarget;
              const { selectionStart: s, selectionEnd: en, value } = t;
              update({ data: { text: value.slice(0, s) + '  ' + value.slice(en) } });
              requestAnimationFrame(() => t.setSelectionRange(s + 2, s + 2));
            }
            if ((e.ctrlKey || e.metaKey) && e.key === 's') {
              e.preventDefault();
              saveNow();
            }
          }}
        />
      </div>
    </section>
  );
}

// ---------------------------------------------------------------- онлайн-документ
const ONLINE_STATUS: Record<SyncStatus, { text: string; cls: string }> = {
  loading: { text: 'Загрузка…', cls: 'saving' },
  synced: { text: 'Все правки у напарника', cls: 'saved' },
  saving: { text: 'Отправка…', cls: 'saving' },
  offline: { text: 'Нет связи — правки отправятся сами', cls: 'dirty' },
  error: { text: 'Ошибка синхронизации', cls: 'error' },
};

function OnlineDocEditor({ board }: { board: Board<DocData> }) {
  const me = useStore((s) => s.me)!;
  const users = useStore((s) => s.users);
  const partner = usePartner();
  const textRef = useRef<HTMLTextAreaElement>(null);
  const [od, setOd] = useState<OnlineDoc | null>(null);
  const [text, setText] = useState('');
  const [title, setTitle] = useState('');
  const [status, setStatus] = useState<SyncStatus>('loading');
  const [error, setError] = useState('');
  const [cursors, setCursors] = useState<RemoteCursor[]>([]);
  // Своё выделение в «относительных» позициях: после правки напарника курсор остаётся на своём месте.
  const selRel = useRef<{ a: unknown; h: unknown } | null>(null);
  const restore = useRef<{ s: number; e: number; scroll: number } | null>(null);

  useEffect(() => {
    const d = acquireOnlineDoc(board.id);
    setOd(d);
    return () => releaseOnlineDoc(d);
  }, [board.id]);

  useEffect(() => {
    if (!od) return;
    const sync = (c?: DocChange) => {
      if (!c || c.kind === 'text') {
        const ta = textRef.current;
        if (c && c.kind === 'text' && c.remote && ta && document.activeElement === ta && selRel.current) {
          restore.current = {
            s: od.absolute(selRel.current.a) ?? ta.selectionStart,
            e: od.absolute(selRel.current.h) ?? ta.selectionEnd,
            scroll: ta.scrollTop,
          };
        }
        setText(od.text.toString());
      }
      if (!c || c.kind === 'title') setTitle(od.title.toString());
      if (!c || c.kind === 'status') {
        setStatus(od.status);
        setError(od.error);
      }
      if (!c || c.kind === 'cursors' || c.kind === 'text') setCursors(od.remoteCursors());
    };
    sync();
    const off = od.subscribe(sync);
    const t = setInterval(() => setCursors(od.remoteCursors()), 1000); // «печатает…» гаснет само
    return () => {
      off();
      clearInterval(t);
    };
  }, [od]);

  // После правки напарника вернуть свой курсор и прокрутку на место.
  useLayoutEffect(() => {
    const r = restore.current;
    const ta = textRef.current;
    if (!r || !ta) return;
    restore.current = null;
    ta.setSelectionRange(r.s, r.e);
    ta.scrollTop = r.scroll;
  }, [text]);

  // Приглашённый открыл документ — приглашение снимается.
  useEffect(() => {
    if (board.inviteTo === me.id) void api<Board>('POST', `/api/boards/${board.id}/join`).then(upsertBoard).catch(() => {});
  }, [board.id, board.inviteTo, me.id]);

  const trackSel = () => {
    const ta = textRef.current;
    if (!ta || !od) return;
    selRel.current = { a: od.relative(ta.selectionStart), h: od.relative(ta.selectionEnd) };
    od.setSelection(ta.selectionStart, ta.selectionEnd);
  };

  const remove = async () => {
    const who = partner?.nickname ?? 'напарника';
    if (!(await confirmAction(`Удалить «${title || board.title}»?`, `Документ переместится в корзину — и у ${who} тоже. Его можно будет вернуть.`, 'В корзину'))) return;
    try {
      await deleteBoard(board);
    } catch (e) {
      toast((e as Error).message);
    }
  };

  const partnerCursor = cursors.find((c) => c.userId === partner?.id);
  const waiting = !!partner && board.inviteTo === partner.id;
  const st = ONLINE_STATUS[status];
  const words = countWords(text);

  return (
    <section className={cx('card', styles.editor)}>
      <div className={styles.toolbar}>
        <span className={cx(styles.scope, styles.scopeOnline)}>
          <Radio size={13} /> Онлайн
        </span>
        <span className={cx(styles.status, styles[st.cls])} title={error || undefined}>
          {status === 'error' && error ? error : st.text}
        </span>
        <div className={styles.spacer} />
        {partner && (
          <span
            className={cx(styles.presence, partnerCursor && styles.presenceOn)}
            style={partnerCursor ? { borderColor: userColor(partner.id) } : undefined}
            title={partnerCursor ? `${partner.nickname} сейчас в документе` : `${partner.nickname} сейчас не в документе`}
          >
            <Avatar user={partner} size={20} />
            {waiting ? 'приглашение отправлено' : partnerCursor ? (partnerCursor.typing ? 'печатает…' : 'в документе') : 'не в документе'}
          </span>
        )}
        <button className="btn sm icon ghost danger" onClick={remove} title="Удалить">
          <Trash2 size={16} />
        </button>
        <MonoAiButton
          title={title}
          text={text}
          textarea={textRef}
          onInsert={(start, end, piece) => od?.replaceRange(start, end, piece)}
        />
      </div>
      <div className={styles.docBody}>
        <input
          className={styles.docTitle}
          value={title}
          placeholder="Без названия"
          disabled={!od || status === 'loading'}
          onChange={(e) => od?.setTitle(e.target.value)}
        />
        <div className={styles.docMeta}>
          Изменён {formatDateTime(board.updatedAt)}
          {users[board.updatedBy ?? 0] ? ` · ${users[board.updatedBy ?? 0].nickname}` : ''} · слов: {words}
        </div>
        <div className={styles.docTextWrap}>
          <textarea
            ref={textRef}
            className={styles.docText}
            value={text}
            readOnly={!od || status === 'loading'}
            placeholder={status === 'loading' ? '' : 'Начните писать — напарник увидит каждую букву…'}
            spellCheck={false}
            onChange={(e) => od?.setText(e.target.value)}
            onSelect={trackSel}
            onKeyUp={trackSel}
            onMouseUp={trackSel}
            onFocus={trackSel}
            onKeyDown={(e) => {
              if (e.key === 'Tab' && od) {
                e.preventDefault();
                const t = e.currentTarget;
                const { selectionStart: s, selectionEnd: en } = t;
                od.replaceRange(s, en, '  ');
                requestAnimationFrame(() => {
                  t.setSelectionRange(s + 2, s + 2);
                  trackSel();
                });
              }
              if ((e.ctrlKey || e.metaKey) && e.key === 's') e.preventDefault(); // сохраняется само
            }}
          />
          <RemoteCarets textarea={textRef} text={text} cursors={cursors} users={users} />
          {status === 'loading' && (
            <div className={styles.docLoading}>
              <Loader2 size={18} className="spin" /> Загружаем документ…
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
