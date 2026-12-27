import { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import samples from './samples.json';
import { compare, assess, dataset, empty, filled, makeSheet, readSheet, verdicts, type Sheet, type Decisions } from './ratings';
import { audit, encode, headers } from './costs';
import { auditHour, hourHeaders } from './hourly';

function download(filename: string, value: unknown) {
  const csv = filename.endsWith('.csv');
  const data = csv ? '\ufeff' + String(value) : JSON.stringify(value,null,2) + '\n';
  const url = URL.createObjectURL(new Blob([data], { type: csv ? 'text/csv;charset=utf-8' : 'application/json' }));
  const link = document.createElement('a');
  link.href = url; link.download = filename; link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 30000);
}

function attempt<T>(work: () => T) {
  try { return { value: work(), error: '' }; }
  catch (error) { return { value: undefined, error: error instanceof Error ? error.message : '文件内容不正确' }; }
}

function Upload({ label, json, onRead, onClear }: {
  label: string; json?: boolean; onRead: (text: string) => void; onClear?: () => void;
}) {
  const [message,setMessage] = useState('');
  const [failure,setFailure] = useState('');
  const ticket = useRef(0);
  const latest = useRef(onRead);
  useEffect(() => { latest.current = onRead; }, [onRead]);
  useEffect(() => () => { ticket.current++; }, []);
  const accept = json ? '.json' : '.csv';
  return <div className="upload">
    <label>{label}
      <span className="pick">
        <span aria-hidden="true">{message ? '更换文件' : '选择文件'}　↑</span>
        <input type="file" aria-label={label} accept={accept} onChange={async event => {
        const file = event.target.files?.[0];
        if (!file) return;
        event.target.value = '';
        const request = ++ticket.current;
        onClear?.(); setMessage('读取中…'); setFailure('');
        try {
          if (!file.name.toLowerCase().endsWith(accept) || file.size > 2000000 || !file.size)
            throw Error('请选择非空的 ' + accept + ' 文件，最大 2 MB');
          const text = new TextDecoder('utf-8', { fatal:true }).decode(await file.arrayBuffer());
          if (ticket.current !== request) return;
          latest.current(text);
          setMessage('已读入 ' + file.name);
        } catch (err) {
          if (ticket.current !== request) return;
          setMessage('');
          setFailure(err instanceof SyntaxError ? 'JSON 格式不正确' : err instanceof Error ? err.message : '无法读入');
        }
        }}/>
      </span>
    </label>
    {message && <small role="status">{message}</small>}
    {failure && <p className="error" role="alert">{failure}</p>}
  </div>;
}

function Rating({ id, entry, update }: { id: string; entry: Decisions[string]; update: (r: Decisions[string]) => void }) {
  return <fieldset>
    <legend>判定 · {id}</legend>
    <div className="choices">{verdicts.map(verdict => <button key={verdict} aria-pressed={entry.verdict === verdict}
      onClick={() => update({ ...entry, verdict })}>{verdict}</button>)}</div>
    <label>判定理由<textarea aria-label="判定理由" rows={3} maxLength={800} value={entry.reason}
      placeholder="指出答案中的依据、缺失的推理或具体错误"
      onChange={e => update({ ...entry, reason:e.target.value })}/></label>
  </fieldset>;
}

function Case({ id }: { id: string }) {
  const sample = samples.find(item => item.id === id)!;
  return <section className="case">
    <small>{id}　·　{sample.topic}　 /　前置知识　{sample.prerequisite}</small>
    <h3>{sample.task}</h3>
    <blockquote><small>待评作答</small><p>{sample.answer}</p></blockquote>
  </section>;
}

function randomOrder() {
  const deck = samples.map(s => s.id);
  for (let i = deck.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [deck[i],deck[j]] = [deck[j],deck[i]];
  }
  return deck;
}

