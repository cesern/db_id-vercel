from typing import Optional
from enum import Enum
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from pathlib import Path
import json
import time
import unicodedata
from datetime import datetime
import duckdb
import pandas as pd
from app.config import admin_config_problems, settings

class DatasetEnum(str, Enum):
    delitos = "delitos"
    victimas = "victimas"
    victimas_mun = "victimas_mun"

app = FastAPI()

# Admin apagado por defecto: ENABLE_ADMIN=true lo enciende solo si la config es segura
ADMIN_PROBLEMS = admin_config_problems(settings) if settings.enable_admin else []
ADMIN_ACTIVE = settings.enable_admin and not ADMIN_PROBLEMS
ADMIN_CROSS_SITE = bool(settings.get_cors_origins_list)

if settings.enable_admin and ADMIN_PROBLEMS:
    print("[ADMIN] deshabilitado: " + "; ".join(ADMIN_PROBLEMS))
elif ADMIN_ACTIVE:
    print(f"[ADMIN] habilitado (modo {'dominios distintos' if ADMIN_CROSS_SITE else 'mismo dominio'})")

if ADMIN_ACTIVE and ADMIN_CROSS_SITE:
    # Admin en otro dominio: orígenes exactos y cookies permitidas
    app.add_middleware(
        CORSMiddleware,
        allow_origins=settings.get_cors_origins_list,
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
    )
else:
    # Tablero público (y admin en el mismo dominio, que no necesita CORS): sin credenciales
    app.add_middleware(
        CORSMiddleware,
        allow_origins=["*"],
        allow_credentials=False,
        allow_methods=["*"],
        allow_headers=["*"],
    )

BASE_DIR = Path(__file__).resolve().parent.parent
REPO_PARQUET_DIR = BASE_DIR / "storage" / "parquet"
PARQUET_DIR = Path(settings.published_dir)

# Initialize DuckDB in-memory and create views to parquet files
db = duckdb.connect(':memory:')

# Global pandas dataframes for cache
CACHE_POB_DF = None
CACHE_ENT_MAP = None
CACHE_MERGED_POP = None
CACHE_MUN_MAP = None
CACHE_MUN_POB_DF = None
CACHE_ANIO_RECIENTE = None
# Último mes con datos por conjunto y año, SIN filtros: {dataset: {año: mes 1-12}}
CACHE_MES_FINAL = {}
# Catálogo de lugares por conjunto y año: {dataset: {"entidades": df[Año, Entidad], "municipios": df[Año, Entidad, Municipio]}}.
# Algunos conjuntos (victimas_mun) no traen filas en cero: con él se completan los lugares que faltan.
CACHE_CATALOGO = {}
MES_NUM = {m: i for i, m in enumerate(
    ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto',
     'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'], start=1)}
# Filas de municipio que no son un municipio: no se clasifican en el ranking
# (se compara sin mayúsculas: el SESNSP escribe "No especificado" y "No Especificado")
NO_MUNICIPIO = {"no especificado", "otros municipios"}
# {dataset: df[Año, Entidad, Municipio]} sin población CONAPO; se calcula al primer uso
CACHE_SIN_POB = {}

def _no_municipio(serie):
    """Máscara de las filas cuyo "municipio" es una categoría residual."""
    return serie.astype(str).str.strip().str.casefold().isin(NO_MUNICIPIO)

def _municipios_sin_poblacion(dataset):
    """Municipios (por año) sin población: en tasa no se clasifican."""
    if dataset.value not in CACHE_SIN_POB:
        CACHE_SIN_POB[dataset.value] = db.cursor().execute(f"""
            SELECT a.anio AS "Año", a.Entidad, a.Municipio
            FROM (SELECT "Año" AS anio, Entidad, Municipio, MAX("Cve. Municipio") AS cve
                  FROM {dataset.value} GROUP BY 1, 2, 3) a
            LEFT JOIN (SELECT AÑO, CLAVE, MAX(POB_MIT_MUN) AS pop FROM poblacion GROUP BY AÑO, CLAVE) p
              ON p.AÑO = a.anio AND p.CLAVE = a.cve
            WHERE COALESCE(p.pop, 0) <= 0
        """).df()
    return CACHE_SIN_POB[dataset.value]

