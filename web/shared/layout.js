// 열람실 지도: 깨끗하게 다듬은 temi 맵 위에 책상·의자(좌석 번호)·대여 데스크·계단·temi를 그린다.
// 학생 앱(자리 고르기, 배달 현황)과 시뮬레이터가 같이 쓴다. 배치 데이터는 ./layout/library.json.
//
// 좌표는 temi 맵 좌표(m, y가 위로 커짐). 바탕 그림 픽셀 (ix, iy) ↔ 맵 좌표:
//   x = originX + ix * resolution,   y = originY + (height - iy) * resolution

const BASE = '/shared/layout/';

const C = {
  outside: '#ece9e2',
  table: '#ffffff',
  tableLine: '#c9d8d1',
  tableText: '#9aa49f',
  chair: '#e5f0eb',
  chairLine: '#b5cfc4',
  chairText: '#4a5551',
  green: '#2d6e62',
  greenSoft: 'rgba(45, 110, 98, 0.16)',
  warm: '#a0642b',
  text: '#1e2724',
  white: '#ffffff',
};
const FONT = "Pretendard, 'Apple SD Gothic Neo', 'Malgun Gothic', sans-serif";
const MAX_SCALE = 70; // px / m

let cached = null;

/** 배치 데이터와 바탕 그림을 한 번만 받아 둔다 */
export async function loadLayout() {
  if (cached) return cached;
  cached = (async () => {
    const res = await fetch(`${BASE}library.json`);
    if (!res.ok) throw new Error('지도 데이터를 불러오지 못했어요');
    const layout = await res.json();
    const img = new Image();
    img.src = BASE + layout.map.image;
    await img.decode();
    const seats = new Map();
    for (const t of layout.tables) for (const s of t.seats) seats.set(s.no, { ...s, table: t });
    return { ...layout, img, seats };
  })();
  return cached;
}

/** 좌석 번호 → { no, x, y, table } (없으면 null) */
export const seatOf = (layout, no) => layout.seats.get(Number(no)) ?? null;

// ── 길 찾기 ──────────────────────────────
// 실제 temi는 스스로 길을 찾는다. 여기서는 화면에 '예상 경로'를 그리고 시뮬레이터가 계단·책상을
// 돌아가게 하려고, 바탕 그림의 흰 바닥만 지나갈 수 있는 격자를 만들어 A*로 찾는다.
const CELL = 0.1; // 격자 한 칸 (m)
const CLEAR = 0.3; // temi 반지름 + 여유 (m). 벽·책상·의자에서 이만큼은 떨어진다
const SQUEEZE = 0.18; // 맵 노이즈로 좁아 보이는 통로(예: 홈베이스 앞)는 이만큼까지 비싸게 쳐서 지나간다
const PREFER = 0.9; // 이보다 가까우면 조금씩 비싸게 쳐서 통로 가운데로 다니게 한다

