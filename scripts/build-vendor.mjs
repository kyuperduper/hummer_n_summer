#!/usr/bin/env node
/* Build the local Basic Pitch browser runtime.
 *
 *   npm run vendor
 *
 * Produces, with no CDN at run time:
 *   web/vendor/basic-pitch/basic-pitch.bundle.js   TensorFlow.js + BasicPitch
 *   web/vendor/basic-pitch/model/model.json        model topology + weights manifest
 *   web/vendor/basic-pitch/model/*.bin             model weight shards
 *   web/vendor/basic-pitch/manifest.json           versions, sizes and SHA-256s
 */
import { build } from 'esbuild';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = path.join(ROOT, 'web', 'vendor', 'basic-pitch');
const MODEL_SRC = path.join(ROOT, 'node_modules', '@spotify', 'basic-pitch', 'model');
const MODEL_OUT = path.join(OUT_DIR, 'model');

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

async function main() {
  const basicPitchPkg = readJson(path.join(ROOT, 'node_modules', '@spotify', 'basic-pitch', 'package.json'));
  const tfjsPkg = readJson(path.join(ROOT, 'node_modules', '@tensorflow', 'tfjs', 'package.json'));

  await fsp.mkdir(MODEL_OUT, { recursive: true });

  // 1. Bundle the runtime into one local ES module.
  const bundlePath = path.join(OUT_DIR, 'basic-pitch.bundle.js');
  const result = await build({
    entryPoints: [path.join(ROOT, 'scripts', 'vendor-entry.js')],
    bundle: true,
    format: 'esm',
    target: ['es2019'],
    minify: true,
    legalComments: 'none',
    outfile: bundlePath,
    metafile: true,
    define: { 'process.env.NODE_ENV': '"production"' },
    logLevel: 'warning'
  });

  // 2. Copy the model weights next to it (model.json refers to the shards by name).
  const modelFiles = (await fsp.readdir(MODEL_SRC)).filter((f) => /\.(json|bin)$/.test(f));
  for (const name of modelFiles) {
    await fsp.copyFile(path.join(MODEL_SRC, name), path.join(MODEL_OUT, name));
  }

  // 3. Manifest for the README, the service worker and the E2E check.
  const files = [];
  for (const rel of [
    'basic-pitch.bundle.js',
    ...modelFiles.map((f) => `model/${f}`)
  ]) {
    const full = path.join(OUT_DIR, rel);
    const buf = await fsp.readFile(full);
    files.push({ path: `./vendor/basic-pitch/${rel}`, bytes: buf.length, sha256: sha256(buf) });
  }
  const manifest = {
    engine: 'spotify-basic-pitch',
    basicPitchVersion: basicPitchPkg.version,
    tensorflowVersion: tfjsPkg.version,
    sampleRate: 22050,
    builtAt: new Date().toISOString(),
    files
  };
  await fsp.writeFile(path.join(OUT_DIR, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');

  const total = files.reduce((a, f) => a + f.bytes, 0);
  console.log(`basic-pitch ${basicPitchPkg.version} + tfjs ${tfjsPkg.version}`);
  for (const f of files) console.log(`  ${f.path}  ${(f.bytes / 1024).toFixed(0)} KB`);
  console.log(`  total ${(total / 1024 / 1024).toFixed(2)} MB`);
  console.log(`  bundle inputs: ${Object.keys(result.metafile.outputs).join(', ')}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
