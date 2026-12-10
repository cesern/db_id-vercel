import React, { useState, useEffect, useRef, memo } from 'react';
import axios from 'axios';
import { API_URL } from '../api';
import LoadingSpinner from './LoadingSpinner';
import EmptyState from './EmptyState';
import { chartTitle as buildTitle, monthsLabel, csvValueLabel, RATE_LABEL, metricLabel } from '../utils/labels';
import { BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, Cell, LabelList, useActiveTooltipLabel } from 'recharts';
import ExportMenu from './ExportMenu';
import FullScreenHeader from './FullScreenHeader';
import { downloadCSV, copyTableToClipboard } from '../utils/exportUtils';
import DrillDownModal from './DrillDownModal';
import { useFullscreenScale, scaleSize } from '../utils/fullscreenScale';
import { CHART_ANIM } from '../utils/motion';
import { useExitAnimation } from '../utils/useExitAnimation';
import MenuSelect from './MenuSelect';

const MESES_LARGOS = ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'];
const MESES_CORTOS = ['Ene', 'Feb', 'Mar', 'Abr', 'May', 'Jun', 'Jul', 'Ago', 'Sep', 'Oct', 'Nov', 'Dic'];

// Selector de tamaño de letra (solo barras): compone con la escala fullscreen.
// Se persiste en localStorage para que sobreviva recargas.
const FONT_BOOST_KEY = 'barChartFontScale';
const FONT_OPTIONS = [
  { value: 0.85, label: 'Letra chica' },
  { value: 1, label: 'Letra normal' },
  { value: 1.3, label: 'Letra grande' }
];

// Guarda la barra activa (mouse o flechas del teclado de Recharts) para abrir su desglose con Enter/Espacio
const ActiveLabelTracker = ({ labelRef }) => {
  const label = useActiveTooltipLabel();
  useEffect(() => { labelRef.current = label; }, [label, labelRef]);
  return null;
};

