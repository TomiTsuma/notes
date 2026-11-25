import React, { useState, useMemo, useEffect, useRef, useCallback } from 'react';
import { Document, Page, pdfjs } from 'react-pdf';
import { get as idbGet, set as idbSet } from 'idb-keyval';
import 'react-pdf/dist/Page/AnnotationLayer.css';
import 'react-pdf/dist/Page/TextLayer.css';
import { useAppStore } from '../../store/appStore';
import DrawingCanvas from './DrawingCanvas';
import TextLayerOverlay from './TextLayer';
import NotebookViewer from './NotebookViewer';
import { Tag } from '../UI/clio';

pdfjs.GlobalWorkerOptions.workerSrc = new URL(
  'pdfjs-dist/build/pdf.worker.min.mjs',
  import.meta.url
).toString();

// Native, streaming Blob -> data URL (no per-byte JS loop, no giant intermediate string in our own code).
const blobToDataUrl = (blob: Blob) =>
  new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });

// ---------------------------------------------------------------------------------------------------------
// Lazy page rendering
//
// Rendering every page of a PDF at once makes the browser hold one canvas + one text layer per page. A 38-page
// scan is enough to make iPad Safari kill the tab ("A problem repeatedly occurred on ..."), because iOS gives
// each tab a hard memory ceiling. So a page is only rendered while it is near the viewport; far pages are an
// empty box of the right height (so scrolling, page numbers and the annotation overlay keep their geometry),
// and react-pdf frees a page's canvas when it unmounts.
// ---------------------------------------------------------------------------------------------------------

/** Pages within this distance of the scroll viewport are rendered (1 = one viewport height above and below). */
const RENDER_AHEAD_MARGIN = '100% 0px';

/** Cap on pixels in one page canvas (width * height * dpr^2); the canvas is the main memory cost on iPad. */
const MAX_CANVAS_PIXELS = 4_000_000;

const pageDevicePixelRatio = (cssWidth: number, aspect: number) => {
  const cssPixels = Math.max(1, cssWidth * cssWidth * aspect);
  const budget = Math.sqrt(MAX_CANVAS_PIXELS / cssPixels);
  return Math.max(0.5, Math.min(window.devicePixelRatio || 1, 2, budget));
};

/** The fields of react-pdf's page callback that we use. */
interface PageInfo {
  pageNumber: number;
  width: number;
  height: number;
  originalWidth: number;
  originalHeight: number;
}

interface LazyPdfPageProps {
  pageNumber: number;
  width: number;
  /** height / width to reserve until this page's own size is known (taken from page 1). */
  aspect: number;
  scrollRootRef: React.RefObject<HTMLElement | null>;
  /** Render regardless of position (used while exporting, which reads every page's canvas). */
  forceRender: boolean;
  onLoadSuccess: (page: PageInfo) => void;
}

const LazyPdfPage: React.FC<LazyPdfPageProps> = ({ pageNumber, width, aspect, scrollRootRef, forceRender, onLoadSuccess }) => {
  const boxRef = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState(pageNumber <= 2); // first pages render immediately, no blank flash
  const [ownAspect, setOwnAspect] = useState<number | null>(null);

  useEffect(() => {
    const box = boxRef.current;
    if (!box) return;
    const observer = new IntersectionObserver(([entry]) => setNear(entry.isIntersecting), {
      root: scrollRootRef.current,
      rootMargin: RENDER_AHEAD_MARGIN,
    });
    observer.observe(box);
    return () => observer.disconnect();
  }, [scrollRootRef]);

  const shouldRender = near || forceRender;
  // `data-rendered` tells the export code which pages have drawn their canvas. It is written on the DOM node
  // (not kept in React state) so it can be reset when the page unmounts without a state update inside an effect.
  const markRendered = (value: boolean) => boxRef.current?.setAttribute('data-rendered', String(value));
  useEffect(() => {
    if (!shouldRender) markRendered(false);
  }, [shouldRender]);

  const effectiveAspect = ownAspect ?? aspect;
  const handleLoad = useCallback(
    (page: PageInfo) => {
      const w = page.originalWidth || page.width;
      const h = page.originalHeight || page.height;
      if (w && h) setOwnAspect(h / w);
      onLoadSuccess(page);
    },
    [onLoadSuccess]
  );

  return (
    <div
      ref={boxRef}
      data-rendered="false"
      style={{ width, minHeight: Math.round(width * effectiveAspect) }}
    >
      {shouldRender && (
        <Page
          pageNumber={pageNumber}
          width={width}
          devicePixelRatio={pageDevicePixelRatio(width, effectiveAspect)}
          onLoadSuccess={handleLoad}
          onRenderSuccess={() => markRendered(true)}
          renderTextLayer
          renderAnnotationLayer
        />
      )}
    </div>
  );
};

type SpreadMode = 'fit-width' | 'fit-page' | 'two-page' | 'custom';

const ZOOM_PRESETS = [50, 75, 90, 100, 110, 125, 140, 160, 180, 200, 250, 300];

