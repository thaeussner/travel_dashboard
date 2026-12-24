// Emissions page: dashboard for everyone (numbers precomputed in Python), trip editor for the owner.
import * as store from './store.js';
import { openForm } from './editor.js';
import {
  $, $$, nf, sig, neg, mass, range, tonnes, kmFmt, gpkm, fmtDate, todayISO, loadJSON, initChrome,
  showTip, hideTip, bindTip, css, svgIn, logTicks, logMinor, minorMarks, tickKg, intervalMark, makeTable, wireTableToggles, appendLinked,
  onResize, onThemeChange, toast,
} from './common.js';

const [META, DATA] = await Promise.all([loadJSON('../data/meta.json'), loadJSON('../data/emissions.json')]);
const DIMS = ['level', 'alloc', 'occ', 'nonco2'];
const RECOMMENDED = { level: 'destination', alloc: 'iso', occ: 'observed', nonco2: 'full', scope: 'all', ...(DATA?.defaults || {}) };
const S = { ...RECOMMENDED };
const MODE_LABEL = {
  train: 'train', bus: 'bus', coach: 'coach', ferry: 'ferry', fast_ferry: 'fast ferry', plane: 'flight',
  car: 'car', taxi: 'taxi', sail: 'sailing', bike: 'bike', walk: 'walk', other: 'other',
};
const MODES = META?.modes || Object.keys(MODE_LABEL);

const WP = new Map((DATA?.waypoints || []).map(w => [w.id, w]));
const OPT = new Map((DATA?.options || []).map(o => [o.id, o]));
const TR = new Map((DATA?.travels || []).map(t => [t.id, t]));
const wpName = id => WP.get(id)?.name || id;
const shortName = n => String(n || '').split(',')[0];

// keys into the precomputed variants
const kFull = (s = S) => `${s.alloc}|${s.occ}|${s.nonco2}`;
const kTot = (s = S) => `${s.level}|${kFull(s)}|${s.scope}`;
const tKey = t => t.dims.map(d => S[d]).join('|');
const tq = t => t.q[tKey(t)];
const inScope = d => S.scope === 'all' || !d.planned;
const journeys = () => (DATA?.journeys?.[S.level] || []).filter(inScope);
const opt = (dim, id) => DATA.lenses[dim].options.find(o => o.id === id);
const lensText = (s = S) => DIMS.map(d => opt(d, s[d]).label).join(' · ');
const legLabel = t => t.vehicle || MODE_LABEL[t.mode] || t.mode;
const placeName = p => shortName(WP.has(p) ? wpName(p) : p);
/** A row's end as shown: the airport code for flights (resolved by the build), else the place name. */
const pointOf = (r, end) => (r.mode === 'plane' && r[`${end}_code`]) || placeName(r[end]);
function optionPoints(o) {
  const rows = o.rows.map(id => TR.get(id)).filter(Boolean);
  if (!rows.length) return [];
  return [pointOf(rows[0], 'from'), ...rows.map(r => pointOf(r, 'to'))];
}
function optionSummary(o) {   // e.g. "flight via BCN"
  const rows = o.rows.map(id => TR.get(id)).filter(Boolean);
  const modes = [...new Set(rows.map(r => MODE_LABEL[r.mode] || r.mode))].join(' + ');
  const via = optionPoints(o).slice(1, -1);
  return via.length ? `${modes} via ${via.join(', ')}` : modes;
}
function optionRoute(o) {     // e.g. "ZRH via BCN to SPC"
  const p = optionPoints(o);
  if (p.length < 2) return '';
  return p.length > 2 ? `${p[0]} via ${p.slice(1, -1).join(', ')} to ${p.at(-1)}` : `${p[0]} to ${p[1]}`;
}
const optionKm = o => o.rows.reduce((s, id) => s + (TR.get(id)?.km || 0), 0);
const routeLabel = t => (t.local ? `around ${placeName(t.from)}` : `${pointOf(t, 'from')} → ${pointOf(t, 'to')}`);
function dateSpan(a, d) {    // same-day stops show one date
  if (a && d) return a === d ? fmtDate(a) : `${fmtDate(a)} – ${fmtDate(d)}`;
  return a ? `from ${fmtDate(a)}` : d ? `until ${fmtDate(d)}` : '';
}
/** Local travel at one waypoint, for the current lens and scope. It counts in both worlds unless an
 *  alternative skips that place (then it is part of that journey). */
function localOf(wid) {
  const e = (DATA?.local || []).find(l => l.waypoint === wid);
  const q = e?.q[`${kFull()}|${S.scope}`];
  return q && q[2] > 0 ? { q, n: e.legs.length } : null;
}

// ---------------------------------------------------------------- lens bar
/** "Every stop" and "Direct" only change anything once an alternative of that kind exists. */
const levelUsed = id => id === 'destination' || (DATA?.options || []).some(o => o.level === id);
const lensOptions = dim => DATA.lenses[dim].options.filter(o => dim !== 'level' || levelUsed(o.id));
function buildLensBar() {
  const row = $('#lens-row');
  for (const dim of DIMS) {
    const def = DATA.lenses[dim];
    const fs = document.createElement('fieldset'); fs.className = 'lens';
    const lg = document.createElement('legend'); lg.textContent = def.title; fs.appendChild(lg);
    const seg = document.createElement('div'); seg.className = 'seg';
    for (const o of lensOptions(dim)) {
      const inp = document.createElement('input');
      inp.type = 'radio'; inp.name = `lens-${dim}`; inp.id = `lens-${dim}-${o.id}`; inp.value = o.id;
      inp.addEventListener('change', () => { S[dim] = o.id; renderDash(); });
      const lab = document.createElement('label'); lab.htmlFor = inp.id; lab.textContent = o.label; lab.title = o.hint;
      seg.append(inp, lab);
    }
    fs.appendChild(seg); row.appendChild(fs);
  }
  $('#scope-all').addEventListener('change', e => { S.scope = e.target.checked ? 'all' : 'todate'; renderDash(); });
  $('#lens-reset').addEventListener('click', () => { Object.assign(S, RECOMMENDED); renderDash(); });
  $('#lens-toggle').addEventListener('click', () => {
    const open = document.body.classList.toggle('lens-open');
    $('#lens-toggle').setAttribute('aria-expanded', String(open));
  });
}
function syncInputs() {
  for (const dim of DIMS) { const el = document.getElementById(`lens-${dim}-${S[dim]}`); if (el) el.checked = true; }
  $('#scope-all').checked = S.scope === 'all';
  $('#lens-summary').textContent = lensText();
}

// ---------------------------------------------------------------- hero + robustness strip
function renderHero() {
  const t = DATA.totals[kTot()];
  const tt = v => `${tonnes(v)} t`;
  $('#hero-avoided').textContent = tonnes(t.avoided[1]);
  $('#hero-range').textContent = `${tonnes(t.avoided[0])} to ${tonnes(t.avoided[2])} t`;
  $('#hero-scope').textContent = S.scope === 'all' ? 'including planned travel' : `trip so far, to ${fmtDate(DATA.meta.today)}`;
  $('#hero-actual').textContent = tt(t.actual[1]);
  $('#hero-actual-r').textContent = `90 %: ${tonnes(t.actual[0])}–${tonnes(t.actual[2])} t`;
  $('#hero-flying').textContent = tt(t.flying[1]);
  $('#hero-flying-r').textContent = `90 %: ${tonnes(t.flying[0])}–${tonnes(t.flying[2])} t`;
  const other = DATA.totals[kTot({ ...S, scope: S.scope === 'all' ? 'todate' : 'all' })].avoided;
  const differs = Math.abs(other[1] - t.avoided[1]) > 0.5;
  $('#hero-alt').textContent = !differs ? '' : S.scope === 'all'
    ? `Trip so far: ${tonnes(other[1])} t (90 %: ${tonnes(other[0])} to ${tonnes(other[2])} t)`
    : `Including planned travel: ${tonnes(other[1])} t (90 %: ${tonnes(other[0])} to ${tonnes(other[2])} t)`;
}

function allCombos() {
  const out = [];
  for (const l of lensOptions('level')) for (const a of DATA.lenses.alloc.options)
    for (const o of DATA.lenses.occ.options) for (const n of DATA.lenses.nonco2.options) {
      const s = { level: l.id, alloc: a.id, occ: o.id, nonco2: n.id, scope: S.scope };
      out.push({ s, v: DATA.totals[kTot(s)].avoided[1],
        cur: l.id === S.level && a.id === S.alloc && o.id === S.occ && n.id === S.nonco2 });
    }
  return out;
}
function renderStrip() {
  const host = $('#strip-chart');
  const combos = allCombos();
  const vals = combos.map(c => c.v);
  const pos = vals.filter(v => v > 0).length;
  const sum = $('#strip-sum');
  sum.replaceChildren();
  const b = document.createElement('b'); b.textContent = `Not flying comes out lower in ${pos} of ${combos.length}`;
  sum.append(b, ` ways of counting (${tonnes(d3.min(vals))} to ${tonnes(d3.max(vals))} t). The bold tick is the current choice.`);
  const rowsDef = DATA.lenses.alloc.options;
  const W = Math.max(host.clientWidth, 260), rowH = 26, m = { l: 98, r: 14, t: 22, b: 24 };
  const H = m.t + rowsDef.length * rowH + m.b, yAx = H - m.b;
  const lo = Math.min(0, d3.min(vals)), hi = Math.max(0, d3.max(vals));
  const pad = (hi - lo) * 0.05 || 100;
  const x = d3.scaleLinear().domain([lo - pad, hi + pad]).range([m.l, W - m.r]);
  const svg = svgIn(host, W, H, `Avoided emissions under all ${combos.length} method combinations`);
  const ax = svg.append('g').attr('class', 'ax');
  ax.append('line').attr('class', 'base').attr('x1', m.l).attr('x2', W - m.r).attr('y1', yAx).attr('y2', yAx);
  minorMarks(ax, x.ticks(W < 380 ? 12 : 24).map(x), yAx);
  for (const t of x.ticks(W < 380 ? 5 : 9)) {
    ax.append('line').attr('x1', x(t)).attr('x2', x(t)).attr('y1', m.t - 4).attr('y2', yAx);
    ax.append('text').attr('x', x(t)).attr('y', H - 6).attr('text-anchor', 'middle').text(t === 0 ? '0' : `${neg(nf.format(t / 1000))} t`);
  }
  svg.append('line').attr('x1', x(0)).attr('x2', x(0)).attr('y1', m.t - 8).attr('y2', yAx).attr('stroke', css('--ink-2')).attr('stroke-width', 1.2);
  svg.append('text').attr('class', 'lbl-muted').attr('x', x(0) - 4).attr('y', m.t - 10).attr('text-anchor', 'end').text('flying lower ←');
  svg.append('text').attr('class', 'lbl-muted').attr('x', x(0) + 4).attr('y', m.t - 10).text('→ not flying lower');
  const yRow = id => m.t + rowsDef.findIndex(r => r.id === id) * rowH + rowH / 2;
  for (const r of rowsDef) svg.append('text').attr('class', r.id === S.alloc ? 'lbl-strong' : 'lbl').attr('x', 0).attr('y', yRow(r.id) + 4).text(r.label);
  const g = svg.append('g');
  for (const c of combos.filter(c => !c.cur)) {
    const yc = yRow(c.s.alloc);
    g.append('line').attr('x1', x(c.v)).attr('x2', x(c.v)).attr('y1', yc - 7).attr('y2', yc + 7)
      .attr('stroke', css('--ink-2')).attr('stroke-opacity', 0.5).attr('stroke-width', 2).attr('stroke-linecap', 'round');
  }
  const cur = combos.find(c => c.cur), yc = yRow(cur.s.alloc);
  g.append('line').attr('x1', x(cur.v)).attr('x2', x(cur.v)).attr('y1', yc - 10).attr('y2', yc + 10)
    .attr('stroke', css('--ink')).attr('stroke-width', 3).attr('stroke-linecap', 'round');
  g.append('circle').attr('cx', x(cur.v)).attr('cy', yc - 10).attr('r', 4.5).attr('fill', css('--ink')).attr('stroke', css('--surface')).attr('stroke-width', 2);
  svg.append('rect').attr('x', m.l).attr('y', m.t - 4).attr('width', W - m.l - m.r).attr('height', yAx - m.t + 4).attr('fill', 'transparent')
    .on('pointermove', evt => {
      const [px, py] = d3.pointer(evt);
      const row = rowsDef[Math.max(0, Math.min(rowsDef.length - 1, Math.floor((py - m.t) / rowH)))].id;
      const c = combos.filter(cc => cc.s.alloc === row).reduce((a, bb) => (Math.abs(x(bb.v) - px) < Math.abs(x(a.v) - px) ? bb : a));
      showTip(evt, lensText(c.s) + (c.cur ? ' (current)' : ''), [{ value: `${tonnes(c.v)} t`, label: 'avoided (median)' }]);
    })
    .on('pointerleave', hideTip);
  makeTable($('#strip-table'), [{ label: 'Way of counting' }, { label: 'Avoided (median)', num: true }],
    combos.slice().sort((a, bb) => bb.v - a.v).map(c => [lensText(c.s) + (c.cur ? ' (current)' : ''), `${tonnes(c.v)} t`]));
}

