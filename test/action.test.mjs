import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { run, globToRegExp, mergeNotes, notesSection } from '../src/main.mjs';

const sha = b => createHash('sha256').update(b).digest('hex');
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });
const TX = 'WOQK2Y3V4P6QDN3CKV4MCOXJSHW5PX4Z3N35LL5MS7QMZCOTCPIA';

function fakeWorld({ existingHashes = [], oldAssets = [], batchMax = 0 } = {}) {
  const files = { 'app-linux.tar.gz': Buffer.from('linux build'), 'app.exe': Buffer.from('windows build') };
  const tarball = Buffer.from('source tarball bytes');
  const calls = [];
  let assets = [
    { id: 1, name: 'app-linux.tar.gz', url: 'https://api.github.com/repos/o/r/releases/assets/1' },
    { id: 2, name: 'app.exe', url: 'https://api.github.com/repos/o/r/releases/assets/2' },
    ...oldAssets,
  ];
  const release = { id: 7, tag_name: 'v1.0.0', body: 'Changelog', upload_url: 'https://uploads.github.com/repos/o/r/releases/7/assets{?name,label}', tarball_url: 'https://api.github.com/repos/o/r/tarball/v1.0.0' };
  const fetchImpl = async (url, opts = {}) => {
    const m = opts.method || 'GET';
    calls.push({ m, url, opts });
    if (url.endsWith('/releases/tags/v1.0.0')) return json(release);
    if (url.startsWith('https://api.github.com/') && url.includes('/releases/7/assets?')) return json(assets);
    const a = url.match(/releases\/assets\/(\d+)$/);
    if (a && m === 'GET') { const x = assets.find(z => z.id == a[1]); return new Response(x.data || files[x.name]); }
    if (a && m === 'DELETE') { assets = assets.filter(z => z.id != a[1]); return new Response(null, { status: 204 }); }
    if (url === release.tarball_url) return new Response(tarball);
    if (url.startsWith('https://uploads.github.com/')) { const name = decodeURIComponent(url.split('name=')[1]); const id = 100 + assets.length + Math.floor(Math.random() * 1e6); assets.push({ id, name, data: opts.body, url: `https://api.github.com/repos/o/r/releases/assets/${id}` }); return json({ name }, 201); }
    if (url.endsWith('/releases/7') && m === 'PATCH') { release.body = JSON.parse(opts.body).body; return json(release); }
    if (url.endsWith('/batch.php')) {
      assert.equal(opts.headers.Authorization, 'Bearer kq_test');
      const hs = JSON.parse(opts.body).hashes;
      if (batchMax && hs.length > batchMax) return json({ error: 'too many', max: batchMax }, 413);
      const ex = hs.filter(h => existingHashes.includes(h)), nw = hs.filter(h => !existingHashes.includes(h));
      return json({ existing: ex.map(h => ({ hash: h, txid: TX })),
        batch: nw.length ? { scheme: 'kerbiq-merkle-v1', root: 'ab'.repeat(32), size: nw.length, chain: { txid: TX, round: 1 }, inclusion: {}, issuedBy: 'kerbiq.de', issuedAt: 'x' } : null,
        leaves: nw.map((h, i) => ({ hash: h, index: i, path: [] })) }, nw.length ? 201 : 200);
    }
    if (url.includes('/proof.php?hash=')) return json({ kerbiq: 1, hash: { alg: 'sha256', value: url.split('=')[1] }, file: null, chain: { txid: TX } });
    throw new Error('unexpected ' + m + ' ' + url);
  };
  return { fetchImpl, calls, files, tarball, release, get assets() { return assets; } };
}

async function envFor(extra = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'kq-'));
  const ev = join(dir, 'event.json');
  await writeFile(ev, JSON.stringify({ release: { tag_name: 'v1.0.0' } }));
  return { dir, env: { 'INPUT_API-KEY': 'kq_test', 'INPUT_GITHUB-TOKEN': 'ghs_x', GITHUB_REPOSITORY: 'o/r', GITHUB_EVENT_PATH: ev, RUNNER_TEMP: dir, GITHUB_WORKSPACE: dir, GITHUB_OUTPUT: join(dir, 'out'), GITHUB_STEP_SUMMARY: join(dir, 'sum'), ...extra } };
}

