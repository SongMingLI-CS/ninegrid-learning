import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ArrowRight, BookOpen, Eye, EyeOff, LoaderCircle, LockKeyhole, Mail, ShieldCheck, Target } from 'lucide-react';
import { apiFetch } from '../lib/api';
import { isStorageOwner } from '../lib/storage';
import { CourseMark } from './CourseMark';
import './AccountGate.css';

export interface AccountUser { id: string; email: string; createdAt?: string }

export function isAccountUser(value: unknown): value is AccountUser {
  const user = value as Partial<AccountUser> | null;
  return isStorageOwner(user?.id) && typeof user?.email === 'string' && !!user.email.trim() &&
    (user.createdAt === undefined || typeof user.createdAt === 'string');
}

export function AccountGate({ onAuthenticated }: { onAuthenticated(user: AccountUser): void }) {
  const [mode, setMode] = useState<'login' | 'register'>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [capsLock, setCapsLock] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{
    message: string;
    target: 'email' | 'password' | 'confirmation' | 'retry';
  } | null>(null);
  const form = useRef<HTMLFormElement>(null);
  const submittedFrom = useRef<Element | null>(null);
  // The alert and its correction target should be ready in the same frame.
  useLayoutEffect(() => {
    const root = form.current;
    if (!error || busy || !root) return;
    // Disabling the form can move focus to the body. Respect a deliberate move elsewhere.
    if (document.activeElement !== document.body && document.activeElement !== submittedFrom.current) return;
    const alert = root.querySelector<HTMLElement>('#account-form-error');
    const retry = root.querySelector<HTMLButtonElement>('button[type=submit]');
    const field = error.target === 'retry' ? retry : root.querySelector<HTMLInputElement>(`#account-${error.target}`);
    if (!field || !alert || !retry) return;
    field.focus({ preventScroll: true });
    const viewport = window.visualViewport;
    const top = viewport?.offsetTop ?? 0;
    const bottom = top + (viewport?.height ?? window.innerHeight);
    if (Math.min(field.getBoundingClientRect().top, alert.getBoundingClientRect().top) < top ||
        retry.getBoundingClientRect().bottom > bottom) {
      alert.scrollIntoView?.({ block: 'center', inline: 'nearest' });
    }
  }, [error, busy]);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  const changeMode = (next: 'login' | 'register') => {
    if (busy) return;
    setMode(next); setError(null); setPassword(''); setConfirmation(''); setShowPassword(false); setCapsLock(false);
  };
  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (request.current || busy) return;
    submittedFrom.current = document.activeElement;
    if (mode === 'register' && password !== confirmation) {
      setError({ message: '两次输入的密码不一致，请核对后再试。', target: 'confirmation' });
      return;
    }
    setBusy(true); setError(null);
    const controller = new AbortController(); request.current = controller;
    try {
      const response = await apiFetch(`/api/auth/${mode === 'register' ? 'register' : 'login'}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: email.trim(), password }), signal: controller.signal });
      // A proxy may return an empty body or an HTML error page. Keep the
      // HTTP status useful and never render parser diagnostics in the form.
      const payload = await response.json().catch(() => null);
      if (controller.signal.aborted) return;
      if (!response.ok) {
        if (payload?.error === 'ACCOUNT_EXISTS') setError({ message: '该邮箱已注册，请切换到登录。', target: 'email' });
        else if (payload?.error === 'INVALID_CREDENTIALS') setError({ message: '邮箱或密码不正确，请重新输入。', target: 'password' });
        else setError({ message: response.status === 429 ? '尝试次数过多，请稍后重试。' : response.status >= 500 ? '账号服务暂时不可用，请稍后重试。' : '登录未完成，请检查邮箱与密码后重试。', target: 'retry' });
        return;
      }
      if (!isAccountUser(payload?.user)) {
        setError({ message: '账号信息无法核对，请重新登录。', target: 'retry' });
        return;
      }
      onAuthenticated(payload.user);
    } catch (reason) {
      if (!controller.signal.aborted) setError({
        message: reason instanceof TypeError
          ? '暂时无法连接账号服务，请检查网络后重试。'
          : '未能核对账号会话，请重新登录或稍后重试。',
        target: 'retry',
      });
    }
    finally { if (!controller.signal.aborted) setBusy(false); if (request.current === controller) request.current = null; }
  };
  return <main className="account-gate account-entry">
    <header className="account-header"><a className="account-logo" href="/" aria-label="九格行动首页"><span className="account-logo-grid" aria-hidden="true">{Array.from({length:9},(_,i)=><i key={i}/>)}</span><strong>九格行动</strong></a></header>
    <div className="account-layout">
      <section className="account-story" aria-labelledby="account-story-title">
        <CourseMark/>
        <h1 id="account-story-title">把想学的，<br/>变成<span>真正会的。</span></h1>
        <p className="account-story-copy">从一个目标开始，按自己的节奏学完每一课。</p>
        <div className="account-route-preview" aria-label="学习路线功能预览">
          <span><Target size={18}/>制定计划</span>
          <span><BookOpen size={18}/>完成练习</span>
          <span><ShieldCheck size={18}/>验证成果</span>
        </div>
      </section>
      <section className="account-card" aria-labelledby="account-form-title">
        <div className="account-switch" aria-label="账号入口"><button type="button" aria-pressed={mode==='login'} className={mode==='login'?'selected':''} disabled={busy} onClick={()=>changeMode('login')}>登录</button><button type="button" aria-pressed={mode==='register'} className={mode==='register'?'selected':''} disabled={busy} onClick={()=>changeMode('register')}>创建账号</button></div>
        <div className="account-card-heading"><h2 id="account-form-title">{mode==='login'?'欢迎回来':'创建学习账号'}</h2><p>{mode==='login'?'登录后继续上次的学习任务。':'保存课程和进度，在不同设备上继续学习。'}</p></div>
        <form ref={form} className="account-form" onSubmit={event=>void submit(event)} aria-busy={busy}>
          <label htmlFor="account-email">邮箱地址</label><div className="account-input-wrap"><Mail size={17}/><input id="account-email" type="email" autoComplete="email" inputMode="email" placeholder="you@example.com" required maxLength={254} disabled={busy} value={email} onChange={event=>{setEmail(event.target.value); if (error?.target==='password'||error?.target==='email') setError(null);}} aria-describedby={error?.target==='password'||error?.target==='email'?'account-form-error':undefined}/></div>
          <label htmlFor="account-password">密码{mode==='register'&&<small>至少 12 个字符</small>}</label><div className="account-input-wrap"><LockKeyhole size={17}/><input id="account-password" type={showPassword?'text':'password'} autoComplete={mode==='login'?'current-password':'new-password'} placeholder={mode==='login'?'输入你的密码':'设置一个安全的密码'} required minLength={mode==='register'?12:1} maxLength={128} disabled={busy} value={password} onChange={event=>{setPassword(event.target.value); if (error?.target==='password'||error?.target==='confirmation') setError(null);}} onKeyUp={event=>setCapsLock(event.getModifierState('CapsLock'))} onBlur={()=>setCapsLock(false)} aria-describedby={error?.target==='password'?'account-form-error':undefined}/><button type="button" className="account-password-toggle" onClick={()=>setShowPassword(value=>!value)} aria-label={showPassword?'隐藏密码':'显示密码'} aria-pressed={showPassword} disabled={busy}>{showPassword?<EyeOff size={17}/>:<Eye size={17}/>}</button></div>
          {capsLock&&<small className="account-caps">大写锁定已开启，请注意密码大小写。</small>}
          {mode==='register'&&<><label htmlFor="account-confirmation">确认密码</label><div className="account-input-wrap"><LockKeyhole size={17}/><input id="account-confirmation" type={showPassword?'text':'password'} autoComplete="new-password" placeholder="再次输入密码" required minLength={12} maxLength={128} disabled={busy} value={confirmation} onChange={event=>{setConfirmation(event.target.value); if (error?.target==='confirmation') setError(null);}} aria-invalid={error?.target==='confirmation'||undefined} aria-describedby={error?.target==='confirmation'?'account-form-error':undefined}/></div><div className="account-password-guide"><ShieldCheck size={13}/><span>建议组合字母、数字和符号，避免重复使用其他账号的密码。</span></div></>}
          {error&&<div id="account-form-error" className="account-error" role="alert">{error.message}</div>}
          <button className="account-submit" type="submit" disabled={busy} aria-describedby={error?.target==='retry'?'account-form-error':undefined}>{busy?<><LoaderCircle size={17} className="account-spinner"/>正在验证…</>:<>{mode==='login'?'登录并继续学习':'创建账号并开始学习'}<ArrowRight size={17}/></>}</button>
        </form>
        <p className="account-register-link">{mode==='login'?'还没有账号？':'已经有账号？'}<button type="button" disabled={busy} onClick={()=>changeMode(mode==='login'?'register':'login')}>{mode==='login'?'立即创建':'返回登录'}<ArrowRight size={13}/></button></p>
        <div className="account-card-divider"/><p className="account-private-note"><ShieldCheck size={15}/><span>赛季、答案与收藏仅本人可见。</span></p>
      </section>
    </div>
    <footer className="account-footer"><span>© {new Date().getFullYear()} 九格行动</span><span><LockKeyhole size={12}/>支持跨设备学习</span></footer>
  </main>;
}
