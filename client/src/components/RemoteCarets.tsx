import { useLayoutEffect, useState, type RefObject } from 'react';
import type { RemoteCursor } from '../collab';
import type { User } from '../types';
import styles from './RemoteCarets.module.css';

/*
 * Курсоры напарника поверх textarea. В самом textarea чужой курсор не нарисовать, поэтому
 * координаты символа считаем через невидимую копию поля с теми же шрифтом, отступами и переносами.
 */

const COPY = [
  'boxSizing', 'width', 'borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth', 'borderStyle',
  'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft', 'fontStyle', 'fontVariant', 'fontWeight', 'fontStretch',
  'fontSize', 'fontSizeAdjust', 'lineHeight', 'fontFamily', 'textAlign', 'textTransform', 'textIndent', 'letterSpacing',
  'wordSpacing', 'tabSize',
] as const;

let mirror: HTMLDivElement | null = null;

/** Координаты символа index внутри textarea (без учёта прокрутки). */
function caretXY(ta: HTMLTextAreaElement, index: number) {
  mirror ??= document.body.appendChild(document.createElement('div'));
  const cs = getComputedStyle(ta);
  const st = mirror.style;
  for (const p of COPY) (st as unknown as Record<string, string>)[p] = cs[p as keyof CSSStyleDeclaration] as string;
  st.position = 'absolute';
  st.visibility = 'hidden';
  st.top = '0';
  st.left = '-9999px';
  st.whiteSpace = 'pre-wrap';
  st.overflowWrap = 'break-word';
  st.wordBreak = cs.wordBreak;
  st.overflow = 'hidden';
  st.height = 'auto';
  st.width = `${ta.clientWidth + parseFloat(cs.borderLeftWidth) + parseFloat(cs.borderRightWidth)}px`;
  mirror.textContent = ta.value.slice(0, index);
  const mark = document.createElement('span');
  mark.textContent = ta.value.slice(index, index + 1) || '.';
  mirror.appendChild(mark);
  const lh = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.4;
  return { x: mark.offsetLeft, y: mark.offsetTop, h: lh };
}

const PALETTE = ['#f472b6', '#38bdf8', '#f59e0b', '#34d399', '#a78bfa'];
export const userColor = (id: number) => PALETTE[Math.abs(id) % PALETTE.length];

export function RemoteCarets({
  textarea,
  text,
  cursors,
  users,
}: {
  textarea: RefObject<HTMLTextAreaElement>;
  text: string;
  cursors: RemoteCursor[];
  users: Record<number, User>;
}) {
  const [tick, setTick] = useState(0);
  const [boxes, setBoxes] = useState<{ key: string; x: number; y: number; h: number; color: string; name: string; typing: boolean }[]>([]);

  // Прокрутка и изменение размера двигают курсоры — пересчитываем.
  useLayoutEffect(() => {
    const ta = textarea.current;
    if (!ta) return;
    const bump = () => setTick((n) => n + 1);
    ta.addEventListener('scroll', bump);
    const ro = new ResizeObserver(bump);
    ro.observe(ta);
    return () => {
      ta.removeEventListener('scroll', bump);
      ro.disconnect();
    };
  }, [textarea]);

  useLayoutEffect(() => {
    const ta = textarea.current;
    if (!ta) return setBoxes([]);
    const out = [];
    for (const c of cursors) {
      const i = Math.min(c.head, ta.value.length);
      const p = caretXY(ta, i);
      const y = ta.offsetTop + p.y - ta.scrollTop;
      if (y < ta.offsetTop - p.h || y > ta.offsetTop + ta.clientHeight) continue; // вне видимой части
      out.push({
        key: c.key,
        x: ta.offsetLeft + p.x - ta.scrollLeft,
        y,
        h: p.h,
        color: userColor(c.userId),
        name: users[c.userId]?.nickname ?? 'Напарник',
        typing: c.typing,
      });
    }
    setBoxes(out);
  }, [textarea, text, cursors, users, tick]);

  return (
    <>
      {boxes.map((b) => (
        <div key={b.key} className={styles.caret} style={{ left: b.x, top: b.y, height: b.h, background: b.color }}>
          <span className={styles.flag} style={{ background: b.color }}>
            {b.name}
            {b.typing && <i className={styles.dots} />}
          </span>
        </div>
      ))}
    </>
  );
}
