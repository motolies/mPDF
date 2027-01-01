// 사용자 매뉴얼(manual/)의 그림을 목 백엔드 화면(합성 데이터)에서 찍습니다. 앱 코드는 고치지 않습니다.
// 실제 앱 창으로 찍으면 개인 문서가 보일 수 있으므로 그림은 이 스크립트로만 만듭니다.
//
// 준비 (한 번): Playwright 는 저장소 의존성에 넣지 않습니다(agent-docs/빌드-테스트.md '화면 확인').
//   export PLAYWRIGHT_BROWSERS_PATH="$PWD/target/tmp/pw-browsers"
//   export PLAYWRIGHT_CORE=<playwright-core 폴더>        # 예: ~/.npm/_npx/<해시>/node_modules/playwright-core
//   node "$PLAYWRIGHT_CORE/cli.js" install webkit
//
// 실행:
//   node scripts/manual-shots.mjs                    # 전부. 목 서버(dev.mjs --web)를 직접 띄웠다가 내립니다
//   node scripts/manual-shots.mjs toolbar settings   # 이름을 적은 그림만
//   node scripts/manual-shots.mjs --url http://127.0.0.1:<포트>   # 이미 떠 있는 `pnpm dev:web` 을 씁니다
//   node scripts/manual-shots.mjs --list             # 그림 이름만 출력
//
// 결과: manual/images/<이름>.png. 실패한 그림은 이름과 오류를 모아 마지막에 출력하고 종료 코드 1 로 끝냅니다.
//
// 고정하는 것: 엔진 WebKit(배포 앱과 같은 계열), 창 1280×800, 배율 2, 밝은 테마, 한국어.
// 그림마다 새 브라우저 컨텍스트로 시작합니다(저장소·목 상태가 모두 처음 값). 앞 그림의 상태에 기대지 않습니다.
// 번호 표식(①~⑨)은 앱 DOM 밖의 fixed 레이어에 그리고 찍은 뒤 지웁니다.
//
// 그림 더하기: 아래 SHOTS 에 항목을 더합니다.
//   name     ASCII kebab (파일 이름)
//   doc      어느 절의 그림인지
//   steps    async (page, h) => { … } 그 그림에 필요한 조작
//   clip     없으면 창 전체. CSS 선택자 배열(모두 덮는 사각형). pad 로 바깥 여백(px), maxHeight 로 위에서부터 자를 높이(px)
//   markers  [{ n, target, at, dx, dy }] target 은 CSS 선택자, at 은 'tl'·'tr'·'bl'·'br'·'c'
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = path.join(ROOT, 'manual/images');
const VIEW = { width: 1280, height: 800 };

const TOOLBAR = '[role="toolbar"][aria-label="문서 도구"]';
const TABS = '[aria-label="열린 문서"]';
const SIDEBAR = '[aria-label="사이드바"]:not(button)';
const DOCUMENT = 'main.document-area';
const PROGRESS = '.reading-progress';
const DIALOG = 'dialog[open]';
const MENU = '[popover]:popover-open';
const PAGE = '.document-area [data-page], .document-area .page';

