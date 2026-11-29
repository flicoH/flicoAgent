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
                    {{ Array.isArray(hit.meta.headingPath) ? hit.meta.headingPath.join(' > ') : hit.meta.headingPath }}
                  </el-tag>
                </div>
                <div class="hit-head-right">
                  <span v-if="hit.citation" class="mono muted">{{ hit.citation }}</span>
                  <el-button size="small" type="primary" plain @click="openHitCitation(hit)">
                    切片溯源
                  </el-button>
                </div>
              </header>
              <div v-if="hit.meta && Array.isArray(hit.meta.tags) && hit.meta.tags.length > 0" class="hit-tags">
                <el-tag
                  v-for="tag in hit.meta.tags"
                  :key="tag"
                  size="small"
                  :type="tagBadgeType(hit.meta.tagSources && hit.meta.tagSources[tag])"
                  effect="plain"
                  class="clickable-tag"
                  @click="appendTagFilter(tag)"
                >
                  {{ tag }}
                </el-tag>
              </div>
              <pre class="hit-text">{{ hit.text }}</pre>
            </article>
          </div>
          <el-empty v-else-if="previewExecuted && !previewLoading" description="未命中符合条件的知识切片" :image-size="56" />
        </div>
      </el-tab-pane>

      <!-- Tab 2: 文档索引管理与增量入库 -->
      <el-tab-pane label="文档索引管理" name="documents">
        <div class="rag-panel">
          <div class="docs-toolbar">
            <div>
              <span class="docs-title">已索引文档 ({{ documents.length }})</span>
              <span class="muted"> · 支持 PDF / DOCX / XLSX / CSV / HTML / MD / TXT / JSON 增量入库与在线打标</span>
            </div>
            <div class="docs-actions">
              <el-button size="small" type="primary" @click="openUploadDialog">
                上传 / 增量入库
              </el-button>
              <el-button size="small" :loading="docsLoading" @click="loadDocuments">刷新列表</el-button>
              <el-button size="small" type="success" :loading="asyncStarting" @click="handleAsyncRebuild">
                异步重建 (带进度)
              </el-button>
              <el-button size="small" type="warning" :loading="rebuilding" @click="handleRebuild">
                同步重建
              </el-button>
            </div>
          </div>

          <!-- 异步重建实时进度条 -->
          <div v-if="activeRebuildJob" class="job-progress-card">
            <div class="job-head">
              <div class="job-head-left">
                <el-tag :type="jobStatusType(activeRebuildJob.status)" size="small" effect="dark">
                  {{ jobStatusLabel(activeRebuildJob.status) }}
                </el-tag>
                <span class="mono muted">{{ activeRebuildJob.jobId }}</span>
                <span class="job-phase">阶段：{{ jobPhaseLabel(activeRebuildJob.phase) }}</span>
                <span v-if="activeRebuildJob.totalDocuments > 0" class="muted">
                  ({{ activeRebuildJob.processedDocuments }} / {{ activeRebuildJob.totalDocuments }} 篇)
                </span>
                <span v-if="activeRebuildJob.currentDocId" class="mono muted">
                  · {{ activeRebuildJob.currentDocId }}
                </span>
              </div>
              <el-button
                v-if="activeRebuildJob.status === 'succeeded' || activeRebuildJob.status === 'failed'"
                link
                size="small"
                @click="activeRebuildJob = null"
              >
                关闭
              </el-button>
            </div>
            <el-progress
              :percentage="Number(activeRebuildJob.progress || 0)"
              :status="activeRebuildJob.status === 'failed' ? 'exception' : (activeRebuildJob.status === 'succeeded' ? 'success' : undefined)"
            />
            <div v-if="activeRebuildJob.error" class="job-error">{{ activeRebuildJob.error }}</div>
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
            <el-table-column prop="docId" label="文档 ID (docId)" min-width="220" show-overflow-tooltip />
            <el-table-column label="格式" width="84" align="center">
              <template #default="{ row }">
                <el-tag size="small" type="info" effect="plain">
                  {{ (row.format || 'txt').toUpperCase() }}
                </el-tag>
              </template>
            </el-table-column>
            <el-table-column prop="chunks" label="切片数" width="84" align="right" />
            <el-table-column label="文档与切片标签" min-width="240">
              <template #default="{ row }">
                <div v-if="Array.isArray(row.tags) && row.tags.length > 0" class="table-tags">
                  <el-tag
                    v-for="tag in row.tags.slice(0, 6)"
                    :key="tag"
                    size="small"
                    :type="tagBadgeType(row.tagSources && row.tagSources[tag])"
                    effect="plain"
                  >
                    {{ tag }}
                  </el-tag>
                  <el-tag v-if="row.tags.length > 6" size="small" type="info">
                    +{{ row.tags.length - 6 }}
                  </el-tag>
                </div>
                <span v-else class="muted">暂无标签</span>
              </template>
            </el-table-column>
            <el-table-column label="操作" width="170" align="right">
              <template #default="{ row }">
                <el-button
                  link
                  type="primary"
                  size="small"
                  @click="openTaggingDrawer(row)"
                >
                  在线打标
                </el-button>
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

      <!-- Tab 3: 标签总览与打标规则 -->
      <el-tab-pane label="标签与打标规则" name="tags">
        <div class="rag-panel">
          <div class="docs-toolbar">
            <div>
              <span class="docs-title">知识库标签总览 ({{ tagCatalog.length }})</span>
              <span class="muted"> · 颜色来源：蓝=人工 / 绿=规则 / 黄=LLM / 灰=Frontmatter</span>
            </div>
            <div class="docs-actions">
              <el-button size="small" :loading="tagsLoading" @click="loadTagOverview">刷新标签与规则</el-button>
              <el-button
                size="small"
                type="success"
                :loading="batchAutoTagging"
                @click="runBatchAutoTag('rules', true)"
              >
                全库规则试跑 (Dry Run)
              </el-button>
              <el-button
                size="small"
                type="primary"
                :loading="batchAutoTagging"
                @click="runBatchAutoTag('both', false)"
              >
                全库自动打标
              </el-button>
            </div>
          </div>

          <el-alert
            v-if="batchAutoTagReport"
            type="info"
            :closable="true"
            show-icon
            :title="formatBatchAutoTagSummary(batchAutoTagReport)"
            @close="batchAutoTagReport = null"
          />

          <div class="tag-legend-box" v-if="taggingConfig">
            <div class="config-pill-row">
              <el-tag :type="taggingConfig.enabled ? 'success' : 'info'" size="small">
                入库自动打标: {{ taggingConfig.enabled ? '已启用' : '未启用' }}
              </el-tag>
              <el-tag type="success" size="small" effect="plain">
                规则数: {{ (taggingConfig.rules && taggingConfig.rules.length) || 0 }}
              </el-tag>
              <el-tag :type="taggingConfig.llm && taggingConfig.llm.enabled ? 'warning' : 'info'" size="small" effect="plain">
                LLM 自动打标: {{ taggingConfig.llm && taggingConfig.llm.enabled ? `已启用 (${taggingConfig.llm.level})` : '未启用' }}
              </el-tag>
              <el-tag
                v-if="taggingConfig.llm && taggingConfig.llm.taxonomy && taggingConfig.llm.taxonomy.length > 0"
                type="info"
                size="small"
                effect="plain"
              >
                词表 Taxonomy: {{ taggingConfig.llm.taxonomy.join(', ') }}
              </el-tag>
            </div>
          </div>

          <el-table :data="tagCatalog" size="small" v-loading="tagsLoading">
            <el-table-column label="标签" min-width="180">
              <template #default="{ row }">
                <el-tag size="small" :type="tagBadgeType(row.sources && row.sources[0])" effect="plain">
                  {{ row.tag }}
                </el-tag>
              </template>
            </el-table-column>
            <el-table-column prop="docs" label="覆盖文档数" width="110" align="right" />
            <el-table-column prop="chunks" label="覆盖切片数" width="110" align="right" />
            <el-table-column label="标签来源" min-width="180">
              <template #default="{ row }">
                <div class="table-tags">
                  <el-tag
                    v-for="src in (row.sources || [])"
                    :key="src"
                    size="small"
                    :type="tagBadgeType(src)"
                    effect="dark"
                  >
                    {{ sourceLabel(src) }}
                  </el-tag>
                </div>
              </template>
            </el-table-column>
            <el-table-column label="操作" width="130" align="right">
              <template #default="{ row }">
                <el-button link type="primary" size="small" @click="jumpSearchByTag(row.tag)">
                  按标签检索
                </el-button>
              </template>
            </el-table-column>
          </el-table>

          <div v-if="taggingConfig && taggingConfig.rules && taggingConfig.rules.length > 0" class="rules-section">
            <div class="sub-label">服务端已配置规则打标器 ({{ taggingConfig.rules.length }})</div>
            <el-table :data="taggingConfig.rules" size="small">
              <el-table-column prop="id" label="规则 ID" width="140" />
              <el-table-column prop="scope" label="作用层级" width="90" />
              <el-table-column label="输出标签" min-width="160">
                <template #default="{ row }">
                  <div class="table-tags">
                    <el-tag v-for="t in (row.tags || [])" :key="t" size="small" type="success" effect="plain">
                      {{ t }}
                    </el-tag>
                  </div>
                </template>
              </el-table-column>
              <el-table-column label="匹配条件" min-width="260">
                <template #default="{ row }">
                  <span class="mono muted">{{ describeTagRule(row) }}</span>
                </template>
              </el-table-column>
            </el-table>
          </div>
        </div>
      </el-tab-pane>

      <!-- Tab 4: LLM Wiki 浏览器 -->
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

    <!-- 弹窗：多格式上传与单文档增量入库 -->
    <el-dialog
      v-model="uploadDialogVisible"
      title="上传 / 单文档增量入库"
      width="620px"
      destroy-on-close
    >
      <div class="upload-form">
        <el-radio-group v-model="uploadForm.mode" size="small">
          <el-radio-button label="file">上传文件 (PDF / DOCX / XLSX / CSV / HTML / MD / TXT)</el-radio-button>
          <el-radio-button label="text">在线粘贴文本</el-radio-button>
        </el-radio-group>

        <div v-if="uploadForm.mode === 'file'" class="file-picker-box">
          <input
            type="file"
            accept=".pdf,.docx,.xlsx,.csv,.tsv,.html,.htm,.md,.markdown,.txt,.json"
            @change="handleFileSelected"
          />
          <div v-if="uploadForm.filename" class="muted mono">
            已选择：{{ uploadForm.filename }} ({{ uploadForm.fileSizeLabel }})
          </div>
        </div>

        <el-input
          v-model="uploadForm.docId"
          size="small"
          placeholder="文档 ID（如 policies/handbook.pdf 或 notes/guide.md）"
        />

        <el-input
          v-if="uploadForm.mode === 'text'"
          v-model="uploadForm.content"
          type="textarea"
          :rows="6"
          placeholder="粘贴 Markdown / 纯文本 / CSV / JSON 正文（支持顶部 YAML Frontmatter）"
        />

        <div class="upload-meta-grid">
          <el-input v-model="uploadForm.scope" size="small" placeholder="可选 metadata.scope (如 tenant-a)" clearable />
          <el-input v-model="uploadForm.department" size="small" placeholder="可选 metadata.department (如 finance)" clearable />
        </div>

        <el-input
          v-model="uploadForm.tags"
          size="small"
          placeholder="可选人工标签（逗号分隔，如 policy, 财务制度）"
          clearable
        />

        <div class="upload-switches">
          <el-checkbox v-model="uploadForm.enableRules">入库时启用规则打标</el-checkbox>
          <el-checkbox v-model="uploadForm.enableLlm">入库时启用 LLM 自动打标</el-checkbox>
          <el-checkbox v-model="uploadForm.persistSource">同时写回源文件目录/表</el-checkbox>
        </div>

        <el-alert
          v-if="uploadResult"
          type="success"
          :closable="false"
          show-icon
          :title="`入库成功：${uploadResult.docId} (${uploadResult.format.toUpperCase()}) · ${uploadResult.chunks} 个切片 · 标签 [${(uploadResult.tags || []).join(', ')}]`"
        />
      </div>
      <template #footer>
        <el-button @click="uploadDialogVisible = false">关闭</el-button>
        <el-button type="primary" :loading="uploading" @click="submitUploadDocument">
          开始增量入库
        </el-button>
      </template>
    </el-dialog>

    <!-- 抽屉：文档与切片在线打标 -->
    <el-drawer
      v-model="tagDrawer.visible"
      :title="`在线打标 · ${tagDrawer.docId}`"
      size="680px"
    >
      <div class="tagging-drawer-body" v-loading="tagDrawer.loading">
        <!-- 1. 文档级人工标签 -->
        <section class="drawer-section">
          <div class="section-head">
            <span class="sub-label">文档级标签（原地更新全部切片，无需重新向量化）</span>
            <el-button size="small" type="primary" :loading="tagDrawer.savingDoc" @click="saveDocumentTags">
              保存文档标签
            </el-button>
          </div>
          <div class="editable-tags">
            <el-tag
              v-for="tag in tagDrawer.docTags"
              :key="tag"
              closable
              size="small"
              :type="tagBadgeType(tagDrawer.docTagSources[tag])"
              @close="removeDocTag(tag)"
            >
              {{ tag }}
              <span v-if="tagDrawer.docTagSources[tag]" class="tag-src-hint">
                ({{ sourceLabel(tagDrawer.docTagSources[tag]) }})
              </span>
            </el-tag>
            <span v-if="tagDrawer.docTags.length === 0" class="muted">暂无文档标签</span>
          </div>
          <div class="add-tag-row">
            <el-input
              v-model="tagDrawer.newDocTag"
              size="small"
              placeholder="输入新标签后回车或点击添加（支持逗号批量输入）"
              @keyup.enter="addDocTagInput"
            />
            <el-button size="small" @click="addDocTagInput">添加</el-button>
          </div>
        </section>

        <!-- 2. 在线自动打标（规则打标器 / LLM 自动打标） -->
        <section class="drawer-section">
          <div class="section-head">
            <span class="sub-label">在线自动打标（规则打标器 / LLM 自动提取）</span>
          </div>
          <div class="auto-tag-controls">
            <el-select v-model="tagDrawer.autoEngine" size="small" style="width: 150px;">
              <el-option label="规则 + LLM" value="both" />
              <el-option label="仅规则打标器" value="rules" />
              <el-option label="仅 LLM 自动打标" value="llm" />
            </el-select>
            <el-select v-model="tagDrawer.autoLevel" size="small" style="width: 130px;">
              <el-option label="文档 + 切片" value="both" />
              <el-option label="仅文档级" value="doc" />
              <el-option label="仅切片级" value="chunk" />
            </el-select>
            <el-select v-model="tagDrawer.autoMode" size="small" style="width: 130px;">
              <el-option label="合并保留旧标" value="merge" />
              <el-option label="重算自动标签" value="replace" />
            </el-select>
          </div>

          <el-collapse v-model="tagDrawer.advancedOpen" class="mini-collapse">
            <el-collapse-item title="临时规则 / LLM 词表配置 (可选)" name="adhoc">
              <div class="adhoc-grid">
                <el-input
                  v-model="tagDrawer.adhocKeywords"
                  size="small"
                  placeholder="临时规则关键词（逗号分隔，如 报销, 发票）"
                />
                <el-input
                  v-model="tagDrawer.adhocRuleTags"
                  size="small"
                  placeholder="临时规则命中后打标（逗号分隔，如 finance, expense）"
                />
                <el-input
                  v-model="tagDrawer.adhocTaxonomy"
                  size="small"
                  placeholder="LLM 候选词表 Taxonomy（逗号分隔，如 policy, security, billing）"
                />
              </div>
            </el-collapse-item>
          </el-collapse>

          <div class="auto-tag-buttons">
            <el-button size="small" :loading="tagDrawer.runningAuto" @click="runDocAutoTag(true)">
              试跑预览 (Dry Run)
            </el-button>
            <el-button size="small" type="success" :loading="tagDrawer.runningAuto" @click="runDocAutoTag(false)">
              执行并应用标签
            </el-button>
          </div>

          <div v-if="tagDrawer.autoPreview" class="auto-preview-box">
            <div class="muted">
              {{ tagDrawer.autoPreview.dryRun ? '试跑预览' : '已应用' }} · 引擎: {{ tagDrawer.autoPreview.engine }}
              <span v-if="!tagDrawer.autoPreview.dryRun"> · 已更新 {{ tagDrawer.autoPreview.updatedChunks }} 个切片</span>
            </div>
            <div v-for="docRep in (tagDrawer.autoPreview.documents || [])" :key="docRep.docId" class="preview-doc-row">
              <div>
                新增标签：
                <el-tag v-for="t in (docRep.addedTags || [])" :key="t" size="small" type="success" effect="dark" style="margin-right: 4px;">
                  +{{ t }}
                </el-tag>
                <span v-if="!docRep.addedTags || docRep.addedTags.length === 0" class="muted">无新增标签</span>
              </div>
              <div v-if="docRep.matchedRules && docRep.matchedRules.length > 0" class="muted mono">
                命中规则：{{ docRep.matchedRules.join(', ') }}
              </div>
            </div>
          </div>
        </section>

        <!-- 3. 切片级在线打标 -->
        <section class="drawer-section">
          <div class="section-head">
            <span class="sub-label">切片级在线打标 ({{ tagDrawer.chunks.length }} 个切片)</span>
          </div>
          <el-empty v-if="tagDrawer.chunks.length === 0 && !tagDrawer.loading" description="该文档暂无切片" :image-size="48" />
          <div v-else class="chunk-tag-list">
            <div v-for="(chunk, idx) in tagDrawer.chunks" :key="chunk.id" class="chunk-tag-card">
              <div class="chunk-tag-head">
                <div class="hit-head-left">
                  <el-tag size="small" type="info">#{{ idx + 1 }}</el-tag>
                  <span v-if="chunk.meta && chunk.meta.heading" class="hit-doc">{{ chunk.meta.heading }}</span>
                  <span class="mono muted">{{ chunk.id.slice(0, 12) }}</span>
                </div>
                <el-button
                  link
                  size="small"
                  type="success"
                  @click="runSingleChunkAutoTag(chunk)"
                >
                  智能提取本片标签
                </el-button>
              </div>
              <div class="chunk-snippet">{{ chunk.text.slice(0, 180) }}{{ chunk.text.length > 180 ? '…' : '' }}</div>
              <div class="editable-tags">
                <el-tag
                  v-for="tag in chunkTagsOf(chunk)"
                  :key="tag"
                  closable
                  size="small"
                  :type="tagBadgeType(chunk.meta && chunk.meta.tagSources && chunk.meta.tagSources[tag])"
                  @close="removeChunkTag(chunk, tag)"
                >
                  {{ tag }}
                </el-tag>
                <el-input
                  v-model="chunkTagInputs[chunk.id]"
                  size="small"
                  placeholder="+ 新增切片标签回车"
                  style="width: 150px;"
                  @keyup.enter="addChunkTag(chunk)"
                />
              </div>
            </div>
          </div>
        </section>
      </div>
    </el-drawer>
  </div>