def reload_duckdb_views(strict: bool = False):
    """Recrea las vistas y caches. Con `strict`, un error en los caches se relanza
    (lo usa el admin para revertir una publicación que deja el tablero roto)."""
    global CACHE_POB_DF, CACHE_ENT_MAP, CACHE_MERGED_POP, CACHE_MUN_MAP, CACHE_MUN_POB_DF, CACHE_ANIO_RECIENTE, CACHE_MES_FINAL, CACHE_CATALOGO
    CACHE_SIN_POB.clear()
    # Drop existing views to recreate them
    views_to_drop = ["delitos", "victimas", "victimas_mun", "poblacion"]
    for v in views_to_drop:
        try:
            db.cursor().execute(f"DROP VIEW IF EXISTS {v}")
        except Exception:
            pass

    # Create views if files exist
    if (PARQUET_DIR / "delitos.parquet").exists():
        db.cursor().execute(f"CREATE VIEW delitos AS SELECT * FROM read_parquet('{PARQUET_DIR}/delitos.parquet')")
    if (PARQUET_DIR / "victimas.parquet").exists():
        db.cursor().execute(f"CREATE VIEW victimas AS SELECT * FROM read_parquet('{PARQUET_DIR}/victimas.parquet')")
    if (PARQUET_DIR / "victimas_mun.parquet").exists():
        db.cursor().execute(f"CREATE VIEW victimas_mun AS SELECT * FROM read_parquet('{PARQUET_DIR}/victimas_mun.parquet')")
    if (PARQUET_DIR / "pob_municipios.parquet").exists():
        db.cursor().execute(f"CREATE VIEW poblacion AS SELECT * FROM read_parquet('{PARQUET_DIR}/pob_municipios.parquet')")

    # Warm up caches for high-performance in-memory joins
    try:
        if (PARQUET_DIR / "pob_municipios.parquet").exists():
            CACHE_POB_DF = db.cursor().execute('SELECT CLAVE_ENT, AÑO as Año_Pob, MAX(POB_MIT_ENT) as pop FROM poblacion GROUP BY CLAVE_ENT, AÑO').df()
            CACHE_POB_DF['CLAVE_ENT'] = CACHE_POB_DF['CLAVE_ENT'].astype(int)
            CACHE_POB_DF['Año_Pob'] = CACHE_POB_DF['Año_Pob'].astype(int)
            
            CACHE_MUN_POB_DF = db.cursor().execute('SELECT CLAVE, AÑO as Año_Pob, MAX(POB_MIT_MUN) as pop FROM poblacion GROUP BY CLAVE, AÑO').df()
            CACHE_MUN_POB_DF['CLAVE'] = CACHE_MUN_POB_DF['CLAVE'].astype(int)
            CACHE_MUN_POB_DF['Año_Pob'] = CACHE_MUN_POB_DF['Año_Pob'].astype(int)
        
        if (PARQUET_DIR / "delitos.parquet").exists():
            CACHE_ENT_MAP = db.cursor().execute('SELECT Entidad, Clave_Ent FROM delitos WHERE Entidad IS NOT NULL GROUP BY Entidad, Clave_Ent').df()
            CACHE_ENT_MAP['Clave_Ent'] = CACHE_ENT_MAP['Clave_Ent'].astype(int)
            
            CACHE_MUN_MAP = db.cursor().execute('SELECT Entidad, Municipio, "Cve. Municipio" FROM delitos WHERE Municipio IS NOT NULL GROUP BY Entidad, Municipio, "Cve. Municipio"').df()
            if 'Cve. Municipio' in CACHE_MUN_MAP.columns:
                CACHE_MUN_MAP['Cve. Municipio'] = CACHE_MUN_MAP['Cve. Municipio'].astype(int)

            res = db.cursor().execute('SELECT MAX("Año") FROM delitos').fetchone()
            CACHE_ANIO_RECIENTE = int(res[0]) if res and res[0] is not None else None

        # Hasta qué mes publica la fuente cada año (sobre todo el conjunto, no sobre los filtros):
        # un delito poco frecuente con 0 casos en diciembre no debe marcar el año como parcial
        mes_final = {}
        meses_sql = ", ".join(f"('{m}', {i})" for i, m in enumerate(
            ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto',
             'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'], start=1))
        for ds, val_col in (("delitos", "Incidencia"), ("victimas", "Víctimas"), ("victimas_mun", "Víctimas")):
            if not (PARQUET_DIR / f"{ds}.parquet").exists():
                continue
            rows = db.cursor().execute(
                f'SELECT t."Año", MAX(m.n) FROM {ds} t JOIN (VALUES {meses_sql}) m(nombre, n) ON t.Mes = m.nombre '
                f'WHERE t."{val_col}" > 0 GROUP BY t."Año"'
            ).fetchall()
            mes_final[ds] = {int(a): int(n) for a, n in rows if a is not None and n is not None}
        CACHE_MES_FINAL = mes_final

        # Catálogo de lugares de cada conjunto (una consulta al cargar; después todo es en memoria)
        catalogo = {}
        for ds in ("delitos", "victimas", "victimas_mun"):
            if not (PARQUET_DIR / f"{ds}.parquet").exists():
                continue
            cols = [r[1] for r in db.cursor().execute(f"PRAGMA table_info({ds})").fetchall()]
            entrada = {"entidades": db.cursor().execute(
                f'SELECT DISTINCT "Año", Entidad FROM {ds} WHERE Entidad IS NOT NULL AND "Año" IS NOT NULL').df()}
            if "Municipio" in cols:
                entrada["municipios"] = db.cursor().execute(
                    f'SELECT DISTINCT "Año", Entidad, Municipio FROM {ds} '
                    f'WHERE Municipio IS NOT NULL AND Entidad IS NOT NULL AND "Año" IS NOT NULL').df()
            catalogo[ds] = entrada
        CACHE_CATALOGO = catalogo

        if CACHE_ENT_MAP is not None and CACHE_POB_DF is not None:
            CACHE_MERGED_POP = pd.merge(CACHE_ENT_MAP, CACHE_POB_DF, left_on='Clave_Ent', right_on='CLAVE_ENT')
    except Exception as e:
        print("Error populating backend cache:", e)
        if strict:
            raise

# Almacén del admin: se siembra desde el repo antes de la carga inicial
STORE = None
if ADMIN_ACTIVE:
    from app.services.datastore import DataStore

    STORE = DataStore(
        root=Path(settings.data_store_dir),
        published_dir=PARQUET_DIR,
        repo_dir=REPO_PARQUET_DIR,
        reload=lambda: reload_duckdb_views(strict=True),
        persistent=settings.store_persistent,
    )
    if PARQUET_DIR.resolve() != REPO_PARQUET_DIR.resolve():
        sembrados = STORE.seed()
        if sembrados:
            print(f"[DATOS] sembrado {', '.join(sembrados)} desde el repo")

# Initial load
reload_duckdb_views()

if ADMIN_ACTIVE:
    from app.routes import admin
    admin.init(STORE)
    app.include_router(admin.router)

def _orden_es(texto: str) -> tuple:
    """Clave de orden alfabético español: sin acentos ni mayúsculas (Álamos con la A, México antes
    de Morelos); el texto original desempata. DuckDB ordena por código y dejaba las tildes al final."""
    base = "".join(c for c in unicodedata.normalize("NFD", texto) if not unicodedata.combining(c))
    return (base.casefold(), texto)

# ── Ausencia de fila = cero (solo en periodos ya publicados) ──────────────────
# victimas_mun no trae filas en cero: un municipio sin víctimas de un delito no aparece para ese
# delito. Se completa con el catálogo del propio conjunto. Nunca se inventan ceros en meses que
# la fuente aún no publica (CACHE_MES_FINAL), ni cuando el filtro de alto impacto dejó la consulta vacía.
def _meses_pedidos(meses: Optional[str]) -> Optional[set]:
    if not meses:
        return None
    return {MES_NUM[m.strip()] for m in meses.split(',') if m.strip() in MES_NUM}

def _periodo_publicado(dataset: DatasetEnum, anio, meses: Optional[str]) -> bool:
    """True si al menos uno de los meses pedidos de ese año ya está publicado."""
    mes_final = CACHE_MES_FINAL.get(dataset.value, {}).get(int(anio))
    if not mes_final:
        return False
    pedidos = _meses_pedidos(meses)
    return True if pedidos is None else any(m <= mes_final for m in pedidos)

def _sin_relleno(df_res, altoImpacto) -> bool:
    # Alto impacto sin delitos válidos devuelve vacío a propósito (vacío = vacío)
    return altoImpacto is not None and df_res.empty

def _completar_lugares(dataset: DatasetEnum, df_res, nivel: str, anio, entidad, meses, altoImpacto):
    """Añade con total 0 las entidades o municipios del catálogo que no vinieron en la consulta."""
    cat = CACHE_CATALOGO.get(dataset.value, {}).get(nivel)
    if cat is None or _sin_relleno(df_res, altoImpacto):
        return df_res
    claves = ['Entidad'] if nivel == 'entidades' else ['Municipio', 'Entidad']
    if anio is not None:
        if not _periodo_publicado(dataset, anio, meses):
            return df_res
        base = cat[cat['Año'] == int(anio)]
    else:
        base = cat
    if nivel == 'municipios' and entidad is not None and entidad != 'All':
        base = base[base['Entidad'] == entidad]
    base = base[claves].drop_duplicates()
    if len(base) <= len(df_res):
        return df_res  # ya viene completo (p. ej. delitos): sin trabajo extra
    out = base.merge(df_res, on=claves, how='left')
    out['total'] = out['total'].fillna(0)
    return out

def _completar_anios(dataset: DatasetEnum, df_res, meses, altoImpacto):
    """Añade con total 0 los años publicados que no vinieron en la consulta."""
    publicados = CACHE_MES_FINAL.get(dataset.value, {})
    if not publicados or _sin_relleno(df_res, altoImpacto):
        return df_res
    presentes = set(int(a) for a in df_res['Año'])
    faltan = [a for a in sorted(publicados) if a not in presentes and _periodo_publicado(dataset, a, meses)]
    if not faltan:
        return df_res
    extra = pd.DataFrame({'Año': faltan, 'total': [0] * len(faltan)})
    return pd.concat([df_res, extra], ignore_index=True).sort_values('Año')

