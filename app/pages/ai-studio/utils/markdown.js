import MarkdownIt from 'markdown-it';

const CITE_MARKER_RE = /\[cite:([a-f0-9]{24})\]/y;

function escapeAttr(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function createSafeMarkdownRenderer() {
  // 严格关闭 raw HTML（html: false），彻底杜绝模型/知识库输出中的 XSS 注入
  const md = new MarkdownIt({
    html: false,
    linkify: true,
    breaks: true,
    typographer: false,
  });

  // 禁止危险协议链接（javascript:, data:, vbscript:）
  const defaultValidateLink = md.validateLink.bind(md);
  md.validateLink = (url) => {
    if (!defaultValidateLink(url)) return false;
    const trimmed = String(url || '').trim().toLowerCase();
    return !(trimmed.startsWith('javascript:') || trimmed.startsWith('data:') || trimmed.startsWith('vbscript:'));
  };

  md.inline.ruler.before('link', 'studio_citation', (state, silent) => {
    CITE_MARKER_RE.lastIndex = state.pos;
    const match = CITE_MARKER_RE.exec(state.src);
    if (!match || CITE_MARKER_RE.lastIndex > state.posMax) return false;
    if (!silent) {
      const token = state.push('studio_citation', '', 0);
      token.content = match[0];
    }
    state.pos = CITE_MARKER_RE.lastIndex;
    return true;
  });

  md.renderer.rules.studio_citation = (tokens, idx, _options, env) => {
    const ref = tokens[idx].content;
    const citationMap = (env && env.citationMap) || {};
    const info = citationMap[ref];
    const indexLabel = info && info.index ? `[${info.index}]` : '[cite]';
    const title = info && info.docId ? `${info.docId} (score: ${Number(info.score || 0).toFixed(3)})` : ref;
    return `<button type="button" class="studio-cite-pill" data-cite-ref="${escapeAttr(ref)}" title="${escapeAttr(title)}">${escapeAttr(indexLabel)}</button>`;
  };

  return md;
}

const renderer = createSafeMarkdownRenderer();

/**
 * 将 Markdown 正文与结构化 citations 渲染为防 XSS 的 HTML 字符串，并将 [cite:...] 映射为可点击按钮。
 */
export function renderMarkdownWithCitations(text, citations = []) {
  if (!text || typeof text !== 'string') return '';
  const citationMap = {};
  if (Array.isArray(citations)) {
    citations.forEach((item, idx) => {
      if (item && item.ref && !citationMap[item.ref]) {
        citationMap[item.ref] = { ...item, index: idx + 1 };
      }
    });
  }
  return renderer.render(text, { citationMap });
}

/**
 * 渲染 Wiki Markdown（支持将内部 `./page?id=...` 链接标记为站内跳转按钮，同样严格禁止 raw HTML）
 */
export function renderSafeWikiMarkdown(text) {
  if (!text || typeof text !== 'string') return '';
  return renderer.render(text, {});
}
