let pdfjsPromise = null;
let loadGeneration = 0;
let activeOwnership = null; // { worker: { had, prev, owned }, lib: { had, prev, owned } }

function ensureUint8ToHex() {
  if (typeof Uint8Array !== "undefined" && typeof Uint8Array.prototype.toHex !== "function") {
    Object.defineProperty(Uint8Array.prototype, "toHex", {
      value: function toHex() {
        let out = "";
        for (let i = 0; i < this.length; i++) {
          out += this[i].toString(16).padStart(2, "0");
        }
        return out;
      },
      configurable: true,
      writable: true,
    });
  }
}

function captureGlobal(key) {
  if (typeof globalThis === "undefined") return { key, had: false, prev: undefined, owned: undefined, tracked: false };
  return {
    key,
    had: Object.prototype.hasOwnProperty.call(globalThis, key),
    prev: globalThis[key],
    owned: undefined,
    tracked: false,
  };
}

function recordOwnedGlobal(slot, fallbackValue) {
  if (typeof globalThis === "undefined") return;
  const current = globalThis[slot.key];
  if (current === undefined && fallbackValue !== undefined) {
    globalThis[slot.key] = fallbackValue;
    slot.owned = fallbackValue;
    slot.tracked = true;
  } else if (!slot.had || current !== slot.prev) {
    slot.owned = current;
    slot.tracked = true;
  }
}

function restoreOwnedGlobal(slot) {
  if (!slot || !slot.tracked || typeof globalThis === "undefined") return;
  // Never overwrite a newer value installed by another consumer.
  if (globalThis[slot.key] !== slot.owned) return;
  if (slot.had) {
    globalThis[slot.key] = slot.prev;
  } else {
    delete globalThis[slot.key];
  }
  slot.tracked = false;
}

function restoreOwnership(ownership = activeOwnership) {
  if (!ownership) return;
  restoreOwnedGlobal(ownership.worker);
  restoreOwnedGlobal(ownership.lib);
  if (ownership === activeOwnership) {
    activeOwnership = null;
  }
}

/** Lazy-loads pdfjs-dist + its in-bundle worker only when a PDF actually opens. */
export async function loadPdfJs() {
  ensureUint8ToHex();
  if (!pdfjsPromise) {
    const gen = ++loadGeneration;
    const ownership = {
      worker: captureGlobal("pdfjsWorker"),
      lib: captureGlobal("pdfjsLib"),
    };
    activeOwnership = ownership;

    pdfjsPromise = Promise.all([
      import("pdfjs-dist/build/pdf.min.mjs"),
      import("pdfjs-dist/build/pdf.worker.min.mjs"),
    ]).then(
      ([pdfjsLib, pdfjsWorker]) => {
        if (gen !== loadGeneration) {
          // Only clean up if no newer load has taken ownership of the globals.
          if (activeOwnership === null) {
            recordOwnedGlobal(ownership.worker, undefined);
            recordOwnedGlobal(ownership.lib, undefined);
            restoreOwnership(ownership);
          }
          throw new Error("PDF viewer unloaded.");
        }
        recordOwnedGlobal(ownership.worker, pdfjsWorker);
        recordOwnedGlobal(ownership.lib, undefined);
        return pdfjsLib;
      },
      (err) => {
        if (gen === loadGeneration) {
          pdfjsPromise = null;
          recordOwnedGlobal(ownership.worker, undefined);
          recordOwnedGlobal(ownership.lib, undefined);
          restoreOwnership(ownership);
        } else if (activeOwnership === null) {
          recordOwnedGlobal(ownership.worker, undefined);
          recordOwnedGlobal(ownership.lib, undefined);
          restoreOwnership(ownership);
        }
        throw err;
      },
    );
  }
  return pdfjsPromise;
}

/** Restores original globalThis.pdfjsWorker / pdfjsLib only if still owned by this load. */
export function cleanupPdfWorker() {
  loadGeneration++;
  pdfjsPromise = null;
  restoreOwnership(activeOwnership);
}

/**
 * Race-safe per-document PDF text extractor with page-level caching.
 * Zooming never re-extracts text, and switching pages invalidates stale page text immediately.
 */
