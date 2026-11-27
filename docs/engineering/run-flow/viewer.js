(function () {
  'use strict';
  const data = window.SHIPLOOP_RUN_FLOW;
  const snapshot = window.SHIPLOOP_RUN_SNAPSHOT || { files: {}, revision: 'unrecorded', dirty: true };
  const $ = id => document.getElementById(id);
  const NS = 'http://www.w3.org/2000/svg';
  const state = { mode: 'single', view: 'overview', node: null, outcome: 'info', zoom: 1, trail: [] };
  function html(tag, text, className) { const el = document.createElement(tag); if (text != null) el.textContent = text; if (className) el.className = className; return el; }
  function button(label, action, className) { const el = html('button', label, className); el.type = 'button'; el.addEventListener('click', action); return el; }
  function svg(tag, attrs, text) { const el = document.createElementNS(NS, tag); for (const [k, v] of Object.entries(attrs || {})) el.setAttribute(k, String(v)); if (text != null) el.textContent = text; return el; }
  function accessibleAction(el, action) { el.setAttribute('role', 'button'); el.setAttribute('tabindex', '0'); el.addEventListener('click', action); el.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); action(e); } }); }
  const currentView = () => state.view === 'overview' ? data.overview(state.mode) : data.views[state.view];
  function writeHash() { const p = new URLSearchParams({ view: state.view, mode: state.mode }); if (state.node) p.set('node', state.node); if (state.outcome !== 'info') p.set('outcome', state.outcome); history.replaceState(null, '', '#' + p); }
  function readHash() { const p = new URLSearchParams(location.hash.slice(1)); state.view = data.views[p.get('view')] ? p.get('view') : 'overview'; state.mode = ['single', 'serial', 'parallel'].includes(p.get('mode')) ? p.get('mode') : 'single'; state.node = p.get('node'); state.outcome = ['pass', 'fail'].includes(p.get('outcome')) ? p.get('outcome') : 'info'; }
  function navigate(id, nodeId = null, outcome = 'info') {
    if (id !== 'overview' && !data.views[id]) return;
    if (id !== state.view) state.trail.push({ view: state.view, node: state.node, outcome: state.outcome });
    state.view = id; state.node = nodeId; state.outcome = outcome; state.zoom = 1;
    render(); $('canvas').scrollTop = 0; document.querySelector('main').scrollTop = 0;
    if (id !== 'overview' || state.mode === 'parallel') $('canvas').scrollLeft = 0;
    if (nodeId && matchMedia('(max-width:1100px)').matches) $('inspector').scrollIntoView({ block: 'start' });
  }
  function select(nodeId, outcome = 'info') { state.node = nodeId; state.outcome = outcome; writeHash(); draw(); inspect(); if (matchMedia('(max-width:1100px)').matches) $('inspector').scrollIntoView({ block: 'start' }); }
  function sourceList(refs, target) {
    if (!refs || !refs.length) return;
    target.append(html('h3', '源码依据'));
    const list = html('ul', null, 'source-list');
    [...new Set(refs)].forEach(id => {
      const ref = data.sources[id], recorded = snapshot.files[id]; if (!ref) return;
      const li = html('li'); const a = html('a', ref.path + (recorded ? ':' + recorded.line : ''));
      a.href = '../../../' + ref.path + (recorded ? '#L' + recorded.line : ''); a.target = '_blank'; a.rel = 'noopener';
      li.append(a); li.append(html('small', recorded ? `审阅内容 ${recorded.sha256.slice(0, 12)} · 锚点 ${ref.anchor}` : '尚未记录源码快照')); list.append(li);
    }); target.append(list);
  }
  function drill(target, viewId, label) { if (viewId && data.views[viewId] && viewId !== state.view) target.append(button((label || data.views[viewId].title) + ' ↗', () => navigate(viewId), 'drill-button')); }
  function inspect() {
    const view = currentView(), n = view.nodes.find(item => item.id === state.node), pane = $('inspector'); pane.replaceChildren(); pane.scrollTop = 0; pane.dataset.outcome = state.outcome;
    const header = html('div', null, 'inspector-header'); const heading = html('div');
    heading.append(html('p', n ? (n.gate ? '判断详情' : '节点详情') : '阅读当前链路', 'inspector-kicker'));
    heading.append(html('h2', n ? n.title : view.title)); header.append(heading);
    header.append(button('返回图 ↑', () => $('canvas').scrollIntoView({ block: 'start' }), 'inspector-jump')); pane.append(header);
    if (!n) {
      pane.append(html('p', view.summary, 'summary'));
      pane.append(html('h3', '当前范围'));
      const list = html('ul', null, 'overview-list');
      const tips = ['节点的 ↗ 进入下一层，左上角返回。', '判断仅展示通过 / 不通过；原因、状态去向和正式处理动作在这里展开。', '不通过可能表示正常等待、失败、人工事项或停止未知，不能统一当成报错。', '本页不展示生产实时状态，也不会发出任何执行命令。'];
      tips.forEach(text => list.append(html('li', text))); pane.append(list);
      const states = html('div', null, 'state-row'); ['queued 等待', 'paused 可恢复', 'failed 历史终态', 'uncertain 隔离', 'succeeded 交付'].forEach(text => states.append(html('span', text))); pane.append(states);
      pane.append(html('h3', '当前限制 / 待审查点'));
      data.issues.forEach(issue => pane.append(button(issue.title + ' ↗', () => openGate(issue.view, issue.gate), 'drill-button')));
      pane.append(html('p', `审阅日期 ${data.reviewedAt}。基于 ${snapshot.revision.slice(0, 12)}${snapshot.dirty ? ' + 未提交工作区内容' : ''}；每个来源另记内容哈希，不能将修复误认作都已提交。`, 'snapshot-info'));
      return;
    }
    if (n.detail) pane.append(html('p', n.detail, 'summary'));
    drill(pane, n.view);
    if (!n.gate) { if (n.next) pane.append(button('查看下一节点 →', () => select(n.next), 'drill-button')); sourceList(n.refs || [], pane); return; }
    const gate = data.gates[n.gate];
    const tabs = html('div', null, 'outcome-tabs'); tabs.setAttribute('role', 'tablist');
    [['info', '参与判断'], ['pass', '通过'], ['fail', `不通过 · ${gate.failures.length}`]].forEach(([kind, text]) => { const b = button(text, () => select(n.id, kind), kind === 'fail' ? 'fail' : ''); b.setAttribute('role', 'tab'); b.setAttribute('aria-selected', String(state.outcome === kind)); tabs.append(b); }); pane.append(tabs);
    if (state.outcome === 'info') { pane.append(html('h3', '元数据、配置与外部因素')); const inputs = html('ul', null, 'input-list'); gate.inputs.forEach(text => inputs.append(html('li', text))); pane.append(inputs); }
    if (state.outcome === 'pass') { const list = html('ul', null, 'pass-list'); gate.pass.forEach(text => list.append(html('li', text))); pane.append(list); if (n.next) pane.append(button('查看通过后的节点 →', () => select(n.next), 'drill-button')); }
    if (state.outcome === 'fail') gate.failures.forEach(reason => {
      const item = html('section', null, 'reason'); item.append(html('code', reason.code)); item.append(html('h4', reason.title));
      [['条件', reason.when], ['去向', reason.effect], ['处理', reason.action]].forEach(([label, text]) => { const p = html('p'); p.append(html('strong', label + '：')); p.append(document.createTextNode(text)); item.append(p); });
      if (reason.view && data.views[reason.view]) item.append(button('查看' + data.views[reason.view].title + ' ↗', () => navigate(reason.view), 'reason-action'));
      pane.append(item);
    });
    if (gate.note) pane.append(html('p', gate.note, 'caution'));
    sourceList(gate.refs, pane);
  }
  function wrap(text, units = 19) {
    const lines = []; let line = '', width = 0;
    const tokens = text.match(/[A-Za-z0-9_./:-]+|./gu) || [];
    for (const token of tokens) {
      const parts = token.length * .55 > units ? [...token] : [token];
      for (const part of parts) {
        const w = [...part].reduce((sum, char) => sum + (/[\u0000-\u00ff]/.test(char) ? .55 : 1), 0);
        if (width + w > units && line.trim()) { lines.push(line.trim()); line = ''; width = 0; }
        line += part; width += w;
      }
    }
    if (line.trim()) lines.push(line.trim()); return lines;
  }
  function draw() {
    const view = currentView(), overview = state.view === 'overview';
    const parallel = overview && state.mode === 'parallel';
    const pitchX = overview ? 276 : 330, pitchY = overview ? 125 : 132, width = overview ? (parallel ? 870 : 560) : 760;
    const positions = new Map(view.nodes.map(n => [n.id, { x: overview && !parallel ? 145 : 25 + (overview ? n.col : n.offPath ? 1 : 0) * pitchX, y: 28 + n.row * pitchY, w: parallel ? 240 : 270, h: 82 }]));
    const height = 50 + (Math.max(...view.nodes.map(n => n.row)) + 1) * pitchY;
    const root = svg('svg', { viewBox: `0 0 ${width} ${height}`, role: 'group', 'data-layout': overview && !parallel ? 'overview-simple' : 'expanded', 'aria-label': view.title, xmlns: NS });
    root.style.width = state.zoom === 1 ? '100%' : `${state.zoom * 100}%`;
    const title = svg('title', {}, view.title); root.append(title);
    const defs = svg('defs'); const marker = svg('marker', { id: 'arrow', viewBox: '0 0 10 10', refX: 9, refY: 5, markerWidth: 6, markerHeight: 6, orient: 'auto-start-reverse' }); marker.append(svg('path', { d: 'M 0 0 L 10 5 L 0 10 z', fill: '#94ada6' })); defs.append(marker); root.append(defs);
    const lines = svg('g'), nodes = svg('g'), controls = svg('g');
    view.edges.forEach(e => {
      const a = positions.get(e.from), b = positions.get(e.to); if (!a || !b) return;
      const selected = state.node === e.from && state.outcome === 'pass'; let d;
      if (b.y > a.y && a.x === b.x) d = `M${a.x + a.w / 2},${a.y + a.h} V${b.y - 4}`;
      else if (b.y <= a.y) { const x = width - 18; d = `M${a.x + a.w / 2},${a.y + a.h} V${a.y + a.h + 16} H${x} V${b.y - 14} H${b.x + b.w / 2} V${b.y - 4}`; }
      else { const middle = a.y + a.h + (b.y - a.y - a.h) / 2; d = `M${a.x + a.w / 2},${a.y + a.h} V${middle} H${b.x + b.w / 2} V${b.y - 4}`; }
      lines.append(svg('path', { d, class: `flow-edge${b.y <= a.y ? ' return' : ''}${selected ? ' selected' : ''}`, 'data-from': e.from, 'data-to': e.to, 'marker-end': 'url(#arrow)' }));
      if (e.outcome === 'pass') {
        const x = a.x + a.w / 2, y = a.y + a.h + 25; const g = svg('g', { class: `edge-control${selected ? ' active' : ''}`, 'aria-label': view.nodes.find(n => n.id === e.from).title + '：通过' });
        g.append(svg('rect', { x: x - 24, y: y - 10, width: 48, height: 20 })); g.append(svg('text', { x, y }, '通过')); accessibleAction(g, () => select(e.from, 'pass')); controls.append(g);
      } else if (e.label) {
        const x = (a.x + a.w / 2 + b.x + b.w / 2) / 2, y = a.y + a.h + 29; lines.append(svg('text', { x, y, class: 'edge-label', 'text-anchor': 'middle' }, e.label));
      }
    });
    view.nodes.forEach(n => {
      const p = positions.get(n.id), selected = n.id === state.node, gate = n.gate && data.gates[n.gate];
      const g = svg('g', { class: `flow-node${gate ? ' gate' : ''}${n.kind === 'terminal' ? ' terminal' : ''}${selected ? ' selected' : ''}`, 'data-node': n.id, 'aria-label': n.title });
      g.append(svg('rect', { x: p.x, y: p.y, width: p.w, height: p.h, class: 'node-box' }));
      const kicker = gate ? `判断 · ${n.gate}` : n.kind === 'terminal' ? '阶段出口' : n.offPath ? '条件分支 / 循环' : n.view ? '下钻阶段' : '流程';
      g.append(svg('text', { x: p.x + 12, y: p.y + 17, class: 'node-kicker' }, kicker));
      const titleLines = wrap(n.title, overview ? 16 : 18); const startY = p.y + (titleLines.length > 1 ? 40 : 46);
      titleLines.forEach((line, i) => g.append(svg('text', { x: p.x + p.w / 2, y: startY + i * 18, class: 'node-title' }, line)));
      accessibleAction(g, () => select(n.id)); nodes.append(g);
      if (n.view && n.view !== state.view) { const link = svg('g', { class: 'view-link', 'aria-label': `进入${data.views[n.view].title}` }); link.append(svg('rect', { x: p.x + p.w - 42, y: p.y + 1, width: 40, height: 28, rx: 4 })); link.append(svg('text', { x: p.x + p.w - 13, y: p.y + 20, class: 'node-view' }, '↗')); accessibleAction(link, event => { event?.stopPropagation(); navigate(n.view); }); controls.append(link); }
      if (gate) {
        const x = p.x + p.w + 62, y = p.y + p.h / 2;
        const branch = n.failNext && positions.get(n.failNext);
        const failurePath = branch ? `M${p.x + p.w},${y} H${x} V${branch.y - 20} H${branch.x + branch.w / 2} V${branch.y - 4}` : `M${p.x + p.w},${y} H${x - 33}`;
        lines.append(svg('path', { d: failurePath, class: 'failure-stub', ...(branch ? { 'marker-end': 'url(#arrow)' } : {}) }));
        const failure = svg('g', { class: `edge-control fail${selected && state.outcome === 'fail' ? ' active' : ''}`, 'data-failure': n.id, 'aria-label': `${n.title}：不通过，${gate.failures.length}种原因` });
        failure.append(svg('rect', { x: x - 33, y: y - 13, width: 66, height: 26 })); failure.append(svg('text', { x, y }, '不通过'));
        accessibleAction(failure, () => select(n.id, 'fail')); controls.append(failure);
        controls.append(svg('text', { x, y: y + 29, class: 'failure-note', 'text-anchor': 'middle' }, `${gate.failures.length} 项原因 / 去向`));
      }
    });
    root.append(lines, nodes, controls); $('canvas').replaceChildren(root);
    if (overview && !parallel) $('canvas').scrollLeft = Math.max(0, (root.getBoundingClientRect().width - $('canvas').clientWidth) / 2);
  }
  function openGate(viewId, gateId) { const view = data.views[viewId], n = view.nodes.find(n => n.gate === gateId); navigate(viewId, n?.id || null, 'fail'); }
  function renderNavigation() {
    const nav = $('navigation'); nav.replaceChildren();
    const items = ['overview', ...data.navigation];
    items.forEach((id, i) => { if (i === 1 || id === 'stop') nav.append(html('p', i === 1 ? '执行与交付' : '控制与恢复', 'nav-group')); const b = button('', () => navigate(id), state.view === id ? 'current' : ''); b.append(html('span', i === 0 ? '00' : String(i).padStart(2, '0'))); b.append(html('span', id === 'overview' ? '完整链路总览' : data.views[id].title.replace('单 Feature 内的 ', '').replace('与执行授权', '').replace('原 Run 恢复', '恢复原 Run'))); nav.append(b); });
    document.querySelectorAll('[data-mode]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.mode === state.mode)));
  }
  function render() {
    const view = currentView(); if (!view.nodes.some(n => n.id === state.node)) { state.node = null; state.outcome = 'info'; }
    $('view-title').textContent = view.title; $('view-summary').textContent = view.summary;
    $('view-number').textContent = state.view === 'overview' ? '00 / 全链路总览' : `${String(data.navigation.indexOf(state.view) + 1).padStart(2, '0')} / 阶段子图`;
    const crumbs = $('breadcrumbs'); crumbs.replaceChildren(); crumbs.append(button('总览', () => { state.trail = []; navigate('overview'); }));
    if (state.view !== 'overview') { crumbs.append(html('span', '/')); crumbs.append(html('span', view.title)); }
    $('back').disabled = state.view === 'overview' && !state.trail.length;
    $('notes').replaceChildren(...view.notes.map(text => html('li', text)));
    renderNavigation(); draw(); inspect(); writeHash();
  }
  $('back').addEventListener('click', () => { const prior = state.trail.pop(); if (prior) { Object.assign(state, prior, { zoom: 1 }); render(); } else navigate('overview'); });
  document.querySelectorAll('[data-mode]').forEach(b => b.addEventListener('click', () => { state.mode = b.dataset.mode; state.view = 'overview'; state.node = null; state.outcome = 'info'; state.trail = []; state.zoom = 1; render(); }));
  document.querySelectorAll('[data-view]').forEach(b => b.addEventListener('click', () => navigate(b.dataset.view)));
  $('zoom-in').addEventListener('click', () => { state.zoom = Math.min(2, state.zoom + .2); draw(); });
  $('zoom-out').addEventListener('click', () => { state.zoom = Math.max(.6, state.zoom - .2); draw(); });
  $('zoom-fit').addEventListener('click', () => { state.zoom = 1; draw(); });
  $('search').addEventListener('input', event => {
    const query = event.target.value.trim().toLowerCase(), results = $('search-results'); results.replaceChildren(); results.hidden = !query; $('navigation').hidden = Boolean(query); if (!query) return;
    const found = [];
    for (const view of Object.values(data.views)) for (const n of view.nodes) {
      const gate = n.gate && data.gates[n.gate];
      if (gate) {
        const common = [gate.title, ...gate.inputs, gate.note].join(' ').toLowerCase().includes(query);
        for (const reason of gate.failures) if (common || Object.values(reason).join(' ').toLowerCase().includes(query)) found.push({ view: view.id, node: n.id, title: reason.title, code: reason.code, outcome: 'fail' });
        if (!found.some(f => f.view === view.id && f.node === n.id) && gate.pass.join(' ').toLowerCase().includes(query)) found.push({ view: view.id, node: n.id, title: gate.title, code: '通过条件', outcome: 'pass' });
      } else if ([n.title, n.detail || ''].join(' ').toLowerCase().includes(query)) found.push({ view: view.id, node: n.id, title: n.title, code: '流程节点', outcome: 'info' });
    }
    if (!found.length) results.append(html('p', '未找到匹配项'));
    found.slice(0, 60).forEach(item => { const b = button('', () => { $('search').value = ''; results.hidden = true; $('navigation').hidden = false; navigate(item.view, item.node, item.outcome); }, 'search-result'); b.append(html('span', item.title)); b.append(html('small', item.code + ' · ' + data.views[item.view].title)); results.append(b); });
  });
  $('issues').replaceChildren(...data.issues.map(issue => button(issue.title, () => openGate(issue.view, issue.gate))));
  $('snapshot-label').textContent = `${data.reviewedAt} 审阅 · ${snapshot.revision.slice(0, 8)}${snapshot.dirty ? ' + 工作区修复' : ''} · 离线静态图`;
  $('coverage').textContent = `${data.navigation.length} 个子图 · ${Object.keys(data.gates).length} 类判断 · ${Object.values(data.gates).reduce((n, g) => n + g.failures.length, 0)} 项原因`;
  window.addEventListener('hashchange', () => { readHash(); render(); });
  readHash(); render();
}());
