<template>
  <div class="triggers-view">
    <div class="triggers-head">
      <div>
        <h2 class="page-title">自动化触发器（Cron 定时 &amp; Webhook 事件）</h2>
        <span class="muted">管理静态与动态定时任务、外部 Webhook HMAC 回调入口与触发执行审计</span>
      </div>
      <div class="head-actions">
        <el-button size="small" type="primary" @click="openCronDialog">新建 Cron 任务</el-button>
        <el-button size="small" type="success" plain @click="openWebhookDialog">新建 Webhook</el-button>
        <el-button size="small" :loading="loading" @click="refreshAll">刷新</el-button>
      </div>
    </div>

    <el-tabs v-model="activeTab" class="trigger-tabs">
      <!-- Tab 1: Cron 定时任务 -->
      <el-tab-pane :label="`Cron 定时任务 (${cronList.length})`" name="cron">
        <section class="panel-card">
          <el-table
            v-loading="loading"
            :data="cronList"
            size="small"
            empty-text="暂无 Cron 定时触发器"
          >
            <el-table-column prop="id" label="ID" width="150" show-overflow-tooltip />
            <el-table-column prop="name" label="名称" min-width="130" show-overflow-tooltip>
              <template #default="{ row }">{{ row.name || '-' }}</template>
            </el-table-column>
            <el-table-column prop="agent" label="目标 Agent" width="140" />
            <el-table-column prop="schedule" label="Cron 表达式" width="145">
              <template #default="{ row }">
                <code class="code-chip">{{ row.schedule }}</code>
              </template>
            </el-table-column>
            <el-table-column label="状态 / 来源" width="140">
              <template #default="{ row }">
                <el-tag size="small" :type="row.enabled ? 'success' : 'info'">
                  {{ row.enabled ? '启用' : '停用' }}
                </el-tag>
                <el-tag size="small" type="warning" class="ml-6">{{ row.source }}</el-tag>
              </template>
            </el-table-column>
            <el-table-column label="下次触发" width="175">
              <template #default="{ row }">
                <span class="mono">{{ formatTime(row.nextRunAt) }}</span>
              </template>
            </el-table-column>
            <el-table-column label="最近触发" width="175">
              <template #default="{ row }">
                <span class="mono">{{ formatTime(row.lastTriggeredAt) }}</span>
              </template>
            </el-table-column>
            <el-table-column label="操作" width="160" fixed="right">
              <template #default="{ row }">
                <el-button
                  link
                  size="small"
                  type="primary"
                  :loading="firingId === row.id"
                  @click="fireCron(row)"
                >
                  立即执行
                </el-button>
                <el-button
                  link
                  size="small"
                  type="danger"
                  :disabled="row.source === 'static'"
                  @click="removeCron(row)"
                >
                  删除
                </el-button>
              </template>
            </el-table-column>
          </el-table>
        </section>
      </el-tab-pane>

      <!-- Tab 2: Webhook 事件触发器 -->
      <el-tab-pane :label="`Webhook 接入 (${webhookList.length})`" name="webhooks">
        <section class="panel-card">
          <el-table
            v-loading="loading"
            :data="webhookList"
            size="small"
            empty-text="暂无 Webhook 触发器"
          >
            <el-table-column prop="id" label="ID" width="140" show-overflow-tooltip />
            <el-table-column prop="agent" label="目标 Agent" width="140" />
            <el-table-column label="回调入口" min-width="230" show-overflow-tooltip>
              <template #default="{ row }">
                <code class="code-chip">POST {{ row.endpoint }}</code>
                <el-button link size="small" class="ml-6" @click="copyEndpoint(row.endpoint)">复制</el-button>
              </template>
            </el-table-column>
            <el-table-column label="鉴权方式" width="140">
              <template #default="{ row }">
                <el-tag v-if="row.hasSecret" size="small" type="success">HMAC Secret</el-tag>
                <el-tag v-else-if="row.allowUnauthenticated" size="small" type="warning">允许免签</el-tag>
                <el-tag v-else size="small" type="info">需 API 签名</el-tag>
              </template>
            </el-table-column>
            <el-table-column label="事件过滤" min-width="140" show-overflow-tooltip>
              <template #default="{ row }">
                <span v-if="row.allowedEvents && row.allowedEvents.length">
                  {{ row.allowedEvents.join(', ') }}
                </span>
                <span v-else class="muted">全部事件</span>
              </template>
            </el-table-column>
            <el-table-column label="来源" width="90">
              <template #default="{ row }">
                <el-tag size="small" type="warning">{{ row.source }}</el-tag>
              </template>
            </el-table-column>
            <el-table-column label="操作" width="90" fixed="right">
              <template #default="{ row }">
                <el-button
                  link
                  size="small"
                  type="danger"
                  :disabled="row.source === 'static'"
                  @click="removeWebhook(row)"
                >
                  删除
                </el-button>
              </template>
            </el-table-column>
          </el-table>
        </section>
      </el-tab-pane>

      <!-- Tab 3: 执行审计记录 -->
      <el-tab-pane :label="`执行审计 (${executions.length})`" name="executions">
        <section class="panel-card">
          <div class="filter-bar">
            <el-input
              v-model="execTriggerId"
              size="small"
              clearable
              placeholder="按 triggerId 过滤"
              style="width: 220px"
              @keyup.enter="loadExecutions"
            />
            <el-button size="small" :loading="loadingExecs" @click="loadExecutions">查询审计</el-button>
          </div>
          <el-table
            v-loading="loadingExecs"
            :data="executions"
            size="small"
            empty-text="暂无触发执行记录"
          >
            <el-table-column prop="triggerId" label="触发器 ID" width="150" show-overflow-tooltip />
            <el-table-column label="类型" width="95">
              <template #default="{ row }">
                <el-tag size="small" :type="row.kind === 'cron' ? 'primary' : 'success'">{{ row.kind }}</el-tag>
              </template>
            </el-table-column>
            <el-table-column prop="agent" label="Agent" width="140" />
            <el-table-column prop="event" label="事件" width="130">
              <template #default="{ row }">{{ row.event || '-' }}</template>
            </el-table-column>
            <el-table-column label="状态" width="105">
              <template #default="{ row }">
                <el-tag size="small" :type="execStatusType(row.status)">{{ row.status }}</el-tag>
              </template>
            </el-table-column>
            <el-table-column label="关联 Run" width="160">
              <template #default="{ row }">
                <el-button
                  v-if="row.runId"
                  link
                  size="small"
                  type="primary"
                  @click="jumpToRun(row.runId)"
                >
                  {{ String(row.runId).slice(0, 12) }}…
                </el-button>
                <span v-else class="muted">-</span>
              </template>
            </el-table-column>
            <el-table-column label="耗时" width="85">
              <template #default="{ row }">
                <span class="mono">{{ row.durationMs }} ms</span>
              </template>
            </el-table-column>
            <el-table-column prop="reason" label="说明 / 原因" min-width="180" show-overflow-tooltip>
              <template #default="{ row }">{{ row.reason || '-' }}</template>
            </el-table-column>
            <el-table-column label="触发时间" width="175">
              <template #default="{ row }">
                <span class="mono">{{ formatTime(row.startedAt) }}</span>
              </template>
            </el-table-column>
          </el-table>
        </section>
      </el-tab-pane>
    </el-tabs>

    <!-- 新建 Cron 弹窗 -->
    <el-dialog v-model="cronDialogVisible" title="新建 / 更新动态 Cron 定时触发器" width="540px">
      <el-form label-position="top" size="small">
        <el-form-item label="触发器 ID（字母、数字、下划线、连字符）" required>
          <el-input v-model="cronForm.id" placeholder="例如 daily-patrol" />
        </el-form-item>
        <el-form-item label="展示名称">
          <el-input v-model="cronForm.name" placeholder="例如 每日巡检任务" />
        </el-form-item>
        <el-form-item label="目标 Agent" required>
          <el-select v-model="cronForm.agent" style="width: 100%" placeholder="选择 Agent">
            <el-option v-for="ag in studioStore.agents" :key="ag.name" :label="ag.name" :value="ag.name" />
          </el-select>
        </el-form-item>
        <el-form-item label="5 段 Cron 表达式（分 时 日 月 周，支持 @hourly/@daily）" required>
          <el-input v-model="cronForm.schedule" placeholder="例如 */15 * * * * 或 0 9 * * *" />
          <div class="preset-row">
            <el-button link size="small" @click="cronForm.schedule = '*/15 * * * *'">每15分钟</el-button>
            <el-button link size="small" @click="cronForm.schedule = '@hourly'">每小时</el-button>
            <el-button link size="small" @click="cronForm.schedule = '0 9 * * *'">每天09:00</el-button>
            <el-button link size="small" @click="cronForm.schedule = '0 9 * * 1-5'">工作日09:00</el-button>
          </div>
        </el-form-item>
        <el-form-item label="触发输入内容" required>
          <el-input v-model="cronForm.input" type="textarea" :rows="3" placeholder="传给 Agent 的提示词文本" />
        </el-form-item>
        <el-form-item label="执行模式">
          <el-switch v-model="cronForm.async" active-text="异步队列 (submit)" inactive-text="同步等待 (run)" />
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="cronDialogVisible = false">取消</el-button>
        <el-button type="primary" :loading="submitting" @click="submitCron">保存 Cron</el-button>
      </template>
    </el-dialog>

    <!-- 新建 Webhook 弹窗 -->
    <el-dialog v-model="webhookDialogVisible" title="新建 / 更新动态 Webhook 触发器" width="560px">
      <el-form label-position="top" size="small">
        <el-form-item label="Webhook ID（对应 POST /api/ai/triggers/webhooks/:id）" required>
          <el-input v-model="webhookForm.id" placeholder="例如 alert-hook" />
        </el-form-item>
        <el-form-item label="展示名称">
          <el-input v-model="webhookForm.name" placeholder="例如 告警自动分诊" />
        </el-form-item>
        <el-form-item label="目标 Agent" required>
          <el-select v-model="webhookForm.agent" style="width: 100%" placeholder="选择 Agent">
            <el-option v-for="ag in studioStore.agents" :key="ag.name" :label="ag.name" :value="ag.name" />
          </el-select>
        </el-form-item>
        <el-form-item label="HMAC-SHA256 Secret（推荐配置，用于校验 x-webhook-signature）">
          <el-input v-model="webhookForm.secret" type="password" show-password placeholder="留空则需 API 签名或勾选允许免签" />
        </el-form-item>
        <el-form-item label="事件头与白名单（可选，逗号分隔）">
          <div class="two-col">
            <el-input v-model="webhookForm.eventHeader" placeholder="默认 x-webhook-event" />
            <el-input v-model="webhookForm.allowedEventsText" placeholder="如 incident.created,deploy.failed" />
          </div>
        </el-form-item>
        <el-form-item label="输入模板（可选，支持 {{event}} / {{payload.xxx}} / {{body}}）">
          <el-input
            v-model="webhookForm.inputTemplate"
            type="textarea"
            :rows="2"
            placeholder="例如：[{{event}}] {{payload.title}} (severity={{payload.severity}})"
          />
        </el-form-item>
        <el-form-item label="执行模式与安全选项">
          <div class="two-col">
            <el-switch v-model="webhookForm.async" active-text="异步队列" inactive-text="同步执行" />
            <el-switch v-model="webhookForm.allowUnauthenticated" active-text="允许无 Secret 免签" />
          </div>
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="webhookDialogVisible = false">取消</el-button>
        <el-button type="primary" :loading="submitting" @click="submitWebhook">保存 Webhook</el-button>
      </template>
    </el-dialog>
  </div>
