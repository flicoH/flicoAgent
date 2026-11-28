<template>
  <div class="rag-view">
    <el-tabs v-model="activeTab" @tab-change="handleTabChange">
      <!-- Tab 1: 检索召回调试 -->
      <el-tab-pane label="检索召回调试" name="preview">
        <div class="rag-panel">
          <div class="preview-form">
            <div class="query-row">
              <el-input
                v-model="previewQuery"
                placeholder="输入检索问题（将经过切分索引、Metadata ACL 过滤与 Reranker 重排）"
                clearable
                @keyup.enter="runPreview"
              />
              <el-input-number
                v-model="previewTopK"
                :min="1"
                :max="50"
                size="default"
                style="width: 120px;"
                aria-label="TopK"
              />
              <el-button type="primary" :loading="previewLoading" @click="runPreview">
                执行检索
              </el-button>
            </div>

            <el-collapse v-model="filterOpen" class="filter-collapse">
              <el-collapse-item title="Metadata ACL 过滤条件 (可选)" name="acl">
                <div class="filter-grid">
                  <el-input v-model="filterForm.scope" size="small" placeholder="scope (如 tenant-a)" clearable />
                  <el-input v-model="filterForm.department" size="small" placeholder="department (如 finance)" clearable />
                  <el-input v-model="filterForm.tags" size="small" placeholder="tags (逗号分隔，如 policy,hr)" clearable />
                  <el-input v-model="filterForm.docIdPrefix" size="small" placeholder="docIdPrefix (如 policies/)" clearable />
                  <el-input v-model="filterForm.effectiveAt" size="small" placeholder="effectiveAt (ISO8601 时间)" clearable />
                </div>
              </el-collapse-item>
            </el-collapse>
          </div>

          <el-alert
            v-if="previewError"
            type="error"
            :title="previewError"
            :closable="false"
            show-icon
          />

          <div v-if="previewHits.length > 0" class="hits-list">
            <div class="hits-summary">
              共命中 <strong>{{ previewHits.length }}</strong> 条切片
            </div>
            <article v-for="(hit, idx) in previewHits" :key="`${hit.id}-${idx}`" class="hit-card">
              <header class="hit-head">
                <div class="hit-head-left">
                  <el-tag type="primary" size="small" effect="dark">#{{ idx + 1 }}</el-tag>
                  <span class="hit-doc">{{ hit.docId }}</span>
                  <el-tag type="success" size="small" effect="plain">
                    score {{ Number(hit.score || 0).toFixed(4) }}
                  </el-tag>
                  <el-tag v-if="hit.meta && hit.meta.headingPath" type="info" size="small">
                    {{ hit.meta.headingPath }}
                  </el-tag>
                </div>
                <div class="hit-head-right">
                  <span v-if="hit.citation" class="mono muted">{{ hit.citation }}</span>
                  <el-button size="small" type="primary" plain @click="openHitCitation(hit)">
                    切片溯源
                  </el-button>
                </div>
              </header>
              <pre class="hit-text">{{ hit.text }}</pre>
            </article>
          </div>
          <el-empty v-else-if="previewExecuted && !previewLoading" description="未命中符合条件的知识切片" :image-size="56" />
        </div>
      </el-tab-pane>

      <!-- Tab 2: 文档索引管理 -->
      <el-tab-pane label="文档索引管理" name="documents">
        <div class="rag-panel">
          <div class="docs-toolbar">
            <div>
              <span class="docs-title">已索引文档 ({{ documents.length }})</span>
              <span class="muted"> · 删除与重建需要 ingest 权限</span>
            </div>
            <div class="docs-actions">
              <el-button size="small" :loading="docsLoading" @click="loadDocuments">刷新列表</el-button>
              <el-button size="small" type="warning" :loading="rebuilding" @click="handleRebuild">
                全量重建索引
              </el-button>
            </div>
          </div>

          <el-alert
            v-if="rebuildReport"
            type="success"
            :closable="true"
            show-icon
            :title="formatRebuildTitle(rebuildReport)"
            @close="rebuildReport = null"
          />

          <el-table :data="documents" size="small" v-loading="docsLoading">
            <el-table-column prop="docId" label="文档 ID (docId)" min-width="260" show-overflow-tooltip />
            <el-table-column prop="chunks" label="切片数" width="100" align="right" />
            <el-table-column label="操作" width="120" align="right">
              <template #default="{ row }">
                <el-button
                  link
                  type="danger"
                  size="small"
                  @click="handleDeleteDocument(row)"
                >
                  删除索引
                </el-button>
              </template>
            </el-table-column>
          </el-table>
        </div>
      </el-tab-pane>

      <!-- Tab 3: LLM Wiki 浏览器 -->
      <el-tab-pane label="LLM Wiki 浏览器" name="wiki">
        <div class="wiki-layout">
          <aside class="wiki-sidebar">
            <div class="wiki-side-head">
              <span>Wiki 页面 ({{ wikiPages.length }})</span>
              <el-button link size="small" :loading="wikiLoading" @click="loadWikiPages">刷新</el-button>
            </div>
            <el-empty v-if="wikiPages.length === 0 && !wikiLoading" description="暂无 Wiki 页面（需开启 rag.mode='wiki' 并构建）" :image-size="48" />
            <ul v-else class="wiki-list">
              <li
                v-for="page in wikiPages"
                :key="page.id"
                class="wiki-item"
                :class="{ active: activeWikiPage && activeWikiPage.id === page.id }"
                @click="openWikiPage(page.id)"
              >
                <div class="wiki-item-title">{{ page.title }}</div>
                <div class="wiki-item-meta">
                  <span class="mono">{{ page.id }}</span>
                  <span>{{ page.sections }} 节</span>
                </div>
              </li>
            </ul>
          </aside>

          <section class="wiki-main">
            <div v-if="wikiPageLoading">
              <el-skeleton :rows="6" animated />
            </div>
            <el-empty v-else-if="!activeWikiPage" description="在左侧选择一篇 Wiki 页面进行阅读与溯源" :image-size="60" />
            <div v-else class="wiki-article">
              <div
                class="wiki-markdown"
                v-html="renderSafeWikiMarkdown(activeWikiPage.markdown)"
                @click="handleWikiMarkdownClick"
              ></div>

              <div v-if="activeWikiPage.links && activeWikiPage.links.length > 0" class="wiki-links">
                <span class="sub-label">关联页面：</span>
                <el-button
                  v-for="link in activeWikiPage.links"
                  :key="link.id"
                  size="small"
                  plain
                  type="primary"
                  @click="openWikiPage(link.id)"
                >
                  {{ link.title }}
                </el-button>
              </div>

              <div v-if="activeWikiPage.sections && activeWikiPage.sections.length > 0" class="wiki-sources">
                <div class="sub-label">章节原始来源证据</div>
                <el-collapse>
                  <el-collapse-item
                    v-for="sec in activeWikiPage.sections"
                    :key="sec.chunkId"
                    :title="`${sec.heading} (${(sec.sources && sec.sources.length) || 0} 条来源)`"
                    :name="sec.chunkId"
                  >
                    <div
                      v-for="(src, sIdx) in (sec.sources || [])"
                      :key="`${src.chunkId}-${sIdx}`"
                      class="wiki-source-card"
                    >
                      <div class="wiki-source-head">
                        <span class="mono">{{ src.docId }}</span>
                        <el-button
                          link
                          type="primary"
                          size="small"
                          @click="openWikiSource(src)"
                        >
                          定位切片
                        </el-button>
                      </div>
                      <pre class="hit-text">{{ src.text }}</pre>
                    </div>
                  </el-collapse-item>
                </el-collapse>
              </div>
            </div>
          </section>
        </div>
      </el-tab-pane>
    </el-tabs>
  </div>
