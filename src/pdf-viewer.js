let pdfjsPromise = null;
let installedWorker = null;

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

/** Lazy-loads pdfjs-dist + its in-bundle worker only when a PDF actually opens. */
export async function loadPdfJs() {
  ensureUint8ToHex();
  if (!pdfjsPromise) {
    pdfjsPromise = Promise.all([
      import("pdfjs-dist/build/pdf.min.mjs"),
      import("pdfjs-dist/build/pdf.worker.min.mjs"),
    ]).then(([pdfjsLib, pdfjsWorker]) => {
      if (typeof globalThis !== "undefined" && !globalThis.pdfjsWorker) {
        globalThis.pdfjsWorker = pdfjsWorker;
        installedWorker = pdfjsWorker;
      }
      return pdfjsLib;
    });
  }
  return pdfjsPromise;
}

/** Cleans up plugin-installed PDF worker reference on plugin unload. */
export function cleanupPdfWorker() {
  if (installedWorker && typeof globalThis !== "undefined" && globalThis.pdfjsWorker === installedWorker) {
    delete globalThis.pdfjsWorker;
  }
  installedWorker = null;
  pdfjsPromise = null;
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
        task?.destroy?.();
        loadedDoc?.destroy?.();
        if (canvasRef.current) {
          canvasRef.current.width = 0;
          canvasRef.current.height = 0;
        }
      };
    }, [bytes]);

    // Canvas rendering depends on (doc, pageNum, scale).
    React.useEffect(() => {
      if (!doc || !canvasRef.current) return;
      let cancelled = false;
      let renderTask = null;
      let activePageObj = null;
      setError(null);

      doc
        .getPage(pageNum)
        .then(async (page) => {
          if (cancelled || !canvasRef.current) return;
          activePageObj = page;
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
        activePageObj?.cleanup?.();
      };
    }, [doc, pageNum, scale]);

    // Text extraction depends ONLY on (doc, pageNum) — never re-runs on zoom, and clears immediately on page switch.
    React.useEffect(() => {
      if (!doc) {
        setTextState({ pageNum: 0, text: "", ready: false });
        return;
      }
      const ctrl = textCtrlRef.current;
      const cached = ctrl.getCachedText(pageNum);
      if (cached !== null) {
        setTextState({ pageNum, text: cached, ready: true });
        return;
      }
      let cancelled = false;
      setTextState({ pageNum, text: "", ready: false });
      ctrl.loadPageText(doc, pageNum).then((result) => {
        if (!cancelled && result.current) {
          setTextState({ pageNum: result.pageNum, text: result.text, ready: true });
        }
      });
      return () => {
        cancelled = true;
      };
    }, [doc, pageNum]);

    const currentPageText = textState.ready && textState.pageNum === pageNum ? textState.text : "";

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
                textState.ready ? "Quote page" : "Loading text…",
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
