from typing import Optional
from enum import Enum
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from pathlib import Path
import json
import time
import unicodedata
from collections import Counter, defaultdict
from datetime import datetime
import duckdb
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

@app.middleware("http")
async def add_public_cache_headers(request, call_next):
    response = await call_next(request)
    if (
        not ADMIN_ACTIVE
        and request.method == "GET"
        and request.url.path.startswith("/api/")
        and response.status_code == 200
        and "cache-control" not in response.headers
    ):
        response.headers["Cache-Control"] = "public, s-maxage=3600, stale-while-revalidate=86400"
    return response

BASE_DIR = Path(__file__).resolve().parent.parent
REPO_PARQUET_DIR = BASE_DIR / "storage" / "parquet"
PARQUET_DIR = Path(settings.published_dir)

# Initialize DuckDB in-memory and create views to parquet files
db = duckdb.connect(':memory:')

# Global dicts/sets for cache (sin pandas para mantener el despliegue ligero)
CACHE_POB_ENT = None       # {Año_Pob: {CLAVE_ENT: pop}}
CACHE_ENT_MAP = None       # {Entidad: Clave_Ent}
CACHE_MUN_MAP = None       # {(Entidad, Municipio): Cve. Municipio}
CACHE_MUN_POB = None       # {Año_Pob: {CLAVE: pop}}
CACHE_ANIO_RECIENTE = None
# Último mes con datos por conjunto y año, SIN filtros: {dataset: {año: mes 1-12}}
CACHE_MES_FINAL = {}
# Catálogo de lugares por conjunto y año: {dataset: {"entidades": set[(Año, Entidad)], "municipios": set[(Año, Entidad, Municipio)]}}.
# Algunos conjuntos (victimas_mun) no traen filas en cero: con él se completan los lugares que faltan.
CACHE_CATALOGO = {}
MES_NUM = {m: i for i, m in enumerate(
    ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto',
     'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'], start=1)}
# Filas de municipio que no son un municipio: no se clasifican en el ranking
# (se compara sin mayúsculas: el SESNSP escribe "No especificado" y "No Especificado")
NO_MUNICIPIO = {"no especificado", "otros municipios"}
# {dataset: set[(Año, Entidad, Municipio)]} sin población CONAPO; se calcula al primer uso
CACHE_SIN_POB = {}

def _es_no_municipio(nombre) -> bool:
    """True si el nombre de municipio es una categoría residual."""
    return str(nombre).strip().casefold() in NO_MUNICIPIO

def _municipios_sin_poblacion(dataset) -> set:
    """Municipios (por año) sin población: en tasa no se clasifican."""
    if dataset.value not in CACHE_SIN_POB:
        rows = db.cursor().execute(f"""
            SELECT a.anio AS "Año", a.Entidad, a.Municipio
            FROM (SELECT "Año" AS anio, Entidad, Municipio, MAX("Cve. Municipio") AS cve
                  FROM {dataset.value} GROUP BY 1, 2, 3) a
            LEFT JOIN (SELECT AÑO, CLAVE, MAX(POB_MIT_MUN) AS pop FROM poblacion GROUP BY AÑO, CLAVE) p
              ON p.AÑO = a.anio AND p.CLAVE = a.cve
            WHERE COALESCE(p.pop, 0) <= 0
        """).fetchall()
        CACHE_SIN_POB[dataset.value] = {(int(a), str(e), str(m)) for a, e, m in rows if a is not None}
    return CACHE_SIN_POB[dataset.value]

def _asignar_rank_min(valores) -> list[int]:
    """Asigna rango con método 'min' (1, 1, 3...) sobre una secuencia ordenada descendentemente."""
    ranks = []
    prev_val = None
    prev_rank = 1
    for i, val in enumerate(valores, start=1):
        if i == 1 or val != prev_val:
            prev_rank = i
            prev_val = val
        ranks.append(prev_rank)
    return ranks

def _anio_pob_cercano(y: int, avail_years) -> Optional[int]:
    if not avail_years:
        return None
    if y in avail_years:
        return y
    return min(avail_years, key=lambda x: abs(x - y))

