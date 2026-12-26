import { z } from 'zod';
import samples from './samples.json';
import { headers, identifier, parseTable } from './costs';

// The standalone file disallows dynamic code, including Zod's JIT feature probe.
if (typeof window !== 'undefined') z.config({ jitless:true });

// Bump this ID whenever the exercises or scoring definitions change.
export const dataset = 'numpy-12-v1';
export const verdicts = ['通过','需补证','关键错误'] as const;
const rubric = z.strictObject({ verdict: z.enum([...verdicts,'']), reason: z.string().max(800) });
const schema = z.strictObject({
  dataset: z.literal(dataset),
  reviewer: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,23}$/),
  rows: z.record(z.string(),rubric),
});
export type Sheet = z.infer<typeof schema>;
export type Decisions = Record<string, z.infer<typeof rubric>>;
export const empty = (): Decisions[string] => ({ verdict: '', reason: '' });
export function makeSheet(reviewer: string): Sheet {
  return { reviewer, dataset, rows: Object.fromEntries(samples.map(s => [s.id,empty()])) };
}
export function readSheet(value: unknown) {
  const result = schema.safeParse(value);
  if (!result.success || samples.length !== Object.keys(result.data.rows).length ||
      !samples.every(s => Object.hasOwn(result.data.rows,s.id))) throw Error('请检查评审代号、样本编号、判定和样本版本');
  return result.data;
}

export const filled = (row?: Decisions[string]) => !!(row?.verdict && row.reason.trim());
export function compare(first: Sheet, second: Sheet, decisions: Decisions) {
  const a = readSheet(first), b = readSheet(second);
  if (a.reviewer.toLowerCase() === b.reviewer.toLowerCase()) throw Error('两份评审需要使用不同的代号');
  const missing: string[] = [], conflicts: string[] = [];
  const final: Decisions = {};
  for (const { id } of samples) {
    const left = a.rows[id], right = b.rows[id];
    if (!filled(left) || !filled(right)) missing.push(id);
    else if (left.verdict !== right.verdict) {
      conflicts.push(id);
      const decision = decisions[id];
      if (filled(decision)) final[id] = rubric.parse(decision);
    } else final[id] = { verdict: left.verdict, reason: left.reason + ' / ' + right.reason };
  }
  return { missing, conflicts, final, complete: Object.keys(final).length === samples.length };
}

export function assess(human: ReturnType<typeof compare>, csv: string) {
  if (!human.complete) throw Error('请先补齐两份独立评审并裁定分歧');
  const seen = new Set<string>(), refs = new Set<string>(), batches = new Set<string>();
  let invalid = 0, acceptedError = 0, rejectedValid = 0, acceptedPartial = 0, unsupported = 0, noAction = 0;
  const coverage = { 通过: 0, 需补证: 0, 关键错误: 0 };
  const results = [];
  for (const [batch,id,model,template,shape,decision,badCitation,action,ref] of parseTable(csv,headers.model)) {
    if (seen.has(id) || !Object.hasOwn(human.final,id) || refs.has(identifier(ref))) throw Error('未知样本、重复样本或重复证据');
    batches.add(JSON.stringify([identifier(batch),identifier(model),identifier(template)]));
    if (batches.size > 1) throw Error('每次只比较一个批号、模型和模板版本');
    seen.add(id); refs.add(ref);
    const verdict = human.final[id].verdict;
    if (!verdict) throw Error('缺少人工裁定');
    if (shape === '失败') {
      invalid++;
      results.push({ id, verdict, ref, shape });
      continue;
    }
    if (shape !== '通过' || !['通过','不通过'].includes(decision) || !['是','否'].includes(badCitation) ||
        !['是','否'].includes(action)) throw Error('请检查结构校验、模型判定、引用或下一步标记');
    coverage[verdict]++;
    if (decision === '通过' && verdict === '关键错误') acceptedError++;
    if (decision === '通过' && verdict === '需补证') acceptedPartial++;
    if (decision === '不通过' && verdict === '通过') rejectedValid++;
    if (badCitation === '是') unsupported++;
    if (action === '否') noAction++;
    results.push({ id, verdict, ref, shape, decision, badCitation, action });
  }
  const [batch, model, template] = batches.size ? JSON.parse([...batches][0]) as string[] : [];
  return { batch, model, template, missing: samples.length - seen.size, invalid, assessed: seen.size - invalid, coverage,
    acceptedError, rejectedValid, acceptedPartial, unsupported, noAction, results };
}
