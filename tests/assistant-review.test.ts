import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { encode, headers } from '../scripts/review-lab/costs';
import { compareAssistant, replayHeaders } from '../scripts/review-lab/assistant';
import { readSheet } from '../scripts/review-lab/ratings';

const sample = (id: string) => ({ id, topic:'示例', prerequisite:'基础', task:'说明如何定位', answer:'测试作答 ' + id });
const ids = ['S1','S2','S3','S4'];
const samples = JSON.stringify(ids.map(sample));
const sha = (s:string) => createHash('sha256').update(s).digest('hex');
const review = {
  format:'ninegrid-assistant-review-v1', dataset:'demo', sourceSha256:sha(samples),
  reviewType:'assistant', reviewers:1, humanReviews:0, blind:false, independentPair:false, agreement:null,
  scope:'已知部分历史结论', rubric:'正确且解释完整才通过',
  rows:{
    S1:{verdict:'通过',reason:'写出了索引和数值'},
    S2:{verdict:'需补证',reason:'只报结果，缺少定位依据'},
    S3:{verdict:'关键错误',reason:'下标起点错误'},
    S4:{verdict:'需补证',reason:'无理由的简答'},
  },
};
const model = ids.map((id,i) => ['batch',id,'demo','version','通过',i<2?'通过':'不通过','否','是','p'+id]);
const replay = [
  ['S1','pS1','200','通过',''],['S2','pS2','422','','REASONING_REQUIRED'],
  ['S3','pS3','200','不通过',''],['S4','pS4','400','','INVALID_REQUEST'],
];
const run = (m=model, r=replay, a:unknown=review, s=samples) => compareAssistant(
  s,a,encode(headers.model,m),encode(replayHeaders,r),
);
const set = (r:string[][],i:number,j:number,v:string) => {
  const copy = r.map(row=>row.slice()); copy[i][j]=v; return copy;
};

describe('non-blind assistant review, separate from human adjudication', () => {
  it('joins by id and evidence, isolates short answers and never treats a hold as a model score', () => {
    const report = run([...model].reverse(),[...replay].reverse());
    expect(report).toMatchObject({reviewType:'assistant',blind:false,humanReviews:0,agreement:null,
      original:{count:4,matched:3,acceptedPartial:['S2']},inApp:{count:3,matched:2},
      direct:{count:1,matched:1},replay:{count:3,matched:3},scored:2,requestedReason:['S2'],excluded:['S4']});
    expect(JSON.stringify(report)).not.toContain('测试作答');
    expect(()=>readSheet(review)).toThrow();
  });
  it('does not accept human ballots, duplicate reviewers or invented agreement', () => {
    for (const bad of [{reviewType:'human'},{reviewers:2},{humanReviews:1},{blind:true},
      {independentPair:true},{agreement:1},{extra:true},{dataset:''},{format:'old'}]) {
      expect(()=>run(model,replay,{...review,...bad})).toThrow();
    }
  });
  it('binds the exact sample source and requires a complete set of reasoned judgments', () => {
    expect(()=>run(model,replay,review,samples+' ')).toThrow();
    for (const values of [[],['S1','S2','S3','S3'],['S1','S2','S3','S5']]) {
      const s=JSON.stringify(values.map(sample));
      expect(()=>run(model,replay,{...review,sourceSha256:sha(s)},s)).toThrow();
    }
    for (const row of [null,{verdict:'通过',reason:'  '},{verdict:'',reason:'有理由'},
      {verdict:'通过',reason:'\u200B'},{verdict:'通过',reason:'!?'},{verdict:'通过',reason:'a'.repeat(801)}]) {
      expect(()=>run(model,replay,{...review,rows:{...review.rows,S2:row}})).toThrow();
    }
    expect(()=>run(model,replay,{...review,rows:{...review.rows,S5:review.rows.S1}})).toThrow();
  });
  it('fails closed on incomplete batches, duplicate ids or mixed models and template versions', () => {
    for (const bad of [model.slice(1),[...model,model[0]],set(model,1,1,'S1'),set(model,0,1,'missing'),
      set(model,1,0,'other'),set(model,1,2,'x'),set(model,1,3,'x'),set(model,0,4,'失败'),
      set(model,0,5,''),set(model,0,6,''),set(model,0,7,'no'),set(model,0,8,'pS2')]) expect(()=>run(bad)).toThrow();
  });
  it('rejects mismatched evidence, duplicates, unknown statuses and decisions on unscored attempts', () => {
    for (const bad of [replay.slice(1),[...replay,replay[0]],set(replay,1,0,'S1'),set(replay,0,1,'pS4'),
      set(replay,0,2,'500'),set(replay,0,3,''),set(replay,0,4,'error'),set(replay,1,4,''),
      set(replay,1,3,'通过'),set(replay,3,3,'不通过'),set(replay,3,4,'REASONING_REQUIRED')])
      expect(()=>run(model,bad)).toThrow();
  });
  it('counts false refusals, released errors and misplaced holds, including an unexplained valid answer hold', () => {
    const held = replay.map(r=>r.slice());
    held[0]=['S1','pS1','422','','REASONING_REQUIRED'];
    held[2]=['S3','pS3','200','通过',''];
    expect(run(model,held).replay).toMatchObject({count:3,matched:1,rejectedValid:['S1'],acceptedError:['S3']});
    held[2]=['S3','pS3','422','','REASONING_REQUIRED'];
    expect(run(model,held).replay).toMatchObject({matched:1,misplacedHold:['S1','S3']});
  });
  it('keeps exclusions visible if valid work is stopped by input validation', () => {
    const rejected=[['S1','pS1','400','','INVALID_REQUEST'],...replay.slice(1)];
    expect(run(model,rejected)).toMatchObject({excluded:['S1','S4'],excludedValid:['S1'],replay:{count:2,matched:2}});
  });
});
