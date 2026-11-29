<template>
  <div class="access-view">
    <div class="access-head">
      <div>
        <h2 class="page-title">多用户与多租户配置管理台</h2>
        <span class="muted">
          同时支持模式 A（API Key / 租户级）与模式 B（业务账号 / 角色 / 部门绑定），修改实时生效无需重启
        </span>
      </div>
      <div class="head-actions">
        <el-button size="small" :loading="loading" @click="loadOverview">刷新数据</el-button>
      </div>
    </div>

    <el-alert
      v-if="studioStore.identity && studioStore.identity.localAdminBypass"
      type="warning"
      show-icon
      :closable="false"
      title="当前处于本地开发免鉴权引导模式：创建首个启用 admin 权限的动态 Key 或配置 ai.access 后，管理接口将自动收紧为严格管理员校验。"
    />

    <el-alert
      v-if="loadError"
      type="error"
      show-icon
      :closable="false"
      :title="loadError"
    >
      <template #default>
        <div class="error-hint">
          <div>
            请在左下角「鉴权设置」确认：若尚未配置任何静态/动态 Key，请使用 <b>Session / 默认本地签名</b> 模式进入引导界面；若使用 <b>HMAC</b> 模式，请确保 Key ID 与 Secret 与服务端配置（<code>ai.access.keys</code> 或已创建的动态 Key）完全一致且具备 <code>admin: true</code> 权限。
          </div>
          <div class="error-actions">
            <el-button
              v-if="studioStore.auth.mode === 'hmac'"
              size="small"
              type="warning"
              plain
              @click="switchToSessionMode"
            >
              切回 Session 模式并重试
            </el-button>
            <el-button size="small" plain @click="loadOverview">重新加载</el-button>
          </div>
        </div>
      </template>
    </el-alert>

    <!-- 汇总卡片 -->
    <section v-if="overview" class="kpi-grid">
      <div class="kpi-card">
        <div class="kpi-label">模式 A · API Keys</div>
        <div class="kpi-value primary">{{ overview.keys.length }}</div>
        <div class="kpi-sub">
          动态 {{ dynamicKeyCount }} · 静态只读 {{ staticKeyCount }}
        </div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">模式 B · 业务绑定</div>
        <div class="kpi-value success">{{ overview.bindings.length }}</div>
        <div class="kpi-sub">
          用户 {{ bindingCountByType.user }} · 角色 {{ bindingCountByType.role }} · 部门 {{ bindingCountByType.department }}
        </div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">租户（Scope）策略</div>
        <div class="kpi-value">{{ overview.scopes.length }}</div>
        <div class="kpi-sub">支持租户启停、总配额兜底与强制 RAG ACL</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">策略持久化与加密</div>
        <div class="kpi-value small-val">{{ overview.summary.storeDriver }}</div>
        <div class="kpi-sub">
          AES-256-GCM 加密：{{ overview.summary.encryptionEnabled ? '已开启' : '未配置主密钥' }}
        </div>
      </div>
    </section>

    <!-- 四大管理标签页 -->
    <section v-if="overview" class="panel-card">
      <el-tabs v-model="activeTab">
        <!-- Tab 1: 模式 A · API Key 管理 -->
        <el-tab-pane label="模式 A · API Key 管理" name="keys">
          <div class="tab-toolbar">
            <el-input
              v-model="keyFilter"
              size="small"
              clearable
              placeholder="按 Key ID / 名称 / Scope 过滤"
              class="filter-input"
            />
            <el-button type="primary" size="small" @click="openCreateKey">新建 API Key</el-button>
          </div>

          <el-table :data="filteredKeys" size="small" stripe border>
            <el-table-column prop="keyId" label="Key ID" min-width="140">
              <template #default="{ row }">
                <div class="mono strong">{{ row.keyId }}</div>
                <div v-if="row.name" class="muted">{{ row.name }}</div>
              </template>
            </el-table-column>
            <el-table-column prop="scope" label="租户 (Scope)" min-width="110">
              <template #default="{ row }">
                <el-tag size="small" effect="dark" type="info">{{ row.scope }}</el-tag>
              </template>
            </el-table-column>
            <el-table-column label="来源 / 密钥预览" min-width="170">
              <template #default="{ row }">
                <div class="tag-row">
                  <el-tag size="small" :type="row.source === 'dynamic' ? 'primary' : 'warning'">
                    {{ row.source === 'dynamic' ? '动态' : '静态只读' }}
                  </el-tag>
                  <code class="secret-chip">{{ row.secretPreview }}</code>
                </div>
              </template>
            </el-table-column>
            <el-table-column label="权限与白名单" min-width="200">
              <template #default="{ row }">
                <div class="tag-row">
                  <el-tag v-if="row.admin" size="small" type="danger">Admin</el-tag>
                  <el-tag v-if="row.approve" size="small" type="warning">Approve</el-tag>
                  <el-tag v-if="row.ingest" size="small" type="success">Ingest</el-tag>
                  <el-tag v-if="row.ragRead" size="small" type="info">RagRead</el-tag>
                  <el-tag v-if="row.agents && row.agents.length" size="small">
                    Agents: {{ row.agents.join(', ') }}
                  </el-tag>
                </div>
              </template>
            </el-table-column>
            <el-table-column label="专属配额 / 今日用量" min-width="190">
              <template #default="{ row }">
                <div class="mono small-text">{{ formatQuota(row.quota) }}</div>
                <div class="muted">{{ formatUsage(usageFor(`key:${row.keyId}`)) }}</div>
              </template>
            </el-table-column>
            <el-table-column label="状态" width="90">
              <template #default="{ row }">
                <el-tag size="small" :type="row.enabled ? 'success' : 'danger'">
                  {{ row.enabled ? '启用' : '禁用' }}
                </el-tag>
              </template>
            </el-table-column>
            <el-table-column label="操作" width="230" fixed="right">
              <template #default="{ row }">
                <template v-if="row.source === 'dynamic'">
                  <el-button link type="primary" size="small" @click="openEditKey(row)">编辑</el-button>
                  <el-button link type="warning" size="small" @click="handleRotateKey(row)">轮换密钥</el-button>
                  <el-button link type="info" size="small" @click="handleToggleKey(row)">
                    {{ row.enabled ? '禁用' : '启用' }}
                  </el-button>
                  <el-button link type="danger" size="small" @click="handleDeleteKey(row)">删除</el-button>
                </template>
                <span v-else class="muted">静态配置不可删改</span>
              </template>
            </el-table-column>
          </el-table>
        </el-tab-pane>

        <!-- Tab 2: 模式 B · 业务账号 / 角色 / 部门绑定 -->
        <el-tab-pane label="模式 B · 业务账号 / 角色绑定" name="bindings">
          <div class="tab-toolbar">
            <div class="toolbar-left">
              <el-select v-model="bindingTypeFilter" size="small" clearable placeholder="全部主体类型" style="width: 140px">
                <el-option label="用户 (user)" value="user" />
                <el-option label="角色 (role)" value="role" />
                <el-option label="部门 (department)" value="department" />
              </el-select>
              <el-input
                v-model="bindingFilter"
                size="small"
                clearable
                placeholder="按主体 ID / 显示名 / Scope 过滤"
                class="filter-input"
              />
            </div>
            <el-button type="primary" size="small" @click="openCreateBinding">新建业务绑定</el-button>
          </div>

          <el-table :data="filteredBindings" size="small" stripe border>
            <el-table-column label="主体类型 / ID" min-width="170">
              <template #default="{ row }">
                <div class="tag-row">
                  <el-tag size="small" :type="subjectTagType(row.subjectType)">
                    {{ subjectTypeLabel(row.subjectType) }}
                  </el-tag>
                  <span class="mono strong">{{ row.subjectId }}</span>
                </div>
                <div v-if="row.displayName" class="muted">{{ row.displayName }}</div>
              </template>
            </el-table-column>
            <el-table-column prop="scope" label="绑定租户 (Scope)" min-width="120">
              <template #default="{ row }">
                <el-tag v-if="row.scope" size="small" effect="dark" type="info">{{ row.scope }}</el-tag>
                <span v-else class="muted">继承上层</span>
              </template>
            </el-table-column>
            <el-table-column label="权限与能力白名单" min-width="210">
              <template #default="{ row }">
                <div class="tag-row">
                  <el-tag v-if="row.admin" size="small" type="danger">Admin</el-tag>
                  <el-tag v-if="row.approve" size="small" type="warning">Approve</el-tag>
                  <el-tag v-if="row.ingest" size="small" type="success">Ingest</el-tag>
                  <el-tag v-if="row.ragRead" size="small" type="info">RagRead</el-tag>
                  <el-tag v-if="row.agents && row.agents.length" size="small">
                    Agents: {{ row.agents.join(', ') }}
                  </el-tag>
                </div>
              </template>
            </el-table-column>
            <el-table-column label="专属配额 / 今日用量" min-width="190">
              <template #default="{ row }">
                <div class="mono small-text">{{ formatQuota(row.quota) }}</div>
                <div v-if="row.subjectType === 'user'" class="muted">
                  {{ formatUsage(usageFor(`user:${row.subjectId}`)) }}
                </div>
              </template>
            </el-table-column>
            <el-table-column label="状态" width="90">
              <template #default="{ row }">
                <el-tag size="small" :type="row.enabled ? 'success' : 'danger'">
                  {{ row.enabled ? '启用' : '禁用' }}
                </el-tag>
              </template>
            </el-table-column>
            <el-table-column label="操作" width="170" fixed="right">
              <template #default="{ row }">
                <el-button link type="primary" size="small" @click="openEditBinding(row)">编辑</el-button>
                <el-button link type="info" size="small" @click="handleToggleBinding(row)">
                  {{ row.enabled ? '禁用' : '启用' }}
                </el-button>
                <el-button link type="danger" size="small" @click="handleDeleteBinding(row)">删除</el-button>
              </template>
            </el-table-column>
          </el-table>
        </el-tab-pane>

        <!-- Tab 3: 租户（Scope）配额策略 -->
        <el-tab-pane label="租户（Scope）配额策略" name="scopes">
          <div class="tab-toolbar">
            <span class="muted">
              租户策略控制整个 Scope 的启停、默认 Agent/Skill、强制 RAG ACL 及租户级总配额兜底。
            </span>
            <el-button type="primary" size="small" @click="openCreateScope">新增 / 配置租户策略</el-button>
          </div>

          <el-table :data="overview.scopes" size="small" stripe border>
            <el-table-column prop="scope" label="租户 (Scope)" min-width="140">
              <template #default="{ row }">
                <div class="mono strong">{{ row.scope }}</div>
                <div v-if="row.displayName" class="muted">{{ row.displayName }}</div>
              </template>
            </el-table-column>
            <el-table-column label="默认白名单 / RAG ACL" min-width="200">
              <template #default="{ row }">
                <div class="tag-row">
                  <el-tag v-if="row.defaultAgents && row.defaultAgents.length" size="small">
                    Agents: {{ row.defaultAgents.join(', ') }}
                  </el-tag>
                  <el-tag v-if="row.defaultSkills && row.defaultSkills.length" size="small" type="info">
                    Skills: {{ row.defaultSkills.join(', ') }}
                  </el-tag>
                  <el-tag v-if="row.ragFilter" size="small" type="warning">强制 RAG ACL</el-tag>
                </div>
              </template>
            </el-table-column>
            <el-table-column label="租户总配额 / 今日用量" min-width="210">
              <template #default="{ row }">
                <div class="mono small-text">{{ formatQuota(row.quota) }}</div>
                <div class="muted">{{ formatUsage(usageFor(`scope:${row.scope}`)) }}</div>
              </template>
            </el-table-column>
            <el-table-column label="状态" width="90">
              <template #default="{ row }">
                <el-tag size="small" :type="row.enabled ? 'success' : 'danger'">
                  {{ row.enabled ? '启用' : '已停用' }}
                </el-tag>
              </template>
            </el-table-column>
            <el-table-column label="操作" width="160" fixed="right">
              <template #default="{ row }">
                <el-button link type="primary" size="small" @click="openEditScope(row)">编辑</el-button>
                <el-button link type="danger" size="small" @click="handleDeleteScope(row)">删除</el-button>
              </template>
            </el-table-column>
          </el-table>
        </el-tab-pane>

        <!-- Tab 4: 权限与配额模拟器 -->
        <el-tab-pane label="权限与配额模拟器" name="preview">
          <div class="preview-layout">
            <el-form label-position="top" class="preview-form">
              <el-form-item label="模拟模式">
                <el-radio-group v-model="previewForm.mode">
                  <el-radio label="user">模式 B · 业务用户（部门 → 角色 → 用户合并）</el-radio>
                  <el-radio label="key">模式 A · API Key</el-radio>
                </el-radio-group>
              </el-form-item>

              <template v-if="previewForm.mode === 'key'">
                <el-form-item label="选择或输入 Key ID">
                  <el-select
                    v-model="previewForm.keyId"
                    filterable
                    allow-create
                    default-first-option
                    placeholder="选择已有 Key ID"
                    style="width: 100%"
                  >
                    <el-option
                      v-for="item in overview.keys"
                      :key="item.keyId"
                      :label="`${item.keyId} (${item.scope})`"
                      :value="item.keyId"
                    />
                  </el-select>
                </el-form-item>
              </template>

              <template v-else>
                <el-form-item label="用户 ID (userId)">
                  <el-input v-model="previewForm.userId" placeholder="例如 alice" />
                </el-form-item>
                <el-form-item label="角色列表（英文逗号分隔）">
                  <el-input v-model="previewForm.rolesText" placeholder="例如 ops-lead, auditor" />
                </el-form-item>
                <el-form-item label="部门 (department)">
                  <el-input v-model="previewForm.department" placeholder="例如 finance" />
                </el-form-item>
                <el-form-item label="默认租户 Scope（可选）">
                  <el-input v-model="previewForm.scope" placeholder="业务系统自带默认 scope 时可填" />
                </el-form-item>
              </template>

              <el-button type="primary" :loading="previewLoading" @click="runPreview">
                计算最终生效权限与配额
              </el-button>
            </el-form>

            <div class="preview-result">
              <el-empty v-if="!previewResult" description="点击左侧按钮模拟最终合并结果" :image-size="48" />
              <div v-else class="preview-box">
                <div class="tag-row">
                  <el-tag :type="previewResult.allowed ? 'success' : 'danger'" effect="dark">
                    {{ previewResult.allowed ? '允许访问' : `拒绝访问 (${previewResult.reason})` }}
                  </el-tag>
                  <el-tag v-if="previewResult.quotaSubject" type="warning" size="small">
                    配额桶: {{ previewResult.quotaSubject }}
                  </el-tag>
                </div>
                <div class="preview-sources">
                  <span class="muted">命中来源：</span>
                  <el-tag
                    v-for="src in previewResult.sources || []"
                    :key="src"
                    size="small"
                    type="info"
                  >
                    {{ src }}
                  </el-tag>
                </div>
                <pre class="json-pre">{{ formatJson(previewResult) }}</pre>
              </div>
            </div>
          </div>
        </el-tab-pane>
      </el-tabs>
    </section>

    <!-- 弹窗 1：模式 A API Key 创建/编辑 -->
    <el-dialog
      v-model="keyDialog.visible"
      :title="keyDialog.isEdit ? `编辑 API Key (${keyDialog.form.keyId})` : '新建 API Key（模式 A）'"
      width="560px"
    >
      <el-form label-position="top" size="small">
        <div class="form-row-2">
          <el-form-item label="Key ID（唯一标识）" required>
            <el-input v-model="keyDialog.form.keyId" :disabled="keyDialog.isEdit" placeholder="如 tenant-acme-prod" />
          </el-form-item>
          <el-form-item label="所属租户 (Scope)" required>
            <el-input v-model="keyDialog.form.scope" placeholder="如 acme" />
          </el-form-item>
        </div>
        <div class="form-row-2">
          <el-form-item label="显示名称">
            <el-input v-model="keyDialog.form.name" placeholder="可选备注名" />
          </el-form-item>
          <el-form-item v-if="!keyDialog.isEdit" label="自定义 Secret（留空自动生成）">
            <el-input v-model="keyDialog.form.secret" type="password" show-password placeholder="留空自动生成 fk_live_..." />
          </el-form-item>
          <el-form-item v-else label="启用状态">
            <el-switch v-model="keyDialog.form.enabled" active-text="启用" inactive-text="禁用" />
          </el-form-item>
        </div>
        <div class="form-row-2">
          <el-form-item label="允许的 Agent 白名单（留空不限）">
            <el-select
              v-model="keyDialog.form.agents"
              multiple
              filterable
              allow-create
              default-first-option
              placeholder="选择或输入 Agent 名"
              style="width: 100%"
            >
              <el-option v-for="a in agentNames" :key="a" :label="a" :value="a" />
            </el-select>
          </el-form-item>
          <el-form-item label="允许直调 Skill 白名单（留空不限）">
            <el-input v-model="keyDialog.form.skillsText" placeholder="英文逗号分隔" />
          </el-form-item>
        </div>
        <el-form-item label="功能权限位">
          <div class="check-row">
            <el-checkbox v-model="keyDialog.form.ragRead">RAG 只读 (ragRead)</el-checkbox>
            <el-checkbox v-model="keyDialog.form.ingest">RAG 写入重建 (ingest)</el-checkbox>
            <el-checkbox v-model="keyDialog.form.approve">人工审批 (approve)</el-checkbox>
            <el-checkbox v-model="keyDialog.form.admin">多租户管理 (admin)</el-checkbox>
          </div>
        </el-form-item>
        <div class="form-row-4">
          <el-form-item label="QPS">
            <el-input v-model="keyDialog.form.qps" placeholder="不限" />
          </el-form-item>
          <el-form-item label="RPM">
            <el-input v-model="keyDialog.form.rpm" placeholder="不限" />
          </el-form-item>
          <el-form-item label="日 Token">
            <el-input v-model="keyDialog.form.dailyTokens" placeholder="不限" />
          </el-form-item>
          <el-form-item label="日费用">
            <el-input v-model="keyDialog.form.dailyCost" placeholder="不限" />
          </el-form-item>
        </div>
        <el-form-item label="过期时间（可选 ISO 时间，如 2027-01-01T00:00:00Z）">
          <el-input v-model="keyDialog.form.expiresAt" placeholder="留空表示永不过期" />
        </el-form-item>
        <el-form-item label="强制 RAG ACL Filter（可选 JSON）">
          <el-input
            v-model="keyDialog.form.ragFilterJson"
            type="textarea"
            :rows="2"
            placeholder='例如 {"department": "finance", "tags": ["public"]}'
          />
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="keyDialog.visible = false">取消</el-button>
        <el-button type="primary" :loading="saving" @click="submitKeyDialog">保存</el-button>
      </template>
    </el-dialog>

    <!-- 弹窗 2：一次性密钥展示 -->
    <el-dialog v-model="secretReveal.visible" title="API Key 密钥（仅展示一次）" width="480px">
      <el-alert
        type="warning"
        show-icon
        :closable="false"
        title="请立即复制并妥善保存该密钥，关闭窗口后将无法再次查看明文。"
      />
      <div class="reveal-box">
        <div class="muted">Key ID：<code>{{ secretReveal.keyId }}</code></div>
        <el-input :model-value="secretReveal.secret" readonly class="mono" style="margin-top: 8px" />
      </div>
      <template #footer>
        <el-button type="primary" @click="copyRevealedSecret">复制密钥</el-button>
        <el-button @click="secretReveal.visible = false">我已保存</el-button>
      </template>
    </el-dialog>

    <!-- 弹窗 3：模式 B 业务账号/角色/部门绑定 -->
    <el-dialog
      v-model="bindingDialog.visible"
      :title="bindingDialog.isEdit ? `编辑业务绑定 (${bindingDialog.form.id})` : '新建业务绑定（模式 B）'"
      width="560px"
    >
      <el-form label-position="top" size="small">
        <div class="form-row-2">
          <el-form-item label="主体类型" required>
            <el-select v-model="bindingDialog.form.subjectType" :disabled="bindingDialog.isEdit" style="width: 100%">
              <el-option label="业务用户 (user)" value="user" />
              <el-option label="业务角色 (role)" value="role" />
              <el-option label="业务部门 (department)" value="department" />
            </el-select>
          </el-form-item>
          <el-form-item label="主体 ID" required>
            <el-input
              v-model="bindingDialog.form.subjectId"
              :disabled="bindingDialog.isEdit"
              placeholder="如 alice / ops-lead / finance"
            />
          </el-form-item>
        </div>
        <div class="form-row-2">
          <el-form-item label="显示名称">
            <el-input v-model="bindingDialog.form.displayName" placeholder="如 张三 / 财务部" />
          </el-form-item>
          <el-form-item label="绑定租户 (Scope)">
            <el-input v-model="bindingDialog.form.scope" placeholder="留空表示继承角色/部门或会话自带 scope" />
          </el-form-item>
        </div>
        <div class="form-row-2">
          <el-form-item label="允许的 Agent 白名单（留空继承）">
            <el-select
              v-model="bindingDialog.form.agents"
              multiple
              filterable
              allow-create
              default-first-option
              placeholder="选择或输入 Agent 名"
              style="width: 100%"
            >
              <el-option v-for="a in agentNames" :key="a" :label="a" :value="a" />
            </el-select>
          </el-form-item>
          <el-form-item label="允许直调 Skill 白名单（留空继承）">
            <el-input v-model="bindingDialog.form.skillsText" placeholder="英文逗号分隔" />
          </el-form-item>
        </div>
        <el-form-item label="权限与状态">
          <div class="check-row">
            <el-checkbox v-model="bindingDialog.form.enabled">启用</el-checkbox>
            <el-checkbox v-model="bindingDialog.form.ragRead">ragRead</el-checkbox>
            <el-checkbox v-model="bindingDialog.form.ingest">ingest</el-checkbox>
            <el-checkbox v-model="bindingDialog.form.approve">approve</el-checkbox>
            <el-checkbox v-model="bindingDialog.form.admin">admin</el-checkbox>
          </div>
        </el-form-item>
        <div class="form-row-4">
          <el-form-item label="QPS">
            <el-input v-model="bindingDialog.form.qps" placeholder="继承" />
          </el-form-item>
          <el-form-item label="RPM">
            <el-input v-model="bindingDialog.form.rpm" placeholder="继承" />
          </el-form-item>
          <el-form-item label="日 Token">
            <el-input v-model="bindingDialog.form.dailyTokens" placeholder="继承" />
          </el-form-item>
          <el-form-item label="日费用">
            <el-input v-model="bindingDialog.form.dailyCost" placeholder="继承" />
          </el-form-item>
        </div>
        <el-form-item label="强制 RAG ACL Filter（可选 JSON）">
          <el-input
            v-model="bindingDialog.form.ragFilterJson"
            type="textarea"
            :rows="2"
            placeholder='例如 {"department": "finance"}'
          />
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="bindingDialog.visible = false">取消</el-button>
        <el-button type="primary" :loading="saving" @click="submitBindingDialog">保存</el-button>
      </template>
    </el-dialog>

    <!-- 弹窗 4：租户（Scope）策略 -->
    <el-dialog
      v-model="scopeDialog.visible"
      :title="scopeDialog.isEdit ? `编辑租户策略 (${scopeDialog.form.scope})` : '新增 / 配置租户策略'"
      width="560px"
    >
      <el-form label-position="top" size="small">
        <div class="form-row-2">
          <el-form-item label="租户标识 (Scope)" required>
            <el-input v-model="scopeDialog.form.scope" :disabled="scopeDialog.isEdit" placeholder="如 acme / dept-fin" />
          </el-form-item>
          <el-form-item label="显示名称">
            <el-input v-model="scopeDialog.form.displayName" placeholder="如 ACME 企业租户" />
          </el-form-item>
        </div>
        <el-form-item label="启用状态">
          <el-switch v-model="scopeDialog.form.enabled" active-text="启用租户" inactive-text="停用（阻断该租户全部调用）" />
        </el-form-item>
        <div class="form-row-2">
          <el-form-item label="默认 Agent 白名单（留空不限）">
            <el-select
              v-model="scopeDialog.form.defaultAgents"
              multiple
              filterable
              allow-create
              default-first-option
              style="width: 100%"
            >
              <el-option v-for="a in agentNames" :key="a" :label="a" :value="a" />
            </el-select>
          </el-form-item>
          <el-form-item label="默认 Skill 白名单（逗号分隔）">
            <el-input v-model="scopeDialog.form.defaultSkillsText" placeholder="可选" />
          </el-form-item>
        </div>
        <div class="form-row-4">
          <el-form-item label="租户 QPS">
            <el-input v-model="scopeDialog.form.qps" placeholder="不限" />
          </el-form-item>
          <el-form-item label="租户 RPM">
            <el-input v-model="scopeDialog.form.rpm" placeholder="不限" />
          </el-form-item>
          <el-form-item label="日 Token 总预算">
            <el-input v-model="scopeDialog.form.dailyTokens" placeholder="不限" />
          </el-form-item>
          <el-form-item label="日费用总预算">
            <el-input v-model="scopeDialog.form.dailyCost" placeholder="不限" />
          </el-form-item>
        </div>
        <el-form-item label="租户强制 RAG ACL Filter（可选 JSON，下层不可放宽）">
          <el-input
            v-model="scopeDialog.form.ragFilterJson"
            type="textarea"
            :rows="2"
            placeholder='例如 {"scope": "acme"}'
          />
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="scopeDialog.visible = false">取消</el-button>
        <el-button type="primary" :loading="saving" @click="submitScopeDialog">保存</el-button>
      </template>
    </el-dialog>
  </div>
