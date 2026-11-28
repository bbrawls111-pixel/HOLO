import { Box, Camera, Download, Loader2, Palette, Pause, Play, RotateCw, Shrink, Sun, Triangle } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type * as THREEns from 'three';
import { fileContentPath } from '../api';
import { askLibrary, toast } from '../store';
import { uploadOne } from '../upload';
import type { HoloFile } from '../types';
import { cx } from '../util';
import styles from './ModelViewer.module.css';

type Fmt = 'glb' | 'gltf' | 'fbx' | 'obj' | 'stl' | 'usdz';
const FORMATS: { id: Fmt; label: string }[] = [
  { id: 'glb', label: 'GLB' },
  { id: 'gltf', label: 'glTF' },
  { id: 'fbx', label: 'FBX' },
  { id: 'obj', label: 'OBJ+MTL' },
  { id: 'stl', label: 'STL' },
  { id: 'usdz', label: 'USDZ' },
];

type OptLevel = 'off' | 'auto' | '100k' | '20k' | '5k' | 'custom';
/** Быстрые варианты для «Своё»: мелкие предметы обычно укладываются в сотни треугольников. */
const CUSTOM_PRESETS = [300, 800, 1500, 3000];
const parseTris = (s: string) => {
  const t = s.trim().toLowerCase().replace(/\s/g, '').replace(',', '.');
  const n = /k$|к$/.test(t) ? parseFloat(t) * 1000 : parseFloat(t);
  return Number.isFinite(n) ? Math.round(n) : NaN;
};
const OPT_OPTIONS: { id: OptLevel; label: string; hint: string }[] = [
  { id: 'off', label: 'Без', hint: 'Исходная сетка' },
  { id: 'auto', label: 'Авто', hint: 'До 50 000 треугольников — обычный игровой ассет' },
  { id: '100k', label: '100k', hint: 'До 100 000 треугольников' },
  { id: '20k', label: '20k', hint: 'До 20 000 треугольников' },
  { id: '5k', label: '5k', hint: 'До 5 000 — мобильные игры, дальние LOD' },
];

const mb = (n: number) => `${(n / 1024 / 1024).toFixed(n < 10 * 1024 * 1024 ? 1 : 0)} МБ`;

type ViewMode = 'wire' | 'clay' | 'tex';
const VIEW_OPTIONS: { id: ViewMode; label: string; hint: string }[] = [
  { id: 'wire', label: 'Треугольники', hint: 'Сетка модели — видно каждый треугольник' },
  { id: 'clay', label: 'Модель', hint: 'Форма без текстур, однотонная' },
  { id: 'tex', label: 'С текстурой', hint: 'Как модель выглядит в игре' },
];