function buildGrid(layout) {
  const { width: W, height: H, originX, originY, resolution: res } = layout.map;
  const k = CELL / res;
  const gw = Math.ceil(W / k);
  const gh = Math.ceil(H / k);
  const blocked = new Uint8Array(gw * gh);

  const cv = document.createElement('canvas');
  cv.width = W;
  cv.height = H;
  const g = cv.getContext('2d', { willReadFrequently: true });
  g.drawImage(layout.img, 0, 0);
  const px = g.getImageData(0, 0, W, H).data;
  for (let iy = 0; iy < H; iy++) {
    for (let ix = 0; ix < W; ix++) {
      const i = (iy * W + ix) * 4;
      if (px[i] < 250 || px[i + 1] < 250 || px[i + 2] < 250) blocked[Math.floor(iy / k) * gw + Math.floor(ix / k)] = 1;
    }
  }

  const toCell = (x, y) => [Math.floor((x - originX) / CELL), Math.floor((H * res - (y - originY)) / CELL)];
  const toWorld = (gx, gy) => ({ x: originX + (gx + 0.5) * CELL, y: originY + H * res - (gy + 0.5) * CELL });

  // 책상 + 의자(사람 앉는 자리)까지 막는다
  for (const t of layout.tables) {
    const a = (t.angle * Math.PI) / 180;
    const [c, s] = [Math.cos(a), Math.sin(a)];
    const local = t.seats.map((p) => [(p.x - t.x) * c + (p.y - t.y) * s, -(p.x - t.x) * s + (p.y - t.y) * c]);
    const hu = Math.max(t.length / 2, ...local.map(([u]) => Math.abs(u) + 0.25));
    const hv = Math.max(t.width / 2, ...local.map(([, v]) => Math.abs(v) + 0.25));
    const r = Math.hypot(hu, hv);
    const [g0x, g0y] = toCell(t.x - r, t.y + r);
    const [g1x, g1y] = toCell(t.x + r, t.y - r);
    for (let gy = Math.max(0, g0y); gy <= Math.min(gh - 1, g1y); gy++) {
      for (let gx = Math.max(0, g0x); gx <= Math.min(gw - 1, g1x); gx++) {
        const p = toWorld(gx, gy);
        const u = (p.x - t.x) * c + (p.y - t.y) * s;
        const v = -(p.x - t.x) * s + (p.y - t.y) * c;
        if (Math.abs(u) <= hu && Math.abs(v) <= hv) blocked[gy * gw + gx] = 1;
      }
    }
  }

  // 가장 가까운 장애물까지 거리 (칸, 두 번 훑는 근사)
  const dist = new Float32Array(gw * gh);
  for (let i = 0; i < dist.length; i++) dist[i] = blocked[i] ? 0 : 1e9;
  const D = Math.SQRT2;
  const relax = (i, x, y, w) => {
    if (x < 0 || y < 0 || x >= gw || y >= gh) return;
    const d = dist[y * gw + x] + w;
    if (d < dist[i]) dist[i] = d;
  };
  for (let y = 0; y < gh; y++) {
    for (let x = 0; x < gw; x++) {
      const i = y * gw + x;
      relax(i, x - 1, y, 1);
      relax(i, x - 1, y - 1, D);
      relax(i, x, y - 1, 1);
      relax(i, x + 1, y - 1, D);
    }
  }
  for (let y = gh - 1; y >= 0; y--) {
    for (let x = gw - 1; x >= 0; x--) {
      const i = y * gw + x;
      relax(i, x + 1, y, 1);
      relax(i, x + 1, y + 1, D);
      relax(i, x, y + 1, 1);
      relax(i, x - 1, y + 1, D);
    }
  }
  for (let i = 0; i < dist.length; i++) dist[i] *= CELL; // m

  return { gw, gh, dist, toCell, toWorld };
}

/**
 * from → to 예상 경로 (m 좌표 점 목록, 처음과 끝은 from·to 그대로). 못 찾으면 null.
 * 계단(못 가는 곳)과 책상·의자를 피하고, 통로 가운데로 다닌다.
 */