def _completar_meses(dataset: DatasetEnum, df_res, meses, altoImpacto):
    """Serie mensual sobre los meses publicados: los que no vinieron valen 0 y los futuros no existen.
    Devuelve (df, completo); con completo=False se aplica el recorte anterior."""
    publicados = CACHE_MES_FINAL.get(dataset.value, {})
    if not publicados or _sin_relleno(df_res, altoImpacto):
        return df_res, False
    pedidos = _meses_pedidos(meses)
    nombre = {n: m for m, n in MES_NUM.items()}
    rejilla = pd.DataFrame(
        [(a, nombre[n]) for a in sorted(publicados) for n in range(1, publicados[a] + 1)
         if pedidos is None or n in pedidos],
        columns=['Año', 'Mes'])
    if rejilla.empty:
        return df_res, False
    df_res = df_res.assign(Mes=df_res['Mes'].astype(str))
    out = rejilla.merge(df_res, on=['Año', 'Mes'], how='left')
    out['total'] = out['total'].fillna(0)
    return out, True

def _periodos_publicados(dataset: DatasetEnum, temporalidad: str, meses: Optional[str]) -> dict:
    """{año: [periodos]} ya publicados: "AAAA" en anual/acumulado, "AAAA-MM" en mensual."""
    publicados = CACHE_MES_FINAL.get(dataset.value, {})
    pedidos = _meses_pedidos(meses)
    out = {}
    for anio in sorted(publicados):
        if temporalidad == "mensual":
            out[anio] = [f"{anio}-{n:02d}" for n in range(1, publicados[anio] + 1)
                         if pedidos is None or n in pedidos]
        elif _periodo_publicado(dataset, anio, meses):
            out[anio] = [str(anio)]
    return out

def _completar_ranking_municipios(dataset: DatasetEnum, df, temporalidad: str, meses: Optional[str], metric_type: str = "absolute"):
    """Ranking municipal: los municipios del catálogo sin fila entran con total 0 en cada periodo
    publicado (victimas_mun no trae ceros; sin esto "de N" contaría solo a los que tienen filas)."""
    cat = CACHE_CATALOGO.get(dataset.value, {}).get("municipios")
    periodos = _periodos_publicados(dataset, temporalidad, meses)
    if cat is None or not periodos:
        return df
    cat = cat[~_no_municipio(cat['Municipio'])]
    if metric_type == "rate":
        # Sin población no hay tasa: tampoco entran con 0 por el relleno
        sin_pob = _municipios_sin_poblacion(dataset)
        if not sin_pob.empty:
            marca = cat.merge(sin_pob.astype({'Año': cat['Año'].dtype}), on=['Año', 'Entidad', 'Municipio'], how='left', indicator=True)
            cat = marca[marca['_merge'] == 'left_only'].drop(columns='_merge')
    per = pd.DataFrame([(a, pp) for a, lista in periodos.items() for pp in lista], columns=['Año', 'period'])
    rejilla = cat.merge(per, on='Año')[['period', 'Año', 'Entidad', 'Municipio']]
    if len(rejilla) <= len(df):
        return df  # conjunto denso (delitos): ya vienen todos
    out = rejilla.merge(df[['period', 'Entidad', 'Municipio', 'total']], on=['period', 'Entidad', 'Municipio'], how='left')
    out['total'] = out['total'].fillna(0.0)
    out['name'] = out['Municipio'].astype(str) + ', ' + out['Entidad'].astype(str)
    return out

def get_columns(dataset_name: str) -> list[str]:
    try:
        return [r[1] for r in db.cursor().execute(f"PRAGMA table_info({dataset_name})").fetchall()]
    except Exception:
        return []

def anio_por_defecto() -> int:
    """Año más reciente con datos (delitos); si no hay datos, el año en curso."""
    return CACHE_ANIO_RECIENTE if CACHE_ANIO_RECIENTE is not None else datetime.now().year

def get_poblacion_valor(anio: int, entidad: Optional[str] = "All", municipio: Optional[str] = "All") -> int:
    y = int(anio) if anio is not None else anio_por_defecto()
    
    # 1. Resolve closest year using cached years if available
    if CACHE_POB_DF is not None:
        avail_years = sorted(CACHE_POB_DF['Año_Pob'].unique())
        if avail_years and y not in avail_years:
            y = min(avail_years, key=lambda x: abs(x - y))
    else:
        try:
            query_years = "SELECT DISTINCT AÑO FROM poblacion"
            avail_years = [r[0] for r in db.cursor().execute(query_years).fetchall()]
            if not avail_years: return 0
            if y not in avail_years:
                y = min(avail_years, key=lambda x: abs(x - y))
        except Exception:
            return 0

    # 2. Municipality level
    if municipio and municipio != "All" and entidad and entidad != "All":
        if CACHE_MUN_MAP is not None and CACHE_MUN_POB_DF is not None:
            row = CACHE_MUN_MAP[(CACHE_MUN_MAP['Entidad'] == entidad) & (CACHE_MUN_MAP['Municipio'] == municipio)]
            if not row.empty:
                cve_mun = int(row.iloc[0]['Cve. Municipio'])
                pop_res = CACHE_MUN_POB_DF[(CACHE_MUN_POB_DF['Año_Pob'] == y) & (CACHE_MUN_POB_DF['CLAVE'] == cve_mun)]
                if not pop_res.empty:
                    return int(pop_res.iloc[0]['pop'])
            return 0
        else:
            res = db.cursor().execute('SELECT "Cve. Municipio" FROM delitos WHERE Entidad = ? AND Municipio = ? LIMIT 1', [entidad, municipio]).fetchone()
            if res and res[0] is not None:
                cve_mun = int(res[0])
                pop_res = db.cursor().execute('SELECT MAX(POB_MIT_MUN) FROM poblacion WHERE AÑO = ? AND CLAVE = ?', [y, cve_mun]).fetchone()
                if pop_res and pop_res[0]: return int(pop_res[0])
            return 0
        
    # 3. Entity level
    if entidad and entidad != "All":
        if CACHE_ENT_MAP is not None and CACHE_POB_DF is not None:
            row = CACHE_ENT_MAP[CACHE_ENT_MAP['Entidad'] == entidad]
            if not row.empty:
                cve_ent = int(row.iloc[0]['Clave_Ent'])
                pop_res = CACHE_POB_DF[(CACHE_POB_DF['Año_Pob'] == y) & (CACHE_POB_DF['CLAVE_ENT'] == cve_ent)]
                if not pop_res.empty:
                    return int(pop_res.iloc[0]['pop'])
            return 0
        else:
            res = db.cursor().execute('SELECT Clave_Ent FROM delitos WHERE Entidad = ? LIMIT 1', [entidad]).fetchone()
            if res and res[0] is not None:
                cve_ent = int(res[0])
                pop_res = db.cursor().execute('SELECT MAX(POB_MIT_ENT) as pop FROM poblacion WHERE AÑO = ? AND CLAVE_ENT = ? GROUP BY CLAVE_ENT', [y, cve_ent]).fetchone()
                if pop_res and pop_res[0]: return int(pop_res[0])
            return 0
        
    # 4. National level
    if CACHE_POB_DF is not None:
        pop_res = CACHE_POB_DF[CACHE_POB_DF['Año_Pob'] == y]['pop'].sum()
        return int(pop_res)
    else:
        pop_res = db.cursor().execute('SELECT SUM(POB_MIT_ENT) FROM (SELECT DISTINCT CLAVE_ENT, POB_MIT_ENT FROM poblacion WHERE AÑO = ?)', [y]).fetchone()
        if pop_res and pop_res[0]: return int(pop_res[0])
        return 0