</template>

<script setup>
import { ref, onMounted } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import { aiApi } from '../api/ai-client.js';
import { useAiStudioStore } from '../store/studio.js';
import { renderSafeWikiMarkdown } from '../utils/markdown.js';

const studioStore = useAiStudioStore();
const activeTab = ref('preview');

// 1. 检索召回调试
const previewQuery = ref('');
const previewTopK = ref(5);
const filterOpen = ref([]);
const filterForm = ref({
  scope: '',
  department: '',
  tags: '',
  docIdPrefix: '',
  effectiveAt: '',
});
const previewLoading = ref(false);
const previewExecuted = ref(false);
const previewError = ref('');
const previewHits = ref([]);

// 2. 文档索引管理
const documents = ref([]);
const docsLoading = ref(false);
const rebuilding = ref(false);
const rebuildReport = ref(null);

// 3. LLM Wiki 浏览器
const wikiPages = ref([]);
const wikiLoading = ref(false);
const activeWikiPage = ref(null);
const wikiPageLoading = ref(false);

function buildFilterPayload() {
  const filter = {};
  if (filterForm.value.scope.trim()) filter.scope = filterForm.value.scope.trim();
  if (filterForm.value.department.trim()) filter.department = filterForm.value.department.trim();
  if (filterForm.value.docIdPrefix.trim()) filter.docIdPrefix = filterForm.value.docIdPrefix.trim();
  if (filterForm.value.effectiveAt.trim()) filter.effectiveAt = filterForm.value.effectiveAt.trim();
  if (filterForm.value.tags.trim()) {
    const tags = filterForm.value.tags
      .split(',')
      .map(s => s.trim())
      .filter(Boolean);
    if (tags.length > 0) filter.tags = tags;
  }
  return Object.keys(filter).length > 0 ? filter : undefined;
}