export function planPath(layout, from, to) {
  layout.grid ??= buildGrid(layout);
  const { gw, gh, dist, toCell, toWorld } = layout.grid;
  const N = gw * gh;
  const inside = (x, y) => x >= 0 && y >= 0 && x < gw && y < gh;
  const free = (i) => dist[i] >= SQUEEZE;

  // 출발·도착이 벽에 붙어 있으면 가장 가까운 지나갈 수 있는 칸에서 시작한다
  const snap = ([x, y]) => {
    for (let r = 0; r <= 15; r++) {
      let best = -1;
      for (let dy = -r; dy <= r; dy++) {
        for (let dx = -r; dx <= r; dx++) {
          if (Math.max(Math.abs(dx), Math.abs(dy)) !== r || !inside(x + dx, y + dy)) continue;
          const i = (y + dy) * gw + x + dx;
          if (free(i) && (best < 0 || dist[i] > dist[best])) best = i;
        }
      }
      if (best >= 0) return best;
    }
    return -1;
  };
  const s = snap(toCell(from.x, from.y));
  const t = snap(toCell(to.x, to.y));
  if (s < 0 || t < 0) return null;

  const cost = (i) => 1 + 2 * Math.max(0, 1 - dist[i] / PREFER) + (dist[i] < CLEAR ? 20 : 0);
  const tx = t % gw;
  const ty = Math.floor(t / gw);
  const h = (i) => {
    const dx = Math.abs((i % gw) - tx);
    const dy = Math.abs(Math.floor(i / gw) - ty);
    return Math.max(dx, dy) + (Math.SQRT2 - 1) * Math.min(dx, dy);
  };
  const g = new Float64Array(N).fill(Infinity);
  const came = new Int32Array(N).fill(-1);
  const heap = new MinHeap();
  g[s] = 0;
  heap.push(h(s), s);
  const STEPS = [[1, 0, 1], [-1, 0, 1], [0, 1, 1], [0, -1, 1], [1, 1, Math.SQRT2], [1, -1, Math.SQRT2], [-1, 1, Math.SQRT2], [-1, -1, Math.SQRT2]];
  while (heap.size) {
    const [f, i] = heap.pop();
    if (i === t) break;
    if (f > g[i] + h(i) + 1e-6) continue; // 더 좋은 길로 이미 왔음
    const x = i % gw;
    const y = Math.floor(i / gw);
    for (const [dx, dy, len] of STEPS) {
      const nx = x + dx;
      const ny = y + dy;
      if (!inside(nx, ny)) continue;
      const j = ny * gw + nx;
      if (!free(j)) continue;
      if (dx && dy && (!free(y * gw + nx) || !free(ny * gw + x))) continue; // 모서리 가로지르기 없음
      const ng = g[i] + len * cost(j);
      if (ng < g[j]) {
        g[j] = ng;
        came[j] = i;
        heap.push(ng + h(j), j);
      }
    }
  }
  if (s !== t && came[t] < 0) return null;

  const cells = [];
  for (let i = t; i >= 0; i = i === s ? -1 : came[i]) cells.push(i);
  cells.reverse();

  // 꺾인 칸 길을 곧게 편다: 넉넉히 비어 있으면 건너뛴다
  const clearLine = (a, b) => {
    const [ax, ay, bx, by] = [a % gw, Math.floor(a / gw), b % gw, Math.floor(b / gw)];
    const n = Math.ceil(Math.hypot(bx - ax, by - ay) * 2);
    for (let k = 1; k < n; k++) {
      const i = Math.round(ay + ((by - ay) * k) / n) * gw + Math.round(ax + ((bx - ax) * k) / n);
      if (dist[i] < CLEAR + 0.15) return false;
    }
    return true;
  };
  const keep = [cells[0]];
  let a = 0;
  while (a < cells.length - 1) {
    let b = a + 1;
    while (b + 1 < cells.length && clearLine(cells[a], cells[b + 1])) b++;
    keep.push(cells[b]);
    a = b;
  }
  const pts = keep.map((i) => toWorld(i % gw, Math.floor(i / gw)));
  pts[0] = { x: from.x, y: from.y };
  pts[pts.length - 1] = { x: to.x, y: to.y };
  return pts;
}

/** 꺾은선 길이 (m) */
export const pathLength = (pts) => pts.slice(1).reduce((sum, p, i) => sum + Math.hypot(p.x - pts[i].x, p.y - pts[i].y), 0);

/** 점 p에서 꺾은선에 가장 가까운 구간 번호와 거리 */
function nearestSegment(pts, p) {
  let best = { k: 0, d: Infinity };
  for (let k = 0; k < pts.length - 1; k++) {
    const [a, b] = [pts[k], pts[k + 1]];
    const L2 = (b.x - a.x) ** 2 + (b.y - a.y) ** 2 || 1e-9;
    const u = Math.max(0, Math.min(1, ((p.x - a.x) * (b.x - a.x) + (p.y - a.y) * (b.y - a.y)) / L2));
    const d = Math.hypot(a.x + (b.x - a.x) * u - p.x, a.y + (b.y - a.y) * u - p.y);
    if (d < best.d) best = { k, d };
  }
  return best;
}