// ---------------------------------------------------------------- route with alternative arcs
function wrapWords(text, max = 15) {
  const lines = [''];
  for (const w of String(text).split(/\s+/)) {
    const cur = lines[lines.length - 1];
    if (cur && (cur + ' ' + w).length > max) lines.push(w); else lines[lines.length - 1] = cur ? `${cur} ${w}` : w;
  }
  return lines.slice(0, 2);
}
/** "8–17 Oct", "17 Oct – 2 Nov": a waypoint's stay, short enough for the route chart. */
function spanShort(a, d) {
  if (!a || !d || a === d) return dateSpan(a, d);
  return a.slice(0, 7) === d.slice(0, 7) ? `${fmtDate(a, { day: 'numeric' })}–${fmtDate(d)}` : `${fmtDate(a)} – ${fmtDate(d)}`;
}
function renderRoute() {
  const host = $('#route-chart');
  const wps = DATA.waypoints.filter(w => S.scope === 'all' || !w.planned);
  const ids = new Set(wps.map(w => w.id));
  const legs = DATA.travels.filter(t => t.type === 'leg' && !t.local && inScope(t) && ids.has(t.from) && ids.has(t.to));
  const js = journeys().filter(j => j.option && ids.has(j.start) && ids.has(j.end));
  const skipped = new Set(js.flatMap(j => j.skipped || []));
  const avail = host.parentElement.clientWidth, narrow = avail < 520;
  const minStep = narrow ? 70 : 84, pad = narrow ? 44 : 60;
  // Fit the width: first merge stops between legs of the same mode (two TGVs in a row), then show
  // only destinations. The ends of every arc always stay.
  const arcEnds = new Set(js.flatMap(j => [j.start, j.end]));
  const anchor = (w, i) => i === 0 || i === wps.length - 1 || w.type === 'destination' || arcEnds.has(w.id);
  const oneMode = w => new Set(legs.filter(t => t.from === w.id || t.to === w.id).map(t => t.mode)).size === 1;
  const levels = [wps, wps.filter((w, i) => anchor(w, i) || !oneMode(w)), wps.filter(anchor)];
  const shown = levels.find(l => (l.length - 1) * minStep + 2 * pad <= avail) || levels[levels.length - 1];
  const merged = wps.filter(w => !shown.includes(w));
  const note = $('#route-merged');
  const names = [...new Set(merged.map(w => shortName(w.name)))];
  if (note) note.textContent = !merged.length ? '' : names.length <= 3 ? `Merged to fit: ${names.join(', ')}` : `${merged.length} stops merged to fit`;
  const pos = new Map(wps.map((w, i) => [w.id, i]));
  const segs = [];
  for (let i = 0; i + 1 < shown.length; i++) {
    const a = pos.get(shown[i].id), b = pos.get(shown[i + 1].id);
    const list = legs.filter(t => pos.get(t.from) >= a && pos.get(t.from) < b);
    if (list.length) segs.push({ from: shown[i].id, to: shown[i + 1].id, legs: list, km: d3.sum(list, t => t.km || 0), planned: list.every(t => t.planned) });
  }
  const step = Math.max(minStep, Math.min(130, (avail - 2 * pad) / Math.max(1, shown.length - 1)));
  const W = Math.max(avail, (shown.length - 1) * step + 2 * pad), H = 406, y0 = 252;
  const fit = (text, px, size = 6.6) => { const n = Math.max(4, Math.floor(px / size)); return text.length > n ? `${text.slice(0, n - 1)}…` : text; };
  const x = d3.scalePoint().domain(shown.map(w => w.id)).range([pad, W - pad]);
  const svg = svgIn(host, W, H, 'Route with the alternatives used for the selected comparison');
  const maxKm = d3.max(DATA.options, optionKm) || 1;
  for (const sg of segs) {
    svg.append('line').attr('x1', x(sg.from)).attr('x2', x(sg.to)).attr('y1', y0).attr('y2', y0)
      .attr('stroke', css('--actual')).attr('stroke-width', 3).attr('stroke-linecap', 'round').attr('stroke-dasharray', sg.planned ? '7 6' : null);
    const mx = (x(sg.from) + x(sg.to)) / 2, width = Math.abs(x(sg.to) - x(sg.from)) - 8;
    const modes = [...new Set(sg.legs.map(t => t.mode))];
    let label = modes.length === 1 ? [...new Set(sg.legs.map(legLabel))].join(' · ') : modes.map(m => MODE_LABEL[m] || m).join(' · ');
    if (modes.length > 1 && label.length * 6.6 > width) label = `${sg.legs.length} legs`;
    svg.append('text').attr('class', 'lbl').attr('x', mx).attr('y', y0 + 19).attr('text-anchor', 'middle').text(fit(label, width));
    // the travelled kg, like the alternatives' on the arcs: the legs' medians summed, as in the tooltip
    svg.append('text').attr('class', 'lbl').attr('x', mx).attr('y', y0 + 33).attr('text-anchor', 'middle').text(mass(d3.sum(sg.legs, t => tq(t)[1])));
    svg.append('text').attr('class', 'lbl-muted').attr('x', mx).attr('y', y0 + 47).attr('text-anchor', 'middle').text(sg.km ? `${kmFmt(sg.km)} km` : '');
    const hit = svg.append('line').attr('x1', x(sg.from)).attr('x2', x(sg.to)).attr('y1', y0).attr('y2', y0).attr('stroke', 'transparent').attr('stroke-width', 18).datum(sg);
    bindTip(hit, d => ({ head: `${shortName(wpName(d.from))} → ${shortName(wpName(d.to))}`,
      rows: d.legs.map(t => ({ value: mass(tq(t)[1]), label: `${legLabel(t)}${t.km ? `, ${kmFmt(t.km)} km` : ''}`, color: css('--actual') })) }));
  }
  for (const j of js) {
    const o = OPT.get(j.option);
    const x1 = x(j.start), x2 = x(j.end);
    const h = 44 + 150 * Math.sqrt(optionKm(o) / maxKm);
    const path = `M${x1},${y0} C${x1},${y0 - h * 1.33} ${x2},${y0 - h * 1.33} ${x2},${y0}`;
    svg.append('path').attr('d', path).attr('fill', 'none').attr('stroke', css('--flying')).attr('stroke-width', 2.2).attr('stroke-dasharray', j.planned ? '7 6' : null);
    const mx = (x1 + x2) / 2, top = y0 - h;
    const q = j.q[kFull()].flying;
    // short arcs get the summary on two lines ("flight via BCN, / CDG") rather than cut off
    const summary = optionSummary(o), lines = wrapWords(summary, Math.floor(Math.max(70, x2 - x1 + 30) / 7));
    if (lines.join(' ').length < summary.length) lines[lines.length - 1] += '…';
    lines.forEach((ln, i) => svg.append('text').attr('class', 'lbl-strong').attr('x', mx)
      .attr('y', top - 22 - (lines.length - 1 - i) * 14).attr('text-anchor', 'middle').text(ln));
    svg.append('text').attr('class', 'lbl').attr('x', mx).attr('y', top - 8).attr('text-anchor', 'middle').text(mass(q[1]));
    const hit = svg.append('path').attr('d', path).attr('fill', 'none').attr('stroke', 'transparent').attr('stroke-width', 16).datum(j);
    bindTip(hit, d => ({ head: `${d.title}: ${optionRoute(OPT.get(d.option))}`, rows: [
      { value: mass(d.q[kFull()].flying[1]), label: `alternative, ${range(d.q[kFull()].flying)}`, color: css('--flying') },
      { value: mass(d.q[kFull()].actual[1]), label: `travelled, ${range(d.q[kFull()].actual)}`, color: css('--actual') },
      { value: `${kmFmt(optionKm(OPT.get(d.option)))} km`, label: 'alternative distance' }] }));
  }
  for (const w of shown) {
    const dest = w.type === 'destination';
    svg.append('circle').attr('cx', x(w.id)).attr('cy', y0).attr('r', dest ? 7 : 5.5)
      .attr('fill', dest ? css('--ink') : css('--surface')).attr('stroke', dest ? css('--surface') : css('--ink-2')).attr('stroke-width', 2);
    const lines = wrapWords(shortName(w.name), Math.max(9, Math.floor(step / 7.6)));
    lines.forEach((ln, i) => svg.append('text').attr('class', 'lbl-strong').attr('x', x(w.id)).attr('y', y0 + 72 + i * 15).attr('text-anchor', 'middle').text(ln));
    const cap = spanShort(w.arrive, w.depart);
    const yy = y0 + 72 + lines.length * 15;
    svg.append('text').attr('class', 'lbl-muted').attr('x', x(w.id)).attr('y', yy + 2).attr('text-anchor', 'middle').text(cap);
    // the dot already tells destination from stop; narrow steps keep only "planned"
    const kind = step < 84 ? (w.planned ? 'planned' : '') : w.planned ? `${w.type} · planned` : w.type;
    svg.append('text').attr('class', 'lbl-muted').attr('x', x(w.id)).attr('y', yy + 16).attr('text-anchor', 'middle').text(kind);
    const loc = localOf(w.id);
    if (loc) {
      const t = svg.append('text').attr('class', 'lbl').attr('x', x(w.id)).attr('y', yy + 32).attr('text-anchor', 'middle').text(`+ local ${mass(loc.q[1])}`).datum(loc);
      bindTip(t, d => ({ head: `Local travel around ${shortName(w.name)}`, rows: [
        { value: mass(d.q[1]), label: `${d.n} trip${d.n === 1 ? '' : 's'}, ${range(d.q)}`, color: css('--actual') },
        skipped.has(w.id) ? { value: 'actual only', label: 'only in the actual travel: the alternative skips this place' }
          : { value: 'same', label: 'in both worlds: no alternative replaces it' }] }));
    }
  }
  $('#level-explain').textContent = opt('level', S.level).explain;
}