# --- Delitos de Alto Impacto (sección alto_impacto del dashboard, sobre dataset delitos) ---
# Cada preset es una lista de bloques; cada bloque, lista de (columna, operador, valor).
# Los bloques se unen con OR; las condiciones dentro de un bloque, con AND.
PRESET_ALTO_IMPACTO = {
    "Homicidio doloso": [[("Subtipo de delito", "=", "Homicidio doloso")]],
    "Feminicidio": [[("Subtipo de delito", "=", "Feminicidio")]],
    "Secuestro": [[("Tipo de delito", "=", "Secuestro")]],
    "Extorsión": [[("Tipo de delito", "=", "Extorsión")]],
    "Robo de vehículo": [[("Subtipo de delito", "=", "Robo de vehículo automotor - Coche de 4 ruedas")]],
    "Robo con violencia": [[("Tipo de delito", "=", "Robo"),
                             ("Subtipo de delito", "<>", "Robo de vehículo automotor - Coche de 4 ruedas"),
                             ("Modalidad", "=", "Con violencia")]],
    "Violación": [[("Tipo de delito", "=", "Violación")]],
}

# Claves del JSON CUSTOM:{...} -> columna Parquet
CUSTOM_COLUMNAS = {
    "b": "Bien jurídico afectado",
    "t": "Tipo de delito",
    "s": "Subtipo de delito",
    "m": "Modalidad",
}

def _build_alto_impacto_clause(altoImpacto: str, valid_cols: list) -> tuple:
    """Traduce cápsulas (presets o CUSTOM:json) a (sql, params) parametrizados."""
    blocks_sql, blocks_params = [], []
    for token in [t.strip() for t in altoImpacto.split('|')]:
        if not token:
            continue
        if token.startswith("CUSTOM:"):
            try:
                cfg = json.loads(token[len("CUSTOM:"):])
            except Exception:
                continue
            conds = [(CUSTOM_COLUMNAS[k], "=", str(cfg.get(k)).strip())
                     for k in ("b", "t", "s", "m")
                     if isinstance(cfg, dict) and str(cfg.get(k) or "").strip()]
            blocks = [conds] if conds else []
        else:
            blocks = PRESET_ALTO_IMPACTO.get(token, [])
        for conds in blocks:
            parts, ps = [], []
            for col, op, val in conds:
                if col not in valid_cols or op not in ("=", "<>"):
                    continue
                parts.append(f'"{col}" {op} ?')
                ps.append(val)
            if parts:
                blocks_sql.append("(" + " AND ".join(parts) + ")")
                blocks_params.extend(ps)
    if not blocks_sql:
        # Parámetro presente pero sin bloques válidos: no devolver todo (vacío=vacío)
        return "1=0", []
    return "(" + " OR ".join(blocks_sql) + ")", blocks_params

def build_where(dataset: DatasetEnum, anio=None, entidad=None, meses=None, bienJuridico=None, tipoDelito=None, subtipoDelito=None, modalidad=None, municipio=None, sexo=None, rangoEdad=None, altoImpacto=None, additional_clause=None):
    valid_cols = get_columns(dataset.value)
    where_clauses = []
    params = []
    
    if anio is not None and "Año" in valid_cols:
        where_clauses.append('"Año" = ?')
        params.append(anio)
    if entidad is not None and entidad != "All" and "Entidad" in valid_cols:
        where_clauses.append('Entidad = ?')
        params.append(entidad)
    if municipio is not None and municipio != "All" and "Municipio" in valid_cols:
        where_clauses.append('Municipio = ?')
        params.append(municipio)
    if meses is not None and meses != "" and "Mes" in valid_cols:
        lista = [x.strip() for x in meses.split(',')]
        if lista:
            where_clauses.append('Mes IN (' + ','.join(['?']*len(lista)) + ')')
            params.extend(lista)
    if bienJuridico is not None and bienJuridico not in ("All", "") and "Bien jurídico afectado" in valid_cols:
        lista = [x.strip() for x in bienJuridico.split('|')]
        if lista:
            where_clauses.append('"Bien jurídico afectado" IN (' + ','.join(['?']*len(lista)) + ')')
            params.extend(lista)
    if tipoDelito is not None and tipoDelito not in ("All", "") and "Tipo de delito" in valid_cols:
        lista = [x.strip() for x in tipoDelito.split('|')]
        if lista:
            where_clauses.append('"Tipo de delito" IN (' + ','.join(['?']*len(lista)) + ')')
            params.extend(lista)
    if subtipoDelito is not None and subtipoDelito not in ("All", "") and "Subtipo de delito" in valid_cols:
        lista = [x.strip() for x in subtipoDelito.split('|')]
        if lista:
            where_clauses.append('"Subtipo de delito" IN (' + ','.join(['?']*len(lista)) + ')')
            params.extend(lista)
    if modalidad is not None and modalidad not in ("All", "") and "Modalidad" in valid_cols:
        lista = [x.strip() for x in modalidad.split('|')]
        if lista:
            where_clauses.append('Modalidad IN (' + ','.join(['?']*len(lista)) + ')')
            params.extend(lista)
    if sexo is not None and sexo not in ("All", "") and "Sexo" in valid_cols:
        lista = [x.strip() for x in sexo.split('|')]
        if lista:
            where_clauses.append('Sexo IN (' + ','.join(['?']*len(lista)) + ')')
            params.extend(lista)
    if rangoEdad is not None and rangoEdad not in ("All", "") and "Rango de edad" in valid_cols:
        lista = [x.strip() for x in rangoEdad.split('|')]
        if lista:
            where_clauses.append('"Rango de edad" IN (' + ','.join(['?']*len(lista)) + ')')
            params.extend(lista)
    if altoImpacto is not None and altoImpacto != "All":
        if altoImpacto == "":
            # Modo alto_impacto sin cápsulas activas: no devolver todo (vacío=vacío)
            where_clauses.append("1=0")
        else:
            ai_sql, ai_params = _build_alto_impacto_clause(altoImpacto, valid_cols)
            where_clauses.append(ai_sql)
            params.extend(ai_params)

    if additional_clause:
        where_clauses.append(additional_clause)
        
    where_sql = " WHERE " + " AND ".join(where_clauses) if where_clauses else ""
    return where_sql, params