class MinHeap {
  constructor() {
    this.f = [];
    this.v = [];
  }
  get size() {
    return this.f.length;
  }
  push(f, v) {
    const { f: F, v: V } = this;
    let i = F.length;
    F.push(f);
    V.push(v);
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (F[p] <= f) break;
      F[i] = F[p];
      V[i] = V[p];
      i = p;
    }
    F[i] = f;
    V[i] = v;
  }
  pop() {
    const { f: F, v: V } = this;
    const top = [F[0], V[0]];
    const f = F.pop();
    const v = V.pop();
    if (F.length) {
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        if (l >= F.length) break;
        const c = l + 1 < F.length && F[l + 1] < F[l] ? l + 1 : l;
        if (F[c] >= f) break;
        F[i] = F[c];
        V[i] = V[c];
        i = c;
      }
      F[i] = f;
      V[i] = v;
    }
    return top;
  }
}

/**
 * 캔버스 하나에 지도를 붙인다.
 * @param opts.interactive  끌어서 이동·두 손가락 확대·휠 확대
 * @param opts.onSeat       의자를 누르면 좌석 번호로 부른다 (없으면 고르기 없음)
 * @param opts.view         이전 화면 위치 { cx, cy, scale } — 다시 그려도 보던 곳을 유지할 때
 */
