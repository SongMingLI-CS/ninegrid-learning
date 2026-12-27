import './jitless';
import { z } from 'zod';
import { newEvaluationSchema } from '../../shared/schema';

const token = z.number().int().min(0).max(1_000_000_000_000);
const pair = z.tuple([token, token]);
const counters = z.tuple([token, token, token]);
const id = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,39}$/);
const digest = z.string().regex(/^[\da-f]{64}$/);
const text = (length: number) => z.string().trim().min(1).max(length);
const question = z.strictObject({
  id, group: id, topic: text(120), task: text(4000), answer: text(8000),
  expected: z.enum(['通过', '需补证', '关键错误']), check: text(2000),
});
const record = z.strictObject({
  id, source: z.enum(['app', 'direct']), http: z.number().int(), ms: token,
  start: z.iso.datetime(), stop: text(50), raw: z.string().max(64000),
  reply: counters, db: pair.nullable(), before: counters, after: counters,
  promptHash: digest, responseHash: digest, note: z.string().max(1200),
  unsupported: z.boolean().nullable(), actionable: z.boolean().nullable(),
});
const batch = z.strictObject({
  id, group: id, before: counters, after: counters, trace: digest, api: counters,
  rows: z.array(record).min(1).max(1000),
});
const version = z.strictObject({
  id, label: text(50), systemHash: digest, batches: z.array(batch).min(1).max(100),
});
const report = z.strictObject({
  format: z.literal('ninegrid-benchmark-1'), revision: z.string().regex(/^[\da-f]{40}$/),
  model: text(120), weights: digest, protocol: digest, settings: text(2000),
  questions: z.array(question).min(1).max(1000), versions: z.array(version).min(1).max(8),
});

export type Benchmark = z.infer<typeof report>;
export type Question = z.infer<typeof question>;
export const outcomes = ['一致', '关键错误误放', '缺理由误放', '正确误拒', '结构失败'] as const;

function evaluate(row: z.infer<typeof record>, item: Question) {
  const invalid = { verdict: outcomes[4], evaluation: null };
  if (row.stop !== 'stop') return invalid;
  let raw: unknown;
  try { raw = JSON.parse(row.raw); } catch { return invalid; }
  const parsed = newEvaluationSchema.safeParse(raw);
  if (!parsed.success) return invalid;
  const evaluation = parsed.data;
  const verdict = evaluation.passed === (item.expected === '通过') ? outcomes[0]
    : !evaluation.passed ? outcomes[3] : item.expected === '关键错误' ? outcomes[1] : outcomes[2];
  return { verdict, evaluation };
}

export type Observation = z.infer<typeof record> & ReturnType<typeof evaluate> & {
  question: Question;
  batch: string;
};

function claim(set: Set<string>, key: string) {
  if (set.has(key)) throw Error('重复编号或重复模板，请检查记录。');
  set.add(key);
}
function equal(a: number[], b: number[]) {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

// Only consecutive, isolated, uncached measurements can be reconciled. A
// successful comparison verifies the supplied figures, not their provenance.
export function analyse(input: unknown) {
  const parsed = report.safeParse(input);
  if (!parsed.success) throw Error('数据格式不符，请检查版本、必填字段和非负整数用量。');
  const data = parsed.data;
  const questions = new Map(data.questions.map(q => [q.id, q]));
  if (questions.size !== data.questions.length) throw Error('样本编号重复。');
  const routes = new Map<string, string>();
  const versions = new Set<string>(), labels = new Set<string>(), templates = new Set<string>();
  const batches = new Set<string>();
  const checked = data.versions.map(v => {
    claim(versions, v.id);
    claim(labels, v.label);
    claim(templates, v.systemHash);
    const byId = new Map<string, Observation>();
    for (const b of v.batches) {
      claim(batches, b.id);
      let last = b.before;
      const api = [0, 0, 0];
      for (const row of b.rows) {
        const item = questions.get(row.id);
        const key = b.id + ' / ' + row.id;
        if (!item || item.group !== b.group || byId.has(row.id)) throw Error(key + ' 的样本、分组或记录数不符。');
        if (routes.has(row.id) && routes.get(row.id) !== row.source) throw Error(key + ' 的调用路径发生变化。');
        routes.set(row.id, row.source);
        const delta = row.after.map((end, i) => end - row.before[i]);
        if (!equal(row.before, last) || !equal(row.reply, delta) || row.reply[2] !== 0)
          throw Error(key + ' 的计数器不连续、用量不符或使用了缓存。');
        last = row.after;
        const result = evaluate(row, item);
        if (row.source === 'app') {
          if (row.http !== (result.evaluation ? 200 : 502) || !row.db || !equal(row.db, row.reply.slice(0, 2)))
            throw Error(key + ' 的接口状态或数据库用量不符。');
          api[0]++;
          api[1] += row.db[0];
          api[2] += row.db[1];
        } else if (row.http !== 400 || row.db !== null) {
          throw Error(key + ' 的独立补测必须对应拦截记录，不能进入应用账。');
        }
        byId.set(row.id, { ...row, question: item, batch: b.id, ...result });
      }
      if (!equal(last, b.after) || !equal(api, b.api)) throw Error(b.id + ' 的服务计数或应用汇总不符。');
    }
    if (byId.size !== questions.size) throw Error(v.label + ' 缺少样本，无法比较。');
    return { ...v, cases: data.questions.map(q => byId.get(q.id)!) };
  });
  return { data, versions: checked };
}

export function summarize(cases: Observation[]) {
  const count = (test: (o: Observation) => boolean) => cases.filter(test).length;
  const verdict = (i: number) => count(o => o.verdict === outcomes[i]);
  const valid = (expected: Question['expected']) => count(o => !!o.evaluation && o.question.expected === expected);
  const app = count(o => o.source === 'app');
  const sum = (index: 0 | 1, db = false) => cases.reduce((n, o) => n + (db ? o.db?.[index] ?? 0 : o.reply[index]), 0);
  return {
    total: cases.length, app, direct: cases.length - app, input: sum(0), output: sum(1),
    appInput: sum(0, true), appOutput: sum(1, true), matched: verdict(0), acceptedError: verdict(1),
    acceptedPartial: verdict(2), rejectedValid: verdict(3), invalid: verdict(4),
    accepted: valid('通过'), partial: valid('需补证'), wrong: valid('关键错误'),
  };
}
