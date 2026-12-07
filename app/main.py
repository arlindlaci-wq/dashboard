"""Dashboard backend: serves the web page and a small JSON API."""
import hashlib
import os
import re
import platform
import shutil
import socket
import time
from datetime import datetime, timezone

from fastapi import FastAPI
from fastapi.responses import JSONResponse
from fastapi.responses import FileResponse, HTMLResponse
from fastapi.staticfiles import StaticFiles

from app.heat_jira import HeatJira
from app.jira import Jira, JiraError

APP_NAME = os.getenv("APP_NAME", "Dashboard")
STARTED = time.time()
STATIC = os.path.join(os.path.dirname(__file__), "static")

app = FastAPI(title=APP_NAME)


@app.middleware("http")
async def no_stale_pages(request, call_next):
    """Make browsers re-check pages and static files on each load (cheap: 304 if unchanged),
    so an update never mixes a new page with an old cached script."""
    response = await call_next(request)
    path = request.url.path
    if path.startswith("/static/") or not path.startswith("/api/"):
        response.headers["Cache-Control"] = "no-cache"
    return response
jira = Jira()
heat_jira = HeatJira(jira)
app.mount("/static", StaticFiles(directory=STATIC), name="static")


def _meminfo():
    info = {}
    try:
        with open("/proc/meminfo") as f:
            for line in f:
                key, val = line.split(":", 1)
                info[key] = int(val.split()[0]) * 1024  # kB -> bytes
    except OSError:
        return None
    total, avail = info.get("MemTotal"), info.get("MemAvailable")
    if not total or avail is None:
        return None
    return {"total": total, "used": total - avail}


def _uptime():
    try:
        with open("/proc/uptime") as f:
            return float(f.read().split()[0])
    except OSError:
        return None


def _cpu_times():
    with open("/proc/stat") as f:
        parts = [int(x) for x in f.readline().split()[1:]]
    idle = parts[3] + (parts[4] if len(parts) > 4 else 0)
    return idle, sum(parts)


def _cpu_percent(interval=0.2):
    try:
        i1, t1 = _cpu_times()
        time.sleep(interval)
        i2, t2 = _cpu_times()
    except OSError:
        return None
    dt = t2 - t1
    return round(100 * (1 - (i2 - i1) / dt), 1) if dt else 0.0


def _page(name):
    """Serve an HTML page with ?v=<content hash> on its /static/*.js|css links, so a browser
    can never combine a new page with an old cached script after an update."""
    def stamp(m):
        path = os.path.join(STATIC, m.group(1))
        try:
            with open(path, "rb") as f:
                v = hashlib.sha1(f.read()).hexdigest()[:10]
        except OSError:
            return m.group(0)
        return f'/static/{m.group(1)}?v={v}"'
    with open(os.path.join(STATIC, name), encoding="utf-8") as f:
        html = re.sub(r'/static/([\w.-]+\.(?:js|css))"', stamp, f.read())
    return HTMLResponse(html)


@app.get("/")
def index():
    return _page("index.html")


@app.get("/heat")
def heat():
    return _page("heat.html")


@app.get("/api/health")
def health():
    return {"status": "ok", "time": datetime.now(timezone.utc).isoformat()}


@app.get("/api/system")
def system():
    disk = shutil.disk_usage("/")
    try:
        load = os.getloadavg()
    except OSError:
        load = None
    return {
        "app": APP_NAME,
        "hostname": os.getenv("HOST_NAME") or socket.gethostname(),
        "os": platform.platform(),
        "python": platform.python_version(),
        "cpus": os.cpu_count(),
        "cpu_percent": _cpu_percent(),
        "load": load,
        "memory": _meminfo(),
        "disk": {"total": disk.total, "used": disk.used},
        "host_uptime_s": _uptime(),
        "app_uptime_s": round(time.time() - STARTED),
        "time": datetime.now(timezone.utc).isoformat(),
    }


@app.get("/api/jira")
def jira_summary(refresh: bool = False):
    if not jira.configured:
        return JSONResponse({"configured": False}, status_code=200)
    try:
        return {"configured": True, **jira.summary(force=refresh)}
    except JiraError as e:
        return JSONResponse({"configured": True, "error": str(e)}, status_code=502)


@app.get("/api/heat/jira")
def heat_jira_data(refresh: bool = False):
    """TH / ONCALL / RME tickets for the Customer Heat page (cached 15 min)."""
    if not heat_jira.configured:
        return {"configured": False}
    try:
        return heat_jira.data(force=refresh)
    except JiraError as e:
        return JSONResponse({"configured": True, "error": str(e)}, status_code=502)


@app.get("/api/config")
def config():
    """Non-secret settings the page needs (the sheet is loaded by the browser)."""
    return {
        "gsheet_url": os.getenv("GSHEET_URL", ""),    # Apps Script /exec URL
        "gsheet_link": os.getenv("GSHEET_LINK", ""),  # link to open the sheet itself
        "heat_gsheet_url": os.getenv("HEAT_GSHEET_URL", ""),    # Customer Heat data sheet
        "heat_gsheet_link": os.getenv("HEAT_GSHEET_LINK", ""),
        "sre_gsheet_url": os.getenv("SRE_GSHEET_URL", ""),      # SRE priority request sheet
        "sre_gsheet_link": os.getenv("SRE_GSHEET_LINK", ""),
    }
