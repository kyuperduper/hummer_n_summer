# 허머앤서머 · Hummer & Summer

**허밍 한 줄이면 악보가 됩니다.** 악보를 잘 못 읽어도, 멜로디를 흥얼거리기만 하면
가사까지 들어간 진짜 오선지 악보를 만들 수 있는 브라우저 스튜디오입니다.

- 설치 없이 브라우저에서 바로, 오프라인에서도 동작하는 PWA
- 마이크 허밍 또는 오디오 파일(wav·mp3·m4a·ogg)을 분석해 음정·박자를 악보로
- 키를 바꾸면 조표·음표 위치·임시표가 즉시 함께 조옮김
- 음표를 눌러 음정·길이·쉼표·가사를 직접 다듬고, 인쇄·PDF·MIDI·MusicXML로 저장

![데스크톱](docs/screenshot-desktop.png)

## 바로 쓰기

`web/` 폴더를 정적 서버로 열면 됩니다.

```bash
python3 -m http.server 8000 --directory web
# http://localhost:8000
```

`index.html`을 파일로 직접 열면 ES 모듈과 서비스 워커가 동작하지 않으니
반드시 http(s)로 열어 주세요.

### 5분 사용법

1. **허밍** — `마이크`를 눌러 카운트인에 맞춰 멜로디를 흥얼거립니다. 파일이 있다면
   `오디오 파일`로 불러오고, 먼저 둘러보려면 `샘플`(작은 별)을 누릅니다.
2. **다듬기** — 악보의 음표를 누르면 `음정 ↑/↓`, `길이 −/+`, `쪼개기`, `합치기`,
   `쉼표`, `음표 추가/삭제`, `실행 취소`가 열립니다. 음정을 바꿀 때마다 피아노 소리로
   확인할 수 있습니다.
3. **키 맞추기** — `키`를 C에서 G, Eb 등으로 바꾸면 조표와 음표 위치가 함께 옮겨집니다.
   허밍이 높거나 낮으면 옥타브 `−/+` 또는 `자동`으로 오선지에 보기 좋게 맞춥니다.
   녹음에서 자동 추정한 기준음이 틀렸다면 음표를 고른 뒤 `선택 음을 ‘도’로`를 누릅니다.
4. **가사** — 음표를 고르고 가사를 입력한 뒤 `다음`(또는 Enter)으로 넘어가며 붙입니다.
   `가사 일괄 입력`은 띄어쓰기 단위 또는 음절 단위로 전체 음표에 나눠 붙입니다.
5. **내보내기** — `인쇄 · PDF`, `MIDI`, `MusicXML`, 프로젝트 `.json`. 곡은 브라우저
   IndexedDB에 자동 저장되고 `내 곡`에서 다시 열 수 있습니다.

![모바일](docs/screenshot-mobile.png)

## 기능

### 듣고 옮기기
- `getUserMedia` 마이크 녹음 + 카운트인 + 메트로놈 클릭(Web Audio)
- 녹음 중 실시간 음이름·센트 모니터와 레벨 미터
- 오디오 파일 불러오기 분석(테스트·실사용 겸용)
- **YIN** 피치 검출 + RMS 노이즈 게이트 + 중앙값 필터·히스테리시스로 비브라토 제거
- **박자 보정**: BPM/탭 템포 기준 그리드 스냅(4·8·16분), 보정 강도(부드럽게·보통·강하게),
  65ms 미만 글리치 제거, 붙어 있는 같은 음 병합, 마디 경계에서 붙임줄(tie) 분할

### 악보와 이론
- **상대음정 중심 모델**: 모든 음표는 기준음(토닉) 대비 반음(`relSemi`)으로 보관되어,
  키를 바꾸면 조표와 모든 음의 표기·임시표가 즉시 함께 조옮김됩니다.
- 장조/단조 15개 키, 조표(샵/플랫) 자동, 임시표(♯/♭/♮) 자동 표기
- 높은음자리표, 4/4·3/4·6/8, 마디선·마디번호, 온음표부터 16분음표·점음표·셋잇단음표·
  쉼표·타이·빔(기둥/꼬리 방향 자동)
- 옥타브 자동 맞춤 + 수동 ±1, `선택 음을 ‘도’로`로 기준음 1클릭 보정

### 초보자 친화 편집
- 음표 탭 선택 → 음정 ▲/▼(즉시 피아노 톤), 길이, 점음표, 쪼개기/합치기, 쉼표, 추가/삭제
- 실행 취소/다시 실행(80단계), 이전/다음 음표 이동, 키보드 화살표·Delete 지원
- 계이름(도·레·미 / 1·2·3 / C·D·E) 토글, 인쇄 시 숨김 옵션
- 가사 한 줄 입력 + Enter로 다음 음표, 일괄 입력(띄어쓰기/음절)