function Ballot() {
  const [sheet,setSheet] = useState(() => makeSheet(''));
  const [order] = useState(randomOrder);
  const [index,setIndex] = useState(0);
  const [notice,setNotice] = useState('');
  const [dirty,setDirty] = useState(false);
  const id = order[index];
  const completed = order.filter(key => filled(sheet.rows[key])).length;
  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = true; };
    window.addEventListener('beforeunload',warn);
    return () => window.removeEventListener('beforeunload',warn);
  }, [dirty]);
  function change(value: Sheet) { setSheet(value); setDirty(true); setNotice(''); }
  function navigate(next: number) { setIndex(next); document.getElementById('current-case')?.focus(); }
  return <>
    <header><div><h2>独立盲评</h2><p>每人单独填写一份。题序随机，作答和判定通过样本编号对应。</p></div>
      <span className="number" aria-live="polite">已评 {completed} / {samples.length}</span></header>
    <div className="workspace">
      <aside className="panel">
        <label>评审代号<input value={sheet.reviewer} maxLength={24} autoComplete="off" placeholder="例如 A01"
          onChange={e => change({ ...sheet, reviewer:e.target.value })}/></label>
        <small>使用字母、数字、短横线或下划线。请勿填真实姓名。</small>
        <div className="deck" aria-label="样本选择">{order.map((key,i) => <button key={key} className={filled(sheet.rows[key]) ? 'filled' : ''}
          aria-current={i === index ? 'step' : undefined} onClick={() => navigate(i)}>{key}{filled(sheet.rows[key]) && ' ✓'}</button>)}</div>
        <button className="primary wide" onClick={() => {
          const result = attempt(() => readSheet(sheet));
          if (!result.value) { setNotice('评审代号须以字母或数字开头，最多 24 位。'); return; }
          download('review-' + sheet.reviewer + '.json',sheet); setDirty(false);
          setNotice(completed === samples.length ? '已请求下载评审表，请核对文件。' : '已请求下载草稿，补齐后再交给复核者。');
        }}>{completed === samples.length ? '导出评审表' : '导出草稿'}</button>
        {notice && <p role="status">{notice}</p>}
        <Upload json label="继续本人的草稿" onRead={text => {
          const next = readSheet(JSON.parse(text));
          if (dirty) throw Error('先导出当前修改，再载入其他文件。');
          if ((sheet.reviewer || Object.values(sheet.rows).some(row => row.reason || row.verdict)) &&
              !window.confirm('载入草稿会替换当前填写的内容。请确认导出的文件已保存，继续吗？')) throw Error('已保留当前评审内容。');
          setSheet(next); setIndex(Math.max(0,order.findIndex(key => !filled(next.rows[key])))); setNotice('');
        }}/>
      </aside>
      <section className="panel" tabIndex={-1} id="current-case">
        <Case id={id}/>
        <Rating id={id} entry={sheet.rows[id]} update={row => change({ ...sheet, rows:{ ...sheet.rows,[id]:row } })}/>
        <div className="bar"><button disabled={!index} onClick={() => navigate(index-1)}>上一题</button>
          <button className="link" disabled={completed === samples.length} onClick={() => {
            for (let n = 1; n <= order.length; n++) {
              const next = (index + n) % order.length;
              if (!filled(sheet.rows[order[next]])) { navigate(next); break; }
            }
          }}>跳到未评</button>
          <button className="primary" disabled={index === order.length-1} onClick={() => navigate(index+1)}>下一题 →</button></div>
      </section>
    </div>
  </>;
}

