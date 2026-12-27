# 문서 OCR 측정

2026-12-27에 M1 Pro(10코어, 32GB), macOS 27.3.1에서 측정했습니다. **Apple Vision의 정확도 우선 모드, 250dpi, 워커 2개**를 기본으로 선택했습니다. 한글과 영문이 섞인 합성 문서에서 문자 오류율이 가장 낮은 설정 중 처리 시간이 가장 짧았습니다. 워커 수를 늘려도 처리 시간이 꾸준히 줄지는 않았습니다.

## 인식 엔진 비교

A4에 10~12pt로 한글·영문·숫자를 섞은 8개 문장을 5번 반복했습니다. 줄바꿈만 제외한 1,505자를 기준으로 삽입·삭제·치환 수를 합해 문자 오류율을 구했습니다. 같은 원본에서 만든 250dpi 그림으로 측정했습니다.

| 엔진 | 문자 오류율 | 인식 시간(초/쪽) |
|---|---:|---:|
| Vision 판 3, 한국어 우선·영어 보조 | 0% | 0.611 |
| PP-OCRv5 mobile 검출 + 한국어 mobile 인식 | 0.53% | 1.53 |
| Tesseract kor+eng, tessdata_fast | 5.25% | 2.61 |

Vision은 워커 1개로 예열 후 8쪽 평균을 냈습니다. 나머지는 Python 3.13에서 같은 그림을 3회 처리한 중앙값입니다. PP-OCRv5는 RapidOCR 3.10.1과 ONNX Runtime으로 방향 분류를 끄고 실행했고, Tesseract는 tesserocr 2.13.0으로 실행했습니다. 다른 엔진을 측정할 때 문서 처리 시험이 동시에 실행 중이었습니다. 실행 환경과 스레드 사용 방식이 달라 시간 비교는 참고용입니다. 두 비교 엔진과 모델은 앱 배포에 넣지 않습니다.

## Vision 동시 처리

각 조합에서 같은 그림을 8번 처리한 총 경과 시간을 8로 나눴습니다. 단위는 초/쪽입니다. PDF 읽기·렌더링·저장 시간은 제외했습니다.

| 해상도 | 1개 | 2개 | 3개 | 4개 | 6개 | 8개 | 문자 오류율 |
|---|---:|---:|---:|---:|---:|---:|---:|
| 200dpi | 0.655 | 0.655 | 0.685 | 0.677 | 0.651 | 0.635 | 0% |
| 250dpi | 0.611 | 0.597 | 0.620 | 0.643 | 0.675 | 0.680 | 0% |
| 300dpi | 0.629 | 0.754 | 0.740 | 0.667 | 0.638 | 0.672 | 0.066% |

## PDF 사본 생성

300dpi 그림 한 장을 모든 쪽에서 참조하는 합성 PDF입니다. 각 쪽은 별도로 렌더링하고 인식했습니다. Rust 테스트 프로필에서 원본을 연 직후부터 새 PDF 저장까지 측정했습니다. 저장 후에는 파일을 다시 열어 첫 쪽과 마지막 쪽에서 한글과 영문 구절을 찾고 강조 위치가 있는지 확인했습니다.

| 쪽 수 | 인식 및 저장 | 프로세스 최대 physical footprint |
|---:|---:|---:|
| 50 | 30.84초 | 286MB |
| 100 | 62.38초 | 278MB |
| 500 | 309.98초 | 316MB |
| 1,000 | 613.89초 | 337MB |

500쪽 사본은 별도로 PDFKit으로 모든 쪽의 문자열을 추출했습니다. 줄바꿈과 공백을 포함해 500쪽 모두 합성 문서의 정답과 일치했습니다. 이 사본의 크기는 약 16.9MB입니다. 1,000쪽 사본도 PDFKit으로 처음·중간·마지막 쪽의 한글과 영어를 확인했습니다. 최대 RSS는 500쪽에서 9.64GB, 1,000쪽에서 11.25GB였습니다. vmmap에서 IOSurface 영역의 가상 크기는 증가했지만, 예를 들어 약 4분 시점에 해당 영역의 가상 크기 7.3GiB 중 상주 부분은 26.1MiB였고 프로세스 physical footprint는 약 269MiB였습니다.

50·100쪽은 초기 구현에서 측정했습니다. 이후 회전 쪽 검색을 위해 투명 글꼴의 윤곽을 보완하고 PDFium 훑기용 핸들을 최대 8쪽마다 교체했습니다. 메모리는 macOS의 physical footprint를 십진 MB로 표시합니다. WebView를 띄우지 않은 테스트 프로세스 값입니다. IOSurface의 가상 주소와 RSS는 더 크게 표시됩니다.

한 종류의 합성 이미지로 얻은 결과입니다. 서로 다른 대형 이미지가 든 실제 스캔 책의 입출력 비용, 노이즈, 기울기, 표, 다단 구성과 작은 글씨의 인식 품질을 대표하지 않습니다.

## 재현

저장소 루트에서 실행합니다. Swift 도구의 `--compare` 옵션은 비교용 PNG와 정답을 `target/tmp/ocr-compare/`에 기록합니다.

```sh
mkdir -p target/tmp/vision-bench
swiftc -O -module-cache-path "$PWD/target/tmp/vision-bench/modules" \
  scripts/ocr-vision-bench.swift -o target/tmp/vision-bench/bench
target/tmp/vision-bench/bench 8
target/tmp/vision-bench/bench --compare
target/tmp/vision-bench/bench --sample 500
MPDF_OCR_PAGES=500 cargo test -p mpdf --lib document_ocr_roundtrip -- --ignored --nocapture
```

메모리는 `cargo test -p mpdf --lib --no-run`이 출력한 테스트 실행 파일을 `MPDF_OCR_PAGES=500 /usr/bin/time -l 실행파일 document_ocr_roundtrip --ignored --nocapture`로 실행해 마지막 peak memory footprint를 확인합니다.
