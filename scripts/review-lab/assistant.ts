import { createHash } from 'node:crypto';
import { z } from 'zod';
import { headers, identifier, parseTable } from './costs';

const text = z.string().trim().min(1);
const reason = text.max(800).regex(/[\p{L}\p{N}]/u);
const sample = z.strictObject({ id:text, topic:text, prerequisite:text, task:text, answer:text });
const verdict = z.enum(['通过','需补证','关键错误']);
const review = z.strictObject({
  format:z.literal('ninegrid-assistant-review-v1'), dataset:text, sourceSha256:z.string().regex(/^[a-f0-9]{64}$/),
  reviewType:z.literal('assistant'), reviewers:z.literal(1), humanReviews:z.literal(0),
  blind:z.literal(false), independentPair:z.literal(false), agreement:z.null(), scope:text, rubric:text,
  rows:z.record(z.string(), z.strictObject({ verdict, reason })),
});
export const replayHeaders = ['样本编号','证据编号','应用状态码','修复后判定','提示码'];

type Outcome = '通过' | '不通过' | '需补证';
type Item = { id:string; label:z.infer<typeof verdict>; original:Outcome; replay:Outcome|null };

function summarize(items:Item[], key:'original'|'replay') {
  const acceptedPartial:string[]=[], acceptedError:string[]=[], rejectedValid:string[]=[], misplacedHold:string[]=[];
  const coverage = { 通过:0, 需补证:0, 关键错误:0 };
  let matched=0, count=0;
  for (const item of items) {
    const decision=item[key];
    if (decision===null) continue;
    const {id,label}=item;
    count++;
    coverage[label]++;
    if (decision==='需补证' && label!=='需补证') misplacedHold.push(id);
    if (label==='通过' && decision!=='通过') rejectedValid.push(id);
    if (decision==='通过' && label==='需补证') acceptedPartial.push(id);
    if (decision==='通过' && label==='关键错误') acceptedError.push(id);
    // Each sample contributes at most one match. The diagnostic lists can overlap.
    if (decision==='需补证' ? label==='需补证' : (decision==='通过')===(label==='通过')) matched++;
  }
  return { count,matched,coverage,acceptedPartial,acceptedError,rejectedValid,misplacedHold };
}

function decision(value:string) {
  if (value!=='通过' && value!=='不通过') throw Error('缺少有效的评分判定');
  return value;
}

function replayOutcome(status:string, result:string, code:string): Outcome|null {
  if (status==='200' && !code) return decision(result);
  if (status==='422' && !result && code==='REASONING_REQUIRED') return '需补证';
  if (status==='400' && !result && code==='INVALID_REQUEST') return null;
  throw Error('回放状态、判定或提示码不一致');
}

// Inputs are local synthetic samples and redacted ledgers. This function never creates human ballots.
export function compareAssistant(source:string, judgments:unknown, modelCsv:string, replayCsv:string) {
  const samples=z.array(sample).min(1).max(5000).parse(JSON.parse(source));
  const sheet=review.parse(judgments);
  identifier(sheet.dataset);
  const sha=createHash('sha256').update(source).digest('hex');
  if (sheet.sourceSha256!==sha) throw Error('样本文件摘要不匹配');
  const ids=samples.map(s=>identifier(s.id));
  if (new Set(ids).size!==ids.length || Object.keys(sheet.rows).length!==ids.length ||
      !ids.every(k=>Object.hasOwn(sheet.rows,k))) throw Error('评审未完整覆盖样本或编号重复');
  const refs=new Set<string>(), versions=new Set<string>();
  const model=new Map<string,{ref:string; original:Outcome}>();
  for (const [batch,id,name,template,shape,result,bad,action,ref] of parseTable(modelCsv,headers.model)) {
    if (!Object.hasOwn(sheet.rows,id) || model.has(id) || refs.has(identifier(ref)))
      throw Error('未知样本、重复样本或重复证据');
    if (shape!=='通过' || !['是','否'].includes(bad) || !['是','否'].includes(action))
      throw Error('需完整、有效的历史模型结果');
    versions.add(JSON.stringify([batch,name,template].map(identifier)));
    refs.add(ref);
    model.set(id,{ref,original:decision(result)});
  }
  if (model.size!==ids.length || versions.size!==1) throw Error('模型记录不全或包含多个批次、模型或模板');
  const replay=new Map<string,Outcome|null>();
  for (const [id,ref,status,result,code] of parseTable(replayCsv,replayHeaders)) {
    if (replay.has(id) || model.get(id)?.ref!==ref) throw Error('回放编号或对应证据有误');
    replay.set(id,replayOutcome(status,result,code));
  }
  if (replay.size!==ids.length) throw Error('缺少回放记录');
  const items=ids.map(id=>({id,label:sheet.rows[id].verdict,original:model.get(id)!.original,replay:replay.get(id)!}));
  const submitted=items.filter(x=>x.replay!==null);
  const direct=items.filter(x=>x.replay===null);
  const requestedReason=submitted.filter(x=>x.replay==='需补证').map(x=>x.id);
  return {
    reviewType:sheet.reviewType,reviewers:sheet.reviewers,blind:sheet.blind,humanReviews:sheet.humanReviews,
    independentPair:sheet.independentPair,agreement:sheet.agreement,
    dataset:sheet.dataset, sourceSha256:sha, original:summarize(items,'original'),
    inApp:summarize(submitted,'original'), direct:summarize(direct,'original'), replay:summarize(submitted,'replay'),
    scored:submitted.length-requestedReason.length, requestedReason, excluded:direct.map(x=>x.id),
    excludedValid:direct.filter(x=>x.label==='通过').map(x=>x.id),
  };
}