export function createLayoutView(canvas, layout, { interactive = true, onSeat = null, view = null } = {}) {
  const state = { robot: null, seat: null, target: null, route: false, goal: null };
  const fixedDemo = () => (Number.isFinite(layout.demoSpot?.x) ? layout.demoSpot : null);
  const { width: W, height: H, originX, originY, resolution: res } = layout.map;
  let cssW = 0;
  let cssH = 0;
  let cx = 0;
  let cy = 0;
  let scale = 1;
  let minScale = 1;
  let frame = 0;

  const extent = () => {
    const pts = layout.tables.flatMap((t) => t.seats).concat([layout.rentalDesk]);
    const xs = pts.map((p) => p.x);
    const ys = pts.map((p) => p.y);
    return { x0: Math.min(...xs) - 3, x1: Math.max(...xs) + 3, y0: Math.min(...ys) - 3, y1: Math.max(...ys) + 3 };
  };
  const EXT = extent();

  function resize() {
    const rect = canvas.getBoundingClientRect();
    cssW = rect.width || 320;
    cssH = rect.height || cssW * 0.9;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(cssW * dpr);
    canvas.height = Math.round(cssH * dpr);
    minScale = Math.min(cssW / (EXT.x1 - EXT.x0), cssH / (EXT.y1 - EXT.y0));
  }

  const toScreen = (x, y) => [(x - cx) * scale + cssW / 2, -(y - cy) * scale + cssH / 2];
  const toWorld = (sx, sy) => [(sx - cssW / 2) / scale + cx, -(sy - cssH / 2) / scale + cy];

  function clamp() {
    scale = Math.min(MAX_SCALE, Math.max(minScale * 0.95, scale));
    cx = Math.min(EXT.x1, Math.max(EXT.x0, cx));
    cy = Math.min(EXT.y1, Math.max(EXT.y0, cy));
  }

  function fitAll() {
    cx = (EXT.x0 + EXT.x1) / 2;
    cy = (EXT.y0 + EXT.y1) / 2;
    scale = minScale;
    redraw();
  }

  /** 주어진 점들이 다 보이게 맞춘다 (여백 m) */
  function fitPoints(points, pad = 3, maxScale = 40) {
    const ps = points.filter(Boolean);
    if (!ps.length) return fitAll();
    const x0 = Math.min(...ps.map((p) => p.x)) - pad;
    const x1 = Math.max(...ps.map((p) => p.x)) + pad;
    const y0 = Math.min(...ps.map((p) => p.y)) - pad;
    const y1 = Math.max(...ps.map((p) => p.y)) + pad;
    cx = (x0 + x1) / 2;
    cy = (y0 + y1) / 2;
    scale = Math.min(maxScale, cssW / (x1 - x0), cssH / (y1 - y0));
    clamp();
    redraw();
  }

  function focus(x, y, s = 34) {
    cx = x;
    cy = y;
    scale = s;
    clamp();
    redraw();
  }

  function zoomBy(f, sx = cssW / 2, sy = cssH / 2) {
    const [wx, wy] = toWorld(sx, sy);
    scale *= f;
    clamp();
    // 손가락(커서) 아래 지점이 그대로 있게
    cx = wx - (sx - cssW / 2) / scale;
    cy = wy + (sy - cssH / 2) / scale;
    clamp();
    redraw();
  }

  function redraw() {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      draw();
    });
  }

  // ── 그리기 ──────────────────────────────
  function draw() {
    const ctx = canvas.getContext('2d');
    const dpr = window.devicePixelRatio || 1;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = C.outside;
    ctx.fillRect(0, 0, cssW, cssH);

    // 바탕 (바닥·벽·계단)
    const [ix, iy] = toScreen(originX, originY + H * res);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(layout.img, ix, iy, W * res * scale, H * res * scale);

    drawStairs(ctx);
    const targetTable = state.target ?? (state.seat ? seatOf(layout, state.seat)?.table : null);
    for (const t of layout.tables) drawTable(ctx, t, t === targetTable);
    drawRentalDesk(ctx);
    drawDemoSpot(ctx);
    if (state.route && state.robot && targetTable) {
      // 좌석을 알면 그 의자에서 가까운 쪽 책상 끝, 아니면 책상 대표 지점
      // 서버가 보낸 목표(state.goal)가 먼저, 없으면 고정 시연 자리 → 좌석 자리 → 책상 대표 지점
      const goal = state.goal || fixedDemo() || (state.seat && seatOf(layout, state.seat)?.approach) || targetTable.approach;
      drawRoute(ctx, state.robot, goal);
    }
    if (state.robot) drawRobot(ctx, state.robot);
  }

  function drawStairs(ctx) {
    const s = layout.stairs;
    if (!s) return;
    const [x, y] = toScreen(s.x, s.y);
    const size = Math.max(10, Math.min(15, scale * 0.5));
    pill(ctx, x, y, s.label, size, 'rgba(255,255,255,0.85)', C.green);
  }

  function drawTable(ctx, t, active) {
    const [x, y] = toScreen(t.x, t.y);
    const L = t.length * scale;
    const Wd = t.width * scale;
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate((-t.angle * Math.PI) / 180);
    roundRect(ctx, -L / 2, -Wd / 2, L, Wd, Math.min(6, 0.12 * scale));
    ctx.fillStyle = active ? '#f1f8f5' : C.table;
    ctx.fill();
    ctx.lineWidth = active ? 2 : 1.2;
    ctx.strokeStyle = active ? C.green : C.tableLine;
    ctx.stroke();
    ctx.restore();

    const cs = 0.44 * scale; // 의자 한 변
    const showSeatNo = scale >= 26;
    for (const s of t.seats) {
      const [sx, sy] = toScreen(s.x, s.y);
      const picked = state.seat === s.no;
      ctx.save();
      ctx.translate(sx, sy);
      ctx.rotate((-t.angle * Math.PI) / 180);
      roundRect(ctx, -cs / 2, -cs / 2, cs, cs, Math.min(5, cs * 0.28));
      ctx.fillStyle = picked ? C.green : C.chair;
      ctx.fill();
      ctx.lineWidth = 1;
      ctx.strokeStyle = picked ? C.green : C.chairLine;
      ctx.stroke();
      ctx.restore();
      if (picked && !showSeatNo) ring(ctx, sx, sy, cs);
      if (showSeatNo) label(ctx, String(s.no), sx, sy, Math.max(8, cs * 0.5), picked ? C.white : C.chairText, 600);
    }
    if (scale >= 6) {
      const size = Math.max(9, Math.min(14, scale * 0.42));
      label(ctx, `${t.id}`, x, y, size, active ? C.green : C.tableText, 700, scale < 18);
    }
  }

  function drawRentalDesk(ctx) {
    const d = layout.rentalDesk;
    const [x, y] = toScreen(d.x, d.y);
    dot(ctx, x, y, 9, C.white);
    dot(ctx, x, y, 7, C.warm);
    // temi가 바로 위쪽에 있으면 이름표를 아래로 내려 'temi' 글자와 겹치지 않게
    let dy = -22;
    if (state.robot) {
      const [rx, ry] = toScreen(state.robot.x, state.robot.y);
      const d2 = Math.hypot(rx - x, ry - y);
      if (d2 > 14 && d2 < 110 && ry < y) dy = 22;
    }
    const size = Math.max(10, Math.min(14, scale * 0.45));
    pill(ctx, x, y + dy, d.name, size, C.warm, C.white);
  }

  // 시연 자리: 있으면 모든 배달이 여기로 간다
  function drawDemoSpot(ctx) {
    // 고정 시연 자리, 또는 상대 시연 자리면 배달 중일 때 서버가 보낸 목표
    const d = fixedDemo() ?? (layout.demoSpot && state.route && state.goal ? { ...state.goal, name: layout.demoSpot.name } : null);
    if (!d) return;
    const [x, y] = toScreen(d.x, d.y);
    dot(ctx, x, y, 9, C.white);
    dot(ctx, x, y, 7, C.green);
    const size = Math.max(10, Math.min(14, scale * 0.45));
    pill(ctx, x, y + 22, d.name ?? '시연 자리', size, C.green, C.white);
  }

  // 예상 경로: 한 번 찾아 두고, temi가 그 길에서 1m 넘게 벗어나면 다시 찾는다
  let route = null;
  function routeFrom(robot, goal) {
    if (!route || route.goal !== goal || nearestSegment(route.pts, robot).d > 1) {
      route = { goal, pts: planPath(layout, robot, goal) ?? [robot, goal] };
    }
    const { k } = nearestSegment(route.pts, robot);
    return [robot, ...route.pts.slice(k + 1)];
  }

  function drawRoute(ctx, from, to) {
    const pts = routeFrom(from, to).map((p) => toScreen(p.x, p.y));
    ctx.save();
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.beginPath();
    pts.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
    ctx.lineWidth = 7;
    ctx.strokeStyle = 'rgba(255,255,255,0.85)';
    ctx.stroke();
    ctx.setLineDash([2, 7]);
    ctx.lineWidth = 3.5;
    ctx.strokeStyle = C.green;
    ctx.stroke();
    ctx.restore();
    const [x1, y1] = pts[pts.length - 1];
    dot(ctx, x1, y1, 7, C.white);
    dot(ctx, x1, y1, 5, C.green);
  }

  // temi: 연한 원(크기 표시) + 흰 테두리 + 진행 방향
  function drawRobot(ctx, r) {
    const [x, y] = toScreen(r.x, r.y);
    const body = Math.max(8, 0.24 * scale);
    dot(ctx, x, y, body * 2.2, C.greenSoft);
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(-(r.yaw ?? 0)); // 화면은 y가 아래로 커지므로 반대로 돈다
    ctx.beginPath();
    ctx.moveTo(body * 2, 0);
    ctx.lineTo(body * 0.7, -body * 0.8);
    ctx.lineTo(body * 0.7, body * 0.8);
    ctx.closePath();
    ctx.fillStyle = C.green;
    ctx.fill();
    ctx.restore();
    dot(ctx, x, y, body + 2.5, C.white);
    dot(ctx, x, y, body, C.green);
    label(ctx, 'temi', x, y + body + 11, 11, C.green, 700, true);
  }

  // ── 손가락·마우스 ──────────────────────────────
  const pointers = new Map();
  let pinch = null;
  let tap = null;

  function onDown(e) {
    canvas.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId, [e.offsetX, e.offsetY]);
    if (pointers.size === 1) tap = { x: e.offsetX, y: e.offsetY, t: Date.now() };
    if (pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      pinch = { d: Math.hypot(a[0] - b[0], a[1] - b[1]), scale };
      tap = null;
    }
  }

  function onMove(e) {
    const prev = pointers.get(e.pointerId);
    if (!prev) return;
    const cur = [e.offsetX, e.offsetY];
    pointers.set(e.pointerId, cur);
    if (pointers.size === 2 && pinch) {
      const [a, b] = [...pointers.values()];
      const d = Math.hypot(a[0] - b[0], a[1] - b[1]);
      zoomBy((pinch.scale * (d / pinch.d)) / scale, (a[0] + b[0]) / 2, (a[1] + b[1]) / 2);
      return;
    }
    if (tap && Math.hypot(cur[0] - tap.x, cur[1] - tap.y) > 6) tap = null;
    cx -= (cur[0] - prev[0]) / scale;
    cy += (cur[1] - prev[1]) / scale;
    clamp();
    redraw();
  }

  function onUp(e) {
    pointers.delete(e.pointerId);
    if (pointers.size < 2) pinch = null;
    if (tap && Date.now() - tap.t < 500) handleTap(tap.x, tap.y);
    tap = null;
  }

  // 멀리서 보고 있으면 누른 책상을 확대하고, 가까이에서는 누른 의자를 고른다
  function handleTap(sx, sy) {
    const [wx, wy] = toWorld(sx, sy);
    const near = (list, r) => {
      let best = null;
      for (const p of list) {
        const d = Math.hypot(p.x - wx, p.y - wy);
        if (d <= r && (!best || d < best.d)) best = { p, d };
      }
      return best?.p ?? null;
    };
    if (onSeat && scale >= 18) {
      const s = near(layout.tables.flatMap((t) => t.seats), 0.45);
      if (s) return onSeat(s.no);
    }
    const t = near(layout.tables, 1.6);
    if (t) focus(t.x, t.y, Math.max(scale, 36));
  }

  function onWheel(e) {
    e.preventDefault();
    zoomBy(e.deltaY < 0 ? 1.2 : 1 / 1.2, e.offsetX, e.offsetY);
  }

  const ro = new ResizeObserver(() => {
    resize();
    clamp();
    redraw();
  });

  // ── 시작 ──────────────────────────────
  resize();
  if (view) {
    ({ cx, cy, scale } = view);
    clamp();
  } else {
    cx = (EXT.x0 + EXT.x1) / 2;
    cy = (EXT.y0 + EXT.y1) / 2;
    scale = minScale;
  }
  ro.observe(canvas);
  if (interactive) {
    canvas.style.touchAction = 'none';
    canvas.addEventListener('pointerdown', onDown);
    canvas.addEventListener('pointermove', onMove);
    canvas.addEventListener('pointerup', onUp);
    canvas.addEventListener('pointercancel', onUp);
    canvas.addEventListener('wheel', onWheel, { passive: false });
  }
  draw();

  return {
    /** { robot: {x,y,yaw}, seat: 좌석 번호, target: 책상, route: temi→책상 예상 경로 } 중 바꿀 것만 */
    update(patch) {
      Object.assign(state, patch);
      redraw();
    },
    focusSeat(no, s = 40) {
      const seat = seatOf(layout, no);
      if (seat) focus(seat.table.x, seat.table.y, s);
    },
    fitPoints,
    fitAll,
    zoomBy,
    view: () => ({ cx, cy, scale }),
    destroy() {
      ro.disconnect();
      if (frame) cancelAnimationFrame(frame);
    },
  };
}