test('stamps assets + source archive in one batch and attaches proofs', async () => {
  const w = fakeWorld(); const { env, dir } = await envFor();
  const r = await run({ env, fetchImpl: w.fetchImpl, log: () => {} });
  assert.equal(r.txid, TX);
  assert.equal(r.files.length, 3);
  assert.equal(w.calls.filter(c => c.url.endsWith('/batch.php')).length, 1);
  const names = w.assets.map(a => a.name);
  for (const n of ['app-linux.tar.gz.kerbiq.json', 'app.exe.kerbiq.json', 'r-v1.0.0-source.tar.gz', 'r-v1.0.0-source.tar.gz.kerbiq.json']) assert.ok(names.includes(n), n);
  const p = JSON.parse(w.assets.find(a => a.name === 'app.exe.kerbiq.json').data.toString());
  assert.equal(p.hash.value, sha(w.files['app.exe']));
  assert.equal(p.merkle.scheme, 'kerbiq-merkle-v1');
  assert.deepEqual(p.file, { name: 'app.exe', size: w.files['app.exe'].length });
  assert.equal(r.files.find(f => f.name === 'r-v1.0.0-source.tar.gz').hash, sha(w.tarball));
  assert.match(w.release.body, /^Changelog\n\n<!-- kerbiq:start -->/);
  assert.match(w.release.body, new RegExp(`kerbiq.eu/p/${sha(w.files['app.exe'])}`));
  const out = await readFile(join(dir, 'out'), 'utf8');
  assert.match(out, new RegExp(`txid=${TX}`)); assert.match(out, /count=3/);
  assert.match(await readFile(join(dir, 'sum'), 'utf8'), /Timestamped on Algorand/);
  assert.ok(!w.calls.some(c => String(c.opts.body || '').includes('linux build')), 'file contents never sent to KERBIQ');
});

test('re-run replaces proofs, reuses attached source archive, keeps one notes section', async () => {
  const w = fakeWorld(); const { env } = await envFor();
  await run({ env, fetchImpl: w.fetchImpl, log: () => {} });
  const before = w.assets.length;
  await run({ env, fetchImpl: w.fetchImpl, log: () => {} });
  assert.equal(w.assets.length, before);
  assert.equal(w.calls.filter(c => c.url.endsWith('/tarball/v1.0.0')).length, 1);
  assert.equal(w.release.body.split('<!-- kerbiq:start -->').length, 2);
});

test('already stamped hashes get their existing proof', async () => {
  const w0 = fakeWorld();
  const w = fakeWorld({ existingHashes: [sha(w0.files['app.exe'])] }); const { env } = await envFor();
  const r = await run({ env, fetchImpl: w.fetchImpl, log: () => {} });
  assert.equal(r.files.length, 3);
  assert.ok(w.calls.some(c => c.url.includes('/proof.php?hash=')));
});

test('splits when plan batch limit is lower', async () => {
  const w = fakeWorld({ batchMax: 2 }); const { env } = await envFor();
  const r = await run({ env, fetchImpl: w.fetchImpl, log: () => {} });
  assert.equal(r.files.length, 3);
  assert.equal(w.calls.filter(c => c.url.endsWith('/batch.php')).length, 3);
});

test('local files only (no release): writes proofs next to files', async () => {
  const w = fakeWorld(); const { env, dir } = await envFor({ GITHUB_EVENT_PATH: '', 'INPUT_FILES': 'dist/**/*.zip' });
  await mkdir(join(dir, 'dist', 'sub'), { recursive: true });
  await writeFile(join(dir, 'dist', 'a.zip'), 'A'); await writeFile(join(dir, 'dist', 'sub', 'b.zip'), 'B'); await writeFile(join(dir, 'dist', 'c.txt'), 'C');
  const r = await run({ env, fetchImpl: w.fetchImpl, log: () => {} });
  assert.deepEqual(r.files.map(f => f.name).sort(), ['a.zip', 'b.zip']);
  assert.equal(JSON.parse(await readFile(join(dir, 'dist', 'sub', 'b.zip.kerbiq.json'), 'utf8')).hash.value, sha('B'));
});

test('missing key fails clearly', async () => {
  const { env } = await envFor({ 'INPUT_API-KEY': '' });
  await assert.rejects(run({ env, fetchImpl: async () => { throw new Error('no'); }, log: () => {} }), /api-key/);
});

test('glob', () => {
  assert.ok(globToRegExp('dist/*.zip').test('dist/a.zip'));
  assert.ok(!globToRegExp('dist/*.zip').test('dist/x/a.zip'));
  assert.ok(globToRegExp('**/*.whl').test('a/b/c.whl'));
  assert.ok(globToRegExp('**/*.whl').test('c.whl'));
  assert.ok(globToRegExp('file?.txt').test('file1.txt'));
});

test('mergeNotes replaces own section only', () => {
  const s1 = notesSection([{ name: 'a', hash: 'a'.repeat(64) }], TX);
  const b = mergeNotes('Intro\n<!-- kerbiq:start -->old<!-- kerbiq:end -->\nOutro', s1);
  assert.ok(b.startsWith('Intro\n<!-- kerbiq:start -->')); assert.ok(b.endsWith('\nOutro'));
  assert.equal(mergeNotes('', s1), s1);
});
