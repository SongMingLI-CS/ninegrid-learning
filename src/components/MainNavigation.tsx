import { useEffect, useId, useRef, useState } from 'react';
import { Backpack, BookOpen, Clock3, Crosshair, KeyRound, Layers2, Menu, Radio, Swords, UserRound, X } from 'lucide-react';

export type Tab = 'missions' | 'today' | 'workspace' | 'archive' | 'reviews' | 'inventory' | 'shop' | 'challenges' | 'profile';

const entries = [
  { tab: 'today', title: '今日节目表', Icon: Clock3 },
  { tab: 'missions', title: '课程总览', Icon: Crosshair },
  { tab: 'workspace', title: '学习工作区', Icon: BookOpen },
  { tab: 'archive', title: '情报档案', Icon: Layers2 },
  { tab: 'reviews', title: '复习信号室', Icon: Radio },
  { tab: 'inventory', title: '仓库', Icon: Backpack, route: '/inventory' },
  { tab: 'shop', title: '商城', Icon: KeyRound, route: '/shop' },
  { tab: 'challenges', title: '挑战', Icon: Swords, route: '/challenges' },
  { tab: 'profile', title: '主页', Icon: UserRound, route: '/profile' },
] as const;

type NavigationProps = {
  current: Tab;
  signedIn: boolean;
  dueCount: number;
  onSelect: (tab: Tab) => void;
  onNavigate: (path: string) => void;
};

export function MainNavigation({ current, signedIn, dueCount, onSelect, onNavigate }: NavigationProps) {
  const [open, setOpen] = useState(false);
  const menuId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const navigation = useRef<HTMLElement>(null);

  useEffect(() => {
    if (!open) return;
    const menu = navigation.current;
    const active = menu?.querySelector<HTMLButtonElement>('[aria-current="page"]') ?? menu?.querySelector('button');
    active?.focus({ preventScroll: true });

    function closeOutside(event: Event) {
      const target = event.target;
      if (target instanceof Node && !menu?.contains(target) && !trigger.current?.contains(target)) {
        setOpen(false);
      }
    }
    function escape(event: KeyboardEvent) {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      setOpen(false);
      trigger.current?.focus({ preventScroll: true });
    }
    const close = () => setOpen(false);
    const wide = window.matchMedia?.('(min-width: 1321px)');
    wide?.addEventListener('change', close);
    document.addEventListener('keydown', escape);
    document.addEventListener('pointerdown', closeOutside, true);
    document.addEventListener('focusin', closeOutside);
    window.addEventListener('popstate', close);
    return () => {
      wide?.removeEventListener('change', close);
      document.removeEventListener('keydown', escape);
      document.removeEventListener('pointerdown', closeOutside, true);
      document.removeEventListener('focusin', closeOutside);
      window.removeEventListener('popstate', close);
    };
  }, [open]);

  function select(entry: typeof entries[number]) {
    if (open) {
      setOpen(false);
      trigger.current?.focus({ preventScroll: true });
    }
    if ('route' in entry) onNavigate(entry.route);
    else onSelect(entry.tab);
  }

  return <>
    <button type="button" ref={trigger} className="mobile-menu icon-button" aria-controls={menuId}
      aria-label={open ? '关闭导航' : '打开导航'} aria-expanded={open} onClick={() => setOpen(value => !value)}>
      {open ? <X size={19}/> : <Menu size={19}/>}
    </button>
    <button type="button" className="brand" onClick={() => { setOpen(false); onSelect('missions'); }} aria-label="九格行动主页">
      <span className="brand-mark" aria-hidden="true">{Array.from({ length: 9 }, (_, i) => <span key={i}/>)}</span>
      <span className="brand-copy"><strong>NINEGRID</strong><small>九格行动</small></span>
    </button>
    <div className="topbar-divider" />
    <div className="topbar-season"><span className="status-light" /> SEASON 01 <span className="muted">/</span> 个人成长计划</div>
    <nav ref={navigation} id={menuId} className={open ? 'main-nav nav-open' : 'main-nav'} aria-label="主导航">
      {entries.map(entry => {
        if ('route' in entry && !signedIn) return null;
        const active = entry.tab === current;
        return <button type="button" key={entry.tab} className={active ? 'nav-link active' : 'nav-link'}
          aria-current={active ? 'page' : undefined} onClick={() => select(entry)}>
          <entry.Icon size={15} aria-hidden="true"/>{entry.title}
          {entry.tab === 'reviews' && dueCount > 0 && <span className="nav-count">{dueCount}</span>}
        </button>;
      })}
    </nav>
  </>;
}