async function runPreview() {
  const query = previewQuery.value.trim();
  if (!query) {
    ElMessage.warning('请先输入检索问题');
    return;
  }
  previewLoading.value = true;
  previewError.value = '';
  previewExecuted.value = true;
  try {
    const filter = buildFilterPayload();
    const res = await aiApi.previewRag({
      query,
      topK: previewTopK.value,
      ...(filter ? { filter } : {}),
    }, studioStore.auth);
    previewHits.value = (res && res.data && Array.isArray(res.data.hits)) ? res.data.hits : [];
  } catch (error) {
    previewHits.value = [];
    previewError.value = error.message || '检索调试失败';
  } finally {
    previewLoading.value = false;
  }
}

function openHitCitation(hit) {
  if (!hit) return;
  studioStore.openCitation(
    {
      ref: hit.citation || hit.id,
      docId: hit.docId,
      chunkId: hit.id,
      score: hit.score,
    },
    hit,
  );
}

async function loadDocuments() {
  docsLoading.value = true;
  try {
    const res = await aiApi.listRagDocuments(studioStore.auth);
    documents.value = (res && Array.isArray(res.data)) ? res.data : [];
  } catch (error) {
    ElMessage.error(error.message || '加载已索引文档失败');
  } finally {
    docsLoading.value = false;
  }
}

async function handleDeleteDocument(row) {
  try {
    await ElMessageBox.confirm(`确认从向量索引删除文档 "${row.docId}" 吗？（不会删除原始磁盘文件）`, '删除文档索引', {
      type: 'warning',
      confirmButtonText: '确认删除',
      cancelButtonText: '取消',
    });
    await aiApi.deleteRagDocument(row.docId, studioStore.auth);
    ElMessage.success(`已删除文档索引: ${row.docId}`);
    await loadDocuments();
  } catch (error) {
    if (error !== 'cancel') {
      ElMessage.error(error.message || '删除文档索引失败');
    }
  }
}

function formatRebuildTitle(report) {
  if (!report) return '索引重建完成';
  const wikiPart = report.wiki ? ` · Wiki ${report.wiki.pages || 0} 页` : '';
  return `重建完成：入库 ${report.ingested || 0} 篇 / ${report.chunks || 0} 切片，成功 ${report.succeeded || 0}，跳过 ${report.skipped || 0}，失败 ${report.failed || 0}${wikiPart}`;
}

async function handleRebuild() {
  try {
    await ElMessageBox.confirm('将按当前知识源配置全量/增量重建向量索引（及 Wiki），是否继续？', '重建知识库索引', {
      type: 'warning',
      confirmButtonText: '开始重建',
      cancelButtonText: '取消',
    });
  } catch (_) {
    return;
  }

  rebuilding.value = true;
  try {
    const res = await aiApi.rebuildRag(studioStore.auth);
    rebuildReport.value = (res && res.data) || {};
    ElMessage.success('知识库重建已完成');
    await loadDocuments();
  } catch (error) {
    ElMessage.error(error.message || '重建索引失败');
  } finally {
    rebuilding.value = false;
  }
}

async function loadWikiPages() {
  wikiLoading.value = true;
  try {
    const res = await aiApi.listWikiPages(studioStore.auth);
    wikiPages.value = (res && Array.isArray(res.data)) ? res.data : [];
  } catch (error) {
    ElMessage.error(error.message || '加载 Wiki 目录失败');
  } finally {
    wikiLoading.value = false;
  }
}

async function openWikiPage(id) {
  if (!id) return;
  wikiPageLoading.value = true;
  try {
    const res = await aiApi.getWikiPage(id, studioStore.auth);
    activeWikiPage.value = (res && res.data) || null;
  } catch (error) {
    ElMessage.error(error.message || '加载 Wiki 页面失败');
  } finally {
    wikiPageLoading.value = false;
  }
}

