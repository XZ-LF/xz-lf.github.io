const THEME_KEY = "novel_reader_theme";
const PROGRESS_PREFIX = "novel_progress_";

document.addEventListener("DOMContentLoaded", async () => {
  initTheme();
  await loadLibrary();
});

function initTheme() {
  const saved = localStorage.getItem(THEME_KEY) || "paper";
  applyTheme(saved);

  document.querySelectorAll("[data-theme-set]").forEach(btn => {
    btn.addEventListener("click", () => applyTheme(btn.dataset.themeSet));
  });
}

function applyTheme(theme) {
  document.documentElement.setAttribute("data-reader-theme", theme);
  localStorage.setItem(THEME_KEY, theme);
  document.querySelectorAll("[data-theme-set]").forEach(btn => {
    btn.classList.toggle("active", btn.dataset.themeSet === theme);
  });
}

async function loadLibrary() {
  const shelf = document.getElementById("libraryShelf");
  try {
    const res = await fetch("data/novels.json");
    const data = await res.json();
    renderLibrary(data.novels || []);
  } catch (err) {
    shelf.innerHTML = `<p class="status-msg">Could not load <code>novels/data/novels.json</code>. Run on GitHub Pages or a local web server.</p>`;
  }
}

function createPlaceholderHtml(vol, novel) {
  const displayTitle = (vol.title && vol.title.trim()) || novel.title;
  return `
    <div class="cover-placeholder">
      <span class="ph-vol">Volume ${escapeHtml(vol.volume)}</span>
      <span class="ph-title">${escapeHtml(displayTitle)}</span>
      <span class="ph-author">${escapeHtml(novel.author || "FATE_DEV")}</span>
    </div>`;
}

function renderLibrary(novels) {
  const shelf = document.getElementById("libraryShelf");
  if (!novels.length) {
    shelf.innerHTML = `<p class="status-msg">No novels added yet.</p>`;
    return;
  }

  shelf.innerHTML = novels.map((novel, nIdx) => {
    const tagsHtml = (novel.tags || [])
      .map(t => `<span class="novel-tag">${escapeHtml(t)}</span>`)
      .join("");

    const volumesHtml = (novel.volumes || []).map((vol, vIdx) => {
      const saved = getSavedProgress(novel.id, vol.volume);
      const continueBadge = saved && saved.page > 1
        ? `<span class="continue-pill">Continue • Page ${saved.page}</span>`
        : "";

      const coverHtml = vol.cover
        ? `<img data-src="${escapeHtml(vol.cover)}" data-nidx="${nIdx}" data-vidx="${vIdx}" alt="${escapeHtml(novel.title)} Vol. ${escapeHtml(vol.volume)} cover" />`
        : createPlaceholderHtml(vol, novel);

      const hasTitle = Boolean(vol.title && vol.title.trim());
      const titleBlock = hasTitle
        ? `<span class="volume-num">Volume ${escapeHtml(vol.volume)}</span><h3>${escapeHtml(vol.title.trim())}</h3>`
        : `<h3>Volume ${escapeHtml(vol.volume)}</h3>`;

      const href = `read.html?novel=${encodeURIComponent(novel.id)}&vol=${encodeURIComponent(vol.volume)}`;

      return `
        <a href="${href}" class="volume-card">
          <div class="cover-frame">
            ${coverHtml}
            ${continueBadge}
          </div>
          <div class="volume-meta">
            ${titleBlock}
            <p>${escapeHtml(vol.summary || "")}</p>
          </div>
        </a>`;
    }).join("");

    return `
      <section class="novel-section">
        <div class="novel-header">
          <div class="novel-title-row">
            <h2>${escapeHtml(novel.title)}</h2>
            ${novel.status ? `<span class="status-badge">${escapeHtml(novel.status)}</span>` : ""}
          </div>
          <p class="novel-synopsis">${escapeHtml(novel.synopsis || "")}</p>
          <div class="novel-tags">${tagsHtml}</div>
        </div>
        <div class="volumes-grid">${volumesHtml}</div>
      </section>`;
  }).join("");

  // Attach safe image error fallbacks before triggering load
  shelf.querySelectorAll("img[data-src]").forEach(img => {
    const novel = novels[Number(img.dataset.nidx)];
    const vol = novel.volumes[Number(img.dataset.vidx)];

    img.addEventListener("error", () => {
      const temp = document.createElement("div");
      temp.innerHTML = createPlaceholderHtml(vol, novel).trim();
      img.replaceWith(temp.firstElementChild);
    });

    img.src = img.dataset.src;
  });
}

function getSavedProgress(novelId, volNum) {
  try {
    const raw = localStorage.getItem(`${PROGRESS_PREFIX}${novelId}_v${volNum}`);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}