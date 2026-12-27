import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { needsReasoning } from '../shared/assessment';
import { createApp } from '../server/app';
import { NUMPY_DEMO_CAMPAIGN } from '../src/lib/numpyDemo';

const base = NUMPY_DEMO_CAMPAIGN.stages[0].tasks[0];
const rubric = {
  ...base,
  brief: '写出数组运算的结果。',
  objectives: [{ id: 'o', text: '给出正确结果，并按题意解释推理过程。' }],
  acceptance: '结果和理由都必须正确、完整。只写结果不算通过。允许数学含义相同的表达。',
};
const decision = { passed: true, score: 85, feedback: '结果正确。', gaps: ['可补充一个例子。'], nextStep: '换个输入再试。' };

async function assess(evidence: string, task = rubric, evaluation = decision) {
  let calls = 0;
  const app = createApp({ apiKey: 'fixture', fetchImpl: async () => {
    calls++;
    return new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(evaluation) } }] }));
  } });
  const response = await request(app).post('/api/evaluate').send({ task, evidence, verificationSource: 'ai' });
  return { status: response.status, body: response.body, calls };
}

describe('evidence for tasks that explicitly require an explanation', () => {
  it.each([
    '我填写的两个结果依次是形状 (3,2)，以及取出的数值 8。',
    '我的答案为形状 (2,3)，数组结果为 [[1,2,9],[3,4,8]]。',
    '结果：形状（４，２）。数值：３７。最终答案就是这两个结果。',
    '最终答案为形状 (3,2) 和数值 8，结果如下。',
    '我计算得到的结果是 shape = (3, 2)，数值为 -3.25e-3。',
    '最后的答\u200b案：形状＝（２，４），矩阵＝［［１，２，３，４］，［５，６，７，８］］。',
    'Result: shape = (2, 2), values: [[-4, 2.5], [-1.2E+2, 0]].',
    '我得出的第一个结果是形状 (3, 2)，第二个结果是数值 8。',
    'My answer: shape (4, 2); output [[1,2],[3,4],[5,6],[7,8]].',
  ])('asks for reasoning before a provider can supply it for %s', async evidence => {
    const result = await assess(evidence);
    expect(result.status).toBe(422);
    expect(result.calls).toBe(0);
    expect(result.body.code).toBe('REASONING_REQUIRED');
    expect(result.body.evaluation).toBeUndefined();
  });

  it.each([
    '把行列互换后有三行两列，新表第三行来自原表第三列，第一项就是 8。',
    '同一行放在一起，第二个表的唯一一列接在右边，变成两行三列，上排 1、2、9，下排 3、4、8。',
    '起点是最后一项，随后往左每次移两格，只取比 0 大的下标 5、3、1，依次为 18、12 和 6。',
    '每行有四个连续整数，跳过首行后从 4 开始，列索引 2 再向右两格，故为 4 + 2 = 6。',
    '我的结果为 5，1 和 4 的和是 5。',
    '我的计算结果是 7，10 - 3 得到 7。',
    '结果是 5。计算过程是 1 加 4 得到 5。',
    'shape=(3,2), a.T[i,j] = a[j,i]; a.T[2,0]=8',
    'print(a.T.shape, a[0,2])  # 对调下标',
    'shape=(3,2), a.T[2,0] = a[0,2] = 8',
    'shape = (2, 2+1) = (2,3), [[1,2,9],[3,4,8]]',
    '(2,3) → (3,2)；(2,0) → (0,2) → 8',
    '结果是 [5,7,9]，1+4=5、2+5=7、3+6=9。',
    'shape=(3,2); each new row is an old column. The first entry of column 3 was 8.',
    '我的答案为形状 (2,3)，数组结果为 [[1,2,9],[3,4,8]]。\n\n补充证据：\n逐行向右接一列。',
  ])('retains the entire provider decision for an explanation or derivation: %s', async evidence => {
    const result = await assess(evidence);
    expect(result).toEqual({ calls: 1, status: 200, body: { evaluation: decision, verification: 'ai' } });
  });

  it.each([
    '只给出结果即可，无需解释。',
    '给出数组，推理过程可选。',
    '不要求给出理由，按输出是否正确判定。',
    '结果正确即可，解释是加分项。',
    '仅给出结果即可。',
    '只写结果就行，不用附上推理过程。',
    '不需要给出任何解释。',
    '仅需结果。',
    'Give the output without an explanation.',
    '可不写推导过程，正确即可。',
    'No explanation is required.',
    'Only provide the final result.',
    'You do not need to explain how you got it.',
    'Give the output without explaining it.',
    'Just return the array. Explanation is optional.',
  ])('respects explicit exemptions: %s', async acceptance => {
    const result = await assess('我的答案为形状 (2,3)，数组结果为 [[1,2,9],[3,4,8]]。', { ...rubric, acceptance });
    expect(result.status).toBe(200);
    expect(result.body.evaluation).toEqual(decision);
  });

  it('does not infer a requirement from practice steps, hints or commentary', async () => {
    const task = { ...rubric, brief: '照着说明书填写输出。', acceptance: '输出准确、格式正确。',
      objectives: [{ id: 'o', text: '写出两个数值' }], hint: '解释你的计算过程。', steps: ['请写出理由'] };
    const result = await assess('我的答案为形状 (2,3)，数组结果为 [[1,2,9],[3,4,8]]。', task);
    expect(result.status).toBe(200);
    expect(result.body.evaluation).toEqual(decision);
  });

  it.each(['写出形状和元素值，并说明如何定位。', '写出形状与结果，并说明连接方向。', 'Explain how you got the result.'])(
    'uses the brief even without a separate explanation objective: %s', async brief => {
      const result = await assess('我的最终答案是 shape = (1, 4)，值为 23。', {
        ...rubric, brief, acceptance: '数值正确', objectives: [{ id: 'o', text: '展示结果' }],
      });
      expect([result.status, result.calls]).toEqual([422, 0]);
    });

  it('only treats an indexed label as output when it copies the requested lookup', () => {
    const task = { ...rubric, brief: '写出 m.T 的形状和 m.T[1, 0] 的值，并说明如何定位。' };
    expect(needsReasoning(task, '结果：shape = (4, 2), m.T[1,0] = 7')).toBe(true);
    expect(needsReasoning(task, 'shape = (4, 2), T[1,0] = 7')).toBe(false);
    expect(needsReasoning(task, 'shape = (4, 2), m[0,1] = 7')).toBe(false);
    expect(needsReasoning(task, 'shape = (4, 2), m.T[1,0] = m[0,1] = 7')).toBe(false);
    expect(needsReasoning(task, 'shape = (4, 2), m.T[1,0] = 3+4')).toBe(false);
  });

  it('does not mistake a topic or a reference for a request to explain', () => {
    for (const brief of ['在解释器里计算。', '阅读下面的解释，写出数值。', '输出解释变量的形状。', '参考说明书。']) {
      expect(needsReasoning({ brief, acceptance: '写出数值。', objectives: [] }, '形状 (4, 2)，输出 7')).toBe(false);
    }
  });

  it('checks the whole evidence without dropping a late derivation', () => {
    const result = '结果：[' + '0,'.repeat(9800) + '0]';
    expect(needsReasoning(rubric, result)).toBe(true);
    expect(needsReasoning(rubric, result + '，每一项都是对应值减去自身。')).toBe(false);
    expect(needsReasoning({ ...rubric, acceptance: '不能只给出结果，要说明理由。' }, result)).toBe(true);
  });

  it('accepts a formula even with the same number of characters as a result-only answer', () => {
    const task = { ...rubric, acceptance: '结果完整', brief: '写出数组。' };
    const result = '我的答案为形状 (2,3)，数组结果为 [[1,2,9],[3,4,8]]。';
    const derived = 'shape = (2, 2+1) = (2,3)'.padEnd(result.length, ' ');
    expect(needsReasoning(task, result)).toBe(true);
    expect(needsReasoning(task, derived)).toBe(false);
  });

  it('does not grant a pass for a wrong explanation or replace the provider’s feedback', async () => {
    const failure = { ...decision, passed: false, score: 24, feedback: '连接方向错误。' };
    const result = await assess('我把第二个数组接到了下面，因此列数会增加一列。', rubric, failure);
    expect(result.body.evaluation).toEqual(failure);
    expect(result.calls).toBe(1);
  });
});