// ---------------------------------------------------------------- map
let LAND = null;
async function landShape() {   // Natural Earth 1:50m land, vendored so the map works offline
  if (!LAND) {
    const topo = await loadJSON('../vendor/land-50m.v2.0.2.json');
    LAND = topo && window.topojson ? topojson.feature(topo, topo.objects.land) : { type: 'FeatureCollection', features: [] };
  }
  return LAND;
}
const lonLat = w => (w && w.lat != null && w.lon != null ? [w.lon, w.lat] : null);
/** Where a travel row starts or ends on the map: flights at their airports, the rest at their places. */
function mapEnd(t, end) {
  const code = t.mode === 'plane' && t[`${end}_code`], ap = code && DATA.airport_pos?.[code];
  return ap ? [ap[1], ap[0]] : lonLat(WP.get(t[end]));
}
async function renderMap() {
  const host = $('#map-chart');
  const land = await landShape();
  const wps = DATA.waypoints.filter(w => (S.scope === 'all' || !w.planned) && lonLat(w));
  const hint = $('#map-hint');
  const missing = DATA.waypoints.filter(w => !lonLat(w)).map(w => shortName(w.name));
  hint.textContent = missing.length ? `Not on the map yet (no location): ${missing.join(', ')}` : '';
  if (!wps.length) { host.replaceChildren(); return; }
  const ids = new Set(wps.map(w => w.id));
  const line = (a, b) => ({ type: 'LineString', coordinates: [a, b] });
  const legs = DATA.travels.filter(t => t.type === 'leg' && !t.local && inScope(t) && ids.has(t.from) && ids.has(t.to))
    .map(t => ({ t, g: line(mapEnd(t, 'from'), mapEnd(t, 'to')), planned: t.planned }))
    .filter(l => l.g.coordinates.every(Boolean));
  const alts = journeys().filter(j => j.option).flatMap(j => OPT.get(j.option).rows.map(id => TR.get(id)).filter(Boolean)
    .map(t => ({ t, j, g: line(mapEnd(t, 'from'), mapEnd(t, 'to')), planned: j.planned })))
    .filter(a => a.g.coordinates.every(Boolean));
  const W = Math.max(host.clientWidth, 280), H = W < 600 ? 380 : 500;
  const everything = { type: 'GeometryCollection', geometries: [...legs, ...alts].map(x => x.g)
    .concat(wps.map(w => ({ type: 'Point', coordinates: lonLat(w) }))) };
  const projection = d3.geoMercator().fitExtent([[30, 30], [W - 30, H - 30]], everything);
  if (projection.scale() > 4000) projection.scale(4000);   // a single place: don't zoom in to the street
  const path = d3.geoPath(projection);
  const svg = svgIn(host, W, H, 'Map of the legs travelled and the main alternatives');
  svg.append('rect').attr('width', W).attr('height', H).attr('fill', css('--surface-2'));
  const g = svg.append('g');
  g.append('path').attr('class', 'land').attr('d', path(land));
  const draw = (list, color, width, tip) => {
    for (const x of list) {
      g.append('path').attr('class', 'route').attr('d', path(x.g)).attr('stroke', color).attr('stroke-width', width)
        .attr('stroke-dasharray', x.planned ? '6 5' : null);
      bindTip(g.append('path').attr('class', 'hit').attr('d', path(x.g)).datum(x), tip);
    }
  };
  draw(alts, css('--flying'), 2, d => ({ head: `${d.j.title}: ${optionSummary(OPT.get(d.j.option))}`, rows: [
    { value: mass(tq(d.t)[1]), label: `${pointOf(d.t, 'from')} → ${pointOf(d.t, 'to')}${d.t.km ? `, ${kmFmt(d.t.km)} km` : ''}`, color: css('--flying') },
    { value: mass(d.j.q[kFull()].flying[1]), label: 'whole alternative' }] }));
  draw(legs, css('--actual'), 2.6, d => ({ head: `${shortName(wpName(d.t.from))} → ${shortName(wpName(d.t.to))}`, rows: [
    { value: mass(tq(d.t)[1]), label: `${legLabel(d.t)}${d.t.km ? `, ${kmFmt(d.t.km)} km` : ''}`, color: css('--actual') }] }));
  const pts = wps.map(w => {
    const [x, y] = projection(lonLat(w));
    return { w, x, y, dest: w.type === 'destination' };
  });
  const dots = g.selectAll('circle.place').data(pts).join('circle').attr('class', 'place')
    .attr('cx', d => d.x).attr('cy', d => d.y)
    .attr('fill', d => (d.dest ? css('--ink') : css('--surface'))).attr('stroke', d => (d.dest ? css('--surface') : css('--ink-2')));
  bindTip(dots, d => ({ head: d.w.name, rows: [{ value: d.w.type, label: [dateSpan(d.w.arrive, d.w.depart), d.w.airport].filter(Boolean).join(' · ') }] }));
  const labels = g.selectAll('text.place-label').data(pts).join('text').attr('class', 'place-label')
    .attr('x', d => d.x).attr('y', d => d.y).text(d => shortName(d.w.name));
  // keep everything the same size on screen while zooming; labels only where they don't collide
  const restyle = t => {
    const k = t.k;
    dots.attr('r', d => (d.dest ? 5 : 3.8) / k).attr('stroke-width', 1.6 / k);
    labels.style('font-size', `${12 / k}px`).style('stroke-width', `${3 / k}px`).attr('dy', 4 / k);   // styles: CSS would win over attributes
    const placed = [];
    labels.each(function (d) {
      const w = 8 + 6.6 * shortName(d.w.name).length, sx = t.applyX(d.x), sy = t.applyY(d.y);
      const left = sx + w > W - 4;   // near the right edge the label goes to the left of its dot
      const box = left ? [sx - w, sy - 10, sx, sy + 4] : [sx, sy - 10, sx + w, sy + 4];
      const free = (d.dest || k >= 3) && !placed.some(b => box[0] < b[2] && b[0] < box[2] && box[1] < b[3] && b[1] < box[3]);
      d3.select(this).attr('visibility', free ? 'visible' : 'hidden').attr('text-anchor', left ? 'end' : 'start')
        .attr('dx', (left ? -7 : 7) / k);
      if (free) placed.push(box);
    });
  };
  labels.sort((a, b) => b.dest - a.dest);
  restyle(d3.zoomIdentity);
  const zoom = d3.zoom().scaleExtent([1, 120])
    .filter(e => (e.type === 'wheel' ? e.ctrlKey || e.metaKey : e.type.startsWith('touch') ? e.touches.length > 1 : !e.button))
    .on('zoom', e => { g.attr('transform', e.transform); restyle(e.transform); });
  svg.call(zoom).on('dblclick.zoom', null);
  const by = f => () => svg.call(zoom.scaleBy, f);
  $('#map-in').onclick = by(2);
  $('#map-out').onclick = by(0.5);
  $('#map-fit').onclick = () => svg.call(zoom.transform, d3.zoomIdentity);
}

// ---------------------------------------------------------------- cumulative
function renderCumulative() {
  const host = $('#cum-chart');
  const today = DATA.meta.today;
  const pts = DATA.cumulative[`${S.level}|${kFull()}`].filter(p => S.scope === 'all' || p.date <= today);
  if (pts.length < 2) { host.replaceChildren(); $('#cum-table').replaceChildren(); return; }
  const W = Math.max(host.clientWidth, 280), narrow = W < 560;
  const H = narrow ? 270 : 330, m = { l: 44, r: narrow ? 14 : 112, t: 34, b: 28 };
  const parse = d3.utcParse('%Y-%m-%d');
  const X = pts.map(p => parse(p.date));
  const x = d3.scaleUtc().domain(d3.extent(X)).range([m.l, W - m.r]);
  const yMax = d3.max(pts, p => Math.max(p.flying[2], p.actual[2])) * 1.06 || 1;
  const y = d3.scaleLinear().domain([0, yMax]).nice().range([H - m.b, m.t]);
  const svg = svgIn(host, W, H, 'Cumulative emissions, actual travel vs with alternatives');
  const ax = svg.append('g').attr('class', 'ax');
  for (const t of y.ticks(narrow ? 4 : 5)) {
    ax.append('line').attr('x1', m.l).attr('x2', W - m.r).attr('y1', y(t)).attr('y2', y(t));
    ax.append('text').attr('x', m.l - 8).attr('y', y(t) + 4).attr('text-anchor', 'end').text(t === 0 ? '0' : t >= 1000 ? `${nf.format(t / 1000)} t` : `${nf.format(t)} kg`);
  }
  ax.append('line').attr('class', 'base').attr('x1', m.l).attr('x2', W - m.r).attr('y1', y(0)).attr('y2', y(0));
  const days = (X[X.length - 1] - X[0]) / 864e5;
  minorMarks(ax, x.ticks(d3.utcDay.every(Math.max(1, Math.ceil(days / ((W - m.l - m.r) / 9))))).map(x), H - m.b);
  let lastTick = -Infinity;
  for (const t of x.ticks(narrow ? 5 : 8)) {
    if (x(t) - lastTick < 50) continue;
    ax.append('line').attr('x1', x(t)).attr('x2', x(t)).attr('y1', m.t).attr('y2', H - m.b);
    ax.append('text').attr('x', x(t)).attr('y', H - 8).attr('text-anchor', 'middle').text(d3.utcFormat('%-d %b')(t));
    lastTick = x(t);
  }
  const iToday = pts.findIndex(p => p.date === today);
  const finals = [];
  for (const [key, col, wash] of [['flying', css('--flying'), css('--flying-wash')], ['actual', css('--actual'), css('--actual-wash')]]) {
    svg.append('path').attr('d', d3.area().curve(d3.curveStepAfter).x((p, i) => x(X[i])).y0(p => y(p[key][0])).y1(p => y(p[key][2]))(pts)).attr('fill', wash);
    const line = idx => d3.line().curve(d3.curveStepAfter).x(i => x(X[i])).y(i => y(pts[i][key][1]))(idx);
    const idx = pts.map((p, i) => i);
    const cut = iToday === -1 ? idx.length - 1 : iToday;
    svg.append('path').attr('d', line(idx.slice(0, cut + 1))).attr('fill', 'none').attr('stroke', col).attr('stroke-width', 2.2);
    if (cut < idx.length - 1) svg.append('path').attr('d', line(idx.slice(cut))).attr('fill', 'none').attr('stroke', col).attr('stroke-width', 2.2).attr('stroke-dasharray', '6 5');
    const last = pts[pts.length - 1][key];
    finals.push({ key, col, v: last[1], y: y(last[1]) });
  }
  // the final sums: a dot at the end of each line and, where there is room, its label beside it
  finals.sort((a, b) => a.y - b.y);
  if (finals[1].y - finals[0].y < 15) { const mid = (finals[0].y + finals[1].y) / 2; finals[0].ly = mid - 7.5; finals[1].ly = mid + 7.5; }
  for (const f of finals) {
    svg.append('circle').attr('cx', x(X[X.length - 1])).attr('cy', f.y).attr('r', 4.5).attr('fill', f.col).attr('stroke', css('--surface')).attr('stroke-width', 2);
    if (!narrow) svg.append('text').attr('class', 'lbl-strong').attr('x', W - m.r + 10).attr('y', (f.ly ?? f.y) + 4).text(`${f.key === 'flying' ? 'Alternatives' : 'Actual'} ${mass(f.v)}`);
  }
  let lastRight = -Infinity;
  for (const w of DATA.waypoints.filter(w => w.type === 'destination' && w.arrive && (S.scope === 'all' || w.arrive <= today))) {
    if (w.arrive < pts[0].date) continue;
    const mx = x(parse(w.arrive));
    svg.append('line').attr('x1', mx).attr('x2', mx).attr('y1', m.t - 6).attr('y2', m.t + 2).attr('stroke', css('--ink-2'));
    let nm = shortName(w.name);
    if (nm.length > 16) nm = `${nm.slice(0, 15)}…`;
    const half = nm.length * 3.1;   // ~6.2 px per character at 11.5 px
    if (mx - half < lastRight + 6) continue;   // ticks always, labels only where they fit
    svg.append('text').attr('class', 'lbl-muted').attr('x', mx).attr('y', m.t - 10).attr('text-anchor', 'middle').text(nm);
    lastRight = mx + half;
  }
  if (S.scope === 'all' && iToday > 0 && iToday < pts.length - 1) {
    const tx = x(parse(today));
    svg.append('line').attr('x1', tx).attr('x2', tx).attr('y1', m.t).attr('y2', H - m.b).attr('stroke', css('--rule'));
    svg.append('text').attr('class', 'lbl-muted').attr('x', tx + 4).attr('y', H - m.b - 6).text('today');
  }
  const cross = svg.append('line').attr('y1', m.t).attr('y2', H - m.b).attr('stroke', css('--ink-2')).attr('visibility', 'hidden');
  svg.append('rect').attr('x', m.l).attr('y', m.t).attr('width', W - m.l - m.r).attr('height', H - m.t - m.b).attr('fill', 'transparent')
    .on('pointermove', evt => {
      const d = x.invert(d3.pointer(evt)[0]);
      const i = Math.max(0, d3.bisectRight(X, d) - 1);
      const p = pts[i];
      cross.attr('x1', x(d)).attr('x2', x(d)).attr('visibility', 'visible');
      showTip(evt, `${d3.utcFormat('%-d %b %Y')(d)}${p.date > today ? ' · planned' : ''}`, [
        { value: mass(p.flying[1]), label: `with alternatives, ${range(p.flying)}`, color: css('--flying') },
        { value: mass(p.actual[1]), label: `actual, ${range(p.actual)}`, color: css('--actual') },
        { value: mass(p.avoided[1]), label: `avoided, ${range(p.avoided)}` }]);
    })
    .on('pointerleave', () => { cross.attr('visibility', 'hidden'); hideTip(); });
  makeTable($('#cum-table'), [{ label: 'Date' }, { label: 'Actual (median)', num: true }, { label: 'With alternatives (median)', num: true }, { label: 'Avoided, 90 %', num: true }],
    pts.map(p => [fmtDate(p.date) + (p.date > today ? ' (planned)' : ''), mass(p.actual[1]), mass(p.flying[1]), range(p.avoided)]));
}

