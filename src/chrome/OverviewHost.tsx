// 쪽 개요(격자)를 문서 영역 위에 덮어 그리는 자리입니다. `ui.overviewOpen` 이 켜져 있을 때만 그립니다.
// 개요 본문은 쪽 작업 트랙(`src/pages`)의 `PageOverview` 이며, 닫기 요청이 오면 `ui.overviewOpen` 을 끕니다.
import { PageOverview } from '../pages';
import { useUiStore, type DocTab } from '../store';

/** 쪽 개요 자리입니다. 탭이 바뀌면 그 탭의 개요를 새로 그립니다. */
export function OverviewHost({ tab }: { tab: DocTab }) {
  const open = useUiStore((state) => state.overviewOpen);
  if (!open) return null;
  return (
    <div className="overview-host">
      <PageOverview key={tab.id} tab={tab} onClose={() => useUiStore.getState().setOverviewOpen(false)} />
    </div>
  );
}
