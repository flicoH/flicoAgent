<template>
  <div class="playground-layout">
    <section class="thread-panel">
      <div class="panel-top">
        <span class="panel-title">会话线程</span>
        <el-button type="primary" size="small" @click="startNewThread">新对话</el-button>
      </div>

      <div class="thread-filter">
        <el-input v-model="threadSearch" size="small" clearable placeholder="搜索线程标题 / ID" />
      </div>

      <div v-loading="loadingThreads" class="thread-list">
        <div
          v-for="item in filteredThreads"
          :key="item.threadId"
          class="thread-item"
          :class="{ active: activeThreadId === item.threadId }"
          @click="selectThread(item.threadId)"
        >
          <div class="thread-title-row">
            <span class="thread-name">{{ item.title || item.threadId }}</span>
            <el-tag v-if="item.hasSummary" size="small" type="success">摘要</el-tag>
          </div>
          <div class="thread-meta">
            <span>{{ item.agent || 'agent' }} · {{ item.messageCount }} msgs</span>
            <span>{{ item.estimatedTokens }} tok</span>
          </div>
          <div class="thread-actions" @click.stop>
            <el-button link size="small" @click="renameThread(item)">重命名</el-button>
            <el-button link size="small" type="warning" @click="clearThread(item)">清空</el-button>
            <el-button link size="small" type="danger" @click="deleteThread(item)">删除</el-button>
          </div>
        </div>
        <el-empty v-if="!loadingThreads && filteredThreads.length === 0" description="暂无会话记录" :image-size="48" />
      </div>
    </section>

    <section class="chat-panel">
      <div class="chat-toolbar">
        <div class="toolbar-left">
          <el-select v-model="selectedAgent" size="small" placeholder="选择 Agent" style="width: 200px">
            <el-option
              v-for="ag in studioStore.agents"
              :key="ag.name"
              :label="ag.name"
              :value="ag.name"
            />
          </el-select>
          <el-tag v-if="activeAgentObj" size="small" type="info">
            {{ activeAgentObj.mode || 'react' }}
          </el-tag>
          <el-tag v-if="activeAgentObj && activeAgentObj.outputSchema" size="small" type="success">
            Structured JSON
          </el-tag>
          <span v-if="activeThreadId" class="thread-id-chip">Thread: {{ activeThreadId }}</span>
        </div>
        <el-button size="small" @click="loadThreads">刷新线程</el-button>
      </div>

      <el-alert
        v-if="threadSummary"
        type="info"
        :closable="false"
        class="summary-banner"
      >
        <template #title>历史对话压缩摘要</template>
        <div class="summary-text">{{ threadSummary }}</div>
      </el-alert>

      <div ref="messagesRef" class="chat-messages">
        <el-empty v-if="messages.length === 0" description="选择 Agent 后发送消息，体验 SSE 实时流式推理、步骤调试与引用溯源" />

        <div
          v-for="(msg, index) in messages"
          :key="msg.id || index"
          class="msg-row"
          :class="msg.role"
        >
          <div class="msg-bubble">
            <div class="msg-head">
              <span class="role-label">{{ msg.role === 'user' ? 'User' : (msg.agent || selectedAgent || 'Assistant') }}</span>
              <div class="msg-badges">
                <el-tag v-if="msg.status === 'streaming'" size="small" type="primary">流式生成中...</el-tag>
                <el-tag v-if="msg.status === 'waiting_approval'" size="small" type="warning">待人工审批</el-tag>
                <el-tag v-if="msg.usage && msg.usage.totalTokens" size="small" type="info">
                  {{ msg.usage.totalTokens }} tok
                </el-tag>
                <el-tag v-if="msg.cost" size="small" type="success">
                  {{ msg.cost.totalCost }} {{ msg.cost.currency }}
                </el-tag>
              </div>
            </div>

            <div
              class="msg-markdown"
              v-html="renderMessageHtml(msg)"
              @click="onMarkdownClick($event, msg)"
            />

            <div v-if="msg.structuredOutput !== undefined" class="structured-box">
              <div class="sub-label">Structured Output</div>
              <pre>{{ formatJson(msg.structuredOutput) }}</pre>
            </div>

            <div v-if="msg.approval" class="approval-box">
              <div class="approval-title">
                能力调用「{{ msg.approval.name }}」需要人工批准 ({{ msg.approval.kind }})
              </div>
              <pre class="approval-input">{{ formatJson(msg.approval.input) }}</pre>
              <div class="approval-actions">
                <el-button type="success" size="small" @click="submitInlineApproval(msg, true)">批准执行</el-button>
                <el-button type="danger" size="small" @click="submitInlineApproval(msg, false)">拒绝调用</el-button>
              </div>
            </div>

            <div v-if="msg.citations && msg.citations.length > 0" class="citation-list">
              <span class="sub-label">引用证据:</span>
              <el-button
                v-for="(cite, cIdx) in msg.citations"
                :key="cite.ref"
                size="small"
                plain
                @click="openCitationFromMessage(cite, msg)"
              >
                [{{ cIdx + 1 }}] {{ cite.docId }}
              </el-button>
            </div>

            <div v-if="msg.steps && msg.steps.length > 0" class="msg-steps">
              <el-collapse>
                <el-collapse-item :title="`执行步骤时间线 (${msg.steps.length} 步)`">
                  <step-timeline :steps="msg.steps" @select-run="jumpToRun" />
                </el-collapse-item>
              </el-collapse>
            </div>
          </div>
        </div>
      </div>

      <div class="chat-composer">
        <el-input
          v-model="promptInput"
          type="textarea"
          :rows="3"
          placeholder="输入提问内容（Ctrl/Cmd + Enter 发送）..."
          @keydown.ctrl.enter.prevent="sendMessage"
          @keydown.meta.enter.prevent="sendMessage"
        />
        <div class="composer-bar">
          <span class="composer-hint">支持流式 SSE 增量、步骤回放与引用溯源</span>
          <div class="composer-btns">
            <el-button v-if="streaming" type="danger" plain size="small" @click="abortStream">停止生成</el-button>
            <el-button type="primary" :loading="streaming" :disabled="!selectedAgent" @click="sendMessage">
              发送
            </el-button>
          </div>
        </div>
      </div>
    </section>
  </div>
