import { describe, expect, it } from 'vitest';
import { makeSheet, readSheet, compare, assess, verdicts, type Sheet } from '../scripts/review-lab/ratings';
import { audit, headers, encode, parseTable, price } from '../scripts/review-lab/costs';
import samples from '../scripts/review-lab/samples.json';

function complete(reviewer: string): Sheet {
  const sheet = makeSheet(reviewer);
  for (const [i, sample] of samples.entries()) {
    sheet.rows[sample.id] = { verdict: verdicts[i % 3], reason: '本地测试理由' };
  }
  return sheet;
}
const reviewers = () => [complete('reviewer-A'), complete('reviewer-B')] as const;

describe('independent review', () => {
  it('does not include a reference key or answer text in a ballot', () => {
    const sheet = makeSheet('A');
    expect(samples).toHaveLength(12);
    expect(Object.keys(samples[0]).sort()).toEqual(['answer','id','prerequisite','task','topic']);
    expect(JSON.stringify(sheet)).not.toContain(samples[0].answer);
    expect(readSheet(JSON.parse(JSON.stringify(sheet)))).toEqual(sheet);
    expect(compare(sheet, makeSheet('B'), {}).complete).toBe(false);
  });
  it('binds all rows, version and reviewer, and rejects arbitrary data', () => {
    const [a, b] = reviewers();
    expect(() => compare(a, { ...b, reviewer: 'REVIEWER-a' }, {})).toThrow();
    expect(() => readSheet({ ...a, dataset: 'old' })).toThrow();
    expect(() => readSheet({ ...a, student: 'unexpected' })).toThrow();
    expect(() => readSheet({ ...a, rows: { ...a.rows, fake: a.rows.R01 } })).toThrow();
    delete b.rows.R02;
    expect(() => readSheet(b)).toThrow();
  });
  it('requires an explanation from each reviewer and a decision on every disagreement', () => {
    const [a, b] = reviewers();
    b.rows.R01.verdict = '关键错误';
    b.rows.R02.reason = '  ';
    const incomplete = compare(a, b, {});
    expect(incomplete.conflicts).toEqual(['R01']);
    expect(incomplete.missing).toEqual(['R02']);
    expect(incomplete.complete).toBe(false);
    b.rows.R02.reason = '补充说明';
    expect(compare(a, b, { R01: { verdict: '通过', reason: '' } }).complete).toBe(false);
    const result = compare(a, b, { R01: { verdict: '通过', reason: '同一测量占一行' } });
    expect(result.complete).toBe(true);
    expect(result.final.R01.verdict).toBe('通过');
    expect(result.conflicts).toHaveLength(1);
  });
  it('separates blank, invalid, ungrounded and actionable cases from classification errors', () => {
    const [a,b] = reviewers();
    const human = compare(a, b, {});
    const results = encode(headers.model, [
      ['SET1','R01','demo','p1','通过','不通过','否','是','E1'],
      ['SET1','R02','demo','p1','通过','通过','是','否','E2'],
      ['SET1','R03','demo','p1','通过','通过','否','是','E3'],
      ['SET1','R04','demo','p1','失败','','','','E4'],
    ]);
    expect(assess(human, results)).toMatchObject({ missing: 8, invalid: 1, acceptedError: 1, rejectedValid: 1, acceptedPartial: 1, unsupported: 1, noAction: 1, assessed: 3 });
    expect(assess(human, encode(headers.model, [])).assessed).toBe(0);
    expect(() => assess(compare(makeSheet('A'),makeSheet('B'),{}), results)).toThrow();
    expect(() => assess(human, results.replace('R03','R02'))).toThrow();
    expect(() => assess(human, results.replace('R01','RX1'))).toThrow();
    expect(() => assess(human, results.replace('p1','p2'))).toThrow();
  });
});

const call = ['SET1','R01','1','隔离','demo','p1','2026-11-01T00:10:00Z','20','evaluate','外呼','received','否',
  '100','50','10','2','是','rate1','CNY','','','','','','E1'];
