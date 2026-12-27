// Money is held as integer trillionths. Per-million rates accept six decimals.
export const headers = {
  attempts: '测试批号,样本编号,尝试序号,环境与身份模式,模型及版本,模板版本,开始UTC,耗时毫秒,请求阶段,本地拦截或外呼,结果状态,是否重试,输入单位,输出单位,缓存计价单位,其他计价单位,用量是否确认,费率版本,币种,核算金额,实付金额,对账状态,盲评结果,人工复核结论,证据编号'.split(','),
  invoice: '测试批号,样本编号,尝试序号,模型及版本,证据编号,输入单位,输出单位,缓存计价单位,其他计价单位,币种,实付金额'.split(','),
  rates: '费率版本,模型及版本,币种,输入口径,普通输入每百万,缓存每百万,输出每百万,其他每单位'.split(','),
  model: '测试批号,样本编号,模型及版本,模板版本,结构校验,模型判定,无依据引用,可执行下一步,证据编号'.split(','),
};

export function encode(columns: string[], records: string[][]) {
  return [columns, ...records].map(row => row.map(cell =>
    /["\r\n,]/.test(cell) ? '"' + cell.replaceAll('"', '""') + '"' : cell
  ).join(',')).join('\r\n') + '\r\n';
}

export function parseTable(raw: string, columns: string[]) {
  if (raw.length > 2_000_000) throw Error('单个文件不能超过 2 MB');
  const text = raw.replace(/^\uFEFF/, '');
  if (/[\0\uFFFD]/.test(text)) throw Error('请使用 UTF-8 编码');
  const rows: string[][] = [];
  let cell = '', row: string[] = [], quoted = false, closed = false;
  const bad = () => Error('第 ' + (rows.length + 1) + ' 条记录的列数或引号不正确');
  for (let i = 0; i <= text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === undefined) throw bad();
      if (ch !== '"') cell += ch;
      else if (text[i + 1] === '"') { cell += '"'; i++; }
      else { quoted = false; closed = true; }
    } else if (ch === ',' || ch === '\n' || ch === '\r' || ch === undefined) {
      if (!row.length && !cell && !closed && ch === undefined) break;
      row.push(cell.trim());
      cell = ''; closed = false;
      if (row.length > columns.length) throw bad();
      if (ch !== ',') {
        if (ch === '\r' && text[i + 1] === '\n') i++;
        if (row.length !== columns.length) throw bad();
        rows.push(row); row = [];
        if (rows.length > 5001) throw Error('每份表最多 5000 条记录');
      }
    } else if (closed) throw bad();
    else if (ch === '"') {
      if (cell) throw bad();
      quoted = true;
    } else cell += ch;
  }
  if (!rows.length || columns.some((name, i) => name !== rows[0][i])) throw Error('表头或列顺序不符，请使用对应模板');
  return rows.slice(1);
}

export function identifier(value: string) {
  if (!/^[\w\u4e00-\u9fff][\w\u4e00-\u9fff.:/-]{0,99}$/.test(value)) throw Error('编号或版本不合规，请使用脱敏的短标识');
  return value;
}
export function count(value: string) {
  if (!/^(0|[1-9]\d{0,14})$/.test(value)) throw Error('数量应填写非负整数');
  return BigInt(value);
}
export function decimal(value: string, digits = 12) {
  const [whole, fraction = ''] = value.split('.');
  if (!/^(0|[1-9]\d{0,14})(\.\d+)?$/.test(value) || fraction.length > digits) throw Error('金额或费率格式错误，最多 ' + digits + ' 位小数');
  return BigInt(whole + fraction.padEnd(digits, '0'));
}
export function money(total: bigint) {
  const s = total.toString().padStart(13, '0');
  return (s.slice(0, -12) + '.' + s.slice(-12)).replace(/\.?0+$/, '');
}
function rates(values: string[]) {
  if (values.length !== 5 || !['含缓存', '不含缓存'].includes(values[0])) throw Error('输入口径应为含缓存或不含缓存');
  return [decimal(values[1], 6), decimal(values[2], 6), decimal(values[3], 6), decimal(values[4])];
}
export function price(units: string[], values: string[]) {
  if (units.length !== 4) throw Error('计价单位不完整');
  const [input, output, cache, other] = units.map(count);
  const [normalRate, cacheRate, outputRate, otherRate] = rates(values);
  const normal = values[0] === '含缓存' ? input - cache : input;
  if (normal < 0n) throw Error('缓存数量超过了含缓存的输入总量');
  return money(normal * normalRate + cache * cacheRate + output * outputRate + other * otherRate);
}

function unique<T>(map: Map<string, T>, key: string, value: T) {
  if (map.has(key)) throw Error('批号、样本、尝试序号或费率版本重复');
  map.set(key, value);
}
function key(row: string[]) {
  if (count(row[2]) < 1n) throw Error('尝试序号从 1 开始');
  return [identifier(row[0]), identifier(row[1]), row[2]].join(' · ');
}
function checkUnits(units: string[]) {
  for (const unit of units) if (unit !== '') count(unit);
}
function checkEvidence(set: Set<string>, evidence: string) {
  if (!evidence) return;
  if (set.has(identifier(evidence))) throw Error('证据编号重复，请逐笔分配编号');
  set.add(evidence);
}
function utc(value: string) {
  return /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(value)
    && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 19) === value.slice(0, 19);
}