// ---------------------------------------------------------------- journeys
function renderJourneys() {
  const host = $('#jr-chart');
  const js = journeys();
  if (!js.length) { host.replaceChildren(); $('#jr-table').replaceChildren(); return; }
  const W = Math.max(host.clientWidth, 280), narrow = W < 640;
  const labelW = narrow ? 0 : Math.min(290, W * 0.34), rightW = narrow ? 12 : 128;
  const rowH = narrow ? 84 : 60, top = 8, axisH = 26;
  const k = kFull();
  const localQ = DATA.local_total?.[`${S.level}|${k}|${S.scope}`];   // without trips an alternative skips
  const hasLocal = !!localQ && localQ[2] > 0;
  const swapped = new Set(js.filter(j => j.option).flatMap(j => j.legs));
  const nLocal = (DATA.local || []).reduce((n, l) => n + l.legs.filter(id => inScope(TR.get(id)) && !swapped.has(id)).length, 0);
  const H = top + (js.length + (hasLocal ? 1 : 0)) * rowH + axisH;
  const vals = js.flatMap(j => [j.q[k].actual[0], j.q[k].actual[2],
    ...(j.option ? [j.q[k].flying[0], j.q[k].flying[2]] : []), ...j.extras.map(id => OPT.get(id).q[k][1])])
    .concat(hasLocal ? [localQ[0], localQ[2]] : []).filter(v => v > 0);
  const x = d3.scaleLog().domain([Math.max(0.5, d3.min(vals) * 0.6), (d3.max(vals) || 10) * 1.5]).range([labelW + 10, W - rightW]);
  const svg = svgIn(host, W, H, 'Actual vs alternative emissions for each journey');
  const ax = svg.append('g').attr('class', 'ax');
  minorMarks(ax, logMinor(x.domain()).map(x), H - axisH);
  ax.append('line').attr('class', 'base').attr('x1', x.range()[0]).attr('x2', x.range()[1]).attr('y1', H - axisH).attr('y2', H - axisH);
  for (const t of logTicks(x.domain(), x.range()[1] - x.range()[0])) {
    ax.append('line').attr('x1', x(t)).attr('x2', x(t)).attr('y1', top).attr('y2', H - axisH);
    ax.append('text').attr('x', x(t)).attr('y', H - 8).attr('text-anchor', 'middle').text(tickKg(t));
  }
  js.forEach((j, i) => {
    const yT = top + i * rowH, yMid = narrow ? yT + 52 : yT + rowH / 2;
    const g = svg.append('g');
    const o = j.option ? OPT.get(j.option) : null;
    const sub = `${j.legs.length} leg${j.legs.length === 1 ? '' : 's'}${o ? ` vs. ${optionSummary(o)}` : ' · no alternative entered'}`;
    const more = j.extras.length ? ` · +${j.extras.length} other` : '';   // the hollow marks; listed in the tooltip and table
    const ty = narrow ? yT + 16 : yMid - 3;
    g.append('text').attr('class', 'lbl-strong').attr('x', 0).attr('y', ty).text(`${shortName(wpName(j.start))} → ${shortName(wpName(j.end))}${j.planned ? ' (planned)' : ''}`);
    g.append('text').attr('class', 'lbl-muted').attr('x', 0).attr('y', ty + 16)
      .text((sub.length + more.length > 52 ? `${sub.slice(0, 51 - more.length)}…` : sub) + more);
    const qa = j.q[k].actual, qf = j.q[k].flying, qd = j.q[k].diff;
    if (o) {
      g.append('line').attr('x1', x(Math.max(qa[1], 0.5))).attr('x2', x(Math.max(qf[1], 0.5))).attr('y1', yMid).attr('y2', yMid).attr('stroke', css('--rule')).attr('stroke-width', 1.5);
      intervalMark(g, x, yMid - 6, qf.map(v => Math.max(v, 0.5)), css('--flying'));
    }
    for (const id of j.extras) {
      const eq = OPT.get(id).q[k];
      intervalMark(g, x, yMid - 6, eq.map(v => Math.max(v, 0.5)), css('--flying'), 4, true);
    }
    intervalMark(g, x, yMid + 6, qa.map(v => Math.max(v, 0.5)), css('--actual'));
    if (o) {
      const better = qd[1] >= 0;
      const ann = better ? `saves ${mass(qd[1])}` : `▲ ${mass(-qd[1])} more`;
      g.append('text').attr('class', `lbl ${better ? 'good' : 'bad'}`).attr('x', W).attr('y', narrow ? yT + 16 : yMid + 4).attr('text-anchor', 'end').text(ann);
    }
    const hit = g.append('rect').attr('x', 0).attr('y', yT).attr('width', W).attr('height', rowH).attr('fill', 'transparent').datum(j);
    bindTip(hit, d => {
      const rows = [{ value: mass(d.q[k].actual[1]), label: `travelled, ${range(d.q[k].actual)}`, color: css('--actual') }];
      if (d.option) {
        rows.unshift({ value: mass(d.q[k].flying[1]), label: `${optionSummary(OPT.get(d.option))}, ${range(d.q[k].flying)}`, color: css('--flying') });
        rows.push({ value: mass(d.q[k].diff[1]), label: `difference, ${range(d.q[k].diff)}` });
      }
      for (const id of d.extras) {
        const eq = OPT.get(id).q[k];
        rows.push({ value: mass(eq[1]), label: `other: ${optionSummary(OPT.get(id))}, ${range(eq)}`, color: css('--flying') });
      }
      return { head: d.title, rows };
    });
  });
  if (hasLocal) {
    // local travel (start = end) where no alternative skips the place: the same in both worlds
    const yT = top + js.length * rowH, yMid = narrow ? yT + 52 : yT + rowH / 2;
    const g = svg.append('g');
    const ty = narrow ? yT + 16 : yMid - 3;
    g.append('text').attr('class', 'lbl-strong').attr('x', 0).attr('y', ty).text('Local travel');
    g.append('text').attr('class', 'lbl-muted').attr('x', 0).attr('y', ty + 16).text(`${nLocal} trip${nLocal === 1 ? '' : 's'} · same in both worlds`);
    intervalMark(g, x, yMid + 6, localQ.map(v => Math.max(v, 0.5)), css('--actual'));
    g.append('text').attr('class', 'lbl-muted').attr('x', W).attr('y', narrow ? yT + 16 : yMid + 4).attr('text-anchor', 'end').text('no alternative');
    const hit = g.append('rect').attr('x', 0).attr('y', yT).attr('width', W).attr('height', rowH).attr('fill', 'transparent').datum(localQ);
    bindTip(hit, q => ({ head: 'Local travel around destinations', rows: [
      { value: mass(q[1]), label: `${range(q)}, counted in both worlds`, color: css('--actual') }] }));
  }
  makeTable($('#jr-table'),
    [{ label: 'Journey' }, { label: 'Travelled, 90 %', num: true }, { label: 'Alternative, 90 %', num: true }, { label: 'Avoided (median)', num: true }],
    js.flatMap(j => [
      [`${j.title}${j.planned ? ' (planned)' : ''}${j.option ? `: ${optionSummary(OPT.get(j.option))}` : ''}`, range(j.q[k].actual),
        j.option ? range(j.q[k].flying) : '–', j.option ? mass(j.q[k].diff[1]) : '–'],
      // other alternatives for the same journey: shown for comparison, not counted
      ...j.extras.map(id => [`↳ other: ${optionSummary(OPT.get(id))}`, '', range(OPT.get(id).q[k]), 'not counted']),
    ])
      .concat(hasLocal ? [['Local travel (no alternative)', range(localQ), '–', '0 kg']] : []));
}

// ---------------------------------------------------------------- method check
let mcSel = null;
function methodSpread(j) {
  const v = [];
  for (const a of DATA.lenses.alloc.options) for (const o of DATA.lenses.occ.options) v.push(j.q[`${a.id}|${o.id}|${S.nonco2}`].actual[1]);
  return d3.max(v) / Math.max(1, d3.min(v));
}
function renderMethodCheck() {
  const sel = $('#mc-select');
  const js = journeys().filter(j => j.option);
  const host = $('#mc-chart');
  if (!js.length) { host.replaceChildren(); $('#mc-callout').textContent = 'Enter an alternative for a journey to compare methods.'; sel.replaceChildren(); return; }
  const keyOf = j => `${j.start}|${j.end}`;
  if (!mcSel || !js.some(j => keyOf(j) === mcSel)) mcSel = keyOf(js.reduce((a, b) => (methodSpread(b) > methodSpread(a) ? b : a)));
  sel.replaceChildren();
  for (const j of js) {
    const op = document.createElement('option'); op.value = keyOf(j); op.textContent = `${shortName(wpName(j.start))} → ${shortName(wpName(j.end))}`;
    sel.appendChild(op);
  }
  sel.value = mcSel;
  const j = js.find(jj => keyOf(jj) === mcSel);
  const rows = [];
  for (const a of DATA.lenses.alloc.options) for (const o of DATA.lenses.occ.options)
    rows.push({ alloc: a, occ: o, q: j.q[`${a.id}|${o.id}|${S.nonco2}`].actual });
  const qf = j.q[kFull()].flying;
  const W = Math.max(host.clientWidth, 280), narrow = W < 520;
  const labelW = narrow ? 0 : 190, rowH = narrow ? 50 : 40, top = 34, axisH = 26;
  const H = top + rows.length * rowH + axisH;
  const vals = rows.flatMap(r => [r.q[0], r.q[2]]).concat([qf[0], qf[2]]).filter(v => v > 0);
  const x = d3.scaleLog().domain([d3.min(vals) * 0.6, d3.max(vals) * 1.5]).range([labelW + 8, W - 12]);
  const svg = svgIn(host, W, H, 'One journey under each counting method, against its alternative');
  const ax = svg.append('g').attr('class', 'ax');
  minorMarks(ax, logMinor(x.domain()).map(x), H - axisH);
  ax.append('line').attr('class', 'base').attr('x1', x.range()[0]).attr('x2', x.range()[1]).attr('y1', H - axisH).attr('y2', H - axisH);
  for (const t of logTicks(x.domain(), x.range()[1] - x.range()[0])) {
    ax.append('line').attr('x1', x(t)).attr('x2', x(t)).attr('y1', top - 6).attr('y2', H - axisH);
    ax.append('text').attr('x', x(t)).attr('y', H - 8).attr('text-anchor', 'middle').text(tickKg(t));
  }
  svg.append('rect').attr('x', x(qf[0])).attr('width', Math.max(2, x(qf[2]) - x(qf[0]))).attr('y', top - 6).attr('height', H - axisH - top + 6).attr('fill', css('--flying-wash'));
  svg.append('line').attr('x1', x(qf[1])).attr('x2', x(qf[1])).attr('y1', top - 6).attr('y2', H - axisH).attr('stroke', css('--flying')).attr('stroke-width', 2);
  const o = OPT.get(j.option);
  svg.append('text').attr('class', 'lbl').attr('x', x(qf[1])).attr('y', top - 12).attr('text-anchor', x(qf[1]) > W * 0.7 ? 'end' : 'middle').text(`${optionSummary(o)}: ${mass(qf[1])}`);
  let above = 0;
  rows.forEach((r, i) => {
    const yT = top + i * rowH, yMid = narrow ? yT + 34 : yT + rowH / 2;
    const cur = r.alloc.id === S.alloc && r.occ.id === S.occ;
    if (r.q[1] > qf[1]) above++;
    const label = `${r.alloc.label} · ${r.occ.label}`;
    svg.append('text').attr('class', cur ? 'lbl-strong' : 'lbl').attr('x', 0).attr('y', narrow ? yT + 14 : yMid + 4).text(label + (cur && narrow ? '  ← current' : ''));
    const g = svg.append('g');
    intervalMark(g, x, yMid, r.q.map(v => Math.max(v, x.domain()[0])), css('--actual'), cur ? 6 : 5);
    const hit = svg.append('rect').attr('x', 0).attr('y', yT).attr('width', W).attr('height', rowH).attr('fill', 'transparent').datum(r);
    bindTip(hit, d => ({ head: `${d.alloc.label} · ${d.occ.label}`, rows: [
      { value: mass(d.q[1]), label: `travelled, ${range(d.q)}`, color: css('--actual') },
      { value: mass(qf[1]), label: `alternative, ${range(qf)}`, color: css('--flying') }] }));
  });
  const same = new Set(rows.map(r => Math.round(r.q[1]))).size === 1;
  const call = $('#mc-callout');
  call.replaceChildren();
  const b = document.createElement('b');
  b.textContent = same ? 'No ferry or observed head count on this journey: every method gives the same result.' : `Above the alternative in ${above} of ${rows.length} ways of counting.`;
  call.append(b);
  makeTable($('#mc-table'), [{ label: 'Method' }, { label: 'Travelled, 90 %', num: true }, { label: 'Median', num: true }],
    rows.map(r => [`${r.alloc.label} · ${r.occ.label}`, range(r.q), mass(r.q[1])]).concat([['Alternative', range(qf), mass(qf[1])]]));
}