function handleWikiMarkdownClick(event) {
  const anchor = event.target && event.target.closest ? event.target.closest('a') : null;
  if (!anchor) return;
  const href = anchor.getAttribute('href') || '';
  const match = /^\.\/page\?id=([^&#]+)/.exec(href);
  if (match) {
    event.preventDefault();
    openWikiPage(decodeURIComponent(match[1]));
  }
}

function openWikiSource(src) {
  if (!src) return;
  studioStore.openCitation(
    {
      ref: src.chunkId,
      docId: src.docId,
      chunkId: src.chunkId,
      score: 1,
    },
    {
      id: src.chunkId,
      docId: src.docId,
      text: src.text,
      meta: { start: src.start, end: src.end, version: src.version },
    },
  );
}

function handleTabChange(name) {
  if (name === 'documents' && documents.value.length === 0) {
    loadDocuments();
  }
  if (name === 'wiki' && wikiPages.value.length === 0) {
    loadWikiPages();
  }
}

onMounted(() => {
  loadDocuments();
});
</script>

<style lang="less" scoped>
.rag-panel {
  background: #161920;
  border: 1px solid #262932;
  border-radius: 10px;
  padding: 16px;
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.query-row {
  display: flex;
  gap: 10px;
  align-items: center;
}

.filter-collapse {
  margin-top: 10px;
}

.filter-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(210px, 1fr));
  gap: 10px;
}

.hits-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.hits-summary {
  font-size: 13px;
  color: #a3a6ad;
}

.hit-card {
  padding: 12px;
  border-radius: 8px;
  background: #12141a;
  border: 1px solid #262932;
}

.hit-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  margin-bottom: 8px;
}

.hit-head-left,
.hit-head-right {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.hit-doc {
  font-weight: 600;
  color: #e5eaf3;
  font-size: 13px;
}

.hit-text {
  margin: 0;
  padding: 10px;
  border-radius: 6px;
  background: #171a21;
  color: #cfd3dc;
  font-size: 12px;
  line-height: 1.6;
  white-space: pre-wrap;
  word-break: break-word;
  max-height: 200px;
  overflow: auto;
}

.docs-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px;
}

.docs-title {
  font-size: 14px;
  font-weight: 600;
}

.docs-actions {
  display: flex;
  gap: 8px;
}

.wiki-layout {
  display: grid;
  grid-template-columns: 280px 1fr;
  gap: 16px;
  align-items: start;
}

.wiki-sidebar,
.wiki-main {
  background: #161920;
  border: 1px solid #262932;
  border-radius: 10px;
  padding: 14px;
}

.wiki-side-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 10px;
  font-size: 13px;
  font-weight: 600;
}

.wiki-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-height: 540px;
  overflow: auto;
}

.wiki-item {
  padding: 10px;
  border-radius: 8px;
  background: #12141a;
  border: 1px solid transparent;
  cursor: pointer;
  transition: all 0.15s ease;

  &:hover {
    border-color: #363b47;
  }

  &.active {
    border-color: #409eff;
    background: rgba(64, 158, 255, 0.12);
  }
}

.wiki-item-title {
  font-size: 13px;
  font-weight: 600;
  color: #e5eaf3;
  margin-bottom: 4px;
}

.wiki-item-meta {
  display: flex;
  justify-content: space-between;
  font-size: 11px;
  color: #909399;
}

.wiki-article {
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.wiki-markdown {
  font-size: 14px;
  line-height: 1.7;
  color: #e5eaf3;

  :deep(h1),
  :deep(h2),
  :deep(h3) {
    color: #f0f2f5;
    margin-top: 14px;
    margin-bottom: 8px;
  }

  :deep(a) {
    color: #79bbff;
  }

  :deep(code) {
    padding: 1px 5px;
    border-radius: 4px;
    background: #232732;
    font-size: 12px;
  }
}

.wiki-links {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  padding-top: 10px;
  border-top: 1px solid #262932;
}

.wiki-source-card {
  margin-bottom: 10px;
}

.wiki-source-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 6px;
}

.sub-label {
  font-size: 12px;
  font-weight: 600;
  color: #a3a6ad;
  margin-bottom: 8px;
}

.mono {
  font-family: monospace;
  font-size: 12px;
}

.muted {
  color: #909399;
}

@media (max-width: 960px) {
  .wiki-layout {
    grid-template-columns: 1fr;
  }
}
</style>