/** 그림 목록입니다. */
const SHOTS = [
  {
    name: 'start-empty',
    doc: '1.4 처음 실행',
    steps: async () => {},
  },
  {
    name: 'start-screen',
    doc: '2.2 시작 화면',
    steps: async (page, h) => {
      await h.open(3);
      await h.button('시작 화면').click();
      await page.getByText('이어 읽기').waitFor();
      await page.waitForTimeout(800);
    },
  },
  {
    name: 'main-window',
    doc: '3.1 화면 영역',
    steps: async (page, h) => {
      await h.open(2);
      await h.key('H');
      await h.drag(0.2, 0.3, 0.7, 0.3);
      await h.key('Escape');
    },
    markers: [
      { n: 1, target: TOOLBAR, at: 'tl', dx: 1100, dy: 20 },
      { n: 2, target: TABS, at: 'tl', dx: 420, dy: 14 },
      { n: 3, target: SIDEBAR, at: 'tr', dx: -28, dy: 18 },
      { n: 4, target: DOCUMENT, at: 'c' },
      { n: 5, target: PROGRESS, at: 'tl', dx: 620, dy: 10 },
    ],
  },
  {
    name: 'toolbar',
    doc: '3.2 도구 막대',
    steps: async (page, h) => {
      await h.open(1);
    },
    clip: [TOOLBAR],
    pad: 0,
  },
  {
    name: 'more-menu',
    doc: '3.3 더보기 메뉴',
    steps: async (page, h) => {
      await h.open(1);
      await h.button('더보기').click();
      await page.locator(MENU).first().waitFor();
    },
    clip: [MENU],
    pad: 12,
  },
  {
    name: 'sidebar-outline',
    doc: '3.4 사이드바',
    steps: async (page, h) => {
      await h.open(1);
      await h.panel('목차');
    },
    clip: [SIDEBAR],
    pad: 0,
    maxHeight: 260,
  },
  {
    name: 'view-menu',
    doc: '4.3 보기 방식',
    steps: async (page, h) => {
      await h.open(1);
      await page.locator('button[aria-label^="보기 방식"]').click();
      await page.locator(MENU).first().waitFor();
    },
    clip: [MENU],
    pad: 12,
  },
  {
    name: 'spread-view',
    doc: '4.3 보기 방식',
    steps: async (page, h) => {
      await h.open(1);
      await h.key('Meta+3');
      await h.key('Meta+9');
      await h.key('ArrowRight');
      await page.waitForTimeout(900);
    },
  },
  {
    name: 'split-view',
    doc: '4.4 나란히 보기',
    steps: async (page, h) => {
      await h.open(1);
      await h.key('Meta+9');
      await page.locator('button[aria-label^="보기 방식"]').click();
      await page.locator(MENU).getByText('나란히 보기').click();
      await page.getByText('참고 화면').first().waitFor();
      await page.waitForTimeout(900);
    },
  },
  {
    name: 'search',
    doc: '4.7 검색',
    steps: async (page, h) => {
      await h.open(1);
      await h.key('Meta+F');
      await page.getByLabel('검색어').fill('주석');
      await page.waitForTimeout(600);
      await h.button('결과 목록').click();
      await page.waitForTimeout(700);
    },
  },
  {
    name: 'bookmarks',
    doc: '4.8 책갈피',
    steps: async (page, h) => {
      await h.open(1);
      await h.bookmark('머리말');
      await h.goto(12);
      await h.bookmark('2장 핵심 정리');
      await h.goto(27);
      await h.bookmark('다시 볼 그림');
      await page.waitForTimeout(400);
    },
    clip: [SIDEBAR],
    pad: 0,
    maxHeight: 260,
  },
  {
    name: 'extract',
    doc: '4.10 글자와 그림 꺼내기',
    steps: async (page, h) => {
      await h.open(1);
      await h.key('Meta+9');
      await h.key('C');
      await h.drag(0.2, 0.25, 0.75, 0.5, { alt: true });
      await page.locator('[role="toolbar"][aria-label="꺼내기"]').waitFor();
    },
  },
  {
    name: 'highlight-props',
    doc: '5.2 형광펜',
    steps: async (page, h) => {
      await h.open(1);
      await h.key('Meta+9');
      await h.button('도구 유지').click();
      await h.key('H');
      await h.drag(0.15, 0.28, 0.8, 0.28);
      await h.drag(0.15, 0.4, 0.55, 0.4);
      await page.locator('.props-bar').waitFor();
    },
  },
  {
    name: 'annotations',
    doc: '5.7 주석 목록',
    steps: async (page, h) => {
      await h.open(1);
      await h.key('Meta+9');
      await h.annotate();
      await h.panel('주석');
      await page.waitForTimeout(600);
    },
  },
  {
    name: 'selected-annotation',
    doc: '5.6 고치기와 지우기',
    steps: async (page, h) => {
      await h.open(1);
      await h.key('Meta+9');
      await h.key('R');
      await h.drag(0.25, 0.3, 0.7, 0.55);
      await h.key('V');
      await h.click(0.25, 0.42);
      await page.locator('.props-bar').waitFor();
    },
  },
  {
    name: 'close-confirm',
    doc: '7.2 저장하지 않고 닫으려 할 때',
    steps: async (page, h) => {
      await h.open(1);
      await h.key('Meta+9');
      await h.key('R');
      await h.drag(0.25, 0.3, 0.7, 0.55);
      await h.key('Escape');
      await h.key('Escape');
      await h.key('Meta+W');
      await page.locator(DIALOG).waitFor();
    },
    clip: [DIALOG],
    pad: 24,
  },
  {
    name: 'page-overview',
    doc: '6.1 쪽 개요',
    steps: async (page, h) => {
      await h.open(1);
      await h.key('Meta+Shift+O');
      await page.getByRole('button', { name: '개요 닫기' }).waitFor();
      await page.waitForTimeout(1200);
    },
  },
  {
    name: 'page-edit',
    doc: '6.2 쪽 편집',
    steps: async (page, h) => {
      await h.open(1);
      await h.key('Meta+Shift+O');
      await page.getByRole('button', { name: '개요 닫기' }).waitFor();
      await page.waitForTimeout(1000);
      const cells = page.locator('[data-source]');
      await cells.nth(1).click({ modifiers: ['Meta'] });
      await h.key(']');
      await cells.nth(1).click({ modifiers: ['Meta'] });
      await cells.nth(3).click({ modifiers: ['Meta'] });
      await h.key('Delete');
      await cells.nth(3).click({ modifiers: ['Meta'] });
      await cells.nth(5).click({ modifiers: ['Meta'] });
      await page.waitForTimeout(500);
    },
  },
  {
    name: 'split-dialog',
    doc: '6.3 나누기',
    steps: async (page, h) => {
      await h.open(1);
      await h.more('쪽 관리', '나누기…');
      await page.locator(DIALOG).waitFor();
      await page.getByPlaceholder('예: 1-10, 15, 20-25').fill('1-10, 15, 20-25');
    },
    clip: [DIALOG],
    pad: 24,
  },
  {
    name: 'merge-dialog',
    doc: '6.4 합치기',
    steps: async (page, h) => {
      await h.open(1);
      await h.more('쪽 관리', '합치기…');
      await page.locator(DIALOG).waitFor();
      for (let count = 0; count < 2; count += 1) {
        await page.getByRole('button', { name: '파일 추가…' }).click();
        await page.waitForTimeout(300);
      }
    },
    clip: [DIALOG],
    pad: 24,
  },
  {
    name: 'book-page-dialog',
    doc: '6.6 책 쪽 번호 맞추기',
    steps: async (page, h) => {
      await h.open(1);
      await h.goto(17);
      await page.locator('button[aria-label^="보기 방식"]').click();
      await page.locator(MENU).getByText('책 쪽 번호 맞추기…').click();
      await page.locator(DIALOG).waitFor();
      await page.locator(`${DIALOG} input`).first().fill('1');
    },
    clip: [DIALOG],
    pad: 24,
  },
  ...['보기', '화면', '주석', '저장 공간', '업데이트'].map((tab, index) => ({
    name: `settings-${['view', 'appearance', 'annotation', 'storage', 'update'][index]}`,
    doc: `9.${index + 1} 설정 · ${tab}`,
    steps: async (page, h) => {
      await h.open(1);
      await h.key('Meta+,');
      await page.locator(DIALOG).waitFor();
      await page.locator(`${DIALOG} [role="tab"]`, { hasText: tab }).first().click();
      await page.waitForTimeout(500);
    },
    clip: [DIALOG],
    pad: 24,
  })),
  {
    name: 'shortcut-help',
    doc: '10 단축키',
    steps: async (page, h) => {
      await h.open(1);
      await h.key('F1');
      await page.locator(DIALOG).waitFor();
    },
    clip: [DIALOG],
    pad: 24,
  },
  {
    name: 'open-error',
    doc: '11.1 문서가 열리지 않을 때',
    steps: async (page, h) => {
      await h.open(1);
      await page.evaluate(async () => {
        const { useDocsStore } = await import('/src/store/index.ts');
        await useDocsStore.getState().openPath('/mock/mock-error-password-required.pdf');
      });
      await page.locator('.notices').getByText('열 수 없습니다').first().waitFor();
    },
    clip: ['.notices'],
    pad: 16,
  },
];

