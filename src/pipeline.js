// Taslak oluşturma, onay ve yayın takibi.
//
// ikas'ın resmi API'si blog işlemlerine izin vermediği için akış şöyle:
//   1) Bulut (GitHub Actions): yazı + görseller hazırlanır → drafts/<slug>/ klasörüne kaydedilir → onay issue'su açılır.
//   2) Siz issue'ya /yayinla yazarsınız → taslak "onaylı" işaretlenir.
//   3) ikas panelinde "Blog Yayınla" yer imine tıklarsınız (ya da Claude'a söylersiniz) →
//      browser/ikas-yayinla.js onaylı taslakları sizin oturumunuzla ikas'a ekler.
//   4) Saatlik senkron: yayına giren taslaklar temizlenir, issue kapatılır.
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { loadSiteIndex, relevantProducts, productImageUrl, urlOk, fold, publishedBlogSlugs, filterInStock } from './site.js';
import { checkPost, wordCount, autoFix } from './quality.js';
import { generatePost } from './content.js';
import { searchPhotos, downloadPhoto, pickBestPhoto, makeCover, makeProductCover, makeInline, makeCollage, credit, servedSize } from './images.js';
import { makeAiPhoto, aiPhoto } from './gemini.js';
import { renderBlocksHtml, wrapContent, toContentData, blocksToMarkdown, blockId } from './render.js';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const DRAFTS = path.join(ROOT, 'drafts');
const STATE = path.join(ROOT, 'state', 'published.json');
const REPO = process.env.GITHUB_REPOSITORY || 'soydasmotosiklet/soydas-blog-bot';
const RAW = `https://raw.githubusercontent.com/${REPO}/main`;

export const IMG = (key) => `__IMG_${key}__`; // tarayıcıda ikas CDN adresiyle değiştirilir

const readJson = (f, d) => (fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : d);
const writeJson = (f, v) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(v, null, 2) + '\n'); };
const log = (...a) => console.error('•', ...a);

export function listDrafts() {
  if (!fs.existsSync(DRAFTS)) return [];
  return fs.readdirSync(DRAFTS)
    .filter((d) => fs.existsSync(path.join(DRAFTS, d, 'draft.json')))
    .map((d) => readJson(path.join(DRAFTS, d, 'draft.json')));
}

export function pickTopic(takenKeys) {
  const topics = readJson(path.join(ROOT, 'topics.json'), []);
  const published = readJson(STATE, []).map((p) => fold(p.title));
  const pending = listDrafts().map((d) => fold(d.topic));
  const taken = new Set([...takenKeys, ...published, ...pending]);
  return topics.find((t) => !taken.has(fold(t))) || null;
}

function sanitizeLinks(html, allowed, broken) {
  return String(html).replace(/<a href="([^"]*)">(.*?)<\/a>/g, (m, href, text) => {
    if (/^https:\/\/(www\.)?(unsplash|pexels|pixabay)\.com(\/|$)/.test(href)) return m;
    const p = href.replace(/^https?:\/\/(www\.)?soydasmotosiklet\.com/, '');
    if (!p.startsWith('/') || !allowed.has(p) || broken.has(p)) return text;
    return `<a href="${p}">${text}</a>`;
  });
}

const collectLinks = (blocks) => {
  const s = new Set();
  const scan = (t) => [...String(t || '').matchAll(/<a href="(\/[^"]*)">/g)].forEach((m) => s.add(m[1]));
  for (const b of blocks) { scan(b.text); (b.items || []).forEach(scan); (b.rows || []).flat().forEach(scan); }
  return s;
};

// Kapak + içerik fotoğrafı: birkaç aramadan aday toplar, en iyisini görsel olarak seçtirir.
export const trDate = (d = new Date()) =>
  d.toLocaleDateString('tr-TR', { timeZone: 'Europe/Istanbul', day: 'numeric', month: 'long', year: 'numeric' });

