'use strict';

const path = require('node:path');
const ts = require('typescript');

const rootDir = path.resolve(__dirname, '..');
const configPath = path.join(rootDir, 'tsconfig.json');
const readResult = ts.readConfigFile(configPath, ts.sys.readFile);

if (readResult.error) {
  console.error(ts.flattenDiagnosticMessageText(readResult.error.messageText, '\n'));
  process.exit(1);
}

const parsed = ts.parseJsonConfigFileContent(
  readResult.config,
  ts.sys,
  rootDir,
  {
    noEmit: true,
    noUnusedLocals: true,
    noFallthroughCasesInSwitch: true,
    noImplicitReturns: true,
    forceConsistentCasingInFileNames: true,
  },
  configPath,
);

const program = ts.createProgram({
  rootNames: parsed.fileNames,
  options: parsed.options,
});

const diagnostics = ts.getPreEmitDiagnostics(program);
const errors = [];

for (const diag of diagnostics) {
  const message = ts.flattenDiagnosticMessageText(diag.messageText, '\n');
  if (diag.file && typeof diag.start === 'number') {
    const { line, character } = diag.file.getLineAndCharacterOfPosition(diag.start);
    const rel = path.relative(rootDir, diag.file.fileName);
    errors.push(`${rel}:${line + 1}:${character + 1} - error TS${diag.code}: ${message}`);
  } else {
    errors.push(`TS${diag.code}: ${message}`);
  }
}

for (const sourceFile of program.getSourceFiles()) {
  if (sourceFile.isDeclarationFile) continue;
  const rel = path.relative(rootDir, sourceFile.fileName);
  if (!rel.startsWith('app' + path.sep)) continue;

  const report = (node, rule, msg) => {
    const { line, character } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
    errors.push(`${rel}:${line + 1}:${character + 1} - lint(${rule}): ${msg}`);
  };

  const visit = (node) => {
    if (ts.isDebuggerStatement(node)) {
      report(node, 'no-debugger', 'Unexpected debugger statement');
    } else if (ts.isVariableDeclarationList(node)) {
      const isLetOrConst = Boolean(node.flags & (ts.NodeFlags.Let | ts.NodeFlags.Const));
      if (!isLetOrConst) {
        report(node, 'no-var', 'Unexpected var declaration; use const or let');
      }
    } else if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'eval') {
      report(node, 'no-eval', 'Direct eval() is disallowed');
    } else if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'Function') {
      report(node, 'no-new-func', 'Dynamic Function constructor is disallowed');
    }
    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
}

if (errors.length > 0) {
  console.error(errors.join('\n'));
  process.exit(1);
}