def _cargar_catalogo_dataset(ds: str):
    """Carga bajo demanda el catálogo de lugares de un conjunto para acelerar el cold start."""
    if ds in CACHE_CATALOGO:
        return CACHE_CATALOGO[ds]
    if not (PARQUET_DIR / f"{ds}.parquet").exists():
        return {}
    cols = [r[1] for r in db.cursor().execute(f"PRAGMA table_info({ds})").fetchall()]
    ent_rows = db.cursor().execute(
        f'SELECT DISTINCT "Año", Entidad FROM {ds} WHERE Entidad IS NOT NULL AND "Año" IS NOT NULL'
    ).fetchall()
    entrada = {"entidades": {(int(a), str(e)) for a, e in ent_rows}}
    if "Municipio" in cols:
        mun_rows = db.cursor().execute(
            f'SELECT DISTINCT "Año", Entidad, Municipio FROM {ds} '
            f'WHERE Municipio IS NOT NULL AND Entidad IS NOT NULL AND "Año" IS NOT NULL'
        ).fetchall()
        entrada["municipios"] = {(int(a), str(e), str(m)) for a, e, m in mun_rows}
    CACHE_CATALOGO[ds] = entrada
    return entrada

def reload_duckdb_views(strict: bool = False):
    """Recrea las vistas y caches. Con `strict`, un error en los caches se relanza
    (lo usa el admin para revertir una publicación que deja el tablero roto)."""
    global CACHE_POB_ENT, CACHE_ENT_MAP, CACHE_MUN_MAP, CACHE_MUN_POB, CACHE_ANIO_RECIENTE, CACHE_MES_FINAL, CACHE_CATALOGO
    CACHE_SIN_POB.clear()
    CACHE_CATALOGO.clear()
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
            pob_ent = defaultdict(dict)
            for cve_ent, anio_pob, pop in db.cursor().execute(
                'SELECT CLAVE_ENT, AÑO as Año_Pob, MAX(POB_MIT_ENT) as pop FROM poblacion GROUP BY CLAVE_ENT, AÑO'
            ).fetchall():
                if cve_ent is not None and anio_pob is not None and pop is not None:
                    pob_ent[int(anio_pob)][int(cve_ent)] = float(pop)
            CACHE_POB_ENT = dict(pob_ent)

            pob_mun = defaultdict(dict)
            for cve, anio_pob, pop in db.cursor().execute(
                'SELECT CLAVE, AÑO as Año_Pob, MAX(POB_MIT_MUN) as pop FROM poblacion GROUP BY CLAVE, AÑO'
            ).fetchall():
                if cve is not None and anio_pob is not None and pop is not None:
                    pob_mun[int(anio_pob)][int(cve)] = float(pop)
            CACHE_MUN_POB = dict(pob_mun)

        if (PARQUET_DIR / "delitos.parquet").exists():
            CACHE_ENT_MAP = {
                str(ent): int(cve)
                for ent, cve in db.cursor().execute(
                    'SELECT Entidad, Clave_Ent FROM delitos WHERE Entidad IS NOT NULL GROUP BY Entidad, Clave_Ent'
                ).fetchall()
                if ent is not None and cve is not None
            }

            CACHE_MUN_MAP = {
                (str(ent), str(mun)): int(cve)
                for ent, mun, cve in db.cursor().execute(
                    'SELECT Entidad, Municipio, "Cve. Municipio" FROM delitos WHERE Municipio IS NOT NULL GROUP BY Entidad, Municipio, "Cve. Municipio"'
                ).fetchall()
                if ent is not None and mun is not None and cve is not None
            }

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

        # En modo estricto (publicación en admin) precargamos todo para validar; en arranque
        # normal se carga bajo demanda por conjunto en _cargar_catalogo_dataset().
        if strict:
            for ds in ("delitos", "victimas", "victimas_mun"):
                _cargar_catalogo_dataset(ds)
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

def _sin_relleno(rows, altoImpacto) -> bool:
    # Alto impacto sin delitos válidos devuelve vacío a propósito (vacío = vacío)
    return altoImpacto is not None and len(rows) == 0

