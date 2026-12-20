// @vitest-environment jsdom
import {cleanup,fireEvent,render,screen,waitFor} from '@testing-library/react';
import {afterEach,describe,expect,it,vi} from 'vitest';
import {AccountGate} from '../src/components/AccountGate';
const api=vi.hoisted(()=>vi.fn());vi.mock('../src/lib/api',()=>({apiFetch:api}));
afterEach(()=>{cleanup();api.mockReset()});
describe('account entry',()=>{
 it('shows actionable failed-login feedback while preserving email and allowing password visibility',async()=>{
  api.mockResolvedValue(new Response(JSON.stringify({error:'INVALID_CREDENTIALS'}),{status:401}));
  const authenticated=vi.fn();render(<AccountGate onAuthenticated={authenticated}/>);
  fireEvent.change(screen.getByLabelText('邮箱地址'),{target:{value:'learner@example.test'}});fireEvent.change(screen.getByLabelText('密码'),{target:{value:'wrong-password'}});
  fireEvent.click(screen.getByRole('button',{name:'显示密码'}));expect((screen.getByLabelText('密码') as HTMLInputElement).type).toBe('text');
  fireEvent.click(screen.getByRole('button',{name:'登录并继续学习'}));expect(await screen.findByRole('alert')).toHaveProperty('textContent','邮箱或密码不正确，请重新输入。');expect((screen.getByLabelText('邮箱地址') as HTMLInputElement).value).toBe('learner@example.test');expect(authenticated).not.toHaveBeenCalled();
 });
 it('checks confirmation before registration and clears passwords on mode changes',async()=>{
  render(<AccountGate onAuthenticated={()=>{}}/>);fireEvent.click(screen.getByRole('button',{name:'创建账号'}));
  fireEvent.change(screen.getByLabelText('邮箱地址'),{target:{value:'new@example.test'}});fireEvent.change(screen.getByLabelText(/密码至少/),{target:{value:'strong-password-2026'}});fireEvent.change(screen.getByLabelText('确认密码'),{target:{value:'other-password-2026'}});
  fireEvent.click(screen.getByRole('button',{name:'创建账号并开始学习'}));expect(await screen.findByRole('alert')).toHaveProperty('textContent','两次输入的密码不一致，请核对后再试。');expect(api).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button',{name:'返回登录'}));expect((screen.getByLabelText('密码') as HTMLInputElement).value).toBe('');
 });
 it('prevents duplicate requests while a login is pending',async()=>{
  let resolve!: (response:Response)=>void;api.mockImplementation(()=>new Promise<Response>(done=>{resolve=done}));const authenticated=vi.fn();render(<AccountGate onAuthenticated={authenticated}/>);
  fireEvent.change(screen.getByLabelText('邮箱地址'),{target:{value:'learner@example.test'}});fireEvent.change(screen.getByLabelText('密码'),{target:{value:'valid-password-2026'}});
  const form=document.querySelector('form')!;fireEvent.submit(form);fireEvent.submit(form);expect(api).toHaveBeenCalledTimes(1);
  resolve(new Response(JSON.stringify({user:{id:'a',email:'learner@example.test'}}),{status:200}));await waitFor(()=>expect(authenticated).toHaveBeenCalledTimes(1));
 });

 function fillEntry() {
  const authenticated = vi.fn();
  render(<AccountGate onAuthenticated={authenticated}/>);
  fireEvent.change(screen.getByLabelText('邮箱地址'), {target: {value: 'learner@example.test'}});
  fireEvent.change(screen.getByLabelText('密码'), {target: {value: 'synthetic-test-input'}});
  const retry = screen.getByRole('button', {name: '登录并继续学习'});
  retry.focus();
  return {authenticated, retry};
 }

 it('keeps the cause and the correction target together on repeated registration errors', async () => {
  render(<AccountGate onAuthenticated={vi.fn()}/>);
  fireEvent.click(screen.getByRole('button', {name: '创建账号'}));
  const confirmation = screen.getByLabelText('确认密码');
  const submit = screen.getByRole('button', {name: '创建账号并开始学习'});
  fireEvent.change(screen.getByLabelText('邮箱地址'), {target: {value: 'new@example.test'}});
  fireEvent.change(screen.getByLabelText(/密码至少/), {target: {value: 'synthetic-test-input'}});
  fireEvent.change(confirmation, {target: {value: 'synthetic-other-input'}});
  for (let i = 0; i < 2; i++) {
   submit.focus();
   fireEvent.click(submit);
   const error = await screen.findByRole('alert');
   expect(document.activeElement === confirmation).toBe(true);
   expect(confirmation.getAttribute('aria-invalid')).toBe('true');
   expect(confirmation.getAttribute('aria-describedby')).toBe(error.id);
   expect(screen.getByLabelText('邮箱地址').hasAttribute('aria-describedby')).toBe(false);
  }
  expect(api).not.toHaveBeenCalled();
  fireEvent.change(confirmation, {target: {value: 'synthetic-test-input'}});
  expect(confirmation.hasAttribute('aria-invalid')).toBe(false);
  expect(screen.queryByRole('alert')).toBeNull();
 });

 it('puts focus at the invalid credentials and clears stale feedback as the learner corrects it', async () => {
  api.mockResolvedValue(new Response(JSON.stringify({error:'INVALID_CREDENTIALS'}), {status:401}));
  const {retry, authenticated} = fillEntry();
  fireEvent.click(retry);
  const error = await screen.findByRole('alert');
  const field = screen.getByLabelText('密码');
  expect(document.activeElement === field).toBe(true);
  expect(field.getAttribute('aria-describedby')).toBe(error.id);
  fireEvent.change(field, {target: {value: 'synthetic-correction'}});
  expect(screen.queryByRole('alert')).toBeNull();
  expect(field.hasAttribute('aria-describedby')).toBe(false);
  expect(authenticated).not.toHaveBeenCalled();
 });

 it.each([
  [503, '<html>synthetic gateway response</html>', '账号服务暂时不可用，请稍后重试。'],
  [429, '', '尝试次数过多，请稍后重试。'],
  [200, 'not JSON', '账号信息无法核对，请重新登录。'],
 ])('shows a retry action for status %i without exposing response fragments', async (status, body, message) => {
  api.mockResolvedValueOnce(new Response(String(body), {status:Number(status)}));
  const {retry, authenticated} = fillEntry();
  fireEvent.click(retry);
  const error = await screen.findByRole('alert');
  expect(error.textContent).toBe(message);
  expect(document.activeElement === retry).toBe(true);
  expect(retry.getAttribute('aria-describedby')).toBe(error.id);
  expect(authenticated).not.toHaveBeenCalled();
  api.mockResolvedValueOnce(new Response(JSON.stringify({user:{id:'a',email:'learner@example.test'}})));
  fireEvent.click(retry);
  await waitFor(() => expect(authenticated).toHaveBeenCalledTimes(1));
  expect(screen.queryByRole('alert')).toBeNull();
 });

 it('does not take focus from someone who has left the form before a late reply', async () => {
  let done!: (response: Response) => void;
  api.mockImplementation(() => new Promise<Response>(resolve => { done = resolve; }));
  const {retry, authenticated} = fillEntry();
  fireEvent.click(retry);
  const logo = screen.getByRole('link', {name: '九格行动首页'});
  logo.focus();
  done(new Response('{}', {status:503}));
  await screen.findByRole('alert');
  expect(document.activeElement === logo).toBe(true);
  expect(authenticated).not.toHaveBeenCalled();
 });
});