@app.get("/api/filtros")
async def obtener_filtros(
    dataset: DatasetEnum = DatasetEnum.delitos,
    anio: Optional[int] = None,
    entidad: Optional[str] = None,
    meses: Optional[str] = None,
    bienJuridico: Optional[str] = None,
    tipoDelito: Optional[str] = None,
    subtipoDelito: Optional[str] = None,
    modalidad: Optional[str] = None,
    sexo: Optional[str] = None,
    rangoEdad: Optional[str] = None,
    altoImpacto: Optional[str] = None
):
    valid_cols = get_columns(dataset.value)
    
    def get_distinct(col, w_sql_base, params):
        if col not in valid_cols: return []
        w_sql = w_sql_base + (f' AND "{col}" IS NOT NULL' if w_sql_base else f' WHERE "{col}" IS NOT NULL')
        res = db.cursor().execute(f'SELECT DISTINCT "{col}" FROM {dataset.value} {w_sql} ORDER BY "{col}"', params).fetchall()
        return sorted((str(r[0]) for r in res), key=_orden_es)
        
    anios_raw = get_distinct("Año", "", [])
    anios = sorted([int(a) for a in anios_raw])
    
    w_ent, p_ent = build_where(dataset, anio=anio, sexo=sexo, rangoEdad=rangoEdad, altoImpacto=altoImpacto)
    entidades = get_distinct("Entidad", w_ent, p_ent)
    
    w_bien, p_bien = build_where(dataset, anio=anio, sexo=sexo, rangoEdad=rangoEdad, entidad=entidad, altoImpacto=altoImpacto)
    bienes = get_distinct("Bien jurídico afectado", w_bien, p_bien)
    
    municipios = []
    if entidad is not None and entidad != "All" and "Municipio" in valid_cols:
        municipios = get_distinct("Municipio", w_bien, p_bien)
        
    w_tipo, p_tipo = build_where(dataset, anio=anio, sexo=sexo, rangoEdad=rangoEdad, entidad=entidad, bienJuridico=bienJuridico, altoImpacto=altoImpacto)
    tipos = get_distinct("Tipo de delito", w_tipo, p_tipo)
    
    w_sub, p_sub = build_where(dataset, anio=anio, sexo=sexo, rangoEdad=rangoEdad, entidad=entidad, bienJuridico=bienJuridico, tipoDelito=tipoDelito, altoImpacto=altoImpacto)
    subtipos = get_distinct("Subtipo de delito", w_sub, p_sub)
    
    w_mod, p_mod = build_where(dataset, anio=anio, sexo=sexo, rangoEdad=rangoEdad, entidad=entidad, bienJuridico=bienJuridico, tipoDelito=tipoDelito, subtipoDelito=subtipoDelito, altoImpacto=altoImpacto)
    modalidades = get_distinct("Modalidad", w_mod, p_mod)
    
    sexos = get_distinct("Sexo", "", [])
    rangos_edad = get_distinct("Rango de edad", "", [])
    
    return {
        "anios": anios,
        "entidades": entidades,
        "bienesJuridicos": bienes,
        "tiposDelito": tipos,
        "subtiposDelito": subtipos,
        "modalidades": modalidades,
        "municipios": municipios,
        "sexos": sexos,
        "rangosEdad": rangos_edad
    }

@app.get("/api/total_incidencia")
async def obtener_total_incidencia(
    dataset: DatasetEnum = DatasetEnum.delitos,
    anio: Optional[int] = None,
    entidad: Optional[str] = None,
    meses: Optional[str] = None,
    bienJuridico: Optional[str] = None,
    tipoDelito: Optional[str] = None,
    subtipoDelito: Optional[str] = None,
    modalidad: Optional[str] = None,
    municipio: Optional[str] = None,
    sexo: Optional[str] = None,
    rangoEdad: Optional[str] = None,
    altoImpacto: Optional[str] = None,
    metric_type: Optional[str] = "absolute"
):
    w_sql, params = build_where(dataset, anio, entidad, meses, bienJuridico, tipoDelito, subtipoDelito, modalidad, municipio, sexo, rangoEdad, altoImpacto=altoImpacto)
    val_col = 'Víctimas' if 'victimas' in dataset.value else 'Incidencia'

    query = f'SELECT SUM("{val_col}") FROM {dataset.value} {w_sql}'
    res = db.cursor().execute(query, params).fetchone()
    total = float(res[0]) if res and res[0] is not None else 0.0
    
    if metric_type == "rate":
        pop = get_poblacion_valor(anio, entidad, municipio)
        if pop is None or pop <= 0:
            return {"total_incidencia": "N/D"}
        rate = (total / pop) * 100000
        return {"total_incidencia": round(rate, 2)}
        
    return {"total_incidencia": int(total)}

@app.get("/api/incidencia_por_entidad")
async def obtener_incidencia_por_entidad(
    dataset: DatasetEnum = DatasetEnum.delitos,
    anio: Optional[int] = None,
    entidad: Optional[str] = None,
    meses: Optional[str] = None,
    bienJuridico: Optional[str] = None,
    tipoDelito: Optional[str] = None,
    subtipoDelito: Optional[str] = None,
    modalidad: Optional[str] = None,
    sexo: Optional[str] = None,
    rangoEdad: Optional[str] = None,
    altoImpacto: Optional[str] = None,
    metric_type: Optional[str] = "absolute"
):
    w_sql, params = build_where(dataset, anio, None, meses, bienJuridico, tipoDelito, subtipoDelito, modalidad, None, sexo, rangoEdad, altoImpacto=altoImpacto, additional_clause="Entidad IS NOT NULL")
    val_col = 'Víctimas' if 'victimas' in dataset.value else 'Incidencia'
    
    query = f'SELECT Entidad, SUM("{val_col}") as total FROM {dataset.value} {w_sql} GROUP BY Entidad'
    df_res = db.cursor().execute(query, params).df()
    df_res = _completar_lugares(dataset, df_res, 'entidades', anio, None, meses, altoImpacto)
    
    if df_res.empty: return []
    
    if metric_type == "rate":
        y = int(anio) if anio is not None else anio_por_defecto()
        try:
            if CACHE_ENT_MAP is not None and CACHE_POB_DF is not None:
                ent_map = CACHE_ENT_MAP
                pop_res = CACHE_POB_DF[CACHE_POB_DF['Año_Pob'] == y][['CLAVE_ENT', 'pop']]
                if pop_res.empty:
                    avail_years = sorted(CACHE_POB_DF['Año_Pob'].unique())
                    if avail_years:
                        closest_y = min(avail_years, key=lambda x: abs(x - y))
                        pop_res = CACHE_POB_DF[CACHE_POB_DF['Año_Pob'] == closest_y][['CLAVE_ENT', 'pop']]
            else:
                pop_query = 'SELECT Entidad, Clave_Ent FROM delitos WHERE Entidad IS NOT NULL GROUP BY Entidad, Clave_Ent'
                ent_map = db.cursor().execute(pop_query).df()
                pop_res = db.cursor().execute('SELECT CLAVE_ENT, MAX(POB_MIT_ENT) as pop FROM poblacion WHERE AÑO = ? GROUP BY CLAVE_ENT', [y]).df()
            
            merged = pd.merge(ent_map, pop_res, left_on='Clave_Ent', right_on='CLAVE_ENT', how='left')
            merged['pop'] = merged['pop'].fillna(1)
            
            final = pd.merge(df_res, merged, on='Entidad', how='left')
            final['pop'] = final['pop'].fillna(1)
            final['rate_value'] = (final['total'] / final['pop']) * 100000
            
            final = final.sort_values('rate_value', ascending=False)
            final['id'] = final['rate_value'].rank(ascending=False, method='min').astype(int)
            final['value'] = final['rate_value'].round(2)
        except Exception:
            final = df_res.copy()
            final['id'] = range(1, len(final) + 1)
            final['value'] = "N/D"
            
        final['name'] = final['Entidad'].astype(str)
        return final[['id', 'name', 'value']].to_dict('records')
    else:
        df_res = df_res.sort_values('total', ascending=False)
        df_res['id'] = df_res['total'].rank(ascending=False, method='min').astype(int)
        df_res['value'] = df_res['total'].astype(int)
        df_res['name'] = df_res['Entidad'].astype(str)
        return df_res[['id', 'name', 'value']].to_dict('records')

