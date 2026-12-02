import { $, esc } from '/shared/api.js';
import { createLayoutView, loadLayout, pathLength, planPath } from '/shared/layout.js';
import { illustration } from '/illustrations.js';

const HOME_TRAVEL_SEC = 5;
const POSITION_MS = 300; // 실제 TEMI 앱과 비슷하게 1초에 몇 번 위치를 보낸다

// ── 로봇 드라이버 ─────────────────────────────
// 실제 TEMI에서는 temi-android/.../RobotBridge.kt가 같은 일을 SDK로 한다.
//   goTo      → robot.goTo(location) + OnGoToLocationStatusChangedListener
//   위치      → OnCurrentPositionChangedListener
//   speak     → robot.speak(TtsRequest)
// 이 시뮬레이터는 열람실 지도(web/shared/layout) 위에서 계단·책상을 돌아가는 길로 움직이는 것처럼 흉내 낸다.
const pose = { x: 0, y: 0, yaw: 0 }; // 지도를 읽으면 대여 데스크에서 시작한다
const SIM_SPEED = 0.8; // m/s (temi 평소 속도쯤)

// 시뮬레이터 탭이 다른 탭(학생 앱)에 가려지면 Chrome이 setInterval을 1분에 한 번까지 늦춘다.
// 그러면 temi가 멈춘 것처럼 보이고 이동 시간 초과로 실패하므로, 박자는 가려져도 늦춰지지 않는 Worker에서 받는다.
function createTicker(ms) {
  let fn = null;
  let worker = null;
  let fallback = null;
  try {
    const code = 'let t = null; onmessage = (e) => { clearInterval(t); t = e.data ? setInterval(() => postMessage(0), e.data) : null; };';
    worker = new Worker(URL.createObjectURL(new Blob([code], { type: 'text/javascript' })));
    worker.onmessage = () => fn?.();
  } catch {
    worker = null; // Worker를 못 쓰면 평소 타이머로
  }
  return {
    start(next) {
      fn = next;
      if (worker) worker.postMessage(ms);
      else fallback = setInterval(() => fn?.(), ms);
    },
    stop() {
      fn = null;
      worker?.postMessage(0);
      clearInterval(fallback);
    },
  };
}

function createSimDriver() {
  const ticker = createTicker(POSITION_MS);
  return {
    goTo(goal, travelSec, { onComplete, onAbort, radius = 0.5 }) {
      this.stop();
      const from = { ...pose };
      // 이미 도착 반경 안이면 (예: 다시 연결된 뒤 이어 가기) 바로 도착
      if (Math.hypot(goal.x - from.x, goal.y - from.y) <= radius) {
        Promise.resolve().then(onComplete);
        return;
      }
      const path = (layout && planPath(layout, from, goal)) ?? [from, goal];
      const length = pathLength(path);
      const speed = Number($('#speed').value);
      const total = (Math.max(2, length / SIM_SPEED) * 1000) / speed; // 지금 위치에서 남은 거리만큼 (다시 연결 후 이어 가도 처음부터 다시 걸리지 않게)
      const failAt = $('#fail-next').checked ? total * 0.5 : null;
      $('#fail-next').checked = false;
      const startedAt = Date.now();
      ticker.start(() => {
        const elapsed = Date.now() - startedAt;
        const t = Math.min(1, elapsed / total);
        Object.assign(pose, pointAlong(path, length * t));
        sendPosition();
        if (failAt !== null && elapsed >= failAt) {
          this.stop();
          return onAbort('장애물로 경로를 찾지 못함 (시뮬레이션)');
        }
        if (t >= 1) {
          this.stop();
          onComplete();
        }
      });
    },
    stop() {
      ticker.stop();
    },
    speak(text) {
      if (!$('#tts').checked || !('speechSynthesis' in window)) return;
      const utterance = new SpeechSynthesisUtterance(text);
      utterance.lang = 'ko-KR';
      utterance.volume = 0.3; // 도서관이므로 저음량
      speechSynthesis.cancel();
      speechSynthesis.speak(utterance);
    },
  };
}