</template>

<script setup>
import { computed, onMounted, reactive, ref, watch } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import { aiApi } from '../api/ai-client.js';
import { useAiStudioStore } from '../store/studio.js';

const studioStore = useAiStudioStore();
const loading = ref(false);
const saving = ref(false);
const loadError = ref('');
const overview = ref(null);
const activeTab = ref('keys');

const keyFilter = ref('');
const bindingFilter = ref('');
const bindingTypeFilter = ref('');

const previewLoading = ref(false);
const previewResult = ref(null);
const previewForm = reactive({
  mode: 'user',
  keyId: '',
  userId: '',
  rolesText: '',
  department: '',
  scope: '',
});

const secretReveal = reactive({
  visible: false,
  keyId: '',
  secret: '',
});

const keyDialog = reactive({
  visible: false,
  isEdit: false,
  form: createEmptyKeyForm(),
});

const bindingDialog = reactive({
  visible: false,
  isEdit: false,
  form: createEmptyBindingForm(),
});

const scopeDialog = reactive({
  visible: false,
  isEdit: false,
  form: createEmptyScopeForm(),
});

function createEmptyKeyForm() {
  return {
    keyId: '',
    name: '',
    scope: '',
    secret: '',
    enabled: true,
    agents: [],
    skillsText: '',
    ragRead: false,
    ingest: false,
    approve: false,
    admin: false,
    qps: '',
    rpm: '',
    dailyTokens: '',
    dailyCost: '',
    expiresAt: '',
    ragFilterJson: '',
  };
}