def _completar_lugares(dataset: DatasetEnum, rows: list, nivel: str, anio, entidad, meses, altoImpacto) -> list:
    """Añade con total 0 las entidades o municipios del catálogo que no vinieron en la consulta."""
    cat = _cargar_catalogo_dataset(dataset.value).get(nivel)
    if cat is None or _sin_relleno(rows, altoImpacto):
        return rows
    if anio is not None:
        if not _periodo_publicado(dataset, anio, meses):
            return rows
        y = int(anio)
        filtrados = [item for item in cat if item[0] == y]
    else:
        filtrados = cat

    if nivel == 'entidades':
        claves_cat = {(e,) for _, e in filtrados}
        if len(claves_cat) <= len(rows):
            return rows
        presentes = {str(r[0]): (float(r[1]) if r[1] is not None else 0.0) for r in rows}
        return [(e, presentes.get(e, 0.0)) for (e,) in claves_cat]
    else:
        if entidad is not None and entidad != 'All':
            filtrados = [item for item in filtrados if item[1] == entidad]
        claves_cat = {(m, e) for _, e, m in filtrados}
        if len(claves_cat) <= len(rows):
            return rows
        presentes = {(str(r[0]), str(r[1])): (float(r[2]) if r[2] is not None else 0.0) for r in rows}
        return [(m, e, presentes.get((m, e), 0.0)) for (m, e) in claves_cat]

def _completar_anios(dataset: DatasetEnum, rows: list, meses, altoImpacto) -> list:
    """Añade con total 0 los años publicados que no vinieron en la consulta."""
    publicados = CACHE_MES_FINAL.get(dataset.value, {})
    if not publicados or _sin_relleno(rows, altoImpacto):
        return rows
    presentes = {int(a) for a, _ in rows}
    faltan = [a for a in sorted(publicados) if a not in presentes and _periodo_publicado(dataset, a, meses)]
    if not faltan:
        return rows
    out = [(int(a), float(t) if t is not None else 0.0) for a, t in rows]
    out.extend((a, 0.0) for a in faltan)
    out.sort(key=lambda x: x[0])
    return out

def _completar_meses(dataset: DatasetEnum, rows: list, meses, altoImpacto):
    """Serie mensual sobre los meses publicados: los que no vinieron valen 0 y los futuros no existen.
    Devuelve (lista, completo); con completo=False se aplica el recorte anterior."""
    publicados = CACHE_MES_FINAL.get(dataset.value, {})
    if not publicados or _sin_relleno(rows, altoImpacto):
        return rows, False
    pedidos = _meses_pedidos(meses)
    nombre = {n: m for m, n in MES_NUM.items()}
    rejilla = [
        (a, nombre[n])
        for a in sorted(publicados)
        for n in range(1, publicados[a] + 1)
        if pedidos is None or n in pedidos
    ]
    if not rejilla:
        return rows, False
    presentes = {(int(a), str(m)): (float(t) if t is not None else 0.0) for a, m, t in rows}
    return [(a, m, presentes.get((a, m), 0.0)) for a, m in rejilla], True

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