</template>

<script setup>
import { onMounted, reactive, ref } from 'vue';
import { useRouter } from 'vue-router';
import { ElMessage, ElMessageBox } from 'element-plus';
import { aiApi } from '../api/ai-client.js';
import { useAiStudioStore } from '../store/studio.js';

const router = useRouter();
const studioStore = useAiStudioStore();

const activeTab = ref('cron');
const loading = ref(false);
const loadingExecs = ref(false);
const submitting = ref(false);
const firingId = ref('');

const cronList = ref([]);
const webhookList = ref([]);
const executions = ref([]);
const execTriggerId = ref('');

const cronDialogVisible = ref(false);
const cronForm = reactive({
  id: '',
  name: '',
  agent: '',
  schedule: '*/15 * * * *',
  input: '',
  async: true,
});

const webhookDialogVisible = ref(false);
const webhookForm = reactive({
  id: '',
  name: '',
  agent: '',
  secret: '',
  eventHeader: '',
  allowedEventsText: '',
  inputTemplate: '',
  async: true,
  allowUnauthenticated: false,
});

function formatTime(iso) {
  if (!iso) return '-';
  try {
    return new Date(iso).toLocaleString();
  } catch (_) {
    return String(iso);
  }
}

function execStatusType(status) {
  if (status === 'succeeded') return 'success';
  if (status === 'submitted') return 'primary';
  if (status === 'skipped') return 'warning';
  return 'danger';
}

