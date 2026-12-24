// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BOXES, CHALLENGES, ECONOMY_VERSION, formatHafverCoins, poolExpectedRecovery, poolTotals } from '../shared/economy';
import { ChallengesScreen } from '../src/components/ChallengesScreen';
import { ShopScreen } from '../src/components/ShopScreen';

const calls: Array<{url:string;body?:any}> = [];
function response(body:unknown,status=200){return new Response(JSON.stringify(body),{status});}
function serve(){
  vi.stubGlobal('fetch',vi.fn(async(input:RequestInfo|URL,init?:RequestInit)=>{
    const url=String(input);const body=init?.body?JSON.parse(String(init.body)):undefined;calls.push({url,body});
    if (url === '/api/status') return response({ accounts: true, configured: false });
    if (url === '/api/auth/csrf') return response({ token: 'synthetic-check' });
    if (init?.method === 'POST' && new Headers(init.headers).get('x-csrf-token') !== 'synthetic-check')
      throw new Error('Protected write missing session check');
    if(url==='/api/shop')return response({version:ECONOMY_VERSION,balance:2000000,boxes:Object.values(BOXES).map(box=>({...box,expectedRecovery:poolExpectedRecovery(box.pool),poolTotal:poolTotals(box.pool)})),operations:[]});
    if(url==='/api/inventory')return response({items:[],transactions:[]});
    if(url==='/api/shop/purchase')return response({purchase:{operationId:body.operationId,boxId:body.boxId,
      itemId:'box-'+body.boxId+'-'+ECONOMY_VERSION,title:'小保险',quantity:body.quantity,
      unitPrice:BOXES[body.boxId as keyof typeof BOXES].price,version:ECONOMY_VERSION,total:body.quantity*BOXES[body.boxId as keyof typeof BOXES].price},idempotent:false},201);
    throw new Error(`Unexpected request: ${url}`);
  }));
}

describe('independent safe shop page',()=>{
  afterEach(()=>{cleanup();vi.unstubAllGlobals();calls.length=0;});
  it('shows whole-coin expected recovery for fractional probability averages',async()=>{
    serve();render(<ShopScreen userId="synthetic-user" account="learner@example.com" onExit={()=>{}} onLogout={()=>{}} onNavigate={()=>{}}/>);
    await screen.findByRole('heading',{name:'保险箱补给'});
    expect(screen.queryByText(/金额超出安全范围/)).toBeNull();
    expect(screen.getAllByText(/按整币取整/)).toHaveLength(2);
  });
  it('shows quantity and total in a review dialog, and cancellation does not submit a purchase',async()=>{
    serve();render(<ShopScreen userId="synthetic-user" account="learner@example.com" onExit={()=>{}} onLogout={()=>{}} onNavigate={()=>{}}/>);
    await screen.findByRole('heading',{name:'保险箱补给'});
    fireEvent.change(screen.getByRole('combobox',{name:'购买数量'}),{target:{value:'2'}});
    fireEvent.click(screen.getByRole('button',{name:new RegExp(`购买 ×2 · ${formatHafverCoins(400000)} 币`)}));
    const dialog=await screen.findByRole('dialog',{name:'确认购买 小保险'});
    expect(dialog.textContent).toContain('2 个');expect(dialog.textContent).toContain(`${formatHafverCoins(400000)} 哈弗币`);
    expect(calls.some(call=>call.url==='/api/shop/purchase')).toBe(false);
    fireEvent.click(within(dialog).getByRole('button',{name:'取消'}));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(calls.some(call=>call.url==='/api/shop/purchase')).toBe(false);
  });
  it('submits the confirmed count once and refreshes the server balance',async()=>{
    serve();render(<ShopScreen userId="synthetic-user" account="learner@example.com" onExit={()=>{}} onLogout={()=>{}} onNavigate={()=>{}}/>);
    await screen.findByRole('heading',{name:'保险箱补给'});
    fireEvent.click(screen.getByRole('button',{name:new RegExp(`购买 ×1 · ${formatHafverCoins(200000)} 币`)}));
    const dialog=await screen.findByRole('dialog',{name:'确认购买 小保险'});
    fireEvent.click(within(dialog).getByRole('button',{name:'确认扣币并购买'}));
    expect(await screen.findByRole('status')).toBeTruthy();
    const purchases=calls.filter(call=>call.url==='/api/shop/purchase');
    expect(purchases).toHaveLength(1);expect(purchases[0].body.quantity).toBe(1);
    expect(calls.filter(call=>call.url==='/api/shop')).toHaveLength(2);
  });
});

describe('challenge reward estimates', () => {
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

  const tiers = Object.entries(CHALLENGES).map(([id, tier]) => ({
    id, ...tier, rewardExpectedRecovery: poolExpectedRecovery(tier.pool), poolTotal: poolTotals(tier.pool),
  }));

  function showChallenges(rows: unknown[], balance = 2_000_000) {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      switch (String(input)) {
        case '/api/challenges': return response({ tiers: rows });
        case '/api/seasons': return response({ seasons: [] });
        case '/api/wallet': return response({ wallets: [{ currency: 'learning-coin', balance }] });
        case '/api/challenges/history': return response({ challenges: [] });
        default: throw new Error(`Unexpected request: ${input}`);
      }
    }));
    render(<ChallengesScreen userId="synthetic" account="" onExit={() => {}} onLogout={() => {}} onNavigate={() => {}} />);
  }

  it('rounds fractional reward estimates for each tier and labels them as approximate', async () => {
    expect(tiers.some(tier => !Number.isInteger(tier.rewardExpectedRecovery))).toBe(true);
    showChallenges(tiers);
    await screen.findByText(tiers[0].title);
    for (const tier of tiers) {
      const card = screen.getByRole('button', { name: new RegExp(tier.title) });
      const coins = formatHafverCoins(Math.round(tier.rewardExpectedRecovery));
      expect(card.textContent).toContain(`奖励池回收期望 约 ${coins} 币`);
      expect(card.textContent).toContain(`${formatHafverCoins(tier.entryFee)} 币`);
    }
    expect(screen.queryByText(/金额超出安全范围/)).toBeNull();
  });

  it('distinguishes missing or invalid estimates from a genuine zero', async () => {
    const values = [undefined, null, -0.1, Number.MAX_SAFE_INTEGER + 1, '100', 0];
    showChallenges(values.map((rewardExpectedRecovery, id) => ({ ...tiers[0], id, rewardExpectedRecovery })));
    await screen.findAllByText(tiers[0].title);
    expect(screen.getAllByText('奖励池回收期望 暂不可用')).toHaveLength(values.length - 1);
    expect(screen.getByText(`奖励池回收期望 约 ${formatHafverCoins(0)} 币`)).toBeTruthy();
  });

  it('keeps strict whole-coin checks on wallet balances and entry fees', async () => {
    showChallenges([{ ...tiers[0], entryFee: 12.5 }], 50.5);
    await screen.findByText(tiers[0].title);
    expect(screen.getByText('哈弗币 · 金额超出安全范围')).toBeTruthy();
    expect(screen.getByText('金额超出安全范围 币')).toBeTruthy();
  });
});
