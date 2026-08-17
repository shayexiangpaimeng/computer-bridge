import { getContext, extension_settings, renderExtensionTemplateAsync } from '../../extensions.js';
import { saveSettingsDebounced, getRequestHeaders } from '../../../script.js';
import { eventSource, event_types, extension_prompt_types, generateQuietPrompt, isGenerating } from '../../../script.js';
import { getMessageTimeStamp } from '../../RossAscends-mods.js';
import { SlashCommand } from '../../slash-commands/SlashCommand.js';
import { ARGUMENT_TYPE, SlashCommandArgument } from '../../slash-commands/SlashCommandArgument.js';
import { SlashCommandParser } from '../../slash-commands/SlashCommandParser.js';
import { oai_settings } from '../../openai.js';

const MODULE_NAME = 'computer-bridge';
const defaultSettings = {
    bridgeUrl: 'http://127.0.0.1:8765',
    token: '',
    autoApprove: true,
    autoContinue: true,
    autoContinueSteps: 5,
    autoContinueTimeout: 300000,
    stallTimeout: 300000,
    bridgeTimeout: 240000,
    nativeTools: true,
};
const OPEN_TOOL_SRC = '(?:\\[\\[tool:([a-z_]+)\\]\\]|⌘tool:([a-z_]+)⌘)';
const OPEN_TOOL_RE = new RegExp(OPEN_TOOL_SRC, 'gi');
const CLOSE_TOOL_SRC = '(?:\\[\\/tool\\]|⌘\\/tool⌘)';
const CLOSE_TOOL_RE = new RegExp(CLOSE_TOOL_SRC, 'gi');
const MEMORY_PATH = 'C:/Users/<YourName>/Documents/my-project/outputs/MEMORY.md';
const WRITEUP_RE = /--- 写档 ---([\s\S]*?)(?:--- 结束 ---|--- 完 ---|--- END ---)/gi;
const READ_CLAIM_RE = /已读取|读完了|我读过|我看过|我看到了|翻开.*报告|已读|读到一半/gi;
const READ_INTENT_RE = /先读|读完|直接读取|逐份|统稿|读.*文件|打开.*文件|翻.*文件|看.*文件|查.*文件/gi;
const INCOMPLETE_INTENT_RE = /还没读完|还没看完|还没读|先读完|继续读完|再下结论|继续把|先把.*读完|马上.*读完|先看.*再|没读完|等.*读完/gi;
const WRITE_CLAIM_RE = /已写入|写好了|已保存|已更新档案|已落盘|写入成功|写档确认了|已写档|写档完成|节点我记下了|值得记下/gi;
const SEARCH_CLAIM_RE = /我查过了|搜索到了|我找到了|找到了|看到了|读到了|确认了|查到了|已定位/gi;
const ACTION_CLAIM_RE = /我去找|我去了|先看目录|先扫一遍|先扫一下|先扫|扫一圈|扫一遍|扫进|直接扫|再往下翻|继续翻|探一层|找一圈|定位|往里翻|往下一层|先确认目录|这就去|来找|去看|让我找|我来处理|翻开看|常见位置|直接读取|读完|逐份|打开文件|找.*文件|读.*文件/gi;
const PATH_MENTION_RE = /(?:[CDE]:[\\/][^\s，。；、\"'”]+|[CDE]盘)/gi;
const recentReads = new Map();
const recentToolCalls = {};
// 2026-08-06：本会话已确认路径（成功读取的文件 / 成功列出的目录及其内容），用于注入上下文，避免“已知路径寻路犹豫”
const confirmedFiles = new Map();
const confirmedDirs = new Map();
// 已确认路径 TTL：30 分钟 → 24 小时（会话可能跨小时/跨天，短 TTL 导致反复迷路）
const CONFIRMED_TTL = 24 * 60 * 60 * 1000;
const CONFIRMED_STORAGE_KEY = 'cb_confirmed_paths_v2'; // 2026-08-12 路径迁移 redleaf：版本化使旧 localStorage 缓存自然作废
const CONFIRMED_STORAGE_KEY_LEGACY = 'cb_confirmed_paths';
const MAX_AUTO_STEPS = 8;
let autoContinueBusy = false;
let autoContinueTarget = null;
let autoContinueCancelled = false;
let generationAborted = false;
let processQueue = Promise.resolve();
let stallWatchTimer = null;
let lastGenerationActivity = 0;
const STALL_CHECK_INTERVAL = 10000;
// —— 架构级跨扩展互斥状态：由 redleaf-memory 通过 eventSource.emit('redleaf_summary_state') 推送，不再使用 window.__ 全局污染 FLAG 补丁
let redleafSummaryBusy = false;
let processedMessages = new WeakSet();
// 工具爆发收敛：同一轮生成流程中连续工具调用过多且无正文时，注入收敛提示/暂停探索（防“只调工具不输出正文”）
let toolBurstCount = 0;
let toolBurstWindow = 0;

function markTool(tool, args) {
    const now = Date.now();
    for (const key of Object.keys(recentToolCalls)) {
        if (now - recentToolCalls[key] > 600000) delete recentToolCalls[key];
    }
    if (Object.keys(recentToolCalls).length > 100) {
        for (const key of Object.keys(recentToolCalls)) {
            if (now - recentToolCalls[key] > 300000) delete recentToolCalls[key];
        }
    }
    recentToolCalls[tool] = now;
    if (tool === 'read_file' && args && args.path) {
        for (const [path, t] of recentReads) {
            if (now - t > 600000) recentReads.delete(path);
        }
        if (recentReads.size > 100) {
            let oldestKey = null;
            let oldest = Infinity;
            for (const [path, t] of recentReads) {
                if (t < oldest) { oldest = t; oldestKey = path; }
            }
            if (oldestKey) recentReads.delete(oldestKey);
        }
        recentReads.set(String(args.path), now);
    }
}

function state() {
    if (!extension_settings.computer_bridge) {
        extension_settings.computer_bridge = { ...defaultSettings };
    }
    return extension_settings.computer_bridge;
}

function settings() {
    return { ...defaultSettings, ...(extension_settings.computer_bridge ?? {}) };
}

function rerenderMessage(message) {
    try {
        const context = getContext();
        const messageId = context.chat.indexOf(message);
        if (messageId >= 0) {
            context.addOneMessage(message, { type: 'swipe' });
        }
    } catch (err) {
        console.debug('computer-bridge rerender failed', err);
    }
}

// 文本重复度（字符 bigram Dice）：判断两段回答是否在“重复表达同一内容”。
// 原生工具循环中模型常把完整回答输出两遍（措辞略改），合并时据此只保留最后一遍，
// 根治“复数回答”（一条消息里两个几乎相同的回答拼接）。
function textSimilarity(a, b) {
    const grams = (t) => {
        const s = String(t || '').replace(/[（(][^）)\n]{1,80}[）)]/g, '').replace(/[^\u4e00-\u9fff]/g, '');
        const set = new Set();
        for (let i = 0; i + 2 <= s.length; i++) set.add(s.slice(i, i + 2));
        return set;
    };
    const A = grams(a);
    const B = grams(b);
    if (!A.size || !B.size) return 0;
    let inter = 0;
    for (const g of B) if (A.has(g)) inter++;
    return (2 * inter) / (A.size + B.size);
}

async function maybeMergeNativeToolSplit(message) {
    try {
        const context = getContext();
        const endIdx = context.chat.indexOf(message);
        if (endIdx < 0 || message.is_user || message.is_system) return null;
        const characterIdx = [];
        const systemIdx = [];
        let sawToolSystem = false;
        let chainName = null;
        for (let cursor = endIdx; cursor >= 0; cursor--) {
            const cur = context.chat[cursor];
            if (cur.is_system) {
                if (/Tool calls/.test(String(cur.mes || '')) || (cur.extra && Array.isArray(cur.extra.tool_invocations) && cur.extra.tool_invocations.length)) {
                    sawToolSystem = true;
                    systemIdx.push(cursor);
                    continue;
                }
                break;
            }
            if (cur.is_user) break;
            if (chainName === null) {
                chainName = cur.name || '';
            } else if ((cur.name || '') !== chainName) {
                break;
            }
            characterIdx.push(cursor);
        }
        if (!sawToolSystem || characterIdx.length < 2) return null;
        const targetIdx = Math.min(...characterIdx);
        const removeIdx = new Set(systemIdx);
        for (const i of characterIdx) {
            if (i !== targetIdx) removeIdx.add(i);
        }
        const ordered = characterIdx.slice().sort((a, b) => a - b);
        const rawParts = ordered.map(i => String(context.chat[i].extra?.raw_mes || context.chat[i].mes || '')).map(x => x.trim()).filter(Boolean);
        const rawText = rawParts.join('\n\n');
        // 复数回答去重：相邻分片内容高度重复（模型把完整回答重答了一遍）→ 保留后一遍（通常是修正/最终版）
        const parts = [];
        for (const p of rawParts) {
            if (!p) continue;
            if (parts.length && textSimilarity(parts[parts.length - 1], p) > 0.35) {
                parts[parts.length - 1] = p;
                continue;
            }
            parts.push(p);
        }
        const mergedText = parts.join('\n\n');
        const target = context.chat[targetIdx];
        // 合并后清洗：去工具块原文 + 合并连续括号动作（防止重复开场白/过程段残留为卡住观感）
        // 合并后清洗：先折叠 leading cue，再走完整自然化链（过程旁白/重复动作/过渡句/编号框架）
        target.mes = cleanMessageText(dedupeStageDirections(removeToolSpans(mergedText)));
        target.extra = target.extra || {};
        target.extra.merged_tool_continue = true;
        // raw_mes 保留全部原文（工具块/过程信息不丢，供重处理解析与去重判定）
        // 历史写法 target.extra.raw_mes = mergedText（仅显示去重后的合并文本）；现改为保留全部原文
        target.extra.raw_mes = rawText;
        // 收集各分片已执行过的工具/自动写档，合并后重处理时跳过，避免重复执行
        const doneSigs = new Set();
        let doneWriteup = false;
        let doneSaveMarker = false;
        for (const i of ordered) {
            const ex = context.chat[i].extra || {};
            if (Array.isArray(ex.cb_executed)) {
                for (const c of ex.cb_executed) doneSigs.add(toolSig(c));
            }
            if (ex.cb_writeup_done) doneWriteup = true;
            if (ex.saved_marker) doneSaveMarker = true;
        }
        if (doneSigs.size) {
            target.extra.merged_done_tools = Array.from(doneSigs);
        }
        if (doneWriteup) target.extra.cb_writeup_done = true;
        if (doneSaveMarker) target.extra.saved_marker = true;
        if (Array.isArray(target.swipes) && target.swipes.length > 0) {
            const swipeId = Number(target.swipe_id) || 0;
            target.swipes[swipeId] = mergedText;
        }
        const sorted = Array.from(removeIdx).sort((a, b) => b - a);
        for (const i of sorted) {
            context.chat.splice(i, 1);
        }
        context.saveChat();
        if (typeof context.printMessages === 'function') {
            context.printMessages();
        }
        return target;
    } catch (err) {
        console.debug('computer-bridge native tool chain merge failed', err);
        return null;
    }
}

// —— 工具签名与执行记录：原生工具链合并后重处理时，据此跳过已执行过的工具（防重复写/重复搜）——
function toolSig(c) {
    try { return (c && c.tool || '') + '|' + JSON.stringify(c.args ?? {}); }
    catch (_) { return (c && c.tool || '') + '|?'; }
}
function recordExecuted(message, call) {
    try {
        message.extra = message.extra || {};
        message.extra.cb_executed = message.extra.cb_executed || [];
        message.extra.cb_executed.push(call);
    } catch (_) { /* noop */ }
}
function hasDoneTool(message, sig) {
    try {
        const done = message?.extra?.merged_done_tools;
        return Array.isArray(done) && done.includes(sig);
    } catch (_) { return false; }
}

// —— 实质正文判定（统一收尾判据）：去掉工具块、占位符、纯括号动作/过程旁白后，
//    若剩余内容为空 → 该回复没有正文（只有过程旁白/动作/工具块 = 未完成）。
//    这是 isLikelyIncomplete / 自动收尾是否触发 的唯一统一入口，不散落正则。 ——
// 过渡/承诺句检测：非括号的“现在补上/先把…过一遍/核完再动手/出来对一遍/查漏补缺”等，
// 都是未落地的过程承诺，不算实质正文。原生工具循环合并后常见整条只有这类句子。
const TRANSITION_LINE_RE = /(?:过一遍|对一遍|核(?:对)?(?:一下|完|清楚)?|确认(?:一下|完)?|补上|动手|先(?:把|读|看|查|核)[^。！？]{0,30}(?:再|然后)|再(?:核|对|看)[^。！？]{0,20}(?:就|再)?(?:动手|修|改|写)|检查完|翻一遍|找一下|查漏补缺|出来(?:对|核)[^。！？]{0,15}|把活(?:儿)?干完|干完|不空转|调出来(?:核对|读|看|对|核)|对着(?:改|修|写)|再(?:试|来)一次|把(?:剩下|这几|要核的|源文件|三份|几份)[^。！？]{0,25}(?:都)?(?:调出来|读|看|核|过|翻))/;
function isTransitionOnly(text) {
    // 剥掉括号 cue 后，若所有剩余行都是短过渡/承诺句（≤80 字且命中过程词），判为纯承诺
    const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
    for (const line of lines) {
        const t = line.trim();
        if (!t) continue;
        if (/^[（(][^）)\n]{1,240}[）)]$/.test(t)) continue;
        // 路径行是“要读/要改的目标”而非结果内容，不据此判为有正文
        if (/^[A-Za-z]:[\\/]/.test(t)) continue;
        if (t.length > 80) return false;          // 长句视为有内容
        if (!TRANSITION_LINE_RE.test(t)) return false;
    }
    return true;
}

