import { describe, expect, it } from 'vitest';
import { analyse, summarize } from '../scripts/review-lab/benchmark';

const feedback = (passed: boolean) => JSON.stringify({
  passed, score: passed ? 88 : 30, feedback: '示例反馈', gaps: [], nextStep: '核对位置',
});
function fixture() {
  const digest = 'a'.repeat(64);
  const row = {
    id: 'Q1', source: 'app', http: 200, ms: 300, start: '2026-01-01T00:00:00Z',
    raw: feedback(true), stop: 'stop', reply: [9, 3, 0], db: [9, 3] as number[] | null,
    before: [100, 10, 0], after: [109, 13, 0], promptHash: digest, responseHash: digest,
    note: '', unsupported: false, actionable: true,
  };
  const batch = {
    id: 'B1', group: 'Q', before: [100, 10, 0], after: [116, 16, 0], trace: digest, api: [1, 9, 3],
    rows: [row, { ...row, id: 'Q2', source: 'direct', http: 400, db: null, reply: [7, 3, 0],
      before: [109, 13, 0], after: [116, 16, 0], start: '2026-01-01T00:00:01Z',
      raw: feedback(false), promptHash: 'b'.repeat(64), responseHash: 'c'.repeat(64) }],
  };
  const question = { id: 'Q1', group: 'Q', topic: '算术', task: '一加一是多少，请说明理由。', answer: '二', check: '2', expected: '通过' };
  return {
    format: 'ninegrid-benchmark-1', revision: 'd'.repeat(40), model: 'offline', weights: digest,
    protocol: digest, settings: '合成测试', questions: [question, { ...question, id: 'Q2', expected: '需补证' }],
    versions: [{ id: 'V1', label: '原版', systemHash: digest, batches: [batch] }],
  };
}
const block = (f: ReturnType<typeof fixture>) => f.versions[0].batches[0];
describe('offline model comparisons', () => {
  it('keeps blocked and separately measured answers out of the application ledger', () => {
    const analysis = analyse(fixture());
    const cases = analysis.versions[0].cases;
    expect(summarize(cases)).toMatchObject({
      total: 2, matched: 2, app: 1, direct: 1, input: 16, output: 6, appInput: 9, appOutput: 3,
      accepted: 1, partial: 1, wrong: 0, invalid: 0, rejectedValid: 0,
    });
    expect(summarize(cases.filter(r => r.source === 'app'))).toMatchObject({ total: 1, partial: 0, direct: 0 });
    expect(summarize([])).toMatchObject({ total: 0, input: 0, output: 0 });
  });

  it('distinguishes accepted mistakes, missing reasons and rejected equivalent answers', () => {
    const f = fixture();
    block(f).rows[0].raw = feedback(false);
    block(f).rows[1].raw = feedback(true);
    f.questions[1].expected = '关键错误';
    const run = () => summarize(analyse(f).versions[0].cases);
    expect(run()).toMatchObject({ matched: 0, rejectedValid: 1, acceptedError: 1, acceptedPartial: 0 });
    f.questions[1].expected = '需补证';
    expect(run()).toMatchObject({ acceptedError: 0, acceptedPartial: 1 });
  });

  it.each(['{}', 'broken', feedback(false).replace('30', '90'), feedback(true).replace('88', '88.2')])(
    'retains failed structures and their token use without counting them as decisions: %s', raw => {
      const f = fixture();
      Object.assign(block(f).rows[0], { raw, http: 502 });
      const tally = summarize(analyse(f).versions[0].cases);
      expect(tally).toMatchObject({ total: 2, matched: 1, invalid: 1, rejectedValid: 0, accepted: 0, input: 16 });
    },
  );

  it('treats truncation as invalid even when the body parses and rejects false HTTP successes', () => {
    const f = fixture();
    block(f).rows[0].stop = 'length';
    expect(() => analyse(f)).toThrow();
    block(f).rows[0].http = 502;
    expect(summarize(analyse(f).versions[0].cases).invalid).toBe(1);
  });

  it.each([
    ['duplicate sample', (f: ReturnType<typeof fixture>) => { f.questions.push(f.questions[0]); }],
    ['missing reply', f => { block(f).rows.pop(); }],
    ['changed group', f => { f.questions[0].group = 'X'; }],
    ['extra call', f => { block(f).rows.push(block(f).rows[0]); }],
    ['extra version', f => { f.versions.push(f.versions[0]); }],
    ['wrong row', f => { block(f).rows[0].id = 'Q3'; }],
    ['mismatched row tokens', f => { block(f).rows[0].reply[0]++; }],
    ['gap between readings', f => { block(f).rows[1].before[0]--; }],
    ['changed opening', f => { block(f).before[0]--; }],
    ['changed closing', f => { block(f).after[1]++; }],
    ['negative count', f => { block(f).rows[0].reply[0] = -1; }],
    ['fraction', f => { block(f).api[0] = 1.2; }],
    ['unsafe counter', f => { block(f).api[1] = Number.MAX_SAFE_INTEGER + 1; }],
    ['unexpected cache', f => { block(f).rows[1].reply[2] = 2; }],
    ['lost DB row', f => { block(f).rows[0].db = null; }],
    ['false DB row', f => { block(f).rows[1].db = [7, 3]; }],
    ['wrong DB amount', f => { block(f).rows[0].db![0]++; }],
    ['overstated API', f => { block(f).api[0]++; }],
    ['direct not blocked', f => { block(f).rows[1].http = 200; }],
    ['unapproved fields', f => { Object.assign(f, { privateDetail: 'hidden' }); }],
  ] satisfies [string, (f: ReturnType<typeof fixture>) => void][])('rejects %s', (_, change) => {
    const f = fixture();
    change(f);
    expect(() => analyse(f)).toThrow();
  });

  it('requires identical routes and sample coverage in every version', () => {
    const f = fixture();
    const next = structuredClone(f.versions[0]);
    next.id = 'V2';
    next.label = '实验';
    next.systemHash = 'e'.repeat(64);
    next.batches[0].id = 'B2';
    f.versions.push(next);
    expect(analyse(f).versions).toHaveLength(2);
    const [one, two] = next.batches[0].rows;
    [one.id, two.id] = [two.id, one.id];
    expect(() => analyse(f)).toThrow();
  });
});