function jumpToRun(runId) {
  router.push({ path: '/view/ai-studio/runs', query: { runId } });
}

async function copyEndpoint(endpoint) {
  const full = `${window.location.origin}${endpoint}`;
  try {
    await navigator.clipboard.writeText(full);
    ElMessage.success(`已复制 ${full}`);
  } catch (_) {
    ElMessage.info(full);
  }
}

async function loadTriggers() {
  loading.value = true;
  try {
    const res = await aiApi.listTriggers(studioStore.auth);
    const data = (res && res.data) || {};
    cronList.value = Array.isArray(data.cron) ? data.cron : [];
    webhookList.value = Array.isArray(data.webhooks) ? data.webhooks : [];
  } catch (error) {
    ElMessage.error(error.message || '加载触发器列表失败');
  } finally {
    loading.value = false;
  }
}

async function loadExecutions() {
  loadingExecs.value = true;
  try {
    const res = await aiApi.listTriggerExecutions({
      limit: 50,
      triggerId: execTriggerId.value.trim(),
    }, studioStore.auth);
    executions.value = (res && Array.isArray(res.data)) ? res.data : [];
  } catch (error) {
    ElMessage.error(error.message || '加载执行审计失败');
  } finally {
    loadingExecs.value = false;
  }
}

async function refreshAll() {
  await Promise.all([loadTriggers(), loadExecutions()]);
}

