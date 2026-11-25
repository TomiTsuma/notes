# PDF viewer: stop large PDFs crashing iPad Safari (251126)

## Symptom

Opening a large PDF on an iPad in Safari showed "A problem repeatedly occurred on https://chlio.ereuna.org".
Only the big PDF was affected (38 pages, 15.7 MB, 5,075 embedded images). Smaller PDFs (9-24 pages) were fine.
That Safari message is what iOS shows when it kills a tab for exceeding its memory limit and the page crashes
again on reload.

## Root cause (it was the browser tab, not the server)

The container, the Cloudflare tunnel and the API were healthy the whole time: 0 restarts, no OOM kills, no errors
in the logs, and the file downloads fine. Three things in `src/components/Canvas/DocumentViewer.tsx` made the
tab's memory grow with the page count:

1. **Every page was rendered at once.** One `<Page>` per page (canvas + text layer each) was mounted
   up front, with no virtualization. 38 canvases at retina resolution is far more than an iPad tab may hold.
2. **The file was copied about five times** before the first page drew: fetch -> `ArrayBuffer` -> base64 string ->
   IndexedDB copy of that string -> `atob()` binary string -> byte-by-byte `Uint8Array`.
3. **Canvas resolution was uncapped** (device pixel ratio x zoom).

## Changes

### Frontend: `src/components/Canvas/DocumentViewer.tsx`

- **`LazyPdfPage`** (new, same file). A page is rendered only while it is within one viewport height of the scroll
  area (`IntersectionObserver` on the scroll container, `rootMargin: 100% 0px`). Other pages are an empty box of
  the correct height, so scrolling, the page counter, jump-to-page and the annotation overlay keep their
  geometry. A page that scrolls far away unmounts, and react-pdf zeroes its canvas, which frees the memory.
  Memory now depends on the viewport, not on the page count.
- **Canvas pixel cap.** `pageDevicePixelRatio()` limits each page canvas to about 4 MP (and never above 2x), so
  high zoom cannot blow the budget.
- **Blob loading instead of base64.** The PDF is fetched once as a `Blob` and pdf.js reads it from an object
  URL (revoked on unmount / file change). The offline IndexedDB cache now stores the `Blob`; entries written by
  the old version (base64 strings) are still read and converted. Files that came from `blob:` / `http:` URLs are
  still converted to a data URL and persisted as before, but with `FileReader` instead of a JS loop.
- **Load state is keyed by file id** (`pdfSource`, `pdfError`), so switching files never shows the previous
  file's PDF or error. This also removed two "setState inside useMemo" lint errors.
- **`onLoadError`** on both `<Document>`s now shows "Could not open PDF: ..." instead of an endless "Loading".
- **Export Annotated** reads every page's canvas, so while exporting all pages are forced to render and the export
  waits (up to 120 s) until each one reports `data-rendered="true"`. Without this, pages that were not on screen
  would have been silently left out of the export.

### Server: `server/serveFile.js` (new) and `server/index.js`

`GET /api/files/:id/content` used `fs.createReadStream(path).pipe(res)`. It now calls `sendStoredFile()`
(`res.sendFile`), which adds `Content-Length`, `ETag`, `Last-Modified` and `Range` support (206), and turns a read
error into a 500 response. Before, the stream's `error` event had no listener, which in Node is an uncaught
exception: a file that disappeared from `/data/uploads` would have crashed the whole API process.

### Tests: `server/test/serveFile.test.js` (new, 3 tests)

Full response (type, length, `Accept-Ranges`, cache header), a `Range: bytes=0-9` request (206 + `Content-Range`),
and a missing file (error status, server keeps running).

## Verification

- `tsc -b`: clean. `npm run build`: OK.
- ESLint on `DocumentViewer.tsx`: 5 errors + 1 warning before -> 2 errors + 1 warning after. The two remaining
  errors and the warning are in code this change did not touch (the `.txt` loader effect, the `any` on
  `onPageLoadSuccess`, the `currentPage` hook dependency).
- Server tests, run inside the production image (the host has no `server/node_modules`): 68/68 pass, including
  the 3 new ones.
- **Not verified:** I could not reproduce the iPad crash myself (no iPad, and the app sits behind Google sign-in),
  and no headless-browser render test was run. The proof is opening the 38-page PDF on the iPad.

## Tradeoffs and known limits

- Fast scrolling can show a blank page for a moment while it renders. The cost of that flicker is what keeps the
  tab alive; widen `RENDER_AHEAD_MARGIN` if it bothers you (more pages in memory).
- **Export Annotated on a very large PDF can still run out of memory on an iPad**, because it needs every page
  rendered at once. It is an explicit user action, and no worse than before. Proper fix: composite one page at a
  time, rendering and releasing each page in turn.
- Page placeholders use page 1's aspect ratio until a page loads. A PDF with mixed page sizes shifts slightly
  as each page first renders.

## Deploy notes

- The Dockerfile copies a prebuilt `dist/` (it does not run `npm run build`), so run `npm run build` before
  `docker compose build`.
- Rollback image: `ttsu/chlio:pre-lazy-pdf-251126` (the image that was running before this change).