function createEmptyBindingForm() {
  return {
    id: '',
    subjectType: 'user',
    subjectId: '',
    displayName: '',
    scope: '',
    enabled: true,
    agents: [],
    skillsText: '',
    ragRead: false,
    ingest: false,
    approve: false,
    admin: false,
    qps: '',
    rpm: '',
    dailyTokens: '',
    dailyCost: '',
    ragFilterJson: '',
  };
}

function createEmptyScopeForm() {
  return {
    scope: '',
    displayName: '',
    enabled: true,
    defaultAgents: [],
    defaultSkillsText: '',
    qps: '',
    rpm: '',
    dailyTokens: '',
    dailyCost: '',
    ragFilterJson: '',
  };
}

const agentNames = computed(() => (studioStore.agents || []).map(a => a.name).filter(Boolean));

const dynamicKeyCount = computed(() => {
  if (!overview.value) return 0;
  return overview.value.keys.filter(k => k.source === 'dynamic').length;
});

const staticKeyCount = computed(() => {
  if (!overview.value) return 0;
  return overview.value.keys.filter(k => k.source === 'static').length;
});

const bindingCountByType = computed(() => {
  const counts = { user: 0, role: 0, department: 0 };
  if (!overview.value) return counts;
  overview.value.bindings.forEach((b) => {
    if (counts[b.subjectType] !== undefined) {
      counts[b.subjectType] += 1;
    }
  });
  return counts;
});