/** 그림 하나에서 쓰는 조작 묶음을 만듭니다. */
function helpers(page) {
  /** 이름(aria-label)이 정확히 같은 단추입니다. */
  const button = (name) => page.getByRole('button', { name, exact: true }).first();
  /** 글자 단축키를 문서에 보냅니다. 앞서 누른 단추에 남은 포커스를 문서로 돌립니다. */
  const key = async (combo) => {
    await page.keyboard.press(combo);
    await page.waitForTimeout(250);
  };
  /** 기본 화면의 첫 쪽 상자입니다. 비율 좌표의 기준으로 씁니다. */
  const pageBox = async () => {
    const box = await page.evaluate((selector) => {
      const area = document.querySelector('main.document-area');
      const nodes = [...document.querySelectorAll(selector)];
      const view = area.getBoundingClientRect();
      const visible = nodes
        .map((node) => node.getBoundingClientRect())
        .filter((rect) => rect.width > 100 && rect.bottom > view.top + 40 && rect.top < view.bottom - 40);
      const rect = visible[0];
      if (!rect) return null;
      const top = Math.max(rect.top, view.top);
      const bottom = Math.min(rect.bottom, view.bottom);
      return { x: rect.left, y: top, width: rect.width, height: bottom - top };
    }, PAGE);
    if (!box) throw new Error('보이는 쪽을 찾지 못했습니다');
    return box;
  };
  /** 쪽 안의 비율 좌표를 화면 좌표로 바꿉니다. */
  const at = async (fx, fy) => {
    const box = await pageBox();
    return { x: box.x + box.width * fx, y: box.y + box.height * fy };
  };
  return {
    button,
    key,
    /** 목 문서를 count 개 엽니다. 첫 문서는 시작 화면의 단추로, 나머지는 단축키로 엽니다. */
    async open(count) {
      await page.getByRole('button', { name: /PDF 열기/ }).click();
      await page.locator(PROGRESS).waitFor();
      for (let index = 1; index < count; index += 1) {
        await page.keyboard.press('Meta+O');
        await page.waitForTimeout(700);
      }
      await page.waitForTimeout(1200);
    },
    /** 사이드바 패널을 고릅니다. */
    async panel(name) {
      await page.locator(`${SIDEBAR} [role="tab"][aria-label="${name}"], ${SIDEBAR} [role="tab"]:has-text("${name}")`).first().click();
      await page.waitForTimeout(500);
    },
    /** 쪽 번호 칸으로 그 쪽에 갑니다. */
    async goto(pageNumber) {
      await page.keyboard.press('Meta+G');
      await page.keyboard.press('Meta+A');
      await page.keyboard.type(String(pageNumber));
      await page.keyboard.press('Enter');
      await page.waitForTimeout(700);
    },
    /** 지금 쪽에 책갈피를 달고 이름을 붙입니다. */
    async bookmark(name) {
      await page.keyboard.press('Meta+D');
      await page.getByLabel('책갈피 이름').waitFor();
      await page.keyboard.type(name);
      await page.keyboard.press('Enter');
      await page.waitForTimeout(400);
    },
    /** 더보기 메뉴에서 항목을 차례로 고릅니다. */
    async more(...labels) {
      await button('더보기').click();
      for (const label of labels) {
        await page.locator(MENU).getByText(label, { exact: true }).last().click();
        await page.waitForTimeout(300);
      }
    },
    /** 쪽 안의 한 점을 누릅니다. */
    async click(fx, fy) {
      const point = await at(fx, fy);
      await page.mouse.click(point.x, point.y);
      await page.waitForTimeout(300);
    },
    /** 쪽 안의 두 점 사이를 끕니다. */
    async drag(fx1, fy1, fx2, fy2, options = {}) {
      const from = await at(fx1, fy1);
      const to = await at(fx2, fy2);
      if (options.alt) await page.keyboard.down('Alt');
      await page.mouse.move(from.x, from.y);
      await page.mouse.down();
      await page.mouse.move((from.x + to.x) / 2, (from.y + to.y) / 2, { steps: 6 });
      await page.mouse.move(to.x, to.y, { steps: 6 });
      await page.mouse.up();
      if (options.alt) await page.keyboard.up('Alt');
      await page.waitForTimeout(350);
    },
    /** 종류가 다른 주석 몇 개를 첫 쪽에 만듭니다. */
    async annotate() {
      await this.key('H');
      await this.drag(0.15, 0.22, 0.8, 0.22);
      await this.key('R');
      await this.drag(0.15, 0.32, 0.5, 0.45);
      await this.key('A');
      await this.drag(0.6, 0.45, 0.82, 0.34);
      await this.key('T');
      await this.click(0.55, 0.55);
      await page.keyboard.type('표와 함께 볼 것');
      await page.keyboard.press('Escape');
      await page.waitForTimeout(300);
      await this.key('N');
      await this.click(0.88, 0.2);
      await page.keyboard.type('다음 회의 전에 다시 확인');
      await page.keyboard.press('Escape');
      await page.waitForTimeout(300);
      await this.key('Escape');
      await this.key('Escape');
    },
  };
}