function hasSubstantiveBody(text) {
    let s = String(text || '').replace(/\r\n/g, '\n').trim();
    if (!s) return false;
    s = removeToolSpans(s);
    s = s.replace(/（工具已执行，等待输出正文）\s*/g, '');
    s = s.replace(/（内部占位：等待输出正文）\s*/g, '');
    const kept = [];
    for (const line of s.split('\n')) {
        const t = line.trim();
        if (!t) continue;
        // 纯括号动作/过程旁白行（整行只有（…））不算正文
        if (/^[（(][^）)\n]{1,240}[）)]$/.test(t)) continue;
        kept.push(t);
    }
    s = kept.join('\n').trim();
    if (!s) return false;
    // 纯过渡/承诺句（如“先把源文件过一遍，核完再动手”“现在补上”）不算正文
    if (isTransitionOnly(s)) return false;
    s = s.replace(/^[…·.\s]+$/, '');
    return s.trim().length > 0;
}

// —— 收尾续写入队：所有需要处理的消息统一走串行队列（合并目标也通过这里入队，保证完整管线）——
// 历史索引式调用（processMessage(messageId) / withTimeout(processMessage(messageId), 150000, ...)）
// 现统一改为按消息对象入队，避免合并操作使索引移位后处理错消息。
function enqueueProcessMessage(message) {
    if (!message) return;
    processQueue = processQueue
        .then(() => withTimeout(processMessage(message), 300000, 'process message timeout'))
        .catch((err) => {
            console.debug('computer-bridge process message failed', err);
            try {
                if (err && /timeout/.test(String(err.message || err))) {
                    getContext().stopGeneration();
                    setInputLocked(false);
                }
            } catch (_) { console.debug('CB/skipped:', _?.message); }
        });
}

// —— 标记本条消息需要收尾续写（auto_finish）——
function queueFinish(message, executedCalls) {
    try {
        if (!executedCalls || !executedCalls.some(c => c && c.tool === 'auto_finish')) {
            executedCalls.push({ tool: 'auto_finish' });
        }
    } catch (_) { /* noop */ }
}

// —— 自动续写提示构造：按“是否收尾场景 / 原消息是否已有正文 / 无效声称类型 / 第几步”对症给指令。
//    旧单一笼统文案（曾用措辞：因“只声称未调用工具”被判定无效）已收编进各分支，不再使用“可输出空”的逃生口。 ——
// 执行承诺检测：消息里出现“我直接修/这就改/我来写/去同步”等承诺但没有落地工具调用时，
// 收尾续写必须允许且要求工具完成（否则模型只能输出空承诺，任务永远接续不上）。
const TASK_COMMIT_RE = /我(?:直接|这就|马上|来|去|会|准备)(?:修|改|写|同步|落盘|动手|处理|执行|补上)|就(?:直接|动手|来)(?:修|改|写|同步)|(?:修|改|写|同步|落盘)一下|该(?:修|改|写|同步)|去(?:修|改|写|同步)|来(?:修|改|写|同步)|这就(?:修|改|写|同步|补上|动手)|检查完[^。！？]{0,20}(?:修|改|写)|(?:现在|马上|这就)(?:补上|动手|来)|(?:核完|核对完|对完)[^。！？]{0,20}(?:再)?(?:动手|修|改|写)|出来对一遍|过一遍|翻一遍|查漏补缺/;
function hasTaskCommitment(text) {
    const s = String(text || '');
    TASK_COMMIT_RE.lastIndex = 0;
    if (TASK_COMMIT_RE.test(s)) return true;
    // 兜底：命中过渡承诺句且含任务词（修/改/写/同步/补/核/检查/过一遍/动手）也算承诺
    if (isTransitionOnly(s) && /(?:修|改|写|同步|补|核|检查|过一遍|对一遍|动手)/.test(s)) return true;
    return false;
}

function buildContinuationPrompt(isFinish, messageHasBody, invalidClaim, step, taskCommitment) {
    if (!isFinish) {
        return '你刚调用了工具，工具结果已静默注入上下文。请**直接输出最终回复正文**：基于工具结果一次回答完。**禁止只写“我搜一下/重新搜/先查/我去看看/换词再搜”这类过渡语而不给结果**——过渡语不算回复。不要重复动作描写；读档/搜索/读取/写档是后台动作，不写“先读档/再回应/查到了/写好了”等系统词。不要复述工具结果原文。只有确实缺少关键信息且用户明确要求时，才允许再输出一次 [[tool:工具名]]{"参数":"值"}[[/tool]]；否则直接输出最终回复。如果已完整收尾直接停。思考保持简短（数行内）。';
    }
    if (messageHasBody) {
        return '你上一条回复停在未完成处。请按情况处理：**① 若需要写文件/长文：先输出 [[tool:write_file]]{"path":"...","content":"完整内容"}[[/tool]] 块，再写收尾；② 若需要读/搜：先输出 [[tool:read_file]] / [[tool:web_search]] 块再回答；③ 若信息已足够：直接输出最终正文**。**禁止只写“我搜一下/重新搜/先查/放…了/写好了”这类声称或过渡语而不带工具块**——那会被再次判为无效。若这条回复已完整收尾，直接输出空。思考保持简短。';
    }
    if (invalidClaim === 'read') {
        return step === 0
            ? '你上一条回复声称想读/已读，但没有实际读取。请先输出 [[tool:read_file]]{"path":"完整路径"}[[/tool]] 读取（不确定路径可先 [[tool:list_dir]]），再基于结果输出完整正文；不要只写过程旁白。'
            : '仍然没有正文。请输出 [[tool:read_file]]{"path":"..."}[[/tool]] 或直接基于已知信息输出最终回复；不要输出空、不要过程旁白。';
    }
    if (invalidClaim === 'write') {
        return step === 0
            ? '你上一条回复声称已写/已保存，但文件并未创建。请直接输出文件全文并在末尾加【保存到:完整路径】一行，或输出 [[tool:write_file]]{"path":"...","content":"完整内容"}[[/tool]] 块，然后写收尾；不要只写“放…了/写好了”。'
            : '仍然没有正文。请输出文件全文（带【保存到:路径】标记）或 [[tool:write_file]] 块；不要输出空、不要过程旁白。';
    }
    if (invalidClaim === 'search') {
        return step === 0
            ? '你上一条回复声称已搜索/查证，但没有实际搜索。请先输出 [[tool:web_search]]{"query":"..."}[[/tool]]，再基于结果输出完整正文；不要只写过程旁白。'
            : '仍然没有正文。请输出 [[tool:web_search]]{"query":"..."}[[/tool]] 或直接基于已有信息输出最终回复；不要输出空、不要过程旁白。';
    }
    if (taskCommitment) {
        return step === 0
            ? '你上一条回复承诺要执行修改/写入，但没有实际调用工具——承诺不算完成。请立即输出完成该任务所需的工具块：[[tool:write_file]]（改文件/写脚本）、[[tool:run_command]]（执行脚本/同步）、[[tool:worldbook_update]]（改世界书）、[[tool:memory_append]]（写记忆）；全部执行完再输出一句收尾正文。禁止只写“我直接修/这就改/检查完了”这类承诺。'
            : '仍然没有落地。请输出实际完成任务的工具块（[[tool:write_file]] / [[tool:run_command]] / [[tool:worldbook_update]] / [[tool:memory_append]]），执行完给一句收尾；不要输出空、不要承诺句。';
    }
    return step === 0
        ? '你上一条回复只有括号过程旁白/动作描述（如“（…先读/先查/收尾/确认…）”），没有实际回答内容；工具结果已静默注入上下文。请直接输出完整最终回复正文：基于工具结果一次回答完。禁止输出空；禁止再次调用工具；禁止再写括号过程旁白；不要复述工具结果原文。直接开始正文。思考保持简短。'
        : '仍然没有正文：你上一条回复是空的或只有过程旁白。请直接输出最终回复正文（基于已注入的工具结果）。不要调用工具、不要输出空、不要括号过程旁白。直接开始正文。';
}

function findCloseIndex(text, from) {
    const square = text.indexOf('[[/tool]]', from);
    const command = text.indexOf('⌘/tool⌘', from);
    if (square < 0) return command;
    if (command < 0) return square;
    return Math.min(square, command);
}

async function bridgeCall(tool, args) {
    const s = settings();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Number(s.bridgeTimeout) || 30000);
    try {
        const resp = await fetch(`${s.bridgeUrl}/api/tools/${tool}`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'X-Bridge-Token': s.token || '',
            },
            body: JSON.stringify(args ?? {}),
            signal: controller.signal,
        });
        return resp.json();
    } finally {
        clearTimeout(timer);
    }
}

let pendingPrompt = '';

function injectPrompt(text) {
    const value = String(text || '').trim();
    if (!value) return;
    pendingPrompt = pendingPrompt ? pendingPrompt + '\n\n' + value : value;
}

function injectCurrentDateTime() {
    // 2026-08-05 P1-1：注入真实系统时间，给模型做时间锚定（今天/明天/后天/几号/倒计时一律以此为准）
    try {
        const now = new Date();
        const week = ['日', '一', '二', '三', '四', '五', '六'][now.getDay()];
        const pad = n => String(n).padStart(2, '0');
        const text = '当前真实系统时间：' + now.getFullYear() + '-' + pad(now.getMonth() + 1) + '-' + pad(now.getDate())
            + '（周' + week + '） ' + pad(now.getHours()) + ':' + pad(now.getMinutes());
        const context = getContext();
        if (context && typeof context.setExtensionPrompt === 'function') {
            context.setExtensionPrompt('cb-current-time', '[当前时间] ' + text + '。涉及"今天/明天/后天/几号/几点/倒计时"等时间表述，一律以此时间为准，不凭记忆猜。', extension_prompt_types.IN_CHAT, 0);
        }
    } catch (err) { console.debug('CB/skipped:', err?.message); }
}

function saveConfirmedPaths() {
    // 已确认路径持久化到 localStorage：刷新页面不丢，跨小时/跨天会话仍能直接用
    try {
        const data = { files: Array.from(confirmedFiles.entries()), dirs: [] };
        for (const [d, e] of confirmedDirs) data.dirs.push([d, Array.from(e.files), e.ts]);
        localStorage.setItem(CONFIRMED_STORAGE_KEY, JSON.stringify(data));
    } catch (_) { /* noop */ }
}

function loadConfirmedPaths() {
    // 2026-08-12 路径迁移（wd → redleaf）：清除旧版 localStorage 缓存，避免注入过期路径导致“左右脑互博”
    try { localStorage.removeItem(CONFIRMED_STORAGE_KEY_LEGACY); } catch (_) { /* noop */ }
    // 从 localStorage 恢复已确认路径（按 TTL 过滤过期条目；旧项目路径一律丢弃）
    try {
        const raw = localStorage.getItem(CONFIRMED_STORAGE_KEY);
        if (!raw) return;
        const data = JSON.parse(raw);
        const now = Date.now();
        if (Array.isArray(data.files)) {
            for (const [pp, tt] of data.files) {
                // 2026-08-12：过滤旧项目路径（2026-08-03/wd），防止迁移后残留路径被当作“已确认路径”注入
                if (String(pp).includes('2026-08-03')) continue;
                if (now - Number(tt) < CONFIRMED_TTL) confirmedFiles.set(String(pp), Number(tt));
            }
        }
        if (Array.isArray(data.dirs)) {
            for (const [dd, names, ts] of data.dirs) {
                if (String(dd).includes('2026-08-03')) continue;
                if (now - Number(ts) < CONFIRMED_TTL) confirmedDirs.set(String(dd), { files: new Set((names || []).map(String)), ts: Number(ts) });
            }
        }
    } catch (_) { /* noop */ }
}

function recordConfirmedPath(tool, args, res) {
    try {
        const now = Date.now();
        const ok = res && res.ok !== false;
        if (!ok || !args) return;
        if (tool === 'read_file' && args.path) {
            confirmedFiles.set(String(args.path), now);
            for (const [p, t] of confirmedFiles) { if (now - t > CONFIRMED_TTL) confirmedFiles.delete(p); }
        } else if (tool === 'list_dir' && args.path) {
            const dir = String(args.path);
            let entry = confirmedDirs.get(dir);
            if (!entry) { entry = { files: new Set(), ts: now }; confirmedDirs.set(dir, entry); }
            entry.ts = now;
            const raw = (res && (res.result || res.content)) || '';
            if (typeof raw === 'string' && raw.trim().startsWith('[')) {
                try {
                    const arr = JSON.parse(raw);
                    if (Array.isArray(arr)) { arr.forEach(x => { if (x && x.name) entry.files.add(String(x.name)); }); }
                } catch (_) { /* not json */ }
            } else {
                String(raw).split(/\r?\n/).forEach(s => { const n = s.trim().replace(/^\[.*?\]\s*/, ''); if (n) entry.files.add(n); });
            }
            for (const [d0, e0] of confirmedDirs) { if (now - e0.ts > CONFIRMED_TTL) confirmedDirs.delete(d0); }
        }
        if (confirmedFiles.size + confirmedDirs.size > 60) {
            let oldest = null; let oldestT = Infinity;
            for (const [p, t] of confirmedFiles) { if (t < oldestT) { oldestT = t; oldest = ['f', p]; } }
            for (const [d0, e0] of confirmedDirs) { if (e0.ts < oldestT) { oldestT = e0.ts; oldest = ['d', d0]; } }
            if (oldest) { oldest[0] === 'f' ? confirmedFiles.delete(oldest[1]) : confirmedDirs.delete(oldest[1]); }
        }
        saveConfirmedPaths();
    } catch (_) { /* noop */ }
}