export async function makePhotos(post, productBufs = [], log = console.log, { saveDir = null } = {}) {
  const topic = post.title;
  // 1) Gemini ile gerçekçi görsel (anahtar varsa). Kapakta model/parça doğruluğu için Google araması açık.
  if (config.gemini.apiKey) {
    const coverScene = post.coverScene || `A realistic photo illustrating the topic "${topic}" for a motorcycle and scooter parts store`;
    const inlineScene = post.inlineScene || `Close-up of a mechanic's gloved hands servicing the parts discussed in "${topic}" in a clean motorcycle workshop`;
    log('Gemini ile kapak üretiliyor…');
    const coverRaw = await makeAiPhoto(coverScene, { topic, purpose: 'kapak', search: true, log, saveDir });
    if (coverRaw) {
      log('Gemini ile yazı içi görsel üretiliyor…');
      const inlineRaw = await makeAiPhoto(inlineScene, { topic, purpose: 'yazı içi', refs: productBufs.slice(0, 3), search: true, log, saveDir });
      return {
        coverPhoto: aiPhoto('cover'),
        coverBuf: await makeCover(coverRaw),
        inlinePhoto: inlineRaw ? aiPhoto('inline') : null,
        inlineBuf: inlineRaw ? await makeInline(inlineRaw) : null,
      };
    }
    log('Gemini kapak denetimi geçemedi: stok fotoğraf aramasına geçiliyor.');
  }

  // 2) Yedek: stok fotoğraf (Pixabay vb.) + Claude seçimi; o da yoksa ürün fotoğraflarından kapak.
  const gather = async (queries, exclude = []) => {
    const out = [];
    for (const q of queries.filter(Boolean)) {
      for (const p of await searchPhotos(q, { exclude })) if (!out.some((x) => x.id === p.id)) out.push(p);
      if (out.length >= 12) break;
    }
    return out;
  };
  // Önce en spesifik arama; Claude hiçbirini beğenmezse giderek genelleşen aramalar.
  const pickRound = async (rounds, opts, exclude = []) => {
    for (const qs of rounds) {
      const cands = await gather(qs, exclude);
      if (!cands.length) continue;
      const p = await pickBestPhoto(cands, opts);
      if (p) return p;
    }
    return null;
  };
  const coverPhoto = await pickRound(
    [[post.coverQuery], [post.coverQueryAlt], ['motorcycle mechanic', 'motorcycle workshop', 'motorcycle garage'], ['motorcycle', 'motorbike']],
    { topic, purpose: 'kapak (geniş, yatay)' },
  );
  let coverBuf;
  if (coverPhoto) {
    coverBuf = await makeCover(await downloadPhoto(coverPhoto, { w: '2400', q: '85', fm: 'jpg' }));
  } else {
    log('Uygun fotoğraf bulunamadı (sağlayıcı anahtarı yok olabilir): kapak ürün fotoğraflarından üretiliyor.');
    coverBuf = await makeProductCover(productBufs);
  }
  const inlinePhoto = coverPhoto
    ? await pickRound([[post.inlineQuery], [post.coverQueryAlt], ['motorcycle maintenance', 'motorcycle mechanic']], { topic, purpose: 'yazı içi' }, [coverPhoto.id])
    : null;
  const inlineBuf = inlinePhoto ? await makeInline(await downloadPhoto(inlinePhoto, { w: '1600', q: '85', fm: 'jpg' })) : null;
  return { coverPhoto, coverBuf, inlinePhoto, inlineBuf };
}

// ── Yayın kuyruğu ──────────────────────────────────────────────────────────
// Yazılar yayın gününden ÖNCE hazırlanıp sıraya girer (GitHub'ın zamanlayıcı gecikmeleri
// artık yayını kaydırmaz). Her Pazartesi ve Perşembe sıradaki TEK yazı "onaylı" yapılır;
// tarayıcı eklentisi onaylı yazıyı 09:00'dan itibaren ikas'a ekler.
export const SLOT_DAYS = [1, 4]; // Pazartesi, Perşembe (Türkiye saati)
export const QUEUE_TARGET = 2; // en az bu kadar yazı hazır beklesin
const RELEASE_STATE = path.join(ROOT, 'state', 'release.json');
const trTime = (d = new Date()) => new Date(d.getTime() + 3 * 3600e3); // UTC alanları = TR saati
export const trDay = (d = new Date()) => trTime(d).toISOString().slice(0, 10);

