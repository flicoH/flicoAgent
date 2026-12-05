#!/usr/bin/env node
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { existsSync } = require('node:fs');
const { mkdir, mkdtemp, rm, symlink } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');

async function main() {
  const repoRoot = resolve(__dirname, '..');
  const pkgJson = require(join(repoRoot, 'package.json'));
  const workDir = await mkdtemp(join(tmpdir(), 'flico-pkg-gate-'));

  try {
    const npmCacheDir = join(workDir, 'npm-cache');
    const packOut = execFileSync('npm', ['pack', '--silent', '--cache', npmCacheDir, '--pack-destination', workDir], {
      cwd: repoRoot,
      env: {
        ...process.env,
        npm_config_cache: npmCacheDir,
        NPM_CONFIG_CACHE: npmCacheDir,
      },
      encoding: 'utf8',
    }).trim().split(/\r?\n/).filter(Boolean).pop();

    if (!packOut) {
      throw new Error('npm pack did not output a tarball filename');
    }

    const tarballPath = join(workDir, packOut);
    const extractDir = join(workDir, 'extracted');
    await mkdir(extractDir, { recursive: true });
    execFileSync('tar', ['-xzf', tarballPath, '-C', extractDir]);

    const pkgRoot = join(extractDir, 'package');
    assert.ok(existsSync(join(pkgRoot, 'package.json')), 'Packed tarball must include package.json');

    // 验证显式声明的公共导出路径与类型声明文件均存在于打包产物中
    const expectedFiles = [
      'index.js',
      'index.d.ts',
      'core.d.ts',
      'nest.d.ts',
      'studio.js',
      'studio.d.ts',
      'dist/core-public.js',
      'dist/nest-public.js',
      'dist/nest-core.js',
      'dist/ai/eval/run-suite.js',
      'dist/ai/eval/assertions.js',
      'dist/ai/eval/cli.js',
      'dist/ai/mcp/cli.js',
      'docs/openapi.json',
    ];
    for (const rel of expectedFiles) {
      assert.ok(existsSync(join(pkgRoot, rel)), `Missing packed artifact: ${rel}`);
    }

    // 构造外部消费方目录，并通过 exports 映射真实验证包公共入口
    const consumerDir = join(workDir, 'consumer');
    const scopeDir = join(consumerDir, 'node_modules', '@flicoh');
    await mkdir(scopeDir, { recursive: true });
    await symlink(pkgRoot, join(scopeDir, 'agent'));

    const nodeEnv = {
      ...process.env,
      NODE_PATH: join(repoRoot, 'node_modules'),
    };

    const smokeScript = [
      "const assert = require('node:assert/strict');",
      "const root = require('@flicoh/agent');",
      "assert.equal(typeof root.serverStart, 'function');",
      "assert.equal(typeof root.defineTool, 'function');",
      "const viteLoadedAtRoot = Object.keys(require.cache).some(k => k.includes('/vite/') || k.endsWith('/vite/dist/node/index.js'));",
      "assert.equal(viteLoadedAtRoot, false, 'Requiring @flicoh/agent must lazy-load Vite');",
      "const core = require('@flicoh/agent/core');",
      "assert.equal(typeof core.defineTool, 'function');",
      "assert.equal(typeof core.defineSkill, 'function');",
      "assert.equal(typeof core.defineAgent, 'function');",
      "assert.equal(typeof core.defineWorkflowExtension, 'function');",
      "assert.equal(typeof core.LangGraphOrchestratorService, 'function');",
      "assert.equal(typeof core.ExecutorService, 'function');",
      "assert.equal(typeof core.RedisJobStore, 'function');",
      "assert.equal(typeof core.MysqlJobStore, 'function');",
      "assert.equal(typeof core.OptimisticLockError, 'function');",
      "assert.equal(typeof core.RagWriteCoordinator, 'function');",
      "const viteLoadedAtCore = Object.keys(require.cache).some(k => k.includes('/vite/') || k.endsWith('/vite/dist/node/index.js'));",
      "assert.equal(viteLoadedAtCore, false, 'Requiring @flicoh/agent/core must not load Vite');",
      "const nest = require('@flicoh/agent/nest');",
      "assert.equal(typeof nest.RuntimeModule, 'function');",
      "assert.equal(typeof nest.LangGraphOrchestratorService, 'function');",
      "assert.equal(typeof nest.defineTool, 'function');",
      "const nestCore = require('@flicoh/agent/nest-core');",
      "assert.equal(typeof nestCore.Reflector, 'function');",
      "assert.ok(nestCore.APP_GUARD);",
      "const studio = require('@flicoh/agent/studio');",
      "assert.equal(typeof studio.serverStart, 'function');",
      "assert.equal(typeof studio.frontendBuild, 'function');",
      "assert.equal(typeof studio.resolveStudioOptions, 'function');",
      "const evalPkg = require('@flicoh/agent/eval');",
      "assert.equal(typeof evalPkg.runSuite, 'function');",
      "const openapi = require('@flicoh/agent/openapi.json');",
      "assert.ok(openapi && openapi.paths);",
    ].join('\n');

    execFileSync(process.execPath, ['-e', smokeScript], {
      cwd: consumerDir,
      env: nodeEnv,
      stdio: 'inherit',
    });

    // 验证 bin CLI 入口可执行与 --help
    for (const [binName, binRel] of Object.entries(pkgJson.bin || {})) {
      const binPath = join(pkgRoot, binRel);
      const helpOut = execFileSync(process.execPath, [binPath, '--help'], {
        cwd: consumerDir,
        env: nodeEnv,
        encoding: 'utf8',
      });
      assert.ok(helpOut.length > 0, `CLI binary ${binName} returned empty --help output`);
    }

    console.log(`[verify:package] OK (${packOut} verified all exports & CLIs)`);
  } finally {
    await rm(workDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 30 }).catch(() => undefined);
  }
}

main().catch((error) => {
  console.error('[verify:package] FAILED:', error);
  process.exit(1);
});