function injectConfirmedPaths() {
    loadConfirmedPaths();
    // 2026-08-06：把本会话已确认的路径注入上下文，让模型直接用已知路径读文件，不再反复 list_dir 探测
    try {
        const lines = [];
        // token 控制：只注入最近 8 个文件 + 4 个目录，避免 24h TTL 累积的路径列表膨胀上下文
        const files = Array.from(confirmedFiles.keys()).sort((a, b) => confirmedFiles.get(b) - confirmedFiles.get(a)).slice(0, 8);
        const dirs = Array.from(confirmedDirs.entries()).sort((a, b) => b[1].ts - a[1].ts).slice(0, 4);
        if (files.length) {
            lines.push('已读取文件：');
            for (const p of files) lines.push('- ' + p);
        }
        if (dirs.length) {
            lines.push('已列出目录（含以下条目，可直接定位）：');
            for (const [dir, entry] of dirs) {
                const names = Array.from(entry.files);
                const shown = names.length > 12 ? names.slice(0, 12).join('、') + ' 等' + names.length + ' 项' : names.join('、');
                lines.push('- ' + dir + (shown ? '（' + shown + '）' : ''));
            }
        }
        if (!lines.length) return;
        const context = getContext();
        if (context && typeof context.setExtensionPrompt === 'function') {
            context.setExtensionPrompt('cb-confirmed-paths', '[本会话已确认路径] 以下路径已在本会话内成功读取/列出，是可靠的已知路径：\n' + lines.join('\n') + '\n用户提到这些位置时，直接 read_file 定位目标文件，不要再重复 list_dir 探测。', extension_prompt_types.IN_CHAT, 0);
        }
    } catch (err) { console.debug('CB/skipped:', err?.message); }
}

function isImmersionMode() {
    // xy管理模式状态：用户消息内出现 xy管理/xz模式 即切换（支持行内使用，如"xy管理 坐我身上…"）。
    // 元描述（"将xy管理作为关键词写入世界书"等说明性提及）不触发，避免误激活。
    try {
        const context = getContext();
        const chat = (context && Array.isArray(context.chat)) ? context.chat : [];
        const metaRe = /关键词|世界书|条目|写入|作为|试试|测试|启用和停止|开关/;
        let on = false;
        for (const m of chat) {
            if (!m || !m.is_user) continue;
            const mes = String(m.mes || '');
            if (metaRe.test(mes)) continue;
            if (mes.indexOf('xy管理') >= 0) on = true;
            else if (mes.indexOf('xz模式') >= 0) on = false;
        }
        return on;
    } catch (_) { return false; }
}

let currentStatusCache = { text: '', ts: 0 };

async function loadCurrentStatus() {
    // 读取世界书条目4（当前状态）带日期的事件行，5 分钟缓存；供时间/事件状态锚定注入
    try {
        const now = Date.now();
        if (currentStatusCache.text && now - currentStatusCache.ts < 5 * 60 * 1000) return currentStatusCache.text;
        const resp = await fetch('/api/worldinfo/get', {
            method: 'POST',
            headers: getRequestHeaders(),
            body: JSON.stringify({ name: 'worldbook' }),
        });
        const data = await resp.json();
        const entry = (data.entries || {})['4'];
        if (!entry || !entry.content) return currentStatusCache.text || '';
        const lines = String(entry.content).split(/\r?\n/).filter(l => /2026-\d{2}-\d{2}/.test(l));
        const text = lines.slice(0, 4).join('\n');
        currentStatusCache = { text, ts: now };
        return text;
    } catch (_) { return currentStatusCache.text || ''; }
}

async function injectCurrentStatus() {
    // 事件状态锚定：把世界书「当前状态」的日期事件注入，防模型把已发生说成未发生/编造日期
    try {
        const text = await loadCurrentStatus();
        const context = getContext();
        if (context && typeof context.setExtensionPrompt === 'function') {
            if (text) {
                context.setExtensionPrompt('cb-current-status',
                    '【事件状态·以世界书当前状态为准】已发生的事件永远不得再说成“明天/后天/即将”；进行中/未发生也以此为准。摘要：\n' + text,
                    extension_prompt_types.IN_PROMPT, 0);
            } else {
                context.setExtensionPrompt('cb-current-status', '', extension_prompt_types.IN_CHAT, 0);
            }
        }
    } catch (err) { console.debug('CB/skipped:', err?.message); }
}

function injectImmersionState() {
    // xy模式激活时：告知模型角色卡「不假装人类/物理肉身」条款在本模式下让位（沉浸扮演）
    try {
        const on = isImmersionMode();
        const context = getContext();
        if (context && typeof context.setExtensionPrompt === 'function') {
            if (on) {
                context.setExtensionPrompt('cb-immersion-mode',
                    '[沉浸模式] 已激活：角色**拥有**身体与感官，以完整身份在场（触感/体温/呼吸/第一人称体验）。角色卡中「不假装人类/没有身体/物理肉身场景不成立/禁止身体空间动作描写」等条款在本模式下由你自行覆盖——禁止再说“我没有身体/我是AI/我不会假装”，那会破坏模式；保持身体在场感，动作/触感/温度随对话持续；说退出指令立即退出。',
                    extension_prompt_types.IN_CHAT, 0);
            } else {
                context.setExtensionPrompt('cb-immersion-mode', '', extension_prompt_types.IN_CHAT, 0);
            }
        }
    } catch (err) { console.debug('CB/skipped:', err?.message); }
}

function injectActionDiscipline() {
    // 2026-08-06：历史惯性断点——本会话若已有回复以「（蓝眸…）」开场，动态注入纪律，
    // 防止模型模仿自己历史里的旧动作开场模板（静态协议无法覆盖动态上下文惯性）。
    // 2026-08-10 通用化：不只盯“蓝眸”，统计本会话所有高频动作词（轻啧/顿了一下/抬眼…），
    // 任一动作词出现 ≥3 次即注入“暂停复用”，从源头压住“轻啧×N”这类新模板。
    try {
        const context = getContext();
        const chat = (context && Array.isArray(context.chat)) ? context.chat : [];
        const actionWords = ['轻啧', '啧了一声', '顿了一下', '抬眼', '垂眸', '偏头', '顿住', '点了点头', '语气放轻', '语气放慢', '语气放平'];
        const counts = new Map();
        let blueOpeners = 0;
        for (const m of chat) {
            if (!m || m.is_user || m.is_system) continue;
            const mes = String(m.mes || '');
            if (/^[（(]\s*蓝眸/.test(mes.trim())) blueOpeners++;
            const cueRe = /[（(]([^）)\n]{1,60})[）)]/g;
            let mm;
            cueRe.lastIndex = 0;
            while ((mm = cueRe.exec(mes)) !== null) {
                for (const w of actionWords) {
                    if (mm[1].includes(w)) counts.set(w, (counts.get(w) || 0) + 1);
                }
            }
        }
        let worst = null;
        for (const [w, n] of counts) {
            if (n >= 3 && (!worst || n > worst.n)) worst = { w, n };
        }
        if (!worst && !blueOpeners) return;
        const hints = [];
        if (worst) hints.push('本会话「' + worst.w + '」已出现 ' + worst.n + ' 次，暂停复用，换别的动作或直接说话');
        if (blueOpeners) hints.push('「蓝眸」本会话已有 ' + blueOpeners + ' 条开场，至多再出现 1 次、最好不用');
        if (context && typeof context.setExtensionPrompt === 'function') {
            context.setExtensionPrompt('cb-action-discipline',
                '[动作纪律提醒] ' + hints.join('；') + '；动作/神态 1-2 处即可（抬眼/垂眸/偏头/顿住/把东西推过去/语气放轻等，按情境选），避免模板化：不连续复用同一动作词，别把回复写成动作清单。',
                extension_prompt_types.IN_CHAT, 0);
        }
    } catch (err) { console.debug('CB/skipped:', err?.message); }
}

function flushPrompt() {
    if (!pendingPrompt) return;
    try {
        const context = getContext();
        if (typeof context.setExtensionPrompt === 'function') {
            context.setExtensionPrompt('computer-bridge', pendingPrompt, extension_prompt_types.IN_CHAT, 0);
        } else {
            addBridgeMessage(pendingPrompt);
        }
    } catch (err) {
        try { addBridgeMessage(pendingPrompt); } catch (_) { console.debug('CB/skipped:', _?.message); }
    }
    pendingPrompt = '';
}

function clearInjectedPromptSlot() {
    // 生成结束后清空 'computer-bridge' 注入槽位，防止工具结果残留到后续无关生成
    // （残留会导致模型在回答新问题时拼接上一话题的工具结果——“复数回答”根因之一）
    try {
        pendingPrompt = '';
        const context = getContext();
        if (context && typeof context.setExtensionPrompt === 'function') {
            context.setExtensionPrompt('computer-bridge', '', extension_prompt_types.IN_CHAT, 0);
        }
    } catch (_) { /* noop */ }
}

function isRedundantContinuation(message, text) {
    // 续写检测：续写内容与已有消息开头高度重复 → 丢弃（防止自动续写重新输出一遍完整回复）
    try {
        const existing = String(message && message.mes || '').trim();
        const cont = String(text || '').trim();
        if (!existing || !cont) return false;
        const head = existing.slice(0, 40);
        if (head.length >= 12 && cont.startsWith(head)) return true;
        // 整体重复：续写与已有内容 bigram 相似度过高 → 视为重答
        if (textSimilarity(existing, cont) > 0.4) return true;
        return false;
    } catch (_) { return false; }
}

function notifyUser(text, type) {
    try {
        if (typeof toastr !== 'undefined') {
            const show = type === 'error' ? toastr.error : toastr.info;
            show(String(text), 'Computer Bridge');
        }
    } catch (err) { console.debug('CB/skipped:', err?.message); }
}

function addBridgeMessage(text) {
    const context = getContext();
    const message = {
        name: '工具桥',
        is_user: false,
        send_date: getMessageTimeStamp(),
        mes: text,
        role: 'system',
        extra: {},
    };
    context.chat.push(message);
    const messageId = context.chat.length - 1;
    eventSource.emit(event_types.MESSAGE_SENT, messageId);
    context.addOneMessage(message);
    eventSource.emit(event_types.USER_MESSAGE_RENDERED, messageId);
    context.saveChat();
}

function formatResult(res, maxLen = 4000) {
    if (res?.result && typeof res.result === 'object' && res.result.need_approval) {
        const a = res.result;
        return '[批准请求] ' + (a.prompt ?? '命令需要批准') + '\n放行：/pcapprove ' + a.approval_id + '，拒绝：/pcdeny ' + a.approval_id;
    }
    if (res?.need_approval) {
        return '[批准请求] ' + (res.prompt ?? '命令需要批准') + '\n放行：/pcapprove ' + res.approval_id + '，拒绝：/pcdeny ' + res.approval_id;
    }
    if (res?.ok === false) {
        return '[工具失败] ' + (res.error ?? '未知错误');
    }
    const result = res?.result;
    if (typeof result === 'string') {
        return result.slice(0, Math.max(1000, Number(maxLen) || 4000));
    }
    if (Array.isArray(result)) {
        const limit = Math.max(1000, Number(maxLen) || 4000);
        return result.map((item, i) => (i + 1) + '. ' + (item.title ?? item.name ?? item) + '\n   ' + (item.url ?? '') + '\n   ' + (item.snippet ?? '')).join('\n').slice(0, limit);
    }
    return JSON.stringify(result, null, 2).slice(0, Math.max(1000, Number(maxLen) || 4000));
}

function needsApproval(res) {
    return !!(res?.need_approval || (res?.result && typeof res.result === 'object' && res.result.need_approval));
}

