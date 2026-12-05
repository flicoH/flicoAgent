/*
 * **********************************************************************************************
 *  Studio & Frontend Build Entrypoint (@flicoh/agent/studio)
 * **********************************************************************************************
 */

function resolveStudioOptions(options = {}) {
  return {
    homePage: options.homePage || '/view/ai-studio/playground',
    ...options,
  };
}

function frontendBuild(env) {
  if (env === 'local') {
    const FEBuildDev = require('./app/vite/dev.js');
    return FEBuildDev();
  }
  if (env === 'production') {
    const FEBuildProd = require('./app/vite/prod.js');
    return FEBuildProd();
  }
  return undefined;
}

function serverStart(options = {}) {
  const { bootstrap } = require('./dist/main');
  return bootstrap(resolveStudioOptions(options));
}

module.exports = {
  frontendBuild,
  serverStart,
  resolveStudioOptions,
};
