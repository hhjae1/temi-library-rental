import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// 열람실 배치 (책상·의자별 좌석 번호·temi가 설 자리·대여 데스크). 학생 앱 지도와 서버가 같은 파일을 쓴다.
// 좌표는 temi 맵 좌표(m). temi 맵을 새로 만들면 이 파일도 다시 만들어야 한다.
export const LAYOUT_FILE = fileURLToPath(new URL('../../web/shared/layout/library.json', import.meta.url));

export const loadLayout = (file = LAYOUT_FILE) => JSON.parse(readFileSync(file, 'utf8'));

// 책상 하나 = 좌석 번호 범위 하나. 지점은 책상 끝 통로(대표 한 곳). 실제로 갈 곳은 좌석마다 따로 있다 (seatPositionsFromLayout)
export function zonesFromLayout(layout) {
  const desk = layout.rentalDesk;
  return layout.tables.map((t) => {
    const nos = t.seats.map((s) => s.no);
    const from = Math.min(...nos);
    const to = Math.max(...nos);
    if (to - from + 1 !== nos.length) throw new Error(`${t.id}번 책상의 좌석 번호가 이어지지 않는다`);
    const { x, y, yaw } = t.approach;
    return {
      name: `${t.id}번 책상`,
      seatFrom: from,
      seatTo: to,
      location: `table-${t.id}`,
      x,
      y,
      yaw,
      simTravelSec: Math.max(4, Math.round(Math.hypot(x - desk.x, y - desk.y) / 0.8)), // 시뮬레이터 이동 시간 (0.8m/s)
    };
  });
}

// 좌석 번호 → temi가 설 자리 { x, y, yaw }: 그 의자에서 가까운 쪽 책상 끝 통로, 의자를 바라본다
// 시연 자리(demoSpot)가 있으면 모든 좌석이 그 자리로 간다 (사람이 많아 책상까지 못 갈 때)
export function seatPositionsFromLayout(layout) {
  const out = new Map();
  for (const t of layout.tables) {
    for (const s of t.seats) {
      const fixedDemo = Number.isFinite(layout.demoSpot?.x) ? layout.demoSpot : null;
      const { x, y, yaw } = fixedDemo ?? s.approach ?? t.approach;
      out.set(s.no, { x, y, yaw });
    }
  }
  return out;
}