</template>

<script setup>
import { ref, reactive, onMounted, onBeforeUnmount } from 'vue';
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

// 2. 文档索引管理 + 异步重建
const documents = ref([]);
const docsLoading = ref(false);
const rebuilding = ref(false);
const asyncStarting = ref(false);
const rebuildReport = ref(null);
const activeRebuildJob = ref(null);
let jobPollTimer = null;

// 3. 上传 / 单文档增量入库弹窗
const uploadDialogVisible = ref(false);
const uploading = ref(false);
const uploadResult = ref(null);
const uploadForm = reactive({
  mode: 'file',
  docId: '',
  filename: '',
  mimeType: '',
  fileSizeLabel: '',
  contentBase64: '',
  content: '',
  scope: '',
  department: '',
  tags: '',
  enableRules: true,
  enableLlm: false,
  persistSource: false,
});

// 4. 在线打标抽屉
const tagDrawer = reactive({
  visible: false,
  loading: false,
  savingDoc: false,
  runningAuto: false,
  docId: '',
  docTags: [],
  docTagSources: {},
  newDocTag: '',
  autoEngine: 'both',
  autoLevel: 'both',
  autoMode: 'merge',
  advancedOpen: [],
  adhocKeywords: '',
  adhocRuleTags: '',
  adhocTaxonomy: '',
  autoPreview: null,
  chunks: [],
});
const chunkTagInputs = reactive({});