const filteredKeys = computed(() => {
  if (!overview.value) return [];
  const q = keyFilter.value.trim().toLowerCase();
  if (!q) return overview.value.keys;
  return overview.value.keys.filter(k => (
    k.keyId.toLowerCase().includes(q)
    || (k.name && k.name.toLowerCase().includes(q))
    || (k.scope && k.scope.toLowerCase().includes(q))
  ));
});

const filteredBindings = computed(() => {
  if (!overview.value) return [];
  const q = bindingFilter.value.trim().toLowerCase();
  return overview.value.bindings.filter((b) => {
    if (bindingTypeFilter.value && b.subjectType !== bindingTypeFilter.value) return false;
    if (!q) return true;
    return (
      b.subjectId.toLowerCase().includes(q)
      || (b.displayName && b.displayName.toLowerCase().includes(q))
      || (b.scope && b.scope.toLowerCase().includes(q))
    );
  });
});

function usageFor(subject) {
  if (!overview.value || !overview.value.usageBySubject) return null;
  return overview.value.usageBySubject[subject] || null;
}

function formatUsage(usage) {
  if (!usage) return '今日暂无调用';
  const cost = Number(usage.cost || 0).toFixed(4);
  return `今日 ${usage.requests || 0} 次 · ${usage.tokens || 0} tok · ${cost}`;
}

