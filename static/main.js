/**
 * 한글문서 뷰어 — 순수 인앱 뷰어 (@rhwp/core v0.9.2 WASM)
 *
 * UI 구조:
 * - 상단 도킹바: 열린 파일 제목 + 소속 논문 / 목록 토글 + 애드온 정보·설정
 * - 중앙 캔버스: 지연 SVG 렌더링(IntersectionObserver) + 화이트리스트 SVG 정화 + 투명 텍스트 선택 레이어
 *   + 문서 내 검색 하이라이트 오버레이 + 암호화 문서 비밀번호 입력 + 하단 반투명 플로팅 제어 바
 * - 우측 인스펙터: 로컬 한글 파일 열기 + 서재 한글 첨부문서 검색/목록 (선택 논문 우선 표시)
 * - 본체 연동: 논문·컬렉션 상세의 HWP, HWPX, HML 첨부카드 열기 클릭 시 인앱 뷰어로 직행
 * - 설정 패널: 기기별 localStorage 저장 (기본 확대 배율, 글꼴 표시, 문서 용지 색감, 목록 자동 닫기, 하단 제어 바)
 */
Paperdana.addons.define('rhwp_viewer', (api) => {
  'use strict';

  const esc = api.esc;
  const BASE_PAGE_WIDTH = 794; // A4 96dpi 기준 폭(px)
  const DEFAULT_A4_RATIO = 1123 / 794;
  const DEFAULT_APP_TITLE = '한글문서 뷰어';
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const XLINK_NS = 'http://www.w3.org/1999/xlink';
  const PREFS_STORAGE_KEY = 'pd_addon_rhwp_viewer_prefs_v1';

  // 로드된 main.js의 버전 쿼리(?v=...)를 상속해 WASM/JS 캐시 정합성 유지
  function resolveAddonAssetUrls() {
    let verQuery = '';
    try {
      const scripts = document.querySelectorAll('script[src*="/static/addons/rhwp_viewer/main.js"]');
      const last = scripts.length ? scripts[scripts.length - 1] : null;
      if (last && last.src) {
        const u = new URL(last.src, window.location.origin);
        const v = u.searchParams.get('v');
        if (v) verQuery = `?v=${encodeURIComponent(v)}`;
      }
    } catch (_) {}
    return {
      js: `/static/addons/rhwp_viewer/rhwp.js${verQuery}`,
      wasm: `/static/addons/rhwp_viewer/rhwp_bg.wasm${verQuery}`,
    };
  }

  const ASSET_URLS = resolveAddonAssetUrls();

  // 코어 Lucide 번들에 없는 Printer 아이콘 (Lucide v1.55.0 공식 좌표 자립 포함)
  const PRINTER_ICON_14 = '<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"/><path d="M6 9V3a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v6"/><rect x="6" y="14" width="12" height="8" rx="1"/></svg>';

  let wasmMod = null;
  let wasmInitPromise = null;

  // 인스펙터 참조
  let inspHost = null;
  let inspPanel = null;

  // 옵저버 & 리스너 & 비동기 요청 가드
  let pageObserver = null;
  let viewportResizeObserver = null;
  let resizeFitTimer = 0;
  let scrollRaf = 0;
  let keyListenerBound = false;
  let prefsLoaded = false;
  let activePrintFrame = null;
  let printCleanupTimer = 0;
  let docLoadSeq = 0;
  let activeFetchAbort = null;

  // 기기별 표시 설정 (localStorage 저장)
  const prefs = {
    default_zoom: '1',          // 'fit' | '0.8' | '1' | '1.25' | '1.5'
    font_mode: 'original',      // 'original' (원본 우선, 미설치 시 내장 대체) | 'bundled' (내장 명조·고딕 통일)
    paper_tone: 'white',        // 'white' | 'warm' | 'dark'
    auto_close_inspector: false,
    show_bottom_controls: true, // 하단 제어 바 표시 여부
  };

  // 공통 상태
  const st = {
    pageCtx: null,
    pageActive: false,
    stageEl: null,
    attachments: [],
    loadingList: false,
    loadingDocName: '',
    filterQuery: '',
    filterExt: 'all',     // 'all' | 'hwpx' | 'hwp' | 'hml'
    sortBy: 'updated',    // 'updated' | 'name' | 'size'
    selectedPaperIds: new Set(),
    activeAttachmentKey: '',
    // 현재 열린 문서
    doc: null,
    docName: '',
    docSourceMeta: '',
    docPaperId: null,
    pageCount: 0,
    currentPage: 1,
    renderedPageIndices: new Set(),
    pageAspectRatios: new Map(),
    defaultPageRatio: DEFAULT_A4_RATIO,
    zoom: 1.0,
    fitWidthActive: false,
    // 비밀번호 입력 대기 문서
    pendingPasswordDoc: null, // { bytes, name, meta, paperId, attachmentKey, errorMsg }
    // 문서 내 키워드 검색 (Ctrl+F)
    findOpen: false,
    findQuery: '',
    pageTexts: [],        // 쪽별 본문 텍스트 캐시
    findMatches: [],      // [{ pageIdx, occInPage }]
    findIndex: -1,
    // 텍스트 추출 드로어
    textDrawerOpen: false,
    extractedText: '',
    // 인쇄 진행 중 여부
    printing: false,
    // 선택 리스너 해제
    unsubSel: null,
  };

  function pageAlive() {
    return !!(st.stageEl && st.stageEl.isConnected && st.pageCtx && typeof st.pageCtx.isAlive === 'function' && st.pageCtx.isAlive());
  }

  function isStageVisible() {
    if (!st.stageEl || !st.stageEl.isConnected) return false;
    if (st.stageEl.closest('[hidden]')) return false;
    return st.stageEl.offsetParent !== null;
  }

  function hasBlockingModal() {
    const modals = document.querySelectorAll('.modal-backdrop.active');
    for (const m of modals) {
      if (m.style.display !== 'none') return true;
    }
    return false;
  }

  function inspectorAlive() {
    return !!(inspHost && inspHost.isConnected && api.inspector.isOpen());
  }

  // ── 설정 로드·저장 (기기별 localStorage, 구 서버 설정 1회 폴백 마이그레이션) ─
  function readSettingRaw(values, key) {
    const v = values && values[key];
    return (v && typeof v === 'object' && 'value' in v) ? v.value : v;
  }

  function parseBool(raw, fallback) {
    if (raw === undefined || raw === null || raw === '') return fallback;
    if (typeof raw === 'boolean') return raw;
    return ['1', 'true', 'on', 'yes'].includes(String(raw).toLowerCase());
  }

  function applyPrefsMap(rawMap) {
    if (!rawMap || typeof rawMap !== 'object') return;
    const dz = String(readSettingRaw(rawMap, 'default_zoom') || '').trim();
    if (['fit', '0.8', '1', '1.25', '1.5'].includes(dz)) prefs.default_zoom = dz;
    const fm = String(readSettingRaw(rawMap, 'font_mode') || '').trim();
    if (['original', 'bundled'].includes(fm)) prefs.font_mode = fm;
    const pt = String(readSettingRaw(rawMap, 'paper_tone') || '').trim();
    if (['white', 'warm', 'dark'].includes(pt)) prefs.paper_tone = pt;
    const rawAuto = readSettingRaw(rawMap, 'auto_close_inspector');
    if (rawAuto !== undefined) prefs.auto_close_inspector = parseBool(rawAuto, false);
    const rawBottom = readSettingRaw(rawMap, 'show_bottom_controls');
    const rawLegacy = readSettingRaw(rawMap, 'show_page_badge');
    if (rawBottom !== undefined || rawLegacy !== undefined) {
      prefs.show_bottom_controls = parseBool(rawBottom !== undefined ? rawBottom : rawLegacy, true);
    }
  }

  function readLocalPrefs() {
    try {
      const raw = localStorage.getItem(PREFS_STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      return (parsed && typeof parsed === 'object') ? parsed : null;
    } catch (_) {
      return null;
    }
  }

  function writeLocalPrefs() {
    try {
      localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify({
        default_zoom: prefs.default_zoom,
        font_mode: prefs.font_mode,
        paper_tone: prefs.paper_tone,
        auto_close_inspector: prefs.auto_close_inspector,
        show_bottom_controls: prefs.show_bottom_controls,
      }));
      return true;
    } catch (_) {
      return false;
    }
  }

  async function loadPrefs(force) {
    if (prefsLoaded && !force) return prefs;
    const local = readLocalPrefs();
    if (local) {
      applyPrefsMap(local);
      prefsLoaded = true;
    } else {
      // 기존 서버 설정에 값이 남아 있으면 최초 1회 읽어 localStorage로 이관
      try {
        const legacyValues = await api.settings.get();
        if (legacyValues && Object.keys(legacyValues).length > 0) {
          applyPrefsMap(legacyValues);
          writeLocalPrefs();
        }
      } catch (_) {}
      prefsLoaded = true;
    }
    applyStageAppearance();
    return prefs;
  }

  function applyStageAppearance() {
    if (!st.stageEl) return;
    st.stageEl.classList.toggle('is-tone-warm', prefs.paper_tone === 'warm');
    st.stageEl.classList.toggle('is-tone-dark', prefs.paper_tone === 'dark');
    const bar = st.stageEl.querySelector('[data-rhwp-float-bar]');
    if (bar) {
      bar.hidden = !st.doc || !prefs.show_bottom_controls;
    }
  }

  function applyDefaultZoomToCurrentDoc() {
    if (!st.doc) return;
    if (prefs.default_zoom === 'fit') {
      fitToWidth();
    } else {
      st.fitWidthActive = false;
      const z = parseFloat(prefs.default_zoom);
      if (Number.isFinite(z) && z >= 0.5 && z <= 2.0) {
        applyZoom(z);
      }
    }
  }

  // ── 상단 도킹바 파일 제목 동기화 ───────────────────────────────────────────
  function syncTopBarTitle() {
    if (!st.pageCtx || !st.pageCtx.toolbarEl) return;
    const fabar = st.pageCtx.toolbarEl.closest('.addon-page-fabar');
    if (!fabar) return;
    const nameEl = fabar.querySelector('.addon-page-bar-name');
    if (!nameEl) return;
    const label = (st.doc && st.docName)
      ? st.docName
      : (st.loadingDocName
        ? st.loadingDocName
        : (st.pendingPasswordDoc && st.pendingPasswordDoc.name ? st.pendingPasswordDoc.name : DEFAULT_APP_TITLE));
    nameEl.textContent = label;
    nameEl.removeAttribute('data-tooltip');
    nameEl.removeAttribute('title');
  }

  // ── 선택·옵저버·키보드 수명 주기 ───────────────────────────────────────────
  function syncSelectedPapers(ids) {
    const arr = Array.isArray(ids) ? ids : (api.selection.paperIds() || []);
    st.selectedPaperIds = new Set(arr.map((x) => Number(x)).filter(Number.isFinite));
  }

  function ensureSelectionListener() {
    if (st.unsubSel) return;
    syncSelectedPapers();
    st.unsubSel = api.selection.onChange((snap) => {
      syncSelectedPapers(snap && snap.paperIds ? snap.paperIds : []);
      renderInspectorList();
    });
  }

  function cleanupSelectionListenerIfIdle() {
    if (!inspectorAlive() && !pageAlive() && st.unsubSel) {
      try { st.unsubSel(); } catch (_) {}
      st.unsubSel = null;
    }
  }

  function disconnectPageObserver() {
    if (pageObserver) {
      try { pageObserver.disconnect(); } catch (_) {}
      pageObserver = null;
    }
    if (scrollRaf) {
      cancelAnimationFrame(scrollRaf);
      scrollRaf = 0;
    }
  }

  function disconnectViewportResizeObserver() {
    if (resizeFitTimer) {
      clearTimeout(resizeFitTimer);
      resizeFitTimer = 0;
    }
    if (viewportResizeObserver) {
      try { viewportResizeObserver.disconnect(); } catch (_) {}
      viewportResizeObserver = null;
    }
  }

  function cleanupPrintFrame() {
    if (printCleanupTimer) {
      clearTimeout(printCleanupTimer);
      printCleanupTimer = 0;
    }
    if (activePrintFrame) {
      try { activePrintFrame.remove(); } catch (_) {}
      activePrintFrame = null;
    }
  }

  function abortPendingFetch() {
    if (activeFetchAbort) {
      try { activeFetchAbort.abort(); } catch (_) {}
      activeFetchAbort = null;
    }
  }

  function handleKeyDown(e) {
    if (!st.pageActive || !pageAlive() || !st.doc || !isStageVisible() || hasBlockingModal()) return;
    const keyLower = String(e.key || '').toLowerCase();

    // Ctrl+F / Cmd+F: 문서 내 검색
    if ((e.ctrlKey || e.metaKey) && !e.altKey && keyLower === 'f') {
      e.preventDefault();
      openFindBar();
      return;
    }

    // Ctrl+P / Cmd+P: 한글 문서 인쇄
    if ((e.ctrlKey || e.metaKey) && !e.altKey && keyLower === 'p') {
      e.preventDefault();
      printCurrentDocument();
      return;
    }

    const t = e.target;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) {
      return;
    }
    if (e.ctrlKey || e.metaKey) {
      if (e.key === '=' || e.key === '+') {
        e.preventDefault();
        st.fitWidthActive = false;
        applyZoom(st.zoom + 0.1);
      } else if (e.key === '-') {
        e.preventDefault();
        st.fitWidthActive = false;
        applyZoom(st.zoom - 0.1);
      } else if (e.key === '0') {
        e.preventDefault();
        st.fitWidthActive = false;
        applyZoom(1.0);
      }
      return;
    }
    if (e.altKey) return;
    if (e.key === 'Escape' && st.findOpen) {
      e.preventDefault();
      closeFindBar();
      return;
    }
    if (e.key === 'PageDown') {
      e.preventDefault();
      goToPage(st.currentPage + 1);
    } else if (e.key === 'PageUp') {
      e.preventDefault();
      goToPage(st.currentPage - 1);
    } else if (e.key === 'Home') {
      e.preventDefault();
      goToPage(1);
    } else if (e.key === 'End') {
      e.preventDefault();
      goToPage(st.pageCount);
    }
  }

  function ensureKeyListener() {
    if (keyListenerBound) return;
    document.addEventListener('keydown', handleKeyDown);
    keyListenerBound = true;
  }

  function removeKeyListener() {
    if (!keyListenerBound) return;
    document.removeEventListener('keydown', handleKeyDown);
    keyListenerBound = false;
  }

  // ── 웹폰트 워밍업 · 로컬 글꼴 감지 · rhwp setFontEnvironment 연동 ──────────
  const fontInstalledCache = new Map();
  let webFontsWarmed = false;
  let fontProbeCtx = null;

  const SANS_FONT_RE = /(돋움|굴림|고딕|맑은|나눔바른|스퀘어|에스코어|산스|본고딕|gothic|dotum|gulim|malgun|sans|arial|helvetica|calibri|segoe|pretendard|tahoma|verdana)/i;
  const MONO_FONT_RE = /(consolas|courier|monaco|menlo|d2coding|monospace|fixedsys)/i;

  function classifyBundledSubstitute(sourceName) {
    const s = String(sourceName || '').trim();
    if (!s) return 'Noto Serif KR';
    if (MONO_FONT_RE.test(s)) return 'Pretendard';
    if (SANS_FONT_RE.test(s)) return 'Pretendard';
    return 'Noto Serif KR';
  }

  function isFontInstalledLocally(family) {
    const name = String(family || '').trim();
    if (!name) return false;
    if (fontInstalledCache.has(name)) return fontInstalledCache.get(name);
    let installed = false;
    try {
      if (!fontProbeCtx) {
        const c = document.createElement('canvas');
        fontProbeCtx = c.getContext('2d');
      }
      if (fontProbeCtx) {
        const sample = '한글가나다라WMmw0123456789';
        const bases = ['monospace', 'serif', 'sans-serif'];
        for (const base of bases) {
          fontProbeCtx.font = `48px ${base}`;
          const baseW = fontProbeCtx.measureText(sample).width;
          fontProbeCtx.font = `48px "${name.replace(/"/g, '')}", ${base}`;
          const testW = fontProbeCtx.measureText(sample).width;
          if (Math.abs(testW - baseW) > 0.5) {
            installed = true;
            break;
          }
        }
      }
    } catch (_) {
      installed = false;
    }
    fontInstalledCache.set(name, installed);
    return installed;
  }

  async function ensureWebFontsReady() {
    if (webFontsWarmed) return;
    webFontsWarmed = true;
    if (!document.fonts || typeof document.fonts.load !== 'function') return;
    try {
      const loaders = Promise.allSettled([
        document.fonts.load('400 16px "Noto Serif KR"', '한글가나다ABC123'),
        document.fonts.load('700 16px "Noto Serif KR"', '한글가나다ABC123'),
        document.fonts.load('400 16px "Pretendard"', '한글가나다ABC123'),
        document.fonts.load('700 16px "Pretendard"', '한글가나다ABC123'),
        document.fonts.ready,
      ]);
      await Promise.race([
        loaders,
        new Promise((r) => setTimeout(r, 450)),
      ]);
    } catch (_) {}
  }

  function applyFontEnvironmentToDoc(doc) {
    if (!doc || typeof doc.setFontEnvironment !== 'function') return false;
    let plan = null;
    try {
      if (typeof doc.getDocumentFontSelectionPlan === 'function') {
        plan = JSON.parse(doc.getDocumentFontSelectionPlan());
      }
    } catch (_) {
      plan = null;
    }

    const embedded = new Set(
      (plan && Array.isArray(plan.embeddedFamilies) ? plan.embeddedFamilies : [])
        .map((x) => String(x || '').trim().toLowerCase())
    );
    const requests = (plan && Array.isArray(plan.requests)) ? plan.requests : [];
    const substitutions = {};

    for (const req of requests) {
      const source = String((req && req.source) || '').trim();
      if (!source || substitutions[source]) continue;
      if (embedded.has(source.toLowerCase())) continue;

      if (prefs.font_mode === 'bundled') {
        substitutions[source] = classifyBundledSubstitute(source);
      } else {
        // 원본 우선: primary 후보 중 하나라도 로컬 OS에 설치되어 있으면 원본 글꼴 유지,
        // 설치되지 않은 글꼴만 Paperdana 내장 OFL 폰트로 대체
        const candidates = [source].concat(Array.isArray(req.primary) ? req.primary : []);
        const hasLocal = candidates.some((fam) => isFontInstalledLocally(fam));
        if (!hasLocal) {
          substitutions[source] = classifyBundledSubstitute(source);
        }
      }
    }

    const subKeys = Object.keys(substitutions);
    try {
      if (subKeys.length === 0) {
        return !!doc.setFontEnvironment(null);
      }
      const env = {
        id: prefs.font_mode === 'bundled' ? 'paperdana-bundled-fonts' : 'paperdana-missing-fallback',
        substitutions,
        preserveSourceMetrics: false,
      };
      return !!doc.setFontEnvironment(JSON.stringify(env));
    } catch (_) {
      return false;
    }
  }

  async function refreshCurrentDocFontMode() {
    if (!st.doc) return;
    await ensureWebFontsReady();
    if (!st.doc) return;
    const prevPage = st.currentPage;
    const prevQuery = st.findOpen ? st.findQuery : '';
    applyFontEnvironmentToDoc(st.doc);
    st.pageCount = Number(st.doc.pageCount() || 0);
    st.currentPage = Math.max(1, Math.min(st.pageCount || 1, prevPage));
    st.pageTexts = [];
    st.renderedPageIndices.clear();
    st.pageAspectRatios.clear();
    renderPages();
    if (prevQuery) {
      runDocumentFind(prevQuery, false);
    }
  }

  // ── WASM 로더 ──────────────────────────────────────────────────────────────
  function ensureMeasureTextWidth() {
    if (typeof globalThis.measureTextWidth === 'function') return;
    let canvasCtx = null;
    let lastFont = '';
    globalThis.measureTextWidth = (font, text) => {
      if (!canvasCtx) {
        const c = document.createElement('canvas');
        canvasCtx = c.getContext('2d');
      }
      if (!canvasCtx) return String(text || '').length * 8;
      if (font !== lastFont) {
        canvasCtx.font = font;
        lastFont = font;
      }
      return canvasCtx.measureText(text).width;
    };
  }

  async function ensureWasm(opts) {
    if (wasmMod) return wasmMod;
    if (wasmInitPromise) return wasmInitPromise;
    const silent = !!(opts && opts.silent);
    if (!silent && pageAlive()) st.pageCtx.setBusy(true);
    wasmInitPromise = (async () => {
      ensureMeasureTextWidth();
      const mod = await import(ASSET_URLS.js);
      await mod.default({ module_or_path: ASSET_URLS.wasm });
      wasmMod = mod;
      return mod;
    })().catch((err) => {
      wasmInitPromise = null;
      throw err;
    }).finally(() => {
      if (!silent && pageAlive()) st.pageCtx.setBusy(false);
    });
    return wasmInitPromise;
  }

  function resetFindState() {
    st.findOpen = false;
    st.findQuery = '';
    st.pageTexts = [];
    st.findMatches = [];
    st.findIndex = -1;
    clearAllFindHighlights();
  }

  function freeCurrentDoc() {
    disconnectPageObserver();
    resetFindState();
    if (st.doc) {
      try { st.doc.free(); } catch (_) {}
      st.doc = null;
    }
    st.docName = '';
    st.docSourceMeta = '';
    st.docPaperId = null;
    st.activeAttachmentKey = '';
    st.pendingPasswordDoc = null;
    st.pageCount = 0;
    st.currentPage = 1;
    st.renderedPageIndices.clear();
    st.pageAspectRatios.clear();
    st.defaultPageRatio = DEFAULT_A4_RATIO;
    st.extractedText = '';
    st.textDrawerOpen = false;
  }

  function formatBytes(n) {
    const v = Number(n || 0);
    if (!Number.isFinite(v) || v <= 0) return '';
    if (v < 1024) return `${v} B`;
    if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`;
    return `${(v / (1024 * 1024)).toFixed(1)} MB`;
  }

  function formatShortDate(raw) {
    const s = String(raw || '').trim();
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
    if (!m) return '';
    const thisYear = String(new Date().getFullYear());
    return m[1] === thisYear ? `${m[2]}-${m[3]}` : `${m[1]}-${m[2]}-${m[3]}`;
  }

  async function ensureViewerTabOpen() {
    await api.page.open({});
    for (let i = 0; i < 25; i++) {
      if (pageAlive()) break;
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  async function fetchAttachments() {
    st.loadingList = true;
    renderInspectorList();
    try {
      const res = await api.fetch('/attachments');
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.detail || `HTTP ${res.status}`);
      st.attachments = Array.isArray(data.items) ? data.items : [];
      if (st.activeAttachmentKey) {
        const exists = st.attachments.some((it) => `${it.kind}:${it.id}` === st.activeAttachmentKey);
        if (!exists && !st.doc) st.activeAttachmentKey = '';
      }
    } catch (e) {
      st.attachments = [];
      api.toast(`연결 문서 목록을 읽지 못했습니다: ${e.message || e}`, 'error');
    } finally {
      st.loadingList = false;
      renderInspectorList();
    }
  }

  // ── 문서 내 키워드 검색 (Ctrl+F) 및 전용 오버레이 SVG 하이라이트 ─────────────
  function decodeRhwpTextResult(raw) {
    let text = String(raw || '');
    try {
      const parsed = JSON.parse(text);
      if (typeof parsed === 'string') text = parsed;
      else if (parsed && typeof parsed.text === 'string') text = parsed.text;
    } catch (_) {}
    return text;
  }

  function ensurePageTextsIndexed() {
    if (!st.doc || st.pageTexts.length === st.pageCount) return;
    const arr = [];
    for (let i = 0; i < st.pageCount; i++) {
      let t = '';
      try {
        t = decodeRhwpTextResult(st.doc.getPageText(i));
      } catch (_) {
        t = '';
      }
      arr.push(t);
    }
    st.pageTexts = arr;
  }

  function clearAllFindHighlights() {
    if (!st.stageEl) return;
    st.stageEl.querySelectorAll('.ax-rhwp-find-overlay').forEach((n) => n.remove());
  }

  function computeCharRangeBox(el, startIdx, endIdx) {
    // 가능하면 매치된 글자 구간만의 정밀 경계 박스 계산 (문장 전체 과다 하이라이트 방지)
    if (typeof el.getExtentOfChar === 'function' && typeof el.getNumberOfChars === 'function') {
      try {
        const totalChars = el.getNumberOfChars();
        const s = Math.max(0, startIdx);
        const e = Math.min(totalChars - 1, endIdx);
        if (totalChars > 0 && s <= e) {
          let minX = Infinity;
          let minY = Infinity;
          let maxX = -Infinity;
          let maxY = -Infinity;
          for (let i = s; i <= e; i++) {
            const ext = el.getExtentOfChar(i);
            if (!ext || (!Number.isFinite(ext.x) || !Number.isFinite(ext.y))) continue;
            if (ext.width <= 0 && ext.height <= 0) continue;
            minX = Math.min(minX, ext.x);
            minY = Math.min(minY, ext.y);
            maxX = Math.max(maxX, ext.x + ext.width);
            maxY = Math.max(maxY, ext.y + ext.height);
          }
          if (Number.isFinite(minX) && maxX > minX && maxY > minY) {
            return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
          }
        }
      } catch (_) {}
    }
    try {
      const bb = el.getBBox();
      if (bb && bb.width > 0 && bb.height > 0) return bb;
    } catch (_) {}
    return null;
  }

  function applyFindHighlightsToCard(card, pageIdx) {
    if (!card) return;
    card.querySelectorAll('.ax-rhwp-find-overlay').forEach((n) => n.remove());
    const svg = card.querySelector('svg.ax-rhwp-page-svg');
    if (!svg) return;

    const normQuery = String(st.findQuery || '').replace(/\s+/g, '').toLowerCase();
    if (!normQuery) return;

    const textEls = Array.from(svg.querySelectorAll('text'));
    if (!textEls.length) return;

    // 공백 제외 문자열과 코드유닛별 { el, charIdx } 1:1 매핑 (toLowerCase 길이 변화 방어)
    let flat = '';
    const charMap = [];
    for (const el of textEls) {
      const s = String(el.textContent || '');
      for (let i = 0; i < s.length; i++) {
        const ch = s[i];
        if (/\s/.test(ch)) continue;
        const lower = ch.toLowerCase();
        for (let u = 0; u < lower.length; u++) {
          flat += lower[u];
          charMap.push({ el, charIdx: i });
        }
      }
    }
    if (!flat) return;

    const hits = [];
    let pos = 0;
    while (pos <= flat.length - normQuery.length) {
      const hit = flat.indexOf(normQuery, pos);
      if (hit < 0) break;
      hits.push(hit);
      pos = hit + normQuery.length;
    }
    if (!hits.length) return;

    const activeMatch = (st.findIndex >= 0 && st.findIndex < st.findMatches.length)
      ? st.findMatches[st.findIndex]
      : null;
    const activeOccInPage = (activeMatch && activeMatch.pageIdx === pageIdx)
      ? Math.min(activeMatch.occInPage, hits.length - 1)
      : -1;

    const vb = svg.getAttribute('viewBox') || `0 0 ${BASE_PAGE_WIDTH} ${Math.round(BASE_PAGE_WIDTH * DEFAULT_A4_RATIO)}`;
    const overlay = document.createElementNS(SVG_NS, 'svg');
    overlay.setAttribute('class', 'ax-rhwp-find-overlay');
    overlay.setAttribute('viewBox', vb);
    overlay.setAttribute('preserveAspectRatio', svg.getAttribute('preserveAspectRatio') || 'xMidYMid meet');
    overlay.setAttribute('aria-hidden', 'true');

    hits.forEach((hit, occ) => {
      const isCurrent = occ === activeOccInPage;
      // 같은 <text> 요소 내 연속 글자 인덱스 범위를 묶어 정밀 박스 계산
      const elRanges = [];
      for (let k = hit; k < hit + normQuery.length; k++) {
        const entry = charMap[k];
        if (!entry) continue;
        const prev = elRanges[elRanges.length - 1];
        if (prev && prev.el === entry.el) {
          prev.endIdx = Math.max(prev.endIdx, entry.charIdx);
        } else {
          elRanges.push({ el: entry.el, startIdx: entry.charIdx, endIdx: entry.charIdx });
        }
      }

      const boxes = [];
      for (const r of elRanges) {
        const bb = computeCharRangeBox(r.el, r.startIdx, r.endIdx);
        if (!bb || bb.width <= 0 || bb.height <= 0) continue;
        const last = boxes[boxes.length - 1];
        if (last && Math.abs((bb.y + bb.height * 0.5) - (last.y + last.h * 0.5)) <= Math.max(4, last.h * 0.55) && bb.x >= last.x - 4) {
          const right = Math.max(last.x + last.w, bb.x + bb.width);
          const top = Math.min(last.y, bb.y);
          const bottom = Math.max(last.y + last.h, bb.y + bb.height);
          last.x = Math.min(last.x, bb.x);
          last.y = top;
          last.w = right - last.x;
          last.h = bottom - top;
        } else {
          boxes.push({ x: bb.x, y: bb.y, w: bb.width, h: bb.height });
        }
      }

      boxes.forEach((b, bIdx) => {
        const rect = document.createElementNS(SVG_NS, 'rect');
        rect.setAttribute('x', String(b.x - 1));
        rect.setAttribute('y', String(b.y - 1));
        rect.setAttribute('width', String(b.w + 2));
        rect.setAttribute('height', String(b.h + 2));
        rect.setAttribute('rx', '2');
        rect.setAttribute('class', isCurrent ? 'ax-rhwp-find-hl is-current' : 'ax-rhwp-find-hl');
        if (isCurrent && bIdx === 0) rect.setAttribute('data-rhwp-current-hl', '1');
        overlay.appendChild(rect);
      });
    });

    if (overlay.childNodes.length > 0) {
      card.appendChild(overlay);
    }
  }

  function refreshVisibleFindHighlights() {
    if (!st.stageEl) return;
    st.stageEl.querySelectorAll('.ax-rhwp-page-card.is-rendered').forEach((card) => {
      const idx = parseInt(card.dataset.pageIdx || '-1', 10);
      if (idx >= 0) applyFindHighlightsToCard(card, idx);
    });
  }

  function updateFindBarStatus() {
    if (!st.stageEl) return;
    const bar = st.stageEl.querySelector('[data-rhwp-find-bar]');
    if (!bar || bar.hidden) return;
    const countEl = bar.querySelector('[data-rhwp-find-count]');
    const prevBtn = bar.querySelector('[data-rhwp-find-prev]');
    const nextBtn = bar.querySelector('[data-rhwp-find-next]');
    const total = st.findMatches.length;
    if (countEl) {
      if (!st.findQuery.trim()) countEl.textContent = '';
      else if (total === 0) countEl.textContent = '0건';
      else countEl.textContent = `${st.findIndex + 1} / ${total}`;
      countEl.classList.toggle('is-empty', !!st.findQuery.trim() && total === 0);
    }
    if (prevBtn) prevBtn.disabled = total === 0;
    if (nextBtn) nextBtn.disabled = total === 0;
  }

  function goToFindMatch(nextIndex) {
    const total = st.findMatches.length;
    if (!total || !st.stageEl) {
      st.findIndex = -1;
      refreshVisibleFindHighlights();
      updateFindBarStatus();
      return;
    }
    st.findIndex = ((nextIndex % total) + total) % total;
    const m = st.findMatches[st.findIndex];
    const card = st.stageEl.querySelector(`.ax-rhwp-page-card[data-page-idx="${m.pageIdx}"]`);
    if (card) {
      st.currentPage = m.pageIdx + 1;
      renderSinglePage(card, m.pageIdx);
      refreshVisibleFindHighlights();
      const hl = card.querySelector('[data-rhwp-current-hl]');
      if (hl && typeof hl.scrollIntoView === 'function') {
        hl.scrollIntoView({ behavior: 'smooth', block: 'center' });
      } else {
        card.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
      updateFloatingBarState();
    }
    updateFindBarStatus();
  }

  function runDocumentFind(query, jumpToFirst) {
    st.findQuery = String(query || '');
    st.findMatches = [];
    st.findIndex = -1;

    const normQuery = st.findQuery.replace(/\s+/g, '').toLowerCase();
    if (!normQuery || !st.doc) {
      clearAllFindHighlights();
      updateFindBarStatus();
      return;
    }

    ensurePageTextsIndexed();
    for (let p = 0; p < st.pageTexts.length; p++) {
      const flatPage = String(st.pageTexts[p] || '').replace(/\s+/g, '').toLowerCase();
      let pos = 0;
      let occ = 0;
      while (pos <= flatPage.length - normQuery.length) {
        const hit = flatPage.indexOf(normQuery, pos);
        if (hit < 0) break;
        st.findMatches.push({ pageIdx: p, occInPage: occ });
        occ++;
        pos = hit + normQuery.length;
      }
    }

    if (st.findMatches.length > 0) {
      let startIdx = st.findMatches.findIndex((m) => m.pageIdx >= st.currentPage - 1);
      if (startIdx < 0) startIdx = 0;
      if (jumpToFirst !== false) {
        goToFindMatch(startIdx);
      } else {
        st.findIndex = startIdx;
        refreshVisibleFindHighlights();
        updateFindBarStatus();
      }
    } else {
      clearAllFindHighlights();
      updateFindBarStatus();
    }
  }

  function renderFindBar() {
    if (!st.stageEl) return;
    const bar = st.stageEl.querySelector('[data-rhwp-find-bar]');
    if (!bar) return;

    if (!st.doc || !st.findOpen) {
      bar.hidden = true;
      bar.innerHTML = '';
      return;
    }

    bar.hidden = false;
    bar.innerHTML = `
      <span class="ax-rhwp-find-ico" aria-hidden="true">${api.icon('search', 13)}</span>
      <input type="search" class="ax-rhwp-find-input" data-rhwp-find-input value="${esc(st.findQuery)}" placeholder="문서 내 검색" aria-label="문서 내 검색">
      <span class="ax-rhwp-find-count" data-rhwp-find-count></span>
      <button type="button" class="ax-rhwp-float-btn" data-rhwp-find-prev data-tooltip="이전 일치 (Shift+Enter)" aria-label="이전 일치">${api.icon('chevron-up', 14)}</button>
      <button type="button" class="ax-rhwp-float-btn" data-rhwp-find-next data-tooltip="다음 일치 (Enter)" aria-label="다음 일치">${api.icon('chevron-down', 14)}</button>
      <button type="button" class="ax-rhwp-float-btn" data-rhwp-find-close data-tooltip="닫기 (Esc)" aria-label="검색 닫기">${api.icon('x', 14)}</button>
    `;

    const input = bar.querySelector('[data-rhwp-find-input]');
    let debounceTimer = 0;
    if (input) {
      input.addEventListener('input', (e) => {
        const val = e.target.value;
        clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => runDocumentFind(val, true), 120);
      });
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          clearTimeout(debounceTimer);
          if (input.value !== st.findQuery) {
            runDocumentFind(input.value, true);
          } else if (st.findMatches.length > 0) {
            goToFindMatch(st.findIndex + (e.shiftKey ? -1 : 1));
          }
        } else if (e.key === 'Escape') {
          e.preventDefault();
          closeFindBar();
        }
      });
    }
    bar.querySelector('[data-rhwp-find-prev]')?.addEventListener('click', () => goToFindMatch(st.findIndex - 1));
    bar.querySelector('[data-rhwp-find-next]')?.addEventListener('click', () => goToFindMatch(st.findIndex + 1));
    bar.querySelector('[data-rhwp-find-close]')?.addEventListener('click', closeFindBar);
    updateFindBarStatus();
  }

  function openFindBar() {
    if (!st.doc || !st.stageEl) return;
    if (!st.findOpen) {
      st.findOpen = true;
      renderFindBar();
      updateFloatingBarState();
    }
    const input = st.stageEl.querySelector('[data-rhwp-find-input]');
    if (input) {
      input.focus();
      input.select();
    }
  }

  function closeFindBar() {
    if (!st.findOpen) return;
    st.findOpen = false;
    st.findMatches = [];
    st.findIndex = -1;
    clearAllFindHighlights();
    renderFindBar();
    updateFloatingBarState();
  }

  function toggleFindBar() {
    if (st.findOpen) closeFindBar();
    else openFindBar();
  }

  // ── 인쇄 / PDF 저장 (숨김 iframe 분할 렌더링, Strict CSP 호환) ──────────────
  async function printCurrentDocument() {
    if (!st.doc || st.printing || st.pageCount <= 0) return;
    const printDocRef = st.doc;
    const totalPages = st.pageCount;
    st.printing = true;
    if (pageAlive()) st.pageCtx.setBusy(true);
    try {
      cleanupPrintFrame();
      await new Promise((r) => setTimeout(r, 20));
      if (st.doc !== printDocRef || !pageAlive()) return;

      const iframe = document.createElement('iframe');
      iframe.setAttribute('aria-hidden', 'true');
      iframe.style.position = 'fixed';
      iframe.style.left = '-10000px';
      iframe.style.top = '0';
      iframe.style.width = '0';
      iframe.style.height = '0';
      iframe.style.border = '0';
      document.body.appendChild(iframe);
      activePrintFrame = iframe;

      const pDoc = iframe.contentDocument;
      const pWin = iframe.contentWindow;
      if (!pDoc || !pWin) throw new Error('인쇄 프레임을 초기화할 수 없습니다.');

      pDoc.open();
      pDoc.write('<!DOCTYPE html><html lang="ko"><head><meta charset="utf-8"><title></title><link rel="stylesheet" href="/static/css/fonts.css"></head><body></body></html>');
      pDoc.close();
      pDoc.title = (st.docName || 'document').replace(/\.(hwp|hwpx|hml)$/i, '');

      const styleEl = pDoc.createElement('style');
      styleEl.textContent = [
        '@page { margin: 0; }',
        'html, body { margin: 0; padding: 0; background: #ffffff; }',
        '.pd-print-page { page-break-after: always; break-after: page; width: 100%; display: flex; justify-content: center; align-items: flex-start; }',
        '.pd-print-page:last-child { page-break-after: auto; break-after: auto; }',
        '.pd-print-page svg { display: block; width: 100%; height: auto; }',
      ].join('\n');
      pDoc.head.appendChild(styleEl);

      // 대용량 문서 UI 프리즈 방지: 8쪽 단위로 이벤트 루프 양보
      const CHUNK = 8;
      for (let start = 0; start < totalPages; start += CHUNK) {
        if (st.doc !== printDocRef || activePrintFrame !== iframe) {
          cleanupPrintFrame();
          return;
        }
        const frag = pDoc.createDocumentFragment();
        const end = Math.min(totalPages, start + CHUNK);
        for (let i = start; i < end; i++) {
          const pageDiv = pDoc.createElement('div');
          pageDiv.className = 'pd-print-page';
          const svgStr = printDocRef.renderPageSvg(i);
          const svgEl = sanitizeSvgElement(svgStr, `rhwp-pr-${i}-`);
          if (svgEl) {
            pageDiv.appendChild(pDoc.importNode(svgEl, true));
          }
          frag.appendChild(pageDiv);
        }
        pDoc.body.appendChild(frag);
        if (end < totalPages) {
          await new Promise((r) => setTimeout(r, 0));
        }
      }

      if (st.doc !== printDocRef || activePrintFrame !== iframe) {
        cleanupPrintFrame();
        return;
      }

      if (pDoc.fonts && pDoc.fonts.ready) {
        await Promise.race([pDoc.fonts.ready, new Promise((r) => setTimeout(r, 400))]);
      }
      await new Promise((r) => setTimeout(r, 60));
      const cleanAfter = () => {
        if (printCleanupTimer) clearTimeout(printCleanupTimer);
        printCleanupTimer = setTimeout(() => {
          printCleanupTimer = 0;
          if (activePrintFrame === iframe) cleanupPrintFrame();
        }, 400);
      };
      pWin.addEventListener('afterprint', cleanAfter, { once: true });
      // 장시간 미리보기 창 유지 대비(10분 폴백; 탭 닫기·재인쇄 시에도 즉시 정리)
      printCleanupTimer = setTimeout(() => {
        printCleanupTimer = 0;
        if (activePrintFrame === iframe) cleanupPrintFrame();
      }, 600000);
      pWin.focus();
      pWin.print();
    } catch (e) {
      cleanupPrintFrame();
      api.toast(`인쇄 준비 실패: ${e && e.message ? e.message : e}`, 'error');
    } finally {
      st.printing = false;
      if (pageAlive()) st.pageCtx.setBusy(false);
    }
  }

  // ── 투명 HTML 텍스트 레이어 (PDF.js 방식: 빈 공간 드래그 점프 차단) ──────────
  function buildTextLayerForCard(card, svgEl) {
    if (!card || !svgEl) return;
    card.querySelectorAll('.ax-rhwp-text-layer').forEach((n) => n.remove());

    const textEls = Array.from(svgEl.querySelectorAll('text'));
    if (!textEls.length) return;

    const svgRect = svgEl.getBoundingClientRect();
    if (!svgRect || svgRect.width <= 10 || svgRect.height <= 10) return;

    let vbW = BASE_PAGE_WIDTH;
    const vb = svgEl.getAttribute('viewBox');
    if (vb) {
      const parts = vb.trim().split(/[\s,]+/).map(Number);
      if (parts.length === 4 && parts[2] > 0) vbW = parts[2];
    }

    const scale = svgRect.width / vbW;
    const pieces = [];
    for (const el of textEls) {
      const text = el.textContent || '';
      if (!text) continue;
      const r = el.getBoundingClientRect();
      if (!r || (r.width <= 0 && r.height <= 0)) continue;
      const fsAttr = parseFloat(el.getAttribute('font-size') || '13.33') || 13.33;
      const fsPx = fsAttr * scale;
      const fontFamily = el.getAttribute('font-family') || '';
      const fontWeight = el.getAttribute('font-weight') || '';
      pieces.push({
        left: r.left - svgRect.left,
        top: r.top - svgRect.top,
        right: r.right - svgRect.left,
        bottom: r.bottom - svgRect.top,
        width: r.width,
        height: r.height || fsPx,
        cy: ((r.top + r.bottom) * 0.5) - svgRect.top,
        fsAttr,
        fsPx,
        fontFamily,
        fontWeight,
        text,
      });
    }
    if (!pieces.length) return;

    // 같은 줄·같은 열의 글자들을 연속 문장 세그먼트로 병합
    const segments = [];
    for (const cur of pieces) {
      const prev = segments[segments.length - 1];
      let segSep = 'inline';
      if (prev) {
        const minH = Math.min(cur.height, prev.height);
        const minFs = Math.min(cur.fsPx, prev.fsPx);
        const sameLine = Math.abs(cur.cy - prev.cy) <= Math.max(3, minH * 0.55);
        const gap = cur.left - prev.right;
        const continuesForward = cur.left >= prev.right - minFs * 0.45;
        const sameColumn = gap <= minFs * 2.6;

        if (sameLine && continuesForward && sameColumn) {
          if (gap > Math.max(2.0, minFs * 0.18) && !/\s$/.test(prev.text) && !/^\s/.test(cur.text)) {
            prev.text += ' ' + cur.text;
          } else {
            prev.text += cur.text;
          }
          prev.right = Math.max(prev.right, cur.right);
          prev.top = Math.min(prev.top, cur.top);
          prev.bottom = Math.max(prev.bottom, cur.bottom);
          prev.height = prev.bottom - prev.top;
          prev.cy = (prev.top + prev.bottom) * 0.5;
          continue;
        }
        if (!sameLine) {
          segSep = (cur.cy - prev.cy > Math.max(cur.fsPx, prev.fsPx) * 2.25) ? 'para' : 'line';
        } else if (gap > minFs * 2.6) {
          segSep = 'col';
        } else {
          segSep = 'inline';
        }
      }
      segments.push({
        left: cur.left,
        top: cur.top,
        right: cur.right,
        bottom: cur.bottom,
        height: cur.height,
        cy: cur.cy,
        fsAttr: cur.fsAttr,
        fsPx: cur.fsPx,
        fontFamily: cur.fontFamily,
        fontWeight: cur.fontWeight,
        text: cur.text,
        newLineBefore: segSep === 'line' || segSep === 'para',
        segSep,
      });
    }

    const layer = document.createElement('div');
    layer.className = 'ax-rhwp-text-layer';
    const created = [];

    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      if (i > 0 && seg.newLineBefore) {
        const br = document.createElement('br');
        br.setAttribute('role', 'presentation');
        layer.appendChild(br);
      }
      const span = document.createElement('span');
      span.textContent = seg.text;
      span.dataset.segLine = seg.segSep;
      const targetW = Math.max(1, seg.right - seg.left);
      span.style.left = `${((seg.left / svgRect.width) * 100).toFixed(4)}%`;
      span.style.top = `${((seg.top / svgRect.height) * 100).toFixed(4)}%`;
      span.style.fontSize = `${((seg.fsAttr / vbW) * 100).toFixed(4)}cqw`;
      if (seg.fontFamily) span.style.fontFamily = seg.fontFamily;
      if (seg.fontWeight) span.style.fontWeight = seg.fontWeight;
      layer.appendChild(span);
      created.push({ span, targetW });
    }

    const endOfContent = document.createElement('div');
    endOfContent.className = 'ax-rhwp-end-of-content';
    layer.appendChild(endOfContent);

    layer.addEventListener('mousedown', () => {
      layer.classList.add('is-selecting');
      const onUp = () => {
        layer.classList.remove('is-selecting');
        window.removeEventListener('mouseup', onUp);
      };
      window.addEventListener('mouseup', onUp);
    });

    card.appendChild(layer);

    // 2-pass 읽기/쓰기 분리: 모든 span 폭을 한 번에 측정한 뒤 transform 일괄 적용 (강제 리플로우 1회)
    const measured = created.map((item) => ({
      span: item.span,
      targetW: item.targetW,
      actualW: item.span.getBoundingClientRect().width,
    }));
    for (const m of measured) {
      if (m.actualW > 0 && m.targetW > 0) {
        const sx = Math.max(0.65, Math.min(1.45, m.targetW / m.actualW));
        if (Math.abs(sx - 1) > 0.015) {
          m.span.style.transform = `scaleX(${sx.toFixed(4)})`;
        }
      }
    }
  }

  function extractCleanTextLayerSelection(viewport) {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;

    const pieces = [];
    for (let rIdx = 0; rIdx < sel.rangeCount; rIdx++) {
      const range = sel.getRangeAt(rIdx);
      const ancestor = range.commonAncestorContainer;
      const rootNode = ancestor.nodeType === Node.ELEMENT_NODE ? ancestor : ancestor.parentNode;
      if (!rootNode || !viewport.contains(rootNode)) continue;

      const walker = document.createTreeWalker(rootNode, NodeFilter.SHOW_TEXT);
      let node = ancestor.nodeType === Node.TEXT_NODE ? ancestor : walker.nextNode();
      const visited = new Set();

      while (node) {
        if (!visited.has(node)) {
          visited.add(node);
          const span = node.parentElement ? node.parentElement.closest('.ax-rhwp-text-layer > span') : null;
          if (span && viewport.contains(span)) {
            let intersects = false;
            try { intersects = range.intersectsNode(node); } catch (_) { intersects = false; }
            if (intersects) {
              const raw = node.nodeValue || '';
              const start = (node === range.startContainer) ? range.startOffset : 0;
              const end = (node === range.endContainer) ? range.endOffset : raw.length;
              const sub = raw.slice(start, end);
              if (sub.length > 0) {
                const card = span.closest('.ax-rhwp-page-card');
                const pageIdx = card ? parseInt(card.dataset.pageIdx || '0', 10) : 0;
                pieces.push({
                  pageIdx,
                  sep: span.dataset.segLine || 'line',
                  text: sub,
                });
              }
            }
          }
        }
        if (ancestor.nodeType === Node.TEXT_NODE) break;
        node = walker.nextNode();
      }
    }

    if (!pieces.length) return null;

    let out = '';
    let prev = null;
    for (const cur of pieces) {
      if (!prev) {
        out += cur.text;
      } else if (cur.pageIdx !== prev.pageIdx) {
        out += '\n\n' + cur.text;
      } else if (cur.sep === 'para') {
        out += '\n\n' + cur.text;
      } else if (cur.sep === 'line') {
        out += '\n' + cur.text;
      } else if (cur.sep === 'col') {
        out += '\t' + cur.text;
      } else {
        out += ' ' + cur.text;
      }
      prev = cur;
    }
    return out;
  }

  function handleViewportCopy(e) {
    if (!st.stageEl) return;
    const viewport = st.stageEl.querySelector('[data-rhwp-viewport]');
    if (!viewport) return;
    const cleaned = extractCleanTextLayerSelection(viewport);
    if (cleaned === null) return;
    if (e.clipboardData) {
      e.clipboardData.setData('text/plain', cleaned);
      e.preventDefault();
    }
  }

  // ── SVG 화이트리스트 정화 · ID 스코프 격리 · 지연 렌더링 ───────────────────
  const SVG_DANGEROUS_SELECTOR = 'script, foreignObject, style, iframe, object, embed, animate, animateMotion, animateTransform, set, handler, audio, video';
  const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|jpg|gif|webp|bmp);base64,[A-Za-z0-9+/=\s]+$/i;
  const SVG_URL_REF_RE = new RegExp('url\\(\\s*([\'"]?)([^)\'"]+)\\1\\s*\\)', 'gi');
  const SVG_UNSAFE_STYLE_RE = new RegExp('@import|expression\\s*\\(|javascript\\s*:', 'i');
  const SVG_HAS_URL_RE = new RegExp('url\\s*\\(', 'i');

  function isSafeSvgHref(val) {
    const s = String(val || '').trim();
    if (!s) return false;
    if (s.startsWith('#')) return /^#[A-Za-z0-9_.:-]+$/.test(s);
    return SAFE_DATA_IMAGE_RE.test(s);
  }

  function rewriteSvgUrlRefs(val, idPrefix, idMap) {
    let blocked = false;
    SVG_URL_REF_RE.lastIndex = 0;
    const rewritten = String(val || '').replace(SVG_URL_REF_RE, (_, _q, target) => {
      const t = String(target || '').trim();
      if (!t.startsWith('#')) {
        blocked = true;
        return '';
      }
      const origId = t.slice(1);
      const mapped = (idPrefix && idMap.has(origId)) ? idMap.get(origId) : origId;
      return `url(#${mapped})`;
    });
    return { blocked, value: rewritten };
  }

  function sanitizeInlineStyleValue(val, idPrefix, idMap) {
    const s = String(val || '');
    if (!s) return '';
    if (SVG_UNSAFE_STYLE_RE.test(s)) return '';
    const res = rewriteSvgUrlRefs(s, idPrefix, idMap);
    return res.blocked ? '' : res.value;
  }

  function sanitizeSvgElement(svgText, idPrefix) {
    const parser = new DOMParser();
    const xml = parser.parseFromString(svgText, 'image/svg+xml');
    if (!xml || xml.querySelector('parsererror')) return null;
    const svg = xml.documentElement && xml.documentElement.tagName.toLowerCase() === 'svg'
      ? xml.documentElement
      : null;
    if (!svg) return null;

    svg.querySelectorAll(SVG_DANGEROUS_SELECTOR).forEach((n) => n.remove());

    // 멀티페이지 DOM 내 clipPath/gradient/mask ID 충돌 방지용 접두사 매핑
    const idMap = new Map();
    const allEls = [svg, ...Array.from(svg.querySelectorAll('*'))];
    if (idPrefix) {
      for (const el of allEls) {
        const oldId = el.getAttribute('id');
        if (oldId) {
          const nextId = `${idPrefix}${oldId}`;
          idMap.set(oldId, nextId);
          el.setAttribute('id', nextId);
        }
      }
    }

    for (const el of allEls) {
      const attrs = Array.from(el.attributes);
      for (const attr of attrs) {
        const nameLower = attr.name.toLowerCase();
        const localLower = (attr.localName || attr.name).toLowerCase();
        const val = attr.value;

        if (localLower.startsWith('on')) {
          el.removeAttribute(attr.name);
          continue;
        }
        if (localLower === 'href' || nameLower === 'xlink:href') {
          if (!isSafeSvgHref(val)) {
            el.removeAttribute(attr.name);
            continue;
          }
          const trimmed = val.trim();
          if (idPrefix && trimmed.startsWith('#')) {
            const orig = trimmed.slice(1);
            if (idMap.has(orig)) {
              if (nameLower === 'xlink:href') el.setAttributeNS(XLINK_NS, 'xlink:href', `#${idMap.get(orig)}`);
              else el.setAttribute(attr.name, `#${idMap.get(orig)}`);
            }
          }
          continue;
        }
        if (localLower === 'style') {
          const cleanStyle = sanitizeInlineStyleValue(val, idPrefix, idMap);
          if (cleanStyle) el.setAttribute(attr.name, cleanStyle);
          else el.removeAttribute(attr.name);
          continue;
        }
        // fill / stroke / clip-path / mask / filter 등 url(#...) 참조 재매핑 및 외부 url() 차단
        if (SVG_HAS_URL_RE.test(val)) {
          const res = rewriteSvgUrlRefs(val, idPrefix, idMap);
          if (res.blocked) el.removeAttribute(attr.name);
          else if (res.value !== val) el.setAttribute(attr.name, res.value);
        }
      }
    }

    const imported = document.importNode(svg, true);
    imported.classList.add('ax-rhwp-page-svg');
    return imported;
  }

  function extractSvgRatio(svgEl) {
    if (!svgEl) return null;
    const vb = svgEl.getAttribute('viewBox');
    if (vb) {
      const parts = vb.trim().split(/[\s,]+/).map(Number);
      if (parts.length === 4 && parts[2] > 0 && parts[3] > 0) {
        return parts[3] / parts[2];
      }
    }
    const w = parseFloat(svgEl.getAttribute('width') || '0');
    const h = parseFloat(svgEl.getAttribute('height') || '0');
    if (w > 0 && h > 0) return h / w;
    return null;
  }

  function pageCardDimensions(idx) {
    const w = Math.round(BASE_PAGE_WIDTH * st.zoom);
    const ratio = st.pageAspectRatios.get(idx) || st.defaultPageRatio;
    const h = Math.round(w * ratio);
    return { w, h };
  }

  function syncUnmeasuredCardHeights() {
    if (!st.stageEl) return;
    st.stageEl.querySelectorAll('.ax-rhwp-page-card').forEach((card) => {
      const idx = parseInt(card.dataset.pageIdx || '-1', 10);
      if (idx < 0 || st.pageAspectRatios.has(idx)) return;
      const dim = pageCardDimensions(idx);
      card.style.minHeight = `${dim.h}px`;
    });
  }

  function renderSinglePage(card, idx) {
    if (!st.doc || !card || st.renderedPageIndices.has(idx)) return;
    try {
      const svgStr = st.doc.renderPageSvg(idx);
      const svgEl = sanitizeSvgElement(svgStr, `rhwp-p${idx}-`);
      card.innerHTML = '';
      if (svgEl) {
        const ratio = extractSvgRatio(svgEl);
        if (ratio && Number.isFinite(ratio) && ratio > 0.2 && ratio < 5) {
          const isFirstLearned = st.pageAspectRatios.size === 0;
          st.pageAspectRatios.set(idx, ratio);
          if (isFirstLearned) {
            st.defaultPageRatio = ratio;
            syncUnmeasuredCardHeights();
          }
          const dim = pageCardDimensions(idx);
          card.style.minHeight = `${dim.h}px`;
        }
        card.appendChild(svgEl);
        card.classList.add('is-rendered');
        buildTextLayerForCard(card, svgEl);
      } else {
        card.innerHTML = `<div class="ax-rhwp-page-error">${idx + 1}쪽 SVG 렌더링 실패</div>`;
        card.classList.add('is-rendered');
      }
      st.renderedPageIndices.add(idx);
      if (st.findOpen && st.findQuery.trim()) {
        applyFindHighlightsToCard(card, idx);
      }
    } catch (e) {
      card.innerHTML = `<div class="ax-rhwp-page-error">${idx + 1}쪽 오류: ${esc(e && e.message ? e.message : e)}</div>`;
      st.renderedPageIndices.add(idx);
    }
  }

  function cardHasSelection(card) {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed) return false;
    if (typeof sel.containsNode === 'function') {
      try {
        if (sel.containsNode(card, true)) return true;
      } catch (_) {}
    }
    if (sel.anchorNode && card.contains(sel.anchorNode)) return true;
    if (sel.focusNode && card.contains(sel.focusNode)) return true;
    return false;
  }

  function evictSinglePage(card, idx) {
    if (!card || !st.renderedPageIndices.has(idx)) return;
    if (cardHasSelection(card)) return;
    const rectH = card.getBoundingClientRect().height;
    if (rectH > 40) {
      card.style.minHeight = `${Math.round(rectH)}px`;
    }
    card.innerHTML = `<span class="ax-rhwp-page-skeleton">${idx + 1}</span>`;
    card.classList.remove('is-rendered');
    st.renderedPageIndices.delete(idx);
  }

  // ── 하단 플로팅 제어 바 (쪽 이동 / 확대·축소 / 폭 맞춤) ──────────────────────
  function openPageJumpPrompt(btn) {
    if (!st.doc || st.pageCount <= 1 || !btn) return;
    const initialVal = String(st.currentPage);
    const input = document.createElement('input');
    input.type = 'number';
    input.min = '1';
    input.max = String(st.pageCount);
    input.value = initialVal;
    input.className = 'ax-rhwp-page-jump-input';
    input.setAttribute('aria-label', '이동할 쪽 번호');

    const finish = (commit) => {
      if (!input.isConnected) return;
      const raw = input.value;
      const val = parseInt(raw, 10);
      input.replaceWith(btn);
      if (commit && Number.isFinite(val)) goToPage(val);
      else updateFloatingBarState();
    };

    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); finish(true); }
      else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
    });
    input.addEventListener('blur', () => finish(input.value !== initialVal));
    btn.replaceWith(input);
    input.focus();
    input.select();
  }

  function renderFloatingControlBar() {
    if (!st.stageEl) return;
    const bar = st.stageEl.querySelector('[data-rhwp-float-bar]');
    if (!bar) return;

    if (!st.doc || !prefs.show_bottom_controls) {
      bar.hidden = true;
      bar.innerHTML = '';
      return;
    }

    bar.hidden = false;
    bar.innerHTML = `
      <button type="button" class="ax-rhwp-float-btn" data-rhwp-prev ${st.currentPage <= 1 ? 'disabled' : ''} data-tooltip="이전 쪽" aria-label="이전 쪽">${api.icon('chevron-up', 15)}</button>
      <button type="button" class="ax-rhwp-float-meta-btn" data-rhwp-page-ind aria-label="쪽 번호로 이동">${st.currentPage} / ${st.pageCount}</button>
      <button type="button" class="ax-rhwp-float-btn" data-rhwp-next ${st.currentPage >= st.pageCount ? 'disabled' : ''} data-tooltip="다음 쪽" aria-label="다음 쪽">${api.icon('chevron-down', 15)}</button>
      <span class="ax-rhwp-float-sep" aria-hidden="true"></span>
      <button type="button" class="ax-rhwp-float-btn" data-rhwp-zoom-out ${st.zoom <= 0.5 ? 'disabled' : ''} data-tooltip="축소" aria-label="축소">${api.icon('minus', 14)}</button>
      <button type="button" class="ax-rhwp-float-meta-btn" data-rhwp-zoom-reset aria-label="100%로 초기화">${Math.round(st.zoom * 100)}%</button>
      <button type="button" class="ax-rhwp-float-btn" data-rhwp-zoom-in ${st.zoom >= 2.0 ? 'disabled' : ''} data-tooltip="확대" aria-label="확대">${api.icon('plus', 14)}</button>
      <button type="button" class="ax-rhwp-float-btn ${st.fitWidthActive ? 'is-active' : ''}" data-rhwp-fit data-tooltip="폭에 맞춤" aria-label="폭에 맞춤">${api.icon('move-horizontal', 14)}</button>
      <span class="ax-rhwp-float-sep" aria-hidden="true"></span>
      <button type="button" class="ax-rhwp-float-btn ${st.findOpen ? 'is-active' : ''}" data-rhwp-find data-tooltip="문서 내 검색 (Ctrl+F)" aria-label="문서 내 검색">${api.icon('search', 14)}</button>
      <button type="button" class="ax-rhwp-float-btn ${st.textDrawerOpen ? 'is-active' : ''}" data-rhwp-extract data-tooltip="본문 텍스트 발췌" aria-label="본문 텍스트 발췌">${api.icon('file-text', 14)}</button>
      <button type="button" class="ax-rhwp-float-btn" data-rhwp-print data-tooltip="인쇄 및 PDF 저장 (Ctrl+P)" aria-label="인쇄 및 PDF 저장">${PRINTER_ICON_14}</button>
    `;

    bar.querySelector('[data-rhwp-prev]')?.addEventListener('click', () => goToPage(st.currentPage - 1));
    bar.querySelector('[data-rhwp-next]')?.addEventListener('click', () => goToPage(st.currentPage + 1));
    bar.querySelector('[data-rhwp-page-ind]')?.addEventListener('click', (e) => openPageJumpPrompt(e.currentTarget));
    bar.querySelector('[data-rhwp-zoom-out]')?.addEventListener('click', () => {
      st.fitWidthActive = false;
      applyZoom(st.zoom - 0.1);
    });
    bar.querySelector('[data-rhwp-zoom-in]')?.addEventListener('click', () => {
      st.fitWidthActive = false;
      applyZoom(st.zoom + 0.1);
    });
    bar.querySelector('[data-rhwp-zoom-reset]')?.addEventListener('click', () => {
      st.fitWidthActive = false;
      applyZoom(1.0);
    });
    bar.querySelector('[data-rhwp-fit]')?.addEventListener('click', fitToWidth);
    bar.querySelector('[data-rhwp-find]')?.addEventListener('click', toggleFindBar);
    bar.querySelector('[data-rhwp-extract]')?.addEventListener('click', toggleExtractText);
    bar.querySelector('[data-rhwp-print]')?.addEventListener('click', printCurrentDocument);
  }

  function updateFloatingBarState() {
    if (!st.stageEl) return;
    const bar = st.stageEl.querySelector('[data-rhwp-float-bar]');
    if (!bar || bar.hidden) return;
    const ind = bar.querySelector('[data-rhwp-page-ind]');
    if (ind) ind.textContent = `${st.currentPage} / ${st.pageCount}`;
    const prevBtn = bar.querySelector('[data-rhwp-prev]');
    const nextBtn = bar.querySelector('[data-rhwp-next]');
    if (prevBtn) prevBtn.disabled = st.currentPage <= 1;
    if (nextBtn) nextBtn.disabled = st.currentPage >= st.pageCount;
    const zoomEl = bar.querySelector('[data-rhwp-zoom-reset]');
    if (zoomEl) zoomEl.textContent = `${Math.round(st.zoom * 100)}%`;
    const zOut = bar.querySelector('[data-rhwp-zoom-out]');
    const zIn = bar.querySelector('[data-rhwp-zoom-in]');
    if (zOut) zOut.disabled = st.zoom <= 0.5;
    if (zIn) zIn.disabled = st.zoom >= 2.0;
    const fitBtn = bar.querySelector('[data-rhwp-fit]');
    if (fitBtn) fitBtn.classList.toggle('is-active', !!st.fitWidthActive);
    const findBtn = bar.querySelector('[data-rhwp-find]');
    if (findBtn) findBtn.classList.toggle('is-active', !!st.findOpen);
    const extBtn = bar.querySelector('[data-rhwp-extract]');
    if (extBtn) extBtn.classList.toggle('is-active', !!st.textDrawerOpen);
  }

  function updateCurrentPageFromScroll() {
    if (!st.stageEl || !st.doc) return;
    const viewport = st.stageEl.querySelector('[data-rhwp-viewport]');
    if (!viewport) return;
    const vpRect = viewport.getBoundingClientRect();
    const anchorY = vpRect.top + Math.min(180, vpRect.height * 0.3);
    const cards = viewport.querySelectorAll('.ax-rhwp-page-card');
    let bestPage = st.currentPage;
    let bestDist = Infinity;
    for (let i = 0; i < cards.length; i++) {
      const r = cards[i].getBoundingClientRect();
      if (r.top <= anchorY && r.bottom >= anchorY) {
        bestPage = i + 1;
        break;
      }
      const dist = Math.abs(r.top - anchorY);
      if (dist < bestDist) {
        bestDist = dist;
        bestPage = i + 1;
      }
    }
    if (bestPage !== st.currentPage) {
      st.currentPage = bestPage;
      updateFloatingBarState();
    }
  }

  function goToPage(pageNum) {
    if (!st.stageEl || !st.doc || st.pageCount <= 0) return;
    const target = Math.max(1, Math.min(st.pageCount, Math.floor(Number(pageNum) || 1)));
    const card = st.stageEl.querySelector(`.ax-rhwp-page-card[data-page-idx="${target - 1}"]`);
    if (card) {
      st.currentPage = target;
      renderSinglePage(card, target - 1);
      card.scrollIntoView({ behavior: 'smooth', block: 'start' });
      updateFloatingBarState();
    }
  }

  function isPasswordRequiredError(err) {
    const msg = String(err && err.message ? err.message : err || '');
    if (/drm|구버전|비압축\s*hwp3|지원하지\s*않/i.test(msg)) return false;
    return /비밀번호|암호화|암호가|password|encrypted/i.test(msg);
  }

  function renderPasswordPrompt(viewport) {
    const pending = st.pendingPasswordDoc;
    if (!pending) return;
    viewport.innerHTML = `
      <div class="ax-rhwp-placeholder">
        ${api.selfIcon(36)}
        <h4>비밀번호로 보호된 문서</h4>
        <p><strong>${esc(pending.name)}</strong> 문서를 열려면 비밀번호를 입력하세요.</p>
        <form class="ax-rhwp-pwd-form" data-rhwp-pwd-form>
          <input type="password" class="form-input" data-rhwp-pwd-input autocomplete="off" placeholder="문서 비밀번호 입력" aria-label="문서 비밀번호">
          <div class="ax-rhwp-pwd-error" data-rhwp-pwd-error>${esc(pending.errorMsg || '')}</div>
          <div class="ax-rhwp-placeholder-actions">
            <button type="submit" class="ax-rhwp-btn is-primary">열기</button>
            <button type="button" class="ax-rhwp-btn" data-rhwp-pwd-cancel>취소</button>
          </div>
        </form>
      </div>
    `;
    const form = viewport.querySelector('[data-rhwp-pwd-form]');
    const input = viewport.querySelector('[data-rhwp-pwd-input]');
    const cancelBtn = viewport.querySelector('[data-rhwp-pwd-cancel]');
    if (input) input.focus();
    form?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const pwd = input ? input.value : '';
      if (!pwd) {
        const errEl = viewport.querySelector('[data-rhwp-pwd-error]');
        if (errEl) errEl.textContent = '비밀번호를 입력하세요.';
        input?.focus();
        return;
      }
      const cur = st.pendingPasswordDoc;
      if (!cur) return;
      if (input) input.value = '';
      if (pageAlive()) st.pageCtx.setBusy(true);
      try {
        await openHwpBytes(cur.bytes, cur.name, cur.meta, {
          paperId: cur.paperId,
          attachmentKey: cur.attachmentKey,
          password: pwd,
        });
      } catch (err) {
        api.toast(`문서를 열지 못했습니다: ${err && err.message ? err.message : err}`, 'error');
      } finally {
        if (pageAlive()) st.pageCtx.setBusy(false);
      }
    });
    cancelBtn?.addEventListener('click', () => {
      st.pendingPasswordDoc = null;
      st.activeAttachmentKey = '';
      if (pageAlive()) st.pageCtx.setTitle(DEFAULT_APP_TITLE, '');
      renderPages();
      renderInspectorList();
    });
  }

  function renderLoadingOverlay() {
    if (!st.stageEl) return;
    const ov = st.stageEl.querySelector('[data-rhwp-loading-overlay]');
    if (!ov) return;
    if (st.loadingDocName && st.doc) {
      const stageNote = wasmMod ? '' : '<div class="ax-rhwp-loading-desc">한글 렌더링 엔진 준비 중… (최초 1회)</div>';
      ov.hidden = false;
      ov.innerHTML = `
        <div class="ax-rhwp-loading-card">
          <div class="ax-rhwp-spinner" aria-hidden="true"></div>
          <div class="ax-rhwp-loading-title">문서 여는 중…</div>
          <div class="ax-rhwp-loading-desc">${esc(st.loadingDocName)}</div>
          ${stageNote}
        </div>
      `;
    } else {
      ov.hidden = true;
      ov.innerHTML = '';
    }
  }

  function renderPages() {
    if (!st.stageEl) return;
    const viewport = st.stageEl.querySelector('[data-rhwp-viewport]');
    if (!viewport) return;

    disconnectPageObserver();
    st.renderedPageIndices.clear();

    if (!st.doc && st.loadingDocName) {
      const stageNote = wasmMod
        ? `<p>${esc(st.loadingDocName)}</p>`
        : `<p>${esc(st.loadingDocName)}<br><small>한글 렌더링 엔진을 초기화하고 있습니다… (최초 1회)</small></p>`;
      viewport.innerHTML = `
        <div class="ax-rhwp-placeholder">
          <div class="ax-rhwp-spinner" aria-hidden="true"></div>
          <h4>문서 여는 중…</h4>
          ${stageNote}
        </div>
      `;
      syncTopBarTitle();
      renderToolbar();
      renderFindBar();
      renderFloatingControlBar();
      renderLoadingOverlay();
      return;
    }

    if (!st.doc && st.pendingPasswordDoc) {
      renderPasswordPrompt(viewport);
      syncTopBarTitle();
      renderToolbar();
      renderFindBar();
      renderFloatingControlBar();
      return;
    }

    if (!st.doc) {
      viewport.innerHTML = `
        <div class="ax-rhwp-placeholder">
          ${api.selfIcon(36)}
          <h4>한글문서 뷰어</h4>
          <p>서재의 연결 문서를 선택하거나 파일을 열어 보세요.</p>
          <div class="ax-rhwp-placeholder-actions">
            <label class="ax-rhwp-btn is-primary">
              <input type="file" accept=".hwp,.hwpx,.hml" hidden data-rhwp-stage-file>
              ${api.icon('upload', 13)} 파일 열기
            </label>
            <button type="button" class="ax-rhwp-btn" data-rhwp-open-insp>
              ${api.icon('panel-right-dashed', 13)} 연결 문서 목록
            </button>
          </div>
        </div>
      `;
      viewport.querySelector('[data-rhwp-stage-file]')?.addEventListener('change', (e) => {
        const f = e.target.files && e.target.files[0];
        if (f) openLocalFile(f);
        e.target.value = '';
      });
      viewport.querySelector('[data-rhwp-open-insp]')?.addEventListener('click', () => openInspector());
      syncTopBarTitle();
      renderToolbar();
      renderFindBar();
      renderFloatingControlBar();
      return;
    }

    const total = st.pageCount;
    st.currentPage = Math.max(1, Math.min(total || 1, st.currentPage || 1));
    viewport.innerHTML = '';

    const frag = document.createDocumentFragment();
    for (let i = 0; i < total; i++) {
      const card = document.createElement('div');
      card.className = 'ax-rhwp-page-card';
      card.dataset.pageIdx = String(i);
      const dim = pageCardDimensions(i);
      card.style.width = `${dim.w}px`;
      card.style.minHeight = `${dim.h}px`;
      card.innerHTML = `<span class="ax-rhwp-page-skeleton">${i + 1}</span>`;
      frag.appendChild(card);
    }
    viewport.appendChild(frag);

    pageObserver = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        const card = entry.target;
        const idx = parseInt(card.dataset.pageIdx || '-1', 10);
        if (!Number.isFinite(idx) || idx < 0) continue;
        if (entry.isIntersecting) {
          renderSinglePage(card, idx);
        } else {
          evictSinglePage(card, idx);
        }
      }
    }, {
      root: viewport,
      rootMargin: '700px 0px',
      threshold: 0,
    });

    const cards = viewport.querySelectorAll('.ax-rhwp-page-card');
    cards.forEach((card) => pageObserver.observe(card));
    for (let i = 0; i < Math.min(2, cards.length); i++) {
      renderSinglePage(cards[i], i);
    }

    viewport.onscroll = () => {
      if (scrollRaf) return;
      scrollRaf = requestAnimationFrame(() => {
        scrollRaf = 0;
        updateCurrentPageFromScroll();
      });
    };

    syncTopBarTitle();
    renderToolbar();
    renderFindBar();
    renderFloatingControlBar();
    renderLoadingOverlay();
  }

  function applyZoom(nextZoom) {
    const clamped = Math.max(0.5, Math.min(2.0, Math.round(nextZoom * 20) / 20));
    if (clamped === st.zoom) {
      updateFloatingBarState();
      return;
    }
    const viewport = st.stageEl && st.stageEl.querySelector('[data-rhwp-viewport]');
    let centerRatio = 0;
    if (viewport && viewport.scrollHeight > viewport.clientHeight) {
      centerRatio = (viewport.scrollTop + viewport.clientHeight * 0.5) / viewport.scrollHeight;
    }

    st.zoom = clamped;
    if (st.stageEl && st.doc) {
      st.stageEl.querySelectorAll('.ax-rhwp-page-card').forEach((card) => {
        const idx = parseInt(card.dataset.pageIdx || '0', 10);
        const dim = pageCardDimensions(idx);
        card.style.width = `${dim.w}px`;
        card.style.minHeight = `${dim.h}px`;
      });
      if (viewport && centerRatio > 0 && viewport.scrollHeight > viewport.clientHeight) {
        viewport.scrollTop = Math.max(0, Math.round(centerRatio * viewport.scrollHeight - viewport.clientHeight * 0.5));
      }
    }
    updateFloatingBarState();
  }

  function fitToWidth() {
    if (!st.stageEl || !st.doc) return;
    const viewport = st.stageEl.querySelector('[data-rhwp-viewport]');
    if (!viewport) return;
    st.fitWidthActive = true;
    const avail = Math.max(360, viewport.clientWidth - 64);
    applyZoom(avail / BASE_PAGE_WIDTH);
  }

  async function openHwpBytes(bytes, name, meta, opts) {
    const o = opts || {};
    const seq = o.seq || ++docLoadSeq;
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);

    await Promise.all([loadPrefs(), ensureWebFontsReady()]);
    if (seq !== docLoadSeq) return;
    await ensureViewerTabOpen();
    if (seq !== docLoadSeq || !pageAlive()) return;
    const mod = await ensureWasm();
    if (seq !== docLoadSeq || !pageAlive()) return;

    let doc = null;
    try {
      if (typeof o.password === 'string' && typeof mod.HwpDocument.openWithPassword === 'function') {
        doc = mod.HwpDocument.openWithPassword(u8, o.password);
      } else {
        doc = new mod.HwpDocument(u8);
      }
    } catch (err) {
      if (seq !== docLoadSeq || !pageAlive()) return;
      if (isPasswordRequiredError(err) && typeof mod.HwpDocument.openWithPassword === 'function') {
        const errText = String(err && err.message ? err.message : err || '');
        const wrongPwd = typeof o.password === 'string';
        freeCurrentDoc();
        st.loadingDocName = '';
        st.activeAttachmentKey = o.attachmentKey || '';
        st.pendingPasswordDoc = {
          bytes: u8,
          name: name || 'document.hwpx',
          meta: meta || '',
          paperId: o.paperId || null,
          attachmentKey: o.attachmentKey || '',
          errorMsg: wrongPwd
            ? (errText.includes('비밀번호가 일치하지 않') ? '비밀번호가 일치하지 않습니다.' : errText)
            : '',
        };
        if (pageAlive()) st.pageCtx.setTitle(st.pendingPasswordDoc.name, '');
        renderPages();
        renderTextDrawer();
        applyStageAppearance();
        renderInspectorList();
        return;
      }
      throw err;
    }

    // 비동기 대기 중 다른 문서가 요청됐거나 탭이 닫혔으면 즉시 해제해 WASM 누수 차단
    if (seq !== docLoadSeq || !pageAlive()) {
      try { doc.free(); } catch (_) {}
      return;
    }

    freeCurrentDoc();
    st.loadingDocName = '';
    st.docName = name || 'document.hwpx';
    st.docSourceMeta = meta || '';
    st.docPaperId = o.paperId || null;
    st.activeAttachmentKey = o.attachmentKey || '';

    applyFontEnvironmentToDoc(doc);
    st.doc = doc;
    st.pageCount = Number(doc.pageCount() || 0);
    st.currentPage = 1;

    if (pageAlive()) {
      st.pageCtx.setTitle(st.docName, '');
    }

    if (prefs.default_zoom === 'fit') {
      st.fitWidthActive = true;
      const viewport = st.stageEl && st.stageEl.querySelector('[data-rhwp-viewport]');
      if (viewport && viewport.clientWidth > 100) {
        const avail = Math.max(360, viewport.clientWidth - 64);
        st.zoom = Math.max(0.5, Math.min(2.0, Math.round((avail / BASE_PAGE_WIDTH) * 20) / 20));
      } else {
        st.zoom = 1.0;
      }
    } else {
      st.fitWidthActive = false;
      const z = parseFloat(prefs.default_zoom);
      st.zoom = (Number.isFinite(z) && z >= 0.5 && z <= 2.0) ? z : 1.0;
    }

    renderPages();
    renderTextDrawer();
    applyStageAppearance();
    renderInspectorList();

    if (prefs.auto_close_inspector && api.inspector.isOpen()) {
      api.inspector.close();
    }
  }

  async function openAttachmentItem(item) {
    if (!item) return;
    abortPendingFetch();
    const seq = ++docLoadSeq;
    const attKey = `${item.kind}:${item.id}`;
    st.activeAttachmentKey = attKey;
    st.loadingDocName = item.name || 'document.hwpx';
    renderInspectorList();
    if (pageAlive()) {
      if (!st.doc) renderPages();
      else renderLoadingOverlay();
    }
    await ensureViewerTabOpen();
    if (seq !== docLoadSeq || !pageAlive()) return;
    if (!st.doc) renderPages();
    else renderLoadingOverlay();
    st.pageCtx.setTitle(st.loadingDocName, '');

    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    activeFetchAbort = controller;
    if (pageAlive()) st.pageCtx.setBusy(true);
    try {
      const fetchOpts = controller ? { signal: controller.signal } : undefined;
      const [res] = await Promise.all([
        api.fetch(`/attachments/${item.kind}/${item.id}/raw`, fetchOpts),
        ensureWasm({ silent: true }),
        loadPrefs(),
        ensureWebFontsReady(),
      ]);
      if (seq !== docLoadSeq) return;
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.detail || `HTTP ${res.status}`);
      }
      const buf = await res.arrayBuffer();
      if (seq !== docLoadSeq) return;
      await openHwpBytes(new Uint8Array(buf), item.name, item.owner_title, {
        paperId: item.paper_id || null,
        attachmentKey: attKey,
        seq,
      });
    } catch (e) {
      if (e && e.name === 'AbortError') return;
      if (seq !== docLoadSeq) return;
      st.loadingDocName = '';
      if (!st.doc) {
        st.activeAttachmentKey = '';
        renderPages();
        renderInspectorList();
      } else {
        renderLoadingOverlay();
      }
      api.toast(`문서를 열지 못했습니다: ${e.message || e}`, 'error');
    } finally {
      if (activeFetchAbort === controller) activeFetchAbort = null;
      if (seq === docLoadSeq) {
        st.loadingDocName = '';
        renderLoadingOverlay();
        if (pageAlive()) st.pageCtx.setBusy(false);
      }
    }
  }

  async function openLocalFile(file) {
    if (!file) return;
    const ext = (file.name.split('.').pop() || '').toLowerCase();
    if (!['hwp', 'hwpx', 'hml'].includes(ext)) {
      api.toast('HWP, HWPX, HML 파일만 열 수 있습니다.', 'warning');
      return;
    }
    abortPendingFetch();
    const seq = ++docLoadSeq;
    st.activeAttachmentKey = '';
    st.loadingDocName = file.name || 'document.hwpx';
    renderInspectorList();
    if (pageAlive()) {
      if (!st.doc) renderPages();
      else renderLoadingOverlay();
    }
    await ensureViewerTabOpen();
    if (seq !== docLoadSeq || !pageAlive()) return;
    if (!st.doc) renderPages();
    else renderLoadingOverlay();
    st.pageCtx.setTitle(st.loadingDocName, '');
    if (pageAlive()) st.pageCtx.setBusy(true);
    try {
      const [buf] = await Promise.all([
        file.arrayBuffer(),
        ensureWasm({ silent: true }),
        loadPrefs(),
        ensureWebFontsReady(),
      ]);
      if (seq !== docLoadSeq) return;
      await openHwpBytes(new Uint8Array(buf), file.name, '로컬 파일', {
        attachmentKey: '',
        seq,
      });
    } catch (e) {
      if (seq !== docLoadSeq) return;
      st.loadingDocName = '';
      if (!st.doc) renderPages();
      else renderLoadingOverlay();
      api.toast(`로컬 파일 열기 실패: ${e.message || e}`, 'error');
    } finally {
      if (seq === docLoadSeq) {
        st.loadingDocName = '';
        renderLoadingOverlay();
        if (pageAlive()) st.pageCtx.setBusy(false);
      }
    }
  }

  function toggleExtractText() {
    if (!st.doc) return;
    if (!st.textDrawerOpen) {
      try {
        const rawText = typeof st.doc.getTextFileUnicode === 'function'
          ? st.doc.getTextFileUnicode()
          : st.doc.getTextFileText();
        st.extractedText = decodeRhwpTextResult(rawText);
        st.textDrawerOpen = true;
      } catch (e) {
        api.toast(`텍스트 추출 실패: ${e.message || e}`, 'error');
        return;
      }
    } else {
      st.textDrawerOpen = false;
    }
    renderTextDrawer();
    updateFloatingBarState();
  }

  function renderTextDrawer() {
    if (!st.stageEl) return;
    const slot = st.stageEl.querySelector('[data-rhwp-text-slot]');
    if (!slot) return;
    if (!st.textDrawerOpen) {
      slot.innerHTML = '';
      return;
    }
    const charCount = st.extractedText.length;
    slot.innerHTML = `
      <div class="ax-rhwp-text-drawer">
        <div class="ax-rhwp-section-head">
          <span class="ax-rhwp-section-title">본문 텍스트 (${charCount.toLocaleString()}자)</span>
          <div class="ax-rhwp-field-row">
            <button type="button" class="ax-rhwp-btn" data-rhwp-copy-text ${charCount ? '' : 'disabled'}>${api.icon('copy', 13)} 복사</button>
            <button type="button" class="ax-rhwp-btn ax-rhwp-btn-icon" data-rhwp-close-text aria-label="닫기">${api.icon('x', 13)}</button>
          </div>
        </div>
        <textarea readonly placeholder="추출된 본문 텍스트가 없습니다."></textarea>
      </div>
    `;
    const ta = slot.querySelector('textarea');
    if (ta) ta.value = st.extractedText;
    slot.querySelector('[data-rhwp-copy-text]')?.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(st.extractedText);
        api.toast('텍스트를 클립보드에 복사했습니다.', 'success');
      } catch (_) {
        if (ta) { ta.select(); document.execCommand('copy'); }
        api.toast('텍스트를 복사했습니다.', 'success');
      }
    });
    slot.querySelector('[data-rhwp-close-text]')?.addEventListener('click', () => {
      st.textDrawerOpen = false;
      renderTextDrawer();
      updateFloatingBarState();
    });
  }

  // ── 상단 도킹바 툴바 ────────────────────────────────────────────────────────
  function renderToolbar() {
    if (!st.pageCtx || !st.pageCtx.toolbarEl) return;
    const tb = st.pageCtx.toolbarEl;
    const paperId = (st.doc && st.docPaperId) ? st.docPaperId : null;

    if (!paperId) {
      tb.innerHTML = '';
      return;
    }

    tb.innerHTML = `
      <div class="ax-rhwp-toolbar">
        <button type="button" class="ax-rhwp-dock-btn" data-rhwp-open-paper aria-label="소속 논문 새 탭으로 열기">${api.icon('external-link', 14)}<span class="ax-rhwp-btn-label">소속 논문</span></button>
      </div>
    `;

    tb.querySelector('[data-rhwp-open-paper]')?.addEventListener('click', () => {
      if (st.doc && st.docPaperId) api.paper.openDetail(st.docPaperId, { newTab: true });
    });
  }

  function mountStage(container, ctx) {
    st.pageCtx = ctx;
    st.pageActive = true;
    if (ctx && typeof ctx.setInspector === 'function') {
      ctx.setInspector(() => openInspector());
    }
    ensureSelectionListener();
    ensureKeyListener();
    disconnectViewportResizeObserver();

    container.innerHTML = `
      <section class="addon-rhwp_viewer ax-rhwp-stage" data-addon-dropzone="1">
        <div class="ax-rhwp-viewport-wrap">
          <div class="ax-rhwp-find-bar" data-rhwp-find-bar role="search" aria-label="문서 내 검색" hidden></div>
          <div class="ax-rhwp-viewport" data-rhwp-viewport></div>
          <div class="ax-rhwp-loading-overlay" data-rhwp-loading-overlay hidden></div>
          <div class="ax-rhwp-float-bar" data-rhwp-float-bar role="toolbar" aria-label="문서 탐색 및 확대 축소" hidden></div>
        </div>
        <div data-rhwp-text-slot></div>
      </section>
    `;
    st.stageEl = container.querySelector('.ax-rhwp-stage');
    const viewport = st.stageEl && st.stageEl.querySelector('[data-rhwp-viewport]');

    if (viewport) {
      viewport.addEventListener('copy', handleViewportCopy);
      // 빈 여백 클릭 시 기존 텍스트 선택 해제
      viewport.addEventListener('mousedown', (e) => {
        if (!e.target || !e.target.closest || !e.target.closest('.ax-rhwp-text-layer > span')) {
          const sel = window.getSelection();
          if (sel && !sel.isCollapsed) sel.removeAllRanges();
        }
      });
      viewport.addEventListener('wheel', (e) => {
        if (!st.doc || (!e.ctrlKey && !e.metaKey)) return;
        e.preventDefault();
        st.fitWidthActive = false;
        applyZoom(st.zoom + (e.deltaY < 0 ? 0.1 : -0.1));
      }, { passive: false });

      if (typeof ResizeObserver === 'function') {
        let lastObservedW = viewport.clientWidth;
        viewportResizeObserver = new ResizeObserver(() => {
          if (!st.doc || !st.fitWidthActive) return;
          const curW = viewport.clientWidth;
          if (Math.abs(curW - lastObservedW) < 4) return;
          if (resizeFitTimer) clearTimeout(resizeFitTimer);
          resizeFitTimer = setTimeout(() => {
            resizeFitTimer = 0;
            if (!st.doc || !st.fitWidthActive || !viewport.isConnected) return;
            const settledW = viewport.clientWidth;
            lastObservedW = settledW;
            const avail = Math.max(360, settledW - 64);
            applyZoom(avail / BASE_PAGE_WIDTH);
          }, 250);
        });
        viewportResizeObserver.observe(viewport);
      }
    }

    if (st.stageEl) {
      st.stageEl.addEventListener('dragenter', (e) => {
        e.preventDefault();
        e.stopPropagation();
        st.stageEl.classList.add('is-dragover');
      });
      st.stageEl.addEventListener('dragover', (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
        st.stageEl.classList.add('is-dragover');
      });
      st.stageEl.addEventListener('dragleave', (e) => {
        if (!st.stageEl.contains(e.relatedTarget)) st.stageEl.classList.remove('is-dragover');
      });
      st.stageEl.addEventListener('drop', (e) => {
        e.preventDefault();
        e.stopPropagation();
        st.stageEl.classList.remove('is-dragover');
        const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
        if (f) openLocalFile(f);
      });
    }

    if (st.doc && st.docName) {
      ctx.setTitle(st.docName, '');
    } else if (st.pendingPasswordDoc && st.pendingPasswordDoc.name) {
      ctx.setTitle(st.pendingPasswordDoc.name, '');
    }
    loadPrefs().then(() => {
      applyStageAppearance();
      renderFloatingControlBar();
    });
    renderPages();
    renderTextDrawer();
  }

  // ── 우측 인스펙터 패널 ────────────────────────────────────────────────────
  function getFilteredSortedAttachments() {
    const q = String(st.filterQuery || '').trim().toLowerCase();
    const extFilter = st.filterExt || 'all';
    const list = st.attachments
      .map((item, rawIdx) => ({
        item,
        rawIdx,
        isSelectedOwner: !!(item.paper_id && st.selectedPaperIds.has(Number(item.paper_id))),
      }))
      .filter(({ item }) => {
        if (extFilter !== 'all' && String(item.ext || '').toLowerCase() !== extFilter) return false;
        if (!q) return true;
        return (
          String(item.name || '').toLowerCase().includes(q) ||
          String(item.owner_title || '').toLowerCase().includes(q) ||
          String(item.owner_meta || '').toLowerCase().includes(q)
        );
      });

    list.sort((a, b) => {
      if (a.isSelectedOwner !== b.isSelectedOwner) return a.isSelectedOwner ? -1 : 1;
      if (st.sortBy === 'name') {
        return String(a.item.name || '').localeCompare(String(b.item.name || ''), 'ko');
      }
      if (st.sortBy === 'size') {
        return Number(b.item.file_size || 0) - Number(a.item.file_size || 0);
      }
      const timeCmp = String(b.item.updated_at || '').localeCompare(String(a.item.updated_at || ''));
      if (timeCmp !== 0) return timeCmp;
      return a.rawIdx - b.rawIdx;
    });
    return list;
  }

  function syncInspectorFooter() {
    if (!inspectorAlive() || !inspPanel || typeof inspPanel.setFooter !== 'function') return;
    const btns = [];
    if (!st.pageActive) {
      btns.push({
        label: '넓게 보기',
        align: 'left',
        kind: 'primary',
        onClick: () => api.page.open({}),
      });
    }
    btns.push({ label: '닫기', onClick: () => api.inspector.close() });
    inspPanel.setFooter(btns);
  }

  function renderInspectorList() {
    if (!inspectorAlive()) return;
    const listEl = inspHost.querySelector('[data-rhwp-att-list]');
    const countEl = inspHost.querySelector('[data-rhwp-att-count]');
    const refreshBtn = inspHost.querySelector('[data-rhwp-refresh]');
    if (refreshBtn) refreshBtn.disabled = !!st.loadingList;
    if (!listEl) return;

    const visible = getFilteredSortedAttachments();
    if (countEl) {
      const isFiltered = !!String(st.filterQuery || '').trim() || (st.filterExt && st.filterExt !== 'all');
      countEl.textContent = isFiltered
        ? `${visible.length}/${st.attachments.length}`
        : String(st.attachments.length);
    }

    if (st.loadingList && !st.attachments.length) {
      listEl.innerHTML = '<div class="ax-rhwp-empty-list">불러오는 중…</div>';
      return;
    }
    if (!st.attachments.length) {
      listEl.innerHTML = '<div class="ax-rhwp-empty-list">서재에 연결 문서가 없습니다.</div>';
      return;
    }
    if (!visible.length) {
      listEl.innerHTML = '<div class="ax-rhwp-empty-list">일치하는 문서가 없습니다.</div>';
      return;
    }

    listEl.innerHTML = visible.map(({ item: it, rawIdx, isSelectedOwner }) => {
      const key = `${it.kind}:${it.id}`;
      const isActive = key === st.activeAttachmentKey;
      const cls = [
        'ax-rhwp-item',
        isActive ? 'is-active' : '',
        isSelectedOwner ? 'is-selected-paper' : '',
      ].filter(Boolean).join(' ');
      const metaRight = [formatShortDate(it.updated_at), formatBytes(it.file_size)].filter(Boolean).join(' · ');
      const pill = isActive
        ? '<span class="ax-rhwp-selected-pill">열림</span>'
        : (isSelectedOwner ? '<span class="ax-rhwp-selected-pill">선택됨</span>' : '');
      return `
        <button type="button" class="${cls}" data-rhwp-att-idx="${rawIdx}">
          <div class="ax-rhwp-item-top">
            <span class="ax-rhwp-ext">${esc(it.ext)}</span>
            <span class="ax-rhwp-item-name">${esc(it.name)}</span>
            ${pill}
          </div>
          <div class="ax-rhwp-item-meta-row">
            <span class="ax-rhwp-item-owner">${esc(it.owner_title)}</span>
            ${metaRight ? `<span class="ax-rhwp-item-size">${esc(metaRight)}</span>` : ''}
          </div>
        </button>
      `;
    }).join('');

    listEl.querySelectorAll('[data-rhwp-att-idx]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = parseInt(btn.dataset.rhwpAttIdx, 10);
        if (Number.isFinite(idx) && st.attachments[idx]) {
          openAttachmentItem(st.attachments[idx]);
        }
      });
    });
  }

  function renderInspector(el, panel) {
    inspHost = el;
    inspPanel = panel;
    ensureSelectionListener();

    el.innerHTML = `
      <div class="addon-rhwp_viewer ax-rhwp-panel" data-addon-dropzone="1">
        <div class="ax-rhwp-section">
          <div class="ax-rhwp-dropzone" data-rhwp-dropzone data-addon-dropzone="1" tabindex="0" role="button" aria-label="파일 열기">
            <div class="ax-rhwp-dropzone-title">${api.icon('upload', 14)}<span>파일 열기</span></div>
            <div class="ax-rhwp-dropzone-sub">HWP · HWPX · HML 끌어놓기 또는 선택</div>
            <input type="file" accept=".hwp,.hwpx,.hml" hidden data-rhwp-file-input>
          </div>
        </div>

        <div class="ax-rhwp-section ax-rhwp-section-grow">
          <div class="ax-rhwp-section-head">
            <span class="ax-rhwp-section-title">서재 연결 문서</span>
            <div class="ax-rhwp-field-row">
              <span class="ax-rhwp-count-badge" data-rhwp-att-count>0</span>
              <button type="button" class="ax-rhwp-btn ax-rhwp-btn-icon" data-rhwp-refresh data-tooltip="목록 새로고침" aria-label="목록 새로고침">${api.icon('refresh-cw', 13)}</button>
            </div>
          </div>
          <div class="ax-rhwp-search-wrap">
            ${api.icon('search', 13)}
            <input type="search" class="ax-rhwp-search-input" data-rhwp-filter value="${esc(st.filterQuery)}" placeholder="파일명, 논문, 컬렉션 검색…" aria-label="연결 문서 검색">
            <button type="button" class="ax-rhwp-search-clear" data-rhwp-filter-clear aria-label="검색어 지우기" ${st.filterQuery ? '' : 'hidden'}>${api.icon('x', 12)}</button>
          </div>
          <div class="ax-rhwp-filter-row">
            <div class="ax-rhwp-chip-group" role="group" aria-label="형식 필터">
              <button type="button" class="ax-rhwp-chip ${st.filterExt === 'all' ? 'is-active' : ''}" data-rhwp-ext-filter="all">전체</button>
              <button type="button" class="ax-rhwp-chip ${st.filterExt === 'hwpx' ? 'is-active' : ''}" data-rhwp-ext-filter="hwpx">HWPX</button>
              <button type="button" class="ax-rhwp-chip ${st.filterExt === 'hwp' ? 'is-active' : ''}" data-rhwp-ext-filter="hwp">HWP</button>
              <button type="button" class="ax-rhwp-chip ${st.filterExt === 'hml' ? 'is-active' : ''}" data-rhwp-ext-filter="hml">HML</button>
            </div>
            <select class="ax-rhwp-sort-select" data-rhwp-sort aria-label="정렬 기준">
              <option value="updated" ${st.sortBy === 'updated' ? 'selected' : ''}>최근 수정순</option>
              <option value="name" ${st.sortBy === 'name' ? 'selected' : ''}>이름순</option>
              <option value="size" ${st.sortBy === 'size' ? 'selected' : ''}>크기순</option>
            </select>
          </div>
          <div class="ax-rhwp-list" data-rhwp-att-list></div>
        </div>
      </div>
    `;

    const dz = el.querySelector('[data-rhwp-dropzone]');
    const fi = el.querySelector('[data-rhwp-file-input]');
    if (fi) {
      fi.addEventListener('change', (e) => {
        const f = e.target.files && e.target.files[0];
        if (f) openLocalFile(f);
        fi.value = '';
      });
    }
    if (dz) {
      dz.addEventListener('click', (e) => {
        if (e.target !== fi) fi && fi.click();
      });
      dz.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          fi && fi.click();
        }
      });
      dz.addEventListener('dragenter', (e) => {
        e.preventDefault();
        e.stopPropagation();
        dz.classList.add('is-dragover');
      });
      dz.addEventListener('dragover', (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
        dz.classList.add('is-dragover');
      });
      dz.addEventListener('dragleave', (e) => {
        if (!dz.contains(e.relatedTarget)) dz.classList.remove('is-dragover');
      });
      dz.addEventListener('drop', (e) => {
        e.preventDefault();
        e.stopPropagation();
        dz.classList.remove('is-dragover');
        const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
        if (f) openLocalFile(f);
      });
    }
    const filterInput = el.querySelector('[data-rhwp-filter]');
    const clearBtn = el.querySelector('[data-rhwp-filter-clear]');
    filterInput?.addEventListener('input', (e) => {
      st.filterQuery = e.target.value;
      if (clearBtn) clearBtn.hidden = !st.filterQuery;
      renderInspectorList();
    });
    clearBtn?.addEventListener('click', () => {
      st.filterQuery = '';
      if (filterInput) {
        filterInput.value = '';
        filterInput.focus();
      }
      clearBtn.hidden = true;
      renderInspectorList();
    });
    el.querySelectorAll('[data-rhwp-ext-filter]').forEach((btn) => {
      btn.addEventListener('click', () => {
        st.filterExt = btn.dataset.rhwpExtFilter || 'all';
        el.querySelectorAll('[data-rhwp-ext-filter]').forEach((b) => {
          b.classList.toggle('is-active', b.dataset.rhwpExtFilter === st.filterExt);
        });
        renderInspectorList();
      });
    });
    el.querySelector('[data-rhwp-sort]')?.addEventListener('change', (e) => {
      st.sortBy = e.target.value || 'updated';
      renderInspectorList();
    });
    el.querySelector('[data-rhwp-refresh]')?.addEventListener('click', fetchAttachments);

    syncInspectorFooter();

    renderInspectorList();
    renderToolbar();
  }

  function openInspector() {
    api.inspector.open({
      render: renderInspector,
      onClose: () => {
        inspHost = null;
        inspPanel = null;
        renderToolbar();
        cleanupSelectionListenerIfIdle();
      },
    });
    fetchAttachments();
    if (!wasmMod && !wasmInitPromise) {
      setTimeout(() => {
        ensureWasm({ silent: true }).catch(() => {});
      }, 150);
    }
  }

  // ── 설정 패널 (Paperdana 표준 설정 행 계승 · 기기별 localStorage 저장) ──────
  async function renderSettings(el, panel) {
    await loadPrefs(true);
    if (panel && typeof panel.isAlive === 'function' && !panel.isAlive()) return;
    if (!document.body.contains(el)) return;

    el.innerHTML = `
      <div class="settings-side-panel ssp-detail addon-panel addon-rhwp_viewer ax-rhwp-settings">
        <div class="settings-rows-group">
          <div class="settings-row">
            <div class="settings-row-label">
              <span class="settings-row-title">기본 확대 배율</span>
            </div>
            <div class="settings-row-control">
              <select class="settings-select" data-rhwp-set-select="default_zoom" aria-label="기본 확대 배율">
                <option value="fit" ${prefs.default_zoom === 'fit' ? 'selected' : ''}>폭에 맞춤</option>
                <option value="0.8" ${prefs.default_zoom === '0.8' ? 'selected' : ''}>80%</option>
                <option value="1" ${prefs.default_zoom === '1' ? 'selected' : ''}>100%</option>
                <option value="1.25" ${prefs.default_zoom === '1.25' ? 'selected' : ''}>125%</option>
                <option value="1.5" ${prefs.default_zoom === '1.5' ? 'selected' : ''}>150%</option>
              </select>
            </div>
          </div>

          <div class="settings-row">
            <div class="settings-row-label">
              <span class="settings-row-title">
                <span>글꼴 표시</span>
                <span class="settings-row-info" tabindex="0" role="img" aria-label="글꼴 표시 설명" data-tooltip="원본 우선은 기기에 설치된 글꼴을 쓰고 없는 글꼴만 내장 명조와 고딕으로 대체합니다. 내장 글꼴 통일은 모든 문서를 Noto Serif KR과 Pretendard로 표시합니다.">${api.icon('info', 13)}</span>
              </span>
            </div>
            <div class="settings-row-control">
              <select class="settings-select" data-rhwp-set-select="font_mode" aria-label="글꼴 표시">
                <option value="original" ${prefs.font_mode === 'original' ? 'selected' : ''}>원본 글꼴 우선</option>
                <option value="bundled" ${prefs.font_mode === 'bundled' ? 'selected' : ''}>내장 글꼴 통일</option>
              </select>
            </div>
          </div>

          <div class="settings-row">
            <div class="settings-row-label">
              <span class="settings-row-title">문서 용지 색감</span>
            </div>
            <div class="settings-row-control">
              <select class="settings-select" data-rhwp-set-select="paper_tone" aria-label="문서 용지 색감">
                <option value="white" ${prefs.paper_tone === 'white' ? 'selected' : ''}>원본 흰 용지</option>
                <option value="warm" ${prefs.paper_tone === 'warm' ? 'selected' : ''}>크림색 용지</option>
                <option value="dark" ${prefs.paper_tone === 'dark' ? 'selected' : ''}>어두운 반전</option>
              </select>
            </div>
          </div>

          <div class="settings-row">
            <div class="settings-row-label">
              <span class="settings-row-title">
                <span>문서 열 때 목록 닫기</span>
                <span class="settings-row-info" tabindex="0" role="img" aria-label="문서 열 때 목록 닫기 설명" data-tooltip="문서를 열면 목록 패널을 자동으로 닫습니다.">${api.icon('info', 13)}</span>
              </span>
            </div>
            <div class="settings-row-control ax-rhwp-switch-cell">
              <button type="button" class="pd-switch ${prefs.auto_close_inspector ? 'is-on' : ''}" role="switch" aria-checked="${prefs.auto_close_inspector}" aria-label="문서 열 때 목록 닫기" data-rhwp-set-switch="auto_close_inspector">
                <span class="pd-switch-knob"></span>
              </button>
            </div>
          </div>

          <div class="settings-row">
            <div class="settings-row-label">
              <span class="settings-row-title">하단 제어 바</span>
            </div>
            <div class="settings-row-control ax-rhwp-switch-cell">
              <button type="button" class="pd-switch ${prefs.show_bottom_controls ? 'is-on' : ''}" role="switch" aria-checked="${prefs.show_bottom_controls}" aria-label="하단 제어 바" data-rhwp-set-switch="show_bottom_controls">
                <span class="pd-switch-knob"></span>
              </button>
            </div>
          </div>
        </div>
      </div>
    `;

    el.querySelectorAll('[data-rhwp-set-select]').forEach((sel) => {
      sel.addEventListener('change', async () => {
        const key = sel.dataset.rhwpSetSelect;
        const prev = prefs[key];
        const next = sel.value;
        prefs[key] = next;
        if (!writeLocalPrefs()) {
          prefs[key] = prev;
          sel.value = prev;
          api.toast('이 브라우저에 설정을 저장할 수 없습니다.', 'error');
          return;
        }
        if (key === 'paper_tone') applyStageAppearance();
        if (key === 'default_zoom') applyDefaultZoomToCurrentDoc();
        if (key === 'font_mode') await refreshCurrentDocFontMode();
      });
    });

    el.querySelectorAll('[data-rhwp-set-switch]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const key = btn.dataset.rhwpSetSwitch;
        const on = !btn.classList.contains('is-on');
        prefs[key] = on;
        if (!writeLocalPrefs()) {
          prefs[key] = !on;
          api.toast('이 브라우저에 설정을 저장할 수 없습니다.', 'error');
          return;
        }
        btn.classList.toggle('is-on', on);
        btn.setAttribute('aria-checked', String(on));
        if (key === 'show_bottom_controls') renderFloatingControlBar();
      });
    });

    panel.setFooter([
      { label: '닫기', onClick: () => panel.close() },
    ]);
  }

  // 본체 첨부파일 뷰어 등록 (논문 상세·인스펙터·컬렉션 상세의 HWP/HWPX/HML 열기 버튼 직결)
  if (api.attachments && typeof api.attachments.registerViewer === 'function') {
    api.attachments.registerViewer(['hwp', 'hwpx', 'hml'], (info) => {
      openAttachmentItem({
        kind: info.kind === 'collection' ? 'collection' : 'paper',
        id: Number(info.id),
        paper_id: info.paperId || null,
        collection_id: info.collectionId || null,
        name: info.name || 'document.hwpx',
        ext: info.ext || 'hwpx',
        owner_title: info.ownerTitle || '',
      });
    }, { label: DEFAULT_APP_TITLE });
  }

  return {
    onLaunch(ctx) {
      const pid = (ctx && ctx.paperId) || (ctx && ctx.paperIds && ctx.paperIds[0]) || null;
      if (pid) syncSelectedPapers([pid]);
      else syncSelectedPapers();
      loadPrefs();
      openInspector();
    },

    settingsPanel: {
      render: renderSettings,
    },

    pageView: {
      layout: 'canvas',
      render(bodyEl, ctx) {
        mountStage(bodyEl, ctx);
      },
      onActivate(ctx) {
        st.pageCtx = ctx;
        st.pageActive = true;
        if (ctx && typeof ctx.setInspector === 'function') {
          ctx.setInspector(() => openInspector());
        }
        syncTopBarTitle();
        renderToolbar();
        syncInspectorFooter();
      },
      openInspector() {
        openInspector();
      },
      onDeactivate() {
        st.pageActive = false;
        syncInspectorFooter();
      },
      onRefresh() {
        fetchAttachments();
      },
      onClose() {
        st.pageActive = false;
        syncInspectorFooter();
        st.loadingDocName = '';
        abortPendingFetch();
        docLoadSeq++;
        removeKeyListener();
        disconnectViewportResizeObserver();
        cleanupPrintFrame();
        freeCurrentDoc();
        st.stageEl = null;
        st.pageCtx = null;
        renderInspectorList();
        cleanupSelectionListenerIfIdle();
      },
    },
  };
});
