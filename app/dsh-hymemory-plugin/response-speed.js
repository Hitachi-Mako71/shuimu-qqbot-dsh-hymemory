// Attach to QQ agents only; apply after inherited request resolution, including
// resumed sessions whose stored effort may differ from profile defaults.
import { modelRoute } from './model-route.js';
import {memoryNamespace} from './identity.js';
import {isGroupQuestion} from './group-question.js';
import {queryContext} from './query-policy.js';
import {assertPrivacyContext} from './privacy.js';
const configured = new WeakSet();
const latest=new Map(),IDENTITY=Symbol.for('qqbot.identity'),EVIDENCE=Symbol.for('qqbot.evidence');
const efforts=new Set(['off','low','high','max']);
const baseline=()=>efforts.has(process.env.QQBOT_REASONING_EFFORT)?process.env.QQBOT_REASONING_EFFORT:'off';
export function carefulReviewRequested(value){
  const text=String(value||'').replace(/```[\s\S]*?(?:```|$)|`[^`\n]*`|“[^”]*”|「[^」]*」|"[^"\n]*"/gu,' ');
  if(/(?:不用|不要|不必|无需|别|取消|停止)[^，,。；;\n]{0,12}(?:仔细|认真|深入|深度|再看|再想|思考|分析)/u.test(text))return false;
  return /(?:仔细|认真|深入|深度|全面|详细|重新)[^。！？!?\n]{0,12}(?:看|想|思考|查|核实|检查|审查|分析|核对|阅读)|(?:再|重新)(?:想(?:一想|想)?|思考|看(?:一遍|看)?|检查|审查|分析)|(?:开启|用|请用)(?:高档|高强度|深度)思考/u.test(text);
}
export function questionRequested(value){
 const text=String(value||'').replace(/```[\s\S]*?(?:```|$)|`[^`\n]*`|“[^”]*”|「[^」]*」|"[^"\n]*"/gu,' ').trim();
 if(/^(?:我|他|她)(?:想想|想一想|在想|知道|明白)/u.test(text)&&!/[？?]/u.test(text))return false;
 return isGroupQuestion(text)||/是谁|哪(?:一|几)(?:集|部|个|位|种|年|天|期|章|节)|(?:这是|那是|这|那|到底是)(?:什么|哪一)|^(?:what|why|how|when|where|who|which)\b/iu.test(text);
}
export function reasoningForInput(input){return process.env.QQBOT_REASONING_MODE==='fixed'?baseline():carefulReviewRequested(input)||questionRequested(input)?'high':baseline();}
export function reasoningStatus(identity){return {mode:process.env.QQBOT_REASONING_MODE==='fixed'?'fixed':'auto',baseline:baseline(),carefulEffort:'high',lastRequested:latest.get(memoryNamespace(identity))||null};}
export function configureQQResponseSpeed(agent) {
  if (configured.has(agent)) return;
  agent.ctx.on('agent/request', async (_payload, next) => {
    if(_payload?.agent&&_payload.agent!==agent)return next();
    const context=agent[EVIDENCE],input=context?.replyInput||'';
    if(context?.poolProof)assertPrivacyContext(context);
    const resolved = await next();
    const reasoningEffort=reasoningForInput(input),key=memoryNamespace(agent[IDENTITY]);
    if(key&&agent[EVIDENCE]===context){latest.set(key,{effort:reasoningEffort,at:new Date().toISOString()});if(latest.size>128)latest.delete(latest.keys().next().value);}
    return { ...resolved, ...modelRoute(), reasoningEffort };
  }, { prepend: true });
  configured.add(agent);
}
export function installQQReviewPolicy(ctx){
  ctx.get('systemPrompt').section({name:'qqbot:careful-review',order:497,interpolate:false,required:true,text:({agent})=>{
    if(!agent?.[IDENTITY])return '';
    const input=agent[EVIDENCE]?.replyInput||'',review=carefulReviewRequested(input);
    if(!review&&!questionRequested(input))return '';
    return '【默认问答策略】提问默认高档思考，联网单独判断；高档不等于必须搜索。'+queryContext(input)+'回复直接给结论和必要依据，保持单段，不输出思考过程。'+(review?
    '【本轮仔细复查】用户明确要求再看、仔细或深入检查。沿用当前对话里已提供的任务对象，不把“再看看”解释成上传了另一版文件，也不无依据比较版本。对事实核实、图片出处和后续集数追问，沿用当前上下文已有线索与候选，候选不是已确认事实；不要前面提出候选、后面又说没有任何线索。遵从本轮离线和材料限制；确需外部证据时实际调用 web_search，并用 web_fetch 读取相关候选网页核对，搜索结果只有标题和链接不等于读过正文。上一轮查不到时改进关键词或核对候选，不能只复述画面并停在“得再查一下”。仍无证据则简短说明未能确认，不能编造片名、集数或查证过程。若涉及已提供的附件，先用当前会话文件工具重读相关原文/源码，检查之前遗漏的部分，再给出具体新增发现；不能只重复上次摘要或让用户替你指出尚未检查的地方。HTML 检查要包括 style、script、资源引用和交互逻辑，不只看可见正文；没有实际渲染时明确是源码检查，不能声称看过页面实际效果，也不猜“改动藏在样式或脚本”。PDF 用专用工具定位实际章节。对象确实无法确定时才简短澄清。事实查证结论必须依据实际来源；算题和推理核对推导，不为凑来源搜索。普通回复继续单段、说完即停，不追加无关系统诊断。':'');
  }});
}
