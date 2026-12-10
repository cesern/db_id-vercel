import React, { useState, useEffect, useRef, useMemo, useId, memo } from 'react';
import { ComposableMap, Geographies, Geography } from 'react-simple-maps';
import { scaleSqrt } from 'd3-scale';

// Extremos del degradado del azul institucional
const MAP_LOW = '#e6e9f2';
const MAP_HIGH = '#455993';
// "Sin dato": gris cálido, fuera de la rampa azul (antes #e2e8f0, casi igual al tono de 0)
const MAP_NODATA = '#d6d3d1';
const MAP_NODATA_BORDER = '#a8a29e';
import axios from 'axios';
import { API_URL } from '../api';
import LoadingSpinner from './LoadingSpinner';
import EmptyState from './EmptyState';
import { chartTitle, periodLabel, todoEnCero, sinDatosCopy, csvValueLabel, RATE_LABEL, metricLabel } from '../utils/labels';
import ExportMenu from './ExportMenu';
import FullScreenHeader from './FullScreenHeader';
import { downloadCSV, copyTableToClipboard } from '../utils/exportUtils';
import DrillDownModal from './DrillDownModal';
import { useFullscreenScale } from '../utils/fullscreenScale';
import { useExitAnimation } from '../utils/useExitAnimation';
import { normalizar } from '../utils/buscar';
import { buscarDatoGeo } from '../utils/geoMatch';

// NOTA: El mapa solo soporta dos vistas:
//   1. Vista Nacional (entidad = "All")  → muestra todas las entidades usando /mexico_geo.json
//   2. Vista Sonora   (entidad = "Sonora") → muestra municipios de Sonora usando /sonora_geo.json
// Para cualquier otra entidad seleccionada, el mapa nacional se mantiene visible
// con el filtro activo (los datos se filtran) pero sin cambio de zoom ni de región.

