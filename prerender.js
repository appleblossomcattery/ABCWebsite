#!/usr/bin/env node
/*
 * Apple Blossom Cattery — pre-render build (audit item 1).
 *
 * WHY THIS EXISTS
 * The site is one hash-routed Design-Component SPA: only "/" is indexable, so
 * Google collapses /#/fees, /#/about … into the home page and the site can't
 * rank for local searches ("cattery prices Pontyclun"). This build renders
 * every route (routes.js) to its own real URL with crawler-visible content and
 * a distinct <title>/description/canonical.
 *
 * HOW IT WORKS
 *   1. Take the bundled index.html and inject the shared SEO <head>
 *      (postbuild.injectSeoHead) — this is the "base" bundle, untouched
 *      otherwise, so every page keeps the full working SPA (enquiry form,
 *      Pen Checker, gallery, mobile nav all keep working after hydration).
 *   2. Serve the base over http and drive it in headless Chromium: for each
 *      route set the hash, wait for render, and lift the rendered #dc-root
 *      markup (real text + links).
 *   3. Assemble each route's static page from the base bundle by:
 *        - swapping the initial <title> + SEO meta (description, canonical,
 *          og:*, twitter:*) to the per-route values, for no-JS crawlers and
 *          the Facebook/WhatsApp/iMessage scrapers;
 *        - injecting the pre-rendered #dc-root into the <body> (with in-page
 *          #/x nav rewritten to real /x/ paths) so no-JS crawlers get content
 *          and links, and users see content instantly instead of a splash;
 *        - injecting a tiny window-scoped SEO-persist script. The bundle boots
 *          by replacing the whole <html>, which would otherwise wipe our head
 *          AND the app never sets per-route titles itself; the persist script
 *          (whose window listeners survive the swap) re-stamps the correct
 *          title/canonical/description for the current route, so Googlebot's
 *          RENDERED view also gets distinct, non-duplicate signals;
 *        - injecting a hash bootstrap so a deep-linked page opens on its route.
 *   4. Write each page to dist/<path>/index.html (home → dist/index.html),
 *      emit a real sitemap.xml (one <url> per route), and copy the static
 *      files. Netlify publishes dist/. Source files are never mutated, so the
 *      build is safe to re-run and survives the design tool re-exporting
 *      index.html.
 *
 * Wired via netlify.toml:  [build] command = "node prerender.js", publish "dist".
 * Do NOT hand-edit index.html — re-export from the design tool and rebuild.
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const puppeteer = require('puppeteer');
const sharp = require('sharp');
const zlib = require('zlib');
const { injectSeoHead } = require('./postbuild');
const { BASE_URL, ROUTES } = require('./routes');
const { AREAS, FACTS } = require('./areas');
const { TERMS_API, TERMS_PDF, currentTerms, longDate } = require('./terms');
/** The T&Cs edition baked into this build (set in main); the browser checks it is still the one in force. */
let TERMS = null;
const SEASONAL = require('./seasonal');

const ROOT = __dirname;
const DIST = path.join(ROOT, 'dist');
const GALLERY_DIR = path.join(ROOT, 'gallery');
const PORT = 8799;

const escAttr = (s) => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
const escXml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const canonicalFor = (r) => BASE_URL + (r.path === '/' ? '/' : r.path);

// ---- filesystem helpers ---------------------------------------------------
function rmrf(p) { fs.rmSync(p, { recursive: true, force: true }); }
function writePage(routePath, html) {
  const outDir = routePath === '/' ? DIST : path.join(DIST, routePath);
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'index.html'), html);
}
function copyIfExists(name, destName = name) {
  const src = path.join(ROOT, name);
  if (fs.existsSync(src)) fs.copyFileSync(src, path.join(DIST, destName));
}
function copyDir(name) {
  const src = path.join(ROOT, name);
  if (fs.existsSync(src)) fs.cpSync(src, path.join(DIST, name), { recursive: true });
}

// ---- image migration (audit item 5) ---------------------------------------
// The photos hotlinked from static.wixstatic.com are self-hosted under
// /images/ (downloaded once into the committed images/ folder). Rewrite every
// wixstatic media URL in the bundle to its local copy at build time, so the
// live site no longer depends on the old Wix media host. The gallery builds
// its URLs from a `static.wixstatic.com/media/{{img.id}}/v1/fill/.../{{img.id}}`
// template, so the {{img.id}} placeholder is preserved and resolves to
// /images/<id> at runtime. The 1200x630 social-card image maps to a dedicated
// /images/og-card.jpg (absolute URL, as social scrapers require).
const OG_WIX_1200 =
  'static.wixstatic.com/media/097757_78afd216873344198b33f5e8da8b734f~mv2.jpg/v1/fill/w_1200,h_630,al_c,q_85,enc_auto/097757_78afd216873344198b33f5e8da8b734f~mv2.jpg';