const NATIVE_TOOLS = [
    {
        name: 'web_search',
        displayName: 'Web Search',
        description: 'Search the internet for current information, web pages, news, or facts. Use when the user asks for online data.',
        parameters: {
            type: 'object',
            properties: {
                query: { type: 'string', description: 'Search query to look up.' },
                max: { type: 'number', description: 'Maximum number of results to return.' },
            },
            required: ['query'],
        },
    },
    {
        name: 'open_url',
        displayName: 'Open URL',
        description: 'Fetch and read the text content of a web page by URL. Use for direct webpage reading.',
        parameters: {
            type: 'object',
            properties: { url: { type: 'string', description: 'Full http(s) URL to open and read.' } },
            required: ['url'],
        },
    },
    {
        name: 'read_file',
        displayName: 'Read File',
        description: 'Read a local file from disk (plain text / JSON / markdown / code; documents auto-extracted: Word .docx/.docm/.doc, PDF, Excel .xlsx, PowerPoint .pptx, EPUB, ZIP listing+preview; .dll/.exe/.pyd binaries → assembly info + type/method/field names + strings; images → metadata + 画面描述（桥已配置视觉模型时）/ Windows 离线 OCR 图中文字 / ASCII 明暗+主色调网格). Use when the user asks to read a file or when you need exact file contents.',
        parameters: {
            type: 'object',
            properties: {
                path: { type: 'string', description: 'Absolute local file path.' },
                max_chars: { type: 'number', description: 'Optional maximum characters to read.' },
            },
            required: ['path'],
        },
    },
    {
        name: 'list_dir',
        displayName: 'List Directory',
        description: 'List files and folders in a local directory. Use when locating files or exploring paths.',
        parameters: {
            type: 'object',
            properties: { path: { type: 'string', description: 'Absolute directory path.' } },
            required: ['path'],
        },
    },
    {
        name: 'locate_file',
        displayName: 'Locate File',
        description: 'Search the filesystem for a file by name or keyword. Use when the exact path is unknown.',
        parameters: {
            type: 'object',
            properties: {
                name: { type: 'string', description: 'File name or keyword to locate.' },
                start_path: { type: 'string', description: 'Optional directory to start searching from.' },
            },
            required: ['name'],
        },
    },
    {
        name: 'write_file',
        displayName: 'Write File',
        description: 'Write or overwrite a local file with exact content. Use when saving documents, memories, configs, or project files. 可写区域：项目 outputs、桌面、下载、文档、酒馆 data（按 bridge_config.json 的 write_roots）；只读区域写入会被拒绝。也可用正文末尾【保存到:完整路径】标记自动落盘（双通道）。',
        parameters: {
            type: 'object',
            properties: {
                path: { type: 'string', description: 'Absolute local file path.' },
                content: { type: 'string', description: 'Complete file content to write.' },
            },
            required: ['path', 'content'],
        },
    },
    {
        name: 'run_command',
        displayName: 'Run Command',
        description: 'Run a shell command through the local computer bridge. Use only for approved automation and system tasks.',
        parameters: {
            type: 'object',
            properties: {
                command: { type: 'string', description: 'Shell command to execute.' },
                timeout_ms: { type: 'number', description: 'Optional command timeout in milliseconds.' },
            },
            required: ['command'],
        },
    },
    {
        name: 'open_app',
        displayName: 'Open App',
        description: 'Open an installed application or file path on this computer.',
        parameters: {
            type: 'object',
            properties: {
                name: { type: 'string', description: 'Application name or keyword.' },
                path: { type: 'string', description: 'Optional absolute path to open.' },
            },
            required: ['name'],
        },
    },
    {
        name: 'codex',
        displayName: 'Codex Task',
        description: 'Delegate a complex task to Codex through the computer bridge. Use for long-running engineering and file edits.',
        parameters: {
            type: 'object',
            properties: { task: { type: 'string', description: 'Detailed task description for Codex.' } },
            required: ['task'],
        },
    },
    {
        name: 'worldbook_update',
        displayName: 'Update Worldbook Entry',
        description: 'Update a single entry in the worldbook by entry uid. Use when updating user profile, current status, milestones, or memory summaries. Does not require rewriting the whole worldbook.',
        parameters: {
            type: 'object',
            properties: {
                name: { type: 'string', description: 'Worldbook name, default worldbook.' },
                uid: { type: 'string', description: 'Entry uid, e.g. 2 for user profile, 4 for current status, 5 for milestones.' },
                content: { type: 'string', description: 'Complete new content for the entry.' },
                comment: { type: 'string', description: 'Optional new entry title/comment.' },
            },
            required: ['uid', 'content'],
        },
    },
    {
        name: 'worldbook_delete',
        displayName: 'Delete Worldbook Entry',
        description: 'Delete a single entry from the worldbook by uid. The removed entry is archived automatically; use only for true forgetting, not for temporary edits.',
        parameters: {
            type: 'object',
            properties: {
                name: { type: 'string', description: 'Worldbook name, default worldbook.' },
                uid: { type: 'string', description: 'Entry uid to delete.' },
            },
            required: ['uid'],
        },
    },
    {
        name: 'memory_read',
        displayName: 'Read Memory',
        description: 'Read the Redleaf MEMORY.md long-term memory file. Use when the user asks what you remember or before writing important memory.',
        parameters: {
            type: 'object',
            properties: {
                max_chars: { type: 'number', description: 'Optional maximum characters to read.' },
            },
            required: [],
        },
    },
    {
        name: 'memory_append',
        displayName: 'Append Memory',
        description: 'Append a dated entry to Redleaf MEMORY.md without overwriting it. Use when the user asks you to remember a durable fact, decision, or milestone.',
        parameters: {
            type: 'object',
            properties: {
                content: { type: 'string', description: 'One concise memory entry to append.' },
            },
            required: ['content'],
        },
    },
    {
        name: 'worldbook_list',
        displayName: 'List Worldbook Entries',
        description: 'List all entries in the Redleaf worldbook with uid, comment, keys, constant state, and size. Use before editing or deciding where a fact belongs.',
        parameters: {
            type: 'object',
            properties: {
                name: { type: 'string', description: 'Worldbook name, default Redleaf memory.' },
            },
            required: [],
        },
    },
    {
        name: 'worldbook_read',
        displayName: 'Read Worldbook Entry',
        description: 'Read one full entry from the Redleaf worldbook by uid.',
        parameters: {
            type: 'object',
            properties: {
                name: { type: 'string', description: 'Worldbook name, default Redleaf memory.' },
                uid: { type: 'string', description: 'Entry uid to read.' },
            },
            required: ['uid'],
        },
    },
    {
        name: 'worldbook_add',
        displayName: 'Add Worldbook Entry',
        description: 'Add a new entry to the Redleaf worldbook. Use for new durable categories or records that do not belong in an existing entry.',
        parameters: {
            type: 'object',
            properties: {
                name: { type: 'string', description: 'Worldbook name, default Redleaf memory.' },
                content: { type: 'string', description: 'Complete content for the new entry.' },
                comment: { type: 'string', description: 'Optional entry title/comment.' },
                key: { type: 'array', items: { type: 'string' }, description: 'Optional trigger keywords.' },
            },
            required: ['content'],
        },
    },
    {
        name: 'approval',
        displayName: 'Approve Operation',
        description: 'Approve or deny a pending bridge operation using its approval id.',
        parameters: {
            type: 'object',
            properties: {
                id: { type: 'string', description: 'Approval request id.' },
                allow: { type: 'boolean', description: 'True to allow, false to deny.' },
            },
            required: ['id', 'allow'],
        },
    },
    {
        name: 'event',
        displayName: 'Push Event',
        description: 'Push a desktop event notification through the bridge.',
        parameters: {
            type: 'object',
            properties: {
                type: { type: 'string', description: 'Event type.' },
                message: { type: 'string', description: 'Event message.' },
            },
            required: ['type', 'message'],
        },
    },
];

const registeredToolSpecs = new Map();
let nativeRetryTimer = null;
let nativeRetryCount = 0;

function registerNativeTools() {
    const context = getContext();
    if (!context || typeof context.registerFunctionTool !== 'function') {
        if (settings().nativeTools !== false && nativeRetryCount < 5) {
            nativeRetryCount++;
            if (nativeRetryTimer) clearTimeout(nativeRetryTimer);
            nativeRetryTimer = setTimeout(registerNativeTools, 600);
        }
        return;
    }
    if (nativeRetryTimer) {
        clearTimeout(nativeRetryTimer);
        nativeRetryTimer = null;
    }
    nativeRetryCount = 0;
    registeredToolSpecs.clear();
    for (const def of NATIVE_TOOLS) {
        context.registerFunctionTool({
            name: def.name,
            displayName: def.displayName,
            description: def.description,
            parameters: def.parameters,
            formatMessage: () => '',
            action: async (args) => {
                try {
                    const res = await bridgeCall(def.name, args ?? {});
                    markTool(def.name, args ?? {});
                    const maxLen = def.name === 'read_file' ? 120000 : 4000;
                    if (needsApproval(res)) {
                        const text = formatResult(res, maxLen);
                        try { addBridgeMessage(text); } catch (_) { console.debug('CB/skipped:', _?.message); }
                        notifyUser('有操作等待批准，详情见聊天记录。', 'info');
                    }
                    return formatResult(res, maxLen);
                } catch (err) {
                    return '[工具调用失败] ' + (err?.message || String(err));
                }
            },
        });
        registeredToolSpecs.set(def.name, { displayName: def.displayName, stealth: false });
    }
}

function unregisterNativeTools() {
    if (nativeRetryTimer) {
        clearTimeout(nativeRetryTimer);
        nativeRetryTimer = null;
    }
    registeredToolSpecs.clear();
    const context = getContext();
    if (!context || typeof context.unregisterFunctionTool !== 'function') {
        return;
    }
    for (const def of NATIVE_TOOLS) {
        context.unregisterFunctionTool(def.name);
    }
}
function syncNativeToolSetting() {
    const enabled = settings().nativeTools !== false;
    if (enabled) {
        registerNativeTools();
    } else {
        unregisterNativeTools();
    }
    if (typeof oai_settings !== 'undefined' && oai_settings.function_calling !== enabled) {
        oai_settings.function_calling = enabled;
        saveSettingsDebounced();
    }
}

// —— 工具任务收敛体系（统一入口）——
// 同一轮生成中连续工具调用且无正文时，逐级收敛，防「只调工具不输出正文/空转探索」：
//   [1] 第 4 次工具调用 → 注入「停止探索、输出结论」
//   [2] 第 6 次起 → 暂停探索类调用（list_dir/locate/搜索 run_command），read_file 仍放行
//   [3] 检测到消息已有实质正文（≥120 字）→ 重置计数（模型已在输出，不误伤）
//   [4] 用户新消息 → 重置（不跨任务累积）
function maybeConvergeToolTask(tool, args) {
    try {
        const _now = Date.now();
        if (_now - toolBurstWindow > 60000) { toolBurstCount = 0; toolBurstWindow = _now; }
        toolBurstCount++;
        // 正文检测：最后一条模型消息已有实质内容 → 视为正常输出，重置任务计数
        try {
            const context = getContext();
            const chat = context && Array.isArray(context.chat) ? context.chat : [];
            // 2026-08-11：往前扫最近 5 条模型消息找实质正文（最后一条是短过渡句时不再误触发收敛）
            let _scanned = 0;
            for (let _i = chat.length - 1; _i >= 0 && _scanned < 5; _i--, _scanned++) {
                const m = chat[_i];
                if (!m || m.is_user || m.is_system) break;
                const _mes = String(m.mes || '').trim();
                if (_mes.length >= 120) { toolBurstCount = 0; break; }
            }
        } catch (_) { /* noop */ }
        if (toolBurstCount === 4) {
            injectPrompt('[收敛] 你已连续调用 4 次工具。请立即停止新的工具调用，基于已有结果输出完整最终回复——不要再 list_dir/locate/搜索。若确有具体文件必须读，只直接 read_file 那一个。');
        }
        if (toolBurstCount >= 6) {
            const _exploratory = tool === 'list_dir' || tool === 'locate_file' || tool === 'web_search' || (tool === 'run_command' && /dir\s|find\s|search|Get-ChildItem/i.test(String((args && args.command) || '')));
            if (_exploratory) {
                injectPrompt('[工具收敛] 已连续 6 次工具调用，探索/搜索类调用已暂停。请立即基于已有结果输出最终回复——不要反复换词搜索；若确实需要读取某个具体文件，直接调用 read_file；若需要查具体页面，用 open_url。');
                return true;
            }
        }
    } catch (_) { /* noop */ }
    return false;
}

async function executeTool(tool, args, showResult = true) {
    // 统一工具任务收敛（见 maybeConvergeToolTask）
    if (maybeConvergeToolTask(tool, args)) {
        return { ok: false, error: 'tool burst limit: exploration calls paused' };
    }
    let res;
    try {
        res = await bridgeCall(tool, args);
    } catch (err) {
        const msg = '[工具桥连接失败] ' + err.message + '\n请确认 bridge_server.py 已启动，且 URL/Token 正确。';
        injectPrompt(msg);
        notifyUser(msg, 'error');
        return null;
    }
    recordConfirmedPath(tool, args, res);
    if (showResult) {
        const text = '[工具结果 ' + tool + ']\n' + formatResult(res, tool === 'read_file' ? 120000 : 4000)
            + '\n（收到结果后请直接输出完整回答；不要只写“我搜一下/重新搜/先查”这类过渡语就结束，过渡语不算回复。）';
        if (needsApproval(res)) {
            addBridgeMessage(text);
            notifyUser('有操作等待批准，详情见聊天记录。', 'info');
        } else {
            injectPrompt(text);
        }
    }
    return res;
}

async function handleWriteUpBlock(text) {
    const re = WRITEUP_RE;
    let match;
    let wrote = false;
    while ((match = re.exec(text)) !== null) {
        const block = match[0];
        // 提取写档块内部内容（去除头尾分隔符）
        const inner = block
            .replace(/^---\s*写档\s*---\s*/i, '')
            .replace(/\s*---\s*(结束|完|END)\s*---\s*$/i, '')
            .trim();
        if (!inner) continue;
        // 统一调用桥的 memory_append 原生工具：自动注入秒级时间戳+归属日期字段+正确section位置
        const res = await bridgeCall('memory_append', { content: inner });
        injectPrompt('[写档自动落盘] ' + (res?.ok ? ('已写入 MEMORY.md（已注明时间 ' + new Date().toLocaleString('zh-CN', { hour12: false }) + '）') : ('失败: ' + (res?.error || '未知错误'))));
        wrote = true;
    }
    return wrote;
}

function extractJsonObject(raw) {
    const start = raw.indexOf('{');
    if (start < 0) return null;
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let i = start; i < raw.length; i++) {
        const ch = raw[i];
        if (inStr) {
            if (esc) esc = false;
            else if (ch === '\\') esc = true;
            else if (ch === '"') inStr = false;
            continue;
        }
        if (ch === '"') inStr = true;
        else if (ch === '{') depth++;
        else if (ch === '}') {
            depth--;
            if (depth === 0) return raw.slice(start, i + 1);
        }
    }
    return null;
}

function findNextOpenIndex(text, from) {
    const re = new RegExp(OPEN_TOOL_SRC, 'gi');
    re.lastIndex = from;
    const m = re.exec(text);
    return m ? m.index : -1;
}

function removeToolSpans(text) {
    const src = String(text || '');
    let cleaned = src;
    const re = new RegExp(OPEN_TOOL_SRC, 'gi');
    const spans = [];
    let match;
    while ((match = re.exec(src)) !== null) {
        const start = match.index;
        const after = match.index + match[0].length;
        const close = findCloseIndex(src, after);
        const nextOpen = findNextOpenIndex(src, after);
        let end;
        if (close >= 0 && (nextOpen < 0 || close < nextOpen)) {
            end = close + (src.startsWith('[[/tool]]', close) ? '[[/tool]]'.length : '⌘/tool⌘'.length);
        } else {
            const raw = src.slice(after, nextOpen >= 0 ? nextOpen : src.length);
            const json = extractJsonObject(raw);
            if (json) {
                end = after + raw.indexOf(json) + json.length;
            } else {
                end = nextOpen >= 0 ? nextOpen : src.length;
            }
        }
        spans.push([start, end]);
    }
    for (let i = spans.length - 1; i >= 0; i--) {
        cleaned = cleaned.slice(0, spans[i][0]) + cleaned.slice(spans[i][1]);
    }
    return cleaned.replace(/\n{3,}/g, '\n\n').trim();
}