export function createPdfPageTextController() {
  let activeDoc = null;
  let activePage = 0;
  let seq = 0;
  const cache = new Map();
  const inFlight = new Map();

  function setDocument(doc) {
    if (doc === activeDoc) return;
    activeDoc = doc;
    activePage = 0;
    seq++;
    cache.clear();
    inFlight.clear();
  }

  function loadPageText(doc, pageNum) {
    if (!doc || !pageNum) {
      return Promise.resolve({ pageNum, text: "", current: false });
    }
    if (doc !== activeDoc) setDocument(doc);
    activePage = pageNum;
    const requestSeq = ++seq;

    if (cache.has(pageNum)) {
      return Promise.resolve({ pageNum, text: cache.get(pageNum), current: true });
    }

    let pending = inFlight.get(pageNum);
    if (!pending) {
      pending = doc
        .getPage(pageNum)
        .then((page) => page.getTextContent())
        .then((content) => {
          const text = (content?.items || [])
            .map((item) => (typeof item.str === "string" ? item.str : ""))
            .join(" ")
            .replace(/\s+/g, " ")
            .trim();
          if (doc === activeDoc) cache.set(pageNum, text);
          return text;
        })
        .catch(() => "")
        .finally(() => {
          if (doc === activeDoc) inFlight.delete(pageNum);
        });
      inFlight.set(pageNum, pending);
    }

    return pending.then((text) => ({
      pageNum,
      text,
      current: doc === activeDoc && activePage === pageNum && requestSeq === seq,
    }));
  }

  return {
    setDocument,
    loadPageText,
    getCachedText: (pageNum) => (cache.has(pageNum) ? cache.get(pageNum) : null),
  };
}

