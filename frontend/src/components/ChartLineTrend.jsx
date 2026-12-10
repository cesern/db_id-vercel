import React, { useState, useEffect, useRef, useMemo, memo } from 'react';
import axios from 'axios';
import { API_URL } from '../api';
import LoadingSpinner from './LoadingSpinner';
import EmptyState from './EmptyState';
import { metricPhrase, csvValueLabel, monthsLabel } from '../utils/labels';
import { ComposedChart, Area, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, ReferenceLine, ReferenceDot, Line } from 'recharts';
import ExportMenu from './ExportMenu';
import FullScreenHeader from './FullScreenHeader';
import { downloadCSV, copyTableToClipboard } from '../utils/exportUtils';
import { useFullscreenScale, scaleSize } from '../utils/fullscreenScale';
import { CHART_ANIM } from '../utils/motion';
import { useExitAnimation } from '../utils/useExitAnimation';

// Savitzky-Golay: ajuste polinómico local por mínimos cuadrados sobre una
// ventana deslizante (default 7 puntos, orden 2). Suaviza conservando mejor
// picos y valles que el promedio móvil. Bordes con espejo para cubrir toda
// la serie sin generar meses nuevos.
const solveLinear = (A, b) => {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let col = 0; col < n; col++) {
    let piv = col;
    for (let r = col + 1; r < n; r++) {
      if (Math.abs(M[r][col]) > Math.abs(M[piv][col])) piv = r;
    }
    if (Math.abs(M[piv][col]) < 1e-12) continue;
    [M[col], M[piv]] = [M[piv], M[col]];
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const f = M[r][col] / M[col][col];
      for (let c = col; c <= n; c++) M[r][c] -= f * M[col][c];
    }
  }
  return M.map((row, i) => (Math.abs(row[i]) < 1e-12 ? 0 : row[n] / row[i]));
};

const computeSavitzkyGolay = (points, windowSize = 7, order = 2) => {
  const n = points.length;
  const y = points.map(p => p.numericVal);
  if (n === 0) return [];
  if (n <= order + 1) {
    return points.map(d => ({ name: d.name, maValue: parseFloat(d.numericVal.toFixed(4)) }));
  }
  const w = Math.min(windowSize % 2 === 1 ? windowSize : windowSize + 1, n);
  const half = Math.floor(w / 2);
  const out = [];
  for (let i = 0; i < n; i++) {
    // Ventana completa más cercana (asimétrica en bordes): solo datos reales
    const s = Math.max(0, Math.min(i - half, n - w));
    const rows = [];
    const rhs = [];
    for (let j = 0; j < w; j++) {
      const k = (s + j) - i;
      const row = [];
      for (let p = 0; p <= order; p++) row.push(Math.pow(k, p));
      rows.push(row);
      rhs.push(y[s + j]);
    }
    // Ecuaciones normales (AᵀA)c = Aᵀb; el valor suavizado es c₀
    const dim = order + 1;
    const ATA = Array.from({ length: dim }, () => new Array(dim).fill(0));
    const ATb = new Array(dim).fill(0);
    for (let r = 0; r < rows.length; r++) {
      for (let a = 0; a < dim; a++) {
        ATb[a] += rows[r][a] * rhs[r];
        for (let b = 0; b < dim; b++) ATA[a][b] += rows[r][a] * rows[r][b];
      }
    }
    const coef = solveLinear(ATA, ATb);
    out.push({ name: points[i].name, maValue: parseFloat(coef[0].toFixed(4)) });
  }
  return out;
};

// LOWESS (Locally Weighted Scatterplot Smoothing): regresión lineal local
// ponderada con núcleo tricúbico + 2 iteraciones de robustez (Cleveland).
// Opera sobre los índices de la serie visible y conserva cada {name} original:
// no genera meses ni valores fuera de la serie.
const computeLowess = (points, frac = 0.2) => {
  const n = points.length;
  const y = points.map(p => p.numericVal);
  if (n < 4) {
    return points.map(d => ({ name: d.name, maValue: parseFloat(d.numericVal.toFixed(4)) }));
  }
  const tricube = (d) => {
    const t = Math.max(0, 1 - d * d * d);
    return t * t * t;
  };
  const r = Math.max(2, Math.floor(frac * n));
  const robust = new Array(n).fill(1);
  let smooth = new Array(n).fill(0);
  for (let iter = 0; iter <= 2; iter++) {
    for (let i = 0; i < n; i++) {
      // Ancho de banda: distancia al r-ésimo vecino más cercano
      const dists = [];
      for (let j = 0; j < n; j++) dists.push(Math.abs(j - i));
      dists.sort((a, b) => a - b);
      const band = dists[Math.min(r, n - 1)] || 1;
      let sw = 0, swx = 0, swy = 0, swxx = 0, swxy = 0;
      for (let j = 0; j < n; j++) {
        const w = tricube(Math.abs(j - i) / (band || 1)) * robust[j];
        sw += w; swx += w * j; swy += w * y[j]; swxx += w * j * j; swxy += w * j * y[j];
      }
      const denom = sw * swxx - swx * swx;
      const beta = denom !== 0 ? (sw * swxy - swx * swy) / denom : 0;
      const alpha = (swy - beta * swx) / (sw || 1);
      smooth[i] = alpha + beta * i;
    }
    if (iter < 2) {
      const resid = y.map((v, i) => Math.abs(v - smooth[i]));
      const med = [...resid].sort((a, b) => a - b)[Math.floor(n / 2)] || 1;
      for (let i = 0; i < n; i++) {
        const u = resid[i] / (6 * med);
        const b = Math.max(0, 1 - u * u);
        robust[i] = b * b;
      }
    }
  }
  return points.map((d, i) => ({ name: d.name, maValue: parseFloat(smooth[i].toFixed(4)) }));
};