def _completar_ranking_municipios(dataset: DatasetEnum, rows: list, temporalidad: str, meses: Optional[str], metric_type: str = "absolute") -> list:
    """Ranking municipal: los municipios del catálogo sin fila entran con total 0 en cada periodo
    publicado (victimas_mun no trae ceros; sin esto "de N" contaría solo a los que tienen filas)."""
    cat = _cargar_catalogo_dataset(dataset.value).get("municipios")
    periodos = _periodos_publicados(dataset, temporalidad, meses)
    if cat is None or not periodos:
        return rows
    sin_pob = _municipios_sin_poblacion(dataset) if metric_type == "rate" else set()
    rejilla = []
    for anio, ent, mun in cat:
        if _es_no_municipio(mun):
            continue
        if metric_type == "rate" and (anio, ent, mun) in sin_pob:
            continue
        for pp in periodos.get(anio, ()):
            rejilla.append((pp, ent, mun))
    if len(rejilla) <= len(rows):
        return rows  # conjunto denso (delitos): ya vienen todos
    presentes = {(r["period"], r["entidad"], r["municipio"]): r["total"] for r in rows}
    out = []
    for pp, ent, mun in rejilla:
        val = presentes.get((pp, ent, mun), 0.0)
        out.append({
            "period": pp,
            "entidad": ent,
            "municipio": mun,
            "name": f"{mun}, {ent}",
            "total": float(val),
        })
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
    if CACHE_POB_ENT is not None:
        y = _anio_pob_cercano(y, CACHE_POB_ENT.keys())
        if y is None:
            return 0
    else:
        try:
            avail_years = [int(r[0]) for r in db.cursor().execute("SELECT DISTINCT AÑO FROM poblacion").fetchall() if r[0] is not None]
            y = _anio_pob_cercano(y, avail_years)
            if y is None:
                return 0
        except Exception:
            return 0

    # 2. Municipality level
    if municipio and municipio != "All" and entidad and entidad != "All":
        if CACHE_MUN_MAP is not None and CACHE_MUN_POB is not None:
            cve_mun = CACHE_MUN_MAP.get((entidad, municipio))
            if cve_mun is not None:
                pop = CACHE_MUN_POB.get(y, {}).get(cve_mun)
                if pop is not None:
                    return int(pop)
            return 0
        else:
            res = db.cursor().execute('SELECT "Cve. Municipio" FROM delitos WHERE Entidad = ? AND Municipio = ? LIMIT 1', [entidad, municipio]).fetchone()
            if res and res[0] is not None:
                cve_mun = int(res[0])
                pop_res = db.cursor().execute('SELECT MAX(POB_MIT_MUN) FROM poblacion WHERE AÑO = ? AND CLAVE = ?', [y, cve_mun]).fetchone()
                if pop_res and pop_res[0]:
                    return int(pop_res[0])
            return 0

    # 3. Entity level
    if entidad and entidad != "All":
        if CACHE_ENT_MAP is not None and CACHE_POB_ENT is not None:
            cve_ent = CACHE_ENT_MAP.get(entidad)
            if cve_ent is not None:
                pop = CACHE_POB_ENT.get(y, {}).get(cve_ent)
                if pop is not None:
                    return int(pop)
            return 0
        else:
            res = db.cursor().execute('SELECT Clave_Ent FROM delitos WHERE Entidad = ? LIMIT 1', [entidad]).fetchone()
            if res and res[0] is not None:
                cve_ent = int(res[0])
                pop_res = db.cursor().execute('SELECT MAX(POB_MIT_ENT) as pop FROM poblacion WHERE AÑO = ? AND CLAVE_ENT = ? GROUP BY CLAVE_ENT', [y, cve_ent]).fetchone()
                if pop_res and pop_res[0]:
                    return int(pop_res[0])
            return 0

    # 4. National level
    if CACHE_POB_ENT is not None:
        return int(sum(CACHE_POB_ENT.get(y, {}).values()))
    else:
        pop_res = db.cursor().execute('SELECT SUM(POB_MIT_ENT) FROM (SELECT DISTINCT CLAVE_ENT, POB_MIT_ENT FROM poblacion WHERE AÑO = ?)', [y]).fetchone()
        if pop_res and pop_res[0]:
            return int(pop_res[0])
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
    rows = db.cursor().execute(query, params).fetchall()
    rows = _completar_lugares(dataset, rows, 'entidades', anio, None, meses, altoImpacto)

    if not rows:
        return []

    if metric_type == "rate":
        y = int(anio) if anio is not None else anio_por_defecto()
        try:
            if CACHE_ENT_MAP is not None and CACHE_POB_ENT is not None:
                ent_map = CACHE_ENT_MAP
                y_pob = _anio_pob_cercano(y, CACHE_POB_ENT.keys())
                pop_by_cve = CACHE_POB_ENT.get(y_pob, {}) if y_pob is not None else {}
            else:
                ent_map = {
                    str(e): int(c)
                    for e, c in db.cursor().execute(
                        'SELECT Entidad, Clave_Ent FROM delitos WHERE Entidad IS NOT NULL GROUP BY Entidad, Clave_Ent'
                    ).fetchall()
                    if e is not None and c is not None
                }
                pop_by_cve = {
                    int(c): float(p)
                    for c, p in db.cursor().execute(
                        'SELECT CLAVE_ENT, MAX(POB_MIT_ENT) as pop FROM poblacion WHERE AÑO = ? GROUP BY CLAVE_ENT', [y]
                    ).fetchall()
                    if c is not None and p is not None
                }

            items = []
            for ent, total in rows:
                ent_str = str(ent)
                cve = ent_map.get(ent_str)
                pop = pop_by_cve.get(cve, 1.0) if cve is not None else 1.0
                if pop is None or pop <= 0:
                    pop = 1.0
                rate_val = (float(total or 0) / pop) * 100000.0
                items.append((ent_str, rate_val))
            items.sort(key=lambda x: x[1], reverse=True)
            ranks = _asignar_rank_min([x[1] for x in items])
            return [
                {"id": r, "name": ent_str, "value": round(rate_val, 2)}
                for r, (ent_str, rate_val) in zip(ranks, items)
            ]
        except Exception:
            return [
                {"id": idx, "name": str(ent), "value": "N/D"}
                for idx, (ent, _) in enumerate(rows, start=1)
            ]
    else:
        items = [(str(ent), int(total or 0)) for ent, total in rows]
        items.sort(key=lambda x: x[1], reverse=True)
        ranks = _asignar_rank_min([x[1] for x in items])
        return [
            {"id": r, "name": ent_str, "value": val}
            for r, (ent_str, val) in zip(ranks, items)
        ]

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
    rows = db.cursor().execute(query, params).fetchall()
    rows = _completar_lugares(dataset, rows, 'municipios', anio, entidad, meses, altoImpacto)

    if not rows:
        return []

    if metric_type == "rate":
        y = int(anio) if anio is not None else anio_por_defecto()
        try:
            if CACHE_MUN_MAP is not None and CACHE_MUN_POB is not None:
                mun_map = CACHE_MUN_MAP
                y_pob = _anio_pob_cercano(y, CACHE_MUN_POB.keys())
                pop_by_cve = CACHE_MUN_POB.get(y_pob, {}) if y_pob is not None else {}
            else:
                mun_map = {
                    (str(e), str(m)): int(c)
                    for e, m, c in db.cursor().execute(
                        'SELECT Entidad, Municipio, "Cve. Municipio" FROM delitos WHERE Municipio IS NOT NULL GROUP BY Entidad, Municipio, "Cve. Municipio"'
                    ).fetchall()
                    if e is not None and m is not None and c is not None
                }
                pop_by_cve = {
                    int(c): float(p)
                    for c, p in db.cursor().execute(
                        'SELECT CLAVE, MAX(POB_MIT_MUN) as pop FROM poblacion WHERE AÑO = ? GROUP BY CLAVE', [y]
                    ).fetchall()
                    if c is not None and p is not None
                }

            con_rate = []
            sin_rate = []
            for mun, ent, total in rows:
                mun_str = str(mun)
                ent_str = str(ent)
                cve = mun_map.get((ent_str, mun_str))
                pop = pop_by_cve.get(cve, 0.0) if cve is not None else 0.0
                if pop and pop > 0:
                    con_rate.append((mun_str, ent_str, (float(total or 0) / pop) * 100000.0))
                else:
                    sin_rate.append((mun_str, ent_str))

            con_rate.sort(key=lambda x: x[2], reverse=True)
            ranks = _asignar_rank_min([x[2] for x in con_rate])
            out = [
                {
                    "id": r,
                    "municipio": mun_str,
                    "entidad": ent_str,
                    "name": f"{mun_str}, {ent_str}",
                    "value": round(rate_val, 2),
                }
                for r, (mun_str, ent_str, rate_val) in zip(ranks, con_rate)
            ]
            base_id = len(con_rate) + 1
            for offset, (mun_str, ent_str) in enumerate(sin_rate):
                out.append({
                    "id": base_id + offset,
                    "municipio": mun_str,
                    "entidad": ent_str,
                    "name": f"{mun_str}, {ent_str}",
                    "value": "N/D",
                })
            return out
        except Exception:
            return [
                {
                    "id": idx,
                    "municipio": str(mun),
                    "entidad": str(ent),
                    "name": f"{mun}, {ent}",
                    "value": "N/D",
                }
                for idx, (mun, ent, _) in enumerate(rows, start=1)
            ]
    else:
        items = [(str(mun), str(ent), int(total or 0)) for mun, ent, total in rows]
        items.sort(key=lambda x: x[2], reverse=True)
        ranks = _asignar_rank_min([x[2] for x in items])
        return [
            {
                "id": r,
                "municipio": mun_str,
                "entidad": ent_str,
                "name": f"{mun_str}, {ent_str}",
                "value": val,
            }
            for r, (mun_str, ent_str, val) in zip(ranks, items)
        ]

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
    rows = db.cursor().execute(query, params).fetchall()
    rows = _completar_anios(dataset, rows, meses, altoImpacto)

    if not rows:
        return []

    # Último mes publicado por año en TODO el conjunto (no con los filtros): así un delito con
    # 0 casos en diciembre no marca el año como parcial; solo el año en curso queda "Ene–Ago"
    mes_final = CACHE_MES_FINAL.get(dataset.value, {})
    out = []
    for anio_val, total in rows:
        y = int(anio_val)
        mf = int(mes_final.get(y, 12))
        if metric_type == "rate":
            pop = get_poblacion_valor(y, entidad, municipio)
            val = round((float(total or 0) / pop) * 100000.0, 2) if pop > 0 else "N/D"
        else:
            val = int(total or 0)
        out.append({"year": str(y), "value": val, "mes_final": mf})
    return out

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
    rows = db.cursor().execute(query, params).fetchall()
    rows, serie_completa = _completar_meses(dataset, rows, meses, altoImpacto)

    if not rows:
        return []

    mes_map_rev = {v: k[:3] for k, v in MES_NUM.items()}
    parsed = []
    for anio_val, mes_val, total in rows:
        m_num = MES_NUM.get(str(mes_val))
        if m_num is None:
            continue
        parsed.append((int(anio_val), m_num, float(total or 0)))

    if not parsed:
        return []

    parsed.sort(key=lambda x: (x[0], x[1]))

    if not serie_completa:
        # Sin catálogo de meses publicados: recorte anterior (hasta el último mes con total > 0)
        positivos = [(y, m) for y, m, t in parsed if t > 0]
        if positivos:
            max_year, max_month = max(positivos)
            parsed = [(y, m, t) for y, m, t in parsed if (y, m) <= (max_year, max_month)]

    pop_dict = {}
    if metric_type == "rate":
        for y in {r[0] for r in parsed}:
            pop_dict[y] = get_poblacion_valor(y, entidad, municipio)

    out = []
    for y, m_num, total in parsed:
        if metric_type == "rate":
            pop = pop_dict.get(y, 0)
            val = round((total / pop) * 100000.0, 2) if pop > 0 else "N/D"
        else:
            val = int(total)
        out.append({
            "name": f"{mes_map_rev.get(m_num, '')} {y}",
            "year": str(y),
            "month": m_num,
            "value": val,
        })
    return out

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
    rows = db.cursor().execute(query, params).fetchall()

    if not rows:
        return []

    if metric_type == "rate":
        pop = get_poblacion_valor(anio, entidad, municipio)
        if pop is not None and pop > 0:
            items = [(str(name), (float(total or 0) / pop) * 100000.0) for name, total in rows]
            items.sort(key=lambda x: x[1], reverse=True)
            ranks = _asignar_rank_min([x[1] for x in items])
            return [
                {"id": r, "name": name, "value": round(val, 2)}
                for r, (name, val) in zip(ranks, items)
            ]
        else:
            items = [(str(name), float(total or 0)) for name, total in rows]
            items.sort(key=lambda x: x[1], reverse=True)
            return [
                {"id": idx, "name": name, "value": "N/D"}
                for idx, (name, _) in enumerate(items, start=1)
            ]
    else:
        items = [(str(name), int(total or 0)) for name, total in rows]
        items.sort(key=lambda x: x[1], reverse=True)
        ranks = _asignar_rank_min([x[1] for x in items])
        return [
            {"id": r, "name": name, "value": val}
            for r, (name, val) in zip(ranks, items)
        ]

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

    raw_rows = db.cursor().execute(query, params).fetchall()
    if not raw_rows:
        return []

    mes_map_pad = {m: f"{i:02d}" for m, i in MES_NUM.items()}
    parsed = []
    for r in raw_rows:
        if temporalidad == "mensual":
            year_str, month_name, name, ent, mun = r[1], r[2], r[3], r[4], r[5]
            total = r[7]
            pop = r[8] if metric_type == "rate" else 0
            m_pad = mes_map_pad.get(str(month_name))
            if m_pad is None:
                continue
            period = f"{year_str}-{m_pad}"
        else:
            period, name, ent, mun = str(r[1]), r[2], r[3], r[4]
            total = r[6]
            pop = r[7] if metric_type == "rate" else 0

        if nivel == "municipio":
            if _es_no_municipio(mun):
                continue
            if metric_type == "rate" and (pop is None or pop <= 0):
                continue

        val = float(total or 0)
        if metric_type == "rate":
            val = (val / float(pop) * 100000.0) if (pop is not None and pop > 0) else 0.0

        parsed.append({
            "period": period,
            "name": str(name),
            "entidad": str(ent) if ent is not None else "",
            "municipio": str(mun) if mun is not None else "",
            "total": val,
        })

    nonzero_periods = [r["period"] for r in parsed if r["total"] > 0]
    if not nonzero_periods:
        return []
    max_nonzero_period = max(nonzero_periods)

    if nivel == "municipio":
        # Solo periodos ya publicados; en ellos, los municipios sin fila valen 0
        validos = {pp for lista in _periodos_publicados(dataset, temporalidad, meses).values() for pp in lista}
        if validos:
            parsed = [r for r in parsed if r["period"] in validos]
            parsed = _completar_ranking_municipios(dataset, parsed, temporalidad, meses, metric_type)
            max_por_periodo = defaultdict(float)
            for r in parsed:
                if r["total"] > max_por_periodo[r["period"]]:
                    max_por_periodo[r["period"]] = r["total"]
            # Periodo publicado sin un solo caso en el país: no hay ranking (todos empatarían en el lugar 1)
            parsed = [r for r in parsed if max_por_periodo[r["period"]] > 0]
        else:
            parsed = [r for r in parsed if r["period"] <= max_nonzero_period]
    else:
        # Recortar la cola de periodos sin datos (ej. meses futuros del año en curso con total 0,
        # que empatarían a todos en #1): conservar hasta el último periodo con total > 0.
        parsed = [r for r in parsed if r["period"] <= max_nonzero_period]

    if not parsed:
        return []

    por_periodo = defaultdict(list)
    for r in parsed:
        por_periodo[r["period"]].append(r)

    ranked = []
    for pp in sorted(por_periodo):
        grupo = por_periodo[pp]
        grupo.sort(key=lambda r: r["total"], reverse=True)
        ranks = _asignar_rank_min([r["total"] for r in grupo])
        n_grupo = len(grupo)
        freq_rank = Counter(ranks)
        for r, rk in zip(grupo, ranks):
            r["rank"] = int(rk)
            r["n"] = int(n_grupo)
            r["empatados"] = int(freq_rank[rk])
            ranked.append(r)

    if nivel == "municipio":
        sel_muns = None
        if municipios_sonora:
            muns = {f"{m.strip()}, Sonora" for m in municipios_sonora.split('|') if m.strip()}
            if muns:
                sel_muns = muns

        filtrados = []
        for r in ranked:
            es_sonora = r["name"].endswith(', Sonora') and (sel_muns is None or r["name"] in sel_muns)
            es_top3 = (r["rank"] <= 3) and (r["total"] > 0)
            if es_sonora or es_top3:
                filtrados.append(r)
        ranked = filtrados

    if top_n > 0:
        totales_por_nombre = defaultdict(float)
        for r in ranked:
            totales_por_nombre[r["name"]] += r["total"]
        top_names = {
            name for name, _ in sorted(totales_por_nombre.items(), key=lambda x: x[1], reverse=True)[:top_n]
        }
        ranked = [r for r in ranked if r["name"] in top_names]

    return [
        {
            "period": r["period"],
            "name": r["name"],
            "rank": int(r["rank"]),
            "total": float(r["total"]),
            "n": int(r["n"]),
            "empatados": int(r["empatados"]),
        }
        for r in ranked
    ]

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