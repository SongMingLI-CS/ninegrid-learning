import { useEffect, useRef, useState } from 'react';
import { ArrowLeft, Backpack, Box, CircleDollarSign, KeyRound, RotateCw, ShieldCheck } from 'lucide-react';
import { COLLECTION_CATALOG } from '../../shared/catalog';
import { ECONOMY_VERSION, formatHafverCoins } from '../../shared/economy';
import { usePendingTrade } from './usePendingTrade';
import { TradeRecovery } from './TradeRecovery';
import { apiFetch } from '../lib/api';
import './EconomyScreens.css';

type BoxProduct={id:'small-safe'|'large-safe';title:string;price:number;description:string;pool:Array<{rarity:string;probability:number;quantity:number}>;expectedRecovery:number};
type Transaction={operation_id?:string;kind:string;result?:any;created_at?:string};
const rarityNames:Record<string,string>={'small-purple':'小紫','small-gold':'小金','large-gold':'大金','small-red':'小红','large-red':'大红'};
const money=formatHafverCoins;
const moneyExpectation=(value:number)=>formatHafverCoins(Math.round(value));
export function ShopScreen({userId,account,onExit,onLogout,onNavigate}:{userId:string;account:string;onExit:()=>void;onLogout:()=>void;onNavigate:(path:string)=>void}){
 const [balance,setBalance]=useState(0),[products,setProducts]=useState<BoxProduct[]>([]),[items,setItems]=useState<any[]>([]),[log,setLog]=useState<Transaction[]>([]),[quantity,setQuantity]=useState(1);
 const [error,setError]=useState(''),[notice,setNotice]=useState('');
 const [confirming,setConfirming]=useState<(BoxProduct & {count:number})|null>(null);
 const [opened,setOpened]=useState<{itemId:string;name:string;rarity:string}[]>([]);
 const latest = useRef(0);
 const [loading,setLoading] = useState(true);
 async function refresh() {
   const request = ++latest.current;
   setError('');
   setLoading(true);
   try {
     const [s,i] = await Promise.all([apiFetch('/api/shop'), apiFetch('/api/inventory')]);
     if (!s.ok || !i.ok) throw new Error();
     const shop = await s.json(), inv = await i.json();
     if (request !== latest.current) return;
     if (shop.version !== ECONOMY_VERSION) {
       setError('计价规则已更新，请刷新页面后重新确认。');
       return;
     }
     setBalance(shop.balance);
     setProducts(shop.boxes);
     setItems(inv.items);
     setLog(inv.transactions ?? []);
   } catch {
     if (request === latest.current) setError('商城连接失败。请检查会话和网络后重试。');
   } finally { if (request === latest.current) setLoading(false); }
 }
 useEffect(() => { void refresh(); return () => { ++latest.current; }; }, []);
 const trade = usePendingTrade(userId, {
   refresh,
   invalidate() { setConfirming(null); setNotice(''); setOpened([]); },
   rejected: setNotice,
   confirmed(result) {
     if (result.kind === 'purchase') setNotice(`已购买 ${result.title} ×${result.quantity}，扣除 ${money(result.total)} 哈弗币。`);
     else if (result.kind === 'sale') setNotice(`已入账 ${money(result.total)} 哈弗币。`);
     else {
       setOpened(result.items);
       setNotice(`服务器已完成开箱 · 奖励池版本 ${result.version}`);
     }
   },
 });
 const busy = trade.busy || loading || !!error;
 const boxCount=(id:string)=>items.find(item=>item.item_id===id)?.quantity??0;
 function requestPurchase(box:BoxProduct) {
   setConfirming({ ...box, count: quantity });
   setNotice('');
   setOpened([]);
 }
 function purchase(box: BoxProduct & {count:number}) {
   setConfirming(null);
   trade.submit({kind:'purchase', boxId:box.id, quantity:box.count, expectedTotal:box.price*box.count});
 }
 function open(box: BoxProduct, count:number) {
   setOpened([]);
   setNotice('');
   trade.submit({kind:'open', boxId:box.id, quantity:count});
 }
 function replayOpening(row:Transaction){setOpened((row.result?.results??[]).map((entry:any)=>entry.item));setNotice(`已读取服务器保存的开箱结果 · 操作 ${row.operation_id}`);window.scrollTo({top:0,behavior:'smooth'})}
 return <main className="economy-page"><header className="econ-header"><button onClick={onExit}><ArrowLeft size={16}/>返回课程</button><div><span>NINEGRID · QUARTERMASTER</span><h1>物资商城</h1></div><div className="econ-user">{account} <button onClick={onLogout}>退出</button></div></header><div className="econ-balance"><CircleDollarSign/><span>账户哈弗币</span><strong>{money(balance)}</strong><small>学习奖励与收藏出售所得共用余额</small></div><TradeRecovery trade={trade}/>{error&&<div className="econ-error" role="alert">{error}<button onClick={()=>void refresh()}>重试</button></div>}{notice&&<div className="econ-notice" role="status">{notice}</div>}
 <section className="econ-intro"><span className="econ-kicker">CONSUMABLES · CONFIG {products[0]?.id?ECONOMY_VERSION:'…'}</span><h2>保险箱补给</h2><p>购买是哈弗币消费；开箱由服务器抽取并记入真实仓库。概率和固定回收期望公开展示。</p><label>购买数量 <select value={quantity} onChange={e=>setQuantity(Number(e.target.value))}>{Array.from({length:20},(_,i)=><option key={i+1} value={i+1}>{i+1}</option>)}</select></label></section>
 <section className="shop-products">{products.map(box=>{const reps=box.pool.map(row=>({rarity:row.rarity,item:COLLECTION_CATALOG.find(item=>item.rarity===row.rarity)}));const boxItemId=`box-${box.id}-${ECONOMY_VERSION}`;const expectedRecovery=Math.round(box.expectedRecovery);return <article className="shop-box" key={box.id}><div className={`shop-box-art ${box.id}`}><Box size={46}/><span>SECURE CONTAINER</span></div><div className="shop-box-content"><div className="econ-kicker">{box.id==='small-safe'?'FIELD CACHE · S':'RECOVERY VAULT · L'}</div><h3>{box.title}</h3><p>{box.description}</p><div className="shop-price"><strong>{money(box.price)}</strong><span>哈弗币 / 个</span><small>当前余额可买 {Math.floor(balance/box.price)} 个</small></div><div className="shop-pool"><strong>掉落概率与代表物品</strong>{reps.map(row=><div key={row.rarity}><span>{rarityNames[row.rarity]}</span><b>{(box.pool.find(item=>item.rarity===row.rarity)!.probability*100).toLocaleString('zh-CN',{maximumFractionDigits:4})}%</b><small>{row.item?.name}</small></div>)}</div><div className="shop-math"><span>按固定回收价计算的单箱期望</span><b>{moneyExpectation(box.expectedRecovery)} 币</b><small>按整币取整；低于售价 {money(box.price-expectedRecovery)} 币；不含额外币或保底。</small></div><button className="econ-primary" disabled={busy||balance<box.price*quantity} onClick={()=>requestPurchase(box)}><KeyRound size={16}/>{trade.state.phase==='sending'?'处理中…':`购买 ×${quantity} · ${money(box.price*quantity)} 币`}</button>{balance<box.price*quantity&&<small className="econ-muted">余额不足以购买当前数量</small>}{boxCount(boxItemId)>0&&<button className="econ-secondary" disabled={busy} onClick={()=>void open(box,Math.min(10,boxCount(boxItemId)))}><RotateCw size={15}/>立即开启 · 持有 {boxCount(boxItemId)}</button>}</div></article>})}</section>
 {opened.length>0&&<section className="shop-results" role="status"><ShieldCheck/><div><h2>开箱结果</h2><p>掉落结果已保存至服务器仓库；刷新不会重新抽取。</p><div>{opened.map((item,index)=><article key={`${item.itemId}-${index}`}><img src={`/assets/catalog/${item.rarity}.webp`} loading="lazy"/><span>{item.name}</span><b>{rarityNames[item.rarity]}</b></article>)}</div><button className="econ-secondary" onClick={()=>onNavigate('/inventory')}><Backpack size={15}/>进入仓库</button></div></section>}
 {confirming&&<div className="shop-modal-backdrop" role="presentation"><section className="shop-modal" role="dialog" aria-modal="true" aria-labelledby="shop-confirm-heading"><span className="econ-kicker">PURCHASE REVIEW</span><h2 id="shop-confirm-heading">确认购买 {confirming.title}</h2><p>本次购买将把保险箱加入你的账号仓库。</p><dl><div><dt>数量</dt><dd>{confirming.count} 个</dd></div><div><dt>单价</dt><dd>{money(confirming.price)} 哈弗币</dd></div><div><dt>总成本</dt><dd>{money(confirming.price*confirming.count)} 哈弗币</dd></div><div><dt>购买后余额</dt><dd>{money(balance-confirming.price*confirming.count)} 哈弗币</dd></div></dl>{error&&<div className="econ-error" role="alert">{error}</div>}<div><button className="econ-secondary" disabled={busy} onClick={()=>{setConfirming(null)}}>取消</button><button className="econ-primary" disabled={busy||balance<confirming.price*confirming.count} onClick={()=>void purchase(confirming)}>{busy?'处理中…':'确认扣币并购买'}</button></div></section></div>}
 <section className="econ-log"><div><span className="econ-kicker">SERVER LEDGER</span><h2>最近商城记录</h2></div>{log.filter(row=>row.kind==='purchase'||row.kind==='open').length?log.filter(row=>row.kind==='purchase'||row.kind==='open').slice(0,12).map(row=><p key={row.operation_id}><span>{row.kind==='purchase'?'购买':'开箱'} · {row.result?.title??row.result?.boxTitle??row.result?.boxId} · {new Date(row.created_at??'').toLocaleString('zh-CN')}</span><b>{row.kind==='purchase'?`−${money(row.result?.total)} 币`:`${row.result?.quantity??''} 次抽取`}</b>{row.kind==='open'&&<button className="econ-secondary" onClick={()=>replayOpening(row)}>查看已保存结果</button>}</p>):<p className="econ-muted">暂无保险箱交易</p>}</section>
 <nav className="econ-shortcuts"><button onClick={()=>onNavigate('/inventory')}><Backpack/>仓库</button><button onClick={()=>onNavigate('/profile')}>个人主页</button><button onClick={()=>onNavigate('/challenges')}>学习挑战</button></nav></main>
}
