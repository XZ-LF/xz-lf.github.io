import fs from "node:fs/promises";
import path from "node:path";

const SITE_ORIGIN = "https://xz-lf.github.io";
const MANIFEST_PATH = path.resolve("novels/data/novels.json");
const CACHE_DIR = path.resolve("novels/cache");
const SITEMAP_PATH = path.resolve("sitemap.xml");

function extractDocSource(input) {
  const str = String(input || "").trim();
  if (/^https:\/\/docs\.google\.com\/document\/d\/e\/[a-zA-Z0-9_-]+\/pub/.test(str)) {
    return { type: "pub", value: str };
  }
  const match = str.match(/\/document\/d\/([a-zA-Z0-9_-]+)/);
  return { type: "id", value: match ? match[1] : str };
}

function escapeXml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

async function fetchFromAppsScript(endpoint, source) {
  const param = source.type === "pub"
    ? `url=${encodeURIComponent(source.value)}`
    : `id=${encodeURIComponent(source.value)}`;
  const url = `${endpoint}?${param}&t=${Date.now()}`;

  const res = await fetch(url, {
    redirect: "follow",
    signal: AbortSignal.timeout(60000)
  });

  const rawText = await res.text();
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}: ${rawText.slice(0, 160)}`);
  }

  let data;
  try {
    data = JSON.parse(rawText);
  } catch {
    throw new Error(`Expected JSON from Apps Script, got: ${rawText.slice(0, 160)}`);
  }

  if (data.error) throw new Error(data.error);
  if (!data.html || !data.html.trim()) throw new Error("Returned empty HTML");

  return data.html;
}

async function main() {
  const manifest = JSON.parse(await fs.readFile(MANIFEST_PATH, "utf8"));
  const endpoint = manifest.googleDocsEndpoint;

  if (!endpoint || endpoint.includes("PASTE_YOUR")) {
    throw new Error("Missing googleDocsEndpoint in novels/data/novels.json");
  }

  await fs.mkdir(CACHE_DIR, { recursive: true });

  const sitemapUrls = [
    `${SITE_ORIGIN}/`,
    `${SITE_ORIGIN}/novels/`
  ];

  let syncedCount = 0;
  let failedCount = 0;

  for (const novel of manifest.novels || []) {
    for (const vol of novel.volumes || []) {
      const volUrl = `${SITE_ORIGIN}/novels/read.html?novel=${encodeURIComponent(novel.id)}&vol=${encodeURIComponent(vol.volume)}`;
      sitemapUrls.push(volUrl);

      const src = extractDocSource(vol.docId);
      if (!src.value) {
        console.log(`Skipping ${novel.id} vol ${vol.volume} (no docId)`);
        continue;
      }

      const fileName = `${novel.id}-v${vol.volume}.html`;
      const outPath = path.join(CACHE_DIR, fileName);

      try {
        console.log(`Syncing ${novel.title} Vol. ${vol.volume}...`);
        const html = await fetchFromAppsScript(endpoint, src);
        await fs.writeFile(outPath, html, "utf8");
        vol.staticHtml = `cache/${fileName}`;
        syncedCount++;
        console.log(`  ✓ Saved novels/cache/${fileName} (${(Buffer.byteLength(html) / 1024).toFixed(1)} KB)`);
      } catch (err) {
        failedCount++;
        console.error(`  ✗ Failed ${novel.id} vol ${vol.volume}: ${err.message}`);
        // Existing cached file (if any) is preserved untouched
      }
    }
  }

  // Save updated staticHtml links back to novels.json
  await fs.writeFile(MANIFEST_PATH, JSON.stringify(manifest, null, 2) + "\n", "utf8");

  // Auto-generate sitemap.xml for Google Search Console
  const sitemapXml = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">`,
    ...sitemapUrls.map(u => `  <url>\n    <loc>${escapeXml(u)}</loc>\n  </url>`),
    `</urlset>`,
    ""
  ].join("\n");

  await fs.writeFile(SITEMAP_PATH, sitemapXml, "utf8");
  console.log(`\nDone. Synced: ${syncedCount}, Failed: ${failedCount}`);

  if (syncedCount === 0 && failedCount > 0) {
    process.exit(1);
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});