(() => {
  const tabs = [...document.querySelectorAll(".tabs button")];
  const panels = [...document.querySelectorAll(".tab-panel")];
  function show(name) {
    if (!tabs.some((t) => t.dataset.tab === name)) name = tabs[0].dataset.tab;
    tabs.forEach((t) => t.setAttribute("aria-selected", t.dataset.tab === name));
    panels.forEach((p) => { p.hidden = p.dataset.panel !== name; });
    history.replaceState(null, "", `#${name}`);
    try { localStorage.setItem("tab", name); } catch (e) {}
  }
  tabs.forEach((t) => t.addEventListener("click", () => show(t.dataset.tab)));
  let start = location.hash.slice(1);
  if (!start) { try { start = localStorage.getItem("tab"); } catch (e) {} }
  show(start);
})();