### 듣고 비교하고 내보내기
- Web Audio 피아노·일렉트릭피아노 신스, 재생 중 현재 음표 하이라이트
- 메트로놈 온/오프, 배속 0.75×·1×
- **원본 허밍과 비교 재생**: 악보만 / 원본만 / 함께
- A4 인쇄 레이아웃(제목·작사·작곡·Key·BPM·박자·가사·계이름 선택)
- MIDI(.mid), MusicXML(.musicxml), 프로젝트 JSON 저장/불러오기, IndexedDB 다중 곡 자동 저장

### 오프라인 PWA
- `manifest.webmanifest` + 자체 아이콘, 설치형 앱으로 동작
- Network-First 서비스 워커(`web/sw.js`): 온라인이면 최신 파일, 오프라인이면 캐시
- 외부 CDN·폰트·라이브러리 의존 없음(음악 기호는 Bravura 아웃라인을 코드에 내장)

## 구조

```
web/
  index.html
  manifest.webmanifest
  sw.js                     # Network-First 서비스 워커
  css/style.css             # 스튜디오 UI · A4 인쇄 스타일
  js/
    theory.js               # 조표·임시표·음이름·길이·마디 계산
    pitch.js                # YIN, 프레임 분석, 키 추정, 샘플 합성, WAV 인코딩
    quantize.js             # 글리치 제거·병합, 그리드 스냅, 마디 분할·타이, 시퀀스 조립
    notation.js             # SVG 오선지 렌더러(음표·쉼표·빔·타이·가사·계이름)
    glyphs.js               # Bravura 기반 기호 아웃라인 (SIL OFL)
    editor.js               # 편집 상태·정규화·Undo/Redo
    project.js              # 곡 모델, 조옮김, 기준음 재설정, 옥타브
    lyrics.js               # 단어/음절 분배
    player.js               # 신스 재생·메트로놈·하이라이트·비교 재생
    recorder.js             # 마이크 녹음·카운트인·실시간 피치 모니터
    export.js               # MIDI · MusicXML · JSON
    storage.js              # IndexedDB 자동 저장
    app.js                  # 화면 연결
tests/
  theory.test.js quantize.test.js pitch.test.js
  notation.test.js export.test.js        # Node 단위 테스트
  e2e.py                                 # Playwright 브라우저 테스트
  make_icons.py make_fake_mic.js         # 아이콘/가짜 마이크 생성
```

음표 데이터는 `1/48`박(quarter = 48 ticks) 단위이고, 마디·타이·빔은 렌더 시 계산합니다.
악보 기호는 [Bravura](https://github.com/steinbergmedia/bravura)(© Steinberg Media
Technologies GmbH, SIL Open Font License 1.1)의 아웃라인을 `js/glyphs.js`에 내장해
사용합니다. 외부 폰트 파일을 내려받지 않습니다.

## 개발과 테스트

```bash
# Node 22+
node --test tests/*.test.js        # 47 unit tests

# 브라우저 E2E (Playwright + Chromium)
python3 tests/e2e.py               # 데스크톱 1280×800 · 모바일 390×844 · 가짜 마이크 녹음
```

E2E는 앱 로딩, 샘플 허밍→악보, 키 변경(조표/음표 이동), 음표 수정·가사, 재생 하이라이트,
MIDI/MusicXML/JSON 다운로드, 인쇄 미디어·PDF, 서비스 워커 오프라인 재로드, 콘솔 오류 0건,
가로 넘침 0건을 확인하고 `screenshots/humscore-{desktop,mobile}.png`를 남깁니다.
실제 마이크 경로는 Chromium의 가짜 입력 장치(`tests/fixtures/hum.wav`)로 검증합니다.

## 배포

모든 경로가 `./` 상대 경로라 하위 디렉터리 배포에서도 그대로 동작합니다.

- **GitHub Pages** — Settings → Pages → *Deploy from a branch* → 브랜치 `main`, 폴더
  `/ (root)`를 선택하세요. 그러면 `https://<user>.github.io/<repo>/web/`에서 열립니다.
  (GitHub Pages는 폴더로 root 또는 `/docs`만 고를 수 있어 `web/`을 루트로 두고 그 아래
  경로로 접근합니다. `.nojekyll`이 포함되어 있어 그대로 정적 파일로 서빙됩니다.
  서비스 워커 범위도 `web/`로 한정됩니다.)
- **Cloudflare Pages** — Build output directory를 `web`으로 지정하면 사이트 루트가 앱이 됩니다.

## 알아 두면 좋은 점

- 모노포닉 허밍을 전제로 합니다. 화음이나 반주가 섞인 파일은 멜로디 인식이 어렵습니다.
- 같은 음을 이어서 부를 때는 살짝 끊어(아티큘레이션) 부르면 별개의 음표로 인식됩니다.
  붙어 버린 음은 `쪼개기`로 나누면 됩니다.
- 녹음·분석·저장은 모두 기기 안에서 이뤄집니다. 오디오는 서버로 전송되지 않습니다.
- 마이크는 브라우저 권한이 필요합니다. 권한이 없으면 오디오 파일·샘플로도 사용할 수 있습니다.
