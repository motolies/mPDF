// 여백 잘라 보기의 주석 보호입니다(그리는 것 없음). 문서 영역의 쪽 오버레이(`DocumentArea`)에 쪽마다 함께 둡니다.
// 그 쪽의 주석이 공통 상자의 바깥(잘라 낼 범위)에 걸치면 `setCropGuard(tabId, page, true)` 로 알려 그 쪽을 자르지 않게 합니다.
// 판정은 공통 상자만 보고 "지금 잘렸는지"는 보지 않으므로, 보호해서 안 잘린 쪽이 다시 잘리는 식으로 흔들리지 않습니다.
// 계산 결과는 쪽 수와 판정 기준 번호가 맞는 것(`usableCrop`)만 보고, 옛 결과면 다시 잰 결과가 올 때까지 아무 일도 하지 않습니다.
// 쪽이 화면에서 빠져 이 구성 요소가 사라져도 알린 값은 그대로 둡니다(다시 보이면 같은 판정을 다시 알릴 뿐).
import { memo, useLayoutEffect, useMemo } from 'react';

import type { Annotation } from '../ipc';
import { useAnnotStore, useDocView, useDocViewStore } from '../store';
import type { PageOverlayContext } from '../viewer/contract';
import { cropGuardVerdict } from './crop-guard';

export type CropGuardProps = Pick<PageOverlayContext, 'tab' | 'page' | 'pageInfo' | 'viewRotation'>;

/**
 * 쪽 하나의 주석 보호입니다. 그 쪽의 주석(`byPage`), 그 책의 계산 결과(`settings.crop`), 켜짐 여부를 구독해
 * 판정(걸침 / 안 걸침 / 판정할 수 없음)을 계산하고, 판정이 바뀔 때만 스토어에 알립니다.
 * 꺼져 있거나 결과·쪽 정보·주석을 아직 모르면 판정할 수 없음(null)이라 아무 일도 하지 않습니다.
 * 뷰어가 칠하기 전에 반영되도록 레이아웃 효과에서 알립니다(켜는 순간 여백의 주석이 잘린 채 한 번 보이지 않게).
 */
export const CropGuard = memo(function CropGuard({ tab, page, pageInfo, viewRotation }: CropGuardProps) {
  const tabId = tab.id;
  const pageCount = tab.doc.pageCount;
  const on = useDocView(tabId).cropMargins;
  const crop = useDocViewStore((state) => state.tabs.get(tabId)?.settings.crop ?? null);
  const annotations: readonly Annotation[] | undefined = useAnnotStore((state) => state.tabs.get(tabId)?.byPage.get(page));

  const outside = useMemo(
    () => cropGuardVerdict({ on, crop, pageCount, page, pageInfo, annotations, viewRotation }),
    [on, crop, pageCount, page, pageInfo, annotations, viewRotation],
  );

  useLayoutEffect(() => {
    if (outside !== null) useDocViewStore.getState().setCropGuard(tabId, page, outside);
  }, [tabId, page, outside]);

  return null;
});
