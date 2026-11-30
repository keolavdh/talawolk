// Handwriting blocks: pen/stylus input recorded as SVG.
//
// Coordinates live in a 1000-unit-wide viewBox, so a page looks the same on a phone,
// an iPad or a 4K monitor. Each stroke's raw points are kept in a data attribute,
// so strokes can be erased and re-rendered later; the SVG itself is a plain,
// standalone image anyone can open.

import { getStroke } from '../vendor/perfect-freehand.mjs';

const NS = 'http://www.w3.org/2000/svg';
export const INK_WIDTH = 1000;
const DEFAULT_HEIGHT = 700;
const GROW_BY = 350;

export const inkTool = {
  tool: 'pen',        // 'pen' | 'hl' | 'eraser'
  color: '#1d2433',
  size: 5,
  fingerDraws: false, // when false, fingers scroll and only pen/mouse draws
};

const PEN_OPTS = { thinning: 0.6, smoothing: 0.55, streamline: 0.45, start: { taper: 0 }, end: { taper: 0 } };
const HL_OPTS = { thinning: 0, smoothing: 0.6, streamline: 0.6 };

function r1(n) { return Math.round(n * 10) / 10; }

function outlineToPath(pts) {
  if (pts.length < 2) return '';
  let d = `M${r1(pts[0][0])} ${r1(pts[0][1])}Q`;
  for (let i = 0; i < pts.length; i++) {
    const [x0, y0] = pts[i];
    const [x1, y1] = pts[(i + 1) % pts.length];
    d += `${r1(x0)} ${r1(y0)} ${r1((x0 + x1) / 2)} ${r1((y0 + y1) / 2)} `;
  }
  return d + 'Z';
}

function strokePath(s) {
  const opts = s.tool === 'hl' ? HL_OPTS : PEN_OPTS;
  return outlineToPath(getStroke(s.points, { ...opts, size: s.size, simulatePressure: !s.pressure, last: true }));
}

function encodePoints(points) {
  return points.map(([x, y, p]) => `${r1(x)},${r1(y)},${Math.round((p ?? 0.5) * 100) / 100}`).join(' ');
}
function decodePoints(str) {
  return str.trim().split(/\s+/).map((t) => t.split(',').map(Number)).filter((p) => p.length === 3 && p.every(Number.isFinite));
}

