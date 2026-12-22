import { readFileSync, writeFileSync, existsSync, mkdirSync, copyFileSync } from 'fs';
import { resolve, dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
import yaml from 'js-yaml';
import { createProgram, type CommandHandlers } from './generated/program.js';
import { commandAudit } from './commands/audit.js';
import { commandImplement } from './commands/implement.js';
import { commandInsights } from './commands/insights.js';
import { resolvedDsl } from './generated/dsl/index.js';

const require = createRequire(import.meta.url);
const pkg = require('../package.json') as { version: string };

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

interface EmbedocDirs {
  renderersDir: string;
  datasourcesDir: string;
  templatesDir: string;
}

function resolveEmbedocDirs(configPath: string): EmbedocDirs {
  const configDir = dirname(configPath);
  const raw = readFileSync(configPath, 'utf-8');
  const config = (yaml.load(raw) ?? {}) as Record<string, unknown>;

  const renderersDir = resolve(
    configDir,
    (config['renderers_dir'] as string) ?? '.embedoc/renderers',
  );
  const datasourcesDir = resolve(
    configDir,
    (config['datasources_dir'] as string) ?? '.embedoc/datasources',
  );
  const templatesDir = resolve(
    configDir,
    (config['templates_dir'] as string) ?? '.embedoc/templates',
  );

  return { renderersDir, datasourcesDir, templatesDir };
}

const handlers: CommandHandlers = {
  // ── audit ──────────────────────────────────────────────────────────────────
  audit: async (target, opts) => {
    await commandAudit(target, {
      adapter:      opts.adapter as string | undefined,
      model:        opts.model as string | undefined,
      showPrompt:   opts.showPrompt as boolean | undefined,
      failOn:       opts.failOn as 'warning' | 'error' | 'critical' | undefined,
      output:       opts.output as string | undefined,
      reportFormat: opts.reportFormat as 'json' | 'text' | 'yaml' | undefined,
      logFile:      opts.logFile as string | undefined,
    });
  },

  // ── implement ──────────────────────────────────────────────────────────────
  implement: async (description, opts) => {
    await commandImplement(description, {
      target:       opts.target as string | undefined,
      models:       opts.models as string | undefined,
      adapter:      opts.adapter as string | undefined,
      model:        opts.model as string | undefined,
      showPrompt:   opts.showPrompt as boolean | undefined,
      failOn:       opts.failOn as 'warning' | 'error' | 'critical' | undefined,
      output:       opts.output as string | undefined,
      reportFormat: opts.reportFormat as 'json' | 'text' | 'yaml' | undefined,
      logFile:      opts.logFile as string | undefined,
    });
  },

  // ── agents ─────────────────────────────────────────────────────────────────
  agents: async (opts) => {
    const YAML = await import('yaml');
    const format = opts.format ?? 'yaml';
    try {
      if (format === 'json') {
        console.log(JSON.stringify(resolvedDsl, null, 2));
      } else {
        console.log(YAML.stringify(resolvedDsl, { lineWidth: 120 }));
      }
    } catch (err) {
      console.error(`Failed to output DSL: ${(err as Error).message}`);
      process.exit(1);
    }
  },

  // ── insights ───────────────────────────────────────────────────────────────
  insights: async (opts) => {
    try {
      await commandInsights({
        format: opts.format as string | undefined,
        projectRoot: opts.projectRoot as string | undefined,
        config: opts.config as string | undefined,
      });
    } catch (error) {
      console.error('Insights failed:', error instanceof Error ? error.message : error);
      process.exit(1);
    }
  },

  // ── init ───────────────────────────────────────────────────────────────────
  init: async (config) => {
    const configPath = config ?? 'embedoc.config.yaml';
    const absConfigPath = resolve(configPath);
    if (!existsSync(absConfigPath)) {
      process.stderr.write(JSON.stringify({
        error: "config_not_found",
        message: `${configPath} not found. Run "npx embedoc init" first.`,
      }, null, 2) + "\n");
      process.exit(3);
    }

    const dirs = resolveEmbedocDirs(absConfigPath);

    console.log('Setting up litedbmodel-gen...\n');

    copyTemplate(dirs.templatesDir);
    registerInIndex(
      dirs.renderersDir,
      'embeds',
      "import { litedbmodelColumns } from 'litedbmodel-gen';",
      `  litedbmodel_columns: {
    ...litedbmodelColumns,
    dependsOn: ['schema'],
  },`,
    );
    registerInIndex(
      dirs.datasourcesDir,
      'datasourceTypes',
      "import { sqlSchema } from 'litedbmodel-gen';",
      '  sql_schema: sqlSchema,',
    );
    if (!updateConfig(absConfigPath)) return;

    console.log('\nDone! Next steps:');
    console.log('  1. Edit embedoc.config.yaml — set path/database in the schema datasource');
    console.log('  2. npx embedoc generate --datasource schema  (create model files)');
    console.log('  3. npx embedoc build                         (fill in column definitions)');
  },
};

function copyTemplate(templatesDir: string): void {
  mkdirSync(templatesDir, { recursive: true });

  const destPath = join(templatesDir, 'model.hbs');
  if (existsSync(destPath)) {
    console.log(`  skip  ${destPath} (already exists)`);
    return;
  }

  const srcPath = resolvePackageTemplate();
  copyFileSync(srcPath, destPath);
  console.log(`  create  ${destPath}`);
}

function resolvePackageTemplate(): string {
  const candidates = [
    resolve(__dirname, '..', 'templates', 'model.hbs'),
    resolve(__dirname, 'templates', 'model.hbs'),
  ];
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  throw new Error('Could not find model.hbs template in package');
}

/**
 * Adds a registration to an embedoc index: the import as the first line of the file (imports are
 * hoisted, so any line will do) and the entry first in the exported object. Nothing already in the
 * file is rewritten. A file without that object is left as it is and the lines to add are printed.
 */
function registerInIndex(indexDir: string, objectName: string, importLine: string, entry: string): void {
  const filePath = join(indexDir, 'index.ts');
  if (!existsSync(filePath)) {
    console.error(`  warn  ${filePath} not found, skipping ${objectName} setup`);
    return;
  }

  const content = readFileSync(filePath, 'utf-8');
  if (content.includes('litedbmodel-gen')) {
    console.log(`  skip  ${filePath} (already configured)`);
    return;
  }

  // A type annotation is allowed between the name and the `=`.
  const opening = new RegExp(`^export\\s+const\\s+${objectName}(?:\\s*:[^=]*)?\\s*=\\s*\\{`, 'm').exec(content);
  if (!opening) {
    console.error(
      `  warn  ${filePath}: no "export const ${objectName} = {" found, so the file is left as it is. Add these lines:\n\n` +
        `${importLine}\n\n${entry}\n`,
    );
    return;
  }

  const at = opening.index + opening[0].length;
  const rest = content.slice(at);
  const separator = /^\r?\n/.test(rest) ? '' : '\n';
  writeFileSync(filePath, `${importLine}\n${content.slice(0, at)}\n${entry}${separator}${rest}`, 'utf-8');
  console.log(`  update  ${filePath}`);
}

/** Returns false when the config was left as it is for the user to edit. */
function updateConfig(configPath: string): boolean {
  let content = readFileSync(configPath, 'utf-8');

  const datasourceBlock = `  schema:
    type: sql_schema
    path: "./db/schema.sql"
    database: PostgreSQL
    generators:
      - output_path: "./models/{model_class}.ts"
        template: model.hbs
        overwrite: false`;

  const targetsInsert = `  - pattern: "./models/**/*.ts"
    comment_style: block`;

  // A second "schema" key would make the file unreadable, so another datasource of that name is left
  // to the user.
  const config = (yaml.load(content) ?? {}) as { datasources?: Record<string, { type?: unknown } | null> | null };
  const datasources = config.datasources ?? {};
  if ('schema' in datasources && datasources['schema']?.type !== 'sql_schema') {
    console.error(
      `  warn  ${configPath}: another datasource is already named "schema", so the file is left as it is.\n` +
        'Add the datasource and the target below, under a datasource name of your own, and use that name ' +
        'as datasource="…" in the markers and in the renderer\'s dependsOn:\n\n' +
        `datasources:\n${datasourceBlock.replace('schema:', '<name>:')}\n\ntargets:\n${targetsInsert}\n`,
    );
    return false;
  }

  if (content.includes('sql_schema')) {
    console.log('  skip  embedoc.config.yaml (sql_schema already configured)');
    return true;
  }

  if (content.includes('datasources: {}')) {
    content = content.replace('datasources: {}', 'datasources:\n' + datasourceBlock);
  } else if (content.includes('datasources:')) {
    const idx = content.indexOf('datasources:');
    const lineEnd = content.indexOf('\n', idx);
    content = content.slice(0, lineEnd + 1) + datasourceBlock + '\n' + content.slice(lineEnd + 1);
  } else {
    content += '\ndatasources:\n' + datasourceBlock + '\n';
  }

  if (!content.includes('models/**/*.ts')) {
    if (content.includes('targets:')) {
      const idx = content.indexOf('targets:');
      const lineEnd = content.indexOf('\n', idx);
      content = content.slice(0, lineEnd + 1) + targetsInsert + '\n' + content.slice(lineEnd + 1);
    }
  }

  writeFileSync(configPath, content, 'utf-8');
  console.log('  update  embedoc.config.yaml');
  return true;
}

createProgram(handlers, pkg.version).parse();
