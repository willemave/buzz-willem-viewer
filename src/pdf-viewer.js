let pdfjsPromise = null;
let loadGeneration = 0;
let activeOwnership = null;

function ensureUint8ToHex() {
  if (typeof Uint8Array !== "undefined" && typeof Uint8Array.prototype.toHex !== "function") {
    Object.defineProperty(Uint8Array.prototype, "toHex", {
      value() {
        let out = "";
        for (let i = 0; i < this.length; i++) out += this[i].toString(16).padStart(2, "0");
        return out;
      },
      configurable: true,
      writable: true,
    });
  }
}

function captureSlot(key) {
  const hasGlobal = typeof globalThis !== "undefined";
  return {
    key,
    had: hasGlobal && Object.prototype.hasOwnProperty.call(globalThis, key),
    prev: hasGlobal ? globalThis[key] : undefined,
    owned: undefined,
    tracked: false,
  };
}

function claimSlot(slot, fallback) {
  if (typeof globalThis === "undefined") return;
  const current = globalThis[slot.key];
  if (current === undefined && fallback !== undefined) {
    globalThis[slot.key] = fallback;
    slot.owned = fallback;
    slot.tracked = true;
  } else if (!slot.had || current !== slot.prev) {
    slot.owned = current;
    slot.tracked = true;
  }
}

function restoreOwnership(ownership = activeOwnership) {
  if (!ownership || typeof globalThis === "undefined") return;
  for (const slot of ownership) {
    // Never overwrite a newer value installed by another consumer.
    if (!slot.tracked || globalThis[slot.key] !== slot.owned) continue;
    if (slot.had) globalThis[slot.key] = slot.prev;
    else delete globalThis[slot.key];
    slot.tracked = false;
  }
  if (ownership === activeOwnership) activeOwnership = null;
}

async function unwrapLazy(mod) {
  return typeof mod?.__load === "function" ? mod.__load() : mod;
}

