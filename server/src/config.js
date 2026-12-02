import { fileURLToPath } from 'node:url';

export const defaults = {
  port: Number(process.env.PORT ?? 3000),
  dbFile: process.env.DB_FILE ?? fileURLToPath(new URL('../data/app.db', import.meta.url)),
  seed: true,
  serviceArea: '인문자료실', // 서비스 구역. 학생은 좌석 번호만 입력한다
  timeouts: {
    queueMs: 10 * 60_000, // 대기열에서 로봇 배정을 받지 못한 채 이만큼 지나면 만료
    prepareMs: 10 * 60_000, // 배정 후 데스크에서 출발 버튼을 누르지 않으면 만료
    moveMs: 3 * 60_000, // 출발(버튼) 후 도착 보고가 없으면 실패
    arrivalMs: 3 * 60_000, // 도착 후 QR 인증이 없으면 만료
    receiveMs: 2 * 60_000, // 인증 후 수령·반납 확인이 없으면 만료 (바구니 확인 필요)
  },
  maxMoveAttempts: 2, // 이동 실패 시 재시도를 포함한 총 시도 횟수
  arriveRadiusM: 0.5, // 목표 좌표에서 이만큼(m) 안이면 도착으로 본다 (사람·의자 때문에 정확히 못 서는 경우)
  sweepIntervalMs: 2_000,
  homeLocation: 'home base', // 대여 데스크 좌표가 없을 때 돌아갈 TEMI 위치 이름 (충전 스테이션)
  // true면 temi에 저장된 home base 위치로 돌아간다. false면 앱의 대여 데스크 좌표(library.json)로 간다.
  // temi 맵의 home base가 실제 자리와 다르게 저장돼 있어서(2026-12-02) 좌표를 쓴다
  useSavedHomeBase: false,
  layoutFile: undefined, // 열람실 배치 파일. 비우면 web/shared/layout/library.json
};
