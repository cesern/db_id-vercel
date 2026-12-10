import React, { useState, useEffect, useMemo, useRef, useId } from 'react';
import axios from 'axios';
import { API_URL } from '../api';
import { LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, Legend, Customized, usePlotArea, ReferenceLine, ReferenceDot } from 'recharts';
import ExportMenu from './ExportMenu';
import FullScreenHeader from './FullScreenHeader';
import { downloadCSV, copyTableToClipboard } from '../utils/exportUtils';
import { useFullscreenScale, scaleSize } from '../utils/fullscreenScale';
import { PREFERS_REDUCED_MOTION } from '../utils/motion';
import { useExitAnimation } from '../utils/useExitAnimation';
import { csvValueLabel } from '../utils/labels';
import { useDialogFocus } from '../utils/useDialogFocus';
import { toast } from 'sonner';
import { ejeRanking, resumenPosiciones, notaEmpate, columnasBalanceadas, accionesEnLaMismaFila, indicesMarcas } from '../utils/rankings';
import { purgarSeleccion } from '../utils/filtrosCascada';
import MultiSelectDropdown from './MultiSelectDropdown';
import SearchableSelect from './SearchableSelect';
import LoadingSpinner from './LoadingSpinner';
import EmptyState from './EmptyState';

// Ayuda "Cómo leer el ranking": diálogo con foco atrapado, Escape y foco de vuelta al botón
const RankingHelp = ({ onClose }) => {
  const titleId = useId();
  const panelRef = useRef(null);
  const closeRef = useRef(null);
  useDialogFocus(true, { containerRef: panelRef, initialFocusRef: closeRef, onEscape: onClose });
  const p = { fontSize: '0.875rem', color: 'var(--text-secondary)', lineHeight: 1.6, margin: '0 0 0.75rem' };
  return (
    <div
      className="modal-backdrop"
      style={{ position: 'fixed', inset: 0, backgroundColor: 'rgba(8, 28, 58, 0.55)', zIndex: 9999, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '1rem' }}
      onClick={onClose}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="modal-panel"
        style={{ backgroundColor: 'white', padding: '1.5rem', borderRadius: '12px', maxWidth: '520px', width: '100%', maxHeight: '90vh', overflowY: 'auto', boxShadow: 'var(--shadow-lg)' }}
        onClick={e => e.stopPropagation()}
      >
        <h2 id={titleId} style={{ fontSize: '1.15rem', fontWeight: 700, margin: '0 0 0.75rem', color: 'var(--text-primary)' }}>Cómo leer el ranking</h2>
        <p style={p}>La línea muestra el lugar que ocupa la entidad entre las 32 en cada periodo. El <strong>1</strong> es la entidad con más delitos o víctimas (o mayor tasa); el <strong>32</strong>, la que tiene menos. Por eso la línea sube cuando la incidencia empeora frente al resto del país.</p>
        <p style={p}>Las dos líneas punteadas separan tres niveles: lugares 1–10, 11–20 y 21–32.</p>
        <p style={p}><strong>Anual</strong> compara años completos; <strong>Acumulado</strong>, de enero al mes de corte de cada año; <strong>Mensual</strong>, mes por mes. Un año marcado como parcial (por ejemplo "Ene–Ago") aún no tiene todos sus meses publicados.</p>
        <p style={{ ...p, marginBottom: '1.25rem' }}>Los filtros de esta vista son independientes de los del tablero.</p>
        <button ref={closeRef} type="button" className="btn btn-primary" onClick={onClose} style={{ width: '100%', display: 'flex', justifyContent: 'center', fontWeight: 600 }}>Entendido</button>
      </div>
    </div>
  );
};