/** 번호 표식을 페이지 위 fixed 레이어에 그립니다. 대상이 없으면 오류를 냅니다. */
async function drawMarkers(page, markers) {
  const missing = await page.evaluate((list) => {
    const layer = document.createElement('div');
    layer.id = '__manual_markers';
    layer.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647';
    const absent = [];
    for (const marker of list) {
      const target = document.querySelector(marker.target);
      if (!target) {
        absent.push(marker.target);
        continue;
      }
      const rect = target.getBoundingClientRect();
      const at = marker.at ?? 'tl';
      const x = (at.includes('r') ? rect.right : at === 'c' ? rect.left + rect.width / 2 : rect.left) + (marker.dx ?? 0);
      const y = (at.includes('b') ? rect.bottom : at === 'c' ? rect.top + rect.height / 2 : rect.top) + (marker.dy ?? 0);
      const dot = document.createElement('div');
      dot.textContent = String(marker.n);
      dot.style.cssText = `position:absolute;left:${x - 13}px;top:${y - 13}px;width:26px;height:26px;border-radius:13px;background:#e03131;color:#fff;font:700 15px/26px -apple-system,sans-serif;text-align:center;box-shadow:0 0 0 2px #fff,0 2px 6px rgba(0,0,0,.35)`;
      layer.append(dot);
    }
    document.body.append(layer);
    return absent;
  }, markers);
  if (missing.length > 0) throw new Error(`표식 대상 없음: ${missing.join(', ')}`);
}

