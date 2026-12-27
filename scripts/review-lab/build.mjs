import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { build } from 'vite';

// The standalone bundles always load the production React runtime.
process.env.NODE_ENV = 'production';
const source = name => fileURLToPath(new URL(name, import.meta.url));
const destination = source('../../dist-review/');
const hash = (s, encoding = 'hex') => createHash('sha256').update(s).digest(encoding);
const input = (await readFile(source('samples.json'), 'utf8')).replaceAll('\r\n', '\n');
if (hash(input) !== '415132b6874a8e465af8dd1acf506c41283579513bb14331213fbffb783c3447')
  throw Error('Review the sample changes and update the dataset version before building');

async function standalone(entry, stylesheet, name, filename, title) {
  const bundle = await build({
    configFile: false, envFile: false, publicDir: false, logLevel: 'warn',
    define: { 'process.env.NODE_ENV': JSON.stringify('production') },
    build: {
      write: false, target: 'es2022', minify: 'esbuild',
      lib: { entry: source(entry), name, formats: ['iife'] },
    },
  });
  const output = (Array.isArray(bundle) ? bundle[0] : bundle).output;
  if (output.length !== 1 || output[0].type !== 'chunk') throw Error('Expected standalone JavaScript');
  const js = output[0].code.replaceAll('\r\n','\n');
  const css = (await readFile(source(stylesheet),'utf8')).replaceAll('\r\n','\n');
  if (/<\/script/i.test(js) || /<\/style/i.test(css)) throw Error('Invalid inline content');
  const policy = [
    "default-src 'none'", "script-src 'sha256-" + hash(js,'base64') + "'",
    "style-src 'sha256-" + hash(css,'base64') + "'", "img-src data:", "connect-src 'none'",
    "form-action 'none'", "base-uri 'none'", "worker-src 'none'", "frame-src 'none'",
  ].join('; ');
  const page = `<!doctype html><html lang="zh-CN"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${policy}">
<title>九格行动 · ${title}</title><link rel="icon" href="data:,">
<style>${css}</style></head><body><div id="app"></div><script>${js}</script></body></html>`;
  await mkdir(destination,{ recursive: true });
  await writeFile(source('../../dist-review/' + filename), page);
  console.log('Built dist-review/' + filename, hash(page));
}
await standalone('main.tsx', 'style.css', 'LocalReview', 'index.html', '本地复核台');
await standalone('report.tsx', 'report.css', 'LocalReport', 'report.html', '本地模型评分对照');
