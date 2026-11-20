(() => {
  const JIRA_REFRESH_MS = 5 * 60 * 1000;
  const REGION_CLASS = { Netherlands: "r0", Spain: "r1" };
  const $ = (id) => document.getElementById(id);
  let tickets = [];

  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

  function hoursText(h) {
    if (h == null) return "–";
    if (h < 1) return `${Math.round(h * 60)}m`;
    if (h < 48) return `${h.toFixed(h < 10 ? 1 : 0)}h`;
    return `${(h / 24).toFixed(1)}d`;
  }

  function fmtDate(iso) {
    if (!iso) return "–";
    const d = new Date(iso.replace(/([+-]\d\d)(\d\d)$/, "$1:$2"));
    return d.toLocaleDateString(undefined, { day: "numeric", month: "short" }) + " " +
      d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  }

  function notice(html, bad) {
    const n = $("jira-notice");
    n.innerHTML = html;
    n.className = `card notice${bad ? " bad" : ""}`;
    n.hidden = false;
  }

  function renderDays(byDay) {
    const now = new Date();
    const y = now.getFullYear(), m = now.getMonth();
    const last = new Date(y, m + 1, 0).getDate();
    const max = Math.max(1, ...Object.values(byDay).map((r) => Object.values(r).reduce((a, b) => a + b, 0)));
    const box = $("j-days");
    box.innerHTML = "";
    for (let d = 1; d <= last; d++) {
      const key = `${y}-${String(m + 1).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
      const regions = byDay[key] || {};
      const total = Object.values(regions).reduce((a, b) => a + b, 0);
      const col = document.createElement("div");
      col.className = "day" + (d === now.getDate() ? " today" : "");
      col.title = `${key}: ${total} closed` +
        Object.entries(regions).map(([r, n]) => `\n${r}: ${n}`).join("");
      for (const [r, n] of Object.entries(regions).sort()) {
        const seg = document.createElement("div");
        seg.className = `seg ${REGION_CLASS[r] || "r2"}`;
        seg.style.height = `${(n / max) * 100}%`;
        col.append(seg);
      }
      if (d === 1 || d % 5 === 0 || d === last) {
        const lbl = document.createElement("span");
        lbl.className = "lbl"; lbl.textContent = d;
        col.append(lbl);
      }
      box.append(col);
    }
  }

  function renderAssignees(byAssignee) {
    const entries = Object.entries(byAssignee);
    const max = Math.max(1, ...entries.map(([, n]) => n));
    $("j-assignees").innerHTML = entries.length
      ? entries.map(([name, n]) => `
        <div class="hbar"><span class="name" title="${esc(name)}">${esc(name)}</span><span class="n">${n}</span>
        <div class="track"><div class="fill" style="width:${(n / max) * 100}%"></div></div></div>`).join("")
      : `<p class="empty">No tickets yet this month.</p>`;
  }

  function renderTable() {
    const q = $("j-filter").value.trim().toLowerCase();
    const rows = tickets.filter((t) => !q ||
      [t.key, t.summary, t.region, t.assignee, t.reporter].join(" ").toLowerCase().includes(q));
    $("j-table").innerHTML = rows.length
      ? rows.map((t) => `<tr>
          <td><a href="${esc(t.url)}" target="_blank" rel="noopener">${esc(t.key)}</a></td>
          <td>${esc(t.summary)}</td>
          <td class="nowrap"><span class="swatch ${REGION_CLASS[t.region] || "r2"}"></span>${esc(t.region)}</td>
          <td class="nowrap">${esc(t.assignee)}</td>
          <td class="nowrap">${esc(fmtDate(t.resolved))}</td>
          <td class="num">${esc(hoursText(t.resolution_hours))}</td></tr>`).join("")
      : `<tr><td colspan="6" class="empty">No matching tickets.</td></tr>`;
  }

  function render(d) {
    const nl = d.by_region.Netherlands || 0, es = d.by_region.Spain || 0;
    const pct = (n) => (d.total ? `${Math.round((100 * n) / d.total)}% of total` : "–");
    $("j-total").textContent = d.total;
    $("j-nl").textContent = nl; $("j-nl-pct").textContent = pct(nl);
    $("j-es").textContent = es; $("j-es-pct").textContent = pct(es);
    $("j-avg").textContent = hoursText(d.avg_resolution_hours);
    $("j-median").textContent = d.median_resolution_hours != null
      ? `median ${hoursText(d.median_resolution_hours)}, created → resolved` : "–";
    $("jira-link").href = d.jql_url;
    $("jira-updated").textContent = `updated ${new Date(d.fetched_at).toLocaleTimeString()}`;
    renderDays(d.by_day);
    renderAssignees(d.by_assignee);
    tickets = d.issues;
    renderTable();
    if (!d.region_field_found) {
      notice(`Couldn't find the <code>Reporter Region</code> field in Jira, so regions show as “Unknown”. ` +
        `Set <code>JIRA_REGION_FIELD</code> in <code>.env</code> to the exact field name.`);
    }
  }

  async function load(force) {
    const btn = $("jira-refresh");
    btn.disabled = true;
    try {
      const res = await fetch(`/api/jira${force ? "?refresh=true" : ""}`, { cache: "no-store" });
      const d = await res.json();
      $("jira-notice").hidden = true;
      if (!d.configured) {
        $("jira-body").hidden = true;
        $("jira-updated").textContent = "not connected";
        notice(`Jira isn't connected yet. On the VM, set <code>JIRA_URL</code> and <code>JIRA_TOKEN</code> in ` +
          `<code>~/dashboard/.env</code>, then run <code>docker compose up -d</code>.`);
        return;
      }
      if (d.error) {
        $("jira-updated").textContent = "error";
        notice(`<strong>Couldn't load Jira data.</strong> ${esc(d.error)}`, true);
        return;
      }
      $("jira-body").hidden = false;
      render(d);
    } catch (e) {
      notice(`<strong>Couldn't load Jira data.</strong> ${esc(e.message)}`, true);
    } finally {
      btn.disabled = false;
    }
  }

  $("jira-refresh").addEventListener("click", () => load(true));
  $("j-filter").addEventListener("input", renderTable);
  load(false);
  setInterval(() => load(false), JIRA_REFRESH_MS);
})();
