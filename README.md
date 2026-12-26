# 티커 던전 (Ticker Dungeon) — MVP Prototype

실시간 캔들스틱 차트 × 로그라이트 오토배틀러 20웨이브 데일리 챌린지 웹 프로토타입입니다.  
클라이언트와 서버가 `src/shared/sim.ts` 고정소수점(센트·bp) 결정론적 시뮬레이터를 그대로 공유해 리플레이 오차 0을 보장합니다.

## 요구 사항

- Node.js 24+ (내장 `node:sqlite` 사용, 별도 네이티브 컴파일 불필요)

## 실행 및 플레이테스트 방법

```bash
npm install && npm run build && npm start
```

서버가 올라오면 브라우저에서 `http://127.0.0.1:3000`을 열어 바로 플레이테스트할 수 있습니다.

### 개발 모드 (HMR)

```bash
# 터미널 1: API 서버 (:3000)
npm run dev:server

# 터미널 2: Vite 프론트엔드 (:5173, /api 프록시)
npm run dev:client
```

### 테스트 및 빌드

```bash
npm test
npm run build
```

## 주요 구성

- `src/shared/sim.ts`: v0.2 밸런스 적용 결정론적 시뮬레이터 (4슬롯, 4섹터 패시브, 유물 6종, Wave 5/10/15 보스 보상, Wave 20 서킷브레이커)
- `src/server/index.ts`, `src/server/db.ts`: Hono + `node:sqlite` 기반 데일리 시드 발급, 리플레이 검증 제출(`/api/v1/runs/submit`), 데일리 리더보드 API
- `src/client/`: Vite + TypeScript + Canvas 5단계 화면 흐름 (타이틀 → 전장 HUD → 유물 3택 1 모달 → 결과/검증 제출 → 리더보드/재도전)