// ---------------------------------------------------------------- per kilometre
function renderIntensity() {
  const host = $('#int-chart');
  const items = [];
  const seen = new Set();
  for (const j of journeys()) {
    for (const id of j.legs) { const t = TR.get(id); if (t && !seen.has(id)) { items.push({ t, alt: false }); seen.add(id); } }
    if (j.option) for (const id of OPT.get(j.option).rows) { const t = TR.get(id); if (t) items.push({ t, alt: true }); }
  }
  for (const t of DATA.travels) if (t.type === 'leg' && inScope(t) && !seen.has(t.id)) items.push({ t, alt: false });
  for (let i = items.length - 1; i >= 0; i--) if (!(items[i].t.km > 0)) items.splice(i, 1);   // g/pkm needs a distance
  if (!items.length) { host.replaceChildren(); return; }
  const W = Math.max(host.clientWidth, 280), narrow = W < 600;
  const labelW = narrow ? 0 : 250, rowH = narrow ? 46 : 40, top = 16, axisH = 26;
  const H = top + items.length * rowH + axisH;
  const g_ = it => tq(it.t).map(v => v / it.t.km * 1000);
  const refs = [{ label: 'car, alone', gpkm: 209 }, { label: 'car, 4 aboard', gpkm: 52 }];
  const vals = items.flatMap(it => g_(it)).concat(refs.map(r => r.gpkm)).filter(v => v > 0);
  const x = d3.scaleLog().domain([Math.max(0.3, d3.min(vals) * 0.6), d3.max(vals) * 1.4]).range([labelW + 8, W - 12]);
  const svg = svgIn(host, W, H, 'Grams of CO2e per passenger-kilometre');
  const ax = svg.append('g').attr('class', 'ax');
  minorMarks(ax, logMinor(x.domain()).map(x), H - axisH);
  ax.append('line').attr('class', 'base').attr('x1', x.range()[0]).attr('x2', x.range()[1]).attr('y1', H - axisH).attr('y2', H - axisH);
  for (const t of logTicks(x.domain(), x.range()[1] - x.range()[0])) {
    ax.append('line').attr('x1', x(t)).attr('x2', x(t)).attr('y1', top - 6).attr('y2', H - axisH);
    ax.append('text').attr('x', x(t)).attr('y', H - 8).attr('text-anchor', 'middle').text(`${nf.format(t)} g`);
  }
  for (const r of refs) {
    svg.append('line').attr('x1', x(r.gpkm)).attr('x2', x(r.gpkm)).attr('y1', top - 6).attr('y2', H - axisH).attr('stroke', css('--muted')).attr('stroke-width', 1.2);
    if (!narrow) svg.append('text').attr('class', 'lbl-muted').attr('x', x(r.gpkm) + 3).attr('y', H - axisH - 4).text(r.label);
  }
  items.forEach((it, i) => {
    const t = it.t, yT = top + i * rowH, yMid = narrow ? yT + 32 : yT + rowH / 2;
    const name = routeLabel(t);
    const mode = `${it.alt ? 'alternative · ' : ''}${legLabel(t)}${t.planned ? ' · planned' : ''}`;
    if (narrow) svg.append('text').attr('class', 'lbl').attr('x', 0).attr('y', yT + 13).text(`${name} · ${mode}`);
    else {
      svg.append('text').attr('class', 'lbl').attr('x', 0).attr('y', yMid - 2).text(name.length > 34 ? `${name.slice(0, 33)}…` : name);
      svg.append('text').attr('class', 'lbl-muted').attr('x', 0).attr('y', yMid + 12).text(mode.length > 38 ? `${mode.slice(0, 37)}…` : mode);
    }
    intervalMark(svg.append('g'), x, yMid, g_(it).map(v => Math.max(v, x.domain()[0])), it.alt ? css('--flying') : css('--actual'));
    const hit = svg.append('rect').attr('x', 0).attr('y', yT).attr('width', W).attr('height', rowH).attr('fill', 'transparent').datum(it);
    bindTip(hit, d => {
      const q = g_(d);
      return { head: `${name} · ${legLabel(d.t)}`, rows: [{ value: `${gpkm(q[1])} g/pkm`, label: `${gpkm(q[0])}–${gpkm(q[2])}`, color: d.alt ? css('--flying') : css('--actual') },
        { value: mass(tq(d.t)[1]), label: `over ${kmFmt(d.t.km)} km` }] };
    });
  });
}

// ---------------------------------------------------------------- tables with traces
function traceRow(tb, cols, t) {
  const trow = tb.insertRow(); trow.className = 'trace-row'; trow.hidden = true;
  const td = trow.insertCell(); td.colSpan = cols;
  const pre = document.createElement('p'); pre.className = 'trace'; pre.textContent = t.trace[tKey(t)];
  const src = document.createElement('span'); src.className = 'src';
  src.textContent = `\nCentral values shown; the table's median includes the uncertainty ranges.\nSources: `;
  if (!t.sources.length) src.append('none recorded');
  t.sources.forEach((s, i) => { if (i) src.append(' · '); appendLinked(src, s); });
  pre.appendChild(src); td.appendChild(pre);
  return trow;
}
function travelTable(table, list, { showOption = false } = {}) {
  table.replaceChildren();
  const cols = [['Date'], ['From → to'], ['Mode'], ['km', 1], ['kg CO₂e', 1], ['g/pkm', 1], ['Grade'], ['']];
  if (showOption) cols.splice(1, 0, ['Option']);
  const tr = table.createTHead().insertRow();
  for (const [c, n] of cols) { const th = document.createElement('th'); th.textContent = c; if (n) th.className = 'num'; tr.appendChild(th); }
  const tb = table.createTBody();
  for (const t of list) {
    const q = tq(t);
    const row = tb.insertRow(); if (t.planned) row.className = 'planned';
    const cell = (txt, cls, sub) => {
      const td = row.insertCell(); if (cls) td.className = cls;
      td.append(document.createTextNode(txt));
      if (sub) { const s = document.createElement('span'); s.className = 'sm'; s.textContent = sub; td.appendChild(s); }
      return td;
    };
    cell(t.date ? fmtDate(t.date) : '–');
    if (showOption) { const c = cell(t.option); if (OPT.get(t.option)?.main) { const p = document.createElement('span'); p.className = 'pill solid'; p.textContent = 'main'; c.appendChild(p); } }
    const route = cell(routeLabel(t));
    if (t.planned) { const p = document.createElement('span'); p.className = 'pill'; p.textContent = 'planned'; route.appendChild(p); }
    const occ = t.occ_obs ? `${nf.format(t.occ_obs)}${t.occ_max ? ` of ${nf.format(t.occ_max)}` : ''} aboard` : '';
    cell(MODE_LABEL[t.mode] || t.mode, null, [t.profile, occ].filter(Boolean).join(' · '));
    cell(t.km ? kmFmt(t.km) : '–', 'num');
    cell(mass(q[1]), 'num', range(q));
    cell(t.km ? gpkm(q[1] / t.km * 1000) : '–', 'num');
    const gtd = row.insertCell(); const badge = document.createElement('span'); badge.className = 'badge'; badge.textContent = t.grade; badge.title = t.grade_note; gtd.appendChild(badge);
    const btd = row.insertCell(); const btn = document.createElement('button'); btn.type = 'button'; btn.className = 'how'; btn.textContent = 'How'; btn.setAttribute('aria-expanded', 'false'); btd.appendChild(btn);
    const trow = traceRow(tb, cols.length, t);
    btn.addEventListener('click', () => { const open = trow.hidden; trow.hidden = !open; btn.setAttribute('aria-expanded', String(open)); });
  }
}
function renderTables() {
  travelTable($('#legs-table'), DATA.travels.filter(t => t.type === 'leg' && inScope(t)));
  const alts = DATA.options.filter(o => S.scope === 'all' || !o.planned).flatMap(o => o.rows.map(id => TR.get(id)).filter(Boolean));
  travelTable($('#alts-table'), alts, { showOption: true });
}

function renderDash() {
  if (!levelUsed(S.level)) S.level = 'destination';
  syncInputs();
  renderHero(); renderStrip(); renderMap(); renderRoute(); renderCumulative(); renderJourneys(); renderMethodCheck(); renderIntensity(); renderTables();
}

// ================================================================= owner: trip editor
const today = todayISO();

// Which data a vehicle name will pick up. Mirrors travel_dashboard/profiles.py for display only:
// the numbers themselves are always computed in Python.
const PROF = META?.profiles;
const reCache = new Map();
function matchesAny(patterns, text) {
  return (patterns || []).some((pat) => {
    let re = reCache.get(pat);
    if (!re) {
      try { re = new RegExp(`(?<![a-z0-9])${pat}(?![a-z0-9])`, 'i'); } catch { re = /(?!)/; }
      reCache.set(pat, re);
    }
    return re.test(text);
  });
}
function describeProfile(mode, vehicle, km, fuelL, engineH) {
  if (!PROF || !PROF.modes[mode]) return '';
  const base = PROF.modes[mode], text = vehicle || '';
  const hit = text && PROF.vehicles.find(v => (v.mode || mode) === mode && matchesAny(v.match, text));
  if (hit) return `Data: ${hit.name} · grade ${hit.grade}${hit.source ? ` · ${hit.source}` : ''}`;
  if (base.kind === 'flight') {
    const named = ['turboprop', 'wide', 'narrow'].find(c => matchesAny(PROF.flight.classes[c]?.match, text));
    const cls = named || (Number(km) >= PROF.flight.wide_from_km ? 'wide' : 'narrow');
    return `Data: ${PROF.flight.classes[cls].label} (${named ? 'from the aircraft name' : 'by distance; add the aircraft, e.g. A320'}) · per-flight fuel model · grade C`;
  }
  const logged = (base.kind === 'fuel' || base.kind === 'vehicle') && Number(fuelL) > 0;
  if (mode === 'car' && PROF.cars?.g_vkm) {
    const size = Object.entries(PROF.cars.sizes).find(([, p]) => matchesAny(p, text))?.[0] || PROF.cars.size_default;
    const fuel = Object.entries(PROF.cars.fuels).find(([, p]) => matchesAny(p, text))?.[0] || PROF.cars.fuel_default;
    const key = [`${size}_${fuel}`, `average_${fuel}`, 'average_petrol'].find(k => k in PROF.cars.g_vkm);
    return `Data: ${key.replace('_', ' ')} car · ${PROF.cars.g_vkm[key]} g CO₂e per km${logged && fuel !== 'electric' ? ' · litres logged: grade A' : ' · grade C'}`;
  }
  if (logged) return `Data: ${base.label} · litres logged: grade A`;
  if (base.kind === 'fuel' && Number(engineH) > 0) return `Data: ${base.label} · engine hours: grade B`;
  return `Data: ${base.label} · grade ${base.grade}${base.grade === 'D' ? ' · nothing specific for this name yet: ask Claude to add it' : ''}`;
}
const kmText = t => (Number(t.km) ? `${kmFmt(Number(t.km))} km` : t.mode === 'plane' ? 'km from airports' : '– km');
function orderWaypoints(wps, legs) {
  const inc = new Map(), out = new Map();
  for (const l of legs) {
    if (!l.date) continue;
    if (!out.has(l.from)) out.set(l.from, []); out.get(l.from).push(l.date);
    if (!inc.has(l.to)) inc.set(l.to, []); inc.get(l.to).push(l.date);
  }
  const keyed = wps.map((w, i) => {
    let a = w.arrive || (inc.has(w.id) ? inc.get(w.id).sort().at(-1) : '');
    const d = w.depart || (out.has(w.id) ? out.get(w.id).sort()[0] : '9999-12-31');
    if (!a) a = out.has(w.id) || i === 0 ? '0000-01-01' : '9999-12-31';
    return { w, k: `${a}|${d}`, i };
  });
  keyed.sort((p, q) => (p.k < q.k ? -1 : p.k > q.k ? 1 : p.i - q.i));
  // ties: follow the legs
  for (let pass = 0; pass < keyed.length; pass++) {
    let moved = false;
    for (let i = 0; i + 1 < keyed.length; i++) {
      const p = keyed[i], q = keyed[i + 1];
      if (p.k === q.k && legs.some(l => l.from === q.w.id && l.to === p.w.id)) { keyed[i] = q; keyed[i + 1] = p; moved = true; }
    }
    if (!moved) break;
  }
  return keyed.map(x => x.w);
}