function formatQuota(quota) {
  if (!quota) return '继承默认/不限';
  const parts = [];
  if (quota.qps) parts.push(`QPS ${quota.qps}`);
  if (quota.rpm) parts.push(`RPM ${quota.rpm}`);
  if (quota.dailyTokens) parts.push(`Tok ${quota.dailyTokens}`);
  if (quota.dailyCost !== undefined) parts.push(`Cost ${quota.dailyCost}`);
  return parts.length ? parts.join(' · ') : '继承默认/不限';
}

function subjectTypeLabel(type) {
  if (type === 'user') return '用户';
  if (type === 'role') return '角色';
  return '部门';
}

function subjectTagType(type) {
  if (type === 'user') return 'primary';
  if (type === 'role') return 'warning';
  return 'success';
}

function parseCsvList(text) {
  if (!text || !text.trim()) return undefined;
  const arr = text.split(',').map(s => s.trim()).filter(Boolean);
  return arr.length ? arr : undefined;
}

function parseOptionalQuota(form) {
  const quota = {};
  if (String(form.qps || '').trim()) quota.qps = Number(form.qps);
  if (String(form.rpm || '').trim()) quota.rpm = Number(form.rpm);
  if (String(form.dailyTokens || '').trim()) quota.dailyTokens = Number(form.dailyTokens);
  if (String(form.dailyCost || '').trim()) quota.dailyCost = Number(form.dailyCost);
  return Object.keys(quota).length ? quota : null;
}