const invoice = ['SET1','R01','1','demo','E1','100','50','10','2','CNY','0.200385'];
const tariff = ['rate1','demo','CNY','含缓存','2','0.5','4','0.1'];
function row(data: string[], replacements: Partial<Record<number,string>>) {
  return data.map((v,i) => replacements[i] ?? v);
}
function check(calls = [call], bills = [invoice], prices = [tariff], cap = '1', limit = '10') {
  return audit(encode(headers.attempts, calls), encode(headers.invoice,bills), encode(headers.rates,prices), cap, limit);
}

describe('local usage reconciliation', () => {
  it('keeps CSV quotes, line breaks, the BOM and escaped fields intact', () => {
    const values = ['a,b', 'a"b', 'a\nb', '中文'];
    expect(parseTable('\ufeff' + encode(['a','b','c','d'], [values]), ['a','b','c','d'])).toEqual([values]);
    for (const invalid of ['a\n"unclosed','a\nx"y','a\n"x"y','a\n1,2','wrong\n1']) expect(() => parseTable(invalid,['a'])).toThrow();
  });
  it('matches by batch, sample, attempt and evidence with decimal arithmetic, including a separate cache rate', () => {
    expect(check()).toMatchObject({ calls: 1, blocked: 0, matched: 1, pending: 0, billed: '0.200385', estimated: '0.200385', state: 'matched' });
    expect(check([call], [row(invoice,{10:'0.200405'})], [row(tariff,{3:'不含缓存'})]).matched).toBe(1);
    expect(price(['0','1','0','0'], ['不含缓存','0','0','0.000001','0'])).toBe('0.000000000001');
    expect(check([row(call,{19:'0.3'})]).pending).toBe(1);
    expect(check([row(call,{20:'0.3'})]).pending).toBe(1);
    expect(check([call],[row(invoice,{10:'0.200386'})]).pending).toBe(1);
    expect(check([call],[row(invoice,{6:'51'})]).matched).toBe(0);
  });
  it('never fills missing evidence, fees or unconfirmed token usage with zeros', () => {
    expect(check([],[],[])).toMatchObject({ state:'empty', billed:null, estimated:null });
    expect(check([call],[])).toMatchObject({ pending:1, billed:null });
    expect(check([], [invoice])).toMatchObject({ pending:1, calls:0, matched:0 });
    expect(check([call],[row(invoice,{10:''})]).billed).toBeNull();
    expect(check([call], [invoice], [])).toMatchObject({ pending:1, estimated:null });
    for (const change of [{16:'否'},{10:'pending'},{10:'unknown'},{12:''},{14:''},{24:''}]) {
      expect(check([row(call,change)])).toMatchObject({ state:'review', matched:0 });
    }
    expect(check([call],[row(invoice,{4:'other'})]).state).toBe('review');
    expect(check([call],[row(invoice,{3:'another'})]).state).toBe('review');
  });
  it('counts retries separately and flags gaps, orphan invoices and bills on intercepted rows', () => {
    const retry = row(call,{2:'2',11:'是',24:'E2'});
    const second = row(invoice,{2:'2',4:'E2'});
    expect(check([call,retry],[second,invoice])).toMatchObject({ calls:2, matched:2, billed:'0.40077', retries:1 });
    expect(check([retry],[second]).pending).toBe(1);
    const blocked = row(call,{9:'本地拦截',10:'blocked',12:'',13:'',14:'',15:'',16:'否'});
    expect(check([blocked],[])).toMatchObject({ blocked:1, calls:0, matched:0, state:'blocked' });
    expect(check([blocked],[invoice]).pending).toBe(1);
    expect(check([call],[invoice,second])).toMatchObject({ pending:1, matched:1, billed:'0.40077' });
  });
  it('flags a cap reached by either side and refuses mixed currencies or invalid totals', () => {
    expect(check([call],[invoice],[tariff],'0.200385').atLimit).toBe(true);
    expect(check([call],[],[tariff],'0.2').atLimit).toBe(true);
    expect(check([call],[invoice],[tariff],'1','1').atLimit).toBe(true);
    expect(check([call],[invoice],[tariff],'0','0').atLimit).toBe(true);
    expect(() => check([call],[row(invoice,{9:'USD'})])).toThrow();
    expect(() => check([call,call])).toThrow();
    expect(() => check([call],[invoice,invoice])).toThrow();
    expect(() => check([call],[invoice],[tariff,tariff])).toThrow();
    expect(() => check([call],[invoice],[row(tariff,{3:'不明'})])).toThrow();
    expect(() => check([call],[row(invoice,{0:'SET2'})])).toThrow();
    for (const v of ['-1','1e3','NaN','00','1.5','=1+1']) expect(() => check([row(call,{12:v})])).toThrow();
    expect(() => check([row(call,{14:'101'})])).toThrow();
    expect(() => check([call],[row(invoice,{10:'0.0000000000001'})])).toThrow();
  });
});