const MapMexico = ({ selectedFilters: requestedFilters, metricType: requestedMetric, onInitialLoad, mesFinal }) => {
  // Métrica con la que se pidieron los datos mostrados: rótulos y formato la siguen a ella, no a la
  // prop, para que al cambiar Cifras↔Tasa nunca aparezca una cifra absoluta rotulada como tasa.
  const [dataMetric, setDataMetric] = useState(requestedMetric);
  // Filtros con los que se pidieron los datos mostrados. Todo lo que se pinta (rótulos, periodo,
  // lugar, ámbito) sale de ellos, no de la prop: mientras carga una consulta nueva se sigue viendo
  // la anterior completa bajo el velo, nunca un rótulo nuevo con la cifra vieja.
  const [dataFilters, setDataFilters] = useState(requestedFilters);
  const selectedFilters = dataFilters;
  const metricType = dataMetric;
  const dataset = selectedFilters?.dataset || 'delitos';
  const isVictimas = dataset === 'victimas';
  const isVictimasMun = dataset === 'victimas_mun';
  const isVictimasBase = isVictimas || isVictimasMun;
  const isAltoImpacto = dataset === 'alto_impacto';
  const wireDataset = isAltoImpacto ? 'delitos' : dataset;
  const isSonora = !isVictimas && selectedFilters?.entidad === "Sonora";
  const geoUrl = isSonora ? "/sonora_geo.json" : "/mexico_geo.json";
  
  const [tooltipData, setTooltipData] = useState(null);
  // Tabulación itinerante: una sola región es parada de Tab; las flechas mueven el foco entre regiones
  const [rovingKey, setRovingKey] = useState(null);
  const keysHintId = useId(); // ayuda de flechas: un solo texto, referido por las regiones
  const [stateData, setStateData] = useState([]);
  const [maxVal, setMaxVal] = useState(100);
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
  const mapWrapRef = useRef(null);
  const [mapSize, setMapSize] = useState({ w: 0, h: 0 });

  // Medir el contenedor del mapa para auto-ajustar en fullscreen
  useEffect(() => {
    const el = mapWrapRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver((entries) => {
      const r = entries[0].contentRect;
      setMapSize({ w: r.width, h: r.height });
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Vista normal: el lienzo toma la proporción real de la tarjeta (columna angosta y alta)
  // y la escala se ajusta para que el geo la llene, en vez de quedar con franjas vacías.
  // Escritorio (>=1024px): la columna del mapa tiene altura fija y se puede medir.
  // En tablet/móvil la altura depende del propio mapa: medirla crea un ciclo
  // (Safari lo estira sin fin), así que ahí se usa una proporción fija por forma.
  const [isDesktopLayout, setIsDesktopLayout] = useState(
    () => typeof window === 'undefined' || window.matchMedia('(min-width: 1024px)').matches
  );
  useEffect(() => {
    const mq = window.matchMedia('(min-width: 1024px)');
    const onChange = (e) => setIsDesktopLayout(e.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  // Pantalla completa usa el mismo lienzo proporcional (medido): antes calculaba la escala en
  // píxeles sobre el viewBox por defecto 800×600 y recortaba Sonora.
  const normalCanvas = useMemo(() => {
    const { w, h } = mapSize;
    const W = 800;
    let H;
    if (!isDesktopLayout && !isFullScreen) {
      H = isSonora ? 860 : 540; // Sonora es vertical; México, horizontal
    } else {
      if (w < 10 || h < 10) return null;
      H = Math.round(W * h / w);
      // Nacional en la columna angosta: el lienzo toma el alto de la forma de México (más un margen)
      // y el bloque mapa + leyenda se centra; antes el lienzo era alto como la columna y el mapa
      // quedaba como una franja en medio de una tarjeta vacía
      if (!isSonora && !isFullScreen) H = Math.min(H, Math.round(W * 0.34 / 0.53 * 1.12));
    }
    // Extensión en radianes Mercator: Sonora ≈ 0.117 × 0.124; México ≈ 0.53 × 0.34
    const s = isSonora ? Math.min(0.9 * W / 0.117, 0.9 * H / 0.124) : Math.min(0.92 * W / 0.53, 0.92 * H / 0.34);
    return { W, H, scale: Math.round(s) };
  }, [mapSize, isFullScreen, isSonora, isDesktopLayout]);
  const mapScale = normalCanvas?.scale || (isSonora ? 4000 : 1200);

  // Factor de escala fullscreen (1 en vista normal) para el tooltip
  const fsScale = useFullscreenScale(isFullScreen);
  // Mapa nacional en la vista normal de escritorio: mapa y leyenda completa, juntos y centrados
  const nacionalCompacto = !isSonora && !isFullScreen && isDesktopLayout;

  // Builds shared filter query params from selectedFilters
  const buildFilterParams = (params) => {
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
    if (selectedFilters.meses && selectedFilters.meses.length > 0) params.append('meses', selectedFilters.meses.join(','));
    if (isAltoImpacto) {
      const ai = Array.isArray(selectedFilters.altoImpacto) ? selectedFilters.altoImpacto : [];
      params.append('altoImpacto', ai.join('|'));
    }
  };

  // Periodo del desglose (mismo rótulo que la tarjeta) y nombre de archivo sin acentos ni espacios
  const drillPeriod = periodLabel(selectedFilters?.anio ?? '', selectedFilters?.meses, mesFinal);
  const slug = (s) => String(s).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');

  // Clic en entidad (mapa nacional) → desglose de municipios (o subtipos en Víctimas)
  const handleEntityClick = async (entidadName) => {
    if (!entidadName || entidadName === 'Desconocido') return;
    // Con una consulta en curso los datos a la vista son de los filtros anteriores: sin drill hasta que llegue
    if (loading) return;
    setDrillModal({ title: entidadName, data: null, loading: true, retry: () => handleEntityClick(entidadName) });
    try {
      const params = new URLSearchParams();
      params.append('dataset', wireDataset);
      params.append('metric_type', metricType);
      params.append('entidad', entidadName);
      if (selectedFilters.anio) params.append('anio', selectedFilters.anio);
      buildFilterParams(params);

      const endpoint = isVictimas ? 'api/incidencia_por_delito' : 'api/incidencia_por_municipio';
      if (isVictimas) {
        params.append('categoria', 'subtipo_delito');
      }

      const res = await axios.get(`${API_URL}/${endpoint}?${params.toString()}`);
      const rawData = res.data || [];
      const mappedData = rawData.map(d => ({
        name: isVictimas ? d.name : (d.municipio || d.name),
        value: typeof d.value === 'number' ? d.value : (parseFloat(d.value) || 0),
        rank: d.id,
      }));
      const dataLabel = isVictimasBase ? 'Víctimas' : 'Delitos';
      const isRate = metricType === 'rate';
      const modalTitle = isVictimas ? `${entidadName}` : `Municipios — ${entidadName}`;
      const modalSubtitle = `${isVictimas ? 'Subtipo de delito' : 'Desglose por municipio'} · ${drillPeriod} · ${metricLabel(metricType)}`;

      setDrillModal({
        title: modalTitle,
        subtitle: modalSubtitle,
        data: mappedData,
        loading: false,
        valueLabel: isRate ? RATE_LABEL : dataLabel,
        isRate,
        exportFilename: `desglose_${isVictimas ? 'subtipos' : 'municipios'}_${slug(entidadName)}.csv`,
        exportFilters: { ...selectedFilters, metricType, entidad: entidadName, municipio: 'All' },
        nameLabel: isVictimas ? 'Subtipo de delito' : 'Municipio',
        countNoun: isVictimas ? ['subtipo', 'subtipos'] : ['municipio', 'municipios'],
        showRank: true,
        // Las tasas de municipios distintos no se suman: sin "% del total" ni total al pie
        showPct: isVictimas || !isRate,
        showTotal: isVictimas || !isRate,
      });
    } catch (err) {
      console.error('Error fetching entity drill-down', err);
      setDrillModal(prev => ({ ...prev, loading: false, data: [], error: true }));
    }
  };

  // Clic en municipio (mapa Sonora) → desglose por subtipo de delito
  const handleMunicipioClick = async (municipioName) => {
    if (!municipioName || municipioName === 'Desconocido') return;
    // Con una consulta en curso los datos a la vista son de los filtros anteriores: sin drill hasta que llegue
    if (loading) return;
    setDrillModal({ title: municipioName, data: null, loading: true, retry: () => handleMunicipioClick(municipioName) });
    try {
      const params = new URLSearchParams();
      params.append('categoria', 'subtipo_delito');
      params.append('dataset', wireDataset);
      params.append('metric_type', metricType);
      params.append('entidad', 'Sonora');
      params.append('municipio', municipioName);
      if (selectedFilters.anio) params.append('anio', selectedFilters.anio);
      buildFilterParams(params);
      const res = await axios.get(`${API_URL}/api/incidencia_por_delito?${params.toString()}`);
      const rawData = res.data || [];
      const mappedData = rawData.map(d => ({
        name: d.name,
        value: typeof d.value === 'number' ? d.value : (parseFloat(d.value) || 0),
        rank: d.id,
      }));
      const dataLabel = isVictimasBase ? 'Víctimas' : 'Delitos';
      const isRate = metricType === 'rate';
      setDrillModal({
        title: `${municipioName}, Sonora`,
        subtitle: `Subtipo de delito · ${drillPeriod} · ${metricLabel(metricType)}`,
        data: mappedData,
        loading: false,
        valueLabel: isRate ? RATE_LABEL : dataLabel,
        isRate,
        exportFilename: `desglose_subtipos_${slug(municipioName)}.csv`,
        exportFilters: { ...selectedFilters, metricType, entidad: 'Sonora', municipio: municipioName },
        nameLabel: 'Subtipo de delito',
        countNoun: ['subtipo', 'subtipos'],
        showRank: true,
        showPct: true,
      });
    } catch (err) {
      console.error('Error fetching subtipo drill-down', err);
      setDrillModal(prev => ({ ...prev, loading: false, data: [], error: true }));
    }
  };


  useEffect(() => {
    if (!requestedFilters) return;
    // Lo pedido (no lo mostrado): conjunto, ámbito y mapa de la consulta que sale ahora
    const reqDataset = requestedFilters.dataset || 'delitos';
    const isAltoImpacto = reqDataset === 'alto_impacto';
    const wireDataset = isAltoImpacto ? 'delitos' : reqDataset;
    const isSonora = reqDataset !== 'victimas' && requestedFilters.entidad === 'Sonora';

    const controller = new AbortController();
    setLoading(true);

    const params = new URLSearchParams();
    params.append("dataset", wireDataset);
    params.append("metric_type", requestedMetric);
    if (requestedFilters.anio) params.append("anio", requestedFilters.anio);
    if (isAltoImpacto) {
      const ai = Array.isArray(requestedFilters.altoImpacto) ? requestedFilters.altoImpacto : [];
      params.append("altoImpacto", ai.join('|'));
    }

    // Para el mapa de Sonora pasamos la entidad para obtener sus municipios.
    // Para el mapa nacional NO pasamos entidad (mostramos todas).
    if (isSonora) {
      params.append("entidad", "Sonora");
    }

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

    const endpoint = isSonora ? "api/incidencia_por_municipio" : "api/incidencia_por_entidad";

    axios.get(`${API_URL}/${endpoint}?${params.toString()}`, { signal: controller.signal })
      .then(res => {
        setError(false);
        if (res.data) {
          setStateData(res.data);
          setDataMetric(requestedMetric);
          setDataFilters(requestedFilters);
          const numericValues = res.data
            .map(d => typeof d.value === 'number' ? d.value : parseFloat(d.value))
            .filter(v => !isNaN(v));
          const m = numericValues.length > 0 ? Math.max(...numericValues, 1) : 1;
          setMaxVal(m);
        }
      })
      .catch(err => {
        if (axios.isCancel(err)) return; // petición cancelada, ignorar
        console.error("Error fetching map data", err);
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

  // Escala de raíz cuadrada: el color refleja la magnitud (Hermosillo 7,157 intenso,
  // San Luis Río Colorado 1,296 en tono medio) sin que el valor máximo deje al resto en blanco.
  const colorScale = scaleSqrt().domain([0, maxVal]).range([MAP_LOW, MAP_HIGH]).clamp(true);

  // Leyenda fiel a la escala: el color en cada punto de la barra es el de ese valor (raíz cuadrada),
  // no un degradado lineal entre los extremos (con el lineal, el centro parecía la mitad y era el 25 %)
  const legendGradient = `linear-gradient(to right, ${[0, 0.0625, 0.25, 0.5625, 1]
    .map(p => `${colorScale(maxVal * p)} ${p * 100}%`).join(', ')})`;

  const getFillColor = (val) => {
    if (val === "N/D" || val === undefined || val === null) {
      return MAP_NODATA;
    }
    const num = typeof val === 'number' ? val : parseFloat(val);
    if (isNaN(num)) {
      return MAP_NODATA;
    }
    return colorScale(num);
  };

  const formatValue = (val) => {
    if (val === 'N/D' || val === undefined || val === null) return 'N/D';
    const num = typeof val === 'number' ? val : parseFloat(val);
    if (isNaN(num)) return 'N/D';
    if (metricType === 'rate') {
      return num.toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    }
    return num.toLocaleString('es-MX');
  };

  const getExportData = () => {
    const valLabel = isVictimasBase ? "Víctimas" : "Incidencia";
    const csvValLabel = csvValueLabel(valLabel, metricType);
    const headers = [isSonora ? "Municipio" : "Entidad", csvValLabel];
    const dataForExport = stateData.map(d => [d.name, d.value]);
    return { headers, dataForExport };
  };

  const handleDownloadCSV = () => {
    const { headers, dataForExport } = getExportData();
    const filename = isSonora
      ? (isAltoImpacto ? "datos_municipios_sonora_alto_impacto.csv" : "datos_municipios_sonora.csv")
      : (isVictimasBase ? "datos_entidades_victimas.csv" : (isAltoImpacto ? "datos_entidades_alto_impacto.csv" : "datos_entidades_incidencia.csv"));
    downloadCSV(filename, dataForExport, headers, { ...selectedFilters, metricType });
  };

  const handleCopyData = () => {
    const { headers, dataForExport } = getExportData();
    copyTableToClipboard(dataForExport, headers);
  };

  // Título compartido (utils/labels): sigue al dataset, incluida Víctimas Municipios
  const mapTitle = chartTitle(dataset, metricType, isSonora ? 'por municipio (Sonora)' : 'por entidad (Nacional)');

  const tooltipLabel = isVictimasBase ? 'Víctimas' : 'Incidencia';

  // Periodo sin datos (todo en 0): estado vacío en lugar de una escala 0–1 engañosa. Con los datos A LA
  // VISTA, no con `loading` (mientras carga, la leyenda 0–1 asomaba hasta llegar la respuesta)
  const mapEnCero = !error && todoEnCero(stateData);
  const sinDatos = sinDatosCopy(selectedFilters?.anio ?? '', selectedFilters?.meses, mesFinal);

  // Qué abre el clic (y Enter/Espacio con el teclado): municipios en el mapa nacional, subtipos en
  // Sonora o en Víctimas (sin municipios)
  const drillHint = (isSonora || isVictimas) ? 'Clic para ver subtipos' : 'Clic para ver municipios';
  const openDrill = (name) => (isSonora ? handleMunicipioClick(name) : handleEntityClick(name));

  // Sin regiones enfocables mientras hay estado vacío/error o carga inicial
  const regionsFocusable = !loading && !error && stateData.length > 0 && !mapEnCero;
  const handleRegionKeyDown = (e, name) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      openDrill(name);
      return;
    }
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
    if (step === undefined && e.key !== 'Home' && e.key !== 'End') return;
    e.preventDefault();
    const paths = [...(mapWrapRef.current?.querySelectorAll('path.rsm-geography') || [])];
    const i = paths.indexOf(e.currentTarget);
    if (i < 0 || paths.length === 0) return;
    const next = e.key === 'Home' ? 0 : e.key === 'End' ? paths.length - 1 : (i + step + paths.length) % paths.length;
    paths[next].focus();
  };

  return (
    <div 
      ref={cardRef} 
      className={isFullScreen ? `fullscreen-immersive-overlay${fsClosing ? ' is-closing' : ''}` : ""}
      style={isFullScreen ? {} : { display: 'flex', flexDirection: 'column', height: '100%', width: '100%', position: 'relative' }}
    >
      {isFullScreen ? (
        <FullScreenHeader
          title={mapTitle}
          selectedFilters={selectedFilters}
          metricType={metricType}
          onClose={() => setFsOpen(false)}
          returnFocusRef={fsTriggerRef}
          extraActions={
            <ExportMenu subject={mapTitle}
              elementRef={cardRef}
              imageFilename={isSonora ? "mapa_sonora.png" : (isVictimasBase ? "mapa_victimas_mexico.png" : "mapa_delitos_mexico.png")}
              onDownloadCSV={handleDownloadCSV}
              onCopyTable={handleCopyData}
            />
          }
        />
      ) : (
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem', marginBottom: '0.5rem', paddingRight: '0.5rem' }}>
          <div style={{ minWidth: 0 }}>
            <h2 style={{ fontSize: '1rem', fontWeight: 600, color: 'var(--color-primary)', margin: 0 }}>
              {mapTitle}
            </h2>
            <div className="card-period">{periodLabel(selectedFilters?.anio ?? '', selectedFilters?.meses, mesFinal)}</div>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
            <ExportMenu subject={mapTitle}
              elementRef={cardRef}
              imageFilename={isSonora ? "mapa_sonora.png" : (isVictimasBase ? "mapa_victimas_mexico.png" : "mapa_delitos_mexico.png")}
              onDownloadCSV={handleDownloadCSV}
              onCopyTable={handleCopyData}
            />
            {/* Mapa de referencia: el análisis detallado se hace ampliado */}
            <button
              type="button"
              className="card-icon-btn card-icon-btn--text"
              ref={fsTriggerRef}
              onClick={() => setFsOpen(true)}
              title="Ampliar mapa en pantalla completa"
              aria-label="Ampliar mapa en pantalla completa"
            >
              <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7" />
              </svg>
              Ampliar
            </button>
          </div>
        </div>
      )}

      <div ref={mapWrapRef} style={{ flex: isDesktopLayout || isFullScreen ? 1 : 'none', position: 'relative', width: '100%', minHeight: 0, ...(nacionalCompacto ? { display: 'flex', flexDirection: 'column', justifyContent: 'center', gap: '0.75rem' } : {}) }}>
        <p id={keysHintId} className="sr-only">Usa las flechas para cambiar de región; Enter abre el desglose.</p>
        {loading && <LoadingSpinner size="md" />}
        {!loading && error && <EmptyState variant="error" onRetry={() => setRetryKey(k => k + 1)} />}
        {!loading && !error && stateData.length === 0 && <EmptyState />}
        {mapEnCero && <EmptyState title={sinDatos.title} detail={sinDatos.detail} />}

        {/* Custom Tooltip Overlay */}
        {tooltipData && (
          <div style={{
            position: 'absolute',
            top: '10px',
            right: '10px',
            backgroundColor: 'white',
            padding: '0.75rem 1rem',
            borderRadius: 'var(--radius-md)',
            boxShadow: 'var(--shadow-lg)',
            border: '1px solid var(--border-color)',
            pointerEvents: 'none',
            zIndex: 10
          }}>
            <div style={{ fontWeight: 600, fontSize: `${0.875 * fsScale}rem`, marginBottom: '0.25rem' }}>
              {tooltipData.name}
            </div>
            <div style={{ fontSize: `${0.75 * fsScale}rem`, color: 'var(--text-secondary)' }}>
              {metricType === 'rate' ? RATE_LABEL : tooltipLabel}: <strong style={{ color: 'var(--text-primary)' }}>{formatValue(tooltipData.value)}</strong>
            </div>
            {tooltipData.name !== 'Desconocido' && (
              <div className="chart-tip-hint" style={{ fontSize: `${0.75 * fsScale}rem` }}>{drillHint}</div>
            )}
          </div>
        )}

        <ComposableMap
          {...(normalCanvas ? { width: normalCanvas.W, height: normalCanvas.H } : {})}
          projection="geoMercator"
          projectionConfig={{
            scale: mapScale,
            center: isSonora ? [-111.5, 29.5] : [-102, 24]
          }}
          style={{ width: "100%", height: (isDesktopLayout || isFullScreen) && !nacionalCompacto ? "100%" : "auto", display: "block", flexShrink: 0 }}
        >
          <Geographies geography={geoUrl}>
            {({ geographies }) => {
              // Parada de Tab: la última región enfocada; si no, el municipio elegido o la primera región
              const selMun = isSonora && selectedFilters?.municipio && selectedFilters.municipio !== 'All' ? normalizar(selectedFilters.municipio) : null;
              const selGeo = selMun ? geographies.find(g => normalizar(g.properties.MUN || '') === selMun) : null;
              const tabKey = geographies.some(g => g.rsmKey === rovingKey) ? rovingKey : (selGeo || geographies[0])?.rsmKey;
              return geographies.map((geo) => {
                const stateName = isSonora ? (geo.properties.MUN || "Desconocido") : (geo.properties.nom_ent || "Desconocido");

                const foundData = buscarDatoGeo(stateData, stateName, isSonora);

                const realValue = foundData ? foundData.value : undefined;
                // Nombre a mostrar y a consultar: el de los datos ("Álamos"), no el del archivo
                // geográfico ("Alamos"), que no coincide con el filtro por municipio
                const shownName = foundData ? ((isSonora ? foundData.municipio : foundData.name) || stateName) : stateName;

                return (
                  <Geography
                    key={geo.rsmKey}
                    geography={geo}
                    onMouseEnter={() => setTooltipData({ name: shownName, value: realValue })}
                    onMouseLeave={() => setTooltipData(null)}
                    onClick={() => openDrill(shownName)}
                    // Tabulación itinerante (una parada de Tab); con foco muestra el tooltip,
                    // flechas/Inicio/Fin cambian de región y Enter/Espacio abre el desglose
                    tabIndex={regionsFocusable && geo.rsmKey === tabKey ? 0 : -1}
                    role="button"
                    aria-label={`${shownName}: ${formatValue(realValue)}. ${drillHint.replace('Clic para', 'Enter para')}`}
                    aria-describedby={keysHintId}
                    onFocus={() => { setRovingKey(geo.rsmKey); setTooltipData({ name: shownName, value: realValue }); }}
                    onBlur={() => setTooltipData(null)}
                    onKeyDown={(e) => handleRegionKeyDown(e, shownName)}
                    style={{
                      default: {
                        fill: getFillColor(realValue),
                        stroke: "#ffffff",
                        strokeWidth: 0.5,
                        outline: "none",
                        transition: "fill 160ms ease, stroke 160ms ease"
                      },
                      hover: {
                        fill: "#f59e0b",
                        stroke: "#b45309",
                        strokeWidth: 1.5,
                        outline: "none",
                        cursor: "pointer",
                        transition: "fill 160ms ease, stroke 160ms ease"
                      },
                      pressed: {
                        fill: "#d97706",
                        outline: "none"
                      }
                    }}
                  />
                );
              });
            }}
          </Geographies>
        </ComposableMap>

        {/* Leyenda de la escala de color (se exporta junto con el mapa).
            Vista normal: una sola fila compacta; pantalla completa: bloque con título. */}
        {!error && !mapEnCero && stateData.length > 0 && maxVal > 0 && (
          <div
            role="img"
            aria-label={`Escala de color (raíz cuadrada): de 0 a ${formatValue(maxVal)} ${metricType === 'rate' ? 'por 100 mil habitantes' : tooltipLabel.toLowerCase()}`}
            style={{
              ...(nacionalCompacto ? { position: 'relative', alignSelf: 'stretch', margin: '0 0.5rem' } : { position: 'absolute', left: '0.5rem', bottom: '0.5rem' }),
              zIndex: 3,
              background: 'rgba(255,255,255,0.92)', border: '1px solid var(--border-color)',
              color: 'var(--text-secondary)',
              ...(isFullScreen || nacionalCompacto
                ? { borderRadius: '8px', padding: '0.4rem 0.6rem', minWidth: '150px', fontSize: `${0.72 * Math.max(1, fsScale || 1)}rem` }
                : { borderRadius: '6px', padding: '0.25rem 0.5rem', fontSize: '0.75rem', display: 'flex', alignItems: 'center', gap: '0.4rem', whiteSpace: 'nowrap' })
            }}
          >
            {isFullScreen || nacionalCompacto ? (
              <>
                <div style={{ fontWeight: 600, color: 'var(--color-primary)', marginBottom: '0.25rem' }}>
                  {metricType === 'rate' ? `${tooltipLabel} · tasa por 100 mil hab.` : tooltipLabel}
                </div>
                <div style={{ height: '8px', borderRadius: '4px', background: legendGradient, border: '1px solid rgba(69,89,147,0.2)' }} />
                <div className="tabular" style={{ display: 'flex', justifyContent: 'space-between', marginTop: '0.2rem', gap: '0.75rem' }}>
                  <span>0</span>
                  <span>{formatValue(metricType === 'rate' ? maxVal / 2 : Math.round(maxVal / 2))}</span>
                  <span>{formatValue(maxVal)}</span>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.35rem', marginTop: '0.2rem' }}>
                  <span aria-hidden="true" style={{ width: '10px', height: '10px', borderRadius: '2px', background: MAP_NODATA, border: `1px solid ${MAP_NODATA_BORDER}` }} />
                  Sin dato
                </div>
              </>
            ) : (
              <>
                <span className="tabular">0</span>
                <span aria-hidden="true" style={{ width: '64px', height: '6px', borderRadius: '3px', background: legendGradient, border: '1px solid rgba(69,89,147,0.2)' }} />
                <span className="tabular">{formatValue(maxVal)}</span>
                <span aria-hidden="true" style={{ width: '8px', height: '8px', marginLeft: '0.3rem', borderRadius: '2px', background: MAP_NODATA, border: `1px solid ${MAP_NODATA_BORDER}` }} />
                <span>Sin dato</span>
              </>
            )}
          </div>
        )}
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
          showTotal={drillModal.showTotal !== false}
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

export default memo(MapMexico);