const ChartBarYears = ({ selectedFilters: requestedFilters, metricType: requestedMetric, onInitialLoad }) => {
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
  const [drillModal, setDrillModal] = useState(null);
  const [error, setError] = useState(false);
  const [retryKey, setRetryKey] = useState(0);

  const initialLoadCalled = useRef(false);
  const cardRef = useRef(null);
  const chartWrapRef = useRef(null);
  const [chartW, setChartW] = useState(0);

  // Ancho real del área de la gráfica: decide si las etiquetas completas caben o se escalonan
  useEffect(() => {
    const el = chartWrapRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(([entry]) => setChartW(Math.round(entry.contentRect.width)));
    ro.observe(el);
    return () => ro.disconnect();
  }, [isFullScreen]);


  useEffect(() => {
    if (!requestedFilters) return;

    const controller = new AbortController();
    setLoading(true);

    const dataset = requestedFilters.dataset || 'delitos';
    const isVictimas = dataset === 'victimas';
  const isVictimasMun = dataset === 'victimas_mun';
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
    if (requestedFilters.meses && requestedFilters.meses.length > 0) params.append("meses", requestedFilters.meses.join(','));

    const endpoint = isVictimasMun ? "api/incidencia_por_mes_historico" : "api/incidencia_por_anio";
    axios.get(`${API_URL}/${endpoint}?${params.toString()}`, { signal: controller.signal })
      .then(res => {
        setError(false);
        if (res.data) {
          // Año parcial: la fuente aún no publica todos los meses pedidos. La etiqueta dice qué meses
          // pedidos sí están ("Ene–Ago"); si ninguno está publicado, "Sin datos" (p. ej. solo Dic en 2026)
          const selMeses = (requestedFilters.meses || []).map(m => MESES_LARGOS.indexOf(m)).filter(i => i >= 0).sort((a, b) => a - b);
          const pedidos = selMeses.length ? selMeses : MESES_LARGOS.map((_, i) => i);
          const formatted = res.data.map(d => {
            const publicados = typeof d.mes_final === 'number' ? pedidos.filter(i => i < d.mes_final) : pedidos;
            const partial = !isVictimasMun && publicados.length < pedidos.length;
            return {
              ...d,
              label: isVictimasMun ? d.name : d.year,
              partial,
              periodo: !partial ? null
                : publicados.length === 0 ? 'Sin datos'
                : (monthsLabel(publicados.map(i => MESES_LARGOS[i])) || `Ene–${MESES_CORTOS[d.mes_final - 1]}`)
            };
          });
          setData(formatted);
          setDataMetric(requestedMetric);
          setDataFilters(requestedFilters);
        }
      })
      .catch(err => {
        if (axios.isCancel(err)) return; // petición cancelada, ignorar
        console.error("Error fetching incidencia por anio", err);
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
    return new Intl.NumberFormat('es-MX').format(num);
  };

  const getExportData = () => {
    const valLabel = isVictimasBase ? "Víctimas" : "Incidencia";
    const actualValLabel = csvValueLabel(valLabel, metricType);
    const headers = [isVictimasMun ? "Mes" : "Año", actualValLabel];
    const dataForExport = data.map(d => [d.label, d.value]);
    return { headers, dataForExport };
  };

  const handleDownloadCSV = () => {
    const { headers, dataForExport } = getExportData();
    downloadCSV(isVictimasMun ? "victimas_por_mes.csv" : (isVictimasBase ? "victimas_por_anio.csv" : (isAltoImpacto ? "alto_impacto_por_anio.csv" : "incidencia_por_anio.csv")), dataForExport, headers, { ...selectedFilters, metricType });
  };

  const handleCopyData = () => {
    const { headers, dataForExport } = getExportData();
    copyTableToClipboard(dataForExport, headers);
  };

  // Drill-down: clic en una barra anual o mensual → desglose por subtipo de delito
  const handleBarClick = async (barData) => {
    if (!barData) return;
    // Con una consulta en curso los datos a la vista son de los filtros anteriores: sin drill hasta que llegue
    if (loading) return;
    const rawYear = barData.year || (barData.label ? String(barData.label).slice(-4) : null);
    if (!rawYear) return;

    const monthNames = ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'];
    const monthName = isVictimasMun && barData.month ? monthNames[barData.month - 1] : null;
    const periodDisplay = isVictimasMun ? barData.label : rawYear;

    setDrillModal({ title: `Periodo ${periodDisplay}`, data: null, loading: true, retry: () => handleBarClick(barData) });
    try {
      const params = new URLSearchParams();
      params.append('categoria', 'subtipo_delito');
      params.append('dataset', isAltoImpacto ? 'delitos' : dataset);
      params.append('metric_type', metricType);
      params.append('anio', rawYear);
      if (isAltoImpacto) {
        const ai = Array.isArray(selectedFilters.altoImpacto) ? selectedFilters.altoImpacto : [];
        params.append('altoImpacto', ai.join('|'));
      }

      if (monthName) {
        params.append('meses', monthName);
      } else if (selectedFilters.meses && selectedFilters.meses.length > 0) {
        params.append('meses', selectedFilters.meses.join(','));
      }

      if (selectedFilters.entidad && selectedFilters.entidad !== 'All') params.append('entidad', selectedFilters.entidad);
      if (!isVictimas && selectedFilters.municipio && selectedFilters.municipio !== 'All') params.append('municipio', selectedFilters.municipio);
      const bj = Array.isArray(selectedFilters.bienJuridico) ? selectedFilters.bienJuridico : [];
      const td = Array.isArray(selectedFilters.tipoDelito) ? selectedFilters.tipoDelito : [];
      const sd = Array.isArray(selectedFilters.subtipoDelito) ? selectedFilters.subtipoDelito : [];
      const mo = Array.isArray(selectedFilters.modalidad) ? selectedFilters.modalidad : [];
      const sx = Array.isArray(selectedFilters.sexo) ? selectedFilters.sexo : [];
      const re = Array.isArray(selectedFilters.rangoEdad) ? selectedFilters.rangoEdad : [];
      if (bj.length > 0) params.append('bienJuridico', bj.join('|'));
      if (td.length > 0) params.append('tipoDelito', td.join('|'));
      if (sd.length > 0) params.append('subtipoDelito', sd.join('|'));
      if (mo.length > 0) params.append('modalidad', mo.join('|'));
      if (sx.length > 0) params.append('sexo', sx.join('|'));
      if (re.length > 0) params.append('rangoEdad', re.join('|'));

      const res = await axios.get(`${API_URL}/api/incidencia_por_delito?${params.toString()}`);
      const rawData = res.data || [];
      const mappedData = rawData.map(d => ({
        name: d.name,
        value: typeof d.value === 'number' ? d.value : (parseFloat(d.value) || 0),
        rank: d.id,
      }));
      const dataLabel = isVictimasBase ? 'Víctimas' : 'Delitos';
      const municipioSel = !isVictimas && selectedFilters.municipio && selectedFilters.municipio !== 'All' ? selectedFilters.municipio : null;
      const locationLabel = municipioSel || (selectedFilters.entidad && selectedFilters.entidad !== 'All'
        ? selectedFilters.entidad : 'Nacional');
      const mesesDrill = monthName ? [monthName] : (selectedFilters.meses || []);
      const mesesTxt = !monthName && monthsLabel(mesesDrill) ? `Solo ${monthsLabel(mesesDrill)}` : null;
      setDrillModal({
        title: `Subtipo de delito · ${periodDisplay}`,
        // Ámbito, meses y métrica a la vista: una captura del desglose se entiende sola
        subtitle: [locationLabel, mesesTxt, metricLabel(metricType)].filter(Boolean).join(' · '),
        data: mappedData,
        loading: false,
        valueLabel: metricType === 'rate' ? RATE_LABEL : dataLabel,
        isRate: metricType === 'rate',
        exportFilename: `desglose_subtipos_${String(periodDisplay).replace(/\s+/g, '-')}.csv`,
        exportFilters: { ...selectedFilters, metricType, anio: rawYear, meses: mesesDrill },
        nameLabel: 'Subtipo de delito',
        countNoun: ['subtipo', 'subtipos'],
        showRank: true,
        showPct: true,
      });
    } catch (err) {
      console.error('Error fetching bar drill-down', err);
      // Fallo de red: se dice que falló (con reintento), no "sin datos"
      setDrillModal(prev => ({ ...prev, loading: false, data: [], error: true }));
    }
  };

  const chartTitle = buildTitle(dataset, metricType, isVictimasMun ? 'por mes' : 'por año');

  const tooltipLabel = isVictimasBase ? 'Víctimas' : 'Incidencia';

  // Teclado: con el foco en la gráfica, las flechas mueven la barra activa (Recharts) y
  // Enter/Espacio abre el mismo desglose que el clic
  const activeLabelRef = useRef(null);
  const handleChartKeyDown = (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const active = activeLabelRef.current;
    if (active == null) return;
    const entry = data.find(d => String(d.label) === String(active));
    if (!entry) return;
    e.preventDefault();
    handleBarClick(entry);
  };

  // Factor de escala fullscreen (1 en vista normal): tipografías y márgenes crecen con la ventana
  const fsScale = useFullscreenScale(isFullScreen);
  const F = (base) => scaleSize(base, fsScale);

  // Multiplicador de letra elegido por el usuario (persiste en localStorage)
  const [fontBoost, setFontBoost] = useState(() => {
    try {
      const v = parseFloat(localStorage.getItem(FONT_BOOST_KEY));
      return FONT_OPTIONS.some(o => o.value === v) ? v : 1;
    } catch {
      return 1;
    }
  });
  const handleFontBoost = (v) => {
    setFontBoost(v);
    try { localStorage.setItem(FONT_BOOST_KEY, String(v)); } catch { /* noop */ }
  };
  // El multiplicador de letra solo rige en fullscreen; la vista normal queda intacta
  const FF = (base) => (isFullScreen ? Math.max(1, Math.round(F(base) * fontBoost)) : F(base));

  // Etiquetas siempre con la cifra completa. Si la más larga no cabe en el espacio de un año
  // (barra + separación), se reparten en N renglones fijos sobre el área de barras
  // (etiqueta i en el renglón i % N), así no chocan aunque las barras vecinas sean más altas.
  const LABEL_FS = FF(13);
  const LABEL_STEP = LABEL_FS + 4;
  const MAX_LABEL_ROWS = 4;
  const n = data.length;
  const maxLabelW = data.reduce((mx, d) => Math.max(mx, String(formatValue(d.value)).length * LABEL_FS * 0.6), 0);
  const baseSide = FF(10);
  const slotFor = (side) => (n > 0 && chartW > 0 ? (chartW - side * 2) / n : Infinity);
  const fitsInline = maxLabelW <= slotFor(baseSide) - 4;
  // Margen lateral para que la primera y la última etiqueta no se corten. Se resuelve
  // analíticamente porque el espacio por año depende del propio margen:
  // side = (maxLabelW - slot)/2 + 4, con slot = (chartW - 2·side)/n.
  const chartSide = fitsInline || n < 2
    ? baseSide
    : Math.max(baseSide, Math.ceil((maxLabelW - chartW / n + 8) / (2 * (1 - 1 / n))));
  const slotW = slotFor(chartSide);
  const rowsNecesarios = fitsInline ? 1 : Math.max(2, Math.ceil((maxLabelW + 4) / slotW));
  // Vista normal angosta (celular): si las cifras necesitarían 3 renglones o más, pesaban más que las
  // barras (a 375 px, ~70 px de números sobre barras de ~50 px). Se rotulan solo el último periodo, el
  // máximo y el año elegido; el resto, en el tooltip.
  const selectivo = !isFullScreen && rowsNecesarios >= 3;
  const destacados = (() => {
    if (!selectivo || n === 0) return null;
    const idx = new Set([n - 1]);
    let iMax = -1;
    data.forEach((d, i) => { if (typeof d.value === 'number' && (iMax < 0 || d.value > data[iMax].value)) iMax = i; });
    // Vecinas del último chocarían en un solo renglón: el máximo pegado al último se omite
    if (iMax >= 0 && iMax < n - 2) idx.add(iMax);
    const iSel = data.findIndex(d => String(d.label) === String(selectedFilters?.anio));
    if (iSel >= 0 && iSel < n - 1 && ![...idx].some(j => Math.abs(j - iSel) === 1)) idx.add(iSel);
    return idx;
  })();
  const labelRows = selectivo ? 1 : Math.min(MAX_LABEL_ROWS, rowsNecesarios);
  const staggerLabels = labelRows > 1;
  const chartTop = F(30) + (labelRows - 1) * LABEL_STEP;

  return (
    <div 
      ref={cardRef} 
      className={isFullScreen ? `fullscreen-immersive-overlay${fsClosing ? ' is-closing' : ''}` : ""}
      style={isFullScreen ? {} : { display: 'flex', flexDirection: 'column', height: '100%', width: '100%', position: 'relative' }}
    >
      {isFullScreen ? (
        <FullScreenHeader
          periodMode="series"
          title={chartTitle}
          selectedFilters={selectedFilters}
          metricType={metricType}
          onClose={() => setFsOpen(false)}
          returnFocusRef={fsTriggerRef}
          extraActions={
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
              <MenuSelect value={fontBoost} options={FONT_OPTIONS} onChange={handleFontBoost} title="Tamaño de letra de la gráfica" />
              <ExportMenu subject={chartTitle}
                elementRef={cardRef}
                imageFilename={isVictimasMun ? "victimas_por_mes.png" : (isVictimasBase ? "victimas_por_anio.png" : "incidencia_por_anio.png")}
                onDownloadCSV={handleDownloadCSV}
                onCopyTable={handleCopyData}
              />
            </div>
          }
        />
      ) : (
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1rem', paddingRight: '0.5rem' }}>
          <div style={{ minWidth: 0 }}>
            <h2 style={{ fontSize: '1rem', fontWeight: 600, color: 'var(--color-primary)', margin: 0 }}>
              {chartTitle}
            </h2>
            {/* Con meses filtrados cada barra suma solo esos meses: se declara (el año parcial ya se marca en su barra) */}
            {!isVictimasMun && monthsLabel(selectedFilters?.meses) && (
              <div className="card-period">Solo {monthsLabel(selectedFilters.meses)} de cada año</div>
            )}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
            <ExportMenu subject={chartTitle}
              elementRef={cardRef}
              imageFilename={isVictimasMun ? "victimas_por_mes.png" : (isVictimasBase ? "victimas_por_anio.png" : "incidencia_por_anio.png")}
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
      )}

      <div ref={chartWrapRef} onKeyDown={handleChartKeyDown} style={{ flex: 1, position: 'relative', width: '100%', minHeight: '120px' }}>
        {loading && <LoadingSpinner size="md" />}
        {!loading && error && <EmptyState variant="error" onRetry={() => setRetryKey(k => k + 1)} />}
        {!loading && !error && data.length === 0 && <EmptyState />}
        <ResponsiveContainer width="100%" height="100%">
          <BarChart
            title={chartTitle}
            data={data}
            margin={{ top: chartTop, right: chartSide, left: chartSide, bottom: FF(6) }}
            barCategoryGap="6%"
          >
            <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="var(--border-color)" />
            <XAxis
              dataKey="label"
              tick={(props) => {
                const { x, y, payload, index } = props;
                const entry = data[index];
                return (
                  <g transform={`translate(${x},${y})`}>
                    <text dy={FF(10)} textAnchor="middle" fontSize={FF(13)} fill="var(--text-secondary)">
                      {/* Si el año completo no cabe en su espacio, se abrevia ('15) para no encimar el eje */}
                      {/^[0-9]{4}$/.test(String(payload.value)) && slotW < 4 * FF(13) * 0.6 + 6
                        ? `’${String(payload.value).slice(2)}`
                        : payload.value}
                    </text>
                    {entry?.partial && (
                      <text dy={FF(25)} textAnchor="middle" fontSize={FF(12)} fontWeight="600" fill="var(--color-accent)">{entry.periodo}</text>
                    )}
                  </g>
                );
              }}
              height={data.some(d => d.partial) ? FF(40) : FF(26)}
              axisLine={false}
              tickLine={false}
              tickMargin={FF(6)}
              minTickGap={-200}
            />
            <YAxis hide={true} />
            <Tooltip
              isAnimationActive={false}
              cursor={{ fill: 'var(--bg-main)' }}
              content={({ active, payload, label }) => {
                if (!active || !payload?.length) return null;
                const item = payload[0];
                const name = item?.payload?.partial ? `${tooltipLabel} (${item.payload.periodo}, año parcial)` : tooltipLabel;
                return (
                  <div className="chart-tip" style={{ fontSize: FF(12) }}>
                    <div className="chart-tip-label">{label}</div>
                    <div>{name}: <strong className="tabular">{formatValue(item.value)}</strong></div>
                    {/* Pista del desglose: todas las barras (años o meses) abren subtipos */}
                    <div className="chart-tip-hint">Clic para ver subtipos</div>
                  </div>
                );
              }}
            />
            <ActiveLabelTracker labelRef={activeLabelRef} />
            <Bar dataKey="value" radius={[F(6), F(6), 0, 0]} fill="var(--color-accent)"
              {...CHART_ANIM}
              onClick={handleBarClick}
              style={{ cursor: 'pointer' }}
            >
              <LabelList
                dataKey="value"
                position="top"
                content={(props) => {
                  const { x, y, width, value, index } = props;
                  if (destacados && !destacados.has(index)) return null;
                  const fs = LABEL_FS;
                  const text = formatValue(value);
                  const labelY = staggerLabels
                    ? chartTop - FF(8) - (index % labelRows) * LABEL_STEP
                    : y - FF(8);
                  return (
                    <text
                      x={x + width / 2}
                      y={labelY}
                      fill="var(--text-primary)"
                      textAnchor="middle"
                      dominantBaseline="middle"
                      fontSize={fs}
                      fontWeight="700"
                    >
                      {text}
                    </text>
                  );
                }}
              />
              {data.map((entry, index) => (
                <Cell
                  key={`cell-${index}`}
                  fill="var(--color-accent)"
                  fillOpacity={entry.partial ? 0.4 : 1}
                  stroke={entry.partial ? 'var(--color-accent)' : 'none'}
                  strokeDasharray={entry.partial ? '4 3' : undefined}
                  strokeWidth={entry.partial ? 1.5 : 0}
                />
              ))}
            </Bar>
          </BarChart>
        </ResponsiveContainer>
      </div>
      {drillModal && (
        <DrillDownModal
          title={drillModal.title}
          subtitle={drillModal.subtitle}
          data={drillModal.data}
          loading={drillModal.loading}
          onClose={() => setDrillModal(null)}
          valueLabel={drillModal.valueLabel || tooltipLabel}
          showRank={drillModal.showRank || false}
          showPct={drillModal.showPct || false}
          isRate={drillModal.isRate || false}
          nameLabel={drillModal.nameLabel}
          countNoun={drillModal.countNoun}
          error={drillModal.error || false}
          onRetry={drillModal.retry}
          exportFilename={drillModal.exportFilename}
          exportFilters={drillModal.exportFilters}
        />
      )}
    </div>
  );
};

export default memo(ChartBarYears);