@app.get("/api/incidencia_por_municipio")
async def obtener_incidencia_por_municipio(
    dataset: DatasetEnum = DatasetEnum.delitos,
    anio: Optional[int] = None,
    entidad: Optional[str] = None,
    meses: Optional[str] = None,
    bienJuridico: Optional[str] = None,
    tipoDelito: Optional[str] = None,
    subtipoDelito: Optional[str] = None,
    modalidad: Optional[str] = None,
    sexo: Optional[str] = None,
    rangoEdad: Optional[str] = None,
    altoImpacto: Optional[str] = None,
    metric_type: Optional[str] = "absolute"
):
    w_sql, params = build_where(dataset, anio, entidad, meses, bienJuridico, tipoDelito, subtipoDelito, modalidad, None, sexo, rangoEdad, altoImpacto=altoImpacto, additional_clause="Municipio IS NOT NULL")
    valid_cols = get_columns(dataset.value)
    if 'Municipio' not in valid_cols: return []
        
    val_col = 'Víctimas' if 'victimas' in dataset.value else 'Incidencia'
    query = f'SELECT Municipio, Entidad, SUM("{val_col}") as total FROM {dataset.value} {w_sql} GROUP BY Municipio, Entidad'
    df_res = db.cursor().execute(query, params).df()
    df_res = _completar_lugares(dataset, df_res, 'municipios', anio, entidad, meses, altoImpacto)
    
    if df_res.empty: return []
    
    if metric_type == "rate":
        y = int(anio) if anio is not None else anio_por_defecto()
        try:
            if CACHE_MUN_MAP is not None and CACHE_MUN_POB_DF is not None:
                mun_map = CACHE_MUN_MAP
                pop_res = CACHE_MUN_POB_DF[CACHE_MUN_POB_DF['Año_Pob'] == y][['CLAVE', 'pop']]
                if pop_res.empty:
                    avail_years = sorted(CACHE_MUN_POB_DF['Año_Pob'].unique())
                    if avail_years:
                        closest_y = min(avail_years, key=lambda x: abs(x - y))
                        pop_res = CACHE_MUN_POB_DF[CACHE_MUN_POB_DF['Año_Pob'] == closest_y][['CLAVE', 'pop']]
            else:
                mun_map = db.cursor().execute('SELECT Entidad, Municipio, "Cve. Municipio" FROM delitos WHERE Municipio IS NOT NULL GROUP BY Entidad, Municipio, "Cve. Municipio"').df()
                if 'Cve. Municipio' in mun_map.columns:
                    mun_map['Cve. Municipio'] = mun_map['Cve. Municipio'].astype(int)
                pop_res = db.cursor().execute('SELECT CLAVE, MAX(POB_MIT_MUN) as pop FROM poblacion WHERE AÑO = ? GROUP BY CLAVE', [y]).df()
            
            merged = pd.merge(mun_map, pop_res, left_on='Cve. Municipio', right_on='CLAVE', how='left')
            final = pd.merge(df_res, merged, on=['Entidad', 'Municipio'], how='left')
            final['pop'] = final['pop'].fillna(0)
            
            final['rate_value'] = final.apply(
                lambda r: (r['total'] / r['pop']) * 100000 if r['pop'] > 0 else None, axis=1
            )
            final = final.sort_values('rate_value', ascending=False, na_position='last')
            
            ranks = final['rate_value'].rank(ascending=False, method='min')
            valid_count = int((~ranks.isna()).sum())
            null_mask = ranks.isna()
            if null_mask.any():
                ranks[null_mask] = range(valid_count + 1, valid_count + 1 + null_mask.sum())
            final['id'] = ranks.astype(int)
            final['value'] = final['rate_value'].map(lambda x: "N/D" if pd.isna(x) else round(x, 2))
        except Exception:
            final = df_res.copy()
            final['id'] = range(1, len(final) + 1)
            final['value'] = "N/D"
    else:
        df_res = df_res.sort_values('total', ascending=False)
        df_res['id'] = df_res['total'].rank(ascending=False, method='min').astype(int)
        df_res['value'] = df_res['total'].astype(int)
        final = df_res
        
    final['municipio'] = final['Municipio'].astype(str)
    final['entidad'] = final['Entidad'].astype(str)
    final['name'] = final['municipio'] + ', ' + final['entidad']
    return final[['id', 'municipio', 'entidad', 'name', 'value']].to_dict('records')

@app.get("/api/incidencia_por_anio")
async def obtener_incidencia_por_anio(
    dataset: DatasetEnum = DatasetEnum.delitos,
    anio: Optional[int] = None,
    entidad: Optional[str] = None,
    meses: Optional[str] = None,
    bienJuridico: Optional[str] = None,
    tipoDelito: Optional[str] = None,
    subtipoDelito: Optional[str] = None,
    modalidad: Optional[str] = None,
    municipio: Optional[str] = None,
    sexo: Optional[str] = None,
    rangoEdad: Optional[str] = None,
    altoImpacto: Optional[str] = None,
    metric_type: Optional[str] = "absolute"
):
    w_sql, params = build_where(dataset, None, entidad, meses, bienJuridico, tipoDelito, subtipoDelito, modalidad, municipio, sexo, rangoEdad, altoImpacto=altoImpacto, additional_clause='"Año" IS NOT NULL')
    val_col = 'Víctimas' if 'victimas' in dataset.value else 'Incidencia'
    
    query = f'SELECT "Año", SUM("{val_col}") as total FROM {dataset.value} {w_sql} GROUP BY "Año" ORDER BY "Año"'
    df_res = db.cursor().execute(query, params).df()
    df_res = _completar_anios(dataset, df_res, meses, altoImpacto)
    
    if df_res.empty: return []

    # Último mes publicado por año en TODO el conjunto (no con los filtros): así un delito con
    # 0 casos en diciembre no marca el año como parcial; solo el año en curso queda "Ene–Ago"
    mes_final = CACHE_MES_FINAL.get(dataset.value, {})
    df_res['mes_final'] = df_res['Año'].map(lambda y: int(mes_final.get(y, 12)))
    
    if metric_type == "rate":
        df_res['population'] = df_res['Año'].map(lambda y: get_poblacion_valor(y, entidad, municipio))
        df_res['rate_value'] = df_res.apply(
            lambda r: (r['total'] / r['population']) * 100000 if r['population'] > 0 else None, axis=1
        )
        df_res['value'] = df_res['rate_value'].map(lambda x: "N/D" if pd.isna(x) else round(x, 2))
    else:
        df_res['value'] = df_res['total'].astype(int)
        
    df_res['year'] = df_res['Año'].astype(int).astype(str)
    return df_res[['year', 'value', 'mes_final']].to_dict('records')