const safeColor = (c) => (/^#[0-9a-fA-F]{3,8}$/.test(c || '') ? c : '#1d2433');

/** Parse stored SVG back into stroke data (never injects the stored markup). */
export function parseInk(svgText) {
  const out = { height: DEFAULT_HEIGHT, strokes: [] };
  if (!svgText) return out;
  try {
    const doc = new DOMParser().parseFromString(svgText, 'image/svg+xml');
    const root = doc.documentElement;
    const vb = (root.getAttribute('viewBox') || '').split(/\s+/).map(Number);
    if (vb.length === 4 && vb[3] > 0) out.height = Math.min(vb[3], 20000);
    for (const p of root.querySelectorAll('path[data-p]')) {
      const points = decodePoints(p.getAttribute('data-p'));
      if (!points.length) continue;
      out.strokes.push({
        points,
        tool: p.getAttribute('data-t') === 'hl' ? 'hl' : 'pen',
        color: safeColor(p.getAttribute('fill')),
        size: Math.max(1, Math.min(80, Number(p.getAttribute('data-s')) || 5)),
        pressure: p.getAttribute('data-pr') === '1',
      });
    }
  } catch { /* unreadable: start blank */ }
  return out;
}

export function serializeInk({ height, strokes }) {
  const paths = strokes.map((s) =>
    `<path d="${strokePath(s)}" fill="${s.color}"${s.tool === 'hl' ? ' fill-opacity="0.35"' : ''} data-t="${s.tool}" data-s="${s.size}" data-pr="${s.pressure ? 1 : 0}" data-p="${encodePoints(s.points)}"/>`);
  return `<svg xmlns="${NS}" viewBox="0 0 ${INK_WIDTH} ${Math.round(height)}" width="${INK_WIDTH}" height="${Math.round(height)}">${paths.join('')}</svg>`;
}

export function isInkEmpty(svgText) { return parseInk(svgText).strokes.length === 0; }

/** Static, read-only rendering (used for previews). */
export function renderInkStatic(svgText) {
  const data = parseInk(svgText);
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', `0 0 ${INK_WIDTH} ${data.height}`);
  for (const s of data.strokes) svg.appendChild(makePathEl(s));
  return svg;
}

function makePathEl(s) {
  const el = document.createElementNS(NS, 'path');
  el.setAttribute('d', strokePath(s));
  el.setAttribute('fill', s.color);
  if (s.tool === 'hl') el.setAttribute('fill-opacity', '0.35');
  return el;
}

export class InkBlock {
  /**
   * @param {HTMLElement} host
   * @param {string} svgText
   * @param {{onCommit:(svg:string)=>void, onActivate:(b:InkBlock)=>void, scroller:()=>HTMLElement}} opts
   */
  constructor(host, svgText, opts) {
    this.opts = opts;
    this.data = parseInk(svgText);
    this.undoStack = [];
    this.redoStack = [];
    this.active = null; // stroke being drawn

    this.wrap = document.createElement('div');
    this.wrap.className = 'ink-paper';
    this.svg = document.createElementNS(NS, 'svg');
    this.svg.classList.add('ink-svg');
    this.wrap.appendChild(this.svg);
    host.appendChild(this.wrap);

    this.ro = new ResizeObserver(() => this.layout());
    this.ro.observe(this.wrap);
    this.render();
    this.bind();
  }

  layout() {
    const w = this.wrap.clientWidth || 1;
    this.wrap.style.setProperty('--u', `${(40 * w) / INK_WIDTH}px`);
  }

  render() {
    this.svg.setAttribute('viewBox', `0 0 ${INK_WIDTH} ${this.data.height}`);
    this.wrap.style.aspectRatio = `${INK_WIDTH} / ${this.data.height}`;
    this.svg.replaceChildren(...this.data.strokes.map((s) => {
      const el = makePathEl(s);
      s.el = el;
      return el;
    }));
  }

  toPoint(e) {
    const r = this.svg.getBoundingClientRect();
    const k = INK_WIDTH / r.width;
    return [(e.clientX - r.left) * k, (e.clientY - r.top) * k, e.pressure || 0.5];
  }

  bind() {
    const svg = this.svg;
    let mode = null; // 'draw' | 'erase' | 'scroll'
    let lastY = 0;
    let pid = null;

    // iPad: stop Apple Pencil from scrolling or triggering Scribble while still letting fingers scroll.
    svg.addEventListener('touchstart', (e) => {
      for (const t of e.touches) if (t.touchType === 'stylus') { e.preventDefault(); return; }
    }, { passive: false });
    svg.addEventListener('contextmenu', (e) => e.preventDefault());

    svg.addEventListener('pointerdown', (e) => {
      if (pid !== null) return;
      const isFinger = e.pointerType === 'touch';
      if (isFinger && !inkTool.fingerDraws) {
        mode = 'scroll'; lastY = e.clientY; pid = e.pointerId;
        try { svg.setPointerCapture(e.pointerId); } catch { /* synthetic or already released */ }
        return;
      }
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      e.preventDefault();
      pid = e.pointerId;
      try { svg.setPointerCapture(e.pointerId); } catch { /* synthetic or already released */ }
      this.opts.onActivate(this);
      // Pen eraser end (Surface pen) or barrel button (S Pen) erases.
      const eraserButton = (e.buttons & 32) || (e.pointerType === 'pen' && (e.buttons & 2));
      if (inkTool.tool === 'eraser' || eraserButton) {
        mode = 'erase';
        this.erased = [];
        this.eraseAt(this.toPoint(e));
      } else {
        mode = 'draw';
        const hasPressure = e.pointerType === 'pen' && e.pressure > 0 && e.pressure !== 0.5;
        const isHl = inkTool.tool === 'hl';
        this.active = {
          points: [this.toPoint(e)],
          tool: isHl ? 'hl' : 'pen',
          color: inkTool.color,
          size: isHl ? Math.max(18, inkTool.size * 4) : inkTool.size,
          pressure: e.pointerType === 'pen',
          _pressureSeen: hasPressure,
        };
        this.active.el = makePathEl(this.active);
        svg.appendChild(this.active.el);
      }
    });

    svg.addEventListener('pointermove', (e) => {
      if (e.pointerId !== pid) return;
      if (mode === 'scroll') {
        const sc = this.opts.scroller();
        sc.scrollBy(0, lastY - e.clientY);
        lastY = e.clientY;
        return;
      }
      const evs = e.getCoalescedEvents ? e.getCoalescedEvents() : [e];
      if (mode === 'erase') {
        for (const ev of (evs.length ? evs : [e])) this.eraseAt(this.toPoint(ev));
        return;
      }
      if (mode === 'draw' && this.active) {
        for (const ev of (evs.length ? evs : [e])) this.active.points.push(this.toPoint(ev));
        this.active.el.setAttribute('d', strokePath(this.active));
        const y = this.active.points[this.active.points.length - 1][1];
        if (y > this.data.height - 90) this.grow(GROW_BY, false);
      }
    });

    const end = (e) => {
      if (e.pointerId !== pid) return;
      pid = null;
      if (mode === 'draw' && this.active) {
        const s = this.active;
        this.active = null;
        // If the pen never reported real pressure, render it with simulated pressure.
        s.pressure = s.pressure && s._pressureSeen;
        delete s._pressureSeen;
        s.el.setAttribute('d', strokePath(s));
        this.data.strokes.push(s);
        this.pushUndo({ type: 'add', stroke: s });
        this.commit();
      } else if (mode === 'erase' && this.erased.length) {
        this.pushUndo({ type: 'remove', strokes: this.erased });
        this.erased = [];
        this.commit();
      }
      mode = null;
    };
    svg.addEventListener('pointerup', end);
    svg.addEventListener('pointercancel', end);
  }

  eraseAt([x, y]) {
    const keep = [];
    for (const s of this.data.strokes) {
      const r2 = (12 + s.size / 2) ** 2;
      const hit = s.points.some(([px, py]) => (px - x) ** 2 + (py - y) ** 2 < r2)
        || segmentsHit(s.points, x, y, r2);
      if (hit) { s.el.remove(); this.erased.push(s); } else keep.push(s);
    }
    this.data.strokes = keep;
  }

  grow(by, commit = true) {
    this.data.height += by;
    this.svg.setAttribute('viewBox', `0 0 ${INK_WIDTH} ${this.data.height}`);
    this.wrap.style.aspectRatio = `${INK_WIDTH} / ${this.data.height}`;
    if (commit) { this.pushUndo({ type: 'grow', by }); this.commit(); }
  }

  /** Shrink to just below the lowest stroke. */
  trim() {
    const maxY = this.data.strokes.reduce((m, s) => Math.max(m, ...s.points.map((p) => p[1] + s.size)), 0);
    const h = Math.max(300, Math.ceil(maxY + 60));
    if (h >= this.data.height) return;
    const by = h - this.data.height;
    this.grow(by);
  }

  pushUndo(op) { this.undoStack.push(op); this.redoStack.length = 0; }

  undo() { this.applyOp(this.undoStack, this.redoStack, true); }
  redo() { this.applyOp(this.redoStack, this.undoStack, false); }
  canUndo() { return this.undoStack.length > 0; }
  canRedo() { return this.redoStack.length > 0; }

  applyOp(from, to, reverse) {
    const op = from.pop();
    if (!op) return;
    const addStrokes = (list) => { for (const s of list) { this.data.strokes.push(s); this.svg.appendChild(s.el); } };
    const removeStrokes = (list) => {
      const set = new Set(list);
      this.data.strokes = this.data.strokes.filter((s) => !set.has(s));
      for (const s of list) s.el.remove();
    };
    if (op.type === 'add') (reverse ? removeStrokes : addStrokes)([op.stroke]);
    if (op.type === 'remove') (reverse ? addStrokes : removeStrokes)(op.strokes);
    if (op.type === 'clear') (reverse ? addStrokes : removeStrokes)(op.strokes);
    if (op.type === 'grow') {
      this.data.height += reverse ? -op.by : op.by;
      this.svg.setAttribute('viewBox', `0 0 ${INK_WIDTH} ${this.data.height}`);
      this.wrap.style.aspectRatio = `${INK_WIDTH} / ${this.data.height}`;
    }
    to.push(op);
    this.commit();
  }

  clear() {
    if (!this.data.strokes.length) return;
    const strokes = this.data.strokes.slice();
    for (const s of strokes) s.el.remove();
    this.data.strokes = [];
    this.pushUndo({ type: 'clear', strokes });
    this.commit();
  }

  commit() { this.opts.onCommit(serializeInk(this.data)); }

  destroy() { this.ro.disconnect(); }
}

function segmentsHit(pts, x, y, r2) {
  for (let i = 1; i < pts.length; i++) {
    const [ax, ay] = pts[i - 1], [bx, by] = pts[i];
    const dx = bx - ax, dy = by - ay;
    const len = dx * dx + dy * dy;
    if (!len) continue;
    let t = ((x - ax) * dx + (y - ay) * dy) / len;
    t = Math.max(0, Math.min(1, t));
    const cx = ax + t * dx - x, cy = ay + t * dy - y;
    if (cx * cx + cy * cy < r2) return true;
  }
  return false;
}
