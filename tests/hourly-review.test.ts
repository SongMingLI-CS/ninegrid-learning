import { describe, expect, it } from 'vitest';
import { encode, headers } from '../scripts/review-lab/costs';
import { auditHour, hourHeaders } from '../scripts/review-lab/hourly';

const attempt = ['mock','S1','1','隔离','demo','v1','2026-04-11T20:40:00Z','500','evaluate','外呼','received','否',
  '100','50','10','0','是','r1','CNY','','','','','','proof1'];
const rate = ['r1','demo','CNY','含缓存','2','0.5','4','0'];
const scope = ['2026-04-12T04:00:00+08:00','2026-04-12T05:00:00+08:00','demo'];
const payment = [...scope,'Paid','0.0003850000000000','CNY'];
const usage = [
  [...scope,'request_count','','1'],
  [...scope,'input_cache_miss_tokens','0.000002','90'],
  [...scope,'input_cache_hit_tokens','0.0000005','10'],
  [...scope,'output_tokens','0.000004','50'],
];
const change = (row:string[], cols:Record<number,string>) => row.map((v,i)=>cols[i] ?? v);
function check(calls=[attempt], units=usage, bills=[payment], rates=[rate], cap='1', limit='2') {
  return auditHour({
    attempts: encode(headers.attempts,calls), rates: encode(headers.rates,rates),
    usage: encode(hourHeaders.usage,units), cost: encode(hourHeaders.cost,bills),
  },cap,limit);
}
describe('one-hour independent statement', () => {
  it('compares the bound hour, fees, unit prices and counts without allocating the payment to requests', () => {
    const r=check([attempt],[...usage].reverse());
    expect(r).toMatchObject({ scope:'hour', state:'matched', start:scope[0], end:scope[1], model:'demo',
      billed:'0.000385', estimated:'0.000385', difference:'0', pricedUsage:'0.000385',
      local:{calls:'1',miss:'90',hit:'10',output:'50'}, individualChargesVerified:0, atLimit:false, issues:[] });
    expect(r).not.toHaveProperty('rows');
    expect(JSON.stringify(r)).not.toContain('proof1');
  });
  it('accepts cache-exclusive counts and a missing cache category only with zero confirmed local hits', () => {
    expect(check([change(attempt,{12:'90'})],usage,[payment],[change(rate,{3:'不含缓存'})]).state).toBe('matched');
    const uncached = usage.filter((_,i)=>i!==2);
    expect(check([change(attempt,{12:'90',14:'0'})],uncached,[change(payment,{4:'0.00038'})]).state).toBe('matched');
    expect(check([attempt],uncached).state).toBe('review');
  });
  it('counts retries but not local blocks, and respects the independent request cap', () => {
    const retry=change(attempt,{2:'2',11:'是',24:'proof2'});
    const block=change(attempt,{1:'S2',9:'本地拦截',10:'blocked',12:'',13:'',14:'',15:'',16:'否',24:'proof3'});
    const r=check([block,attempt,retry],usage.map(v=>change(v,{5:String(Number(v[5])*2)})),[change(payment,{4:'0.00077'})]);
    expect(r).toMatchObject({state:'matched',retries:1,blocked:1,atLimit:true,individualChargesVerified:0});
  });
  it('reports overcharges, undercharges and budget independently of the count limit', () => {
    expect(check([attempt],usage,[change(payment,{4:'1'})])).toMatchObject({ state:'review', difference:'0.999615', atLimit:true });
    expect(check([attempt],usage,[change(payment,{4:'0'})])).toMatchObject({ state:'review', difference:'-0.000385' });
  });
  it('catches offsetting unit price and volume changes even with the same grand total', () => {
    const changed=usage.map((r,i)=>i===1?change(r,{5:'92'}):i===3?change(r,{5:'49'}):r);
    expect(check([attempt],changed)).toMatchObject({state:'review', difference:'0', pricedUsage:'0.000385'});
    const prices=usage.map((r,i)=>i===1?change(r,{4:'0.0000025'}):i===3?change(r,{4:'0.0000031'}):r);
    expect(check([attempt],prices)).toMatchObject({state:'review', difference:'0', pricedUsage:'0.000385'});
    expect(check([attempt],[change(usage[0],{5:'7'}),...usage.slice(1)])).toMatchObject({state:'review',atLimit:true});
  });
  it('requires one unambiguous expense and the three base usage categories', () => {
    for (const units of [[], usage.slice(1), usage.slice(0,-1),[...usage,usage[0]],
      [usage[0],...usage.slice(2)], [...usage,[...scope,'extra','0','1']]]) {
      expect(()=>check([attempt],units)).toThrow();
    }
    for (const bills of [[],[payment,payment]]) expect(()=>check([attempt],usage,bills)).toThrow();
  });
  it('rejects a wrong window, invalid date, mixed models, currencies, wallet or fractional rounding', () => {
    for (const fields of [{0:'2026-04-12T04:00:00'},{0:'2026-04-12T04:01:00+08:00'},{1:scope[0]},
      {0:'2026-02-31T04:00:00Z'},{1:'2026-04-12T06:00:00+08:00'},{2:'other'},{3:'Gift'},
      {4:'0.0003850000000001'},{4:'-1'},{4:'1e-1'},{4:''},{5:'USD'}] as Record<number,string>[]) {
      expect(()=>check([attempt],usage,[change(payment,fields)])).toThrow();
    }
    for(const fields of [{2:'other'},{0:scope[1]},{4:'0.000001'},{5:'01'}] as Record<number,string>[])
      expect(()=>check([attempt],[change(usage[0],fields),...usage.slice(1)])).toThrow();
  });
  it('refuses partial, unpriced or ambiguous app data, including a request straddling hours', () => {
    for (const fields of [{6:'2026-04-11T21:00:00Z'},{6:'2026-04-11T20:59:59.999Z'},{7:''},{12:''},
      {10:'pending'},{15:'1'},{16:'否'},{17:'absent'},{18:''},{19:'1'},{20:'1'},{24:''}] as Record<number,string>[])
      expect(()=>check([change(attempt,fields)])).toThrow();
    expect(()=>check([])).toThrow();
    expect(()=>check([attempt,attempt])).toThrow();
    expect(()=>check([attempt],usage,[payment],[])).toThrow();
  });
  it('does not confuse blank limits with zero, and compares precision without rounding', () => {
    expect(check([attempt],usage,[payment],[rate],'','').atLimit).toBe(false);
    expect(check([attempt],usage,[payment],[rate],'0.000385','')).toMatchObject({atLimit:true,budgetReached:true,callsReached:false});
    expect(check([attempt],usage,[payment],[rate],'','0')).toMatchObject({atLimit:true,budgetReached:false,callsReached:true});
    expect(check([attempt],usage,[change(payment,{4:'0.000385000001'})]).difference).toBe('0.000000000001');
    expect(()=>check([attempt],usage,[payment],[rate],'1e2','')).toThrow();
    expect(()=>check([attempt],usage,[payment],[rate],'','1.5')).toThrow();
  });
  it('checks both limits against the larger of recorded and billed amounts and request counts', () => {
    const r = check([attempt],[change(usage[0],{5:'2'}),...usage.slice(1)],[change(payment,{4:'0'})],[rate],'0.0003','2');
    expect(r).toMatchObject({state:'review',callsReached:true,budgetReached:true,atLimit:true});
    const s = check([attempt],[change(usage[0],{5:'0'}),...usage.slice(1)],[change(payment,{4:'2'})],[rate],'1','1');
    expect(s).toMatchObject({state:'review',callsReached:true,budgetReached:true,atLimit:true});
  });
  it('rejects impossible cache counts, surplus columns, unconfirmed prices and incorrect zero prices', () => {
    expect(()=>check([change(attempt,{14:'101'})])).toThrow();
    expect(()=>check([attempt],usage,[[...payment,'unexpected']])).toThrow();
    for(const price of ['', '0.0000000000001', '-1']) {
      expect(()=>check([attempt],usage.map((r,i)=>i===1?change(r,{4:price}):r))).toThrow();
    }
    expect(check([attempt],usage.map((r,i)=>i===1?change(r,{4:'0'}):r)).issues).toContain('普通输入单价不符');
  });
});
