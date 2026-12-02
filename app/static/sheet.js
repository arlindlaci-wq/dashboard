(() => {
  const REFRESH_MS = 10 * 60 * 1000;
  const TIMEOUT_MS = 45 * 1000;
  const MAX_ROWS = 300;
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

  // Which sheet column plays which role, matched on the header text.
  const ROLES = {
    case: /sfdc|case/i,
    submitter: /submitted by/i,
    owner: /request owner/i,
    type: /what are you requesting/i,
    issue: /what is the issue/i,
    urgency: /urgency/i,
    customer: /customer/i,
    date: /timestamp|date|created|time/i,
  };
  const TABLE_COLS = [
    ["date", "Date"], ["case", "Case"], ["submitter", "Submitted by"], ["owner", "Owner"],
    ["type", "Requesting"], ["issue", "Issue"], ["urgency", "Urgency"], ["customer", "Customer"],
  ];

  let cfg = null, data = null, rows = [], hasDates = false;
  let fieldFilter = null; // {role, value, label}
  let dayFilter = null;   // {from: Date, to: Date, label}

  // ---------- loading (JSONP, so the viewer's Google login is used) ----------
  function loadJsonp(url) {
    return new Promise((resolve, reject) => {
      const cb = `__sheet_${Date.now()}`;
      const s = document.createElement("script");
      let done = false;
      const finish = (fn, v) => {
        if (done) return; done = true;
        clearTimeout(timer); delete window[cb]; s.remove(); fn(v);
      };
      const timer = setTimeout(() => finish(reject, new Error("timeout")), TIMEOUT_MS);
      // The script may send the data as a JSON string: JSON.parse is far faster than evaluating a huge JS literal
      window[cb] = (d) => {
        if (typeof d === "string") { try { d = JSON.parse(d); } catch (e) { return finish(reject, new Error("Bad data from the sheet")); } }
        finish(resolve, d);
      };
      // If Google answers with a login page instead of data, onload fires but the callback never runs.
      s.onload = () => setTimeout(() => finish(reject, new Error("signin")), 200);
      s.onerror = () => finish(reject, new Error("signin"));
      s.src = `${url}${url.includes("?") ? "&" : "?"}callback=${cb}`;
      document.body.append(s);
    });
  }

  function notice(html, bad) {
    const n = $("s-notice");
    n.innerHTML = html; n.className = `card notice${bad ? " bad" : ""}`; n.hidden = false;
  }

  async function load() {
    const btn = $("s-refresh");
    btn.disabled = true;
    try {
      if (!cfg) cfg = await (await fetch("/api/config", { cache: "no-store" })).json();
      if (cfg.gsheet_link) { $("s-link").href = cfg.gsheet_link; $("s-link").hidden = false; }
      if (!cfg.gsheet_url) {
        $("s-meta").textContent = "not connected";
        notice(`The Google Sheet isn't connected yet. On the VM, set <code>GSHEET_URL</code> in ` +
          `<code>~/dashboard/.env</code> to the Apps Script <code>/exec</code> URL, then run <code>docker compose up -d</code>.`);
        return;
      }
      $("s-meta").textContent = "loading…";
      const d = await loadJsonp(cfg.gsheet_url);
      if (d.error) throw new Error(d.error);
      $("s-notice").hidden = true;
      prepare(d);
      $("s-body").hidden = false;
      render();
    } catch (e) {
      $("s-meta").textContent = "couldn't load";
      if (e.message === "signin" || e.message === "timeout") {
        notice(`<strong>Couldn't load the sheet.</strong> This section needs your browser to be signed in to your ` +
          `<strong>Nutanix Google account</strong>. <a href="${esc(cfg.gsheet_url)}" target="_blank" rel="noopener">Open this link</a>, ` +
          `sign in if asked, then click Refresh. If you're signed in to several Google accounts, try a browser profile with only the Nutanix one.`, true);
      } else {
        notice(`<strong>Couldn't load the sheet:</strong> ${esc(e.message)}`, true);
      }
    } finally {
      btn.disabled = false;
    }
  }

  // ---------- data preparation ----------
  function findColumns(headers) {
    const cols = {};
    for (const [role, re] of Object.entries(ROLES)) {
      const h = headers.find((x) => x && re.test(x) && !Object.values(cols).includes(x) &&
        !(role === "date" && /submitted by/i.test(x)));
      if (h) cols[role] = h;
    }
    return cols;
  }

  // Sheet dates are display strings; figure out day/month order from the data itself.
  function dateParser(values) {
    let dmy = false;
    for (const v of values) {
      const m = /^(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{2,4})/.exec(v);
      if (m && +m[1] > 12) { dmy = true; break; }
      if (m && +m[2] > 12) break;
    }
    return (v) => {
      if (!v) return null;
      let m = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{1,2}):(\d{2}))?/.exec(v);
      if (m) return new Date(+m[1], m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0));
      m = /^(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{2,4})(?:\s+(\d{1,2}):(\d{2}))?/.exec(v);
      if (m) {
        const [a, b] = dmy ? [m[2], m[1]] : [m[1], m[2]];
        const y = m[3].length === 2 ? 2000 + +m[3] : +m[3];
        return new Date(y, a - 1, +b, +(m[4] || 0), +(m[5] || 0));
      }
      const t = Date.parse(v);
      return isNaN(t) ? null : new Date(t);
    };
  }

  function urgencyLevel(u) {
    const m = /P\s*([1-4])/i.exec(u || "");
    return m ? +m[1] : 0;
  }

  function prepare(d) {
    data = d;
    const cols = findColumns(d.headers || []);
    const parse = cols.date ? dateParser(d.rows.slice(0, 500).map((r) => r[cols.date])) : null;
    rows = d.rows.map((r, i) => {
      const o = { _i: i };
      for (const role of Object.keys(ROLES)) o[role] = String(r[cols[role]] ?? "").trim();
      o.when = parse ? parse(o.date) : null;
      o.level = urgencyLevel(o.urgency);
      o.urgencyLabel = o.level ? `P${o.level}` : (o.urgency || "Not set");
      return o;
    });
    hasDates = rows.filter((r) => r.when).length > rows.length / 2;
    $("s-period").hidden = !hasDates;
    $("s-time-card").hidden = !hasDates;
    if (!hasDates) $("s-period").value = "all";
    $("s-meta").textContent = `${d.rows.length.toLocaleString()} rows in “${d.tab}” · loaded ${new Date().toLocaleTimeString()}`;
    $("s-thead").innerHTML = TABLE_COLS.filter(([role]) => role !== "date" || hasDates)
      .map(([, label]) => `<th>${label}</th>`).join("");
  }

  // ---------- filtering ----------
  function periodStart() {
    const now = new Date(), p = $("s-period").value;
    if (!hasDates || p === "all") return null;
    if (p === "month") return new Date(now.getFullYear(), now.getMonth(), 1);
    if (p === "quarter") return new Date(now.getFullYear(), Math.floor(now.getMonth() / 3) * 3, 1);
    if (p === "year") return new Date(now.getFullYear(), 0, 1);
    return new Date(now.getFullYear(), now.getMonth(), now.getDate() - (+p - 1));
  }

  function inPeriod() {
    const start = periodStart();
    return start ? rows.filter((r) => r.when && r.when >= start) : rows;
  }

  function matchesField(r) {
    if (!fieldFilter) return true;
    const v = fieldFilter.role === "urgency" ? r.urgencyLabel : (r[fieldFilter.role] || "(blank)");
    return v === fieldFilter.value;
  }

  // ---------- rendering ----------
  function countBy(list, key) {
    const m = new Map();
    for (const r of list) { const k = key(r); m.set(k, (m.get(k) || 0) + 1); }
    return [...m.entries()].sort((a, b) => b[1] - a[1]);
  }

  function hbars(el, role, entries, { limit = 10, cls } = {}) {
    const shown = entries.slice(0, limit);
    const max = Math.max(1, ...shown.map(([, n]) => n));
    el.innerHTML = shown.length ? shown.map(([name, n]) => {
      const active = fieldFilter && fieldFilter.role === role && fieldFilter.value === name;
      return `<div class="hbar click${active ? " active" : ""}" data-role="${role}" data-value="${esc(name)}" title="Show only: ${esc(name)}">
        <span class="name">${esc(name)}</span><span class="n">${n}</span>
        <div class="track"><div class="fill ${cls ? cls(name) : ""}" style="width:${(n / max) * 100}%"></div></div></div>`;
    }).join("") + (entries.length > limit ? `<p class="meta">+ ${entries.length - limit} more</p>` : "")
      : `<p class="empty">No data.</p>`;
  }

  function renderTime(list) {
    const box = $("s-time");
    const p = $("s-period").value;
    const byWeek = p === "quarter" || p === "year" || p === "all";
    const dated = list.filter((r) => r.when);
    const now = new Date();
    let start = periodStart();
    if (!start) { // all time: last 26 weeks
      start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 7 * 25);
    }
    const bucketStart = (d) => {
      const x = new Date(d.getFullYear(), d.getMonth(), d.getDate());
      if (byWeek) x.setDate(x.getDate() - ((x.getDay() + 6) % 7)); // Monday
      return x;
    };
    const buckets = [];
    for (let d = bucketStart(start); d <= now; d = new Date(d.getFullYear(), d.getMonth(), d.getDate() + (byWeek ? 7 : 1))) {
      buckets.push({ from: d, to: new Date(d.getFullYear(), d.getMonth(), d.getDate() + (byWeek ? 7 : 1)), n: 0 });
    }
    for (const r of dated) {
      const b = buckets.find((b) => r.when >= b.from && r.when < b.to);
      if (b) b.n++;
    }
    $("s-time-title").textContent = byWeek ? "Requests per week" : "Requests per day";
    const max = Math.max(1, ...buckets.map((b) => b.n));
    const fmt = (d) => d.toLocaleDateString(undefined, { day: "numeric", month: "short" });
    const every = Math.ceil(buckets.length / 8);
    box.innerHTML = "";
    buckets.forEach((b, i) => {
      const col = document.createElement("div");
      const active = dayFilter && +dayFilter.from === +b.from;
      col.className = "day click" + (active ? " today" : "");
      col.title = `${byWeek ? "Week of " : ""}${fmt(b.from)}: ${b.n} request${b.n === 1 ? "" : "s"}`;
      if (b.n) {
        const seg = document.createElement("div");
        seg.className = "seg one"; seg.style.height = `${(b.n / max) * 100}%`;
        if (dayFilter && !active) seg.style.opacity = ".35";
        col.append(seg);
      }
      if (i % every === 0 || i === buckets.length - 1) {
        const lbl = document.createElement("span");
        lbl.className = "lbl"; lbl.textContent = fmt(b.from);
        col.append(lbl);
      }
      col.addEventListener("click", () => {
        dayFilter = active ? null : { from: b.from, to: b.to, label: (byWeek ? "Week of " : "") + fmt(b.from) };
        render();
      });
      box.append(col);
    });
  }

  function renderTable(list) {
    const q = $("s-filter").value.trim().toLowerCase();
    let shown = list.filter(matchesField);
    if (dayFilter) shown = shown.filter((r) => r.when && r.when >= dayFilter.from && r.when < dayFilter.to);
    if (q) shown = shown.filter((r) => Object.values(r).join(" ").toLowerCase().includes(q));
    shown = [...shown].sort((a, b) => (hasDates ? (b.when || 0) - (a.when || 0) : 0) || b._i - a._i);
    $("s-count").textContent = `· ${shown.length.toLocaleString()}`;
    const fmt = (d) => d ? d.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "2-digit" }) : "–";
    $("s-table").innerHTML = shown.slice(0, MAX_ROWS).map((r) => `<tr>
      ${hasDates ? `<td class="nowrap">${fmt(r.when)}</td>` : ""}
      <td class="nowrap">${esc(r.case)}</td>
      <td class="nowrap">${esc(r.submitter)}</td>
      <td class="nowrap">${esc(r.owner) || '<span class="meta">—</span>'}</td>
      <td>${esc(r.type)}</td>
      <td class="clip">${esc(r.issue)}</td>
      <td><span class="pill u${r.level || 4}">${esc(r.urgencyLabel)}</span></td>
      <td>${esc(r.customer)}</td></tr>`).join("") ||
      `<tr><td colspan="8" class="empty">No matching requests.</td></tr>`;
    $("s-more").textContent = shown.length > MAX_ROWS
      ? `Showing the newest ${MAX_ROWS} of ${shown.length.toLocaleString()}. Use search or click a chart to narrow down.` : "";
  }

  function renderChip() {
    const chip = $("s-chip");
    const parts = [fieldFilter && fieldFilter.value, dayFilter && dayFilter.label].filter(Boolean);
    chip.hidden = !parts.length;
    chip.innerHTML = `<span>${esc(parts.join(" · "))}</span><button aria-label="Clear filter" title="Clear filter">×</button>`;
    chip.querySelector("button").onclick = () => { fieldFilter = null; dayFilter = null; render(); };
  }

  function render() {
    if (!data) return;
    const list = inPeriod();
    // KPIs and charts reflect the period plus any clicked filter
    let scoped = list.filter(matchesField);
    if (dayFilter) scoped = scoped.filter((r) => r.when && r.when >= dayFilter.from && r.when < dayFilter.to);

    const total = scoped.length;
    const pct = (n) => (total ? `${Math.round((100 * n) / total)}% of requests` : "–");
    $("s-total").textContent = total.toLocaleString();
    $("s-total-meta").textContent = hasDates ? $("s-period").selectedOptions[0].textContent.toLowerCase() : "all rows in the sheet";
    $("s-customers").textContent = new Set(scoped.map((r) => r.customer).filter(Boolean)).size.toLocaleString();
    const p1 = scoped.filter((r) => r.level === 1).length;
    $("s-p1").textContent = p1; $("s-p1-meta").textContent = pct(p1);
    const noOwner = scoped.filter((r) => !r.owner).length;
    $("s-noowner").textContent = noOwner; $("s-noowner-meta").textContent = pct(noOwner);

    if (hasDates) renderTime(list.filter(matchesField));
    const blank = (v) => v || "(blank)";
    // The chart that was clicked keeps showing all its values, so you can switch between them.
    const unclicked = dayFilter ? list.filter((r) => r.when && r.when >= dayFilter.from && r.when < dayFilter.to) : list;
    const base = (role) => (fieldFilter && fieldFilter.role === role ? unclicked : scoped);
    hbars($("s-type"), "type", countBy(base("type"), (r) => blank(r.type)), { limit: 8 });
    hbars($("s-urgency"), "urgency", countBy(base("urgency"), (r) => r.urgencyLabel).sort((a, b) => a[0].localeCompare(b[0])),
      { cls: (name) => `u${urgencyLevel(name) || 4}` });
    hbars($("s-owner"), "owner", countBy(base("owner"), (r) => blank(r.owner)));
    hbars($("s-submitter"), "submitter", countBy(base("submitter"), (r) => blank(r.submitter)));
    hbars($("s-customer"), "customer", countBy(base("customer"), (r) => blank(r.customer)));
    renderChip();
    renderTable(list);
  }

  // ---------- events ----------
  document.addEventListener("click", (e) => {
    const bar = e.target.closest(".hbar.click");
    if (!bar || !$("s-body").contains(bar)) return;
    const { role, value } = bar.dataset;
    const same = fieldFilter && fieldFilter.role === role && fieldFilter.value === value;
    fieldFilter = same ? null : { role, value };
    render();
  });
  $("s-filter").addEventListener("input", () => renderTable(inPeriod()));
  $("s-period").addEventListener("change", () => { dayFilter = null; render(); });
  $("s-refresh").addEventListener("click", load);
  load();
  setInterval(load, REFRESH_MS);
})();