function Comparison() {
  const [pair,setPair] = useState<(Sheet | null)[]>([null,null]);
  const [decisions,setDecisions] = useState<Decisions>({});
  const [csv,setCsv] = useState<string | null>('');
  const [epoch,setEpoch] = useState(0);
  const comparison = attempt(() => pair[0] && pair[1] ? compare(pair[0],pair[1],decisions) : null);
  const human = comparison.value;
  const scoring = attempt(() => csv && human?.complete ? assess(human,csv) : null);
  const model = scoring.value;
  function put(i: number, sheet: Sheet | null) {
    setPair(prev => prev.map((s,j) => i === j ? sheet : s));
    setDecisions({}); setCsv(''); setEpoch(prev => prev+1);
  }

  return <>
    <header><div><h2>双人复核</h2><p>分别导入两名评审的 JSON。更换任一文件会清除本页的裁定和模型对照。</p></div></header>
    <div className="panel">
      <div className="files">{['评审甲','评审乙'].map((label,i) =>
        <Upload key={label} label={label} json onClear={() => put(i,null)}
          onRead={v => put(i,readSheet(JSON.parse(v)))}/>)}</div>
      {comparison.error && <p className="error" role="alert">{comparison.error}</p>}
      {!human && <p className="muted">等待两份不同代号的评审表。代号只能区分文件，实际独立性由组织者确认。</p>}
      {human && <>
        <p className="summary" role="status">已确定 {Object.keys(human.final).length} / {samples.length}　原始分歧 {human.conflicts.length}　缺评 {human.missing.length}</p>
        {!!human.missing.length && <p className="error">请原评审补齐判定和理由后重新导入，缺评样本为 {human.missing.join('、')}</p>}
        {human.conflicts.map(id => <section className="conflict" key={id}>
          <Case id={id}/>
          {pair.map((sheet,i) => <p key={i}><b>{i ? '乙' : '甲'} · {sheet!.rows[id].verdict}</b>　{sheet!.rows[id].reason}</p>)}
          <Rating id={id} entry={decisions[id] ?? empty()} update={r => setDecisions({ ...decisions,[id]:r })}/>
        </section>)}
        {human.complete && <details><summary>查看全部人工结论</summary>{samples.map(({id}) =>
          <p key={id}><b>{id} · {human.final[id].verdict}</b>　{human.final[id].reason}</p>)}</details>}
      </>}
    </div>
    {human?.complete && <section className="panel">
      <h3>模型对照 · 可选</h3>
      <p>仅导入已有的脱敏记录。工具不会提交题目或生成模型评分。每个样本选定一份结果，失败项单列。</p>
      <div className="files">
        <Upload key={epoch} label="模型结果 CSV" onRead={setCsv} onClear={() => setCsv(null)}/>
        <button onClick={() => download('模型结果模板.csv',encode(headers.model,[]))}>下载结果模板</button>
      </div>
      {csv !== '' && <button className="link" onClick={() => { setCsv(''); setEpoch(n => n+1); }}>移除模型记录</button>}
      {scoring.error && <p className="error" role="alert">{scoring.error}</p>}
      {!model?.results.length ? <p>尚无可核对的模型记录。</p> : <>
        <p className="summary">{model.batch} · {model.model} · {model.template}　有效 {model.assessed}　结构失败 {model.invalid}　缺失 {model.missing}</p>
        <p>关键错误放行 {model.acceptedError}/{model.coverage.关键错误}　补证不足放行 {model.acceptedPartial}/{model.coverage.需补证}　正确答案误拒 {model.rejectedValid}/{model.coverage.通过}</p>
        <p>无依据引用 {model.unsupported}　缺少可执行下一步 {model.noAction}　分母为 0 表示该类没有有效样本。</p>
      </>}
      <button className="primary" disabled={csv === null || !!scoring.error} onClick={() => download('人工复核报告.json',{
        dataset, reviewers:pair.map(s => s?.reviewer), independentReviews:pair, human, model,
        note:'仅汇总导入材料，无法证明评审独立性、记录来源或实际教学效果。',
      })}>导出复核报告</button>
    </section>}
  </>;
}

const blanks = { attempts:'', invoice:'', rates:'', usage:'', cost:'' };
const inputs = [
  ['attempts','用量记录'],['rates','费率'],
] as const;
const invoiceForm = ['invoice','独立账单'] as const;
const itemForms = [...inputs,invoiceForm] as const;
const hourForms = [...inputs,['usage','平台用量'],['cost','平台费用']] as const;
const columns = { ...headers, ...hourHeaders };

