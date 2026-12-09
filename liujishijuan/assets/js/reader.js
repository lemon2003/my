/* 试卷阅读器：PDF 渲染、缩放、页码跳转、批注（画笔 / 荧光笔 / 橡皮 / 撤销 / 清空） */
(function () {
  "use strict";

  var DEFAULT_ZOOM = 150;
  var MIN_ZOOM = 50;
  var MAX_ZOOM = 300;
  var STEP = 25;
  /* 「适配栏宽」模式受这条下限保护：栏再窄，也要让整页放进可视区，
     所以 fit 算出来的百分比不受 MIN_ZOOM 限制，只挡住缩放按钮继续往下点 */
  var FIT_MIN = 22;
  var PAGE_PAD = 26; // 页面左右各留 13px，避免贴边
  /* canvas 采样倍率上限。原来取 2，双栏时一张 A4 要画 1400x1900 像素，
     每次重绘都在主线程跑几百毫秒（file:// 下没有 Worker，全在主线程）。
     1.5 在 150% 缩放的屏幕上依然清晰，像素量比 2 少 44%。 */
  var DPR_CAP = 1.5;
  /* 「适配栏宽」的页面宽度上限：单栏（解析收起）时 1440 屏上若真按满宽算，
     A4 会被放大到 230% 以上，一行字要横扫整屏，反而难读。
     1180px 仍然是满屏观感，只是两侧留一点呼吸位。 */
  var MAX_FIT_W = 1180;

  var scrollEl = document.getElementById("readerScroll");
  var pagesEl = document.getElementById("pages");
  var statusEl = document.getElementById("status");
  var statusText = document.getElementById("statusText");
  var pageNav = document.getElementById("pageNav");
  var pageCounter = document.getElementById("pageCounter");
  var zoomValue = document.getElementById("zoomValue");
  var audioBar = document.getElementById("audioBar");
  var audioEl = document.getElementById("audio");

  var state = {
    zoom: DEFAULT_ZOOM,
    /* fit=true 表示「按栏宽自适应」：窗口或分栏宽度一变就重算缩放，
       用户点了 +/- 之后转成手动缩放（fit=false） */
    fit: true,
    naturalW: 595.28,
    pdf: null,
    numPages: 0,
    currentPage: 1,
    tool: "pointer",
    pages: [],
    history: [],
  };

  /* 按容器宽度算出「刚好铺满」的缩放百分比 */
  function fitZoom(container, naturalW) {
    var w = (container && container.clientWidth ? container.clientWidth : 0) - PAGE_PAD;
    if (w <= 0 || !naturalW) return DEFAULT_ZOOM;
    return fitZoomWidth(w, naturalW);
  }

  function fitZoomWidth(w, naturalW) {
    if (w <= 0 || !naturalW) return DEFAULT_ZOOM;
    w = Math.min(w, MAX_FIT_W);
    var z = Math.round((w / naturalW) * 100);
    return Math.min(MAX_ZOOM, Math.max(FIT_MIN, z));
  }

  /* 打开时先猜「试卷栏会有多宽」：默认会并排解析，所以按半栏算。
     这样首次渲染就是最终尺寸，不会出现「先按全宽画一遍、展开解析后再缩回去」
     的二次全量重绘（那是打开瞬间卡一下的主因之一）。 */
  function expectedPaperWidth() {
    var w = scrollEl.clientWidth || 0;
    var pref = null;
    try {
      pref = localStorage.getItem("cet6:ansPaneOpen");
    } catch (e) {}
    if (pref === "0") return w - PAGE_PAD;
    return Math.max(320, (w - 7) * 0.5 - PAGE_PAD);
  }

  /* 滚动区顶部那条留白（给悬浮工具栏让位的 padding）：
     跳页 / 缩放后定位要用它来抵消，否则页面会被推到留白以下 */
  function scrollPadTop(el) {
    var target = el || scrollEl;
    return parseFloat(window.getComputedStyle(target).paddingTop) || 0;
  }

  /* ------------------------------------------------------------ 基础工具 */

  function toast(message) {
    var layer = document.getElementById("toastLayer");
    var box = document.createElement("div");
    box.className = "toast";
    box.textContent = message;
    layer.appendChild(box);
    setTimeout(function () {
      box.classList.add("out");
      setTimeout(function () {
        box.remove();
      }, 200);
    }, 2400);
  }

  var tipEl = null;
  function hideTip() {
    if (tipEl) {
      tipEl.remove();
      tipEl = null;
    }
  }
  function bindTips() {
    Array.prototype.forEach.call(document.querySelectorAll("[data-tip]"), function (n) {
      n.addEventListener("mouseenter", function () {
        hideTip();
        var r = n.getBoundingClientRect();
        tipEl = document.createElement("div");
        tipEl.className = "tooltip below";
        tipEl.textContent = n.getAttribute("data-tip");
        document.body.appendChild(tipEl);
        tipEl.style.left = r.left + r.width / 2 + "px";
        tipEl.style.top = r.bottom + 8 + "px";
        requestAnimationFrame(function () {
          // 鼠标移得太快时 hideTip 已经把 tipEl 置空了，这里要挡住
          if (tipEl) tipEl.classList.add("show");
        });
      });
      n.addEventListener("mouseleave", hideTip);
    });
  }

  /* --------------------------------------------------------------- 数据 */

  var params = new URLSearchParams(location.search);
  var slug = params.get("slug") || "";
  var paper = null;
  (window.CET6_DATA.groups || []).forEach(function (g) {
    g.papers.forEach(function (p) {
      if (p.slug === slug) paper = p;
    });
  });

  if (!paper) {
    statusEl.classList.add("show");
    statusText.textContent = "未找到该试卷，请从列表页重新进入";
    return;
  }

  document.title = paper.title + " | 在线真题";
  document.getElementById("paperTitle").textContent = paper.slug
    .toUpperCase()
    .replace(/^(\d{4})-(\d{2})-/, "$1-$2-");
  document.getElementById("paperDate").textContent =
    paper.year + "年" + paper.month + "月";
  zoomValue.textContent = state.zoom + "%";

  /* ------------------------------------------------------------ 主题切换 */

  var SUN =
    '<circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="m4.93 4.93 1.41 1.41"/><path d="m17.66 17.66 1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="m6.34 17.66-1.41 1.41"/><path d="m19.07 4.93-1.41 1.41"/>';
  var MOON = '<path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/>';
  var themeIcon = document.getElementById("themeIcon");

  function syncThemeIcon() {
    themeIcon.innerHTML = document.documentElement.classList.contains("dark") ? MOON : SUN;
  }

  document.getElementById("bTheme").addEventListener("click", function () {
    var dark = document.documentElement.classList.toggle("dark");
    try {
      localStorage.setItem("theme", dark ? "dark" : "light");
    } catch (e) {}
    syncThemeIcon();
  });
  syncThemeIcon();

  /* -------------------------------------------------------------- 批注层 */

  function inkCtx(page) {
    return page.ink.getContext("2d");
  }

  /* 按当前页尺寸把批注 canvas 的分辨率调好（第一次落笔 / 缩放后才需要） */
  function ensureInkSize(page) {
    var vp = page.inkViewport;
    if (!vp) return false;
    var dpr = page.inkDpr || 1;
    var pw = Math.max(1, Math.floor(vp.w * dpr));
    var ph = Math.max(1, Math.floor(vp.h * dpr));
    if (page.ink.width !== pw || page.ink.height !== ph) {
      page.ink.width = pw;
      page.ink.height = ph;
    }
    page.ink.dataset.dpr = String(dpr);
    return true;
  }

  function redrawPage(page) {
    if (!ensureInkSize(page)) return;
    var ctx = inkCtx(page);
    if (!ctx) return;
    var dpr = Number(page.ink.dataset.dpr || 1);
    var w = page.ink.width / dpr;
    var h = page.ink.height / dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    page.strokes.forEach(function (stroke) {
      drawStroke(ctx, stroke, w, h);
    });
  }

  function strokeWidth(stroke, w) {
    // 以页面宽度的比例定义线宽，缩放时保持视觉一致
    var base = stroke.tool === "highlighter" ? 0.022 : 0.0026;
    return Math.max(1, w * base);
  }

  function drawStroke(ctx, stroke, w, h) {
    if (stroke.points.length === 0) return;
    ctx.save();
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.strokeStyle =
      stroke.tool === "highlighter" ? "rgba(255, 235, 59, 0.5)" : "#111111";
    ctx.lineWidth = strokeWidth(stroke, w);
    if (stroke.tool === "highlighter") {
      ctx.globalCompositeOperation = "multiply";
    }
    ctx.beginPath();
    stroke.points.forEach(function (p, i) {
      var x = p.x * w;
      var y = p.y * h;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    if (stroke.points.length === 1) {
      var p0 = stroke.points[0];
      ctx.lineTo(p0.x * w + 0.1, p0.y * h + 0.1);
    }
    ctx.stroke();
    ctx.restore();
  }

  function updateToolButtons() {
    var hasInk = state.pages.some(function (p) {
      return p.strokes.length > 0;
    });
    document.getElementById("tUndo").classList.toggle("is-disabled", state.history.length === 0);
    document.getElementById("tClear").classList.toggle("is-disabled", !hasInk);
    document.getElementById("tEraser").classList.toggle("is-disabled", !hasInk);

    ["tPointer", "tPencil", "tHighlight"].forEach(function (id) {
      var btn = document.getElementById(id);
      var map = { tPointer: "pointer", tPencil: "pencil", tHighlight: "highlighter" };
      btn.classList.toggle("is-active", state.tool === map[id]);
    });

    var eraserBtn = document.getElementById("tEraser");
    eraserBtn.classList.toggle("is-active", state.tool === "eraser");

    state.pages.forEach(function (p) {
      p.ink.classList.toggle("is-pointer", state.tool === "pointer");
      p.ink.style.cursor = state.tool === "eraser" ? "cell" : "crosshair";
    });
  }

  function setTool(tool) {
    state.tool = tool;
    updateToolButtons();
    hideHover();
  }

  ["tPointer", "tPencil", "tHighlight", "tEraser"].forEach(function (id) {
    document.getElementById(id).addEventListener("click", function () {
      var map = { tPointer: "pointer", tPencil: "pencil", tHighlight: "highlighter", tEraser: "eraser" };
      setTool(map[id]);
    });
  });

  document.getElementById("tUndo").addEventListener("click", function () {
    var last = state.history.pop();
    if (!last) return;
    var page = state.pages[last.pageIndex];
    if (!page) return;
    page.strokes.splice(last.strokeIndex, 1);
    redrawPage(page);
    updateToolButtons();
  });

  document.getElementById("tClear").addEventListener("click", function () {
    state.pages.forEach(function (p) {
      p.strokes = [];
      redrawPage(p);
    });
    state.history = [];
    updateToolButtons();
    toast("已清空全部批注");
  });

  function bindInk(page, pageIndex) {
    var drawing = null;
    var erasing = false;

    function pos(e) {
      var r = page.ink.getBoundingClientRect();
      return {
        x: Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)),
        y: Math.min(1, Math.max(0, (e.clientY - r.top) / r.height)),
      };
    }

    page.ink.addEventListener("pointerdown", function (e) {
      if (state.tool === "pointer") return;
      // 页面还没渲染（或还没分配批注位图）时先建尺寸，否则线宽会算错
      if (!ensureInkSize(page)) return;
      e.preventDefault();
      try {
        page.ink.setPointerCapture(e.pointerId);
      } catch (err) {}

      if (state.tool === "eraser") {
        erasing = true;
        eraseAt(pos(e));
        return;
      }

      drawing = {
        tool: state.tool,
        points: [pos(e)],
      };
      page.strokes.push(drawing);
      state.history.push({ pageIndex: pageIndex, strokeIndex: page.strokes.length - 1 });
      redrawPage(page);
      updateToolButtons();
    });

    page.ink.addEventListener("pointermove", function (e) {
      if (!drawing && !erasing) return;
      e.preventDefault();
      if (erasing) {
        eraseAt(pos(e));
        return;
      }
      drawing.points.push(pos(e));
      redrawPage(page);
    });

    function endStroke(e) {
      if (e && page.ink.hasPointerCapture) {
        try {
          if (page.ink.hasPointerCapture(e.pointerId)) {
            page.ink.releasePointerCapture(e.pointerId);
          }
        } catch (err) {}
      }
      drawing = null;
      erasing = false;
    }

    page.ink.addEventListener("pointerup", endStroke);
    page.ink.addEventListener("pointercancel", endStroke);
    page.ink.addEventListener("pointerleave", endStroke);

    function eraseAt(p) {
      var radius = 0.018;
      var before = page.strokes.length;
      page.strokes = page.strokes.filter(function (stroke) {
        return !stroke.points.some(function (q) {
          return Math.abs(q.x - p.x) < radius && Math.abs(q.y - p.y) < radius;
        });
      });
      if (page.strokes.length !== before) {
        state.history = [];
        redrawPage(page);
        updateToolButtons();
      }
    }
  }

  /* ------------------------------------------------------------ PDF 渲染 */

  if (!window.pdfjsLib) {
    statusEl.classList.add("show");
    statusText.textContent = "PDF 引擎加载失败，请确认 assets/vendor/ 目录完整后刷新";
    return;
  }

  /* 浏览器禁止 file:// 页面用 fetch/XHR 读本地文件（同源策略把每个本地文件视作
     opaque origin），但 <script> 不受同源限制。因此 file:// 下改走 base64 资源：
     assets/pdf-b64/{slug}.js 把 PDF 以 base64 存进 window.CET6_PDFB64，
     解码成 Uint8Array 后交给 PDF.js —— 全程不经网络，也不需要本地服务器。 */
  var IS_FILE = location.protocol === "file:";

  /* 一份 PDF 的 base64 有十几到二十几 MB，一次性 atob + 逐字节写 Uint8Array，
     主线程要连续占用 200ms 左右，打开瞬间那一"顿"就是它。
     这里按时间片切块：每块最多占用 8ms 就交还主线程，页面全程能响应，
     滚动/点击不会被卡住（总耗时略增，但体感顺畅得多）。 */
  function decodeB64Async(b64, onProgress) {
    return new Promise(function (resolve, reject) {
      try {
        var total = Math.floor(b64.length / 4) * 3;
        var out = new Uint8Array(total);
        var i = 0;
        var o = 0;
        var SLICE = 512 * 1024; // 每块 base64 长度（4 的倍数）
        var BUDGET = 8; // 每帧最多占用 8ms

        function step() {
          var t0 = performance.now();
          while (i < b64.length && performance.now() - t0 < BUDGET) {
            var end = Math.min(i + SLICE, b64.length);
            end -= (end - i) % 4;
            if (end <= i) end = Math.min(b64.length, i + 4);
            var bin = atob(b64.slice(i, end));
            for (var k = 0; k < bin.length; k++) out[o++] = bin.charCodeAt(k);
            i = end;
          }
          if (onProgress) onProgress(i / b64.length);
          if (i < b64.length) setTimeout(step, 0);
          else resolve(o === total ? out : out.subarray(0, o));
        }
        step();
      } catch (e) {
        reject(e);
      }
    });
  }

  function base64ToBytes(b64) {
    var bin = atob(b64);
    var n = bin.length;
    var out = new Uint8Array(n);
    for (var i = 0; i < n; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function loadLocalPdf(slug) {
    return new Promise(function (resolve, reject) {
      var store = window.CET6_PDFB64 || (window.CET6_PDFB64 = {});

      function decode() {
        var b64 = store[slug];
        if (!b64) return reject(new Error("NO_DATA"));
        store[slug] = null; // 尽快释放这几十万字符
        decodeB64Async(b64, function (p) {
          statusText.textContent = "正在解码试卷…" + Math.round(p * 100) + "%";
        }).then(
          function (bytes) {
            b64 = null;
            pdfjsLib.getDocument({ data: bytes, isEvalSupported: false }).promise.then(resolve, reject);
          },
          reject
        );
      }

      if (store[slug]) return decode();

      var s = document.createElement("script");
      s.src = "assets/pdf-b64/" + slug + ".js";
      s.onload = decode;
      s.onerror = function () {
        reject(new Error("NO_ASSET"));
      };
      document.head.appendChild(s);
    });
  }

  /* --------------------------------------------------------- Worker 准备 */
  /* file:// 下 PDF.js 用 workerSrc 建 Worker 会被同源策略拒掉，于是自动退回
     「fake worker」——所有解析与绘制都跑在主线程，一滚动就掉帧。
     实测 file:// 页面本身可以用 blob: URL 起 Worker，所以把 worker 源码预存成
     字符串（assets/vendor/pdf.worker.src.js），再转成 blob URL 交给 PDF.js，
     解析和绘制就回到独立线程。缺这个文件时安静降级为主线程模式。 */
  var workerReady = new Promise(function (resolve) {
    if (!IS_FILE) {
      pdfjsLib.GlobalWorkerOptions.workerSrc = "assets/vendor/pdf.worker.min.js";
      resolve();
      return;
    }
    var s = document.createElement("script");
    s.src = "assets/vendor/pdf.worker.src.js";
    s.onload = function () {
      try {
        var src = window.PDFJS_WORKER_SRC;
        if (!src) throw new Error("EMPTY");
        var url = URL.createObjectURL(new Blob([src], { type: "text/javascript" }));
        pdfjsLib.GlobalWorkerOptions.workerSrc = url;
        window.PDFJS_WORKER_SRC = null; // 1MB 字符串用完就放
      } catch (e) {
        console.warn("[pdf] blob worker 启动失败，退回主线程渲染：", e && e.message);
      }
      resolve();
    };
    s.onerror = function () {
      resolve();
    };
    document.head.appendChild(s);
  });

  statusEl.classList.add("show");
  if (IS_FILE) statusText.textContent = "正在读取本地试卷…";

  var docPromise = workerReady.then(function () {
    return IS_FILE
      ? loadLocalPdf(paper.slug)
      : pdfjsLib.getDocument({ url: paper.pdf, isEvalSupported: false }).promise.catch(function (err) {
          // 有些宿主环境（如编辑器的内置预览面板）只放行脚本/样式/音频这类文本或媒体资源，
          // PDF 会被 404/403 挡掉。此时退回 base64 资源，与 file:// 下的读取方式一致，
          // 保证双击、本地 http、受限沙箱三种场景都能打开试卷。
          console.warn("[pdf] 直连失败，改用 base64 资源：", err && err.message);
          statusText.textContent = "正在读取本地试卷…";
          return loadLocalPdf(paper.slug);
        });
  });

  docPromise
    .then(function (pdf) {
      state.pdf = pdf;
      state.numPages = pdf.numPages;
      // 取第 1 页的原始宽度，作为「适配栏宽」的基准（不同考次的卷面尺寸可能不同）
      return pdf
        .getPage(1)
        .then(function (pg) {
          state.naturalW = pg.getViewport({ scale: 1 }).width || 595.28;
          if (state.fit) state.zoom = fitZoomWidth(expectedPaperWidth(), state.naturalW);
          zoomValue.textContent = state.zoom + "%";
          buildPages();
          statusEl.classList.remove("show");
          pageCounter.textContent = "1 / " + state.numPages;
          autoOpenAns();
        })
        .catch(function () {
          if (state.fit) state.zoom = fitZoomWidth(expectedPaperWidth(), state.naturalW);
          zoomValue.textContent = state.zoom + "%";
          buildPages();
          statusEl.classList.remove("show");
          pageCounter.textContent = "1 / " + state.numPages;
          autoOpenAns();
        });
    })
    .catch(function (err) {
      console.error(err);
      statusEl.classList.add("show");
      statusText.textContent =
        err && err.message === "NO_ASSET"
          ? "缺少该套试卷的本地数据（assets/pdf-b64/），请确认目录完整后刷新"
          : "试卷文件加载失败，请确认 assets/pdf/ 内有该套试卷后刷新";
    });

  var renderObserver = new IntersectionObserver(
    function (entries) {
      entries.forEach(function (entry) {
        if (entry.isIntersecting) {
          var idx = Number(entry.target.getAttribute("data-index"));
          renderPage(idx);
        }
      });
    },
    { root: scrollEl, rootMargin: "320px 0px 320px 0px" }
  );

  function buildPages() {
    pagesEl.innerHTML = "";
    state.pages = [];
    state.history = [];

    for (var i = 0; i < state.numPages; i++) {
      var wrap = document.createElement("div");
      wrap.className = "pdf-page";
      wrap.setAttribute("data-index", i);

      var canvas = document.createElement("canvas");
      canvas.className = "page-canvas";
      var textLayer = document.createElement("div");
      textLayer.className = "text-layer";
      var ink = document.createElement("canvas");
      ink.className = "ink-layer is-pointer";

      wrap.appendChild(canvas);
      wrap.appendChild(textLayer);
      wrap.appendChild(ink);
      pagesEl.appendChild(wrap);

      var pageObj = {
        index: i,
        wrap: wrap,
        canvas: canvas,
        textLayer: textLayer,
        ink: ink,
        viewport: null,
        rendered: false,
        strokes: [],
      };
      state.pages.push(pageObj);
      bindInk(pageObj, i);

      // 先用 A4 比例占位，避免滚动抖动
      var scale = state.zoom / 100;
      var guessW = 595.28 * scale;
      var guessH = 841.89 * scale;
      wrap.style.width = guessW + "px";
      wrap.style.height = guessH + "px";
      /* 批注层只占位不分配位图（1x1），真正落笔时才按页面尺寸建 canvas */
      ink.dataset.dpr = "1";
      ink.width = 1;
      ink.height = 1;

      renderObserver.observe(wrap);
    }

    updateToolButtons();
    updateCurrentPage();
  }

  function renderPage(index) {
    var p = state.pages[index];
    if (!p) return;
    var scale = state.zoom / 100;

    // 缩放/分栏变化会重渲染同一张 canvas：上一轮没画完就先取消，否则
    // PDF.js 会抛 "Cannot use the same canvas during multiple render() operations"
    if (p.renderTask) {
      try {
        p.renderTask.cancel();
      } catch (e) {}
      p.renderTask = null;
    }

    state.pdf.getPage(index + 1).then(function (pg) {
      var viewport = pg.getViewport({ scale: scale });
      var dpr = Math.min(window.devicePixelRatio || 1, DPR_CAP);

      p.viewport = viewport;
      p.wrap.style.width = viewport.width + "px";
      p.wrap.style.height = viewport.height + "px";

      /* canvas 的显示尺寸交给 CSS（width:100% / height:auto）跟随 wrap，
         这样缩放后还没重绘的页只是「旧图被拉伸」，不会错位成一角小图 */
      p.canvas.width = Math.floor(viewport.width * dpr);
      p.canvas.height = Math.floor(viewport.height * dpr);

      var ctx = p.canvas.getContext("2d");
      ctx.clearRect(0, 0, p.canvas.width, p.canvas.height);

      var task = pg.render({
        canvasContext: ctx,
        viewport: viewport,
        transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : null,
      });
      p.renderTask = task;
      task.promise
        .then(function () {
          p.rendered = true;
        })
        .catch(function () {});

      p.inkDpr = dpr;
      p.inkViewport = { w: viewport.width, h: viewport.height };
      /* 批注层不预先分配位图：只有真的画过东西的页才需要。
         76 套卷每套 8~36 页，每页一张同尺寸 canvas 会白占几十 MB 显存 */
      if (p.strokes.length) {
        ensureInkSize(p);
        redrawPage(p);
      }

      renderTextLayer(p, pg, viewport);
    });
  }

  /* 文本层：不可见文字覆盖在画布上，用来取词、选中、复制。
     每次渲染换一个全新的 div —— PDF.js 的 renderTextLayer 是异步的，
     若复用同一个容器，上一轮未结束的任务会继续往里追加，导致节点成倍累积。 */
  function renderTextLayer(p, pg, viewport) {
    if (!pdfjsLib.renderTextLayer) return;
    var token = (p.textToken || 0) + 1;
    p.textToken = token;

    pg.getTextContent().then(function (textContent) {
      if (p.textToken !== token) return;

      var layer = document.createElement("div");
      layer.className = "text-layer";
      layer.style.width = viewport.width + "px";
      layer.style.height = viewport.height + "px";
      layer.style.setProperty("--scale-factor", String(viewport.scale));

      if (p.textLayer && p.textLayer.parentNode) {
        p.textLayer.parentNode.replaceChild(layer, p.textLayer);
      } else if (p.ink && p.ink.parentNode) {
        p.ink.parentNode.insertBefore(layer, p.ink);
      } else {
        p.wrap.appendChild(layer);
      }
      p.textLayer = layer;

      var task = pdfjsLib.renderTextLayer({
        textContentSource: textContent,
        container: layer,
        viewport: viewport,
        textDivs: [],
      });
      if (task && task.promise) task.promise.catch(function () {});
    }).catch(function () {});
  }

  /* -------------------------------------------------------------- 缩放 */

  /* 缩放 / 改栏宽之后：视口附近的页立刻重绘，远处的只标记过期并重新挂观察者，
     等滚到跟前才画。以前这里是整套 8~36 页全部重渲染，主线程一下就堵住了。 */
  function rezoomPages(pagesArr, scrollContainer, renderFn, observer, margin) {
    var box = scrollContainer.getBoundingClientRect();
    var m = margin || 700;
    pagesArr.forEach(function (p) {
      p.rendered = false;
      var r = p.wrap.getBoundingClientRect();
      if (r.bottom > box.top - m && r.top < box.bottom + m) {
        renderFn(p.index);
      } else if (observer) {
        // 先摘再挂：让仍在预渲染范围内的页立即重新触发一次
        observer.unobserve(p.wrap);
        observer.observe(p.wrap);
      }
    });
  }

  function setZoom(next, fromFit) {
    next = Math.min(MAX_ZOOM, Math.max(FIT_MIN, next));
    if (next === state.zoom) return;
    if (!fromFit) state.fit = false;

    var firstPage = state.pages[state.currentPage - 1];
    var ratio = 0;
    if (firstPage && firstPage.wrap) {
      var r = firstPage.wrap.getBoundingClientRect();
      ratio = Math.min(1, Math.max(0, (scrollEl.getBoundingClientRect().top - r.top) / r.height));
    }

    state.zoom = next;
    zoomValue.textContent = next + "%";
    hideHover();

    rezoomPages(state.pages, scrollEl, renderPage, renderObserver, 700);

    requestAnimationFrame(function () {
      var page = state.pages[state.currentPage - 1];
      if (!page) return;
      var top =
        page.wrap.offsetTop + page.wrap.offsetHeight * ratio - scrollPadTop();
      scrollEl.scrollTo({ top: Math.max(0, top), behavior: "auto" });
      placeAudioBar();
    });
  }

  document.getElementById("zoomIn").addEventListener("click", function () {
    setZoom(state.zoom + STEP);
  });
  document.getElementById("zoomOut").addEventListener("click", function () {
    setZoom(state.zoom - STEP);
  });
  /* 点百分比回到「适配栏宽」 */
  zoomValue.style.cursor = "pointer";
  zoomValue.title = "点击恢复为适配宽度";
  zoomValue.addEventListener("click", function () {
    state.fit = true;
    var z = fitZoom(scrollEl, state.naturalW);
    if (z === state.zoom) return;
    setZoom(z, true);
  });

  /* ---------------------------------------------------------- 页面位置 */

  /* 宽屏上试卷居中会剩两大块空白，而答案面板又占着右侧，所以给一个
     居中 / 靠左 / 靠右 的切换：靠左时右边整块留给面板和批注，读起来更顺。
     选择记在本地，下次打开还是这个位置。 */
  var ALIGN_KEY = "cet6:pageAlign";
  var ALIGN_MODES = ["center", "left", "right"];
  var ALIGN_TEXT = { center: "居中", left: "靠左", right: "靠右" };
  var alignBtn = document.getElementById("bAlign");
  var alignMode = "center";

  function applyAlign(mode, persist) {
    alignMode = ALIGN_MODES.indexOf(mode) >= 0 ? mode : "center";
    pagesEl.classList.toggle("align-left", alignMode === "left");
    pagesEl.classList.toggle("align-right", alignMode === "right");
    // 靠左时试卷占了左下角，播放器位置由 CSS 按这个标记挪走
    document.body.setAttribute("data-page-align", alignMode);
    alignBtn.setAttribute("data-tip", "页面位置：" + ALIGN_TEXT[alignMode] + "（点击切换）");
    alignBtn.classList.toggle("is-active", alignMode !== "center");
    if (persist) {
      try {
        localStorage.setItem(ALIGN_KEY, alignMode);
      } catch (e) {}
    }
    placeAudioBar();
    hideHover();
  }

  var savedAlign = null;
  try {
    savedAlign = localStorage.getItem(ALIGN_KEY);
  } catch (e) {}
  applyAlign(savedAlign || "center", false);

  alignBtn.addEventListener("click", function () {
    var next = ALIGN_MODES[(ALIGN_MODES.indexOf(alignMode) + 1) % ALIGN_MODES.length];
    applyAlign(next, true);
    toast("页面位置：" + ALIGN_TEXT[next]);
  });

  /* --------------------------------------------------------- 播放器定位 */
  //
  // 播放器是一个竖向小胶囊：默认贴在页面左侧、竖直居中；按住（除按钮与进度条外
  // 的任何地方）可拖到任意位置，位置记在 localStorage 里；双击顶部耳机把手复位。
  // 旧版本会按「页面靠左」的空隙自动漂移，那套逻辑已废弃。

  var AUDIO_POS_KEY = "cet6.audioBarPos";

  function readAudioPos() {
    try {
      var v = JSON.parse(localStorage.getItem(AUDIO_POS_KEY) || "null");
      if (v && typeof v.x === "number" && typeof v.y === "number") return v;
    } catch (e) {}
    return null;
  }

  function saveAudioPos(x, y) {
    try {
      localStorage.setItem(AUDIO_POS_KEY, JSON.stringify({ x: Math.round(x), y: Math.round(y) }));
    } catch (e) {}
  }

  function clearAudioPos() {
    try {
      localStorage.removeItem(AUDIO_POS_KEY);
    } catch (e) {}
  }

  function applyAudioPos(x, y) {
    var w = audioBar.offsetWidth || 58;
    var h = audioBar.offsetHeight || 240;
    var maxX = Math.max(4, window.innerWidth - w - 4);
    var maxY = Math.max(4, window.innerHeight - h - 4);
    var px = Math.min(Math.max(4, Math.round(x)), maxX);
    var py = Math.min(Math.max(4, Math.round(y)), maxY);
    audioBar.style.left = px + "px";
    audioBar.style.top = py + "px";
    return { x: px, y: py };
  }

  function placeAudioBar() {
    if (!audioBar || !audioBar.classList.contains("show")) return;
    var saved = readAudioPos();
    if (saved) {
      applyAudioPos(saved.x, saved.y);
      return;
    }
    var h = audioBar.offsetHeight || 240;
    applyAudioPos(16, Math.max(12, (window.innerHeight - h) / 2));
  }

  (function enableAudioDrag() {
    if (!audioBar) return;
    var drag = null;

    audioBar.addEventListener("pointerdown", function (e) {
      if (e.button !== 0) return;
      // 按钮和进度条有自己的交互，不当作拖动把手
      if (e.target.closest && e.target.closest("button, .ab-seek")) return;
      var r = audioBar.getBoundingClientRect();
      drag = { dx: e.clientX - r.left, dy: e.clientY - r.top };
      audioBar.classList.add("dragging");
      try {
        audioBar.setPointerCapture(e.pointerId);
      } catch (err) {}
      e.preventDefault();
    });

    audioBar.addEventListener("pointermove", function (e) {
      if (!drag) return;
      applyAudioPos(e.clientX - drag.dx, e.clientY - drag.dy);
    });

    function endDrag(e) {
      if (!drag) return;
      drag = null;
      audioBar.classList.remove("dragging");
      var r = audioBar.getBoundingClientRect();
      saveAudioPos(r.left, r.top);
      try {
        audioBar.releasePointerCapture(e.pointerId);
      } catch (err) {}
    }

    audioBar.addEventListener("pointerup", endDrag);
    audioBar.addEventListener("pointercancel", endDrag);

    audioBar.addEventListener("dblclick", function (e) {
      if (e.target.closest && e.target.closest("button")) return;
      clearAudioPos();
      placeAudioBar();
      toast("播放器已复位到左侧");
    });
  })();

  /* ------------------------------------------------------------ 页码导航 */

  /* 页码计算要读每页位置（forced layout），滚动时每帧跑 36 次很浪费。
     压到一帧一次：offsetTop 只读一次，之后纯算术比较。 */
  var pageTick = 0;
  function updateCurrentPage() {
    if (pageTick) return;
    pageTick = requestAnimationFrame(function () {
      pageTick = 0;
      var base = scrollEl.getBoundingClientRect().top;
      var mid = scrollEl.clientHeight * 0.4;
      var top = scrollEl.scrollTop;
      var current = 1;
      for (var i = 0; i < state.pages.length; i++) {
        var p = state.pages[i];
        var topInView = p.wrap.offsetTop - top + base;
        if (topInView <= base + mid) current = p.index + 1;
        else break;
      }
      if (current !== state.currentPage) {
        state.currentPage = current;
        pageCounter.textContent = current + " / " + state.numPages;
      }
    });
  }

  function goToPage(n) {
    var page = state.pages[n - 1];
    if (!page) return;
    scrollEl.scrollTo({ top: page.wrap.offsetTop - scrollPadTop(), behavior: "smooth" });
  }

  document.getElementById("pagePrev").addEventListener("click", function () {
    goToPage(Math.max(1, state.currentPage - 1));
  });
  document.getElementById("pageNext").addEventListener("click", function () {
    goToPage(Math.min(state.numPages, state.currentPage + 1));
  });

  scrollEl.addEventListener(
    "scroll",
    function () {
      updateCurrentPage();
      pageNav.classList.toggle("is-hidden", scrollEl.scrollTop < 80);
    },
    { passive: true }
  );

  /* ------------------------------------------------------------ 页面目录 */

  var outlinePop = null;

  document.getElementById("bOutline").addEventListener("click", function (e) {
    e.stopPropagation();
    if (outlinePop) {
      outlinePop.remove();
      outlinePop = null;
      return;
    }
    outlinePop = document.createElement("div");
    outlinePop.className = "popover open";
    outlinePop.style.position = "fixed";
    outlinePop.style.width = "11rem";
    outlinePop.style.top = "56px";
    var grid = document.createElement("div");
    grid.style.display = "grid";
    grid.style.gridTemplateColumns = "repeat(5, minmax(0, 1fr))";
    grid.style.gap = "0.375rem";

    for (var i = 1; i <= state.numPages; i++) {
      (function (n) {
        var b = document.createElement("button");
        b.type = "button";
        b.className = "year-cell" + (n === state.currentPage ? " active" : "");
        b.textContent = String(n);
        b.addEventListener("click", function () {
          goToPage(n);
          outlinePop.remove();
          outlinePop = null;
        });
        grid.appendChild(b);
      })(i);
    }
    outlinePop.appendChild(grid);
    document.body.appendChild(outlinePop);
    var r = e.currentTarget.getBoundingClientRect();
    outlinePop.style.left = Math.min(window.innerWidth - 190, r.left - 20) + "px";
  });

  document.addEventListener("click", function () {
    if (outlinePop) {
      outlinePop.remove();
      outlinePop = null;
    }
  });

  /* -------------------------------------------------------------- 听力 */
  //
  // 音源优先级：本地文件 > 原站 HLS。
  // 本地文件约定放在 assets/audio/{slug}.mp3（也支持 .m4a / .wav），
  // 与 assets/pdf/{slug}.pdf 同一套 slug 命名，丢进去就能用，无需改任何配置。
  // 三个扩展名全部未命中时，才回落到原站 HLS——那条链路是 AES-128 加密，
  // 密钥接口要求登录（未登录 401），所以基本必然失败，失败后给出说明。

  var LOCAL_AUDIO_EXTS = ["mp3", "m4a", "wav"];
  var LOCAL_AUDIO_TIMEOUT = 2500;

  var hls = null;
  var audioReady = false; // 是否已经确定过音源
  var audioSource = ""; // "local" | "remote"
  var trialToken = 0; // 作废上一轮探测

  function teardownHls() {
    if (hls) {
      hls.destroy();
      hls = null;
    }
  }

  function audioFail() {
    trialToken++;
    teardownHls();
    audioBar.classList.remove("show");
    audioEl.pause();
    audioEl.removeAttribute("src");
    audioReady = false;
    audioSource = "";
    if (!paper.audio) {
      toast("该试卷暂无听力音频（也未找到本地音频）");
      return;
    }
    toast("未找到本地音频；原站音频受登录保护，无法解密播放");
  }

  function startRemoteAudio() {
    if (!paper.audio) {
      audioFail();
      return;
    }
    if (audioEl.canPlayType("application/vnd.apple.mpegurl")) {
      audioSource = "remote";
      // 监听器必须一次性：否则失败后重试时，旧的 error 回调会把新一轮探测再次打断
      var onNativeErr = function () {
        audioEl.removeEventListener("error", onNativeErr);
        audioFail();
      };
      audioEl.addEventListener("error", onNativeErr);
      audioEl.src = paper.audio;
    } else if (window.Hls && window.Hls.isSupported()) {
      audioSource = "remote";
      hls = new window.Hls();
      hls.on(window.Hls.Events.ERROR, function (evt, data) {
        if (!data || !data.fatal) return;
        audioFail();
      });
      hls.loadSource(paper.audio);
      hls.attachMedia(audioEl);
    } else {
      toast("当前浏览器不支持 HLS 音频播放");
      audioBar.classList.remove("show");
      audioReady = false;
      return;
    }
    audioEl.play().catch(function () {});
  }

  // 清单命中：直接播本地文件；万一文件被删/损坏，再退回按扩展名探测
  function playLocalUrl(url) {
    var token = ++trialToken;
    function onErr() {
      audioEl.removeEventListener("error", onErr);
      if (token !== trialToken) return;
      tryLocalAudio(0);
    }
    audioEl.addEventListener("error", onErr);
    audioSource = "local";
    audioEl.src = url;
    audioEl.load();
    audioEl.play().catch(function () {});
  }

  function tryLocalAudio(idx) {
    if (idx >= LOCAL_AUDIO_EXTS.length) {
      startRemoteAudio();
      return;
    }
    var token = ++trialToken;
    var done = false;
    var timer = 0;
    var url = "assets/audio/" + paper.slug + "." + LOCAL_AUDIO_EXTS[idx];

    function cleanup() {
      clearTimeout(timer);
      audioEl.removeEventListener("loadedmetadata", onOk);
      audioEl.removeEventListener("error", onErr);
    }

    function onOk() {
      if (done || token !== trialToken) return;
      done = true;
      cleanup();
      audioSource = "local";
      audioEl.play().catch(function () {});
    }

    function onErr() {
      if (done || token !== trialToken) return;
      done = true;
      cleanup();
      tryLocalAudio(idx + 1);
    }

    audioEl.addEventListener("loadedmetadata", onOk);
    audioEl.addEventListener("error", onErr);
    // 极端情况下（某些协议下不抛 error）用超时兜底，避免卡死在空白播放器
    timer = setTimeout(onErr, LOCAL_AUDIO_TIMEOUT);

    audioEl.src = url;
    audioEl.load();
  }

  document.getElementById("bAudio").addEventListener("click", function () {
    var show = audioBar.classList.toggle("show");
    placeAudioBar();
    if (!show) {
      audioEl.pause();
      return;
    }
    if (audioReady) return;
    audioReady = true;
    teardownHls();

    // 清单里显式标注为 null = 这套确实没有任何音源，不必再联网试
    var known = window.CET6_AUDIO ? window.CET6_AUDIO[paper.slug] : undefined;
    if (known === null) {
      audioBar.classList.remove("show");
      audioReady = false;
      toast("该套听力音频暂缺（来源站未收录）");
      return;
    }
    if (typeof known === "string" && known) {
      playLocalUrl(known);
      return;
    }
    tryLocalAudio(0);
  });

  /* ------------------------------------------------ 播放器自绘控件（竖排） */
  //
  // 原生 <audio controls> 只能横排，且在小宽度下必然压正文，所以界面上换成
  // 自绘的竖排控件：播放键、竖向进度条、双行时间、倍速。原生元素只留作播放引擎。

  var abPlay = document.getElementById("abPlay");
  var abSeek = document.getElementById("abSeek");
  var abSeekFill = document.getElementById("abSeekFill");
  var abSeekThumb = document.getElementById("abSeekThumb");
  var abTimeCur = document.getElementById("abTimeCur");
  var abTimeTotal = document.getElementById("abTimeTotal");
  var abSpeed = document.getElementById("abSpeed");

  var SPEEDS = [1, 1.25, 1.5, 2, 0.75];
  var speedIdx = 0;

  function fmtClock(sec) {
    if (!isFinite(sec) || sec < 0) sec = 0;
    var m = Math.floor(sec / 60);
    var s = Math.floor(sec % 60);
    return m + ":" + (s < 10 ? "0" + s : "" + s);
  }

  function syncProgress() {
    var d = audioEl.duration;
    var cur = audioEl.currentTime || 0;
    var pct = isFinite(d) && d > 0 ? Math.min(100, Math.max(0, (cur / d) * 100)) : 0;
    if (abSeekFill) abSeekFill.style.height = pct + "%";
    if (abSeekThumb) abSeekThumb.style.bottom = pct + "%";
    if (abTimeCur) abTimeCur.textContent = fmtClock(cur);
    if (abTimeTotal) abTimeTotal.textContent = isFinite(d) && d > 0 ? fmtClock(d) : "--:--";
  }

  function syncPlayState() {
    audioBar.classList.toggle("playing", !audioEl.paused && !audioEl.ended);
  }

  audioEl.addEventListener("timeupdate", syncProgress);
  audioEl.addEventListener("loadedmetadata", syncProgress);
  audioEl.addEventListener("durationchange", syncProgress);
  audioEl.addEventListener("seeked", syncProgress);
  audioEl.addEventListener("play", function () {
    // 换源后 playbackRate 会被重置，每次开播重新对齐当前倍速
    if (audioEl.playbackRate !== SPEEDS[speedIdx]) audioEl.playbackRate = SPEEDS[speedIdx];
    syncPlayState();
  });
  audioEl.addEventListener("pause", syncPlayState);
  audioEl.addEventListener("ended", syncPlayState);

  if (abPlay) {
    abPlay.addEventListener("click", function () {
      if (audioEl.paused || audioEl.ended) audioEl.play().catch(function () {});
      else audioEl.pause();
    });
  }

  function seekToRatio(ratio) {
    var d = audioEl.duration;
    if (!isFinite(d) || d <= 0) return;
    audioEl.currentTime = Math.min(Math.max(0, ratio) * d, Math.max(0, d - 0.05));
    syncProgress();
  }

  function ratioFromEvent(e) {
    var r = abSeek.getBoundingClientRect();
    if (!r.height) return 0;
    return Math.min(1, Math.max(0, (r.bottom - e.clientY) / r.height));
  }

  if (abSeek) {
    (function () {
      var seeking = false;
      abSeek.addEventListener("pointerdown", function (e) {
        if (e.button !== 0) return;
        seeking = true;
        try {
          abSeek.setPointerCapture(e.pointerId);
        } catch (err) {}
        seekToRatio(ratioFromEvent(e));
        e.preventDefault();
        e.stopPropagation();
      });
      abSeek.addEventListener("pointermove", function (e) {
        if (!seeking) return;
        seekToRatio(ratioFromEvent(e));
      });
      function stop(e) {
        if (!seeking) return;
        seeking = false;
        try {
          abSeek.releasePointerCapture(e.pointerId);
        } catch (err) {}
      }
      abSeek.addEventListener("pointerup", stop);
      abSeek.addEventListener("pointercancel", stop);

      // 键盘微调：上下方向键 ±5 秒，Home/End 跳首尾
      abSeek.addEventListener("keydown", function (e) {
        var d = audioEl.duration;
        if (!isFinite(d) || d <= 0) return;
        if (e.key === "ArrowUp" || e.key === "ArrowRight") {
          e.preventDefault();
          audioEl.currentTime = Math.min(d, audioEl.currentTime + 5);
          syncProgress();
        } else if (e.key === "ArrowDown" || e.key === "ArrowLeft") {
          e.preventDefault();
          audioEl.currentTime = Math.max(0, audioEl.currentTime - 5);
          syncProgress();
        } else if (e.key === "Home") {
          e.preventDefault();
          audioEl.currentTime = 0;
          syncProgress();
        } else if (e.key === "End") {
          e.preventDefault();
          audioEl.currentTime = Math.max(0, d - 0.5);
          syncProgress();
        }
      });
    })();
  }

  if (abSpeed) {
    abSpeed.addEventListener("click", function () {
      speedIdx = (speedIdx + 1) % SPEEDS.length;
      var rate = SPEEDS[speedIdx];
      audioEl.playbackRate = rate;
      abSpeed.textContent = rate + "×";
      abSpeed.classList.toggle("on", rate !== 1);
      toast("播放速度：" + rate + "×");
    });
  }

  /* 空格键播放/暂停。
     注意不能因为焦点落在按钮上就放行：点完「听力」按钮焦点仍停在它上面，
     浏览器会把空格当成「再按一次按钮」，直接把音频条关掉。所以只要音频条
     开着就一律接管，并把焦点从按钮上摘掉，避免同一下空格触发两次。
     文本输入框、可编辑区域不接管，否则打不出空格。 */
  document.addEventListener("keydown", function (e) {
    if (e.key !== " " && e.code !== "Space") return;
    if (e.ctrlKey || e.altKey || e.metaKey) return;
    var t = e.target;
    var tag = t && t.tagName ? t.tagName : "";
    if (tag === "INPUT" || tag === "TEXTAREA") return;
    if (t && t.isContentEditable) return;
    // 焦点在播放器自身（原生控件的空格本来就能暂停）时不重复处理
    if (t === audioEl || (audioEl.contains && audioEl.contains(t))) return;
    if (!audioBar.classList.contains("show")) return;
    if (!audioEl.currentSrc && !audioEl.getAttribute("src")) return;

    e.preventDefault();
    if (e.repeat) return;
    var act = document.activeElement;
    if (act && act !== document.body && act !== audioEl && typeof act.blur === "function") act.blur();
    if (audioEl.paused) audioEl.play().catch(function () {});
    else audioEl.pause();
  });

  /* ------------------------------------------------------------ 下载/全屏 */

  document.getElementById("bDownload").addEventListener("click", function () {
    window.open(paper.pdf, "_blank", "noopener");
  });

  var fsBtn = document.getElementById("bFullscreen");

  function syncFullscreen() {
    var isFs = Boolean(document.fullscreenElement);
    fsBtn.setAttribute("data-tip", isFs ? "退出全屏" : "进入全屏");
    fsBtn.setAttribute("aria-label", isFs ? "退出全屏" : "进入全屏");
  }

  fsBtn.addEventListener("click", function () {
    if (!document.fullscreenElement) {
      var root = document.documentElement;
      if (!root.requestFullscreen) {
        toast("当前浏览器不支持网页全屏");
        return;
      }
      root.requestFullscreen().catch(function () {
        toast("当前浏览器阻止了网页全屏");
      });
    } else {
      document.exitFullscreen();
    }
  });

  document.addEventListener("fullscreenchange", syncFullscreen);

  /* -------------------------------------------------------- 点词查义 */

  /* PDF 里没有字符信息，只有画好的图形；点词要先有一层「透明文字」叠在画面上。
     这层就是 .text-layer（PDF.js renderTextLayer 生成），文字设为透明色，
     视觉上完全看不见，但浏览器仍能对它做光标定位和选区。 */

  var dictLoaded = false;
  var dictLoading = null;
  var dictCard = null;

  function loadDict() {
    if (dictLoaded) return Promise.resolve(true);
    if (dictLoading) return dictLoading;
    dictLoading = new Promise(function (resolve) {
      var s = document.createElement("script");
      s.src = "assets/dict/cet6.js";
      s.onload = function () {
        dictLoaded = true;
        resolve(true);
      };
      s.onerror = function () {
        resolve(false);
      };
      document.head.appendChild(s);
    });
    return dictLoading;
  }

  function caretFromPoint(x, y) {
    if (document.caretRangeFromPoint) return document.caretRangeFromPoint(x, y);
    if (document.caretPositionFromPoint) {
      var pos = document.caretPositionFromPoint(x, y);
      if (!pos) return null;
      var r = document.createRange();
      r.setStart(pos.offsetNode, pos.offset);
      r.collapse(true);
      return r;
    }
    return null;
  }

  var WORD_CHAR = /[A-Za-z\u00C0-\u024F'\-]/;

  function wordAt(cx, cy) {
    var range = caretFromPoint(cx, cy);
    if (!range) return null;
    var node = range.startContainer;
    if (node.nodeType !== 3) return null;
    var text = node.textContent || "";
    var off = range.startOffset;
    if (!text) return null;

    var start = off;
    var end = off;
    while (start > 0 && WORD_CHAR.test(text.charAt(start - 1))) start--;
    while (end < text.length && WORD_CHAR.test(text.charAt(end))) end++;

    var raw = text.slice(start, end);
    var word = raw.replace(/^['\-]+/, "").replace(/['\-]+$/, "");
    if (!word || !/[A-Za-z]/.test(word)) return null;
    if (word.length < 2) return null;

    // 记录高亮范围，供弹层下方画下划线用
    var rect = null;
    try {
      var r2 = document.createRange();
      r2.setStart(node, start);
      r2.setEnd(node, start + word.length);
      var rects = r2.getClientRects();
      if (rects.length) rect = rects[0];
    } catch (e) {}

    return { word: word, rect: rect };
  }

  /* ---------------------------- 悬停高亮 ---------------------------- */

  /* 文本层是透明的，肉眼看不到「词」在哪里，鼠标划过时容易不知道会点到哪个词。
     这里用一层固定定位的方框，套住光标下的那个单词（底纹 + 描边）。 */

  var hoverBox = null;
  var hoverKey = "";
  var hoverRaf = 0;
  var hoverPoint = null;

  function ensureHoverBox() {
    if (hoverBox && hoverBox.parentNode) return hoverBox;
    hoverBox = document.createElement("div");
    hoverBox.className = "word-hover";
    document.body.appendChild(hoverBox);
    return hoverBox;
  }

  function hideHoverBox() {
    hoverKey = "";
    if (hoverBox) hoverBox.classList.remove("show");
  }

  function hideHover() {
    hideHoverBox();
    hoverPoint = null;
    if (hoverRaf) {
      cancelAnimationFrame(hoverRaf);
      hoverRaf = 0;
    }
  }

  /* 只在真正命中文字时才算数：页边空白处 caretRangeFromPoint 会「吸附」到最近的字符，
     不校验就会在空白处标出老远的一个词。 */
  function hoverTarget(x, y) {
    var el = document.elementFromPoint(x, y);
    if (!el || !el.closest) return null;
    if (!el.closest(".text-layer")) return null;

    var found = wordAt(x, y);
    if (!found || !found.rect) return null;

    var r = found.rect;
    var padY = r.height * 0.55 + 2;
    if (y < r.top - padY || y > r.bottom + padY) return null;
    if (x < r.left - 6 || x > r.right + 6) return null;
    return found;
  }

  function paintHover(found) {
    var box = ensureHoverBox();
    var r = found.rect;
    var pad = 2;
    box.style.width = Math.max(4, Math.round(r.width + pad * 2)) + "px";
    box.style.height = Math.max(4, Math.round(r.height + pad * 2)) + "px";
    box.style.left = Math.round(r.left - pad) + "px";
    box.style.top = Math.round(r.top - pad) + "px";
    box.classList.add("show");
  }

  function onHoverMove(e) {
    hoverPoint = { x: e.clientX, y: e.clientY };
    if (hoverRaf) return;
    hoverRaf = requestAnimationFrame(function () {
      hoverRaf = 0;
      var p = hoverPoint;
      if (!p) return;

      // 画笔 / 荧光笔 / 橡皮模式下不干扰
      if (state.tool !== "pointer") {
        hideHoverBox();
        return;
      }
      // 正在划选文字时不显示，免得盖住选区
      var sel = window.getSelection && window.getSelection();
      if (sel && !sel.isCollapsed && String(sel).trim()) {
        hideHoverBox();
        return;
      }

      var found = hoverTarget(p.x, p.y);
      if (!found || !found.rect) {
        hideHoverBox();
        return;
      }

      var r = found.rect;
      var key = found.word + "@" + Math.round(r.left) + "," + Math.round(r.top) + "," + Math.round(r.width);
      if (key === hoverKey) return;
      hoverKey = key;
      paintHover(found);
    });
  }

  pagesEl.addEventListener("mousemove", onHoverMove, { passive: true });
  pagesEl.addEventListener("mouseleave", hideHover);

  /* 滚动 / 缩放后坐标全变了，按最后鼠标位置重算一次（鼠标没动也要跟上） */
  scrollEl.addEventListener(
    "scroll",
    function () {
      if (!hoverPoint) return;
      hoverKey = "";
      onHoverMove({ clientX: hoverPoint.x, clientY: hoverPoint.y });
    },
    { passive: true }
  );
  window.addEventListener("resize", hideHover);

  function lookup(word) {
    var key = word.toLowerCase();
    var dict = window.CET6_DICT || {};
    var exch = window.CET6_EXCH || {};
    var hit = dict[key];
    var base = key;
    if (!hit && exch[key]) {
      base = exch[key];
      hit = dict[base];
    }
    if (!hit) {
      // 规则还原：复数 / 三单 / 过去式 / 进行时
      var cands = [];
      if (/ies$/.test(key)) cands.push(key.slice(0, -3) + "y");
      if (/es$/.test(key)) cands.push(key.slice(0, -2));
      if (/s$/.test(key)) cands.push(key.slice(0, -1));
      if (/ied$/.test(key)) cands.push(key.slice(0, -3) + "y");
      if (/ed$/.test(key)) cands.push(key.slice(0, -2), key.slice(0, -1));
      if (/ing$/.test(key)) cands.push(key.slice(0, -3), key.slice(0, -3) + "e");
      if (/ly$/.test(key)) cands.push(key.slice(0, -2));
      for (var i = 0; i < cands.length; i++) {
        if (dict[cands[i]]) {
          base = cands[i];
          hit = dict[base];
          break;
        }
      }
    }
    if (!hit) return null;
    return { base: base, phonetic: hit[0] || "", translation: hit[1] || "" };
  }

  function ensureCard() {
    if (dictCard) return dictCard;
    dictCard = document.createElement("div");
    dictCard.className = "dict-card";
    dictCard.innerHTML =
      '<div class="dict-head">' +
      '<span class="dict-word"></span>' +
      '<button class="dict-speak" type="button" aria-label="朗读">' +
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
      '<path d="M11 5 6 9H2v6h4l5 4V5z" /><path d="M15.5 8.5a5 5 0 0 1 0 7" /><path d="M19 5a9 9 0 0 1 0 14" />' +
      "</svg></button>" +
      "</div>" +
      '<div class="dict-phonetic"></div>' +
      '<div class="dict-body"></div>' +
      '<div class="dict-foot"></div>';
    document.body.appendChild(dictCard);

    dictCard.querySelector(".dict-speak").addEventListener("click", function (e) {
      e.stopPropagation();
      speak(dictCard.getAttribute("data-word"));
    });
    return dictCard;
  }

  function speak(word) {
    if (!word || !window.speechSynthesis) return;
    try {
      window.speechSynthesis.cancel();
      var u = new SpeechSynthesisUtterance(word);
      u.lang = "en-US";
      u.rate = 0.9;
      var voices = window.speechSynthesis.getVoices() || [];
      for (var i = 0; i < voices.length; i++) {
        if (/en[-_]US/i.test(voices[i].lang)) {
          u.voice = voices[i];
          break;
        }
      }
      window.speechSynthesis.speak(u);
    } catch (e) {}
  }

  function hideDict() {
    if (dictCard) dictCard.classList.remove("show");
  }

  function placeCard(rect, cx, cy) {
    var card = dictCard;
    if (!card) return;

    var pad = 10;
    var topBar = 76;
    var bottomEdge = window.innerHeight - 12;
    var MIN_H = 108; // 再矮就看不清释义了

    // 用 offsetWidth/offsetHeight 而非 getBoundingClientRect：后者含入场缩放，量出来偏小
    card.style.maxHeight = "";
    var w = card.offsetWidth;
    var h = card.offsetHeight;

    var aTop = rect ? rect.top : cy;
    var aBottom = rect ? rect.bottom : cy;
    var above = aTop - pad - topBar;
    var below = bottomEdge - aBottom - pad;

    // 优先放上方：卡片压住的都是刚读完的行，不会挡住接下来要读的正文
    var side = "above";
    if (above < MIN_H) side = "below";
    if (side === "below" && below < MIN_H && above > below) side = "above";

    var top, maxH;
    if (side === "above") {
      // 从工具栏下沿到词顶，就是卡片能用的全部高度
      var limit = Math.max(0, aTop - topBar - 2);
      maxH = Math.min(h, Math.max(MIN_H, limit));
      top = aTop - maxH - pad;
      if (top < topBar) top = topBar;
    } else {
      var limit2 = Math.max(0, bottomEdge - aBottom - 2);
      maxH = Math.min(h, Math.max(MIN_H, limit2));
      top = aBottom + pad;
    }
    // 空间确实不够时压缩卡片（内部可滚动），而不是越界或盖住正文
    card.style.maxHeight = maxH + "px";

    var left = (rect ? rect.left : cx) + (rect ? rect.width / 2 : 0) - w / 2;
    left = Math.max(12, Math.min(window.innerWidth - w - 12, left));
    top = Math.max(8, Math.min(window.innerHeight - 24, top));

    card.style.left = Math.round(left) + "px";
    card.style.top = Math.round(top) + "px";
  }

  function showDict(word, rect, cx, cy) {
    var card = ensureCard();
    var info = lookup(word);

    card.setAttribute("data-word", info ? info.base : word);
    card.querySelector(".dict-word").textContent = info ? info.base : word;
    card.querySelector(".dict-phonetic").textContent = info && info.phonetic ? "/" + info.phonetic + "/" : "";
    card.querySelector(".dict-body").textContent = info
      ? info.translation
      : "本地词典未收录该词。";
    card.querySelector(".dict-foot").textContent =
      info && info.base !== word.toLowerCase() ? "原形：" + info.base : "";
    card.querySelector(".dict-speak").style.display = info ? "" : "none";

    card.classList.add("show");
    placeCard(rect, cx, cy);
  }

  /* 词典首次加载有 1.3 MB，先弹个占位，避免点了没反应 */
  function showDictLoading(word, rect, cx, cy) {
    var card = ensureCard();
    card.setAttribute("data-word", word);
    card.querySelector(".dict-word").textContent = word;
    card.querySelector(".dict-phonetic").textContent = "";
    card.querySelector(".dict-body").textContent = "正在加载本地词典…";
    card.querySelector(".dict-foot").textContent = "";
    card.querySelector(".dict-speak").style.display = "none";
    card.classList.add("show");
    placeCard(rect, cx, cy);
  }

  /* 答案面板里的普通 HTML 文本（范文、译文、听力原文）没有 PDF 文本层，
     改用 caretRangeFromPoint 拿到光标所在的文本节点，再向两侧扩成单词 */
  function wordAtCaret(x, y) {
    var range = null;
    if (document.caretRangeFromPoint) {
      range = document.caretRangeFromPoint(x, y);
    } else if (document.caretPositionFromPoint) {
      var pos = document.caretPositionFromPoint(x, y);
      if (pos && pos.offsetNode) {
        range = document.createRange();
        range.setStart(pos.offsetNode, pos.offset);
        range.collapse(true);
      }
    }
    if (!range || !range.startContainer) return null;
    var node = range.startContainer;
    if (node.nodeType !== 3) return null;
    var text = node.nodeValue || "";
    var off = range.startOffset;
    var isWordChar = function (ch) {
      return /[A-Za-z'\-]/.test(ch);
    };
    var s = off;
    var t = off;
    while (s > 0 && isWordChar(text.charAt(s - 1))) s--;
    while (t < text.length && isWordChar(text.charAt(t))) t++;
    var word = text.slice(s, t).replace(/^[-']+|[-']+$/g, "");
    if (word.length < 2 || !/[A-Za-z]/.test(word)) return null;
    var r = document.createRange();
    r.setStart(node, s);
    r.setEnd(node, t);
    var rect = r.getBoundingClientRect();
    if (!rect || !rect.width) return null;
    return { word: word, rect: rect };
  }

  /* 答案面板里的英文没有可点的外观，鼠标划过先用同一个黄色方框标出光标下的词。
     方框本身由上面的 ensureHoverBox / paintHover 负责，PDF 文本层与面板共用一套。 */
  function bindAnswerLookup(body) {
    var frame = 0;
    var dragging = false;

    /* pointermove 触发很密，用 requestAnimationFrame 压到每帧最多算一次 */
    body.addEventListener("pointermove", function (ev) {
      if (ev.pointerType === "touch" || dragging) return;
      var x = ev.clientX;
      var y = ev.clientY;
      var el = ev.target;
      if (frame) return;
      frame = requestAnimationFrame(function () {
        frame = 0;
        var hit = el && el.closest ? el.closest(".ans-text, .ans-script-body, .ans-word") : null;
        if (!hit) return hideHoverBox();
        // 修改模式下悬停答案格不画取词方框，避免干扰点击
        if (editMode && el.closest(".ans-cell")) return hideHoverBox();
        // 正在拖选文字时不要跟着框来框去
        var sel = window.getSelection();
        if (sel && !sel.isCollapsed && String(sel).trim()) return hideHoverBox();

        var rect = null;
        if (el.closest(".ans-word")) {
          rect = el.getBoundingClientRect();
        } else {
          var found = wordAtCaret(x, y);
          rect = found && found.rect;
        }
        if (!rect || !rect.width) return hideHoverBox();

        var key = "ans@" + Math.round(rect.left) + "," + Math.round(rect.top) + "," + Math.round(rect.width);
        if (key === hoverKey) return;
        hoverKey = key;
        paintHover({ rect: rect });
      });
    });
    body.addEventListener("pointerdown", function () {
      dragging = true;
      hideHoverBox();
    });
    document.addEventListener("pointerup", function () {
      dragging = false;
    });
    body.addEventListener("pointerleave", hideHoverBox);
    body.addEventListener("scroll", function () {
      hideHover();
      hideDict();
    }, { passive: true });

    body.addEventListener("click", function (e) {
      var hit = e.target.closest ? e.target.closest(".ans-text, .ans-script-body, .ans-word") : null;
      if (!hit) return;
      if (e.target.closest("button, summary")) return;
      // 修改模式下点答案格/词库词是在切换字母，不要弹词典
      if (editMode && e.target.closest && e.target.closest(".ans-cell")) return;
      var sel = window.getSelection();
      if (sel && !sel.isCollapsed && sel.toString().trim()) return;
      var found = wordAtCaret(e.clientX, e.clientY);
      if (!found) return;
      e.stopPropagation();
      if (dictLoaded) {
        showDict(found.word, found.rect, e.clientX, e.clientY);
        return;
      }
      showDictLoading(found.word, found.rect, e.clientX, e.clientY);
      loadDict().then(function (ok) {
        if (!ok) {
          toast("词典资源缺失，无法查询");
          hideDict();
          return;
        }
        showDict(found.word, found.rect, e.clientX, e.clientY);
      });
    });
  }

  pagesEl.addEventListener("click", function (e) {
    if (state.tool !== "pointer") return;
    var hitLayer = e.target && e.target.closest ? e.target.closest(".text-layer") : null;
    if (!hitLayer) {
      hideDict();
      return;
    }
    // 正在拖选一段文字时不要弹卡片，否则会打断复制
    var sel = window.getSelection();
    if (sel && !sel.isCollapsed && sel.toString().trim()) {
      hideDict();
      return;
    }
    var found = wordAt(e.clientX, e.clientY);
    if (!found) {
      hideDict();
      return;
    }
    e.preventDefault();
    // 这次点击已经由页面自己处理了（查词），不要再冒泡到 document 的「点外部关闭」，
    // 否则卡片刚 show 出来就被同一个事件关掉。
    e.stopPropagation();

    if (dictLoaded) {
      showDict(found.word, found.rect, e.clientX, e.clientY);
      return;
    }
    showDictLoading(found.word, found.rect, e.clientX, e.clientY);
    loadDict().then(function (ok) {
      if (!ok) {
        toast("词典资源缺失，无法查询");
        hideDict();
        return;
      }
      showDict(found.word, found.rect, e.clientX, e.clientY);
    });
  });

  document.addEventListener("click", function (e) {
    if (!dictCard || !dictCard.classList.contains("show")) return;
    if (dictCard.contains(e.target)) return;
    hideDict();
  });

  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape") hideDict();
  });

  scrollEl.addEventListener("scroll", hideDict, { passive: true });
  window.addEventListener("resize", hideDict);

  /* --------------------------------------------------------- 参考答案面板 */

  /* ---- 答案人工修正（存 localStorage） ----
     来源数据（answers.js）偶尔有错。在答案面板里点「修改答案」进入修改模式后，
     点击任意答案格即可循环切换字母（按题型决定可选范围），改动实时按
     { slug: { 题型名: { 题号: 字母 } } } 存进 localStorage；渲染时优先取本地
     修改值，改回原字母即自动还原。重建 answers.js 不会覆盖这里的修改。 */
  var OVR_KEY = "cet6:answerOverrides";
  var ansData = null;
  var editMode = false;

  function loadOverrides() {
    try {
      var o = JSON.parse(localStorage.getItem(OVR_KEY) || "{}");
      return o && typeof o === "object" ? o : {};
    } catch (e) {
      return {};
    }
  }

  function saveOverrides(o) {
    try {
      localStorage.setItem(OVR_KEY, JSON.stringify(o));
    } catch (e) {}
  }

  function paperOvr() {
    var o = loadOverrides();
    return (o[paper.slug] && typeof o[paper.slug] === "object" ? o[paper.slug] : null) || {};
  }

  function setOvr(partName, num, letter) {
    var o = loadOverrides();
    if (!o[paper.slug]) o[paper.slug] = {};
    if (!o[paper.slug][partName]) o[paper.slug][partName] = {};
    o[paper.slug][partName][num] = letter;
    saveOverrides(o);
  }

  function clearOvr(partName, num) {
    var o = loadOverrides();
    if (!o[paper.slug] || !o[paper.slug][partName]) return;
    delete o[paper.slug][partName][num];
    if (!Object.keys(o[paper.slug][partName]).length) delete o[paper.slug][partName];
    if (!Object.keys(o[paper.slug]).length) delete o[paper.slug];
    saveOverrides(o);
  }

  // 听力/仔细阅读四个选项；选词填空 15 个单词 A–O；信息匹配 16 个段落 A–P
  function letterCycle(name) {
    if (/选词/.test(name || "")) {
      return ["A", "B", "C", "D", "E", "F", "G", "H", "I", "J", "K", "L", "M", "N", "O"];
    }
    if (/匹配/.test(name || "")) {
      return ["A", "B", "C", "D", "E", "F", "G", "H", "I", "J", "K", "L", "M", "N", "O", "P"];
    }
    return ["A", "B", "C", "D"];
  }

  // 把面板上的题型名映射到 answer_fixes.json 的 section key
  function sectionOfPart(name) {
    if (/听力/.test(name || "")) return "listening";
    if (/选词/.test(name || "")) return "cloze";
    if (/匹配/.test(name || "")) return "matching";
    return "passage";
  }

  // 把 localStorage 里的全部修改整理成 answer_fixes.json 兼容格式，
  // 导出的文件可直接合并进 _source/answer_fixes.json 固化进数据源
  function buildFixesJson() {
    var o = loadOverrides();
    var out = {};
    Object.keys(o).forEach(function (slug) {
      var sec = {};
      Object.keys(o[slug]).forEach(function (partName) {
        var s = sectionOfPart(partName);
        if (!sec[s]) sec[s] = {};
        var m = o[slug][partName];
        Object.keys(m).forEach(function (num) {
          sec[s][num] = String(m[num]);
        });
      });
      if (Object.keys(sec).length) out[slug] = sec;
    });
    return out;
  }

  function downloadFixes() {
    var data = buildFixesJson();
    if (!Object.keys(data).length) {
      toast("还没有任何修改记录");
      return;
    }
    var blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
    var a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "answer_fixes_" + new Date().toISOString().slice(0, 10) + ".json";
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () {
      URL.revokeObjectURL(a.href);
    }, 1000);
    toast("修改记录已导出为 JSON 文件");
  }

  var ansDrawer = null;
  var ANS_W_KEY = "cet6:ansWidth";
  var ANS_W_DEFAULT = 416;

  function ansWidthRange() {
    var vw = window.innerWidth;
    return [Math.round(Math.min(288, vw * 0.6)), Math.round(vw * 0.94)];
  }

  function applyAnsWidth(px, persist) {
    if (!ansDrawer) return;
    var r = ansWidthRange();
    var w = Math.max(r[0], Math.min(r[1], Math.round(px)));
    ansDrawer.style.setProperty("--ans-w", w + "px");
    if (persist) {
      try {
        localStorage.setItem(ANS_W_KEY, String(w));
      } catch (err) {}
    }
    placeAudioBar();
  }

  function bindAnsGrip(grip) {
    grip.addEventListener("pointerdown", function (e) {
      if (e.button !== undefined && e.button !== 0) return;
      e.preventDefault();
      var startX = e.clientX;
      var startW = ansDrawer.getBoundingClientRect().width;
      grip.classList.add("dragging");
      document.documentElement.classList.add("ans-resizing");
      try {
        grip.setPointerCapture(e.pointerId);
      } catch (err) {}

      function onMove(ev) {
        applyAnsWidth(startW - (ev.clientX - startX), false);
      }
      function onUp(ev) {
        grip.classList.remove("dragging");
        document.documentElement.classList.remove("ans-resizing");
        grip.removeEventListener("pointermove", onMove);
        grip.removeEventListener("pointerup", onUp);
        grip.removeEventListener("pointercancel", onUp);
        try {
          grip.releasePointerCapture(ev.pointerId);
        } catch (err) {}
        applyAnsWidth(ansDrawer.getBoundingClientRect().width, true);
      }
      grip.addEventListener("pointermove", onMove);
      grip.addEventListener("pointerup", onUp);
      grip.addEventListener("pointercancel", onUp);
    });

    grip.addEventListener("dblclick", function () {
      applyAnsWidth(Math.min(ANS_W_DEFAULT, ansWidthRange()[1]), true);
    });
  }

  function buildAnswerDrawer() {
    var wrap = document.createElement("div");
    wrap.className = "ans-drawer";

    var grip = document.createElement("div");
    grip.className = "ans-grip";
    grip.title = "拖动调整宽度，双击恢复默认";
    wrap.appendChild(grip);

    var head = document.createElement("div");
    head.className = "ans-head";
    var title = document.createElement("div");
    title.textContent = "参考答案";
    var actions = document.createElement("div");
    actions.className = "ans-head-actions";
    var edit = document.createElement("button");
    edit.type = "button";
    edit.className = "icon-btn sm ans-edit-btn";
    edit.setAttribute("aria-label", "修改答案");
    edit.setAttribute("data-tip", "修改答案");
    edit.innerHTML =
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z" /><path d="m15 5 4 4" /></svg>';
    edit.addEventListener("click", function (e) {
      e.stopPropagation();
      editMode = !editMode;
      ansDrawer.classList.toggle("editing", editMode);
      edit.classList.toggle("is-active", editMode);
      if (ansData) renderAnswers(ansDrawer.querySelector(".ans-body"), ansData);
      toast(
        editMode
          ? "修改模式：点击答案格切换字母，改完自动保存"
          : "已退出修改模式（修改结果已保存）"
      );
    });
    var close = document.createElement("button");
    close.type = "button";
    close.className = "icon-btn sm";
    close.setAttribute("aria-label", "关闭");
    close.innerHTML =
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>';
    close.addEventListener("click", function (e) {
      e.stopPropagation();
      toggleAnswers(false);
    });
    head.appendChild(title);
    actions.appendChild(edit);
    actions.appendChild(close);
    head.appendChild(actions);

    var body = document.createElement("div");
    body.className = "ans-body";
    wrap.appendChild(head);
    wrap.appendChild(body);
    document.body.appendChild(wrap);

    bindAnsGrip(grip);
    bindAnswerLookup(body);
    var saved = 0;
    try {
      saved = parseInt(localStorage.getItem(ANS_W_KEY) || "0", 10) || 0;
    } catch (err) {}
    var rng = ansWidthRange();
    applyAnsWidth(saved ? saved : Math.min(ANS_W_DEFAULT, rng[1]), false);
    return wrap;
  }

  /* ---- 听力原文（按需加载 assets/js/listening.js，避免每次开卷都读 500KB） ---- */

  var listenLoading = false;
  var listenQueue = [];

  function ensureListening(cb) {
    if (window.CET6_LISTENING) {
      cb();
      return;
    }
    listenQueue.push(cb);
    if (listenLoading) return;
    listenLoading = true;
    var s = document.createElement("script");
    s.src = "assets/js/listening.js?v=5d2f27";
    s.onload = s.onerror = function () {
      listenLoading = false;
      var q = listenQueue.slice();
      listenQueue = [];
      q.forEach(function (f) {
        try {
          f();
        } catch (err) {}
      });
    };
    document.head.appendChild(s);
  }

  function scriptOf(slug) {
    var d = window.CET6_LISTENING;
    if (!d) return null;
    var v = d[slug];
    var n = 0;
    while (v && v.borrow && n++ < 6) v = d[v.borrow];
    return v && v.blocks && v.blocks.length ? v : null;
  }

  function fmtScript(text) {
    var esc = text
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
    return esc
      .split(/\n+/)
      .map(function (line) {
        return (
          "<p>" + line.replace(/\[(\d{1,2})\]/g, '<b class="ans-qn">$1</b>') + "</p>"
        );
      })
      .join("");
  }

  function renderScript(host) {
    host.innerHTML = "";
    var head = document.createElement("div");
    head.className = "ans-part-title";
    head.textContent = "听力原文";

    var v = scriptOf(paper.slug);
    if (!v) {
      var none = document.createElement("span");
      none.className = "ans-part-meta";
      none.textContent = "该考次暂无";
      head.appendChild(none);
      host.appendChild(head);
      return;
    }
    host.appendChild(head);

    var tools = document.createElement("div");
    tools.className = "ans-script-tools";
    var btn = document.createElement("button");
    btn.type = "button";
    btn.className = "ans-mini-btn";
    btn.textContent = "展开全部";
    tools.appendChild(btn);
    host.appendChild(tools);

    var list = document.createElement("div");
    list.className = "ans-script-list";
    v.blocks.forEach(function (b) {
      var item = document.createElement("details");
      item.className = "ans-script-item";
      var sm = document.createElement("summary");
      var t = document.createElement("span");
      t.textContent = b.title;
      sm.appendChild(t);
      if (b.nums && b.nums.length) {
        var r = document.createElement("i");
        r.textContent = "第 " + b.nums[0] + "–" + b.nums[b.nums.length - 1] + " 题";
        sm.appendChild(r);
      }
      var bodyEl = document.createElement("div");
      bodyEl.className = "ans-script-body";
      bodyEl.innerHTML = fmtScript(b.text || "");
      item.appendChild(sm);
      item.appendChild(bodyEl);
      list.appendChild(item);
    });
    host.appendChild(list);

    // 少数老卷（2015 年）来源站只做了部分小节，缺的题号直接说清楚，别让人以为看漏了
    var covered = {};
    v.blocks.forEach(function (b) {
      (b.nums || []).forEach(function (n) {
        covered[n] = 1;
      });
    });
    var miss = [];
    for (var i = 1; i <= 25; i++) if (!covered[i]) miss.push(i);
    if (miss.length) {
      var ranges = [];
      var start = miss[0];
      var prev = miss[0];
      miss.slice(1).forEach(function (n) {
        if (n === prev + 1) {
          prev = n;
          return;
        }
        ranges.push(start === prev ? String(start) : start + "–" + prev);
        start = prev = n;
      });
      ranges.push(start === prev ? String(start) : start + "–" + prev);
      var tip = document.createElement("div");
      tip.className = "ans-note";
      tip.textContent = "第 " + ranges.join("、") + " 题原文暂缺。";
      host.appendChild(tip);
    }

    btn.addEventListener("click", function () {
      var open = btn.textContent === "展开全部";
      Array.prototype.forEach.call(list.children, function (d) {
        d.open = open;
      });
      btn.textContent = open ? "收起全部" : "展开全部";
    });
  }

  function mountScript(host) {
    host.innerHTML = '<div class="ans-part-meta">正在载入听力原文…</div>';
    ensureListening(function () {
      renderScript(host);
    });
  }

  /* 选词填空的答案在原卷里只是字母（26 J），字母指向 15 个词里的一个。
     词库由 _source/build_word_bank.py 从 PDF 文本解析出来（word-bank.js），
     有词库就把具体单词一起框出来，没有就仍然只显示字母。 */
  function clozeBank(part) {
    if (!/选词/.test(part.name || "")) return null;
    var all = window.CET6_WORD_BANK;
    var b = all && all[paper.slug];
    return b && typeof b === "object" ? b : null;
  }

  function renderAnswers(body, data) {
    body.innerHTML = "";
    var scriptHost = null;
    var ovr = paperOvr();

    // 修改模式提示条：放在面板最上方，含导出 / 还原入口
    if (editMode) {
      var bar = document.createElement("div");
      bar.className = "ans-edit-bar";
      var tip = document.createElement("span");
      tip.textContent = "修改模式：点击答案格循环切换字母，改回原字母即还原；改动自动保存在本机。";
      bar.appendChild(tip);
      var hasAny = Object.keys(loadOverrides()).length > 0;
      if (hasAny) {
        var ex = document.createElement("button");
        ex.type = "button";
        ex.className = "ans-mini-btn";
        ex.textContent = "导出修改记录";
        ex.setAttribute("data-tip", "导出全部已改答案（JSON），用于固化进答案数据源");
        ex.addEventListener("click", function (e) {
          e.stopPropagation();
          downloadFixes();
        });
        bar.appendChild(ex);
      }
      if (Object.keys(ovr).length) {
        var reset = document.createElement("button");
        reset.type = "button";
        reset.className = "ans-mini-btn";
        reset.textContent = "还原本套全部修改";
        reset.addEventListener("click", function () {
          var all = loadOverrides();
          delete all[paper.slug];
          saveOverrides(all);
          renderAnswers(body, data);
          toast("已还原本套全部修改");
        });
        bar.appendChild(reset);
      }
      body.appendChild(bar);
    }

    (data.parts || []).forEach(function (part) {
      var block = document.createElement("div");

      var h = document.createElement("div");
      h.className = "ans-part-title";
      h.textContent = part.name;

      var bank = clozeBank(part);
      var grid = document.createElement("div");
      grid.className = bank ? "ans-grid is-cloze" : "ans-grid";
      Object.keys(part.a).forEach(function (num) {
        var orig = String(part.a[num]);
        var letter = ovr[part.name] && ovr[part.name][num] ? String(ovr[part.name][num]) : orig;
        var word = bank ? bank[letter] : null;

        var cell = document.createElement("div");
        cell.className = "ans-cell";

        var n = document.createElement("span");
        n.textContent = num;
        var b = document.createElement("b");
        b.textContent = letter;
        cell.appendChild(n);
        cell.appendChild(b);

        if (bank) {
          cell.className += " ans-cell-cloze";
          var w = document.createElement("i");
          w.className = "ans-word";
          w.textContent = word || "";
          cell.appendChild(w);
        }

        if (letter !== orig) {
          cell.classList.add("is-modified");
          cell.title = "已修改（原答案 " + orig + "）";
        }

        // 修改模式下点击答案格循环切换字母；切回原字母视为还原
        cell.addEventListener("click", function (e) {
          if (!editMode) return;
          e.stopPropagation();
          var cyc = letterCycle(part.name);
          var next = cyc[(cyc.indexOf(b.textContent) + 1) % cyc.length];
          b.textContent = next;
          if (bank) {
            w.textContent = bank[next] || "";
          }
          if (next === orig) {
            clearOvr(part.name, num);
            cell.classList.remove("is-modified");
            cell.title = "";
          } else {
            setOvr(part.name, num, next);
            cell.classList.add("is-modified");
            cell.title = "已修改（原答案 " + orig + "）";
          }
        });

        grid.appendChild(cell);
      });

      block.appendChild(h);
      block.appendChild(grid);
      body.appendChild(block);

      if (!scriptHost && /听力|Listening/i.test(part.name || "")) {
        scriptHost = document.createElement("div");
        scriptHost.className = "ans-script";
        body.appendChild(scriptHost);
      }
    });

    if (!scriptHost) {
      scriptHost = document.createElement("div");
      scriptHost.className = "ans-script";
      body.insertBefore(scriptHost, body.firstChild);
    }
    // 「听力原文」模式（transcriptOnly）不提示缺答案——它本来就不是答案面板
    if (!(data.parts || []).length && !data.transcriptOnly) {
      var tip = document.createElement("div");
      tip.className = "ans-empty";
      tip.textContent = "本套暂无客观题答案。";
      body.insertBefore(tip, body.firstChild);
    }
    mountScript(scriptHost);

    if (data.writing) {
      var wb = document.createElement("div");
      var wh = document.createElement("div");
      wh.className = "ans-part-title";
      wh.textContent = "写作参考范文";
      var wt = document.createElement("div");
      wt.className = "ans-text";
      wt.textContent = data.writing;
      wb.appendChild(wh);
      wb.appendChild(wt);
      body.appendChild(wb);
    }

    if (data.translation) {
      var tb = document.createElement("div");
      var th = document.createElement("div");
      th.className = "ans-part-title";
      th.textContent = "翻译参考译文";
      var tt = document.createElement("div");
      tt.className = "ans-text";
      tt.textContent = data.translation;
      tb.appendChild(th);
      tb.appendChild(tt);
      body.appendChild(tb);
    }
  }

  function openDrawer(data) {
    ansData = data;
    if (!ansDrawer) ansDrawer = buildAnswerDrawer();
    renderAnswers(ansDrawer.querySelector(".ans-body"), data);
    ansDrawer.classList.add("open");
    document.getElementById("bAnswer").classList.add("is-active");
    placeAudioBar();
  }

  function closeDrawer() {
    if (ansDrawer) ansDrawer.classList.remove("open");
    document.getElementById("bAnswer").classList.remove("is-active");
    hideHover();
    placeAudioBar();
  }

  function toggleAnswers(force) {
    var data = window.CET6_ANSWERS ? window.CET6_ANSWERS[paper.slug] : null;
    var isOpen = !!(ansDrawer && ansDrawer.classList.contains("open"));
    var open = typeof force === "boolean" ? force : !isOpen;
    if (!open) {
      closeDrawer();
      return;
    }
    if (data) {
      openDrawer(data);
      return;
    }
    // 没有客观题答案的卷（2017 年以前），只要还有听力原文，面板照样打开
    ensureListening(function () {
      if (!scriptOf(paper.slug)) {
        toast("该套暂无答案（来源站未收录此考次）");
        return;
      }
      openDrawer({ parts: [], writing: "", translation: "" });
    });
  }

  /* --------------------------------------------------- 答案解析 PDF 右栏 */
  //
  // 2022-06 起的 30 套换用了带解析的资源：点「答案解析」在右侧展开一个独立的
  // PDF 阅读器（独立缩放 / 滚动 / 页码），与左侧试卷并排对照，互不影响。
  // 没有解析 PDF 的卷（2026-06 三套）回落到旧文字答案抽屉。
  // file:// 双击模式下经 assets/ans-b64/{slug}.js 读取 base64 数据。

  var ansPane = document.getElementById("ansPdfPane");
  var ansScroll = document.getElementById("ansPdfScroll");
  var ansPagesEl = document.getElementById("ansPdfPages");
  var ansStatusEl = document.getElementById("ansPdfStatus");
  var ansStatusText = document.getElementById("ansPdfStatusText");
  var ansPageCounter = document.getElementById("ansPdfPage");
  var ansZoomValueEl = document.getElementById("ansPdfZoomValue");

  var ansState = {
    pdf: null,
    numPages: 0,
    pages: [],
    zoom: 100,
    fit: true,
    naturalW: 595.28,
    currentPage: 1,
    observer: null,
    MIN: 22,
    MAX: 300,
    STEP: 20,
  };
  var ansProbed = false;
  var ansHasPdf = false;
  var ansLoading = null;

  /* ------------------------------------------------- 双栏宽度 / 分隔条 */

  var readerBody = document.getElementById("readerBody");
  var paneSplitter = document.getElementById("paneSplitter");
  var ANS_W_KEY = "cet6:ansPaneW";
  var PANE_PREF_KEY = "cet6:ansPaneOpen";

  /* 把解析栏宽度定成像素值（拖分隔条用）。留出最小可读宽度，防止把某一栏拖没 */
  function applyAnsWidthPx(px, persist) {
    if (!readerBody) return 0;
    var rect = readerBody.getBoundingClientRect();
    if (!rect.width) return 0;
    var min = Math.max(300, rect.width * 0.26);
    var max = rect.width - Math.max(360, rect.width * 0.26);
    if (max < min) return 0;
    var w = Math.round(Math.min(max, Math.max(min, px)));
    readerBody.style.setProperty("--ans-w", w + "px");
    if (persist) {
      try {
        localStorage.setItem(ANS_W_KEY, String(w));
      } catch (e) {}
    }
    return w;
  }

  /* 两侧都在「适配栏宽」模式下时，栏宽变了要重算缩放 */
  function refitBoth() {
    if (state.fit) {
      var z = fitZoom(scrollEl, state.naturalW);
      if (z !== state.zoom) setZoom(z, true);
      else keepPaperTop();
    }
    if (ansState.fit && ansState.pdf) {
      var az = fitZoom(ansScroll, ansState.naturalW);
      if (az !== ansState.zoom) setAnsZoom(az, true);
      keepAnsTop();
    }
  }

  /* 重渲染是异步的：等两帧让页面尺寸落定后再把当前页顶部贴回原位，
     否则栏宽一变就会滚到半页中间（bar 会盖住正文） */
  function keepPaperTop() {
    var n = state.currentPage;
    requestAnimationFrame(function () {
      requestAnimationFrame(function () {
        var p = state.pages[n - 1];
        if (p) scrollEl.scrollTop = Math.max(0, p.wrap.offsetTop - scrollPadTop());
      });
    });
  }

  function keepAnsTop() {
    var n = ansState.currentPage;
    requestAnimationFrame(function () {
      requestAnimationFrame(function () {
        var p = ansState.pages[n - 1];
        if (p) ansScroll.scrollTop = Math.max(0, p.wrap.offsetTop - scrollPadTop(ansScroll));
      });
    });
  }

  (function enableSplitter() {
    if (!paneSplitter || !readerBody) return;
    var dragging = false;

    /* 双击恢复 1:1 */
    function resetSplit() {
      readerBody.style.removeProperty("--ans-w");
      try {
        localStorage.removeItem(ANS_W_KEY);
      } catch (e) {}
      refitBoth();
    }

    paneSplitter.addEventListener("pointerdown", function (e) {
      if (e.button !== 0) return;
      dragging = true;
      document.body.classList.add("pane-resizing");
      try {
        paneSplitter.setPointerCapture(e.pointerId);
      } catch (err) {}
      /* 这里不能 preventDefault：它会连后面的 dblclick 一起吞掉，
         而双击分隔条是用来恢复 1:1 的。分隔条本身没有可选内容，
         拖拽期间由 body.pane-resizing 负责禁选。 */
    });

    paneSplitter.addEventListener("pointermove", function (e) {
      if (!dragging) return;
      var rect = readerBody.getBoundingClientRect();
      applyAnsWidthPx(rect.right - e.clientX, false);
    });

    function endDrag(e) {
      if (!dragging) return;
      dragging = false;
      document.body.classList.remove("pane-resizing");
      var rect = readerBody.getBoundingClientRect();
      applyAnsWidthPx(rect.right - (e && e.clientX ? e.clientX : rect.right), true);
      refitBoth();
    }
    paneSplitter.addEventListener("pointerup", endDrag);
    paneSplitter.addEventListener("pointercancel", endDrag);

    // 双击恢复 1:1
    paneSplitter.addEventListener("dblclick", resetSplit);
  })();

  /* 恢复到上次拖到的栏宽（窗口变小了会被 applyAnsWidthPx 夹回合法区间） */
  (function restoreAnsWidth() {
    var saved = 0;
    try {
      saved = Number(localStorage.getItem(ANS_W_KEY));
    } catch (e) {}
    if (saved > 0) readerBody.style.setProperty("--ans-w", saved + "px");
  })();

  /* 打开试卷后：该套有解析 PDF 就默认并排展开（用户上次手动收起过则尊重偏好） */
  function autoOpenAns() {
    probeAnsPdf().then(function (has) {
      if (!has) {
        /* 这套没有解析 PDF：把刚才按「半栏」估的缩放放回全宽 */
        if (state.fit) {
          var z = fitZoom(scrollEl, state.naturalW);
          if (z !== state.zoom) setZoom(z, true);
        }
        return;
      }
      var pref = null;
      try {
        pref = localStorage.getItem(PANE_PREF_KEY);
      } catch (e) {}
      if (pref === "0") {
        if (state.fit) {
          var z0 = fitZoom(scrollEl, state.naturalW);
          if (z0 !== state.zoom) setZoom(z0, true);
        }
        return;
      }
      openAnsPane(true);
    });
  }

  function probeAnsPdf() {
    if (ansProbed) return Promise.resolve(ansHasPdf);
    if (IS_FILE) {
      return new Promise(function (resolve) {
        var s = document.createElement("script");
        s.src = "assets/ans-b64/" + paper.slug + ".js";
        s.onload = function () {
          ansProbed = true;
          ansHasPdf = Boolean(window.CET6_ANSB64 && window.CET6_ANSB64[paper.slug]);
          resolve(ansHasPdf);
        };
        s.onerror = function () {
          ansProbed = true;
          ansHasPdf = false;
          resolve(false);
        };
        document.head.appendChild(s);
      });
    }
    return fetch("assets/answers/" + paper.slug + ".pdf", { method: "HEAD" })
      .then(function (r) {
        ansProbed = true;
        ansHasPdf = r.ok;
        return ansHasPdf;
      })
      .catch(function () {
        ansProbed = true;
        ansHasPdf = false;
        return false;
      });
  }

  function loadAnsLocal() {
    return new Promise(function (resolve, reject) {
      var store = window.CET6_ANSB64 || (window.CET6_ANSB64 = {});
      function decode() {
        var b64 = store[paper.slug];
        if (!b64) return reject(new Error("NO_DATA"));
        /* 解出字节后立刻释放这份 base64：解析 b64 有 10~20MB，常驻会白占
           30MB 以上内存（试卷侧也一样）。面板反复开关恢复的是已解析的
           pdf 文档对象，不需要重新解码 */
        store[paper.slug] = null;
        decodeB64Async(b64, function (p) {
          ansStatusText.textContent = "正在解码解析…" + Math.round(p * 100) + "%";
        }).then(
          function (bytes) {
            b64 = null;
            pdfjsLib.getDocument({ data: bytes, isEvalSupported: false }).promise.then(resolve, reject);
          },
          reject
        );
      }
      if (store[paper.slug]) return decode();
      var s = document.createElement("script");
      s.src = "assets/ans-b64/" + paper.slug + ".js";
      s.onload = decode;
      s.onerror = function () {
        reject(new Error("NO_ASSET"));
      };
      document.head.appendChild(s);
    });
  }

  function ensureAnsDoc() {
    if (ansState.pdf) return Promise.resolve(ansState.pdf);
    if (ansLoading) return ansLoading;
    ansStatusEl.classList.add("show");
    ansStatusText.textContent = "正在加载解析…";
    ansLoading = workerReady
      .then(function () {
        return IS_FILE
          ? loadAnsLocal()
          : pdfjsLib
              .getDocument({ url: "assets/answers/" + paper.slug + ".pdf", isEvalSupported: false })
              .promise.catch(function (err) {
                console.warn("[ans-pdf] 直连失败，改用 base64 资源：", err && err.message);
                return loadAnsLocal();
              });
      })
      .then(function (pdf) {
        ansState.pdf = pdf;
        ansState.numPages = pdf.numPages;
        // 首次加载按「适配栏宽」定初始缩放
        return pdf.getPage(1).then(function (pg) {
          ansState.naturalW = pg.getViewport({ scale: 1 }).width || 595.28;
          if (ansState.fit) ansState.zoom = fitZoom(ansScroll, ansState.naturalW);
          ansZoomValueEl.textContent = ansState.zoom + "%";
          buildAnsPages();
          ansPageCounter.textContent = "1 / " + ansState.numPages;
          ansStatusEl.classList.remove("show");
          return pdf;
        });
      })
      .catch(function (err) {
        console.error(err);
        ansStatusText.textContent = "解析文件加载失败，请确认 assets/answers/ 完整后刷新";
        ansLoading = null;
        return null;
      });
    return ansLoading;
  }

  function buildAnsPages() {
    ansPagesEl.innerHTML = "";
    ansState.pages = [];
    if (ansState.observer) ansState.observer.disconnect();
    ansState.observer = new IntersectionObserver(
      function (entries) {
        entries.forEach(function (entry) {
          if (entry.isIntersecting) {
            renderAnsPage(Number(entry.target.getAttribute("data-index")));
          }
        });
      },
      { root: ansScroll, rootMargin: "320px 0px 320px 0px" }
    );

    for (var i = 0; i < ansState.numPages; i++) {
      var wrap = document.createElement("div");
      wrap.className = "pdf-page";
      wrap.setAttribute("data-index", i);
      var canvas = document.createElement("canvas");
      canvas.className = "page-canvas";
      var textLayer = document.createElement("div");
      textLayer.className = "text-layer";
      wrap.appendChild(canvas);
      wrap.appendChild(textLayer);
      ansPagesEl.appendChild(wrap);

      var pageObj = { index: i, wrap: wrap, canvas: canvas, textLayer: textLayer, textToken: 0, viewport: null, rendered: false };
      ansState.pages.push(pageObj);

      var scale = ansState.zoom / 100;
      wrap.style.width = 595.28 * scale + "px";
      wrap.style.height = 841.89 * scale + "px";
      ansState.observer.observe(wrap);
    }
  }

  function renderAnsPage(index) {
    var p = ansState.pages[index];
    if (!p || !ansState.pdf) return;
    var scale = ansState.zoom / 100;
    // 同试卷侧：重渲染前取消上一轮，避免同一 canvas 并发绘制
    if (p.renderTask) {
      try {
        p.renderTask.cancel();
      } catch (e) {}
      p.renderTask = null;
    }
    ansState.pdf.getPage(index + 1).then(function (pg) {
      var viewport = pg.getViewport({ scale: scale });
      var dpr = Math.min(window.devicePixelRatio || 1, DPR_CAP);
      p.viewport = viewport;
      p.wrap.style.width = viewport.width + "px";
      p.wrap.style.height = viewport.height + "px";
      p.canvas.width = Math.floor(viewport.width * dpr);
      p.canvas.height = Math.floor(viewport.height * dpr);
      var ctx = p.canvas.getContext("2d");
      ctx.clearRect(0, 0, p.canvas.width, p.canvas.height);
      var ansTask = pg.render({
        canvasContext: ctx,
        viewport: viewport,
        transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : null,
      });
      p.renderTask = ansTask;
      ansTask.promise
        .then(function () {
          p.rendered = true;
        })
        .catch(function () {});
      // 解析也走同一套文字层机制：可以点词查义、选中复制
      if (pdfjsLib.renderTextLayer) {
        var token = (p.textToken || 0) + 1;
        p.textToken = token;
        pg.getTextContent().then(function (textContent) {
          if (p.textToken !== token) return;
          var layer = document.createElement("div");
          layer.className = "text-layer";
          layer.style.width = viewport.width + "px";
          layer.style.height = viewport.height + "px";
          layer.style.setProperty("--scale-factor", String(viewport.scale));
          if (p.textLayer && p.textLayer.parentNode) {
            p.textLayer.parentNode.replaceChild(layer, p.textLayer);
          } else {
            p.wrap.appendChild(layer);
          }
          p.textLayer = layer;
          var task = pdfjsLib.renderTextLayer({
            textContentSource: textContent,
            container: layer,
            viewport: viewport,
            textDivs: [],
          });
          if (task && task.promise) task.promise.catch(function () {});
        }).catch(function () {});
      }
    });
  }

  function setAnsZoom(next, fromFit) {
    next = Math.min(ansState.MAX, Math.max(ansState.MIN, next));
    if (next === ansState.zoom) return;
    if (!fromFit) ansState.fit = false;
    var firstPage = ansState.pages[ansState.currentPage - 1];
    var ratio = 0;
    if (firstPage && firstPage.wrap) {
      var r = firstPage.wrap.getBoundingClientRect();
      var sh = ansScroll.getBoundingClientRect();
      ratio = Math.min(1, Math.max(0, (sh.top - r.top) / Math.max(1, r.height)));
    }
    ansState.zoom = next;
    ansZoomValueEl.textContent = next + "%";
    hideDict();
    rezoomPages(ansState.pages, ansScroll, renderAnsPage, ansState.observer, 700);
    requestAnimationFrame(function () {
      var page = ansState.pages[ansState.currentPage - 1];
      if (!page) return;
      ansScroll.scrollTo({ top: Math.max(0, page.wrap.offsetTop + page.wrap.offsetHeight * ratio - scrollPadTop(ansScroll) - 8), behavior: "auto" });
    });
  }

  function updateAnsCurrentPage() {
    var mid = ansScroll.getBoundingClientRect().top + ansScroll.clientHeight * 0.4;
    var current = 1;
    ansState.pages.forEach(function (p) {
      var r = p.wrap.getBoundingClientRect();
      if (r.top <= mid) current = p.index + 1;
    });
    if (current !== ansState.currentPage) {
      ansState.currentPage = current;
      ansPageCounter.textContent = current + " / " + ansState.numPages;
    }
  }

  function openAnsPane(lazy) {
    document.body.classList.add("ans-pdf-open");
    document.getElementById("bAnswer").classList.add("is-active");
    closeDrawer();
    hideDict();
    placeAudioBar();
    try {
      localStorage.setItem(PANE_PREF_KEY, "1");
    } catch (e) {}
    // 栏宽在下一帧才生效：先让布局落定，再按新宽度重算缩放 / 加载解析
    requestAnimationFrame(function () {
      if (state.fit) {
        var z = fitZoom(scrollEl, state.naturalW);
        if (z !== state.zoom) setZoom(z, true);
      }
      if (ansState.pdf) {
        if (ansState.fit) {
          var az = fitZoom(ansScroll, ansState.naturalW);
          if (az !== ansState.zoom) setAnsZoom(az, true);
        }
        return;
      }
      if (!lazy) {
        ensureAnsDoc();
        return;
      }
      /* 自动展开时不要和试卷抢主线程：b64 解码 + PDF.js 解析都要几百毫秒，
         等试卷首屏稳住（空闲）再加载解析。timeout 兜底防止一直不空闲 */
      var idle = window.requestIdleCallback || function (fn) {
        return setTimeout(function () {
          fn({ timeRemaining: function () { return 8; } });
        }, 420);
      };
      idle(function () {
        if (document.body.classList.contains("ans-pdf-open") && !ansState.pdf) ensureAnsDoc();
      }, { timeout: 1600 });
    });
  }

  function closeAnsPane(silent) {
    document.body.classList.remove("ans-pdf-open");
    document.getElementById("bAnswer").classList.remove("is-active");
    hideDict();
    /* 只有用户自己关（✕ / Esc / 再点一次按钮）才记「不想要双栏」；
       程序性关闭（比如点了「听力原文」）不该改这个偏好 */
    if (!silent) {
      try {
        localStorage.setItem(PANE_PREF_KEY, "0");
      } catch (e) {}
    }
    placeAudioBar();
    // 解析栏让出的空间回到试卷栏，仍然「适配栏宽」的话要放大回去
    requestAnimationFrame(function () {
      if (state.fit) {
        var z = fitZoom(scrollEl, state.naturalW);
        if (z !== state.zoom) setZoom(z, true);
      }
    });
  }

  function toggleAnsPane() {
    if (document.body.classList.contains("ans-pdf-open")) closeAnsPane();
    else openAnsPane();
  }

  document.getElementById("ansPdfClose").addEventListener("click", function (e) {
    e.stopPropagation();
    closeAnsPane();
  });
  document.getElementById("ansPdfZoomIn").addEventListener("click", function (e) {
    e.stopPropagation();
    setAnsZoom(ansState.zoom + ansState.STEP);
  });
  document.getElementById("ansPdfZoomOut").addEventListener("click", function (e) {
    e.stopPropagation();
    setAnsZoom(ansState.zoom - ansState.STEP);
  });
  /* 点百分比回到「适配栏宽」 */
  ansZoomValueEl.style.cursor = "pointer";
  ansZoomValueEl.addEventListener("click", function (e) {
    e.stopPropagation();
    ansState.fit = true;
    var z = fitZoom(ansScroll, ansState.naturalW);
    if (z !== ansState.zoom) setAnsZoom(z, true);
  });

  ansScroll.addEventListener(
    "scroll",
    function () {
      updateAnsCurrentPage();
      hideDict();
    },
    { passive: true }
  );

  // 解析右栏同样支持点词查义 / 悬停高亮
  ansPagesEl.addEventListener("mousemove", onHoverMove, { passive: true });
  ansPagesEl.addEventListener("mouseleave", hideHover);
  ansPagesEl.addEventListener("click", function (e) {
    if (state.tool !== "pointer") return;
    var hitLayer = e.target && e.target.closest ? e.target.closest(".text-layer") : null;
    if (!hitLayer) {
      hideDict();
      return;
    }
    var sel = window.getSelection();
    if (sel && !sel.isCollapsed && sel.toString().trim()) {
      hideDict();
      return;
    }
    var found = wordAt(e.clientX, e.clientY);
    if (!found) {
      hideDict();
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    if (dictLoaded) {
      showDict(found.word, found.rect, e.clientX, e.clientY);
      return;
    }
    showDictLoading(found.word, found.rect, e.clientX, e.clientY);
    loadDict().then(function (ok) {
      if (!ok) {
        toast("词典资源缺失，无法查询");
        hideDict();
        return;
      }
      showDict(found.word, found.rect, e.clientX, e.clientY);
    });
  });

  /* 窗口尺寸变化：重排后按新栏宽重算缩放（fit 模式下），并恢复上次的解析栏宽度 */
  var layoutTimer = null;
  window.addEventListener("resize", function () {
    placeAudioBar();
    if (ansDrawer) applyAnsWidth(ansDrawer.getBoundingClientRect().width, false);
    clearTimeout(layoutTimer);
    layoutTimer = setTimeout(function () {
      var saved = 0;
      try {
        saved = Number(localStorage.getItem(ANS_W_KEY));
      } catch (e) {}
      if (saved > 0 && document.body.classList.contains("ans-pdf-open")) {
        applyAnsWidthPx(saved, false);
      } else if (saved > 0) {
        readerBody.style.setProperty("--ans-w", saved + "px");
      }
      refitBoth();
    }, 160);
  });

  /* 听力原文：独立按钮，展开旧抽屉但只显示原文，不带文字答案 */
  document.getElementById("bScript").addEventListener("click", function (e) {
    e.stopPropagation();
    if (document.body.classList.contains("ans-pdf-open")) closeAnsPane(true);
    ensureListening(function () {
      if (!scriptOf(paper.slug)) {
        toast("该套暂无听力原文");
        return;
      }
      if (ansDrawer && ansDrawer.classList.contains("open")) {
        toggleAnswers(false);
        return;
      }
      openDrawer({ parts: [], writing: "", translation: "", transcriptOnly: true });
    });
  });

  /* 「答案解析」按钮路由：
     有解析 PDF（2022-06 起 30 套）→ 开右栏 PDF 面板；
     没有的卷（2026-06 三套）→ 旧文字答案抽屉。 */
  document.getElementById("bAnswer").addEventListener("click", function (e) {
    e.stopPropagation();
    probeAnsPdf().then(function (has) {
      if (has) toggleAnsPane();
      else toggleAnswers();
    });
  });

  /* 面板只在「手动」操作时收起：点右上角关闭按钮、再点一次工具栏的「答案」按钮、
     或按 Esc。以前这里还有一条「点面板外任意处就关」的全局 click 监听，
     结果查答案时顺手点一下正文或翻个页，面板就没了，已删除。 */
  document.addEventListener("keydown", function (e) {
    if (e.key !== "Escape") return;
    if (document.body.classList.contains("ans-pdf-open")) closeAnsPane();
    else if (ansDrawer && ansDrawer.classList.contains("open")) toggleAnswers(false);
  });

  /* ------------------------------------------------------------- 初始化 */

  bindTips();
  updateToolButtons();

  try {
    if (!localStorage.getItem("cet6:dictHint")) {
      localStorage.setItem("cet6:dictHint", "1");
      setTimeout(function () {
        toast("小提示：点击文中的英文单词即可查看释义");
      }, 3200);
    }
  } catch (e) {}
})();
