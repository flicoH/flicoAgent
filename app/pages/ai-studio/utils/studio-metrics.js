/**
 * AI Studio 纯函数可视化与指标聚合工具集
 */

/**
 * 根据 GET /api/ai/agent/graph 返回的拓扑与可选高亮节点列表，构造 ECharts Graph 配置
 */
export function buildGraphChartOption(graph, visitedNodes = []) {
  const nodesRaw = (graph && Array.isArray(graph.nodes)) ? graph.nodes : [];
  const edgesRaw = (graph && Array.isArray(graph.edges)) ? graph.edges : [];
  const visitedSet = new Set(Array.isArray(visitedNodes) ? visitedNodes : []);

  // 按拓扑层次简单分配水平坐标，避免力导向随机跳动
  const count = Math.max(1, nodesRaw.length);
  const data = nodesRaw.map((node, index) => {
    const id = node.id || node.name;
    const isTerminal = id === '__start__' || id === '__end__';
    const isVisited = visitedSet.has(id) || visitedSet.has(node.name);
    const col = index % 4;
    const row = Math.floor(index / 4);
    return {
      id,
      name: id,
      value: node.name || id,
      x: 120 + col * 200,
      y: 100 + row * 130 + (col % 2 === 1 ? 30 : 0),
      symbolSize: isTerminal ? 42 : 56,
      itemStyle: {
        color: isVisited
          ? '#409EFF'
          : (isTerminal ? '#67C23A' : '#303133'),
        borderColor: isVisited ? '#79bbff' : '#606266',
        borderWidth: isVisited ? 3 : 1.5,
      },
      label: {
        show: true,
        color: '#E5EAF3',
        fontSize: 12,
        formatter: () => {
          if (id === '__start__') return 'START';
          if (id === '__end__') return 'END';
          return node.name || id;
        },
      },
    };
  });

  const links = edgesRaw.map((edge) => ({
    source: edge.source,
    target: edge.target,
    lineStyle: {
      type: edge.conditional ? 'dashed' : 'solid',
      color: edge.conditional ? '#E6A23C' : '#909399',
      width: 2,
      curveness: edge.conditional ? 0.18 : 0.08,
    },
    label: {
      show: Boolean(edge.conditional),
      formatter: 'cond',
      fontSize: 10,
      color: '#E6A23C',
    },
  }));

  return {
    backgroundColor: 'transparent',
    tooltip: {
      trigger: 'item',
      formatter: (params) => {
        if (params.dataType === 'edge') {
          return `${params.data.source} → ${params.data.target}${params.data.lineStyle.type === 'dashed' ? ' (conditional)' : ''}`;
        }
        return `节点: ${params.data.value} (${count} nodes)`;
      },
    },
    series: [
      {
        type: 'graph',
        layout: 'none',
        roam: true,
        edgeSymbol: ['none', 'arrow'],
        edgeSymbolSize: [4, 10],
        data,
        links,
      },
    ],
  };
}

/**
 * 从运行步骤中提取已访问图节点集合，用于执行图高亮
 */
export function extractVisitedGraphNodes(steps = []) {
  const visited = new Set(['__start__']);
  if (!Array.isArray(steps)) return [...visited];
  steps.forEach((step) => {
    if (!step) return;
    if (step.node) visited.add(step.node);
    if (step.type === 'plan') visited.add('plan');
    if (step.type === 'tool' || step.type === 'skill') visited.add('execute');
    if (step.type === 'observe') visited.add('observe');
    if (step.type === 'final' || step.type === 'guardrail') visited.add('__end__');
  });
  return [...visited];
}

/**
 * 从运行列表构建父子委派调用树（兼容按 rootRunId / parentRunId 关联）
 */
export function buildDelegationTree(runs = [], focusRun = null) {
  const map = new Map();
  const list = Array.isArray(runs) ? runs : [];
  list.forEach((r) => {
    if (r && r.runId) {
      map.set(r.runId, { ...r, children: [] });
    }
  });
  if (focusRun && focusRun.runId && !map.has(focusRun.runId)) {
    map.set(focusRun.runId, { ...focusRun, children: [] });
  }

  // 补齐 steps 中引用但尚未在 list 里的 childRunId 占位节点
  if (focusRun && Array.isArray(focusRun.steps)) {
    focusRun.steps.forEach((step) => {
      if (step && step.childRunId && !map.has(step.childRunId)) {
        map.set(step.childRunId, {
          runId: step.childRunId,
          agent: (step.output && step.output.agent) || (step.input && step.input.agent) || 'sub-agent',
          status: step.error ? 'failed' : 'succeeded',
          parentRunId: focusRun.runId,
          rootRunId: focusRun.rootRunId || focusRun.runId,
          children: [],
        });
      }
    });
  }

  const roots = [];
  map.forEach((node) => {
    if (node.parentRunId && map.has(node.parentRunId)) {
      map.get(node.parentRunId).children.push(node);
    } else {
      roots.push(node);
    }
  });

  if (focusRun && focusRun.runId) {
    const targetRootId = focusRun.rootRunId || focusRun.runId;
    const matched = roots.find(r => r.runId === targetRootId);
    if (matched) return [matched];
  }
  return roots;
}

/**
 * 汇总运营大盘 KPI 与 ECharts 趋势图表数据
 */