const DocumentViewer: React.FC = () => {
  const {
    activeDocumentId,
    files,
    updateFile,
    tags,
    addTag,
    setFileTags,
    palmRejection,
    togglePalmRejection,
    splitViewMode,
    setSplitViewMode,
    targetPdfPage,
    setTargetPdfPage,
    triggerExportPdf,
    annotations,
    addNotebook,
    setActiveDocument,
  } = useAppStore();
  const [numPages, setNumPages] = useState<number | null>(null);
  const [overlayHeight, setOverlayHeight] = useState(0);
  // Object URL of the loaded PDF Blob, and any load error, each tagged with the file they belong to so that
  // switching files never shows the previous file's PDF or error (and no state reset is needed in an effect).
  const [pdfSource, setPdfSource] = useState<{ fileId: string; url: string } | null>(null);
  const [pdfError, setPdfError] = useState<{ fileId: string; message: string } | null>(null);
  const [exportingPdf, setExportingPdf] = useState(false);

  // Spread & Zoom states
  const [spreadMode, setSpreadMode] = useState<SpreadMode>('fit-width');
  const [customZoom, setCustomZoom] = useState<number>(100);
  const [containerDimensions, setContainerDimensions] = useState<{ width: number; height: number }>({ width: 0, height: 0 });
  const [basePageSize, setBasePageSize] = useState<{ width: number; height: number }>({ width: 595.28, height: 841.89 });
  const [currentPage, setCurrentPage] = useState<number>(1);
  const [jumpPageInput, setJumpPageInput] = useState<string>('1');

  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const pdfWrapperRef = useRef<HTMLDivElement>(null);
  const pdfContentRef = useRef<HTMLDivElement>(null);
  const pageRefs = useRef<Record<number, HTMLDivElement | null>>({});

  const file = files.find((f) => f.id === activeDocumentId);
  const pdfData = pdfSource && pdfSource.fileId === file?.id ? pdfSource.url : null;
  const loadError = pdfError && pdfError.fileId === file?.id ? pdfError.message : null;
  const fileIdForErrors = file?.id;
  const setLoadError = useCallback(
    (message: string | null) => setPdfError(message && fileIdForErrors ? { fileId: fileIdForErrors, message } : null),
    [fileIdForErrors]
  );

  // Load the PDF as a Blob and hand pdf.js an object URL, plus an offline copy in IndexedDB.
  //
  // This used to turn the whole file into a base64 string, cache that string, then decode it back byte by byte
  // with atob() into a Uint8Array: about five in-memory copies of the file before the first page rendered, which
  // by itself is a lot for a 15 MB PDF on an iPad. A Blob is one copy (and the browser may keep it on disk), and
  // pdf.js reads it from the object URL.
  useEffect(() => {
    if (!file?.id) return;
    const isPdf = !!file.type?.includes('pdf') || !!file.dataUrl?.startsWith('data:application/pdf');
    if (!isPdf) return;

    const fileId = file.id;
    const sourceUrl = file.dataUrl;
    const cacheKey = `clio-pdf-cache:${fileId}`;
    let cancelled = false;
    let objectUrl: string | null = null;

    const show = (blob: Blob) => {
      if (cancelled) return;
      objectUrl = URL.createObjectURL(blob);
      setPdfSource({ fileId, url: objectUrl });
    };

    (async () => {
      try {
        if (sourceUrl) {
          const res = await fetch(sourceUrl); // works for /api/files/<id>/content and for data: URLs
          if (res.ok) {
            const blob = await res.blob();
            idbSet(cacheKey, blob).catch(() => {});
            show(blob);
            // Other sources (blob:, http:) used to be converted to a data URL so the store could persist and
            // sync them. Keep that, using the native FileReader instead of a JS loop.
            if (!/^(\/api\/files\/|data:)/.test(sourceUrl)) {
              blobToDataUrl(blob)
                .then((dataUrl) => !cancelled && updateFile(fileId, { dataUrl }))
                .catch(() => {});
            }
            return;
          }
        }
      } catch {
        // Offline: fall back to the IndexedDB copy below.
      }
      try {
        // Older versions cached a base64 data-URL string; newer ones cache the Blob.
        const cached = await idbGet<Blob | string>(cacheKey);
        if (cached) {
          show(typeof cached === 'string' ? await (await fetch(cached)).blob() : cached);
          return;
        }
      } catch (e) {
        console.error('Offline PDF cache lookup failed:', e);
      }
      if (!cancelled) setPdfError({ fileId, message: 'PDF unavailable' });
    })();

    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [file?.id, file?.dataUrl, file?.type, updateFile]);

  // Observe scroll container dimensions to support responsive "Fit Width" spreading
  useEffect(() => {
    const el = scrollContainerRef.current;
    if (!el) return;
    const updateSize = () => {
      setContainerDimensions({
        width: el.clientWidth,
        height: el.clientHeight,
      });
    };
    updateSize();
    const ro = new ResizeObserver(updateSize);
    ro.observe(el);
    window.addEventListener('resize', updateSize);
    return () => {
      ro.disconnect();
      window.removeEventListener('resize', updateSize);
    };
  }, [file?.id]);

  // Track rendered overlay height
  useEffect(() => {
    const el = pdfContentRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setOverlayHeight(el.scrollHeight));
    ro.observe(el);
    return () => ro.disconnect();
  }, [numPages, spreadMode, customZoom]);

  // IntersectionObserver to keep currentPage updated during scrolling
  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container || !numPages) return;

    const observer = new IntersectionObserver(
      (entries) => {
        let maxRatio = 0;
        let visiblePage = currentPage;
        entries.forEach((entry) => {
          if (entry.intersectionRatio > maxRatio) {
            maxRatio = entry.intersectionRatio;
            const pageNum = Number(entry.target.getAttribute('data-page-number'));
            if (pageNum) visiblePage = pageNum;
          }
        });
        if (maxRatio > 0.25) {
          setCurrentPage(visiblePage);
          setJumpPageInput(String(visiblePage));
        }
      },
      { root: container, threshold: [0.1, 0.25, 0.5, 0.8] }
    );

    for (let i = 1; i <= numPages; i++) {
      const el = pageRefs.current[i];
      if (el) observer.observe(el);
    }

    return () => observer.disconnect();
  }, [numPages, spreadMode]);

  // Compute responsive page width and effective scale
  const { computedPageWidth, effectiveScale } = useMemo(() => {
    const baseW = basePageSize.width || 595.28;
    const baseH = basePageSize.height || 841.89;
    // Provide 48px breathing room (24px left + 24px right) for spread-out reading
    const availW = Math.max(360, (containerDimensions.width || 900) - 48);
    const availH = Math.max(360, (containerDimensions.height || 700) - 64);

    let w = baseW;
    const sPageW = Math.max(320, Math.floor((availW - 20) / 2));

    if (spreadMode === 'fit-width') {
      w = availW;
    } else if (spreadMode === 'fit-page') {
      const aspect = baseW / baseH;
      w = Math.min(availW, availH * aspect);
    } else if (spreadMode === 'two-page') {
      w = sPageW;
    } else if (spreadMode === 'custom') {
      w = Math.round(baseW * (customZoom / 100));
    }

    const computedW = Math.round(w);
    const scale = computedW / baseW;
    return {
      computedPageWidth: computedW,
      effectiveScale: scale > 0 ? scale : 1,
    };
  }, [basePageSize, containerDimensions, spreadMode, customZoom]);

  const baseOverlayHeight = useMemo(() => {
    if (!effectiveScale || effectiveScale <= 0) return overlayHeight;
    return overlayHeight / effectiveScale;
  }, [overlayHeight, effectiveScale]);

  const [txtContent, setTxtContent] = useState<string>('');

  useEffect(() => {
    if (file?.type !== 'txt') return;
    const url = file.dataUrl;
    if (!url) {
      setTxtContent('');
      return;
    }
    if (url.startsWith('data:')) {
      setTxtContent(atob(url.split(',')[1] || ''));
      return;
    }
    if (url.startsWith('/api/files/')) {
      fetch(url)
        .then((r) => r.text())
        .then(setTxtContent)
        .catch(() => setTxtContent(''));
    }
  }, [file?.id, file?.type, file?.dataUrl]);

  const pdfFallback = loadError ? (
    <div style={{ padding: 20, color: 'var(--danger)' }}>{loadError}</div>
  ) : (
    <div style={{ padding: 40, textAlign: 'center', color: 'var(--ink-2)', fontFamily: 'var(--font-sans)' }}>Loading PDF…</div>
  );
  const pageAspect = basePageSize.height / basePageSize.width;

  const onDocumentLoadSuccess = useCallback(({ numPages: n }: { numPages: number }) => {
    setNumPages(n);
    setLoadError(null);
    setCurrentPage(1);
    setJumpPageInput('1');
  }, [setLoadError]);

  const onPageLoadSuccess = useCallback((page: any) => {
    if (page.pageNumber === 1) {
      const w = page.originalWidth || page.width;
      const h = page.originalHeight || page.height;
      if (w && h) {
        setBasePageSize({ width: w, height: h });
      }
    }
  }, []);

  const scrollToPage = useCallback((pageNum: number) => {
    const clamped = Math.max(1, Math.min(numPages || 1, pageNum));
    const el = pageRefs.current[clamped];
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'start' });
      setCurrentPage(clamped);
      setJumpPageInput(String(clamped));
    }
  }, [numPages]);

  // Deep-link page jump when navigating from Mind Map or Command Palette
  useEffect(() => {
    if (!targetPdfPage || !file || targetPdfPage.docId !== file.id || !numPages) return;
    const timer = setTimeout(() => {
      scrollToPage(targetPdfPage.page);
      setTargetPdfPage(null);
    }, 180);
    return () => clearTimeout(timer);
  }, [targetPdfPage, file, numPages, scrollToPage, setTargetPdfPage]);

  // Two-finger pinch-to-zoom on the PDF scroll container
  const pinchStartDistRef = useRef<number | null>(null);
  const pinchStartZoomRef = useRef<number>(100);
  useEffect(() => {
    const el = scrollContainerRef.current;
    if (!el) return;

    const getTouchDist = (t1: Touch, t2: Touch) =>
      Math.hypot(t2.clientX - t1.clientX, t2.clientY - t1.clientY);

    const onTouchStart = (e: TouchEvent) => {
      if (e.touches.length === 2) {
        pinchStartDistRef.current = getTouchDist(e.touches[0], e.touches[1]);
        pinchStartZoomRef.current = Math.round(effectiveScale * 100);
      }
    };

    const onTouchMove = (e: TouchEvent) => {
      if (e.touches.length === 2 && pinchStartDistRef.current) {
        if (e.cancelable) e.preventDefault();
        const dist = getTouchDist(e.touches[0], e.touches[1]);
        const ratio = dist / pinchStartDistRef.current;
        const nextZoom = Math.max(40, Math.min(400, Math.round(pinchStartZoomRef.current * ratio)));
        setSpreadMode('custom');
        setCustomZoom(nextZoom);
      }
    };

    const onTouchEnd = () => {
      pinchStartDistRef.current = null;
    };

    el.addEventListener('touchstart', onTouchStart, { passive: true });
    el.addEventListener('touchmove', onTouchMove, { passive: false });
    el.addEventListener('touchend', onTouchEnd, { passive: true });
    return () => {
      el.removeEventListener('touchstart', onTouchStart);
      el.removeEventListener('touchmove', onTouchMove);
      el.removeEventListener('touchend', onTouchEnd);
    };
  }, [effectiveScale]);

  // Export Annotated PDF (composites PDF page canvases + vector strokes + text annotations)
  const handleExportAnnotatedPdf = useCallback(async () => {
    if (!file || exportingPdf) return;
    setExportingPdf(true);
    try {
      // Pages away from the viewport are not rendered (see LazyPdfPage). exportingPdf forces them all to render;
      // wait until every page has drawn its canvas. This is the one place the whole document is in memory at
      // once, so exporting a very large PDF on an iPad can still run out of memory.
      const allRendered = () => {
        const cards = document.querySelectorAll('.cl-pdf-page-card');
        return cards.length > 0 && Array.from(cards).every((c) => c.querySelector('[data-rendered="true"]'));
      };
      const deadline = Date.now() + 120_000;
      while (!allRendered() && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 200));
      }

      const pageCards = Array.from(document.querySelectorAll('.cl-pdf-page-card')) as HTMLElement[];
      if (pageCards.length === 0) return;

      const docAnn = annotations[file.id] || { strokes: [], textElements: [] };
      const wrapperRect = pdfWrapperRef.current?.getBoundingClientRect();
      const s = effectiveScale || 1;
      const pageDataUrls: { pageNum: number; dataUrl: string; width: number; height: number }[] = [];

      for (const card of pageCards) {
        const pageNum = Number(card.getAttribute('data-page-number')) || 1;
        const pdfCanvas = card.querySelector('canvas') as HTMLCanvasElement | null;
        if (!pdfCanvas) continue;

        const out = document.createElement('canvas');
        out.width = pdfCanvas.width;
        out.height = pdfCanvas.height;
        const ctx = out.getContext('2d');
        if (!ctx) continue;

        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, out.width, out.height);
        ctx.drawImage(pdfCanvas, 0, 0);

        const cardRect = card.getBoundingClientRect();
        const pageOffsetTopUnscaled = wrapperRect ? (cardRect.top - wrapperRect.top) / s : 0;
        const pageOffsetLeftUnscaled = wrapperRect ? (cardRect.left - wrapperRect.left) / s : 0;
        const canvasScale = out.width / Math.max(1, cardRect.width / s);

        // Render vector strokes belonging to this page
        for (const stroke of docAnn.strokes || []) {
          if (!stroke.points || stroke.points.length === 0) continue;
          ctx.save();
          ctx.globalAlpha = stroke.tool === 'highlighter' ? 0.35 : 1;
          ctx.strokeStyle = stroke.color;
          ctx.fillStyle = stroke.color;
          ctx.lineWidth = stroke.size * canvasScale;
          ctx.lineCap = 'round';
          ctx.lineJoin = 'round';

          if (stroke.points.length === 1) {
            const [px, py] = stroke.points[0];
            ctx.beginPath();
            ctx.arc(
              (px - pageOffsetLeftUnscaled) * canvasScale,
              (py - pageOffsetTopUnscaled) * canvasScale,
              Math.max((stroke.size * canvasScale) / 2, 2),
              0,
              Math.PI * 2
            );
            ctx.fill();
          } else {
            ctx.beginPath();
            stroke.points.forEach(([px, py], idx) => {
              const cx = (px - pageOffsetLeftUnscaled) * canvasScale;
              const cy = (py - pageOffsetTopUnscaled) * canvasScale;
              if (idx === 0) ctx.moveTo(cx, cy);
              else ctx.lineTo(cx, cy);
            });
            ctx.stroke();
          }
          ctx.restore();
        }

        // Render text & sticky notes belonging to this page
        for (const te of docAnn.textElements || []) {
          if (!te.text) continue;
          const localX = (te.x - pageOffsetLeftUnscaled) * canvasScale;
          const localY = (te.y - pageOffsetTopUnscaled) * canvasScale;
          if (localY < -50 || localY > out.height + 50) continue;
          ctx.save();
          if (te.type === 'sticky') {
            ctx.fillStyle = '#fff8b5';
            ctx.fillRect(localX, localY, 200 * canvasScale, 90 * canvasScale);
          }
          ctx.fillStyle = '#1c1c1e';
          ctx.font = `${Math.round(13 * canvasScale)}px sans-serif`;
          ctx.fillText(te.text.slice(0, 120), localX + 8 * canvasScale, localY + 24 * canvasScale);
          ctx.restore();
        }

        pageDataUrls.push({
          pageNum,
          dataUrl: out.toDataURL('image/png'),
          width: out.width,
          height: out.height,
        });
      }

      const printWin = window.open('', '_blank');
      if (printWin) {
        const cleanTitle = file.name.replace(/\.pdf$/i, '') + ' (Annotated)';
        printWin.document.write(`<!DOCTYPE html>
<html>
<head>
  <title>${cleanTitle}</title>
  <style>
    @page { margin: 0; }
    body { margin: 0; background: #1e1e1e; display: flex; flex-direction: column; align-items: center; font-family: system-ui, sans-serif; }
    .toolbar { position: sticky; top: 0; width: 100%; background: #111; color: #fff; padding: 10px 20px; display: flex; justify-content: space-between; align-items: center; box-sizing: border-box; z-index: 10; }
    .toolbar button { background: #0a7aff; color: #fff; border: none; padding: 8px 16px; border-radius: 6px; font-weight: 600; cursor: pointer; }
    .page-img { max-width: 100%; height: auto; display: block; margin: 12px auto; box-shadow: 0 4px 20px rgba(0,0,0,0.4); background: #fff; page-break-after: always; }
    @media print {
      body { background: #fff; }
      .toolbar { display: none; }
      .page-img { margin: 0; box-shadow: none; width: 100%; }
    }
  </style>
</head>
<body>
  <div class="toolbar">
    <span><b>${cleanTitle}</b> · ${pageDataUrls.length} annotated page(s)</span>
    <button onclick="window.print()">Save as PDF / Print</button>
  </div>
  ${pageDataUrls.map((p) => `<img class="page-img" src="${p.dataUrl}" alt="Page ${p.pageNum}" />`).join('\n')}
</body>
</html>`);
        printWin.document.close();
      }
    } finally {
      setExportingPdf(false);
    }
  }, [file, exportingPdf, annotations, effectiveScale]);

  const lastExportTriggerRef = useRef(triggerExportPdf);
  useEffect(() => {
    if (triggerExportPdf !== lastExportTriggerRef.current) {
      lastExportTriggerRef.current = triggerExportPdf;
      handleExportAnnotatedPdf();
    }
  }, [triggerExportPdf, handleExportAnnotatedPdf]);

  const handleZoomIn = useCallback(() => {
    setSpreadMode('custom');
    const currentPercent = Math.round(effectiveScale * 100);
    const next = ZOOM_PRESETS.find((s) => s > currentPercent + 5) || Math.min(400, currentPercent + 25);
    setCustomZoom(next);
  }, [effectiveScale]);

  const handleZoomOut = useCallback(() => {
    setSpreadMode('custom');
    const currentPercent = Math.round(effectiveScale * 100);
    const prev = [...ZOOM_PRESETS].reverse().find((s) => s < currentPercent - 5) || Math.max(40, currentPercent - 25);
    setCustomZoom(prev);
  }, [effectiveScale]);

  const handleFitWidth = useCallback(() => {
    setSpreadMode('fit-width');
  }, []);

  const handleFitPage = useCallback(() => {
    setSpreadMode('fit-page');
  }, []);

  const handleTwoPageSpread = useCallback(() => {
    setSpreadMode((prev) => (prev === 'two-page' ? 'fit-width' : 'two-page'));
  }, []);

  // Keyboard shortcuts (Cmd +, Cmd -, Cmd 0, Cmd 9, Cmd 2)
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const activeTag = (e.target as HTMLElement)?.tagName;
      if (activeTag === 'INPUT' || activeTag === 'TEXTAREA') return;

      if ((e.metaKey || e.ctrlKey) && (e.key === '=' || e.key === '+')) {
        e.preventDefault();
        handleZoomIn();
      } else if ((e.metaKey || e.ctrlKey) && e.key === '-') {
        e.preventDefault();
        handleZoomOut();
      } else if ((e.metaKey || e.ctrlKey) && e.key === '0') {
        e.preventDefault();
        handleFitWidth();
      } else if ((e.metaKey || e.ctrlKey) && e.key === '9') {
        e.preventDefault();
        handleFitPage();
      } else if ((e.metaKey || e.ctrlKey) && e.key === '2') {
        e.preventDefault();
        handleTwoPageSpread();
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [handleZoomIn, handleZoomOut, handleFitWidth, handleFitPage, handleTwoPageSpread]);

  // Ctrl/Cmd + Wheel to zoom smoothly
  const handleWheel = (e: React.WheelEvent) => {
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      const delta = e.deltaY > 0 ? -12 : 12;
      const currentPercent = Math.round(effectiveScale * 100);
      const newZoom = Math.max(40, Math.min(400, currentPercent + delta));
      setSpreadMode('custom');
      setCustomZoom(newZoom);
    }
  };

  const currentFileTags = (file?.tags || []).map((tagName) => {
    const found = tags.find((t) => t.name === tagName);
    return { name: tagName, color: found?.color || 'sky' };
  });

  const handleAddTag = () => {
    if (!file) return;
    const name = prompt('Tag name:');
    if (!name) return;
    const clean = name.replace(/^#/, '').trim();
    if (!clean) return;
    addTag({ id: 'tag-' + Date.now(), name: clean, color: 'sky', createdAt: new Date().toISOString() });
    setFileTags(file.id, [...(file.tags || []), clean]);
  };

  const handleRemoveTag = (tagName: string) => {
    if (!file) return;
    setFileTags(
      file.id,
      (file.tags || []).filter((t) => t !== tagName)
    );
  };

  // 2-Page spread pairing
  const pagePairs = useMemo(() => {
    if (!numPages) return [];
    const pairs: number[][] = [];
    for (let i = 1; i <= numPages; i += 2) {
      if (i + 1 <= numPages) {
        pairs.push([i, i + 1]);
      } else {
        pairs.push([i]);
      }
    }
    return pairs;
  }, [numPages]);

  const isNotebook =
    file?.type === 'notebook' ||
    files.some(
      (f) =>
        f.type === 'notebook' &&
        (f.id === activeDocumentId || (f.notebookPageIds || []).includes(activeDocumentId || ''))
    );

  if (isNotebook || !file) {
    return <NotebookViewer />;
  }

  if (file.type === 'txt') {
    return (
      <div style={{ flex: 1, display: 'flex', flexDirection: 'column', height: '100%', overflow: 'hidden' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '8px 16px', borderBottom: '1px solid var(--line)', background: 'var(--surface)', flexWrap: 'wrap' }}>
          {currentFileTags.map((t) => (
            <Tag key={t.name} tone={t.color} onRemove={() => handleRemoveTag(t.name)}>
              #{t.name}
            </Tag>
          ))}
          <button
            onClick={handleAddTag}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 4,
              height: 22,
              padding: '0 8px',
              borderRadius: 'var(--radius-xs)',
              border: '1px dashed var(--line-strong)',
              fontSize: 12,
              color: 'var(--ink-2)',
              background: 'transparent',
              cursor: 'pointer',
            }}
          >
            + Add tag
          </button>
        </div>
        <div style={{ flex: 1, overflow: 'auto', padding: 32, position: 'relative' }}>
          <div
            style={{
              maxWidth: 720,
              margin: '0 auto',
              background: 'var(--surface-raised)',
              border: '1px solid var(--line)',
              borderRadius: 'var(--radius-lg)',
              padding: '32px 40px',
              boxShadow: 'var(--shadow-card)',
            }}
          >
            <h2 style={{ fontFamily: 'var(--font-serif)', marginBottom: 16 }}>{file.name}</h2>
            <pre style={{ fontFamily: 'var(--font-mono)', fontSize: 13, lineHeight: 1.6, whiteSpace: 'pre-wrap' }}>{txtContent}</pre>
          </div>
          <TextLayerOverlay documentId={file.id} />
          <DrawingCanvas documentId={file.id} width={800} height={Math.max(800, overlayHeight)} />
        </div>
      </div>
    );
  }

  const effectivePercent = Math.round(effectiveScale * 100);

  return (
    <div style={{ flex: 1, display: 'flex', flexDirection: 'column', height: '100%', overflow: 'hidden' }}>
      {/* Top Bar with Tags + PDF Spread & Zoom Controls */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          padding: '6px 16px',
          borderBottom: '1px solid var(--line)',
          background: 'var(--surface)',
          minHeight: 42,
          flexShrink: 0,
          gap: 12,
          flexWrap: 'wrap',
          zIndex: 30,
        }}
      >
        {/* Left: Notebook Switcher + Tags */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
          <button
            onClick={() => {
              const existingNb = files.find((f) => f.type === 'notebook');
              if (existingNb) {
                const firstPage = existingNb.notebookPageIds?.[0] || existingNb.id;
                setActiveDocument(firstPage);
              } else {
                const name = prompt('New notebook title:', 'Research Notes');
                if (name && name.trim()) {
                  addNotebook(name.trim());
                }
              }
            }}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 5,
              height: 26,
              padding: '0 10px',
              borderRadius: 'var(--radius-xs)',
              border: '1px solid var(--line-strong)',
              fontSize: 12,
              fontWeight: 600,
              color: 'var(--ink)',
              background: 'var(--surface-raised)',
              cursor: 'pointer',
            }}
            title="Switch to standalone lined Notebook (without PDF)"
          >
            📓 {files.some((f) => f.type === 'notebook') ? 'Open Notebook' : '+ New Notebook'}
          </button>
          {currentFileTags.map((t) => (
            <Tag key={t.name} tone={t.color} onRemove={() => handleRemoveTag(t.name)}>
              #{t.name}
            </Tag>
          ))}
          <button
            onClick={handleAddTag}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 4,
              height: 22,
              padding: '0 8px',
              borderRadius: 'var(--radius-xs)',
              border: '1px dashed var(--line-strong)',
              fontSize: 12,
              color: 'var(--ink-2)',
              background: 'transparent',
              cursor: 'pointer',
            }}
          >
            + Add tag
          </button>
        </div>

        {/* Right: PDF Spread & View Controls */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          {/* Touch Scroll Only Toggle (ON by default) */}
          <button
            onClick={togglePalmRejection}
            title={
              palmRejection
                ? 'Touch Scroll is ON: touching anywhere on the PDF scrolls (use stylus/mouse to draw). Click to toggle OFF.'
                : 'Touch Scroll is OFF: touching the PDF draws with the active tool. Click to toggle ON.'
            }
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 5,
              padding: '4px 10px',
              borderRadius: '6px',
              border: palmRejection ? '1px solid rgba(10, 122, 255, 0.35)' : '1px solid var(--line)',
              cursor: 'pointer',
              fontSize: 12,
              fontWeight: 600,
              background: palmRejection ? 'rgba(10, 122, 255, 0.12)' : 'var(--bg-inset, rgba(0,0,0,0.05))',
              color: palmRejection ? 'var(--accent-color, #007aff)' : 'var(--text-secondary, #86868b)',
              transition: 'all 0.15s ease',
            }}
          >
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M18 11V6a2 2 0 0 0-2-2v0a2 2 0 0 0-2 2v0" />
              <path d="M14 10V4a2 2 0 0 0-2-2v0a2 2 0 0 0-2 2v2" />
              <path d="M10 10.5V6a2 2 0 0 0-2-2v0a2 2 0 0 0-2 2v8" />
              <path d="M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-5.99-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L7 15" />
            </svg>
            <span>Touch Scroll: {palmRejection ? 'ON' : 'OFF'}</span>
          </button>

          {/* Split-Screen Mode Selector (PDF + Mind Map / Notebook) */}
          <div
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              background: 'var(--bg-inset, rgba(0,0,0,0.05))',
              padding: '2px',
              borderRadius: '6px',
              gap: 2,
            }}
          >
            <button
              onClick={() => setSplitViewMode(splitViewMode === 'mindmap' ? 'none' : 'mindmap')}
              title="Toggle Split Screen: PDF + Mind Map"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
                padding: '4px 8px',
                borderRadius: '4px',
                border: 'none',
                cursor: 'pointer',
                fontSize: 11.5,
                fontWeight: 600,
                background: splitViewMode === 'mindmap' ? 'var(--bg-surface-solid, #ffffff)' : 'transparent',
                color: splitViewMode === 'mindmap' ? 'var(--accent-color, #007aff)' : 'var(--text-secondary, #86868b)',
                boxShadow: splitViewMode === 'mindmap' ? '0 1px 3px rgba(0,0,0,0.1)' : 'none',
              }}
            >
              <span>Split: Mind Map</span>
            </button>
            <button
              onClick={() => setSplitViewMode(splitViewMode === 'notebook' ? 'none' : 'notebook')}
              title="Toggle Split Screen: PDF + Notebook"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
                padding: '4px 8px',
                borderRadius: '4px',
                border: 'none',
                cursor: 'pointer',
                fontSize: 11.5,
                fontWeight: 600,
                background: splitViewMode === 'notebook' ? 'var(--bg-surface-solid, #ffffff)' : 'transparent',
                color: splitViewMode === 'notebook' ? 'var(--accent-color, #007aff)' : 'var(--text-secondary, #86868b)',
                boxShadow: splitViewMode === 'notebook' ? '0 1px 3px rgba(0,0,0,0.1)' : 'none',
              }}
            >
              <span>Split: Notebook</span>
            </button>
          </div>

          {/* Export Annotated PDF Button */}
          <button
            onClick={handleExportAnnotatedPdf}
            disabled={exportingPdf}
            title="Export PDF with flattened highlights, pen strokes, and sticky notes"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 5,
              padding: '4px 9px',
              borderRadius: '6px',
              border: '1px solid var(--line)',
              cursor: exportingPdf ? 'wait' : 'pointer',
              fontSize: 11.5,
              fontWeight: 600,
              background: 'var(--bg-inset, rgba(0,0,0,0.05))',
              color: 'var(--text-primary)',
            }}
          >
            <span>{exportingPdf ? 'Exporting…' : 'Export Annotated'}</span>
          </button>

          {/* Mode Switchers */}
          <div
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              background: 'var(--bg-inset, rgba(0,0,0,0.05))',
              padding: '2px',
              borderRadius: '6px',
              gap: 2,
            }}
          >
            {/* Spread / Fit Width */}
            <button
              onClick={handleFitWidth}
              title="Spread out across screen (Fit Width) [⌘0]"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 5,
                padding: '4px 8px',
                borderRadius: '4px',
                border: 'none',
                cursor: 'pointer',
                fontSize: 12,
                fontWeight: 600,
                background: spreadMode === 'fit-width' ? 'var(--bg-surface-solid, #ffffff)' : 'transparent',
                color: spreadMode === 'fit-width' ? 'var(--accent-color, #007aff)' : 'var(--text-secondary, #86868b)',
                boxShadow: spreadMode === 'fit-width' ? '0 1px 3px rgba(0,0,0,0.1)' : 'none',
                transition: 'all 0.15s ease',
              }}
            >
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                <polyline points="15 3 21 3 21 9" />
                <polyline points="9 21 3 21 3 15" />
                <line x1="21" y1="3" x2="14" y2="10" />
                <line x1="3" y1="21" x2="10" y2="14" />
              </svg>
              <span>Fit Width</span>
            </button>

            {/* 2-Page Spread */}
            <button
              onClick={handleTwoPageSpread}
              title="Two-Page Side-by-Side Spread [⌘2]"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 5,
                padding: '4px 8px',
                borderRadius: '4px',
                border: 'none',
                cursor: 'pointer',
                fontSize: 12,
                fontWeight: 600,
                background: spreadMode === 'two-page' ? 'var(--bg-surface-solid, #ffffff)' : 'transparent',
                color: spreadMode === 'two-page' ? 'var(--accent-color, #007aff)' : 'var(--text-secondary, #86868b)',
                boxShadow: spreadMode === 'two-page' ? '0 1px 3px rgba(0,0,0,0.1)' : 'none',
                transition: 'all 0.15s ease',
              }}
            >
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <rect x="3" y="4" width="8" height="16" rx="1" />
                <rect x="13" y="4" width="8" height="16" rx="1" />
              </svg>
              <span>2-Page</span>
            </button>

            {/* Fit Page */}
            <button
              onClick={handleFitPage}
              title="Fit Entire Page in View [⌘9]"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 5,
                padding: '4px 8px',
                borderRadius: '4px',
                border: 'none',
                cursor: 'pointer',
                fontSize: 12,
                fontWeight: 600,
                background: spreadMode === 'fit-page' ? 'var(--bg-surface-solid, #ffffff)' : 'transparent',
                color: spreadMode === 'fit-page' ? 'var(--accent-color, #007aff)' : 'var(--text-secondary, #86868b)',
                boxShadow: spreadMode === 'fit-page' ? '0 1px 3px rgba(0,0,0,0.1)' : 'none',
                transition: 'all 0.15s ease',
              }}
            >
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <polyline points="8 3 4 3 4 7" />
                <polyline points="4 17 4 21 8 21" />
                <polyline points="16 3 20 3 20 7" />
                <polyline points="20 17 20 21 16 21" />
              </svg>
              <span>Fit Page</span>
            </button>
          </div>

          {/* Zoom controls */}
          <div
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              background: 'var(--bg-inset, rgba(0,0,0,0.05))',
              borderRadius: '6px',
              padding: '2px',
              gap: 2,
            }}
          >
            <button
              onClick={handleZoomOut}
              title="Zoom Out [⌘-]"
              style={{
                width: 24,
                height: 24,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                borderRadius: '4px',
                border: 'none',
                background: 'transparent',
                color: 'var(--text-primary)',
                cursor: 'pointer',
              }}
            >
              <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round">
                <line x1="5" y1="12" x2="19" y2="12" />
              </svg>
            </button>

            {/* Zoom presets dropdown */}
            <select
              value={spreadMode === 'fit-width' ? 'fit-width' : spreadMode === 'two-page' ? 'two-page' : spreadMode === 'fit-page' ? 'fit-page' : effectivePercent}
              onChange={(e) => {
                const val = e.target.value;
                if (val === 'fit-width') handleFitWidth();
                else if (val === 'two-page') handleTwoPageSpread();
                else if (val === 'fit-page') handleFitPage();
                else {
                  setSpreadMode('custom');
                  setCustomZoom(Number(val));
                }
              }}
              style={{
                border: 'none',
                background: 'transparent',
                fontSize: 11,
                fontWeight: 600,
                color: 'var(--text-primary)',
                cursor: 'pointer',
                padding: '2px 4px',
                outline: 'none',
                fontFamily: 'inherit',
              }}
              title="Select Zoom Preset"
            >
              <option value="fit-width">Fit Width ({effectivePercent}%)</option>
              <option value="two-page">2-Page Spread</option>
              <option value="fit-page">Fit Page</option>
              <option value={50}>50%</option>
              <option value={75}>75%</option>
              <option value={100}>100% (Actual)</option>
              <option value={125}>125%</option>
              <option value={150}>150%</option>
              <option value={175}>175%</option>
              <option value={200}>200%</option>
              <option value={250}>250%</option>
              <option value={300}>300%</option>
            </select>

            <button
              onClick={handleZoomIn}
              title="Zoom In [⌘+]"
              style={{
                width: 24,
                height: 24,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                borderRadius: '4px',
                border: 'none',
                background: 'transparent',
                color: 'var(--text-primary)',
                cursor: 'pointer',
              }}
            >
              <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round">
                <line x1="12" y1="5" x2="12" y2="19" />
                <line x1="5" y1="12" x2="19" y2="12" />
              </svg>
            </button>
          </div>

          {/* Page navigation */}
          {numPages && numPages > 0 && (
            <div
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                background: 'var(--bg-inset, rgba(0,0,0,0.05))',
                borderRadius: '6px',
                padding: '2px 4px',
                gap: 4,
                fontSize: 11,
                fontWeight: 600,
                color: 'var(--text-primary)',
              }}
            >
              <button
                onClick={() => scrollToPage(currentPage - 1)}
                disabled={currentPage <= 1}
                title="Previous Page"
                style={{
                  width: 22,
                  height: 22,
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  borderRadius: '4px',
                  border: 'none',
                  background: 'transparent',
                  color: currentPage <= 1 ? 'var(--text-secondary)' : 'var(--text-primary)',
                  cursor: currentPage <= 1 ? 'default' : 'pointer',
                  opacity: currentPage <= 1 ? 0.4 : 1,
                }}
              >
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                  <polyline points="15 18 9 12 15 6" />
                </svg>
              </button>

              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  const target = parseInt(jumpPageInput, 10);
                  if (!isNaN(target)) scrollToPage(target);
                }}
                style={{ display: 'inline-flex', alignItems: 'center', gap: 2 }}
              >
                <input
                  type="text"
                  value={jumpPageInput}
                  onChange={(e) => setJumpPageInput(e.target.value)}
                  onBlur={() => {
                    const target = parseInt(jumpPageInput, 10);
                    if (!isNaN(target)) scrollToPage(target);
                    else setJumpPageInput(String(currentPage));
                  }}
                  style={{
                    width: 28,
                    textAlign: 'center',
                    padding: '2px 0',
                    fontSize: 11,
                    fontWeight: 700,
                    borderRadius: '4px',
                    border: '1px solid var(--border-color)',
                    background: 'var(--bg-surface-solid, #ffffff)',
                    color: 'var(--text-primary)',
                    outline: 'none',
                  }}
                />
                <span style={{ color: 'var(--text-secondary)', fontWeight: 500 }}>/ {numPages}</span>
              </form>

              <button
                onClick={() => scrollToPage(currentPage + 1)}
                disabled={currentPage >= numPages}
                title="Next Page"
                style={{
                  width: 22,
                  height: 22,
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  borderRadius: '4px',
                  border: 'none',
                  background: 'transparent',
                  color: currentPage >= numPages ? 'var(--text-secondary)' : 'var(--text-primary)',
                  cursor: currentPage >= numPages ? 'default' : 'pointer',
                  opacity: currentPage >= numPages ? 0.4 : 1,
                }}
              >
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                  <polyline points="9 18 15 12 9 6" />
                </svg>
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Main PDF Scroll Container */}
      <div
        ref={scrollContainerRef}
        onWheel={handleWheel}
        style={{
          flex: 1,
          overflowY: 'auto',
          overflowX: 'auto',
          WebkitOverflowScrolling: 'touch',
          touchAction: 'pan-x pan-y',
          display: 'flex',
          justifyContent: 'center',
          alignItems: 'flex-start',
          position: 'relative',
          padding: '24px 24px 80px',
          backgroundColor: 'var(--bg-viewer, #161618)',
        }}
      >
        {/* Single Page / Continuous Spread Mode (Supports Full In-Place Vector Annotations) */}
        {spreadMode !== 'two-page' ? (
          <div
            ref={pdfWrapperRef}
            style={{
              position: 'relative',
              display: 'inline-block',
              width: computedPageWidth,
              touchAction: palmRejection ? 'pan-x pan-y' : 'none',
            }}
          >
            <div ref={pdfContentRef} style={{ display: 'flow-root' }}>
              {pdfData ? (
                <Document
                  file={pdfData}
                  onLoadSuccess={onDocumentLoadSuccess}
                  onLoadError={(e) => setLoadError(`Could not open PDF: ${e.message}`)}
                  loading={pdfFallback}
                >
                  {Array.from(new Array(numPages || 0), (_, index) => {
                    const pageNum = index + 1;
                    return (
                      <div
                        key={`page_${pageNum}`}
                        ref={(el) => {
                          pageRefs.current[pageNum] = el;
                        }}
                        data-page-number={pageNum}
                        className="cl-pdf-page-card"
                        style={{
                          position: 'relative',
                          marginBottom: 24,
                          borderRadius: 4,
                          boxShadow: '0 4px 24px rgba(0,0,0,0.18), 0 0 0 1px rgba(0,0,0,0.08)',
                          backgroundColor: '#ffffff',
                          overflow: 'hidden',
                        }}
                      >
                        <LazyPdfPage
                          pageNumber={pageNum}
                          width={computedPageWidth}
                          aspect={pageAspect}
                          scrollRootRef={scrollContainerRef}
                          forceRender={exportingPdf}
                          onLoadSuccess={onPageLoadSuccess}
                        />
                        {/* Page number badge */}
                        <div
                          style={{
                            position: 'absolute',
                            bottom: 8,
                            right: 12,
                            fontSize: 11,
                            fontWeight: 700,
                            color: '#888',
                            pointerEvents: 'none',
                            userSelect: 'none',
                            background: 'rgba(255, 255, 255, 0.85)',
                            padding: '2px 8px',
                            borderRadius: 4,
                            boxShadow: '0 1px 3px rgba(0,0,0,0.1)',
                          }}
                        >
                          {pageNum} / {numPages}
                        </div>
                      </div>
                    );
                  })}
                </Document>
              ) : (
                pdfFallback
              )}
            </div>

            {/* Scaled vector annotations */}
            <DrawingCanvas
              documentId={file.id}
              scale={effectiveScale}
              baseWidth={basePageSize.width}
              baseHeight={baseOverlayHeight}
            />
            <TextLayerOverlay
              documentId={file.id}
              scale={effectiveScale}
              baseWidth={basePageSize.width}
              baseHeight={baseOverlayHeight}
            />
          </div>
        ) : (
          /* 2-Page Spread Mode (Side-by-side reading layout across wide screens) */
          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 24, width: '100%' }}>
            {pdfData ? (
              <Document
                file={pdfData}
                onLoadSuccess={onDocumentLoadSuccess}
                onLoadError={(e) => setLoadError(`Could not open PDF: ${e.message}`)}
                loading={pdfFallback}
              >
                {pagePairs.map((pair, pairIdx) => (
                  <div
                    key={`pair_${pairIdx}`}
                    style={{
                      display: 'flex',
                      flexDirection: 'row',
                      gap: 20,
                      justifyContent: 'center',
                      marginBottom: 24,
                    }}
                  >
                    {pair.map((pageNum) => (
                      <div
                        key={`page_${pageNum}`}
                        ref={(el) => {
                          pageRefs.current[pageNum] = el;
                        }}
                        data-page-number={pageNum}
                        className="cl-pdf-page-card"
                        style={{
                          position: 'relative',
                          borderRadius: 4,
                          boxShadow: '0 4px 24px rgba(0,0,0,0.18), 0 0 0 1px rgba(0,0,0,0.08)',
                          backgroundColor: '#ffffff',
                          overflow: 'hidden',
                          width: computedPageWidth,
                        }}
                      >
                        <LazyPdfPage
                          pageNumber={pageNum}
                          width={computedPageWidth}
                          aspect={pageAspect}
                          scrollRootRef={scrollContainerRef}
                          forceRender={exportingPdf}
                          onLoadSuccess={onPageLoadSuccess}
                        />
                        <div
                          style={{
                            position: 'absolute',
                            bottom: 8,
                            right: 12,
                            fontSize: 11,
                            fontWeight: 700,
                            color: '#888',
                            pointerEvents: 'none',
                            userSelect: 'none',
                            background: 'rgba(255, 255, 255, 0.85)',
                            padding: '2px 8px',
                            borderRadius: 4,
                            boxShadow: '0 1px 3px rgba(0,0,0,0.1)',
                          }}
                        >
                          {pageNum} / {numPages}
                        </div>
                      </div>
                    ))}
                  </div>
                ))}
              </Document>
            ) : (
              pdfFallback
            )}
          </div>
        )}
      </div>
    </div>
  );
};

export default DocumentViewer;