/** 꺾은선을 따라 dist(m)만큼 간 곳과 그때 바라보는 방향 */
function pointAlong(path, dist) {
  for (let i = 0; i < path.length - 1; i++) {
    const [a, b] = [path[i], path[i + 1]];
    const seg = Math.hypot(b.x - a.x, b.y - a.y);
    if (dist <= seg || i === path.length - 2) {
      const u = seg ? Math.min(1, dist / seg) : 1;
      return { x: a.x + (b.x - a.x) * u, y: a.y + (b.y - a.y) * u, yaw: seg ? Math.atan2(b.y - a.y, b.x - a.x) : pose.yaw };
    }
    dist -= seg;
  }
  return { ...pose };
}

const driver = createSimDriver();
let layout = null;
let mapView = null;
loadLayout().then((l) => {
  layout = l;
  Object.assign(pose, { x: l.rentalDesk.x, y: l.rentalDesk.y, yaw: l.rentalDesk.yaw });
  sendPosition();
});

// 서버가 좌표를 주면 그 좌표로, 아니면 대여 데스크로
const goalOf = (msg) => msg?.position ?? layout?.rentalDesk ?? pose;

function sendPosition() {
  send({ type: 'position', x: round(pose.x), y: round(pose.y), yaw: round(pose.yaw) }, { quiet: true });
  paintMap();
}

const round = (n) => Math.round(n * 100) / 100;

// ── 상태 ─────────────────────────────
// TEMI 화면: 대기 · 출발 대기(출발 버튼) · 이동 중(터치 없음, 지도) · 도착(대여만 QR 인증, 예비 PIN)
//          · 완료 대기(대여 완료 / 반납 완료) · 데스크(회수 완료 / 물건 있음·없음)
const sim = {
  screen: 'idle', // idle | ready | moving | arrived | pin | confirm | desk
  task: null, // 서버에서 받은 goTo 내용. 홈베이스로 복귀 중이면 null
  desk: null, // 서버에서 받은 desk 내용
  pin: '',
};

// ── 서버 연결 ─────────────────────────────
let ws = null;
let manualOffline = false;

