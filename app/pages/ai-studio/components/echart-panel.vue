<template>
  <div ref="containerRef" class="echart-panel" :style="{ height: height }"></div>
</template>

<script setup>
import { ref, onMounted, onBeforeUnmount, watch } from 'vue';
import * as echarts from 'echarts';

const props = defineProps({
  option: {
    type: Object,
    default: () => ({}),
  },
  height: {
    type: String,
    default: '300px',
  },
});

const emit = defineEmits(['node-click']);
const containerRef = ref(null);
let chartInstance = null;
let resizeObserver = null;

function renderChart() {
  if (!chartInstance || !props.option) return;
  chartInstance.setOption(props.option, true);
}

onMounted(() => {
  if (!containerRef.value) return;
  chartInstance = echarts.init(containerRef.value, 'dark');
  chartInstance.on('click', (params) => {
    emit('node-click', params);
  });
  renderChart();

  if (typeof ResizeObserver !== 'undefined') {
    resizeObserver = new ResizeObserver(() => {
      if (chartInstance) chartInstance.resize();
    });
    resizeObserver.observe(containerRef.value);
  }
});

watch(() => props.option, () => {
  renderChart();
}, { deep: true });

onBeforeUnmount(() => {
  if (resizeObserver) {
    resizeObserver.disconnect();
    resizeObserver = null;
  }
  if (chartInstance) {
    chartInstance.dispose();
    chartInstance = null;
  }
});
</script>

<style lang="less" scoped>
.echart-panel {
  width: 100%;
  min-height: 220px;
}
</style>
