<template>
  <div class="step-timeline">
    <el-empty v-if="!steps || steps.length === 0" description="暂无执行步骤" :image-size="48" />
    <el-collapse v-else v-model="openNames">
      <el-collapse-item
        v-for="(step, idx) in steps"
        :key="`${step.type}-${step.iteration}-${idx}`"
        :name="idx"
      >
        <template #title>
          <div class="step-header">
            <el-tag :type="tagType(step.type)" size="small" effect="dark">{{ step.type }}</el-tag>
            <span class="step-iter">#{{ step.iteration || (idx + 1) }}</span>
            <span v-if="step.name" class="step-name">{{ step.name }}</span>
            <span v-if="step.model" class="step-chip">{{ step.model }}</span>
            <span v-if="typeof step.modelDurationMs === 'number'" class="step-chip">
              {{ step.modelDurationMs }}ms
            </span>
            <span v-if="step.usage && step.usage.totalTokens" class="step-chip">
              {{ step.usage.totalTokens }} tok
            </span>
            <el-tag v-if="step.truncated" type="warning" size="small">truncated</el-tag>
            <el-tag v-if="step.redacted" type="danger" size="small">redacted</el-tag>
            <el-tag v-if="step.error" type="danger" size="small">{{ step.error.code || 'ERROR' }}</el-tag>
          </div>
        </template>

        <div class="step-body">
          <div v-if="step.childRunId" class="step-block">
            <span class="block-label">委派子运行:</span>
            <el-button link type="primary" size="small" @click="$emit('select-run', step.childRunId)">
              查看子运行 {{ step.childRunId }}
            </el-button>
          </div>

          <div v-if="step.input !== undefined" class="step-block">
            <div class="block-label">Input</div>
            <pre class="json-pre">{{ formatPayload(step.input) }}</pre>
          </div>

          <div v-if="step.output !== undefined" class="step-block">
            <div class="block-label">Output</div>
            <pre class="json-pre">{{ formatPayload(step.output) }}</pre>
          </div>

          <div v-if="step.error" class="step-block">
            <div class="block-label error">Error</div>
            <pre class="json-pre error">{{ formatPayload(step.error) }}</pre>
          </div>
        </div>
      </el-collapse-item>
    </el-collapse>
  </div>
</template>

<script setup>
import { ref } from 'vue';

defineProps({
  steps: {
    type: Array,
    default: () => [],
  },
});

defineEmits(['select-run']);
const openNames = ref([]);

function tagType(type) {
  if (type === 'final') return 'success';
  if (type === 'tool' || type === 'skill') return 'primary';
  if (type === 'fallback' || type === 'approval') return 'warning';
  if (type === 'guardrail') return 'danger';
  return 'info';
}

function formatPayload(value) {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch (_) {
    return String(value);
  }
}
</script>

<style lang="less" scoped>
.step-header {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  font-size: 12px;
}

.step-iter {
  color: #909399;
  font-family: monospace;
}

.step-name {
  font-weight: 600;
  color: #e5eaf3;
}

.step-chip {
  padding: 1px 6px;
  border-radius: 4px;
  background: #252932;
  color: #a3a6ad;
  font-family: monospace;
  font-size: 11px;
}

.step-body {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.block-label {
  font-size: 11px;
  font-weight: 600;
  color: #909399;
  margin-bottom: 4px;
  text-transform: uppercase;

  &.error {
    color: #f56c6c;
  }
}

.json-pre {
  margin: 0;
  padding: 8px 10px;
  border-radius: 6px;
  background: #14161a;
  border: 1px solid #2b2f3a;
  color: #cfd3dc;
  font-size: 12px;
  line-height: 1.5;
  white-space: pre-wrap;
  word-break: break-word;
  max-height: 240px;
  overflow: auto;

  &.error {
    border-color: rgba(245, 108, 108, 0.45);
    color: #fab6b6;
  }
}
</style>
