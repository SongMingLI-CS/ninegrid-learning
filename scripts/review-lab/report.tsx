import { useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { analyse, outcomes, summarize, type Observation } from './benchmark';

type Report = ReturnType<typeof analyse>;
type Variant = Report['versions'][number];
const num = (n: number) => n.toLocaleString('en-US');
const rate = (n: number, d: number) => d ? n + ' / ' + d : '—';
const percent = (n: number, d: number) => d ? (n * 100 / d).toFixed(1) + '%' : '—';
const flag = (value: boolean | null) => value === null ? '未标注' : value ? '是' : '否';
const transfer = (value: unknown) => {
  const href = URL.createObjectURL(new Blob([JSON.stringify(value, null, 2) + '\n'], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = href;
  a.download = '九格-模型实测.json';
  a.click();
  window.setTimeout(() => URL.revokeObjectURL(href), 30000);
};
function Matrix({ report, active, pick }: { report: Report; active: number; pick: (index: number) => void }) {
  return <section aria-label="提示词对比" className="matrix">
    <div className="line legend" aria-hidden="true">
      <span>提示词</span><span>与参考一致 / 总数</span><span>关键错误误放</span><span>缺理由误放</span>
      <span>正确误拒</span><span>结构失败</span><span>总 token</span>
    </div>
    {report.versions.map((version, index) => {
      const s = summarize(version.cases);
      return <button type="button" key={version.id} aria-label={version.label} aria-description={`一致 ${s.matched}，共 ${s.total} 条。关键错误误放 ${s.acceptedError}，缺理由误放 ${s.acceptedPartial}，误拒 ${s.rejectedValid}，结构失败 ${s.invalid}。`} className="line version"
        aria-pressed={index === active} onClick={() => pick(index)}>
        <span className="vname"><i aria-hidden="true" />{version.label}</span>
        <span className="ratio"><strong>{rate(s.matched, s.total)}</strong>{' '}<small>{percent(s.matched, s.total)}</small></span>
        <span className="measure"><b>错误放行</b>{rate(s.acceptedError, s.wrong)}</span>
        <span className="measure"><b>缺理由放行</b>{rate(s.acceptedPartial, s.partial)}</span>
        <span className="measure"><b>误拒</b>{rate(s.rejectedValid, s.accepted)}</span>
        <span className="measure"><b>结构失败</b>{s.invalid}</span>
        <span className="total">{num(s.input + s.output)}</span>
      </button>;
    })}
  </section>;
}
function Findings({ row, versions, select, active }: {
  row: Observation; versions: Variant[]; select: (i: number) => void; active: number;
}) {
  const { question: q, evaluation: e } = row;
  return <article className="detail" aria-label="样本详情" key={row.id + row.batch}>
    <header><h3>{q.id}　{q.topic}</h3><span className={'tag ' + (row.verdict === outcomes[0] ? 'ok' : '')}>{row.verdict}</span></header>
    <p>{q.task}</p>
    <div className="answer"><h4>原始作答</h4><p>{q.answer}</p></div>
    <div className="reference"><h4>预设参考 · {q.expected}</h4><p>{q.check}</p></div>
    <div className="row-switch" aria-label="切换同一作答的反馈">
      {versions.map((version, i) => {
        const item = version.cases.find(c => c.id === q.id)!;
        return <button type="button" key={version.id} aria-pressed={active === i}
          onClick={() => select(i)}>{version.label}　{item.evaluation?.score ?? '无分'}</button>;
      })}
    </div>
    {row.note && <aside><h4>复查提示</h4><p>{row.note}</p></aside>}
    <h4>模型原文 · {e ? (e.passed ? '通过' : '不通过') + '，' + e.score + ' 分' : '未取得有效判定'}</h4>
    {e ? <>
      <p>{e.feedback}</p>
      {e.gaps.length > 0 && <ul>{e.gaps.map((gap, i) => <li key={i}>{gap}</li>)}</ul>}
      <h4>模型建议的下一步</h4><p>{e.nextStep}</p>
    </> : <p>{row.stop === 'length' ? '达到输出上限，响应被截断。' : '返回内容未通过校验。'}本次用量仍计入合计。</p>}
    {(row.unsupported !== null || row.actionable !== null) && <p className="muted">
      整理者标注　无依据引用 {flag(row.unsupported)}　·　下一步可执行 {flag(row.actionable)}
    </p>}
    <p className="muted">{row.source === 'app' ? '应用评分' : '短答拦截后单独补测'} · HTTP {row.http} · 推理 {(row.ms / 1000).toFixed(2)} 秒 · 输入 {num(row.reply[0])} / 输出 {num(row.reply[1])}</p>
    <details><summary>查看原始输出与摘要</summary>
      <pre>{row.raw || '空响应'}</pre>
      <p>批次 {row.batch}　{row.start}</p>
      <p>停止原因　{row.stop}</p>
      <p>请求消息 SHA-256　{row.promptHash}</p><p>完整回包 SHA-256　{row.responseHash}</p>
    </details>
  </article>;
}
function Samples({ report, active, pick }: { report: Report; active: number; pick: (index: number) => void }) {
  const [group, setGroup] = useState('');
  const [path, setPath] = useState('');
  const [filter, setFilter] = useState('问题');
  const [selected, setSelected] = useState('');
  const [needle, setNeedle] = useState('');
  const [showFilters, expand] = useState(false);
  const detail = useRef<HTMLDivElement>(null);
  const { cases } = report.versions[active];
  const visible = cases.filter(o => (!group || o.question.group === group) && (!path || o.source === path) &&
    (!filter || (filter === '问题' ? o.verdict !== outcomes[0] : filter === '有批注' ? !!o.note : filter === o.verdict)) &&
    (!needle.trim() || [o.id, o.question.topic, o.question.task, o.question.answer].join(' ').toLowerCase().includes(needle.trim().toLowerCase())));
  const current = visible.find(o => o.id === selected) ?? visible[0];
  const which = visible.indexOf(current);
  function clear() { setFilter(''); setGroup(''); setPath(''); setNeedle(''); setSelected(''); }
  function preserve(i: number) {
    if (i === active) return;
    const next = report.versions[i].cases.find(r => r.id === current.id)!;
    if (filter === '问题' ? next.verdict === outcomes[0] : filter === '有批注' ? !next.note : filter && next.verdict !== filter) {
      setFilter('');
    }
    setSelected(current.id);
    pick(i);
  }
  function open(key: string) {
    setSelected(key);
    if (window.matchMedia('(max-width: 760px)').matches) {
      requestAnimationFrame(() => { detail.current?.focus({ preventScroll: true }); detail.current?.scrollIntoView({ block: 'start' }); });
    }
  }
  return <section aria-label="逐题核对">
    <button type="button" className="disclosure" aria-expanded={showFilters} aria-controls="filters" onClick={() => expand(!showFilters)}>
      <span>{[filter || '全部判定', group, path === 'direct' ? '独立补测' : path ? '应用评分' : '', needle.trim()].filter(Boolean).join(' · ')}</span>
      <strong>{showFilters ? '收起筛选 −' : '筛选与搜索 ＋'}</strong>
    </button>
    <div id="filters" className={'filters' + (showFilters ? '' : ' folded')}>
      <label>判定<select aria-label="判定" value={filter} onChange={e => setFilter(e.target.value)}>
        <option value="">全部判定</option><option value="问题">误判与失败</option>
        {outcomes.map(s => <option key={s}>{s}</option>)}<option>有批注</option>
      </select></label>
      <label>题组<select aria-label="题组" value={group} onChange={e => setGroup(e.target.value)}>
        <option value="">全部题组</option>
        {[...new Set(cases.map(o => o.question.group))].map(g => <option key={g}>{g}</option>)}
      </select></label>
      <label>路径<select aria-label="路径" value={path} onChange={e => setPath(e.target.value)}>
        <option value="">全部路径</option><option value="app">应用评分</option><option value="direct">独立补测</option>
      </select></label>
      <label className="search">搜索<input type="search" aria-label="搜索" placeholder="编号、题目或作答" value={needle} onChange={e => setNeedle(e.target.value)} /></label>
      <button onClick={clear} type="button">清空筛选</button>
    </div>
    <div className="pair">
      <div className="list" id="sample-list">
        <h3 aria-live="polite">{report.versions[active].label} · {visible.length} 条</h3>
        <div className="entries">
          {visible.map(o => <button key={o.id} type="button" aria-pressed={o.id === current.id} onClick={() => open(o.id)}>
            <span>{o.id}　{o.question.topic}</span>
            <small>{o.verdict}　{o.evaluation?.score ?? '—'}</small>
          </button>)}
        </div>
      </div>
      <div tabIndex={-1} ref={detail} className="target">
        {current ? <>
          <div className="pager">
            <a href="#sample-list">样本列表</a><span>{which + 1} / {visible.length}</span>
            <button type="button" disabled={which <= 0} onClick={() => setSelected(visible[which - 1].id)}>上一条</button>
            <button type="button" disabled={which + 1 >= visible.length} onClick={() => setSelected(visible[which + 1].id)}>下一条</button>
          </div>
          <Findings row={current} versions={report.versions} active={active} select={preserve} />
        </> : <div className="empty"><p>当前筛选下没有记录。</p><button type="button" onClick={clear}>查看全部作答</button></div>}
      </div>
    </div>
  </section>;
}
function Usage({ variant }: { variant: Variant }) {
  const s = summarize(variant.cases);
  return <section className="usage" aria-label="用量明细">
    <h3>{variant.label} · 本机用量</h3>
    <div className="totals">
      <div><h4>应用记录 · {s.app} 次</h4><strong>{num(s.appInput)} / {num(s.appOutput)}</strong></div>
      <div><h4>独立补测 · {s.direct} 次</h4><strong>{num(s.input - s.appInput)} / {num(s.output - s.appOutput)}</strong></div>
      <div><h4>模型合计 · {s.total} 次</h4><strong>{num(s.input)} / {num(s.output)}</strong></div>
    </div>
    <p>每对数字为输入 / 输出 token。应用记录包含已发出但未取得有效判定的调用。独立补测单独计量。</p>
    <p className="message">已核对回包用量、连续计数器差值、应用数据库记录和接口汇总。没有服务商账单或费率，无法核定商业费用。</p>
    {variant.batches.map(b => <details key={b.id}>
      <summary>{b.group} 组 · {b.id}　{b.api[0]} 次应用，{b.rows.length - b.api[0]} 次补测</summary>
      <p>应用用量接口　{num(b.api[1])} / {num(b.api[2])}　<span>服务计数　{b.before.slice(0, 2).join(' / ')} → {b.after.slice(0, 2).join(' / ')}</span></p>
      <table>
        <thead><tr><th>编号</th><th>HTTP</th><th>回包</th><th>计数差</th><th>应用账</th></tr></thead>
        <tbody>{b.rows.map(o => <tr key={o.id}>
          <td>{o.id}</td><td>{o.http}</td><td>{o.reply.slice(0, 2).join(' / ')}</td>
          <td>{o.after.slice(0, 2).map((m, i) => m - o.before[i]).join(' / ')}</td><td>{o.db?.join(' / ') ?? '补测'}</td>
        </tr>)}</tbody>
      </table>
      <p>计量轨迹 SHA-256　{b.trace}</p>
    </details>)}
  </section>;
}
function Method({ report }: { report: Report }) {
  const { data } = report;
  return <section className="usage">
    <h3>如何读这份结果</h3>
    <p>{data.settings}</p>
    <p>判定一致只表示模型的通过与否和预设参考相符。批注是整理者的复查意见。反馈、缺口和下一步可能含有事实错误，请结合题目复查。</p>
    <p>总数包含结构失败。误放与误拒的分母只统计有有效判定的同类样本，横线表示没有分母。分数至少 70 且通过标记与分数一致，才算通过。计数一致不能证明记录来源、独立盲评或教学效果。</p>
    <table>
      <thead><tr><th>提示词</th><th>应用一致</th><th>补测一致</th><th>有效结构</th></tr></thead>
      <tbody>{report.versions.map(v => {
        const app = summarize(v.cases.filter(o => o.source === 'app'));
        const direct = summarize(v.cases.filter(o => o.source === 'direct'));
        return <tr key={v.id}><th>{v.label}</th><td>{rate(app.matched, app.total)}</td>
          <td>{rate(direct.matched, direct.total)}</td><td>{rate(v.cases.length - app.invalid - direct.invalid, v.cases.length)}</td></tr>;
      })}</tbody>
    </table>
    <h3>各组与参考一致的作答</h3>
    <table>
      <thead><tr><th>题组</th>{report.versions.map(v => <th key={v.id}>{v.label}</th>)}</tr></thead>
      <tbody>{[...new Set(data.questions.map(q => q.group))].map(group =>
        <tr key={group}><th>{group}</th>{report.versions.map(v => {
          const summary = summarize(v.cases.filter(o => o.question.group === group));
          return <td key={v.id}>{rate(summary.matched, summary.total)}</td>;
        })}</tr>)}</tbody>
    </table>
    <details><summary>版本与文件摘要</summary>
      <p>基线提交　{data.revision}</p><p>模型权重　{data.weights}</p>
      <p>测试计划　{data.protocol}</p>{report.versions.map(v => <p key={v.id}>{v.label}　{v.systemHash}</p>)}
    </details>
  </section>;
}

function Dashboard({ report }: { report: Report }) {
  const [active, setActive] = useState(0);
  const [tab, setTab] = useState(0);
  const { data, versions } = report;
  return <>
    <header className="heading">
      <div><div className="eyebrow">{data.model}　 /　{data.revision.slice(0, 7)}</div><h1>本地模型评分对照</h1></div>
      <div className="tools">
        <span>{data.questions.length} 条作答 · {versions.length} 套提示词</span>
        <button type="button" onClick={() => transfer(data)}>导出实测 JSON</button>
      </div>
    </header>
    <Matrix report={report} active={active} pick={setActive} />
    <p className="muted"><span className="screen">选择一行查看明细。误放、误拒只统计结构有效的同类作答。</span>判定相符仍可能有反馈错误。</p>
    <nav aria-label="报告内容">{['逐题核对', '用量明细', '验收口径'].map((label, i) =>
      <button type="button" key={label} aria-pressed={tab === i} onClick={() => setTab(i)}>{label}</button>)}</nav>
    <div hidden={tab !== 0}><Samples report={report} active={active} pick={setActive} /></div>
    {tab === 1 && <Usage variant={versions[active]} />}
    {tab === 2 && <Method report={report} />}
  </>;
}

const read = (source: string) => {
  try { return { report: analyse(JSON.parse(source)), error: '' }; }
  catch (e) { return { report: null, error: e instanceof SyntaxError ? 'JSON 内容不完整或格式无效。'
    : e instanceof Error ? e.message : '无法核验数据。' }; }
};
function App() {
  const embedded = document.getElementById('benchmark-data')?.textContent;
  const [state, setState] = useState(() => embedded ? read(embedded) : { report: null, error: '' });
  const ticket = useRef(0);
  const [busy, setBusy] = useState(false);
  return <>
    <header className="mast"><div><span className="brand"><i aria-hidden="true">九</i>九格行动</span>
      <span className="local">离线复核</span>
      <label className="file">{state.report ? '换一份记录' : '导入实测 JSON'}
        <input type="file" accept=".json" aria-label="导入实测 JSON" onChange={async e => {
          const f = e.target.files?.[0];
          if (!f) return;
          e.target.value = '';
          const id = ++ticket.current;
          setState({ report: null, error: '' });
          setBusy(true);
          try {
            if (f.size < 1 || f.size > 4000000 || !f.name.toLowerCase().endsWith('.json')) throw Error();
            const raw = new TextDecoder('utf-8', { fatal: true }).decode(await f.arrayBuffer());
            if (ticket.current === id) setState(read(raw));
          } catch {
            if (ticket.current === id) setState({ report: null, error: '请选择不超过 4 MB 的 UTF-8 JSON 文件。' });
          } finally {
            if (ticket.current === id) setBusy(false);
          }
        }} />
      </label>
    </div></header>
    <main>{state.report ? <Dashboard key={ticket.current} report={state.report} /> : <section className="empty">
      <h1>本地模型评分对照</h1>
      {busy && <p role="status">正在核对用量与样本…</p>}
      {state.error && <p role="alert">{state.error}</p>}
      <p>导入一份脱敏的九格实测记录，逐题核对判定、原始反馈与 token 用量。</p>
      <p>仅支持 ninegrid-benchmark-1 格式。请勿载入个人作答或凭据。</p>
      {embedded && !busy && !state.report && <button type="button" onClick={() => setState(read(embedded))}>恢复随附记录</button>}
    </section>}</main>
    <footer>九格行动　·　文件只在当前页面处理。页面不会调用模型，也不会上传记录。</footer>
  </>;
}
createRoot(document.getElementById('app')!).render(<App />);
