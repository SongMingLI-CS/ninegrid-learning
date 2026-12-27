import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { compareAssistant } from './assistant';

function read(directory:string, name:string) {
  const path=join(directory,name);
  const file=lstatSync(path);
  if (!file.isFile() || file.size<1 || file.size>2_000_000) throw Error('需要 2 MB 内的非空普通文件');
  const bytes=readFileSync(path);
  if (bytes.length!==file.size || bytes.subarray(0,3).equals(Buffer.from([239,187,191])) && name.endsWith('.json'))
    throw Error('JSON 需要无 BOM 的 UTF-8 编码');
  return new TextDecoder('utf-8',{fatal:true}).decode(bytes);
}

try {
  const [dir,...extra]=process.argv.slice(2);
  if (!dir || extra.length) throw Error('需要一个目录参数');
  const result=compareAssistant(read(dir,'samples.json'),JSON.parse(read(dir,'assistant.json')),
    read(dir,'model.csv'),read(dir,'replay.csv'));
  console.log(JSON.stringify(result,null,2));
} catch {
  // Neither input strings nor filesystem paths belong in a shared test log.
  console.error('复核失败。请按 docs/local-review.md 检查目录、文件编码、样本摘要、判定、证据和回放状态。');
  process.exitCode=1;
}
