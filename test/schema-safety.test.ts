import { describe, it, expect, afterAll } from 'vitest';
import { execFileSync, spawnSync } from 'child_process';
import { writeFileSync, readFileSync, mkdirSync, mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { processFile } from 'embedoc';
import yaml from 'js-yaml';
import ts from 'typescript';
import { parseSchema } from '../src/parser';
import { sqlSchema } from '../src/datasource';
import { litedbmodelColumns } from '../src/renderer';
import { generateColumnCode } from '../src/code-generator';
import { mapColumnType } from '../src/type-mapper';
import { tableNameToModelClass } from '../src/naming';
import type { ColumnDef, DatabaseDialect } from '../src/types';

const TMP_DIR = mkdtempSync(join(tmpdir(), 'ldbmgen-schema-safety-'));
const CLI_PATH = join(import.meta.dirname!, '..', 'dist', 'litedbmodel-gen.bundle.mjs');

afterAll(() => rmSync(TMP_DIR, { recursive: true, force: true }));

/** Each table's columns as `name:sqlType[:pk][:null]`. */
function summary(sql: string, database: DatabaseDialect = 'PostgreSQL') {
  return parseSchema(sql, { database }).map((table) => [
    table.name,
    table.columns.map((c) => c.name + ':' + c.sqlType + (c.isPrimaryKey ? ':pk' : '') + (c.isNullable ? ':null' : '')),
  ]);
}

function datasource(sql: string, options: Record<string, unknown> = {}) {
  const path = join(mkdtempSync(join(TMP_DIR, 'ds-')), 'schema.sql');
  writeFileSync(path, sql);
  return sqlSchema.create({ type: 'sql_schema', path, database: 'PostgreSQL', ...options });
}

describe('two tables that would share a model', () => {
  it('rejects tables of the same name in two schemas', async () => {
    const sql = 'CREATE TABLE auth.users (id uuid NOT NULL, secret text);\nCREATE TABLE public.users (id integer NOT NULL, name text);';
    await expect(datasource(sql)).rejects.toThrow(/"users".*more than once/);
  });

  it('rejects two table names that become one class, and takes model_classes', async () => {
    const sql = 'CREATE TABLE user (id int);\nCREATE TABLE users (id int);';
    await expect(datasource(sql)).rejects.toThrow(/"user" and "users".*model_classes/);

    const ds = await datasource(sql, { model_classes: { user: 'Account' } });
    const records = (await ds.getAll()) as Record<string, unknown>[];
    expect(records.map((r) => r['model_class'])).toEqual(['Account', 'User']);
  });

  it('skips a repeated CREATE TABLE IF NOT EXISTS, as the database does', async () => {
    const sql = 'CREATE TABLE IF NOT EXISTS public.t (a int);\nCREATE TABLE IF NOT EXISTS public.t (a int, b int);';
    expect(summary(sql)).toEqual([['t', ['a:int:null']]]);
    const ds = await datasource(sql);
    expect(await ds.getAll()).toHaveLength(1);
  });
});

describe('statements that change a table after its CREATE TABLE', () => {
  const pg = 'CREATE TABLE public.t (id integer NOT NULL, a text, b text);\n';

  it.each([
    'ALTER TABLE t ADD COLUMN email text;',
    'ALTER TABLE t ADD email text;',
    'ALTER TABLE t ADD COLUMN IF NOT EXISTS email text;',
    'ALTER TABLE t OWNER TO app, ADD COLUMN email text;',
    'ALTER TABLE t DROP COLUMN b;',
    'ALTER TABLE t DROP b CASCADE;',
    'ALTER TABLE t DROP COLUMN IF EXISTS B;',
    'ALTER TABLE t RENAME a TO aa;',
    'ALTER TABLE t RENAME COLUMN a TO aa;',
    'ALTER TABLE t RENAME TO t2;',
    'ALTER TABLE t ALTER COLUMN a TYPE integer;',
    'ALTER TABLE ONLY public.t ALTER a SET DATA TYPE varchar(10);',
    'ALTER TABLE t ALTER COLUMN a SET NOT NULL;',
    'ALTER TABLE t ALTER COLUMN id DROP NOT NULL;',
  ])('rejects %s', (statement) => {
    expect(() => parseSchema(pg + statement)).toThrow(/Cannot apply the ALTER TABLE of/);
  });

  it.each([
    'DROP TABLE t;',
    'DROP TABLE IF EXISTS public.t CASCADE;',
    'DROP TABLE other, t;',
  ])('rejects %s of a table defined before it', (statement) => {
    expect(() => parseSchema(pg + statement)).toThrow(/Cannot apply DROP TABLE/);
  });

  // phpMyAdmin writes a view's columns as a table first, and the view itself at the end of the dump.
  const standIn = 'CREATE TABLE `v` (`id` int(11), `name` varchar(50));\nCREATE TABLE `t` (`id` int(11));\n';
  const view = 'CREATE ALGORITHM=UNDEFINED DEFINER=`root`@`localhost` SQL SECURITY DEFINER VIEW `v`  AS SELECT `t`.`id` AS `id` FROM `t` ;';

  it.each([view, 'CREATE VIEW v AS SELECT 1;', 'CREATE OR REPLACE VIEW `v` (`id`) AS SELECT 1;'])(
    'accepts the DROP TABLE of a stand-in that %s replaces, and reads the same tables',
    (createView) => {
      const sql = `${standIn}DROP TABLE IF EXISTS \`v\`;\n${createView}`;
      expect(summary(sql, 'MySQL')).toEqual(summary(standIn, 'MySQL'));
    },
  );

  it.each([
    ['no view follows', 'DROP TABLE IF EXISTS `v`;'],
    ['the view precedes it', `${view}\nDROP TABLE \`v\`;`],
    ['only one of its tables becomes a view', `DROP TABLE \`v\`, \`t\`;\n${view}`],
    ['the table is created again', 'DROP TABLE `v`;\nCREATE TABLE `v` (`id` int, `more` int);\nALTER TABLE `v` ADD PRIMARY KEY (`id`);'],
  ])('rejects a DROP TABLE when %s', (_case, statements) => {
    expect(() => parseSchema(standIn + statements, { database: 'MySQL' })).toThrow(/Cannot apply DROP TABLE/);
  });

  it.each([
    'RENAME TABLE `t` TO `u`;',
    'RENAME TABLE `a` TO `b`, `t` TO `u`;',
    'RENAME TABLE `t` TO `old`, `new` TO `t`;',
  ])('rejects %s of a table defined before it', (statement) => {
    expect(() => parseSchema(standIn + statement, { database: 'MySQL' })).toThrow(/Cannot apply RENAME TABLE/);
  });

  it('accepts a RENAME TABLE of tables the schema does not define', () => {
    const sql = `${standIn}RENAME TABLE \`a\` TO \`b\`, \`c\` TO \`d\`;`;
    expect(summary(sql, 'MySQL')).toEqual(summary(standIn, 'MySQL'));
  });

  describe('a DROP CONSTRAINT', () => {
    const users = 'CREATE TABLE public.users (id integer NOT NULL, email text NOT NULL);\n';
    const added = (name: string) => `ALTER TABLE ONLY public.users ADD CONSTRAINT ${name} PRIMARY KEY (id);\n`;
    const drop = (name: string) => `ALTER TABLE ONLY public.users DROP CONSTRAINT ${name};`;

    it.each([
      ['a key pg_dump adds', users + added('users_pkey') + drop('users_pkey')],
      ['a key named in the CREATE TABLE', `CREATE TABLE users (id int, CONSTRAINT pk_u PRIMARY KEY (id));\n${drop('pk_u')}`],
      ['a key named in its column', `CREATE TABLE users (id int NOT NULL CONSTRAINT pk_u PRIMARY KEY);\n${drop('IF EXISTS PK_U CASCADE')}`],
      ['an unnamed key, by its default name', `CREATE TABLE users (id int PRIMARY KEY);\n${drop('"users_pkey"')}`],
      ['an unnamed added key, by its default name', `${users}ALTER TABLE users ADD PRIMARY KEY (id);\n${drop('users_pkey')}`],
      ['a key before another is added', `${users}${added('pk_u')}${drop('pk_u')}\nALTER TABLE users ADD PRIMARY KEY (email);`],
    ])('that drops %s is rejected', (_case, sql) => {
      expect(() => parseSchema(sql)).toThrow(/Cannot apply the ALTER TABLE of .*: it drops the primary key/);
    });

    it.each([
      ['another constraint', users + added('users_pkey') + drop('users_email_key')],
      ['the default name of a key that has another', users + added('pk_u') + drop('users_pkey')],
      ['a constraint of a table without a key', users + drop('users_pkey')],
      ['a constraint of a table it precedes', drop('users_pkey') + '\n' + users + added('users_pkey')],
    ])('of %s is accepted', (_case, sql) => {
      expect(() => parseSchema(sql)).not.toThrow();
    });
  });

  const mysql = 'CREATE TABLE `t` (`id` int(11) NOT NULL, `a` text, `b` text);\n';

  it.each([
    'ALTER TABLE `t` MODIFY `a` int;',
    'ALTER TABLE `t` MODIFY `a` text NOT NULL;',
    'ALTER TABLE `t` MODIFY `id` int(11) NOT NULL PRIMARY KEY;',
    'ALTER TABLE `t` CHANGE `a` `aa` text;',
    'ALTER TABLE `t` CHANGE COLUMN `id` `id` bigint NOT NULL;',
    'ALTER TABLE `t` ADD (`c` int);',
    'ALTER TABLE `t` ADD COLUMN `c` int AFTER `a`;',
    'ALTER TABLE `t` DROP PRIMARY KEY;',
    'ALTER TABLE `t` RENAME `t2`;',
    'ALTER TABLE `t` RENAME AS `t2`;',
  ])('rejects %s', (statement) => {
    expect(() => parseSchema(mysql + statement, { database: 'MySQL' })).toThrow(/Cannot apply the ALTER TABLE of/);
  });

  it('keeps reading the statements of pg_dump that leave the columns as they are', () => {
    const create = 'CREATE TABLE public.t (id integer NOT NULL, a text NOT NULL, b text);\n' +
      'ALTER TABLE ONLY public.t ADD CONSTRAINT t_pkey PRIMARY KEY (id);\n';
    const statements = [
      'DROP TABLE IF EXISTS public.other;',
      'ALTER TABLE public.t OWNER TO app;',
      "ALTER TABLE ONLY public.t ALTER COLUMN id SET DEFAULT nextval('public.t_id_seq'::regclass);",
      'ALTER TABLE public.t ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (SEQUENCE NAME public.t_id_seq);',
      'ALTER TABLE ONLY public.t ADD CONSTRAINT t_fk FOREIGN KEY (b) REFERENCES public.u(id);',
      'ALTER TABLE public.t ADD CHECK (b <> a), ADD UNIQUE (a);',
      'ALTER TABLE public.t ENABLE ROW LEVEL SECURITY;',
      'ALTER TABLE public.t DISABLE TRIGGER ALL;',
      'ALTER TABLE ONLY public.t ALTER COLUMN a SET STATISTICS 1000;',
      'ALTER TABLE ONLY public.t REPLICA IDENTITY FULL;',
      'ALTER TABLE public.t CLUSTER ON t_pkey;',
      'ALTER TABLE ONLY public.t ATTACH PARTITION public.t_1 FOR VALUES IN (1);',
      'ALTER TABLE public.t ALTER COLUMN b DROP DEFAULT, DROP CONSTRAINT t_fk;',
      'ALTER TABLE public.t ADD COLUMN IF NOT EXISTS a text;',
      'ALTER TABLE public.t DROP COLUMN IF EXISTS gone;',
      'ALTER TABLE public.t ALTER COLUMN a SET NOT NULL;',
      'ALTER TABLE public.t ALTER COLUMN id SET NOT NULL, ALTER COLUMN b DROP NOT NULL;',
      'ALTER TABLE public.t RENAME CONSTRAINT t_fk TO t_fk2;',
    ];
    expect(summary(create + statements.join('\n'))).toEqual(summary(create));
  });

  it('keeps reading the statements of mysqldump and phpMyAdmin that leave the columns as they are', () => {
    const create = 'DROP TABLE IF EXISTS `t`;\n' +
      'CREATE TABLE `t` (`id` int(11) NOT NULL, `name` varchar(50) NOT NULL, `b` int(10) unsigned DEFAULT NULL);\n' +
      'ALTER TABLE `t` ADD PRIMARY KEY (`id`), ADD UNIQUE KEY `name` (`name`), ADD KEY `b` (`b`);\n';
    const statements = [
      '/*!40000 ALTER TABLE `t` DISABLE KEYS */;',
      'ALTER TABLE `t` DISABLE KEYS;',
      'ALTER TABLE `t` MODIFY `id` int(11) NOT NULL AUTO_INCREMENT, AUTO_INCREMENT=5;',
      'ALTER TABLE `t` MODIFY COLUMN `name` varchar(50) NOT NULL AFTER `id`;',
      'ALTER TABLE `t` CHANGE `b` `b` int(10) unsigned DEFAULT NULL;',
      'ALTER TABLE `t` ADD CONSTRAINT `fk` FOREIGN KEY (`b`) REFERENCES `u` (`id`);',
      'ALTER TABLE `t` ADD PARTITION (PARTITION p1 VALUES LESS THAN (10));',
      'ALTER TABLE `t` RENAME INDEX `b` TO `b2`, DROP INDEX `b2`, DROP FOREIGN KEY `fk`;',
      "ALTER TABLE `t` ALTER COLUMN `name` SET DEFAULT 'x', ENGINE=InnoDB;",
      'ALTER TABLE `t` CONVERT TO CHARACTER SET utf8mb4;',
    ];
    expect(summary(create + statements.join('\n'), 'MySQL')).toEqual(summary(create, 'MySQL'));
  });
});

describe('the column a statement names', () => {
  it('finds a primary key column written in another case', () => {
    expect(summary('CREATE TABLE t (id int, PRIMARY KEY (ID));')).toEqual([['t', ['id:int:pk']]]);
    expect(summary('CREATE TABLE t (Id int);\nALTER TABLE t ADD PRIMARY KEY (id);')).toEqual([['t', ['Id:int:pk']]]);
  });

  it('prefers the column of the same case', () => {
    expect(summary('CREATE TABLE t ("id" int, "ID" int, PRIMARY KEY ("ID"));')).toEqual([['t', ['id:int:null', 'ID:int:pk']]]);
  });

  it('rejects a name that two columns match only in another case', () => {
    expect(() => parseSchema('CREATE TABLE t ("Id" int, "ID" int, PRIMARY KEY (id));')).toThrow(/2 columns/);
    expect(() => parseSchema('CREATE TABLE t ("Id" int, "ID" int);\nALTER TABLE t DROP COLUMN id;')).toThrow(/2 columns/);
  });
});

describe('quotes, comments and COPY data', () => {
  it.each<[string, RegExp]>([
    ["CREATE TABLE a (id int);\nCOMMENT ON TABLE a IS 'open;\nCREATE TABLE b (id int);", /Unterminated string starting at line 2/],
    ['CREATE TABLE a (id int);\nCREATE TABLE "b (id int);', /Unterminated quoted identifier starting at line 2/],
    ['CREATE TABLE a (id int);\n\n/* open\nCREATE TABLE b (id int);', /Unterminated block comment starting at line 3/],
    ['CREATE FUNCTION f() AS $body$ SELECT 1;\nCREATE TABLE b (id int);', /Unterminated dollar-quoted string starting at line 1/],
  ])('rejects %j', (sql, message) => {
    expect(() => parseSchema(sql)).toThrow(message);
  });

  it('reads a line comment that ends the file', () => {
    expect(summary('CREATE TABLE a (id int); -- the end')).toEqual([['a', ['id:int:null']]]);
  });

  it.each(['\n', '\r\n'])('does not read the data of COPY (line ending %j)', (eol) => {
    const sql = [
      'CREATE TABLE public.a (id integer NOT NULL);',
      '-- Data for Name: a; Type: TABLE DATA',
      'COPY public.a (id, n) FROM stdin;',
      "1\tO'Brien",
      '2\t; CREATE TABLE public.evil (x int);',
      '\\.',
      'CREATE TABLE public.b (id integer);',
      'ALTER TABLE ONLY public.a ADD CONSTRAINT a_pkey PRIMARY KEY (id);',
    ].join(eol);
    expect(summary(sql)).toEqual([['a', ['id:integer:pk']], ['b', ['id:integer:null']]]);
  });

  it('rejects COPY data that does not end', () => {
    expect(() => parseSchema('COPY public.a (id) FROM stdin;\n1\n')).toThrow(/COPY.*line 1/);
  });
});

describe('a marker whose table is not there', () => {
  it.each([
    ['no table parameter', '', /table parameter is required/],
    ['an unknown datasource', ' table="t" datasource="nope"', /datasource "nope" not found/],
    ['an unknown table', ' table="nope"', /Table "nope" not found/],
  ])('fails and leaves the file as it is: %s', async (_case, params, message) => {
    const ds = await datasource('CREATE TABLE t (id int);');
    const file = join(mkdtempSync(join(TMP_DIR, 'marker-')), 'T.ts');
    const content = `class T {\n  /*@embedoc:litedbmodel_columns${params}*/\n  id?: number;\n  /*@embedoc:end*/\n}\n`;
    writeFileSync(file, content);

    const result = await processFile(
      file, content, { pattern: file, comment_style: 'block' },
      { litedbmodel_columns: litedbmodelColumns }, { schema: ds }, { targets: [] },
    );

    expect(result.success).toBe(false);
    expect(result.error?.message).toMatch(message);
    expect(readFileSync(file, 'utf-8')).toBe(content);
  });
});

describe('init in a project that has its own registrations', () => {
  const renderersImport = "import { litedbmodelColumns } from 'litedbmodel-gen';";
  const datasourcesImport = "import { sqlSchema } from 'litedbmodel-gen';";
  const renderersEntry = "  litedbmodel_columns: {\n    ...litedbmodelColumns,\n    dependsOn: ['schema'],\n  },";
  const datasourcesEntry = '  sql_schema: sqlSchema,';
  const emptyDatasources = 'export const datasourceTypes = {\n};\n';
  const config = 'targets:\n  - pattern: "./docs/**/*.md"\n    comment_style: html\ndatasources: {}\n';

  function project(renderers: string, datasources: string, configText = config) {
    const dir = mkdtempSync(join(TMP_DIR, 'init-'));
    mkdirSync(join(dir, '.embedoc', 'renderers'), { recursive: true });
    mkdirSync(join(dir, '.embedoc', 'datasources'), { recursive: true });
    writeFileSync(join(dir, 'embedoc.config.yaml'), configText);
    writeFileSync(join(dir, '.embedoc', 'renderers', 'index.ts'), renderers);
    writeFileSync(join(dir, '.embedoc', 'datasources', 'index.ts'), datasources);
    return {
      dir,
      read: (path: string) => readFileSync(join(dir, path), 'utf-8'),
    };
  }

  function syntaxErrors(source: string) {
    return ts.transpileModule(source, { reportDiagnostics: true, compilerOptions: { module: ts.ModuleKind.ESNext } }).diagnostics;
  }

  /** The member names of the object `const name` is declared with. */
  function members(source: string, name: string) {
    const names: string[] = [];
    for (const statement of ts.createSourceFile('index.ts', source, ts.ScriptTarget.ESNext, true).statements) {
      if (!ts.isVariableStatement(statement)) continue;
      for (const { name: id, initializer } of statement.declarationList.declarations) {
        if (id.getText() !== name || !initializer || !ts.isObjectLiteralExpression(initializer)) continue;
        names.push(...initializer.properties.map((property) => property.name!.getText()));
      }
    }
    return names.sort();
  }

  it.each([
    ['comments in the object', 'export const embeds = {\n  // mine\n  foo,\n  bar,\n};\n', emptyDatasources],
    ['a multi-line import', "import {\n  a,\n  b,\n} from './x';\nexport const embeds = {\n  a,\n  b,\n};\n", emptyDatasources],
    ['nested braces', 'export const embeds = {\n  foo: { dependsOn: [], opts: {} },\n  bar,\n};\n', emptyDatasources],
    ['a type annotation', 'export const embeds: Record<string, unknown> = {};\n', 'export const datasourceTypes: Record<string, any> = {\n  mine,\n};\n'],
  ])('keeps the registrations: %s', (_case, renderers, datasources) => {
    const { dir, read } = project(renderers, datasources);
    execFileSync('node', [CLI_PATH, 'init'], { cwd: dir, stdio: 'pipe' });

    for (const [path, original, importLine, entry, object, key] of [
      ['.embedoc/renderers/index.ts', renderers, renderersImport, renderersEntry, 'embeds', 'litedbmodel_columns'],
      ['.embedoc/datasources/index.ts', datasources, datasourcesImport, datasourcesEntry, 'datasourceTypes', 'sql_schema'],
    ]) {
      const written = read(path);
      expect(syntaxErrors(written)).toEqual([]);
      expect(written.startsWith(importLine + '\n')).toBe(true);
      expect(written).toContain(entry);
      expect(members(written, object)).toEqual([...members(original, object), key].sort());
      // Nothing but the added lines differs from what the project had.
      const rest = written.slice(importLine.length + 1).replace('\n' + entry, '');
      expect(rest.replace(/\s+/g, '')).toBe(original.replace(/\s+/g, ''));
    }
  });

  it('leaves a file it cannot add to, and prints the lines to add', () => {
    const renderers = 'const embeds = {};\nexport { embeds };\n';
    const datasources = 'export default {};\n';
    const { dir, read } = project(renderers, datasources);
    const run = spawnSync('node', [CLI_PATH, 'init'], { cwd: dir, encoding: 'utf-8' });

    expect(run.status).toBe(0);
    expect(read('.embedoc/renderers/index.ts')).toBe(renderers);
    expect(read('.embedoc/datasources/index.ts')).toBe(datasources);
    for (const line of [renderersImport, renderersEntry, datasourcesImport, datasourcesEntry]) {
      expect(run.stderr).toContain(line);
    }
    expect(run.stdout).not.toMatch(/update\s.*index\.ts/);
  });

  it('leaves the config when another datasource is named schema, and prints what to add', () => {
    const other = 'targets:\n  - pattern: "./docs/**/*.md"\n    comment_style: html\ndatasources:\n  schema:\n    type: sqlite\n    path: ./a.db\n';
    const { dir, read } = project('export const embeds = {\n};\n', emptyDatasources, other);
    const run = spawnSync('node', [CLI_PATH, 'init'], { cwd: dir, encoding: 'utf-8' });

    expect(run.status).toBe(0);
    expect(read('embedoc.config.yaml')).toBe(other);
    expect(() => yaml.load(read('embedoc.config.yaml'))).not.toThrow();
    for (const text of ['"schema"', 'type: sql_schema', 'template: model.hbs', 'pattern: "./models/**/*.ts"']) {
      expect(run.stderr).toContain(text);
    }
  });
});

describe('column types', () => {
  const column = (sqlType: string): ColumnDef => ({ name: 'c', sqlType, isPrimaryKey: false, isNullable: false, isArray: false });

  it('maps tinyint as int, and tinyint(1) still as boolean', () => {
    const [table] = parseSchema('CREATE TABLE t (a tinyint, b tinyint(4) NOT NULL, c tinyint(1), d int);', { database: 'MySQL' });
    const [a, b, c, d] = table.columns.map(mapColumnType);
    expect(a).toEqual(d);
    expect(b).toEqual(d);
    expect(c.tsType).toBe('boolean');
  });

  it('maps a schema-qualified citext as text, and no other qualified type', () => {
    const [table] = parseSchema('CREATE TABLE t (a public.citext, b extensions.citext, c text, d public.mood);');
    const [a, b, c, d] = table.columns.map(mapColumnType);
    expect(a).toEqual(c);
    expect(b).toEqual(c);
    expect(d.tsType).toBe('unknown');
    expect(mapColumnType(column('public.text')).tsType).toBe('unknown');
  });
});

describe('a pg_dump schema', () => {
  it('generates the same model code, the citext column now as text', () => {
    const fixture = (name: string) => readFileSync(join(import.meta.dirname!, 'fixtures', name), 'utf-8');
    const generated = parseSchema(fixture('pg-dump.sql'))
      .map((table) => `== ${table.name} ${tableNameToModelClass(table.name, { 'Order Items': 'OrderItem' })}\n${generateColumnCode(table)}\n`)
      .join('');

    const mail = generateColumnCode({ name: '', columns: [{ name: 'mail', sqlType: 'text', isPrimaryKey: false, isNullable: true, isArray: false }] });
    expect(generated).toBe(fixture('pg-dump.generated.txt').replace(/^.* mail\?.*$/m, mail));
  });
});