/** Lazy-loads pdfjs-dist + its worker only when a PDF actually opens. */
export async function loadPdfJs() {
  ensureUint8ToHex();
  if (!pdfjsPromise) {
    const gen = ++loadGeneration;
    const ownership = [captureSlot("pdfjsWorker"), captureSlot("pdfjsLib")];
    activeOwnership = ownership;

    pdfjsPromise = Promise.all([
      import("pdfjs-dist/build/pdf.min.mjs").then(unwrapLazy),
      import("pdfjs-dist/build/pdf.worker.min.mjs").then(unwrapLazy),
    ]).then(
      ([pdfjsLib, pdfjsWorker]) => {
        if (gen !== loadGeneration) {
          if (activeOwnership === null) {
            ownership.forEach((slot) => claimSlot(slot));
            restoreOwnership(ownership);
          }
          throw new Error("PDF viewer unloaded.");
        }
        claimSlot(ownership[0], pdfjsWorker);
        claimSlot(ownership[1]);
        return pdfjsLib;
      },
      (err) => {
        if (gen === loadGeneration || activeOwnership === null) {
          if (gen === loadGeneration) pdfjsPromise = null;
          ownership.forEach((slot) => claimSlot(slot));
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

/** Race-safe per-document PDF text extractor with page-level caching. */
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
    if (!doc || !pageNum) return Promise.resolve({ pageNum, text: "", current: false });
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

  return function PdfViewer({ bytes, fileName }) {
    const canvasRef = React.useRef(null);
    const activePageRef = React.useRef({ pageNum: 0, page: null });
    const textCtrlRef = React.useRef(null);
    if (!textCtrlRef.current) textCtrlRef.current = createPdfPageTextController();

    const [doc, setDoc] = React.useState(null);
    const [pageNum, setPageNum] = React.useState(1);
    const [pageInput, setPageInput] = React.useState("1");
    const [numPages, setNumPages] = React.useState(0);
    const [scale, setScale] = React.useState(1.15);
    const [textState, setTextState] = React.useState({ pageNum: 0, text: "", ready: false });
    const [showText, setShowText] = React.useState(false);
    const [error, setError] = React.useState(null);
    const [loading, setLoading] = React.useState(true);

    React.useEffect(() => {
      setPageInput(String(pageNum));
    }, [pageNum]);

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
          task = pdfjsLib.getDocument({ data: bytes.slice(0), useWorkerFetch: false, isEvalSupported: false });
          return task.promise;
        })
        .then((pdf) => {
          if (!pdf) return;
          if (cancelled) return pdf.destroy?.();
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

    React.useEffect(() => () => {
      if (activePageRef.current.pageNum === pageNum) {
        activePageRef.current.page?.cleanup?.();
        activePageRef.current = { pageNum: 0, page: null };
      }
    }, [doc, pageNum]);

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

    React.useEffect(() => {
      if (!doc || !showText) {
        if (!doc) setTextState({ pageNum: 0, text: "", ready: false });
        return undefined;
      }
      let cancelled = false;
      const ctrl = textCtrlRef.current;
      const cached = ctrl.getCachedText(pageNum);
      if (cached !== null) {
        setTextState({ pageNum, text: cached, ready: true });
        return undefined;
      }
      setTextState({ pageNum, text: "", ready: false });
      ctrl.loadPageText(doc, pageNum).then((result) => {
        if (!cancelled && result.current) setTextState({ pageNum: result.pageNum, text: result.text, ready: true });
      });
      return () => {
        cancelled = true;
      };
    }, [doc, pageNum, showText]);

    const goToPage = (next) => {
      const clamped = Math.max(1, Math.min(numPages || 1, next));
      setPageNum(clamped);
      setPageInput(String(clamped));
    };

    const textReadyForPage = textState.ready && textState.pageNum === pageNum;
    if (loading) return h("div", { className: "bwv-empty" }, `Loading ${fileName || "PDF"}…`);
    if (error && !doc) return h("div", { className: "bwv-error", role: "alert" }, `Could not render PDF: ${error}`);

    return h(
      "div",
      {
        className: "bwv-pdf-wrap",
        tabIndex: -1,
        onKeyDown: (e) => {
          if (e.target?.tagName === "INPUT") return;
          if (e.key === "ArrowLeft" || e.key === "PageUp") {
            e.preventDefault();
            goToPage(pageNum - 1);
          } else if (e.key === "ArrowRight" || e.key === "PageDown") {
            e.preventDefault();
            goToPage(pageNum + 1);
          }
        },
      },
      h(
        "div",
        { className: "bwv-subbar bwv-subbar-wrap" },
        h(
          "div",
          { className: "bwv-row" },
          h("button", { type: "button", className: "bwv-btn", disabled: pageNum <= 1, onClick: () => goToPage(pageNum - 1) }, "‹ Prev"),
          h("input", {
            type: "text",
            inputMode: "numeric",
            className: "bwv-input bwv-pdf-page-input",
            "aria-label": "Page number",
            value: pageInput,
            onChange: (e) => setPageInput(e.target.value.replace(/[^\d]/g, "")),
            onBlur: () => goToPage(Number(pageInput) || pageNum),
            onKeyDown: (e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                goToPage(Number(pageInput) || pageNum);
              }
            },
          }),
          h("span", { className: "bwv-muted" }, `/ ${numPages}`),
          h("button", { type: "button", className: "bwv-btn", disabled: pageNum >= numPages, onClick: () => goToPage(pageNum + 1) }, "Next ›"),
        ),
        h(
          "div",
          { className: "bwv-row" },
          h("button", { type: "button", className: "bwv-btn", onClick: () => setScale((s) => Math.max(0.5, Number((s - 0.15).toFixed(2)))) }, "−"),
          h("span", { className: "bwv-muted" }, `${Math.round(scale * 100)}%`),
          h("button", { type: "button", className: "bwv-btn", onClick: () => setScale((s) => Math.min(2.5, Number((s + 0.15).toFixed(2)))) }, "+"),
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
        ),
      ),
      showText
        ? h(
            "div",
            { className: "bwv-pdf-text", tabIndex: 0 },
            h(
              "div",
              { className: "bwv-muted bwv-pdf-text-hint" },
              textReadyForPage ? `Page ${pageNum} text (select any passage to comment):` : `Extracting page ${pageNum} text…`,
            ),
            textReadyForPage && textState.text ? h("p", null, textState.text) : null,
          )
        : null,
      error
        ? h("div", { className: "bwv-error", role: "alert" }, `Could not render page ${pageNum}: ${error}`)
        : null,
      h(
        "div",
        { className: "bwv-pdf-canvas-host", style: error ? { display: "none" } : undefined },
        h("canvas", { ref: canvasRef, className: "bwv-pdf-canvas" }),
      ),
    );
  };
}
