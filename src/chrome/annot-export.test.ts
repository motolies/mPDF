import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../viewer', () => import('./testing/viewer-double'));

import { IpcFailure, setBackend, type Annotation, type Backend, type PdfPoint } from '../ipc';
import { createMockBackend } from '../ipc/mock';
import { DEFAULT_STYLES, createMemoryStorage, resetAnnotStore, resetDocsStore, setPrefStorage, useAnnotStore, useDocsStore } from '../store';
import {
  buildAnnotationMarkdown,
  collectTargetTexts,
  ensureMarkdownPath,
  escapeMarkdown,
  exportAnnotationSummary,
  markupEndpoints,
  suggestedSummaryName,
} from './annot-export';
import { resetViewerDouble } from './testing/viewer-double';

/** 시험용 주석입니다. */
function annot(id: string, page: number, init: Partial<Annotation> = {}): Annotation {
  return {
    id,
    page,
    kind: 'square',
    rect: { left: 10, bottom: 10, right: 60, top: 60 },
    quads: [],
    points: [],
    style: { ...DEFAULT_STYLES.square },
    contents: '',
    textLines: [],
    modified: '2026-12-24T10:30:00Z',
    foreign: false,
    ...init,
  };
}

const fixedTime = () => '2026-12-24 19:30';

describe('buildAnnotationMarkdown', () => {
  it('쪽별로 종류·대상 글자·내용·수정 시각을 적고, 같은 쪽 안은 위에서 아래 순서입니다', () => {
    const lower = annot('a', 0, { kind: 'note', contents: '아래쪽 메모', rect: { left: 10, bottom: 100, right: 30, top: 120 } });
    const upper = annot('b', 0, {
      kind: 'highlight',
      contents: '중요',
      rect: { left: 50, bottom: 700, right: 200, top: 712 },
      quads: [{ left: 50, bottom: 700, right: 200, top: 712 }],
    });
    const shape = annot('c', 2, { foreign: true });
    const markdown = buildAnnotationMarkdown({
      title: '보고서.pdf',
      path: '/docs/보고서.pdf',
      byPage: new Map([
        [2, [shape]],
        [0, [lower, upper]],
        [1, []],
      ]),
      targetTexts: new Map([['b', '형광펜 친 문장']]),
      exportedAt: new Date(),
      formatTime: fixedTime,
    });
    expect(markdown).toBe(
      [
        '# 주석 요약: 보고서.pdf',
        '',
        '- 파일: /docs/보고서.pdf',
        '- 내보낸 시각: 2026-12-24 19:30',
        '- 주석: 3개 (2쪽)',
        '',
        '## 1쪽',
        '',
        '- **형광펜** (2026-12-24 19:30 수정)',
        '  > 형광펜 친 문장',
        '  메모: 중요',
        '- **메모** (2026-12-24 19:30 수정)',
        '  아래쪽 메모',
        '',
        '## 3쪽',
        '',
        '- **사각형** (2026-12-24 19:30 수정, 다른 프로그램에서 만듦)',
        '',
      ].join('\n'),
    );
  });

  it('여러 줄 내용은 들여 쓰고, Markdown 기호는 글자 그대로 보이게 막습니다', () => {
    const markdown = buildAnnotationMarkdown({
      title: 'a_b.pdf',
      path: '/a_b.pdf',
      byPage: new Map([[0, [annot('t', 0, { kind: 'freeText', contents: '# 제목 아님\n*강조 아님*', modified: '' })]]]),
      exportedAt: new Date(),
      formatTime: fixedTime,
    });
    expect(markdown).toContain('# 주석 요약: a\\_b.pdf');
    expect(markdown).toContain('- **텍스트 상자**\n  \\# 제목 아님\n  \\*강조 아님\\*');
  });

  it('쪽 제목은 책 쪽 번호 맞춤을 따릅니다(맞춤 앞쪽은 로마 숫자)', () => {
    const markdown = buildAnnotationMarkdown({
      title: 'x.pdf',
      path: '/x.pdf',
      byPage: new Map([
        [0, [annot('a', 0)]],
        [5, [annot('b', 5)]],
      ]),
      exportedAt: new Date(),
      formatTime: fixedTime,
      bookPageStart: 3,
    });
    expect(markdown).toContain('## i쪽');
    expect(markdown).toContain('## 3쪽');
  });

  it('주석이 없으면 그렇다고 적습니다', () => {
    const markdown = buildAnnotationMarkdown({ title: 'x.pdf', path: '/x.pdf', byPage: new Map(), exportedAt: new Date(), formatTime: fixedTime });
    expect(markdown).toContain('- 주석: 0개\n\n이 문서에는 주석이 없습니다.');
  });
});

describe('경로·이름', () => {
  it('Markdown 확장자를 맞춥니다', () => {
    expect(ensureMarkdownPath('/a/요약.md')).toBe('/a/요약.md');
    expect(ensureMarkdownPath('/a/요약.TXT')).toBe('/a/요약.TXT');
    expect(ensureMarkdownPath('/a/요약.pdf')).toBe('/a/요약.md');
    expect(ensureMarkdownPath('/a/요약')).toBe('/a/요약.md');
  });

  it('제안 이름은 문서 이름 뒤에 "-주석.md" 를 붙입니다', () => {
    expect(suggestedSummaryName('보고서.pdf')).toBe('보고서-주석.md');
    expect(suggestedSummaryName('메모')).toBe('메모-주석.md');
  });

  it('자유 형광펜은 종류 이름만 적습니다', () => {
    const markdown = buildAnnotationMarkdown({
      title: 'a.pdf',
      path: '/a.pdf',
      byPage: new Map([[0, [annot('m', 0, { kind: 'marker', modified: '' })]]]),
      exportedAt: new Date(),
      formatTime: fixedTime,
    });
    expect(markdown.endsWith('## 1쪽\n\n- **자유 형광펜**\n')).toBe(true);
  });

  it('escapeMarkdown 은 서식 기호 앞에 역슬래시를 붙입니다', () => {
    expect(escapeMarkdown('a*b_c[d]#e|f')).toBe('a\\*b\\_c\\[d\\]\\#e\\|f');
    expect(escapeMarkdown('한글 그대로')).toBe('한글 그대로');
  });
});