describe('incomplete or ambiguous local records', () => {
  it('does not report a safe budget when missing receipts or a call with unknown usage could change the result', () => {
    expect(check([call],[],[tariff],'1','10')).toMatchObject({ budgetCheck:'incomplete', atLimit:false });
    expect(check([row(call,{16:'否'})],[invoice],[tariff],'10','')).toMatchObject({ budgetCheck:'incomplete' });
    expect(check([],[],[],'1','')).toMatchObject({ budgetCheck:'incomplete' });
    expect(check([call],[invoice],[tariff],'','')).toMatchObject({ budget:null,limit:null,budgetCheck:'unset' });
    expect(check()).toMatchObject({ budgetCheck:'below' });
    expect(check([call],[],[tariff],'','1')).toMatchObject({ budgetCheck:'reached' });
  });
  it('requires a duration and valid UTC and checks all fee references even for refused retries', () => {
    for (const change of [{7:''}, {6:'2026-02-29T00:00:00Z'}, {17:'other'}, {18:''}, {11:'是'}, {5:''}])
      expect(check([row(call,change)]).state).toBe('review');
    const retry = row(call,{2:'2',10:'refused',11:'是',24:'E2'});
    const charge = row(invoice,{2:'2',4:'E2'});
    expect(check([retry,call],[invoice,charge],[tariff],'0.40077','')).toMatchObject({ matched:2,retries:1,budgetCheck:'reached' });
    expect(() => check([retry,call],[invoice,row(charge,{4:'E1'})])).toThrow();
    expect(check([call],[row(invoice,{9:''})]).pending).toBe(1);
  });
  it('preserves confirmed zero usage, handles a minimum nonzero fee and rejects malformed values', () => {
    const zero = row(call,{12:'0',13:'0',14:'0',15:'0',19:'0',20:'0'});
    const free = row(invoice,{5:'0',6:'0',7:'0',8:'0',10:'0'});
    expect(check([zero],[free])).toMatchObject({ state:'matched',estimated:'0',billed:'0' });
    expect(check([zero],[free],[tariff],'0.000000000001','')).toMatchObject({budgetCheck:'below'});
    for (const value of ['Infinity','-0.1','1,00','.5','1e2','0.1234567890123']) {
      expect(() => check([call],[invoice],[tariff],value,'')).toThrow();
    }
    expect(() => check([call],[invoice],[tariff],'','1.5')).toThrow();
    expect(() => check([call],[invoice],[row(tariff,{4:'0.0000001'})])).toThrow();
    expect(() => parseTable('a\n' + 'x\n'.repeat(5001),['a'])).toThrow();
  });
  it('rejects non-CSV content, truncated data and unverifiable review rows', () => {
    for (const bad of ['', 'a,b\n1', 'a,b\n1,"2', 'a,b\n\0,2', 'b,a\n2,1'])
      expect(() => parseTable(bad,['a','b'])).toThrow();
    for (const corrupt of [{reason:123},{verdict:'ok'},{reason:'字'.repeat(801)},{admin:true}]) {
      const sheet=complete('R');
      expect(() => readSheet({...sheet,rows:{...sheet.rows,R01:{...sheet.rows.R01,...corrupt}}})).toThrow();
    }
    expect(() => readSheet(JSON.parse(JSON.stringify(complete('R')).replace('"R01"', '"__proto__"')))).toThrow();
  });
});