function HourlySummary({ files, budget, limit }: {
  files: Record<keyof typeof blanks,string | null>; budget: string; limit: string;
}) {
  const { attempts, rates, usage, cost } = files;
  if (!attempts || !rates || !usage || !cost) {
    const missing = hourForms.filter(([k])=>!files[k]).map(([,label])=>label);
    return <p className="panel muted" role="status">待导入　{missing.join('、')}</p>;
  }
  const { value:h, error } = attempt(()=>auditHour({ attempts,rates,usage,cost },budget,limit));
  if (!h) return <p role="alert" className="error panel">{error}</p>;
  const note = '按小时比对导入记录。请确认该时段和模型仅包含本批请求。没有核实单笔实付，不分摊费用。';
  return <section className="panel">
    <div className="bar hour-result">
      <h3 role="status">{h.state === 'matched' ? '小时汇总一致' : '小时汇总有差异'}</h3>
      <button className="primary" onClick={()=>download('小时核对报告.json',{ ...h,note })}>导出小时报告</button>
    </div>
    <p>{h.model}　·　{h.currency}　·　{h.batch}</p>
    <small>{h.start} 至 {h.end}</small>
    <div className="totals">
      <div>本地逐笔核算<b>{h.estimated}</b></div><div>平台付费汇总<b>{h.billed}</b></div>
      <div>平台用量按单价计算<b>{h.pricedUsage}</b></div><div>实付减本地核算<b>{h.difference}</b></div>
    </div>
    <table className="hour-table">
      <thead><tr><th>计量项</th><th>本地</th><th>平台</th></tr></thead>
      <tbody>{([['calls','请求次数'],['miss','普通输入'],['hit','缓存命中'],['output','输出']] as const)
        .map(([k,label])=><tr key={k}><th scope="row">{label}</th><td>{h.local[k]}</td><td>{h.provider[k] ?? '未单列'}</td></tr>)}</tbody>
    </table>
    {!!h.issues.length && <p role="alert" className="error">{h.issues.join('。')}</p>}
    {h.atLimit && <p className="error" role="alert">
      {[h.callsReached && '外呼次数',h.budgetReached && '金额'].filter(Boolean).join('、')}已达到或超过所填上限，请停止并核查。
    </p>}
    <p className="muted">重试 {h.retries} 次 · 本地拦截 {h.blocked} 次。{note}</p>
  </section>;
}

