# Dual Studio (Pilot v0.1)

1:1 원격 음악·드로잉 레슨용 QR 듀얼캠 + 학생 무설치 링크 웹 스튜디오 시제품입니다.

## 주요 기능
- **강사 스튜디오 (`/studio`)**: 얼굴 캠 + 원음 오디오(EC/NS/AGC OFF + Opus Stereo) + 실시간 채팅 + 1클릭 재연결 + 실측 HUD
- **아이폰 2번 카메라 (`/cam`)**: 60초 1회용 QR Fragment(`#t=`) + 3자리 매칭 승인 + `audio: false` 자동 음소거 + H.264 720p30 + 180° 회전 + 절전 모드
- **학생 무설치 링크 (`/join/:token`)**: 앱 설치·가입 없음 + Knock-to-enter 대기실 + 손/작업면·얼굴 동시 뷰 + Web Audio `DelayNode` 오디오 싱크 슬라이더

## Render 배포 환경변수
- `NODE_ENV=production`
- `CF_TURN_KEY_ID`: Cloudflare Realtime TURN 전용 신규 Key ID (기존 개인 서비스 키와 분리)
- `CF_TURN_API_TOKEN`: Cloudflare Realtime TURN 전용 신규 API Token
