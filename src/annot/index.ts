// 쪽 위 SVG 주석 오버레이와 주석 도구의 공개 진입점입니다.
// - `AnnotationOverlay` 는 props 가 뷰어의 `PageOverlayContext` 이므로 `renderPageOverlay` 에 그대로 꽂힙니다.
//   함수가 매번 바뀌지 않도록 `renderAnnotationOverlay` 를 넘기는 것을 권합니다.
// - 앱 시작 때 `provideAnnotStore(useAnnotStore, newAnnotationId)` 로 주석 스토어를 연결합니다.
export { AnnotationOverlay, renderAnnotationOverlay } from './AnnotationOverlay';
export { provideAnnotStore } from './store';
export type { AnnotStore, AnnotTabState, NewAnnotationId, Tool } from './contract';