function connect() {
  const url = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws/robot`;
  ws = new WebSocket(url);
  ws.onopen = () => {
    setConn(true);
    send({ type: 'hello', robotId: 'temi-sim', state: robotState(), locations: [] });
    sendPosition();
  };
  ws.onmessage = (e) => {
    const msg = JSON.parse(e.data);
    log('in', msg);
    handlers[msg.type]?.(msg);
  };
  ws.onclose = (e) => {
    setConn(false);
    // 다른 시뮬레이터 창(또는 TEMI)이 연결을 가져갔으면 다시 붙지 않는다. 서로 뺏으며 이동이 계속 처음부터 시작되는 것을 막는다
    if (e.code === 4001) {
      manualOffline = true;
      driver.stop();
      banner('다른 창이 TEMI로 연결돼서 이 창은 연결을 끊었어요. 이 창을 쓰려면 \'다시 연결\'을 누르세요.', true);
      return;
    }
    if (!manualOffline) setTimeout(connect, 2000);
  };
}

function send(msg, { quiet = false } = {}) {
  if (ws?.readyState !== WebSocket.OPEN) return quiet || log('err', `전송 실패(연결 없음): ${msg.type}`);
  ws.send(JSON.stringify(msg));
  if (!quiet) log('out', msg);
}

function robotState() {
  if (sim.screen === 'moving') return sim.task ? 'moving' : 'returning';
  return { ready: 'ready', desk: 'desk', arrived: 'arrived', pin: 'arrived', confirm: 'arrived' }[sim.screen] ?? 'idle';
}

// ── 서버 메시지 처리 ─────────────────────────────
const handlers = {
  // 첫 시도는 데스크에서 물품을 담고 출발 버튼을 눌러야 출발한다.
  // 재시도와 회수·싣기 완료 버튼으로 온 요청(immediate)은 바로 이동한다.
  goTo(msg) {
    sim.task = msg;
    if (msg.attempt > 1 || msg.immediate) return startMove(msg);
    setScreen('ready');
    send({ type: 'status', requestId: msg.requestId, state: 'ready' });
  },
  goHome(msg) {
    sim.task = null;
    setScreen('moving');
    send({ type: 'status', state: 'returning' });
    driver.goTo(goalOf(msg), HOME_TRAVEL_SEC, {
      radius: msg.arriveRadius,
      onComplete: () => {
        setScreen('idle');
        send({ type: 'status', state: 'idle' });
      },
      onAbort: () => send({ type: 'status', state: 'idle' }),
    });
  },
  // 데스크로 돌아오면 회수나 바구니 확인을 받는다
  desk(msg) {
    sim.desk = msg;
    setScreen('desk');
    send({ type: 'status', state: 'desk' });
  },
  deskDone() {
    if (sim.screen !== 'desk') return; // 버튼을 두 번 눌렀을 때 온 답은 무시한다 (이미 출발했을 수 있다)
    sim.desk = null;
    setScreen('idle');
    send({ type: 'status', state: 'idle' });
  },
  verifyResult(msg) {
    if (msg.ok) {
      setScreen('confirm');
      driver.speak('인증되었습니다. 바구니에서 물품을 꺼내 주세요.');
    } else {
      sim.pin = '';
      if (sim.screen === 'pin') render();
      banner(msg.reason ?? '인증 실패', true);
    }
  },
  end(msg) {
    driver.stop();
    const text = {
      completed: '이용해 주셔서 감사합니다',
      cancelled: '요청이 취소되었습니다',
      expired: `요청이 만료되었습니다 · ${msg.reason ?? ''}`,
      failed: `요청을 처리하지 못했습니다 · ${msg.reason ?? ''}`,
    }[msg.status];
    banner(text, msg.status !== 'completed');
    if (msg.status === 'completed') driver.speak('감사합니다.');
    sim.task = null;
    setScreen('idle'); // 밖에 있으면 곧 goHome이 온다
  },
  // 재연결 시 서버가 진행 중이던 요청을 다시 알려 준다
  sync(msg) {
    sim.task = msg;
    if (msg.status === 'preparing') setScreen('ready');
    else if (msg.status === 'moving') startMove(msg);
    else setScreen(msg.status === 'verified' || msg.requestType === 'return' ? 'confirm' : 'arrived');
  },
};

function startMove(task) {
  setScreen('moving');
  send({ type: 'status', requestId: task.requestId, state: 'moving' });
  driver.goTo(goalOf(task), task.simTravelSec ?? 8, {
    radius: task.arriveRadius,
    onComplete: () => {
      const rental = task.requestType === 'rental';
      setScreen(rental ? 'arrived' : 'confirm'); // QR 인증은 물품을 받는 대여 학생만 한다
      send({ type: 'status', requestId: task.requestId, state: 'arrived' });
      driver.speak(`${task.seat}번 좌석에 도착했습니다. ${rental ? '앱의 QR 코드를 보여 주세요.' : '바구니에 물품을 넣어 주세요.'}`);
    },
    onAbort: (detail) => {
      send({ type: 'status', requestId: task.requestId, state: 'failed', detail });
      banner('이동 실패 · 서버 지시를 기다리는 중', true);
    },
  });
}

// ── 화면 (학생 앱 "도서관 온기"와 같은 디자인) ─────────────────────────────
function setScreen(screen) {
  sim.screen = screen;
  render();
}

const chip = (text, cls = '') => `<span class="t-chip ${cls}">${esc(text)}</span>`;
const kv = (k, v) => `<div class="t-kv"><span>${esc(k)}</span><b>${esc(v)}</b></div>`;
const itemOf = (t) => `${t.itemName} · ${t.quantity}개`;

// 회수 화면 버튼: 다음 요청이 있으면 이 버튼 하나로 바로 출발한다
const collectLabel = (next) => (!next ? '회수 완료' : next.requestType === 'rental' ? '회수·싣기 완료' : '회수 완료 · 출발');

function deskView(d) {
  const rental = d.requestType === 'rental';
  if (d.mode === 'check') {
    return `
      <div class="t-center">
        ${chip('바구니 확인')}
        <h1 class="t-title">바구니를 확인해 주세요</h1>
        <p class="t-lead">${rental ? '학생이 대여 완료를 누르지 않았어요. 바구니에 물건이 있나요?' : '학생이 반납 완료를 누르지 않았어요. 바구니에 물건이 있나요?'}</p>
        <div class="t-card narrow">${kv(`${d.seat}번 좌석`, itemOf(d))}</div>
        <div class="t-pair">
          <button class="t-btn huge" data-key="found">물건 있음</button>
          <button class="t-btn huge ghost" data-key="missing">물건 없음</button>
        </div>
      </div>`;
  }
  const next = d.next;
  return `
    <div class="t-center">
      ${chip(rental ? '바구니 회수 · 전달하지 못함' : '반납 회수')}
      <h1 class="t-title">바구니의 물품을 회수해 주세요</h1>
      <div class="t-card narrow">
        ${kv('회수할 물품', itemOf(d))}
        ${next ? kv(`다음 · ${next.seat}번 좌석`, `${next.requestType === 'rental' ? '담을 물품' : '받을 물품'}: ${itemOf(next)}`) : ''}
      </div>
      <button class="t-btn huge" data-key="collected">${collectLabel(next)}</button>
    </div>`;
}

function render() {
  const t = sim.task;
  const rental = t?.requestType === 'rental';
  const kind = rental ? '대여' : '반납';
  const item = t ? itemOf(t) : '';
  const zone = t ? `${t.area ?? ''} ${t.zoneName ?? ''}`.trim() : '';
  const views = {
    idle: () => `
      <div class="t-split">
        <div class="t-col">
          <div class="t-brand">도서관 온기</div>
          <h1 class="t-title">책에 집중하는 시간,<br />필요한 건 temi에게.</h1>
          <p class="t-lead">앱에서 물품을 고르고 좌석 번호를 입력하면<br />자리로 찾아가요.</p>
        </div>
        <div class="t-art">${illustration('temi')}</div>
      </div>`,
    ready: () => `
      <div class="t-center">
        ${chip(`${kind} · 출발 준비`)}
        <h1 class="t-title big">${esc(t.seat)}번 좌석</h1>
        <div class="t-card narrow">${kv(rental ? '담을 물품' : '받을 물품', item)}${kv('구역', zone)}</div>
        <button class="t-btn huge" data-key="depart">${rental ? '물건 싣기 완료' : '출발'}</button>
      </div>`,
    // 이동 중에는 터치를 받지 않는다. 지도에 현재 위치를 보여 준다
    moving: () => `
      <div class="t-split map">
        <canvas id="sim-map" class="t-map" aria-label="temi 현재 위치"></canvas>
        <div class="t-col">
          ${chip(t ? (rental ? '배달 중' : '방문 중') : '복귀 중')}
          <h1 class="t-title">${t ? `${esc(t.seat)}번 좌석으로<br />가는 중이에요` : '데스크로<br />돌아가는 중이에요'}</h1>
          <p class="t-lead">길을 비켜 주시면 감사하겠습니다.</p>
        </div>
      </div>`,
    arrived: () => `
      <div class="t-split">
        <div class="t-camera">카메라<br /><small>시뮬레이터에서는 오른쪽 패널의<br />'QR 스캔 흉내'를 쓰세요</small></div>
        <div class="t-col">
          ${chip('도착 · QR 인증 대기')}
          <h1 class="t-title">${esc(t.seat)}번 좌석 ${kind}</h1>
          <div class="t-card">${kv(rental ? '받을 물품' : '돌려줄 물품', item)}</div>
          <p class="t-lead strong">앱의 QR 코드를 카메라에 보여 주세요</p>
          <button class="t-btn ghost" data-key="pin">PIN으로 인증</button>
        </div>
      </div>`,
    pin: () => `
      <div class="t-split">
        <div class="t-col">
          ${chip(`PIN 인증 · ${t.seat}번 좌석`)}
          <h1 class="t-title">앱에 표시된<br />PIN을 입력해 주세요</h1>
          <div class="t-pin" aria-label="입력한 PIN">${[0, 1, 2, 3].map((i) => `<span>${i < sim.pin.length ? '●' : ''}</span>`).join('')}</div>
        </div>
        <div class="t-keys">
          ${[1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => `<button data-key="${n}">${n}</button>`).join('')}
          <button data-key="qr" class="sub" aria-label="QR로 돌아가기">QR</button>
          <button data-key="0">0</button>
          <button data-key="clear" class="sub" aria-label="지우기">⌫</button>
        </div>
      </div>`,
    confirm: () => `
      <div class="t-center">
        ${chip(rental ? '인증 완료' : '도착 · 반납')}
        <h1 class="t-title">${rental ? '바구니에서 물품을 꺼내 주세요' : '바구니에 물품을 넣어 주세요'}</h1>
        <div class="t-card narrow">${kv(rental ? '받을 물품' : '돌려줄 물품', item)}</div>
        <button class="t-btn huge" data-key="complete">${!rental ? '반납 완료' : t.itemKind === 'consumable' ? '수령 완료' : '대여 완료'}</button>
      </div>`,
    desk: () => deskView(sim.desk),
  };
  const screen = $('#screen');
  screen.dataset.state = sim.screen;
  screen.innerHTML = views[sim.screen]();
  paintMap();
}

function paintMap() {
  const canvas = $('#sim-map');
  if (!canvas || !layout) return;
  if (mapView?.canvas !== canvas) {
    mapView?.destroy();
    mapView = createLayoutView(canvas, layout, { interactive: false });
    mapView.canvas = canvas;
  }
  const target = sim.task ? layout.tables.find((t) => `table-${t.id}` === sim.task.location) ?? null : null;
  mapView.update({ robot: { ...pose }, target, seat: Number(sim.task?.seat) || null, route: Boolean(sim.task) });
  const demo = Number.isFinite(layout.demoSpot?.x) ? layout.demoSpot : null;
  mapView.update({ goal: sim.task?.position ?? null });
  mapView.fitPoints([pose, sim.task?.position ?? demo ?? target ?? layout.rentalDesk], 2.5, 30);
}

let bannerTimer = null;
function banner(text, isError = false) {
  const el = $('#banner');
  el.textContent = text;
  el.className = `banner ${isError ? 'error' : ''}`;
  el.hidden = false;
  clearTimeout(bannerTimer);
  bannerTimer = setTimeout(() => (el.hidden = true), 3500);
}

function setConn(on) {
  const el = $('#conn');
  el.textContent = on ? '서버 연결됨' : '연결 안 됨';
  el.className = `pill ${on ? 'on' : 'off'}`;
  $('#conn-toggle').textContent = on ? '연결 끊기 (Wi-Fi 끊김 흉내)' : '다시 연결';
}

function log(kind, msg) {
  const li = document.createElement('li');
  li.className = kind;
  const arrow = { in: '← ', out: '→ ', err: '! ' }[kind];
  li.textContent = `${new Date().toLocaleTimeString('ko-KR')} ${arrow}${typeof msg === 'string' ? msg : JSON.stringify(msg)}`;
  const list = $('#log');
  list.prepend(li);
  while (list.children.length > 80) list.lastChild.remove();
}

// ── 입력 ─────────────────────────────
$('#screen').addEventListener('click', (e) => {
  const key = e.target.closest('[data-key]')?.dataset.key;
  if (!key) return;
  if (sim.screen === 'desk') {
    const d = sim.desk;
    if (key === 'collected') send({ type: 'collected', requestId: d.requestId, nextRequestId: d.next?.requestId });
    if (key === 'found') send({ type: 'collected', requestId: d.requestId, found: true });
    if (key === 'missing') send({ type: 'collected', requestId: d.requestId, found: false });
    return;
  }
  if (!sim.task) return;
  if (key === 'depart' && sim.screen === 'ready') return startMove(sim.task); // 출발 버튼
  if (key === 'complete' && sim.screen === 'confirm') return send({ type: 'complete', requestId: sim.task.requestId });
  if (key === 'pin' && sim.screen === 'arrived') {
    sim.pin = '';
    return setScreen('pin');
  }
  if (sim.screen !== 'pin') return;
  if (key === 'qr') return setScreen('arrived');
  if (key === 'clear') sim.pin = sim.pin.slice(0, -1);
  else if (/^\d$/.test(key) && sim.pin.length < 4) sim.pin += key;
  render();
  if (sim.pin.length === 4) send({ type: 'verify', requestId: sim.task.requestId, code: sim.pin });
});

// 실제 TEMI에서는 카메라로 QR을 읽는다
$('#scan-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const code = $('#scan-input').value.trim();
  if (!code) return;
  if (!['arrived', 'pin'].includes(sim.screen) || !sim.task) return banner('도착 상태에서만 스캔할 수 있어요', true);
  send({ type: 'verify', requestId: sim.task.requestId, code });
  $('#scan-input').value = '';
});

$('#conn-toggle').addEventListener('click', () => {
  if (ws?.readyState === WebSocket.OPEN) {
    manualOffline = true;
    ws.close();
  } else {
    manualOffline = false;
    connect();
  }
});

window.addEventListener('resize', paintMap);

render();
connect();
