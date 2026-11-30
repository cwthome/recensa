'use strict';
// omp (oh-my-pi) JSONL record -> the same viewer message / index summary shapes parse.js produces for Claude Code,
// so everything above the parsing layer (indexer, read layer, frontend) is source-agnostic.
//
// omp session file layout (format version 3): a `title` slot line, a `session` header, then entries with
// { type, id, parentId, timestamp }. Conversation turns are `type: "message"` entries whose message.role is
// user / assistant / toolResult / developer / fileMention / bashExecution / pythonExecution / custom / hookMessage /
// branchSummary / compactionSummary. Everything else is session state (model/mode/thinking changes, usage, pins).
//
// Same msg_count alignment contract as parse.js: toMessage(r) !== null <=> countsAsMessage(r) <=> forIndex(r) counts it.
const { isInjectedText, extractCommandName, extractCommandArgs } = require('./parse');

/** Record types rendered as a system row (besides `message`, `custom_message` and `compaction`) */
const SYSTEM_EVENT_TYPES = new Set(['model_change', 'branch_summary', 'reset_boundary']);

const str = (v) => (typeof v === 'string' ? v : '');

/** omp content (string | (TextContent | ImageContent)[]) -> plain text */
function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const b of content) {
    if (b && typeof b === 'object' && b.type === 'text' && typeof b.text === 'string') parts.push(b.text);
  }
  return parts.join('\n');
}

/** omp content -> viewer text/image blocks */
function contentBlocks(content) {
  if (typeof content === 'string') return content ? [{ kind: 'text', text: content }] : [];
  if (!Array.isArray(content)) return [];
  const blocks = [];
  for (const b of content) {
    if (!b || typeof b !== 'object') continue;
    if (b.type === 'text') blocks.push({ kind: 'text', text: str(b.text) });
    else if (b.type === 'image') blocks.push({ kind: 'image' });
    else blocks.push({ kind: 'other', type: String(b.type) });
  }
  return blocks;
}

/** `task` tool call -> one subagent link per tasks[] item (resolved to a session id by the read layer).
 *  The opencode mirror writes the child's full session id onto the call (`sessionId`), so that link comes pre-resolved. */
function taskLinks(call) {
  if (call.name !== 'task') return [];
  if (typeof call.sessionId === 'string') {
    return [{
      toolUseId: call.id || null,
      name: null,
      description: str(call.arguments?.description) || null,
      subagentType: str(call.arguments?.subagent_type) || null,
      sessionId: call.sessionId,
    }];
  }
  const tasks = Array.isArray(call.arguments?.tasks) ? call.arguments.tasks : [];
  return tasks.map((t) => ({
    toolUseId: call.id || null,
    name: typeof t?.name === 'string' ? t.name : null,
    description: null,
    subagentType: typeof t?.agent === 'string' ? t.agent : null,
  }));
}

/** Assistant content -> viewer blocks (toolCall maps onto the Claude tool_use block shape) */
function assistantBlocks(content) {
  if (!Array.isArray(content)) return contentBlocks(content);
  const blocks = [];
  for (const b of content) {
    if (!b || typeof b !== 'object') continue;
    switch (b.type) {
      case 'text':
        blocks.push({ kind: 'text', text: str(b.text) });
        break;
      case 'thinking': {
        const text = str(b.thinking);
        if (text.trim()) blocks.push({ kind: 'thinking', text });
        break;
      }
      case 'toolCall':
        blocks.push({ kind: 'tool_use', id: b.id, name: b.name, input: b.arguments ?? {}, agentLinks: taskLinks(b) });
        break;
      case 'image':
        blocks.push({ kind: 'image' });
        break;
      default:
        blocks.push({ kind: 'other', type: String(b.type) });
    }
  }
  return blocks;
}

/** omp usage -> the Claude usage field names the frontend reads */
function claudeUsage(usage) {
  if (!usage || typeof usage !== 'object') return null;
  return {
    input_tokens: usage.input || 0,
    output_tokens: usage.output || 0,
    cache_read_input_tokens: usage.cacheRead || 0,
    cache_creation_input_tokens: usage.cacheWrite || 0,
  };
}

/** User-role origin: agent-attributed turns are harness injections; otherwise the same text rules as Claude
 *  (sessions imported with `omp --from-claude` keep Claude's <command-name>/<system-reminder> wrappers). */