function editorData() {
  const wps = store.rows('waypoints');
  const travel = store.rows('travel');
  const legs = travel.filter(t => t.type === 'leg');
  const ordered = orderWaypoints(wps, legs);
  const pos = new Map(ordered.map((w, i) => [w.id, i]));
  return { wps: ordered, pos, travel, legs, alts: travel.filter(t => t.type === 'alt') };
}


// Place lists (owner only): every populated place, island and harbour of Europe and the Americas,
// one file per country (written by the build from data/reference/places). Input help: the picked
// place brings its coordinates and airports; Python fills in waypoints entered without them.
let COUNTRIES = null;
const PLACE_FILES = new Map();
const KIND_ORDER = { C: 0, A: 1, I: 2, P: 3, H: 4 };
const KIND_LABEL = { I: 'island', H: 'harbour or bay' };
async function countryList() {
  if (!COUNTRIES) COUNTRIES = (await loadJSON('../data/places/countries.json'))?.countries || [];
  return COUNTRIES;
}
function placesIn(cc) {
  if (!PLACE_FILES.has(cc)) {
    PLACE_FILES.set(cc, loadJSON(`../data/places/${cc}.json`).then(d => (d?.places || []).map(r => ({
      name: r[0], region: d.regions[r[1]] || '', lat: r[2], lon: r[3], kind: r[4], pop: r[5], airport: r[6], cc,
      key: fold(r[0]), alts: String(r[7] || '').split('|').filter(Boolean).map(fold),
    }))));
  }
  return PLACE_FILES.get(cc);
}
const countryOf = (text, countries) => {
  const k = fold(text);
  return k ? countries.find(c => fold(c.name) === k || c.code.toLowerCase() === k) : null;
};
/** Places for "El Médano" or "El Médano, Spain": in the country named after the comma, else in the
 *  countries the trip has been to, latest first. Exact names first, then capitals, seats, islands. */
async function searchPlaces(text, ed) {
  const countries = await countryList();
  const parts = text.split(',').map(x => x.trim());
  let q = text.trim(), named = null;
  if (parts.length > 1) {
    const last = fold(parts[parts.length - 1]);
    named = countryOf(parts[parts.length - 1], countries) || (last.length >= 3 && countries.find(c => fold(c.name).startsWith(last)));
    if (named) q = parts.slice(0, -1).join(', ');
  }
  const known = ed.wps.length ? ed.wps : DATA?.waypoints || [];   // the published trip until the editor has loaded
  const trip = [...new Set(known.map(w => countryOf(w.country, countries)?.code).filter(Boolean))].reverse();
  const scope = named ? [named.code] : trip;
  const key = fold(q);
  if (key.length < 2) return { hits: [], scope, countries };
  const found = [];
  for (const cc of scope) {
    for (const pl of await placesIn(cc)) {
      const sc = pl.key === key || pl.alts.includes(key) ? 0 : pl.key.startsWith(key) ? 1 : pl.key.includes(` ${key}`) ? 2 : 9;
      if (sc < 9) found.push({ pl, sc });
    }
  }
  found.sort((a, b) => a.sc - b.sc || (KIND_ORDER[a.pl.kind] ?? 5) - (KIND_ORDER[b.pl.kind] ?? 5) || b.pl.pop - a.pl.pop);
  return { hits: found.slice(0, 8).map(x => x.pl), scope, countries };
}
const placeValue = (pl, countries) => `@${JSON.stringify({ name: pl.name, country: countries.find(c => c.code === pl.cc)?.name || pl.cc,
  region: pl.region, lat: pl.lat, lon: pl.lon, airport: pl.airport })}`;