/** 선택자들이 가리키는 요소를 모두 덮는 사각형을 돌려줍니다. */
async function clipOf(page, selectors, pad, maxHeight = Infinity) {
  const box = await page.evaluate((list) => {
    const rects = list.flatMap((selector) => [...document.querySelectorAll(selector)].map((node) => node.getBoundingClientRect()));
    const shown = rects.filter((rect) => rect.width > 0 && rect.height > 0);
    if (shown.length === 0) return null;
    const left = Math.min(...shown.map((rect) => rect.left));
    const top = Math.min(...shown.map((rect) => rect.top));
    return { left, top, right: Math.max(...shown.map((rect) => rect.right)), bottom: Math.max(...shown.map((rect) => rect.bottom)) };
  }, selectors);
  if (!box) throw new Error(`자를 대상 없음: ${selectors.join(', ')}`);
  const x = Math.max(0, box.left - pad);
  const y = Math.max(0, box.top - pad);
  return {
    x,
    y,
    width: Math.min(VIEW.width, box.right + pad) - x,
    height: Math.min(Math.min(VIEW.height, box.bottom + pad) - y, maxHeight),
  };
}

/** 그림 하나를 새 컨텍스트에서 찍습니다. */
async function shoot(browser, url, shot) {
  const context = await browser.newContext({ viewport: VIEW, deviceScaleFactor: 2, locale: 'ko-KR', colorScheme: 'light' });
  try {
    const page = await context.newPage();
    await page.goto(url);
    await page.getByRole('button', { name: /PDF 열기/ }).waitFor();
    await shot.steps(page, helpers(page));
    // 단추 위에 남은 포인터가 hover·툴팁으로 찍히지 않게 메뉴를 펼친 그림이 아니면 빈 곳으로 옮깁니다.
    if (!shot.clip?.includes(MENU)) await page.mouse.move(VIEW.width - 2, VIEW.height / 2);
    await page.waitForTimeout(400);
    if (shot.markers) await drawMarkers(page, shot.markers);
    const file = path.join(OUT_DIR, `${shot.name}.png`);
    const clip = shot.clip ? await clipOf(page, shot.clip, shot.pad ?? 0, shot.maxHeight) : undefined;
    await page.screenshot({ path: file, ...(clip ? { clip } : {}) });
    return file;
  } finally {
    await context.close();
  }
}

