(() => {
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const DAY = 864e5;
  const SIGNALS = ["esc", "p1", "aged", "low"];
  const DEFAULT_W = { esc: 3, p1: 2, aged: 1, low: 2 };
  const MAX_ROWS = 150;

  const store = {
    get(k, d) { try { const v = localStorage.getItem(`heat.${k}`); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
    set(k, v) { try { localStorage.setItem(`heat.${k}`, JSON.stringify(v)); } catch (e) {} },
  };

  let cfg = null;
  let DB = null;        // parsed data
  let view = null;      // last computed result
  let weights = { ...DEFAULT_W, ...store.get("weights", {}) };

  // ---------------- loading ----------------
  function loadJsonp(url) {
    return new Promise((resolve, reject) => {
      const cb = `__heat_${Date.now()}`;
      const s = document.createElement("script");
      let done = false;
      const finish = (fn, v) => { if (done) return; done = true; clearTimeout(t); delete window[cb]; s.remove(); fn(v); };
      const t = setTimeout(() => finish(reject, new Error("timeout")), 90000);
      // The script may send the data as a JSON string: JSON.parse is far faster than evaluating a huge JS literal
      window[cb] = (d) => {
        if (typeof d === "string") { try { d = JSON.parse(d); } catch (e) { return finish(reject, new Error("Bad data from the sheet")); } }
        finish(resolve, d);
      };
      s.onload = () => setTimeout(() => finish(reject, new Error("signin")), 300);
      s.onerror = () => finish(reject, new Error("signin"));
      s.src = `${url}${url.includes("?") ? "&" : "?"}callback=${cb}`;
      document.body.append(s);
    });
  }

  function notice(html, bad) {
    const n = $("h-notice");
    n.innerHTML = html; n.className = `card notice${bad ? " bad" : ""}`; n.hidden = false;
  }

  async function load() {
    const btn = $("h-refresh");
    btn.disabled = true;
    $("h-meta").textContent = "Loading data from Google Sheets…";
    try {
      if (!cfg) cfg = await (await fetch("/api/config", { cache: "no-store" })).json();
      if (cfg.heat_gsheet_link) { $("h-link").href = cfg.heat_gsheet_link; $("h-link").hidden = false; }
      if (!cfg.heat_gsheet_url) {
        $("h-meta").textContent = "Not connected";
        notice(`The data sheet isn't connected yet. On the VM, set <code>HEAT_GSHEET_URL</code> in <code>~/dashboard/.env</code> ` +
          `to the Apps Script <code>/exec</code> URL, then run <code>docker compose up -d</code>.`);
        return;
      }
      const d = await loadJsonp(cfg.heat_gsheet_url);
      if (d.error) throw new Error(d.error);
      DB = parse(d);
      $("h-notice").hidden = true;
      fillRegions();
      $("h-body").hidden = false;
      $("h-meta").textContent =
        `${DB.esc.length.toLocaleString()} escalation events · ${DB.cases.length.toLocaleString()} cases · ` +
        `${DB.surveys.length.toLocaleString()} surveys · data up to ${fmtDate(DB.maxDate)} · loaded ${new Date().toLocaleTimeString()}`;
      if (DB.warnings.length) notice(DB.warnings.map(esc).join("<br>"));
      recompute();
    } catch (e) {
      $("h-meta").textContent = "Couldn't load";
      if (e.message === "signin" || e.message === "timeout") {
        notice(`<strong>Couldn't load the sheet.</strong> Your browser needs to be signed in to your <strong>Nutanix Google account</strong>. ` +
          `<a href="${esc(cfg.heat_gsheet_url)}" target="_blank" rel="noopener">Open this link</a>, sign in if asked, then click Refresh.`, true);
      } else {
        notice(`<strong>Couldn't load the sheet:</strong> ${esc(e.message)}`, true);
      }
    } finally {
      btn.disabled = false;
    }
  }

  // ---------------- parsing ----------------
  function col(headers, re, exclude) {
    const i = headers.findIndex((h) => re.test(h || "") && !(exclude && exclude.test(h)));
    return i;
  }

  function dateParser(samples) {
    let dmy = false;
    for (const v of samples) {
      const m = /^(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{4})/.exec(v || "");
      if (m && +m[1] > 12) { dmy = true; break; }
      if (m && +m[2] > 12) break;
    }
    return (v) => {
      if (!v) return null;
      let m = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{1,2}):(\d{2}))?/.exec(v);
      if (m) return new Date(+m[1], m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0)).getTime();
      m = /^(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{4})(?:\s+(\d{1,2}):(\d{2})(?::\d{2})?\s*([AaPp][Mm])?)?/.exec(v);
      if (!m) { const t = Date.parse(v); return isNaN(t) ? null : t; }
      const [mo, da] = dmy ? [m[2], m[1]] : [m[1], m[2]];
      let h = +(m[4] || 0);
      if (m[6]) { const pm = /p/i.test(m[6]); if (h === 12) h = pm ? 12 : 0; else if (pm) h += 12; }
      return new Date(+m[3], mo - 1, +da, h, +(m[5] || 0)).getTime();
    };
  }

  const num = (v) => { const n = parseFloat(String(v ?? "").replace(/,/g, "")); return isNaN(n) ? null : n; };
  const keyOf = (name) => String(name || "").toLowerCase().replace(/[\s.,]+/g, " ").trim();

  function parse(d) {
    const T = d.tabs || {};
    const warnings = [];
    const need = (tab, label) => { if (!T[tab] || !T[tab].headers) throw new Error(`Tab “${label}” missing in the sheet data`); return T[tab]; };
    const E = need("escalations", "Escalations Events"), C = need("cases", "Initial Priority"), S = need("surveys", "Surveys");
    const names = new Map();     // key -> display name
    const acctRegion = new Map(); // key -> region
    const subRegion = new Map();  // subregion -> region
    const nameOf = (raw) => {
      const k = keyOf(raw);
      if (k && !names.has(k)) names.set(k, String(raw).trim());
      return k;
    };

    // Escalations
    const eh = E.headers;
    const ei = {
      case: col(eh, /case number/i), when: col(eh, /eventtime|event time/i), created: col(eh, /created date/i),
      acct: col(eh, /account name/i), region: col(eh, /account region/i), sub: col(eh, /subregion/i),
      owner: col(eh, /^case owner$/i), ownerRegion: col(eh, /owner region/i),
    };
    if (ei.acct < 0) throw new Error("Escalations tab: no “Account Name” column");
    const ep = dateParser(E.rows.slice(0, 300).map((r) => r[ei.when >= 0 ? ei.when : ei.created]));
    const esc = [];
    for (const r of E.rows) {
      const acct = nameOf(r[ei.acct]); if (!acct) continue;
      const t = ep(r[ei.when >= 0 ? ei.when : ei.created]) ?? ep(r[ei.created]);
      if (t == null) continue;
      const region = (r[ei.region] || "").trim(), sub = (r[ei.sub] || "").trim();
      if (region) { acctRegion.set(acct, region); if (sub && sub !== "0") subRegion.set(sub, region); }
      esc.push({ acct, t, case: r[ei.case] || "", owner: r[ei.owner] || "", sub });
    }

    // Surveys
    const sh = S.headers;
    const si = {
      case: col(sh, /case number/i), survey: col(sh, /survey number/i), acct: col(sh, /account name/i),
      region: col(sh, /account region/i), comment: col(sh, /comment/i), when: col(sh, /opened|date/i),
      csat: col(sh, /customer satis/i),
    };
    const scoreCols = sh.map((h, i) => (/likelihood|nps|overall|satisf|score/i.test(h || "") ? i : -1)).filter((i) => i >= 0);
    if (!scoreCols.length) warnings.push("Surveys tab: no score columns found, so low surveys can't be counted.");
    const sp = dateParser(S.rows.slice(0, 300).map((r) => r[si.when]));
    const surveys = [];
    for (const r of S.rows) {
      const acct = nameOf(r[si.acct]); if (!acct) continue;
      const t = sp(r[si.when]); if (t == null) continue;
      const scores = scoreCols.map((i) => [sh[i], num(r[i])]).filter(([, v]) => v != null);
      if (!scores.length) continue;
      const region = (r[si.region] || "").trim();
      if (region && !acctRegion.has(acct)) acctRegion.set(acct, region);
      surveys.push({
        acct, t, case: r[si.case] || "", survey: r[si.survey] || "",
        min: Math.min(...scores.map(([, v]) => v)), scores,
        csat: si.csat >= 0 ? num(r[si.csat]) : null, comment: si.comment >= 0 ? r[si.comment] : "",
      });
    }

    // Cases
    const ch = C.headers;
    const ci = {
      acct: col(ch, /account name/i), opened: col(ch, /opened|created/i), age: col(ch, /^age/i),
      prio: col(ch, /priority/i), sub: col(ch, /subregion/i), case: col(ch, /case number/i),
    };
    if (ci.acct < 0) throw new Error("Initial Priority tab: no “Account Name” column");
    if (ci.age < 0) warnings.push("Initial Priority tab: no “Age” column, so aged cases can't be counted.");
    const cp = dateParser(C.rows.slice(0, 300).map((r) => r[ci.opened]));
    const cases = [];
    for (const r of C.rows) {
      const acct = nameOf(r[ci.acct]); if (!acct) continue;
      const t = cp(r[ci.opened]); if (t == null) continue;
      const pm = /P\s*([1-4])/i.exec(r[ci.prio] || "");
      cases.push({
        acct, t, case: r[ci.case] || "", prio: pm ? +pm[1] : 0, prioText: r[ci.prio] || "",
        ageH: ci.age >= 0 ? num(r[ci.age]) : null, sub: (r[ci.sub] || "").trim(),
      });
    }
    // Region for accounts only seen in cases: derive from their subregion
    for (const c of cases) {
      if (!acctRegion.has(c.acct) && subRegion.has(c.sub)) acctRegion.set(c.acct, subRegion.get(c.sub));
    }
    const escalatedCases = new Set(esc.map((e) => String(e.case)));
    // plain loop: Math.max(...bigArray) overflows the call stack on large sheets
    let maxDate = -Infinity, minDate = Infinity;
    for (const list of [esc, cases, surveys]) for (const x of list) {
      if (x.t > maxDate) maxDate = x.t;
      if (x.t < minDate) minDate = x.t;
    }
    if (!isFinite(maxDate)) throw new Error("No rows with a readable date in any tab");
    return { esc, cases, surveys, names, acctRegion, escalatedCases, maxDate, minDate, warnings };
  }

  // ---------------- scoring ----------------
  function settings() {
    return {
      period: $("h-period").value,
      region: $("h-region").value,
      agedH: Math.max(1, +$("h-aged").value || 30) * 24,
      low: +$("h-low").value,
      mode: $("h-mode").value,
    };
  }

  function range(period, shift = 0) {
    const end = new Date(DB.maxDate); end.setHours(23, 59, 59, 999);
    if (period === "all") return { from: DB.minDate, to: end.getTime() };
    const len = +period * DAY;
    const to = end.getTime() - shift * len;
    return { from: to - len, to };
  }

  function aggregate({ from, to }, st) {
    const inR = (x) => x.t >= from && x.t <= to && (!st.region || (DB.acctRegion.get(x.acct) || "Unknown") === st.region);
    const A = new Map();
    const get = (k) => {
      if (!A.has(k)) A.set(k, { key: k, escCases: new Set(), escEvents: 0, p1: 0, aged: 0, low: 0, cases: 0, surveys: 0, csatSum: 0, csatN: 0 });
      return A.get(k);
    };
    for (const e of DB.esc) if (inR(e)) { const a = get(e.acct); a.escEvents++; a.escCases.add(String(e.case)); }
    for (const c of DB.cases) if (inR(c)) {
      const a = get(c.acct); a.cases++;
      if (c.prio === 1) a.p1++;
      if (c.ageH != null && c.ageH >= st.agedH) a.aged++;
    }
    for (const s of DB.surveys) if (inR(s)) {
      const a = get(s.acct); a.surveys++;
      if (s.min <= st.low) a.low++;
      if (s.csat != null) { a.csatSum += s.csat; a.csatN++; }
    }
    const list = [...A.values()];
    for (const a of list) a.esc = a.escCases.size;

    // Raw value per signal: a count, or a rate (smoothed so 1 bad case out of 2 doesn't top the list)
    const raw = (a, s) => {
      if (st.mode !== "rate") return a[s];
      return s === "low" ? a.low / (a.surveys + 3) : a[s] / (a.cases + 5);
    };
    // Scale each signal 0..1 on a log scale against the 99th percentile of customers that have it
    const caps = {};
    for (const s of SIGNALS) {
      const vals = list.map((a) => raw(a, s)).filter((v) => v > 0).sort((x, y) => x - y);
      caps[s] = vals.length ? vals[Math.floor((vals.length - 1) * 0.99)] : 1;
    }
    const scale = (v, cap) => (v <= 0 ? 0 : Math.min(1, st.mode === "rate" ? v / cap : Math.log1p(v) / Math.log1p(cap)));
    const wsum = SIGNALS.reduce((t, s) => t + (+weights[s] || 0), 0) || 1;
    for (const a of list) {
      a.parts = Object.fromEntries(SIGNALS.map((s) => [s, scale(raw(a, s), caps[s])]));
      a.heat = Math.round((100 * SIGNALS.reduce((t, s) => t + (+weights[s] || 0) * a.parts[s], 0)) / wsum);
      a.csat = a.csatN ? a.csatSum / a.csatN : null;
    }
    const totals = Object.fromEntries(SIGNALS.map((s) => [s, list.reduce((t, a) => t + a[s], 0)]));
    totals.cases = list.reduce((t, a) => t + a.cases, 0);
    return { list, map: A, caps, totals };
  }

  function recompute() {
    if (!DB) return;
    const st = settings();
    store.set("settings", { mode: st.mode, period: st.period, aged: $("h-aged").value, low: $("h-low").value, region: st.region });
    const cur = aggregate(range(st.period), st);
    const prev = st.period === "all" ? null : aggregate(range(st.period, 1), st);
    for (const a of cur.list) {
      const p = prev && prev.map.get(a.key);
      a.prevHeat = prev ? (p ? p.heat : 0) : null;
    }
    cur.list.sort((x, y) => y.heat - x.heat || y.esc - x.esc || y.p1 - x.p1);
    cur.list.forEach((a, i) => { a.rank = i + 1; });
    view = { st, cur, prev };
    renderKpis(); renderTable(); renderMovers(); renderRegions();
  }

  // ---------------- rendering ----------------
  const fmtDate = (t) => new Date(t).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
  const fmtShort = (t) => new Date(t).toLocaleDateString(undefined, { day: "numeric", month: "short" });

  function heatColor(h) {
    return `color-mix(in srgb, var(--sig-esc) ${Math.round(h)}%, var(--sig-low))`;
  }

  function weekStart(t) {
    const d = new Date(t); d.setHours(0, 0, 0, 0);
    d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
    return d.getTime();
  }

  function weeks({ from, to }) {
    const out = [];
    for (let w = weekStart(from); w <= to; w += 7 * DAY) out.push(w);
    return out;
  }

  function weeklyCounts(r, st, pick) {
    const ws = weeks(r), idx = new Map(ws.map((w, i) => [w, i])), counts = ws.map(() => 0);
    const inRegion = (x) => !st.region || (DB.acctRegion.get(x.acct) || "Unknown") === st.region;
    for (const x of pick()) {
      if (x.t < r.from || x.t > r.to || !inRegion(x)) continue;
      const i = idx.get(weekStart(x.t)); if (i != null) counts[i]++;
    }
    return { ws, counts };
  }

  function spark(el, counts) {
    const max = Math.max(1, ...counts);
    el.innerHTML = counts.map((n) => `<i style="height:${(n / max) * 100}%" title="${n}"></i>`).join("");
  }

  function renderKpis() {
    const { st, cur, prev } = view;
    const r = range(st.period);
    const label = { esc: "distinct cases", p1: "opened as P1", aged: `open ≥ ${$("h-aged").value} days`, low: `scored ≤ ${st.low}` };
    for (const s of SIGNALS) {
      $(`k-${s}`).textContent = cur.totals[s].toLocaleString();
      let d = label[s];
      if (s === "esc") d = `${cur.list.reduce((t, a) => t + a.escEvents, 0).toLocaleString()} events · ${cur.list.filter((a) => a.esc).length} customers`;
      if (s === "p1") d += ` · ${cur.totals.cases ? Math.round((100 * cur.totals.p1) / cur.totals.cases) : 0}% of ${cur.totals.cases.toLocaleString()}`;
      if (prev) {
        const diff = cur.totals[s] - prev.totals[s];
        const pct = prev.totals[s] ? Math.round((100 * diff) / prev.totals[s]) : null;
        d += ` · <span class="${diff > 0 ? "delta-up" : diff < 0 ? "delta-down" : ""}">${diff > 0 ? "▲" : diff < 0 ? "▼" : ""} ${pct == null ? "new" : Math.abs(pct) + "%"}</span>`;
      }
      $(`k-${s}-d`).innerHTML = d;
    }
    const agedH = st.agedH, low = st.low;
    spark($("sp-esc"), weeklyCounts(r, st, () => DB.esc).counts);
    spark($("sp-p1"), weeklyCounts(r, st, () => DB.cases.filter((c) => c.prio === 1)).counts);
    spark($("sp-aged"), weeklyCounts(r, st, () => DB.cases.filter((c) => c.ageH != null && c.ageH >= agedH)).counts);
    spark($("sp-low"), weeklyCounts(r, st, () => DB.surveys.filter((s) => s.min <= low)).counts);
  }

  function cell(a, s) {
    const v = a[s], pct = Math.round(a.parts[s] * 45);
    const style = v ? `background: color-mix(in srgb, var(--sig-${s}) ${pct}%, transparent)` : "";
    const rate = s === "low" ? (a.surveys ? ` · ${Math.round((100 * a.low) / a.surveys)}% of ${a.surveys} surveys` : "")
      : (a.cases ? ` · ${Math.round((100 * v) / a.cases)}% of ${a.cases} cases` : "");
    const title = ` title="${s === "esc" ? `${a.esc} cases, ${a.escEvents} events` : v}${rate}"`;
    return `<td class="cell${v ? "" : " zero"}" style="${style}"${title}>${v || "·"}</td>`;
  }

  function trend(a) {
    if (a.prevHeat == null) return "–";
    const d = a.heat - a.prevHeat;
    if (Math.abs(d) < 3) return `<span class="meta">=</span>`;
    return d > 0 ? `<span class="trend-up">▲ ${d}</span>` : `<span class="trend-down">▼ ${-d}</span>`;
  }

  function renderTable() {
    const q = keyOf($("h-search").value);
    const rows = view.cur.list.filter((a) => a.heat > 0 && (!q || a.key.includes(q)));
    $("h-count").textContent = `· ${rows.length.toLocaleString()} with signals`;
    $("h-table").innerHTML = rows.slice(0, MAX_ROWS).map((a) => `
      <tr data-key="${esc(a.key)}">
        <td class="num meta">${a.rank}</td>
        <td class="name" title="${esc(DB.names.get(a.key))}">${esc(DB.names.get(a.key))}${a.prevHeat === 0 && a.heat >= 40 ? '<span class="tag">new</span>' : ""}</td>
        <td class="nowrap">${esc(DB.acctRegion.get(a.key) || "Unknown")}</td>
        <td><div class="heatbar"><div class="track"><div class="fill" style="width:${a.heat}%;background:${heatColor(a.heat)}"></div></div><b>${a.heat}</b></div></td>
        ${SIGNALS.map((s) => cell(a, s)).join("")}
        <td class="num">${a.cases || "·"}</td>
        <td class="num">${a.csat == null ? "–" : a.csat.toFixed(1)}</td>
        <td class="num">${trend(a)}</td>
      </tr>`).join("") || `<tr><td colspan="11" class="empty">No customers match.</td></tr>`;
    $("h-more").textContent = rows.length > MAX_ROWS ? `Showing the top ${MAX_ROWS}. Use “Find customer” to look up others.` : "";
  }

  function renderMovers() {
    const box = $("h-movers");
    if (!view.prev) { box.innerHTML = `<p class="empty">Pick “Last 30 days” or “Last 90 days” to compare with the previous period.</p>`; $("mv-sub").textContent = ""; return; }
    $("mv-sub").textContent = `Biggest heat increase vs. the previous ${view.st.period} days`;
    const movers = view.cur.list.filter((a) => a.heat - a.prevHeat > 0).sort((x, y) => (y.heat - y.prevHeat) - (x.heat - x.prevHeat)).slice(0, 10);
    box.innerHTML = movers.map((a) => `
      <div class="mover" data-key="${esc(a.key)}"><span class="name">${esc(DB.names.get(a.key))}</span>
      <span class="from">${a.prevHeat} → <b style="color:${heatColor(a.heat)}">${a.heat}</b></span><span class="trend-up">▲ ${a.heat - a.prevHeat}</span></div>`).join("")
      || `<p class="empty">No customer heated up.</p>`;
  }

  function renderRegions() {
    const by = new Map();
    for (const a of view.cur.list) {
      const r = DB.acctRegion.get(a.key) || "Unknown";
      if (!by.has(r)) by.set(r, { hot: 0, warm: 0 });
      if (a.heat >= 50) by.get(r).hot++; else if (a.heat >= 25) by.get(r).warm++;
    }
    const entries = [...by.entries()].sort((x, y) => y[1].hot - x[1].hot || y[1].warm - x[1].warm);
    const max = Math.max(1, ...entries.map(([, v]) => v.hot + v.warm));
    $("h-regions").innerHTML = `<p class="meta">Customers with heat ≥ 50 (hot) and 25–49 (warm)</p>` + entries.map(([r, v]) => `
      <div class="hbar"><span class="name">${esc(r)}</span><span class="n">${v.hot} hot · ${v.warm} warm</span>
      <div class="track" style="display:flex"><div style="width:${(v.hot / max) * 100}%;background:var(--sig-esc)"></div><div style="width:${(v.warm / max) * 100}%;background:var(--sig-low)"></div></div></div>`).join("");
    document.querySelectorAll("#h-regions .hbar").forEach((el) => { el.style.gridTemplateColumns = "minmax(0,1fr) auto"; });
  }

  // ---------------- customer drawer ----------------
  function openCustomer(key) {
    const a = view.cur.map.get(key); if (!a) return;
    const { st } = view, r = range(st.period);
    const inR = (x) => x.acct === key && x.t >= r.from && x.t <= r.to;
    $("d-name").textContent = DB.names.get(key);
    $("d-sub").textContent = `${DB.acctRegion.get(key) || "Unknown region"} · ${fmtDate(r.from)} – ${fmtDate(Math.min(r.to, DB.maxDate))}`;
    const k = (label, v, s) => `<div class="card"><h2>${s ? `<span class="sig ${s}"></span>` : ""}${label}</h2><div class="value">${v}</div></div>`;
    $("d-kpis").innerHTML = k("Heat", `<span style="color:${heatColor(a.heat)}">${a.heat}</span>`) + k("Escalated", a.esc, "esc") +
      k("P1", a.p1, "p1") + k("Aged", a.aged, "aged") + k("Low surveys", a.low, "low") + k("Cases", a.cases) +
      k("Avg CSAT", a.csat == null ? "–" : a.csat.toFixed(1));

    const items = [];
    const seenEsc = new Map();
    for (const e of DB.esc) if (inR(e)) {
      if (seenEsc.has(e.case)) { seenEsc.get(e.case).n++; continue; }
      const it = { t: e.t, kind: "esc", n: 1, case: e.case, owner: e.owner };
      seenEsc.set(e.case, it); items.push(it);
    }
    for (const c of DB.cases) if (inR(c)) {
      const aged = c.ageH != null && c.ageH >= st.agedH;
      if (c.prio === 1) items.push({ t: c.t, kind: "p1", c, aged });
      else if (aged) items.push({ t: c.t, kind: "aged", c });
    }
    for (const s of DB.surveys) if (inR(s) && s.min <= st.low) items.push({ t: s.t, kind: "low", s });
    items.sort((x, y) => y.t - x.t);

    // weekly stacked bars
    const ws = weeks(r), idx = new Map(ws.map((w, i) => [w, i]));
    const buckets = ws.map(() => ({ esc: 0, p1: 0, aged: 0, low: 0 }));
    for (const it of items) { const i = idx.get(weekStart(it.t)); if (i != null) buckets[i][it.kind]++; }
    const max = Math.max(1, ...buckets.map((b) => b.esc + b.p1 + b.aged + b.low));
    $("d-weeks").innerHTML = buckets.map((b, i) => `<div class="day" title="Week of ${fmtShort(ws[i])}: ${b.esc} esc, ${b.p1} P1, ${b.aged} aged, ${b.low} low surveys">` +
      SIGNALS.filter((s) => b[s]).map((s) => `<div class="seg ${s}" style="height:${(b[s] / max) * 100}%"></div>`).join("") +
      (i % Math.ceil(ws.length / 6) === 0 ? `<span class="lbl">${fmtShort(ws[i])}</span>` : "") + `</div>`).join("");

    const ageTxt = (h) => (h == null ? "" : h >= 48 ? `${Math.round(h / 24)} days` : `${Math.round(h)} h`);
    $("d-timeline").innerHTML = items.slice(0, 300).map((it) => {
      const when = new Date(it.t).toLocaleString(undefined, { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
      if (it.kind === "esc") return `<li class="esc"><div class="when">${when}</div><div class="what">Escalation · case ${esc(it.case)}${it.n > 1 ? ` (${it.n} events)` : ""}</div><div class="meta">Owner: ${esc(it.owner) || "–"}</div></li>`;
      if (it.kind === "p1") return `<li class="p1"><div class="when">${when}</div><div class="what">${esc(it.c.prioText)} · case ${esc(it.c.case)}${DB.escalatedCases.has(String(it.c.case)) ? " · escalated" : ""}</div><div class="meta">Age ${ageTxt(it.c.ageH)}${it.aged ? " · aged" : ""}</div></li>`;
      if (it.kind === "aged") return `<li class="aged"><div class="when">${when}</div><div class="what">Aged case ${esc(it.c.case)} · ${esc(it.c.prioText)}</div><div class="meta">Age ${ageTxt(it.c.ageH)}</div></li>`;
      return `<li class="low"><div class="when">${when}</div><div class="what">Low survey ${esc(it.s.survey)} · case ${esc(it.s.case)} · lowest ${it.s.min}/10</div>` +
        `<div class="meta">${it.s.scores.map(([h, v]) => `${esc(h)}: ${v}`).join(" · ")}</div>${it.s.comment ? `<div class="comment">“${esc(it.s.comment)}”</div>` : ""}</li>`;
    }).join("") || `<li>No escalations, P1s, aged cases or low surveys in this period.</li>`;

    $("drawer").hidden = false; $("d-bg").hidden = false;
    $("drawer").scrollTop = 0;
  }
  function closeDrawer() { $("drawer").hidden = true; $("d-bg").hidden = true; }

  // ---------------- controls ----------------
  function fillRegions() {
    const sel = $("h-region"), cur = sel.value || store.get("settings", {}).region || "";
    const regions = [...new Set([...DB.acctRegion.values()])].sort();
    sel.innerHTML = `<option value="">All regions</option>` + regions.map((r) => `<option>${esc(r)}</option>`).join("");
    sel.value = regions.includes(cur) ? cur : "";
  }

  function initControls() {
    const s = store.get("settings", {});
    if (s.period) $("h-period").value = s.period;
    if (s.mode) $("h-mode").value = s.mode;
    if (s.aged) $("h-aged").value = s.aged;
    if (s.low != null) $("h-low").value = s.low;
    document.querySelectorAll("[data-w]").forEach((el) => {
      el.value = weights[el.dataset.w];
      el.addEventListener("input", () => { weights[el.dataset.w] = Math.max(0, +el.value || 0); store.set("weights", weights); recompute(); });
    });
    $("h-wreset").addEventListener("click", () => {
      weights = { ...DEFAULT_W }; store.set("weights", weights);
      document.querySelectorAll("[data-w]").forEach((el) => { el.value = weights[el.dataset.w]; });
      recompute();
    });
    ["h-period", "h-region", "h-mode", "h-aged", "h-low"].forEach((id) => $(id).addEventListener("change", recompute));
    $("h-search").addEventListener("input", renderTable);
    $("h-refresh").addEventListener("click", load);
    document.addEventListener("click", (e) => {
      const row = e.target.closest("[data-key]");
      if (row && !$("drawer").contains(row)) openCustomer(row.dataset.key);
    });
    $("d-close").addEventListener("click", closeDrawer);
    $("d-bg").addEventListener("click", closeDrawer);
    document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeDrawer(); });
  }

  initControls();
  load();
})();