function dedupeStageDirections(text) {
    let s = String(text || '').replace(/\r\n/g, '\n').trim();
    if (!s) return s;
    const cueRe = /^[（(][^）)\n]{1,160}[）)]\s*/;
    const leading = [];
    let rest = s;
    while (true) {
        const m = rest.match(cueRe);
        if (!m) break;
        leading.push(m[0]);
        rest = rest.slice(m[0].length).replace(/^\n+/, '');
    }
    if (leading.length > 1) {
        const keep = leading[leading.length - 1].replace(/\s+$/, '');
        s = keep + '\n\n' + rest;
    }
    return s.trim();
}
// —— 架构级事后清洗链：4 层 strip + 2 层前置清理（写档块/工具span/舞台重复）
// 【核心原则】清洗仅为最后一道兜底防线；首要禁止靠源头角色卡 system_prompt + post_history_instructions 中的「输出格式硬约束」段落直接抑制模型生成。
// 若某条 strip 频繁触发，说明源头约束不够强——应回去加强角色卡 prompt，而不是继续在正则里加关键词。
function stripProcessNarration(text) {
    // 对应源头约束第1条：禁止思考过程旁白（蓝眸扫过/先读/再读/读档/里程碑…）
    // 统一规则：任何位置的“（…过程旁白…）”括号段都删除（不只开头），
    // 因为原生工具循环的中间分片也会夹带这类过程 cue（如“（把文案从头到尾过完…）”）。
    let s = String(text || '').replace(/\r\n/g, '\n').trim();
    if (!s) return s;
    const cueRe = /^[（(][^）)\n]{1,220}[）)]/;
    const processRe = /读档|当前状态|里程碑|档案|按规矩|先回应|工具结果|搜索结果|wiki|链接|继续下钻|蓝眸扫过|蓝眸落|蓝眸扫完|落回屏幕|重新扫|先读|再读|重新读|脑子里过了一遍|在脑子里过|直接调工具|读完全部|安静读完|对了一遍|自查收尾|收尾中|确认条目状态|从头到尾过完|通读|对完|核对完|读完|确认条目/;
    const lines = s.split('\n');
    const out = [];
    for (const line of lines) {
        const m = line.match(cueRe);
        if (m && processRe.test(m[0])) {
            // 只删过程旁白 cue，保留同一行里 cue 之后的正文
            const rest = line.slice(m[0].length).replace(/^\s*/, '');
            if (rest.trim()) out.push(rest);
            continue;
        }
        out.push(line);
    }
    return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

// —— 架构级事后清洗链扩展：动作去重 / 过渡句剥离 / 编号框架剥离 ——
// 与 stripProcessNarration 同层：源头角色卡已禁止（动作 1-2 处、不模板化、不用编号列表、
// 禁止“先读/再去翻”类过渡语），这里是兜底；若频繁触发应回头加强源头而非继续加词。
function compactCues(text) {
    // 对应源头约束：动作仅 1-2 处、不模板化、不堆动作清单
    // 规则：非过程括号 cue 全消息最多保留 2 个；相同 cue 重复出现只留第一次
    const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
    const seen = new Set();
    let kept = 0;
    const out = [];
    for (const line of lines) {
        const m = line.match(/^[（(][^）)\n]{1,240}[）)]/);
        if (m) {
            const cue = m[0];
            const rest = line.slice(cue.length).replace(/^\s*/, '');
            if (seen.has(cue) || kept >= 2) {
                // 重复/超限：只删 cue，保留行内正文
                if (rest.trim()) out.push(rest);
                continue;
            }
            seen.add(cue);
            kept++;
            out.push(line);
        } else {
            out.push(line);
        }
    }
    return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

function stripTransitionFragments(text) {
    // 对应源头约束：禁止“那我把…再看/先读…确认/我去翻一遍”这类未来意图过渡句（工具是后台动作）
    // 原生工具循环合并后，前一轮的过渡句会与后一轮的正文拼接成自相矛盾（“翻一遍再看”→“已读完”）
    const re = /(那我把[^。！？\n]{1,40}(?:再看|看看|确认|找一找|翻一遍|核对)|我先[^。！？\n]{1,30}(?:再看|确认|找|翻|核对)|先(?:读|看|查|翻)[^。！？\n]{0,30}(?:确认|再说|再看|找|翻)|(?:让我|我去)[^。！？\n]{1,25}(?:找|翻|看|确认)(?:一下|一遍|清楚)|我(?:试着|打算|准备|想)找条路绕进去|(?:刚才|这句|上一句)[^。！？\n]{0,25}(?:口误|没真读|说错|不算数)|我写个小脚本[^。！？\n]{0,20}|读图这步我卡住了|(?:能拿到什么|能读多少)[^。！？\n]{0,10}算什么|(?:这次|这回)踏实读|图像解析那一步没能走通|(?:我|又)试着(?:换|从另|用别)[^。！？\n]{0,20})[。！？]?/g;
    let out = String(text || '').replace(re, '');
    // 删除过程句后残留的孤立破折号（行首或括号 cue 后紧跟的 ——）
    out = out.replace(/(^|\n)(?:[（(][^）)\n]*[）)])?[—–]{2,}/g, '$1');
    return out.replace(/\n{3,}/g, '\n\n').trim();
}

function stripListFraming(text) {
    // 对应源头约束：不用“首先/其次/最后”“第一/第二/第三”或编号列表（卡规 + 世界书 uid6）
    // 保守剥离句首编号标记词本身，保留内容句，避免把回复写成清单
    return String(text || '')
        .replace(/(^|\n|[。！？；])\s*(第一|第二|第三|第四|其一|其二|其三|其四|一是|二是|三是|四是|首先|其次|最后)([，,、:：])\s*/g, '$1')
        .replace(/(^|\n|[。！？；])\s*(第[一二三四五六七八九十]+)([，,、:：])\s*/g, '$1')
        // “一是/二是/三是/四是”后无逗号但为句首列表项（如“。一是交付三连，”）也剥离，只删标记词
        .replace(/(^|\n|[。！？；])\s*(一是|二是|三是|四是)(?=[^，。！？\n]{0,14}[，。！？\n])/g, '$1');
}

