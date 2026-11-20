const REFRESH_MS = 5000;
const HISTORY = 60; // 60 points x 5s = 5 minutes
const cpuHistory = [];
const $ = (id) => document.getElementById(id);

function bytes(n) {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(i ? 1 : 0)} ${units[i]}`;
}

function duration(s) {
  if (s == null) return "–";
  const d = Math.floor(s / 86400), h = Math.floor(s % 86400 / 3600), m = Math.floor(s % 3600 / 60);
  if (d) return `${d}d ${h}h`;
  if (h) return `${h}h ${m}m`;
  return `${m}m ${Math.floor(s % 60)}s`;
}

function setBar(id, pct) {
  const el = $(id);
  el.style.width = `${Math.min(100, pct)}%`;
  el.className = pct >= 90 ? "bad" : pct >= 75 ? "warn" : "";
}

function setStatus(ok, text) {
  $("status").className = `status ${ok ? "ok" : "bad"}`;
  $("status-text").textContent = text;
}

function drawChart() {
  const w = 600, h = 160, n = cpuHistory.length;
  if (n < 2) return;
  const step = w / (HISTORY - 1), x0 = w - (n - 1) * step;
  const pts = cpuHistory.map((v, i) => [x0 + i * step, h - (v / 100) * h]);
  const line = pts.map((p, i) => `${i ? "L" : "M"}${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(" ");
  $("chart-line").setAttribute("d", line);
  $("chart-area").setAttribute("d", `${line} L${w},${h} L${x0},${h} Z`);
}

async function refresh() {
  try {
    const res = await fetch("/api/system", { cache: "no-store" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const d = await res.json();

    document.title = d.app;
    $("title").textContent = d.app;
    $("host").textContent = `${d.hostname} · ${d.cpus} CPUs`;

    if (d.cpu_percent != null) {
      $("cpu").textContent = `${d.cpu_percent}%`;
      setBar("cpu-bar", d.cpu_percent);
      cpuHistory.push(d.cpu_percent);
      if (cpuHistory.length > HISTORY) cpuHistory.shift();
      drawChart();
    }
    $("cpu-meta").textContent = d.load ? `Load ${d.load.map((x) => x.toFixed(2)).join(" / ")}` : "–";

    if (d.memory) {
      const p = (100 * d.memory.used) / d.memory.total;
      $("mem").textContent = `${p.toFixed(0)}%`;
      setBar("mem-bar", p);
      $("mem-meta").textContent = `${bytes(d.memory.used)} of ${bytes(d.memory.total)}`;
    }

    const dp = (100 * d.disk.used) / d.disk.total;
    $("disk").textContent = `${dp.toFixed(0)}%`;
    setBar("disk-bar", dp);
    $("disk-meta").textContent = `${bytes(d.disk.used)} of ${bytes(d.disk.total)}`;

    $("uptime").textContent = duration(d.host_uptime_s);
    $("app-uptime").textContent = `Dashboard running for ${duration(d.app_uptime_s)}`;

    const details = { Hostname: d.hostname, OS: d.os, Python: d.python, "Server time (UTC)": d.time };
    $("details").innerHTML = "";
    for (const [k, v] of Object.entries(details)) {
      const dt = document.createElement("dt"); dt.textContent = k;
      const dd = document.createElement("dd"); dd.textContent = v;
      $("details").append(dt, dd);
    }

    $("updated").textContent = `Updated ${new Date().toLocaleTimeString()}`;
    setStatus(true, "Online");
  } catch (err) {
    setStatus(false, "Offline");
    $("updated").textContent = `Last error: ${err.message}`;
  }
}

refresh();
setInterval(refresh, REFRESH_MS);
