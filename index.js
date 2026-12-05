/*
 * **********************************************************************************************
 *  CopyRight (C) 2026 huangqinjia(flicoH)。
 *  Rights Reserved.
 *  其他任何个人、公司不得使用、复制、传播、修改或商业使用。
 * **********************************************************************************************
 */

// 懒加载核心与 Nest 公共导出，避免未调用 frontendBuild 时加载 Vite 前端构建器
const assertions = require('./dist/ai/eval/assertions');
const nestPublic = require('./dist/nest-public');

module.exports = {
  ...assertions,
  ...nestPublic,
  assertions,

  /**
   * 编辑构建前端工程（按需懒加载 Vite 构建模块）
   * @param {string} env 环境 local/production
   */
  frontendBuild(env) {
    if (env === 'local') {
      const FEBuildDev = require('./app/vite/dev.js');
      return FEBuildDev();
    }
    if (env === 'production') {
      const FEBuildProd = require('./app/vite/prod.js');
      return FEBuildProd();
    }
    return undefined;
  },

  /**
   * 启动服务（按需加载 Nest 启动入口）
   * @param options 项目配置，透传给 Nest
   */
  serverStart(options = {}) {
    const { bootstrap } = require('./dist/main');
    return bootstrap(options);
  },
};
