import { audit, count, decimal, encode, headers, identifier, money, parseTable } from './costs';

// Accept only the columns needed for accounting, never account or key identifiers.
const period = ['start_time_iso','end_time_iso','model'];
export const hourHeaders = {
  cost: [...period,'wallet_type','cost','currency'],
  usage: [...period,'type','price','amount'],
};
type Files = { attempts:string; rates:string; cost:string; usage:string };
const types = ['request_count','input_cache_miss_tokens','input_cache_hit_tokens','output_tokens'] as const;
type Unit = typeof types[number];

function hour(value: string) {
  const match = /^(\d{4}-\d\d-\d\dT\d\d):00:00(Z|[+-](?:0\d|1[0-4]):00)$/.exec(value);
  const wall = value.slice(0,19) + 'Z';
  if (!match || !Number.isFinite(Date.parse(wall)) || new Date(wall).toISOString().slice(0,19) !== value.slice(0,19))
    throw Error('请使用带时区的整点，例如 2026-01-01T08:00:00+08:00');
  return Date.parse(value);
}

// Providers may pad a decimal with zeros beyond the tool's twelve places.
function exact(value: string) {
  return decimal(value.replace(/^(\d+\.\d{12})0+$/, '$1'));
}

function providerRows(csv:string, scope:string[]) {
  const units = new Map<Unit,{ count:bigint; price:bigint }>();
  for (const row of parseTable(csv,hourHeaders.usage)) {
    if (!scope.every((v,i)=>v === row[i])) throw Error('两张平台表的起止时间、时区和模型必须相同');
    const type = types.find(k=>k === row[3]);
    if (!type || units.has(type)) throw Error('用量类型未知或重复，请只导入单一来源的小时汇总');
    const price = type === 'request_count' && !row[4] ? 0n : exact(row[4]);
    if (type === 'request_count' && price) throw Error('不支持另按请求次数收费');
    units.set(type,{ count:count(row[5]),price });
  }
  if (!units.has('request_count') || !units.has('input_cache_miss_tokens') || !units.has('output_tokens'))
    throw Error('缺少请求次数、普通输入或输出用量');
  return units;
}

export function auditHour(files:Files, budget='', limit='') {
  const charges = parseTable(files.cost,hourHeaders.cost);
  if (charges.length !== 1) throw Error('每次只核对一个小时的一条付费汇总');
  const [start,end,model,wallet,amount,currency] = charges[0];
  const from = hour(start), to = hour(end);
  if (to-from !== 3_600_000 || start.slice(19) !== end.slice(19)) throw Error('费用表须覆盖同一时区的完整一小时');
  if (wallet !== 'Paid') throw Error('只支持 Paid 付费汇总，赠送或混合支付需单独核对');
  identifier(model);
  const paid = exact(amount);
  const provider = providerRows(files.usage,[start,end,model]);

  // Reuse the individual checks. Only the missing itemized bill is expected.
  const local = audit(files.attempts,encode(headers.invoice,[]),files.rates,budget,limit);
  if (!local.calls || local.estimated === null || local.rows.some(r=>r.issues.some(issue=>issue !== '缺少账单')))
    throw Error('请先检查本地用量、状态、重试、费率和证据编号，补齐未知记录');
  if (local.currency !== currency) throw Error('平台费用与本地记录的币种不符');
  const attempts = parseTable(files.attempts,headers.attempts).filter(r=>r[9] === '外呼');
  const plan = parseTable(files.rates,headers.rates).find(r=>r[0] === attempts[0][17] && r[1] === model);
  if (!plan) throw Error('没有对应模型的费率');
  let miss=0n, hit=0n, output=0n;
  for (const row of attempts) {
    const stamp=Date.parse(row[6]);
    if (stamp < from || stamp + Number(row[7]) >= to) throw Error('请求在时段之外或跨越结算边界');
    if (row[4] !== model || row[17] !== plan[0]) throw Error('每次限同一模型和费率版本');
    if (count(row[15]) || row[20]) throw Error('请分开核对其他计价单位或已有逐笔实付的记录');
    const cached=count(row[14]);
    miss+=count(row[12])-(plan[3]==='含缓存'?cached:0n);
    hit+=cached;
    output+=count(row[13]);
  }

  const issues:string[]=[];
  const app = [BigInt(local.calls),miss,hit,output];
  const labels = ['请求次数','普通输入','缓存命中','输出'];
  let priced=0n;
  for (const [i,type] of types.entries()) {
    const row = provider.get(type);
    if (!row) {
      if (app[i]) issues.push('平台缺少缓存命中记录');
      continue;
    }
    if (app[i] !== row.count) issues.push(labels[i]+'数量不符');
    if (i>0 && row.price !== decimal(plan[i+3],6)) issues.push(labels[i]+'单价不符');
    priced+=row.count*row.price;
  }
  const expected = decimal(local.estimated);
  if (priced !== paid) issues.push('平台用量乘单价与付费金额不符');
  if (expected !== paid) issues.push('本地核算与付费金额不符');
  const quantities = (values:(bigint|undefined)[]) => ({
    calls:values[0]?.toString(),miss:values[1]?.toString(),hit:values[2]?.toString() ?? null,output:values[3]?.toString(),
  });
  const budgetReached = !!budget && (paid>=decimal(budget) || expected>=decimal(budget));
  const callsReached = !!limit && (BigInt(local.calls)>=count(limit) || provider.get('request_count')!.count>=count(limit));
  return {
    scope:'hour' as const, state:issues.length?'review':'matched', start,end,model,currency,
    batch:local.batch, retries:local.retries, blocked:local.blocked, rateVersion:plan[0],
    local:quantities(app), provider:quantities(types.map(t=>provider.get(t)?.count)),
    estimated:local.estimated, pricedUsage:money(priced), billed:money(paid),
    difference:paid<expected?'-'+money(expected-paid):money(paid-expected),
    individualChargesVerified:0, issues, budget, limit,
    budgetReached, callsReached, atLimit:budgetReached || callsReached,
  };
}