/** playwright-core 를 찾습니다. 저장소 의존성이 아니므로 환경 변수를 먼저 봅니다. */
function loadPlaywright() {
  const require = createRequire(import.meta.url);
  for (const candidate of [process.env.PLAYWRIGHT_CORE, 'playwright-core', 'playwright']) {
    if (!candidate) continue;
    try {
      return require(candidate);
    } catch {
      // 다음 후보를 봅니다.
    }
  }
  throw new Error('playwright-core 를 찾지 못했습니다. PLAYWRIGHT_CORE 에 그 폴더를 지정하세요(파일 맨 위 설명).');
}

/** 목 서버를 띄우고 주소와 끄는 함수를 돌려줍니다. */
async function startMockServer() {
  const child = spawn(process.execPath, [path.join(ROOT, 'scripts/dev.mjs'), '--web'], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
  const url = await new Promise((resolve, reject) => {
    let output = '';
    const onData = (chunk) => {
      output += chunk;
      const found = /http:\/\/127\.0\.0\.1:\d+/.exec(output);
      if (found) resolve(found[0]);
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.once('exit', (code) => reject(new Error(`목 서버가 끝났습니다(${code}). 이미 개발 실행이 떠 있으면 --url 로 그 주소를 주세요.\n${output}`)));
  });
  return { url, stop: () => child.kill('SIGTERM') };
}

/** 인자를 읽어 그림을 찍고 실패 목록을 출력합니다. */
async function main(args) {
  if (args.includes('--list')) {
    for (const shot of SHOTS) console.log(`${shot.name}\t${shot.doc}`);
    return 0;
  }
  const urlIndex = args.indexOf('--url');
  const givenUrl = urlIndex >= 0 ? args[urlIndex + 1] : undefined;
  const names = args.filter((arg, index) => !arg.startsWith('--') && (urlIndex < 0 || index !== urlIndex + 1));
  const unknown = names.filter((name) => !SHOTS.some((shot) => shot.name === name));
  if (unknown.length > 0) throw new Error(`없는 그림 이름: ${unknown.join(', ')}`);
  const shots = names.length > 0 ? SHOTS.filter((shot) => names.includes(shot.name)) : SHOTS;

  const { webkit } = loadPlaywright();
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const server = givenUrl ? { url: givenUrl, stop: () => {} } : await startMockServer();
  const browser = await webkit.launch();
  const failures = [];
  try {
    for (const shot of shots) {
      try {
        const file = await shoot(browser, server.url, shot);
        console.log(`ok    ${shot.name}  (${Math.round(fs.statSync(file).size / 1024)}KB)`);
      } catch (error) {
        failures.push({ name: shot.name, error: String(error.message ?? error).split('\n')[0] });
        console.log(`FAIL  ${shot.name}`);
      }
    }
  } finally {
    await browser.close();
    server.stop();
  }
  for (const failure of failures) console.log(`- ${failure.name}: ${failure.error}`);
  console.log(`${shots.length - failures.length}/${shots.length} 장`);
  return failures.length > 0 ? 1 : 0;
}

process.exitCode = await main(process.argv.slice(2));
