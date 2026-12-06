/* 试卷阅读器：PDF 渲染、缩放、页码跳转、批注（画笔 / 荧光笔 / 橡皮 / 撤销 / 清空） */
(function () {
  "use strict";

  var DEFAULT_ZOOM = 150;
  var MIN_ZOOM = 50;
  var MAX_ZOOM = 300;
  var STEP = 25;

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
    pdf: null,
    numPages: 0,
    currentPage: 1,
    tool: "pointer",
    pages: [],
    history: [],
  };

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
          tipEl.classList.add("show");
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

  function redrawPage(page) {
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
        var bytes;
        try {
          bytes = base64ToBytes(b64);
        } catch (e) {
          return reject(e);
        }
        b64 = null;
        // file:// 下创建 Worker 会抛 SecurityError，PDF.js 会自动退回主线程（fake worker）
        pdfjsLib.getDocument({ data: bytes, isEvalSupported: false }).promise.then(resolve, reject);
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

  pdfjsLib.GlobalWorkerOptions.workerSrc = "assets/vendor/pdf.worker.min.js";

  statusEl.classList.add("show");
  if (IS_FILE) statusText.textContent = "正在读取本地试卷…";

  var docPromise = IS_FILE
    ? loadLocalPdf(paper.slug)
    : pdfjsLib.getDocument({ url: paper.pdf, isEvalSupported: false }).promise.catch(function (err) {
        // 有些宿主环境（如编辑器的内置预览面板）只放行脚本/样式/音频这类文本或媒体资源，
        // PDF 会被 404/403 挡掉。此时退回 base64 资源，与 file:// 下的读取方式一致，
        // 保证双击、本地 http、受限沙箱三种场景都能打开试卷。
        console.warn("[pdf] 直连失败，改用 base64 资源：", err && err.message);
        statusText.textContent = "正在读取本地试卷…";
        return loadLocalPdf(paper.slug);
      });

  docPromise
    .then(function (pdf) {
      state.pdf = pdf;
      state.numPages = pdf.numPages;
      buildPages();
      statusEl.classList.remove("show");
      pageCounter.textContent = "1 / " + state.numPages;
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
    { root: scrollEl, rootMargin: "600px 0px 600px 0px" }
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
      ink.dataset.dpr = "1";
      ink.width = Math.floor(guessW);
      ink.height = Math.floor(guessH);
      ink.style.width = guessW + "px";
      ink.style.height = guessH + "px";

      renderObserver.observe(wrap);
    }

    updateToolButtons();
    updateCurrentPage();
  }

  function renderPage(index) {
    var p = state.pages[index];
    if (!p) return;
    var scale = state.zoom / 100;

    state.pdf.getPage(index + 1).then(function (pg) {
      var viewport = pg.getViewport({ scale: scale });
      var dpr = Math.min(window.devicePixelRatio || 1, 2);

      p.viewport = viewport;
      p.wrap.style.width = viewport.width + "px";
      p.wrap.style.height = viewport.height + "px";

      p.canvas.width = Math.floor(viewport.width * dpr);
      p.canvas.height = Math.floor(viewport.height * dpr);
      p.canvas.style.width = viewport.width + "px";
      p.canvas.style.height = viewport.height + "px";

      var ctx = p.canvas.getContext("2d");
      ctx.clearRect(0, 0, p.canvas.width, p.canvas.height);

      pg.render({
        canvasContext: ctx,
        viewport: viewport,
        transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : null,
      }).promise.then(function () {
        p.rendered = true;
      });

      p.ink.width = Math.floor(viewport.width * dpr);
      p.ink.height = Math.floor(viewport.height * dpr);
      p.ink.style.width = viewport.width + "px";
      p.ink.style.height = viewport.height + "px";
      p.ink.dataset.dpr = String(dpr);
      redrawPage(p);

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

  function setZoom(next) {
    next = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, next));
    if (next === state.zoom) return;

    var firstPage = state.pages[state.currentPage - 1];
    var ratio = 0;
    if (firstPage && firstPage.wrap) {
      var r = firstPage.wrap.getBoundingClientRect();
      ratio = Math.min(1, Math.max(0, (scrollEl.getBoundingClientRect().top - r.top) / r.height));
    }

    state.zoom = next;
    zoomValue.textContent = next + "%";
    hideHover();

    state.pages.forEach(function (p) {
      p.rendered = false;
      renderPage(p.index);
    });

    requestAnimationFrame(function () {
      var page = state.pages[state.currentPage - 1];
      if (!page) return;
      var top =
        page.wrap.offsetTop + page.wrap.offsetHeight * ratio - 72;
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

  function updateCurrentPage() {
    var mid = scrollEl.getBoundingClientRect().top + scrollEl.clientHeight * 0.4;
    var current = 1;
    state.pages.forEach(function (p) {
      var r = p.wrap.getBoundingClientRect();
      if (r.top <= mid) current = p.index + 1;
    });
    if (current !== state.currentPage) {
      state.currentPage = current;
      pageCounter.textContent = current + " / " + state.numPages;
    }
  }

  function goToPage(n) {
    var page = state.pages[n - 1];
    if (!page) return;
    scrollEl.scrollTo({ top: page.wrap.offsetTop - 72, behavior: "smooth" });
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
    head.appendChild(close);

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
    s.src = "assets/js/listening.js?v=028c87";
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

    (data.parts || []).forEach(function (part) {
      var block = document.createElement("div");

      var h = document.createElement("div");
      h.className = "ans-part-title";
      h.textContent = part.name;

      var bank = clozeBank(part);
      var grid = document.createElement("div");
      grid.className = bank ? "ans-grid is-cloze" : "ans-grid";
      Object.keys(part.a).forEach(function (num) {
        var letter = String(part.a[num]);
        var word = bank ? bank[letter] : null;

        var cell = document.createElement("div");
        cell.className = "ans-cell";

        var n = document.createElement("span");
        n.textContent = num;
        var b = document.createElement("b");
        b.textContent = letter;
        cell.appendChild(n);
        cell.appendChild(b);

        if (word) {
          cell.className += " ans-cell-cloze";
          var w = document.createElement("i");
          w.className = "ans-word";
          w.textContent = word;
          cell.appendChild(w);
        }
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
    if (!(data.parts || []).length) {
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

  document.getElementById("bAnswer").addEventListener("click", function (e) {
    e.stopPropagation();
    toggleAnswers();
  });

  document.addEventListener("click", function (e) {
    if (!ansDrawer || !ansDrawer.classList.contains("open")) return;
    if (ansDrawer.contains(e.target)) return;
    // 词典卡片是浮在面板上的独立元素，点它不该把整个面板关掉
    if (dictCard && dictCard.contains(e.target)) return;
    // 点工具栏上的其它按钮（换主题、全屏等）不该把面板关掉
    if (e.target.closest && e.target.closest(".reader-toolbar")) return;
    toggleAnswers(false);
  });

  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape" && ansDrawer && ansDrawer.classList.contains("open")) toggleAnswers(false);
  });

  window.addEventListener("resize", function () {
    placeAudioBar();
    if (!ansDrawer) return;
    applyAnsWidth(ansDrawer.getBoundingClientRect().width, false);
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
