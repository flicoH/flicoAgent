<template>
  <el-drawer
    :model-value="drawer.visible"
    title="引用证据溯源"
    size="520px"
    @close="studioStore.closeCitation"
  >
    <div v-loading="drawer.loading" class="citation-drawer-body">
      <el-descriptions v-if="drawer.citation" :column="1" border size="small" class="meta-box">
        <el-descriptions-item label="引用标记">
          <code>{{ drawer.citation.ref }}</code>
        </el-descriptions-item>
        <el-descriptions-item label="来源文档">
          <code>{{ activeChunk ? activeChunk.docId : drawer.citation.docId }}</code>
        </el-descriptions-item>
        <el-descriptions-item v-if="drawer.citation.score !== undefined" label="相似度 / 重排得分">
          {{ Number(drawer.citation.score).toFixed(4) }}
        </el-descriptions-item>
        <el-descriptions-item v-if="headingPathText" label="标题路径">
          {{ headingPathText }}
        </el-descriptions-item>
        <el-descriptions-item v-if="offsetText" label="原文偏移 (UTF-16)">
          <code>{{ offsetText }}</code>
        </el-descriptions-item>
        <el-descriptions-item v-if="chunkTags.length > 0" label="切片标签">
          <div class="tag-pills">
            <el-tag
              v-for="tag in chunkTags"
              :key="tag"
              size="small"
              :type="tagTypeOf(tag)"
              effect="plain"
            >
              {{ tag }}
            </el-tag>
          </div>
        </el-descriptions-item>
      </el-descriptions>

      <el-alert
        v-if="drawer.error"
        type="warning"
        :closable="false"
        show-icon
        :title="drawer.error"
        class="alert-gap"
      />

      <div v-if="activeChunk" class="chunk-card">
        <div class="section-label">切片正文</div>
        <pre class="chunk-text">{{ activeChunk.text }}</pre>
      </div>

      <div v-if="wikiSources.length > 0" class="wiki-sources">
        <div class="section-label">Wiki 章节原文依据 ({{ wikiSources.length }})</div>
        <div v-for="(src, idx) in wikiSources" :key="src.chunkId || idx" class="source-item">
          <div class="source-meta">
            <code>{{ src.docId }}</code>
            <span v-if="typeof src.start === 'number' && typeof src.end === 'number'">
              [{{ src.start }}, {{ src.end }})
            </span>
          </div>
          <pre class="chunk-text small">{{ src.text }}</pre>
        </div>
      </div>

      <el-empty v-if="!drawer.loading && !activeChunk" description="暂无可展示的切片内容" />
    </div>
  </el-drawer>
</template>

<script setup>
import { computed } from 'vue';
import { useAiStudioStore } from '../store/studio.js';

const studioStore = useAiStudioStore();
const drawer = computed(() => studioStore.citationDrawer);

const activeChunk = computed(() => drawer.value.chunk || drawer.value.fallbackSnapshot || null);

const headingPathText = computed(() => {
  const meta = activeChunk.value && activeChunk.value.meta;
  if (!meta) return '';
  if (Array.isArray(meta.headingPath) && meta.headingPath.length) {
    return meta.headingPath.join(' > ');
  }
  return meta.heading || '';
});

const offsetText = computed(() => {
  const meta = activeChunk.value && activeChunk.value.meta;
  if (meta && typeof meta.start === 'number' && typeof meta.end === 'number') {
    return `[${meta.start}, ${meta.end})`;
  }
  return '';
});

const wikiSources = computed(() => {
  const meta = activeChunk.value && activeChunk.value.meta;
  if (meta && meta.wiki && Array.isArray(meta.wiki.sources)) {
    return meta.wiki.sources;
  }
  return [];
});

const chunkTags = computed(() => {
  const meta = activeChunk.value && activeChunk.value.meta;
  return meta && Array.isArray(meta.tags) ? meta.tags : [];
});

function tagSourceType(tag) {
  const sources = activeChunk.value && activeChunk.value.meta && activeChunk.value.meta.tagSources;
  const source = sources && sources[tag];
  if (source === 'manual') return 'primary';
  if (source === 'rule') return 'success';
  if (source === 'llm') return 'warning';
  return 'info';
}
</script>

<style lang="less" scoped>
.citation-drawer-body {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.drawer-tag-list {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.section-label {
  font-size: 12px;
  font-weight: 600;
  color: #909399;
  margin-bottom: 6px;
  text-transform: uppercase;
}

.chunk-text {
  margin: 0;
  padding: 12px;
  border-radius: 6px;
  background: #14161a;
  border: 1px solid #2b2f3a;
  color: #e5eaf3;
  font-size: 13px;
  line-height: 1.6;
  white-space: pre-wrap;
  word-break: break-word;
  max-height: 360px;
  overflow: auto;

  &.small {
    max-height: 180px;
    font-size: 12px;
  }
}

.source-item {
  margin-bottom: 10px;
}

.source-meta {
  display: flex;
  justify-content: space-between;
  font-size: 12px;
  color: #a3a6ad;
  margin-bottom: 4px;
}

.tag-pills {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}
</style>