function openCronDialog() {
  cronForm.id = '';
  cronForm.name = '';
  cronForm.agent = (studioStore.agents[0] && studioStore.agents[0].name) || '';
  cronForm.schedule = '*/15 * * * *';
  cronForm.input = '';
  cronForm.async = true;
  cronDialogVisible.value = true;
}

async function submitCron() {
  if (!cronForm.id.trim() || !cronForm.agent || !cronForm.schedule.trim() || !cronForm.input.trim()) {
    ElMessage.warning('请填写完整的 ID、目标 Agent、Cron 表达式与输入内容');
    return;
  }
  submitting.value = true;
  try {
    await aiApi.saveCronTrigger({
      id: cronForm.id.trim(),
      name: cronForm.name.trim() || undefined,
      agent: cronForm.agent,
      schedule: cronForm.schedule.trim(),
      input: cronForm.input.trim(),
      async: cronForm.async,
    }, studioStore.auth);
    cronDialogVisible.value = false;
    ElMessage.success('Cron 触发器已保存');
    await refreshAll();
  } catch (error) {
    ElMessage.error(error.message || '保存 Cron 触发器失败');
  } finally {
    submitting.value = false;
  }
}

async function fireCron(row) {
  firingId.value = row.id;
  try {
    const res = await aiApi.fireCronTrigger(row.id, studioStore.auth);
    const rec = res && res.data;
    ElMessage.success(`已触发 ${row.id} (${(rec && rec.status) || 'ok'})`);
    await refreshAll();
  } catch (error) {
    ElMessage.error(error.message || '手动触发失败');
  } finally {
    firingId.value = '';
  }
}

