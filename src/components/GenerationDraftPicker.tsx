import { useState } from 'react';
import type { SavedGenerationDraft } from '../lib/generationDraft';
import './GenerationDraftPicker.css';

function caption(item: SavedGenerationDraft) {
  const goal = item.input.goal.replace(/\s+/g, ' ').trim();
  const status = item.status === 'awaiting-confirmation' ? '待确认' : item.status === 'cancelled' ? '已取消'
    : item.status === 'failed' ? '上次中断' : '可续接';
  const brief = Array.from(goal);
  return `${status} · ${brief.slice(0, 44).join('')}${brief.length > 44 ? '…' : ''} · ${item.input.days} 天 · 每天 ${item.input.dailyMinutes} 分钟`;
}

export function GenerationDraftPicker({ drafts, disabled, onRestore }: {
  drafts: SavedGenerationDraft[];
  disabled: boolean;
  onRestore: (item: SavedGenerationDraft) => void;
}) {
  const [choice, setChoice] = useState('');
  const selected = drafts.find(item => item.id === choice) ?? drafts[0];
  if (!selected) return null;
  return <section className="storage-warning generation-picker" aria-label="服务器课程草稿">
    <div className="generation-picker-copy">
      {drafts.length > 1 ? <>
        <label htmlFor="generation-draft-choice">可恢复的课程草稿 · {drafts.length} 份</label>
        <select id="generation-draft-choice" aria-label="选择生成草稿" disabled={disabled}
          value={selected.id} onChange={event => setChoice(event.target.value)}>
          {drafts.map((item, index) => <option key={item.id} value={item.id}>{index + 1}. {caption(item)}</option>)}
        </select>
      </> : <span>服务器课程草稿</span>}
      {drafts.length > 1 && <span className="generation-goal">{Array.from(selected.input.goal).slice(0, 92).join('')}{Array.from(selected.input.goal).length > 92 ? '…' : ''}</span>}
      <strong aria-live="polite">{drafts.length === 1 ? caption(selected)
        : selected.status === 'awaiting-confirmation' ? '完整蓝图已保存，恢复后可确认创建赛季'
        : `已保存 ${selected.progress?.completedTasks ?? 0} 项任务，恢复后继续生成`}</strong>
    </div>
    <button type="button" disabled={disabled} onClick={() => onRestore(selected)}>恢复生成草稿</button>
  </section>;
}