/** Bugün veya önceki en yakın yayın günü (YYYY-MM-DD, TR). */
export function latestSlot(now = new Date()) {
  const t = trTime(now);
  for (let i = 0; i < 7; i++) {
    const d = new Date(t.getTime() - i * 864e5);
    if (SLOT_DAYS.includes(d.getUTCDay())) return d.toISOString().slice(0, 10);
  }
  return trDay(now);
}

/** Verilen günden SONRAKİ ilk yayın günleri (n adet). */
export function nextSlots(fromDay, n) {
  const out = [];
  let d = new Date(fromDay + 'T12:00:00Z');
  while (out.length < n) {
    d = new Date(d.getTime() + 864e5);
    if (SLOT_DAYS.includes(d.getUTCDay())) out.push(d.toISOString().slice(0, 10));
  }
  return out;
}

const isQueued = (d) => !d.approved && !(d.qualityIssues?.length);
export const queuedDrafts = () => listDrafts().filter(isQueued).sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));

/** Sıradaki yazıların planlanan yayın tarihlerini döndürür: [{slug, title, publishOn}] */
export function schedule(now = new Date()) {
  const pending = listDrafts().filter((d) => d.approved);
  const rel = readJson(RELEASE_STATE, {});
  const base = pending.length || rel.lastSlot === latestSlot(now) ? latestSlot(now) : null;
  const q = queuedDrafts();
  const days = base ? nextSlots(base, q.length) : [latestSlot(now), ...nextSlots(latestSlot(now), Math.max(0, q.length - 1))];
  return q.map((d, i) => ({ slug: d.slug, title: d.title, publishOn: days[i] }));
}

/**
 * Yayın günü geldiyse sıradaki yazıyı onaylar. Kurallar:
 *  - en son yayın günü (Pzt/Per) için henüz yazı bırakılmadıysa,
 *  - ve onaylanıp yayın bekleyen başka yazı yoksa (birikme olmaz),
 *  - TR saatiyle 06:00'dan sonra.
 */
export function releaseDue(now = new Date()) {
  const slot = latestSlot(now);
  const rel = readJson(RELEASE_STATE, {});
  if (trTime(now).getUTCHours() < 6 && slot === trDay(now)) return { released: null, reason: 'saat erken' };
  if (rel.lastSlot && rel.lastSlot >= slot) return { released: null, reason: `${slot} için yazı zaten bırakıldı` };
  const waiting = listDrafts().find((d) => d.approved);
  if (waiting) return { released: null, reason: `onaylı yazı yayın bekliyor: ${waiting.slug}` };
  const next = queuedDrafts()[0];
  if (!next) return { released: null, reason: 'sırada hazır yazı yok' };
  const d = approveDraft(next.slug);
  writeJson(RELEASE_STATE, { lastSlot: slot, slug: d.slug, at: now.toISOString() });
  return { released: d, slot };
}

/** Yeni taslak gerekiyor mu? (sırada QUEUE_TARGET'tan az hazır yazı varsa) */
export function draftNeeded() {
  const ready = listDrafts().filter((d) => d.approved || isQueued(d)).length;
  return ready < QUEUE_TARGET;
}