function parseOptionalJson(text, label) {
  if (!text || !text.trim()) return null;
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new Error(`${label} 必须是合法 JSON：${err.message}`);
  }
}

function formatJson(value) {
  try {
    return JSON.stringify(value, null, 2);
  } catch (_) {
    return String(value);
  }
}

async function loadOverview() {
  loading.value = true;
  loadError.value = '';
  try {
    const res = await aiApi.getAccessOverview(studioStore.auth);
    overview.value = (res && res.data) || null;
  } catch (error) {
    overview.value = null;
    loadError.value = (error && error.message) || '加载用户与租户配置失败';
  } finally {
    loading.value = false;
  }
}

// ==================== 模式 A 操作 ====================

function openCreateKey() {
  keyDialog.isEdit = false;
  keyDialog.form = createEmptyKeyForm();
  keyDialog.visible = true;
}

function openEditKey(row) {
  keyDialog.isEdit = true;
  keyDialog.form = {
    keyId: row.keyId,
    name: row.name || '',
    scope: row.scope || '',
    secret: '',
    enabled: row.enabled !== false,
    agents: Array.isArray(row.agents) ? [...row.agents] : [],
    skillsText: Array.isArray(row.skills) ? row.skills.join(', ') : '',
    ragRead: Boolean(row.ragRead),
    ingest: Boolean(row.ingest),
    approve: Boolean(row.approve),
    admin: Boolean(row.admin),
    qps: row.quota && row.quota.qps ? String(row.quota.qps) : '',
    rpm: row.quota && row.quota.rpm ? String(row.quota.rpm) : '',
    dailyTokens: row.quota && row.quota.dailyTokens ? String(row.quota.dailyTokens) : '',
    dailyCost: row.quota && row.quota.dailyCost !== undefined ? String(row.quota.dailyCost) : '',
    expiresAt: row.expiresAt || '',
    ragFilterJson: row.ragFilter ? JSON.stringify(row.ragFilter, null, 2) : '',
  };
  keyDialog.visible = true;
}

async function submitKeyDialog() {
  saving.value = true;
  try {
    const f = keyDialog.form;
    const ragFilter = parseOptionalJson(f.ragFilterJson, 'RAG ACL Filter');
    const payload = {
      name: f.name || undefined,
      scope: f.scope,
      enabled: f.enabled,
      agents: f.agents && f.agents.length ? f.agents : null,
      skills: parseCsvList(f.skillsText) || null,
      ragRead: f.ragRead,
      ingest: f.ingest,
      approve: f.approve,
      admin: f.admin,
      quota: parseOptionalQuota(f),
      expiresAt: f.expiresAt || null,
      ragFilter,
    };

    if (keyDialog.isEdit) {
      await aiApi.updateAccessKey(f.keyId, payload, studioStore.auth);
      ElMessage.success(`API Key "${f.keyId}" 已更新`);
    } else {
      const res = await aiApi.createAccessKey({
        ...payload,
        keyId: f.keyId,
        ...(f.secret ? { secret: f.secret } : {}),
      }, studioStore.auth);
      if (res && res.data && res.data.secret) {
        secretReveal.keyId = res.data.key.keyId;
        secretReveal.secret = res.data.secret;
        secretReveal.visible = true;
      }
      ElMessage.success(`API Key "${f.keyId}" 创建成功`);
    }
    keyDialog.visible = false;
    await loadOverview();
    await studioStore.refreshMetadata();
  } catch (error) {
    ElMessage.error((error && error.message) || '保存 API Key 失败');
  } finally {
    saving.value = false;
  }
}

