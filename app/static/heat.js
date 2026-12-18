(() => {
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const maxOf = (arr, init = 0) => { let m = init; for (const v of arr) if (v > m) m = v; return m; };
  const store = {
    get(k, d) { try { const v = localStorage.getItem(`heat.${k}`); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
    set(k, v) { try { localStorage.setItem(`heat.${k}`, JSON.stringify(v)); } catch (e) {} },
  };
  const MIN_T = new Date(2000, 0, 1).getTime(), MAX_T = new Date(2100, 0, 1).getTime();
  const DEFAULT_POINTS = { esc: 5, p1: 3, aged: 2, low: 2, lowsev: 1, jTH: 3, jONCALL: 4, jRMESM: 6, jRMERM: 8 };
  // points for one Jira ticket, by its kind (TH, ONCALL, RME (SM), RME (RM), other RME)
  const jiraPoints = (kind) => ({ TH: points.jTH, ONCALL: points.jONCALL, "RME (SM)": points.jRMESM, "RME (RM)": points.jRMERM }[kind]
    ?? (kind.startsWith("RME") ? points.jRMESM : 0));
  let points = { ...DEFAULT_POINTS, ...store.get("points", {}) };
  let cfg = null, DB = null;

  // ---------------- loading ----------------
  function loadJsonp(url) {
    return new Promise((resolve, reject) => {
      const cb = `__heat_${Date.now()}`;
      const s = document.createElement("script");
      let done = false;
      const finish = (fn, v) => { if (done) return; done = true; clearTimeout(t); delete window[cb]; s.remove(); fn(v); };
      const t = setTimeout(() => finish(reject, new Error("timeout")), 180000);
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
    $("h-meta").textContent = "Loading data from Google Sheets… (large sheets can take up to a minute)";
    try {
      if (!cfg) cfg = await (await fetch("/api/config", { cache: "no-store" })).json();
      if (cfg.heat_gsheet_link) { $("h-link").href = cfg.heat_gsheet_link; $("h-link").hidden = false; }
      if (!cfg.heat_gsheet_url) {
        $("h-meta").textContent = "Not connected";
        notice(`The data sheet isn't connected yet. On the server, set <code>HEAT_GSHEET_URL</code> in <code>~/dashboard/.env</code> ` +
          `to the Apps Script <code>/exec</code> URL and restart.`);
        return;
      }
      const jiraReq = fetch("/api/heat/jira", { cache: "no-store" }).then((r) => r.json()).catch((e) => ({ error: e.message }));
      const d = await loadJsonp(cfg.heat_gsheet_url);
      if (d.error) throw new Error(d.error);
      DB = parse(d);
      $("h-meta").textContent = "Loading Jira tickets…";
      addJira(DB, await jiraReq);
      $("h-notice").hidden = true;
      if (DB.warnings.length) notice(DB.warnings.map(esc).join("<br>"));
      fillFilters();
      $("h-meta").textContent =
        `${DB.esc.length.toLocaleString()} escalation events · ${DB.cases.length.toLocaleString()} cases · ` +
        `${DB.surveys.length.toLocaleString()} surveys · ${DB.jira.length.toLocaleString()} Jira tickets · ${monthLabel(DB.months[0])} – ${monthLabel(DB.months[DB.months.length - 1])} · ` +
        `loaded ${new Date().toLocaleTimeString()}`;
      renderAll();
    } catch (e) {
      console.error(e);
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
  const col = (headers, re, not) => headers.findIndex((h) => re.test(h || "") && !(not && not.test(h)));
  const num = (v) => { const n = parseFloat(String(v ?? "").replace(/,/g, "")); return isNaN(n) ? null : n; };
  const keyOf = (name) => String(name || "").toLowerCase().replace(/[\s.,]+/g, " ").trim();
  const clean = (v) => { const s = String(v ?? "").trim(); return s && s !== "0" && s !== "-" ? s : ""; };

  function dateParser(samples) {
    let dmy = false;
    for (const v of samples) {
      const m = /^(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{4})/.exec(v || "");
      if (m && +m[1] > 12) { dmy = true; break; }
      if (m && +m[2] > 12) break;
    }
    return (v) => {
      if (!v) return null;
      let t = null, m = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{1,2}):(\d{2}))?/.exec(v);
      if (m) t = new Date(+m[1], m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0)).getTime();
      else if ((m = /^(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{4})(?:\s+(\d{1,2}):(\d{2})(?::\d{2})?\s*([AaPp][Mm])?)?/.exec(v))) {
        const [mo, da] = dmy ? [m[2], m[1]] : [m[1], m[2]];
        let h = +(m[4] || 0);
        if (m[6]) { const pm = /p/i.test(m[6]); if (h === 12) h = pm ? 12 : 0; else if (pm) h += 12; }
        t = new Date(+m[3], mo - 1, +da, h, +(m[5] || 0)).getTime();
      }
      // only accept plausible dates (a stray number in a date column must not create a year-50000 row)
      return t != null && t >= MIN_T && t < MAX_T ? t : null;
    };
  }

  const monthKey = (t) => { const d = new Date(t); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`; };
  const monthLabel = (k) => { if (!k) return "–"; const [y, m] = k.split("-"); return new Date(+y, m - 1, 1).toLocaleDateString(undefined, { month: "short", year: "2-digit" }); };

  function parse(d) {
    const T = d.tabs || {};
    const warnings = [];
    const need = (tab, label) => {
      if (!T[tab] || T[tab].error || !T[tab].headers) throw new Error(`Tab “${label}”: ${(T[tab] && T[tab].error) || "missing"}`);
      return T[tab];
    };
    const E = need("escalations", "Escalations Events"), C = need("cases", "Initial Priority"), S = need("surveys", "Surveys");
    const names = new Map(), acctRegion = new Map(), acctSub = new Map(), subRegion = new Map();
    const nameOf = (raw) => { const k = keyOf(raw); if (k && !names.has(k)) names.set(k, String(raw).trim()); return k; };
    let skipped = { esc: 0, cases: 0, surveys: 0 };

    // Escalations
    const eh = E.headers;
    const ei = {
      case: col(eh, /case number/i), when: col(eh, /eventtime|event time/i), created: col(eh, /created date/i),
      acct: col(eh, /account name/i), region: col(eh, /account region/i), sub: col(eh, /subregion/i),
      owner: col(eh, /^case owner$/i), ownerRegion: col(eh, /owner region/i),
    };
    if (ei.acct < 0) throw new Error("Escalations tab: no “Account Name” column");
    const ewhen = ei.when >= 0 ? ei.when : ei.created;
    const ep = dateParser(E.rows.slice(0, 300).map((r) => r[ewhen]));
    const esc = [];
    for (const r of E.rows) {
      const acct = nameOf(r[ei.acct]); const t = ep(r[ewhen]) ?? (ei.created >= 0 ? ep(r[ei.created]) : null);
      if (!acct || t == null) { skipped.esc++; continue; }
      const region = clean(r[ei.region]), sub = clean(r[ei.sub]);
      if (region) acctRegion.set(acct, region);
      if (sub) { acctSub.set(acct, sub); if (region) subRegion.set(sub, region); }
      esc.push({ acct, t, case: String(r[ei.case] || ""), owner: clean(r[ei.owner]) || "Unassigned",
        ownerRegion: clean(r[ei.ownerRegion]) || "Unknown", sub });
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
      const acct = nameOf(r[ci.acct]); const t = cp(r[ci.opened]);
      if (!acct || t == null) { skipped.cases++; continue; }
      const pm = /P\s*([1-4])/i.exec(r[ci.prio] || "");
      const sub = clean(r[ci.sub]);
      if (sub && !acctSub.has(acct)) acctSub.set(acct, sub);
      cases.push({ acct, t, case: String(r[ci.case] || ""), prio: pm ? +pm[1] : 0,
        priority: pm ? `P${pm[1]}` : (clean(r[ci.prio]) || "Not set"), prioText: r[ci.prio] || "",
        ageH: ci.age >= 0 ? num(r[ci.age]) : null, sub });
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
      const acct = nameOf(r[si.acct]); const t = sp(r[si.when]);
      const scores = scoreCols.map((i) => [sh[i], num(r[i])]).filter(([, v]) => v != null);
      if (!acct || t == null || !scores.length) { skipped.surveys++; continue; }
      const region = clean(r[si.region]);
      if (region && !acctRegion.has(acct)) acctRegion.set(acct, region);
      let min = Infinity; for (const [, v] of scores) if (v < min) min = v;
      surveys.push({ acct, t, case: String(r[si.case] || ""), survey: r[si.survey] || "", min, scores,
        csat: si.csat >= 0 ? num(r[si.csat]) : null, comment: si.comment >= 0 ? r[si.comment] : "" });
    }

    // Derive region/subregion/month once per record
    const all = [esc, cases, surveys];
    let minT = Infinity, maxT = -Infinity;
    for (const list of all) for (const x of list) {
      x.subregion = x.sub || acctSub.get(x.acct) || "Unknown";
      x.region = acctRegion.get(x.acct) || subRegion.get(x.subregion) || "Unknown";
      x.account = names.get(x.acct);
      x.month = monthKey(x.t);
      if (x.t < minT) minT = x.t;
      if (x.t > maxT) maxT = x.t;
    }
    if (!isFinite(maxT)) throw new Error("No rows with a readable date in any tab");
    for (const [k, n] of Object.entries(skipped)) {
      if (n) warnings.push(`${n.toLocaleString()} ${k === "esc" ? "escalation" : k === "cases" ? "case" : "survey"} rows skipped (no account name or no readable date).`);
    }
    const months = [];
    for (let d = new Date(new Date(minT).getFullYear(), new Date(minT).getMonth(), 1); d.getTime() <= maxT; d.setMonth(d.getMonth() + 1)) months.push(monthKey(d.getTime()));
    const caseAcct = new Map();
    for (const list of [cases, esc, surveys]) for (const x of list) { const c = x.case.replace(/^0+/, ""); if (c && !caseAcct.has(c)) caseAcct.set(c, x.acct); }
    return { esc, cases, surveys, jira: [], names, months, maxT, escalatedCases: new Set(esc.map((e) => e.case)), warnings,
      acctRegion, acctSub, subRegion, caseAcct };
  }

  // Jira tickets come from the server. Match each to an account by its account/company field,
  // or else through its SFDC case number (looked up in the cases tab).
  function addJira(DB, j) {
    if (!j || j.configured === false) { DB.warnings.push("Jira isn't connected on the server (JIRA_URL / JIRA_TOKEN in .env), so Jira tickets aren't counted."); return; }
    if (j.error) { DB.warnings.push(`Couldn't load Jira tickets: ${j.error}`); return; }
    const c = Object.fromEntries(j.columns.map((n, i) => [n, i]));
    let unmatched = 0;
    for (const r of j.rows) {
      const t = r[c.created]; if (!t || t < MIN_T || t >= MAX_T) continue;
      let acct = keyOf(r[c.account]);
      if ((!acct || !DB.names.has(acct)) && r[c.case] && DB.caseAcct.has(r[c.case])) acct = DB.caseAcct.get(r[c.case]);
      if (!acct) { unmatched++; continue; }
      if (!DB.names.has(acct)) DB.names.set(acct, String(r[c.account]).trim());
      const x = { acct, t, key: r[c.key], url: `${j.base}/browse/${r[c.key]}`, project: r[c.project], kind: r[c.kind],
        type: r[c.type], status: r[c.status] || "Unknown", priority: r[c.priority] || "None", case: r[c.case] || "",
        resolved: r[c.resolved], summary: r[c.summary], engagement: r[c.engagement] };
      x.subregion = DB.acctSub.get(acct) || "Unknown";
      x.region = DB.acctRegion.get(acct) || DB.subRegion.get(x.subregion) || "Unknown";
      x.account = DB.names.get(acct);
      x.month = monthKey(t);
      DB.jira.push(x);
    }
    if (unmatched) DB.warnings.push(`${unmatched.toLocaleString()} Jira tickets have no account name or known SFDC case, so they aren't counted.`);
    if (j.truncated) DB.warnings.push("Jira returned the maximum number of tickets; older ones may be missing (narrow HEAT_JIRA_JQL).");
  }

  // ---------------- shared filters ----------------
  function filters() {
    return {
      from: $("f-from").value, to: $("f-to").value, region: $("f-region").value,
      agedH: Math.max(1, +$("f-aged").value || 30) * 24, low: +$("f-low").value,
    };
  }
  const inScope = (x, f) => x.month >= f.from && x.month <= f.to && (!f.region || x.region === f.region);
  const isAged = (c, f) => c.ageH != null && c.ageH >= f.agedH;

  function fillFilters() {
    const saved = store.get("filters", {});
    const opts = DB.months.map((m) => `<option value="${m}">${monthLabel(m)}</option>`).join("");
    $("f-from").innerHTML = opts; $("f-to").innerHTML = opts;
    $("f-from").value = DB.months.includes(saved.from) ? saved.from : DB.months[0];
    $("f-to").value = DB.months[DB.months.length - 1];
    const regions = new Set();
    for (const list of [DB.esc, DB.cases, DB.surveys, DB.jira]) for (const x of list) regions.add(x.region);
    const sorted = [...regions].sort();
    $("f-region").innerHTML = `<option value="">All regions</option>` + sorted.map((r) => `<option>${esc(r)}</option>`).join("");
    $("f-region").value = sorted.includes(saved.region) ? saved.region : "";
    if (saved.aged) $("f-aged").value = saved.aged;
    if (saved.low != null) $("f-low").value = saved.low;
  }

  // ---------------- explorers (Escalations / Cases / Surveys) ----------------
  const PRIO_COLORS = { P1: "var(--sig-esc)", P2: "var(--sig-p1)", P3: "var(--accent)", P4: "var(--muted)" };
  const BAND_COLORS = { "Low (≤ threshold)": "var(--sig-esc)", Passive: "var(--sig-low)", Promoter: "var(--ok)" };
  const PALETTE = ["#2f6fde", "#e0832f", "#1f9d55", "#7c5cd6", "#d64545", "#0e9aa7", "#b7791f", "#c2410c", "#6b7280"];

  const band = (s, f) => (s.min <= f.low ? "Low (≤ threshold)" : s.min <= 8 ? "Passive" : "Promoter");

  const EXPLORERS = {
    esc: {
      data: () => DB.esc,
      measures: {
        cases: { label: "Escalated cases (distinct)", init: () => new Set(), add: (a, x) => a.add(x.case), val: (a) => a.size },
        events: { label: "Escalation events", init: () => ({ n: 0 }), add: (a) => a.n++, val: (a) => a.n },
      },
      fields: { account: "Account", subregion: "Subregion", region: "Region", owner: "Case owner", ownerRegion: "Case owner region", month: "Month" },
      def: { measure: "cases", group: "account", split: "month" },
      kpis: (rows) => {
        const cases = new Set(rows.map((x) => x.case)).size, accts = new Set(rows.map((x) => x.acct)).size;
        const months = new Set(rows.map((x) => x.month)).size || 1;
        return [["Escalated cases", cases.toLocaleString(), "distinct case numbers"], ["Escalation events", rows.length.toLocaleString(), `${(rows.length / (cases || 1)).toFixed(2)} per case`],
          ["Accounts", accts.toLocaleString(), "with at least one escalation"], ["Per month", Math.round(cases / months).toLocaleString(), "escalated cases, average"]];
      },
    },
    cases: {
      data: () => DB.cases,
      measures: {
        cases: { label: "Cases opened", init: () => ({ n: 0 }), add: (a) => a.n++, val: (a) => a.n },
        p1: { label: "P1 cases", filter: (x) => x.prio === 1, init: () => ({ n: 0 }), add: (a) => a.n++, val: (a) => a.n },
        aged: { label: "Aged cases", filter: (x, f) => isAged(x, f), init: () => ({ n: 0 }), add: (a) => a.n++, val: (a) => a.n },
      },
      fields: { account: "Account", subregion: "Subregion", region: "Region", priority: "Initial priority", month: "Month" },
      def: { measure: "cases", group: "subregion", split: "priority" },
      kpis: (rows, f) => {
        let p1 = 0, p2 = 0, aged = 0;
        for (const x of rows) { if (x.prio === 1) p1++; if (x.prio === 2) p2++; if (isAged(x, f)) aged++; }
        const pct = (n) => (rows.length ? `${Math.round((100 * n) / rows.length)}% of cases` : "–");
        return [["Cases opened", rows.length.toLocaleString(), `${new Set(rows.map((x) => x.acct)).size.toLocaleString()} accounts`],
          ["P1 cases", p1.toLocaleString(), pct(p1)], ["Aged cases", aged.toLocaleString(), `${pct(aged)} · ≥ ${$("f-aged").value} days`],
          ["P2 cases", p2.toLocaleString(), pct(p2)]];
      },
    },
    surveys: {
      data: () => DB.surveys,
      measures: {
        low: { label: "Low surveys", filter: (x, f) => x.min <= f.low, init: () => ({ n: 0 }), add: (a) => a.n++, val: (a) => a.n },
        surveys: { label: "All surveys", init: () => ({ n: 0 }), add: (a) => a.n++, val: (a) => a.n },
        avg: { label: "Average lowest score", init: () => ({ s: 0, n: 0 }), add: (a, x) => { a.s += x.min; a.n++; }, val: (a) => (a.n ? a.s / a.n : null), avg: true },
      },
      fields: { account: "Account", subregion: "Subregion", region: "Region", band: "Score band", month: "Month" },
      def: { measure: "low", group: "account", split: "band" },
      kpis: (rows, f) => {
        const lowRows = rows.filter((x) => x.min <= f.low);
        let cs = 0, cn = 0; for (const x of rows) if (x.csat != null) { cs += x.csat; cn++; }
        return [["Surveys", rows.length.toLocaleString(), `${new Set(rows.map((x) => x.acct)).size.toLocaleString()} accounts`],
          ["Low surveys", lowRows.length.toLocaleString(), rows.length ? `${Math.round((100 * lowRows.length) / rows.length)}% scored ≤ ${f.low}` : "–"],
          ["Avg CSAT", cn ? (cs / cn).toFixed(2) : "–", "Customer Satisfaction, 0–10"],
          ["Accounts with low surveys", new Set(lowRows.map((x) => x.acct)).size.toLocaleString(), ""]];
      },
    },
  };

  EXPLORERS.jira = {
    data: () => DB.jira,
    measures: {
      tickets: { label: "Jira tickets", init: () => ({ n: 0 }), add: (a) => a.n++, val: (a) => a.n },
      open: { label: "Open Jira tickets", filter: (x) => !x.resolved, init: () => ({ n: 0 }), add: (a) => a.n++, val: (a) => a.n },
      points: { label: "Jira heat points", init: () => ({ n: 0 }), add: (a, x) => { a.n += jiraPoints(x.kind); }, val: (a) => a.n },
    },
    fields: { account: "Account", subregion: "Subregion", region: "Region", kind: "Ticket type", project: "Project", status: "Status", priority: "Priority", month: "Month" },
    def: { measure: "tickets", group: "account", split: "kind" },
    kpis: (rows) => {
      const n = (k) => rows.filter((x) => x.kind === k || (k === "RME" && x.project === "RME")).length;
      const open = rows.filter((x) => !x.resolved).length;
      return [["Jira tickets", rows.length.toLocaleString(), `${open.toLocaleString()} still open`], ["TH", n("TH").toLocaleString(), "escalation team"],
        ["ONCALL", n("ONCALL").toLocaleString(), "DevEx"], ["RME", n("RME").toLocaleString(), `${n("RME (SM)")} SM · ${n("RME (RM)")} RM`]];
    },
  };
  const KIND_COLORS = { TH: "#0e8a96", ONCALL: "#7c5cd6", "RME (SM)": "#e0832f", "RME (RM)": "#d64545", RME: "#b7791f" };

  function fieldVal(x, field, f) {
    if (field === "band") return band(x, f);
    return x[field] || "Unknown";
  }
  function splitOrder(field, values, totals) {
    if (field === "month" || (field === "priority" && [...values].every((v) => /^P\d$/.test(v)))) return [...values].sort();
    if (field === "kind") return ["TH", "ONCALL", "RME (SM)", "RME (RM)", "RME"].filter((v) => values.has(v)).concat([...values].filter((v) => !(v in KIND_COLORS)));
    if (field === "band") return ["Low (≤ threshold)", "Passive", "Promoter"].filter((v) => values.has(v));
    return [...values].sort((a, b) => (totals.get(b) || 0) - (totals.get(a) || 0));
  }
  function splitColor(field, v, i) {
    if (field === "priority") return PRIO_COLORS[v] || PALETTE[i % PALETTE.length];
    if (field === "kind") return KIND_COLORS[v] || PALETTE[i % PALETTE.length];
    if (field === "band") return BAND_COLORS[v];
    return PALETTE[i % PALETTE.length];
  }
  const splitLabel = (field, v) => (field === "month" ? monthLabel(v) : v);

  function setupExplorer(name) {
    const X = EXPLORERS[name];
    const panel = document.querySelector(`[data-panel="${name}"]`);
    panel.append($("explorer").content.cloneNode(true));
    const q = (k) => panel.querySelector(`[data-x="${k}"]`);
    const saved = store.get(`x.${name}`, {});
    q("measure").innerHTML = Object.entries(X.measures).map(([k, m]) => `<option value="${k}">${m.label}</option>`).join("");
    q("group").innerHTML = Object.entries(X.fields).filter(([k]) => k !== "month").map(([k, l]) => `<option value="${k}">${l}</option>`).join("");
    q("split").innerHTML = `<option value="">Nothing</option>` + Object.entries(X.fields).map(([k, l]) => `<option value="${k}">${l}</option>`).join("");
    q("measure").value = X.measures[saved.measure] ? saved.measure : X.def.measure;
    q("group").value = X.fields[saved.group] && saved.group !== "month" ? saved.group : X.def.group;
    q("split").value = saved.split != null && (saved.split === "" || X.fields[saved.split]) ? saved.split : X.def.split;
    if (saved.top) q("top").value = saved.top;
    ["measure", "group", "split", "top"].forEach((k) => q(k).addEventListener("change", () => {
      store.set(`x.${name}`, { measure: q("measure").value, group: q("group").value, split: q("split").value, top: q("top").value });
      renderCurrent();
    }));
    q("search").addEventListener("input", renderCurrent);
    onSortClick("x-" + name, q("head"), renderCurrent);
    X.q = q;
  }

  // ---------------- sortable columns ----------------
  const sortState = store.get("sort", {});
  const sortTh = (table, key, label, cls = "") => {
    const st = sortState[table], on = st && st.key === key;
    const first = ["rank", "label", "g", "region"].includes(key) ? 1 : -1;
    return `<th class="sortable ${cls}${on ? " sorted" : ""}" data-sort="${esc(key)}" data-first="${first}" title="Sort by this column">${label}<span class="arrow">${on ? (st.dir > 0 ? "▲" : "▼") : ""}</span></th>`;
  };
  function applySort(table, list, getter) {
    const st = sortState[table];
    if (!st || !st.key) return list;
    const val = getter(st.key);
    return [...list].sort((a, b) => {
      const x = val(a), y = val(b);
      if (x == null || x === "") return y == null || y === "" ? 0 : 1;
      if (y == null || y === "") return -1;
      const c = typeof x === "string" ? x.localeCompare(y, undefined, { numeric: true, sensitivity: "base" }) : x - y;
      return c * st.dir;
    });
  }
  function onSortClick(tableId, thead, rerender) {
    thead.addEventListener("click", (ev) => {
      const th = ev.target.closest("th[data-sort]"); if (!th) return;
      const table = typeof tableId === "function" ? tableId() : tableId;
      const key = th.dataset.sort, st = sortState[table];
      if (key === "rank") delete sortState[table];
      else if (st && st.key === key) {
        if (st.dir === th.dataset.first * -1) delete sortState[table]; // third click: back to default order
        else st.dir = -st.dir;
      } else sortState[table] = { key, dir: +th.dataset.first };
      store.set("sort", sortState); rerender();
    });
  }

  function renderExplorer(name) {
    const X = EXPLORERS[name], q = X.q, f = filters();
    const m = X.measures[q("measure").value];
    const group = q("group").value, split = q("split").value, top = +q("top").value;
    const scoped = X.data().filter((x) => inScope(x, f));
    const rows = m.filter ? scoped.filter((x) => m.filter(x, f)) : scoped;

    q("kpis").innerHTML = X.kpis(scoped, f).map(([h, v, sub]) => `<article class="card"><h2>${h}</h2><div class="value">${v}</div><p class="meta">${sub}</p></article>`).join("");

    // monthly chart, stacked by the split field (unless the split is month itself)
    const stackField = split && split !== "month" ? split : "";
    const months = DB.months.filter((mo) => mo >= f.from && mo <= f.to);
    const stackTotals = new Map();
    if (stackField) for (const x of rows) { const v = fieldVal(x, stackField, f); stackTotals.set(v, (stackTotals.get(v) || 0) + 1); }
    let stacks = stackField ? splitOrder(stackField, new Set(stackTotals.keys()), stackTotals) : ["All"];
    if (stacks.length > 8) stacks = [...stacks.slice(0, 7), "Other"];
    const stackOf = (x) => { if (!stackField) return "All"; const v = fieldVal(x, stackField, f); return stacks.includes(v) ? v : "Other"; };
    const colorOf = (s, i) => (s === "Other" ? "var(--muted)" : stackField ? splitColor(stackField, s, i) : "var(--accent)");
    q("chart-title").textContent = `${m.label} per month`;
    q("legend").innerHTML = stackField ? stacks.map((s, i) => `<span><span class="swatch" style="background:${colorOf(s, i)}"></span>${esc(s)}</span>`).join("") : "";
    if (m.avg) {
      const per = new Map(months.map((mo) => [mo, m.init()]));
      for (const x of rows) { const a = per.get(x.month); if (a) m.add(a, x); }
      q("chart").innerHTML = months.map((mo) => { const v = m.val(per.get(mo));
        return `<div class="day" title="${monthLabel(mo)}: ${v == null ? "–" : v.toFixed(2)}">` +
          (v != null ? `<div class="seg" style="height:${(v / 10) * 100}%;background:var(--accent)"></div>` : "") +
          `<span class="val">${v == null ? "" : v.toFixed(1)}</span><span class="lbl">${monthLabel(mo)}</span></div>`; }).join("");
    } else {
      const per = new Map(months.map((mo) => [mo, new Map(stacks.map((s) => [s, m.init()]))]));
      for (const x of rows) { const mm = per.get(x.month); if (mm) m.add(mm.get(stackOf(x)), x); }
      const totals = months.map((mo) => stacks.reduce((t, s) => t + m.val(per.get(mo).get(s)), 0));
      const max = maxOf(totals, 1);
      q("chart").innerHTML = months.map((mo, i) => `<div class="day" title="${monthLabel(mo)}: ${totals[i].toLocaleString()}${stackField ? stacks.map((s) => `\n${esc(s)}: ${m.val(per.get(mo).get(s))}`).join("") : ""}">` +
        stacks.map((s, si) => { const v = m.val(per.get(mo).get(s)); return v ? `<div class="seg" style="height:${(v / max) * 100}%;background:${colorOf(s, si)}"></div>` : ""; }).join("") +
        `<span class="val">${totals[i] ? totals[i].toLocaleString() : ""}</span><span class="lbl">${monthLabel(mo)}</span></div>`).join("");
    }

    // pivot table: group rows × split columns
    const G = new Map(), splitTotals = new Map();
    for (const x of rows) {
      const g = fieldVal(x, group, f);
      if (!G.has(g)) G.set(g, { total: m.init(), cells: new Map(), region: x.region });
      const e = G.get(g); m.add(e.total, x);
      if (split) {
        const s = fieldVal(x, split, f);
        if (!e.cells.has(s)) e.cells.set(s, m.init());
        m.add(e.cells.get(s), x);
        splitTotals.set(s, (splitTotals.get(s) || 0) + 1);
      }
    }
    let cols = split === "month" ? months.filter((mo) => splitTotals.has(mo)) : split ? splitOrder(split, new Set(splitTotals.keys()), splitTotals) : [];
    const tooMany = cols.length > 14;
    if (tooMany) cols = cols.slice(0, 14);
    const sq = keyOf(q("search").value);
    let list = [...G.entries()].map(([g, e]) => ({ g, e, total: m.val(e.total), n: m.avg ? e.total.n : 0 }));
    if (m.avg) list = list.filter((r) => r.n >= 3).sort((a, b) => a.total - b.total);
    else list.sort((a, b) => b.total - a.total);
    list.forEach((r, i) => { r.rank = i + 1; });
    const cellVal = (r, c) => { const a = r.e.cells.get(c); return a ? m.val(a) : (m.avg ? null : 0); };
    const tid = "x-" + name;
    if (sortState[tid] && sortState[tid].key.startsWith("c:") && !cols.includes(sortState[tid].key.slice(2))) delete sortState[tid];
    list = applySort(tid, list, (k) => k === "g" ? (r) => r.g : k === "region" ? (r) => r.e.region : k === "total" ? (r) => r.total : (r) => cellVal(r, k.slice(2)));
    const shown = list.filter((r) => !sq || keyOf(r.g).includes(sq)).slice(0, top);
    const cellMax = m.avg ? 10 : maxOf(shown.flatMap((r) => cols.map((c) => cellVal(r, c))), 1);
    const totMax = m.avg ? 10 : maxOf(shown.map((r) => r.total), 1);
    const fmt = (v) => (v == null ? "·" : m.avg ? v.toFixed(1) : v ? v.toLocaleString() : "·");
    const shade = (v) => {
      if (v == null || (!m.avg && !v)) return "";
      const p = m.avg ? Math.round(((10 - v) / 10) * 55) : Math.round((v / cellMax) * 55);
      return `background: color-mix(in srgb, var(--sig-esc) ${p}%, transparent)`;
    };
    const gName = X.fields[group].toLowerCase();
    q("table-title").textContent = `${m.label} by ${gName}${split ? ` and ${X.fields[split].toLowerCase()}` : ""}`;
    q("table-sub").textContent = `${list.length.toLocaleString()} ${gName}s` + (m.avg ? " with ≥ 3 surveys, lowest average first" : "") + (tooMany ? " · first 14 columns shown" : "");
    const showRegion = group === "account" || group === "subregion";
    q("head").innerHTML = `<tr>${sortTh(tid, "rank", "#", "num")}${sortTh(tid, "g", esc(X.fields[group]))}${showRegion ? sortTh(tid, "region", "Region") : ""}` +
      cols.map((c) => sortTh(tid, "c:" + c, esc(splitLabel(split, c)), "num")).join("") + `${sortTh(tid, "total", "Total")}</tr>`;
    q("body").innerHTML = shown.map((r) => `<tr${group === "account" ? ` data-acct="${esc(keyOf(r.g))}" class="click"` : ""}>
      <td class="num meta">${r.rank}</td><td class="name" title="${esc(r.g)}">${esc(r.g)}</td>
      ${showRegion ? `<td class="nowrap">${esc(r.e.region)}</td>` : ""}
      ${cols.map((c) => { const v = cellVal(r, c); return `<td class="cell" style="${shade(v)}">${fmt(v)}</td>`; }).join("")}
      <td><div class="heatbar"><div class="track"><div class="fill" style="width:${((r.total || 0) / totMax) * 100}%;background:var(--accent)"></div></div><b>${fmt(r.total)}</b></div></td>
    </tr>`).join("") || `<tr><td colspan="${cols.length + 4}" class="empty">No data for these filters.</td></tr>`;
  }

  // ---------------- heat map ----------------
  const heatState = { drill: null, list: [], level: "account" };
  const lowPoints = (x, f) => points.low + points.lowsev * Math.max(0, f.low - x.min);

  function heatCompute(f, level, noDrill) {
    const E = new Map();
    const get = (x) => {
      const k = level === "account" ? x.acct : x[level] || "Unknown";
      if (!E.has(k)) E.set(k, { key: k, label: level === "account" ? x.account : k, region: x.region,
        escCases: new Set(), p1: 0, aged: 0, low: 0, lowPts: 0, jira: 0, jiraPts: 0, cases: 0, surveys: 0, months: new Map() });
      return E.get(k);
    };
    const addMonth = (e, mo, s, pts) => {
      if (!e.months.has(mo)) e.months.set(mo, { esc: 0, p1: 0, aged: 0, low: 0, jira: 0, pts: 0 });
      const b = e.months.get(mo); b[s] += pts; b.pts += pts;
    };
    const drill = noDrill ? null : heatState.drill;
    const ok = (x) => inScope(x, f) && (!drill || x[drill.field] === drill.value);
    for (const x of DB.esc) if (ok(x)) {
      const e = get(x);
      if (!e.escCases.has(x.case)) { e.escCases.add(x.case); addMonth(e, x.month, "esc", points.esc); }
    }
    for (const x of DB.cases) if (ok(x)) {
      const e = get(x); e.cases++;
      if (x.prio === 1) { e.p1++; addMonth(e, x.month, "p1", points.p1); }
      if (isAged(x, f)) { e.aged++; addMonth(e, x.month, "aged", points.aged); }
    }
    for (const x of DB.surveys) if (ok(x)) {
      const e = get(x); e.surveys++;
      if (x.min <= f.low) { const pts = lowPoints(x, f); e.low++; e.lowPts += pts; addMonth(e, x.month, "low", pts); }
    }
    for (const x of DB.jira) if (ok(x)) {
      const e = get(x), pts = jiraPoints(x.kind);
      e.jira++; e.jiraPts += pts; addMonth(e, x.month, "jira", pts);
    }
    const list = [...E.values()];
    for (const e of list) {
      e.esc = e.escCases.size;
      e.pEsc = e.esc * points.esc; e.pP1 = e.p1 * points.p1; e.pAged = e.aged * points.aged;
      e.points = e.pEsc + e.pP1 + e.pAged + e.lowPts + e.jiraPts;
    }
    list.sort((a, b) => b.points - a.points || b.esc - a.esc);
    list.forEach((e, i) => { e.rank = i + 1; });
    return list;
  }

  function renderHeat() {
    const f = filters(), level = $("hm-level").value, colsMode = $("hm-cols").value, top = +$("hm-top").value;
    store.set("heatui", { level, cols: colsMode, top: $("hm-top").value });
    const list = heatCompute(f, level);
    heatState.list = list; heatState.level = level;
    const sq = keyOf($("hm-search").value);
    const withPts = list.filter((e) => e.points > 0);
    const HS = "heat-" + colsMode;
    const sorted = applySort(HS, withPts, (k) => k === "label" ? (e) => e.label : k === "region" ? (e) => e.region : k === "points" ? (e) => e.points
      : k.startsWith("m:") ? (e) => (e.months.get(k.slice(2)) || {}).pts || 0 : (e) => e[k] || 0);
    const shown = sorted.filter((e) => !sq || keyOf(e.label).includes(sq)).slice(0, top);
    const lvlName = { account: "Account", subregion: "Subregion", region: "Region" }[level];
    $("hm-title").textContent = `Heat by ${lvlName.toLowerCase()}`;
    $("hm-sub").textContent = `${withPts.length.toLocaleString()} ${lvlName.toLowerCase()}s with points · ${monthLabel(f.from)} – ${monthLabel(f.to)}` +
      (level === "account" ? " · click a row for details" : " · click a row to drill down");
    $("hm-explain").innerHTML = `Heat points = escalated cases × ${points.esc} + P1 cases × ${points.p1} + aged cases × ${points.aged} + ` +
      `for each low survey ${points.low} + ${points.lowsev} per point below ${f.low} (a score of 0 earns ${points.low + points.lowsev * f.low}) + ` +
      `Jira tickets: TH ${points.jTH}, ONCALL ${points.jONCALL}, RME (SM) ${points.jRMESM}, RME (RM) ${points.jRMERM}.`;
    const chip = $("hm-chip");
    chip.hidden = !heatState.drill;
    if (heatState.drill) {
      chip.innerHTML = `<span>${esc(heatState.drill.label)}</span><button aria-label="Clear" title="Clear">×</button>`;
      chip.querySelector("button").onclick = () => { heatState.drill = null; renderHeat(); };
    }
    const maxPts = maxOf(shown.map((e) => e.points), 1);
    const heatColor = (p) => `color-mix(in srgb, var(--sig-esc) ${Math.round(p * 100)}%, var(--sig-low))`;
    const showRegion = level !== "region";
    const months = DB.months.filter((mo) => mo >= f.from && mo <= f.to);
    let head, rowCells;
    if (colsMode === "months") {
      const cellMax = maxOf(shown.flatMap((e) => months.map((mo) => (e.months.get(mo) || {}).pts || 0)), 1);
      head = months.map((mo) => sortTh(HS, "m:" + mo, monthLabel(mo), "num")).join("");
      rowCells = (e) => months.map((mo) => {
        const b = e.months.get(mo), v = b ? b.pts : 0;
        const t = b ? `${monthLabel(mo)}: ${Math.round(v)} pts (escalations ${b.esc}, P1 ${b.p1}, aged ${b.aged}, low surveys ${Math.round(b.low)}, Jira ${b.jira})` : "";
        return `<td class="cell${v ? "" : " zero"}" title="${t}" style="${v ? `background: color-mix(in srgb, var(--sig-esc) ${Math.round((v / cellMax) * 60)}%, transparent)` : ""}">${v ? Math.round(v) : "·"}</td>`;
      }).join("");
    } else {
      const sigs = [["esc", "Escalated", "pEsc"], ["p1", "P1", "pP1"], ["aged", "Aged", "pAged"], ["low", "Low surveys", "lowPts"], ["jira", "Jira", "jiraPts"]];
      const sigMax = Object.fromEntries(sigs.map(([s, , p]) => [s, maxOf(shown.map((e) => e[p]), 1)]));
      head = sigs.map(([s, l]) => sortTh(HS, s, `<span class="sig ${s}"></span>${l}`, "num sig-col")).join("") + sortTh(HS, "cases", "Cases", "num") + sortTh(HS, "surveys", "Surveys", "num");
      rowCells = (e) => sigs.map(([s, , p]) => {
        const v = e[s], pts = e[p];
        return `<td class="cell${v ? "" : " zero"}" title="${v} → ${Math.round(pts)} points" style="${v ? `background: color-mix(in srgb, var(--sig-${s}) ${Math.round((pts / sigMax[s]) * 50)}%, transparent)` : ""}">${v || "·"}</td>`;
      }).join("") + `<td class="num">${e.cases || "·"}</td><td class="num">${e.surveys || "·"}</td>`;
    }
    $("hm-head").innerHTML = `<tr>${sortTh(HS, "rank", "#", "num")}${sortTh(HS, "label", lvlName)}${showRegion ? sortTh(HS, "region", "Region") : ""}${sortTh(HS, "points", "Heat points")}${head}</tr>`;
    $("hm-body").innerHTML = shown.map((e) => `<tr data-heat="${esc(e.key)}" class="click">
      <td class="num meta">${e.rank}</td><td class="name" title="${esc(e.label)}">${esc(e.label)}</td>
      ${showRegion ? `<td class="nowrap">${esc(e.region)}</td>` : ""}
      <td><div class="heatbar"><div class="track"><div class="fill" style="width:${(e.points / maxPts) * 100}%;background:${heatColor(e.points / maxPts)}"></div></div><b>${Math.round(e.points).toLocaleString()}</b></div></td>
      ${rowCells(e)}</tr>`).join("") || `<tr><td colspan="20" class="empty">No points for these filters.</td></tr>`;
    $("hm-more").textContent = withPts.length > shown.length && !sq ? `Showing the top ${shown.length} of ${withPts.length.toLocaleString()}.` : "";
  }

  function heatRowClick(key) {
    const level = heatState.level;
    if (level === "account") return openAccount(key);
    // drill down: region -> its subregions; subregion -> its accounts
    if (level === "region") { $("hm-level").value = "subregion"; heatState.drill = { field: "region", value: key, label: `Region: ${key}` }; }
    else { $("hm-level").value = "account"; heatState.drill = { field: "subregion", value: key, label: `Subregion: ${key}` }; }
    renderHeat();
  }

  // ---------------- account drawer ----------------
  // Account name/region/subregion for whatever account has any row in this
  // period — works standalone, no drawer/DOM needed.
  function accountInfo(acct, f) {
    for (const list of [DB.esc, DB.cases, DB.surveys, DB.jira]) {
      const x = list.find((r) => r.acct === acct && r.month >= f.from && r.month <= f.to);
      if (x) return { name: x.account, region: x.region, subregion: x.subregion };
    }
    return null;
  }

  function accountKpisHtml(acct, f) {
    const mine = (list) => list.filter((x) => x.acct === acct && x.month >= f.from && x.month <= f.to);
    const escs = mine(DB.esc), cases = mine(DB.cases), surveys = mine(DB.surveys), jiras = mine(DB.jira);
    const escCases = new Set(escs.map((x) => x.case)).size, p1 = cases.filter((x) => x.prio === 1).length, aged = cases.filter((x) => isAged(x, f)).length;
    const lows = surveys.filter((x) => x.min <= f.low);
    const lowPts = lows.reduce((t, x) => t + lowPoints(x, f), 0);
    const jiraPts = jiras.reduce((t, x) => t + jiraPoints(x.kind), 0);
    const total = escCases * points.esc + p1 * points.p1 + aged * points.aged + lowPts + jiraPts;
    let cs = 0, cn = 0; for (const x of surveys) if (x.csat != null) { cs += x.csat; cn++; }
    const k = (label, v, s) => `<div class="card"><h2>${s ? `<span class="sig ${s}"></span>` : ""}${label}</h2><div class="value">${v}</div></div>`;
    return k("Heat points", Math.round(total)) + k("Escalated", escCases, "esc") + k("P1", p1, "p1") + k("Aged", aged, "aged") +
      k("Low surveys", lows.length, "low") + k("Jira", jiras.length, "jira") + k("Cases", cases.length) + k("Avg CSAT", cn ? (cs / cn).toFixed(1) : "–");
  }

  function openAccount(acct) {
    const f = filters();
    const info = accountInfo(acct, f); if (!info) return;
    $("d-name").textContent = info.name;
    $("d-sub").textContent = `${info.region} · ${info.subregion} · ${monthLabel(f.from)} – ${monthLabel(f.to)}`;
    $("d-kpis").innerHTML = accountKpisHtml(acct, f);

    const mine = (list) => list.filter((x) => x.acct === acct && x.month >= f.from && x.month <= f.to);
    const escs = mine(DB.esc), cases = mine(DB.cases), surveys = mine(DB.surveys), jiras = mine(DB.jira);
    const lows = surveys.filter((x) => x.min <= f.low);
    const months = DB.months.filter((mo) => mo >= f.from && mo <= f.to);
    const B = new Map(months.map((mo) => [mo, { esc: 0, p1: 0, aged: 0, low: 0, jira: 0 }]));
    for (const x of jiras) B.get(x.month).jira += jiraPoints(x.kind);
    const seen = new Set();
    for (const x of escs) if (!seen.has(x.case)) { seen.add(x.case); B.get(x.month).esc += points.esc; }
    for (const x of cases) { if (x.prio === 1) B.get(x.month).p1 += points.p1; if (isAged(x, f)) B.get(x.month).aged += points.aged; }
    for (const x of lows) B.get(x.month).low += lowPoints(x, f);
    const max = maxOf([...B.values()].map((b) => b.esc + b.p1 + b.aged + b.low + b.jira), 1);
    $("d-months").innerHTML = months.map((mo) => { const b = B.get(mo); const tot = b.esc + b.p1 + b.aged + b.low + b.jira;
      return `<div class="day" title="${monthLabel(mo)}: ${Math.round(tot)} points">` +
        ["esc", "p1", "aged", "low", "jira"].filter((s) => b[s]).map((s) => `<div class="seg ${s}" style="height:${(b[s] / max) * 100}%"></div>`).join("") +
        `<span class="val">${tot ? Math.round(tot) : ""}</span><span class="lbl">${monthLabel(mo)}</span></div>`; }).join("");

    drawerAcct = acct;
    renderThreads(acct, f);
    $("drawer").hidden = false; $("d-bg").hidden = false; $("drawer").scrollTop = 0;
  }
  // ---------------- per-case story ("threads") in the account drawer ----------------
  let drawerAcct = null;
  const normCase = (c) => String(c || "").replace(/^0+/, "");
  const fmtWhen = (t) => new Date(t).toLocaleString(undefined, { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
  const fmtDay = (t) => new Date(t).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
  const ageTxt = (h) => (h == null ? "" : h >= 48 ? `${Math.round(h / 24)} days` : `${Math.round(h)} h`);
  const jiraLink = (x) => `<a href="${esc(x.url)}" target="_blank" rel="noopener">${esc(x.key)}</a>`;

  function buildThreads(acct, f) {
    const T = new Map();
    const thread = (key, init) => {
      if (!T.has(key)) T.set(key, { key, steps: [], flags: new Set(), pts: 0, jira: [], ...init });
      return T.get(key);
    };
    const all = (list) => list.filter((x) => x.acct === acct);
    for (const x of all(DB.cases)) {
      const th = thread(normCase(x.case) || `case:${x.t}`, { caseNo: x.case });
      th.c = x;
      th.steps.push({ t: x.t, kind: "open", html: `Case opened · <b>${esc(x.prioText || x.priority)}</b>`, real: true });
      if (x.prio === 1) { th.flags.add("p1"); th.pts += points.p1; }
      if (isAged(x, f)) {
        th.flags.add("aged"); th.pts += points.aged;
        if (x.t + f.agedH * 36e5 <= Date.now()) th.steps.push({ t: x.t + f.agedH * 36e5, kind: "aged", html: `Still open after ${Math.round(f.agedH / 24)} days (aged) · total age ${ageTxt(x.ageH)}` });
      }
    }
    const escN = new Map();
    for (const x of all(DB.esc).sort((a, b) => a.t - b.t)) {
      const key = normCase(x.case); if (!key) continue;
      const th = thread(key, { caseNo: x.case });
      const n = (escN.get(key) || 0) + 1; escN.set(key, n);
      if (n === 1) { th.flags.add("esc"); th.pts += points.esc; }
      th.steps.push({ t: x.t, kind: "esc", html: `Case escalated${n > 1 ? ` again (#${n})` : ""} · owner ${esc(x.owner)}`, real: true });
    }
    for (const x of all(DB.jira)) {
      const key = normCase(x.case) || `jira:${x.key}`;
      const th = thread(key, x.case ? { caseNo: x.case } : { jiraOnly: x });
      th.flags.add("jira"); th.jira.push(x); th.pts += jiraPoints(x.kind);
      th.steps.push({ t: x.t, kind: "jira", html: `${jiraLink(x)} opened · ${esc(x.kind)}${x.priority && x.priority !== "None" ? ` · ${esc(x.priority)}` : ""}` +
        `<div class="meta">${esc(x.summary)}</div>`, real: true });
      if (x.resolved) th.steps.push({ t: x.resolved, kind: "jira-closed", html: `${jiraLink(x)} closed · ${esc(x.status)}`, real: true });
    }
    for (const x of all(DB.surveys)) {
      const th = thread(normCase(x.case) || `survey:${x.survey}`, { caseNo: x.case });
      const low = x.min <= f.low;
      if (low) { th.flags.add("low"); th.pts += lowPoints(x, f); }
      th.steps.push({ t: x.t, kind: low ? "low" : "survey", real: true,
        html: `Survey ${esc(x.survey)} · lowest <b>${x.min}/10</b>${low ? " (low)" : ""}` +
          `<div class="meta">${x.scores.map(([h, v]) => `${esc(h)}: ${v}`).join(" · ")}</div>` +
          (x.comment ? `<div class="comment">“${esc(x.comment)}”</div>` : "") });
    }
    const list = [];
    for (const th of T.values()) {
      th.steps.sort((a, b) => a.t - b.t);
      const real = th.steps.filter((s) => s.real);
      th.inPeriod = real.some((s) => { const m = monthKey(s.t); return m >= f.from && m <= f.to; });
      th.last = real.length ? real[real.length - 1].t : 0;
      th.first = th.steps[0] ? th.steps[0].t : 0;
      if (th.inPeriod) list.push(th);
    }
    list.sort((a, b) => b.last - a.last);
    return list;
  }

  // Pure: a list of threads (from buildThreads, already filtered to the
  // desired mode) rendered as the <li> markup the drawer and the report
  // both use for the case timeline.
  function threadsToHtml(list, mode) {
    if (!list.length) {
      return `<li class="empty">${mode === "all" ? "No cases in this period." : "No cases with escalations, P1s, aged cases, low surveys or Jira tickets in this period."}</li>`;
    }
    const TAGS = { esc: "Escalated", p1: "P1", aged: "Aged", low: "Low survey", jira: "Jira" };
    let html = list.slice(0, 200).map((th) => {
      let title;
      if (th.jiraOnly) title = `${jiraLink(th.jiraOnly)} · ${esc(th.jiraOnly.kind)} <span class="meta">· no case number</span>`;
      else if (th.c) title = `Case ${esc(th.caseNo)} · ${esc(th.c.priority)} <span class="meta">· opened ${fmtDay(th.c.t)}${th.c.ageH != null ? ` · age ${ageTxt(th.c.ageH)}` : ""}</span>`;
      else title = `Case ${esc(th.caseNo)} <span class="meta">· not in the cases tab (opened before the data starts?)</span>`;
      const tags = [...th.flags].map((s) => `<span class="ttag ${s}">${TAGS[s]}${s === "jira" && th.jira.length > 1 ? ` ×${th.jira.length}` : ""}</span>`).join("");
      return `<li class="thread">
        <div class="th-head"><div class="th-title">${title}</div><div class="th-tags">${tags}${th.pts ? `<span class="th-pts">${Math.round(th.pts)} pts</span>` : ""}</div></div>
        <ol class="steps">${th.steps.map((st) => `<li class="step ${st.kind}"><span class="when">${fmtWhen(st.t)}</span><div class="what">${st.html}</div></li>`).join("")}</ol>
      </li>`;
    }).join("");
    if (list.length > 200) html += `<li class="meta">Showing the 200 most recent of ${list.length}.</li>`;
    return html;
  }

  function renderThreads(acct, f) {
    const mode = $("d-mode").value;
    const all = buildThreads(acct, f);
    const list = mode === "all" ? all : all.filter((th) => th.flags.size);
    $("d-count").textContent = `${list.length.toLocaleString()} of ${all.length.toLocaleString()} cases`;
    $("d-timeline").innerHTML = threadsToHtml(list, mode);
  }

  // Timeline HTML for one account, standalone (used by the report, where
  // there's no drawer open for every account being reported on).
  function timelineHtmlFor(acct, f, mode) {
    const all = buildThreads(acct, f);
    const list = mode === "all" ? all : all.filter((th) => th.flags.size);
    return threadsToHtml(list, mode);
  }

  const closeDrawer = () => { $("drawer").hidden = true; $("report").hidden = true; $("d-bg").hidden = true; };

  // ---------------- per-customer report (PDF export) ----------------
  // Mirrors the drawer (KPIs, case timeline, as currently filtered/sorted
  // there) rather than recomputing anything, so the export is guaranteed
  // to match what's on screen — minus the internal heat-points scoring,
  // which isn't meant for an external, account-team-facing document.
  function stripPoints(html) {
    const tmp = document.createElement("div");
    tmp.innerHTML = html;
    tmp.querySelectorAll(".card").forEach((card) => {
      const h2 = card.querySelector("h2");
      if (h2 && h2.textContent.trim() === "Heat points") card.remove();
    });
    tmp.querySelectorAll(".th-pts").forEach((el) => el.remove());
    return tmp.innerHTML;
  }

  // One monthly line-chart trend (same signals as the Cases/Surveys/Jira
  // explorer tabs, scoped to a single account), drawn as inline SVG — no
  // charting library, consistent with the rest of this no-build-step app.
  function trendChart(title, rows, months, stacks, keyFn, colorOf, showLegend = true) {
    const per = new Map(months.map((mo) => [mo, new Map(stacks.map((s) => [s, 0]))]));
    for (const x of rows) {
      const mm = per.get(x.month); if (!mm) continue;
      const k = keyFn(x);
      const key = mm.has(k) ? k : stacks[stacks.length - 1];
      mm.set(key, mm.get(key) + 1);
    }
    const series = stacks.map((s) => months.map((mo) => per.get(mo).get(s)));
    const max = maxOf(series.flat(), 1);
    const n = months.length;
    const W = 600, H = 150, padL = 6, padR = 6, padT = 10, padB = 20;
    const xOf = (i) => (n > 1 ? padL + (i / (n - 1)) * (W - padL - padR) : W / 2);
    const yOf = (v) => padT + (1 - v / max) * (H - padT - padB);

    const grid = [0, 0.5, 1]
      .map((f) => `<line x1="${padL}" x2="${W - padR}" y1="${(padT + f * (H - padT - padB)).toFixed(1)}" y2="${(padT + f * (H - padT - padB)).toFixed(1)}" class="trend-grid-line" />`)
      .join("");
    const labelStep = Math.max(1, Math.ceil(n / 8));
    const xLabels = months
      .map((mo, i) => (i % labelStep === 0 || i === n - 1)
        ? `<text x="${xOf(i).toFixed(1)}" y="${H - 5}" class="trend-axis-label" text-anchor="middle">${esc(monthLabel(mo))}</text>` : "")
      .join("");

    const lines = stacks.map((s, si) => {
      const vals = series[si];
      const pts = vals.map((v, i) => `${xOf(i).toFixed(1)},${yOf(v).toFixed(1)}`).join(" ");
      const dots = vals.map((v, i) => `<circle cx="${xOf(i).toFixed(1)}" cy="${yOf(v).toFixed(1)}" r="2.6" style="fill:${colorOf(s, si)}"><title>${esc(monthLabel(months[i]))} · ${esc(s)}: ${v}</title></circle>`).join("");
      return `<polyline points="${pts}" style="stroke:${colorOf(s, si)}" fill="none" stroke-width="2" stroke-linejoin="round" />${dots}`;
    }).join("");

    const legend = showLegend
      ? `<span class="legend">${stacks.map((s, i) => `<span><span class="swatch" style="background:${colorOf(s, i)}"></span>${esc(s)}</span>`).join("")}</span>`
      : "";
    const svg = `<svg viewBox="0 0 ${W} ${H}" class="trend-svg" preserveAspectRatio="none" role="img" aria-label="${esc(title)} trend">${grid}${lines}${xLabels}</svg>`;
    return `<div class="card flat"><h2>${esc(title)}</h2>${svg}${legend}</div>`;
  }

  function buildTrends(acct, f) {
    const mine = (list) => list.filter((x) => x.acct === acct && x.month >= f.from && x.month <= f.to);
    const months = DB.months.filter((mo) => mo >= f.from && mo <= f.to);
    const cases = mine(DB.cases), escs = mine(DB.esc), jiras = mine(DB.jira), surveys = mine(DB.surveys);
    const isRme = (x) => x.kind.startsWith("RME");

    // Escalations: a case counts once, in the month it first escalated
    // (matching how the "Escalated" KPI elsewhere counts them).
    const seen = new Set();
    const escMonths = [];
    for (const x of [...escs].sort((a, b) => a.t - b.t)) {
      if (seen.has(x.case)) continue;
      seen.add(x.case);
      escMonths.push({ month: x.month });
    }

    // Two at-a-glance charts, side by side, raw counts (no points): case
    // volume is typically much larger than the risk signals, so it gets its
    // own scale rather than drowning everything else out on a shared one.
    const newCasesChart = trendChart("New cases", cases.map((x) => ({ month: x.month })), months,
      ["New cases"], () => "New cases", () => "var(--accent)", false);

    const riskCats = ["Escalations", "Low surveys", "Engs", "RMEs"];
    const riskColors = {
      Escalations: "var(--sig-esc)", "Low surveys": "var(--sig-low)", Engs: "var(--sig-jira)", RMEs: "var(--sig-aged)",
    };
    const riskRows = [
      ...escMonths.map((x) => ({ month: x.month, cat: "Escalations" })),
      ...surveys.filter((x) => x.min <= f.low).map((x) => ({ month: x.month, cat: "Low surveys" })),
      ...jiras.filter((x) => !isRme(x)).map((x) => ({ month: x.month, cat: "Engs" })),
      ...jiras.filter(isRme).map((x) => ({ month: x.month, cat: "RMEs" })),
    ];
    const riskChart = trendChart("Risk signals", riskRows, months, riskCats, (x) => x.cat, (s) => riskColors[s]);
    const summary = newCasesChart + riskChart;

    // Detailed breakdowns, one signal per chart.
    const prioStacks = ["P1", "P2", "P3", "P4", "Not set"];
    const casesChart = trendChart("New cases by priority", cases, months, prioStacks,
      (x) => (prioStacks.includes(x.priority) ? x.priority : "Not set"),
      (s) => PRIO_COLORS[s] || "var(--muted)");

    const bandStacks = ["Low (≤ threshold)", "Passive", "Promoter"];
    const surveysChart = trendChart("Surveys by score", surveys, months, bandStacks,
      (x) => band(x, f), (s) => BAND_COLORS[s]);

    const kindsPresent = new Set(jiras.map((x) => x.kind));
    const kindStacks = ["TH", "ONCALL", "RME (SM)", "RME (RM)", "RME"].filter((k) => kindsPresent.has(k));
    const jiraChart = kindStacks.length
      ? trendChart("Engineering (Jira) tickets", jiras, months, kindStacks, (x) => x.kind, (s, i) => KIND_COLORS[s] || PALETTE[i % PALETTE.length])
      : `<div class="card flat"><h2>Engineering (Jira) tickets</h2><p class="meta">No Jira tickets in this period.</p></div>`;

    const escChart = trendChart("Escalated cases", escMonths, months, ["Escalated cases"],
      () => "Escalated cases", () => "var(--sig-esc)", false);

    return { summary, grid: [casesChart, surveysChart, jiraChart, escChart].join("") };
  }

  // ---------------- Excel export (full detail, one sheet per signal) ----------------
  const CASE_ROW = (x) => ({
    "Case Number": x.case, Opened: fmtWhen(x.t), Priority: x.prioText || x.priority,
    "Age (hours)": x.ageH, Subregion: x.subregion,
  });
  const JIRA_ROW = (x) => ({
    Key: x.key, Kind: x.kind, Type: x.type, Priority: x.priority, Status: x.status,
    "Case Number": x.case, Opened: fmtWhen(x.t), Closed: x.resolved ? fmtWhen(x.resolved) : "",
    Summary: x.summary, URL: x.url,
  });
  const SURVEY_ROW = (x, f) => ({
    "Survey Number": x.survey, "Case Number": x.case, Opened: fmtWhen(x.t),
    "Lowest score": x.min, Band: band(x, f), CSAT: x.csat,
    Scores: x.scores.map(([h, v]) => `${h}: ${v}`).join(" · "), Comment: x.comment,
  });
  const ESC_ROW = (x) => ({
    "Case Number": x.case, "Event time": fmtWhen(x.t), "Case owner": x.owner, "Owner region": x.ownerRegion,
  });

  // One workbook (4 sheets: New cases, Engineering, Surveys, Escalations)
  // covering one or more accounts. With more than one, an "Account" column
  // is added so rows from different customers can be told apart, sorted
  // and filtered in Excel.
  function buildWorkbook(accts, f) {
    const multi = accts.length > 1;
    const withAcct = (row, name) => (multi ? { Account: name, ...row } : row);
    const allCases = [], allJiras = [], allSurveys = [], allEscs = [];
    for (const acct of accts) {
      const info = accountInfo(acct, f);
      const name = info ? info.name : acct;
      const mine = (list) => list.filter((x) => x.acct === acct && x.month >= f.from && x.month <= f.to);
      mine(DB.cases).forEach((x) => allCases.push(withAcct(CASE_ROW(x), name)));
      mine(DB.jira).forEach((x) => allJiras.push(withAcct(JIRA_ROW(x), name)));
      mine(DB.surveys).forEach((x) => allSurveys.push(withAcct(SURVEY_ROW(x, f), name)));
      mine(DB.esc).forEach((x) => allEscs.push(withAcct(ESC_ROW(x), name)));
    }
    const sheet = (rows) => XLSX.utils.json_to_sheet(rows.length ? rows : [{ Note: "No rows in this period" }]);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, sheet(allCases), "New cases");
    XLSX.utils.book_append_sheet(wb, sheet(allJiras), "Engineering");
    XLSX.utils.book_append_sheet(wb, sheet(allSurveys), "Surveys");
    XLSX.utils.book_append_sheet(wb, sheet(allEscs), "Escalations");
    return wb;
  }

  function downloadWorkbook(accts, f) {
    if (typeof XLSX === "undefined") {
      alert("Excel export isn't available right now: the xlsx library failed to load (check network/proxy access to cdn.jsdelivr.net).");
      return;
    }
    const wb = buildWorkbook(accts, f);
    const label = accts.length === 1
      ? ((accountInfo(accts[0], f) || {}).name || "customer").replace(/[^\w.-]+/g, "_")
      : `${accts.length}_accounts`;
    XLSX.writeFile(wb, `${label}_${f.from}_to_${f.to}.xlsx`);
  }

  // Single account, from the drawer's "Export Excel" button.
  function exportExcel() {
    downloadWorkbook([drawerAcct], filters());
  }

  // One account's full report content (no points, account-team-facing).
  // `detail` is "detailed" (KPIs + summary charts + breakdown charts + case
  // timeline) or "condensed" (KPIs + summary charts only).
  function buildAccountSection(acct, f, detail) {
    const info = accountInfo(acct, f);
    const name = info ? info.name : acct;
    const sub = info ? `${info.region} · ${info.subregion} · ${monthLabel(f.from)} – ${monthLabel(f.to)}` : monthLabel(f.from) + " – " + monthLabel(f.to);
    const kpis = stripPoints(accountKpisHtml(acct, f));
    const trends = buildTrends(acct, f);

    let html = `
      <header class="r-head"><h1>${esc(name)} — Customer Report</h1><p class="meta">${esc(sub)} · generated ${new Date().toLocaleString()}</p></header>
      <div class="grid mini">${kpis}</div>
      <div class="trend-grid">${trends.summary}</div>
      <div class="trend-grid">${trends.grid}</div>
    `;
    // Condensed stops at the chart dashboard above -- the full picture an
    // account manager needs, one page's worth, without the granular
    // case-by-case history. Detailed adds that history below.
    if (detail === "detailed") {
      const timeline = stripPoints(timelineHtmlFor(acct, f, "signals"));
      html += `<h2>Case timeline</h2><ol class="timeline">${timeline}</ol>`;
    }
    return html;
  }

  function showReport(html) {
    $("r-sections").innerHTML = html;
    $("drawer").hidden = true;
    $("d-bg").hidden = false;
    $("report").hidden = false;
    $("report").scrollTop = 0;
  }

  // Single account, from the drawer's "Generate report" button.
  function openReport() {
    const f = filters();
    showReport(`<section class="report-section">${buildAccountSection(drawerAcct, f, "detailed")}</section>`);
  }

  // Multiple accounts, from the Report tab: one PDF, one section per
  // account, each starting on its own page when printed.
  function openMultiReport(accts, detail) {
    const f = filters();
    const html = accts.map((acct) => `<section class="report-section">${buildAccountSection(acct, f, detail)}</section>`).join("");
    showReport(html);
  }

  // ---------------- Report tab: pick any accounts, generate one combined PDF ----------------
  const rgSelected = new Set();
  let rgVisibleKeys = [];
  let rgShownCount = 0, rgVisibleCount = 0;

  function updateRgCount() {
    $("rg-count").textContent = `${rgSelected.size.toLocaleString()} selected · showing ${rgVisibleCount.toLocaleString()} of ${rgShownCount.toLocaleString()}`;
  }

  function renderReportGen() {
    const f = filters();
    $("rg-period").textContent = `${monthLabel(f.from)} – ${monthLabel(f.to)}`;
    const list = heatCompute(f, "account", true); // true: ignore any Heat map drill-down, always show every account
    const sq = keyOf($("rg-search").value);
    const shown = sq ? list.filter((e) => keyOf(e.label).includes(sq)) : list;
    const cap = 300;
    const visible = shown.slice(0, cap);
    rgVisibleKeys = visible.map((e) => e.key);
    rgShownCount = shown.length; rgVisibleCount = visible.length;
    updateRgCount();
    $("rg-list").innerHTML = visible.map((e) => `
      <label class="rg-row">
        <input type="checkbox" class="rg-check" data-rgacct="${esc(e.key)}" ${rgSelected.has(e.key) ? "checked" : ""}>
        <span class="rg-name">${esc(e.label)}</span>
        <span class="meta">${esc(e.region)}</span>
        ${e.points ? `<span class="meta">${Math.round(e.points).toLocaleString()} pts</span>` : ""}
      </label>
    `).join("") || `<p class="meta">No accounts match.</p>`;
  }

  // ---------------- tabs & wiring ----------------
  let currentTab = null;
  function showTab(name) {
    const tabs = [...document.querySelectorAll(".tabs button")];
    if (!tabs.some((t) => t.dataset.tab === name)) name = "esc";
    tabs.forEach((t) => t.setAttribute("aria-selected", t.dataset.tab === name));
    document.querySelectorAll(".tab-panel").forEach((p) => { p.hidden = p.dataset.panel !== name; });
    history.replaceState(null, "", `#${name}`);
    store.set("tab", name);
    currentTab = name;
    renderCurrent();
  }
  function renderCurrent() {
    if (!DB) return;
    try {
      if (currentTab === "heat") renderHeat();
      else if (currentTab === "report") renderReportGen();
      else if (EXPLORERS[currentTab]) renderExplorer(currentTab);
    } catch (e) { console.error(e); notice(`<strong>Something went wrong drawing this view:</strong> ${esc(e.message)}`, true); }
  }
  function renderAll() {
    if ($("f-from").value > $("f-to").value) $("f-to").value = $("f-from").value;
    store.set("filters", { from: $("f-from").value, region: $("f-region").value, aged: $("f-aged").value, low: $("f-low").value });
    renderCurrent();
  }

  function init() {
    for (const name of Object.keys(EXPLORERS)) setupExplorer(name);
    const hu = store.get("heatui", {});
    if (hu.level) $("hm-level").value = hu.level;
    if (hu.cols) $("hm-cols").value = hu.cols;
    if (hu.top) $("hm-top").value = hu.top;
    document.querySelectorAll("[data-p]").forEach((el) => {
      el.value = points[el.dataset.p];
      el.addEventListener("input", () => { points[el.dataset.p] = Math.max(0, +el.value || 0); store.set("points", points); renderCurrent(); });
    });
    $("hm-preset").addEventListener("click", () => {
      points = { ...DEFAULT_POINTS }; store.set("points", points);
      document.querySelectorAll("[data-p]").forEach((el) => { el.value = points[el.dataset.p]; });
      renderCurrent();
    });
    ["hm-level", "hm-cols", "hm-top"].forEach((id) => $(id).addEventListener("change", () => { if (id === "hm-level") heatState.drill = null; renderHeat(); }));
    $("hm-search").addEventListener("input", renderHeat);
    onSortClick(() => "heat-" + $("hm-cols").value, $("hm-head"), () => renderHeat());
    ["f-from", "f-to", "f-region", "f-aged", "f-low"].forEach((id) => $(id).addEventListener("change", renderAll));
    document.querySelectorAll(".tabs button").forEach((t) => t.addEventListener("click", () => showTab(t.dataset.tab)));
    document.addEventListener("click", (e) => {
      if ($("drawer").contains(e.target) || $("report").contains(e.target) || e.target.closest(".chip")) return;
      const a = e.target.closest("[data-acct]"); if (a) return openAccount(a.dataset.acct);
      const h = e.target.closest("[data-heat]"); if (h) return heatRowClick(h.dataset.heat);
    });
    $("d-close").addEventListener("click", closeDrawer);
    $("d-report").addEventListener("click", openReport);
    $("d-excel").addEventListener("click", exportExcel);
    $("r-back").addEventListener("click", closeDrawer);
    $("r-pdf").addEventListener("click", () => window.print());
    $("rg-search").addEventListener("input", renderReportGen);
    $("rg-list").addEventListener("change", (e) => {
      const cb = e.target.closest(".rg-check"); if (!cb) return;
      if (cb.checked) rgSelected.add(cb.dataset.rgacct); else rgSelected.delete(cb.dataset.rgacct);
      updateRgCount();
    });
    $("rg-select-all").addEventListener("click", () => { rgVisibleKeys.forEach((k) => rgSelected.add(k)); renderReportGen(); });
    $("rg-clear").addEventListener("click", () => { rgSelected.clear(); renderReportGen(); });
    $("rg-generate").addEventListener("click", () => {
      if (!rgSelected.size) return;
      openMultiReport([...rgSelected], $("rg-detail").value);
    });
    $("rg-excel").addEventListener("click", () => {
      if (!rgSelected.size) return;
      downloadWorkbook([...rgSelected], filters());
    });
    $("d-mode").addEventListener("change", () => { if (drawerAcct) renderThreads(drawerAcct, filters()); });
    $("d-bg").addEventListener("click", closeDrawer);
    document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeDrawer(); });
    $("h-refresh").addEventListener("click", load);
    showTab(location.hash.slice(1) || store.get("tab", "esc"));
    load();
  }
  init();
})();
