const THEME_KEY = "novel_reader_theme";
const LAYOUT_KEY = "novel_reader_layout"; // "2" or "1"
const SCALE_KEY = "novel_reader_font_scale";
const PROGRESS_PREFIX = "novel_progress_";

const CACHE_DB_NAME = "NovelReaderCacheDB";
const CACHE_STORE_NAME = "volumes";

const state = {
  manifest: null,
  novel: null,
  volume: null,
  blocks: [],         // Parsed Google Docs blocks
  pages: [],          // [{ type, html, startBlockIdx }]
  chapters: [],       // [{ title, page }]
  currentPage: 1,     // 1-indexed
  preferredLayout: 2, // 1 or 2
  fontScale: 1
};

document.addEventListener("DOMContentLoaded", async () => {
  initPreferences();
  bindControls();
  await initReader();
});

/* ================= INDEXEDDB CACHE ================= */
function openCacheDb() {
  return new Promise((resolve, reject) => {
    if (!("indexedDB" in window)) return resolve(null);
    const req = indexedDB.open(CACHE_DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(CACHE_STORE_NAME)) {
        db.createObjectStore(CACHE_STORE_NAME, { keyPath: "key" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function getCachedVolume(cacheKey) {
  try {
    const db = await openCacheDb();
    if (!db) return null;
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(CACHE_STORE_NAME, "readonly");
      const req = tx.objectStore(CACHE_STORE_NAME).get(cacheKey);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
  } catch {
    return null;
  }
}

async function setCachedVolume(record) {
  try {
    const db = await openCacheDb();
    if (!db) return;
    await new Promise((resolve, reject) => {
      const tx = db.transaction(CACHE_STORE_NAME, "readwrite");
      tx.objectStore(CACHE_STORE_NAME).put(record);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch (err) {
    console.warn("Could not save volume to IndexedDB cache:", err);
  }
}

function isBrowserReload() {
  const nav = performance.getEntriesByType && performance.getEntriesByType("navigation")[0];
  return nav ? nav.type === "reload" : false;
}

/* ================= PREFERENCES ================= */
function initPreferences() {
  const savedTheme = localStorage.getItem(THEME_KEY) || "paper";
  applyTheme(savedTheme);

  const savedLayout = parseInt(localStorage.getItem(LAYOUT_KEY) || "2", 10);
  state.preferredLayout = savedLayout === 1 ? 1 : 2;

  const savedScale = parseFloat(localStorage.getItem(SCALE_KEY) || "1");
  state.fontScale = isNaN(savedScale) ? 1 : Math.min(1.5, Math.max(0.75, savedScale));
  document.documentElement.style.setProperty("--doc-font-scale", String(state.fontScale));

  updateLayoutButton();
}

function applyTheme(theme) {
  document.documentElement.setAttribute("data-reader-theme", theme);
  localStorage.setItem(THEME_KEY, theme);
  document.querySelectorAll("[data-theme-set]").forEach(btn => {
    btn.classList.toggle("active", btn.dataset.themeSet === theme);
  });
}

function getEffectiveLayout() {
  return window.innerWidth < 860 ? 1 : state.preferredLayout;
}

function updateLayoutButton() {
  const btn = document.getElementById("layoutToggleBtn");
  if (!btn) return;
  btn.textContent = state.preferredLayout === 2 ? "📖 2-Page" : "📄 1-Page";
}

/* ================= LOAD NOVEL & DOC ================= */
function extractDocSource(input) {
  const str = String(input || "").trim();
  if (/^https:\/\/docs\.google\.com\/document\/d\/e\/[a-zA-Z0-9_-]+\/pub/.test(str)) {
    return { type: "pub", value: str };
  }
  const match = str.match(/\/document\/d\/([a-zA-Z0-9_-]+)/);
  return { type: "id", value: match ? match[1] : str };
}

function formatVolumeLabel(volume, longForm = false) {
  const prefix = longForm ? `Volume ${volume.volume}` : `Vol. ${volume.volume}`;
  const title = (volume.title || "").trim();
  return title ? `${prefix}: ${title}` : prefix;
}

async function initReader() {
  const params = new URLSearchParams(location.search);
  const novelId = params.get("novel");
  const volNum = parseInt(params.get("vol") || "1", 10);
  const spread = document.getElementById("bookSpread");

  try {
    const manifestRes = await fetch("data/novels.json");
    const manifest = await manifestRes.json();
    state.manifest = manifest;

    const novel = (manifest.novels || []).find(n => n.id === novelId) || manifest.novels?.[0];
    if (!novel) throw new Error("Novel not found in novels.json.");

    const volume = (novel.volumes || []).find(v => Number(v.volume) === volNum) || novel.volumes?.[0];
    if (!volume) throw new Error("Volume not found.");

    state.novel = novel;
    state.volume = volume;

    // Immediately populate SEO metadata & Book schema before the Doc fetch completes
    updateSeoMeta(novel, volume, []);
    populateVolumeDropdown(novel, volume);

    const forceRefresh = isBrowserReload();
    await loadVolumeContent(forceRefresh, true);
  } catch (err) {
    spread.innerHTML = `<div class="reader-error"><h3>Could not open volume</h3><p>${escapeHtml(err.message)}</p></div>`;
  }
}

async function loadVolumeContent(forceRefresh = false, isInitialLoad = false) {
  const spread = document.getElementById("bookSpread");
  const syncBtn = document.getElementById("syncBtn");
  const previousPage = state.currentPage;

  if (syncBtn) syncBtn.disabled = true;

  try {
    const { html: rawHtml, baseDir } = await fetchVolumeHtml(
      state.manifest.googleDocsEndpoint,
      state.novel,
      state.volume,
      forceRefresh
    );

    state.blocks = parseDocIntoBlocks(rawHtml, baseDir);

    if (document.fonts && document.fonts.ready) {
      await Promise.race([document.fonts.ready, new Promise(r => setTimeout(r, 400))]);
    }

    paginateAndRender(null);

    // Update JSON-LD now that chapter titles are parsed
    updateSeoMeta(state.novel, state.volume, state.chapters);

    if (isInitialLoad) {
      const hashPage = parseHashPage();
      const saved = getSavedProgress(state.novel.id, state.volume.volume);
      const startPage = hashPage || saved?.page || 1;
      goToPage(startPage, false);

      if (document.fonts && document.fonts.ready) {
        document.fonts.ready.then(() => repaginateKeepingPosition());
      }
    } else {
      goToPage(Math.min(previousPage, state.pages.length), true);
    }
  } catch (err) {
    spread.innerHTML = `<div class="reader-error"><h3>Could not open volume</h3><p>${escapeHtml(err.message)}</p></div>`;
  } finally {
    if (syncBtn) syncBtn.disabled = false;
  }
}

async function fetchVolumeHtml(endpoint, novel, volume, forceRefresh = false) {
  // 1. Static pre-exported HTML file (fastest & best for Googlebot)
  if (volume.staticHtml) {
    const fetchUrl = forceRefresh ? `${volume.staticHtml}?t=${Date.now()}` : volume.staticHtml;
    const res = await fetch(fetchUrl);
    if (!res.ok) throw new Error("Failed to load static HTML file.");
    const lastSlash = volume.staticHtml.lastIndexOf("/");
    const baseDir = lastSlash !== -1 ? volume.staticHtml.slice(0, lastSlash + 1) : "";
    return { html: await res.text(), baseDir };
  }

  // 2. Live Google Docs via Apps Script + IndexedDB cache
  const src = extractDocSource(volume.docId);
  if (src.value && endpoint && !endpoint.includes("PASTE_YOUR")) {
    const cacheKey = `${novel.id}_v${volume.volume}`;
    const cached = await getCachedVolume(cacheKey);
    const cacheValid = cached && cached.docSource === src.value && typeof cached.html === "string";

    if (!forceRefresh && cacheValid) {
      return { html: cached.html, baseDir: "" };
    }

    const spread = document.getElementById("bookSpread");
    spread.innerHTML = `<div class="reader-loading">${forceRefresh ? "Refreshing latest version from Google Docs..." : "Loading volume from Google Docs..."}</div>`;

    try {
      const param = src.type === "pub"
        ? `url=${encodeURIComponent(src.value)}`
        : `id=${encodeURIComponent(src.value)}`;
      const res = await fetch(`${endpoint}?${param}&t=${Date.now()}`);
      const data = await res.json();
      if (data.error) throw new Error(data.error);

      const html = data.html || "";
      await setCachedVolume({
        key: cacheKey,
        docSource: src.value,
        html,
        cachedAt: Date.now()
      });

      return { html, baseDir: "" };
    } catch (fetchErr) {
      // Fall back to existing cache if a reload fails offline
      if (cacheValid) {
        console.warn("Refresh failed; showing cached volume instead:", fetchErr);
        return { html: cached.html, baseDir: "" };
      }
      throw fetchErr;
    }
  }

  return {
    html: `<h1>[ Chapter 1 ]</h1><p>No Google Doc ID is configured for ${escapeHtml(formatVolumeLabel(volume, true))} yet.</p>`,
    baseDir: ""
  };
}

/* ================= PRESERVE GOOGLE DOCS CSS & FONTS ================= */
function injectScopedDocStyles(doc) {
  document.querySelectorAll("[data-doc-style]").forEach(el => el.remove());

  const styleTexts = Array.from(doc.querySelectorAll("style"))
    .map(s => s.textContent || "")
    .join("\n");

  if (!styleTexts.trim()) return;

  const importRegex = /@import\s+url\(\s*['"]?([^'")]+)['"]?\s*\)\s*;?/gi;
  let cleanedCss = styleTexts.replace(importRegex, (_, url) => {
    const link = document.createElement("link");
    link.rel = "stylesheet";
    link.href = url;
    link.setAttribute("data-doc-style", "font");
    document.head.appendChild(link);
    return "";
  });

  cleanedCss = cleanedCss.replace(/@page\s*\{[^}]*\}/gi, "");

  const scopedRules = [];
  const ruleRegex = /([^{}]+)\{([^{}]*)\}/g;
  let match;

  while ((match = ruleRegex.exec(cleanedCss)) !== null) {
    const rawSelectors = match[1].trim();
    const rawDecls = match[2].trim();
    if (!rawSelectors || !rawDecls || rawSelectors.startsWith("@")) continue;

    const selectors = rawSelectors.split(",").map(s => s.trim()).filter(Boolean);
    const isBodyOrDocRoot = selectors.every(s => /^(html|body|\.doc-content|#contents)$/i.test(s));

    const processedDecls = rewriteDeclarations(rawDecls, isBodyOrDocRoot);
    if (!processedDecls) continue;

    const scopedSelectors = selectors.map(sel => {
      if (/^(html|body|\.doc-content|#contents)$/i.test(sel)) {
        return "#bookSpread .page-content";
      }
      return `#bookSpread .page-content ${sel}`;
    });

    scopedRules.push(`${scopedSelectors.join(", ")} { ${processedDecls} }`);
  }

  const styleEl = document.createElement("style");
  styleEl.setAttribute("data-doc-style", "css");
  styleEl.textContent = scopedRules.join("\n");
  document.head.appendChild(styleEl);
}

function rewriteDeclarations(declBlock, isRootBlock) {
  const parts = declBlock.split(";").map(d => d.trim()).filter(Boolean);
  const kept = [];

  for (const part of parts) {
    const colonIdx = part.indexOf(":");
    if (colonIdx === -1) continue;

    const prop = part.slice(0, colonIdx).trim().toLowerCase();
    let val = part.slice(colonIdx + 1).trim();

    if (isRootBlock && (prop === "max-width" || prop === "padding" || prop === "margin" || prop === "width")) {
      continue;
    }

    if (prop === "background-color" && /^(#fff|#ffffff|white|rgb\(\s*255\s*,\s*255\s*,\s*255\s*\))$/i.test(val)) {
      continue;
    }

    if (prop === "color" && /^(#000|#000000|black|rgb\(\s*0\s*,\s*0\s*,\s*0\s*\))$/i.test(val)) {
      val = "var(--text-main)";
    }

    if (prop === "font-size" && /^[\d.]+(pt|px|em|rem)$/i.test(val)) {
      val = `calc(${val} * var(--doc-font-scale, 1))`;
    }

    kept.push(`${prop}: ${val}`);
  }

  return kept.join("; ");
}

/* ================= PARSE DOC INTO CLEAN BLOCKS ================= */
function parseDocIntoBlocks(rawHtml, baseDir = "") {
  const parser = new DOMParser();
  const doc = parser.parseFromString(rawHtml, "text/html");

  injectScopedDocStyles(doc);

  let root = doc.querySelector("#contents .doc-content") || doc.querySelector("#contents") || doc.body;
  if (root && root.id === "contents") {
    const contentDiv = Array.from(root.children).find(el => el.tagName === "DIV");
    if (contentDiv) root = contentDiv;
  }

  root.querySelectorAll("style, script").forEach(el => el.remove());

  const blocks = [];
  let lastIllustrationSrc = null;

  function pushIllustration(rawSrc, rawAlt) {
    const src = resolveImgSrc(rawSrc, baseDir);
    if (!src) return;

    // Skip back-to-back duplicate copies of the exact same image
    if (src === lastIllustrationSrc) return;

    const alt = escapeAttr(rawAlt || "Novel Illustration");
    blocks.push({
      type: "illustration",
      html: `<img src="${escapeAttr(src)}" alt="${alt}" referrerpolicy="no-referrer" loading="lazy" />`
    });
    lastIllustrationSrc = src;
  }

  for (const el of Array.from(root.children)) {
    const rawStyle = (el.getAttribute("style") || "").toLowerCase();
    const cleanText = (el.textContent || "").replace(/\u00a0/g, " ").trim();
    const imgs = Array.from(el.querySelectorAll("img")).filter(img => img.getAttribute("src"));

    const hasForcedBreakStyle = /(?:page-)?break-(?:before|after)\s*:\s*(?:always|page)/i.test(rawStyle);
    const hasChildHrBreak = el.querySelector('hr[style*="page-break"]') !== null;

    if (el.tagName === "HR" || hasForcedBreakStyle || (hasChildHrBreak && cleanText === "" && imgs.length === 0)) {
      blocks.push({ type: "break" });
      continue;
    }

    // Standalone image(s) -> dedicated full-page illustration spread
    if (imgs.length > 0 && cleanText === "") {
      imgs.forEach(img => pushIllustration(img.getAttribute("src"), img.getAttribute("alt")));
      continue;
    }

    // Blank spacer line
    if (cleanText === "" && imgs.length === 0) {
      blocks.push({ type: "spacer", html: `<p class="doc-spacer">&nbsp;</p>` });
      continue;
    }

    // Text paragraph/heading: extract any floating image anchored mid-sentence
    const extractedImgs = [];
    const elClone = el.cloneNode(true);

    if (imgs.length > 0) {
      elClone.querySelectorAll("img").forEach(img => {
        const src = img.getAttribute("src");
        if (src) {
          extractedImgs.push({ src, alt: img.getAttribute("alt") });
        }

        // Remove the img and its empty Google Docs wrapper <span>
        const parent = img.parentElement;
        img.remove();
        if (
          parent &&
          parent !== elClone &&
          parent.tagName === "SPAN" &&
          parent.textContent.replace(/\u00a0/g, " ").trim() === "" &&
          parent.querySelectorAll("img").length === 0
        ) {
          parent.remove();
        }
      });
    }

    const remainingText = (elClone.textContent || "").replace(/\u00a0/g, " ").trim();
    if (remainingText !== "") {
      blocks.push({
        type: "element",
        html: prepareElementHtml(elClone, baseDir),
        isHeading: el.tagName === "H1" || el.tagName === "H2",
        isChapter: el.tagName === "H1",
        chapterTitle: el.tagName === "H1" ? remainingText : ""
      });
      // Reset duplicate tracker once real prose appears
      lastIllustrationSrc = null;
    }

    // Place extracted images right after the paragraph as full-page illustrations
    extractedImgs.forEach(item => pushIllustration(item.src, item.alt));
  }

  return blocks;
}

function resolveImgSrc(src, baseDir) {
  if (!src) return "";
  if (/^(https?:|data:|\/)/i.test(src)) return src;
  return baseDir + src;
}

function prepareElementHtml(el, baseDir) {
  const clone = el.cloneNode(true);
  clone.querySelectorAll('hr[style*="page-break"]').forEach(hr => hr.remove());

  const fixNode = node => {
    if (node.tagName === "IMG") {
      node.setAttribute("src", resolveImgSrc(node.getAttribute("src"), baseDir));
      node.setAttribute("referrerpolicy", "no-referrer");
      node.setAttribute("loading", "lazy");
      node.style.maxWidth = "100%";
      node.style.height = "auto";
    }
    if (node.hasAttribute && node.hasAttribute("style")) {
      const rewritten = rewriteDeclarations(node.getAttribute("style"), false);
      if (rewritten) node.setAttribute("style", rewritten);
      else node.removeAttribute("style");
    }
  };

  fixNode(clone);
  clone.querySelectorAll("*").forEach(fixNode);
  return clone.outerHTML;
}

/* ================= REAL DOM-HEIGHT PAGINATOR ================= */
function paginateBlocksByHeight(blocks) {
  const spread = document.getElementById("bookSpread");
  const layout = getEffectiveLayout();

  spread.classList.toggle("mode-two-page", layout === 2);
  spread.classList.toggle("mode-one-page", layout === 1);

  const spreadWidth = spread.clientWidth || (layout === 2 ? 1120 : 720);
  const pageWidth = layout === 2 ? Math.floor(spreadWidth / 2) : spreadWidth;

  const measurePage = document.createElement("section");
  measurePage.className = "book-page is-visible" + (layout === 2 ? " is-left" : "");
  measurePage.style.position = "fixed";
  measurePage.style.left = "-9999px";
  measurePage.style.top = "0";
  measurePage.style.width = `${pageWidth}px`;
  measurePage.style.height = "auto";
  measurePage.style.minHeight = "0";
  measurePage.style.maxHeight = "none";
  measurePage.style.overflow = "visible";
  measurePage.style.visibility = "hidden";
  measurePage.style.pointerEvents = "none";

  const measureContent = document.createElement("div");
  measureContent.className = "page-content";
  measurePage.appendChild(measureContent);
  spread.appendChild(measurePage);

  const cs = getComputedStyle(measurePage);
  const padY = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0);
  const targetPageHeight = window.innerWidth < 860
    ? Math.max(500, window.innerHeight * 0.72)
    : Math.max(480, window.innerHeight * 0.78);
  const footerReserve = 58;
  const maxContentHeight = Math.max(300, targetPageHeight - padY - footerReserve);

  const pages = [];
  const chapters = [];
  let pageStartIdx = null;
  let pendingChapters = [];

  function flushTextPage() {
    if (measureContent.children.length === 0) return;

    while (
      measureContent.lastElementChild &&
      measureContent.lastElementChild.classList.contains("doc-spacer")
    ) {
      measureContent.lastElementChild.remove();
    }

    if (measureContent.children.length > 0) {
      const pageNum = pages.length + 1;
      pages.push({
        type: "text",
        html: measureContent.innerHTML,
        startBlockIdx: pageStartIdx ?? 0
      });
      pendingChapters.forEach(title => chapters.push({ title, page: pageNum }));
    }

    measureContent.innerHTML = "";
    pageStartIdx = null;
    pendingChapters = [];
  }

  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];

    if (block.type === "break") {
      flushTextPage();
      continue;
    }

    if (block.type === "illustration") {
      flushTextPage();
      pages.push({
        type: "illustration",
        html: block.html,
        startBlockIdx: i
      });
      continue;
    }

    if (block.type === "spacer" && measureContent.children.length === 0) {
      continue;
    }

    const temp = document.createElement("div");
    temp.innerHTML = block.html;
    const node = temp.firstElementChild;
    if (!node) continue;

    if (block.isHeading && measureContent.children.length > 0) {
      if (measureContent.scrollHeight > maxContentHeight * 0.85) {
        flushTextPage();
      }
    }

    if (pageStartIdx === null) pageStartIdx = i;
    measureContent.appendChild(node);

    if (measureContent.children.length > 1 && measureContent.scrollHeight > maxContentHeight) {
      node.remove();
      flushTextPage();

      if (block.type !== "spacer") {
        pageStartIdx = i;
        measureContent.appendChild(node);
        if (block.isChapter) pendingChapters.push(block.chapterTitle);
      }
    } else if (block.isChapter) {
      pendingChapters.push(block.chapterTitle);
    }
  }

  flushTextPage();
  measurePage.remove();

  return {
    pages: pages.length ? pages : [{ type: "text", html: "<p>Empty document.</p>", startBlockIdx: 0 }],
    chapters
  };
}

function paginateAndRender(anchorBlockIdx) {
  const result = paginateBlocksByHeight(state.blocks);
  state.pages = result.pages;
  state.chapters = result.chapters;

  buildDomPages();
  renderChaptersMenu();

  if (anchorBlockIdx !== null) {
    let targetPage = 1;
    for (let i = 0; i < state.pages.length; i++) {
      if (state.pages[i].startBlockIdx <= anchorBlockIdx) {
        targetPage = i + 1;
      } else {
        break;
      }
    }
    goToPage(targetPage, false);
  }
}

function repaginateKeepingPosition() {
  if (!state.blocks.length) return;
  const currentPageObj = state.pages[state.currentPage - 1];
  const anchorBlockIdx = currentPageObj ? currentPageObj.startBlockIdx : 0;
  paginateAndRender(anchorBlockIdx);
}

/* ================= RENDER BOOK & CHAPTERS MENU ================= */
function buildDomPages() {
  const spread = document.getElementById("bookSpread");
  spread.innerHTML = "";

  state.pages.forEach((pageObj, idx) => {
    const pageNum = idx + 1;
    const section = document.createElement("section");
    section.className = "book-page" + (pageObj.type === "illustration" ? " is-illustration-page" : "");
    section.dataset.page = pageNum;
    section.innerHTML = `
      <div class="page-content">${pageObj.html}</div>
      <div class="page-footer-num">— ${pageNum} —</div>
    `;
    spread.appendChild(section);
  });

  const blank = document.createElement("section");
  blank.className = "book-page blank-end-page";
  blank.id = "blankEndPage";
  blank.innerHTML = `<p>End of ${escapeHtml(formatVolumeLabel(state.volume, true))}</p>`;
  spread.appendChild(blank);

  document.getElementById("pageSlider").max = state.pages.length;
}

function renderChaptersMenu() {
  const list = document.getElementById("chaptersList");
  if (!list) return;

  if (!state.chapters.length) {
    list.innerHTML = `<p class="drawer-empty">No Heading 1 chapters found in this volume.</p>`;
    return;
  }

  list.innerHTML = state.chapters
    .map(
      (ch, idx) => `
      <button class="chapter-item" data-chapter-idx="${idx}" data-page="${ch.page}">
        <span class="chapter-item-title">${escapeHtml(ch.title)}</span>
        <span class="chapter-item-page">p. ${ch.page}</span>
      </button>`
    )
    .join("");

  list.querySelectorAll(".chapter-item").forEach(btn => {
    btn.addEventListener("click", () => {
      goToPage(parseInt(btn.dataset.page, 10));
      closeChaptersDrawer();
    });
  });
}

function highlightActiveChapter(visibleEndPage) {
  let activeIdx = -1;
  state.chapters.forEach((ch, idx) => {
    if (ch.page <= visibleEndPage) activeIdx = idx;
  });

  document.querySelectorAll(".chapter-item").forEach(btn => {
    btn.classList.toggle("active", Number(btn.dataset.chapterIdx) === activeIdx);
  });
}

function goToPage(pageNum, save = true) {
  const total = state.pages.length;
  if (!total) return;

  const layout = getEffectiveLayout();
  let target = Math.max(1, Math.min(total, pageNum));

  if (layout === 2 && target % 2 === 0) {
    target = Math.max(1, target - 1);
  }

  state.currentPage = target;

  const spread = document.getElementById("bookSpread");
  spread.classList.toggle("mode-two-page", layout === 2);
  spread.classList.toggle("mode-one-page", layout === 1);

  const pageEls = spread.querySelectorAll(".book-page[data-page]");
  const blankEnd = document.getElementById("blankEndPage");

  pageEls.forEach(el => el.classList.remove("is-visible", "is-left", "is-right"));
  if (blankEnd) blankEnd.classList.remove("is-visible", "is-right");

  const firstEl = spread.querySelector(`.book-page[data-page="${target}"]`);
  if (firstEl) {
    firstEl.classList.add("is-visible");
    if (layout === 2) firstEl.classList.add("is-left");
    firstEl.scrollTop = 0;
  }

  let visibleEnd = target;
  if (layout === 2) {
    const secondEl = spread.querySelector(`.book-page[data-page="${target + 1}"]`);
    if (secondEl) {
      secondEl.classList.add("is-visible", "is-right");
      secondEl.scrollTop = 0;
      visibleEnd = target + 1;
    } else if (blankEnd) {
      blankEnd.classList.add("is-visible", "is-right");
    }
  }

  highlightActiveChapter(visibleEnd);

  const label = layout === 2 && target + 1 <= total
    ? `Pages ${target}–${target + 1} of ${total}`
    : `Page ${target} of ${total}`;

  document.getElementById("pageIndicator").textContent = label;
  document.getElementById("pageSlider").value = target;
  document.getElementById("sliderLabel").textContent = `${target} / ${total}`;

  const atStart = target <= 1;
  const atEnd = layout === 2 ? target + 1 >= total : target >= total;

  document.getElementById("prevBtn").disabled = atStart;
  document.getElementById("mobilePrevBtn").disabled = atStart;
  document.getElementById("nextBtn").disabled = atEnd;
  document.getElementById("mobileNextBtn").disabled = atEnd;

  if (save && state.novel && state.volume) {
    saveProgress(state.novel.id, state.volume.volume, target, total);
    history.replaceState(null, "", `${location.pathname}${location.search}#p=${target}`);
  }
}

/* ================= CONTROLS & EVENTS ================= */
function bindControls() {
  const stepBack = () => goToPage(state.currentPage - getEffectiveLayout());
  const stepNext = () => goToPage(state.currentPage + getEffectiveLayout());

  document.getElementById("prevBtn").addEventListener("click", stepBack);
  document.getElementById("mobilePrevBtn").addEventListener("click", stepBack);
  document.getElementById("nextBtn").addEventListener("click", stepNext);
  document.getElementById("mobileNextBtn").addEventListener("click", stepNext);

  const syncBtn = document.getElementById("syncBtn");
  if (syncBtn) {
    syncBtn.addEventListener("click", () => loadVolumeContent(true, false));
  }

  document.getElementById("pageSlider").addEventListener("input", e => {
    goToPage(parseInt(e.target.value, 10));
  });

  document.getElementById("layoutToggleBtn").addEventListener("click", () => {
    state.preferredLayout = state.preferredLayout === 2 ? 1 : 2;
    localStorage.setItem(LAYOUT_KEY, String(state.preferredLayout));
    updateLayoutButton();
    repaginateKeepingPosition();
  });

  document.getElementById("fontDownBtn").addEventListener("click", () => adjustFont(-0.1));
  document.getElementById("fontUpBtn").addEventListener("click", () => adjustFont(0.1));

  document.querySelectorAll("[data-theme-set]").forEach(btn => {
    btn.addEventListener("click", () => applyTheme(btn.dataset.themeSet));
  });

  document.getElementById("chaptersBtn").addEventListener("click", openChaptersDrawer);
  document.getElementById("chaptersCloseBtn").addEventListener("click", closeChaptersDrawer);
  document.getElementById("drawerBackdrop").addEventListener("click", closeChaptersDrawer);

  document.getElementById("bookSpread").addEventListener("click", e => {
    if (e.target.tagName === "IMG") {
      openImgModal(e.target.src, e.target.alt);
    }
  });

  document.addEventListener("keydown", e => {
    if (document.getElementById("imgModal").classList.contains("open")) {
      if (e.key === "Escape") closeImgModal();
      return;
    }
    if (document.getElementById("chaptersDrawer").classList.contains("open")) {
      if (e.key === "Escape") closeChaptersDrawer();
      return;
    }
    if (e.key === "ArrowLeft") stepBack();
    if (e.key === "ArrowRight") stepNext();
  });

  let touchStartX = 0;
  const stage = document.querySelector(".book-stage");
  stage.addEventListener("touchstart", e => { touchStartX = e.changedTouches[0].screenX; }, { passive: true });
  stage.addEventListener("touchend", e => {
    const diff = touchStartX - e.changedTouches[0].screenX;
    if (Math.abs(diff) > 55) diff > 0 ? stepNext() : stepBack();
  }, { passive: true });

  let resizeTimer;
  window.addEventListener("resize", () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => repaginateKeepingPosition(), 150);
  });

  document.getElementById("imgModalClose").addEventListener("click", closeImgModal);
  document.getElementById("imgModal").addEventListener("click", e => {
    if (e.target.id === "imgModal") closeImgModal();
  });
}

function openChaptersDrawer() {
  document.getElementById("chaptersDrawer").classList.add("open");
  document.getElementById("chaptersDrawer").setAttribute("aria-hidden", "false");
  document.getElementById("drawerBackdrop").classList.add("open");
}

function closeChaptersDrawer() {
  document.getElementById("chaptersDrawer").classList.remove("open");
  document.getElementById("chaptersDrawer").setAttribute("aria-hidden", "true");
  document.getElementById("drawerBackdrop").classList.remove("open");
}

function adjustFont(delta) {
  state.fontScale = Math.round(Math.min(1.5, Math.max(0.75, state.fontScale + delta)) * 100) / 100;
  document.documentElement.style.setProperty("--doc-font-scale", String(state.fontScale));
  localStorage.setItem(SCALE_KEY, String(state.fontScale));
  repaginateKeepingPosition();
}

function populateVolumeDropdown(novel, activeVol) {
  const select = document.getElementById("volumeSelect");
  select.innerHTML = (novel.volumes || [])
    .map(v => `<option value="${v.volume}" ${v.volume === activeVol.volume ? "selected" : ""}>${escapeHtml(formatVolumeLabel(v))}</option>`)
    .join("");

  select.addEventListener("change", () => {
    location.href = `read.html?novel=${encodeURIComponent(novel.id)}&vol=${encodeURIComponent(select.value)}`;
  });
}

/* ================= SEO META & BOOK JSON-LD ================= */
function updateSeoMeta(novel, volume, chapters = []) {
  const volLabel = formatVolumeLabel(volume);
  const fullTitle = `${novel.title} — ${volLabel}`;
  const description = volume.summary || novel.synopsis || fullTitle;
  const canonicalUrl = `https://xz-lf.github.io/novels/read.html?novel=${encodeURIComponent(novel.id)}&vol=${encodeURIComponent(volume.volume)}`;

  document.getElementById("readerTitle").textContent = fullTitle;
  document.title = `${fullTitle} | FATE_DEV Novels`;

  const desc = document.querySelector('meta[name="description"]');
  if (desc) desc.setAttribute("content", description);

  const canonical = document.getElementById("canonicalLink");
  if (canonical) canonical.href = canonicalUrl;

  const jsonLd = {
    "@context": "https://schema.org",
    "@type": "Book",
    "name": fullTitle,
    "bookFormat": "https://schema.org/EBook",
    "position": Number(volume.volume),
    "url": canonicalUrl,
    "description": description,
    "author": {
      "@type": "Person",
      "name": novel.author || "FATE_DEV",
      "url": "https://xz-lf.github.io/"
    },
    "isPartOf": {
      "@type": "BookSeries",
      "name": novel.title,
      "description": novel.synopsis || "",
      "genre": novel.tags || []
    }
  };

  if (volume.cover) {
    try {
      jsonLd.image = new URL(volume.cover, "https://xz-lf.github.io/novels/").href;
    } catch {}
  }

  if (chapters.length > 0) {
    jsonLd.hasPart = chapters.map((ch, idx) => ({
      "@type": "Chapter",
      "position": idx + 1,
      "name": ch.title,
      "url": `${canonicalUrl}#p=${ch.page}`
    }));
  }

  let scriptEl = document.getElementById("novelJsonLd");
  if (!scriptEl) {
    scriptEl = document.createElement("script");
    scriptEl.type = "application/ld+json";
    scriptEl.id = "novelJsonLd";
    document.head.appendChild(scriptEl);
  }
  scriptEl.textContent = JSON.stringify(jsonLd);
}

/* ================= STORAGE, MODAL & ESCAPE HELPERS ================= */
function saveProgress(novelId, volNum, page, totalPages) {
  localStorage.setItem(
    `${PROGRESS_PREFIX}${novelId}_v${volNum}`,
    JSON.stringify({ page, totalPages, updatedAt: Date.now() })
  );
}

function getSavedProgress(novelId, volNum) {
  try {
    const raw = localStorage.getItem(`${PROGRESS_PREFIX}${novelId}_v${volNum}`);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function parseHashPage() {
  const match = location.hash.match(/^#p=(\d+)$/);
  return match ? parseInt(match[1], 10) : null;
}

function openImgModal(src, alt) {
  const modal = document.getElementById("imgModal");
  const img = document.getElementById("imgModalTarget");
  img.src = src;
  img.alt = alt || "Illustration";
  modal.classList.add("open");
  modal.setAttribute("aria-hidden", "false");
}

function closeImgModal() {
  const modal = document.getElementById("imgModal");
  modal.classList.remove("open");
  modal.setAttribute("aria-hidden", "true");
}

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function escapeAttr(str) {
  return escapeHtml(str).replace(/'/g, "&#39;");
}