/** CSP-safe PDF.js canvas + selectable text viewer for Buzz side panels. */
export function createPdfViewer(React) {
  const h = React.createElement;

  return function PdfViewer({ bytes, fileName, onSelectQuote }) {
    const canvasRef = React.useRef(null);
    const activePageRef = React.useRef({ pageNum: 0, page: null });
    const textCtrlRef = React.useRef(null);
    if (!textCtrlRef.current) textCtrlRef.current = createPdfPageTextController();

    const [doc, setDoc] = React.useState(null);
    const [pageNum, setPageNum] = React.useState(1);
    const [numPages, setNumPages] = React.useState(0);
    const [scale, setScale] = React.useState(1.15);
    const [textState, setTextState] = React.useState({ pageNum: 0, text: "", ready: false });
    const [showText, setShowText] = React.useState(false);
    const [error, setError] = React.useState(null);
    const [loading, setLoading] = React.useState(true);

    React.useEffect(() => {
      if (!bytes) return;
      let cancelled = false;
      let task = null;
      let loadedDoc = null;
      textCtrlRef.current.setDocument(null);
      setLoading(true);
      setError(null);
      setDoc(null);
      setPageNum(1);
      setTextState({ pageNum: 0, text: "", ready: false });

      loadPdfJs()
        .then((pdfjsLib) => {
          if (cancelled) return;
          task = pdfjsLib.getDocument({
            data: bytes.slice(0),
            useWorkerFetch: false,
            isEvalSupported: false,
          });
          return task.promise;
        })
        .then((pdf) => {
          if (!pdf) return;
          if (cancelled) {
            pdf.destroy?.();
            return;
          }
          loadedDoc = pdf;
          textCtrlRef.current.setDocument(pdf);
          setDoc(pdf);
          setNumPages(pdf.numPages || 1);
          setLoading(false);
        })
        .catch((err) => {
          if (!cancelled) {
            setError(err instanceof Error ? err.message : String(err));
            setLoading(false);
          }
        });

      return () => {
        cancelled = true;
        textCtrlRef.current.setDocument(null);
        activePageRef.current.page?.cleanup?.();
        activePageRef.current = { pageNum: 0, page: null };
        task?.destroy?.();
        loadedDoc?.destroy?.();
        if (canvasRef.current) {
          canvasRef.current.width = 0;
          canvasRef.current.height = 0;
        }
      };
    }, [bytes]);

    // Clean up decoded page resources only when leaving a page (not on zoom of the same page).
    React.useEffect(() => {
      return () => {
        if (activePageRef.current.pageNum === pageNum) {
          activePageRef.current.page?.cleanup?.();
          activePageRef.current = { pageNum: 0, page: null };
        }
      };
    }, [doc, pageNum]);

    // Canvas rendering depends on (doc, pageNum, scale).
    React.useEffect(() => {
      if (!doc || !canvasRef.current) return;
      let cancelled = false;
      let renderTask = null;
      setError(null);

      doc
        .getPage(pageNum)
        .then(async (page) => {
          if (cancelled || !canvasRef.current) return;
          if (activePageRef.current.page && activePageRef.current.page !== page) {
            activePageRef.current.page.cleanup?.();
          }
          activePageRef.current = { pageNum, page };
          const dpr = typeof window !== "undefined" ? Math.min(window.devicePixelRatio || 1, 2) : 1;
          const viewport = page.getViewport({ scale });
          const canvas = canvasRef.current;
          const ctx2d = canvas.getContext("2d");
          if (!ctx2d) return;

          canvas.width = Math.floor(viewport.width * dpr);
          canvas.height = Math.floor(viewport.height * dpr);
          canvas.style.width = `${Math.floor(viewport.width)}px`;
          canvas.style.height = `${Math.floor(viewport.height)}px`;

          renderTask = page.render({
            canvasContext: ctx2d,
            viewport,
            transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined,
          });
          await renderTask.promise;
        })
        .catch((err) => {
          if (!cancelled && err?.name !== "RenderingCancelledException") {
            setError(err instanceof Error ? err.message : String(err));
          }
        });

      return () => {
        cancelled = true;
        renderTask?.cancel?.();
      };
    }, [doc, pageNum, scale]);

    // Text extraction depends ONLY on (doc, pageNum) and always goes through loadPageText so seq stays accurate.
    React.useEffect(() => {
      if (!doc) {
        setTextState({ pageNum: 0, text: "", ready: false });
        return;
      }
      let cancelled = false;
      const ctrl = textCtrlRef.current;
      const cached = ctrl.getCachedText(pageNum);
      if (cached === null) {
        setTextState({ pageNum, text: "", ready: false });
      }
      ctrl.loadPageText(doc, pageNum).then((result) => {
        if (!cancelled && result.current) {
          setTextState({ pageNum: result.pageNum, text: result.text, ready: true });
        }
      });
      return () => {
        cancelled = true;
      };
    }, [doc, pageNum]);

    const textReadyForPage = textState.ready && textState.pageNum === pageNum;
    const currentPageText = textReadyForPage ? textState.text : "";

    if (loading) {
      return h("div", { className: "bwv-empty" }, `Loading ${fileName || "PDF"}…`);
    }
    if (error) {
      return h("div", { className: "bwv-error", role: "alert" }, `Could not render PDF: ${error}`);
    }

    return h(
      "div",
      { className: "bwv-pdf-wrap" },
      h(
        "div",
        { className: "bwv-subbar" },
        h(
          "div",
          { className: "bwv-row" },
          h(
            "button",
            {
              type: "button",
              className: "bwv-btn",
              disabled: pageNum <= 1,
              onClick: () => setPageNum((p) => Math.max(1, p - 1)),
            },
            "‹ Prev",
          ),
          h("span", { className: "bwv-muted" }, `Page ${pageNum} / ${numPages}`),
          h(
            "button",
            {
              type: "button",
              className: "bwv-btn",
              disabled: pageNum >= numPages,
              onClick: () => setPageNum((p) => Math.min(numPages, p + 1)),
            },
            "Next ›",
          ),
        ),
        h(
          "div",
          { className: "bwv-row" },
          h(
            "button",
            {
              type: "button",
              className: "bwv-btn",
              onClick: () => setScale((s) => Math.max(0.5, Number((s - 0.15).toFixed(2)))),
            },
            "−",
          ),
          h("span", { className: "bwv-muted" }, `${Math.round(scale * 100)}%`),
          h(
            "button",
            {
              type: "button",
              className: "bwv-btn",
              onClick: () => setScale((s) => Math.min(2.5, Number((s + 0.15).toFixed(2)))),
            },
            "+",
          ),
          h(
            "button",
            {
              type: "button",
              className: `bwv-btn ${showText ? "bwv-btn-active" : ""}`,
              onClick: () => setShowText((v) => !v),
              title: "Toggle selectable page text",
            },
            "Text",
          ),
          onSelectQuote
            ? h(
                "button",
                {
                  type: "button",
                  className: "bwv-btn",
                  disabled: !currentPageText,
                  onClick: () => {
                    if (!currentPageText) return;
                    const sel =
                      typeof window !== "undefined" ? window.getSelection()?.toString().trim() : "";
                    onSelectQuote({
                      lineRange: `p.${pageNum}`,
                      quote: sel || currentPageText.slice(0, 280),
                    });
                  },
                },
                textReadyForPage ? "Quote page" : "Loading text…",
              )
            : null,
        ),
      ),
      showText && currentPageText
        ? h(
            "div",
            { className: "bwv-pdf-text", tabIndex: 0 },
            h(
              "div",
              { className: "bwv-muted bwv-pdf-text-hint" },
              `Page ${pageNum} text (select any excerpt, then click Quote page):`,
            ),
            h("p", null, currentPageText),
          )
        : null,
      h(
        "div",
        { className: "bwv-pdf-canvas-host" },
        h("canvas", { ref: canvasRef, className: "bwv-pdf-canvas" }),
      ),
    );
  };
}