export function audit(usage: string, statement: string, tariff: string, budget: string, limit: string) {
  const attempts = new Map<string, string[]>(), bills = new Map<string, string[]>(), plans = new Map<string, string[]>();
  const currencies = new Set<string>(), batches = new Set<string>();
  const appRefs = new Set<string>(), billRefs = new Set<string>();
  const cap = budget ? decimal(budget) : null;
  const max = limit ? count(limit) : null;
  for (const r of parseTable(tariff, headers.rates)) {
    rates(r.slice(3));
    currencies.add(r[2]);
    unique(plans, JSON.stringify([identifier(r[0]), identifier(r[1])]), r.slice(3));
  }
  for (const r of parseTable(usage, headers.attempts)) {
    batches.add(r[0]);
    if (r[18]) currencies.add(r[18]);
    if (!['外呼','本地拦截'].includes(r[9])) throw Error('请注明外呼或本地拦截');
    checkUnits(r.slice(12,16));
    checkEvidence(appRefs,r[24]);
    if (r[7]) count(r[7]);
    if (r[19]) decimal(r[19]);
    if (r[20]) decimal(r[20]);
    unique(attempts, key(r), r);
  }
  for (const r of parseTable(statement, headers.invoice)) {
    batches.add(r[0]);
    if (r[9]) currencies.add(r[9]);
    checkUnits(r.slice(5,9));
    checkEvidence(billRefs,r[4]);
    if (r[10]) decimal(r[10]);
    unique(bills, key(r), r);
  }
  if (batches.size > 1) throw Error('请按测试批号分别核对');
  const currency = [...currencies][0] || '';
  if (currencies.size > 1 || (currencies.size && !/^[A-Z]{3}$/.test(currency))) throw Error('每批限一个三字母币种，不自动换汇');
  let calls = 0, blocked = 0, retries = 0, matched = 0, pending = 0;
  let estimated = 0n, billed = 0n, estimates = 0, charges = 0;
  const rows = [];
  for (const id of new Set([...attempts.keys(),...bills.keys()])) {
    const r = attempts.get(id), invoice = bills.get(id);
    const issues: string[] = [];
    let estimate: string | null = null;
    const amount = invoice?.[10] ? decimal(invoice[10]) : null;
    if (amount !== null) { billed += amount; charges++; }
    if (!r) issues.push('账单没有对应尝试');
    else {
      const retry = r[2] !== '1';
      if (!r[3] || !r[4] || !r[5] || !r[7] || !r[8] || !utc(r[6]) || !r[24]) issues.push('身份、模型、模板、耗时、用途、UTC 时间或证据缺失');
      if (r[11] !== (retry ? '是' : '否')) issues.push('重试标志与序号不一致');
      if (retry && !attempts.has(key([r[0],r[1],String(Number(r[2])-1)]))) issues.push('缺少上一次尝试');
      if (r[9] === '本地拦截') {
        blocked++;
        if (invoice) issues.push('本地拦截却存在账单');
        if (r[10] !== 'blocked' || [...r.slice(12,16),r[19],r[20]].some(s => s && decimal(s) > 0n)) issues.push('拦截状态或费用异常');
      } else {
        calls++;
        if (retry) retries++;
        if (!['received','refused'].includes(r[10])) issues.push('调用结果未确认');
        if (!r[18]) issues.push('缺少应用币种');
        const plan = plans.get(JSON.stringify([r[17], r[4]]));
        const units = r.slice(12,16);
        if (!plan) issues.push('缺少匹配费率');
        if (r[16] !== '是' || units.includes('')) issues.push('用量未确认');
        else if (plan) {
          estimate = price(units, plan);
          estimated += decimal(estimate); estimates++;
          if (r[19] && decimal(r[19]) !== decimal(estimate)) issues.push('应用核算金额不符');
        }
        if (!invoice) issues.push('缺少账单');
        else {
          if (!invoice[4] || invoice[4] !== r[24] || invoice[3] !== r[4]) issues.push('模型或证据编号不符');
          if (!invoice[9]) issues.push('缺少账单币种');
          if (units.some((v,i) => !invoice[i+5] || v !== invoice[i+5])) issues.push('账单用量不符');
          if (amount === null) issues.push('缺少实付金额');
          else {
            if (estimate !== null && decimal(estimate) !== amount) issues.push('核算与账单不符');
            if (r[20] && decimal(r[20]) !== amount) issues.push('实付记录与账单不符');
          }
        }
      }
    }
    if (issues.length) pending++;
    else if (r?.[9] === '外呼') matched++;
    rows.push({ id, model: r?.[4] || invoice?.[3], rateVersion: r?.[17] || null,
      attemptStatus: r?.[10] || null, invoiceEvidence: invoice?.[4] || null, evidence: r?.[24] || invoice?.[4], estimate, paid: amount === null ? null : money(amount),
      status: issues.length ? '待核' : r?.[9] === '外呼' ? '一致' : '已拦截', issues });
  }
  const atLimit = (cap !== null && (estimated >= cap || billed >= cap)) || (max !== null && BigInt(calls) >= max);
  const budgetCheck = cap === null && max === null ? 'unset' : atLimit ? 'reached'
    : pending || !rows.length ? 'incomplete' : 'below';
  return {
    budgetCheck, state: pending ? 'review' : matched ? 'matched' : blocked ? 'blocked' : 'empty',
    batch: [...batches][0], currency, budget: budget || null, limit: limit || null, atLimit, calls, blocked, retries,
    matched, pending, estimated: estimates ? money(estimated) : null, billed: charges ? money(billed) : null,
    estimates, charges, rows,
  };
}