const OG_CARD_ABS = BASE_URL + '/images/og-card.jpg';
const LIGHTBOX_MID = '/v1/fit/w_1600,h_1200,q_88,enc_auto/';
function migrateImages(html) {
  // 1) Social-card 1200x630 URL → absolute local og-card (handle every prefix form).
  for (const pre of ['https://', 'http://', '//', '']) {
    html = html.split(pre + OG_WIX_1200).join(OG_CARD_ABS);
  }
  // 2) Every full wixstatic media URL (the gallery thumbnail template + any
  //    stray) → /images/<id>. <id> is captured up to the first slash, so the
  //    /v1/fill/.../<id> transform suffix is dropped; {{img.id}} is preserved
  //    for the gallery to fill at runtime.
  html = html.replace(
    /(?:https?:)?\/\/static\.wixstatic\.com\/media\/([^/"'`\\ )]+)(?:\/v1\/[^"'`\\ )]*)?/g,
    (_m, id) => '/images/' + id,
  );
  // 3) The lightbox builds its URL by concatenation, not as one literal:
  //      'https://static.wixstatic.com/media/' + id + LIGHTBOX_MID + id
  //    Only a bare prefix (no id) survives step 2. Point it at the large-image
  //    dir and turn the transform middle into '#', so the concatenation yields
  //    '/images/lg/<id>#<id>' — the browser requests '/images/lg/<id>' and the
  //    trailing id is an ignored URL fragment.
  html = html.split('https://static.wixstatic.com/media/').join('/images/lg/');
  html = html.split('//static.wixstatic.com/media/').join('/images/lg/');
  html = html.split(LIGHTBOX_MID).join('#');
  return html;
}

// ---- folder-driven gallery ------------------------------------------------
// Drop ordinary photos into gallery/ (order = filename order, e.g. 01-…,
// 02-…). This resizes each into a 600x600 grid thumbnail (dist/images/gallery/)
// and a ≤1600px lightbox version (dist/images/lg/gallery/), and replaces the
// design bundle's hard-coded `images = [...]` list with entries generated from
// the folder. So adding, removing, replacing or reordering gallery photos is
// just managing files — no design tool, no cryptic IDs. Alt text (used for
// accessibility + SEO) is derived from the filename. If gallery/ is empty the
// design's built-in photos are kept unchanged.
const GALLERY_EXT = /\.(jpe?g|png|webp|gif)$/i;
function galleryAlt(file) {
  return file
    .replace(/\.[^.]+$/, '')      // drop extension
    .replace(/^\d+[-_ ]*/, '')    // drop the NN- ordering prefix
    .replace(/[-_]+/g, ' ')       // dashes/underscores → spaces
    .trim()
    .replace(/^./, (c) => c.toUpperCase()) || 'Apple Blossom Cattery photo';
}
async function buildGallery(html) {
  if (!fs.existsSync(GALLERY_DIR)) { console.log("  gallery/: not present — keeping the design's built-in photos"); return html; }
  const files = fs.readdirSync(GALLERY_DIR).filter((f) => GALLERY_EXT.test(f)).sort();
  if (!files.length) { console.log("  gallery/: empty — keeping the design's built-in photos"); return html; }

  const thumbDir = path.join(DIST, 'images', 'gallery');
  const largeDir = path.join(DIST, 'images', 'lg', 'gallery');
  fs.mkdirSync(thumbDir, { recursive: true });
  fs.mkdirSync(largeDir, { recursive: true });

  // Every gallery image is served as WebP (~30-50% smaller than JPEG at the
  // same visual quality; universally supported). Animated gifs additionally
  // get a STATIC grid tile with the animation kept in the click-to-enlarge
  // version only (the 12MB source gif costs the grid ~30KB this way).
  const outputs = [];
  for (const f of files) {
    const src = path.join(GALLERY_DIR, f);
    const out = f.replace(/\.[^.]+$/, '.webp');
    if (/\.gif$/i.test(f)) {
      await sharp(src).resize(600, 600, { fit: 'cover' }).webp({ quality: 75 }).toFile(path.join(thumbDir, out));
      await sharp(src, { animated: true }).resize(1600, 1200, { fit: 'inside', withoutEnlargement: true }).webp({ quality: 75, effort: 4 }).toFile(path.join(largeDir, out));
    } else {
      // .rotate() honours EXIF orientation (phone photos); cover-crop the
      // square grid tile, fit the lightbox within 1600x1200 without enlarging.
      await sharp(src).rotate().resize(600, 600, { fit: 'cover', position: 'attention' }).webp({ quality: 78 }).toFile(path.join(thumbDir, out));
      await sharp(src).rotate().resize(1600, 1200, { fit: 'inside', withoutEnlargement: true }).webp({ quality: 80 }).toFile(path.join(largeDir, out));
    }
    outputs.push(out);
  }

  // Alt text is single-quoted in the bundle; strip any apostrophes to stay safe.
  const entries = outputs.map((f) => `{ id:'gallery/${f}', alt:'${galleryAlt(f).replace(/'/g, '')}' }`).join(',');
  if (!/images = \[.*?\];/s.test(html)) {
    throw new Error(
      'buildGallery: could not find the gallery `images = [...]` array in the bundle. ' +
      'The design export structure changed — update the replace in prerender.js (or remove gallery/ to fall back to the design photos).',
    );
  }
  html = html.replace(/images = \[.*?\];/s, () => 'images = [' + entries + '];');
  console.log(`  gallery/: ${files.length} photos → resized + injected (grid 600px, lightbox 1600px)`);
  return html;
}

// ---- bundle externalisation ------------------------------------------------
// The DC bundle inlines its 2.2MB asset manifest and ~250KB template into the
// HTML, and because every pre-rendered route embeds the full bundle, the whole
// app re-downloads on every route. Extract both into content-hashed files
// under /assets/ (cached immutably — see netlify.toml) and patch the
// bootstrap to fetch them instead: the app then downloads ONCE and every
// route's HTML drops to a fraction of the size. Fail-safe: if any anchor is
// missing (a future design export changed the bootstrap), keep everything
// inline and warn — heavier but correct.

// ---- em-dash removal -------------------------------------------------------
// Owner instruction (18 Sep 2026): no em dashes in the site copy. This runs
// on the fully-injected bundle, LAST, so injection anchors that quote dashed
// design copy still match. Each entry is a hand-chosen rewrite (comma, colon,
// semicolon, full stop or restructure), never a blind swap. Deliberately left
// alone: the signature dash before "Laura & Rhys", verbatim customer review
// text, and code/CSS comments (invisible).
function stripEmDashes(html) {
  const fixes = [
    ["Apple Blossom Cattery \u2014 Luxury Cat Boarding", "Apple Blossom Cattery - Luxury Cat Boarding"],
    ["Talygarn, Pontyclun \u2014 and, following our 2026 upgrade, now", "Talygarn, Pontyclun. Following our 2026 upgrade, now"],
    ["temperature \u2014 summer and winter alike \u2014 for the comfort", "temperature, summer and winter alike, for the comfort"],
    ["only part of the story \u2014 more importantly", "only part of the story: more importantly"],
    ["family pens \u2014 with room for timid cats", "family pens, with room for timid cats"],
    ["visits, viewings and inspections \u2014 please call ahead", "visits, viewings and inspections; please call ahead"],
    ["flying colours \u2014 no improvement actions noted", "flying colours, with no improvement actions noted"],
    ["visit almost every day \u2014 which means", "visit almost every day, which means"],
    ["leader in cattery building \u2014 but the business", "leader in cattery building, but the business"],
    ["visits, viewings and inspections \u2014 we would genuinely rather", "visits, viewings and inspections; we would genuinely rather"],
    ["here almost every day \u2014 so we", "here almost every day, so we"],
    ["look after it \u2014 and your cats \u2014 at least as well", "look after it, and your cats, at least as well"],
    ["wide range of accommodation \u2014 single, double and family pens", "wide range of accommodation: single, double and family pens"],
    ["same household \u2014 or a mother cat and her kittens \u2014 so families can stay together", "same household, or a mother cat and her kittens, so families can stay together"],
    ["in the price \u2014 for every guest", "in the price, for every guest"],
    ["special attention every day \u2014 insulin injections for diabetes, asthma inhalers, tablets and drops \u2014 giving each dose", "special attention every day: insulin injections for diabetes, asthma inhalers, tablets and drops, giving each dose"],
    ["rooms into tiers \u2014 standard ones", "rooms into tiers: standard ones"],
    ["however you like \u2014 to the cat", "however you like: to the cat"],
    ["for every guest \u2014 warmth, quiet, security", "for every guest: warmth, quiet, security"],
    ["by definition, less \u2014 and we", "by definition, less, and we"],
    ["all-inclusive \u2014 there are no extra charges", "all-inclusive: there are no extra charges"],
    ["4 January) \u2014 counting the arrival", "4 January), counting the arrival"],
    ["from the cattery \u2014 warm daylight", "from the cattery: warm daylight"],
    ["Good news \u2014 it looks like", "Good news: it looks like"],
    ["look possible \u2014 but please treat", "look possible, but please treat"],
    ["Thank you \u2014 enquiry received", "Thank you, enquiry received"],
    ["Almost there \u2014 just hit send", "Almost there: just hit send"],
    ["send to us \u2014 please just hit send", "send to us. Please just hit send"],
    ["ever-changing \u2014 so we warmly invite", "ever-changing, so we warmly invite"],
    ["for availability \u2014 it", "for availability; it"],
    ["Doors open \u2014 always welcome", "Doors open: always welcome"],
    ["07855 475851 \u2014 we", "07855 475851; we"],
    ["climate controlled year-round \u2014 kept at a steady", "climate controlled year-round, kept at a steady"],
    ["welcome by arrangement \u2014 a quick call ahead", "welcome by arrangement; a quick call ahead"],
    ["choice of catteries \u2014 we hope", "choice of catteries, and we hope"],
    ["toilet habits \u2014 so anything untoward", "toilet habits, so anything untoward"],
    ["your homework \u2014 and don", "your homework, and don"],
    ["feed your cat \u2014 and can you bring", "feed your cat, and can you bring"],
    ["climate-controlled environment \u2014 your cat will be safe", "climate-controlled environment: your cat will be safe"],
    ["in good hands \u2014 but don", "in good hands, but don"],
    ["after which \u2014 if no further bookings have been received \u2014 it will be deleted", "after which, if no further bookings have been received, it will be deleted"],
    ["two-pen suites \u2014 the roomiest accommodation we offer.", "two-pen suites, the roomiest accommodation we offer."],
    ["secure indoors \u2014 with a metre-wide safety corridor", "secure indoors, with a metre-wide safety corridor"],
    ["dry in wet weather \u2014 and on fine days", "dry in wet weather, and on fine days"],
    ["Pet Industry Federation \u2014 The Trade Association for Pet Businesses \u2014 2026 Member", "Pet Industry Federation, The Trade Association for Pet Businesses, 2026 Member"],
    ["during their stay \u2014 and a FaceTime call", "during their stay, and a FaceTime call"],
  ];
  let fixed = 0;
  for (const [from, to] of fixes) {
    if (html.includes(from)) { html = html.split(from).join(to); fixed++; }
    else console.warn('  dashes: anchor missing, not fixed: ' + from.slice(0, 50) + '\u2026');
  }
  console.log(`  dashes: ${fixed}/${fixes.length} rewrites applied`);
  return html;
}

// First-paint material collected while externalising, used by assemble():
// the app's own CSS (font faces pointed at real files) and the fonts to preload.
const FIRST_PAINT = { css: '', preloads: [] };

async function externalizeBundle(html) {
  const mMatch = html.match(/<script type="__bundler\/manifest">([\s\S]*?)<\/script>/);
  const tMatch = html.match(/<script type="__bundler\/template">([\s\S]*?)<\/script>/);
  const bootRe = /const manifestEl = document\.querySelector\('script\[type="__bundler\/manifest"\]'\);\s*const templateEl = document\.querySelector\('script\[type="__bundler\/template"\]'\);\s*if \(!manifestEl \|\| !templateEl\) \{[\s\S]*?\n\s*\}\s*const manifest = JSON\.parse\(manifestEl\.textContent\);\s*let template = JSON\.parse\(templateEl\.textContent\);/;
  if (!mMatch || !tMatch || !bootRe.test(html)) {
    console.warn('  bundle: externalisation anchors not found — keeping the bundle inline (heavier pages)');
    return html;
  }
  const assetsDir = path.join(DIST, 'assets');
  fs.mkdirSync(assetsDir, { recursive: true });
  const h10 = (s) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 10);

  // ---- images and fonts out of the manifest (1 Oct 2026) -------------------
  // The manifest carried every image and font as base64 text: 1.6 MB to
  // download and decode before the page could draw properly, on every first
  // visit. They are now ordinary content-hashed files under /assets/ (images
  // re-encoded as WebP, at most 1600px), which the browser fetches as it needs
  // them and caches for good. The manifest keeps only the scripts. The
  // bootstrap is patched to take an entry's `url` as-is; if that anchor ever
  // moves, the manifest is left exactly as the design tool wrote it.
  let manifestJson = mMatch[1];
  let templateJson = tMatch[1];
  const entryRe = /const entry = manifest\[uuid\];\s*try \{/;
  const urlOf = {};
  try {
    const manifest = JSON.parse(mMatch[1]);
    if (!entryRe.test(html)) throw new Error('bootstrap entry anchor not found');
    let imgBefore = 0, imgAfter = 0, nImg = 0, nFont = 0;
    for (const [uuid, e] of Object.entries(manifest)) {
      if (!e || typeof e.data !== 'string' || !/^(image|font)\//.test(e.mime || '')) continue;
      let buf = Buffer.from(e.data, 'base64');
      if (e.compressed) buf = zlib.gunzipSync(buf);
      let ext, out = buf;
      if (/^image\/(jpeg|png)$/.test(e.mime)) {
        const webp = await sharp(buf).rotate().resize(1600, 1600, { fit: 'inside', withoutEnlargement: true }).webp({ quality: 78 }).toBuffer();
        if (webp.length < buf.length) { out = webp; ext = 'webp'; } else ext = e.mime === 'image/png' ? 'png' : 'jpg';
        imgBefore += buf.length; imgAfter += out.length; nImg++;
      } else if (e.mime.startsWith('image/')) {
        ext = e.mime === 'image/svg+xml' ? 'svg' : e.mime.split('/')[1]; nImg++;
      } else { ext = e.mime === 'font/woff2' ? 'woff2' : e.mime.split('/')[1]; nFont++; }
      const name = `${h10(out)}.${ext}`;
      fs.writeFileSync(path.join(assetsDir, name), out);
      urlOf[uuid] = `/assets/${name}`;
      manifest[uuid] = { mime: ext === 'webp' ? 'image/webp' : e.mime, url: urlOf[uuid] };
    }
    html = html.replace(entryRe, (m) => `${m}\n        if (entry.url) { blobUrls[uuid] = entry.url; return; }`);
    manifestJson = JSON.stringify(manifest);
    console.log(`  assets: ${nImg} images (${(imgBefore / 1024).toFixed(0)}KB → ${(imgAfter / 1024).toFixed(0)}KB as WebP) and ${nFont} fonts written to /assets/ as real files`);

    // The app's CSS for the first paint, and two tweaks inside the app itself.
    let template = JSON.parse(tMatch[1]);
    let css = [...template.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)].map((m) => m[1]).join('\n');
    for (const [uuid, url] of Object.entries(urlOf)) css = css.split(uuid).join(url);
    FIRST_PAINT.css = css;
    // Preload the Latin cut of each family drawn above the fold.
    for (const fam of ['Nunito Sans', 'Quicksand']) {
      const m = template.match(new RegExp(`/\\* latin \\*/\\s*@font-face\\s*\\{[^}]*font-family:\\s*'${fam}'[^}]*url\\("([^"]+)"\\)`));
      if (m && urlOf[m[1]] && !FIRST_PAINT.preloads.includes(urlOf[m[1]])) FIRST_PAINT.preloads.push(urlOf[m[1]]);
    }
    // Sections fade up as they scroll into view (.abc-reveal). On the very
    // first load the pre-rendered page is already showing them, so the swap to
    // the live app must not blank them and fade them in again: while <html> has
    // the class abc-first (set and cleared by the persist script) they simply
    // stay visible.
    const revealRule = '.abc-reveal{opacity:0}';
    if (template.includes(revealRule)) {
      template = template.replace(revealRule, `${revealRule}html.abc-first .abc-reveal{opacity:1!important;animation:none!important;transform:none!important}`);
    } else console.warn('  first paint: .abc-reveal rule not found in the template — sections will fade in again after load');
    // Below-the-fold pictures wait until they are needed.
    template = template.replace(/<img(?![^>]*\bloading=)/g, '<img loading="lazy" decoding="async"');
    templateJson = JSON.stringify(template).replace(/<\//g, '<\\/');
  } catch (err) {
    console.warn('  assets: left inside the manifest (' + err.message + ') — heavier first load, but correct');
    manifestJson = mMatch[1]; templateJson = tMatch[1];
    FIRST_PAINT.css = ''; FIRST_PAINT.preloads = [];
  }

  const mName = `app-manifest-${h10(manifestJson)}.json`;
  const tName = `app-template-${h10(templateJson)}.json`;
  fs.writeFileSync(path.join(assetsDir, mName), manifestJson);
  fs.writeFileSync(path.join(assetsDir, tName), templateJson);
  html = html.replace(mMatch[0], '').replace(tMatch[0], '');
  html = html.replace(bootRe, () =>
    `let [manifest, template] = await Promise.all([
      fetch('/assets/${mName}').then((r) => { if (!r.ok) throw new Error('manifest fetch ' + r.status); return r.json(); }),
      fetch('/assets/${tName}').then((r) => { if (!r.ok) throw new Error('template fetch ' + r.status); return r.json(); }),
    ]);`);
  console.log(`  bundle: manifest+template externalised to /assets/ (${(manifestJson.length / 1024).toFixed(0)}KB + ${(templateJson.length / 1024).toFixed(0)}KB, content-hashed, cached immutable)`);
  return html;
}

// ---- <head> rewriting -----------------------------------------------------
// Replace the content="" of a meta/link tag matched by an attribute selector,
// scoped to the real <head> only (never the bundled template string, which
// lives inside a <script>). Adds the tag before </head> if missing.
function setTag(html, testAttr, buildTag) {
  const headEnd = html.search(/<\/head>/i);
  if (headEnd === -1) return html;
  const head = html.slice(0, headEnd);
  const rest = html.slice(headEnd);
  const re = new RegExp('<(?:meta|link)\\b[^>]*' + testAttr + '[^>]*>', 'i');
  if (re.test(head)) return head.replace(re, buildTag) + rest;
  return head + buildTag + '\n' + rest;
}

function applyRouteHead(html, r) {
  const url = canonicalFor(r);
  // Initial <title> (real head) — the first, non-template one.
  html = html.replace(/<title>[\s\S]*?<\/title>/i, `<title>${escAttr(r.title)}</title>`);
  html = setTag(html, 'rel=("|\')canonical\\1', `<link rel="canonical" href="${escAttr(url)}">`);
  html = setTag(html, 'name=("|\')description\\1', `<meta name="description" content="${escAttr(r.description)}">`);
  html = setTag(html, 'property=("|\')og:url\\1', `<meta property="og:url" content="${escAttr(url)}">`);
  html = setTag(html, 'property=("|\')og:title\\1', `<meta property="og:title" content="${escAttr(r.title)}">`);
  html = setTag(html, 'property=("|\')og:description\\1', `<meta property="og:description" content="${escAttr(r.description)}">`);
  html = setTag(html, 'name=("|\')twitter:title\\1', `<meta name="twitter:title" content="${escAttr(r.title)}">`);
  html = setTag(html, 'name=("|\')twitter:description\\1', `<meta name="twitter:description" content="${escAttr(r.description)}">`);
  // FAQPage structured data only belongs on the FAQ page and home; drop it
  // elsewhere. The (?!</script>) guard keeps the match INSIDE the FAQPage's own
  // <script> — without it the match starts at the earlier LocalBusiness script
  // and deletes that too.
  if (!r.faq) {
    html = html.replace(/<script type="application\/ld\+json">(?:(?!<\/script>)[\s\S])*?"@type":\s*"FAQPage"(?:(?!<\/script>)[\s\S])*?<\/script>/i, '');
  }
  return html;
}

// ---- runtime SEO-persist script -------------------------------------------
// The bundle boots with `document.documentElement.replaceWith(...)`, discarding
// our injected <head>, and the app never sets per-route titles. Window
// listeners survive the swap (the bundle relies on the same fact for its error
// sink), so we re-stamp the head for the current hash route — on load, on the
// document swap, and on every client-side route change.
function persistScript() {
  const map = {};
  for (const r of ROUTES) map[r.hash] = { t: r.title, c: canonicalFor(r), d: r.description };
  const json = JSON.stringify(map).replace(/<\//g, '<\\/');
  return `<script>(function(){
  var M=${json};
  function cur(){var h=location.hash||'#/';if(h==='#')h='#/';return M[h]||M['#/'];}
  function meta(name,attr){var e=document.head&&document.head.querySelector('meta['+attr+'="'+name+'"]');if(!e&&document.head){e=document.createElement('meta');e.setAttribute(attr.indexOf('property')===0?'property':'name',name);document.head.appendChild(e);}return e;}
  function apply(){try{var s=cur();if(!s||!document.head)return;
    if(document.title!==s.t)document.title=s.t;
    var c=document.head.querySelector('link[rel="canonical"]');if(!c){c=document.createElement('link');c.rel='canonical';document.head.appendChild(c);}c.href=s.c;
    var d=meta('description','name');if(d)d.content=s.d;
    var ou=meta('og:url','property');if(ou)ou.content=s.c;
    var ot=meta('og:title','property');if(ot)ot.content=s.t;
  }catch(e){}}
  window.addEventListener('hashchange',apply,true);
  window.addEventListener('load',apply,true);
  // The bundle swaps <html> on boot (a childList change on document); re-stamp then.
  try{new MutationObserver(apply).observe(document,{childList:true});}catch(e){}
  // Belt-and-braces for the hydration window on slower devices.
  var n=0,iv=setInterval(function(){apply();if(++n>25)clearInterval(iv);},200);
  apply();
  // First load only: the pre-rendered page is already showing the sections the
  // app fades in on scroll. When the app swaps in, hold them visible (class
  // abc-first on <html>, see the template CSS) instead of blanking and fading
  // them a second time; once the app has marked what is on screen, settle those
  // exactly as its own animationend handler would, and hand back to the app so
  // sections further down still fade in as the visitor scrolls.
  var held=false;
  function hold(){try{
    if(held||!document.documentElement||document.getElementById('abc-prerender'))return;
    held=true;var de=document.documentElement;de.classList.add('abc-first');
    var t=0,settle=function(){try{
      var els=document.querySelectorAll('.abc-reveal.abc-in');
      for(var i=0;i<els.length;i++){els[i].classList.remove('abc-reveal','abc-in');els[i].style.opacity='1';els[i].style.animationDelay='';}
      de.classList.remove('abc-first');
    }catch(e){}};
    var w=setInterval(function(){t+=150;
      if(document.querySelector('#dc-root .abc-reveal')||t>9000){clearInterval(w);setTimeout(settle,1900);}
    },150);
  }catch(e){}}
  try{new MutationObserver(hold).observe(document,{childList:true});}catch(e){}
})();</script>`;
}

// ---- runtime floating WhatsApp button -------------------------------------
// A sitewide "Chat on WhatsApp" button. Like the SEO-persist script it must
// survive the bundle's document swap, so it re-appends itself after hydration
// and on every route change. It's a direct child of <body> (position:fixed), so
// the app's per-route re-render of #dc-root leaves it in place. Plum, not
// WhatsApp green, to stay on brand.
function floatingContactScript() {
  const glyph = 'M12.04 2C6.58 2 2.13 6.45 2.13 11.91c0 1.75.46 3.45 1.32 4.95L2 22l5.25-1.38c1.45.79 3.08 1.21 4.79 1.21h.01c5.46 0 9.9-4.45 9.9-9.91 0-2.65-1.03-5.14-2.9-7.01A9.82 9.82 0 0 0 12.04 2zm0 18.15h-.01c-1.53 0-3.03-.41-4.34-1.18l-.31-.18-3.23.85.86-3.15-.2-.32a8.19 8.19 0 0 1-1.26-4.35c0-4.54 3.7-8.23 8.24-8.23 2.2 0 4.27.86 5.82 2.42a8.18 8.18 0 0 1 2.41 5.82c0 4.54-3.7 8.32-8.23 8.32zm4.52-6.16c-.25-.12-1.47-.72-1.69-.81-.23-.08-.39-.12-.56.12-.16.25-.64.81-.79.97-.14.17-.29.19-.54.06-.25-.12-1.05-.39-1.99-1.23-.74-.66-1.23-1.47-1.38-1.72-.14-.25-.02-.38.11-.51.11-.11.25-.29.37-.43.12-.14.16-.25.25-.41.08-.17.04-.31-.02-.43-.06-.12-.56-1.34-.76-1.84-.2-.48-.41-.42-.56-.43-.14-.01-.31-.01-.48-.01-.17 0-.43.06-.66.31-.23.25-.86.85-.86 2.07 0 1.22.89 2.4 1.01 2.56.12.17 1.75 2.67 4.25 3.74.59.26 1.06.41 1.42.52.6.19 1.14.16 1.57.1.48-.07 1.47-.6 1.68-1.18.21-.58.21-1.07.14-1.18-.06-.11-.22-.17-.47-.29z';
  return `<script>(function(){
  var HREF='https://wa.me/447855475851';
  function ensure(){try{
    if(!document.body||document.getElementById('abc-wa'))return;
    var a=document.createElement('a');
    a.id='abc-wa';a.href=HREF;a.target='_blank';a.rel='noopener';
    a.setAttribute('aria-label','Chat with us on WhatsApp');
    a.style.cssText='position:fixed;right:18px;bottom:18px;z-index:9998;width:56px;height:56px;border-radius:50%;background:#9B4880;box-shadow:0 8px 22px rgba(124,58,102,.32);display:flex;align-items:center;justify-content:center;-webkit-tap-highlight-color:transparent';
    a.innerHTML='<svg width="30" height="30" viewBox="0 0 24 24" fill="#fff" aria-hidden="true"><path d="${glyph}"/></svg>';
    document.body.appendChild(a);
  }catch(e){}}
  window.addEventListener('hashchange',ensure,true);
  window.addEventListener('load',ensure,true);
  try{new MutationObserver(ensure).observe(document,{childList:true});}catch(e){}
  var n=0,iv=setInterval(function(){ensure();if(++n>30)clearInterval(iv);},300);
  ensure();
})();</script>`;
}

// ---- runtime seasonal banner ----------------------------------------------
// A dismissible availability card (seasonal.js) for the quiet weeks. Like the
// WhatsApp button it re-appends itself after the bundle's document swap. It
// shows only between `from` and `until` (checked in the visitor's browser, so
// it disappears on time without a rebuild), sits bottom left clear of the
// WhatsApp button, and once closed stays closed for that visit. Not shown on
// the contact page, where the visitor is already at the form.
function seasonalBannerScript() {
  if (!SEASONAL || !SEASONAL.enabled) return '';
  const cfg = JSON.stringify({
    from: SEASONAL.from, until: SEASONAL.until, h: SEASONAL.headline,
    t: SEASONAL.text, c: SEASONAL.cta, u: SEASONAL.href,
  }).replace(/</g, '\\u003c');
  return `<script>(function(){
  var C=${cfg},K='abc-season-'+C.until;
  function today(){var d=new Date();return d.getFullYear()+'-'+('0'+(d.getMonth()+1)).slice(-2)+'-'+('0'+d.getDate()).slice(-2);}
  function closed(){try{return sessionStorage.getItem(K)==='1';}catch(e){return false;}}
  function onContact(){return /^#\\/contact/.test(location.hash)||/^\\/contact\\/?$/.test(location.pathname);}
  function ensure(){try{
    var t=today(),el=document.getElementById('abc-season');
    // Wait behind the cookie prompt (seo-head.html): it holds the same corner
    // and sits on top, so show the card once the visitor has answered it.
    if(t<C.from||t>C.until||closed()||onContact()||document.getElementById('abc-consent')){if(el)el.remove();return;}
    if(!document.body||el)return;
    var b=document.createElement('div');b.id='abc-season';b.setAttribute('role','complementary');b.setAttribute('aria-label','Availability');
    b.style.cssText="position:fixed;left:16px;bottom:18px;z-index:9997;max-width:320px;margin-right:88px;background:#fff;border:1px solid #efe3ea;border-left:4px solid #9B4880;border-radius:14px;box-shadow:0 10px 28px rgba(124,58,102,.18);padding:12px 36px 12px 14px;font-family:'Quicksand','Avenir Next','Segoe UI',Arial,sans-serif;color:#46474a;line-height:1.4";
    var e=function(s){return String(s).replace(/[&<>"]/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c];});};
    b.innerHTML='<div style="font-weight:700;color:#9B4880;font-size:15px">'+e(C.h)+'</div>'
      +'<div style="font-size:13.5px;font-weight:500;margin:2px 0 8px">'+e(C.t)+'</div>'
      +'<a href="'+e(C.u)+'" style="display:inline-block;background:#9B4880;color:#fff;text-decoration:none;font-weight:700;font-size:13.5px;padding:7px 14px;border-radius:999px">'+e(C.c)+' &rarr;</a>'
      +'<button type="button" aria-label="Close" style="position:absolute;top:6px;right:8px;border:0;background:none;color:#8a7f86;font-size:20px;line-height:1;cursor:pointer;padding:4px">&times;</button>';
    b.querySelector('button').onclick=function(){try{sessionStorage.setItem(K,'1');}catch(x){}b.remove();};
    b.querySelector('a').onclick=function(){try{sessionStorage.setItem(K,'1');}catch(x){}setTimeout(function(){var x=document.getElementById('abc-season');if(x)x.remove();},0);};
    document.body.appendChild(b);
  }catch(e){}}
  window.addEventListener('hashchange',ensure,true);
  window.addEventListener('load',ensure,true);
  try{new MutationObserver(ensure).observe(document,{childList:true});}catch(e){}
  var n=0,iv=setInterval(function(){ensure();if(++n>30)clearInterval(iv);},300);
  // Keep checking once a second: the cookie prompt leaves without a document
  // swap, and route changes inside the app do not always fire hashchange.
  setInterval(ensure,1000);
  ensure();
})();</script>`;
}

// The Terms page asks CatBooker which edition is in force and, if it is newer
// than the one baked in, swaps in its text. So 1 July's new terms appear that
// morning even if the site has not been rebuilt. Asked once per visit, and the
// app's own re-renders are followed the same way as the seasonal banner.
function termsLiveScript() {
  const cfg = JSON.stringify({ api: TERMS_API, ed: TERMS.edition });
  return `<script>(function(){
  var C=${cfg},got=null,asked=false;
  function onTerms(){return /^#\\/terms/.test(location.hash)||/^\\/terms\\/?$/.test(location.pathname);}
  function fmt(d){try{return new Date(d+'T12:00:00Z').toLocaleDateString('en-GB',{day:'numeric',month:'long',year:'numeric',timeZone:'UTC'});}catch(e){return d;}}
  function apply(){try{
    if(!got||got.edition===C.ed||!onTerms())return;
    var b=document.getElementById('abc-terms-body'),e=document.getElementById('abc-terms-edition');
    if(!b||b.getAttribute('data-edition')===got.edition)return;
    b.innerHTML=got.html;b.setAttribute('data-edition',got.edition);
    if(e)e.textContent=got.edition+' edition · in force from '+fmt(got.from);
  }catch(x){}}
  function ask(){if(asked||!onTerms())return;asked=true;
    try{fetch(C.api,{cache:'no-store'}).then(function(r){return r.ok?r.json():null;}).then(function(t){if(t&&t.edition&&t.html){got=t;apply();}}).catch(function(){});}catch(x){}}
  function tick(){ask();apply();}
  window.addEventListener('hashchange',tick,true);
  window.addEventListener('load',tick,true);
  setInterval(tick,1000);
  tick();
})();</script>`;
}

// ---- per-route page assembly ----------------------------------------------
function assemble(base, r, dcRootHtml) {
  let html = applyRouteHead(base, r);
  // Persist + floating-WhatsApp scripts go first inside <head> so they register
  // (on window) before the bundle swaps the document.
  html = html.replace(/<head[^>]*>/i, (m) => m + '\n' + persistScript() + '\n' + floatingContactScript() + '\n' + seasonalBannerScript() + '\n' + termsLiveScript());
  // Remove the splash thumbnail so no-JS crawlers/users see real content, not a
  // logo. The thumbnail div holds only an <svg> (no nested div), so match up to
  // its SINGLE closing </div>. (Matching "</div></div>" over-ran to a far-away
  // pair and devoured the 2 MB asset bundle — which broke every image.)
  html = html.replace(/<div id="__bundler_thumbnail">[\s\S]*?<\/div>/i, '');
  // Inject the pre-rendered content + (for non-home) a hash bootstrap, right
  // after <body>. Both are wiped on hydration; they exist for the first paint
  // and for crawlers that don't run the bundle.
  const boot = r.path === '/'
    ? ''
    : `<script>if(!location.hash)location.hash=${JSON.stringify(r.hash)};</script>\n`;
  const seoMarkup = `<div id="abc-prerender">${dcRootHtml}</div>`;
  html = html.replace(/<body([^>]*)>/i, (m) => `${m}\n${boot}${seoMarkup}`);
  return firstPaint(html);
}

// ---- first paint ----------------------------------------------------------
// The pre-rendered page used to draw inside the bundle's loading shell: body a
// centred flexbox in the system font, every margin zeroed, pictures blank. A
// second or two later the app arrived and redrew everything in the right fonts
// and layout (a layout shift of 0.46 on a phone, 1 Oct 2026). The first paint
// now uses the app's own CSS, its real fonts (two preloaded) and the real
// pictures, so the swap to the live app changes nothing the visitor can see.
// Fail-safe: with no CSS collected, or the shell's rules not found, the page is
// left as it was.
function firstPaint(html) {
  if (!FIRST_PAINT.css) return html;
  const shellReset = /\*\s*\{\s*margin:\s*0;\s*padding:\s*0;\s*box-sizing:\s*border-box;\s*\}/;
  const shellBody = /body\s*\{\s*background:\s*#faf9f5;\s*display:\s*flex;[^}]*\}/;
  const headEnd = html.search(/<\/head>/i);
  if (headEnd === -1) return html;
  let head = html.slice(0, headEnd);
  if (!shellReset.test(head) || !shellBody.test(head)) {
    console.warn('  first paint: loading-shell CSS not found — first paint left as it was');
    return html;
  }
  head = head.replace(shellReset, '').replace(shellBody, '');
  // The shell's "This page requires JavaScript to display" note is no longer
  // true: the pre-rendered page is complete without scripts.
  const noJsNote = /<div[^>]*>\s*This page requires JavaScript to display\.\s*<\/div>/i;
  head = head.replace(noJsNote, '');
  const rest = html.slice(headEnd).replace(noJsNote, '');
  const preloads = FIRST_PAINT.preloads.map((u) => `<link rel="preload" as="font" type="font/woff2" href="${u}" crossorigin>`).join('\n');
  const css = FIRST_PAINT.css
    + '\n#abc-prerender .abc-reveal{opacity:1!important;animation:none!important;transform:none!important}'
    // The shell's status pill: the page is already fully drawn.
    + '\n#__bundler_loading{display:none!important}';
  return head + `${preloads}\n<style id="abc-first-paint">${css.replace(/<\//g, '<\\/')}</style>\n` + rest;
}

// Lift the rendered content and rewrite in-page hash nav to real paths.
function cleanDcRoot(rawHtml) {
  let h = rawHtml;
  // #/x  ->  /x/   (home stays "/"). Keeps crawlers on real URLs; the live app
  // re-renders its own #/x nav after hydration for snappy client routing.
  h = h.replace(/href="#\/([a-z]*)"/gi, (m, seg) => `href="/${seg ? seg + '/' : ''}"`);
  // Drop dead blob: URLs from the capture (bundle assets are per-render blobs).
  h = h.replace(/blob:[^"')\s]+/g, '');
  // Defensive: self-host any wixstatic URL that reached the rendered markup.
  h = migrateImages(h);
  // The first picture is the one on screen: fetch it first. The rest wait
  // until the visitor scrolls near them. (The live app's own <img> tags are
  // already lazy; the capture carries that attribute, so normalise here.)
  let n = 0;
  h = h.replace(/<img\b([^>]*)>/g, (m, attrs) => {
    const a = attrs.replace(/\s(?:loading|decoding|fetchpriority)="[^"]*"/g, '');
    return n++ === 0 ? `<img fetchpriority="high" decoding="async"${a}>` : `<img loading="lazy" decoding="async"${a}>`;
  });
  return h;
}

// ---- main -----------------------------------------------------------------
async function main() {
  const srcIndex = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const seoHead = fs.readFileSync(path.join(ROOT, 'seo-head.html'), 'utf8');
  let base = migrateImages(injectSeoHead(srcIndex, seoHead));
  TERMS = await currentTerms();
  // Normalise the served host to the apex everywhere (the design bundle
  // hard-codes www in its own head/JSON-LD; the server 301s www → apex, so
  // canonical/og/schema must all point at the apex, including post-hydration).
  base = base.split('www.appleblossomcattery.com').join('appleblossomcattery.com');

  // (The 3- and 4-cat rates — £25 / £27 — are now correct in the design source itself.)

  // The girls' published ages, kept current by a scheduled task that bumps
  // these on each birthday and redeploys (the birthdays themselves are
  // deliberately NOT in this public repo). The design copy hard-codes the
  // ages; this stamp keeps them right even when the design export lags.
  const AGES = { phoebe: 8, pippa: 5 };
  if (/Phoebe \(\d+\) and Pippa \(\d+\)/.test(base)) {
    base = base.replace(/Phoebe \(\d+\) and Pippa \(\d+\)/g, `Phoebe (${AGES.phoebe}) and Pippa (${AGES.pippa})`);
  } else {
    console.warn('  ages: "Phoebe (n) and Pippa (n)" pattern not found in the bundle, ages not stamped');
  }

  // Pen dimensions + disease-control architecture (source: the licensing
  // schedule "ABC Pen Dimensions" for BOE028 — family 6.37m², double 4.58m²,
  // walk-in singles 2.60–3.52m²; plus full-length sneeze barriers in every pen
  // and the metre-wide two-door safety corridor). Audit benchmark: every
  // 9-10-scoring cattery publishes dimensions and disease-control design.
  const penCopy = [
    ['each with a warm sleeping area and room to stretch, climb and watch the world go by.',
     'each with a warm sleeping area and room to stretch, climb and watch the world go by. Each double gives its guests 4.58 m² across the sleeping cabin, exercise run and shelving, and our cosier walk-in singles range from 2.6 to 3.5 m². Three pairs of doubles can link through an airtight internal access hatch to form 9.16 m² two-pen suites — the roomiest accommodation we offer.'],
    ['or a mother cat and her kittens — so families can stay together.',
     'or a mother cat and her kittens — so families can stay together. At 6.37 m² apiece, they are the largest individual pens in the house.'],
    ['the national market leader in cattery building.<\\u002Fp>\\n          <\\u002Fdiv>',
     'the national market leader in cattery building.<\\u002Fp>\\n            <p style=\\"font-size:16.5px;line-height:1.75;color:#56565A;margin:14px 0 0\\">Every pen is separated from its neighbours by full-length sneeze barriers, and the pens themselves are constructed so cats can scent the fresh air whilst remaining secure indoors — with a metre-wide safety corridor running the length of the cattery.<\\u002Fp>\\n          <\\u002Fdiv>'],
    // Storm guards + outlook (Rhys, Aug 2026): drop-away external guards keep
    // the pens dry in bad weather and open the cattery to fresh air, scent and
    // sound on fine days — which, with the clear views, is what actually
    // serves a cat's welfare rather than roaming outside.
    ['— with a metre-wide safety corridor running the length of the cattery.<\\u002Fp>',
     '— with a metre-wide safety corridor running the length of the cattery.<\\u002Fp>\\n            <p style=\\"font-size:16.5px;line-height:1.75;color:#56565A;margin:14px 0 0\\">External storm guards keep the pens dry in wet weather — and on fine days we drop or remove them, filling the cattery with fresh air and the scents and sounds of the countryside while everything stays secure. Paired with every pen’s clear outlook, that means there is something to smell, hear and watch all day, at no risk to the cat.<\\u002Fp>'],
  ];
  for (const [from, to] of penCopy) {
    if (base.includes(from)) base = base.split(from).join(to);
    else console.warn('  pens: anchor missing, copy not injected: ' + from.slice(0, 50) + '…');
  }

  // De-AI pass (Sep 2026): the design copy carried a few stock phrases
  // ("rest assured", "state-of-the-art", "we understand that…") — swap them
  // for plainer wording without touching the voice. Same fail-safe pattern.
  const copyFixes = [
    ["ICC-trained staff and a qualified veterinary nurse — medication and special needs welcome",
     "ICC-trained staff, and a team member with veterinary nursing qualifications; medication and special needs welcome"],
    ["Charmaine, a qualified veterinary nurse with substantial clinical experience",
     "Charmaine, who holds veterinary nursing qualifications and has substantial clinical experience"],
    ["Please just ask — our team includes a qualified veterinary nurse.",
     "Please just ask; our team includes someone with veterinary nursing qualifications."],
    ["Happy guests, in their own words and whiskers",
     "Happy guests, in photos and kind words"],
    ["Rest assured your loved ones are in good hands",
     "Your cat will be in good hands"],
    ["and we understand that a cattery can only grow and be successful if it has happy customers who return to us and tell their friends how pleased they are",
     "and a cattery only grows one way: happy customers who come back, and tell their friends"],
    ["A state-of-the-art, purpose-built, climate-controlled environment",
     "A purpose-built, climate-controlled environment"],
  ];
  for (const [from, to] of copyFixes) {
    if (base.includes(from)) base = base.split(from).join(to);
    else console.warn('  copy: anchor missing, phrase not de-AIed: ' + from.slice(0, 50) + '…');
  }

  // Nearby dates for the enquirer (Sep 2026): when their own dates are full,
  // CatBooker's deeper checker also returns up to three nearby date ranges
  // that would work. The function passes them through as `alternatives`
  // (dates only — never pens, moves or reasons); the form stores them and the
  // "Not currently available" screen shows them. Three patches on the design
  // bundle, each fail-safe: if a re-export moves an anchor the site still
  // works, just without the nearby dates, and the build says so.
  const altPatches = [
    // The "no" screen (Rhys, 24 Sep 2026): a full diary is never "no space" —
    // the cattery is almost full and will review the diary and be in touch.
    ["Not currently available<\\u002Fh2>",
     "The cattery is almost full on those dates<\\u002Fh2>"],
    ["Those dates aren't currently free — we've received your details and will check the diary and get back to you as soon as we can. A confirmation is on its way to your inbox.<\\u002Fp>",
     "We are almost full between those dates, so we will review the diary carefully and contact you shortly. A confirmation is on its way to your inbox.<\\u002Fp>"],
    ["var finishServer = function (avail) { if (done) return; done = true; self.setState({ submitted: true, sending: false, result: avail });",
     "var finishServer = function (avail, alts) { if (done) return; done = true; self.setState({ submitted: true, sending: false, result: avail, alts: (alts && alts.length) ? alts : [] });"],
    ["finishServer(a === 'available' ? 'available' : (a === 'unavailable' ? 'unavailable' : 'unknown'));",
     "finishServer(a === 'available' ? 'available' : (a === 'unavailable' ? 'unavailable' : 'unknown'), data && data.alternatives);"],
    ["resMailto: this.state.result === 'mailto'",
     "resMailto: this.state.result === 'mailto', hasAlts: !!(this.state.alts && this.state.alts.length), altText: (this.state.alts || []).map(function (x) { return x.label; }).join(' \u00b7 ')"],
    ["review the diary carefully and contact you shortly. A confirmation is on its way to your inbox.<\\u002Fp>",
     "review the diary carefully and contact you shortly. A confirmation is on its way to your inbox.<\\u002Fp>\\n                  <sc-if value=\\\"{{hasAlts}}\\\" hint-placeholder-val=\\\"{{ false }}\\\"><p style=\\\"font-size:15.5px;line-height:1.65;color:#56565A;margin:0 auto 22px;max-width:390px\\\">We do, however, look to have space on these nearby dates: <strong style=\\\"color:#46474A\\\">{{altText}}<\\u002Fstrong>. If any of those would suit, just say so when we get in touch.<\\u002Fp><\\u002Fsc-if>"],
  ];
  for (const [from, to] of altPatches) {
    if (base.includes(from)) base = base.split(from).join(to);
    else console.warn('  nearby dates: anchor missing, enquirer will not see them: ' + from.slice(0, 60) + '…');
  }

  // The week rule on the enquiry form's dates (owner, 25 Sep 2026), the same
  // as CatBooker's own date fields: the departure box shows a week after the
  // arrival by default, a default departure follows the arrival when it moves,
  // and a departure the visitor chose stays while it still follows. A
  // departure on or before the arrival is moved to the day after, with a note
  // under the box (no `min` attribute: desktop Safari's popover misread it and
  // greyed the whole first week). Fail-safe like the
  // patches above: if a re-export moves an anchor, the form still works.
  const datePatches = [
    ["if (!this._h[k]) this._h[k] = (e) => {\\n      const v = e.target.value;\\n      this.setState(s => ({ form: { ...s.form, [k]: v }, errors: { ...s.errors, [k]: undefined } }));\\n    };", "if (!this._h[k]) this._h[k] = (e) => {\\n      const v = e.target.value;\\n      /* The week rule (CatBooker, 25 Sep 2026): the departure box shows a week after the arrival by default, and a default follows the arrival; a departure the visitor chose stays while it still follows. */\\n      var shift7 = function (iso) { var t = new Date(iso + 'T00:00:00Z'); if (isNaN(t.getTime())) return ''; t.setUTCDate(t.getUTCDate() + 7); return t.toISOString().slice(0, 10); };\\n      this.setState(s => {\\n        var form = { ...s.form, [k]: v }; var endChosen = !!s.endChosen;\\n        if (k === 'start' && v) { if (!(endChosen && form.end && form.end > v)) { form.end = shift7(v); endChosen = false; } }\\n        if (k === 'end') { endChosen = !!v; if (v && form.start && v <= form.start) { var t1 = new Date(form.start + 'T00:00:00Z'); t1.setUTCDate(t1.getUTCDate() + 1); form.end = t1.toISOString().slice(0, 10); return { form: form, endChosen: true, errors: { ...s.errors, end: 'The departure must be after the arrival, so it has been moved to the day after.' } }; } }\\n        return { form: form, endChosen: endChosen, errors: { ...s.errors, [k]: undefined } };\\n      });\\n    };"],
    ["resetForm = () => this.setState({ submitted: false, sending: false, result: null, errors: {},", "resetForm = () => this.setState({ submitted: false, sending: false, result: null, endChosen: false, errors: {},"],
  ];
  for (const [from, to] of datePatches) {
    if (base.includes(from)) base = base.split(from).join(to);
    else console.warn('  week rule: anchor missing, dates will not follow it: ' + from.slice(0, 60) + '…');
  }

  // Publish the animal boarding licence number where the site already mentions
  // the Vale of Glamorgan inspection (audit: the number reassures and is
  // expected in the sector). Held by Rhys & Laura Johns as individuals — there
  // is no company number, and their home address is deliberately not published.
  base = base.split('Vale of Glamorgan Animal Welfare team, and fully insured')
    .join('Vale of Glamorgan Animal Welfare team (Animal Boarding Licence no. BOE028), and fully insured');

  // Publish the full policies document (documents/apple-blossom-policies.pdf —
  // a stable URL; replace the file keeping the same name when a new edition is
  // issued). Linked from the Licensed & insured block, right after the licence
  // number — the natural transparency context. The PDF is image-based (a
  // designed document), so a PDF download is the right format, not HTML.
  base = base.split('BOE028), and fully insured.<\\u002Fp>')
    .join('BOE028), and fully insured. <a href=\\"/policies/\\" style=\\"color:#9B4880;font-weight:600\\">Read our full policies &amp; procedures</a>.<\\u002Fp>'
      // PIF membership badge (member no. 70099347, joined Aug 2026). On
      // renewal: drop the new badge over images/pif-member.webp via
      // PIF_Member_Logo_<year>.png and update the year in this alt text.
      + '<a href=\\"https://www.petfederation.co.uk\\" target=\\"_blank\\" rel=\\"noopener\\" style=\\"display:inline-block;margin-top:14px\\">'
      + '<img src=\\"/images/pif-member.webp\\" alt=\\"Pet Industry Federation — The Trade Association for Pet Businesses — 2026 Member\\" style=\\"width:220px;max-width:100%;height:auto;border-radius:10px;display:block\\"></a>');

  // Point the bundle's OWN favicon links at the real files. The design tool
  // inlines the icon as a data: URI, and because hydration replaces the whole
  // document those links are the ones the browser ends up honouring — so the
  // tab and address bar showed the bundle's plum tile while our published files
  // were ignored, and Google (which cannot fetch a data: URI for a search
  // result) fell back to its generic globe. Rewriting them here means one icon
  // everywhere: the blossom from the site's own header.
  {
    const iconLinks = /<link rel=\\"(icon|apple-touch-icon)\\"[^>]*?href=\\"data:image\/svg\+xml;base64,[A-Za-z0-9+/=]+\\">/g;
    const before = (base.match(iconLinks) || []).length;
    if (before > 0) {
      base = base.replace(iconLinks, (_m, rel) =>
        rel === 'icon'
          ? '<link rel=\\"icon\\" href=\\"/favicon.ico\\" sizes=\\"any\\"><link rel=\\"icon\\" type=\\"image/png\\" sizes=\\"192x192\\" href=\\"/icon-192.png\\">'
          : '<link rel=\\"apple-touch-icon\\" href=\\"/apple-touch-icon.png\\">');
      console.log(`  icons: ${before} inline data: URI favicon link(s) repointed at the published files`);
    } else {
      console.warn('  icons: no inline data: URI favicon links found — the bundle may now use real files (check the tab icon)');
    }
  }

  // NO motion CSS is injected into the design-tool pages, deliberately.
  //
  // A previous attempt added hover-lift, image zoom and a blanket
  // prefers-reduced-motion gate here. All three were wrong:
  //
  //   · The bundle ALREADY ships them, author-named and better tuned —
  //     [data-lift] (translateY(-5px) with a shadow) on 36 elements and
  //     [data-zoom] (img scale 1.07) on 25 of them on the gallery alone.
  //   · The bundle ALREADY honours reduced motion, in its own rule:
  //     @media (prefers-reduced-motion:reduce){ .abc-reveal.abc-in{animation:
  //     abcFadeOnly ...} [data-lift]:hover{transform:none!important} ... }
  //   · Worst of all, a blanket `animation-name:none!important` under reduce
  //     BLANKS THE SITE. Every .abc-reveal starts at opacity:0 and is carried
  //     to visible by its abcUp/abcFadeOnly animation; kill the animation and
  //     the content never appears. Measured on the live page: computed opacity
  //     went 1 → 0 across 28 elements — for precisely the visitors the gate was
  //     meant to protect.
  //
  // If motion is ever wanted on these pages, add it with data-lift/data-zoom in
  // the design tool, not with CSS injected from here.

  // Link the service-area pages from the address block, so they are reachable
  // from the site itself and not only from the sitemap — an unlinked landing
  // page carries almost no weight. The anchor is the visible address; it also
  // appears on the contact card, and links are welcome in both places.
  {
    const addr = 'Cowbridge Road, Talygarn,<br>Pontyclun, CF72 9JU';
    const hits = base.split(addr).length - 1;
    if (hits > 0) {
      const links = AREAS.map((a) => `<a href=\\"/${a.slug}/\\" style=\\"color:#9B4880\\">${a.name}</a>`).join(' · ');
      base = base.split(addr).join(addr +
        '<div style=\\"margin-top:10px;font-size:13px;line-height:1.7;color:#7C7D81\\">Cat boarding for ' + links + '<\\u002Fdiv>');
      console.log(`  areas: footer links injected at ${hits} address block(s)`);
    } else {
      console.warn('  areas: address anchor not found — area pages left unlinked from the app');
    }
  }

  // Vaccination wall chart: a highlighted download card on the Vaccinations &
  // Health page, injected right after "Cats cannot be accepted without proof
  // of vaccination." — the exact chart the front desk checks cards against
  // (documents/apple-blossom-vaccination-chart.pdf; replace the file keeping
  // the same name when the chart is next reviewed).
  base = base.split('Cats cannot be accepted without proof of vaccination.<\\u002Fstrong><\\u002Fp>')
    .join('Cats cannot be accepted without proof of vaccination.<\\u002Fstrong><\\u002Fp>'
      + '<div style=\\"background:#FBEEF4;border:1px solid #F0D8E4;border-radius:16px;padding:16px 18px;margin-top:14px\\">'
      + '<p style=\\"margin:0 0 6px;font-weight:700;color:#7C3A66;font-family:Quicksand,sans-serif;font-size:16px\\">Which vaccines count?<\\u002Fp>'
      + '<p style=\\"margin:0;font-size:15px;line-height:1.65;color:#56565A\\">Our vaccination chart lists every product we accept, what each one covers, and the dates we check, the same chart our team uses when they check your cat\\u2019s card. If your vet uses something not on it, just ask; we\\u2019ll confirm it with them. <a href=\\"/documents/apple-blossom-vaccination-chart.pdf\\" target=\\"_blank\\" rel=\\"noopener\\" style=\\"color:#9B4880;font-weight:700\\">Download the vaccination chart (PDF)<\\u002Fa>.<\\u002Fp><\\u002Fdiv>');

  // Spell out the updates owners get — photos, videos and a FaceTime call on
  // request (their most-praised habit in reviews; the site under-mentioned it).
  // Present-continuous ending: these are live updates DURING the trip, unlike
  // the original past-tense line which only fitted the departure report.
  base = base.split('and photos during their stay, so you know how your cat got on while you were away.')
    .join('photos and videos during their stay, and a FaceTime call with your cat on request, so you know how your cat is getting on during your trip.');

  // Surface the review count in the headline rating stat (audit/eval: show
  // "4.9★ from N reviews"). Both stats take the count from FACTS, the same
  // figure as the aggregateRating schema, so they cannot drift apart.
  base = base.split('>Google &amp; Facebook reviews<').join(`>from ${FACTS.reviews} Google reviews<`);
  base = base.split('>average across 69 Google reviews<').join(`>average across ${FACTS.reviews} Google reviews<`);

  // Payment: cash or bank transfer on collection (owner, 20 Oct 2026). Bank
  // details are given on request only, so transfers stay a checkout-day
  // option rather than something paid ahead and chased in the bank account.
  // Same wording as the T&Cs PDFs and CatBooker's invoices. Each swap warns
  // if the bundle text has moved, so a missed one is visible in the build log.
  // Terms page: the edition in force (terms.js), word for word as its PDF,
  // with that PDF as the download. The section and edition line get ids so the
  // browser can swap in a newer edition on its first day (termsLiveScript).
  {
    const enc = (h) => JSON.stringify(h).slice(1, -1).replace(/<\//g, '<\\u002F');
    const h1 = 'Terms &amp; Conditions of Boarding<\\u002Fh1>';
    const edLine = '<p style=\\"font-size:15px;color:#7C7D81;margin:0\\">2026 edition<\\u002Fp>';
    const open = '<section style=\\"max-width:860px;margin:0 auto;padding:52px 24px 72px\\">';
    const at = base.indexOf(h1);
    const e0 = base.indexOf(edLine, at);
    const s0 = base.indexOf(open, at);
    const s1 = s0 < 0 ? -1 : base.indexOf('<\\u002Fsection>', s0);
    if (at < 0 || e0 < 0 || e0 > s0 || s0 < 0 || s1 < 0) throw new Error('prerender: Terms page markup not found — the terms text and download would be out of date');
    const edition = enc(`<p id="abc-terms-edition" style="font-size:15px;color:#7C7D81;margin:0">${TERMS.edition} edition · in force from ${longDate(TERMS.from)}</p>`
      + `<p style="font-size:14px;color:#7C7D81;margin:8px 0 0"><a href="/documents/terms.pdf" target="_blank" rel="noopener" style="color:#9B4880;font-weight:600">Download the terms (PDF)</a></p>`);
    const body = enc(`<section id="abc-terms-body" data-edition="${TERMS.edition}" style="max-width:860px;margin:0 auto;padding:52px 24px 72px">\n${TERMS.html}\n`);
    base = base.slice(0, e0) + edition + base.slice(e0 + edLine.length, s0) + body + base.slice(s1);
    console.log(`  terms: page set to the ${TERMS.edition} edition`);
  }


  for (const [from, to] of [
    ['>Cash only; we have no card facility at present.<', '>Cash on collection, or bank transfer on request. We have no card facility at present.<'],
    // We do not post photos of the guests every day (owner, 25 Oct 2026): saying so would mislead.
    [', updated with daily photos of our guests.<', ', where we share photos of some of our guests.<'],
    ['\\"paymentAccepted\\": \\"Cash\\"', '\\"paymentAccepted\\": \\"Cash, Bank transfer\\"'],
  ]) {
    if (base.includes(from)) base = base.split(from).join(to);
    else console.warn(`  payment: "${from.slice(0, 40)}…" not found (left as-is)`);
  }

  // One set of facts across the design pages, matching the Terms (owner,
  // 29 Nov 2026). Hours: open 10am–4pm, seven days, by appointment, with
  // drop-off 1pm–4pm and collection 10am–12 noon inside that. Pick-up and
  // drop-off: £15 each way within 20 miles, then 85p for each mile beyond 20, each
  // way (owner, 14 Dec 2026: the 85p is on the excess miles only, so 30 miles is
  // £15 + 10 x 85p = £23.50; the FAQ and pick-up page said 85p a mile with a £15
  // minimum). Vaccinations:
  // the first-course rule, which the FAQ and Vaccinations page left out.
  {
    const card = (big, small) => `>${big}<\\u002Fdiv><div style=\\"font-size:14px;color:#56565A;margin-top:8px\\">${small}<`;
    let n = 0;
    const swaps = [
      ['>Normally 10am – 4pm<', '>Open 10am – 4pm<'],
      ['>Seven days a week, by prior arrangement<', '>Seven days a week, by appointment<'],
      ['>We try to keep drop-offs to the afternoon, so we can settle new guests in gently.<',
        '>Between 1pm and 4pm, so we can settle new guests in gently.<'],
      ['>We try to keep collections to the morning, so we can clean thoroughly between guests.<',
        '>Between 10am and 12 noon, so we can clean thoroughly between guests.<'],
      ['>By appointment, normally 10am–4pm. We try to keep drop-offs to the afternoon and collections to the morning, so we can clean thoroughly between guests.<',
        '>By appointment, seven days a week: drop-off between 1pm and 4pm, collection between 10am and 12 noon, so we can clean thoroughly between guests.<'],
      ['>Drop-off and collection by appointment, normally 10am–4pm. Please call ahead so we can show you around properly.<',
        '>Open 10am–4pm, seven days a week, by appointment: drop-off 1pm–4pm, collection 10am–12 noon. Please call ahead so we can show you around properly.<'],
      ['>By appointment, normally 10am–4pm, seven days a week. We prefer afternoon drop-offs and morning collections, so we can settle new guests gently and clean thoroughly between stays.<',
        '>Open 10am–4pm, seven days a week, by appointment. Drop-off is between 1pm and 4pm and collection between 10am and 12 noon, so we can settle new guests in the afternoon and clean between guests in the morning.<'],
      [">Yes — a local pick-up and drop-off service at £0.85 per mile (minimum £15 each way), calculated from the cattery. Handy if you're heading straight to the airport.<",
        ">Yes: a local pick-up and drop-off service at £15 each way within 20 miles of the cattery, then 85p for each mile beyond 20, each way. Handy if you're heading straight to the airport.<"],
      ['£15 each way within 20 miles, then 85p per mile.', '£15 each way within 20 miles, then 85p for each mile beyond 20.'],
      [card('85p', 'per mile, each way'), card('£15', 'each way, within 20 miles')],
      [card('£15', 'minimum charge, each way'), card('85p', 'for each mile beyond 20, each way')],
      ['>Cats must be vaccinated against cat flu and feline enteritis, given at least 14 days before boarding. Please bring an up-to-date vaccination certificate on arrival — we\'ll keep it safely on file for the stay.<',
        '>Cats must be vaccinated against cat flu and feline enteritis: a booster at least 14 days before arrival, or the second injection of a first course at least 4 weeks before. Please bring an up-to-date vaccination certificate on arrival; we photograph it into your cat\'s record and hand it straight back.<'],
      ['with vaccinations administered at least 14 days prior to boarding. <strong',
        'with a booster given at least 14 days before arrival, or the second injection of a first course at least 4 weeks before. <strong'],
      // Second pass (owner, 22 Dec 2026: "check the website for consistency").
      // The vaccination card is photographed and handed back (Terms 5.1, SOP 02
      // step 2.2), not kept for the stay; medication is £2, or £4 for inhalers
      // and injections, by type and not by frequency (Terms, SOP 12 step 5.3);
      // and we do have single pens (Boarding page), so "all our pens are large
      // double or family pens" was wrong.
      [">An up-to-date vaccination certificate must be produced on arrival and will be retained by us for the duration of your cat's stay.<",
        ">An up-to-date vaccination certificate must be produced on arrival. We photograph it into your cat's record and hand it straight back.<"],
      ['for a modest charge of £2 to £4 per cat per day, depending on the type of medication and the frequency of administration.<',
        'for a modest charge of £2 per cat per day, or £4 per cat per day for inhalers and injections.<'],
      ['including injections such as insulin, at £2–£4 per cat per day. Please',
        'including injections such as insulin, at £2 per cat per day, or £4 for inhalers and injections. Please'],
      ['All our pens are large double or family pens designed around what cats actually want.<',
        'Our pens, whether single, double or family, are all designed around what cats actually want.<'],
      // Privacy page: the same notice as the Policies manual (the master). The
      // ICO fax line is long dead and registration@ is its fee-paying address,
      // not where a complaint goes.
      ['>If you wish to raise a complaint about how we have handled your information, you have the right to lodge a complaint with the supervisory authority:<',
        '>If you wish to raise a complaint about how we have handled your personal data, please contact us first so we can put it right. You also have the right to complain to the supervisory authority:<'],
      // Owner, 22 Dec 2026: there is no manual record card and no register to
      // sign; every record is in CatBooker (Policies 2026.3 says the same).
      ['telephone, and personal site visit \u2014 where you sign the register acknowledging the information is correct.<',
        'telephone, and in person at the cattery, where we check your details with you when you book in.<'],
      ['>Your personal data is transposed onto a manual record card and held electronically in our computer system. ',
        '>Your personal data is held electronically in CatBooker, our booking system; we do not keep manual record cards. '],
      // Owner, 22 Dec 2026: the Fees page carries every price in the Terms. It
      // left out the two-pen suites (Terms 2.3), the date-change fee (2.7) and
      // worming (5.2), while the area pages send people to it for "the full prices".
      ['no extra charges for bedding, food or heating. Administration of medication',
        'no extra charges for bedding, food or heating. Our interconnected two-pen suites are £60 per day. Administration of medication'],
      ['7 days or fewer, or non-arrival: 100% (including arrival and departure days).<',
        '7 days or fewer, or non-arrival: 100% (including arrival and departure days). A change of dates made more than 14 days before arrival may carry a £5 administration fee.<'],
      ['customers agree that we may apply flea treatment to contain the outbreak.<',
        'customers agree that we may apply flea treatment to contain the outbreak. Worming, if it is needed, is £10.<'],
      ['Tel: 0303 123 1113 · Fax: 01625 524 510<br>Email: <a href=\\"mailto:registration@ico.org.uk\\" style=\\"font-weight:600\\">registration@ico.org.uk<\\u002Fa> · Web: <a',
        'Tel: 0303 123 1113 · Web: <a'],
      [`<div>\\n            <h2 style=\\"font-family:'Quicksand',sans-serif;font-weight:700;font-size:19px;color:#46474A;margin:0 0 10px\\">Lodging a complaint<`,
        `<div>\\n            <h2 style=\\"font-family:'Quicksand',sans-serif;font-weight:700;font-size:19px;color:#46474A;margin:0 0 10px\\">Photographs<\\u002Fh2>\\n            <p style=\\"margin:0;font-size:15px;line-height:1.65;color:#56565A\\">We may take photographs of cats for social media or promotional purposes. If you would prefer we did not photograph your cat, please tell us at booking or at check-in and we will note it on your record.<\\u002Fp>\\n          <\\u002Fdiv>\\n          <div>\\n            <h2 style=\\"font-family:'Quicksand',sans-serif;font-weight:700;font-size:19px;color:#46474A;margin:0 0 10px\\">Lodging a complaint<`],
    ];
    for (const [from, to] of swaps) {
      if (base.includes(from)) { base = base.split(from).join(to); n++; }
      else console.warn(`  facts: "${from.slice(0, 50)}…" not found (left as-is)`);
    }
    console.log(`  facts: ${n}/${swaps.length} hours, transport, vaccination, medication, fees and privacy rewrites applied`);
  }

  // Lift Fees and FAQ into the top navigation and out of the Services dropdown.
  // Injected links match the sibling styling AND the active-state underline
  // (an sc-if on {{isFees}}/{{isFaq}}, which the bundle already computes), so
  // they highlight in plum on their own page like every other top-level link.
  // Fail-safe on the insertion anchor; the dropdown removal is a no-op if the
  // items aren't found.
  const navAnchor = '<a href=\\"#/testimonials\\" style=\\"position:relative;font-weight:600;font-size:15px;color:#46474A;padding:4px 0\\"';
  const navSty = 'style=\\"position:relative;font-weight:600;font-size:15px;color:#46474A;padding:4px 0\\" style-hover=\\"color:#9B4880\\"';
  const uline = (v) => `<sc-if value=\\"{{${v}}}\\"><span style=\\"position:absolute;left:0;right:0;bottom:-5px;height:2px;background:#9B4880;border-radius:2px\\"></span></sc-if>`;
  if (base.split(navAnchor).length === 2) {
    base = base.replace(navAnchor, `<a href=\\"#/fees\\" ${navSty}>Fees${uline('isFees')}</a><a href=\\"#/faq\\" ${navSty}>FAQ${uline('isFaq')}</a>${navAnchor}`);
    console.log('  nav: added Fees + FAQ as top-level links (with active underline)');
  } else {
    console.warn('  nav: Testimonials anchor not unique — left nav unchanged (design bundle may have changed)');
  }
  // Remove Fees + FAQ from the Services dropdown now that they are top-level.
  const dropItem = (href, label) => `<a href=\\"${href}\\" style=\\"display:block;padding:11px 14px;border-radius:11px;font-weight:600;font-size:14.5px;color:#46474A\\" style-hover=\\"background:#FBEEF4;color:#9B4880\\">${label}<\\u002Fa>`;
  for (const [href, label] of [['#/fees', 'Fees'], ['#/faq', 'FAQ']]) {
    const item = dropItem(href, label);
    if (base.includes(item)) base = base.split(item).join('');
    else console.warn(`  nav: Services dropdown item "${label}" not found (left as-is)`);
  }
  // Drop fees/faq from the "Services active" set too, so the Services button no
  // longer underlines on those pages (they highlight themselves now).
  base = base.split("['boarding','pickup','fees','hours','vaccinations','why','faq']")
    .join("['boarding','pickup','hours','vaccinations','why']");

  // Testimonials page: the "read every review on our live listings" section only
  // linked Facebook. Add a matching Google reviews card (star icon, same plum
  // style) before it, linking to the Google business listing. Fail-safe on the
  // Facebook card anchor.
  const fbCardAnchor = '<a href=\\"https://www.facebook.com/appleblossomcattery/reviews\\"';
  const googleCard =
    '<a href=\\"https://g.page/r/CfJm8Hnbu3CYEBE\\" target=\\"_blank\\" rel=\\"noopener\\" ' +
    'style=\\"display:flex;align-items:center;gap:14px;background:#fff;border:1px solid #ECE0E7;border-radius:18px;padding:20px 22px\\" ' +
    'style-hover=\\"border-color:#9B4880;transform:translateY(-3px)\\">' +
    '<span style=\\"flex:none;width:44px;height:44px;border-radius:12px;background:#FBEEF4;color:#9B4880;display:inline-flex;align-items:center;justify-content:center\\">' +
    '<svg width=\\"22\\" height=\\"22\\" sc-camel-view-box=\\"0 0 24 24\\" fill=\\"currentColor\\"><path d=\\"M12 2l2.9 6.3 6.9.7-5.1 4.6 1.4 6.8L12 17.8 5.9 20.4l1.4-6.8L2.2 9l6.9-.7z\\"></path></svg></span>' +
    '<div><div style=\\"font-family:\'Quicksand\',sans-serif;font-weight:700;font-size:15px;color:#46474A\\">Google</div>' +
    '<div style=\\"font-size:13px;color:#7C7D81\\">Read our reviews</div></div></a>\\n            ';
  if (base.split(fbCardAnchor).length === 2) {
    base = base.replace(fbCardAnchor, googleCard + fbCardAnchor);
    console.log('  reviews: added Google reviews card on Testimonials');
  } else {
    console.warn('  reviews: Facebook card anchor not unique — skipped Google card');
  }

  // Homepage feature strip: add a "Photos, videos & FaceTime" card (the
  // most-praised habit in reviews deserves front-page billing). Inserted before
  // the closing "Loved like our own" card, styled identically to its siblings
  // (video-camera icon, same tile/heading/body styles). The strip's auto-fit
  // minimum drops 230px → 190px so five cards still sit across on desktop.
  const lovedH4 = '>Loved like our own<';
  const cardOpen = '<div style=\\"background:#fff;border:1px solid #ECE0E7;border-radius:18px;padding:24px 22px\\">';
  const updatesCard =
    cardOpen +
    '<span style=\\"width:46px;height:46px;border-radius:13px;background:#FBEEF4;color:#9B4880;display:inline-flex;align-items:center;justify-content:center;margin-bottom:14px\\">' +
    '<svg width=\\"24\\" height=\\"24\\" sc-camel-view-box=\\"0 0 24 24\\" fill=\\"none\\" stroke=\\"currentColor\\" stroke-width=\\"1.7\\" stroke-linecap=\\"round\\" stroke-linejoin=\\"round\\"><polygon points=\\"23 7 16 12 23 17 23 7\\"></polygon><rect x=\\"1\\" y=\\"5\\" width=\\"15\\" height=\\"14\\" rx=\\"2\\" ry=\\"2\\"></rect></svg></span>' +
    '<h4 style=\\"font-weight:800;font-size:16px;color:#46474A;margin:0 0 6px\\">Photos, videos &amp; FaceTime</h4>' +
    '<p style=\\"margin:0;font-size:14.5px;line-height:1.6;color:#7C7D81\\">Photo and video updates during their stay — and a FaceTime call with your cat on request.</p>' +
    '</div>\\n          ';
  const h4Idx = base.indexOf(lovedH4);
  const insertAt = h4Idx > -1 ? base.lastIndexOf(cardOpen, h4Idx) : -1;
  if (insertAt > -1) {
    base = base.slice(0, insertAt) + updatesCard + base.slice(insertAt);
    console.log('  home: added "Photos, videos & FaceTime" feature card');
    base = base.split('minmax(230px,1fr));gap:16px\\" class=\\"abc-4col\\"')
      .join('minmax(190px,1fr));gap:16px\\" class=\\"abc-4col\\"');
  } else {
    console.warn('  home: feature-strip anchor not found — skipped updates card');
  }

  // Address in the hero (owner request, Nov 2026): the full address and
  // postcode were only visible in "Get in touch" at the foot of the page.
  // Add a tappable directions link under the hero CTAs, above the stat strip,
  // so the address is prominent on first paint and is also a homepage NAP
  // signal for local search. Uses the maps URL already published in the
  // LocalBusiness schema (hasMap).
  const heroCtaEnd = 'Take a look around<\\u002Fa>\\n            <\\u002Fdiv>';
  const heroAddress =
    '\\n            <a href=\\"https://www.google.com/maps/dir/?api=1&amp;destination=51.505458,-3.409968\\" target=\\"_blank\\" rel=\\"noopener\\" style=\\"display:inline-flex;align-items:flex-start;gap:8px;margin-top:16px;font-size:15px;font-weight:600;line-height:1.5;color:#46474A;text-decoration:none\\" style-hover=\\"color:#9B4880\\">'
    + '<svg width=\\"17\\" height=\\"17\\" sc-camel-view-box=\\"0 0 24 24\\" fill=\\"none\\" stroke=\\"#9B4880\\" stroke-width=\\"2\\" stroke-linecap=\\"round\\" stroke-linejoin=\\"round\\" style=\\"flex-shrink:0;margin-top:3px\\"><path d=\\"M20 10c0 6-8 12-8 12s-8-6-8-12a8 8 0 0 1 16 0Z\\"><\\u002Fpath><circle cx=\\"12\\" cy=\\"10\\" r=\\"3\\"><\\u002Fcircle><\\u002Fsvg>'
    + 'Cowbridge Road, Talygarn, Pontyclun CF72 9JU<\\u002Fa>';
  if (base.includes(heroCtaEnd)) {
    base = base.split(heroCtaEnd).join(heroCtaEnd + heroAddress);
    console.log('  home: address + postcode added to the hero (links to directions)');
  } else {
    console.warn('  home: hero CTA anchor not found — address line not added');
  }

  // Fresh dist; self-host the migrated images, build the folder-driven gallery
  // (resizes gallery/ photos into dist/ and swaps them into the bundle), then
  // write the base bundle so the render server can serve it locally.
  rmrf(DIST);
  fs.mkdirSync(DIST, { recursive: true });
  copyDir('images');
  // Favicons at the conventional root names. Crawlers and browsers ask for
  // /favicon.ico directly when the <head> carries no icon link — which is what
  // happens here after hydration replaces the document — so the file must exist
  // at the root, not only be referenced from seo-head.html.
  copyIfExists('favicon.ico');
  copyIfExists('apple-touch-icon.png');
  copyIfExists('icon-512.png');
  copyIfExists('icon-192.png');
  // Publish only the PDF from documents/ — the .docx is the private working
  // master (it feeds the generated /policies/ page, but is not itself served).
  fs.mkdirSync(path.join(DIST, 'documents'), { recursive: true });
  copyIfExists('documents/apple-blossom-policies.pdf', 'documents/apple-blossom-policies.pdf');
  // The vaccination wall chart — the exact acceptance list the front desk uses,
  // published for owners and linked from the Vaccinations & Health page.
  copyIfExists('documents/apple-blossom-vaccination-chart.pdf', 'documents/apple-blossom-vaccination-chart.pdf');
  // The T&Cs PDF is not a file here: /documents/terms.pdf is proxied to
  // CatBooker, which serves the edition in force (see writeRedirects, terms.js).
  await buildPoliciesPage();
  buildAreaPages();
  base = await buildGallery(base);
  base = stripEmDashes(base);
  base = await externalizeBundle(base);
  fs.writeFileSync(path.join(DIST, 'index.html'), base);

  const server = http.createServer((req, res) => {
    const url = (req.url || '/').split('?')[0].split('#')[0];
    const file = url === '/' ? '/index.html' : url;
    fs.readFile(path.join(DIST, file), (err, buf) => {
      if (err) { res.statusCode = 404; res.end('not found'); return; }
      res.end(buf);
    });
  }).listen(PORT);

  const browser = await puppeteer.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  });
  const page = await browser.newPage();
  // Don't fetch remote images while rendering — we only need text + structure,
  // and the wixstatic hits slow every route down. Abort them.
  await page.setRequestInterception(true);
  page.on('request', (req) => {
    if (req.resourceType() === 'image') req.abort().catch(() => {});
    else req.continue().catch(() => {});
  });
  await page.goto(`http://localhost:${PORT}/`, { waitUntil: 'networkidle0', timeout: 90000 });

  const heading = () => page.evaluate(() => {
    const el = document.getElementById('dc-root');
    return (el && el.querySelector('h1,h2')?.innerText.trim()) || '';
  });

  const captured = {};
  let prevHeading = await heading(); // home renders on first load
  for (const r of ROUTES) {
    await page.evaluate((h) => { location.hash = h; }, r.hash);
    // Wait until the route has actually (re)rendered: the #dc-root heading must
    // change from the previous route's, so we never capture stale content if a
    // route renders slowly. (The home route's heading is already showing.)
    if (r.hash !== '#/') {
      await page.waitForFunction(
        (prev) => {
          const el = document.getElementById('dc-root');
          const h = el && el.querySelector('h1,h2')?.innerText.trim();
          return h && h !== prev && el.innerText.trim().length > 40;
        },
        { timeout: 20000 }, prevHeading,
      ).catch(() => {});
    }
    await new Promise((res) => setTimeout(res, 300));
    const dc = await page.evaluate(() => {
      const el = document.getElementById('dc-root');
      return el ? el.outerHTML : '';
    });
    captured[r.hash] = cleanDcRoot(dc);
    prevHeading = await heading();
    console.log(`  rendered ${r.hash.padEnd(16)} ${(captured[r.hash].length / 1024).toFixed(0)} KB  “${prevHeading.slice(0, 32)}”`);
  }

  await browser.close();
  server.close();

  // Assemble + write every route (home last — it overwrites the served base).
  for (const r of ROUTES) {
    const dc = captured[r.hash] || '';
    if (!dc) { console.warn(`  WARNING: no content captured for ${r.hash}`); }
    writePage(r.path, assemble(base, r, dc));
  }

  writeSitemap();
  write404();
  writeRedirects();
  copyIfExists('robots.txt');
  checkImages(captured);

  console.log(`prerender: wrote ${ROUTES.length} routes + sitemap.xml to dist/`);
}

// ---- image check ----------------------------------------------------------
// Every /images/<id> the rendered pages reference must exist in dist/images/.
// Warns (doesn't fail the build) if a photo was added in the design tool but
// its file isn't in the committed images/ folder yet — download it into
// images/ and commit, or it will 404.
function checkImages(captured) {
  const referenced = new Set();
  for (const dc of Object.values(captured)) {
    for (const m of String(dc).matchAll(/\/images\/([^"'`\\ )>]+)/g)) referenced.add(m[1]);
  }
  const missing = [...referenced].filter((f) => !fs.existsSync(path.join(DIST, 'images', f)));
  if (missing.length) {
    console.warn(`  WARNING: ${missing.length} referenced image(s) not in images/ (will 404 — download + commit them):`);
    missing.forEach((f) => console.warn('    /images/' + f));
  } else {
    console.log(`  images: ${referenced.size} referenced, all present in dist/images/`);
  }
}

// ---- sitemap + redirects --------------------------------------------------
function writeSitemap() {
  const today = new Date().toISOString().slice(0, 10);
  const urls = ROUTES.map((r) => {
    const priority = r.path === '/' ? '1.0' : r.path === '/contact/' ? '0.9' : '0.7';
    return `  <url>\n    <loc>${escXml(canonicalFor(r))}</loc>\n    <lastmod>${today}</lastmod>\n    <changefreq>monthly</changefreq>\n    <priority>${priority}</priority>\n  </url>`;
  }).join('\n');
  // /policies/ is a generated standalone page (not an app route in ROUTES).
  const policies = `  <url>\n    <loc>${escXml(BASE_URL + '/policies/')}</loc>\n    <lastmod>${today}</lastmod>\n    <changefreq>monthly</changefreq>\n    <priority>0.6</priority>\n  </url>`;
  // Service-area pages (areas.js) — also generated, also outside ROUTES. High
  // priority: these are the pages meant to win "cattery <town>" searches.
  const areas = AREAS.map((a) =>
    `  <url>\n    <loc>${escXml(BASE_URL + '/' + a.slug + '/')}</loc>\n    <lastmod>${today}</lastmod>\n    <changefreq>monthly</changefreq>\n    <priority>0.8</priority>\n  </url>`
  ).join('\n');
  const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<!-- Generated by prerender.js — one <url> per pre-rendered route. -->\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n${policies}\n${areas}\n</urlset>\n`;
  fs.writeFileSync(path.join(DIST, 'sitemap.xml'), xml);
}

function writeRedirects() {
  // Legacy Wix URLs + no-slash conveniences → the new real paths. The SPA
  // fallback stays LAST so any unmatched path still loads the app (which then
  // hash-routes), and old shared /#/x deep links keep working client-side.
  const lines = [
    '# Apple Blossom Cattery — Netlify redirects (generated by prerender.js).',
    '# Legacy Wix URLs → the matching pre-rendered page (recover indexing authority).',
    '/contact              /contact/           301',
    '/testimonials         /testimonials/      301',
    '/photo-gallery        /gallery/           301',
    '/privacy-notice       /privacy/           301',
    '/about-4              /about/             301',
    '/copy-of-contact      /fees/              301',
    '/copy-of-boarding-1   /boarding/          301',
    '/copy-of-boarding     /hours/             301',
    '# Catch any other stray Wix "copy-of-…" duplicate so none linger as 200s.',
    '/copy-of-*            /                   301',
    '',
    '# No-slash / alternative spellings → canonical trailing-slash path.',
    '/about                /about/             301',
    '/boarding             /boarding/          301',
    '/pickup               /pickup/            301',
    '/fees                 /fees/              301',
    '/hours                /hours/             301',
    '/opening-hours        /hours/             301',
    '/vaccinations         /vaccinations/      301',
    '/why                  /why/               301',
    '/faq                  /faq/               301',
    '/gallery              /gallery/           301',
    '/terms                /terms/             301',
    '/privacy              /privacy/           301',
    '/policies             /policies/          301',
    '# The T&Cs PDF in force today, served by CatBooker (terms.js). The old',
    '# per-edition files are gone; their links land on the current terms.',
    `/documents/terms.pdf  ${TERMS_PDF}  200`,
    '/documents/apple-blossom-terms-2026.pdf  /documents/terms.pdf  301',
    '/documents/apple-blossom-terms-2027.pdf  /terms/  301',
    '',
    '# Service-area pages (areas.js): no-slash → canonical trailing-slash path.',
    // NB explicit separators, not padEnd alone: these slugs are longer than the
    // column widths used above, and padEnd adds nothing once the string already
    // exceeds the width — which silently glued source, destination and status
    // into one unparseable token.
    ...AREAS.map((a) => `/${a.slug}`.padEnd(26) + '  ' + `/${a.slug}/`.padEnd(26) + '  301'),
    '',
    '# Anything else is genuinely missing: serve a real 404 (no soft-404 — a',
    '# missing upload must FAIL detectably, not silently show the homepage).',
    '# Old hash deep-links (/#/fees) are unaffected: the hash never reaches the',
    '# server, so they resolve against / like always.',
    '/*                    /404.html           404',
    '',
  ];
  fs.writeFileSync(path.join(DIST, '_redirects'), lines.join('\n'));
}

// ---- 404 page --------------------------------------------------------------
// A small, self-contained branded page. Served with a real 404 status by the
// catch-all redirect, so broken links and missing files are detectable.
function write404() {
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Page not found - Apple Blossom Cattery</title>
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Dancing+Script:wght@700&family=Quicksand:wght@500;600;700&display=swap" rel="stylesheet">
<style>
  * { margin:0; padding:0; box-sizing:border-box; }
  body { min-height:100vh; display:flex; align-items:center; justify-content:center; background:#F5F1EC; font-family:'Quicksand',sans-serif; color:#46474A; padding:24px; }
  .card { max-width:520px; text-align:center; }
  .blossom { margin-bottom:18px; }
  h1 { font-family:'Dancing Script',cursive; font-weight:700; font-size:44px; color:#7C3A66; margin-bottom:10px; }
  p { font-size:16px; line-height:1.6; color:#56565A; margin-bottom:24px; }
  a.btn { display:inline-block; background:#9B4880; color:#fff; font-weight:700; font-size:15px; padding:13px 26px; border-radius:999px; text-decoration:none; box-shadow:0 8px 18px rgba(124,58,102,.24); }
  a.plain { display:inline-block; margin-left:14px; color:#9B4880; font-weight:600; font-size:15px; text-decoration:none; padding:13px 4px; }
</style>
</head>
<body>
<div class="card">
  <svg class="blossom" width="56" height="56" viewBox="0 0 400 400" role="img" aria-label="Apple Blossom Cattery">
    <g transform="translate(200,196)">
      <circle cx="0" cy="-48" r="35" fill="#E89BC0"/><circle cx="46" cy="-15" r="35" fill="#CE6D9E"/>
      <circle cx="28" cy="39" r="35" fill="#C58AB0"/><circle cx="-28" cy="39" r="35" fill="#E89BC0"/>
      <circle cx="-46" cy="-15" r="35" fill="#F3C4DA"/><circle cx="0" cy="-4" r="21" fill="#9B4880"/>
    </g>
  </svg>
  <h1>We can't find that page</h1>
  <p>The page or file you're after isn't here; the link may be old, or things may have moved around.</p>
  <a class="btn" href="/">Back to the cattery</a><a class="plain" href="/contact/">Contact us</a>
</div>
</body>
</html>
`;
  fs.writeFileSync(path.join(DIST, '404.html'), html);
}

// ---- policies page ---------------------------------------------------------
// The published policies PDF is a designed, image-based export with no text
// layer, so search engines and screen readers get nothing from it. The
// canonical machine-readable version is this generated page. Its body is
// policies-content.html, built from the Word master
// (documents/apple-blossom-policies.docx, kept OUT of the published site) by
// scripts/build-policies.py, which reads the document's procedures, steps,
// call-outs and risk table and leaves out the print edition's margin clause
// references and the vet authorisation form (FORM 01, in the PDF only).
// Replace the .docx and the PDF together when a new edition is issued, then
// run the script; the build warns if the docx has changed since it last ran.
async function buildPoliciesPage() {
  const docx = path.join(ROOT, 'documents', 'apple-blossom-policies.docx');
  const content = path.join(ROOT, 'policies-content.html');
  if (!fs.existsSync(content)) { console.warn('  policies: policies-content.html missing — /policies/ page NOT generated'); return; }
  let body = fs.readFileSync(content, 'utf8');
  const madeFrom = (body.match(/docx-sha256: ([0-9a-f]{64})/) || [])[1];
  if (fs.existsSync(docx) && madeFrom !== crypto.createHash('sha256').update(fs.readFileSync(docx)).digest('hex')) {
    console.warn('  policies: WARNING the docx has changed since policies-content.html was built — run python3 scripts/build-policies.py');
  }
  let cover = [];
  try { cover = JSON.parse((body.match(/<!-- cover: ([\s\S]*?) -->/) || [])[1].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')); } catch { /* the standard standfirst below */ }
  body = body.replace(/<!--[\s\S]*?-->\n?/g, '');
  if (/T&amp;C\s*\d|T&C\s*\d/.test(body)) throw new Error('buildPoliciesPage: a T&C clause reference reached the page body');
  if (/FORM 01|Veterinary Treatment Authorisation<\/h2>/.test(body)) throw new Error('buildPoliciesPage: the vet authorisation form reached the page body');
  const escTxt = (t) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const standfirst = cover.length
    ? cover.map((p) => `<p class="standfirst">${escTxt(p)}</p>`).join('\n')
    : '<p class="standfirst">Everything we do with your cat, written down: how a cat is booked in, fed, cleaned around, watched over and handed back, together with our risk assessment and privacy notice. We publish it because we have nothing to hide.</p>';

  const textChars = body.replace(/<[^>]+>/g, '').length;
  if (textChars < 10000) throw new Error(`buildPoliciesPage: conversion produced only ${textChars} chars — refusing to publish a truncated policies page`);

  const head = `<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Policies &amp; Procedures - Apple Blossom Cattery</title>
<meta name="description" content="The full operations manual for Apple Blossom Cattery: booking in, feeding, cleaning, medication, supervision, risk assessment and privacy: everything we do with your cat, written down and published.">
<link rel="canonical" href="${BASE_URL}/policies/">
<link rel="icon" href="/favicon.ico" sizes="any">
<link rel="icon" type="image/png" sizes="192x192" href="/icon-192.png">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<meta property="og:title" content="Policies &amp; Procedures - Apple Blossom Cattery">
<meta property="og:description" content="Everything we do with your cat, written down. Our full operations manual, published.">
<meta property="og:url" content="${BASE_URL}/policies/">
<meta property="og:image" content="${BASE_URL}/images/og-card.jpg">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Dancing+Script:wght@700&family=Quicksand:wght@500;600;700&family=Nunito+Sans:opsz,wght@6..12,400;6..12,600;6..12,700&display=swap" rel="stylesheet">
<style>
  * { margin:0; padding:0; box-sizing:border-box; }
  body { background:#F5F1EC; color:#46474A; font-family:'Nunito Sans',sans-serif; }
  .top { background:#FBEEF4; border-bottom:1px solid #F0D8E4; padding:14px 24px; }
  .top a { display:inline-flex; align-items:center; gap:10px; text-decoration:none; color:#7C3A66; font-family:'Quicksand',sans-serif; font-weight:700; font-size:15px; }
  main { max-width:840px; margin:0 auto; padding:40px 24px 70px; }
  .eyebrow { font-family:'Quicksand',sans-serif; font-weight:600; font-size:11px; letter-spacing:.22em; text-transform:uppercase; color:#9B4880; margin-bottom:8px; }
  .pagetitle { font-family:'Quicksand',sans-serif; font-weight:700; font-size:clamp(30px,5vw,42px); color:#46474A; line-height:1.1; margin-bottom:10px; }
  .standfirst { font-size:16.5px; line-height:1.6; color:#56565A; max-width:640px; }
  .standfirst + .standfirst { margin-top:10px; }
  .pdfcard { display:flex; align-items:center; gap:14px; background:#fff; border:1px solid #ECE0E7; border-radius:18px; padding:18px 20px; margin:26px 0 8px; }
  .pdfcard a { color:#9B4880; font-family:'Quicksand',sans-serif; font-weight:700; text-decoration:none; font-size:15px; }
  .pdfcard small { display:block; color:#7C7D81; font-size:13px; margin-top:2px; }
  article { background:#fff; border:1px solid #ECE0E7; border-radius:22px; padding:clamp(22px,4vw,48px); margin-top:26px; overflow-wrap:break-word; }
  article h2 { font-family:'Quicksand',sans-serif; font-weight:700; font-size:27px; color:#7C3A66; margin:38px 0 14px; }
  article h2:first-child { margin-top:0; }
  article h3 { font-family:'Quicksand',sans-serif; font-weight:700; font-size:21px; color:#9B4880; margin:30px 0 12px; }
  article h4 { font-family:'Quicksand',sans-serif; font-weight:700; font-size:17px; color:#46474A; margin:24px 0 10px; }
  article h5 { font-family:'Quicksand',sans-serif; font-weight:700; font-size:15.5px; color:#56565A; margin:20px 0 8px; }
  article p { font-size:15.5px; line-height:1.75; margin:0 0 13px; }
  article ul, article ol { margin:0 0 16px 22px; }
  article li { font-size:15.5px; line-height:1.7; margin-bottom:7px; }
  article table { border-collapse:collapse; width:100%; margin:18px 0; display:block; overflow-x:auto; }
  article th, article td { border:1px solid #ECE0E7; padding:9px 12px; font-size:14.5px; text-align:left; vertical-align:top; }
  article th { background:#FBF7F4; font-family:'Quicksand',sans-serif; font-weight:700; }
  article img { max-width:100%; height:auto; }
  article a { color:#9B4880; }
  article strong { color:#3A3B3E; }
  article .sop { padding-top:34px; margin-top:34px; border-top:1px solid #ECE0E7; scroll-margin-top:16px; }
  article .eyebrow { margin-bottom:4px; }
  article .sop h2 { margin:0 0 12px; }
  article .lead { font-size:16px; color:#56565A; }
  article .facts { display:grid; grid-template-columns:repeat(auto-fit,minmax(170px,1fr)); gap:10px 18px; background:#FBF7F4; border:1px solid #ECE0E7; border-radius:14px; padding:14px 16px; margin:16px 0 8px; font-size:14.5px; line-height:1.45; }
  article .facts span { display:block; font-family:'Quicksand',sans-serif; font-weight:700; font-size:11px; letter-spacing:.14em; text-transform:uppercase; color:#9B4880; margin-bottom:3px; }
  article .facts.cover { margin:0 0 28px; }
  article ol.steps { list-style:none; margin:0 0 16px; }
  article ol.steps li { display:flex; gap:12px; padding:8px 0; border-bottom:1px solid #F3EAEF; margin:0; }
  article ol.steps li:last-child { border-bottom:0; }
  article ol.steps .n { flex:none; min-width:30px; font-family:'Quicksand',sans-serif; font-weight:700; font-size:13px; color:#B57AA0; padding-top:2px; }
  article .note { background:#FBEEF4; border:1px solid #F0D8E4; border-radius:16px; padding:16px 20px; margin:18px 0; }
  article .note h3, article .note h4 { margin:0 0 6px; color:#7C3A66; font-size:16px; }
  article .note p { margin:0 0 8px; font-size:15px; }
  article .note p:last-child { margin-bottom:0; }
  article .risk { border:1px solid #ECE0E7; border-radius:16px; padding:14px 18px 6px; margin:14px 0; }
  article .risk h3 { margin:0 0 2px; font-size:18px; color:#46474A; }
  article .risk .rating { font-size:13.5px; color:#7C7D81; margin:0 0 8px; }
  article .risk .rating b { color:#9B4880; }
  article ol.toc { list-style:none; margin:0 0 24px; columns:2 300px; column-gap:28px; }
  article ol.toc li { break-inside:avoid; margin:0 0 8px; font-size:15px; line-height:1.35; }
  article ol.toc a { text-decoration:none; color:#46474A; font-weight:600; }
  article ol.toc a:hover { color:#9B4880; }
  article ol.toc .ref { display:inline-block; min-width:62px; font-family:'Quicksand',sans-serif; font-weight:700; font-size:12.5px; color:#9B4880; }
  article ol.toc small { display:block; margin-left:62px; color:#8A8B8F; font-size:12.5px; }
  footer { text-align:center; padding:0 24px 50px; font-size:14px; color:#8A8B8F; }
  footer a { color:#9B4880; font-weight:600; }
</style>`;

  // The PDF keeps its filename across editions and /documents/* is cached for
  // a day with stale-while-revalidate, so a browser that has opened an older
  // edition would keep serving it. A query string keyed to the file's content
  // makes every new edition a new URL without renaming the file.
  const pdfFile = path.join(ROOT, 'documents', 'apple-blossom-policies.pdf');
  const pdfVersion = fs.existsSync(pdfFile) ? '?v=' + crypto.createHash('md5').update(fs.readFileSync(pdfFile)).digest('hex').slice(0, 8) : '';

  const page = '<!DOCTYPE html>\n<html lang="en">\n<head>\n' + head + '\n</head>\n<body>\n' +
    '<div class="top"><a href="/"><svg width="26" height="26" viewBox="0 0 400 400" aria-hidden="true"><g transform="translate(200,196)"><circle cx="0" cy="-48" r="35" fill="#E89BC0"/><circle cx="46" cy="-15" r="35" fill="#CE6D9E"/><circle cx="28" cy="39" r="35" fill="#C58AB0"/><circle cx="-28" cy="39" r="35" fill="#E89BC0"/><circle cx="-46" cy="-15" r="35" fill="#F3C4DA"/><circle cx="0" cy="-4" r="21" fill="#9B4880"/></g></svg>Apple Blossom Cattery</a></div>\n' +
    '<main>\n<div class="eyebrow">Operations Manual · 2026 Edition</div>\n<h1 class="pagetitle">Policies &amp; Procedures</h1>\n' +
    standfirst + '\n' +
    '<div class="pdfcard"><svg width="34" height="34" viewBox="0 0 24 24" fill="none" stroke="#9B4880" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/></svg><div><a href="/documents/apple-blossom-policies.pdf' + pdfVersion + '" target="_blank" rel="noopener">Download the designed print edition</a><small>PDF, 15&nbsp;MB; the same document, laid out for print</small></div></div>\n' +
    '<article>\n' + body + '\n</article>\n</main>\n' +
    '<footer>Apple Blossom Cattery, Cowbridge Road, Talygarn, Pontyclun CF72 9JU · <a href="/">appleblossomcattery.com</a> · <a href="/contact/">Contact us</a></footer>\n' +
    '</body>\n</html>\n';

  const outDir = path.join(DIST, 'policies');
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'index.html'), page);
  console.log(`  policies: /policies/ generated from policies-content.html (${(textChars / 1000).toFixed(1)}k chars of indexable text)`);
}

// ---- service-area pages ----------------------------------------------------
// Standalone pages (like /policies/), NOT app routes: the design tool owns
// index.html, so a new app route cannot be added from here. See areas.js for
// why these exist and where their numbers come from.
function escH(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

const AREA_CSS = `
  * { margin:0; padding:0; box-sizing:border-box; }
  body { background:#F5F1EC; color:#46474A; font-family:'Nunito Sans',sans-serif; }
  .top { background:#FBEEF4; border-bottom:1px solid #F0D8E4; padding:14px 24px; display:flex; flex-wrap:wrap; gap:8px 22px; align-items:center; justify-content:space-between; }
  .top .brand { display:inline-flex; align-items:center; gap:10px; text-decoration:none; color:#7C3A66; font-family:'Quicksand',sans-serif; font-weight:700; font-size:15px; }
  .top nav { display:flex; flex-wrap:wrap; gap:16px; }
  .top nav a { color:#7C3A66; text-decoration:none; font-family:'Quicksand',sans-serif; font-weight:600; font-size:14px; }
  main { max-width:840px; margin:0 auto; padding:40px 24px 60px; }
  .eyebrow { font-family:'Quicksand',sans-serif; font-weight:600; font-size:11px; letter-spacing:.22em; text-transform:uppercase; color:#9B4880; margin-bottom:8px; }
  h1 { font-family:'Quicksand',sans-serif; font-weight:700; font-size:clamp(30px,5vw,42px); color:#46474A; line-height:1.12; margin-bottom:12px; }
  .standfirst { font-size:17px; line-height:1.65; color:#56565A; max-width:660px; }
  .cta { display:flex; flex-wrap:wrap; gap:12px; margin:26px 0 8px; }
  .cta a { display:inline-block; text-decoration:none; font-family:'Quicksand',sans-serif; font-weight:700; font-size:15px; padding:13px 22px; border-radius:999px; }
  .cta .primary { background:#9B4880; color:#fff; }
  .cta .ghost { background:#fff; color:#9B4880; border:1px solid #ECD6E3; }
  section { background:#fff; border:1px solid #ECE0E7; border-radius:22px; padding:clamp(22px,4vw,38px); margin-top:22px; }
  section h2 { font-family:'Quicksand',sans-serif; font-weight:700; font-size:24px; color:#7C3A66; margin-bottom:14px; }
  section p { font-size:16px; line-height:1.75; margin:0 0 14px; }
  section h3 { font-family:'Quicksand',sans-serif; font-weight:700; font-size:17px; color:#46474A; margin:18px 0 6px; }
  section h2 + h3 { margin-top:0; }
  section p:last-child { margin-bottom:0; }
  .places { display:flex; flex-wrap:wrap; gap:8px; margin-top:4px; }
  .places span { background:#FBEEF4; color:#7C3A66; border-radius:999px; padding:6px 13px; font-size:14px; font-weight:600; }
  .facts { list-style:none; display:grid; gap:10px; }
  .facts li { font-size:15.5px; line-height:1.6; padding-left:26px; position:relative; }
  .facts li::before { content:'✓'; position:absolute; left:0; color:#9B4880; font-weight:700; }
  .areas { margin-top:22px; font-size:15px; line-height:1.9; color:#56565A; }
  .areas a { color:#9B4880; font-weight:600; }
  footer { text-align:center; padding:0 24px 50px; font-size:14px; color:#8A8B8F; line-height:1.7; }
  footer a { color:#9B4880; font-weight:600; }

  /* ---- Motion -------------------------------------------------------------
     These pages are plain generated HTML with no hydration, so motion here
     cannot be undone by the design bundle. The easing and the keyframe name
     deliberately match the bundle's own (abcUp, cubic-bezier(.22,.61,.36,1)),
     so a visitor moving between a town page and the main site does not feel
     the hand change. Transform and opacity only — nothing here reflows. */
  @keyframes abcUp { from { opacity:0; transform:translateY(18px) } to { opacity:1; transform:none } }

  section { transition: transform .26s cubic-bezier(.22,.61,.36,1), box-shadow .3s ease, border-color .2s ease; }
  section:hover { transform:translateY(-3px); box-shadow:0 14px 34px rgba(124,58,102,.10); border-color:#E6D2DF; }

  .cta a { transition: transform .26s cubic-bezier(.22,.61,.36,1), box-shadow .3s ease, background-color .2s ease; }
  .cta .primary { box-shadow:0 8px 20px rgba(124,58,102,.22); }
  .cta a:hover { transform:translateY(-2px); }
  .cta .primary:hover { background:#7C3A66; box-shadow:0 12px 26px rgba(124,58,102,.30); }
  .cta .ghost:hover { border-color:#9B4880; box-shadow:0 10px 22px rgba(124,58,102,.12); }
  .cta a:active { transform:translateY(0); transition-duration:.05s; }

  /* The village chips are the one flourish on the page: they lift a little on
     hover, staggered on arrival so the list of places assembles itself. */
  .places span { transition: transform .2s cubic-bezier(.22,.61,.36,1), background-color .2s ease; }
  .places span:hover { transform:translateY(-2px); background:#F6DFEC; }

  .facts li::before { transition: transform .2s cubic-bezier(.22,.61,.36,1); }
  .facts li:hover::before { transform:scale(1.25); }

  .top .brand svg { transition: transform .4s cubic-bezier(.22,.61,.36,1); }
  .top .brand:hover svg { transform:rotate(8deg) scale(1.06); }

  .top nav a, .areas a, footer a { transition: color .2s ease; }
  .top nav a:hover, .areas a:hover, footer a:hover { color:#9B4880; }

  /* Sections rise in on load, each a beat after the last. No scroll observer:
     these pages are short, and a JS reveal that fails leaves content invisible
     — this way the content is always there, animated or not. */
  @media (prefers-reduced-motion: no-preference) {
    main > section { animation: abcUp .5s cubic-bezier(.22,.61,.36,1) both; }
    main > section:nth-of-type(1) { animation-delay:.04s }
    main > section:nth-of-type(2) { animation-delay:.10s }
    main > section:nth-of-type(3) { animation-delay:.16s }
    main > section:nth-of-type(4) { animation-delay:.22s }
    main > section:nth-of-type(5) { animation-delay:.28s }
  }

  /* Asked for stillness: everything drawn, nothing moving. The hover shadow
     stays so "this is interactive" still reads without movement. */
  @media (prefers-reduced-motion: reduce) {
    *, *::before, *::after {
      animation-duration:.01ms !important; animation-iteration-count:1 !important;
      animation-name:none !important; transition-duration:.01ms !important; scroll-behavior:auto !important;
    }
    section:hover, .cta a:hover, .places span:hover { transform:none; }
  }
`;

const BLOSSOM = '<svg width="26" height="26" viewBox="0 0 400 400" aria-hidden="true"><g transform="translate(200,196)"><circle cx="0" cy="-48" r="35" fill="#E89BC0"/><circle cx="46" cy="-15" r="35" fill="#CE6D9E"/><circle cx="28" cy="39" r="35" fill="#C58AB0"/><circle cx="-28" cy="39" r="35" fill="#E89BC0"/><circle cx="-46" cy="-15" r="35" fill="#F3C4DA"/><circle cx="0" cy="-4" r="21" fill="#9B4880"/></g></svg>';

function areaPageHtml(a) {
  const url = `${BASE_URL}/${a.slug}/`;
  // Schema mirrors the LocalBusiness in seo-head.html, narrowed to this area —
  // same address and coordinates, because the cattery has ONE location and the
  // page must never imply otherwise.
  const ld = {
    '@context': 'https://schema.org',
    '@type': 'LocalBusiness',
    name: 'Apple Blossom Cattery',
    alternateName: 'Appleblossom Cattery',
    description: a.description,
    url,
    telephone: FACTS.phone,
    image: `${BASE_URL}/images/og-card.jpg`,
    priceRange: '££',
    address: {
      '@type': 'PostalAddress',
      streetAddress: 'Cowbridge Road, Talygarn',
      addressLocality: 'Pontyclun',
      addressRegion: 'Vale of Glamorgan',
      postalCode: 'CF72 9JU',
      addressCountry: 'GB',
    },
    geo: { '@type': 'GeoCoordinates', latitude: 51.505458, longitude: -3.409968 },
    areaServed: a.places.map((p) => ({ '@type': 'Place', name: p })),
    aggregateRating: {
      '@type': 'AggregateRating',
      ratingValue: FACTS.rating,
      reviewCount: FACTS.reviews,
      bestRating: '5',
    },
  };
  const crumbs = {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: [
      { '@type': 'ListItem', position: 1, name: 'Home', item: `${BASE_URL}/` },
      { '@type': 'ListItem', position: 2, name: `Cat boarding near ${a.name}`, item: url },
    ],
  };

  const others = AREAS.filter((x) => x.slug !== a.slug)
    .map((x) => `<a href="/${x.slug}/">${escH(x.name)}</a>`).join(' · ');

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escH(a.title)}</title>
<meta name="description" content="${escH(a.description)}">
<link rel="canonical" href="${url}">
<meta name="theme-color" content="#9B4880">
<link rel="icon" href="/favicon.ico" sizes="any">
<link rel="icon" type="image/png" sizes="192x192" href="/icon-192.png">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<meta property="og:type" content="website">
<meta property="og:site_name" content="Apple Blossom Cattery">
<meta property="og:title" content="${escH(a.title)}">
<meta property="og:description" content="${escH(a.description)}">
<meta property="og:url" content="${url}">
<meta property="og:image" content="${BASE_URL}/images/og-card.jpg">
<meta name="geo.placename" content="Talygarn, Pontyclun">
<meta name="geo.position" content="51.505458;-3.409968">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Quicksand:wght@600;700&family=Nunito+Sans:opsz,wght@6..12,400;6..12,600;6..12,700&display=swap" rel="stylesheet">
<style>${AREA_CSS}</style>
<script type="application/ld+json">${JSON.stringify(ld)}</script>
<script type="application/ld+json">${JSON.stringify(crumbs)}</script>
</head>
<body>
<div class="top">
  <a class="brand" href="/">${BLOSSOM}Apple Blossom Cattery</a>
  <nav><a href="/boarding/">Pens</a><a href="/fees/">Fees</a><a href="/vaccinations/">Vaccinations</a><a href="/gallery/">Photos</a><a href="/testimonials/">Reviews</a><a href="/contact/">Contact</a></nav>
</div>
<main>
  <div class="eyebrow">${escH(a.region)}</div>
  <h1>${escH(a.h1)}</h1>
  <p class="standfirst">${escH(a.standfirst)}</p>
  <div class="cta">
    <a class="primary" href="/contact/">Check availability</a>
    <a class="ghost" href="tel:${FACTS.phoneHref}">Call ${escH(FACTS.phone)}</a>
  </div>

  <section>
    <h2>Getting here from ${escH(a.name)}</h2>
    ${a.journey.map((p) => `<p>${escH(p)}</p>`).join('\n    ')}
  </section>

  <section>
    <h2>Villages and districts we board cats from</h2>
    <div class="places">${a.places.map((p) => `<span>${escH(p)}</span>`).join('')}</div>
  </section>

  <section>
    <h2>${escH(a.angle.h2)}</h2>
    ${a.angle.paras.map((p) => `<p>${escH(p)}</p>`).join('\n    ')}
  </section>

${a.faq && a.faq.length ? `  <section>
    <h2>Questions from ${escH(a.name)} owners</h2>
    ${a.faq.map((f) => `<h3>${escH(f.q)}</h3>\n    <p>${escH(f.a)}</p>`).join('\n    ')}
  </section>

` : ''}  <section>
    <h2>The essentials</h2>
    <ul class="facts">
      <li>Licensed and inspected by the Vale of Glamorgan Animal Welfare team, Animal Boarding Licence no. ${escH(FACTS.licence)}, and fully insured.</li>
      <li>Purpose-built in 2019 and fully climate-controlled, with sneeze barriers between pens, and pens constructed so cats can scent the fresh air whilst remaining secure indoors behind a safety corridor.</li>
      <li>Rated ${escH(FACTS.rating)} out of 5 from ${escH(FACTS.reviews)} Google reviews, and 5 out of 5 from ${escH(FACTS.yellVotes)} reviews on Yell.</li>
      <li>Charged per pen per day, from £17 a day for one cat; cats from the same household share a pen and a rate.</li>
      <li>Medication given where we can safely give it; the charge for it is on the <a href="/fees/">fees page</a>. <a href="/vaccinations/">Vaccinations are checked on arrival, every time</a>.</li>
      <li>Members of the Pet Industry Federation, and our <a href="/policies/">full policies and procedures are published</a> for anyone to read before booking.</li>
      <li>Ask about <a href="/pickup/">pick-up and drop-off</a> when you enquire; we can often collect and return, depending on the day and the distance.</li>
    </ul>
  </section>

  <section>
    <h2>Come and see it first</h2>
    <p>Viewings are welcome and always by appointment, seven days a week, so that whoever shows you round is not also settling an arrival. We will show you the actual pen your cat would have, not a photograph of one.</p>
    <p>Call ${escH(FACTS.phone)}, <a href="/contact/">send an enquiry</a>, or come and find us at ${escH(FACTS.address)}.</p>
  </section>

  <div class="areas">We also board cats from ${others}.</div>
</main>
<footer>Apple Blossom Cattery · ${escH(FACTS.address)} · ${escH(FACTS.phone)}<br><a href="/">appleblossomcattery.com</a> · <a href="/contact/">Contact</a> · <a href="/fees/">Fees</a> · <a href="/policies/">Policies &amp; procedures</a></footer>
</body>
</html>
`;
}

function buildAreaPages() {
  for (const a of AREAS) {
    const outDir = path.join(DIST, a.slug);
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, 'index.html'), areaPageHtml(a));
  }
  console.log(`  areas: ${AREAS.length} service-area pages generated (${AREAS.map((a) => a.name).join(', ')})`);
}

main().catch((err) => { console.error(err); process.exit(1); });
