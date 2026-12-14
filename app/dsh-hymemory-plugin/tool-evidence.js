import {recordMetric} from './metrics.js';
import {createUserMessage} from '@deepseek-ai/dsh-llm';
import {queryPolicy} from './query-policy.js';
import {assertPrivacyContext,privacyState} from './privacy.js';
const IDENTITY=Symbol.for('qqbot.identity'),EVIDENCE=Symbol.for('qqbot.evidence');
const installed=new WeakSet();
const empty=()=>({search:{attempts:0,successes:0},fetch:{attempts:0,successes:0}});
const count=(context,kind,field)=>Number.isInteger(context?.webEvidence?.[kind]?.[field])?Math.max(0,context.webEvidence[kind][field]):0;
export const UNVERIFIED_WEB_REPLY='这条信息我还没有核实清楚，暂时不能给出可靠结论';

export function installQQToolEvidence(ctx) {
  if(installed.has(ctx))return;installed.add(ctx);
  ctx.on('agent/turn-stopping',({agent,signal})=>{
    const context=agent?.[EVIDENCE];
    if(!agent?.[IDENTITY]||!context?.pendingGrounding||context.kind!=='agent'||agent[Symbol.for('qqbot.history.readonly')]||!agent.inbox?.append)return;
    signal.throwIfAborted();context.abortSignal?.throwIfAborted();assertPrivacyContext(context);
    if(context.identity&&privacyState(context.identity).pending)return;
    context.deliveryCheck?.();context.turnBudget?.assertDelivery();
    const count=context.groundingRecoveryCount||0;if(count>=2)return;
    context.groundingRecoveryCount=count+1;context.pendingGrounding=null;
    const kind=queryPolicy(context.replyInput||'').kind;
    const route=kind==='conversation-history'?'这是是否记得/曾经聊过的同会话历史缺口。先调用 qqbot_recall_memory；若先前结果与所问无关，改用别名或人物/情节关键词进行剩余的一次具体查询。不能用网页搜索来证明曾经聊过，不能查询其他身份。':kind==='offline'||kind==='local-task'?'遵守本轮不联网或材料限制，使用现有上下文及对应的本地文件/计算工具重新核对。':'先按原问题判断缺少什么：过去的个人/会话资料用 qqbot_recall_memory，新的公开事实用 web_search，已有链接用 web_fetch；已有可靠资料足够则直接据实重写，不为凑工具调用检索。';
    agent.inbox.append('next-step',createUserMessage({source:{kind:'qq-grounding-recovery'},content:[{type:'text',text:'【内部补查，不是新用户消息】上一段草稿没有发给 QQ 用户。'+route+'禁止输出“这条信息我还没有核实清楚，暂时不能给出可靠结论”。实际补查后只给自然、简短的最终回答，不说内部拦截或自我分析。真实工具失败或查无相关资料时说明具体缺口即可，不编造，不无限重试。'+(count===1?'这是最后一次修正：若无法取得依据，简短说明具体缺少的资料或查询失败原因，不再声称查到了。':'')}]}));
  });
  ctx.on('tools/execute',async(exec,next)=>{
    const context=exec.agent?.[EVIDENCE],kind=exec.name==='qqbot_recall_memory'?'memory':exec.name==='web_search'?'search':exec.name==='web_fetch'?'fetch':exec.name==='qqbot_read_pdf'?(exec.arguments?.url?'fetch':'local'):['read','glob','grep','qqbot_clock','qqbot_timetable','qqbot_group_members'].includes(exec.name)?'local':null;
    if(!kind||!context||!exec.agent?.[IDENTITY])return next();
    // Capture this turn before awaiting: late completion cannot credit a new turn.
    context.webEvidence||=empty();const kinds=kind==='memory'?['memory','local']:[kind];
    for(const k of kinds){context.webEvidence[k]||={attempts:0,successes:0};context.webEvidence[k].attempts++;}
    const result=await next();
    if(result?.isError===false)for(const k of kinds)context.webEvidence[k].successes++;
    return result;
  });
  ctx.get('systemPrompt').section({name:'qqbot:tool-evidence',order:457,required:true,interpolate:false,text:({agent})=>agent?.[IDENTITY]?toolEvidencePrompt(agent[EVIDENCE]):''});
}
export function toolEvidencePrompt(context) {
  return `【本轮网页依据】当前搜索执行${count(context,'search','attempts')}次、成功${count(context,'search','successes')}次；网页读取执行${count(context,'fetch','attempts')}次、成功${count(context,'fetch','successes')}次；记忆查询执行${count(context,'memory','attempts')}次、成功${count(context,'memory','successes')}次。旧会话的搜索或读取不能算成本轮已执行。未执行不能说“我搜了/查到了/看了网页”；仅复用旧资料时明确说依据之前资料。不确定的新公开术语按当前领域搜索；是否记得、以前聊过什么先查同身份记忆，不用百科代替回忆。仍无可靠来源就自然说明具体缺口，不把相近方法猜成定义。`;
}
function asserted(text,pattern) {
  for(const match of text.matchAll(pattern)){
    const before=text.slice(Math.max(0,match.index-16),match.index);
    if(/(?:没有|还没|尚未|没|未|不|不能|不要|无法|如果|假如|例如|比如|除非)\s*$/u.test(before))continue;
    // A locally qualified historical lookup is not a claim of a current call.
    // Check each match separately so a later current-tense claim is still gated.
    if(/(?:上次|之前|此前|以前|先前|那次)(?:的|我|我用的)?\s*$/u.test(before))continue;
    return true;
  }
  return false;
}
export function groundedQQReply(value,context) {
  if(typeof value!=='string'||!['agent','group'].includes(context?.kind))return value;
  const text=value.replace(/```[\s\S]*?```|`[^`\n]*`|“[^”]*”|「[^」]*」|『[^』]*』/gu,' ');
  const search=asserted(text,/(?:我|本轮|这次)(?:刚刚|刚才|刚|已经|已|又|也|还)?(?:在网上|联网)?(?:搜索|查询|检索|搜|查)(?:了|过)/gu);
  const negativeFinding=/(?:我|本轮|这次)(?:没有|没|未)(?:搜索到|检索到|搜到)/u.test(text);
  const found=asserted(text,/(?:搜|查|检索)到|(?:搜索|查询|检索)结果(?:显示|表明)/gu);
  // A successful unrelated local read must never substantiate a web-search
  // finding. Negative findings also require a completed search, not an attempt.
  const webFinding=asserted(text,/(?:网上|联网|搜索引擎|网页搜索|搜索结果|搜索到)/gu);
  const page=asserted(text,/(?:我|本轮|这次)(?:刚刚|刚才|刚|已经|已)?(?:打开|读取|看|读)(?:了|过)(?:这个|该|这篇|这张)?(?:网页|链接|页面)|(?:网页|页面)(?:原文)?(?:显示|写着|说明)/gu);
  const explicitWeb=/(?:在网上|联网|搜索引擎)/u.test(text);
  const localAttempts=explicitWeb?0:count(context,'local','attempts'),localSuccesses=explicitWeb?0:count(context,'local','successes');
  const missingMemory=queryPolicy(context.replyInput||'').kind==='conversation-history'&&!count(context,'memory','attempts')&&/(?:我|这部分|那部分).{0,12}(?:不记得|没想起来|不知道|没有印象)|^(?:不记得|没想起来|不知道)/u.test(text);
  const prohibited=text.includes(UNVERIFIED_WEB_REPLY);
  const reason=prohibited?'prohibited_fallback':missingMemory?'missing_memory':((search||negativeFinding)&&!count(context,'search','attempts')&&!localAttempts)
    ||(negativeFinding&&!count(context,'search','successes')&&!localSuccesses)
    ||(webFinding&&!count(context,'search','successes'))
    ||(found&&!count(context,'search','successes')&&!localSuccesses)
    ?'unverified_search':page&&!count(context,'fetch','successes')?'unverified_fetch':'';
  if(!reason)return value;
  recordMetric('grounding',{count:1,status:'blocked',reason});
  context.pendingGrounding={reason};
  if((context.groundingRecoveryCount||0)>=2){
    if(queryPolicy(context.replyInput||'').kind==='conversation-history')return count(context,'memory','attempts')&&!count(context,'memory','successes')?'这次记忆查询没有成功，等服务恢复后再查':'你再给我一个相关人物或情节关键词，我按这个线索继续查记忆';
    return count(context,'search','attempts')&&!count(context,'search','successes')?'这次网页查询没有成功，暂时取不到来源':'你想核对的是哪个具体细节？';
  }
  return '';
}