// Slider de rango con doble manija. Mientras se arrastra solo mueve el
// borrador (onDraft); la gráfica se actualiza al soltar (onCommit).
const RangeSlider = ({ count, start, end, names, pending, onDraft, onCommit, labelScale = 1 }) => {
  const trackRef = useRef(null);
  const dragWhich = useRef(null);

  if (!count || count < 5) return null;

  const last = count - 1;
  const pct = (i) => (last <= 0 ? 0 : (i / last) * 100);

  const indexFromClientX = (clientX) => {
    const rect = trackRef.current.getBoundingClientRect();
    const ratio = (clientX - rect.left) / rect.width;
    return Math.max(0, Math.min(last, Math.round(ratio * last)));
  };

  const handlePointerDown = (e) => {
    const thumb = e.target.closest('[data-thumb]');
    if (thumb) {
      dragWhich.current = thumb.dataset.thumb; // 'start' | 'end'
      // Con las manijas casi juntas sus áreas de agarre se enciman: decide por el lado del puntero
      const rect = trackRef.current.getBoundingClientRect();
      const gapPx = ((end - start) / (last || 1)) * rect.width;
      if (gapPx < 40) {
        const midX = rect.left + ((start + end) / 2 / (last || 1)) * rect.width;
        dragWhich.current = e.clientX < midX ? 'start' : 'end';
      }
    } else {
      // Clic en la pista: mueve la manija más cercana y confirma al instante
      const idx = indexFromClientX(e.clientX);
      if (Math.abs(idx - start) <= Math.abs(idx - end)) {
        const s = Math.max(0, Math.min(idx, end));
        onDraft(s, end);
        onCommit(s, end);
        return;
      }
      const en = Math.max(start, Math.min(idx, last));
      onDraft(start, en);
      onCommit(start, en);
      return;
    }
    e.preventDefault();
    try { trackRef.current.setPointerCapture(e.pointerId); } catch { /* noop */ }
  };

  const handlePointerMove = (e) => {
    if (!dragWhich.current) return;
    const idx = indexFromClientX(e.clientX);
    if (dragWhich.current === 'start') {
      onDraft(Math.max(0, Math.min(idx, end)), end);
    } else {
      onDraft(start, Math.max(start, Math.min(idx, last)));
    }
  };

  const handlePointerUp = () => {
    if (!dragWhich.current) return;
    dragWhich.current = null;
    onCommit(start, end); // confirma al soltar
  };

  const handleKey = (which) => (e) => {
    let ns = start;
    let ne = end;
    if (e.key === 'ArrowLeft') {
      if (which === 'start') ns = Math.max(0, start - 1);
      else ne = Math.max(start, end - 1);
    } else if (e.key === 'ArrowRight') {
      if (which === 'start') ns = Math.min(end, start + 1);
      else ne = Math.min(last, end + 1);
    } else if (e.key === 'Home') {
      if (which === 'start') ns = 0;
      else ne = start;
    } else if (e.key === 'End') {
      if (which === 'start') ns = end;
      else ne = last;
    } else {
      return;
    }
    e.preventDefault();
    if (which === 'start') { onDraft(ns, end); onCommit(ns, end); }
    else { onDraft(start, ne); onCommit(start, ne); }
  };

  // Área de agarre de 24px (40px en pantallas angostas); el círculo visible de 16px es .range-thumb::after
  const thumbBase = {
    position: 'absolute',
    top: '50%',
    cursor: 'ew-resize',
    transform: 'translate(-50%, -50%)',
    zIndex: 2,
    padding: 0,
  };

  const thumbProps = (which, index) => ({
    'data-thumb': which,
    className: 'range-thumb',
    role: 'slider',
    tabIndex: 0,
    'aria-label': which === 'start' ? 'Inicio del periodo' : 'Fin del periodo',
    'aria-valuemin': 0,
    'aria-valuemax': last,
    'aria-valuenow': index,
    'aria-valuetext': names[index],
    onKeyDown: handleKey(which),
    style: { ...thumbBase, left: `${pct(index)}%` },
  });

  return (
    <div style={{ padding: '0.35rem 0.6rem 0.15rem' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', marginBottom: '0.25rem', gap: '0.5rem' }}>
        <span style={{ fontSize: `${0.75 * labelScale}rem`, fontWeight: 700, color: 'var(--color-primary)', whiteSpace: 'nowrap' }}>{names[start]}</span>
        <span style={{ fontSize: `${0.75 * labelScale}rem`, color: pending ? 'var(--color-accent)' : 'var(--text-secondary)', fontWeight: pending ? 700 : 400, whiteSpace: 'nowrap' }}>
          {`${end - start + 1} meses${pending ? ' · suelta para aplicar' : ''}`}
        </span>
        <span style={{ fontSize: `${0.75 * labelScale}rem`, fontWeight: 700, color: 'var(--color-primary)', whiteSpace: 'nowrap' }}>{names[end]}</span>
      </div>
      <div
        ref={trackRef}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        style={{ position: 'relative', height: '22px', cursor: 'pointer', touchAction: 'none', userSelect: 'none' }}
      >
        <div style={{ position: 'absolute', top: '50%', left: 0, right: 0, height: '6px', transform: 'translateY(-50%)', borderRadius: '999px', background: 'var(--border-color)' }} />
        <div style={{ position: 'absolute', top: '50%', height: '6px', transform: 'translateY(-50%)', borderRadius: '999px', background: 'var(--color-accent)', left: `${pct(start)}%`, width: `${Math.max(pct(end) - pct(start), 0)}%` }} />
        <div {...thumbProps('start', start)} />
        <div {...thumbProps('end', end)} />
      </div>
    </div>
  );
};

// Métodos de suavizado con su descripción (fuente única del menú).
const SMOOTHING_METHODS = [
  { win: null, label: 'Ninguno', desc: 'Serie original sin suavizado.' },
  { win: 3, label: '3M', desc: 'Promedio de los últimos 3 meses. Reduce el ruido mensual conservando el detalle de corto plazo.' },
  { win: 6, label: '6M', desc: 'Promedio de los últimos 6 meses. Elimina la variación estacional semestral y muestra la tendencia media.' },
  { win: 12, label: '12M', desc: 'Promedio anual de 12 meses. Elimina la estacionalidad y revela la tendencia estructural de largo plazo.' },
  { win: 'lowess', label: 'LOWESS', desc: 'Suavizado local que muestra la tendencia general de los datos dando mayor peso a los valores cercanos.' },
  { win: 'sg', label: 'Savitzky-Golay', desc: 'Ajuste polinómico local (ventana 7, orden 2) que suaviza conservando picos y valles mejor que el promedio.' },
];

// Modal de suavizado: un botón con el método activo abre la lista de métodos
// con descripciones; al pulsar uno se aplica de inmediato y se cierra.
const SmoothingMenu = ({ maWindow, onSelect, btnStyle }) => {
  const [isOpen, setIsOpen] = useState(false);
  const active = SMOOTHING_METHODS.find(m => m.win === maWindow) || SMOOTHING_METHODS[0];

  useEffect(() => {
    if (!isOpen) return undefined;
    const handleKey = (e) => { if (e.key === 'Escape') { e.preventDefault(); setIsOpen(false); } };
    document.addEventListener('keydown', handleKey);
    return () => document.removeEventListener('keydown', handleKey);
  }, [isOpen]);

  return (
    <>
      <button
        type="button"
        onClick={() => setIsOpen(true)}
        style={btnStyle(maWindow !== null)}
        title="Método de suavizado"
        aria-haspopup="dialog"
        aria-expanded={isOpen}
      >
        {`Suavizado: ${active.label} ▾`}
      </button>
      {isOpen && (
        <div
          role="dialog"
          aria-label="Método de suavizado"
          onClick={() => setIsOpen(false)}
          style={{
            position: 'fixed', inset: 0, backgroundColor: 'rgba(0,0,0,0.5)',
            zIndex: 9999, display: 'flex', alignItems: 'center',
            justifyContent: 'center', padding: '1rem'
          }}
        >
          <div
            onClick={e => e.stopPropagation()}
            style={{
              background: 'var(--bg-card)', border: '1px solid var(--border-color)',
              borderRadius: '12px', boxShadow: 'var(--shadow-lg)',
              padding: '1.1rem 1.1rem 0.9rem', width: '100%', maxWidth: '430px'
            }}
          >
            <h3 style={{ fontSize: '1rem', fontWeight: 700, color: 'var(--color-primary)', margin: '0 0 0.6rem' }}>
              Método de suavizado
            </h3>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.25rem' }}>
              {SMOOTHING_METHODS.map(m => {
                const selected = m.win === maWindow;
                return (
                  <button
                    key={String(m.win)}
                    onClick={() => { onSelect(m.win); setIsOpen(false); }}
                    style={{
                      display: 'flex', width: '100%', textAlign: 'left', gap: '0.6rem',
                      alignItems: 'flex-start', padding: '0.55rem 0.65rem', border: 'none',
                      borderRadius: '8px', cursor: 'pointer',
                      background: selected ? 'var(--color-accent-light, #eceef5)' : 'transparent'
                    }}
                    onMouseEnter={e => { if (!selected) e.currentTarget.style.backgroundColor = 'var(--bg-main)'; }}
                    onMouseLeave={e => { if (!selected) e.currentTarget.style.backgroundColor = 'transparent'; }}
                  >
                    <span style={{ fontSize: '0.82rem', fontWeight: 800, color: selected ? 'var(--color-accent)' : 'var(--text-primary)', minWidth: '110px' }}>
                      {selected ? `✓ ${m.label}` : m.label}
                    </span>
                    <span style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', lineHeight: 1.4 }}>
                      {m.desc}
                    </span>
                  </button>
                );
              })}
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: '0.7rem' }}>
              <button
                className="btn"
                onClick={() => setIsOpen(false)}
                style={{ padding: '0.4rem 1rem', fontSize: '0.85rem', fontWeight: 600 }}
              >
                Cerrar
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
};

const ChartLineTrend = ({ selectedFilters: requestedFilters, metricType: requestedMetric, onInitialLoad }) => {
  // Métrica con la que se pidieron los datos mostrados: rótulos y formato la siguen a ella, no a la
  // prop, para que al cambiar Cifras↔Tasa nunca aparezca una cifra absoluta rotulada como tasa.
  const [dataMetric, setDataMetric] = useState(requestedMetric);
  // Filtros con los que se pidieron los datos mostrados. Todo lo que se pinta (rótulos, periodo,
  // lugar, ámbito) sale de ellos, no de la prop: mientras carga una consulta nueva se sigue viendo
  // la anterior completa bajo el velo, nunca un rótulo nuevo con la cifra vieja.
  const [dataFilters, setDataFilters] = useState(requestedFilters);
  const selectedFilters = dataFilters;
  const metricType = dataMetric;
  const [data, setData] = useState([]);
  // true desde el inicio: antes de la primera respuesta no se muestra un "sin datos" falso
  const [loading, setLoading] = useState(true);
  // Pantalla completa: aquí el overlay es la propia tarjeta, así que se cierra sin fundido (0ms):
  // un fundido dejaría ver la tarjeta vacía detrás. SidebarLeft sí se desvanece (pinta la vista normal debajo).
  const [fsOpen, setFsOpen] = useState(false);
  const { mounted: isFullScreen, closing: fsClosing } = useExitAnimation(fsOpen, 140);
  const fsTriggerRef = useRef(null); // botón que abre la vista: recibe el foco al cerrar

  const [activeToggles, setActiveToggles] = useState({
    promedio: false,
    maximo: false,
    minimo: false,
    tendencia: false
  });

  // null | 3 | 6 | 12 | 'lowess' | 'sg'
  const [maWindow, setMAWindow] = useState(null);
  const [error, setError] = useState(false);
  const [retryKey, setRetryKey] = useState(0);

  // Rango confirmado del histórico (lo que ve la gráfica). null = periodo completo.
  const [brushRange, setBrushRange] = useState(null);
  // Borrador del slider: se mueve al arrastrar, se confirma al soltar.
  const [draftRange, setDraftRange] = useState(null);

  // Al llegar datos nuevos (filtros/dataset), volver al periodo completo.
  useEffect(() => {
    if (data.length > 0) {
      const full = { startIndex: 0, endIndex: data.length - 1 };
      setBrushRange(full);
      setDraftRange(full);
    } else {
      setBrushRange(null);
      setDraftRange(null);
    }
  }, [data]);

  const initialLoadCalled = useRef(false);
  const cardRef = useRef(null);


  useEffect(() => {
    if (!requestedFilters) return;

    const controller = new AbortController();
    setLoading(true);

    const dataset = requestedFilters.dataset || 'delitos';
    const isVictimas = dataset === 'victimas';
  const isAltoImpacto = dataset === 'alto_impacto';

    const params = new URLSearchParams();
    params.append("dataset", isAltoImpacto ? "delitos" : dataset);
    params.append("metric_type", requestedMetric);
    if (isAltoImpacto) {
      const ai = Array.isArray(requestedFilters.altoImpacto) ? requestedFilters.altoImpacto : [];
      params.append("altoImpacto", ai.join('|'));
    }
    if (requestedFilters.entidad && requestedFilters.entidad !== "All") params.append("entidad", requestedFilters.entidad);
    if (!isVictimas && requestedFilters.municipio && requestedFilters.municipio !== "All") params.append("municipio", requestedFilters.municipio);
    const bj = Array.isArray(requestedFilters.bienJuridico) ? requestedFilters.bienJuridico : [];
    const td = Array.isArray(requestedFilters.tipoDelito) ? requestedFilters.tipoDelito : [];
    const sd = Array.isArray(requestedFilters.subtipoDelito) ? requestedFilters.subtipoDelito : [];
    const mo = Array.isArray(requestedFilters.modalidad) ? requestedFilters.modalidad : [];
    const sx = Array.isArray(requestedFilters.sexo) ? requestedFilters.sexo : [];
    const re = Array.isArray(requestedFilters.rangoEdad) ? requestedFilters.rangoEdad : [];

    if (bj.length > 0) params.append("bienJuridico", bj.join('|'));
    if (td.length > 0) params.append("tipoDelito", td.join('|'));
    if (sd.length > 0) params.append("subtipoDelito", sd.join('|'));
    if (mo.length > 0) params.append("modalidad", mo.join('|'));
    if (sx.length > 0) params.append("sexo", sx.join('|'));
    if (re.length > 0) params.append("rangoEdad", re.join('|'));

    axios.get(`${API_URL}/api/incidencia_por_mes_historico?${params.toString()}`, { signal: controller.signal })
      .then(res => {
        setError(false);
        if (res.data) { setData(res.data); setDataMetric(requestedMetric); setDataFilters(requestedFilters); }
      })
      .catch(err => {
        if (axios.isCancel(err)) return;
        console.error("Error fetching incidencia por mes histórico", err);
        setError(true);
      })
      .finally(() => {
        // Cancelada: la petición nueva sigue en curso; no apagar la carga (evita un 'Sin datos' falso)
        if (controller.signal.aborted) return;
        setLoading(false);
        if (onInitialLoad && !initialLoadCalled.current) {
          initialLoadCalled.current = true;
          onInitialLoad();
        }
      });

    return () => controller.abort();
  }, [requestedFilters, requestedMetric, retryKey]);

  const dataset = selectedFilters?.dataset || 'delitos';
  const isVictimas = dataset === 'victimas';
  const isVictimasMun = dataset === 'victimas_mun';
  const isVictimasBase = isVictimas || isVictimasMun;
  const isAltoImpacto = dataset === 'alto_impacto';

  const formatValue = (val) => {
    if (val === 'N/D' || val === undefined || val === null) return 'N/D';
    const num = typeof val === 'number' ? val : parseFloat(val);
    if (isNaN(num)) return 'N/D';
    if (metricType === 'rate') {
      return new Intl.NumberFormat('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(num);
    }
    return new Intl.NumberFormat('es-MX', { maximumFractionDigits: 0 }).format(num);
  };

  // Índices confirmados clamped al tamaño actual de datos
  const brushStart = brushRange && data.length > 0
    ? Math.max(0, Math.min(brushRange.startIndex ?? 0, data.length - 1))
    : 0;
  const brushEnd = brushRange && data.length > 0
    ? Math.max(0, Math.min(brushRange.endIndex ?? data.length - 1, data.length - 1))
    : Math.max(0, data.length - 1);

  // Posición del borrador del slider (no toca la gráfica hasta confirmar)
  const draftStart = draftRange && data.length > 0
    ? Math.max(0, Math.min(draftRange.startIndex ?? 0, data.length - 1))
    : brushStart;
  const draftEnd = draftRange && data.length > 0
    ? Math.max(0, Math.min(draftRange.endIndex ?? data.length - 1, data.length - 1))
    : brushEnd;

  const isRangePending = draftRange && brushRange &&
    (draftRange.startIndex !== brushRange.startIndex || draftRange.endIndex !== brushRange.endIndex);

  const getExportData = () => {
    const valLabel = isVictimasBase ? "Víctimas" : "Incidencia";
    const actualValLabel = csvValueLabel(valLabel, metricType);
    const maLabel = maWindow === 'lowess'
      ? `LOWESS`
      : maWindow === 'sg'
        ? `Savitzky-Golay`
        : maWindow === 12
          ? `Suavizado (MA12)`
          : maWindow
            ? `Prom. Móvil ${maWindow}M`
            : null;

    const headers = maLabel
      ? ["Año-Mes", actualValLabel, maLabel]
      : ["Año-Mes", actualValLabel];

    // Exporta solo el rango visible del slider
    const dataForExport = visibleChartData.map(d => {
      const row = [d.name, d.value];
      if (maLabel) row.push(d.maValue !== null && d.maValue !== undefined ? d.maValue : '');
      return row;
    });
    return { headers, dataForExport };
  };

  const getExportFilename = () => {
    const base = isVictimasBase ? "historico_victimas" : (isAltoImpacto ? "historico_alto_impacto" : "historico_incidencia");
    if (!visibleChartData || visibleChartData.length === 0 || visibleChartData.length === data.length) {
      return `${base}.csv`;
    }
    const clean = (s) => String(s).replace(/\s+/g, '-');
    return `${base}_${clean(visibleChartData[0].name)}_a_${clean(visibleChartData[visibleChartData.length - 1].name)}.csv`;
  };

  const handleDownloadCSV = () => {
    const { headers, dataForExport } = getExportData();
    downloadCSV(
      getExportFilename(),
      dataForExport,
      headers,
      { ...selectedFilters, metricType }
    );
  };

  const handleCopyData = () => {
    const { headers, dataForExport } = getExportData();
    copyTableToClipboard(dataForExport, headers);
  };

  const chartTitle = `Histórico mensual de ${metricPhrase(dataset, metricType).toLowerCase()}`;

  const tooltipLabel = isVictimasBase ? 'Víctimas' : 'Incidencia';

  // Compute statistics + MA over the slider-visible range.
  // chartData = serie completa enriquecida; visibleChartData = recorte
  // [brushStart, brushEnd] usado en gráfica, stats y export.
  const { chartData, visibleChartData, averageValue, maxItem, minItem, slope } = useMemo(() => {
    const endIdx = data.length > 0 ? Math.min(brushEnd, data.length - 1) : -1;
    const startIdx = data.length > 0 ? Math.min(brushStart, Math.max(endIdx, 0)) : 0;
    const visibleRaw = endIdx >= 0 ? data.slice(startIdx, endIdx + 1) : [];

    const numericVisible = visibleRaw
      .map(d => ({ ...d, numericVal: typeof d.value === 'number' ? d.value : parseFloat(d.value) }))
      .filter(d => !isNaN(d.numericVal));

    if (numericVisible.length === 0) {
      return { chartData: data, visibleChartData: visibleRaw, averageValue: 0, maxItem: null, minItem: null, slope: 0 };
    }

    // 1. Promedio del rango visible
    const totalSum = numericVisible.reduce((sum, d) => sum + d.numericVal, 0);
    const averageValue = totalSum / numericVisible.length;

    // 2. Máximo del rango visible
    let maxItem = numericVisible[0];
    for (let i = 1; i < numericVisible.length; i++) {
      if (numericVisible[i].numericVal > maxItem.numericVal) maxItem = numericVisible[i];
    }

    // 3. Mínimo del rango visible
    let minItem = numericVisible[0];
    for (let i = 1; i < numericVisible.length; i++) {
      if (numericVisible[i].numericVal < minItem.numericVal) minItem = numericVisible[i];
    }

    // 4. Regresión lineal del rango visible para Tendencia
    const n = numericVisible.length;
    let sumX = 0, sumY = 0, sumXY = 0, sumXX = 0;
    for (let i = 0; i < n; i++) {
      sumX += i;
      sumY += numericVisible[i].numericVal;
      sumXY += i * numericVisible[i].numericVal;
      sumXX += i * i;
    }
    const denom = n * sumXX - sumX * sumX;
    const slope = denom !== 0 ? (n * sumXY - sumX * sumY) / denom : 0;
    const intercept = (sumY - slope * sumX) / n;

    // 5. Promedio Móvil calculado sobre el rango visible
    const computeMA = (windowSize) => {
      return numericVisible.map((d, i) => {
        if (i < windowSize - 1) return null;
        const slice = numericVisible.slice(i - windowSize + 1, i + 1);
        const avg = slice.reduce((s, x) => s + x.numericVal, 0) / windowSize;
        return { name: d.name, maValue: parseFloat(avg.toFixed(4)) };
      });
    };

    const maEntries = !maWindow
      ? null
      : maWindow === 'lowess'
        ? computeLowess(numericVisible)
        : maWindow === 'sg'
          ? computeSavitzkyGolay(numericVisible)
          : computeMA(maWindow);
    const maMap = {};
    if (maEntries) {
      maEntries.forEach(entry => {
        if (entry) maMap[entry.name] = entry.maValue;
      });
    }
    const trendMap = {};
    numericVisible.forEach((d, i) => {
      trendMap[d.name] = parseFloat((slope * i + intercept).toFixed(4));
    });

    const enrich = (d) => {
      const result = { ...d };
      if (trendMap[d.name] !== undefined) {
        result.trendValue = trendMap[d.name];
      }
      if (maWindow) {
        result.maValue = maMap[d.name] !== undefined ? maMap[d.name] : null;
      }
      return result;
    };

    const chartData = data.map(enrich);
    const visibleChartData = visibleRaw.map(enrich);

    return { chartData, visibleChartData, averageValue, maxItem, minItem, slope };
  }, [data, maWindow, brushStart, brushEnd]);

  // Lo que realmente pinta la gráfica: el rango confirmado
  const displayData = visibleChartData && visibleChartData.length > 0 ? visibleChartData : chartData;

  // Factor de escala fullscreen (1 en vista normal)
  const fsScale = useFullscreenScale(isFullScreen);
  const F = (base) => scaleSize(base, fsScale);

  const trendColor = slope >= 0 ? '#ef4444' : '#10b981';

  const handleToggle = (key) => {
    setActiveToggles(prev => ({ ...prev, [key]: !prev[key] }));
  };

  const toggleButtons = [
    { key: 'promedio', label: 'Promedio' },
    { key: 'maximo', label: 'Máximo' },
    { key: 'minimo', label: 'Mínimo' },
    { key: 'tendencia', label: 'Tendencia' }
  ];

  // `grande`: en pantalla completa los controles pasan de 12 a 14 px (el lienzo es mucho mayor)
  const btnStyle = (active, grande = false) => ({
    padding: grande ? '0.35rem 0.85rem' : '0.25rem 0.55rem',
    fontSize: grande ? '0.875rem' : '0.75rem',
    fontWeight: 600,
    borderRadius: '6px',
    cursor: 'pointer',
    transition: 'background-color 160ms ease, border-color 160ms ease, color 160ms ease',
    // Inactivos discretos (sin caja) para no competir con el título; el activo se marca en azul
    border: active ? '1px solid var(--color-accent)' : '1px solid transparent',
    background: active ? 'var(--color-accent)' : 'var(--bg-main)',
    color: active ? '#ffffff' : 'var(--text-secondary)',
    boxShadow: active ? '0 1px 3px rgba(69,89,147,0.25)' : 'none',
  });

  // Cuando hay MA activo la serie original se atenúa
  const originalOpacity = maWindow ? 0.3 : 1;
  const originalFillOpacity = maWindow ? 0.08 : 1;

  const maLabel = maWindow === 'lowess' ? 'LOWESS' : maWindow === 'sg' ? 'Savitzky-Golay' : maWindow === 12 ? 'MA 12M' : maWindow ? `MA ${maWindow}M` : '';

  return (
    <div 
      ref={cardRef} 
      className={isFullScreen ? `fullscreen-immersive-overlay${fsClosing ? ' is-closing' : ''}` : 'trend-root'}
    >
      {isFullScreen ? (
        <FullScreenHeader
          periodMode="history"
          title={chartTitle}
          selectedFilters={selectedFilters}
          metricType={metricType}
          onClose={() => setFsOpen(false)}
          returnFocusRef={fsTriggerRef}
          extraActions={
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', flexWrap: 'wrap' }}>
              {/* Toggles estadísticos */}
              <div style={{ display: 'flex', gap: '0.35rem' }}>
                {toggleButtons.map((btn) => (
                  <button
                    key={btn.key}
                    type="button"
                    aria-pressed={activeToggles[btn.key]}
                    onClick={() => handleToggle(btn.key)}
                    style={btnStyle(activeToggles[btn.key], true)}
                  >
                    {btn.label}
                  </button>
                ))}
              </div>

              {/* Separador visual */}
              <div style={{ width: '1px', height: '20px', background: 'var(--border-color)' }} />

              {/* Menú de suavizado */}
              <SmoothingMenu maWindow={maWindow} onSelect={(win) => setMAWindow(win)} btnStyle={(a) => btnStyle(a, true)} />

              {/* Separador visual */}
              <div style={{ width: '1px', height: '20px', background: 'var(--border-color)' }} />

              <ExportMenu subject={chartTitle}
                elementRef={cardRef}
                imageFilename={isVictimasBase ? "historico_victimas.png" : "historico_incidencia.png"}
                onDownloadCSV={handleDownloadCSV}
                onCopyTable={handleCopyData}
              />
            </div>
          }
        />
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.4rem', marginBottom: '0.5rem' }}>
          {/* Fila 1: Título y Acciones */}
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', paddingRight: '0.2rem' }}>
            <div style={{ minWidth: 0 }}>
              <h2 style={{ fontSize: '1rem', fontWeight: 600, color: 'var(--color-primary)', margin: 0 }}>
                {chartTitle}
              </h2>
              {/* La serie siempre trae todos los meses: se dice cuando hay meses filtrados en el resto del tablero */}
              {monthsLabel(selectedFilters?.meses) && (
                <div className="card-period">Serie completa: no aplica el filtro de meses</div>
              )}
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
              <ExportMenu subject={chartTitle}
                elementRef={cardRef}
                imageFilename={isVictimasBase ? "historico_victimas.png" : "historico_incidencia.png"}
                onDownloadCSV={handleDownloadCSV}
                onCopyTable={handleCopyData}
              />
              <button
                type="button"
                className="card-icon-btn"
                title="Ver en pantalla completa"
                aria-label={`Ver en pantalla completa: ${chartTitle}`}
                ref={fsTriggerRef}
                onClick={() => setFsOpen(true)}
              >
                <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7" />
                </svg>
              </button>
            </div>
          </div>

          {/* Fila 2: Toggles de filtros/promedios */}
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', flexWrap: 'wrap' }}>
            {/* Toggles estadísticos */}
            <div style={{ display: 'flex', gap: '0.35rem' }}>
              {toggleButtons.map((btn) => (
                <button
                  key={btn.key}
                  type="button"
                    aria-pressed={activeToggles[btn.key]}
                    onClick={() => handleToggle(btn.key)}
                  style={btnStyle(activeToggles[btn.key])}
                >
                  {btn.label}
                </button>
              ))}
            </div>

            {/* Separador visual (oculto en celular: ahí "Suavizado" baja de renglón y el separador quedaba suelto) */}
            <div className="trend-sep" aria-hidden="true" />

            {/* Menú de suavizado */}
            <SmoothingMenu maWindow={maWindow} onSelect={(win) => setMAWindow(win)} btnStyle={btnStyle} />
          </div>
        </div>
      )}

      {/* Alto de la gráfica en index.css (.trend-chart-area): en escritorio cede alto para que el
          deslizador quepa en la tarjeta; en tablet/móvil conserva un mínimo real */}
      <div className="trend-chart-area">
        {loading && <LoadingSpinner size="md" />}
        {!loading && error && <EmptyState variant="error" onRetry={() => setRetryKey(k => k + 1)} />}
        {!loading && !error && data.length === 0 && <EmptyState />}
        <ResponsiveContainer width="100%" height="100%">
          <ComposedChart
            title={chartTitle}
            data={displayData}
            margin={{ top: 20, right: 30, left: 0, bottom: 20 }}
          >
            <defs>
              <linearGradient id="colorValue" x1="0" y1="0" x2="0" y2="1">
                <stop offset="5%" stopColor="var(--color-accent)" stopOpacity={0.3} />
                <stop offset="95%" stopColor="var(--color-accent)" stopOpacity={0} />
              </linearGradient>
            </defs>
            <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="var(--border-color)" />
            <XAxis
              dataKey="name"
              tick={{ fontSize: F(12), fill: 'var(--text-secondary)' }}
              axisLine={false}
              tickLine={false}
              tickMargin={F(10)}
              ticks={displayData.length <= 24 ? undefined : displayData
                .filter((d, i, arr) => i === arr.findIndex(x => x.year === d.year))
                .map(d => d.name)}
              tickFormatter={(name) => {
                if (displayData.length <= 24) return name;
                const parts = name.split(' ');
                return parts[parts.length - 1];
              }}
            />
            <YAxis
              tick={{ fontSize: F(12), fill: 'var(--text-secondary)' }}
              axisLine={false}
              tickLine={false}
              tickMargin={F(6)}
              width={F(52)}
              tickFormatter={(val) => {
                if (metricType === 'rate') return val.toLocaleString('es-MX', { minimumFractionDigits: 0, maximumFractionDigits: 1 });
                // Sin redondeo engañoso: 1,500 → "1.5 mil" (no "2 mil"); múltiplos exactos sin decimal
                const compact = (n) => (Number.isInteger(n) ? String(n) : n.toFixed(2).replace(/\.?0+$/, ''));
                const abs = Math.abs(val), sign = val < 0 ? '-' : '';
                if (abs >= 1_000_000) return `${sign}${compact(abs / 1_000_000)} M`;
                if (abs >= 1_000) return `${sign}${compact(abs / 1_000)} mil`;
                return val;
              }}
            />
            <Tooltip
              isAnimationActive={false}
              separator=": "
              contentStyle={{ borderRadius: '8px', border: 'none', boxShadow: 'var(--shadow-md)', fontSize: F(12) }}
              formatter={(value, name) => {
                if (name === 'value') return [formatValue(value), tooltipLabel];
                if (name === 'maValue') return [formatValue(value), maLabel];
                if (name === 'trendValue') return [formatValue(value), 'Tendencia'];
                return [formatValue(value), name];
              }}
            />

            {/* Serie original — se atenúa cuando el MA está activo */}
            <Area
              type="monotone"
              dataKey="value"
              stroke="var(--color-accent)"
              strokeWidth={maWindow ? 1.5 : 3}
              strokeOpacity={originalOpacity}
              fillOpacity={originalFillOpacity}
              fill="url(#colorValue)"
              {...CHART_ANIM}
              activeDot={maWindow ? false : { r: 6, fill: 'var(--color-accent)', stroke: 'white', strokeWidth: 2 }}
            />

            {/* Línea de Promedio Móvil */}
            {maWindow && (
              <Line
                type="monotone"
                dataKey="maValue"
                stroke="var(--color-accent)"
                strokeWidth={2.5}
                dot={false}
                activeDot={{ r: 5, fill: 'var(--color-accent)', stroke: 'white', strokeWidth: 2 }}
                connectNulls={false}
                name="maValue"
                {...CHART_ANIM}
              />
            )}

            {/* Promedio global */}
            {activeToggles.promedio && averageValue > 0 && (
              <ReferenceLine
                y={averageValue}
                stroke="#64748b"
                strokeDasharray="4 4"
                strokeWidth={1.5}
                label={{
                  value: `Promedio: ${formatValue(averageValue)}`,
                  position: 'top',
                  fill: 'var(--text-secondary)',
                  fontSize: F(12),
                  fontWeight: 600
                }}
              />
            )}

            {/* Máximo */}
            {activeToggles.maximo && maxItem && (
              <>
                <ReferenceLine
                  y={maxItem.numericVal}
                  stroke="#ef4444"
                  strokeDasharray="3 3"
                  strokeWidth={1}
                />
                <ReferenceDot
                  x={maxItem.name}
                  y={maxItem.numericVal}
                  r={5}
                  fill="#ef4444"
                  stroke="white"
                  strokeWidth={1.5}
                  label={{
                    value: `Máx: ${formatValue(maxItem.numericVal)} (${maxItem.name})`,
                    position: 'top',
                    fill: '#ef4444',
                    fontSize: F(12),
                    fontWeight: 700
                  }}
                />
              </>
            )}

            {/* Mínimo */}
            {activeToggles.minimo && minItem && (
              <>
                <ReferenceLine
                  y={minItem.numericVal}
                  stroke="#22c55e"
                  strokeDasharray="3 3"
                  strokeWidth={1}
                />
                <ReferenceDot
                  x={minItem.name}
                  y={minItem.numericVal}
                  r={5}
                  fill="#22c55e"
                  stroke="white"
                  strokeWidth={1.5}
                  label={{
                    value: `Mín: ${formatValue(minItem.numericVal)} (${minItem.name})`,
                    position: 'bottom',
                    fill: '#22c55e',
                    fontSize: F(12),
                    fontWeight: 700
                  }}
                />
              </>
            )}

            {/* Tendencia lineal */}
            {activeToggles.tendencia && (
              <Line
                type="monotone"
                dataKey="trendValue"
                stroke={trendColor}
                strokeWidth={2}
                strokeDasharray="5 5"
                dot={false}
                activeDot={false}
                name="trendValue"
                {...CHART_ANIM}
              />
            )}

          </ComposedChart>
        </ResponsiveContainer>
      </div>

      {/* Slider de rango: actualiza la gráfica al soltar */}
      {data.length >= 5 && (
        <RangeSlider
          count={data.length}
          start={draftStart}
          end={draftEnd}
          names={data.map(d => d.name)}
          pending={isRangePending}
          labelScale={fsScale}
          onDraft={(s, e) => setDraftRange({ startIndex: s, endIndex: e })}
          onCommit={(s, e) => setBrushRange({ startIndex: s, endIndex: e })}
        />
      )}
    </div>
  );
};

export default memo(ChartLineTrend);