async function handleRotateKey(row) {
  try {
    await ElMessageBox.confirm(`确认轮换 "${row.keyId}" 的密钥？旧密钥将立即失效。`, '轮换确认', { type: 'warning' });
    const res = await aiApi.rotateAccessKey(row.keyId, {}, studioStore.auth);
    if (res && res.data && res.data.secret) {
      secretReveal.keyId = row.keyId;
      secretReveal.secret = res.data.secret;
      secretReveal.visible = true;
    }
    await loadOverview();
  } catch (error) {
    if (error !== 'cancel') {
      ElMessage.error((error && error.message) || '轮换失败');
    }
  }
}

async function handleToggleKey(row) {
  try {
    await aiApi.updateAccessKey(row.keyId, { enabled: !row.enabled }, studioStore.auth);
    ElMessage.success(`已${row.enabled ? '禁用' : '启用'} "${row.keyId}"`);
    await loadOverview();
  } catch (error) {
    ElMessage.error((error && error.message) || '状态更新失败');
  }
}

async function handleDeleteKey(row) {
  try {
    await ElMessageBox.confirm(`确认删除动态 API Key "${row.keyId}"？`, '删除确认', { type: 'warning' });
    await aiApi.deleteAccessKey(row.keyId, studioStore.auth);
    ElMessage.success(`已删除 "${row.keyId}"`);
    await loadOverview();
  } catch (error) {
    if (error !== 'cancel') {
      ElMessage.error((error && error.message) || '删除失败');
    }
  }
}

async function copyRevealedSecret() {
  try {
    if (navigator && navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(secretReveal.secret);
      ElMessage.success('密钥已复制到剪贴板');
    }
  } catch (_) {
    ElMessage.warning('剪贴板不可用，请手动复制输入框内容');
  }
}

// ==================== 模式 B 操作 ====================

function openCreateBinding() {
  bindingDialog.isEdit = false;
  bindingDialog.form = createEmptyBindingForm();
  bindingDialog.visible = true;
}

function openEditBinding(row) {
  bindingDialog.isEdit = true;
  bindingDialog.form = {
    id: row.id,
    subjectType: row.subjectType,
    subjectId: row.subjectId,
    displayName: row.displayName || '',
    scope: row.scope || '',
    enabled: row.enabled !== false,
    agents: Array.isArray(row.agents) ? [...row.agents] : [],
    skillsText: Array.isArray(row.skills) ? row.skills.join(', ') : '',
    ragRead: Boolean(row.ragRead),
    ingest: Boolean(row.ingest),
    approve: Boolean(row.approve),
    admin: Boolean(row.admin),
    qps: row.quota && row.quota.qps ? String(row.quota.qps) : '',
    rpm: row.quota && row.quota.rpm ? String(row.quota.rpm) : '',
    dailyTokens: row.quota && row.quota.dailyTokens ? String(row.quota.dailyTokens) : '',
    dailyCost: row.quota && row.quota.dailyCost !== undefined ? String(row.quota.dailyCost) : '',
    ragFilterJson: row.ragFilter ? JSON.stringify(row.ragFilter, null, 2) : '',
  };
  bindingDialog.visible = true;
}

async function submitBindingDialog() {
  saving.value = true;
  try {
    const f = bindingDialog.form;
    const ragFilter = parseOptionalJson(f.ragFilterJson, 'RAG ACL Filter');
    const payload = {
      displayName: f.displayName || undefined,
      scope: f.scope || null,
      enabled: f.enabled,
      agents: f.agents && f.agents.length ? f.agents : null,
      skills: parseCsvList(f.skillsText) || null,
      ragRead: f.ragRead,
      ingest: f.ingest,
      approve: f.approve,
      admin: f.admin,
      quota: parseOptionalQuota(f),
      ragFilter,
    };

    if (bindingDialog.isEdit) {
      await aiApi.updateAccessBinding(f.id, payload, studioStore.auth);
      ElMessage.success(`绑定 "${f.id}" 已更新`);
    } else {
      await aiApi.createAccessBinding({
        ...payload,
        subjectType: f.subjectType,
        subjectId: f.subjectId,
      }, studioStore.auth);
      ElMessage.success('业务绑定创建成功');
    }
    bindingDialog.visible = false;
    await loadOverview();
  } catch (error) {
    ElMessage.error((error && error.message) || '保存业务绑定失败');
  } finally {
    saving.value = false;
  }
}

async function handleToggleBinding(row) {
  try {
    await aiApi.updateAccessBinding(row.id, { enabled: !row.enabled }, studioStore.auth);
    ElMessage.success(`已${row.enabled ? '禁用' : '启用'} "${row.id}"`);
    await loadOverview();
  } catch (error) {
    ElMessage.error((error && error.message) || '状态更新失败');
  }
}

async function handleDeleteBinding(row) {
  try {
    await ElMessageBox.confirm(`确认删除绑定 "${row.id}"？`, '删除确认', { type: 'warning' });
    await aiApi.deleteAccessBinding(row.id, studioStore.auth);
    ElMessage.success(`已删除 "${row.id}"`);
    await loadOverview();
  } catch (error) {
    if (error !== 'cancel') {
      ElMessage.error((error && error.message) || '删除失败');
    }
  }
}

// ==================== 租户策略操作 ====================

function openCreateScope() {
  scopeDialog.isEdit = false;
  scopeDialog.form = createEmptyScopeForm();
  scopeDialog.visible = true;
}

