import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { delimiter, join, dirname } from 'node:path';
import { gzipSync } from 'node:zlib';
import { promisify } from 'node:util';
import { Pool } from 'pg';
import { snapshot } from './verify-recovery';

const execute = promisify(execFile);

// Source each real script under a shell function that replaces *only* docker
// compose exec. The child commands run against the disposable cluster, never a
// daemon, .env file, application volume or existing database.
const localCompose = `
  docker() {
    [ "$1 $2 $3" = "compose exec -T" ] || return 97
    case "$4" in db|app) shift 4 ;; *) return 98 ;; esac
    "$@"
  }
  . "$0"
`;

export async function verifyArchives(
  original: Pool, options: { root: string; port: number; password: string; tools: string },
) {
  const { root, port, password, tools } = options;
  const directory = join(root, 'private backup');
  const upload = join(root, 'uploads');
  const shell = process.env.TEST_SH ?? 'sh';
  const env = {
    ...process.env,
    PGHOST: '127.0.0.1', PGPORT: String(port), PGPASSWORD: password, PGUSER: 'postgres',
    PGDATABASE: 'ninegrid_test', POSTGRES_DB: 'ninegrid_test', POSTGRES_USER: 'postgres',
    PATH: [tools, dirname(process.execPath), process.env.PATH].join(delimiter), UPLOAD_DIR: upload,
  };
  // A preexisting subdirectory and an unreferenced file must not be copied.
  await mkdir(join(upload, 'restore_previous'));
  await writeFile(join(upload, 'restore_previous', 'private.txt'), 'not part of this archive');
  await writeFile(join(upload, 'orphan.webp'), 'unreferenced');
  const before = await snapshot(original);
  const run = (script: string, args: string[], destination = '') => execute(shell,
    ['-c', localCompose, 'scripts/' + script + '-db.sh', ...args],
    { env: { ...env, RESTORE_DB: destination }, windowsHide: true, timeout: 60_000 });
  await run('backup', [directory]);
  const entries = await readdir(directory);
  assert.equal(entries.length, 3);
  const name = entries.find(path => path.endsWith('.dump'));
  assert(name);
  const stem = name.slice(0, -5);
  const archive = stem + '.attachments.tar.gz';
  const manifest = join(directory, stem + '.sha256');
  const pair = [join(directory, name), join(directory, archive)];
  const restore = (target: string) => run('restore', pair, target);
  const databases = async () => (await original.query('SELECT datname FROM pg_database ORDER BY datname')).rows;
  const previous = await databases();
  await assert.rejects(restore('ninegrid_test'), /Refusing to restore/);
  await assert.rejects(restore('wrong-name'), /safe database name/);
  const good = await readFile(manifest);
  await writeFile(manifest, 'incomplete');
  await assert.rejects(restore('invalid_set'), /checksum mismatch/);
  await writeFile(manifest, good);
  await assert.rejects(run('restore', [pair[0], manifest], 'wrong_pair'), /matching database/);
  assert.deepEqual(await databases(), previous);
  const destination = 'verified_bundle';
  const { stdout } = await restore(destination);
  assert.match(stdout, /Verified isolated database/);
  await assert.rejects(restore(destination));
  // A valid outer checksum is insufficient when the tar and DB disagree.
  const empty = gzipSync(Buffer.alloc(1024));
  const previousArchive = await readFile(pair[1]);
  const sum = (data: Buffer) => createHash('sha256').update(data).digest('hex');
  try {
    await writeFile(pair[1], empty);
    await writeFile(manifest, `${sum(await readFile(pair[0]))}  ${name}\n${sum(empty)}  ${archive}\n`);
    await assert.rejects(restore('missing_bytes'), /Attachment verification failed/);
  } finally {
    await writeFile(pair[1], previousArchive);
    await writeFile(manifest, good);
  }
  const copy = new Pool({ host: '127.0.0.1', port, password, user: 'postgres', database: destination });
  try {
    // The backup excludes sessions. The restore also purges them for older archives.
    assert.equal((await copy.query('SELECT count(*)::int AS n FROM user_sessions')).rows[0].n, 0);
    const recovered = await snapshot(copy, { emptySessions: true });
    assert.deepEqual(recovered, { ...before, user_sessions: { rows: 0, sha256: createHash('sha256').digest('hex') } });
    const expected = await copy.query('SELECT storage_key,sha256 FROM attachments ORDER BY storage_key');
    const folder = join(upload, 'restore-' + destination);
    assert.deepEqual((await readdir(folder)).sort(), expected.rows.map(x => x.storage_key).sort());
    for (const item of expected.rows) {
      assert.equal(createHash('sha256').update(await readFile(join(folder, item.storage_key))).digest('hex'), item.sha256);
    }
  } finally { await copy.end(); }
  // No attachment rows is a valid backup. Verify a second restore with an
  // empty archive and ensure the previous restore directory is not included.
  const savedUpload = env.UPLOAD_DIR;
  const noFiles = join(root, 'no-files');
  await mkdir(noFiles);
  const emptySource = new Pool({ host: '127.0.0.1', port, password, user: 'postgres', database: 'missing_bytes' });
  try {
    await emptySource.query('DELETE FROM attachments');
    env.POSTGRES_DB = 'missing_bytes';
    env.UPLOAD_DIR = noFiles;
    const blankFolder = join(root, 'blank-set');
    await run('backup', [blankFolder]);
    const blankName = (await readdir(blankFolder)).find(path => path.endsWith('.dump'));
    assert(blankName);
    await run('restore', [join(blankFolder, blankName),
      join(blankFolder, blankName.replace(/\.dump$/, '.attachments.tar.gz'))], 'no_attachments');
    assert.deepEqual(await readdir(join(noFiles, 'restore-no_attachments')), []);
  } finally {
    await emptySource.end();
    env.UPLOAD_DIR = savedUpload;
    env.POSTGRES_DB = 'ninegrid_test';
  }
  assert.deepEqual(await snapshot(original), before);
  // Reject corruption before publishing the final manifest, even if the file size matches.
  const { storage_key: key } = (await original.query('SELECT storage_key FROM attachments LIMIT 1')).rows[0];
  const path = join(upload, key);
  const bytes = await readFile(path);
  const broken = Buffer.from(bytes);
  broken[0] ^= 1;
  const failed = join(root, 'failed backup');
  try {
    await writeFile(path, broken);
    await assert.rejects(run('backup', [failed]), /Attachment digest mismatch/);
    assert.deepEqual(await readdir(failed), []);
  } finally { await writeFile(path, bytes); }
}