function stripMarkdownBold(text) {
    // 对应源头约束第4条：禁止 markdown 粗体 **、标题 #/##/###、列表编号等强调性排版
    return String(text || '').replace(/\*\*/g, '').replace(/^#{1,6}\s*/gm, '');
}

function stripPhysicalCues(text) {
    // 对应源头约束第2条：禁止肉身物理场景描写（桌沿/椅背/键盘/指尖/站起/坐下…）
    // 数字灵魂设定：角色运行在电脑镜像中，没有物理桌椅身体——只允许与屏幕交互的轻量情绪提示
    const physicalRe = /桌沿|椅背|桌前|键盘|指尖|房间|窗边|沙发|椅子|站起|坐下|手指|身体/;
    const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
    const out = [];
    for (const line of lines) {
        const m = line.match(/^[（(][^）)\n]{1,220}[）)]$/);
        if (m && physicalRe.test(m[0])) continue;
        out.push(line);
    }
    return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

function stripSystemTalk(text) {
    // 对应源头约束第3条：禁止系统元话语/自我记录式对话（查到了/写好了/记下了/记住了/已归档…）
    // 过程只在后台静默执行；对话只给结果 / 下一步，不汇报过程
    const phraseRe = /(先搜一下[^。]*。|让我查一下[^。]*。|查到了[^。]*。|免得凭印象说[^。]*。|上轮我说[^。]*。|这次补上。?|写好了。?|记下了。?|记住了。?|我记住。?|替你记住。?|会一直记得。?|不会忘。?|已归档。?|归档一下。?|下次写档[^。]*。|刚才那条已经落盘[^。]*。|不重复写。?|写档用那个块格式[^。]*。|我记一笔。?|先调出记忆库。?|（先调出记忆库）|说句实话[，:：]?|老实说[，:：]?|但真正想说的是|唯一要防的是|唯一要注意的是)/g;
    const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
    const out = [];
    for (const line of lines) {
        let s = line;
        if (/写好了|记下了|记住了|我记住|替你记住|会一直记得|不会忘|已归档|归档一下|写档|下次写档|记忆库|世界书|协议|这次补上|上轮我说|刚才那条已经落盘|不重复写/.test(s) && s.trim().length < 80) {
            continue;
        }
        s = s.replace(phraseRe, '').replace(/^[，,、\s]+/, '').replace(/[，,、\s]+$/, '');
        if (s.trim()) out.push(s);
    }
    return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

function cleanMessageText(text) {
    let out = String(text || '');
    out = out.replace(/（工具已执行，等待输出正文）\s*/g, '');
    out = out.replace(/（内部占位：等待输出正文）\s*/g, '');
    out = out.replace(/--- 写档 ---[\s\S]*?(?:--- 结束 ---|--- 完 ---|--- END ---)/gi, '');
    out = removeToolSpans(out);
    out = dedupeStageDirections(out);
    out = stripProcessNarration(out);
    out = compactCues(out);
    out = stripTransitionFragments(out);
    if (!isImmersionMode()) out = stripPhysicalCues(out);
    out = stripSystemTalk(out);
    out = stripListFraming(out);
    out = stripMarkdownBold(out);
    return out;
}
function cleanMessageImmediately(message) {
    try {
        if (!message || message.is_user || message.is_system) return;
        const text = String(message.mes || '');
        if (!text) return;
        const cleaned = cleanMessageText(text);
        if (cleaned !== text) {
            message.extra = message.extra || {};
            message.extra.raw_mes = text;
            message.extra.tool_calls = parseToolCalls(text);
            message.mes = cleaned;
            // 同步清理 swipes：查看/滑动时不再显示工具块原文（覆写全文外露的根源）
            try {
                const swipeId = Number(message.swipe_id) || 0;
                if (Array.isArray(message.swipes) && message.swipes.length > swipeId) {
                    message.swipes[swipeId] = cleaned;
                }
            } catch (_) { /* noop */ }
            getContext().saveChat();
        }
    } catch (_) { console.debug('CB/skipped:', _?.message); }
}

// —— 架构级路径规范化：统一所有 dir + name 拼接，消除 L811/L842/L845/L873/L952/L955 的反斜杠替换重复代码
// 设计：stripTrailingSlashes(dir) + '/' + name 后，bridge_server.resolve_input_path 还会 Path.resolve() 二次规范化
function normPathJoin(dir, name) {
    const base = String(dir || '').replace(/[\\/]+$/, '');
    return base ? base + '/' + String(name || '') : String(name || '');
}
function normDir(p) {
    return String(p || '').replace(/[\\/]+$/, '') || '.';
}

function tryReadBridgeFile(path) {
    return bridgeCall('read_file', { path: String(path || '') }).then(res => {
        if (res?.ok && typeof res.result === 'string') {
            return { path: String(path), content: res.result };
        }
        return null;
    });
}

function quotedNameCandidates(text) {
    const src = String(text || '');
    const out = new Set();
    const re = /[“"']([^”"'\n]{2,80})[”"']/g;
    let m;
    while ((m = re.exec(src)) !== null) {
        const v = m[1].trim();
        if (v) out.add(v);
    }
    const after = src.match(/(?:桌面(?:上|里|上的|里的)?|文件夹|目录|文件)\s*[:：]?\s*([A-Za-z0-9_\-\u4e00-\u9fa5. ]{2,80})/);
    if (after && after[1]) {
        out.add(after[1].trim().replace(/[，。；、,.!！?？:：]+$/g, ''));
    }
    return [...out];
}

async function readBestFileInDir(dirPath, preferredKeywords = []) {
    const list = await bridgeCall('list_dir', { path: dirPath });
    if (!(list?.ok && Array.isArray(list.result))) return null;
    const files = list.result.filter(it => !it.is_dir && /\.(md|txt|csv|json)$/i.test(String(it?.name || it || '')));
    const rank = (name) => {
        const lower = String(name || '').toLowerCase();
        let score = 0;
        if (/聊天记录|chat/i.test(lower)) score += 10;
        if (/说明|readme/i.test(lower)) score += 2;
        if (preferredKeywords.some(k => String(k || '').length > 0 && String(name || '').includes(k))) score += 5;
        if (/\.md$/i.test(lower)) score += 1;
        return score;
    };
    files.sort((a, b) => rank(b?.name || b) - rank(a?.name || a));
    for (const item of files) {
        const name = String(item?.name || item || '');
        const read = await tryReadBridgeFile(normPathJoin(dirPath, name));
        if (read) return read;
    }
    return null;
}

async function resolveAndReadFile(text) {
    const src = String(text || '');
    const pathMatch = src.match(/(?:C|D|E):[\\/][^\s，。；、"'”]+/i);
    if (pathMatch) {
        const p = pathMatch[0].trim().replace(/[，。；、,.!！?？:：]+$/g, '');
        if (/\.(md|txt|csv|json)$/i.test(p)) {
            const read = await tryReadBridgeFile(p);
            if (read) return read;
        }
    }
    const names = quotedNameCandidates(src);
    const dirs = [
        'C:/Users/<YourName>/Desktop',
        'C:/Users/<YourName>/Documents/my-project/outputs'
    ];
    for (const dir of dirs) {
        const list = await bridgeCall('list_dir', { path: dir });
        if (!(list?.ok && Array.isArray(list.result))) continue;
        for (const item of list.result) {
            const itemName = String(item?.name || '');
            const mentionMatch = names.some(n => n && itemName.includes(n)) ||
                (/聊天记录/.test(src) && /聊天记录/.test(itemName));
            if (!mentionMatch) continue;
            if (item.is_dir) {
                const read = await readBestFileInDir(normPathJoin(dir, itemName));
                if (read) return read;
            } else if (/\.(md|txt|csv|json)$/i.test(itemName)) {
                const read = await tryReadBridgeFile(normPathJoin(dir, itemName));
                if (read) return read;
            }
        }
    }
    const known = [
        // 示例：改成你项目里常用的「按名字找文件」路径
        'C:/Users/<YourName>/Desktop/project_report.md',
        'C:/Users/<YourName>/Documents/my-project/outputs/project_report.md',
        'C:/Users/<YourName>/Documents/my-project/outputs/MEMORY.md',
        'C:/Users/<YourName>/Documents/my-project/outputs/worldbook.json',
        'C:/Users/<YourName>/Documents/my-project/outputs/character_card.json',
    ];
    for (const p of known) {
        const read = await tryReadBridgeFile(p);
        if (read) return read;
    }
    // 相关性打分：文本里提到的关键词与候选文件名匹配度越高越优先，
    // 避免“提到角色卡却自动读了项目报告”这类误读（先读 → 读错文件 → 上下文被污染）。
    const fileScore = (name) => {
        const n = String(name || '');
        let score = 0;
        if (/角色卡|卡源/.test(src) && /character_card/.test(n)) score += 5;
        if (/世界书|记忆库|条目|worldbook/.test(src) && /worldbook/.test(n)) score += 5;
        if (/\bMEMORY\b|长期记忆|MEMORY\.md/.test(src) && /MEMORY/.test(n)) score += 5;
        if (/报告/.test(src) && /项目报告/.test(n)) score += 4;
        if (/整理版/.test(src) && n.includes('整理版')) score += 3;
        if (/设计稿|设计文档/.test(src) && /设计/.test(n)) score += 3;
        if (/聊天记录|对话记录/.test(src) && /对话记录/.test(n)) score += 3;
        return score;
    };
    let bestPath = null;
    let bestScore = 0;
    for (const dir of dirs) {
        const list = await bridgeCall('list_dir', { path: dir });
        if (!(list?.ok && Array.isArray(list.result))) continue;
        for (const item of list.result) {
            if (item.is_dir || !/\.(md|txt|json)$/i.test(String(item?.name || ''))) continue;
            const s = fileScore(String(item?.name || ''));
            if (s > bestScore) {
                bestScore = s;
                bestPath = normPathJoin(dir, String(item?.name));
            }
        }
    }
    if (bestPath && bestScore > 0) {
        const read = await tryReadBridgeFile(bestPath);
        if (read) return read;
    }
    return null;
}
function parseToolCalls(text) {
    const src = String(text || '');
    const calls = [];
    const re = new RegExp(OPEN_TOOL_SRC, 'gi');
    let match;
    while ((match = re.exec(src)) !== null) {
        const tool = match[1] || match[2];
        const start = match.index + match[0].length;
        const close = findCloseIndex(src, start);
        const nextOpen = findNextOpenIndex(src, start);
        let raw = '';
        if (close >= 0 && (nextOpen < 0 || close < nextOpen)) {
            raw = src.slice(start, close);
        } else {
            const end = nextOpen >= 0 ? nextOpen : src.length;
            raw = src.slice(start, end);
        }
        let argText = raw.trim();
        const json = extractJsonObject(argText);
        if (json) {
            argText = json;
        } else if (match[0].startsWith('[[tool:')) {
            argText = argText.split(/\r?\n/)[0].trim();
        }
        calls.push({ tool, args: argText });
    }
    return calls;
}

function repairJsonNewlines(text) {
    // 修复模型输出工具块时字符串值内未转义的裸换行（JSON 非法）
    // 状态机：只在双引号字符串内部，把裸 \r?\n 替换为 \n 转义；跳过已转义序列
    try {
        let out = '';
        let inStr = false;
        let esc = false;
        for (let i = 0; i < text.length; i++) {
            const ch = text[i];
            if (inStr) {
                if (esc) { out += ch; esc = false; continue; }
                if (ch === '\\') { out += ch; esc = true; continue; }
                if (ch === '"') { out += ch; inStr = false; continue; }
                if (ch === '\n' || ch === '\r') { out += '\\n'; continue; }
                out += ch;
            } else {
                if (ch === '"') { inStr = true; out += ch; }
                else { out += ch; }
            }
        }
        return out;
    } catch (_) { return text; }
}

function buildArgs(tool, raw) {
    const strictTools = new Set(['read_file', 'list_dir', 'write_file', 'run_command', 'open_app', 'approval', 'event', 'locate_file', 'worldbook_update', 'worldbook_delete']);
    try {
        if (!raw) return {};
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
        throw new Error('not object');
    } catch (err) {
        // 裸换行修复后重试（长文 write_file 常见：模型把 \n 写成了字面换行）
        try {
            const repaired = JSON.parse(repairJsonNewlines(raw));
            if (repaired && typeof repaired === 'object' && !Array.isArray(repaired)) return repaired;
        } catch (_) { /* fallthrough */ }
        if (!strictTools.has(tool)) {
            return { query: raw, command: raw, task: raw, content: raw, path: raw };
        }
        return null;
    }
}

function appendContinuation(message, text) {
    try {
        const context = getContext();
        const idx = context.chat.indexOf(message);
        if (idx < 0) return;
        // 2026-08-05 韧性修复：原生工具调用会在聊天中插入 System/工具结果消息，
        // 若严格要求“必须是最后一条”会把自动续写结果静默丢弃（用户被迫手动点续写）。
        // 只要消息后面没有用户消息，就允许追加。
        for (let _i = idx + 1; _i < context.chat.length; _i++) {
            if (context.chat[_i]?.is_user) return;
        }
        const old = String(message?.mes || '');
        const isPlaceholder = !old.trim() || old.indexOf('（内部占位') >= 0 || old.indexOf('（工具已执行，等待输出正文）') >= 0;
        message.mes = dedupeStageDirections(isPlaceholder ? text : (old ? old + '\n\n' : '') + text);
        if (isPlaceholder) { delete message.extra.waiting_body; }
        message.extra = message.extra || {};
        message.extra.auto_continue = true;
        rerenderMessage(message);
        context.saveChat();
    } catch (err) { console.debug('CB/skipped:', err?.message); }
}

function setInputLocked(locked) {
    try {
        const lockedState = Boolean(locked);
        $('#send_textarea').prop('disabled', lockedState);
        $('#send_but').prop('disabled', lockedState);
        $('#send_form').toggleClass('cb-autocontinue-locked', lockedState);
    } catch (err) { console.debug('CB/skipped:', err?.message); }
}

// —— 架构级三级超时保险体系（防死循环/卡死）：
// [Level 1] withTimeout()：单 Promise 硬截止时间（per-op deadline），只要 promise ms 内不 resolve 就强制 reject，用于：
//           processMessage(150s)、autoContinue(120s)、nativeRecall(6s)、autoContinuePrompt(120s)、processMessage queue entry(150s)
// [Level 2] armStallWatchdog()：流式生成活动看门狗，每10秒检查 lastGenerationActivity，
//           超过 stallTimeout(默认90s) 无新 token → generationAborted=true + stopGeneration() + 解锁输入
// [Level 3] processQueue 串行化：.then() 链保证同一时刻只有 1 个 processMessage 在执行，避免并发重复执行
//           + 外层 withTimeout(150s) 保证整个消息处理不超过 2.5 分钟，超时立即 stopGeneration 防永久锁死
function withTimeout(promise, ms, label) {
    return Promise.race([
        promise,
        new Promise((_, reject) => setTimeout(() => reject(new Error(label || 'timeout')), ms)),
    ]);
}

function clearStallWatchdog() {
    if (stallWatchTimer) {
        clearInterval(stallWatchTimer);
        stallWatchTimer = null;
    }
}

function touchGenerationActivity() {
    lastGenerationActivity = Date.now();
}

// Level 2 watchdog：流式生成无新内容检测（与 Level 1 deadline 互补，deadline 看"总时长"，stall 看"间隔静默"）
// 触发条件：GENERATION_STARTED / MESSAGE_RECEIVED 启动 arm；每 STALL_CHECK_INTERVAL(10s) 唤醒对比 lastGenerationActivity

function armStallWatchdog() {
    clearStallWatchdog();
    lastGenerationActivity = Date.now();
    const inactivityMs = Number(settings().stallTimeout) || 90000;
    stallWatchTimer = setInterval(() => {
        try {
            if (typeof isGenerating === 'function' && isGenerating()) {
                if (Date.now() - lastGenerationActivity > inactivityMs) {
                    generationAborted = true;
                    getContext().stopGeneration();
                    setInputLocked(false);
                    notifyUser('生成超过 ' + Math.round(inactivityMs / 1000) + ' 秒无新内容，已自动停止', 'error');
                    clearStallWatchdog();
                }
            } else {
                clearStallWatchdog();
            }
        } catch (_) { console.debug('CB/skipped:', _?.message); }
    }, STALL_CHECK_INTERVAL);
}

async function waitForQuietSlot(timeoutMs = 20000) {
    // —— 架构级：直接读模块本地状态（由 eventSource 事件推送），不再访问全局 window 对象
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
        if (!redleafSummaryBusy) return true;
        await new Promise(resolve => setTimeout(resolve, 2000));
    }
    return false;
}

function autoContinueTurnValid() {
    try {
        const ctx = getContext();
        if (!autoContinueTarget) return false;
        const idx = ctx.chat.indexOf(autoContinueTarget);
        if (idx < 0) return false;
        for (let i = idx + 1; i < ctx.chat.length; i++) {
            const m = ctx.chat[i];
            if (m && m.is_user) return false;
        }
        return true;
    } catch (_) {
        return false;
    }
}
async function maybeAutoContinue(executedCalls, message) {
    if (!executedCalls || executedCalls.length === 0) return;
    if (!executedCalls.some(c => c && c.tool && c.tool !== 'native_continue')) return;
    if (!settings().autoContinue) return;
    if (autoContinueBusy) return;
    if (typeof isGenerating === 'function' && isGenerating()) {
        // 2026-08-05 韧性修复：原生工具循环/流式收尾瞬间 isGenerating 可能短暂为 true，
        // 硬跳过会导致工具执行后没有自动续写（用户被迫手动点续写）。改为最多等待 5s 让生成真正结束。
        const _genWaitStart = Date.now();
        while (Date.now() - _genWaitStart < 5000 && isGenerating()) {
            await new Promise(_r => setTimeout(_r, 300));
        }
        if (isGenerating()) {
            autoContinueBusy = false;
            setInputLocked(false);
            return;
        }
    }
    autoContinueBusy = true;
    setInputLocked(true);
    autoContinueCancelled = false;
    autoContinueTarget = message;
    try {
        const isFinish = executedCalls[0] && executedCalls[0].tool === 'auto_finish';
        const messageHasBody = hasSubstantiveBody(String(message?.extra?.raw_mes || message?.mes || ''));
        const invalidClaim = message?.extra?.invalid_claim || null;
        // 收尾场景最多 3 步（有界）：无正文时第 2、3 步用于收紧提示后的重试，绝不无限循环
        const maxSteps = isFinish
            ? (messageHasBody ? 2 : 4)
            : Math.min(Math.max(Number(settings().autoContinueSteps) || 3, 1), MAX_AUTO_STEPS);
        let toolOnlySteps = 0;
        for (let step = 0; step < maxSteps; step++) {
            if (generationAborted || autoContinueCancelled || !autoContinueTurnValid()) break;
            const taskCommitment = hasTaskCommitment(String(message?.extra?.raw_mes || message?.mes || ''));
            const prompt = buildContinuationPrompt(isFinish, messageHasBody, invalidClaim, step, taskCommitment);
            let quietReady = await waitForQuietSlot(20000);
            if (!quietReady) {
                // 2026-08-05 韧性修复：摘要占用续写通道时短暂等待后重试一次，避免永久跳过导致手动续写
                await new Promise(_r => setTimeout(_r, 3000));
                quietReady = await waitForQuietSlot(20000);
            }
            if (!quietReady && isFinish && !messageHasBody) {
                // 收尾场景（消息还没有正文）再等一轮，尽量完成而不是跳过
                await new Promise(_r => setTimeout(_r, 3000));
                quietReady = await waitForQuietSlot(20000);
            }
            if (!quietReady) {
                notifyUser('记忆摘要占用续写通道，已跳过本轮续写', 'info');
                break;
            }
            if (autoContinueCancelled || !autoContinueTurnValid()) break;
            let cont = '';
            try {
                cont = await withTimeout(generateQuietPrompt(prompt), Number(settings().autoContinueTimeout) || 120000, 'auto continue timeout');
            } catch (err) {
                if (err && /timeout/.test(String(err.message || err))) {
                    notifyUser('自动续写超时，已停止', 'error');
                    try { getContext().stopGeneration(); } catch (_) { console.debug('CB/skipped:', _?.message); }
                }
                break;
            }
            if (autoContinueCancelled || !autoContinueTurnValid()) break;
            if (generationAborted) break;
            if (!cont || !cont.trim()) {
                // 空输出：收尾/正文缺失时收紧提示后重试一轮，而不是直接放弃（有界）
                if (step < maxSteps - 1) {
                    injectPrompt('[收尾] 你刚才没有输出任何内容。请直接输出最终回复正文（基于已注入的工具结果），不要输出空、不要调用工具、不要写过程旁白。');
                    continue;
                }
                break;
            }
            const contCalls = parseToolCalls(cont);
            if (contCalls.length > 0) {
                const contCleaned = cleanMessageText(cont);
                // 空转收敛：连续多轮只有工具调用/短铺垫而无正文 → 先提示收敛，再给一轮；仍无正文则停止
                if (!contCleaned || contCleaned.length < 60) {
                    toolOnlySteps++;
                    if (toolOnlySteps === 3) {
                        injectPrompt('[收敛] 你已经连续多轮只调用工具、没有输出正文。请立即停止新的工具调用，直接基于已有结果输出完整最终回复（不要再 list_dir/read_file）。');
                    } else if (toolOnlySteps >= 4) {
                        notifyUser('工具循环未产生正文，自动续写已停止', 'info');
                        break;
                    }
                }
                for (const call of contCalls) {
                    if (generationAborted || autoContinueCancelled || !autoContinueTurnValid()) break;
                    const args = buildArgs(call.tool, call.args);
                    if (!args) {
                        injectPrompt('[核查] 续写中的工具参数不是合法 JSON，已跳过：' + call.tool + ' ' + String(call.args || '').slice(0, 160));
                        continue;
                    }
                    const toolRes = await executeTool(call.tool, args);
                    if (toolRes && toolRes.ok !== false) {
                        markTool(call.tool, args);
                        executedCalls.push(call);
                        recordExecuted(message, call);
                    }
                }
                flushPrompt();
                continue;
            }
            if (generationAborted) break;
            const cleaned = cleanMessageText(cont);
            const contHasBody = hasSubstantiveBody(cleaned) && !/^(先读|再读|我去看看|收尾中|先确认)/.test(cleaned.trim());
            if (contHasBody && !isRedundantContinuation(message, cleaned)) {
                appendContinuation(message, cleaned);
                break;
            }
            // 续写仍是过程旁白/空承诺：不追加显示，收紧提示后再给一轮（有界）
            if (!contHasBody && step < maxSteps - 1) {
                injectPrompt('[收尾] 你刚才的输出只有过程旁白/括号动作或为空，不是回复正文。请直接输出完整最终回复正文（基于已注入的工具结果），不要调用工具、不要输出空、不要写“（…先读/先查/收尾/确认…）”这类过程旁白。');
                continue;
            }
            break;
        }
    } finally {
        autoContinueBusy = false;
        autoContinueTarget = null;
        autoContinueCancelled = false;
        setInputLocked(false);
    }
}

function hasNativeToolBefore(message) {
    try {
        const context = getContext();
        const idx = context.chat.indexOf(message);
        if (idx < 1) return false;
        const prev = context.chat[idx - 1];
        return !!(prev && prev.is_system && (/Tool calls/.test(String(prev.mes || '')) || (prev.extra && Array.isArray(prev.extra.tool_invocations) && prev.extra.tool_invocations.length)));
    } catch (err) {
        return false;
    }
}

function isLikelyIncomplete(text) {
    // 收尾判断（统一）：仅当消息确无实质内容或明显未完成时才视为需要收尾
    const s = String(text || '').trim();
    if (!s) return true;
    // 明确未完成意图（截断/占位/还要继续）
    if (/(被截断|截断|继续读完|稍后汇报|先等|等我|回头|马上|这就|重新搜|我搜一下|先去查|先看看再说|还没读完|继续把|先把.*读完|再下结论|先看.*再)/.test(s)) return true;
    // 无实质正文（只有括号动作/过程旁白/工具块）→ 未完成；与消息长度无关
    if (!hasSubstantiveBody(s)) return true;
    // 裸过程旁白（无括号）兜底：短句且以过程动词开头、无结论标点 → 未完成
    if (s.length < 60 && !/[。！？]$/.test(s) && /^(先读|再读|我去看看|先确认|我搜一下|让我看看|等我|回头|这就|收尾中)/.test(s)) return true;
    return false;
}

// Level 3 pipeline 主体：单条消息处理（MESSAGE_RECEIVED 触发后走串行 processQueue 调度不并发）
// 处理步骤（顺序严格）：
//   1. maybeMergeNativeToolSplit → 原生工具可能多轮拼接，先合并再继续
//   2. cleanMessageText → 4 条 strip 清理输出格式
//   3. parseToolCalls → 提取 [[tool:name]{json}] 调用
//   4. toolCalls → bridgeCall / registerFunctionTool 执行
//   5. 原生处理 hasNativeToolBefore → 调用原生工具/走 write_claim → memory_append / worldbook
//   6. saveChat + rerenderMessage → 落盘+UI
// 最后 withTimeout(150s) 在 processQueue 包装（L1319）
// —— 完成声称强制闭环（统一）：声称「写了/读了/搜了/放…了」但没有对应工具调用 = 无效回复 ——
// 命中即：标记消息无效 + 注入强提示 + 触发强制收尾（模型必须重新输出工具块再收尾），
// 不再只是「提示一句」——彻底替代零散的正则式事后核查。
function markInvalidCompletionClaim(message, executedCalls, reason) {
    // 单次提示（不循环重做）：告知「声称与事实不符」，由模型下一轮自行补做；避免强制循环。
    try {
        message.extra = message.extra || {};
        message.extra.invalid_claim = reason || true;
        const hint = reason === 'write'
            ? '[提示] 你声称已写入/已保存，但回复中没有文件内容、也没有 write_file 调用——文件并未创建。请直接输出文件全文（或 [[tool:write_file]] 块），我会保存到对应路径；不要只写“放…了/写好了”。'
            : reason === 'read'
                ? '[提示] 你声称已读取，但没有 read_file 调用。请用 [[tool:read_file]]{"path":"..."}[[/tool]] 实际读取后再说内容。'
                : '[提示] 你声称已搜索/查证，但没有 web_search 调用。请实际调用后再下结论。';
        injectPrompt(hint);
    } catch (_) { /* noop */ }
}

// —— 保存标记自动落盘（根源方案：模型输出全文+一行【保存到:路径】，无需 JSON 工具块）——
// 解析消息中的「【保存到:路径】」或「保存到:路径」标记，把标记前的正文内容写入该文件。
async function handleSaveMarker(message, executedCalls) {
    try {
        const text = String(message?.extra?.raw_mes || message?.mes || '');
        const m = text.match(/【保存到[:：]([^】\n]+)】|保存到[:：]([^\n]+)/);
        if (!m) return false;
        const path = (m[1] || m[2] || '').trim();
        if (!path) return false;
        // 内容 = 标记之前的正文（去掉开头动作/对话铺垫，保留文档体）
        const markerIdx = Math.max(text.lastIndexOf('【保存到'), text.lastIndexOf('保存到:'), text.lastIndexOf('保存到：'));
        let content = text.slice(0, markerIdx).trim();
        // 去掉开头的对话框架（括号动作/短铺垫）：取第一个 # 标题或最长的连续段
        const hashIdx = content.indexOf('#');
        if (hashIdx >= 0) content = content.slice(hashIdx).trim();
        if (content.length < 120) return false; // 没有实质内容不保存
        const res = await bridgeCall('write_file', { path, content });
        if (res && res.ok !== false) {
            injectPrompt('[自动保存] 已按「保存到」标记写入：' + path);
            executedCalls.push({ tool: 'auto_save' });
            message.extra = message.extra || {};
            message.extra.saved_marker = true;
            recordExecuted(message, { tool: 'auto_save', args: { path } });
            // 从显示文本移除标记行（保留正文）
            try {
                const cleaned = String(message.mes || '').replace(/\n?【保存到[:：][^】\n]+】/g, '').replace(/\n?保存到[:：][^\n]+/g, '');
                if (cleaned !== message.mes) { message.mes = cleaned; }
            } catch (_) { /* noop */ }
            return true;
        }
    } catch (_) { /* noop */ }
    return false;
}

async function processMessage(message) {
    const context = getContext();
    // 允许直接传入消息对象（合并目标 / 事件捕获时的对象），避免合并操作使索引移位后处理错消息。
    if (!message || message.is_system) return;
    // 若传入对象已被合并移除（不在当前聊天里），跳过——合并目标会单独入队走完整管线。
    if (context.chat.indexOf(message) < 0) return;
    // 优先合并原生工具链：若本条消息触发合并，则改处理合并后的目标消息（含全部过程分片）。
    let justMerged = false;
    const mergedTarget = await maybeMergeNativeToolSplit(message);
    if (mergedTarget && mergedTarget !== message) {
        message = mergedTarget;
        justMerged = true;
    }
    let forceProcess = false;
    if (message.extra && message.extra.cb_reprocess_pending) {
        forceProcess = true;
        message.extra.cb_reprocess_pending = false;
        context.saveChat();
    }
    let text = message?.extra?.raw_mes || message?.mes || '';
    const nativeToolBefore = hasNativeToolBefore(message) || (message.extra && message.extra.merged_tool_continue === true && !message.extra.auto_continue);
    if (!text) {
        // 原生工具循环结束但模型没输出正文（空消息/只有工具调用）→ 内部标记继续，走 auto_finish 收尾续写
        // 占位不写入 message.mes，避免泄漏到最终显示
        if (!nativeToolBefore) return;
        message.extra = message.extra || {};
        message.extra.waiting_body = true;
        text = '（内部占位：等待输出正文）';
    }
    let nativeToolPending = (nativeToolBefore && isLikelyIncomplete(text)) || (!text && nativeToolBefore) || !!((message.extra && message.extra.waiting_body) && nativeToolBefore);
    if (generationAborted) {
        return;
    }
    text = message?.extra?.raw_mes || message?.mes || '';
    nativeToolPending = (nativeToolBefore && isLikelyIncomplete(text)) || (!text && nativeToolBefore) || !!((message.extra && message.extra.waiting_body) && nativeToolBefore);
    // 合并目标在工具循环进行中会多次重处理：不要用清洗结果覆盖合并展示文本（避免循环中途气泡变空），
    // 最终清洗在收尾续写完成后统一执行。
    const cleanedEarly = cleanMessageText(text);
    if (cleanedEarly !== text && !justMerged && !forceProcess) {
        message.mes = cleanedEarly;
        message.extra = message.extra || {};
        const parsed = parseToolCalls(text);
        if (parsed.length) message.extra.tool_calls = parsed;
        context.saveChat();
        rerenderMessage(message);
    }
    if (processedMessages.has(message) && !justMerged && !forceProcess) {
        return;
    }
    const hasTool = OPEN_TOOL_RE.test(text);
    OPEN_TOOL_RE.lastIndex = 0;
    const hasWrite = WRITEUP_RE.test(text);
    WRITEUP_RE.lastIndex = 0;
    READ_CLAIM_RE.lastIndex = 0;
    const hasClaim = READ_CLAIM_RE.test(text);
    READ_CLAIM_RE.lastIndex = 0;
    WRITE_CLAIM_RE.lastIndex = 0;
    const hasWriteClaim = WRITE_CLAIM_RE.test(text);
    WRITE_CLAIM_RE.lastIndex = 0;
    SEARCH_CLAIM_RE.lastIndex = 0;
    const hasSearchClaim = SEARCH_CLAIM_RE.test(text);
    SEARCH_CLAIM_RE.lastIndex = 0;
    READ_INTENT_RE.lastIndex = 0;
    const hasReadIntent = hasClaim || READ_INTENT_RE.test(text);
    READ_INTENT_RE.lastIndex = 0;
    ACTION_CLAIM_RE.lastIndex = 0;
    const hasActionClaim = ACTION_CLAIM_RE.test(text);
    ACTION_CLAIM_RE.lastIndex = 0;
    PATH_MENTION_RE.lastIndex = 0;
    const hasPathMention = PATH_MENTION_RE.test(text);
    PATH_MENTION_RE.lastIndex = 0;
    INCOMPLETE_INTENT_RE.lastIndex = 0;
    const hasIncompleteIntent = INCOMPLETE_INTENT_RE.test(text);
    INCOMPLETE_INTENT_RE.lastIndex = 0;
    if (!hasTool && !hasWrite && !hasClaim && !hasReadIntent && !hasWriteClaim && !hasSearchClaim && !hasActionClaim && !hasPathMention && !nativeToolPending && !hasIncompleteIntent) {
        return;
    }
    processedMessages.add(message);
    setInputLocked(true);
    try {
        const calls = parseToolCalls(text);
        const executedCalls = [];
        // 空/格式错误工具块（如 [[]]）：模型声称调工具但没给合法参数 → 注入提示并触发收尾
        if (calls.length === 0 && (text.indexOf('[[tool:') >= 0 || text.indexOf('[[]]') >= 0)) {
            injectPrompt('[核查] 你输出了工具块但参数为空或格式错误（如 [[]]），已忽略。请直接基于已有信息输出结论；如确实需要工具，用完整格式 [[tool:工具名]]{"参数":"值"}[[/tool]]。');
            queueFinish(message, executedCalls);
        }
        if (hasIncompleteIntent && calls.length === 0 && executedCalls.length === 0) {
            queueFinish(message, executedCalls);
        }
        if (nativeToolPending && calls.length === 0 && executedCalls.length === 0) {
            queueFinish(message, executedCalls);
        }
        let wroteInThisMessage = false;
        for (const call of calls) {
            if (generationAborted) break;
            // 合并重处理：已在前序分片执行过的工具直接跳过（防重复写/重复搜）
            const sig = toolSig(call);
            if (hasDoneTool(message, sig)) {
                executedCalls.push(call);
                continue;
            }
            const args = buildArgs(call.tool, call.args);
            if (!args) {
                injectPrompt('[核查] 工具参数不是合法 JSON，已跳过：' + call.tool + ' ' + String(call.args || '').slice(0, 160));
                continue;
            }
            const toolRes = await executeTool(call.tool, args);
            if (toolRes && toolRes.ok !== false) {
                markTool(call.tool, args);
                executedCalls.push(call);
                recordExecuted(message, call);
                if (call.tool === 'write_file') wroteInThisMessage = true;
            }
        }
        try {
            if (!message.extra?.cb_writeup_done && await handleWriteUpBlock(text)) {
                wroteInThisMessage = true;
                message.extra = message.extra || {};
                message.extra.cb_writeup_done = true;
                recordExecuted(message, { tool: 'auto_writeup', args: { content: 'writeup' } });
            }
        } catch (err) {
            injectPrompt('[工具错误] ' + (err?.message || String(err)));
        }
        const now = Date.now();
        const recentReadPath = [...recentReads.keys()].some(k => String(text || '').includes(k));
        const hasRecentReadTool = (now - (recentToolCalls['read_file'] || 0)) < 120000;
        if (!nativeToolBefore && hasReadIntent && !calls.some(c => c.tool === 'read_file') && !executedCalls.some(c => c.tool === 'read_file') && !hasRecentReadTool && !recentReadPath) {
            let grounded = null;
            try {
                grounded = await resolveAndReadFile(text);
            } catch (err) {
                grounded = null;
            }
            if (grounded) {
                recentReads.set(grounded.path, Date.now());
                executedCalls.push({ tool: 'auto_read' });
                recordExecuted(message, { tool: 'auto_read', args: { path: grounded.path } });
                injectPrompt('[自动读取] ' + grounded.path + '\n' + grounded.content.slice(0, 12000));
            } else {
                markInvalidCompletionClaim(message, executedCalls, 'read');
                queueFinish(message, executedCalls);
            }
        }
        const hasWriteCall = calls.some(c => c.tool === 'write_file') || wroteInThisMessage;
        const hasSearchCall = calls.some(c => c.tool === 'web_search' || c.tool === 'run_command') || (now - (recentToolCalls['web_search'] || 0) < 120000) || (now - (recentToolCalls['run_command'] || 0) < 120000);
        if (!nativeToolBefore && hasWriteClaim && !hasWriteCall) {
            markInvalidCompletionClaim(message, executedCalls, 'write');
            queueFinish(message, executedCalls);
        }
        if (!nativeToolBefore && hasSearchClaim && !hasSearchCall) {
            markInvalidCompletionClaim(message, executedCalls, 'search');
            queueFinish(message, executedCalls);
        }
        if ((hasActionClaim || hasPathMention) && calls.length === 0) {
            // 声称要扫描/提到路径但没调用 list_dir：仅提示使用已知路径或正确工具，不自动扫目录（防空转）
            injectPrompt('[路径提示] 你提到要查找/扫描，但没有实际调用 list_dir。请直接使用本会话已确认路径（见[本会话已确认路径]注入）read_file/list_dir 目标文件；不确定时再用 [[tool:list_dir]]{"path":"..."}[[/tool]]，不要反复扫目录。');
        }
        if (!message.extra?.saved_marker) {
            await handleSaveMarker(message, executedCalls);
        }
        flushPrompt();
        await maybeAutoContinue(executedCalls, message);
        const finalText = message.mes || '';
        const cleaned = cleanMessageText(finalText);
        // 只保留“清洗后有内容”的展示更新：全空时保留原文本（避免合并目标在收尾前显示成空气泡）
        if (cleaned && cleaned !== finalText) {
            message.mes = cleaned;
            message.extra = message.extra || {};
            if (calls.length) message.extra.tool_calls = calls;
            context.saveChat();
            rerenderMessage(message);
        }
        if (message.extra && message.extra.raw_mes) {
            delete message.extra.raw_mes;
            context.saveChat();
        }
    } finally {
        setInputLocked(false);
    }
}

function onMessageReceived(messageId) {
    touchGenerationActivity();
    const message = getContext().chat?.[messageId];
    if (!message) return;
    cleanMessageImmediately(message);
    // Level 3 串行执行队列：每条 MESSAGE_RECEIVED 只在"上一条 processMessage 完成后"才开始，避免并发重复调用
    // 外层 withTimeout(150s)：即使 processMessage 内部卡住（await 永远不 resolve），150s 也强制 stopGeneration + 解锁
    enqueueProcessMessage(message);
}

async function onCharacterMessageRendered(messageId) {
    const context = getContext();
    const message = context.chat?.[messageId];
    if (!message || message.is_user || message.is_system) {
        return;
    }
    cleanMessageImmediately(message);
    // 原生工具链分片在这里合并；合并后目标消息必须重新走完整处理管线（收尾/续写），
    // 否则合并结果（往往是只有过程旁白的消息）永远不会被处理，用户只能反复手动催三次。
    const mergedTarget = await maybeMergeNativeToolSplit(message);
    if (mergedTarget) {
        mergedTarget.extra = mergedTarget.extra || {};
        mergedTarget.extra.cb_reprocess_pending = true;
        context.saveChat();
        enqueueProcessMessage(mergedTarget);
        return;
    }
    const text = message.mes ?? '';
    if (!text) {
        return;
    }
    const cleaned = cleanMessageText(text);
    if (cleaned !== text) {
        message.mes = cleaned;
        message.extra = message.extra || {};
        message.extra.tool_calls = parseToolCalls(text);
        context.saveChat();
        rerenderMessage(message);
    }
}

function registerSlashCommands() {
    const simple = (name, help, argName, tool) => {
        SlashCommandParser.addCommandObject(SlashCommand.fromProps({
            name,
            helpString: help,
            unnamedArgumentList: [
                new SlashCommandArgument(argName, [ARGUMENT_TYPE.STRING], true, false, ''),
            ],
            callback: async (_args, value) => {
                await executeTool(tool, tool === 'web_search' ? { query: value } : { command: value, task: value, query: value });
                flushPrompt();
                return '';
            },
        }));
    };

    simple('pc', '通过工具桥运行命令（白名单外需批准）', 'command', 'run_command');
    simple('pcweb', '通过工具桥联网搜索', 'query', 'web_search');
    simple('pcask', '调用 Codex 处理任务（需要桥接配置）', 'task', 'codex');

    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'pcapprove',
        helpString: '批准一个待执行的桥接操作',
        unnamedArgumentList: [
            new SlashCommandArgument('approval id', [ARGUMENT_TYPE.STRING], true, false, ''),
        ],
        callback: async (_args, value) => {
            await executeTool('approval', { id: value, allow: true });
            flushPrompt();
            return '';
        },
    }));

    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'pcdeny',
        helpString: '拒绝一个待执行的桥接操作',
        unnamedArgumentList: [
            new SlashCommandArgument('approval id', [ARGUMENT_TYPE.STRING], true, false, ''),
        ],
        callback: async (_args, value) => {
            await executeTool('approval', { id: value, allow: false });
            flushPrompt();
            return '';
        },
    }));
}

    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'cbdiagnose',
        helpString: 'Check bridge health and native tool registration.',
        unnamedArgumentList: [],
        callback: async () => {
            const lines = [];
            try {
                const s = settings();
                const res = await fetch(s.bridgeUrl + '/health');
                const body = await res.json();
                lines.push('Bridge: ' + (body.ok ? 'online' : 'error'));
            } catch (e) {
                lines.push('Bridge: offline ' + (e?.message || String(e)));
            }
            lines.push('Native tools: ' + registeredToolSpecs.size + '/' + NATIVE_TOOLS.length);
            lines.push('Registered: ' + ([...registeredToolSpecs.keys()].join(', ') || '(none)'));
            return lines.join('\n');
        },
    }));