function Billing() {
  const [hourly,setHourly] = useState(() => location.hash === '#hourly');
  const forms = [...hourForms,invoiceForm] as const;
  const [files,setFiles] = useState<Record<keyof typeof blanks, string | null>>(blanks);
  const [budget,setBudget] = useState('');
  const [limit,setLimit] = useState('');
  const [epoch,setEpoch] = useState(0);
  const checked = attempt(() => hourly ? undefined : audit(files.attempts || encode(headers.attempts,[]),files.invoice || encode(headers.invoice,[]),
    files.rates || encode(headers.rates,[]),budget.trim(),limit.trim()));
  const a = itemForms.some(([k])=>files[k] === null) ? undefined : checked.value;
  return <>
    <header><div><h2>费用核对</h2><p>按同一批号和币种导入脱敏 UTF-8 CSV。</p></div>
      <button onClick={() => { setFiles(blanks); setBudget(''); setLimit(''); setEpoch(n => n+1); }}>清空本页</button></header>
    <section className="panel">
      <div className="billing-mode" role="group" aria-label="账单类型">
        <button aria-pressed={!hourly} onClick={()=>setHourly(false)}>逐笔账单</button>
        <button aria-pressed={hourly} onClick={()=>setHourly(true)}>小时汇总</button>
      </div>
      {hourly && <p className="muted hour-help">仅用于同一模型、同一费率且没有其他请求混入的一小时。先按模板删除账号、密钥、项目等列，只保留汇总数据。请勿上传原始导出包。</p>}
      <div className="files">{forms.map(([k,label]) => <div key={k + epoch} hidden={k === 'invoice' ? hourly : !hourly && (k === 'usage' || k === 'cost')}>
        <Upload label={label + ' CSV'} onRead={v => setFiles(prev => ({ ...prev, [k]:v }))}
          onClear={() => setFiles(prev => ({ ...prev, [k]:null }))}/>
        <button className="link" onClick={() => download(label + '模板.csv',encode(columns[k],[]))}>下载{label}模板</button>
      </div>)}</div>
      <div className="files limits">
        <label>金额上限<input inputMode="decimal" placeholder="未填则不判断" value={budget} onChange={e => setBudget(e.target.value)}/></label>
        <label>外呼次数上限<input inputMode="numeric" placeholder="未填则不判断" value={limit} onChange={e => setLimit(e.target.value)}/></label>
      </div>
      <details><summary>如何填写与核算</summary>
        {hourly && <>
          <p>用量记录与费率沿用原模板。平台用量和费用表使用相同模型与整点起止时间，保留时区。费用表仅接受一条 Paid 记录。</p>
          <p>平台用量需含 request_count、input_cache_miss_tokens、output_tokens。命中缓存时还需 input_cache_hit_tokens。每类一行，price 按单个 token 填写，请求次数的单价可留空。</p>
          <p>若同一时段混有其他批次、跨小时请求、赠送金、折扣或单独收取的请求费，请另查明细。小时汇总无法核实每笔实付。</p>
        </>}
        <p>同一批次、样本从尝试 1 开始，重试另起一行并递增编号。逐行填写独立证据编号。模型及费率版本须与对应表一致。</p>
        <p>使用“外呼”或“本地拦截”，结果状态填 received、refused、unknown、pending 或 blocked。是否重试、用量是否确认填“是”或“否”。时间采用 UTC，例如 2026-01-01T00:00:00Z。</p>
        <p>费率输入口径填“含缓存”或“不含缓存”。含缓存时从输入总量扣除缓存量再算普通输入费。其余三项分别按缓存、输出及其他单位计算。前三项单价按每百万单位，其他按单个单位。已确认无用量才填 0。</p>
        <p>精确比较到万亿分之一，不代做税费、折扣或账单舍入。费率、金额或用量不明时留空核查。每个文件最大 2 MB、5000 行。</p>
      </details>
    </section>
    {hourly && <HourlySummary files={files} budget={budget.trim()} limit={limit.trim()}/>}
    {checked.error && <p role="alert" className="error panel">{checked.error}</p>}
    {a && <section className="panel">
      <div className="bar"><h3 role="status">{{empty:'等待导入',matched:'已导入明细一致',blocked:'仅有本地拦截',review:'存在待核记录'}[a.state]}</h3>
        <button className="primary" disabled={!a.rows.length} onClick={() => download('费用核对报告.json',{
          ...a, note:'仅对导入行逐笔比对。已知小计不代表全额，未验证外部账单真实性或完整性。',
        })}>导出费用报告</button></div>
      <p>外呼 {a.calls}　其中重试 {a.retries}　本地拦截 {a.blocked}　一致 {a.matched}　待核 {a.pending}</p>
      <div className="totals"><div>已知核算小计 · {a.estimates} 笔<b>{a.estimated === null ? '—' : a.currency + ' ' + a.estimated}</b></div>
        <div>已知账单小计 · {a.charges} 笔<b>{a.billed === null ? '—' : a.currency + ' ' + a.billed}</b></div></div>
      {a.budgetCheck === 'incomplete' && <p className="error">记录不完整，暂无法判断是否在上限内。</p>}
      {a.budgetCheck === 'below' && <p>已导入明细低于所填上限。未导入的记录不在计算内。</p>}
      {a.atLimit && <p className="error" role="alert">已达到或超过所填上限，请停止并核查。</p>}
      {!!a.pending && <p className="error">缺项不能按零计算。核对完毕前，已知小计不代表总费用。</p>}
      <p className="muted">仅核对导入行，无法验证外部账单的真实性或完整性。此工具不授权或执行调用。</p>
      {a.rows.map(row => <div key={row.id} className="record">
        <div><b>{row.id}</b>　{row.status}<small>证据 {row.evidence || '缺失'}　核算 {row.estimate ?? '—'}　账单 {row.paid ?? '—'}</small></div>
        {row.issues.length > 0 && <p className="error">{row.issues.join('，')}</p>}
      </div>)}
    </section>}
  </>;
}

function App() {
  const [tab,setTab] = useState(() => location.hash === '#hourly' ? 2 : 0);
  return <main>
    <div className="mast"><h1><i aria-hidden="true">九</i> 九格行动 <span>本地复核台</span></h1><strong>全程离线</strong></div>
    <nav aria-label="复核步骤">{['独立盲评','双人复核','费用核对'].map((label,i) =>
      <button key={label} aria-current={tab === i ? 'page' : undefined} onClick={() => setTab(i)}>{label}</button>)}</nav>
    <p className="notice">仅在当前页面处理。刷新或关闭前请导出文件。请勿导入凭据、真实账号或真实学生作答。</p>
    <div hidden={tab !== 0}><Ballot/></div>
    <div hidden={tab !== 1}><Comparison/></div>
    <div hidden={tab !== 2}><Billing/></div>
    <footer>{tab === 2 ? '仅核对本页导入的记录' : 'NumPy 合成样本 · ' + dataset}　 /　未连接模型或账单服务</footer>
  </main>;
}

createRoot(document.getElementById('app')!).render(<App/>);