/** 3D-просмотр модели из библиотеки: вращение, масштаб, свет, анимации, экспорт в другой формат. */
export function ModelViewer({ file }: { file: HoloFile }) {
  const host = useRef<HTMLDivElement>(null);
  const loaded = useRef<{ object: THREEns.Object3D; animations: THREEns.AnimationClip[] } | null>(null);
  const controlsRef = useRef<{ autoRotate: boolean } | null>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading');
  // Ход загрузки: проценты скачивания, затем «разбираем модель» — вместо бесконечного спиннера.
  const [progress, setProgress] = useState<{ loaded: number; total: number; parsing?: boolean } | null>(null);
  useEffect(() => {
    const p = fileContentPath(file);
    setProgress(null);
    return window.holo.on('holo:fileProgress', (e: { path: string; loaded: number; total: number }) => {
      if (e.path === p) setProgress({ loaded: e.loaded, total: e.total });
    });
  }, [file.id, file.version]); // eslint-disable-line react-hooks/exhaustive-deps
  const [error, setError] = useState('');
  const [stats, setStats] = useState<{ meshes: number; triangles: number; textures: number } | null>(null);
  const [spin, setSpin] = useState(true);
  const [bright, setBright] = useState(1);
  const lights = useRef<THREEns.Light[]>([]);
  const [exporting, setExporting] = useState<Fmt | 'snap' | null>(null);
  const snapRef = useRef<(() => Promise<Uint8Array>) | null>(null);
  const original = useRef<THREEns.Object3D | null>(null);
  const swapRef = useRef<((o: THREEns.Object3D) => void) | null>(null);
  const [opt, setOpt] = useState<OptLevel>('off');
  const [customOpen, setCustomOpen] = useState(false);
  const [customText, setCustomText] = useState('1500');
  const [lodBusy, setLodBusy] = useState<string | null>(null);
  const [optBusy, setOptBusy] = useState(false);
  const [origTris, setOrigTris] = useState(0);
  const [view, setView] = useState<ViewMode>('tex');
  const viewRef = useRef<{ apply: (m: ViewMode) => void; restore: () => void; basePos: THREEns.Vector3 } | null>(null);

  const applyOpt = async (level: OptLevel, custom?: number) => {
    if (!original.current || !swapRef.current || optBusy) return;
    if (level === 'custom' && !(custom && custom >= 12)) {
      toast('Укажите число треугольников — от 12, например 800 или 1.5k');
      return;
    }
    setOptBusy(true);
    try {
      const m3d = await import('../three3d');
      const target = level === 'custom' ? custom! : m3d.OPT_LEVELS.find((o) => o.id === level)!.target;
      viewRef.current?.restore(); // оптимизировать нужно модель с родными материалами
      const { object, before, after, limited, rough } = await m3d.optimizeModel(original.current, target, { exact: level === 'custom' });
      swapRef.current(object);
      setOpt(level);
      setStats(m3d.modelStats(object));
      if (level !== 'off' && after >= before) toast(`Модель уже меньше бюджета — ${before.toLocaleString('ru-RU')} треуг.`, 'info');
      else if (level === 'custom' && limited)
        toast(`Получилось ${after.toLocaleString('ru-RU')} треуг. — меньше эта сетка не упрощается без разрыва`, 'info');
      else if (rough) toast(`${after.toLocaleString('ru-RU')} треуг. — форма упрощена сильно, проверьте режим «Треугольники»`, 'info');
      else if (limited)
        toast(`Остановились на ${after.toLocaleString('ru-RU')} треуг.: дальше форма модели начнёт портиться. Нужно меньше — «Своё»`, 'info');
    } catch (e) {
      toast((e as Error).message);
    } finally {
      viewRef.current?.apply(view);
      setOptBusy(false);
    }
  };

  /** LOD-набор: текущая модель (LOD0) и упрощённые копии на 50 / 25 / 10% треугольников, файлы _LOD0…_LOD3. */
  const exportLods = async (fmt: 'glb' | 'fbx') => {
    if (!loaded.current || lodBusy || exporting) return;
    setLodBusy(fmt);
    const obj = loaded.current.object;
    const v = viewRef.current;
    const shownPos = obj.position.clone();
    try {
      const m3d = await import('../three3d');
      v?.restore();
      if (v) obj.position.copy(v.basePos); // все уровни — в исходном положении модели
      const full = m3d.modelStats(obj).triangles;
      const stem = file.name.replace(/\.[^.]+$/, '').replace(/[^\p{L}\p{N}._-]+/gu, '_');
      const files: { name: string; data: Uint8Array }[] = [];
      const counts: number[] = [];
      for (const [i, frac] of [1, 0.5, 0.25, 0.1].entries()) {
        const lod = i === 0 ? obj : (await m3d.optimizeModel(obj, Math.max(12, Math.round(full * frac)), { exact: true })).object;
        counts.push(m3d.modelStats(lod).triangles);
        files.push(...(await m3d.exportModel(lod, loaded.current.animations, fmt, `${stem}_LOD${i}`)));
      }
      const r = await window.holo.saveFiles(`${file.title || stem}-LOD-${fmt}`, files);
      if (!r.ok) throw new Error(r.error);
      toast(`LOD-набор сохранён в «Загрузки/Holo/3D»: ${counts.map((n) => n.toLocaleString('ru-RU')).join(' / ')} треуг.`, 'info');
    } catch (e) {
      toast((e as Error).message);
    } finally {
      obj.position.copy(shownPos);
      v?.apply(view);
      setLodBusy(null);
    }
  };

  const changeView = (m: ViewMode) => {
    setView(m);
    viewRef.current?.apply(m);
  };

  const snapshot = async () => {
    if (!snapRef.current) return;
    setExporting('snap');
    try {
      const png = await snapRef.current();
      const stem = (file.title || file.name.replace(/\.[^.]+$/, '')).replace(/[^\p{L}\p{N}._-]+/gu, '_');
      const name = `${stem}-снимок.png`;
      const r = await window.holo.saveFiles(`${stem}-снимки`, [{ name, data: png }]);
      if (!r.ok || !r.path) throw new Error(r.error || 'Не удалось сохранить снимок');
      toast('Снимок сохранён в «Загрузки/Holo/3D»', 'info');
      const form = await askLibrary({
        fileName: name,
        title: 'Снимок модели — в библиотеку?',
        message: 'PNG с прозрачным фоном: удобно для документов, чата и девлогов.',
        confirmText: 'Добавить',
      });
      if (form) await uploadOne(null, { localPath: r.path, name, scope: 'library', ...form });
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setExporting(null);
    }
  };

  useEffect(() => {
    let disposed = false;
    let raf = 0;
    let cleanup = () => {};
    (async () => {
      try {
        const [THREE, { OrbitControls }, { RoomEnvironment }, m3d] = await Promise.all([
          import('three'),
          import('three/examples/jsm/controls/OrbitControls.js'),
          import('three/examples/jsm/environments/RoomEnvironment.js'),
          import('../three3d'),
        ]);
        const r = await window.holo.fetchBinary(fileContentPath(file));
        if (!r.ok || !r.data) throw new Error(r.error || 'Не удалось загрузить модель');
        if (disposed) return;
        setProgress({ loaded: r.data.byteLength, total: r.data.byteLength, parsing: true });
        const buf = r.data.buffer.slice(r.data.byteOffset, r.data.byteOffset + r.data.byteLength) as ArrayBuffer;
        const model = await m3d.loadModel(buf, file.name);
        if (disposed) return;
        loaded.current = model;
        const st = m3d.modelStats(model.object);
        setStats(st);
        setOrigTris(st.triangles);
        setOpt('off');

        const el = host.current!;
        const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
        renderer.setPixelRatio(Math.min(2, window.devicePixelRatio));
        renderer.setSize(el.clientWidth, el.clientHeight);
        renderer.outputColorSpace = THREE.SRGBColorSpace;
        renderer.toneMapping = THREE.ACESFilmicToneMapping;
        el.appendChild(renderer.domElement);

        const scene = new THREE.Scene();
        const pmrem = new THREE.PMREMGenerator(renderer);
        scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
        const hemi = new THREE.HemisphereLight(0xffffff, 0x222233, 1.2);
        const dir = new THREE.DirectionalLight(0xffffff, 1.6);
        dir.position.set(3, 5, 4);
        scene.add(hemi, dir);
        lights.current = [hemi, dir];

        // Центрируем и подгоняем камеру под размер модели.
        const obj = model.object;
        const basePos = obj.position.clone(); // исходное положение — с ним модель и скачивается
        const box = new THREE.Box3().setFromObject(obj);
        const size = box.getSize(new THREE.Vector3()).length() || 1;
        const center = box.getCenter(new THREE.Vector3());
        obj.position.sub(center);
        scene.add(obj);
        const grid = new THREE.GridHelper(size * 1.2, 20, 0x3a3a55, 0x1f1f2e);
        grid.position.y = -box.getSize(new THREE.Vector3()).y / 2;
        scene.add(grid);

        const camera = new THREE.PerspectiveCamera(40, el.clientWidth / el.clientHeight, size / 100, size * 100);
        camera.position.set(size * 0.7, size * 0.45, size * 0.9);
        const controls = new OrbitControls(camera, renderer.domElement);
        controls.enableDamping = true;
        controls.autoRotate = true;
        controls.autoRotateSpeed = 1.2;
        controlsRef.current = controls;

        let mixer = model.animations.length ? new THREE.AnimationMixer(obj) : null;
        if (mixer) mixer.clipAction(model.animations[0]).play();
        original.current = obj;

        // Режимы просмотра: материалы мешей подменяются только на экране; родные хранятся
        // в карте и возвращаются перед скачиванием, так что в файл режим не попадает.
        const wireMat = new THREE.MeshBasicMaterial({ color: 0xa18bff, wireframe: true });
        const clayMat = new THREE.MeshStandardMaterial({ color: 0xbdbdc8, roughness: 0.78, metalness: 0 });
        const own = new Map<THREEns.Mesh, THREEns.Material | THREEns.Material[]>();
        let mode: ViewMode = 'tex';
        const restore = () => {
          for (const [mesh, mat] of own) mesh.material = mat;
          own.clear();
        };
        const apply = (m: ViewMode) => {
          mode = m;
          restore();
          if (m === 'tex') return;
          loaded.current!.object.traverse((o) => {
            const mesh = o as THREEns.Mesh;
            if (!mesh.isMesh) return;
            own.set(mesh, mesh.material);
            const n = Array.isArray(mesh.material) ? mesh.material.length : 0;
            const mat = m === 'wire' ? wireMat : clayMat;
            mesh.material = n ? Array(n).fill(mat) : mat;
          });
        };
        viewRef.current = { apply: (m) => apply(m), restore, basePos };

        // Подмена показанной модели (после оптимизации) — на том же месте, с той же анимацией.
        swapRef.current = (next) => {
          const shown = loaded.current!.object;
          if (next === shown) return;
          restore();
          next.position.copy(obj.position);
          scene.remove(shown);
          scene.add(next);
          loaded.current = { object: next, animations: model.animations };
          apply(mode);
          mixer?.stopAllAction();
          mixer = model.animations.length ? new THREE.AnimationMixer(next) : null;
          if (mixer) mixer.clipAction(model.animations[0]).play();
        };
        const clock = new THREE.Clock();

        const ro = new ResizeObserver(() => {
          renderer.setSize(el.clientWidth, el.clientHeight);
          camera.aspect = el.clientWidth / el.clientHeight;
          camera.updateProjectionMatrix();
        });
        ro.observe(el);

        const loop = () => {
          raf = requestAnimationFrame(loop);
          mixer?.update(clock.getDelta());
          controls.update();
          renderer.render(scene, camera);
        };
        // Снимок: тот же ракурс, ~2048 px по ширине, без сетки, прозрачный фон.
        snapRef.current = async () => {
          const ratio = renderer.getPixelRatio();
          renderer.setPixelRatio(Math.max(ratio, 2048 / Math.max(1, el.clientWidth)));
          renderer.setSize(el.clientWidth, el.clientHeight, false);
          grid.visible = false;
          renderer.render(scene, camera);
          const blob = await new Promise<Blob | null>((res) => renderer.domElement.toBlob(res, 'image/png'));
          grid.visible = true;
          renderer.setPixelRatio(ratio);
          renderer.setSize(el.clientWidth, el.clientHeight, false);
          if (!blob) throw new Error('Не удалось сделать снимок');
          return new Uint8Array(await blob.arrayBuffer());
        };
        loop();
        setState('ready');
        cleanup = () => {
          wireMat.dispose();
          clayMat.dispose();
          ro.disconnect();
          controls.dispose();
          renderer.dispose();
          pmrem.dispose();
          renderer.domElement.remove();
        };
      } catch (e) {
        if (!disposed) {
          setError((e as Error).message);
          setState('error');
        }
      }
    })();
    return () => {
      disposed = true;
      cancelAnimationFrame(raf);
      cleanup();
    };
  }, [file.id, file.version, file.name]);

  useEffect(() => {
    if (controlsRef.current) controlsRef.current.autoRotate = spin;
  }, [spin]);

  useEffect(() => {
    const [hemi, dir] = lights.current;
    if (hemi) hemi.intensity = 1.2 * bright;
    if (dir) dir.intensity = 1.6 * bright;
  }, [bright]);

  const exportAs = async (fmt: Fmt) => {
    if (!loaded.current) return;
    setExporting(fmt);
    const obj = loaded.current.object;
    const v = viewRef.current;
    const shownPos = obj.position.clone();
    try {
      const { exportModel, modelStats } = await import('../three3d');
      // Скачивается ровно то, что выбрано в «Оптимизации», с родными материалами и в исходном положении.
      v?.restore();
      if (v) obj.position.copy(v.basePos);
      const tris = modelStats(obj).triangles;
      const stem = file.name.replace(/\.[^.]+$/, '');
      const suffix = opt !== 'off' && tris < origTris ? `-${tris < 1000 ? tris : `${Math.round(tris / 100) / 10}k`}` : '';
      const out = await exportModel(obj, loaded.current.animations, fmt, stem + suffix);
      const r = await window.holo.saveFiles(`${file.title || stem}-${fmt}${suffix}`, out);
      if (!r.ok) throw new Error(r.error);
      toast(`Сохранено в «Загрузки/Holo/3D»: ${tris.toLocaleString('ru-RU')} треуг. · файлов: ${r.files}`, 'info');
    } catch (e) {
      toast((e as Error).message);
    } finally {
      obj.position.copy(shownPos);
      v?.apply(view);
      setExporting(null);
    }
  };

  return (
    <div className={styles.wrap} onClick={(e) => e.stopPropagation()}>
      <div ref={host} className={styles.canvas} />
      {state === 'loading' && (
        <div className={styles.center}>
          <Loader2 className="spin" />
          {progress?.parsing
            ? `Разбираем модель (${mb(progress.total)})…`
            : progress && progress.total
              ? `Загружаем модель… ${Math.floor((progress.loaded / progress.total) * 100)}% · ${mb(progress.loaded)} из ${mb(progress.total)}`
              : `Загружаем модель${file.size ? ` (${mb(file.size)})` : ''}…`}
        </div>
      )}
      {state === 'error' && <div className={styles.center}>{error}</div>}
      {state === 'ready' && (
        <>
          <div className={styles.toolbar}>
            <button className={cx(styles.tb, spin && styles.tbOn)} onClick={() => setSpin((s) => !s)} title="Автовращение">
              {spin ? <Pause size={15} /> : <Play size={15} />}
            </button>
            <button className={styles.tb} onClick={() => setBright((b) => (b >= 2 ? 0.5 : b + 0.5))} title="Яркость света">
              <Sun size={15} /> {bright}×
            </button>
            <button className={styles.tb} onClick={snapshot} disabled={!!exporting} title="Снимок модели в PNG (прозрачный фон)">
              {exporting === 'snap' ? <Loader2 size={15} className="spin" /> : <Camera size={15} />} Снимок
            </button>
            <div className={styles.views}>
              {VIEW_OPTIONS.map((o) => (
                <button key={o.id} className={cx(styles.view, view === o.id && styles.viewOn)} title={o.hint} onClick={() => changeView(o.id)}>
                  {o.id === 'wire' ? <Triangle size={13} /> : o.id === 'clay' ? <Box size={13} /> : <Palette size={13} />}
                  {o.label}
                </button>
              ))}
            </div>
            <span className={styles.tip}>
              <RotateCw size={13} /> мышь — вращать, колесо — масштаб, ПКМ — сдвиг
            </span>
          </div>
          <div className={styles.export}>
            <span>
              <Download size={13} /> Скачать как
            </span>
            {FORMATS.map((f) => (
              <button key={f.id} className={styles.fmt} disabled={!!exporting || !!lodBusy} onClick={() => exportAs(f.id)}>
                {exporting === f.id ? <Loader2 size={12} className="spin" /> : f.label}
              </button>
            ))}
            <span className={styles.sep} />
            {(['glb', 'fbx'] as const).map((f) => (
              <button
                key={f}
                className={cx(styles.fmt, styles.lod)}
                disabled={!!exporting || !!lodBusy}
                title="LOD-набор: эта модель + копии на 50 / 25 / 10% треугольников (_LOD0…_LOD3) — Unity и Unreal подхватывают их как уровни детализации"
                onClick={() => exportLods(f)}
              >
                {lodBusy === f ? <Loader2 size={12} className="spin" /> : `LOD ${f.toUpperCase()}`}
              </button>
            ))}
          </div>
          <div className={styles.optimize}>
            <span>
              <Shrink size={13} /> Оптимизация
            </span>
            {OPT_OPTIONS.map((o) => (
              <button
                key={o.id}
                className={cx(styles.fmt, opt === o.id && styles.fmtOn)}
                title={o.hint}
                disabled={optBusy}
                onClick={() => {
                  setCustomOpen(false);
                  void applyOpt(o.id);
                }}
              >
                {o.label}
              </button>
            ))}
            <button
              className={cx(styles.fmt, (opt === 'custom' || customOpen) && styles.fmtOn)}
              title="Своё число треугольников — для мелких предметов, LOD и мобильных игр"
              disabled={optBusy}
              onClick={() => setCustomOpen((v) => !v)}
            >
              Своё{opt === 'custom' && stats ? ` · ${stats.triangles.toLocaleString('ru-RU')}` : ''}
            </button>
            {optBusy && <Loader2 size={13} className="spin" />}
          </div>
          {customOpen && (
            <div className={styles.custom}>
              <input
                className={styles.customInput}
                value={customText}
                autoFocus
                inputMode="numeric"
                placeholder="например 800 или 1.5k"
                onChange={(e) => setCustomText(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && applyOpt('custom', parseTris(customText))}
              />
              <span className={styles.customUnit}>треуг.</span>
              {CUSTOM_PRESETS.filter((n) => n < origTris).map((n) => (
                <button
                  key={n}
                  className={styles.fmt}
                  disabled={optBusy}
                  onClick={() => {
                    setCustomText(String(n));
                    void applyOpt('custom', n);
                  }}
                >
                  {n >= 1000 ? `${n / 1000}k` : n}
                </button>
              ))}
              <button className={cx(styles.fmt, styles.fmtOn)} disabled={optBusy} onClick={() => applyOpt('custom', parseTris(customText))}>
                Применить
              </button>
              <span className={styles.customHint}>из {origTris.toLocaleString('ru-RU')}</span>
            </div>
          )}
          {stats && (
            <div className={styles.stats}>
              {stats.meshes} мешей ·{' '}
              {opt !== 'off' && origTris > stats.triangles ? `${origTris.toLocaleString('ru-RU')} → ` : ''}
              {stats.triangles.toLocaleString('ru-RU')} треуг. · {stats.textures} текстур
              {loaded.current?.animations.length ? ` · анимаций: ${loaded.current.animations.length}` : ''}
            </div>
          )}
        </>
      )}
    </div>
  );
}