async function removeCron(row) {
  try {
    await ElMessageBox.confirm(`确认删除动态 Cron 触发器「${row.id}」？`, '删除确认', { type: 'warning' });
    await aiApi.deleteCronTrigger(row.id, studioStore.auth);
    ElMessage.success('已删除 Cron 触发器');
    await refreshAll();
  } catch (_) {
    // cancelled
  }
}

function openWebhookDialog() {
  webhookForm.id = '';
  webhookForm.name = '';
  webhookForm.agent = (studioStore.agents[0] && studioStore.agents[0].name) || '';
  webhookForm.secret = '';
  webhookForm.eventHeader = '';
  webhookForm.allowedEventsText = '';
  webhookForm.inputTemplate = '';
  webhookForm.async = true;
  webhookForm.allowUnauthenticated = false;
  webhookDialogVisible.value = true;
}

async function submitWebhook() {
  if (!webhookForm.id.trim() || !webhookForm.agent) {
    ElMessage.warning('请填写 Webhook ID 与目标 Agent');
    return;
  }
  const allowedEvents = webhookForm.allowedEventsText
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);

  submitting.value = true;
  try {
    await aiApi.saveWebhookTrigger({
      id: webhookForm.id.trim(),
      name: webhookForm.name.trim() || undefined,
      agent: webhookForm.agent,
      secret: webhookForm.secret.trim() || undefined,
      eventHeader: webhookForm.eventHeader.trim() || undefined,
      allowedEvents: allowedEvents.length ? allowedEvents : undefined,
      inputTemplate: webhookForm.inputTemplate.trim() || undefined,
      async: webhookForm.async,
      allowUnauthenticated: webhookForm.allowUnauthenticated,
    }, studioStore.auth);
    webhookDialogVisible.value = false;
    ElMessage.success('Webhook 触发器已保存');
    await refreshAll();
  } catch (error) {
    ElMessage.error(error.message || '保存 Webhook 失败');
  } finally {
    submitting.value = false;
  }
}

async function removeWebhook(row) {
  try {
    await ElMessageBox.confirm(`确认删除动态 Webhook「${row.id}」？`, '删除确认', { type: 'warning' });
    await aiApi.deleteWebhookTrigger(row.id, studioStore.auth);
    ElMessage.success('已删除 Webhook');
    await refreshAll();
  } catch (_) {
    // cancelled
  }
}

onMounted(() => {
  refreshAll();
});
</script>

<style lang="less" scoped>
.triggers-view {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.triggers-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px;
}

.page-title {
  margin: 0 0 4px;
  font-size: 18px;
  font-weight: 600;
  color: #f0f2f5;
}

.head-actions,
.filter-bar,
.preset-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.filter-bar {
  margin-bottom: 10px;
}

.preset-row {
  margin-top: 4px;
}

.panel-card {
  background: #161920;
  border: 1px solid #262932;
  border-radius: 10px;
  padding: 14px 16px;
}

.code-chip {
  padding: 2px 6px;
  border-radius: 4px;
  background: #232732;
  color: #79bbff;
  font-size: 12px;
}

.two-col {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 10px;
  width: 100%;
}

.ml-6 {
  margin-left: 6px;
}

.mono {
  font-family: monospace;
  font-size: 12px;
}

.muted {
  color: #909399;
  font-size: 12px;
}
</style>
