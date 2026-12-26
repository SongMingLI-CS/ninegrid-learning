import { ArrowRight, Search, X } from 'lucide-react';
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { Campaign, LearningState } from '../../shared/types';
import { isTaskUnlocked } from '../lib/engine';
import './TaskSearch.css';

export interface TaskLocation { stageIndex: number; chainId: string; taskId: string }
type Props = {
  campaign: Campaign;
  progress: LearningState['progress'];
  onLocate: (location: TaskLocation) => void;
  onDismiss: () => void;
};

const normalize = (text: string) => text.normalize('NFKC').toLowerCase();
const statuses = { ready: '可学习', locked: '待解锁', completed: '已完成' };

export function TaskSearch({ campaign, progress, onLocate, onDismiss }: Props) {
  const id = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const results = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState('');
  const [status, setStatus] = useState('');
  const [track, setTrack] = useState('');
  const [cursor, setCursor] = useState(0);

  const index = useMemo(() => campaign.stages.flatMap((stage, stageIndex) =>
    stage.tasks.map(task => {
      const chain = stage.chains?.find(item => item.taskIds.includes(task.id));
      const track = chain?.track ?? task.track ?? 'main';
      const status = progress[task.id]?.status === 'completed' ? 'completed'
        : isTaskUnlocked(campaign, progress, task.id) ? 'ready' : 'locked';
      const keywords = [task.title, stage.title, chain?.title, task.brief, ...(task.knowledgePoints ?? []),
        ...task.objectives.map(item => item.text)];
      return {
        title: task.title, stage: stage.title, minutes: task.minutes, status, track,
        keywords: normalize(keywords.join(' ')), name: normalize(task.title),
        location: { stageIndex, chainId: chain?.id ?? '', taskId: task.id },
      } as const;
    })), [campaign, progress]);

  const matches = useMemo(() => {
    const terms = normalize(query.trim()).split(/\s+/).filter(Boolean);
    const filtered = index.filter(item => (!status || status === item.status) && (!track || track === item.track)
      && terms.every(term => item.keywords.includes(term)));
    // Prefer title matches while preserving course order for ties.
    const inTitle = (item: typeof index[number]) => Number(terms.every(term => item.name.includes(term)));
    return terms.length ? filtered.sort((a, b) => inTitle(b) - inTitle(a)) : filtered;
  }, [index, query, status, track]);
  const current = Math.min(cursor, matches.length - 1);

  useLayoutEffect(() => {
    const element = dialog.current!;
    if (element.showModal) element.showModal();
    else element.setAttribute('open', '');
    const viewport = window.visualViewport;
    const resize = () => {
      if (!viewport) return;
      element.style.setProperty('--search-height', viewport.height + 'px');
      element.style.setProperty('--search-top', viewport.offsetTop + 'px');
    };
    resize();
    viewport?.addEventListener('resize', resize);
    viewport?.addEventListener('scroll', resize);
    input.current?.focus();
    return () => {
      viewport?.removeEventListener('resize', resize);
      viewport?.removeEventListener('scroll', resize);
      element.close?.();
    };
  }, []);
  useEffect(() => {
    results.current?.children[current]?.scrollIntoView?.({ block: 'nearest' });
  }, [current, matches]);

  function reset() {
    setQuery(''); setStatus(''); setTrack(''); setCursor(0); input.current?.focus();
  }

  return <dialog className="task-search" ref={dialog} aria-labelledby={id + '-title'}
    onCancel={event => { event.preventDefault(); onDismiss(); }}
    onKeyDown={event => {
      if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
      if (event.key === 'Escape') { event.preventDefault(); onDismiss(); }
    }}>
    <header>
      <h2 id={id + '-title'}>搜索任务</h2>
      <button type="button" className="icon-button" aria-label="关闭任务搜索" onClick={onDismiss}><X size={19}/></button>
    </header>
    <div className="task-search-field">
      <Search size={18} aria-hidden="true"/>
      <input ref={input} type="text" role="combobox" aria-label="搜索关键词" placeholder="任务、阶段或知识点"
        value={query} maxLength={160} aria-controls={id} aria-expanded="true" aria-autocomplete="list"
        aria-activedescendant={current >= 0 ? id + '-' + current : undefined}
        onChange={event => { setQuery(event.target.value); setCursor(0); }}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 || !matches.length) return;
          if (event.key === 'Enter') {
            event.preventDefault();
            if (!event.repeat) onLocate(matches[current].location);
          } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            setCursor((current + (event.key === 'ArrowDown' ? 1 : -1) + matches.length) % matches.length);
          }
        }}/>
      {query && <button type="button" className="icon-button" aria-label="清空关键词"
        onClick={() => { setQuery(''); setCursor(0); input.current?.focus(); }}><X size={16}/></button>}
    </div>
    <div className="task-search-filters">
      <select aria-label="任务状态" value={status} onChange={event => { setStatus(event.target.value); setCursor(0); }}>
        <option value="">所有状态</option>
        {Object.entries(statuses).map(([value, name]) => <option key={value} value={value}>{name}</option>)}
      </select>
      <select aria-label="任务路线" value={track} onChange={event => { setTrack(event.target.value); setCursor(0); }}>
        <option value="">所有路线</option>
        <option value="main">主线</option><option value="branch">支线</option>
      </select>
      <span role="status">{matches.length} 项</span>
    </div>
    <div ref={results} id={id} className="task-search-results" role="listbox" aria-label="匹配任务">
      {matches.map((item, i) => <button type="button" key={item.location.taskId}
        id={id + '-' + i} role="option" tabIndex={-1} aria-selected={current === i}
        onClick={() => onLocate(item.location)}>
        <span><strong>{item.title}</strong>
          <small><span>第 {item.location.stageIndex + 1} 阶段</span> · {item.stage} · <span>{item.track === 'main' ? '主线' : '支线'} · {item.minutes} 分钟</span></small>
        </span>
        <span data-status={item.status}>{statuses[item.status]} <ArrowRight size={14} aria-hidden="true"/></span>
      </button>)}
    </div>
    {!matches.length && <div className="task-search-empty">没有符合条件的任务
      <button type="button" className="text-button" onClick={reset}>重置筛选</button>
    </div>}
    <footer><span>选择后在课程总览中定位</span><span>↑ ↓ 选择　Enter 定位　Esc 关闭</span></footer>
  </dialog>;
}
