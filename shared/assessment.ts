import type { Task, TaskProgress } from './types';

export const reasoningRequired = {
  code: 'REASONING_REQUIRED',
  error: '这道题还需要说明理由。请保留结果，补写一步推导，或用公式、代码说明你是怎么得到它的。',
} as const;

// The text sent for assessment must match the saved evidence, including its exact whitespace.
export function assessmentEvidence(progress: Pick<TaskProgress, 'evidence' | 'supplementalEvidence'>): string {
  const extra = progress.supplementalEvidence;
  return [progress.evidence, extra?.trim() ? '补充证据：\n' + extra : ''].filter(Boolean).join('\n\n');
}

type Criteria = Pick<Task, 'brief' | 'acceptance' | 'objectives'>;

function requiresReasoning(task: Criteria) {
  // Hints, examples and feedback cannot add a requirement. Prefer an explicit exemption.
  const objectives = Array.isArray(task.objectives) ? task.objectives.map(o => o?.text) : [];
  const criteria = [task.acceptance, task.brief, ...objectives].join('\n');
  const optional = [
    /(?:无需|不必|不用|不需要|可以不|可不|不要求|可省略|不需)(?:给出|写出?|提供|附上|说明)?(?:任何|完整的?|详细的?)?(?:解释|理由|推导|过程|说明|原因|依据|推理|计算过程)/,
    /(?:解释|理由|推导|过程|说明|依据|原因|推理)(?:可选|可省略|不作要求|是加分项)/,
    /(?:^|[\n，。；,:：、])\s*(?:只|仅)(?:需要?)?(?:给出?|写出?|提交|填)?(?:最终)?(?:数值|结果|答案)(?:即可|就行|[。，,；\n]|$)/,
    /\b(?:no (?:explanation|reasoning)(?: is)? (?:needed|required)|(?:explanation|reasoning) (?:is )?optional|results? only)\b/i,
    /\b(?:without (?:explaining|an explanation)|do not (?:need to )?explain|only (?:give|provide|return|write) (?:the )?(?:final )?(?:result|answer|output))\b/i,
  ];
  if (optional.some(pattern => pattern.test(criteria))) return false;
  const required = [
    /(?:^|[\n，。；,:：、]|请|需|并|能|要|且|与|和|及|再|给出|写出|提供|附上|必须|完整|简要|按题意)\s*解释(?!器|变量)/,
    /说明(?:如何|为何|为什么|[\u4e00-\u9fff]{0,8}方向)|只写结果不算通过/,
    /(?:给出|写出|说明|写明|阐述|附上|提供|补充|和|与|及)(?:你的|计算|判断|推理)?(?:理由|原因|依据|推理过程|推导过程)/,
    /\b(?:explain|justify|show (?:your |the )?(?:work|reasoning)|give (?:a |your )?reason)\b/i,
  ];
  return required.some(pattern => pattern.test(criteria));
}

// Normalize output typography only. Superscripts, operators and arrows can be derivations.
function outputText(text: string) {
  return text.replace(/[！-～]/g, c => c.normalize('NFKC')).replace(/[\u200B-\u200D\uFEFF]/g, '');
}

function onlyNumericResults(task: Criteria, evidence: string) {
  let text = outputText(evidence);
  if (!/\d/.test(text)) return false;

  // Repeating an indexed lookup from the question labels its output. A different
  // index, a variable or a chain of equalities may explain how it was obtained.
  if (text.includes('=')) {
    const lookup = /\b[a-z_]\w{0,63}(?:\.\w{1,64}){0,4}\[[\d, ]{1,48}\]/gi;
    const requested = new Set(outputText(task.brief ?? '').match(lookup)?.map(label => label.replace(/\s/g, '')));
    text = text.replace(new RegExp(`(${lookup.source})\\s*=\\s*(?=[+−.\\-]?\\d)`, 'gi'),
      (match, label: string) => requested.has(label.replace(/\s/g, '')) ? '' : match);
  }

  const remaining = text
    .replace(/(?:和|与)(?=\s*(?:形状|数组|矩阵|数值|取值|输出|结果|答案))/g, '')
    .replace(/(?:补充证据|形状|数组|矩阵|数值|答案|结果|输出|取值|值|\b(?:shape|array|matrix|value|answer|result|output)s?\b)\s*=?/gi, '')
    .replace(/我|的|填写|填入|写出|记录|得到|得出|取出|计算|(?:这|第)?[一二两三四五六七八九十]个|最终|最后|本题|依次|分别|以及|就是|是|为|如下|\b(?:my|the|is|are|and|final)\b/gi, '')
    .replace(/(\d)[eE][+-]?\d+/g, '$1')
    .replace(/(^|[([,;:、。])\s*[+\-−](?=\.?\d)/g, '$1');
  return /^[\d\s.,、。;:()[\]【】\x60]+$/u.test(remaining);
}

// Unknown wording or notation goes to the original assessor. This check never awards a pass.
export function needsReasoning(task: Criteria, evidence: string): boolean {
  return onlyNumericResults(task, evidence) && requiresReasoning(task);
}
