<template>
  <div class="analytics-view">
    <div class="analytics-head">
      <div>
        <h2 class="page-title">运营监控与配额大盘</h2>
        <span class="muted">基于最近 {{ runs.length }} 条运行记录、实时租户配额与脱敏运行时配置</span>
      </div>
      <el-button size="small" :loading="loading" @click="refreshAll">刷新监控数据</el-button>
    </div>

    <!-- KPI 卡片 -->
    <section class="kpi-grid">
      <div class="kpi-card">
        <div class="kpi-label">样本运行总数</div>
        <div class="kpi-value">{{ metrics.summary.totalRuns }}</div>
        <div class="kpi-sub">
          成功 {{ metrics.summary.succeeded }} · 待批 {{ metrics.summary.waitingApproval }} · 失败 {{ metrics.summary.failed }}
        </div>
      </div>

      <div class="kpi-card">
        <div class="kpi-label">运行成功率</div>
        <div class="kpi-value success">{{ metrics.summary.successRate }}%</div>
        <div class="kpi-sub">按最近运行记录汇总</div>
      </div>

      <div class="kpi-card">
        <div class="kpi-label">累计 Token 消耗</div>
        <div class="kpi-value primary">{{ formatNumber(metrics.summary.totalTokens) }}</div>
        <div class="kpi-sub">
          输入 {{ formatNumber(metrics.summary.inputTokens) }} / 输出 {{ formatNumber(metrics.summary.outputTokens) }}
        </div>
      </div>

      <div class="kpi-card">
        <div class="kpi-label">累计估算费用</div>
        <div class="kpi-value warning">
          {{ metrics.summary.totalCost !== null ? `${metrics.summary.totalCost.toFixed(6)} ${metrics.summary.currency}` : '未配置定价' }}
        </div>
        <div class="kpi-sub">由模型定价表实时核算</div>
      </div>

      <div class="kpi-card">
        <div class="kpi-label">平均模型耗时</div>
        <div class="kpi-value">{{ metrics.summary.avgDurationMs }} ms</div>
        <div class="kpi-sub">仅统计包含耗时指标的运行</div>
      </div>
    </section>

    <!-- 实时租户配额面板 -->
    <section class="panel-card">
      <div class="panel-header">
        <span class="panel-title">当前调用方配额状态 (GET /api/ai/quota)</span>
        <el-tag v-if="quota" :type="quota.enabled ? 'success' : 'info'" size="small" effect="dark">
          {{ quota.enabled ? '配额治理已启用' : '配额治理未启用' }}
        </el-tag>
      </div>

      <el-empty v-if="!quota" description="未获取到配额信息（请检查鉴权或服务端配置）" :image-size="48" />
      <div v-else class="quota-body">
        <div class="quota-meta">
          <span>主体：<code>{{ quota.subject }}</code></span>
          <span>UTC 日期：<code>{{ quota.day }}</code></span>
          <span>重置时间：<code>{{ quota.resetAt }}</code></span>
          <span>今日请求数：<code>{{ (quota.used && quota.used.requests) || 0 }}</code></span>
          <span v-if="quota.limits && quota.limits.qps">QPS 上限：<code>{{ quota.limits.qps }}/s</code></span>
          <span v-if="quota.limits && quota.limits.rpm">RPM 上限：<code>{{ quota.limits.rpm }}/min</code></span>
        </div>

        <div class="quota-bars">
          <div class="quota-bar-item">
            <div class="quota-bar-label">
              <span>每日 Token 配额</span>
              <span class="mono">
                {{ formatNumber((quota.used && quota.used.tokens) || 0) }}
                /
                {{ quota.limits && quota.limits.dailyTokens ? formatNumber(quota.limits.dailyTokens) : '不限' }}
              </span>
            </div>
            <el-progress
              :percentage="tokenQuotaPercent"
              :status="progressStatus(tokenQuotaPercent)"
              :stroke-width="10"
            />
          </div>

          <div class="quota-bar-item">
            <div class="quota-bar-label">
              <span>每日费用配额</span>
              <span class="mono">
                {{ Number((quota.used && quota.used.cost) || 0).toFixed(6) }}
                /
                {{ quota.limits && quota.limits.dailyCost !== undefined ? quota.limits.dailyCost : '不限' }}
              </span>
            </div>
            <el-progress
              :percentage="costQuotaPercent"
              :status="progressStatus(costQuotaPercent)"
              :stroke-width="10"
            />
          </div>
        </div>
      </div>
    </section>

    <!-- ECharts 图表行 -->
    <section class="charts-grid">
      <div class="panel-card">
        <div class="panel-header">
          <span class="panel-title">近期运行 Token 趋势 (Input / Output)</span>
        </div>
        <EchartPanel :option="tokenChartOption" height="280px" />
      </div>

      <div class="panel-card">
        <div class="panel-header">
          <span class="panel-title">近期模型响应耗时 (ms)</span>
        </div>
        <EchartPanel :option="latencyChartOption" height="280px" />
      </div>

      <div class="panel-card">
        <div class="panel-header">
          <span class="panel-title">运行状态分布</span>
        </div>
        <EchartPanel :option="statusChartOption" height="280px" />
      </div>
    </section>

    <!-- 运行时脱敏配置总览 -->
    <section class="panel-card">
      <div class="panel-header">
        <span class="panel-title">运行时脱敏配置总览 (GET /api/ai/agent/config)</span>
      </div>
      <el-empty v-if="!config" description="暂无配置数据" :image-size="48" />
      <el-descriptions v-else :column="2" border size="small">
        <el-descriptions-item label="默认模型 / 可用模型">
          <code>{{ (config.llm && config.llm.default) || '-' }}</code>
          <span v-if="config.llm && config.llm.models && config.llm.models.length" class="muted">
            ({{ config.llm.models.join(', ') }})
          </span>
        </el-descriptions-item>
        <el-descriptions-item label="容灾回退 / 计价模型">
          <span>Fallbacks: {{ (config.llm && config.llm.fallbacks && config.llm.fallbacks.join(', ')) || '无' }}</span>
          <span> · Pricing: {{ (config.llm && config.llm.pricingModels && config.llm.pricingModels.join(', ')) || '无' }}</span>
        </el-descriptions-item>

        <el-descriptions-item label="RAG 模式 / 向量存储">
          <code>{{ (config.rag && config.rag.mode) || '-' }}</code>
          / <code>{{ (config.rag && config.rag.vector && config.rag.vector.driver) || '-' }}</code>
          / source: <code>{{ (config.rag && config.rag.source && config.rag.source.driver) || '-' }}</code>
        </el-descriptions-item>
        <el-descriptions-item label="切分策略 / Rerank / ACL / 打标">
          <span>chunk={{ (config.rag && config.rag.chunk && config.rag.chunk.strategy) || 'fixed' }}</span>
          <span> · rerank={{ (config.rag && config.rag.rerank && config.rag.rerank.enabled) ? config.rag.rerank.provider : 'off' }}</span>
          <span> · acl={{ (config.rag && config.rag.acl && config.rag.acl.enforceScope) ? 'enforced' : 'off' }}</span>
          <span> · tagging={{ (config.rag && config.rag.tagging && config.rag.tagging.enabled) ? `rules:${config.rag.tagging.rulesCount}${config.rag.tagging.llmEnabled ? '+llm' : ''}` : 'off' }}</span>
        </el-descriptions-item>

        <el-descriptions-item label="执行并发 / 迭代上限">
          <span>maxIterations={{ config.maxIterations }}</span>
          <span> · toolConcurrency={{ config.toolConcurrency }}</span>
          <span> · threadEnabled={{ config.threadEnabled ? 'true' : 'false' }}</span>
        </el-descriptions-item>
        <el-descriptions-item label="会话记忆与摘要压缩">
          <span>maxTurns={{ (config.memory && config.memory.maxTurns) || '-' }}</span>
          <span v-if="config.memory && config.memory.maxContextTokens">
            · maxContextTokens={{ config.memory.maxContextTokens }}
          </span>
          <span> · summarization={{ (config.memory && config.memory.summarization && config.memory.summarization.enabled) ? 'on' : 'off' }}</span>
        </el-descriptions-item>

        <el-descriptions-item label="安全护栏与 PII 脱敏">
          <span v-if="config.guardrail">
            enabled={{ config.guardrail.enabled ? 'true' : 'false' }}
            · pii={{ config.guardrail.pii && config.guardrail.pii.enabled ? config.guardrail.pii.mode : 'off' }}
          </span>
          <span v-else class="muted">默认配置</span>
        </el-descriptions-item>
        <el-descriptions-item label="已注册 Agent / Tool">
          <span>Agents: {{ studioStore.agents.length }}</span>
          <span> · Tools: {{ studioStore.tools.length }}</span>
          <span> · MCP: {{ (config.mcp && config.mcp.enabled) ? 'enabled' : 'disabled' }}</span>
        </el-descriptions-item>
      </el-descriptions>
    </section>
  </div>