describe('대상 글자 읽기', () => {
  it('첫 사각형 왼쪽 가운데에서 끝 사각형 오른쪽 가운데까지 읽습니다', () => {
    const points = markupEndpoints([
      { left: 10, bottom: 100, right: 110, top: 112 },
      { left: 10, bottom: 80, right: 60, top: 92 },
    ]);
    expect(points).toEqual({ from: { x: 10.5, y: 106 }, to: { x: 59.5, y: 86 } });
    expect(markupEndpoints([])).toBeNull();
  });

  it('글자 위 주석만 읽고, 실패한 것은 빼고 계속 읽습니다', async () => {
    const calls: Array<{ page: number; from: PdfPoint }> = [];
    const backend = {
      textRects: async (_docId: number, page: number, from: PdfPoint) => {
        calls.push({ page, from });
        if (page === 1) throw new Error('읽기 실패');
        return { text: `  ${page}쪽\n글자 `, rects: [] };
      },
    };
    const quad = { left: 10, bottom: 10, right: 50, top: 20 };
    const texts = await collectTargetTexts(backend, 1, [
      annot('h', 0, { kind: 'highlight', quads: [quad] }),
      annot('u', 1, { kind: 'underline', quads: [quad] }),
      annot('s', 2, { kind: 'square' }),
      annot('m', 2, { kind: 'marker', points: [[{ x: 10, y: 10 }, { x: 50, y: 10 }]] }),
      annot('k', 3, { kind: 'strikeout', quads: [quad] }),
    ]);
    expect(calls.map((call) => call.page)).toEqual([0, 1, 3]);
    expect([...texts.entries()]).toEqual([
      ['h', '0쪽 글자'],
      ['k', '3쪽 글자'],
    ]);
  });
});

describe('exportAnnotationSummary', () => {
  beforeEach(() => {
    setPrefStorage(createMemoryStorage());
    resetDocsStore();
    resetAnnotStore();
    resetViewerDouble();
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    setBackend(null);
    setPrefStorage(null);
  });

  it('제안 이름으로 저장 위치를 묻고, 미저장 주석까지 모두 담아 Markdown 으로 씁니다', async () => {
    const written: Array<{ path: string; text: string }> = [];
    const asked: string[] = [];
    const mock = createMockBackend();
    const backend: Backend = {
      ...mock,
      pickSavePath: async (name) => {
        asked.push(name);
        return `/out/${name.replace('.md', '')}`;
      },
      writeTextFile: async (path, text) => void written.push({ path, text }),
    };
    setBackend(backend);
    const tabId = (await useDocsStore.getState().openPath('/docs/계획.pdf')) ?? '';
    useAnnotStore.getState().ensurePage(tabId, 4);
    await vi.waitFor(() => expect(useAnnotStore.getState().tabs.get(tabId)?.byPage.has(4)).toBe(true));
    useAnnotStore.getState().commit(tabId, [{ type: 'create', annotation: annot('n1', 4, { kind: 'note', contents: '확인 필요' }) }]);

    const outcome = await exportAnnotationSummary(tabId);

    // 목 문서에 처음부터 있는 주석도 함께 담깁니다(모든 쪽을 다 읽은 뒤 셈).
    const total = [...(useAnnotStore.getState().tabs.get(tabId)?.byPage.values() ?? [])].flat().length;
    expect(asked).toEqual(['계획-주석.md']);
    expect(total).toBeGreaterThan(1);
    expect(outcome).toEqual({ status: 'saved', path: '/out/계획-주석.md', count: total });
    expect(written).toHaveLength(1);
    expect(written[0]?.path).toBe('/out/계획-주석.md');
    expect(written[0]?.text).toContain('## 5쪽');
    expect(written[0]?.text).toContain('  확인 필요');
  });

  it('저장 위치를 고르지 않으면 아무것도 쓰지 않고, 쓰기에 실패하면 알림을 남깁니다', async () => {
    const mock = createMockBackend();
    let pick: string | null = null;
    const writeTextFile = vi.fn(async () => {
      throw new IpcFailure('permission-denied', 'Permission denied (os error 13)');
    });
    setBackend({ ...mock, pickSavePath: async () => pick, writeTextFile });
    const tabId = (await useDocsStore.getState().openPath('/docs/a.pdf')) ?? '';

    expect(await exportAnnotationSummary(tabId)).toEqual({ status: 'cancelled' });
    expect(writeTextFile).not.toHaveBeenCalled();

    pick = '/out/a.md';
    // 실패 결과는 사용자 문구이고, 알림은 종류·상황·원문을 담습니다(원문은 '자세히'에만 보임).
    expect(await exportAnnotationSummary(tabId)).toEqual({
      status: 'failed',
      message: '고른 위치에 쓸 권한이 없습니다. 다른 폴더를 골라 주세요.',
    });
    expect(useDocsStore.getState().notices.at(-1)).toMatchObject({
      code: 'permission-denied',
      situation: 'export',
      tabId,
      detail: 'Permission denied (os error 13)',
    });
    expect(useDocsStore.getState().notices.at(-1)?.message).toContain('주석 요약을 내보내지 못했습니다');
  });
});