const decodePlace = v => (String(v || '').startsWith('@') ? JSON.parse(String(v).slice(1)) : null);
/** List entries for the place search: places from the lists, with a note when nothing matches. */
async function placeHits(text, ed) {
  const { hits, scope, countries } = await searchPlaces(text, ed);
  const out = hits.map(pl => ({
    text: pl.name, value: placeValue(pl, countries),
    sub: [KIND_LABEL[pl.kind], pl.region, countries.find(c => c.code === pl.cc)?.name, pl.airport.split(' ')[0]].filter(Boolean).join(' · '),
  }));
  if (!out.length) {
    const where = scope.map(cc => countries.find(c => c.code === cc)?.name || cc).join(', ');
    out.push({ note: where ? `Nothing in ${where}. Add the country after a comma, e.g. “Lima, Peru”.`
      : 'Add the country after a comma, e.g. “Lima, Peru”.' });
  }
  return out;
}
/** From/To of a leg: the trip's waypoints first, then new places from the lists. */
async function legPoints(text, ed) {
  const key = fold(text.split(',')[0]);
  const wps = (ed.wps.length ? ed.wps : DATA?.waypoints || []).filter(w => fold(w.name).includes(key)).slice(0, 4)
    .map(w => ({ text: w.name, sub: ['waypoint', dateSpan(w.arrive, w.depart)].filter(Boolean).join(' · '), value: w.id }));
  const places = (await placeHits(text, ed)).filter(h => h.note === undefined || !wps.length);
  return [...wps, ...places].slice(0, 9);
}
const pointLabel = (v, ed) => decodePlace(v)?.name || ed.wps.find(w => w.id === v)?.name || v;
function pointCoords(v, ed) {
  const pl = decodePlace(v);
  if (pl) return [pl.lat, pl.lon];
  const w = ed.wps.find(x => x.id === v), built = WP.get(v);
  if (w && w.lat !== '' && w.lat != null && w.lon !== '' && w.lon != null) return [Number(w.lat), Number(w.lon)];
  return built && built.lat != null ? [built.lat, built.lon] : null;
}
function gcKm([la1, lo1], [la2, lo2]) {
  const r = Math.PI / 180, h = Math.sin((la2 - la1) * r / 2) ** 2 + Math.cos(la1 * r) * Math.cos(la2 * r) * Math.sin((lo2 - lo1) * r / 2) ** 2;
  return 2 * 6371.0088 * Math.asin(Math.sqrt(h));
}
/** A distance suggestion: straight line between the places × the mode's detour (config [distance]). */
function kmSuggest(v, ed) {
  if (v.type === 'alt' || v.mode === 'plane' || v.local) return null;
  const a = pointCoords(v.from_leg, ed), b = pointCoords(v.to_leg, ed), f = META?.distance?.[v.mode];
  if (!a || !b || !f) return null;
  const line = gcKm(a, b);
  return { km: String(Math.round(line * f)), text: `Suggested: ${kmFmt(line)} km straight line × ${f} for ${MODE_LABEL[v.mode] || v.mode}` };
}
const airportsOf = w => String(w?.airport || '').split(/\s+/).filter(Boolean);
const airportList = text => [...new Set(String(text || '').toUpperCase().split(/[\s,;/]+/).filter(Boolean))].join(' ');
const norm = text => String(text || '').toLowerCase().split(/\s+/).filter(Boolean).join(' ');
const fold = text => String(text || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

// Airports for the waypoint form (owner only): a place's codes are filled in as its name is typed.
let AIRPORTS = null;
async function loadAirports() {
  const data = AIRPORTS ? null : await loadJSON('../data/airports.json');
  if (data?.airports) {
    AIRPORTS = data.airports.map(([code, name, city, cc, size]) => ({
      code, name, cc, size, country: fold(data.countries[cc]), text: ` ${fold(`${name} ${city} ${data.countries[cc] || ''}`)} `,
    }));
  }
  return AIRPORTS;
}
/** Airports named after a place, in their name, city or country ("Paris" → CDG ORY, "Martinique" →
 *  FDF). Airports in the place's own country win, then larger ones; three at most. A place without
 *  its own airport gets its country's, if that has three at most ("Le Marin", Martinique → FDF). */
function airportsFor(place, country) {
  const key = fold(place), home = fold(country);
  if (!AIRPORTS || key.length < 3) return [];
  const inHome = a => home && (a.country === home || a.cc.toLowerCase() === home);
  const hits = AIRPORTS.filter(a => a.text.includes(` ${key} `));
  const local = hits.filter(inHome);
  const country_ = hits.length ? [] : AIRPORTS.filter(inHome);
  const found = local.length ? local : hits.length ? hits : country_.length <= 3 ? country_ : [];
  return found.sort((a, b) => a.size - b.size).slice(0, 3);
}
function airportNames(codes) {
  return airportList(codes).split(' ').filter(Boolean)
    .map(c => { const a = AIRPORTS?.find(x => x.code === c); return a ? `${c} ${a.name}` : `${c}: unknown code`; }).join(' · ');
}

/** Waypoints a from/to text lands on: id, else name, else the waypoints listing the airport code
 *  written in it ("TFN" for El Medano with "TFS TFN"). Mirrors trip.Resolver, for display only. */
function pointTargets(text, wps) {
  const key = norm(text), t = String(text || '').trim();
  const byId = wps.filter(w => w.id.toLowerCase() === key);
  if (byId.length) return byId.map(w => ({ w }));
  const byName = wps.filter(w => norm(w.name) === key);
  if (byName.length) return byName.map(w => ({ w }));
  const codes = /^[A-Za-z]{3}$/.test(t) ? [t.toUpperCase()] : [...t.matchAll(/(?<![A-Za-z])([A-Z]{3})(?![A-Za-z])/g)].map(m => m[1]);
  return wps.flatMap(w => codes.filter(c => airportsOf(w).includes(c)).map(code => ({ w, code })));
}
function pointText(p, wps) {
  const hits = pointTargets(p, wps);
  return hits.length === 1 ? `${shortName(hits[0].w.name)}${hits[0].code ? ` (${hits[0].code})` : ''}` : p;
}
/** An alternative's rows in travel order. */
function chainOrder(rows) {
  const out = [], left = rows.slice(), tos = new Set(rows.map(r => norm(r.to)));
  let cur = left.find(r => !tos.has(norm(r.from))) || left[0];
  while (cur) {
    out.push(cur); left.splice(left.indexOf(cur), 1);
    cur = left.find(r => norm(r.from) === norm(out[out.length - 1].to));
  }
  return out.concat(left);
}
/** Where an alternative starts and ends, as trip.build decides: of the waypoints its first and last
 *  points fit, a reading that stays between two destinations first, then destination ends, then the
 *  shortest span (display only). */
function chainEnds(rows, ed) {
  const c = chainOrder(rows), first = c[0].from, last = c[c.length - 1].to;
  const starts = pointTargets(first, ed.wps), ends = pointTargets(last, ed.wps);
  const p = h => ed.pos.get(h.w.id), dest = h => (h.w.type === 'destination' ? 1 : 0);
  const skips = (st, en) => (ed.wps.some(w => w.type === 'destination' && ed.pos.get(w.id) > p(st) && ed.pos.get(w.id) < p(en)) ? 1 : 0);
  const pairs = starts.flatMap(st => ends.filter(en => p(st) < p(en)).map(en => [st, en]))
    .sort(([s1, e1], [s2, e2]) => (skips(s1, e1) - skips(s2, e2)) || (dest(s2) + dest(e2) - dest(s1) - dest(e1))
      || (p(e1) - p(s1) - p(e2) + p(s2)) || (p(s1) - p(s2)));
  const lone = hs => hs.slice().sort((x, y) => (dest(y) - dest(x)) || (p(y) - p(x)))[0];   // other end not known yet
  const [st, en] = pairs[0] || [lone(starts), lone(ends)];
  return { start: st?.w.id, end: en?.w.id, startCode: st?.code, endCode: en?.code, first, last };
}
/** Live line under an alternative's From/To: where the alternative starts and ends, or what is missing. */
function altEnds(v, ed, existing) {
  const from = String(v.from_alt || '').trim(), to = String(v.to_alt || '').trim();
  if (!from || !to) return '';
  const e = chainEnds([...ed.alts.filter(a => a.option === v.option && a.id !== existing?.id), { from, to }], ed);
  const at = (id, code) => `${shortName(ed.wps.find(w => w.id === id)?.name || id)}${code ? ` (${code})` : ''}`;
  return [
    e.start ? `Starts at ${at(e.start, e.startCode)}.` : `${e.first} is not a waypoint or one of their airports: an alternative must start at one.`,
    e.end ? `Ends at ${at(e.end, e.endCode)}.` : `Continues from ${e.last}: add the next segment, up to a waypoint or one of its airports.`,
  ].join(' ');
}

function waypointForm(existing, ed = editorData()) {
  loadAirports();
  const countries = [...new Set(ed.wps.map(w => w.country).filter(Boolean))];
  countryList().then(list => { countries.push(...list.map(c => c.name).filter(n => !countries.includes(n))); });
  openForm({
    title: existing ? 'Edit waypoint' : 'Add waypoint',
    intro: 'A destination is a place that would have been visited anyway. A stop exists only because of the way of travelling.',
    fields: [
      { name: 'place', label: 'Find place', type: 'place', placeholder: 'e.g. El Médano, Spain', search: q => placeHits(q, ed),
        hint: 'Picks the location and airports. The name below can differ, e.g. the island instead of its main town.' },
      { name: 'name', label: 'Name', type: 'text', required: true, placeholder: 'e.g. Santa Cruz de La Palma',
        suggest: v => decodePlace(v.place)?.name || '' },
      { name: 'type', label: 'Type', type: 'chips', required: true, options: [{ value: 'destination', label: 'Destination' }, { value: 'stop', label: 'Stop' }] },
      { name: 'country', label: 'Country', type: 'datalist', datalist: countries, suggest: v => decodePlace(v.place)?.country || '' },
      { type: 'row', fields: [
        { name: 'arrive', label: 'Arrive', type: 'date' },
        { name: 'depart', label: 'Depart', type: 'date' },
      ] },
      { name: 'airport', label: 'Airports (IATA codes, optional)', type: 'text', placeholder: 'e.g. SPC, or TFS TFN',
        suggest: v => decodePlace(v.place)?.airport || airportsFor(v.name, v.country).map(a => a.code).join(' '),
        hint: 'Filled in from the place name. Flights from here use the first; an alternative can also start or end at another one, e.g. TFN.' },
      { name: 'airport_info', type: 'info', text: v => (v.airport ? airportNames(v.airport)
        : AIRPORTS && fold(v.name).length >= 3 ? 'No airport is named after this place: add the nearest one\'s code if a flight could start here.' : '') },
      { name: 'where', type: 'info', text: v => {
        const pl = decodePlace(v.place);
        if (pl) return `Location: ${[pl.name, pl.region, pl.country].filter(Boolean).join(', ')} (${pl.lat.toFixed(3)}, ${pl.lon.toFixed(3)})`;
        return existing?.lat ? `Location: ${Number(existing.lat).toFixed(3)}, ${Number(existing.lon).toFixed(3)}`
          : 'No location yet: find the place above to put it on the map.';
      } },
      { name: 'note', label: 'Note', type: 'text' },
    ],
    values: existing || { type: 'destination' },
    validate: v => (v.arrive && v.depart && v.depart < v.arrive ? 'Depart is before arrive'
      : v.airport && !/^[\s,;/]*[A-Za-z]{3}([\s,;/]+[A-Za-z]{3})*[\s,;/]*$/.test(v.airport) ? 'Airports: 3-letter codes like SPC, separated by spaces' : ''),
    onSave: v => {
      let id = existing?.id;
      if (!id) {
        const taken = new Set(ed.wps.map(w => w.id));
        const base = store.slug(v.name);
        id = base; for (let n = 2; taken.has(id); n++) id = `${base}-${n}`;
      }
      const pl = decodePlace(v.place);
      const lat = pl ? pl.lat : existing?.lat ?? '', lon = pl ? pl.lon : existing?.lon ?? '';
      store.upsert('waypoints', { ...v, airport: airportList(v.airport), lat, lon, id });
      toast(existing ? 'Saved' : `Added ${v.name}`);
    },
    onDelete: existing ? () => {
      const used = ed.travel.filter(t => t.from === existing.id || t.to === existing.id).length;
      if (used) throw new Error(`Used by ${used} travel row(s); change those first.`);
      store.remove('waypoints', existing.id); toast('Deleted');
    } : undefined,
  });
}

function travelForm(existing, preset = {}, ed = editorData()) {
  const optionNames = [...new Set(ed.alts.map(a => a.option).filter(Boolean))];
  const codes = new Set(ed.wps.flatMap(airportsOf));
  const pointList = [...ed.wps.map(w => ({ value: w.id, label: w.name })),
    ...ed.wps.flatMap(w => airportsOf(w).map(c => ({ value: c, label: `${w.name} airport` }))),
    ...[...new Set(ed.alts.flatMap(a => [a.from, a.to]).filter(p => !ed.pos.has(p) && !codes.has(p)))].map(p => ({ value: p, label: 'via point' }))];
  const vehicles = (META?.vehicles || []).map(v => v.name);
  const values = existing ? { ...existing } : { type: 'leg', ...preset };
  values.from_leg = values.from_alt = values.from || '';
  values.to_leg = values.to_alt = values.to || '';
  if (existing && existing.type === 'leg' && existing.from && existing.from === existing.to) values.local = '1';
  const isAlt = v => v.type === 'alt';
  const kind = existing ? (existing.type === 'alt' ? 'alternative' : values.local ? 'local trip' : 'leg')
    : (values.type === 'alt' ? 'alternative' : values.local ? 'local trip' : 'leg');
  openForm({
    title: `${existing ? 'Edit' : 'Add'} ${kind}`,
    fields: [
      { name: 'type', label: 'Kind', type: 'chips', required: true, options: [{ value: 'leg', label: 'Leg (happened)' }, { value: 'alt', label: 'Alternative' }] },
      { name: 'option', label: 'Alternative name', type: 'datalist', datalist: optionNames, show: isAlt, required: true,
        hint: 'Segments with the same name form one alternative (e.g. a connection via Paris).' },
      { name: 'main', label: 'Main alternative for this journey', type: 'checkbox', show: isAlt },
      { name: 'from_leg', label: 'From', type: 'place', show: v => !isAlt(v), required: true, placeholder: 'e.g. Cali, Colombia',
        search: q => legPoints(q, ed), display: v => pointLabel(v, ed) },
      { name: 'to_leg', label: 'To', type: 'place', show: v => !isAlt(v) && !v.local, required: true, placeholder: 'e.g. Lima, Peru',
        search: q => legPoints(q, ed), display: v => pointLabel(v, ed),
        hint: 'A waypoint of the trip, or any place: a new place becomes a stop on saving.' },
      { name: 'local', label: 'Local trip: starts and ends here (e.g. driving around the island)', type: 'checkbox', show: v => !isAlt(v),
        hint: 'Local travel has no alternative of its own: it counts the same in both worlds, unless an alternative skips this place.' },
      { type: 'row', fields: [
        { name: 'from_alt', label: 'From', type: 'datalist', datalist: pointList, show: isAlt, required: true },
        { name: 'to_alt', label: 'To', type: 'datalist', datalist: pointList, show: isAlt, required: true,
          hint: 'Flights: write airports as codes, e.g. BCN' },
      ] },
      { name: 'alt_ends', type: 'info', show: isAlt, text: v => altEnds(v, ed, existing) },
      { name: 'date', label: 'Date', type: 'date', show: v => !isAlt(v), required: true, default: today },
      { type: 'row', fields: [
        { name: 'mode', label: 'Mode', type: 'select', required: true, options: MODES.map(m => ({ value: m, label: MODE_LABEL[m] || m })) },
        { name: 'km', label: 'Distance (km)', type: 'number',
          required: v => v.mode !== 'plane' && !(Number(v.fuel_l) > 0) && !(Number(v.engine_h) > 0),
          suggest: v => kmSuggest(v, ed)?.km || '',
          hint: 'Flights: leave empty to compute from airport codes. Optional with litres or engine hours.' },
      ] },
      { name: 'km_info', type: 'info', text: v => kmSuggest(v, ed)?.text || '' },
      { name: 'vehicle', label: 'Vehicle, service or vessel', type: 'datalist', datalist: vehicles, placeholder: 'e.g. Bencomo Express, TGV Lyria, A320, Citroën C1 (95)' },
      { name: 'profile_info', type: 'info', text: v => describeProfile(v.mode, v.vehicle, v.km, v.fuel_l, v.engine_h) },
      { type: 'row', fields: [
        { name: 'occ_max', label: 'Occupancy max', type: 'number', hint: 'seats, berths' },
        { name: 'occ_obs', label: 'Occupancy observed', type: 'number', hint: 'people aboard' },
      ] },
      { name: 'fuel_l', label: 'Fuel used (litres, whole vehicle)', type: 'number', show: v => ['sail', 'car', 'taxi'].includes(v.mode) },
      { name: 'engine_h', label: 'Engine hours, incl. generator', type: 'number', show: v => v.mode === 'sail',
        hint: 'Used when litres are unknown (about 1.2–4 L/h). Add about half an hour per hour of dinghy use.' },
      { name: 'note', label: 'Note', type: 'text' },
      { name: 'next', label: 'Add a connecting segment after saving', type: 'checkbox', show: v => isAlt(v) && !existing },
    ],
    values,
    validate: v => {
      if (isAlt(v)) return v.from_alt === v.to_alt ? 'An alternative needs a different start and end' : '';
      if (!v.local && v.from_leg === v.to_leg) return 'From and to are the same. For travel around one place, tick "Local trip".';
      return '';
    },
    onSave: v => {
      const alt = isAlt(v);
      // a place picked from the lists becomes a new stop, dated by the leg (its type can be changed later)
      const ensure = (val, role) => {
        const pl = decodePlace(val);
        if (!pl) return val;
        const taken = new Set(store.rows('waypoints').map(w => w.id));
        const base = store.slug(pl.name);
        let id = base; for (let n = 2; taken.has(id); n++) id = `${base}-${n}`;
        store.upsert('waypoints', { id, name: pl.name, type: 'stop', country: pl.country, arrive: v.date,
          depart: role === 'from' ? v.date : '', note: '', airport: pl.airport, lat: pl.lat, lon: pl.lon });
        return id;
      };
      const from = alt ? v.from_alt : ensure(v.from_leg, 'from');
      const to = alt ? v.to_alt : v.local ? from : ensure(v.to_leg, 'to');
      const row = {
        id: existing?.id || `${alt ? 'A' : 'L'}${store.rand(4)}`, type: v.type, option: alt ? v.option : '',
        main: alt && v.main ? '1' : '', date: alt ? (existing?.date || '') : v.date,
        from, to, mode: v.mode, vehicle: v.vehicle,
        km: v.km, occ_max: v.occ_max, occ_obs: v.occ_obs, fuel_l: v.fuel_l, engine_h: v.engine_h, note: v.note,
      };
      store.upsert('travel', row);
      if (alt) {
        // one alternative = all rows with that name: keep its main flag consistent
        for (const r of ed.alts.filter(a => a.option === v.option && a.id !== row.id && (a.main ? '1' : '') !== row.main)) store.upsert('travel', { ...r, main: row.main });
      }
      toast(existing ? 'Saved' : 'Added');
      if (alt && v.next) setTimeout(() => travelForm(null, { type: 'alt', option: v.option, main: v.main, from: row.to, mode: v.mode }), 50);
    },
    onDelete: existing ? () => { store.remove('travel', existing.id); toast('Deleted'); } : undefined,
    extra: existing && existing.type === 'leg' && existing.from !== existing.to ? {
      label: 'Copy as return trip',
      onClick: () => setTimeout(() => travelForm(null, {
        type: 'leg', from: existing.to, to: existing.from, mode: existing.mode, vehicle: existing.vehicle,
        km: existing.km, occ_max: existing.occ_max,
      }), 50),
    } : undefined,
  });
}

function edRow(parent, { title, detail, value, pending, onClick }) {
  const row = document.createElement('div'); row.className = `ed-row${pending ? ' pending' : ''}`; row.tabIndex = 0; row.setAttribute('role', 'button');
  const t = document.createElement('div'); t.className = 't'; t.textContent = title;
  const v = document.createElement('div'); v.className = 'v'; v.textContent = value || '';
  const d = document.createElement('div'); d.className = 'd'; d.textContent = detail || '';
  row.append(t, v, d);
  row.addEventListener('click', onClick);
  row.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onClick(); } });
  parent.appendChild(row);
}
function travelDetail(t) {
  const occ = t.occ_obs ? `${t.occ_obs}${t.occ_max ? `/${t.occ_max}` : ''} aboard` : t.occ_max ? `max ${t.occ_max}` : '';
  return [MODE_LABEL[t.mode] || t.mode, t.vehicle, occ, t.note].filter(Boolean).join(' · ');
}