// 5. 标签总览与规则
const tagCatalog = ref([]);
const taggingConfig = ref(null);
const tagsLoading = ref(false);
const batchAutoTagging = ref(false);
const batchAutoTagReport = ref(null);

// 6. LLM Wiki 浏览器
const wikiPages = ref([]);
const wikiLoading = ref(false);
const activeWikiPage = ref(null);
const wikiPageLoading = ref(false);

function tagBadgeType(source) {
  if (source === 'manual') return 'primary';
  if (source === 'rule') return 'success';
  if (source === 'llm') return 'warning';
  return 'info';
}

function sourceLabel(source) {
  const map = {
    manual: '人工',
    rule: '规则',
    llm: 'LLM',
    frontmatter: 'FM',
    parser: '解析器',
    custom: '自定义',
  };
  return map[source] || source || '未知';
}

function splitCsvInput(value) {
  return String(value || '')
    .split(/[,，\n]+/)
    .map(s => s.trim())
    .filter(Boolean);
}

function buildFilterPayload() {
  const filter = {};
  if (filterForm.value.scope.trim()) filter.scope = filterForm.value.scope.trim();
  if (filterForm.value.department.trim()) filter.department = filterForm.value.department.trim();
  if (filterForm.value.docIdPrefix.trim()) filter.docIdPrefix = filterForm.value.docIdPrefix.trim();
  if (filterForm.value.effectiveAt.trim()) filter.effectiveAt = filterForm.value.effectiveAt.trim();
  if (filterForm.value.tags.trim()) {
    const tags = splitCsvInput(filterForm.value.tags);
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

function appendTagFilter(tag) {
  const existing = splitCsvInput(filterForm.value.tags);
  if (!existing.includes(tag)) {
    existing.push(tag);
    filterForm.value.tags = existing.join(', ');
  }
  if (!filterOpen.value.includes('acl')) {
    filterOpen.value.push('acl');
  }
}

function jumpSearchByTag(tag) {
  filterForm.value.tags = tag;
  if (!filterOpen.value.includes('acl')) {
    filterOpen.value.push('acl');
  }
  activeTab.value = 'preview';
  if (previewQuery.value.trim()) {
    runPreview();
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
    const res = await aiApi.listRagDocuments(studioStore.auth, { includeMeta: true });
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
  const succeeded = Array.isArray(report.succeeded) ? report.succeeded.length : (report.succeeded || 0);
  const skipped = Array.isArray(report.skipped) ? report.skipped.length : (report.skipped || 0);
  const failed = Array.isArray(report.failed) ? report.failed.length : (report.failed || 0);
  const wikiPart = report.wiki ? ` · Wiki ${report.wiki.pages || 0} 页` : '';
  return `重建完成：入库 ${report.ingested || 0} 篇 / ${report.chunks || 0} 切片，成功 ${succeeded}，跳过 ${skipped}，失败 ${failed}${wikiPart}`;
}

async function handleRebuild() {
  try {
    await ElMessageBox.confirm('将按当前知识源配置全量同步重建向量索引（及 Wiki），是否继续？', '重建知识库索引', {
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

function stopJobPolling() {
  if (jobPollTimer) {
    clearInterval(jobPollTimer);
    jobPollTimer = null;
  }
}

function jobStatusType(status) {
  if (status === 'succeeded') return 'success';
  if (status === 'failed') return 'danger';
  if (status === 'running') return 'primary';
  return 'info';
}

function jobStatusLabel(status) {
  const map = {
    queued: '排队中',
    running: '执行中',
    succeeded: '已完成',
    failed: '失败',
  };
  return map[status] || status;
}

function jobPhaseLabel(phase) {
  const map = {
    queued: '排队',
    scanning: '扫描源文件',
    indexing: '解析/打标/向量化',
    wiki: '编译 Wiki',
    syncing: '原子发布索引',
    completed: '完成',
    failed: '失败',
  };
  return map[phase] || phase;
}

async function handleAsyncRebuild() {
  asyncStarting.value = true;
  try {
    const res = await aiApi.rebuildRagAsync(studioStore.auth);
    activeRebuildJob.value = res && res.data ? res.data : null;
    if (activeRebuildJob.value && activeRebuildJob.value.jobId) {
      ElMessage.success('已提交异步重建任务');
      startJobPolling(activeRebuildJob.value.jobId);
    }
  } catch (error) {
    ElMessage.error(error.message || '提交异步重建失败');
  } finally {
    asyncStarting.value = false;
  }
}

function startJobPolling(jobId) {
  stopJobPolling();
  jobPollTimer = setInterval(async () => {
    try {
      const res = await aiApi.getRagRebuildJob(jobId, studioStore.auth);
      const job = res && res.data;
      if (!job) return;
      activeRebuildJob.value = job;
      if (job.status === 'succeeded' || job.status === 'failed') {
        stopJobPolling();
        if (job.status === 'succeeded' && job.result) {
          rebuildReport.value = job.result;
          ElMessage.success('异步知识库重建已完成');
          await loadDocuments();
        } else if (job.status === 'failed') {
          ElMessage.error(job.error || '异步重建失败');
        }
      }
    } catch (_) {
      stopJobPolling();
    }
  }, 600);
}

// ============================================================================
// 上传与单文档增量入库
// ============================================================================

function openUploadDialog() {
  uploadForm.mode = 'file';
  uploadForm.docId = '';
  uploadForm.filename = '';
  uploadForm.mimeType = '';
  uploadForm.fileSizeLabel = '';
  uploadForm.contentBase64 = '';
  uploadForm.content = '';
  uploadForm.scope = '';
  uploadForm.department = '';
  uploadForm.tags = '';
  uploadForm.enableRules = true;
  uploadForm.enableLlm = false;
  uploadForm.persistSource = false;
  uploadResult.value = null;
  uploadDialogVisible.value = true;
}

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode.apply(null, slice);
  }
  return btoa(binary);
}

async function handleFileSelected(event) {
  const file = event && event.target && event.target.files && event.target.files[0];
  if (!file) return;
  try {
    const buffer = await file.arrayBuffer();
    uploadForm.filename = file.name;
    uploadForm.mimeType = file.type || '';
    uploadForm.fileSizeLabel = `${(file.size / 1024).toFixed(1)} KB`;
    uploadForm.contentBase64 = arrayBufferToBase64(buffer);
    if (!uploadForm.docId.trim()) {
      uploadForm.docId = file.name;
    }
  } catch (error) {
    ElMessage.error(error.message || '读取本地文件失败');
  }
}

async function submitUploadDocument() {
  const docId = uploadForm.docId.trim();
  if (!docId) {
    ElMessage.warning('请填写文档 ID (docId)');
    return;
  }
  const payload = {
    docId,
    autoTag: {
      rules: uploadForm.enableRules,
      llm: uploadForm.enableLlm,
    },
    persistSource: uploadForm.persistSource,
  };

  if (uploadForm.mode === 'file') {
    if (!uploadForm.contentBase64) {
      ElMessage.warning('请先选择需要上传的文档文件');
      return;
    }
    payload.contentBase64 = uploadForm.contentBase64;
    if (uploadForm.filename) payload.filename = uploadForm.filename;
    if (uploadForm.mimeType) payload.mimeType = uploadForm.mimeType;
  } else {
    if (!uploadForm.content.trim()) {
      ElMessage.warning('请先粘贴文档内容');
      return;
    }
    payload.content = uploadForm.content;
  }

  const metadata = {};
  if (uploadForm.scope.trim()) metadata.scope = uploadForm.scope.trim();
  if (uploadForm.department.trim()) metadata.department = uploadForm.department.trim();
  if (Object.keys(metadata).length > 0) payload.metadata = metadata;

  const manualTags = splitCsvInput(uploadForm.tags);
  if (manualTags.length > 0) payload.tags = manualTags;

  uploading.value = true;
  uploadResult.value = null;
  try {
    const res = await aiApi.upsertRagDocument(payload, studioStore.auth);
    uploadResult.value = res && res.data ? res.data : null;
    ElMessage.success(`文档 "${docId}" 增量入库成功`);
    await loadDocuments();
  } catch (error) {
    ElMessage.error(error.message || '单文档增量入库失败');
  } finally {
    uploading.value = false;
  }
}

// ============================================================================
// 在线打标抽屉（文档级 / 切片级 / 规则与 LLM 试跑）
// ============================================================================

function chunkTagsOf(chunk) {
  return (chunk && chunk.meta && Array.isArray(chunk.meta.tags)) ? chunk.meta.tags : [];
}

async function openTaggingDrawer(row) {
  tagDrawer.docId = row.docId;
  tagDrawer.docTags = Array.isArray(row.tags) ? [...row.tags] : [];
  tagDrawer.docTagSources = row.tagSources ? { ...row.tagSources } : {};
  tagDrawer.newDocTag = '';
  tagDrawer.autoPreview = null;
  tagDrawer.chunks = [];
  tagDrawer.visible = true;
  await refreshDrawerChunks();
}

async function refreshDrawerChunks() {
  if (!tagDrawer.docId) return;
  tagDrawer.loading = true;
  try {
    const res = await aiApi.listRagChunks({ docId: tagDrawer.docId, limit: 200 }, studioStore.auth);
    const items = (res && res.data && Array.isArray(res.data.items)) ? res.data.items : [];
    tagDrawer.chunks = items;
    if (items.length > 0 && items[0].meta) {
      const firstMeta = items[0].meta;
      if (Array.isArray(firstMeta.docTags)) {
        tagDrawer.docTags = [...firstMeta.docTags];
      } else if (Array.isArray(firstMeta.tags)) {
        tagDrawer.docTags = [...firstMeta.tags];
      }
      tagDrawer.docTagSources = firstMeta.tagSources ? { ...firstMeta.tagSources } : {};
    }
  } catch (error) {
    ElMessage.error(error.message || '加载文档切片失败');
  } finally {
    tagDrawer.loading = false;
  }
}

function addDocTagInput() {
  const tags = splitCsvInput(tagDrawer.newDocTag);
  if (!tags.length) return;
  const lowerSet = new Set(tagDrawer.docTags.map(t => t.toLowerCase()));
  tags.forEach((tag) => {
    if (!lowerSet.has(tag.toLowerCase())) {
      tagDrawer.docTags.push(tag);
      tagDrawer.docTagSources[tag] = 'manual';
      lowerSet.add(tag.toLowerCase());
    }
  });
  tagDrawer.newDocTag = '';
}

function removeDocTag(tag) {
  tagDrawer.docTags = tagDrawer.docTags.filter(t => t !== tag);
  delete tagDrawer.docTagSources[tag];
}

async function saveDocumentTags() {
  tagDrawer.savingDoc = true;
  try {
    await aiApi.updateRagDocumentTags({
      docId: tagDrawer.docId,
      mode: 'set',
      tags: tagDrawer.docTags,
    }, studioStore.auth);
    ElMessage.success('文档标签已保存并同步至全部切片');
    await Promise.all([refreshDrawerChunks(), loadDocuments()]);
  } catch (error) {
    ElMessage.error(error.message || '保存文档标签失败');
  } finally {
    tagDrawer.savingDoc = false;
  }
}

async function addChunkTag(chunk) {
  const raw = chunkTagInputs[chunk.id];
  const tags = splitCsvInput(raw);
  if (!tags.length) return;
  try {
    await aiApi.updateRagChunksTags({
      chunkId: chunk.id,
      mode: 'add',
      tags,
    }, studioStore.auth);
    chunkTagInputs[chunk.id] = '';
    ElMessage.success('切片标签已更新');
    await Promise.all([refreshDrawerChunks(), loadDocuments()]);
  } catch (error) {
    ElMessage.error(error.message || '更新切片标签失败');
  }
}

async function removeChunkTag(chunk, tag) {
  try {
    await aiApi.updateRagChunksTags({
      chunkId: chunk.id,
      mode: 'remove',
      tags: [tag],
    }, studioStore.auth);
    await Promise.all([refreshDrawerChunks(), loadDocuments()]);
  } catch (error) {
    ElMessage.error(error.message || '移除切片标签失败');
  }
}

function buildAdhocAutoTagOptions() {
  const opts = {};
  const keywords = splitCsvInput(tagDrawer.adhocKeywords);
  const ruleTags = splitCsvInput(tagDrawer.adhocRuleTags);
  if (keywords.length > 0 && ruleTags.length > 0) {
    opts.rules = [{
      id: 'adhoc-ui-rule',
      keywords,
      tags: ruleTags,
      scope: 'both',
    }];
  }
  const taxonomy = splitCsvInput(tagDrawer.adhocTaxonomy);
  if (taxonomy.length > 0) {
    opts.taxonomy = taxonomy;
  }
  return opts;
}

async function runDocAutoTag(dryRun) {
  tagDrawer.runningAuto = true;
  try {
    const adhoc = buildAdhocAutoTagOptions();
    const res = await aiApi.autoTagRag({
      docId: tagDrawer.docId,
      engine: tagDrawer.autoEngine,
      level: tagDrawer.autoLevel,
      mode: tagDrawer.autoMode,
      dryRun,
      ...adhoc,
    }, studioStore.auth);
    tagDrawer.autoPreview = res && res.data ? res.data : null;
    if (!dryRun) {
      ElMessage.success(`自动打标完成，已更新 ${(res && res.data && res.data.updatedChunks) || 0} 个切片`);
      await Promise.all([refreshDrawerChunks(), loadDocuments()]);
    }
  } catch (error) {
    ElMessage.error(error.message || '自动打标执行失败');
  } finally {
    tagDrawer.runningAuto = false;
  }
}

async function runSingleChunkAutoTag(chunk) {
  tagDrawer.runningAuto = true;
  try {
    const adhoc = buildAdhocAutoTagOptions();
    const res = await aiApi.autoTagRag({
      docId: tagDrawer.docId,
      chunkIds: [chunk.id],
      engine: tagDrawer.autoEngine,
      level: 'chunk',
      mode: tagDrawer.autoMode,
      dryRun: false,
      ...adhoc,
    }, studioStore.auth);
    tagDrawer.autoPreview = res && res.data ? res.data : null;
    ElMessage.success('切片智能打标已完成');
    await Promise.all([refreshDrawerChunks(), loadDocuments()]);
  } catch (error) {
    ElMessage.error(error.message || '切片智能打标失败');
  } finally {
    tagDrawer.runningAuto = false;
  }
}

// ============================================================================
// 标签总览与打标规则 Tab
// ============================================================================

async function loadTagOverview() {
  tagsLoading.value = true;
  try {
    const res = await aiApi.listRagTags(studioStore.auth);
    const data = res && res.data ? res.data : {};
    tagCatalog.value = Array.isArray(data.tags) ? data.tags : [];
    taggingConfig.value = data.tagging || null;
  } catch (error) {
    ElMessage.error(error.message || '加载标签总览失败');
  } finally {
    tagsLoading.value = false;
  }
}

function describeTagRule(rule) {
  const parts = [];
  if (rule.docIdPrefix && rule.docIdPrefix.length) parts.push(`prefix=[${rule.docIdPrefix.join(',')}]`);
  if (rule.docIdPattern) parts.push(`docId~/${rule.docIdPattern}/`);
  if (rule.formats && rule.formats.length) parts.push(`fmt=[${rule.formats.join(',')}]`);
  if (rule.keywords && rule.keywords.length) parts.push(`kw(${rule.matchMode})=[${rule.keywords.join(',')}]`);
  if (rule.patterns && rule.patterns.length) parts.push(`regex=${rule.patterns.length}`);
  if (rule.headingPatterns && rule.headingPatterns.length) parts.push(`heading=${rule.headingPatterns.length}`);
  return parts.join(' · ') || '-';
}

function formatBatchAutoTagSummary(report) {
  if (!report) return '';
  const docsCount = Array.isArray(report.documents) ? report.documents.length : 0;
  const totalAdded = (report.documents || []).reduce(
    (sum, item) => sum + ((item.addedTags && item.addedTags.length) || 0),
    0,
  );
  return `${report.dryRun ? '试跑预览' : '全库自动打标完成'}（${report.engine}）：扫描 ${docsCount} 篇文档，新增标签项 ${totalAdded}，写入切片 ${report.updatedChunks || 0}`;
}

async function runBatchAutoTag(engine, dryRun) {
  batchAutoTagging.value = true;
  try {
    const res = await aiApi.autoTagRag({
      all: true,
      engine,
      mode: 'merge',
      dryRun,
    }, studioStore.auth);
    batchAutoTagReport.value = res && res.data ? res.data : null;
    if (!dryRun) {
      ElMessage.success('全库自动打标已完成');
      await Promise.all([loadTagOverview(), loadDocuments()]);
    }
  } catch (error) {
    ElMessage.error(error.message || '批量自动打标失败');
  } finally {
    batchAutoTagging.value = false;
  }
}

// ============================================================================
// LLM Wiki 浏览器
// ============================================================================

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
  if (name === 'tags') {
    loadTagOverview();
  }
  if (name === 'wiki' && wikiPages.value.length === 0) {
    loadWikiPages();
  }
}

onMounted(() => {
  loadDocuments();
});

onBeforeUnmount(() => {
  stopJobPolling();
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

.hit-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-bottom: 8px;
}

.clickable-tag {
  cursor: pointer;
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
  flex-wrap: wrap;
  gap: 8px;
}

.job-progress-card {
  padding: 12px;
  border-radius: 8px;
  background: #12141a;
  border: 1px solid #2b3240;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.job-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.job-head-left {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  font-size: 12px;
}

.job-phase {
  color: #e5eaf3;
  font-weight: 500;
}

.job-error {
  color: #f56c6c;
  font-size: 12px;
}

.table-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}

.config-pill-row {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.rules-section {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding-top: 8px;
  border-top: 1px solid #262932;
}

.upload-form {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.file-picker-box {
  padding: 12px;
  border: 1px dashed #3a404f;
  border-radius: 8px;
  background: #12141a;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.upload-meta-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 10px;
}

.upload-switches {
  display: flex;
  flex-wrap: wrap;
  gap: 14px;
}

.tagging-drawer-body {
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.drawer-section {
  padding: 12px;
  border-radius: 8px;
  background: #14171f;
  border: 1px solid #262932;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.editable-tags {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.tag-src-hint {
  opacity: 0.75;
  margin-left: 2px;
  font-size: 11px;
}

.add-tag-row {
  display: flex;
  gap: 8px;
}

.auto-tag-controls {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.mini-collapse {
  border-top: none;
  border-bottom: none;
}

.adhoc-grid {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.auto-tag-buttons {
  display: flex;
  gap: 8px;
}

.auto-preview-box {
  padding: 10px;
  border-radius: 6px;
  background: #10131a;
  border: 1px solid #262932;
  font-size: 12px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.preview-doc-row {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.chunk-tag-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
  max-height: 460px;
  overflow: auto;
}

.chunk-tag-card {
  padding: 10px;
  border-radius: 6px;
  background: #10131a;
  border: 1px solid #262932;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.chunk-tag-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.chunk-snippet {
  font-size: 12px;
  color: #cfd3dc;
  line-height: 1.5;
  white-space: pre-wrap;
  word-break: break-word;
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
  margin-bottom: 4px;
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
  .upload-meta-grid {
    grid-template-columns: 1fr;
  }
}
</style>