export function aggregateRunMetrics(runs = []) {
  const list = Array.isArray(runs) ? runs : [];
  const totalRuns = list.length;
  let succeeded = 0;
  let waitingApproval = 0;
  let failed = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let totalTokens = 0;
  let totalCost = 0;
  let costCurrency = 'USD';
  let hasCost = false;
  let durationSum = 0;
  let durationCount = 0;

  const statusCounts = {};
  const agentCounts = {};

  list.forEach((run) => {
    const status = (run && run.status) || 'succeeded';
    statusCounts[status] = (statusCounts[status] || 0) + 1;
    if (status === 'succeeded') succeeded += 1;
    else if (status === 'waiting_approval') waitingApproval += 1;
    else if (status === 'failed' || status === 'interrupted') failed += 1;

    const agent = (run && run.agent) || 'unknown';
    agentCounts[agent] = (agentCounts[agent] || 0) + 1;

    if (run && run.usage) {
      inputTokens += Number(run.usage.inputTokens || 0);
      outputTokens += Number(run.usage.outputTokens || 0);
      totalTokens += Number(run.usage.totalTokens || 0);
    }
    if (run && run.cost && typeof run.cost.totalCost === 'number') {
      totalCost += run.cost.totalCost;
      costCurrency = run.cost.currency || costCurrency;
      hasCost = true;
    }
    if (run && typeof run.modelDurationMs === 'number' && run.modelDurationMs >= 0) {
      durationSum += run.modelDurationMs;
      durationCount += 1;
    }
  });

  const chronological = [...list].reverse().slice(-20);
  const labels = chronological.map((r, idx) => {
    if (r && r.createdAt) {
      const d = new Date(r.createdAt);
      if (!Number.isNaN(d.getTime())) {
        return d.toISOString().slice(11, 19);
      }
    }
    return `#${idx + 1}`;
  });

  return {
    summary: {
      totalRuns,
      succeeded,
      waitingApproval,
      failed,
      successRate: totalRuns > 0 ? Number(((succeeded / totalRuns) * 100).toFixed(1)) : 0,
      inputTokens,
      outputTokens,
      totalTokens,
      totalCost: hasCost ? Number(totalCost.toFixed(6)) : null,
      currency: costCurrency,
      avgDurationMs: durationCount > 0 ? Math.round(durationSum / durationCount) : 0,
    },
    statusCounts,
    agentCounts,
    series: {
      labels,
      inputTokens: chronological.map(r => Number((r && r.usage && r.usage.inputTokens) || 0)),
      outputTokens: chronological.map(r => Number((r && r.usage && r.usage.outputTokens) || 0)),
      durationMs: chronological.map(r => Number((r && r.modelDurationMs) || 0)),
      cost: chronological.map(r => Number((r && r.cost && r.cost.totalCost) || 0)),
    },
  };
}

export function buildTokenTrendChartOption(metrics) {
  return {
    backgroundColor: 'transparent',
    tooltip: { trigger: 'axis' },
    legend: { data: ['Input Tokens', 'Output Tokens'], textStyle: { color: '#CFD3DC' } },
    grid: { left: 48, right: 20, top: 36, bottom: 28 },
    xAxis: {
      type: 'category',
      data: metrics.series.labels,
      axisLabel: { color: '#A3A6AD', fontSize: 11 },
    },
    yAxis: {
      type: 'value',
      axisLabel: { color: '#A3A6AD', fontSize: 11 },
      splitLine: { lineStyle: { color: '#2B2F3A' } },
    },
    series: [
      {
        name: 'Input Tokens',
        type: 'bar',
        stack: 'tokens',
        itemStyle: { color: '#409EFF' },
        data: metrics.series.inputTokens,
      },
      {
        name: 'Output Tokens',
        type: 'bar',
        stack: 'tokens',
        itemStyle: { color: '#67C23A' },
        data: metrics.series.outputTokens,
      },
    ],
  };
}

export function buildLatencyChartOption(metrics) {
  return {
    backgroundColor: 'transparent',
    tooltip: { trigger: 'axis' },
    legend: { data: ['Model Latency (ms)'], textStyle: { color: '#CFD3DC' } },
    grid: { left: 52, right: 20, top: 36, bottom: 28 },
    xAxis: {
      type: 'category',
      data: metrics.series.labels,
      axisLabel: { color: '#A3A6AD', fontSize: 11 },
    },
    yAxis: {
      type: 'value',
      axisLabel: { color: '#A3A6AD', fontSize: 11 },
      splitLine: { lineStyle: { color: '#2B2F3A' } },
    },
    series: [
      {
        name: 'Model Latency (ms)',
        type: 'line',
        smooth: true,
        symbolSize: 6,
        itemStyle: { color: '#E6A23C' },
        areaStyle: { color: 'rgba(230, 162, 60, 0.16)' },
        data: metrics.series.durationMs,
      },
    ],
  };
}

export function buildStatusPieChartOption(metrics) {
  const colorMap = {
    succeeded: '#67C23A',
    waiting_approval: '#E6A23C',
    running: '#409EFF',
    queued: '#909399',
    failed: '#F56C6C',
    cancelled: '#A8ABB2',
    interrupted: '#F56C6C',
  };
  const data = Object.keys(metrics.statusCounts).map(status => ({
    name: status,
    value: metrics.statusCounts[status],
    itemStyle: { color: colorMap[status] || '#409EFF' },
  }));

  return {
    backgroundColor: 'transparent',
    tooltip: { trigger: 'item' },
    legend: { bottom: 0, textStyle: { color: '#CFD3DC', fontSize: 11 } },
    series: [
      {
        type: 'pie',
        radius: ['42%', '68%'],
        center: ['50%', '44%'],
        label: { color: '#E5EAF3', fontSize: 11 },
        data: data.length ? data : [{ name: 'no_data', value: 0 }],
      },
    ],
  };
}