@app.get("/api/incidencia_por_mes_historico")
async def obtener_incidencia_por_mes_historico(
    dataset: DatasetEnum = DatasetEnum.delitos,
    entidad: Optional[str] = None,
    meses: Optional[str] = None,
    bienJuridico: Optional[str] = None,
    tipoDelito: Optional[str] = None,
    subtipoDelito: Optional[str] = None,
    modalidad: Optional[str] = None,
    municipio: Optional[str] = None,
    sexo: Optional[str] = None,
    rangoEdad: Optional[str] = None,
    altoImpacto: Optional[str] = None,
    metric_type: Optional[str] = "absolute"
):
    w_sql, params = build_where(dataset, None, entidad, meses, bienJuridico, tipoDelito, subtipoDelito, modalidad, municipio, sexo, rangoEdad, altoImpacto=altoImpacto, additional_clause='"Año" IS NOT NULL AND Mes IS NOT NULL')
    val_col = 'Víctimas' if 'victimas' in dataset.value else 'Incidencia'
    
    query = f'SELECT "Año", Mes, SUM("{val_col}") as total FROM {dataset.value} {w_sql} GROUP BY "Año", Mes'
    df_res = db.cursor().execute(query, params).df()
    df_res, serie_completa = _completar_meses(dataset, df_res, meses, altoImpacto)
    
    if df_res.empty: return []
    
    mes_map = {
        'Enero': 1, 'Febrero': 2, 'Marzo': 3, 'Abril': 4, 'Mayo': 5, 'Junio': 6,
        'Julio': 7, 'Agosto': 8, 'Septiembre': 9, 'Octubre': 10, 'Noviembre': 11, 'Diciembre': 12
    }
    mes_map_rev = {v: k[:3] for k, v in mes_map.items()}
    
    df_res['Mes_Num'] = df_res['Mes'].map(mes_map)
    df_res = df_res.dropna(subset=['Mes_Num']).sort_values(['Año', 'Mes_Num'])
    
    max_year = int(df_res[df_res['total'] > 0]['Año'].max()) if not df_res[df_res['total'] > 0].empty else 9999
    max_month = int(df_res[(df_res['total'] > 0) & (df_res['Año'] == max_year)]['Mes_Num'].max()) if max_year != 9999 else 12
    
    if not serie_completa:
        # Sin catálogo de meses publicados: recorte anterior (hasta el último mes con total > 0)
        mask = ~(
            (df_res['Año'] > max_year) |
            ((df_res['Año'] == max_year) & (df_res['Mes_Num'] > max_month))
        )
        df_res = df_res[mask]
    
    if metric_type == "rate":
        years = df_res['Año'].unique()
        pop_dict = {y: get_poblacion_valor(y, entidad, municipio) for y in years}
        df_res['population'] = df_res['Año'].map(pop_dict)
        
        df_res['rate_value'] = df_res.apply(
            lambda r: (r['total'] / r['population']) * 100000 if r['population'] > 0 else None, axis=1
        )
        df_res['value'] = df_res['rate_value'].map(lambda x: "N/D" if pd.isna(x) else round(x, 2))
    else:
        df_res['value'] = df_res['total'].astype(int)
        
    df_res['year'] = df_res['Año'].astype(int).astype(str)
    df_res['month'] = df_res['Mes_Num'].astype(int)
    df_res['name'] = df_res.apply(
        lambda r: f"{mes_map_rev.get(int(r['Mes_Num']), '')} {int(r['Año'])}", axis=1
    )
    return df_res[['name', 'year', 'month', 'value']].to_dict('records')

@app.get("/api/incidencia_por_delito")
async def obtener_incidencia_por_delito(
    categoria: str,  # "bien_juridico" | "tipo_delito" | "subtipo_delito"
    dataset: DatasetEnum = DatasetEnum.delitos,
    anio: Optional[int] = None,
    entidad: Optional[str] = None,
    meses: Optional[str] = None,
    bienJuridico: Optional[str] = None,
    tipoDelito: Optional[str] = None,
    subtipoDelito: Optional[str] = None,
    modalidad: Optional[str] = None,
    municipio: Optional[str] = None,
    sexo: Optional[str] = None,
    rangoEdad: Optional[str] = None,
    altoImpacto: Optional[str] = None,
    metric_type: Optional[str] = "absolute"
):
    if categoria == "bien_juridico": col = 'Bien jurídico afectado'
    elif categoria == "tipo_delito": col = 'Tipo de delito'
    elif categoria == "subtipo_delito": col = 'Subtipo de delito'
    else: return {"error": "Categoría inválida"}
    
    valid_cols = get_columns(dataset.value)
    if col not in valid_cols: return []
    
    w_sql, params = build_where(dataset, anio, entidad, meses, bienJuridico, tipoDelito, subtipoDelito, modalidad, municipio, sexo, rangoEdad, altoImpacto=altoImpacto, additional_clause=f'"{col}" IS NOT NULL')
    val_col = 'Víctimas' if 'victimas' in dataset.value else 'Incidencia'
    
    query = f'SELECT "{col}", SUM("{val_col}") as total FROM {dataset.value} {w_sql} GROUP BY "{col}"'
    df_res = db.cursor().execute(query, params).df()
    
    if df_res.empty: return []
    
    if metric_type == "rate":
        pop = get_poblacion_valor(anio, entidad, municipio)
        if pop is not None and pop > 0:
            df_res['rate_value'] = (df_res['total'] / pop) * 100000
            df_res = df_res.sort_values('rate_value', ascending=False)
            df_res['id'] = df_res['rate_value'].rank(ascending=False, method='min').astype(int)
            df_res['value'] = df_res['rate_value'].round(2)
        else:
            df_res['rate_value'] = None
            df_res = df_res.sort_values('total', ascending=False)
            df_res['id'] = range(1, len(df_res) + 1)
            df_res['value'] = "N/D"
    else:
        df_res = df_res.sort_values('total', ascending=False)
        df_res['id'] = df_res['total'].rank(ascending=False, method='min').astype(int)
        df_res['value'] = df_res['total'].astype(int)
        
    df_res['name'] = df_res[col].astype(str)
    return df_res[['id', 'name', 'value']].to_dict('records')

