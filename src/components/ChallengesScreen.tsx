import { useEffect,useMemo,useState } from 'react';
import { AlertTriangle,ArrowLeft,ArrowRight,Clock3,LockKeyhole,ShieldCheck,Swords } from 'lucide-react';
import { CHALLENGES, formatHafverCoins, MAX_HAFVER_COINS } from '../../shared/economy';
import type { ChallengeTier } from '../../shared/economy';
import type { LearningState } from '../../shared/types';
import { isTaskUnlocked } from '../lib/engine';
import { apiFetch } from '../lib/api';
import './EconomyScreens.css';
type Season = {
  id: string;
  title: string;
  state: LearningState;
  lifecycleStatus: 'active' | 'paused' | 'archived';
};
type Run={id:string;season_id:string;task_id:string;tier:ChallengeTier;status:string;entry_fee:number;prompt:string;evidence?:string;evaluation?:{passed:boolean;score:number;feedback:string;gaps:string[];nextStep:string};reward_item?:any;deadline_at:string;settled_at?:string};
const labels:Record<string,string>={'small-purple':'小紫','small-gold':'小金','large-gold':'大金','small-red':'小红','large-red':'大红'}; const money=formatHafverCoins;
function formatRewardEstimate(value: unknown) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > MAX_HAFVER_COINS) {
    return '暂不可用';
  }
  return `约 ${money(Math.round(value))} 币`;
}
export function ChallengesScreen({account,onExit,onLogout,onNavigate}:{account:string;onExit:()=>void;onLogout:()=>void;onNavigate:(path:string)=>void}){
 const [seasons,setSeasons]=useState<Season[]>([]),[tiers,setTiers]=useState<any[]>([]),[runs,setRuns]=useState<Run[]>([]),[balance,setBalance]=useState(0),[seasonId,setSeasonId]=useState(''),[taskId,setTaskId]=useState(''),[tierId,setTierId]=useState<ChallengeTier>('ordinary'),[active,setActive]=useState<Run|null>(null),[answer,setAnswer]=useState(''),[busy,setBusy]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState('');
 async function refresh(){try{const [c,s,w,h]=await Promise.all([apiFetch('/api/challenges'),apiFetch('/api/seasons'),apiFetch('/api/wallet'),apiFetch('/api/challenges/history')]);if(![c,s,w,h].every(r=>r.ok))throw Error('挑战档案载入失败');const [cd,sd,wd,hd]=await Promise.all([c.json(),s.json(),w.json(),h.json()]);setTiers(cd.tiers);setSeasons(sd.seasons);setBalance(Number(wd.wallets?.find((x:any)=>x.currency==='learning-coin')?.balance??0));const all=hd.challenges as Run[];setRuns(all);
   const available = (sd.seasons as Season[]).filter(item => item.lifecycleStatus === 'active');
   const currentId = available.find(item => item.id === sd.currentSeasonId)?.id;
   setSeasonId(previous => previous || currentId || available[0]?.id || '');
   const current=all.find(run=>['active','evaluating'].includes(run.status));if(current){setActive(current);setAnswer(current.evidence??'');setTierId(current.tier);setSeasonId(current.season_id);setTaskId(current.task_id)}}catch(e){setError(e instanceof Error?e.message:'连接失败，挑战状态仍保存在服务器。')}}
 useEffect(()=>{void refresh()},[]);
 const season = seasons.find(item => item.id === seasonId && item.lifecycleStatus === 'active');
 const ready = useMemo(() => {
   if (!season) return [];
   const { campaign, progress } = season.state;
   return campaign.stages.flatMap(stage => stage.tasks).filter(item =>
     progress[item.id]?.status !== 'completed' && isTaskUnlocked(campaign, progress, item.id));
 }, [season]);
 // Browsers display the first option even when a controlled value has no match.
 // Preview and submit that same task. A stale explicit choice requires reselection.
 const task = taskId ? ready.find(item => item.id === taskId) : ready[0];
 const activeSeason=active?seasons.find(item=>item.id===active.season_id):undefined;const activeTask=activeSeason?.state.campaign.stages.flatMap(stage=>stage.tasks).find(item=>item.id===active?.task_id);const tier=tiers.find(item=>item.id===tierId);

 const validAmounts = tier && Number.isSafeInteger(tier.entryFee) && tier.entryFee > 0
   && Number.isSafeInteger(balance) && balance >= 0;
 const canEnter = !!season && !!task && !!validAmounts && balance >= tier.entryFee && !busy;

 async function enter(){if(!canEnter||!season||!task)return;setBusy(true);setError('');setNotice('');try{const r=await apiFetch('/api/challenges/enter',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({seasonId:season.id,taskId:task.id,tier:tierId})});const data=await r.json();if(!r.ok)throw Error(data.error==='INSUFFICIENT_BALANCE'?`余额不足，需要 ${money(data.required)} 哈弗币。`:data.error==='DAILY_CHALLENGE_LIMIT'?'24小时内只能参加一局挑战。':data.error??'无法进入挑战');setActive({...data.challenge,season_id:season.id,task_id:task.id,tier:tierId,entry_fee:data.challenge.entryFee,deadline_at:data.challenge.deadlineAt});setBalance(data.balance);setNotice('已扣除入场费。挑战计时由服务器记录，刷新或重连不会再次扣费。')}catch(e){setError(e instanceof Error?e.message:'挑战进入失败')}finally{setBusy(false)}}
 async function submit(){if(!active)return;setBusy(true);setError('');try{const r=await apiFetch(`/api/challenges/${active.id}/submit`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({evidence:answer})});const data=await r.json();if(!r.ok)throw Error(data.error==='EVALUATION_IN_PROGRESS'?'服务器正在评价；稍后刷新查看结果。':data.error==='CHALLENGE_EVALUATION_INVALID'?'评价服务异常，入场费已自动退回。':data.error??'验收失败');const completed={...active,...data.challenge,reward_item:data.challenge.rewardItem??data.challenge.reward_item};setActive(completed);setRuns(prev=>[completed,...prev.filter(run=>run.id!==completed.id)]);setNotice(completed.status==='technical_refund'?'技术问题导致评价未完成，入场费已退回。':completed.status==='passed'?'挑战通过，奖励已放入仓库。':'挑战未通过；普通课程进度与已取得证据不受影响。');await refresh()}catch(e){setError(e instanceof Error?e.message:'提交失败；可以重试相同答案。')}finally{setBusy(false)}}
 async function abandon(){if(!active)return;setBusy(true);try{const r=await apiFetch(`/api/challenges/${active.id}/abandon`,{method:'POST'});if(!r.ok)throw Error('挑战已结算或不再有效');setActive(null);setAnswer('');setNotice('已放弃本局。入场费不退还，普通课程进度不受影响。');await refresh()}catch(e){setError(e instanceof Error?e.message:'放弃失败')}finally{setBusy(false)}}
 return <main className="economy-page"><header className="econ-header"><button onClick={onExit}><ArrowLeft size={16}/>返回课程</button><div><span>九格行动</span><h1>学习挑战</h1></div><div className="econ-user">{account} <button onClick={onLogout}>退出</button></div></header><section className="challenge-hero"><div><span className="econ-kicker">可选挑战 · 由服务器核验</span><h2>用已学知识完成一局。</h2><p>挑战失败或放弃不会影响课程主线。提交后由已配置的评价服务按当前课程目标验收，结果附带评价依据；模型评价仍可能有误。</p></div><strong>哈弗币 · {money(balance)}</strong></section>{error&&<div className="econ-error" role="alert">{error}<button onClick={()=>void refresh()}>重试/读取状态</button></div>}{notice&&<div className="econ-notice" role="status">{notice}</div>}
 {active? <section className="active-challenge"><span className="econ-kicker">{active.tier.toUpperCase()} · {active.status.toUpperCase()}</span><h2>{active.prompt}</h2><p>服务器截止：{new Date(active.deadline_at).toLocaleString('zh-CN')} · 刷新不会重置计时。先交答案，再查看验收结果。</p>{['active','evaluating'].includes(active.status)?<><label>你的解释或成果<textarea value={answer} onChange={e=>setAnswer(e.target.value)} minLength={20} maxLength={20000} placeholder="写出可核对的推理、操作过程或作品证据，至少 20 个字符。"/></label><div className="challenge-actions"><button className="econ-primary" disabled={busy||answer.trim().length<20} onClick={()=>void submit()}><ShieldCheck size={16}/>{busy?'正在提交…':'提交并请求验收'}</button><button className="econ-secondary" disabled={busy||active.status==='evaluating'} onClick={()=>void abandon()}>放弃本局（不退款）</button></div></>:<div className={`challenge-result ${active.status}`}><strong>{active.status==='passed'?'挑战通过':active.status==='technical_refund'?'技术故障 · 已退款':'挑战未通过'}</strong>{active.evaluation&&<><p>{active.evaluation.feedback} · {active.evaluation.score}/100</p>{active.evaluation.gaps?.length>0&&<p>待补强：{active.evaluation.gaps.join('、')}</p>}<p>建议：{active.evaluation.nextStep}</p></>}{active.reward_item&&<p>服务器奖励：{active.reward_item.name} · {labels[active.reward_item.rarity]} <button onClick={()=>onNavigate('/inventory')}>进入仓库<ArrowRight size={14}/></button></p>}{activeTask&&<details><summary>查看本课程验收标准</summary><p>{activeTask.acceptance}</p><p>课程目标：{activeTask.objectives.map(objective=>objective.text).join('；')}</p></details>}<small>评价是对本次证据的辅助判断，不等于绝对正确；可保留结果并在课程中补充证据。</small></div>}</section>:<><div className="challenge-entry"><div className="challenge-selectors">
   <label>参加赛季
     <select value={season?.id ?? ''} disabled={busy || !seasons.some(item => item.lifecycleStatus === 'active')}
       onChange={event => { setSeasonId(event.target.value); setTaskId(''); }}>
       {!season && <option value="" disabled>请选择进行中的赛季</option>}
       {seasons.map(item => (
         <option key={item.id} value={item.id} disabled={item.lifecycleStatus !== 'active'}>
           {item.title}{item.lifecycleStatus === 'paused' ? '（已暂停）' : item.lifecycleStatus === 'archived' ? '（已归档）' : ''}
         </option>
       ))}
     </select>
   </label>
   <label>选择已解锁任务
     <select value={task?.id ?? ''} disabled={busy || !ready.length} onChange={event => setTaskId(event.target.value)}>
       {!task && <option value="" disabled>{ready.length ? '请重新选择任务' : '暂无可选任务'}</option>}
       {ready.map(item => <option key={item.id} value={item.id}>{item.title} · {item.minutes} 分钟</option>)}
     </select>
   </label>
 </div>{!ready.length&&<p>当前没有可参加挑战的未完成任务。普通学习进度不受挑战失败影响。</p>}{task&&<article className="challenge-task"><Swords/><div><strong>{task.title}</strong><p>{task.brief}</p><small>先修能力：{task.prerequisites.length?task.prerequisites.join('、'):'无额外先修'} · 验收：课程 AI 评价，仅在服务器完成。</small></div></article>}<div className="challenge-tiers">{tiers.map(item=><button key={item.id} disabled={busy} aria-pressed={tierId===item.id} className={tierId===item.id?'selected':''} onClick={()=>setTierId(item.id)}><span>{item.title}</span><b>{money(item.entryFee)} 币</b><small>{item.minutes} 分钟 · 提示 {item.hintLimit} 次</small><div>{item.pool.map((entry:any)=><span key={entry.rarity}>{labels[entry.rarity]} {(entry.probability*100).toFixed(entry.probability<.01?2:1)}%</span>)}</div><small>奖励池回收期望 {formatRewardEstimate(item.rewardExpectedRecovery)}</small></button>)}</div><div className="challenge-fee"><span><Clock3/>每 24 小时最多参加一局。确认后扣除入场费，挑战失败或放弃不退款。</span><button className="econ-primary" disabled={!canEnter} onClick={()=>void enter()}>确认参加 · {money(tier?.entryFee??0)} 哈弗币</button>{tier && !validAmounts ? <small>请核对余额与入场费</small> : tier && balance < tier.entryFee && <small>余额不足</small>}</div></div><section className="challenge-history"><h2>历史挑战</h2>{runs.length?runs.map(run=><article key={run.id}><span>{CHALLENGES[run.tier]?.title} · {new Date(run.settled_at??run.deadline_at).toLocaleDateString('zh-CN')}</span><b>{run.status==='passed'?'通过':run.status==='failed'?'未通过':run.status==='technical_refund'?'技术退款':run.status}</b>{run.reward_item&&<small>{run.reward_item.name}</small>}</article>):<p>暂无挑战记录。</p>}</section></>}
 <nav className="econ-shortcuts"><button onClick={()=>onNavigate('/inventory')}>进入仓库</button><button onClick={()=>onNavigate('/shop')}>物资商城</button><button onClick={()=>onNavigate('/profile')}>个人主页</button></nav></main>
}
