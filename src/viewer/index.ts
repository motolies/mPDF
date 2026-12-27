// 문서 뷰어의 공개 진입점입니다. 계약은 `contract.ts` 에 있습니다.
export type { ViewerPane } from './panes';
export { Viewer } from './Viewer';
export { getViewer, getViewerState, useViewerState } from './registry';
export type { PageOverlayContext, ViewerHandle, ViewerProps, ViewerState } from './contract';
export { boxForPage, cropsNothing, expandCropInsets } from './crop-plan';
export { unifyCropBoxes } from './crop-plan';
export { CROP_VERSION, usableCrop } from './crop-plan';
export { rotateInsets } from './layout';
export { runCropDetection, type CropDetectionOptions } from './crop-runner';
