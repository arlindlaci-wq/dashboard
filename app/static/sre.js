// "SRE requests" tab: priority assistance requests from SRE to the EE team (Google Sheet via Apps Script JSONP).
(() => {
  const REFRESH_MS = 10 * 60 * 1000;
  const TIMEOUT_MS = 60 * 1000;
  const MAX_ROWS = 300;
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const store = {
    get(k, d) { try { const v = localStorage.getItem(`sre.${k}`); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
    set(k, v) { try { localStorage.setItem(`sre.${k}`, JSON.stringify(v)); } catch (e) {} },
  };

  // Which sheet column plays which role, matched on the header text (first match wins, in this order).
  const ROLES = [
    ["dudl", /du\s*\/\s*dl/i],
    ["case", /sfdc case|case\s*#|case number/i],
    ["account", /account name|customer/i],
    ["age", /case age/i],
    ["component", /component/i],
    ["env", /environment/i],
    ["issue", /issue summary|issue/i],
    ["trouble", /troubleshoot/i],
    ["kb", /kb|jira/i],
    ["expect", /expectation/i],
    ["owner", /stl owning|owning|owner/i],
    ["received", /rec(ie|ei)ved/i],
    ["ack", /acknowledged/i],
    ["region", /region/i],
  ];
  const COLS = [ // table columns: [key, label, sort value]
    ["received", "Received", (r) => r.when || 0],
    ["case", "Case", (r) => +r.case || 0],
    ["account", "Account", (r) => r.account.toLowerCase()],
    ["dudl", "DU/DL", (r) => (r.isDudl ? 1 : 0)],
    ["component", "Component", (r) => r.component.toLowerCase()],
    ["issue", "Issue", (r) => r.issue.toLowerCase()],
    ["owner", "STL owner", (r) => r.owner.toLowerCase()],
    ["ackH", "Ack. after", (r) => r.ackH ?? Infinity],
    ["region", "Region", (r) => r.region.toLowerCase()],
  ];

  let cfg = null, rows = [], loaded = false;
  let fieldFilter = null; // {role, value}
  let monthFilter = null; // "2026-05"
  let sort = store.get("sort", { key: "received", dir: -1 });
  const openRows = new Set();

  // ---------- loading ----------
  function loadJsonp(url) {
    return new Promise((resolve, reject) => {
      const cb = `__sre_${Date.now()}`;
      const s = document.createElement("script");
      let done = false;
      const finish = (fn, v) => { if (done) return; done = true; clearTimeout(timer); delete window[cb]; s.remove(); fn(v); };
      const timer = setTimeout(() => finish(reject, new Error("timeout")), TIMEOUT_MS);
      window[cb] = (d) => {
        if (typeof d === "string") { try { d = JSON.parse(d); } catch (e) { return finish(reject, new Error("Bad data from the sheet")); } }
        finish(resolve, d);
      };
      s.onload = () => setTimeout(() => finish(reject, new Error("signin")), 200);
      s.onerror = () => finish(reject, new Error("signin"));
      s.src = `${url}${url.includes("?") ? "&" : "?"}callback=${cb}`;
      document.body.append(s);
    });
  }

  function notice(html, bad) {
    const n = $("r-notice");
    n.innerHTML = html; n.className = `card notice${bad ? " bad" : ""}`; n.hidden = false;
  }

  async function load() {
    const btn = $("r-refresh");
    btn.disabled = true;
    try {
      if (!cfg) cfg = await (await fetch("/api/config", { cache: "no-store" })).json();
      if (cfg.sre_gsheet_link) { $("r-link").href = cfg.sre_gsheet_link; $("r-link").hidden = false; }
      if (!cfg.sre_gsheet_url) {
        $("r-meta").textContent = "not connected";
        notice(`The SRE request sheet isn't connected yet. On the server, set <code>SRE_GSHEET_URL</code> in ` +
          `<code>~/dashboard/.env</code> to the Apps Script <code>/exec</code> URL, then redeploy.`);
        return;
      }
      $("r-meta").textContent = "loading…";
      const d = await loadJsonp(cfg.sre_gsheet_url);
      if (d.error) throw new Error(d.error);
      $("r-notice").hidden = true;
      prepare(d);
      $("r-body").hidden = false;
      render();
    } catch (e) {
      console.error(e);
      $("r-meta").textContent = "couldn't load";
      if (e.message === "signin" || e.message === "timeout") {
        notice(`<strong>Couldn't load the sheet.</strong> This section needs your browser to be signed in to your ` +
          `<strong>Nutanix Google account</strong>. <a href="${esc(cfg.sre_gsheet_url)}" target="_blank" rel="noopener">Open this link</a>, ` +
          `sign in if asked, then click Refresh.`, true);
      } else {
        notice(`<strong>Couldn't load the sheet:</strong> ${esc(e.message)}`, true);
      }
    } finally {
      btn.disabled = false;
    }
  }

  // ---------- data preparation ----------
  function findColumns(headers) {
    const cols = {}, used = new Set();
    for (const [role, re] of ROLES) {
      const i = headers.findIndex((h, i) => h && !used.has(i) && re.test(h));
      if (i >= 0) { cols[role] = i; used.add(i); }
    }
    return cols;
  }

  // Dates are display strings: "Sep 30, 2024, 12:50:35 PM", "9/30/2024 12:50:35" or "2024-09-30 12:50".
  function dateParser(values) {
    let dmy = false;
    for (const v of values) {
      const m = /^(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{2,4})/.exec(v || "");
      if (m && +m[1] > 12) { dmy = true; break; }
      if (m && +m[2] > 12) break;
    }
    return (v) => {
      v = String(v || "").trim();
      if (!v) return null;
      let t = null, m = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{1,2}):(\d{2}))?/.exec(v);
      if (m) t = new Date(+m[1], m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0)).getTime();
      else if ((m = /^(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{2,4})(?:,?\s+(\d{1,2}):(\d{2})(?::\d{2})?\s*([AaPp][Mm])?)?/.exec(v))) {
        const [mo, da] = dmy ? [m[2], m[1]] : [m[1], m[2]];
        const y = m[3].length === 2 ? 2000 + +m[3] : +m[3];
        let h = +(m[4] || 0);
        if (m[6]) { const pm = /p/i.test(m[6]); if (h === 12) h = pm ? 12 : 0; else if (pm) h += 12; }
        t = new Date(y, mo - 1, +da, h, +(m[5] || 0)).getTime();
      } else {
        t = Date.parse(v.replace(/(\d{4}),\s+(\d)/, "$1 $2")); // "Sep 30, 2024, 12:50 PM" -> "Sep 30, 2024 12:50 PM"
        if (isNaN(t)) t = null;
      }
      return t != null && t >= new Date(2015, 0, 1).getTime() && t < new Date(2100, 0, 1).getTime() ? t : null;
    };
  }

  const monthKey = (t) => { const d = new Date(t); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`; };
  const monthLabel = (k) => { const [y, m] = k.split("-"); return new Date(+y, m - 1, 1).toLocaleDateString(undefined, { month: "short", year: "2-digit" }); };
  const isErr = (v) => /^#(ERROR|N\/A|REF|VALUE|NAME)/i.test(v);
  const txt = (v) => { const s = String(v ?? "").trim(); return isErr(s) ? "" : s; };

  function prepare(d) {
    const headers = d.headers || [];
    const c = findColumns(headers);
    const get = (r, role) => (c[role] == null ? "" : txt(r[c[role]]));
    const parse = dateParser(d.rows.slice(0, 500).flatMap((r) => [r[c.received], r[c.ack]]));
    rows = d.rows.map((r, i) => {
      const o = { _i: i };
      for (const [role] of ROLES) o[role] = get(r, role);
      o.case = o.case.replace(/\.0+$/, "");
      o.when = parse(o.received);
      o.ackAt = parse(o.ack);
      o.ackH = o.when && o.ackAt && o.ackAt >= o.when ? (o.ackAt - o.when) / 36e5 : null;
      o.isDudl = /^y/i.test(o.dudl);
      o.month = o.when ? monthKey(o.when) : "";
      o.owner = o.owner.replace(/^@/, "");
      o.errors = r.filter((v) => isErr(String(v).trim())).length;
      return o;
    });
    loaded = true;
    const undated = rows.filter((r) => !r.when).length;
    $("r-meta").textContent = `${rows.length.toLocaleString()} requests in “${d.name || "sheet"}”` +
      (undated ? ` · ${undated} without a received date` : "") + ` · loaded ${new Date().toLocaleTimeString()}`;
    const missing = ["case", "account", "received"].filter((k) => c[k] == null);
    if (missing.length) notice(`Couldn't find these columns in the sheet: ${missing.join(", ")}. Headers found: ${esc(headers.join(" | "))}`);
  }

  // ---------- filtering ----------
  function periodStart() {
    const now = new Date(), p = $("r-period").value;
    if (p === "all") return null;
    if (p === "month") return new Date(now.getFullYear(), now.getMonth(), 1).getTime();
    if (p === "quarter") return new Date(now.getFullYear(), Math.floor(now.getMonth() / 3) * 3, 1).getTime();
    if (p === "year") return new Date(now.getFullYear(), 0, 1).getTime();
    if (p === "12m") return new Date(now.getFullYear(), now.getMonth() - 11, 1).getTime();
    return new Date(now.getFullYear(), now.getMonth(), now.getDate() - (+p - 1)).getTime();
  }
  // Requests without a received date only show under "All time".
  const inPeriod = () => { const s = periodStart(); return s == null ? rows : rows.filter((r) => r.when && r.when >= s); };
  const valueOf = (r, role) => (role === "dudl" ? (r.isDudl ? "DU/DL" : "Other") : r[role] || "(blank)");
  const matchField = (r) => !fieldFilter || valueOf(r, fieldFilter.role) === fieldFilter.value;
  const matchMonth = (r) => !monthFilter || r.month === monthFilter;

  // ---------- rendering ----------
  const countBy = (list, role) => {
    const m = new Map();
    for (const r of list) { const k = valueOf(r, role); m.set(k, (m.get(k) || 0) + 1); }
    return [...m.entries()].sort((a, b) => b[1] - a[1]);
  };
  function hbars(el, role, entries, limit = 10) {
    const shown = entries.slice(0, limit);
    let max = 1; for (const [, n] of shown) if (n > max) max = n;
    el.innerHTML = shown.length ? shown.map(([name, n]) => {
      const active = fieldFilter && fieldFilter.role === role && fieldFilter.value === name;
      return `<div class="hbar click${active ? " active" : ""}" data-role="${role}" data-value="${esc(name)}" title="Show only: ${esc(name)}">
        <span class="name">${esc(name)}</span><span class="n">${n}</span>
        <div class="track"><div class="fill" style="width:${(n / max) * 100}%"></div></div></div>`;
    }).join("") + (entries.length > limit ? `<p class="meta">+ ${entries.length - limit} more</p>` : "") : `<p class="empty">No data.</p>`;
  }
  const dur = (h) => (h == null ? "–" : h < 1 ? `${Math.max(1, Math.round(h * 60))} min` : h < 48 ? `${h.toFixed(h < 10 ? 1 : 0)} h` : `${Math.round(h / 24)} days`);
  const median = (a) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };

  function renderTime(list) {
    const dated = list.filter((r) => r.when);
    const box = $("r-time");
    if (!dated.length) { box.innerHTML = `<p class="empty">No dated requests in this period.</p>`; return; }
    let min = Infinity; for (const r of dated) if (r.when < min) min = r.when;
    const start = periodStart() ?? min;
    const months = [];
    const now = new Date();
    for (let d = new Date(new Date(start).getFullYear(), new Date(start).getMonth(), 1); d <= now; d.setMonth(d.getMonth() + 1)) months.push(monthKey(d.getTime()));
    const by = new Map(months.map((m) => [m, { dudl: 0, other: 0 }]));
    for (const r of dated) { const b = by.get(r.month); if (b) b[r.isDudl ? "dudl" : "other"]++; }
    let max = 1; for (const b of by.values()) if (b.dudl + b.other > max) max = b.dudl + b.other;
    const every = Math.ceil(months.length / 12);
    box.innerHTML = months.map((m, i) => {
      const b = by.get(m), n = b.dudl + b.other, active = monthFilter === m, dim = monthFilter && !active ? ' style="opacity:.35"' : "";
      return `<div class="day click${active ? " today" : ""}" data-month="${m}" title="${monthLabel(m)}: ${n} request${n === 1 ? "" : "s"} (${b.dudl} DU/DL)">` +
        (b.other ? `<div class="seg other"${dim} data-h="${(b.other / max) * 100}"></div>` : "") +
        (b.dudl ? `<div class="seg dudl"${dim} data-h="${(b.dudl / max) * 100}"></div>` : "") +
        `<span class="val">${n || ""}</span>` +
        (i % every === 0 || i === months.length - 1 ? `<span class="lbl">${monthLabel(m)}</span>` : "") + `</div>`;
    }).join("");
    box.querySelectorAll(".seg").forEach((s) => { s.style.height = `${s.dataset.h}%`; });
  }

  function renderKpis(list) {
    const total = list.length;
    $("r-total").textContent = total.toLocaleString();
    $("r-total-meta").textContent = `${new Set(list.map((r) => r.account).filter(Boolean)).size.toLocaleString()} accounts · ${$("r-period").selectedOptions[0].textContent.toLowerCase()}`;
    const dudl = list.filter((r) => r.isDudl).length;
    $("r-dudl").textContent = dudl.toLocaleString();
    $("r-dudl-meta").textContent = total ? `${Math.round((100 * dudl) / total)}% of requests` : "–";
    const acks = list.map((r) => r.ackH).filter((h) => h != null);
    $("r-ack").textContent = dur(median(acks));
    $("r-ack-meta").textContent = acks.length ? `median · ${acks.filter((h) => h <= 1).length} of ${acks.length} within 1 hour` : "no acknowledged requests";
    const noack = list.filter((r) => r.when && !r.ackAt).length;
    $("r-noack").textContent = noack.toLocaleString();
    $("r-noack-meta").textContent = "received, no acknowledged date";
  }

  function detailHtml(r) {
    const block = (label, v, pre) => (v ? `<div class="sre-field"><h4>${label}</h4><div class="${pre ? "pre" : ""}">${esc(v)}</div></div>` : "");
    return `<div class="sre-detail">
      <div class="sre-facts">
        ${r.age ? `<span><b>Case age</b> ${esc(r.age)}</span>` : ""}
        ${r.kb ? `<span><b>KB/JIRA</b> ${esc(r.kb)}</span>` : ""}
        ${r.ackAt ? `<span><b>Acknowledged</b> ${esc(r.ack)}</span>` : ""}
        ${r.errors ? `<span class="warn-text">${r.errors} cell${r.errors > 1 ? "s" : ""} show an error (#ERROR!) in the sheet</span>` : ""}
      </div>
      ${block("Issue summary", r.issue, true)}
      ${block("Expectation from STL", r.expect, true)}
      ${block("Summary of troubleshooting", r.trouble, true)}
      ${block("Basic environment details", r.env, true)}
    </div>`;
  }

  function renderTable(list) {
    const q = $("r-filter").value.trim().toLowerCase();
    let shown = list.filter(matchField).filter(matchMonth);
    if (q) shown = shown.filter((r) => [r.case, r.account, r.component, r.issue, r.owner, r.region, r.kb, r.expect, r.trouble, r.env].join(" ").toLowerCase().includes(q));
    const col = COLS.find(([k]) => k === sort.key) || COLS[0];
    shown = [...shown].sort((a, b) => {
      const x = col[2](a), y = col[2](b);
      return (typeof x === "string" ? x.localeCompare(y) : x - y) * sort.dir || b._i - a._i;
    });
    $("r-count").textContent = `· ${shown.length.toLocaleString()}`;
    $("r-thead").innerHTML = COLS.map(([k, label]) =>
      `<th class="sortable${k === sort.key ? " sorted" : ""}${k === "ackH" ? " num" : ""}" data-sort="${k}">${label}<span class="arrow">${k === sort.key ? (sort.dir > 0 ? "▲" : "▼") : ""}</span></th>`).join("");
    const fmt = (t) => (t ? new Date(t).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "2-digit" }) : "–");
    $("r-table").innerHTML = shown.slice(0, MAX_ROWS).map((r) => {
      const open = openRows.has(r._i);
      return `<tr class="sre-row click${open ? " open" : ""}" data-i="${r._i}">
        <td class="nowrap">${fmt(r.when)}</td>
        <td class="nowrap">${esc(r.case) || "–"}</td>
        <td>${esc(r.account) || "–"}</td>
        <td>${r.isDudl ? `<span class="pill u1">DU/DL</span>` : `<span class="meta">${esc(r.dudl) || "–"}</span>`}</td>
        <td>${esc(r.component) || "–"}</td>
        <td class="clip"><div class="clamp">${esc(r.issue) || '<span class="meta">—</span>'}</div></td>
        <td class="nowrap">${esc(r.owner) || '<span class="meta">—</span>'}</td>
        <td class="num">${r.ackH != null ? dur(r.ackH) : r.when ? '<span class="warn-text">not yet</span>' : "–"}</td>
        <td class="nowrap">${esc(r.region) || "–"}</td></tr>` +
        (open ? `<tr class="sre-open"><td colspan="${COLS.length}">${detailHtml(r)}</td></tr>` : "");
    }).join("") || `<tr><td colspan="${COLS.length}" class="empty">No matching requests.</td></tr>`;
    $("r-more").textContent = shown.length > MAX_ROWS ? `Showing ${MAX_ROWS} of ${shown.length.toLocaleString()}. Use search or click a chart to narrow down.` : "";
  }

  function renderChip() {
    const chip = $("r-chip");
    const parts = [fieldFilter && fieldFilter.value, monthFilter && monthLabel(monthFilter)].filter(Boolean);
    chip.hidden = !parts.length;
    chip.innerHTML = `<span>${esc(parts.join(" · "))}</span><button aria-label="Clear filter" title="Clear filter">×</button>`;
    chip.querySelector("button").onclick = () => { fieldFilter = null; monthFilter = null; render(); };
  }

  function render() {
    if (!loaded) return;
    store.set("period", $("r-period").value);
    const list = inPeriod();
    const scoped = list.filter(matchField).filter(matchMonth);
    renderKpis(scoped);
    renderTime(list.filter(matchField));
    // the chart that was clicked keeps showing all its values, so you can switch between them
    const byMonth = list.filter(matchMonth);
    const base = (role) => (fieldFilter && fieldFilter.role === role ? byMonth : scoped);
    hbars($("r-account"), "account", countBy(base("account"), "account"));
    hbars($("r-component"), "component", countBy(base("component"), "component"));
    hbars($("r-owner"), "owner", countBy(base("owner"), "owner"));
    hbars($("r-region"), "region", countBy(base("region"), "region"));
    renderChip();
    renderTable(list);
  }

  // ---------- events ----------
  $("r-body").addEventListener("click", (e) => {
    const bar = e.target.closest(".hbar.click");
    if (bar) {
      const { role, value } = bar.dataset;
      fieldFilter = fieldFilter && fieldFilter.role === role && fieldFilter.value === value ? null : { role, value };
      return render();
    }
    const day = e.target.closest(".day[data-month]");
    if (day) { monthFilter = monthFilter === day.dataset.month ? null : day.dataset.month; return render(); }
    const th = e.target.closest("th[data-sort]");
    if (th) {
      const k = th.dataset.sort;
      sort = sort.key === k ? { key: k, dir: -sort.dir } : { key: k, dir: ["received", "ackH", "dudl", "case"].includes(k) ? -1 : 1 };
      store.set("sort", sort);
      return renderTable(inPeriod());
    }
    const tr = e.target.closest("tr.sre-row");
    if (tr && !e.target.closest("a")) {
      const i = +tr.dataset.i;
      if (openRows.has(i)) openRows.delete(i); else openRows.add(i);
      renderTable(inPeriod());
    }
  });
  $("r-filter").addEventListener("input", () => renderTable(inPeriod()));
  $("r-period").value = store.get("period", "12m");
  if (!$("r-period").value) $("r-period").value = "12m";
  $("r-period").addEventListener("change", () => { monthFilter = null; render(); });
  $("r-refresh").addEventListener("click", load);
  load();
  setInterval(load, REFRESH_MS);
})();
