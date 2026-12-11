import os
from pathlib import Path
import sys
import urllib.request

ROOT_DIR = Path(__file__).resolve().parent.parent
BACKEND_DIR = ROOT_DIR / "backend"
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

LOCAL_PARQUET_DIR = BACKEND_DIR / "storage" / "parquet"
PARQUET_FILES = (
    "delitos.parquet",
    "victimas.parquet",
    "victimas_mun.parquet",
    "pob_municipios.parquet",
)

if not (LOCAL_PARQUET_DIR / "delitos.parquet").exists():
    tmp_dir = Path("/tmp/parquet")
    tmp_dir.mkdir(parents=True, exist_ok=True)
    base_url = os.environ.get("VERCEL_URL") or os.environ.get("VERCEL_PROJECT_PRODUCTION_URL")
    sha = os.environ.get("VERCEL_GIT_COMMIT_SHA", "main")
    owner = os.environ.get("VERCEL_GIT_REPO_OWNER", "cesern")
    repo = os.environ.get("VERCEL_GIT_REPO_SLUG", "db_id-vercel")

    for name in PARQUET_FILES:
        dest = tmp_dir / name
        if dest.exists() and dest.stat().st_size > 0:
            continue
        urls = []
        if base_url:
            urls.append(f"https://{base_url}/_parquet/{name}")
        urls.append(f"https://raw.githubusercontent.com/{owner}/{repo}/{sha}/backend/storage/parquet/{name}")
        last_err = None
        tmp_file = dest.with_suffix(".tmp")
        for url in urls:
            try:
                urllib.request.urlretrieve(url, tmp_file)
                os.replace(tmp_file, dest)
                break
            except Exception as exc:
                last_err = exc
                if tmp_file.exists():
                    tmp_file.unlink()
        else:
            raise RuntimeError(f"No se pudo descargar {name}: {last_err}")

    os.environ["PARQUET_DIR"] = str(tmp_dir)

from app.main import app  # noqa: E402, F401