// Yayın tarihi satırını (taslaktaki yer tutucu ya da eski tarih) verilen günle günceller.
const stampDate = (d, when = new Date()) => {
  const re = /Yayın tarihi: [^<"\\]*/g;
  const txt = `Yayın tarihi: ${trDate(when)}`;
  d.contentHtml = String(d.contentHtml || '').replace(re, txt);
  d.contentData = String(d.contentData || '').replace(re, txt);
  for (const b of d.blocks || []) if (b.data?.text) b.data.text = b.data.text.replace(re, txt);
};

export async function createDraft({ topic: forcedTopic, feedback } = {}) {
  log('Site haritası okunuyor…');
  const site = await loadSiteIndex();
  const liveSlugs = site.blogs.filter((p) => p.startsWith('/blog/')).map((p) => p.slice(6));
  const existingLabels = liveSlugs.map((s) => `/blog/${s}`);

  // Kılavuz: sadece topics.json'daki onaylı konular yazılır; liste bitince yeni konu uydurulmaz.
  if (!forcedTopic && !feedback && !draftNeeded()) {
    log(`Sırada yeterince hazır yazı var (${QUEUE_TARGET}); yeni taslak gerekmiyor.`);
    return { skipped: true, quiet: true, reason: 'sırada yeterli yazı var' };
  }
  // Kalite eşiğini geçemeyip bekleyen taslak varsa önce o konu yeniden yazılır (eski taslak silinir)
  const failed = !forcedTopic && listDrafts().find((d) => !d.approved && d.qualityIssues?.length);
  if (failed) {
    log('Kalite eşiğini geçemeyen taslak yeniden yazılıyor:', failed.topic);
    discardDraft(failed.slug);
  }
  const topic = forcedTopic || failed?.topic || pickTopic(liveSlugs);
  if (!topic) {
    log('Konu listesi bitti (topics.json). Yeni yazı üretilmedi.');
    return { skipped: true, reason: 'topics.json içindeki tüm konular yazıldı' };
  }
  log('Konu:', topic);

  // Ürün linkleri yalnızca stokta olan ürünlerden
  const candidates = relevantProducts(site.products, topic, [], 150);
  const products = await filterInStock(candidates, 60);
  log(`Stokta olan ilgili ürün: ${products.length} / ${candidates.length}`);
  const blogPosts = site.blogPosts.filter((p) => p !== `/blog/${fold(topic)}`);
  const ctx = { inStock: new Set(products), allProducts: new Set(site.products), collections: new Set(site.collections), blogPosts: new Set(blogPosts), topic };

  // Kalite eşiği: geçmezse sorunları Claude'a geri verip en fazla 3 deneme
  let post, issues = [], fb = feedback || '';
  for (let attempt = 1; attempt <= 3; attempt++) {
    log(`Claude ile yazı üretiliyor (deneme ${attempt})…`);
    post = await generatePost({ topic, existingTitles: blogPosts, collections: site.collections, products, feedback: fb });
    autoFix(post, ctx); // küçük sorunlar (fazla blog linki, stok dışı ürün, uzun başlık/açıklama) otomatik düzeltilir
    issues = checkPost(post, ctx);
    if (!issues.length) break;
    log('Kalite eşiği geçilemedi:', issues.join(' | '));
    fb = `${feedback ? feedback + '\n' : ''}Önceki taslak kalite kontrolünden geçmedi. Şunları düzelt ve yazının tamamını yeniden gönder:\n- ${issues.join('\n- ')}`;
  }

  // Linkleri doğrula
  const linkSet = collectLinks(post.blocks);
  const broken = new Set();
  await Promise.all([...linkSet].map(async (l) => { if (!site.all.has(l) || !(await urlOk(l))) broken.add(l); }));
  if (broken.size) log('Kaldırılan geçersiz linkler:', [...broken].join(', '));
  const clean = (t) => sanitizeLinks(t, site.all, broken);

  // Görseller
  log('Görseller hazırlanıyor…');
  const productBufs = [];
  for (const p of (post.collageProducts || []).filter((x) => site.all.has(x)).slice(0, 4)) {
    const u = await productImageUrl(p);
    if (!u) continue;
    const r = await fetch(u);
    if (r.ok) productBufs.push(Buffer.from(await r.arrayBuffer()));
  }
  const collageBuf = productBufs.length >= 2 ? await makeCollage(productBufs) : null;

  const { coverPhoto, coverBuf, inlinePhoto, inlineBuf } = await makePhotos(post, productBufs, log);

  // Blokları Editor.js formatına çevir (görsel adresleri yer tutucu)
  const imageSizes = {};
  const blocks = [];
  // Yazının başında yayın tarihi (taslak 08:17'de hazırlanıp aynı sabah 09:00'da yayınlanır).
  blocks.push({ id: blockId(), type: 'paragraph', data: { text: '<i>Yayın tarihi: __YAYIN__</i>' } }); // yayın günü gerçek tarihle doldurulur
  for (const b of post.blocks) {
    if (b.type === 'paragraph' && b.text) blocks.push({ id: blockId(), type: 'paragraph', data: { text: clean(b.text) } });
    else if (b.type === 'header' && b.text) blocks.push({ id: blockId(), type: 'header', data: { text: clean(b.text), level: b.level === 3 ? 3 : 2 } });
    else if (b.type === 'list' && b.items?.length) blocks.push({ id: blockId(), type: 'list', data: { style: b.style === 'ordered' ? 'ordered' : 'unordered', items: b.items.map(clean) } });
    else if (b.type === 'table' && b.rows?.length) {
      const rows = b.rows.map((r, i) => r.map((c) => (i === 0 ? `<b>${clean(c).replace(/<\/?b>/g, '')}</b>` : clean(c))));
      blocks.push({ id: blockId(), type: 'table', data: { withHeadings: true, content: rows } });
    } else if (b.type === 'image_slot') {
      if (b.slot === 'collage' && collageBuf && !imageSizes[IMG('collage')]) {
        imageSizes[IMG('collage')] = servedSize(1200, 400);
        blocks.push({ id: blockId(), type: 'image', data: { file: { url: IMG('collage') }, caption: b.caption || '', withBorder: false, stretched: false, withBackground: false } });
      } else if (b.slot === 'photo' && inlineBuf && !imageSizes[IMG('inline')]) {
        imageSizes[IMG('inline')] = servedSize(1200, 750);
        const cr = credit(inlinePhoto);
        const cap = cr ? `${b.caption ? b.caption + ' ' : ''}(${cr})` : b.caption || '';
        blocks.push({ id: blockId(), type: 'image', data: { file: { url: IMG('inline') }, caption: cap, withBorder: false, stretched: false, withBackground: false } });
      }
    }
  }
  if (credit(coverPhoto)) blocks.push({ id: blockId(), type: 'paragraph', data: { text: `<i>${credit(coverPhoto, 'Kapak fotoğrafı')}</i>` } });

  let slug = fold(post.slug || topic);
  if (liveSlugs.includes(slug) || listDrafts().some((d) => d.slug === slug)) slug = `${slug}-2`; // kılavuz: adreste yıl olmaz

  const dir = path.join(DRAFTS, slug);
  fs.mkdirSync(dir, { recursive: true });
  const images = { cover: 'cover.jpg' };
  fs.writeFileSync(path.join(dir, 'cover.jpg'), coverBuf);
  if (inlineBuf && imageSizes[IMG('inline')]) { fs.writeFileSync(path.join(dir, 'inline.jpg'), inlineBuf); images.inline = 'inline.jpg'; }
  if (collageBuf && imageSizes[IMG('collage')]) { fs.writeFileSync(path.join(dir, 'collage.jpg'), collageBuf); images.collage = 'collage.jpg'; }

  const draft = {
    topic,
    // Sıraya girer; yayın günü (Pzt/Per) releaseDue() onaylar. Kalite eşiğini geçemeyen taslak sıraya girmez.
    approved: false,
    qualityIssues: issues,
    words: wordCount(post.blocks),
    createdAt: new Date().toISOString(),
    model: post.model,
    title: topic,
    slug,
    shortDescription: post.shortDescription,
    seoTitle: post.seoTitle,
    seoDescription: String(post.seoDescription).slice(0, 160),
    images,
    coverPhoto: coverPhoto ? { provider: coverPhoto.provider, id: coverPhoto.id, user: coverPhoto.user.name, link: coverPhoto.links.html } : null,
    blocks,
    contentHtml: wrapContent(renderBlocksHtml(blocks, imageSizes)),
    contentData: toContentData(blocks),
    removedLinks: [...broken],
  };
  writeJson(path.join(dir, 'draft.json'), draft);
  return draft;
}

export function draftIssueBody(draft) {
  const c = (v) => String(v ?? '').replace(/\|/g, '\\|');
  const words = draft.blocks.map((b) => JSON.stringify(b.data)).join(' ').replace(/<[^>]+>/g, ' ').split(/\s+/).length;
  const base = `${RAW}/drafts/${draft.slug}`;
  const md = blocksToMarkdown(draft.blocks).replace(/__IMG_(\w+)__/g, (m, k) => `${base}/${draft.images[k]}`);
  const src = draft.coverPhoto?.provider === 'gemini'
    ? 'Gemini ile üretildi (Claude denetiminden geçti)'
    : draft.coverPhoto
    ? `[${draft.coverPhoto.user} / ${{ pexels: 'Pexels', pixabay: 'Pixabay', unsplash: 'Unsplash' }[draft.coverPhoto.provider]}](${draft.coverPhoto.link})`
    : 'Mağaza ürün fotoğraflarından üretildi';
  return `<!-- draft:${draft.slug} -->
![Kapak](${base}/cover.jpg)

| Alan | Değer |
| --- | --- |
| Başlık | ${c(draft.title)} |
| URL | ${config.store.siteUrl}/blog/${draft.slug} |
| Kısa açıklama | ${c(draft.shortDescription)} |
| SEO başlığı | ${c(draft.seoTitle)} |
| SEO açıklaması | ${c(draft.seoDescription)} |
| Kelime | ${draft.words || words} |
| Kalite eşiği (Blog Kılavuzu) | ${draft.qualityIssues?.length ? '❌ geçmedi' : '✅ geçti'} |
| Kapak görseli | ${src} |
${draft.removedLinks.length ? `| Kaldırılan geçersiz linkler | ${draft.removedLinks.join(', ')} |\n` : ''}
${draft.qualityIssues?.length ? `> ⚠️ **Kalite eşiği geçilmedi, bu yazı otomatik yayınlanmayacak.**\n> ${draft.qualityIssues.map((i) => '• ' + c(i)).join('\n> ')}\n> Düzeltip yeniden yazdırmak için \`/yeniden\`, yine de yayınlamak için \`/yayinla\` yazın.\n\n` : ''}${!draft.qualityIssues?.length
  ? `📅 **Sıraya girdi.** Planlanan yayın: **${schedule().find((x) => x.slug === draft.slug)?.publishOn || 'sıradaki Pazartesi/Perşembe'} 09:00** (yayın günü otomatik onaylanır, bulut sunucudaki Soydaş Blog eklentisi ikas'a ekler).\n**Hemen yayınlamak için** \`/yayinla\`, **vazgeçmek için** \`/iptal\`, **değiştirmek için** \`/yeniden\` ve isteğinizi yazın.`
  : '**Onaylamak için** bu sayfaya \`/yayinla\` yazın. **Yeniden yazdırmak için** \`/yeniden\` ve isteğinizi yazın. **Vazgeçmek için** \`/iptal\` yazın.'}

---

# ${draft.title}

${md}
`;
}

export function approveDraft(slug) {
  const f = path.join(DRAFTS, slug, 'draft.json');
  if (!fs.existsSync(f)) throw new Error(`Taslak bulunamadı: ${slug}`);
  const d = readJson(f);
  d.approved = true;
  d.approvedAt = new Date().toISOString();
  stampDate(d);
  writeJson(f, d);
  return d;
}

export function discardDraft(slug) {
  fs.rmSync(path.join(DRAFTS, slug), { recursive: true, force: true });
}

export function getDraft(slug) {
  return readJson(path.join(DRAFTS, slug, 'draft.json'), null);
}

// Onaylandığı gün TR 11:00'i geçmesine rağmen (ya da sonraki günlerde) yayına girmemiş yazılar (uyarı için)
export function overdueDrafts(now = new Date()) {
  const today = trDay(now);
  const hour = trTime(now).getUTCHours();
  return listDrafts().filter((d) => {
    if (!d.approved || d.alerted) return false;
    const day = trDay(new Date(d.approvedAt || d.createdAt));
    return day < today || (day === today && hour >= 11 && Date.now() - Date.parse(d.approvedAt || d.createdAt) > 2 * 3600e3);
  });
}

export function markAlerted(slug) {
  const f = path.join(DRAFTS, slug, 'draft.json');
  const d = readJson(f);
  d.alerted = true;
  writeJson(f, d);
}

// Sitede yayına girmiş taslakları bul, kayda geçir ve klasörlerini sil.
export async function syncPublished() {
  const live = await publishedBlogSlugs();
  const done = [];
  for (const d of listDrafts()) {
    if (live.has(d.slug)) {
      const state = readJson(STATE, []);
      state.push({ title: d.title, slug: d.slug, publishedAt: new Date().toISOString() });
      writeJson(STATE, state);
      discardDraft(d.slug);
      done.push({ slug: d.slug, title: d.title, url: `${config.store.siteUrl}/blog/${d.slug}` });
    }
  }
  return done;
}
