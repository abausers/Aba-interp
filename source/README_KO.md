# Aba-interp (Corban 통역 웹앱) 소스 코드

- 사용 주소: https://abausers.github.io/Aba-interp/
- GitHub 저장소: https://github.com/abausers/Aba-interp (지금 배포된 파일 = `dist/`)

## 폴더 구성

| 폴더 | 내용 |
|---|---|
| `src/` | **고칠 때 보는 원본**. 기능별로 나눈 파일 |
| `dist/` | 실제로 배포되는 파일. `index.html` 하나에 모든 코드를 합친 것 + 아이콘·manifest·sw.js |
| `tools/build.py` | `src/` → `dist/index.html` 합치기 |
| `tools/test_minutes.mjs` | 회의록·번역 검사 로직 점검(Node) |

## src/js 파일

| 파일 | 하는 일 |
|---|---|
| `app.js` | 화면, 녹음 시작/정지, 번역 대기열(최신 문장 우선), 화면 켜짐(절전 화면·꺼짐 구간 표시), 세션 열기·편집·내보내기, 설정 |
| `recorder.js` | 마이크 녹음(MediaRecorder, 10초 조각 즉시 저장), 음량, 마이크 끊김 시 새 파트 |
| `speech.js` | 음성 인식(Web Speech API, 기기 안 인식 우선), 자동 재시작 |
| `llm.js` | 브라우저 안 번역·회의록 모델(WebLLM 0.2.84, Qwen3 1.7B/0.6B, WebGPU) |
| `translate.js` | 번역(Chrome 내장 번역 또는 Qwen3), 번역 결과 검사 |
| `minutes.js` | 회의록(회의 중 미리 요약 → 구간 요약 → 최종 병합, 안드로이드 v8과 같은 방식), 모델 없을 때 추출식 |
| `db.js` | 브라우저 저장소(IndexedDB), 못 쓰면 메모리 |

## 고치고 다시 올리는 방법

```bash
# 1) src/ 수정
python tools/build.py              # 2) dist/index.html 다시 만들기
node tools/test_minutes.mjs        # 3) 점검(선택)
# 4) dist/ 안의 파일을 GitHub 저장소(Aba-interp)에 올리기 → 1~2분 뒤 주소에 반영
```

`dist/sw.js` 맨 위의 `const V = 'aba-interp-v4'` 숫자를 올리면 휴대폰이 새 버전을 확실히 받습니다.

PC에서 시험: `dist` 폴더에서 `python -m http.server 8000` → Chrome으로 `http://localhost:8000`
(파일을 더블클릭해서 열어도 동작하지만, 마이크 권한이 막힐 수 있어 주소로 여는 것을 권장)

## 알려진 한계

- 녹음 중 화면이 켜져 있어야 함(꺼지면 음성 인식이 멈춤)
- 말하는 언어는 버튼으로 선택(웹 음성 인식은 언어 자동 판별이 없음)
- 휴대폰 Chrome에는 내장 번역이 없어 Qwen3 모델(1.7B 약 1GB / 0.6B 약 0.35GB)을 한 번 받아야 함. 0.6B는 번역 품질이 낮음
- 녹음과 음성 인식 동시 동작, 1.7B 번역 품질·속도는 갤럭시 실기기에서 아직 확인 전
