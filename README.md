# Bergamot for Chrome

**한국어** | [English](README-en.md) | [日本語](README-ja.md)

## 소개

Bergamot for Chrome은 Firefox의 온디바이스 번역 기능을 Chrome으로 옮긴 확장 프로그램입니다. Bergamot+Marian 번역 엔진이 컴퓨터 안에서 직접 번역하므로, 웹 페이지를 외부로 전송하지 않습니다.

- 웹 페이지 전체를 번역합니다.
- 필요한 언어만 골라 내려받습니다. Marian 번역 모델을 사용합니다.
- 툴바 버튼, 페이지 우클릭 메뉴, 단축키 `Alt+Shift+T`를 사용할 수 있습니다.
- 지정한 언어나 사이트의 페이지를 열면 자동으로 번역할 수 있습니다.
- 설정에서 브라우저 내장 번역 제안을 끄고 이 확장 프로그램으로 번역할 수 있습니다.
- UI 언어는 한국어, 영어, 일본어를 지원합니다.

## Chrome 웹 스토어

[![Chrome 웹 스토어에서 설치하기](https://img.shields.io/badge/Chrome%20%EC%9B%B9%20%EC%8A%A4%ED%86%A0%EC%96%B4-%EC%84%A4%EC%B9%98%ED%95%98%EA%B8%B0-4285F4?style=for-the-badge&logo=googlechrome&logoColor=white)](https://chromewebstore.google.com/detail/EXTENSION_ID) <!-- TODO: 웹 스토어 배포 후 EXTENSION_ID를 실제 ID로 교체 -->

## 빌드 가이드

### 준비

- Node.js 24 이상, npm
- 테스트용 브라우저: Playwright 내장 Chromium (`npm run test:setup`으로 설치)

### 빌드와 설치

```sh
npm install
npm run build            # 배포용 빌드 -> build/extension
npm run package          # 배포 패키지 -> dist/bergamot4chrome-<버전>.zip (웹 스토어 정책 검사 포함)
```

1. Chrome에서 `chrome://extensions`를 열고 **개발자 모드**를 켭니다.
2. **압축해제된 확장 프로그램을 로드합니다**를 눌러 `build/extension` 폴더를 고릅니다.
3. 확장 프로그램 설정 페이지에서 쓸 언어의 언어팩을 내려받습니다.
4. 번역할 페이지에서 툴바 버튼을 누릅니다.

배포용 빌드는 디버그 코드(`// DEBUG-BEGIN` ~ `// DEBUG-END` 블록)를 잘라 낸 상태로 만들어집니다. `npm run package`는 디버그 코드나 테스트 페이지가 남아 있으면 오류를 발생시킵니다.

### Firefox 소스 갱신

Firefox에서 가져온 코드는 `upstream/firefox/`의 원본과 `CHROME-PORT:` 주석으로 표시한 변경점으로 관리합니다.

```sh
FIREFOX_SHA=<새 sha> scripts/fetch-firefox-sources.sh    # upstream/ 원본 갱신
node scripts/port-upstream.mjs                            # CHROME-PORT 변경점 다시 적용
scripts/vendor-engine-prebuilt.sh                         # 짝이 맞는 엔진 wasm과 글루 코드
NODE_USE_ENV_PROXY=1 node scripts/snapshot-registry.mjs   # 내장 언어팩 목록 스냅샷
NODE_USE_ENV_PROXY=1 node scripts/resolve-model-locations.mjs
```

### 프로젝트 구조

| 경로 | 내용 |
|---|---|
| `extension/` | 확장 프로그램 (manifest, 소스, 번역 엔진) |
| `extension/vendor/bergamot/` | Bergamot WASM과 emscripten 글루 코드, 한 쌍으로 고정 (`BUILD_INFO.json` 참고) |
| `upstream/firefox/` | 포팅 기준이 되는 Firefox 원본 소스 |
| `scripts/` | 소스 가져오기, 엔진 준비, 빌드, 패키징 스크립트 |
| `tests/` | 단위 테스트와 브라우저(e2e) 테스트 |

### 개발 문서

- [CHANGELOG.md](CHANGELOG.md): 버전별 변경 내역

## 디버그 가이드

### 테스트 빌드

```sh
npm run build -- --test  # 테스트 빌드 -> build/extension-test
```

테스트 빌드는 배포용 빌드에 다음을 더한 것입니다.

- 디버그 코드: 로그 레벨 조절, mock 엔진, DevTools용 엔진 상태 확인
- 테스트 페이지(`test/harness.html`)와 `models-cache/`의 로컬 언어팩
- 모든 사이트 접근 권한 (자동 테스트용)

`build/extension-test`를 압축해제된 확장 프로그램으로 불러오면, 아래 도구를 쓸 수 있습니다.

### 테스트 페이지 콘솔

`chrome-extension://<확장 프로그램 ID>/test/harness.html`을 열고 DevTools 콘솔에서 `t` 객체를 씁니다.

```js
await t.install(["en-ko-base"]);                                        // models-cache의 언어팩을 바로 설치
await t.translateTab("example.com", "en", "ko", { logLevel: "Debug" }); // URL 일부로 탭을 찾아 번역, 로그 레벨 지정
await t.tabStatus("example.com");                                       // 탭의 번역 진행 상태
await t.engineSettings();                                               // 엔진 설정 (작업자 수 등)
await t.offscreenStatus();                                              // 엔진 풀과 다운로드 상태
await t.saveSettings({ mockEngine: true });                             // mock 엔진: 텍스트를 대문자로 바꿔 파이프라인만 확인
```

- 로그 레벨은 `All`, `Trace`, `Debug`, `Info`, `Log`, `Warn`, `Error`, `Off` 중에서 고릅니다.
- 로그는 번역 중인 페이지의 DevTools 콘솔에 `Translations:` 접두사로 나옵니다.

### 확장 프로그램 각 부분 살펴보기

`chrome://extensions`의 확장 프로그램 카드에서 각 부분의 DevTools를 엽니다.

| 부분 | 여는 곳 | 살펴볼 것 |
|---|---|---|
| 서비스 워커 | **서비스 워커** 링크 | 메시지 처리, 언어팩 목록, 탭 세션 |
| 번역 엔진 (offscreen 문서) | **뷰 검사: offscreen.html** (번역 중에 표시) | 콘솔에서 `b4cEngineHost.snapshot()`으로 엔진 풀 상태 확인 |
| 페이지 번역 계층 | 번역 중인 페이지의 DevTools | 콘솔 로그, 번역된 노드 |

### 자동 테스트

```sh
npm run test:setup                                      # 테스트용 Playwright 내장 Chromium 설치 (처음 한 번)
npm run fetch-test-models -- en-ko ko-en en-ja ja-en   # 테스트용 언어팩을 models-cache/에 내려받기
npm test                                                # 단위 테스트 + 포팅 변경점 검사 + 브라우저 테스트
```

- 브라우저 테스트는 Playwright 내장 Chromium(Chrome for Testing)으로 실행합니다. Playwright가 운영체제에 맞는 브라우저를 설치합니다.
- 다른 Chromium 기반 브라우저로 테스트하려면 `CHROME_PATH`에 실행 파일 경로를 지정합니다.
- 헤드리스 모드로 실행하려면 `HEADLESS=1`을 붙입니다.
- 테스트는 기능, 번역 파이프라인, 보안 검증으로 구성됩니다.

## 라이선스

[MPL-2.0](LICENSE)

- Firefox에서 가져온 파일은 MPL-2.0 헤더와 원본 위치(`Ported from mozilla-firefox/firefox@<sha>:<path>`)를 유지합니다.
- 번역 엔진과 함께 쓰는 구성 요소의 라이선스는 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)에 있습니다.
- 언어팩은 Mozilla의 [mozilla/translations](https://github.com/mozilla/translations) 프로젝트가 MPL-2.0으로 배포하는 번역 모델입니다.
- 이 확장 프로그램은 Mozilla의 공개 소스와 모델을 사용하는 독립 프로젝트입니다.