const CustomTooltip = ({ active, payload, label, metricType, selectedEntidad, dataset, fs = 1, partialYears = {}, nivel = 'entidad' }) => {
  if (active && payload && payload.length) {
    const data = payload[0].payload;
    const top3 = data._top3 || [];

    const highlighted = [...payload].sort((a, b) => a.value - b.value);
    const toShow = highlighted.filter(p => p.name === selectedEntidad);

    const metricLabel = dataset === 'delitos' ? 'delitos' : 'víctimas';
    const formatVal = (val) => {
      if (val === null || val === undefined) return '';
      const numStr = Number(val).toLocaleString('es-MX');
      return metricType === 'rate' ? `${numStr} por 100 mil hab.` : `${numStr} ${metricLabel}`;
    };

    const parts = label.split('-');
    const months = ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'];
    const displayLabel = parts.length > 1 ? `${months[parseInt(parts[1]) - 1]} ${parts[0]}` : label;

    return (
      <div style={{ background: 'rgba(255, 255, 255, 0.95)', border: '1px solid rgba(0,0,0,0.1)', padding: '12px', borderRadius: '8px', boxShadow: '0 4px 6px -1px rgba(0, 0, 0, 0.1)', minWidth: '220px' }}>
        <p style={{ fontWeight: '700', margin: '0 0 10px 0', fontSize: `${14 * fs}px`, color: '#1e293b', borderBottom: '1px solid #e2e8f0', paddingBottom: '6px', textTransform: 'capitalize' }}>
          {displayLabel}
          {/* Año aún incompleto en la fuente: "2026 (Ene–Ago, año parcial)" */}
          {partialYears[label] && (
            <span style={{ textTransform: 'none' }}> ({partialYears[label]}, año parcial)</span>
          )}
        </p>

        <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', marginBottom: '12px' }}>
          {toShow.length === 0 && (
            <span style={{ fontSize: `${13 * fs}px`, color: '#64748b' }}>Sin datos para {selectedEntidad}</span>
          )}
          {toShow.map((entry, index) => {
            const total = data[entry.name + '_total'];
            return (
              <div key={index}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: `${13 * fs}px` }}>
                  <span style={{ width: '8px', height: '8px', borderRadius: '50%', backgroundColor: entry.color }}></span>
                  <span style={{ color: '#0f172a', fontWeight: '700' }}>
                    {entry.name}
                  </span>
                  <span className="tabular" style={{ fontWeight: '700', color: 'var(--color-accent)', marginLeft: 'auto', whiteSpace: 'nowrap' }}>
                    #{entry.value}
                    {/* Municipios: el lugar siempre con su total ("#12 de 2,476") */}
                    {nivel === 'municipio' && typeof data[entry.name + '_n'] === 'number' && (
                      <span style={{ fontWeight: 600, color: '#64748b' }}> de {data[entry.name + '_n'].toLocaleString('es-MX')}</span>
                    )}
                  </span>
                </div>
                <div style={{ fontSize: `${12 * fs}px`, color: '#64748b', marginLeft: '14px' }}>
                  Incidencia: <span style={{ fontWeight: '600' }}>{formatVal(total)}</span>
                </div>
              </div>
            );
          })}
        </div>

        {top3.length > 0 && (
          <div style={{ borderTop: '1px dashed #cbd5e1', paddingTop: '8px' }}>
            <p style={{ fontSize: `${12 * fs}px`, fontWeight: '700', color: '#475569', margin: '0 0 6px 0', textTransform: 'uppercase' }}>Top 3 Nacional</p>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
              {top3.map((t, idx) => (
                <div key={idx} style={{ display: 'flex', justifyContent: 'space-between', gap: '12px', fontSize: `${12 * fs}px` }}>
                  {/* minWidth 0: sin él la elipsis no actúa y el nombre se encimaba con la cifra */}
                  <span style={{ color: '#475569', display: 'flex', gap: '4px', minWidth: 0, maxWidth: nivel === 'municipio' ? '190px' : '160px' }}>
                    <span style={{ fontWeight: '700', flexShrink: 0 }}>#{t.rank}</span>
                    {/* Municipios: con su entidad (hay nombres repetidos entre estados) */}
                    <span title={t.name} style={{ minWidth: 0, overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis' }}>{nivel === 'municipio' ? t.name : t.name.split(',')[0]}</span>
                  </span>
                  <span className="tabular" style={{ color: '#64748b', fontWeight: '600', flexShrink: 0, whiteSpace: 'nowrap' }}>{formatVal(t.total)}</span>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    );
  }
  return null;
};

// Sentido del eje Y (reversed: 1 arriba). Rótulos verticales discretos en el canal del eje.
// Recharts 3: el área de la gráfica se lee con usePlotArea (Customized ya no pasa offset).
const AxisDirection = ({ axisWidth, gutter, fontSize }) => {
  const area = usePlotArea();
  if (!area) return null;
  const x = area.x - axisWidth - gutter / 2;
  const common = { fontSize, fontWeight: 600, fill: 'var(--text-secondary)', letterSpacing: '0.06em', dominantBaseline: 'central' };
  // Si la gráfica es baja, las frases completas se enciman a la mitad del eje: se acortan
  const full = ['MÁS INCIDENCIA →', '← MENOS INCIDENCIA'];
  const textW = (t) => t.length * fontSize * 0.72; // mayúsculas + espaciado de letras
  const fits = textW(full[0]) + textW(full[1]) + 16 <= area.height;
  const [top, bottom] = fits ? full : ['MÁS →', '← MENOS'];
  return (
    <g aria-hidden="true">
      <text {...common} transform={`translate(${x},${area.y}) rotate(-90)`} textAnchor="end">{top}</text>
      <text {...common} transform={`translate(${x},${area.y + area.height}) rotate(-90)`} textAnchor="start">{bottom}</text>
    </g>
  );
};

// Eje recortado de un municipio: tramo de eje con muescas en los extremos y la leyenda "Lugares 50–130
// de 2,478", dentro del SVG (así también viaja en el PNG exportado).
const CorteDeEje = ({ desde, hasta, de, fontSize }) => {
  const area = usePlotArea();
  if (!area) return null;
  const x = area.x;
  const y0 = area.y;
  const y1 = area.y + area.height;
  const muesca = (y, dir) => `M ${x} ${y} L ${x - 3} ${y + dir * 2.5} L ${x + 3} ${y + dir * 5.5} L ${x} ${y + dir * 8}`;
  const trazo = { stroke: '#94a3b8', strokeWidth: 1.5, fill: 'none', strokeLinecap: 'round' };
  const n = (v) => v.toLocaleString('es-MX');
  return (
    <g aria-hidden="true">
      <line x1={x} y1={y0 + 8} x2={x} y2={y1 - 8} {...trazo} />
      {desde > 1 && <path d={muesca(y0, 1)} {...trazo} />}
      <path d={muesca(y1, -1)} {...trazo} />
      <text x={x} y={y0 - 8} fontSize={fontSize} fontWeight={600} fill="var(--text-secondary)">
        Lugares {n(desde)}–{n(hasta)} de {n(de)}
      </text>
    </g>
  );
};

// Lista desplegable de periodos adicionales en las tarjetas de posición.
// El control dice qué hará ("+N periodos más" / "Ocultar periodos") y la flecha gira;
// la lista aparece sin animar la altura (acción de uso frecuente).
const MorePeriods = ({ items, formatPeriodLabel, formatCardValue }) => {
  const [open, setOpen] = useState(false);
  const listId = useId();
  return (
    <div style={{ width: '100%', textAlign: 'center' }}>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={listId}
        onClick={() => setOpen(v => !v)}
        style={{
          display: 'inline-flex', alignItems: 'center', gap: '0.3rem', minHeight: '28px',
          background: 'none', border: 'none', cursor: 'pointer', padding: '2px 8px', borderRadius: '6px',
          fontSize: '0.75rem', fontWeight: 600, color: 'var(--color-accent)'
        }}
      >
        {open ? 'Ocultar periodos' : `+${items.length} ${items.length === 1 ? 'periodo' : 'periodos'} más`}
        <svg aria-hidden="true" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"
          style={{ transition: 'transform 160ms cubic-bezier(0.23, 1, 0.32, 1)', transform: open ? 'rotate(180deg)' : 'none' }}>
          <path d="M6 9l6 6 6-6" />
        </svg>
      </button>
      {open && (
        <div id={listId} style={{ display: 'flex', flexDirection: 'column', gap: '2px', marginTop: '0.3rem', maxHeight: '120px', overflowY: 'auto' }}>
          {items.map((item) => (
            <span key={item.period} className="tabular" style={{ fontSize: '0.78rem', color: 'var(--text-secondary)' }}>
              <strong style={{ color: 'var(--text-primary)' }}>{formatPeriodLabel(item.period)}</strong>: {formatCardValue(item.total)}
            </span>
          ))}
        </div>
      )}
    </div>
  );
};

// Peor y mejor lugar de la serie: color de su marca en la gráfica y de su tarjeta
const MARCAS = [
  { clave: 'peor', texto: 'Peor', color: '#b91c1c', fondo: '#fef2f2' },
  { clave: 'mejor', texto: 'Mejor', color: '#047857', fondo: '#ecfdf5' },
];

// Con puntero táctil se toca; con ratón se hace clic
const TACTIL = typeof window !== 'undefined' && !!window.matchMedia && window.matchMedia('(pointer: coarse)').matches;

const NOMBRE_CONJUNTO = { delitos: 'Delitos', victimas: 'Víctimas', victimas_mun: 'Víctimas Municipios' };
const NO_MUNICIPIO = /^(no especificado|otros municipios)$/i;

const HistoryRankings = () => {
  const [selectedEntidad, setSelectedEntidad] = useState('Sonora');
  const [dataset, setDataset] = useState('delitos');
  const [temporalidad, setTemporalidad] = useState('anual');
  const [mesAcumulado, setMesAcumulado] = useState('Agosto');
  const [metricType, setMetricType] = useState('absolute');
  const [isFading, setIsFading] = useState(false);
  const [rankingData, setRankingData] = useState([]);
  // false hasta la primera respuesta: antes no se afirma "No hay datos" (era un vacío falso de ~2 s)
  const [hasLoaded, setHasLoaded] = useState(false);
  // La consulta falló: error con reintento (antes quedaba a la vista la línea de la consulta anterior)
  const [error, setError] = useState(false);
  const [retryKey, setRetryKey] = useState(0);
  const [isModalOpen, setIsModalOpen] = useState(false);
  const headerRef = useRef(null);
  // Pantalla completa: aquí el overlay es la propia tarjeta, así que se cierra sin fundido (0ms):
  // un fundido dejaría ver la tarjeta vacía detrás. SidebarLeft sí se desvanece (pinta la vista normal debajo).
  const [fsOpen, setFsOpen] = useState(false);
  const { mounted: isFullScreen, closing: fsClosing } = useExitAnimation(fsOpen, 140);
  const fsTriggerRef = useRef(null); // botón que abre la vista: recibe el foco al cerrar

  // Factor de escala fullscreen (1 en vista normal)
  const fsScale = useFullscreenScale(isFullScreen);
  const F = (base) => scaleSize(base, fsScale);


  const [filters, setFilters] = useState({
    bienJuridico: [], tipoDelito: [], subtipoDelito: [], modalidad: [], sexo: [], rangoEdad: []
  });

  const [applied, setApplied] = useState({
    dataset: 'delitos', temporalidad: 'anual', metricType: 'absolute', mesAcumulado: 'Agosto',
    filters: { bienJuridico: [], tipoDelito: [], subtipoDelito: [], modalidad: [], sexo: [], rangoEdad: [] }
  });

  // Municipio de Sonora cuyo lugar NACIONAL se sigue ('' = todo el estado: ranking de entidades).
  // Solo existe con entidad Sonora y en conjuntos con municipios (Víctimas no los tiene).
  const [selectedMunicipio, setSelectedMunicipio] = useState('');
  const [municipiosSonora, setMunicipiosSonora] = useState([]);
  const conMunicipios = applied.dataset !== 'victimas';
  const nivel = selectedEntidad === 'Sonora' && selectedMunicipio && conMunicipios ? 'municipio' : 'entidad';
  // Clave de la serie en los datos ("Cajeme, Sonora" | "Sonora") y nombre para rótulos
  const serieName = nivel === 'municipio' ? `${selectedMunicipio}, Sonora` : selectedEntidad;
  const serieLabel = nivel === 'municipio' ? selectedMunicipio : selectedEntidad;
  // A qué consulta corresponden los datos cargados: mientras no coincida con lo elegido, está cargando
  const reqKey = `${nivel}|${nivel === 'municipio' ? selectedMunicipio : ''}`;
  const [dataKey, setDataKey] = useState('entidad|');
  // Lo aplicado con que se pidieron los datos en pantalla: rótulos, unidades y CSV salen de aquí,
  // no de `applied` (que cambia antes de que llegue la respuesta)
  const [shown, setShown] = useState(applied);
  const cargandoSerie = dataKey !== reqKey || shown !== applied;
  // Serie de los datos YA cargados: mientras llega la de otro municipio, tarjetas, CSV y tabla siguen con
  // la anterior (bajo el atenuado) en vez de desaparecer y mover la gráfica
  const [dataNivel, dataMun] = dataKey.split('|');
  const serieDatos = dataNivel === 'municipio' ? `${dataMun}, Sonora` : selectedEntidad;
  // Marcas del lugar peor y mejor sobre la línea: apagadas al entrar
  const [marcas, setMarcas] = useState({ peor: false, mejor: false });
  // Ancho de la gráfica: con poco espacio por periodo se muestra una marca de cada k (siempre el último)
  const chartBoxRef = useRef(null);
  const [anchoGrafica, setAnchoGrafica] = useState(0);
  // Datos cuyo trazo ya se animó: alternar Peor/Mejor no vuelve a dibujar la línea (solo datos nuevos)
  const [animado, setAnimado] = useState(null);
  const uidTarjetas = useId();
  // Ancho del bloque de filtros: reparte los selectores en filas parejas (ver columnasBalanceadas)
  const filtrosRef = useRef(null);
  const [anchoFiltros, setAnchoFiltros] = useState(0);

  const [options, setOptions] = useState({
    entidades: ['Sonora'],
    bienesJuridicos: [], tiposDelito: [], subtiposDelito: [], modalidades: [], sexos: [], rangosEdad: []
  });

  // Opciones en cascada según lo ELEGIDO (como el tablero): elegir un Bien jurídico acota Tipo, Subtipo y
  // Modalidad sin esperar a Aplicar, y lo que deja de ser válido se quita. Sin entidad ni año: el ranking
  // es nacional y abarca todos los años.
  useEffect(() => {
    const controller = new AbortController();
    const params = { dataset };
    if (filters.bienJuridico.length > 0) params.bienJuridico = filters.bienJuridico.join('|');
    if (filters.tipoDelito.length > 0) params.tipoDelito = filters.tipoDelito.join('|');
    if (filters.subtipoDelito.length > 0) params.subtipoDelito = filters.subtipoDelito.join('|');
    if (filters.sexo.length > 0) params.sexo = filters.sexo.join('|');
    if (filters.rangoEdad.length > 0) params.rangoEdad = filters.rangoEdad.join('|');

    axios.get(`${API_URL}/api/filtros`, { params, signal: controller.signal })
      .then(res => {
        if (!res.data) return;
        setOptions({
          entidades: res.data.entidades || ['Sonora'],
          bienesJuridicos: res.data.bienesJuridicos || [],
          tiposDelito: res.data.tiposDelito || [],
          subtiposDelito: res.data.subtiposDelito || [],
          modalidades: res.data.modalidades || [],
          sexos: res.data.sexos || [],
          rangosEdad: res.data.rangosEdad || []
        });
        setFilters(prev => purgarSeleccion(prev, res.data));
      })
      .catch(err => {
        if (axios.isCancel(err)) return; // reemplazada por una consulta más nueva
        console.error('Error fetching options', err);
        toast.error('No se pudieron cargar las opciones de los filtros', { id: 'filtros-error' });
      });
    return () => controller.abort();
  }, [dataset, filters.bienJuridico, filters.tipoDelito, filters.subtipoDelito, filters.sexo, filters.rangoEdad]);

  useEffect(() => {
    const el = filtrosRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(([e]) => setAnchoFiltros(Math.round(e.contentRect.width)));
    ro.observe(el);
    return () => ro.disconnect();
  }, [isFullScreen]);

  useEffect(() => {
    const el = chartBoxRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(([e]) => setAnchoGrafica(Math.round(e.contentRect.width)));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    if (applied.dataset === 'victimas') return undefined; // sin municipios: el selector queda deshabilitado
    const controller = new AbortController();
    axios.get(`${API_URL}/api/filtros`, { params: { dataset: applied.dataset, entidad: 'Sonora' }, signal: controller.signal })
      .then(res => {
        const lista = (res.data?.municipios || []).filter(m => !NO_MUNICIPIO.test(String(m).trim()));
        setMunicipiosSonora(lista);
        // El municipio elegido no existe en este conjunto: se vuelve a todo el estado y se dice
        setSelectedMunicipio(prev => {
          if (!prev || lista.includes(prev)) return prev;
          toast(`Se volvió a Todo el estado: ${NOMBRE_CONJUNTO[applied.dataset]} no tiene datos de ${prev}`, { id: 'rankings-municipio' });
          return '';
        });
      })
      .catch(err => { if (!axios.isCancel(err)) console.error('Error fetching municipios de Sonora', err); });
    return () => controller.abort();
  }, [applied.dataset]);

  useEffect(() => {
    const controller = new AbortController();
    const fetchRanking = async () => {
      setIsFading(true);
      try {
        const params = {
          dataset: applied.dataset,
          nivel,
          temporalidad: applied.temporalidad === 'acumulado' ? 'anual' : applied.temporalidad,
          metric_type: applied.metricType
        };
        // Municipio: lugar entre todos los municipios del país; el backend devuelve su serie y el top 3
        if (nivel === 'municipio') params.municipios_sonora = selectedMunicipio;
        if (applied.temporalidad === 'acumulado') {
          const mesesList = ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'];
          const mIndex = mesesList.indexOf(applied.mesAcumulado);
          const selectedMonths = mesesList.slice(0, mIndex + 1).join(',');
          params.meses = selectedMonths;
        }
        if (applied.filters.bienJuridico.length > 0) params.bienJuridico = applied.filters.bienJuridico.join('|');
        if (applied.filters.tipoDelito.length > 0) params.tipoDelito = applied.filters.tipoDelito.join('|');
        if (applied.filters.subtipoDelito.length > 0) params.subtipoDelito = applied.filters.subtipoDelito.join('|');
        if (applied.filters.modalidad.length > 0) params.modalidad = applied.filters.modalidad.join('|');
        if (applied.filters.sexo.length > 0) params.sexo = applied.filters.sexo.join('|');
        if (applied.filters.rangoEdad.length > 0) params.rangoEdad = applied.filters.rangoEdad.join('|');

        const res = await axios.get(`${API_URL}/api/ranking_historico`, { params, signal: controller.signal });
        setRankingData(Array.isArray(res.data) ? res.data : []);
        setDataKey(reqKey);
        setShown(applied);
        setError(false);
      } catch (err) {
        if (axios.isCancel(err)) return; // reemplazada por una consulta más nueva
        console.error("Error fetching ranking", err);
        setError(true);
      } finally {
        // Cancelada: la consulta nueva sigue en curso y ella apaga el atenuado
        if (!controller.signal.aborted) {
          setHasLoaded(true);
          setTimeout(() => setIsFading(false), 300);
        }
      }
    };
    fetchRanking();
    return () => controller.abort();
  }, [applied, retryKey, nivel, selectedMunicipio, reqKey]);

  // Último mes publicado por año del conjunto aplicado (mes_final sale del conjunto completo, sin filtros)
  const [mesFinalPorAnio, setMesFinalPorAnio] = useState({});
  useEffect(() => {
    const controller = new AbortController();
    axios.get(`${API_URL}/api/incidencia_por_anio`, { params: { dataset: applied.dataset }, signal: controller.signal })
      .then(res => {
        const map = {};
        (Array.isArray(res.data) ? res.data : []).forEach(d => {
          if (typeof d.mes_final === 'number') map[String(d.year)] = d.mes_final;
        });
        setMesFinalPorAnio(map);
        // Un solo año (Víctimas Municipios hoy): "Anual" sería un punto; se pasa a Mensual y se dice
        const anios = Object.keys(map);
        if (anios.length === 1) {
          setTemporalidad(prev => (prev === 'anual' ? 'mensual' : prev));
          setApplied(prev => {
            if (prev.temporalidad !== 'anual') return prev;
            toast(`${NOMBRE_CONJUNTO[prev.dataset]} solo tiene ${anios[0]}: se muestra por mes`, { id: 'rankings-un-anio' });
            return { ...prev, temporalidad: 'mensual' };
          });
        }
      })
      .catch(err => { if (!axios.isCancel(err)) setMesFinalPorAnio({}); });
    return () => controller.abort();
  }, [applied.dataset]);

  // Años parciales en Anual (se piden los 12 meses) y Acumulado (se piden Ene–mes de corte):
  // { '2026': 'Ene–Ago' } si la fuente aún no publica todos los meses pedidos. Mensual no aplica.
  const partialYears = useMemo(() => {
    if (applied.temporalidad === 'mensual') return {};
    const MESES_LARGOS = ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'];
    const MESES_CORTOS = ['Ene', 'Feb', 'Mar', 'Abr', 'May', 'Jun', 'Jul', 'Ago', 'Sep', 'Oct', 'Nov', 'Dic'];
    const ultimoPedido = applied.temporalidad === 'acumulado' ? MESES_LARGOS.indexOf(applied.mesAcumulado) + 1 : 12;
    const out = {};
    Object.entries(mesFinalPorAnio).forEach(([year, mf]) => {
      if (mf >= 1 && mf < ultimoPedido) out[year] = mf === 1 ? 'Ene' : `Ene–${MESES_CORTOS[mf - 1]}`;
    });
    return out;
  }, [mesFinalPorAnio, applied.temporalidad, applied.mesAcumulado]);
  const hasPartialTick = Object.keys(partialYears).length > 0;

  const chartData = useMemo(() => {
    if (!rankingData.length) return [];

    // Agrupar por periodo
    const periods = [...new Set(rankingData.map(d => d.period))];
    return periods.map(p => {
      const obj = { period: p };
      const dataForPeriod = rankingData.filter(d => d.period === p);

      dataForPeriod.forEach(d => {
        obj[d.name] = d.rank;
        obj[d.name + '_total'] = d.total;
        obj[d.name + '_n'] = d.n;
        obj[d.name + '_emp'] = d.empatados;
      });

      // Con empate en los primeros lugares llegan más de tres filas: se muestran tres
      const top3 = dataForPeriod.filter(d => d.rank <= 3).sort((a, b) => a.rank - b.rank).slice(0, 3);
      obj._top3 = top3;

      return obj;
    });
  }, [rankingData]);

  const lineNames = useMemo(() => {
    return [...new Set(rankingData.map(d => d.name))].sort((a, b) => a.localeCompare(b));
  }, [rankingData]);

  const handleFilterChange = (name, val) => {
    setFilters(prev => ({ ...prev, [name]: val }));
  };

  // Cambios sin aplicar: el botón Aplicar solo se ve primario cuando hay algo pendiente (igual que en el tablero)
  // Selectores de la primera fila del bloque de filtros: Conjunto, Periodo, (Mes de corte) y los 4 de delito.
  // Sexo y Rango de edad (filtros de la víctima) van aparte, en una segunda fila.
  const nSelectores = 2 + 4; // Mes de corte comparte la celda de Periodo
  const conFiltrosVictima = dataset === 'victimas' || dataset === 'victimas_mun';
  const colsFiltros = anchoFiltros > 0 ? columnasBalanceadas(nSelectores, anchoFiltros, 160, 16) : null;
  // Con Sexo y Rango de edad en la segunda fila, "Limpiar / Aplicar" suben a esa misma fila si caben
  const accionesArriba = conFiltrosVictima && colsFiltros !== null && accionesEnLaMismaFila(colsFiltros, 2, anchoFiltros, 16, 320);
  // Si sobra una columna pero no caben lado a lado, se apilan en ella (en vez de una fila entera casi vacía)
  const accionesApiladas = conFiltrosVictima && !accionesArriba && colsFiltros !== null && colsFiltros > 2
    && (anchoFiltros - (colsFiltros - 1) * 16) / colsFiltros >= 150;
  const hasPending = JSON.stringify({ dataset, temporalidad, metricType, mesAcumulado, filters })
    !== JSON.stringify({ dataset: applied.dataset, temporalidad: applied.temporalidad, metricType: applied.metricType, mesAcumulado: applied.mesAcumulado, filters: applied.filters });

  // Cambios sin aplicar (uno por campo distinto), como el contador del tablero
  const nPend = [
    dataset !== applied.dataset,
    temporalidad !== applied.temporalidad,
    temporalidad === 'acumulado' && mesAcumulado !== applied.mesAcumulado,
    ...Object.keys(filters).map(k => JSON.stringify(filters[k]) !== JSON.stringify(applied.filters[k])),
  ].filter(Boolean).length;
  // Último mes publicado del año más reciente: los cortes posteriores aún no existen en la fuente
  const aniosPub = Object.keys(mesFinalPorAnio).map(Number);
  const ultimoMes = aniosPub.length > 0 ? mesFinalPorAnio[String(Math.max(...aniosPub))] : null;
  // Lo que la gráfica muestra AHORA (lo aplicado), aunque el formulario ya diga otra cosa
  const MESES_LISTA = ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'];
  const corteTxt = (mes) => (mes === 'Enero' ? 'Ene' : `Ene–${mes.slice(0, 3)}`);
  const nFiltros = Object.values(shown.filters).filter(v => Array.isArray(v) && v.length > 0).length;
  const aplicadoTxt = [
    NOMBRE_CONJUNTO[shown.dataset] || 'Delitos',
    dataNivel === 'municipio' ? 'Municipios del país' : 'Entidades',
    shown.temporalidad === 'anual' ? 'Anual' : shown.temporalidad === 'mensual' ? 'Mensual' : `Acumulado ${corteTxt(shown.mesAcumulado)}`,
    shown.metricType === 'rate' ? 'Tasa por 100 mil hab.' : 'Cifras absolutas',
    nFiltros > 0 ? `${nFiltros} ${nFiltros === 1 ? 'filtro' : 'filtros'} de delito` : null,
  ].filter(Boolean).join(' · ');

  const unAnio = aniosPub.length === 1;

  // Aplica el formulario completo. `metrica` y `municipio` permiten usar el valor recién elegido (el estado aún
  // no se actualizó) cuando un control inmediato (Cifras/Tasa, pastillas) arrastra los cambios pendientes.
  const aplicarFormulario = (metrica = metricType, municipio = selectedMunicipio) => {
    // Víctimas no tiene municipios: se vuelve a todo el estado y se dice
    if (dataset === 'victimas' && municipio) {
      setSelectedMunicipio('');
      toast('Se volvió a Todo el estado: Víctimas no tiene datos por municipio', { id: 'rankings-municipio' });
    }
    setApplied({
      dataset, temporalidad, metricType: metrica, mesAcumulado, filters: { ...filters }
    });
  };
  const handleApply = () => aplicarFormulario();
  // Víctimas elegido sin aplicar con un municipio a la vista: se avisa ANTES de que Aplicar lo quite
  const perderaMunicipio = dataset === 'victimas' && applied.dataset !== 'victimas' && selectedEntidad === 'Sonora' && !!selectedMunicipio;

  // Cifras/Tasa y las pastillas Entidad/Municipio actúan al instante; si había cambios pendientes en el formulario,
  // se aplican con ellos (y se avisa) para que la vista siempre corresponda a una sola consulta.
  const cambiarMetrica = (m) => {
    setMetricType(m);
    if (hasPending) {
      aplicarFormulario(m);
      toast('También se aplicaron los cambios pendientes de los filtros', { id: 'rankings-pendientes' });
    } else {
      setApplied(prev => ({ ...prev, metricType: m }));
    }
  };
  const avisarPendientes = () => {
    if (hasPending) toast('También se aplicaron los cambios pendientes de los filtros', { id: 'rankings-pendientes' });
  };

  const handleClear = () => {
    const clearedFilters = { bienJuridico: [], tipoDelito: [], subtipoDelito: [], modalidad: [], sexo: [], rangoEdad: [] };
    setFilters(clearedFilters);
    setApplied({
      dataset, temporalidad, metricType, mesAcumulado, filters: clearedFilters
    });
  };

  // Puntos de la serie elegida: lugar, cifra, total clasificado y empate por periodo
  const seriePuntos = useMemo(() => chartData
    .filter(d => d[serieDatos] !== undefined && d[serieDatos] !== null)
    .map(d => ({ period: d.period, rank: d[serieDatos], total: d[serieDatos + '_total'], n: d[serieDatos + '_n'], empatados: d[serieDatos + '_emp'] })),
  [chartData, serieDatos]);
  const summaryEntidad = useMemo(() => resumenPosiciones(seriePuntos), [seriePuntos]);
  const ultimoPunto = seriePuntos.length > 0 ? seriePuntos[seriePuntos.length - 1] : null;
  // Eje: 1–32 fijo para entidades; para un municipio, ajustado al lugar más bajo que alcanza
  const eje = dataNivel === 'municipio'
    ? ejeRanking(
        seriePuntos.reduce((mn, pt) => Math.min(mn, pt.rank), Infinity),
        seriePuntos.reduce((mx, pt) => Math.max(mx, pt.rank), 1),
        seriePuntos.reduce((mx, pt) => Math.max(mx, pt.n || 0), 0) || Infinity)
    : { min: 1, max: 32, ticks: [1, 10, 20, 32] };

  const formatPeriodLabel = (periodStr) => {
    if (!periodStr) return '';
    const meses = {
      '01': 'Ene', '02': 'Feb', '03': 'Mar', '04': 'Abr', '05': 'May', '06': 'Jun',
      '07': 'Jul', '08': 'Ago', '09': 'Sep', '10': 'Oct', '11': 'Nov', '12': 'Dic'
    };
    const str = String(periodStr);
    if (/^\d{4}-\d{2}$/.test(str)) {
      const [year, month] = str.split('-');
      return `${meses[month] || month} ${year}`;
    }
    return str;
  };

  const metricLabel = shown.dataset === 'delitos' ? 'delitos' : 'víctimas';
  const empate = dataNivel === 'municipio' ? notaEmpate(ultimoPunto, metricLabel) : null;

  const formatCardValue = (val) => {
    if (val === null || val === undefined) return '';
    if (shown.metricType === 'rate') {
      const num = Number(val);
      const formatted = num % 1 === 0 ? num.toLocaleString('es-MX') : num.toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      return `${formatted} por 100 mil hab.`;
    } else {
      return `${Math.round(val).toLocaleString('es-MX')} ${metricLabel}`;
    }
  };

  // Tarjeta de posición (peor/mejor): en una fila (etiqueta | lugar y valor) y, además, el interruptor
  // de su marca en la gráfica (el botón cubre toda la tarjeta). El periodo más reciente a la vista y el
  // resto desplegable.
  const renderPositionCard = (clave, label, sub, rank, items) => {
    const marca = MARCAS.find(m => m.clave === clave);
    const activo = marcas[clave] && !unSoloPeriodo;
    const sorted = [...items].sort((x, y) => String(y.period).localeCompare(String(x.period)));
    const [latest, ...rest] = sorted;
    const constante = !unSoloPeriodo && summaryEntidad && summaryEntidad.peor.rank === summaryEntidad.mejor.rank;
    const valorId = `${uidTarjetas}-${clave}`;
    return (
      <div className="rank-card" data-stale={nPend > 0 || cargandoSerie ? 'true' : undefined} data-active={activo ? 'true' : undefined} data-solo={unSoloPeriodo ? 'true' : undefined} style={{ '--marca': marca.color, '--marca-fondo': marca.fondo }}>
        <button
          type="button"
          className="rank-card-toggle"
          aria-pressed={activo}
          aria-label={`Marcar en la gráfica: ${label.toLowerCase()}, ${sub}`}
          aria-describedby={valorId}
          disabled={unSoloPeriodo}
          title={unSoloPeriodo ? 'Con un solo periodo, peor y mejor coinciden' : `Marcar en la gráfica el ${marca.texto.toLowerCase()} lugar`}
          onClick={() => setMarcas(prev => ({ ...prev, [clave]: !prev[clave] }))}
        >
          <span className="rank-card-label"><span className="rank-card-dot" aria-hidden="true" />{label}</span>
          <span className="rank-card-sub">{sub}</span>
          <span className="rank-card-hint" aria-hidden="true">{unSoloPeriodo ? '' : activo ? 'Marcado en la gráfica' : TACTIL ? 'Toca para marcar' : 'Clic para marcar'}</span>
        </button>
        <span className="rank-card-value" id={valorId}>
          <span className="tabular rank-card-rank">
            #{rank}
            {/* Municipios: "de N" = municipios clasificados en ese periodo (cambia entre años) */}
            {dataNivel === 'municipio' && latest && typeof latest.n === 'number' && (
              <small> de {latest.n.toLocaleString('es-MX')}</small>
            )}
          </span>
          {/* El mismo lugar en todos los periodos (p. ej. México #1): se dice, en vez de "+11 periodos más" */}
          {constante ? (
            <span className="rank-card-when">En todos los periodos</span>
          ) : latest && (
            <span className="tabular rank-card-when">
              <strong style={{ color: 'var(--text-primary)' }}>{formatPeriodLabel(latest.period)}</strong>: {formatCardValue(latest.total)}
            </span>
          )}
          {!constante && rest.length > 0 && <div className="rank-card-more"><MorePeriods items={rest} formatPeriodLabel={formatPeriodLabel} formatCardValue={formatCardValue} /></div>}
        </span>
      </div>
    );
  };

  // Rótulo de la cifra: "Incidencia" solo en Delitos; en los conjuntos de víctimas, "Víctimas"
  const valorBase = shown.dataset === 'delitos' ? 'Incidencia' : 'Víctimas';

  const dataForExport = useMemo(() => seriePuntos.map(pt => (dataNivel === 'municipio'
    ? { Periodo: pt.period, Municipio: dataMun, Lugar: pt.rank, De: pt.n, Total: pt.total }
    : { Periodo: pt.period, Entidad: selectedEntidad, Ranking: pt.rank, Total: pt.total })),
  [seriePuntos, dataNivel, dataMun, selectedEntidad]);

  const exportHeaders = () => {
    const csvValLabel = csvValueLabel(valorBase, shown.metricType);
    return dataNivel === 'municipio'
      ? ["Periodo", "Municipio", "Lugar", "De", csvValLabel]
      : ["Periodo", "Entidad", "Ranking", csvValLabel];
  };

  const handleDownloadCSV = () => {
    downloadCSV(`evolucion_ranking_${serieLabel.toLowerCase().replace(/\s+/g, '_')}.csv`, dataForExport, exportHeaders(), {
      ...shown, ...shown.filters,
      periodoRanking: shown.temporalidad === 'anual' ? 'Anual' : shown.temporalidad === 'mensual' ? 'Mensual' : `Acumulado ${corteTxt(shown.mesAcumulado)}`,
      comparacion: dataNivel === 'municipio' ? 'Municipios del país' : 'Entidades del país',
      entidad: selectedEntidad,
      municipio: dataNivel === 'municipio' ? dataMun : 'All',
    });
  };

  const handleCopyTable = () => {
    copyTableToClipboard(dataForExport, exportHeaders());
  };

  const primaryColor = 'var(--color-accent)';

  // Badge conectado al último punto: ●── #21 (el nombre ya está en el título). Recharts dibuja el label al terminar
  // el trazo, así que el badge aparece después (fundido de 150ms en .rank-badge).
  const BADGE_FS = F(12);
  const BADGE_H = BADGE_FS + 10;
  const DOT_R = 4;
  const CONNECTOR = 12;
  const badgeWidth = (text) => Math.ceil(String(text).length * BADGE_FS * 0.68) + 16;
  // Margen derecho: el badge más ancho posible ("#2500") y media etiqueta de peor/mejor si cae en el último periodo
  const rightMargin = Math.max(64, DOT_R + CONNECTOR + badgeWidth(`#${eje.max}`) + 12);

  const renderCustomLabel = (props) => {
    const { x, y, value, index } = props;
    if (index !== chartData.length - 1 || value === undefined || value === null) return null;
    const text = `#${value}`;
    const w = badgeWidth(text);
    const bx = x + DOT_R + CONNECTOR;
    return (
      <g className="rank-badge" aria-label={`${serieLabel}, posición ${value} en el último periodo`}>
        <line x1={x} y1={y} x2={bx} y2={y} stroke={primaryColor} strokeWidth={1.5} />
        <circle cx={x} cy={y} r={DOT_R} fill={primaryColor} stroke="#ffffff" strokeWidth={1.5} />
        <rect x={bx} y={y - BADGE_H / 2} width={w} height={BADGE_H} rx={4} fill={primaryColor} />
        <text x={bx + w / 2} y={y} fill="#ffffff" fontSize={BADGE_FS} fontWeight={600} letterSpacing="0.04em" textAnchor="middle" dominantBaseline="central" className="tabular">
          {text}
        </text>
      </g>
    );
  };

  // Peor y mejor lugar marcados sobre la línea (los mismos de las tarjetas). Con un solo periodo
  // coincidirían con el único punto: los botones se deshabilitan.
  const unSoloPeriodo = seriePuntos.length < 2;
  // La etiqueta va del lado libre de la línea: el peor lugar es la cima de la curva (libre arriba) y
  // el mejor su valle (libre abajo); cerca de los bordes del eje cambia de lado para no salirse
  const posEtiqueta = (clave, rank) => {
    const f = eje.max > eje.min ? (rank - eje.min) / (eje.max - eje.min) : 0;
    if (clave === 'peor') return f < 0.08 ? 'bottom' : 'top';
    return f > 0.92 ? 'top' : 'bottom';
  };
  // El trazo ya terminó (o no hay animación): las marcas entran entonces, no antes de la línea
  const trazoListo = PREFERS_REDUCED_MOTION || animado === rankingData;
  const marcasEnGrafica = unSoloPeriodo || !summaryEntidad || !trazoListo
    ? []
    : MARCAS.filter(m => marcas[m.clave]).map(m => ({ ...m, datos: summaryEntidad[m.clave] }));
  const marcasControl = summaryEntidad && (
    <div role="group" aria-label="Marcar en la gráfica" style={{ display: 'flex', alignItems: 'center', gap: '0.35rem', flexWrap: isFullScreen ? 'nowrap' : 'wrap' }}>
      <span style={{ fontSize: isFullScreen ? '0.875rem' : '0.75rem', fontWeight: 600, color: 'var(--text-secondary)', whiteSpace: 'nowrap' }}>Marcar en la gráfica:</span>
      {MARCAS.map(m => {
        const activo = marcas[m.clave] && !unSoloPeriodo;
        return (
          <button
            key={m.clave}
            type="button"
            aria-pressed={activo}
            disabled={unSoloPeriodo}
            title={unSoloPeriodo ? 'Con un solo periodo, peor y mejor coinciden' : `Marcar el ${m.texto.toLowerCase()} lugar en la línea`}
            onClick={() => setMarcas(prev => ({ ...prev, [m.clave]: !prev[m.clave] }))}
            style={{
              minHeight: isFullScreen ? '32px' : undefined,
              padding: isFullScreen ? '0.35rem 0.85rem' : '0.25rem 0.65rem', fontSize: isFullScreen ? '0.875rem' : '0.75rem', fontWeight: 600, borderRadius: '6px', whiteSpace: 'nowrap',
              cursor: unSoloPeriodo ? 'not-allowed' : 'pointer', opacity: unSoloPeriodo ? 0.55 : 1,
              transition: 'background-color 160ms ease, border-color 160ms ease, color 160ms ease',
              border: activo ? `1px solid ${m.color}` : '1px solid transparent',
              background: activo ? m.fondo : 'var(--bg-main)',
              color: activo ? m.color : 'var(--text-secondary)',
            }}
          >
            {m.texto}
          </button>
        );
      })}
    </div>
  );

  // Sentido del eje Y (reversed: 1 arriba): rótulos verticales discretos en el canal del eje
  // Ancho del canal de los números según el más largo ("1100" necesita más que "32")
  const AXIS_W = Math.max(30, Math.ceil(Math.max(...eje.ticks.map(t => String(t).length)) * F(12) * 0.62) + 12);
  const AXIS_GUTTER = F(20);

  // Marcas del eje X. Ancho estimado de la etiqueta ("2025" ~ 4 caracteres; "Ene 26" ~ 6) frente al
  // espacio por periodo: si no caben, una cada k periodos (siempre el primero y el último). El mensual
  // de más de 24 periodos rotula solo enero de cada año: ahí se adelgazan los años.
  const periodos = chartData.map(d => d.period);
  const esMensual = /^\d{4}-\d{2}$/.test(String(periodos[0]));
  let ticksX;
  if (anchoGrafica > 0 && periodos.length > 1) {
    const anchoPlot = Math.max(1, anchoGrafica - AXIS_GUTTER - AXIS_W - rightMargin);
    const base = esMensual && periodos.length > 24 ? periodos.filter(p => p.endsWith('-01')) : periodos;
    const anchoEtiqueta = (esMensual && periodos.length <= 24 ? 6 : 4) * F(12) * 0.62 + 8;
    const periodosNecesarios = anchoEtiqueta / (anchoPlot / base.length);   // periodos que ocupa una etiqueta
    const cada = Math.max(1, Math.ceil(periodosNecesarios));
    if (cada > 1) ticksX = indicesMarcas(base.length, cada, Math.max(1, periodosNecesarios)).map(i => base[i]);
  }

  return (
    <div
      ref={headerRef}
      className={isFullScreen ? `fullscreen-immersive-overlay${fsClosing ? ' is-closing' : ''}` : "card"}
      // flex '1 0 auto': la tarjeta llena el alto disponible pero no se encoge por debajo de su contenido
      // (con la gráfica a su altura mínima, la página se desplaza en vez de aplastarla)
      style={isFullScreen ? {} : { flex: '1 0 auto', display: 'flex', flexDirection: 'column', overflow: 'hidden', padding: 0 }}
    >
      {isFullScreen ? (
        <FullScreenHeader
          title={`Evolución del ranking nacional de ${nivel === 'municipio' ? serieName : selectedEntidad}`}
          selectedFilters={{
            entidad: selectedEntidad,
            municipio: nivel === 'municipio' ? selectedMunicipio : undefined,
            dataset: shown.dataset,
            temporalidad: shown.temporalidad,
            mesAcumulado: shown.mesAcumulado,
            filters: shown.filters
          }}
          metricType={metricType}
          onClose={() => setFsOpen(false)}
          returnFocusRef={fsTriggerRef}
          extraActions={
            <>
              {marcasControl}
              <ExportMenu subject={`Evolución del ranking de ${serieLabel}`}
                imageFilename="evolucion_ranking"
                onDownloadCSV={handleDownloadCSV}
                onCopyTable={handleCopyTable}
                isTable={true}
              />
            </>
          }
        />
      ) : (
        <div style={{ padding: '1rem 1.5rem', borderBottom: '1px solid var(--border-color)', backgroundColor: 'white' }}>
          <div style={{ fontSize: 'clamp(1.05rem, 2.5vw, 1.25rem)', fontWeight: '700', color: 'var(--text-primary)', marginBottom: '0.5rem', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.75rem', flexWrap: 'wrap' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.25rem 0.5rem', flexWrap: 'wrap' }}>
              <h2 style={{ font: 'inherit', color: 'inherit', margin: 0 }}>Evolución del ranking nacional de <span className="sr-only">{nivel === 'municipio' ? serieName : selectedEntidad}</span></h2>{' '}
              {/* Selector de entidad a la medida del nombre elegido: el texto visible es una etiqueta y el
                  <select> nativo va encima, invisible (antes medía lo que el nombre más largo de la
                  lista y dejaba la flecha lejos de "Sonora") */}
              <SearchableSelect
                variant="pill" ariaLabel="Entidad" value={selectedEntidad}
                unidad="entidades"
                options={(options.entidades || []).map(ent => ({ value: ent, label: ent }))}
                onChange={v => { setSelectedEntidad(v); if (v !== 'Sonora') setSelectedMunicipio(''); if (hasPending) { aplicarFormulario(metricType, v === 'Sonora' ? selectedMunicipio : ''); avisarPendientes(); } }}
              />
              {/* Municipio: solo con Sonora. Su lugar es entre todos los municipios del país. */}
              {selectedEntidad === 'Sonora' && (
                <>
                  <SearchableSelect
                    variant="pill" ariaLabel="Municipio"
                    value={conMunicipios ? selectedMunicipio : ''}
                    disabled={!conMunicipios}
                    describedBy={conMunicipios ? undefined : 'rk-mun-nota'}
                    title={conMunicipios ? undefined : 'Víctimas no tiene datos por municipio'}
                    unidad="municipios"
                    options={[{ value: '', label: 'Todo el estado', noCuenta: true }, ...(conMunicipios ? municipiosSonora : []).map(m => ({ value: m, label: m }))]}
                    onChange={v => { setSelectedMunicipio(v); if (hasPending) { aplicarFormulario(metricType, v); avisarPendientes(); } }}
                  />
                  {!conMunicipios && (
                    <span id="rk-mun-nota" className="sr-only">Víctimas no tiene datos por municipio</span>
                  )}
                </>
              )}
              <button type="button" className="icon-btn" onClick={() => setIsModalOpen(true)} title="Cómo leer el ranking" aria-label="Cómo leer el ranking">
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="10"></circle><line x1="12" y1="16" x2="12" y2="12"></line><line x1="12" y1="8" x2="12.01" y2="8"></line></svg>
              </button>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: '1rem' }}>
              <div className="btn-toggle" style={{ display: 'flex' }}>
                <button
                  type="button"
                  aria-pressed={metricType === 'absolute'}
                  className={metricType === 'absolute' ? 'active' : ''}
                  onClick={() => cambiarMetrica('absolute')}
                >
                  Cifras absolutas
                </button>
                <button
                  type="button"
                  aria-pressed={metricType === 'rate'}
                  className={metricType === 'rate' ? 'active' : ''}
                  onClick={() => cambiarMetrica('rate')}
                >
                  Tasa por 100 mil hab.
                </button>
              </div>
            </div>
          </div>

        {/* Filters and Selectors Container */}
        {/* Cuadrícula de columnas iguales: con flex, el último selector que caía solo en una fila (p. ej. "Rango de edad") se estiraba a todo el ancho */}
        <div ref={filtrosRef} className="rankings-filtros" style={{ display: 'grid', gridTemplateColumns: colsFiltros !== null ? `repeat(${colsFiltros}, minmax(0, 1fr))` : 'repeat(auto-fit, minmax(min(100%, 160px), 1fr))', gap: '1rem', alignItems: 'end', padding: '1rem', backgroundColor: 'var(--bg-main)', borderRadius: '8px', marginTop: '1rem' }}>
          <div style={{ flex: '1 1 min(100%, 180px)' }}>
            <label className="label-sm" htmlFor="rk-dataset">Conjunto de datos</label>
            <select id="rk-dataset" className="input-select" data-pendiente={dataset !== applied.dataset ? 'true' : undefined} value={dataset} onChange={e => setDataset(e.target.value)}>
              <option value="delitos">Delitos</option>
              <option value="victimas">Víctimas</option>
              <option value="victimas_mun">Víctimas Municipios</option>
            </select>
          </div>
          {/* Periodo y, en Acumulado, su mes de corte en la MISMA celda: elegir Acumulado ya no agrega una
              columna (antes la cuadrícula pasaba de 6 a 4 columnas y la gráfica bajaba 75 px) */}
          <div>
            {/* Rótulo y, en Acumulado, el mes de corte como selector compacto en el mismo renglón */}
            <div className="rk-periodo-head">
              <label className="label-sm" htmlFor="rk-periodo">Periodo</label>
              {temporalidad === 'acumulado' && (
                <select id="rk-corte" aria-label="Mes de corte" title="Mes de corte: se suma de enero a este mes en cada año" className="rk-corte-mini" data-pendiente={mesAcumulado !== applied.mesAcumulado ? 'true' : undefined} value={mesAcumulado} onChange={e => setMesAcumulado(e.target.value)}>
                  {['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'].map((mes, i) => (
                    <option key={mes} value={mes}>{corteTxt(mes)}{ultimoMes && i + 1 > ultimoMes ? ' (aún sin publicar)' : ''}</option>
                  ))}
                </select>
              )}
            </div>
            <select id="rk-periodo" className="input-select" data-pendiente={temporalidad !== applied.temporalidad ? 'true' : undefined} value={temporalidad} onChange={e => setTemporalidad(e.target.value)}>
              <option value="anual">Anual{unAnio ? ' (un solo año)' : ''}</option>
              <option value="mensual">Mensual</option>
              <option value="acumulado">Acumulado{unAnio ? ' (un solo año)' : ''}</option>
            </select>
          </div>
          <MultiSelectDropdown label="Bien jurídico afectado" options={options.bienesJuridicos} selected={filters.bienJuridico} onChange={v => handleFilterChange('bienJuridico', v)} />
          <MultiSelectDropdown label="Tipo de delito" options={options.tiposDelito} selected={filters.tipoDelito} onChange={v => handleFilterChange('tipoDelito', v)} />
          <MultiSelectDropdown label="Subtipo de delito" options={options.subtiposDelito} selected={filters.subtipoDelito} onChange={v => handleFilterChange('subtipoDelito', v)} />
          <MultiSelectDropdown label="Modalidad" options={options.modalidades} selected={filters.modalidad} onChange={v => handleFilterChange('modalidad', v)} />

          {conFiltrosVictima && (
            <>
              {/* Segunda fila: filtros de la víctima, en las primeras columnas (mismo ancho que la fila de arriba) */}
              <div style={{ gridColumnStart: 1 }}>
                <MultiSelectDropdown label="Sexo" options={options.sexos} selected={filters.sexo} onChange={v => handleFilterChange('sexo', v)} />
              </div>
              <div>
                <MultiSelectDropdown label="Rango de edad" options={options.rangosEdad} selected={filters.rangoEdad} onChange={v => handleFilterChange('rangoEdad', v)} />
              </div>
            </>
          )}
          {/* Aplicar junto a los selectores que gobierna (antes quedaba debajo de las tarjetas de resultado) */}
          <div style={{ gridColumn: accionesArriba || accionesApiladas ? '3 / -1' : '1 / -1', display: 'flex', flexDirection: accionesApiladas ? 'column' : 'row', justifyContent: 'flex-end', gap: accionesApiladas ? '0.5rem' : '0.75rem', flexWrap: accionesApiladas ? 'nowrap' : 'wrap' }}>
            {perderaMunicipio && (
              <p className="rank-apply-warn" role="status">Aplicar quitará {selectedMunicipio}: Víctimas no tiene datos por municipio</p>
            )}
            <button type="button" className="btn" onClick={handleClear} style={{ fontSize: '0.875rem', fontWeight: 600, padding: '0.45rem 1rem', height: 'fit-content', color: 'var(--text-secondary)' }}>
              Limpiar filtros
            </button>
            <button
              type="button"
              className={hasPending ? 'btn btn-primary' : 'btn'}
              onClick={() => { if (hasPending) handleApply(); }}
              aria-disabled={!hasPending}
              style={{ fontSize: '0.875rem', fontWeight: 600, padding: '0.45rem 1.1rem', height: 'fit-content', ...(hasPending ? {} : { background: 'var(--bg-main)', color: 'var(--text-secondary)', opacity: 0.6, cursor: 'default', boxShadow: 'none' }) }}
            >
              Aplicar filtros{nPend > 0 ? ` (${nPend})` : ''}
            </button>
          </div>
        </div>

        {/* Resultado: tarjetas Peor/Mejor y una sola línea de notas, justo antes de la gráfica */}
        <div className="rank-results" style={{ minHeight: !hasLoaded ? '62px' : undefined }}>
          {summaryEntidad && (
            <>
              {renderPositionCard('peor', 'Peor posición', 'mayor incidencia', summaryEntidad.peor.rank, summaryEntidad.peor.items)}
              {renderPositionCard('mejor', 'Mejor posición', 'menor incidencia', summaryEntidad.mejor.rank, summaryEntidad.mejor.items)}
            </>
          )}
          {/* Estado aplicado: lo que la gráfica muestra ahora, aunque el formulario ya diga otra cosa */}
          <p className="rank-notes">
            <strong style={{ color: 'var(--text-primary)', fontWeight: 600 }}>La gráfica muestra:</strong> {aplicadoTxt}
            {summaryEntidad && (
              <> · Escala 1–{dataNivel === 'municipio' && ultimoPunto?.n ? ultimoPunto.n.toLocaleString('es-MX') : 32}: 1 = {dataNivel === 'municipio' ? 'municipio' : 'entidad'} con {shown.metricType === 'rate' ? 'mayor tasa' : 'más ' + metricLabel} en el periodo.</>
            )}
            {/* Empate grande: el lugar de un municipio chico se mueve por empates en cero, no por cambios reales */}
            {empate && !cargandoSerie && (
              <> <strong style={{ color: 'var(--text-primary)', fontWeight: 600 }}>{formatPeriodLabel(ultimoPunto.period)}:</strong> {empate}.</>
            )}
          </p>
          {/* Exportar y pantalla completa: en la franja de resultados, fuera del área del trazo (ahí tapaban el
              badge cuando la serie está cerca del #1) */}
          <div className="rank-actions">
            <ExportMenu subject={`Evolución del ranking de ${serieLabel}`}
              imageFilename="evolucion_ranking"
              onDownloadCSV={handleDownloadCSV}
              onCopyTable={handleCopyTable}
              isTable={true}
            />
            <button
              type="button"
              className="card-icon-btn"
              title="Ver en pantalla completa"
              aria-label={`Ver en pantalla completa: evolución del ranking de ${serieLabel}`}
              ref={fsTriggerRef}
              onClick={() => setFsOpen(true)}
            >
              <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7" />
              </svg>
            </button>
          </div>
        </div>
      </div>
    )}

      {/* Altura mínima fuera de pantalla completa: en móvil la tarjeta no tiene altura fija
          y con flex:1 + minHeight:0 la gráfica colapsaba a 0 px */}
      {/* Fuera de pantalla completa la altura mínima la pone .rankings-chart-area (index.css) */}
      <div className={isFullScreen ? undefined : 'rankings-chart-area'} style={{ flex: 1, minHeight: isFullScreen ? 0 : undefined, backgroundColor: '#ffffff', position: 'relative' }}>
        <div ref={chartBoxRef} style={{
          position: 'absolute',
          top: '1rem', left: '1rem', right: '1rem', bottom: '0.2rem',
          // Feedback de carga breve y sutil (no un efecto): atenuar rápido, volver rápido
          opacity: isFading || (nPend > 0 && hasLoaded) ? 0.55 : 1,
          transition: 'opacity 150ms cubic-bezier(0.23, 1, 0.32, 1)'
        }}>
          {error ? (
            <EmptyState variant="error" onRetry={() => setRetryKey(k => k + 1)} />
          ) : cargandoSerie ? (
            <LoadingSpinner size="md" />
          ) : (chartData.length > 0 && seriePuntos.length === 0) ? (
            <EmptyState title={`Sin datos para ${serieLabel} con estos filtros`} detail="Prueba con otro delito o quita algún filtro." />
          ) : chartData.length > 0 ? (
            <ResponsiveContainer width="100%" height="100%">
              <LineChart title={`Evolución del ranking nacional de ${nivel === 'municipio' ? serieName : selectedEntidad}: ${aplicadoTxt}`} data={chartData} margin={{ top: 20, right: rightMargin, left: AXIS_GUTTER, bottom: 0 }}>
                {/* Sin cuadrícula: solo las divisorias entre niveles (abajo) para no competir con ellas */}
                <XAxis
                  dataKey="period"
                  ticks={ticksX}
                  padding={{ left: 8, right: 0 }}
                  // Año parcial: segundo renglón "Ene–Ago" en acento (igual que en las barras por año)
                  tick={({ x, y, payload, index, tickFormatter }) => (
                    <g transform={`translate(${x},${y})`}>
                      <text dy={Math.round(F(12) * 0.71) + 10} textAnchor="middle" fill="#475569" fontSize={F(12)} fontWeight={600}>
                        {tickFormatter ? tickFormatter(payload.value, index) : payload.value}
                      </text>
                      {partialYears[payload.value] && (
                        <text dy={Math.round(F(12) * 0.71) + 10 + F(14)} textAnchor="middle" fill="var(--color-accent)" fontSize={F(12)} fontWeight={600}>
                          {partialYears[payload.value]}
                        </text>
                      )}
                    </g>
                  )}
                  height={hasPartialTick ? F(30) + F(14) : F(30)}
                  axisLine={false}
                  tickLine={false}
                  interval={0}
                  tickFormatter={(value) => {
                    if (!value) return '';
                    const str = String(value);
                    if (/^\d{4}-\d{2}$/.test(str)) {
                      const [year, month] = str.split('-');
                      const meses = { '01': 'Ene', '02': 'Feb', '03': 'Mar', '04': 'Abr', '05': 'May', '06': 'Jun', '07': 'Jul', '08': 'Ago', '09': 'Sep', '10': 'Oct', '11': 'Nov', '12': 'Dic' };
                      if (chartData.length <= 24) {
                        return `${meses[month] || month} ${year.slice(2)}`;
                      }
                      return month === '01' ? year : '';
                    }
                    return str;
                  }}
                />
                <YAxis
                  width={AXIS_W}
                  reversed={true}
                  domain={[eje.min, eje.max]}
                  ticks={eje.ticks}
                  tick={{ fill: 'var(--text-secondary)', fontSize: F(12), fontWeight: 500 }}
                  axisLine={false}
                  tickLine={false}
                  dx={-5}
                />
                <Tooltip isAnimationActive={false} content={<CustomTooltip metricType={shown.metricType} selectedEntidad={serieName} nivel={nivel} dataset={shown.dataset} fs={fsScale} partialYears={partialYears} />} wrapperStyle={{ zIndex: 1000 }} />

                {/* Fondo de un solo color. Divisorias entre los tres niveles (1–10, 11–20, 21–32)
                    en el corte real (10.5 y 20.5): visibles pero discretas. */}
                {nivel === 'entidad' && <ReferenceLine y={10.5} stroke="#94a3b8" strokeWidth={1} strokeDasharray="6 4" strokeOpacity={0.85} />}
                {nivel === 'entidad' && <ReferenceLine y={20.5} stroke="#94a3b8" strokeWidth={1} strokeDasharray="6 4" strokeOpacity={0.85} />}
                <Customized component={<AxisDirection axisWidth={AXIS_W} gutter={AXIS_GUTTER} fontSize={F(12)} />} />
                {nivel === 'municipio' && <Customized component={<CorteDeEje desde={eje.min} hasta={eje.max} de={ultimoPunto?.n || eje.max} fontSize={F(12)} />} />}

                {/* Solo la entidad elegida: las 31 líneas de fondo formaban una trama de cruces
                    (en un ranking siempre ocupan todas las posiciones) y se retiraron. */}
                {/* Render active line always on top */}
                {lineNames.includes(serieName) && (
                  <Line
                    key={serieName}
                    type="monotone"
                    dataKey={serieName}
                    name={serieName}
                    stroke={primaryColor}
                    strokeWidth={isFullScreen ? 4.5 : 3}
                    strokeOpacity={1}
                    // Un solo periodo (conjunto de un año en Anual): el punto, porque no hay línea que trazar
                    dot={seriePuntos.length === 1
                      ? { r: 5, fill: primaryColor, stroke: '#ffffff', strokeWidth: 1.5 }
                      // Anual y acumulado: un punto por periodo (la curva suave no sugiere datos intermedios)
                      : shown.temporalidad !== 'mensual' ? { r: 3, fill: primaryColor, stroke: '#ffffff', strokeWidth: 1 } : false}
                    activeDot={{ r: 6, fill: primaryColor }}
                    // Trazo de izquierda a derecha: comunica la evolución en el tiempo.
                    // Se omite con "reducir movimiento"; el rótulo final aparece al terminar.
                    isAnimationActive={!PREFERS_REDUCED_MOTION && animado !== rankingData}
                    onAnimationEnd={() => setAnimado(rankingData)}
                    animationBegin={0}
                    animationDuration={280}
                    animationEasing="ease-out"
                    style={{ zIndex: 10 }}
                    legendType="none"
                    label={renderCustomLabel}
                  />
                )}

                {/* Peor / mejor lugar: un punto por periodo donde se alcanzó (sin líneas, que competían con la serie y las divisorias); la etiqueta, en el más reciente */}
                {marcasEnGrafica.map(m => {
                  const ultimo = [...m.datos.items].sort((a, b) => String(b.period).localeCompare(String(a.period)))[0];
                  return (
                    <React.Fragment key={m.clave}>
                      {m.datos.items.map(it => (
                        <ReferenceDot
                          key={it.period}
                          className="rank-mark"
                          x={it.period}
                          y={m.datos.rank}
                          r={7}
                          fill={m.color}
                          stroke="white"
                          strokeWidth={2}
                          label={it.period === ultimo.period
                            ? { value: `${m.texto} #${m.datos.rank} · ${formatPeriodLabel(ultimo.period)}`, position: posEtiqueta(m.clave, m.datos.rank), className: 'rank-mark', fill: m.color, fontSize: F(12), fontWeight: 700, stroke: '#ffffff', strokeWidth: 4, paintOrder: 'stroke' }
                            : undefined}
                        />
                      ))}
                    </React.Fragment>
                  );
                })}
              </LineChart>
            </ResponsiveContainer>
          ) : (
            hasLoaded ? (
              <div style={{ height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--text-secondary)' }}>
                No hay datos disponibles para estos filtros.
              </div>
            ) : <LoadingSpinner size="md" />
          )}
        </div>
      </div>

      {/* Equivalente textual de la gráfica: el lugar de cada periodo, para lector de pantalla */}
      {seriePuntos.length > 0 && !cargandoSerie && (
        <div className="sr-only"><table>
          <caption>{`Lugar de ${nivel === 'municipio' ? serieName : selectedEntidad} en el ranking nacional de ${nivel === 'municipio' ? 'municipios' : 'entidades'}: ${aplicadoTxt}`}</caption>
          <thead>
            <tr>
              <th scope="col">Periodo</th>
              <th scope="col">Lugar</th>
              {nivel === 'municipio' && <th scope="col">De</th>}
              <th scope="col">{csvValueLabel(valorBase, shown.metricType)}</th>
            </tr>
          </thead>
          <tbody>
            {seriePuntos.map(pt => (
              <tr key={pt.period}>
                <th scope="row">{formatPeriodLabel(pt.period)}</th>
                <td>{pt.rank}</td>
                {nivel === 'municipio' && <td>{pt.n}</td>}
                <td>{formatCardValue(pt.total)}</td>
              </tr>
            ))}
          </tbody>
        </table></div>
      )}

      {isModalOpen && <RankingHelp onClose={() => setIsModalOpen(false)} />}
    </div>
  );
};

export default HistoryRankings;