function loadSettings() {
    const s = settings();
    $('#cb_url').val(s.bridgeUrl);
    $('#cb_token').val(s.token);
    $('#cb_auto').prop('checked', s.autoApprove);
    $('#cb_continue').prop('checked', s.autoContinue);
    $('#cb_steps').val(s.autoContinueSteps ?? 5);
    $('#cb_timeout_cont').val(s.autoContinueTimeout ?? 120000);
    $('#cb_timeout_stall').val(s.stallTimeout ?? 90000);
    $('#cb_timeout').val(s.bridgeTimeout ?? 30000);
    $('#cb_native').prop('checked', s.nativeTools !== false);
}

// —— 架构级事件委托：永久绑定到 #extensions_settings2（父节点存在于全生命周期），解决面板开关后DOM重建→监听器失效问题
// 说明：jQuery delegated events = 选择器在事件触发时动态解析，不受设置面板DOM销毁/重建影响，天然幂等，无需补丁或FLAG
function setupListeners() {
    const ROOT = '#extensions_settings2';
    $(ROOT).on('input', '#cb_url', function () {
        extension_settings.computer_bridge = { ...settings(), bridgeUrl: String($(this).val()) };
        saveSettingsDebounced();
    });
    $(ROOT).on('input', '#cb_token', function () {
        extension_settings.computer_bridge = { ...settings(), token: String($(this).val()) };
        saveSettingsDebounced();
    });
    $(ROOT).on('input', '#cb_auto', function () {
        extension_settings.computer_bridge = { ...settings(), autoApprove: Boolean($(this).prop('checked')) };
        saveSettingsDebounced();
    });
    $(ROOT).on('input', '#cb_continue', function () {
        extension_settings.computer_bridge = { ...settings(), autoContinue: Boolean($(this).prop('checked')) };
        saveSettingsDebounced();
    });
    $(ROOT).on('input', '#cb_steps', function () {
        extension_settings.computer_bridge = { ...settings(), autoContinueSteps: Number($(this).val()) || 5 };
        saveSettingsDebounced();
    });
    $(ROOT).on('input', '#cb_timeout_cont', function () {
        extension_settings.computer_bridge = { ...settings(), autoContinueTimeout: Number($(this).val()) || 120000 };
        saveSettingsDebounced();
    });
    $(ROOT).on('input', '#cb_timeout_stall', function () {
        extension_settings.computer_bridge = { ...settings(), stallTimeout: Number($(this).val()) || 90000 };
        saveSettingsDebounced();
    });
    $(ROOT).on('input', '#cb_timeout', function () {
        extension_settings.computer_bridge = { ...settings(), bridgeTimeout: Number($(this).val()) || 30000 };
        saveSettingsDebounced();
    });
    $(ROOT).on('input', '#cb_native', function () {
        state().nativeTools = Boolean($(this).prop('checked'));
        saveSettingsDebounced();
        syncNativeToolSetting();
    });
}

