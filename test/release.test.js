import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const D = path.join(ROOT, 'drafts');
const REL = path.join(ROOT, 'state', 'release.json');
const mk = (slug, extra = {}) => {
  fs.mkdirSync(path.join(D, slug), { recursive: true });
  fs.writeFileSync(path.join(D, slug, 'draft.json'), JSON.stringify({ slug, title: slug, topic: slug, approved: false, qualityIssues: [], createdAt: extra.createdAt || '2026-12-01T10:00:00Z', contentHtml: '<p><i>Yayın tarihi: __YAYIN__</i></p>', contentData: '{"blocks":[{"data":{"text":"<i>Yayın tarihi: 4 Aralık 2026</i>"}}]}', blocks: [{ data: { text: '<i>Yayın tarihi: __YAYIN__</i>' } }], ...extra }));
};

test('yayın kuyruğu: Pzt/Per tek yazı, birikme yok, tarih damgası', async () => {
  const backup = fs.existsSync(D) ? fs.readdirSync(D) : [];
  const tmp = backup.filter((x) => x.startsWith('t-'));
  tmp.forEach((x) => fs.rmSync(path.join(D, x), { recursive: true }));
  const relBackup = fs.existsSync(REL) ? fs.readFileSync(REL) : null;
  fs.rmSync(REL, { force: true });
  const { releaseDue, latestSlot, nextSlots, draftNeeded, overdueDrafts, getDraft, discardDraft } = await import('../src/pipeline.js');
  try {
    assert.equal(latestSlot(new Date('2026-12-09T09:00:00Z')), '2026-12-07'); // Çarşamba → Pazartesi
    assert.equal(latestSlot(new Date('2026-12-10T05:00:00Z')), '2026-12-10'); // Perşembe 08:00 TR
    assert.deepEqual(nextSlots('2026-12-10', 2), ['2026-12-14', '2026-12-17']);
    mk('t-a', { createdAt: '2026-12-01T10:00:00Z' });
    mk('t-b', { createdAt: '2026-12-02T10:00:00Z' });
    assert.equal(draftNeeded(), false);
    // Perşembe 05:00 TR: saat erken
    assert.equal(releaseDue(new Date('2026-12-10T02:00:00Z')).released, null);
    // Perşembe 08:41 TR: en eski yazı onaylanır, tarih damgalanır
    const r1 = releaseDue(new Date('2026-12-10T05:41:00Z'));
    assert.equal(r1.released.slug, 't-a');
    const a = getDraft('t-a');
    assert.ok(a.approved && !a.contentHtml.includes('__YAYIN__') && /Yayın tarihi: \d+ \S+ \d{4}/.test(a.contentHtml));
    assert.ok(!a.contentData.includes('4 Aralık') && a.blocks[0].data.text.includes('Yayın tarihi: '));
    // Aynı gün tekrar: ikinci yazı bırakılmaz
    assert.equal(releaseDue(new Date('2026-12-10T13:00:00Z')).released, null);
    // Pazartesi geldi ama t-a hâlâ yayınlanmadı (sunucu kapalı): birikme yok
    assert.equal(releaseDue(new Date('2026-12-14T06:00:00Z')).released, null);
    assert.equal(overdueDrafts(new Date('2026-12-14T09:00:00Z')).length, 1);
    // t-a yayınlandı (senkron sildi) → Salı yakalanır (kaçan Pazartesi yuvası)
    discardDraft('t-a');
    assert.equal(releaseDue(new Date('2026-12-15T07:00:00Z')).released.slug, 't-b');
    assert.equal(draftNeeded(), true);
  } finally {
    fs.readdirSync(D).filter((x) => x.startsWith('t-')).forEach((x) => fs.rmSync(path.join(D, x), { recursive: true }));
    if (relBackup) fs.writeFileSync(REL, relBackup); else fs.rmSync(REL, { force: true });
  }
});