function userOrigin(msg) {
  if (msg.attribution === 'agent') return 'injected';
  const texts = typeof msg.content === 'string'
    ? [msg.content]
    : (Array.isArray(msg.content) ? msg.content : []).filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text);
  const nonEmpty = texts.filter((t) => t.trim());
  if (nonEmpty.length === 0) return 'meta';
  const joined = nonEmpty.join('\n');
  if (extractCommandName(joined)) return 'command';
  return nonEmpty.some((t) => !isInjectedText(t)) ? 'human' : 'injected';
}

/** Text body of the non-chat message roles (shown as injected/system rows) */
function auxiliaryText(msg) {
  switch (msg.role) {
    case 'fileMention':
      return (Array.isArray(msg.files) ? msg.files : []).map((f) => `@${str(f?.path)}`).join('\n');
    case 'bashExecution':
      return [`$ ${str(msg.command)}`, str(msg.output)].filter(Boolean).join('\n');
    case 'pythonExecution':
      return [str(msg.code), str(msg.output)].filter(Boolean).join('\n');
    case 'branchSummary':
    case 'compactionSummary':
      return str(msg.summary);
    default:
      return contentText(msg.content);
  }
}

function baseMessage(record, type) {
  return {
    uuid: record.id,
    parentUuid: record.parentId || null,
    type,
    teammate: null,
    command: null,
    commandArgs: null,
    isApiError: false,
    attributionSkill: null,
    truncated: false,
    errorDetail: null,
    ts: record.timestamp || null,
    isSidechain: false,
    model: null,
    usage: null,
  };
}

function buildAssistant(record, msg) {
  const isError = msg.stopReason === 'error';
  return {
    ...baseMessage(record, 'assistant'),
    origin: 'assistant',
    isApiError: isError,
    truncated: msg.stopReason === 'length',
    errorDetail: isError || msg.errorMessage ? { status: null, message: str(msg.errorMessage) || null } : null,
    model: typeof msg.model === 'string' ? msg.model : null,
    usage: claudeUsage(msg.usage),
    blocks: assistantBlocks(msg.content),
  };
}

function buildUser(record, msg) {
  const origin = userOrigin(msg);
  const text = contentText(msg.content);
  return {
    ...baseMessage(record, 'user'),
    origin,
    command: origin === 'command' ? extractCommandName(text) : null,
    commandArgs: origin === 'command' ? extractCommandArgs(text) : null,
    blocks: contentBlocks(msg.content),
  };
}

function buildToolResult(record, msg) {
  return {
    ...baseMessage(record, 'user'),
    origin: 'tool',
    blocks: [{ kind: 'tool_result', toolUseId: msg.toolCallId, isError: !!msg.isError, text: contentText(msg.content) }],
  };
}

/** `message` entry -> viewer message (every role renders, so every message entry counts) */
function messageEntry(record) {
  const msg = record.message && typeof record.message === 'object' ? record.message : {};
  if (msg.role === 'assistant') return buildAssistant(record, msg);
  if (msg.role === 'user') return buildUser(record, msg);
  if (msg.role === 'toolResult') return buildToolResult(record, msg);
  // developer / fileMention / custom / hookMessage / bashExecution / ... : harness-side turns
  const text = auxiliaryText(msg);
  return { ...baseMessage(record, 'user'), origin: 'injected', blocks: text ? [{ kind: 'text', text }] : [] };
}

function systemEventText(record) {
  if (record.type === 'model_change') return [str(record.model), record.role ? `(${record.role})` : ''].filter(Boolean).join(' ');
  if (record.type === 'branch_summary') return str(record.summary);
  return '';
}

const SYSTEM_EVENT_LABELS = { model_change: 'Model change', branch_summary: 'Branch summary', reset_boundary: 'Context cleared (/clear)' };

/** omp's `/skill:<name> args` invocation lands as a user-attributed `skill-prompt` custom_message whose content is the
 *  expanded skill body; the typed prompt lives in `details`. Render it like a Claude slash command, not an injection. */
function skillCommand(record) {
  const name = record.customType === 'skill-prompt' && record.attribution === 'user' ? str(record.details?.name).trim() : '';
  if (!name) return null;
  return { command: `/skill:${name}`, commandArgs: str(record.details.args).trim() || null };
}

function customMessage(record) {
  const text = contentText(record.content);
  const blocks = text ? [{ kind: 'text', text }] : [];
  const skill = skillCommand(record);
  if (skill) return { ...baseMessage(record, 'user'), origin: 'command', ...skill, blocks };
  return { ...baseMessage(record, 'user'), origin: 'injected', blocks };
}