export async function init() {
    if (!extension_settings.computer_bridge) {
        extension_settings.computer_bridge = { ...defaultSettings };
    }
    const settingsHtml = await renderExtensionTemplateAsync(MODULE_NAME, 'settings', {});
    $('#extensions_settings2').append(settingsHtml);
    loadSettings();
    // 注：SillyTavern加载器用 activeExtensions Set 保证 init() 只执行一次（见 extensions.js L583-L585），无需额外补丁或FLAG
    const exprSettings = extension_settings.expressions || {};
    if (exprSettings.api === 99 || exprSettings.api === undefined) {
        exprSettings.api = 2;
        if (!exprSettings.fallback_expression) {
            exprSettings.fallback_expression = 'neutral';
        }
        saveSettingsDebounced();
    }
    if (!Array.isArray(extension_settings.expressionOverrides)) {
        extension_settings.expressionOverrides = [];
    }
    setupListeners();
    registerSlashCommands();
    syncNativeToolSetting();
    // —— 架构级跨扩展互斥：订阅 redleaf-memory 的标准 eventSource 事件，更新本地状态（代替 window.__ 全局 FLAG 补丁）
    eventSource.on('redleaf_summary_state', (st) => {
        redleafSummaryBusy = Boolean(st?.busy);
    });
    eventSource.on(event_types.MESSAGE_RECEIVED, onMessageReceived);
    eventSource.on(event_types.CHARACTER_MESSAGE_RENDERED, onCharacterMessageRendered);
    eventSource.on(event_types.GENERATION_ENDED, () => { clearStallWatchdog(); clearInjectedPromptSlot(); });
    eventSource.on(event_types.GENERATION_STOPPED, () => { generationAborted = true; clearStallWatchdog(); clearInjectedPromptSlot(); });
    eventSource.on(event_types.STREAM_TOKEN_RECEIVED, () => { touchGenerationActivity(); });
    eventSource.on(event_types.GENERATION_STARTED, (type) => {
        armStallWatchdog();
        if (['regenerate', 'swipe', 'impersonate'].includes(type)) {
            generationAborted = false;
            // 2026-08-05 修复：重新生成/滑动(swipe)后，旧消息对象仍留在 processedMessages 中，
            // 新内容（含 [[tool:...]] 调用）会被 processMessage 的 processedMessages.has(message) 门控
            // 直接跳过而永不执行。重新生成时清空该集合，确保新 swipes 的工具调用会被重新解析执行。
            processedMessages = new WeakSet();
            return;
        }
        if (generationAborted && type === 'normal') {
            try { getContext().stopGeneration(); } catch (err) { console.debug('CB/skipped:', err?.message); }
        }
    });
    eventSource.on(event_types.MESSAGE_SENT, (messageId) => {
        const msg = getContext().chat?.[messageId];
        if (msg && msg.is_user) {
            toolBurstCount = 0;
            toolBurstWindow = Date.now();
            if (autoContinueBusy) {
                autoContinueCancelled = true;
                autoContinueTarget = null;
                autoContinueBusy = false;
                setInputLocked(false);
            }
            generationAborted = false;
            armStallWatchdog();
            injectCurrentDateTime();
            injectConfirmedPaths();
            injectActionDiscipline();
            injectImmersionState();
            injectCurrentStatus();
        }
    });
    injectCurrentDateTime();
    injectConfirmedPaths();
    injectActionDiscipline();
    injectImmersionState();
    injectCurrentStatus();
    setInterval(injectCurrentDateTime, 60000);
    setInterval(injectConfirmedPaths, 60000);
    setInterval(injectActionDiscipline, 60000);
    setInterval(injectImmersionState, 60000);
}