@app.get("/api/ranking_historico")
async def obtener_ranking_historico(
    dataset: DatasetEnum = DatasetEnum.delitos,
    nivel: str = "entidad",
    temporalidad: str = "anual",
    top_n: int = 0,
    meses: Optional[str] = None,
    bienJuridico: Optional[str] = None,
    tipoDelito: Optional[str] = None,
    subtipoDelito: Optional[str] = None,
    modalidad: Optional[str] = None,
    sexo: Optional[str] = None,
    rangoEdad: Optional[str] = None,
    altoImpacto: Optional[str] = None,
    metric_type: Optional[str] = "absolute",
    municipios_sonora: Optional[str] = None,
    target_state: Optional[str] = "Sonora"
):
    w_sql, params = build_where(
        dataset=dataset,
        anio=None,
        entidad=None,
        meses=meses,
        bienJuridico=bienJuridico,
        tipoDelito=tipoDelito,
        subtipoDelito=subtipoDelito,
        modalidad=modalidad,
        municipio=None,
        sexo=sexo,
        rangoEdad=rangoEdad,
        altoImpacto=altoImpacto,
        additional_clause='"Año" IS NOT NULL'
    )
    
    val_col = 'Víctimas' if 'victimas' in dataset.value else 'Incidencia'
    
    if nivel == "entidad":
        group_cols = ['Entidad']
        select_cols = "Entidad as name, Entidad as Entidad, NULL as Municipio"
        where_extra = ' AND Entidad IS NOT NULL'
    else:
        group_cols = ['Entidad', 'Municipio']
        select_cols = "Municipio || ', ' || Entidad as name, Entidad, Municipio"
        where_extra = ' AND Municipio IS NOT NULL AND Entidad IS NOT NULL'

    if w_sql:
        w_sql += where_extra
    else:
        w_sql = ' WHERE 1=1' + where_extra

    if temporalidad in ("anual", "acumulado"):
        base_query = f"""
            SELECT 
                "Año" as anio_num,
                "Año"::VARCHAR as period,
                {select_cols},
                {"MAX(\"Clave_Ent\") as cve_ent" if nivel == "entidad" else "MAX(\"Cve. Municipio\") as cve_mun"},
                SUM("{val_col}") as total
            FROM {dataset.value} {w_sql}
            GROUP BY "Año", {', '.join(group_cols)}
        """
    else:
        w_sql += ' AND Mes IS NOT NULL'
        base_query = f"""
            SELECT 
                "Año" as anio_num,
                "Año"::VARCHAR as year,
                Mes as month_name,
                {select_cols},
                {"MAX(\"Clave_Ent\") as cve_ent" if nivel == "entidad" else "MAX(\"Cve. Municipio\") as cve_mun"},
                SUM("{val_col}") as total
            FROM {dataset.value} {w_sql}
            GROUP BY "Año", Mes, {', '.join(group_cols)}
        """

    if metric_type == "rate":
        if nivel == "entidad":
            pop_join = "LEFT JOIN (SELECT AÑO, CLAVE_ENT, MAX(POB_MIT_ENT) as pop FROM poblacion GROUP BY AÑO, CLAVE_ENT) p ON p.AÑO = a.anio_num AND p.CLAVE_ENT = a.cve_ent"
        else:
            pop_join = "LEFT JOIN (SELECT AÑO, CLAVE, MAX(POB_MIT_MUN) as pop FROM poblacion GROUP BY AÑO, CLAVE) p ON p.AÑO = a.anio_num AND p.CLAVE = a.cve_mun"
            
        query = f"""
            WITH aggregated AS ({base_query})
            SELECT a.*, COALESCE(p.pop, 0) as population
            FROM aggregated a
            {pop_join}
        """
    else:
        query = base_query

    df_res = db.cursor().execute(query, params).df()
    if df_res.empty:
        return []

    if temporalidad == "mensual":
        mes_map = {
            'Enero': '01', 'Febrero': '02', 'Marzo': '03', 'Abril': '04', 'Mayo': '05', 'Junio': '06',
            'Julio': '07', 'Agosto': '08', 'Septiembre': '09', 'Octubre': '10', 'Noviembre': '11', 'Diciembre': '12'
        }
        df_res['period'] = df_res['year'].astype(str) + '-' + df_res['month_name'].map(mes_map)
        df_res = df_res.dropna(subset=['period'])

    if nivel == "municipio":
        # "No especificado" y "Otros Municipios" no son municipios
        df_res = df_res[~_no_municipio(df_res['Municipio'])]
        if metric_type == "rate":
            # Sin población CONAPO no hay tasa: el municipio queda fuera del ranking (no entra con 0)
            df_res = df_res[df_res['population'] > 0]

    if metric_type == "rate":
        # Vectorizado: fila por fila tardaba ~5 s en el ranking mensual de municipios
        con_pob = df_res['population'] > 0
        df_res['total'] = (df_res['total'] / df_res['population'].where(con_pob) * 100000).fillna(0.0)

    df_nonzero = df_res[df_res['total'] > 0]
    if df_nonzero.empty:
        return []

    if nivel == "municipio":
        # Solo periodos ya publicados; en ellos, los municipios sin fila valen 0
        validos = {pp for lista in _periodos_publicados(dataset, temporalidad, meses).values() for pp in lista}
        if validos:
            df_res = df_res[df_res['period'].isin(validos)]
            df_res = _completar_ranking_municipios(dataset, df_res, temporalidad, meses, metric_type)
            # Periodo publicado sin un solo caso en el país: no hay ranking (todos empatarían en el lugar 1)
            df_res = df_res[df_res.groupby('period')['total'].transform('max') > 0]
        else:
            df_res = df_res[df_res['period'] <= df_nonzero['period'].max()]
    else:
        # Recortar la cola de periodos sin datos (ej. meses futuros del año en curso con total 0,
        # que empatarían a todos en #1): conservar hasta el último periodo con total > 0.
        df_res = df_res[df_res['period'] <= df_nonzero['period'].max()]

    df_res = df_res.sort_values(['period', 'total'], ascending=[True, False])
    df_res['rank'] = df_res.groupby('period')['total'].rank(method='min', ascending=False).astype(int)
    # Total clasificado en el periodo y cuántos comparten cada lugar (para "lugar 9 de 2,476" y la nota de empate)
    df_res['n'] = df_res.groupby('period')['rank'].transform('size').astype(int)
    df_res['empatados'] = df_res.groupby(['period', 'rank'])['rank'].transform('size').astype(int)
    
    if nivel == "municipio":
        is_sonora = df_res['name'].str.endswith(', Sonora')
        # Los primeros lugares solo con casos: con pocos municipios con cifra, el resto empata en cero
        is_top3 = (df_res['rank'] <= 3) & (df_res['total'] > 0)
        df_res_sonora = df_res[is_sonora]
        
        if municipios_sonora:
            sel_muns = [f"{m.strip()}, Sonora" for m in municipios_sonora.split('|') if m.strip()]
            if sel_muns:
                df_res_sonora = df_res_sonora[df_res_sonora['name'].isin(sel_muns)]
                
        df_res_top3 = df_res[is_top3]
        df_res = pd.concat([df_res_sonora, df_res_top3]).drop_duplicates()

    if top_n > 0:
        overall = df_res.groupby('name')['total'].sum().nlargest(top_n).index
        df_res = df_res[df_res['name'].isin(overall)]

    # Return flat array as expected by the new frontend RankingSection
    df_res['total'] = df_res['total'].astype(float)
    df_res['rank'] = df_res['rank'].astype(int)

    return df_res[['period', 'name', 'rank', 'total', 'n', 'empatados']].to_dict('records')

@app.get("/incidencia")
async def obtener_incidencia():
    inicio = time.time()
    try:
        res = db.cursor().execute("SELECT COUNT(*) FROM delitos").fetchone()
        cols = db.cursor().execute("PRAGMA table_info(delitos)").fetchall()
        count = res[0] if res else 0
        col_count = len(cols)
    except Exception:
        count = 0
        col_count = 0
    fin = time.time()
    return {
        "filas": count,
        "columnas": col_count,
        "segundos": round(fin - inicio, 2)
    }