</template>

<script setup>
import { ref, computed, onMounted } from 'vue';
import { ElMessage } from 'element-plus';
import { aiApi } from '../api/ai-client.js';
import { useAiStudioStore } from '../store/studio.js';
import {
  aggregateRunMetrics,
  buildLatencyChartOption,
  buildStatusPieChartOption,
  buildTokenTrendChartOption,
} from '../utils/studio-metrics.js';
import EchartPanel from '../components/echart-panel.vue';

const studioStore = useAiStudioStore();
const runs = ref([]);
const loading = ref(false);

const quota = computed(() => studioStore.quota);
const config = computed(() => studioStore.config);
const metrics = computed(() => aggregateRunMetrics(runs.value));

const tokenChartOption = computed(() => buildTokenTrendChartOption(metrics.value));
const latencyChartOption = computed(() => buildLatencyChartOption(metrics.value));
const statusChartOption = computed(() => buildStatusPieChartOption(metrics.value));

const tokenQuotaPercent = computed(() => {
  const limit = quota.value && quota.value.limits && quota.value.limits.dailyTokens;
  const used = (quota.value && quota.value.used && quota.value.used.tokens) || 0;
  if (!limit || limit <= 0) return 0;
  return Math.min(100, Math.round((used / limit) * 100));
});

