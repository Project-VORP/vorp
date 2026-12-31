#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, open, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const MANIFEST = '.macos-transfer-manifest.json';
const SIZES = [0, 102400, 716799, 716800, 716801, 10485760, 104857599, 104857600, 104857601, 1073741824, 2147483648];
const usage = 'Usage: node tools/macos-transfer-fixtures.mjs <generate|verify> DIRECTORY';

async function hashFile(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

async function collectFiles(root, relative = '') {
  const files = [];
  for (const entry of await readdir(path.join(root, relative), { withFileTypes: true })) {
    const name = relative ? `${relative}/${entry.name}` : entry.name;
    if (name === MANIFEST) continue;
    if (entry.isDirectory()) files.push(...await collectFiles(root, name));
    else if (entry.isFile()) files.push(name);
    else throw new Error(`unsupported filesystem entry: ${name}`);
  }
  return files.sort();
}

async function createFixture(file, size) {
  await mkdir(path.dirname(file), { recursive: true });
  const handle = await open(file, 'wx');
  try {
    await handle.truncate(size);
    if (size) await handle.write(Buffer.from([0x21]), 0, 1, size - 1);
  } finally {
    await handle.close();
  }
}

async function generate(directory) {
  await mkdir(directory);
  const fixtures = SIZES.map(size => ({ path: `sizes/${String(size).padStart(10, '0')}.bin`, size }));
  for (let i = 0; i < 128; i++) {
    const number = String(i + 1).padStart(3, '0');
    fixtures.push({ path: `nested/层-${String((i % 8) + 1).padStart(2, '0')}/子📁-${String((i % 4) + 1).padStart(2, '0')}/文件-é-${number}.bin`, size: 102400 });
  }
  for (const fixture of fixtures) {
    const file = path.join(directory, ...fixture.path.split('/'));
    await createFixture(file, fixture.size);
    fixture.sha256 = await hashFile(file);
  }
  await writeFile(path.join(directory, MANIFEST), `${JSON.stringify({ version: 1, files: fixtures }, null, 2)}\n`, { flag: 'wx' });
  console.log(`Generated ${fixtures.length} files in ${directory}`);
}

async function verify(directory) {
  const manifest = JSON.parse(await readFile(path.join(directory, MANIFEST), 'utf8'));
  if (manifest.version !== 1 || !Array.isArray(manifest.files)) throw new Error('unsupported or invalid manifest');
  const expected = new Map();
  for (const file of manifest.files) {
    if (typeof file.path !== 'string' || file.path.includes('\\') || path.posix.isAbsolute(file.path) || path.win32.isAbsolute(file.path) || file.path.split('/').some(part => !part || part === '.' || part === '..') || !Number.isSafeInteger(file.size) || file.size < 0 || !/^[a-f0-9]{64}$/.test(file.sha256) || expected.has(file.path)) {
      throw new Error(`invalid or duplicate manifest path: ${file.path}`);
    }
    expected.set(file.path, file);
  }
  const actual = await collectFiles(directory);
  const errors = [];
  for (const name of actual) if (!expected.has(name)) errors.push(`unexpected file: ${name}`);
  for (const [name, fixture] of expected) {
    if (!actual.includes(name)) {
      errors.push(`missing file: ${name}`);
      continue;
    }
    const file = path.join(directory, ...name.split('/'));
    const info = await lstat(file);
    if (!info.isFile() || info.size !== fixture.size) errors.push(`size/type mismatch: ${name}`);
    else if (await hashFile(file) !== fixture.sha256) errors.push(`SHA-256 mismatch: ${name}`);
  }
  if (errors.length) throw new Error(errors.join('\n'));
  console.log(`Verified ${expected.size} files in ${directory}`);
}

const [mode, argument, ...extra] = process.argv.slice(2);
if (!['generate', 'verify'].includes(mode) || !argument || extra.length) {
  console.error(usage);
  process.exitCode = 2;
} else {
  const directory = path.resolve(argument);
  try {
    if (mode === 'generate') await generate(directory);
    else await verify(directory);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