function openEditScope(row) {
  scopeDialog.isEdit = true;
  scopeDialog.form = {
    scope: row.scope,
    displayName: row.displayName || '',
    enabled: row.enabled !== false,
    defaultAgents: Array.isArray(row.defaultAgents) ? [...row.defaultAgents] : [],
    defaultSkillsText: Array.isArray(row.defaultSkills) ? row.defaultSkills.join(', ') : '',
    qps: row.quota && row.quota.qps ? String(row.quota.qps) : '',
    rpm: row.quota && row.quota.rpm ? String(row.quota.rpm) : '',
    dailyTokens: row.quota && row.quota.dailyTokens ? String(row.quota.dailyTokens) : '',
    dailyCost: row.quota && row.quota.dailyCost !== undefined ? String(row.quota.dailyCost) : '',
    ragFilterJson: row.ragFilter ? JSON.stringify(row.ragFilter, null, 2) : '',
  };
  scopeDialog.visible = true;
}

async function submitScopeDialog() {
  saving.value = true;
  try {
    const f = scopeDialog.form;
    const ragFilter = parseOptionalJson(f.ragFilterJson, '租户强制 RAG ACL');
    await aiApi.saveAccessScope({
      scope: f.scope,
      displayName: f.displayName || undefined,
      enabled: f.enabled,
      defaultAgents: f.defaultAgents && f.defaultAgents.length ? f.defaultAgents : null,
      defaultSkills: parseCsvList(f.defaultSkillsText) || null,
      quota: parseOptionalQuota(f),
      ragFilter,
    }, studioStore.auth);
    ElMessage.success(`租户策略 "${f.scope}" 已保存`);
    scopeDialog.visible = false;
    await loadOverview();
  } catch (error) {
    ElMessage.error((error && error.message) || '保存租户策略失败');
  } finally {
    saving.value = false;
  }
}

async function handleDeleteScope(row) {
  try {
    await ElMessageBox.confirm(`确认删除租户策略 "${row.scope}"？`, '删除确认', { type: 'warning' });
    await aiApi.deleteAccessScope(row.scope, studioStore.auth);
    ElMessage.success(`已删除租户策略 "${row.scope}"`);
    await loadOverview();
  } catch (error) {
    if (error !== 'cancel') {
      ElMessage.error((error && error.message) || '删除失败');
    }
  }
}

// ==================== 权限模拟器 ====================

async function runPreview() {
  previewLoading.value = true;
  try {
    const body = previewForm.mode === 'key'
      ? { mode: 'key', keyId: previewForm.keyId }
      : {
        mode: 'user',
        identity: {
          userId: previewForm.userId || undefined,
          roles: parseCsvList(previewForm.rolesText) || [],
          department: previewForm.department || undefined,
          scope: previewForm.scope || undefined,
        },
      };
    const res = await aiApi.previewAccess(body, studioStore.auth);
    previewResult.value = (res && res.data) || null;
  } catch (error) {
    ElMessage.error((error && error.message) || '模拟计算失败');
  } finally {
    previewLoading.value = false;
  }
}

async function switchToSessionMode() {
  studioStore.resetAuth();
  await studioStore.refreshMetadata();
  await loadOverview();
}

watch(
  () => [studioStore.auth.mode, studioStore.auth.keyId, studioStore.auth.secret],
  () => {
    loadOverview();
  },
);

onMounted(() => {
  loadOverview();
});
</script>

<style lang="less" scoped>
.access-view {
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.access-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.page-title {
  margin: 0 0 4px;
  font-size: 16px;
  font-weight: 600;
  color: #e5eaf3;
}

.kpi-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
  gap: 12px;
}

.kpi-card {
  background: #161920;
  border: 1px solid #262932;
  border-radius: 10px;
  padding: 14px 16px;
}

.kpi-label {
  font-size: 12px;
  color: #909399;
}

.kpi-value {
  font-size: 24px;
  font-weight: 700;
  margin: 6px 0 4px;
  color: #e5eaf3;

  &.primary {
    color: #409eff;
  }

  &.success {
    color: #67c23a;
  }

  &.small-val {
    font-size: 18px;
    text-transform: uppercase;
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

.tab-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 12px;
}

.toolbar-left {
  display: flex;
  align-items: center;
  gap: 8px;
}

.filter-input {
  width: 240px;
}

.tag-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.secret-chip {
  padding: 1px 6px;
  border-radius: 4px;
  background: #232732;
  color: #79bbff;
  font-size: 11px;
}

.preview-layout {
  display: grid;
  grid-template-columns: 360px 1fr;
  gap: 16px;
}

.preview-result {
  background: #11141b;
  border: 1px solid #262932;
  border-radius: 8px;
  padding: 12px;
}

.preview-sources {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  margin: 10px 0;
}

.json-pre {
  margin: 0;
  padding: 10px;
  border-radius: 6px;
  background: #0b0d12;
  color: #cfd3dc;
  font-size: 12px;
  overflow: auto;
  max-height: 360px;
}

.form-row-2 {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 12px;
}

.form-row-4 {
  display: grid;
  grid-template-columns: repeat(4, 1fr);
  gap: 10px;
}

.check-row {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
}

.reveal-box {
  margin-top: 14px;
}

.mono {
  font-family: monospace;
}

.strong {
  font-weight: 600;
}

.small-text {
  font-size: 12px;
}

.muted {
  color: #909399;
  font-size: 12px;
}

.error-hint {
  display: flex;
  flex-direction: column;
  gap: 8px;
  font-size: 12px;
  line-height: 1.5;

  code {
    padding: 1px 5px;
    border-radius: 4px;
    background: rgba(0, 0, 0, 0.25);
  }
}

.error-actions {
  display: flex;
  gap: 8px;
}

@media (max-width: 960px) {
  .preview-layout {
    grid-template-columns: 1fr;
  }
}
</style>