function renderEditor() {
  if (!store.isOwner()) return;
  const host = $('#ed-body');
  host.replaceChildren();
  const ed = editorData();
  const name = id => ed.wps.find(w => w.id === id)?.name || id;
  const tab = document.querySelector('input[name="ed-tab"]:checked')?.value || 'journeys';
  if (!ed.wps.length && !ed.travel.length) {
    const p = document.createElement('div'); p.className = 'card empty';
    const b = document.createElement('b'); b.textContent = store.hasData('waypoints') ? 'No trip data yet' : 'Loading trip data…';
    p.append(b, 'Start with home as a destination, then add the places visited and the legs between them.');
    host.appendChild(p);
    return;
  }
  if (tab === 'waypoints') {
    const box = document.createElement('div'); box.className = 'ed-group';
    for (const w of ed.wps) {
      edRow(box, { title: w.name, value: w.type, pending: w._pending,
        detail: [w.country, dateSpan(w.arrive, w.depart), w.airport && `airport${airportsOf(w).length > 1 ? 's' : ''} ${airportsOf(w).join(', ')}`, w.note].filter(Boolean).join(' · '),
        onClick: () => waypointForm(w, ed) });
    }
    host.appendChild(box);
    return;
  }
  const dests = ed.wps.filter(w => w.type === 'destination');
  const placed = new Set();
  // where each alternative starts and ends; those that skip destinations only count under "Direct"
  const ends = new Map([...d3.group(ed.alts, t => t.option)].map(([n, rows]) => [n, chainEnds(rows, ed)]));
  const skipsDest = n => {
    const e = ends.get(n), s = ed.pos.get(e?.start), f = ed.pos.get(e?.end);
    return s != null && f != null && dests.some(w => ed.pos.get(w.id) > s && ed.pos.get(w.id) < f);
  };
  const group = (title, sub, a, b, withLeg = true) => {
    const box = document.createElement('div'); box.className = 'ed-group';
    const head = document.createElement('header');
    const left = document.createElement('div');
    const h = document.createElement('h3'); h.textContent = title;
    const s = document.createElement('div'); s.className = 'muted'; s.textContent = sub;
    left.append(h, s);
    const btns = document.createElement('div'); btns.style.display = 'flex'; btns.style.gap = '6px';
    const addLeg = document.createElement('button'); addLeg.type = 'button'; addLeg.className = 'btn small'; addLeg.textContent = '+ Leg';
    addLeg.addEventListener('click', () => travelForm(null, { type: 'leg', from: a || '' }, ed));
    if (withLeg) btns.appendChild(addLeg);
    if (a && b) {
      const addAlt = document.createElement('button'); addAlt.type = 'button'; addAlt.className = 'btn small'; addAlt.textContent = '+ Alternative';
      addAlt.addEventListener('click', () => {
        const base = `${store.slug(shortName(name(a)))}-${store.slug(shortName(name(b)))}`;
        const taken = new Set(ed.alts.map(x => x.option));
        let opt = base; for (let n = 2; taken.has(opt); n++) opt = `${base}-${n}`;
        const hasMain = [...ends].some(([n, e]) => e.start === a && ed.alts.some(x => x.option === n && x.main));
        travelForm(null, { type: 'alt', option: opt, main: hasMain ? '' : '1', from: a, to: b, mode: 'plane' }, ed);
      });
      btns.appendChild(addAlt);
    }
    head.append(left, btns);
    box.appendChild(head);
    host.appendChild(box);
    return box;
  };
  const between = (t, a, b) => t.from !== t.to && ed.pos.has(t.from) && ed.pos.has(t.to)
    && ed.pos.get(a) <= ed.pos.get(t.from) && ed.pos.get(t.to) <= ed.pos.get(b);
  // local travel (start = end) gets its own group after the journey that arrives there
  const locals = d3.group(ed.legs.filter(t => t.from === t.to && ed.pos.has(t.from)), t => t.from);
  const localGroups = (lo, hi) => {
    for (const w of ed.wps) {
      const p = ed.pos.get(w.id);
      if (p <= lo || p > hi || !locals.has(w.id)) continue;
      const list = locals.get(w.id).slice().sort((x, y) => String(x.date).localeCompare(String(y.date)));
      const box = document.createElement('div'); box.className = 'ed-group';
      const head = document.createElement('header');
      const left = document.createElement('div');
      const h = document.createElement('h3'); h.textContent = `Around ${shortName(w.name)}`;
      const s = document.createElement('div'); s.className = 'muted';
      s.textContent = `${list.length} local trip${list.length === 1 ? '' : 's'} · in both worlds unless an alternative skips ${shortName(w.name)}`;
      left.append(h, s);
      const add = document.createElement('button'); add.type = 'button'; add.className = 'btn small'; add.textContent = '+ Local trip';
      add.addEventListener('click', () => travelForm(null, { type: 'leg', local: '1', from: w.id, to: w.id, mode: list.at(-1)?.mode || 'car' }, ed));
      head.append(left, add);
      box.appendChild(head);
      for (const t of list) {
        placed.add(t.id);
        edRow(box, { title: [t.date && fmtDate(t.date), MODE_LABEL[t.mode] || t.mode].filter(Boolean).join(' · '),
          value: kmText(t), pending: t._pending, detail: travelDetail(t), onClick: () => travelForm(t, {}, ed) });
      }
      host.appendChild(box);
    }
  };
  localGroups(-Infinity, dests.length ? ed.pos.get(dests[0].id) : Infinity);
  for (let i = 0; i + 1 < dests.length; i++) {
    const a = dests[i].id, b = dests[i + 1].id;
    const legs = ed.legs.filter(t => between(t, a, b)).sort((p, q) => (ed.pos.get(p.from) - ed.pos.get(q.from)) || String(p.date).localeCompare(String(q.date)));
    const startsIn = n => { const p = ed.pos.get(ends.get(n).start); return p >= ed.pos.get(a) && p < ed.pos.get(b); };
    const opts = new Map([...ends.keys()].filter(n => !skipsDest(n) && startsIn(n))
      .map(n => [n, chainOrder(ed.alts.filter(t => t.option === n))]));
    const box = group(`${shortName(name(a))} → ${shortName(name(b))}`, `${legs.length} leg${legs.length === 1 ? '' : 's'} · ${opts.size} alternative${opts.size === 1 ? '' : 's'}`, a, b);
    if (legs.length) { const s = document.createElement('div'); s.className = 'ed-sub'; s.textContent = 'Legs'; box.appendChild(s); }
    for (const t of legs) {
      placed.add(t.id);
      edRow(box, { title: `${shortName(name(t.from))} → ${shortName(name(t.to))}`, value: kmText(t), pending: t._pending,
        detail: [t.date && fmtDate(t.date), travelDetail(t)].filter(Boolean).join(' · '), onClick: () => travelForm(t, {}, ed) });
    }
    for (const [optName, rows] of opts) {
      const s = document.createElement('div'); s.className = 'ed-sub';
      s.textContent = `Alternative: ${optName}${rows.some(r => r.main) ? ' (main)' : ''}`;
      box.appendChild(s);
      for (const t of rows) {
        placed.add(t.id);
        edRow(box, { title: `${pointText(t.from, ed.wps)} → ${pointText(t.to, ed.wps)}`, value: kmText(t), pending: t._pending,
          detail: travelDetail(t), onClick: () => travelForm(t, {}, ed) });
      }
    }
    localGroups(ed.pos.get(a), ed.pos.get(b));
  }
  if (dests.length) localGroups(ed.pos.get(dests[dests.length - 1].id), Infinity);
  const direct = d3.group(ed.alts.filter(t => skipsDest(t.option)), t => t.option);
  if (direct.size) {
    const box = group('Across several destinations', 'Alternatives that skip destinations, used under "Compare: Direct"', '', '', false);
    for (const [optName, rows] of direct) {
      const e = ends.get(optName);
      const s = document.createElement('div'); s.className = 'ed-sub';
      s.textContent = `Alternative: ${optName}${rows.some(r => r.main) ? ' (main)' : ''} · ${shortName(name(e.start))} → ${shortName(name(e.end))}`;
      box.appendChild(s);
      for (const t of chainOrder(rows)) {
        placed.add(t.id);
        edRow(box, { title: `${pointText(t.from, ed.wps)} → ${pointText(t.to, ed.wps)}`, value: kmText(t), pending: t._pending,
          detail: travelDetail(t), onClick: () => travelForm(t, {}, ed) });
      }
    }
  }
  // chain rows continue from via points: place them with their option
  const leftover = ed.travel.filter(t => !placed.has(t.id) && !(t.type === 'alt' && ed.alts.some(a => placed.has(a.id) && a.option === t.option)));
  const followers = ed.travel.filter(t => !placed.has(t.id) && !leftover.includes(t));
  for (const t of followers) {
    const box = [...host.querySelectorAll('.ed-sub')].find(s => s.textContent.startsWith(`Alternative: ${t.option}`));
    if (box) {
      const holder = document.createElement('div');
      edRow(holder, { title: `${pointText(t.from, ed.wps)} → ${pointText(t.to, ed.wps)}`, value: kmText(t), pending: t._pending,
        detail: travelDetail(t), onClick: () => travelForm(t, {}, ed) });
      let after = box; while (after.nextElementSibling && after.nextElementSibling.classList.contains('ed-row')) after = after.nextElementSibling;
      after.after(holder.firstChild);
    }
  }
  if (leftover.length) {
    const box = group('Not placed yet', 'Rows whose waypoints are missing or outside two destinations', '', '');
    for (const t of leftover) {
      edRow(box, { title: `${t.type === 'alt' ? `Alternative ${t.option}: ` : ''}${name(t.from)} → ${name(t.to)}`, value: kmText(t),
        pending: t._pending, detail: [t.date && fmtDate(t.date), travelDetail(t)].filter(Boolean).join(' · '), onClick: () => travelForm(t, {}, ed) });
    }
  }
}

function renderIssues() {
  const host = $('#issues');
  host.replaceChildren();
  const issues = DATA?.issues || [];
  if (!store.isOwner() || !issues.length) return;
  const box = document.createElement('div'); box.className = 'card';
  const h = document.createElement('p'); h.className = 'eyebrow'; h.textContent = `Data issues in the last build (${issues.length})`;
  const ul = document.createElement('ul'); ul.className = 'issues';
  for (const i of issues) { const li = document.createElement('li'); li.textContent = `${i.table} ${i.id}: ${i.message}`; ul.appendChild(li); }
  box.append(h, ul);
  host.appendChild(box);
}

// ---------------------------------------------------------------- wiring
initChrome(META);
const hasDash = DATA && DATA.waypoints?.length && DATA.travels?.length;
if (hasDash) {
  buildLensBar();
  renderDash();
  onResize(() => { renderStrip(); renderMap(); renderRoute(); renderCumulative(); renderJourneys(); renderMethodCheck(); renderIntensity(); });
  onThemeChange(renderDash);
  $('#mc-select').addEventListener('change', e => { mcSel = e.target.value; renderMethodCheck(); });
} else {
  $('#dash').hidden = true;
  document.querySelector('.lensbar').hidden = true;
  const e = $('#empty'); e.hidden = false;
  const box = document.createElement('div'); box.className = 'card empty'; box.style.marginTop = '20px';
  const b = document.createElement('b'); b.textContent = 'No trip data yet';
  box.append(b, store.isOwner() ? 'Add waypoints, legs and alternatives below. The charts appear after the next build.' : 'Check back soon.');
  e.appendChild(box);
}
wireTableToggles();
document.querySelectorAll('input[name="ed-tab"]').forEach(r => r.addEventListener('change', renderEditor));
$('#add-wp').addEventListener('click', () => waypointForm());
$('#add-leg').addEventListener('click', () => travelForm(null, { type: 'leg' }));
$('#add-alt').addEventListener('click', () => travelForm(null, { type: 'alt', mode: 'plane', main: '1' }));
$('#add-local').addEventListener('click', () => travelForm(null, { type: 'leg', local: '1', mode: 'car' }));
store.onChange(renderEditor);
renderEditor();
renderIssues();
const built = DATA?.meta?.built;
$('#foot').textContent = built ? `Data built ${new Date(built).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' })} · ${DATA.meta.draws} Monte Carlo draws` : 'No build yet';
if (store.isOwner()) store.syncAll(['waypoints', 'travel']);