// ── 그리기 도구 ──────────────────────────────

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function dot(ctx, x, y, r, color) {
  ctx.beginPath();
  ctx.arc(x, y, r, 0, Math.PI * 2);
  ctx.fillStyle = color;
  ctx.fill();
}

function ring(ctx, x, y, size) {
  ctx.beginPath();
  ctx.arc(x, y, Math.max(7, size * 1.4), 0, Math.PI * 2);
  ctx.lineWidth = 2;
  ctx.strokeStyle = C.green;
  ctx.stroke();
}

function label(ctx, text, x, y, size, color, weight = 600, halo = false) {
  ctx.font = `${weight} ${size}px ${FONT}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  if (halo) {
    ctx.lineWidth = 3;
    ctx.strokeStyle = 'rgba(255,255,255,0.9)';
    ctx.strokeText(text, x, y);
  }
  ctx.fillStyle = color;
  ctx.fillText(text, x, y);
}

function pill(ctx, x, y, text, size, bg, fg) {
  ctx.font = `700 ${size}px ${FONT}`;
  const w = ctx.measureText(text).width + size * 1.4;
  const h = size * 1.9;
  roundRect(ctx, x - w / 2, y - h / 2, w, h, h / 2);
  ctx.fillStyle = bg;
  ctx.fill();
  label(ctx, text, x, y + 0.5, size, fg, 700);
}
