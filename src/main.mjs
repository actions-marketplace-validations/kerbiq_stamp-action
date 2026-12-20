// KERBIQ Stamp Release – zero-dependency GitHub Action (Node 24).
// Hashes release assets (and the tag's source archive) locally, anchors all hashes in ONE Algorand
// transaction via the KERBIQ batch API (Merkle tree), and attaches one .kerbiq.json proof per file.
// Only SHA-256 hashes are sent to KERBIQ, never file contents.
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { readFile, writeFile, readdir, stat, mkdir, appendFile } from 'node:fs/promises';
import { join, relative, basename, sep } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export const SITE = 'https://kerbiq.eu';
const HEX64 = /^[a-f0-9]{64}$/;
const UA = 'kerbiq-stamp-action/1';
const MARK_START = '<!-- kerbiq:start -->', MARK_END = '<!-- kerbiq:end -->';

// ---------- small helpers ----------
export function input(env, name, def = '') {
  const v = env[`INPUT_${name.replace(/ /g, '_').toUpperCase()}`];
  return v === undefined || v === '' ? def : v.trim();
}
const bool = v => /^(true|yes|1|on)$/i.test(String(v));
export const proofPage = (hash, name) => `${SITE}/p/${hash}` + (name ? `?name=${encodeURIComponent(name)}` : '');

export function hashFile(path) {
  return new Promise((resolve, reject) => {
    const h = createHash('sha256');
    createReadStream(path).on('error', reject).on('data', c => h.update(c)).on('end', () => resolve(h.digest('hex')));
  });
}

