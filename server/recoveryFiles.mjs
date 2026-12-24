// Read only the three columns emitted by attachment_rows, not user data.
// A successful source check emits a list of safe relative paths for tar.
import { createHash } from 'node:crypto';
import { lstat, readFile, readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';

async function verify() {
  const target = process.argv[2];
  const source = target === '';
  if (!process.env.UPLOAD_DIR || (!source && !/^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(target ?? ''))) {
    throw new Error('Invalid verification parameters');
  }
  const base = resolve(process.env.UPLOAD_DIR);
  const directory = source ? base : join(base, 'restore-' + target);
  if (!(await lstat(directory)).isDirectory()) throw new Error('Expected a private upload directory');
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const seen = new Set();
  for await (const line of input) {
    const match = /^([0-9a-f]{64}),([1-9][0-9]{0,6}),([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\.webp)$/i.exec(line);
    if (!match || seen.has(match[3])) throw new Error('Invalid attachment manifest');
    const [, digest, bytes, key] = match;
    const path = join(directory, key);
    const file = await lstat(path);
    if (!file.isFile() || file.size !== Number(bytes) || file.size > 5 * 1024 * 1024) {
      throw new Error('Missing or mismatched attachment');
    }
    const actual = createHash('sha256').update(await readFile(path)).digest('hex');
    if (actual !== digest.toLowerCase()) throw new Error('Attachment digest mismatch');
    seen.add(key);
    if (source) process.stdout.write('./' + key + '\n');
  }
  if (!source && (await readdir(directory)).length !== seen.size) {
    throw new Error('Unexpected files in restored directory');
  }
}

try {
  await verify();
} catch (error) {
  // Avoid emitting a private filename even if the filesystem includes it in an error.
  console.error('Attachment verification failed:', error.code ?? error.message);
  process.exitCode = 1;
}
