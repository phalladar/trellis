// The In flight view: every project and computer at once, in four lanes that say what a row
// needs from the owner. Sessions and unpushed work are live rows from /api/inflight; cards
// that wait on the owner come from every remembered board, folded below them. app.js passes
// its helpers in, so this file holds only the view.

const LANES = [
  { h: 'ask', name: 'Needs your answer', empty: 'Nothing is waiting for an answer.' },
  { h: 'do', name: 'Yours to test or do', empty: 'Nothing to test or do.' },
  { h: 'run', name: 'Running without you', empty: 'Nothing is running.' },
  { h: 'loose', name: 'Loose ends', empty: 'Everything is pushed and committed.' },
];
const FOLDS = {
  late: ['From more than a week ago', ''],
  settled: ['Probably settled', 'Git suggests these were dealt with somewhere else.'],
  lost: ['Was running at the last report', 'That computer went silent, so these may have finished or stopped.'],
  past: ['Finished or quiet', ''],
};

export function createInflight({ el, api, ago, kindBadge, setStatus, openCardOn, openJoint, isOpen }) {
  const box = document.querySelector('#inflight');
  const button = document.querySelector('#inflight-button');
  const badge = document.querySelector('#inflight-badge');
  let data = null;
  let project = '';
  let words = [];
  let undo = null;
  let undoTimer = null;
  const unfolded = new Set();

  const matches = (name, ...texts) => (!project || name === project)
    && words.every(word => texts.some(text => String(text ?? '').toLowerCase().includes(word)));

  async function load() {
    try { show(await api('GET', '/api/inflight')); } catch (error) { if (isOpen()) setStatus(error.message, true); }
  }

  function show(next) {
    data = next;
    button.hidden = data.available === false;
    const waiting = data.counts ? data.counts.ask + data.counts.do : 0;
    badge.hidden = !waiting;
    badge.textContent = waiting > 99 ? '99+' : String(waiting);
    button.title = data.on ? `${data.counts.ask} need an answer, ${data.counts.do} to test or do, ${data.counts.run} running` : 'What is in flight in every project';
    if (isOpen()) render();
  }

  async function hide(row, back = false) {
    try {
      const next = await api('POST', '/api/inflight/hide', { key: row.key, q: row.q, undo: back });
      clearTimeout(undoTimer);
      undo = back ? null : row;
      if (undo) undoTimer = setTimeout(() => { undo = null; if (isOpen()) render(); }, 12_000);
      show(next);
    } catch (error) { setStatus(error.message, true); }
  }

  function liveRow(row) {
    const verb = row.kind === 'repo' ? (row.at ? 'Last change' : '') : row.review ? 'Ready for you to look at' : { ask: 'Asked', do: 'Asked', run: 'Last update' }[row.h] ?? (row.c === 'done' ? 'Finished' : 'Went quiet');
    const from = row.title && row.title !== row.t ? row.title : '';
    const facts = [row.goesOn && 'Still running', row.runs && `${row.runs} runs`, row.term && 'In a terminal', ...(row.why || [])].filter(Boolean);
    const canHide = row.h !== 'run' && row.h !== 'past';
    return el('article', { class: `card flight-row flight-${row.h}` },
      el('div', { class: 'card-top flight-top' },
        el('span', {}, el('b', {}, row.p || 'General'), ` · ${row.m}`),
        verb ? el('span', { title: row.at ? new Date(row.at).toLocaleString() : undefined }, row.at ? `${verb} ${ago(row.at)}` : verb) : null),
      el('div', { class: 'card-title' }, row.t),
      from ? el('div', { class: 'flight-from' }, from) : null,
      row.more ? el('div', { class: 'flight-from' }, row.more) : null,
      facts.length ? el('div', { class: 'card-meta' }, ...facts.map(fact => el('span', {}, fact))) : null,
      row.id || canHide ? el('div', { class: 'flight-actions' },
        row.id ? el('a', { class: 'flight-open', href: `claude://claude.ai/epitaxy/${row.id}`, dataset: { focus: `open:${row.key}` } }, 'Open in Claude') : null,
        canHide ? el('button', { type: 'button', class: 'ghost', title: row.kind === 'repo' ? 'Hide this until it changes' : 'Hide this until the session asks something new', dataset: { focus: `hide:${row.key}` }, onclick: () => hide(row) }, 'Hide') : null) : null);
  }

  function cardRow(board, card) {
    return el('button', { type: 'button', class: `card flight-card kind-${card.kind}`, dataset: { focus: `card:${board.slug}:${card.id}` }, onclick: () => openCardOn(board, card.id) },
      el('span', { class: 'card-top' }, kindBadge(card.kind), el('span', { class: 'card-id' }, `#${card.id}`)),
      el('span', { class: 'card-title' }, card.title),
      el('span', { class: 'flight-from' }, card.list));
  }

  function fold(key, name, hint, items) {
    const node = el('details', { class: 'flight-fold', open: unfolded.has(key) || Boolean(words.length) },
      el('summary', { dataset: { focus: `fold:${key}` } }, name, ' ', el('span', { class: 'count' }, items.length)),
      hint ? el('p', { class: 'flight-note' }, hint) : null, ...items);
    node.addEventListener('toggle', () => { if (words.length) return; if (node.open) unfolded.add(key); else unfolded.delete(key); });
    return node;
  }

  function lane({ h, name, empty }) {
    const rows = data.rows.filter(row => (row.h === h || (h === 'run' && row.h === 'past')) && matches(row.p || 'General', row.t, row.title, row.more, row.p, row.m));
    const live = rows.filter(row => !row.g && row.h === h);
    const folded = Object.keys(FOLDS).map(group => [group, rows.filter(row => (row.h === 'past' ? 'past' : row.g) === group)]).filter(([, items]) => items.length);
    const boards = data.boards.map(board => [board, board.cards.filter(card => card.h === h && matches(board.name, card.title, card.list, `#${card.id}`, board.name))]).filter(([, cards]) => cards.length);
    const cards = boards.reduce((total, [, items]) => total + items.length, 0);
    const late = folded.find(([group]) => group === 'late')?.[1].length || 0;
    const joint = h === 'do' && !words.length ? data.boards.filter(board => board.joint && (!project || board.name === project)) : [];
    return el('section', { class: 'lane flight-lane', dataset: { lane: h } },
      el('header', { class: 'lane-head' }, el('h2', {}, name), el('span', { class: 'count' }, [live.length + late && cards ? `${live.length + late} live` : live.length + late || !cards ? live.length + late : '', cards ? `${cards} card${cards === 1 ? '' : 's'}` : ''].filter(part => part !== '').join(' · '))),
      el('div', { class: 'lane-cards' },
        ...live.map(liveRow),
        !live.length && !folded.length && !cards ? el('p', { class: 'flight-note' }, data.on ? empty : 'No cards here.') : null,
        ...boards.map(([board, items]) => fold(`${h}:${board.slug}`, `${board.name} cards`, '', items.map(card => cardRow(board, card)))),
        ...folded.map(([group, items]) => fold(`${h}:${group}`, ...FOLDS[group], items.map(liveRow))),
        joint.length ? el('p', { class: 'flight-note' }, 'Joint cards, which an agent builds and you approve: ',
          ...joint.flatMap(board => [' ', el('button', { type: 'button', class: 'ghost link-button', onclick: () => openJoint(board) }, `${board.name} ${board.joint}`)])) : null));
  }

  function setUp() {
    const input = el('input', { type: 'text', id: 'inflight-machine', 'aria-label': 'Name for this computer', maxlength: 40 });
    input.value = data.suggested || '';
    return el('form', { class: 'flight-setup', onsubmit: async event => {
      event.preventDefault();
      setStatus('Looking at this computer…');
      try { show(await api('POST', '/api/inflight/setup', { machine: input.value.trim() })); setStatus('In flight is on'); } catch (error) { setStatus(error.message, true); }
    } },
    el('span', {}, 'Live sessions are off on this computer. Turned on, Trellis reads the Claude app’s session list and your git repositories here once a minute while it is open.'),
    el('label', {}, 'Call this computer ', input), el('button', { type: 'submit', class: 'primary' }, 'Turn on'));
  }

  function bar() {
    const names = [...new Set([...data.rows.map(row => row.p || 'General'), ...data.boards.map(board => board.name)])].sort((a, b) => a.localeCompare(b));
    if (project && !names.includes(project)) names.push(project);
    const select = el('select', { 'aria-label': 'Filter by project', dataset: { focus: 'project' }, onchange: event => { project = event.target.value; render(); } },
      el('option', { value: '' }, 'Every project'), ...names.map(name => el('option', { value: name }, name)));
    select.value = project;
    return el('div', { class: 'flight-bar' }, select,
      ...data.machines.map(machine => el('span', { class: machine.late || machine.warnings.length ? 'late' : '', title: machine.warnings.join('\n') || undefined },
        `${machine.m} ${machine.late ? 'stopped reporting' : 'reported'} ${ago(machine.at)}${machine.warnings.length ? ` · ${machine.warnings.length} not readable` : ''}`)),
      data.error ? el('span', { class: 'late' }, data.error) : null,
      undo ? el('span', { class: 'flight-undo' }, 'Hidden until it changes. ', el('button', { type: 'button', class: 'ghost link-button', dataset: { focus: 'undo' }, onclick: () => hide(undo, true) }, 'Undo')) : null);
  }

  function render() {
    if (!data || data.available === false) return;
    const focused = box.contains(document.activeElement) ? document.activeElement.dataset.focus : null;
    // Typing the computer's name must survive a refresh.
    if (document.activeElement?.id === 'inflight-machine' && !data.on) return;
    const scrolls = new Map([...box.querySelectorAll('.flight-lane')].map(node => [node.dataset.lane, node.querySelector('.lane-cards').scrollTop]));
    const lanes = el('div', { class: 'lanes flight-lanes' }, ...LANES.map(lane));
    box.replaceChildren(bar(), ...(data.on ? [] : [setUp()]), lanes);
    for (const node of lanes.children) node.querySelector('.lane-cards').scrollTop = scrolls.get(node.dataset.lane) || 0;
    if (focused) box.querySelector(`[data-focus="${CSS.escape(focused)}"]`)?.focus({ preventScroll: true });
  }

  function search(text) {
    words = text.toLowerCase().split(/\s+/).filter(Boolean);
    render();
  }

  setInterval(() => { if (isOpen() && !document.hidden) render(); }, 60_000);
  return { load, render, search };
}