const costQuotaPercent = computed(() => {
  const limit = quota.value && quota.value.limits && quota.value.limits.dailyCost;
  const used = (quota.value && quota.value.used && quota.value.used.cost) || 0;
  if (!limit || limit <= 0) return 0;
  return Math.min(100, Math.round((used / limit) * 100));
});

function progressStatus(pct) {
  if (pct >= 90) return 'exception';
  if (pct >= 70) return 'warning';
  return 'success';
}

function formatNumber(value) {
  return Number(value || 0).toLocaleString('en-US');
}

async function refreshAll() {
  loading.value = true;
  try {
    const [runsRes] = await Promise.all([
      aiApi.listRuns({ limit: 100, offset: 0 }, studioStore.auth),
      studioStore.refreshMetadata(),
    ]);
    runs.value = (runsRes && runsRes.data && Array.isArray(runsRes.data.items)) ? runsRes.data.items : [];
  } catch (error) {
    ElMessage.error(error.message || '加载监控数据失败');
  } finally {
    loading.value = false;
  }
}

onMounted(() => {
  refreshAll();
});
</script>

<style lang="less" scoped>
.analytics-view {
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.analytics-head {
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

.kpi-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(200px, 1fr));
  gap: 12px;
}

.kpi-card {
  padding: 14px 16px;
  border-radius: 10px;
  background: #161920;
  border: 1px solid #262932;
}

.kpi-label {
  font-size: 12px;
  color: #909399;
  margin-bottom: 6px;
}

.kpi-value {
  font-size: 22px;
  font-weight: 700;
  color: #f0f2f5;
  margin-bottom: 4px;

  &.primary {
    color: #409eff;
  }

  &.success {
    color: #67c23a;
  }

  &.warning {
    color: #e6a23c;
  }
}

.kpi-sub {
  font-size: 11px;
  color: #8d9095;
}

.panel-card {
  background: #161920;
  border: 1px solid #262932;
  border-radius: 10px;
  padding: 14px 16px;
}

.panel-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 12px;
}

.panel-title {
  font-size: 14px;
  font-weight: 600;
  color: #e5eaf3;
}

.quota-body {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.quota-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 14px;
  font-size: 12px;
  color: #cfd3dc;

  code {
    padding: 1px 6px;
    border-radius: 4px;
    background: #232732;
    color: #79bbff;
  }
}

.quota-bars {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(280px, 1fr));
  gap: 16px;
}

.quota-bar-label {
  display: flex;
  justify-content: space-between;
  font-size: 12px;
  color: #a3a6ad;
  margin-bottom: 6px;
}

.charts-grid {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 14px;
}

.mono {
  font-family: monospace;
}

.muted {
  color: #909399;
  font-size: 12px;
}

@media (max-width: 1180px) {
  .charts-grid {
    grid-template-columns: 1fr;
  }
}
</style>