/** Minimal glob: ** (any dirs), * and ? (within one path segment). Patterns are relative, forward slashes. */
export function globToRegExp(pattern) {
  let re = '';
  const p = pattern.replace(/\\/g, '/').replace(/^\.\//, '');
  for (let i = 0; i < p.length; i++) {
    const c = p[i];
    if (c === '*' && p[i + 1] === '*') {
      if (p[i + 2] === '/') { re += '(?:.*/)?'; i += 2; } else { re += '.*'; i += 1; }
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

export async function expandGlobs(root, patterns) {
  const res = patterns.map(globToRegExp);
  const out = [];
  const walk = async dir => {
    for (const e of await readdir(dir, { withFileTypes: true })) {
      if (e.name === '.git' || e.name === 'node_modules') continue;
      const full = join(dir, e.name);
      if (e.isDirectory()) await walk(full);
      else if (e.isFile()) {
        const rel = relative(root, full).split(sep).join('/');
        if (!rel.endsWith('.kerbiq.json') && res.some(r => r.test(rel))) out.push(full);
      }
    }
  };
  await walk(root);
  return out.sort();
}

// ---------- GitHub REST ----------
export function github({ token, apiUrl = 'https://api.github.com', fetchImpl = fetch }) {
  const headers = { ...(token ? { 'Authorization': `Bearer ${token}` } : {}), 'Accept': 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': UA };
  const call = async (method, url, { body, accept, raw, contentType } = {}) => {
    const h = { ...headers };
    if (accept) h.Accept = accept;
    if (body !== undefined) h['Content-Type'] = contentType || 'application/json';
    const r = await fetchImpl(url.startsWith('http') ? url : apiUrl + url, {
      method, headers: h, redirect: 'follow',
      body: body === undefined ? undefined : (contentType ? body : JSON.stringify(body)),
    });
    if (raw) { if (!r.ok) throw new Error(`GitHub ${method} ${url}: HTTP ${r.status}`); return r; }
    const text = await r.text();
    const data = text ? JSON.parse(text) : null;
    if (!r.ok) {
      const e = new Error(`GitHub ${method} ${url}: HTTP ${r.status} ${data?.message || ''}`.trim());
      e.status = r.status; throw e;
    }
    return data;
  };
  return {
    call,
    async releaseByTag(repo, tag) { return call('GET', `/repos/${repo}/releases/tags/${encodeURIComponent(tag)}`); },
    async assets(repo, id) {
      const all = [];
      for (let page = 1; ; page++) {
        const list = await call('GET', `/repos/${repo}/releases/${id}/assets?per_page=100&page=${page}`);
        all.push(...list);
        if (list.length < 100) return all;
      }
    },
    async download(url, dest, accept = 'application/octet-stream') {
      const r = await call('GET', url, { accept, raw: true });
      await pipeline(Readable.fromWeb(r.body), createWriteStream(dest));
    },
    async deleteAsset(repo, id) { await call('DELETE', `/repos/${repo}/releases/assets/${id}`); },
    async upload(release, name, data, contentType = 'application/json') {
      const base = release.upload_url.replace(/\{.*\}$/, '');
      return call('POST', `${base}?name=${encodeURIComponent(name)}`, { body: data, contentType });
    },
    async updateRelease(repo, id, patch) { return call('PATCH', `/repos/${repo}/releases/${id}`, { body: patch }); },
  };
}

// ---------- KERBIQ API ----------
export function proofFromBatch(batch, leaf) {
  const { scheme, root, size, ...base } = batch;
  return { kerbiq: 1, hash: { alg: 'sha256', value: leaf.hash },
    merkle: { scheme, root, size, index: leaf.index, path: leaf.path }, file: null, ...base };
}

export async function stampHashes(hashes, { apiKey, apiUrl, fetchImpl = fetch }) {
  const list = [...new Set(hashes)];
  let size = 10000;
  const proofs = new Map(), batches = [], existing = [];
  for (let i = 0; i < list.length;) {
    const chunk = list.slice(i, i + size);
    const r = await fetchImpl(`${apiUrl}/batch.php`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json', 'User-Agent': UA },
      body: JSON.stringify({ hashes: chunk }),
    });
    const body = await r.json().catch(() => ({}));
    if (r.status === 413 && body.max && body.max < chunk.length) { size = body.max; continue; }
    if (!r.ok) throw new Error(`KERBIQ API: ${body.error || `HTTP ${r.status}`}`);
    if (body.batch) { batches.push(body.batch); for (const l of body.leaves) proofs.set(l.hash, proofFromBatch(body.batch, l)); }
    for (const e of body.existing || []) {
      existing.push(e.hash);
      const p = await fetchImpl(`${apiUrl}/proof.php?hash=${e.hash}`, { headers: { 'User-Agent': UA } });
      if (!p.ok) throw new Error(`KERBIQ API: could not fetch existing proof for ${e.hash} (HTTP ${p.status})`);
      proofs.set(e.hash, await p.json());
    }
    i += chunk.length;
  }
  return { proofs, batches, existing };
}

// ---------- release notes ----------
export function notesSection(items, txid) {
  const rows = items.map(f => `| \`${f.name.replace(/[|`]/g, '')}\` | \`${f.hash.slice(0, 16)}…\` | [proof](${proofPage(f.hash, f.name)}) |`).join('\n');
  return `${MARK_START}
### [![Timestamped by KERBIQ](${SITE}/assets/badge.svg)](${SITE}/) Timestamped on Algorand

${items.length === 1 ? 'This file was' : `These ${items.length} files were`} stamped with [KERBIQ](${SITE}/): each SHA-256 hash is anchored in Algorand transaction \`${txid}\`. Every file has a \`.kerbiq.json\` proof attached that anyone can check, without trusting KERBIQ: \`npx kerbiq verify <file>.kerbiq.json <file>\`.

| File | SHA-256 | Proof |
| --- | --- | --- |
${rows}
${MARK_END}`;
}

export function mergeNotes(body, section) {
  body = body || '';
  const a = body.indexOf(MARK_START), b = body.indexOf(MARK_END);
  if (a !== -1 && b > a) return body.slice(0, a) + section + body.slice(b + MARK_END.length);
  return (body.trimEnd() ? body.trimEnd() + '\n\n' : '') + section;
}

// ---------- main ----------
export async function run({ env = process.env, fetchImpl = fetch, log = console.log } = {}) {
  const apiKey = input(env, 'api-key');
  if (!apiKey) throw new Error('Input "api-key" is missing. Add your KERBIQ key as a secret (free key: https://kerbiq.eu/en/api-key/) and pass api-key: ${{ secrets.KERBIQ_API_KEY }}.');
  log(`::add-mask::${apiKey}`);
  const apiUrl = input(env, 'api-url', 'https://kerbiq.de/api/v1').replace(/\/$/, '');
  const repo = env.GITHUB_REPOSITORY;
  const workspace = env.GITHUB_WORKSPACE || process.cwd();
  const tmp = join(env.RUNNER_TEMP || '/tmp', 'kerbiq');
  await mkdir(tmp, { recursive: true });
  const gh = github({ token: input(env, 'github-token'), apiUrl: env.GITHUB_API_URL || 'https://api.github.com', fetchImpl });

  // 1. Which release?
  let event = {};
  try { if (env.GITHUB_EVENT_PATH) event = JSON.parse(await readFile(env.GITHUB_EVENT_PATH, 'utf8')); } catch {}
  let tag = input(env, 'tag') || event.release?.tag_name || (env.GITHUB_REF_TYPE === 'tag' ? env.GITHUB_REF_NAME : '');
  let release = null;
  if (tag && repo) {
    try { release = await gh.releaseByTag(repo, tag); }
    catch (e) { if (e.status !== 404) throw e; log(`::warning::No published release for tag ${tag} found; stamping local files only.`); }
  }

  // 2. Collect files: {name, path, kind}
  const files = [];
  const globs = input(env, 'files').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  if (globs.length) {
    const found = await expandGlobs(workspace, globs);
    if (!found.length) log(`::warning::No files matched: ${globs.join(', ')}`);
    for (const p of found) files.push({ name: basename(p), path: p, kind: 'local' });
  }
  let assets = [];
  if (release) {
    assets = await gh.assets(repo, release.id);
    const srcName = `${repo.split('/')[1]}-${tag.replace(/[^A-Za-z0-9._-]/g, '_')}-source.tar.gz`;
    if (bool(input(env, 'release-assets', 'true'))) {
      for (const a of assets) {
        if (a.name.endsWith('.kerbiq.json') || a.name === srcName || files.some(f => f.name === a.name)) continue;
        const dest = join(tmp, a.name);
        await gh.download(a.url, dest);
        files.push({ name: a.name, path: dest, kind: 'asset' });
      }
    }
    if (bool(input(env, 'source-archive', 'true')) && !files.some(f => f.name === srcName)) {
      const dest = join(tmp, srcName);
      const old = assets.find(a => a.name === srcName);
      // Re-run: reuse the attached archive, GitHub's generated archives are not guaranteed byte-stable.
      if (old) await gh.download(old.url, dest);
      else await gh.download(release.tarball_url, dest, 'application/vnd.github+json');
      files.push({ name: srcName, path: dest, kind: old ? 'asset' : 'source' });
    }
  }
  if (!files.length) throw new Error(release ? 'Nothing to stamp: the release has no assets and source-archive is off.' : 'Nothing to stamp: no release found for this run and no files matched. Trigger on "release: published", set "tag", or set "files".');
  const names = new Set();
  for (const f of files) {
    if (names.has(f.name)) throw new Error(`Two files are named ${f.name}; proof files would overwrite each other.`);
    names.add(f.name);
  }

  // 3. Hash locally, stamp all hashes in one batch
  for (const f of files) f.hash = await hashFile(f.path);
  log(`Stamping ${files.length} file(s) in one Merkle batch …`);
  const res = await stampHashes(files.map(f => f.hash), { apiKey, apiUrl, fetchImpl });
  for (const f of files) {
    f.proof = res.proofs.get(f.hash);
    if (!f.proof) throw new Error(`No proof returned for ${f.name}`);
    f.proof.file = { name: f.name, size: (await stat(f.path)).size };
    f.proofName = `${f.name}.kerbiq.json`;
    const out = f.kind === 'local' ? `${f.path}.kerbiq.json` : join(tmp, f.proofName);
    await writeFile(out, JSON.stringify(f.proof, null, 2));
    f.proofPath = out;
    log(`${res.existing.includes(f.hash) ? 'already stamped' : 'stamped'}  ${f.name}  ${f.hash}  ->  ${proofPage(f.hash, f.name)}`);
  }
  const txid = res.batches[0]?.chain?.txid || files[0].proof.chain?.txid || '';
  const root = res.batches[0]?.root || '';

  // 4. Attach to the release
  if (release && bool(input(env, 'upload', 'true'))) {
    const byName = new Map(assets.map(a => [a.name, a]));
    for (const f of files) {
      if (f.kind === 'source') await gh.upload(release, f.name, await readFile(f.path), 'application/gzip');
      const old = byName.get(f.proofName);
      if (old) await gh.deleteAsset(repo, old.id);
      await gh.upload(release, f.proofName, Buffer.from(JSON.stringify(f.proof, null, 2)));
    }
    log(`Attached ${files.length} proof file(s) to release ${tag}.`);
  }
  if (release && bool(input(env, 'release-notes', 'true'))) {
    await gh.updateRelease(repo, release.id, { body: mergeNotes(release.body, notesSection(files, txid)) });
  }

  // 5. Outputs and job summary
  const list = files.map(f => ({ name: f.name, hash: f.hash, proof: f.proofName, page: proofPage(f.hash, f.name) }));
  if (env.GITHUB_OUTPUT) {
    const d = `kq_${Date.now()}`;
    await appendFile(env.GITHUB_OUTPUT, `txid=${txid}\nroot=${root}\ncount=${files.length}\nproofs<<${d}\n${JSON.stringify(list)}\n${d}\n`);
  }
  if (env.GITHUB_STEP_SUMMARY) {
    await appendFile(env.GITHUB_STEP_SUMMARY, notesSection(files, txid).replace(MARK_START, '').replace(MARK_END, '') + '\n');
  }
  return { txid, root, files: list };
}