/** One omp JSONL line -> viewer message object, or null for non-rendered state entries */
function toMessage(record) {
  if (!record || typeof record !== 'object') return null;
  switch (record.type) {
    case 'message':
      return messageEntry(record);
    case 'custom_message':
      return customMessage(record);
    case 'compaction':
      // A compaction entry carries its own summary: render it as the summary card; the read layer lists it as a boundary
      return { ...baseMessage(record, 'system'), origin: 'compact', blocks: record.summary ? [{ kind: 'text', text: str(record.summary) }] : [] };
    default:
      break;
  }
  if (!SYSTEM_EVENT_TYPES.has(record.type)) return null;
  const text = systemEventText(record);
  return {
    ...baseMessage(record, 'system'),
    origin: 'system_event',
    system: { label: SYSTEM_EVENT_LABELS[record.type], level: 'info' },
    blocks: text ? [{ kind: 'text', text }] : [],
  };
}

/** Cheap predicate: exactly `toMessage(record) !== null` without building the message */
function countsAsMessage(record) {
  if (!record || typeof record !== 'object') return false;
  const { type } = record;
  return type === 'message' || type === 'custom_message' || type === 'compaction' || SYSTEM_EVENT_TYPES.has(type);
}

/** Title slot / title_change -> title summary. A user-set title ranks like a Claude custom title, an auto one like ai-title. */
function forIndexTitle(record) {
  const title = str(record.title).trim();
  if (!title) return { meta: {} }; // an empty title slot is state, never a counted record
  return record.source === 'user' ? { customTitle: title } : { aiTitle: title };
}

function forIndexMessage(record) {
  const msg = record.message && typeof record.message === 'object' ? record.message : {};
  const ts = record.timestamp || null;
  if (msg.role === 'assistant') {
    const content = Array.isArray(msg.content) ? msg.content : [];
    const usage = msg.usage || {};
    const text = content
      .map((b) => (b?.type === 'text' ? str(b.text) : b?.type === 'thinking' ? str(b.thinking) : ''))
      .filter(Boolean)
      .join('\n');
    return {
      uuid: record.id,
      ts,
      mtype: 'assistant',
      text,
      isUserPrompt: false,
      model: typeof msg.model === 'string' ? msg.model : null,
      cwd: null,
      gitBranch: null,
      forkedFrom: null,
      toolCalls: content.filter((b) => b?.type === 'toolCall').length,
      agentSpawns: [],
      tokensOut: usage.output || 0,
      tokensIn: usage.input || 0,
      cacheRead: usage.cacheRead || 0,
      cacheCreation: usage.cacheWrite || 0,
      costUsd: Number(usage.cost?.total) || 0,
    };
  }
  const text = msg.role === 'user' || msg.role === 'toolResult' ? contentText(msg.content) : auxiliaryText(msg);
  return {
    uuid: record.id,
    ts,
    mtype: 'user',
    text,
    isUserPrompt: msg.role === 'user' && userOrigin(msg) === 'human' && !!text,
    model: null,
    cwd: null,
    gitBranch: null,
    forkedFrom: null,
    toolCalls: 0,
    agentSpawns: [],
    tokensOut: 0,
    tokensIn: 0,
    cacheRead: 0,
    cacheCreation: 0,
    costUsd: 0,
  };
}

/**
 * Index summary, same contract as parse.forIndex plus a `meta` variant for uncounted state entries that still feed
 * session columns: the header's cwd, a subagent's session_init (agent type / model), and side-call spend (model_usage).
 */
function forIndex(record) {
  if (!record || typeof record !== 'object') return null;
  switch (record.type) {
    case 'title':
    case 'title_change':
      return forIndexTitle(record);
    case 'session':
      return { meta: { cwd: str(record.cwd) || null } };
    case 'session_init':
      return { meta: { agentType: str(record.agent) || null, agentModel: str(record.resolvedModel) || null } };
    case 'model_usage':
      return { meta: { costUsd: Number(record.usage?.cost?.total) || 0 } };
    case 'message':
      return forIndexMessage(record);
    case 'custom_message':
      return { systemMsg: true, uuid: record.id, ts: record.timestamp || null, mtype: 'user', text: contentText(record.content) };
    case 'compaction':
      return { boundary: true, ts: record.timestamp || null };
    default:
      break;
  }
  if (!SYSTEM_EVENT_TYPES.has(record.type)) return null;
  return { systemMsg: true, uuid: record.id, ts: record.timestamp || null, mtype: 'system', text: systemEventText(record) };
}

module.exports = { toMessage, countsAsMessage, forIndex };