</template>

<script setup>
import { computed, nextTick, onMounted, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import { ElMessage, ElMessageBox } from 'element-plus';
import { aiApi } from '../api/ai-client.js';
import StepTimeline from '../components/step-timeline.vue';
import { useAiStudioStore } from '../store/studio.js';
import { renderMarkdownWithCitations } from '../utils/markdown.js';

const router = useRouter();
const studioStore = useAiStudioStore();

const threads = ref([]);
const loadingThreads = ref(false);
const threadSearch = ref('');
const activeThreadId = ref('');
const threadSummary = ref('');
const selectedAgent = ref('');
const messages = ref([]);
const promptInput = ref('');
const streaming = ref(false);
const messagesRef = ref(null);
let activeAbortController = null;

const activeAgentObj = computed(() =>
  studioStore.agents.find(a => a.name === selectedAgent.value) || null,
);

const filteredThreads = computed(() => {
  const kw = threadSearch.value.trim().toLowerCase();
  if (!kw) return threads.value;
  return threads.value.filter(t =>
    String(t.title || '').toLowerCase().includes(kw)
    || String(t.threadId || '').toLowerCase().includes(kw),
  );
});

watch(() => studioStore.agents, (list) => {
  if (!selectedAgent.value && Array.isArray(list) && list.length > 0) {
    selectedAgent.value = list[0].name;
  }
}, { immediate: true });

function scrollToBottom() {
  nextTick(() => {
    if (messagesRef.value) {
      messagesRef.value.scrollTop = messagesRef.value.scrollHeight;
    }
  });
}

function formatJson(val) {
  if (typeof val === 'string') return val;
  try {
    return JSON.stringify(val, null, 2);
  } catch (_) {
    return String(val);
  }
}

function renderMessageHtml(msg) {
  return renderMarkdownWithCitations(msg.content || '', msg.citations || []);
}

function findSnapshotInSteps(refMarker, steps) {
  if (!Array.isArray(steps)) return null;
  for (let i = 0; i < steps.length; i += 1) {
    const s = steps[i];
    if (s && s.type === 'tool' && s.output && Array.isArray(s.output.hits)) {
      const hit = s.output.hits.find(h => h && h.citation === refMarker);
      if (hit) return hit;
    }
  }
  return null;
}

function openCitationFromMessage(cite, msg) {
  const snapshot = findSnapshotInSteps(cite.ref, msg.steps);
  studioStore.openCitation(cite, snapshot);
}

function onMarkdownClick(event, msg) {
  const target = event.target && event.target.closest ? event.target.closest('.studio-cite-pill') : null;
  if (!target) return;
  const refMarker = target.getAttribute('data-cite-ref');
  if (!refMarker) return;
  const matched = (msg.citations || []).find(c => c.ref === refMarker) || { ref: refMarker, docId: 'unknown' };
  openCitationFromMessage(matched, msg);
}

function jumpToRun(runId) {
  router.push({ path: '/view/ai-studio/runs', query: { runId } });
}

async function loadThreads() {
  loadingThreads.value = true;
  try {
    const res = await aiApi.listThreads({ limit: 50, offset: 0 }, studioStore.auth);
    threads.value = (res && res.data && res.data.items) || [];
  } catch (error) {
    ElMessage.warning(error.message || '加载线程列表失败');
  } finally {
    loadingThreads.value = false;
  }
}

async function selectThread(threadId) {
  activeThreadId.value = threadId;
  try {
    const res = await aiApi.getThread(threadId, studioStore.auth);
    const detail = res && res.data;
    if (!detail) return;
    threadSummary.value = detail.summary || '';
    if (detail.agent && studioStore.agents.some(a => a.name === detail.agent)) {
      selectedAgent.value = detail.agent;
    }
    messages.value = (detail.messages || []).map((m, idx) => ({
      id: `${threadId}-${idx}`,
      role: m.role,
      content: m.content,
      agent: detail.agent,
      steps: [],
      citations: [],
    }));
    scrollToBottom();
  } catch (error) {
    ElMessage.error(error.message || '加载线程历史失败');
  }
}

function startNewThread() {
  activeThreadId.value = '';
  threadSummary.value = '';
  messages.value = [];
}

async function renameThread(item) {
  try {
    const res = await ElMessageBox.prompt('输入新的会话标题', '重命名线程', {
      inputValue: item.title || '',
      confirmButtonText: '保存',
      cancelButtonText: '取消',
    });
    const title = res && res.value ? res.value.trim() : '';
    if (!title) return;
    await aiApi.renameThread(item.threadId, title, studioStore.auth);
    ElMessage.success('标题已更新');
    await loadThreads();
  } catch (_) {
    // cancelled
  }
}

async function clearThread(item) {
  try {
    await ElMessageBox.confirm('确认清空该线程的消息历史与摘要？', '清空线程', { type: 'warning' });
    await aiApi.clearThread(item.threadId, studioStore.auth);
    ElMessage.success('线程已清空');
    if (activeThreadId.value === item.threadId) {
      messages.value = [];
      threadSummary.value = '';
    }
    await loadThreads();
  } catch (_) {
    // cancelled
  }
}

async function deleteThread(item) {
  try {
    await ElMessageBox.confirm('确认永久删除该线程？', '删除线程', { type: 'warning' });
    await aiApi.deleteThread(item.threadId, studioStore.auth);
    ElMessage.success('线程已删除');
    if (activeThreadId.value === item.threadId) {
      startNewThread();
    }
    await loadThreads();
  } catch (_) {
    // cancelled
  }
}

function abortStream() {
  if (activeAbortController) {
    activeAbortController.abort();
    activeAbortController = null;
  }
}

async function sendMessage() {
  const text = promptInput.value.trim();
  if (!text || !selectedAgent.value || streaming.value) return;

  promptInput.value = '';
  messages.value.push({
    id: `u-${Date.now()}`,
    role: 'user',
    content: text,
  });

  const assistantMsg = {
    id: `a-${Date.now()}`,
    role: 'assistant',
    agent: selectedAgent.value,
    content: '',
    status: 'streaming',
    runId: '',
    steps: [],
    citations: [],
    usage: null,
    cost: null,
    approval: null,
    structuredOutput: undefined,
  };
  messages.value.push(assistantMsg);
  const reactiveMsg = messages.value[messages.value.length - 1];
  scrollToBottom();

  streaming.value = true;
  activeAbortController = new AbortController();

  try {
    const payload = {
      agent: selectedAgent.value,
      input: text,
    };
    if (activeThreadId.value) {
      payload.threadId = activeThreadId.value;
    }

    await aiApi.runAgentStream(payload, {
      auth: studioStore.auth,
      signal: activeAbortController.signal,
      onEvent: (evt) => {
        if (evt.event === 'start' && evt.data && evt.data.runId) {
          reactiveMsg.runId = evt.data.runId;
        } else if (evt.event === 'delta' && evt.data && typeof evt.data.content === 'string') {
          reactiveMsg.content += evt.data.content;
          scrollToBottom();
        } else if (evt.event === 'delta_reset') {
          reactiveMsg.content = '';
        } else if (evt.event === 'step' && evt.data) {
          const stepObj = evt.data.step || evt.data;
          reactiveMsg.steps.push(stepObj);
        } else if (evt.event === 'status' && evt.data) {
          reactiveMsg.status = evt.data.status;
          if (evt.data.approval) {
            reactiveMsg.approval = evt.data.approval;
          }
        } else if (evt.event === 'done' && evt.data) {
          const run = evt.data.data || evt.data;
          reactiveMsg.status = run.status || 'succeeded';
          if (typeof run.output === 'string' && run.output) {
            reactiveMsg.content = run.output;
          }
          if (Array.isArray(run.steps)) reactiveMsg.steps = run.steps;
          if (Array.isArray(run.citations)) reactiveMsg.citations = run.citations;
          if (run.usage) reactiveMsg.usage = run.usage;
          if (run.cost) reactiveMsg.cost = run.cost;
          if (run.approval) reactiveMsg.approval = run.approval;
          if (run.structuredOutput !== undefined) reactiveMsg.structuredOutput = run.structuredOutput;
          if (run.threadId) activeThreadId.value = run.threadId;
          scrollToBottom();
        } else if (evt.event === 'error' && evt.data) {
          ElMessage.error(evt.data.message || '流式执行出错');
        }
      },
    });
    await Promise.all([loadThreads(), studioStore.refreshMetadata()]);
  } catch (error) {
    if (error && error.name === 'AbortError') {
      reactiveMsg.status = 'cancelled';
      if (!reactiveMsg.content) reactiveMsg.content = '（已取消生成）';
    } else {
      reactiveMsg.status = 'failed';
      reactiveMsg.content = `错误：${error.message || '执行失败'}`;
      ElMessage.error(error.message || '请求失败');
    }
  } finally {
    streaming.value = false;
    activeAbortController = null;
  }
}

async function submitInlineApproval(msg, approved) {
  if (!msg.runId || !msg.approval) return;
  try {
    await aiApi.decideApproval(msg.runId, msg.approval.id, approved, studioStore.auth);
    ElMessage.success(approved ? '已提交批准，后台恢复执行中' : '已提交拒绝决策');
    msg.approval = null;
    msg.status = 'running';
    setTimeout(async () => {
      try {
        const res = await aiApi.getRun(msg.runId, studioStore.auth);
        const run = res && res.data;
        if (run) {
          msg.status = run.status;
          if (run.output) msg.content = run.output;
          if (run.steps) msg.steps = run.steps;
          if (run.citations) msg.citations = run.citations;
          if (run.usage) msg.usage = run.usage;
          if (run.cost) msg.cost = run.cost;
        }
      } catch (_) {
        // ignore poll error
      }
    }, 600);
  } catch (error) {
    ElMessage.error(error.message || '审批提交失败');
  }
}

onMounted(() => {
  loadThreads();
});
</script>

<style lang="less" scoped>
.playground-layout {
  display: flex;
  gap: 16px;
  height: calc(100vh - 92px);
  min-height: 520px;
}

.thread-panel {
  width: 270px;
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  background: #141720;
  border: 1px solid #242834;
  border-radius: 10px;
  padding: 12px;
  overflow: hidden;
}

.panel-top {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 10px;
}

.panel-title {
  font-size: 13px;
  font-weight: 600;
}

.thread-filter {
  margin-bottom: 10px;
}

.thread-list {
  flex: 1;
  overflow: auto;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.thread-item {
  padding: 10px;
  border-radius: 8px;
  background: #1a1e29;
  border: 1px solid transparent;
  cursor: pointer;

  &:hover {
    border-color: #363c4e;
  }

  &.active {
    border-color: #409eff;
    background: rgba(64, 158, 255, 0.1);
  }
}

.thread-title-row {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 6px;
}

.thread-name {
  font-size: 13px;
  font-weight: 500;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.thread-meta {
  display: flex;
  justify-content: space-between;
  margin-top: 4px;
  font-size: 11px;
  color: #8c939d;
}

.thread-actions {
  display: flex;
  gap: 6px;
  margin-top: 6px;
}

.chat-panel {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  background: #141720;
  border: 1px solid #242834;
  border-radius: 10px;
  overflow: hidden;
}

.chat-toolbar {
  padding: 10px 16px;
  border-bottom: 1px solid #242834;
  display: flex;
  justify-content: space-between;
  align-items: center;
}

.toolbar-left {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.thread-id-chip {
  font-size: 11px;
  color: #909399;
  font-family: monospace;
}

.summary-banner {
  margin: 10px 16px 0;
}

.summary-text {
  font-size: 12px;
  white-space: pre-wrap;
}

.chat-messages {
  flex: 1;
  overflow: auto;
  padding: 16px;
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.msg-row {
  display: flex;

  &.user {
    justify-content: flex-end;

    .msg-bubble {
      background: #1d3557;
      border-color: #2c4f82;
      max-width: 78%;
    }
  }

  &.assistant {
    justify-content: flex-start;

    .msg-bubble {
      background: #1a1e29;
      border-color: #2b2f3a;
      width: 100%;
      max-width: 90%;
    }
  }
}

.msg-bubble {
  padding: 12px 14px;
  border-radius: 10px;
  border: 1px solid #2b2f3a;
}

.msg-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  margin-bottom: 8px;
}

.role-label {
  font-size: 12px;
  font-weight: 600;
  color: #a3a6ad;
}

.msg-badges {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
}

.msg-markdown {
  font-size: 14px;
  line-height: 1.65;
  color: #e5eaf3;
  word-break: break-word;

  :deep(p) {
    margin: 0 0 8px;
  }

  :deep(pre) {
    background: #0f1117;
    padding: 10px;
    border-radius: 6px;
    overflow: auto;
  }

  :deep(.studio-cite-pill) {
    display: inline-flex;
    align-items: center;
    padding: 0 6px;
    margin: 0 2px;
    border-radius: 4px;
    border: 1px solid #409eff;
    background: rgba(64, 158, 255, 0.16);
    color: #79bbff;
    font-size: 11px;
    cursor: pointer;
    vertical-align: middle;
  }
}

.structured-box,
.approval-box {
  margin-top: 10px;
  padding: 10px;
  border-radius: 6px;
  background: #14161a;
  border: 1px solid #2b2f3a;

  pre {
    margin: 6px 0 0;
    font-size: 12px;
    overflow: auto;
  }
}

.approval-box {
  border-color: #e6a23c;
}

.approval-title {
  font-size: 13px;
  font-weight: 600;
  color: #e6a23c;
}

.approval-actions {
  margin-top: 10px;
  display: flex;
  gap: 8px;
}

.citation-list {
  margin-top: 10px;
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.sub-label {
  font-size: 12px;
  color: #909399;
}

.msg-steps {
  margin-top: 10px;
}

.chat-composer {
  padding: 12px 16px;
  border-top: 1px solid #242834;
  background: #12151d;
}

.composer-bar {
  margin-top: 8px;
  display: flex;
  justify-content: space-between;
  align-items: center;
}

.composer-hint {
  font-size: 12px;
  color: #8c939d;
}

.composer-btns {
  display: flex;
  gap: 8px;
}
</style>
