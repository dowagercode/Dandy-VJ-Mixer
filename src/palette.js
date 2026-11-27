// Command palette: '/' or ⌘K (Ctrl-K) opens a search over every control and
// action, by the names the arrangement gives them ('Mix FB Zoom', 'Layer 3 Fade',
// 'Wave 2 Amount'). Each result shows its value and MIDI mapping.
//
//   Enter     a control: go to it (mode, tab, card, 'more'), flash it and focus it,
//             so the arrow keys move it. An action: do it.
//   ⌥Enter    put that control back to its default
//   ⌘Enter    MIDI map mode, waiting on that control (the 'map' chip does the same)
//   ↑ ↓       move through the results; Esc closes
//
// main.js hands over the host: items() -> [{ label, kind, id?, keys?, run?, value(),
// mapping() }], and go(item), reset(item), map(item).
(function () {
  const MV = window.MV;
  const MAX = 40; // results shown

  let host = null;
  let items = [];
  let shown = [];
  let cur = 0;
  const ui = {};

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  // How well a query fits a label: higher is better, -1 is no match. A run of
  // the query inside the label beats scattered letters, a match at the start of a
  // word beats one inside it, and shorter labels win ties (so 'zoom' finds
  // 'Mix FB Zoom' before 'Layer 3 FB Zoom'). Every word of the query must match.
  function score(query, label) {
    const t = label.toLowerCase();
    let total = 0;
    for (const word of query.toLowerCase().split(/\s+/).filter(Boolean)) {
      const at = t.indexOf(word);
      if (at >= 0) {
        const start = at === 0 || /[\s·:(]/.test(t[at - 1]);
        total += 100 + (start ? 40 : 0) - at * 0.5;
        continue;
      }
      // Letters in order, anywhere: each one counts, more if it follows the last.
      let k = -1;
      let s = 0;
      for (const ch of word) {
        const next = t.indexOf(ch, k + 1);
        if (next < 0) return -1;
        s += next === k + 1 ? 6 : next === 0 || t[next - 1] === ' ' ? 4 : 1;
        k = next;
      }
      total += s;
    }
    return total - t.length * 0.3;
  }

  function search(q) {
    if (!q.trim()) return items.filter((x) => x.kind === 'action').slice(0, MAX);
    return items
      .map((x) => ({ x, s: score(q, x.label) }))
      .filter((r) => r.s >= 0)
      .sort((a, b) => b.s - a.s)
      .slice(0, MAX)
      .map((r) => r.x);
  }

  function draw() {
    ui.list.textContent = '';
    shown.forEach((item, i) => {
      const row = el('div', 'palrow' + (i === cur ? ' on' : ''));
      row.setAttribute('role', 'option');
      row.append(el('span', 'palkind', item.kind), el('span', 'pallabel', item.label));
      const value = item.value();
      if (value) row.append(el('span', 'palvalue', value));
      const mapped = item.mapping();
      if (mapped) row.append(el('span', 'palmap', mapped));
      if (item.keys) row.append(el('kbd', '', item.keys));
      if (item.id) {
        const chip = el('button', 'palchip', 'map');
        chip.title = 'MIDI map this (⌘Enter)';
        chip.addEventListener('click', (e) => { e.stopPropagation(); act(item, 'map'); });
        row.append(chip);
      }
      row.addEventListener('mousemove', () => { if (cur !== i) { cur = i; mark(); } });
      row.addEventListener('click', () => act(item, 'go'));
      ui.list.append(row);
    });
    if (!shown.length) ui.list.append(el('div', 'palempty', 'Nothing by that name.'));
  }

  function mark() {
    Array.from(ui.list.children).forEach((r, i) => r.classList.toggle('on', i === cur));
    const r = ui.list.children[cur];
    if (r && r.scrollIntoView) r.scrollIntoView({ block: 'nearest' });
  }

  function refresh() {
    shown = search(ui.input.value);
    cur = Math.min(cur, Math.max(0, shown.length - 1));
    draw();
  }

  function act(item, how) {
    if (!item) return;
    if (how === 'reset') {
      if (host.reset(item)) refresh(); // stays open, showing the value it went back to
      return;
    }
    close();
    if (how === 'map') host.map(item);
    else host.go(item);
  }

  function openPalette() {
    items = host.items();
    ui.root.hidden = false;
    ui.input.value = '';
    cur = 0;
    refresh();
    ui.input.focus();
  }

  function close() {
    ui.root.hidden = true;
    if (document.activeElement === ui.input) ui.input.blur();
  }

  MV.palette = {
    init(h) {
      host = h;
      ui.root = document.getElementById('palette');
      ui.input = document.getElementById('palInput');
      ui.list = document.getElementById('palList');
      ui.input.addEventListener('input', () => { cur = 0; refresh(); });
      // The palette's keys stay in the palette: the page's shortcuts ignore a text
      // field, and these are stopped here so nothing else hears them.
      ui.input.addEventListener('keydown', (e) => {
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          e.preventDefault();
          if (shown.length) cur = (cur + (e.key === 'ArrowDown' ? 1 : -1) + shown.length) % shown.length;
          mark();
        } else if (e.key === 'Enter') {
          e.preventDefault();
          act(shown[cur], e.altKey ? 'reset' : e.metaKey || e.ctrlKey ? 'map' : 'go');
        } else if (e.key === 'Escape') {
          e.preventDefault();
          close();
        } else return;
        e.stopPropagation();
      });
      // A click outside the box closes it.
      ui.root.addEventListener('pointerdown', (e) => { if (e.target === ui.root) close(); });
    },
    open: openPalette,
    close,
    get isOpen() { return !!ui.root && !ui.root.hidden; },
    // For tests: the labels shown now.
    labels: () => shown.map((x) => x.label),
    score,
  };
})();
