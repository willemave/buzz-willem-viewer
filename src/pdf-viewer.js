import * as pdfjsLib from "pdfjs-dist/build/pdf.min.mjs";
import * as pdfjsWorker from "pdfjs-dist/build/pdf.worker.min.mjs";

let workerWired = false;
function ensurePdfWorker() {
  if (workerWired) return;
  workerWired = true;
  if (typeof globalThis !== "undefined" && !globalThis.pdfjsWorker) {
    globalThis.pdfjsWorker = pdfjsWorker;
  }
}

/** CSP-safe PDF.js canvas + selectable text viewer for Buzz side panels. */
export function createPdfViewer(React) {
  const h = React.createElement;

  return function PdfViewer({ bytes, fileName, onSelectQuote }) {
    const canvasRef = React.useRef(null);
    const [doc, setDoc] = React.useState(null);
    const [pageNum, setPageNum] = React.useState(1);
    const [numPages, setNumPages] = React.useState(0);
    const [scale, setScale] = React.useState(1.15);
    const [pageText, setPageText] = React.useState("");
    const [showText, setShowText] = React.useState(false);
    const [error, setError] = React.useState(null);
    const [loading, setLoading] = React.useState(true);

    React.useEffect(() => {
      if (!bytes) return;
      ensurePdfWorker();
      let cancelled = false;
      let loadedDoc = null;
      setLoading(true);
      setError(null);
      setDoc(null);
      setPageNum(1);

      const task = pdfjsLib.getDocument({
        data: bytes.slice(0),
        useWorkerFetch: false,
        isEvalSupported: false,
      });

      task.promise
        .then((pdf) => {
          if (cancelled) {
            pdf.destroy?.();
            return;
          }
          loadedDoc = pdf;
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
        task.destroy?.();
        loadedDoc?.destroy?.();
      };
    }, [bytes]);

    React.useEffect(() => {
      if (!doc || !canvasRef.current) return;
      let cancelled = false;
      let renderTask = null;
      setError(null);

      doc
        .getPage(pageNum)
        .then(async (page) => {
          if (cancelled || !canvasRef.current) return;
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

          try {
            const content = await page.getTextContent();
            if (!cancelled) {
              const extracted = content.items
                .map((item) => (typeof item.str === "string" ? item.str : ""))
                .join(" ")
                .replace(/\s+/g, " ")
                .trim();
              setPageText(extracted);
            }
          } catch {
            // Text extraction is optional; canvas render succeeded.
          }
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
          onSelectQuote && pageText
            ? h(
                "button",
                {
                  type: "button",
                  className: "bwv-btn",
                  onClick: () => {
                    const sel =
                      typeof window !== "undefined" ? window.getSelection()?.toString().trim() : "";
                    onSelectQuote({
                      lineRange: `p.${pageNum}`,
                      quote: sel || pageText.slice(0, 280),
                    });
                  },
                },
                "Quote page",
              )
            : null,
        ),
      ),
      showText && pageText
        ? h(
            "div",
            { className: "bwv-pdf-text", tabIndex: 0 },
            h("div", { className: "bwv-muted bwv-pdf-text-hint" }, `Page ${pageNum} text (select any excerpt, then click Quote page):`),
            h("p", null, pageText),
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
