import NodeSqlParser from 'node-sql-parser';
const { Parser } = NodeSqlParser;
import type { DatabaseDialect, TableDef, ColumnDef } from './types.js';

interface ParseSchemaOptions {
  database?: DatabaseDialect;
}

type SqlParser = InstanceType<typeof Parser>;

/** A column type as node-sql-parser reads it. */
interface ColumnType {
  dataType: string;
  length: number | undefined;
  isArray: boolean;
}

/** A top-level token of a statement, as written. */
interface Token {
  text: string;
  start: number;
  end: number;
}

/** A column as its definition writes it. */
interface ReadColumn {
  name: string;
  type: ColumnType;
  notNull: boolean;
  primaryKey: boolean;
}

/** A table as its statements define it, before its columns are reported. */
interface ReadTable {
  /** Each part of its name, without quotes: `public.users` is `['public', 'users']`. */
  name: string[];
  columns: ReadColumn[];
  /** The columns a PRIMARY KEY constraint lists, in the CREATE TABLE or in an ALTER TABLE after it. */
  primaryKey: Set<string>;
  /** The name CONSTRAINT gave the PRIMARY KEY, in a column, in a table constraint or in an ALTER TABLE. */
  primaryKeyName?: string;
}

/**
 * Reads the tables a schema defines. Each CREATE TABLE is read here, by its dialect's lexical rules:
 * the table's name and each column's name, NOT NULL and PRIMARY KEY. node-sql-parser reads only each
 * column's type, the name the type mapping is keyed on. Its grammar falls short of every database's —
 * it rejects names they accept bare (`at`, `json`, `session` in PostgreSQL, which pg_dump writes
 * unquoted), column options (`GENERATED ALWAYS AS IDENTITY`, a DEFAULT cast to a schema-qualified
 * type) and types (`boolean[]`, `point`) — so no table is ever handed to it whole.
 *
 * A PRIMARY KEY an ALTER TABLE adds is the table's as much as one in its CREATE TABLE: pg_dump writes
 * every primary key that way. Any other change to a table defined before it (its columns, its name, a
 * DROP TABLE) is an error rather than ignored: the model would not be the table the schema leaves.
 */
export function parseSchema(
  sql: string,
  options?: ParseSchemaOptions,
): TableDef[] {
  const database = options?.database || 'PostgreSQL';
  const parser = new Parser();

  const tables: ReadTable[] = [];
  // The defined tables a DROP TABLE named, with the name as written, until a CREATE VIEW takes it.
  const dropped = new Map<ReadTable, string>();
  for (const body of splitStatements(sql, database)) {
    const table = readTable(body, parser, database);
    if (table) {
      for (const gone of tablesNamed([...dropped.keys()], table.name)) refuseTableStatement('DROP', dropped.get(gone)!);
      // The database ignores a CREATE TABLE IF NOT EXISTS of a table that is already there.
      if (!(table.ifNotExists && tables.some((other) => sameName(other.name, table.name)))) tables.push(table);
      continue;
    }
    readDropOrRenameTable(tables, dropped, body, database);
    readAlterTable(tables, body, parser, database);
  }
  for (const name of dropped.values()) refuseTableStatement('DROP', name);
  return tables.map((table) => tableDef(table, database));
}

const NAME = String.raw`(?:"(?:[^"]|"")*"|\`(?:[^\`]|\`\`)*\`|\[[^\]]*\]|[\w$]+)`;
const QUALIFIED_NAME = String.raw`${NAME}(?:\s*\.\s*${NAME})*`;
const CREATE_TABLE = new RegExp(
  String.raw`^CREATE\s+(?:(?:GLOBAL|LOCAL)\s+)?(?:(?:TEMP|TEMPORARY|UNLOGGED)\s+)?TABLE\s+(IF\s+NOT\s+EXISTS\s+)?(${QUALIFIED_NAME})`,
  'i',
);
const ALTER_TABLE = new RegExp(String.raw`^ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?(${QUALIFIED_NAME})`, 'i');
const DROP_OR_RENAME_TABLE = /^(DROP|RENAME)\s+TABLE\s+(?:IF\s+EXISTS\s+)?/i;
const LEADING_NAME = new RegExp(String.raw`^${QUALIFIED_NAME}`);
/** A CREATE VIEW, with what MySQL (ALGORITHM, DEFINER, SQL SECURITY) writes before VIEW. */
const CREATE_VIEW = new RegExp(
  String.raw`^CREATE\s+(?:OR\s+REPLACE\s+)?(?:ALGORITHM\s*=\s*\w+\s+)?(?:DEFINER\s*=\s*\S+\s+)?(?:SQL\s+SECURITY\s+\w+\s+)?(?:(?:TEMP|TEMPORARY|RECURSIVE|MATERIALIZED)\s+)*VIEW\s+(?:IF\s+NOT\s+EXISTS\s+)?(${QUALIFIED_NAME})`,
  'i',
);

/**
 * Words that open a table constraint rather than a column. Each is reserved in its dialect, so a column
 * of that name is always quoted — except PostgreSQL's EXCLUDE, a constraint only before USING or its
 * element list (`exclude boolean` is a column).
 */
const TABLE_CONSTRAINT: Record<DatabaseDialect, ReadonlySet<string>> = {
  PostgreSQL: new Set(['CONSTRAINT', 'PRIMARY', 'UNIQUE', 'FOREIGN', 'CHECK', 'EXCLUDE', 'LIKE']),
  MySQL: new Set(['CONSTRAINT', 'PRIMARY', 'UNIQUE', 'FOREIGN', 'CHECK', 'KEY', 'INDEX', 'FULLTEXT', 'SPATIAL', 'LIKE']),
  SQLite: new Set(['CONSTRAINT', 'PRIMARY', 'UNIQUE', 'FOREIGN', 'CHECK']),
};

/** Words that end a column's type by opening one of its constraints or options. */
const COLUMN_OPTION_COMMON = ['CONSTRAINT', 'NOT', 'NULL', 'DEFAULT', 'PRIMARY', 'UNIQUE', 'CHECK', 'REFERENCES', 'COLLATE', 'GENERATED'];
const COLUMN_OPTION: Record<DatabaseDialect, ReadonlySet<string>> = {
  PostgreSQL: new Set([...COLUMN_OPTION_COMMON, 'STORAGE', 'COMPRESSION']),
  MySQL: new Set([
    ...COLUMN_OPTION_COMMON, 'AS', 'KEY', 'AUTO_INCREMENT', 'ON', 'VISIBLE', 'INVISIBLE', 'COMMENT',
    'COLUMN_FORMAT', 'ENGINE_ATTRIBUTE', 'SECONDARY_ENGINE_ATTRIBUTE', 'STORAGE', 'SRID',
    // Where an ALTER TABLE puts the column it modifies.
    'FIRST', 'AFTER',
  ]),
  SQLite: new Set([...COLUMN_OPTION_COMMON, 'AS']),
};

/** The SERIAL types, which the database makes NOT NULL (PostgreSQL's family, and MySQL's SERIAL). */
const SERIAL = /^(?:SMALL|BIG)?SERIAL[248]?$/i;

/**
 * The table a CREATE TABLE defines, or null for any other statement and for a partition, which is part
 * of its parent table.
 */
function readTable(
  body: string,
  parser: SqlParser,
  database: DatabaseDialect,
): (ReadTable & { ifNotExists: boolean }) | null {
  const match = CREATE_TABLE.exec(body);
  if (!match) return null;

  // A table that cannot be read is an error, never a table with fewer columns: a model generated from
  // it would silently lose them.
  const fail = (reason: string): never => {
    throw new Error(`Cannot parse the table ${match[2]}: ${reason}`);
  };

  let open = match[0].length;
  while (open < body.length && /\s/.test(body[open])) open++;
  if (body[open] !== '(') {
    if (words(tokens(body, open, body.length, database)).slice(0, 2).join(' ') === 'PARTITION OF') return null;
    fail('its columns are not listed in it');
  }
  const close = groupEnd(body, open, database);
  if (close === -1) fail('its column list is not closed');
  if (words(tokens(body, close, body.length, database)).includes('INHERITS')) {
    fail('INHERITS takes columns from another table');
  }

  const primaryKey = new Set<string>();
  const columns: ReadTable['columns'] = [];
  let keyName: string | undefined;

  for (const item of splitAtCommas(tokens(body, open + 1, close - 1, database))) {
    if (item.length === 0) continue;
    keyName ??= primaryKeyName(item);

    if (isTableConstraint(item, database)) {
      if (words(item)[0] === 'LIKE') fail('LIKE takes columns from another table');
      for (const column of primaryKeyColumns(item, body, database, fail)) primaryKey.add(column);
      continue;
    }

    columns.push(readColumn(item, body, parser, database, fail));
  }

  return { name: qualifiedName(match[2], database), columns, primaryKey, primaryKeyName: keyName, ifNotExists: !!match[1] };
}

/** The name `CONSTRAINT name PRIMARY KEY` gives the key, in a column or a table constraint. */
function primaryKeyName(item: Token[]): string | undefined {
  const itemWords = words(item);
  const at = itemWords.findIndex((word, i) => word === 'CONSTRAINT' && itemWords[i + 2] === 'PRIMARY');
  return at === -1 ? undefined : unquote(item[at + 1].text);
}

/**
 * Whether the constraint `name` is the table's PRIMARY KEY: the name it was given, or for one given
 * none, the name PostgreSQL gives it (`<table>_pkey`). Names compare in any case.
 */
function isPrimaryKeyConstraint(table: ReadTable, name: string, database: DatabaseDialect): boolean {
  const unnamed = database === 'PostgreSQL' && (table.primaryKey.size > 0 || table.columns.some((c) => c.primaryKey));
  const keyName = table.primaryKeyName ?? (unnamed ? `${table.name[table.name.length - 1]}_pkey` : undefined);
  return keyName?.toLowerCase() === name.toLowerCase();
}

/** The column a definition (its name, type and options) writes. */
function readColumn(
  item: Token[],
  sql: string,
  parser: SqlParser,
  database: DatabaseDialect,
  fail: (reason: string) => never,
): ReadColumn {
  if (!/^[\w$]/.test(item[0].text) && !NAME_QUOTES[database].includes(item[0].text[0])) {
    fail(`'${item[0].text}' does not start a column name in ${database}`);
  }
  const itemWords = words(item);
  let typeEnd = item.findIndex((token, i) => i > 0 && COLUMN_OPTION[database].has(itemWords[i]));
  if (typeEnd === -1) typeEnd = item.length;
  const options = itemWords.slice(typeEnd);

  const type = readType(parser, database, sql, item.slice(1, typeEnd));

  return {
    name: unquote(item[0].text),
    type,
    // The database also makes an identity column, a SERIAL one and (MySQL) an AUTO_INCREMENT one NOT NULL.
    notNull:
      options.some((word, i) => (word === 'NULL' && options[i - 1] === 'NOT') || (word === 'IDENTITY' && options[i - 1] === 'AS')) ||
      options.includes('AUTO_INCREMENT') ||
      (database !== 'SQLite' && SERIAL.test(type.dataType)),
    // MySQL also takes a bare KEY in a column for its PRIMARY KEY.
    primaryKey: options.some(
      (word, i) => word === 'KEY' && (options[i - 1] === 'PRIMARY' || (database === 'MySQL' && options[i - 1] !== 'UNIQUE')),
    ),
  };
}

/**
 * A RENAME TABLE of a table defined before it is an error. A DROP TABLE of one is noted in `dropped`
 * and is an error too, unless a CREATE VIEW takes the name afterwards: a dump writes a view's columns
 * as a stand-in table first. A DROP TABLE that precedes its CREATE TABLE is fine.
 */
function readDropOrRenameTable(
  tables: ReadTable[],
  dropped: Map<ReadTable, string>,
  body: string,
  database: DatabaseDialect,
): void {
  const view = CREATE_VIEW.exec(body);
  if (view) {
    for (const table of tablesNamed(tables, qualifiedName(view[1], database))) dropped.delete(table);
    return;
  }
  const match = DROP_OR_RENAME_TABLE.exec(body);
  if (!match) return;

  // Each item of a DROP TABLE is a name; each of a RENAME TABLE starts with the old one.
  for (const item of splitAtCommas(tokens(body, match[0].length, body.length, database))) {
    const name = item.length ? LEADING_NAME.exec(body.slice(item[0].start))?.[0] : undefined;
    if (!name) continue;
    for (const table of tablesNamed(tables, qualifiedName(name, database))) {
      if (match[1].toUpperCase() === 'RENAME') refuseTableStatement('RENAME', name);
      dropped.set(table, name);
    }
  }
}

function refuseTableStatement(verb: 'DROP' | 'RENAME', name: string): never {
  throw new Error(`Cannot apply ${verb} TABLE ${name}: the table is defined before it. Keep only the tables the schema leaves.`);
}

/**
 * Reads an ALTER TABLE of a table defined before it: a PRIMARY KEY it adds is the table's, an action
 * that would change the model in another way is an error, and every other action leaves the model as
 * it is.
 */
function readAlterTable(tables: ReadTable[], body: string, parser: SqlParser, database: DatabaseDialect): void {
  const match = ALTER_TABLE.exec(body);
  if (!match) return;

  const fail = (reason: string): never => {
    throw new Error(`Cannot parse the ALTER TABLE of ${match[1]}: ${reason}`);
  };
  const refuse = (change: string): never => {
    throw new Error(
      `Cannot apply the ALTER TABLE of ${match[1]}: it ${change}. Write the table as the schema leaves it in its CREATE TABLE.`,
    );
  };
  // Looked up only by an action that concerns the model, so that no other one fails on an ambiguous name.
  const target = () => findTable(tables, qualifiedName(match[1], database));
  const targetColumn = (token: Token | undefined) => {
    const table = token && target();
    const column = table && findColumn(table, unquote(token.text));
    return column ? { table, column } : undefined;
  };
  // What follows ADD or DROP is a column unless it opens a constraint, an index or (MySQL) a partition.
  const isColumn = (item: Token[]) =>
    !isTableConstraint(item, database) && !(database === 'MySQL' && words(item)[0] === 'PARTITION');

  const actions = tokens(body, match[0].length, body.length, database);
  // `name *` names the table with its descendants, as a bare name does.
  if (actions[0]?.text === '*') actions.shift();
  if (actions[actions.length - 1]?.text === ';') actions.pop();

  for (const action of splitAtCommas(actions)) {
    const verb = words(action.slice(0, 1))[0];
    const rest = action.slice(1);
    switch (verb) {
      case 'ADD': {
        if (isColumn(rest)) {
          const column = without(rest, 'COLUMN');
          const added = without(column, 'IF', 'NOT', 'EXISTS');
          const table = target();
          if (table && !(added !== column && findColumn(table, unquote(added[0].text)))) refuse('adds a column');
        } else if (isTableConstraint(rest, database)) {
          const key = primaryKeyColumns(rest, body, database, fail);
          const table = key.length ? target() : undefined;
          for (const column of key) table?.primaryKey.add(column);
          if (table) table.primaryKeyName = primaryKeyName(rest);
        }
        break;
      }
      case 'DROP': {
        if (words(rest.slice(0, 2)).join(' ') === 'PRIMARY KEY') {
          if (target()) refuse('drops the primary key');
        } else if (words(rest.slice(0, 1))[0] === 'CONSTRAINT') {
          const dropped = without(without(rest, 'CONSTRAINT'), 'IF', 'EXISTS')[0];
          const table = dropped && target();
          if (table && isPrimaryKeyConstraint(table, unquote(dropped.text), database)) refuse('drops the primary key');
        } else if (isColumn(rest)) {
          const found = targetColumn(without(without(rest, 'COLUMN'), 'IF', 'EXISTS')[0]);
          if (found) refuse(`drops the column ${found.column.name}`);
        }
        break;
      }
      case 'RENAME': {
        const [first, second] = words(rest.slice(0, 2));
        if (first === 'TO' || first === 'AS' || rest.length === 1) {
          if (target()) refuse('renames the table');
        } else {
          // RENAME [COLUMN] a TO b renames a column; RENAME CONSTRAINT / INDEX / KEY a TO b does not.
          const found = targetColumn(first === 'COLUMN' ? rest[1] : second === 'TO' ? rest[0] : undefined);
          if (found) refuse(`renames the column ${found.column.name}`);
        }
        break;
      }
      case 'ALTER': {
        const [name, ...change] = without(rest, 'COLUMN');
        const changeWords = words(change).join(' ');
        const retypes = /^(SET DATA )?TYPE\b/.test(changeWords);
        const notNull = /^(SET|DROP) NOT NULL\b/.exec(changeWords)?.[1];
        const found = retypes || notNull ? targetColumn(name) : undefined;
        if (!found) break;
        const { table, column } = found;
        if (retypes) refuse(`changes the type of the column ${column.name}`);
        const isPrimaryKey = column.primaryKey || keyColumns(table).has(column);
        const nullable = notNull === 'DROP' && !isPrimaryKey;
        if (nullable !== columnDef(column, isPrimaryKey, database).isNullable) {
          refuse(`changes whether the column ${column.name} is nullable`);
        }
        break;
      }
      case 'MODIFY':
      case 'CHANGE': {
        const named = without(without(rest, 'COLUMN'), 'IF', 'EXISTS');
        const found = targetColumn(named[0]);
        if (!found) break;
        const { table, column } = found;
        // CHANGE writes the old name before the column's new definition; MODIFY only the definition.
        const definition = verb === 'CHANGE' ? named.slice(1) : named;
        const defined = readColumn(definition, body, parser, database, fail);
        const isPrimaryKey = column.primaryKey || keyColumns(table).has(column);
        const before = columnDef(column, isPrimaryKey, database);
        const after = columnDef(defined, isPrimaryKey || defined.primaryKey, database);
        if (JSON.stringify(before) !== JSON.stringify(after)) refuse(`changes the column ${column.name}`);
        break;
      }
    }
  }
}

/** The tokens after the given keywords, or all of them when they do not start with those. */
function without(list: Token[], ...keywords: string[]): Token[] {
  return words(list.slice(0, keywords.length)).join(' ') === keywords.join(' ') ? list.slice(keywords.length) : list;
}

/** Whether an item of a column list, or what an ALTER TABLE adds, is a table constraint rather than a column. */
function isTableConstraint(item: Token[], database: DatabaseDialect): boolean {
  const [first, second] = words(item.slice(0, 2));
  return TABLE_CONSTRAINT[database].has(first) && (first !== 'EXCLUDE' || second === 'USING' || item[1]?.text[0] === '(');
}

/** The columns a table constraint's PRIMARY KEY lists; none for any other constraint. */
function primaryKeyColumns(
  constraint: Token[],
  sql: string,
  database: DatabaseDialect,
  fail: (reason: string) => never,
): string[] {
  const constraintWords = words(constraint);
  const key = constraintWords.findIndex((word, i) => word === 'PRIMARY' && constraintWords[i + 1] === 'KEY');
  if (key === -1) return [];
  const list = constraint.slice(key + 2).find((token) => token.text[0] === '(');
  if (!list) fail('its PRIMARY KEY lists no columns');
  return splitAtCommas(tokens(sql, list.start + 1, list.end - 1, database))
    .filter((part) => part.length)
    .map((part) => unquote(part[0].text));
}

/** The tables a statement's name refers to: in any case, and with or without its schema. */
function tablesNamed(tables: ReadTable[], name: string[]): ReadTable[] {
  return tables.filter((table) => {
    const parts = Math.min(table.name.length, name.length);
    const own = table.name.slice(-parts);
    return name.slice(-parts).every((part, i) => part.toLowerCase() === own[i].toLowerCase());
  });
}

/**
 * The table an ALTER TABLE names, resolved as the database resolves a bare name. None for a table the
 * schema does not define, such as a partition.
 */
function findTable(tables: ReadTable[], name: string[]): ReadTable | undefined {
  const found = tablesNamed(tables, name);
  if (found.length > 1) {
    throw new Error(`Cannot tell which table ALTER TABLE ${name.join('.')} names: ${found.length} tables have that name`);
  }
  return found[0];
}

/** Whether two tables are written under the same qualified name. */
function sameName(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((part, i) => part === b[i]);
}

/**
 * The column `name` refers to: the one of that very name, else the one that differs from it only in
 * case.
 */
function findColumn(table: ReadTable, name: string): ReadColumn | undefined {
  let found = table.columns.filter((column) => column.name === name);
  if (!found.length) found = table.columns.filter((column) => column.name.toLowerCase() === name.toLowerCase());
  if (found.length > 1) {
    throw new Error(
      `Cannot tell which column of the table ${table.name.join('.')} ${name} names: ${found.length} columns have that name`,
    );
  }
  return found[0];
}

/** The columns the table's PRIMARY KEY constraints list. */
function keyColumns(table: ReadTable): Set<ReadColumn | undefined> {
  return new Set([...table.primaryKey].map((name) => findColumn(table, name)));
}

/** Each part of a qualified name, without quotes. */
function qualifiedName(name: string, database: DatabaseDialect): string[] {
  return tokens(name, 0, name.length, database)
    .filter((token) => token.text !== '.')
    .map((token) => unquote(token.text));
}

/** The table as parseSchema reports it, its primary key read from wherever the schema declares it. */
function tableDef(table: ReadTable, database: DatabaseDialect): TableDef {
  const keys = keyColumns(table);
  return {
    name: table.name[table.name.length - 1],
    columns: table.columns.map((column) => columnDef(column, column.primaryKey || keys.has(column), database)),
  };
}

/** The column as parseSchema reports it. */
function columnDef(column: ReadColumn, isPrimaryKey: boolean, database: DatabaseDialect): ColumnDef {
  const { dataType, length, isArray } = column.type;
  return {
    name: column.name,
    sqlType: normalizeSqlType(dataType, length, isArray, database),
    isPrimaryKey,
    isNullable: !isPrimaryKey && !column.notNull,
    isArray,
  };
}

/**
 * node-sql-parser's reading of a column type. An array type it rejects (`boolean[]`) is read through its
 * element type, so it normalizes exactly as an array of a type it accepts; a type it does not know
 * (`point`, `public.citext`) keeps its own name, without its length or precision. A column with no type
 * (SQLite allows one) has an empty one.
 */
function readType(parser: SqlParser, database: DatabaseDialect, sql: string, type: Token[]): ColumnType {
  if (type.length === 0) return { dataType: '', length: undefined, isArray: false };
  const read = parseType(parser, database, sql.slice(type[0].start, type[type.length - 1].end));
  if (read) return read;

  let element = type.length;
  while (element > 1 && type[element - 1].text[0] === '[') element--;
  const isArray = element < type.length;
  const readElement = isArray ? parseType(parser, database, sql.slice(type[0].start, type[element - 1].end)) : null;
  if (readElement) return { ...readElement, isArray };

  const name = type
    .slice(0, element)
    .filter((token) => token.text[0] !== '(')
    .map((token) => token.text)
    .join(' ')
    .replace(/ ?\. ?/g, '.');
  return { dataType: name.toUpperCase(), length: undefined, isArray };
}

function parseType(parser: SqlParser, database: DatabaseDialect, type: string): ColumnType | null {
  try {
    const result: unknown = parser.astify(`CREATE TABLE lmg_probe (c ${type});`, { database });
    const stmt = (Array.isArray(result) ? result[0] : result) as Record<string, unknown>;
    const def = (stmt['create_definitions'] as Record<string, unknown>[])[0]['definition'] as Record<string, unknown>;
    // node-sql-parser gives an array type either as a `[]` suffix (TEXT[]) or as an `array` property (INTEGER[]).
    const dataType = String(def['dataType'] ?? '');
    const suffixed = dataType.endsWith('[]');
    return {
      dataType: suffixed ? dataType.slice(0, -2) : dataType,
      length: def['length'] as number | undefined,
      isArray: suffixed || !!def['array'],
    };
  } catch {
    return null;
  }
}

function normalizeSqlType(
  dataType: string,
  length: number | undefined,
  isArray: boolean,
  database: DatabaseDialect,
): string {
  let base = dataType.toLowerCase();

  if (database === 'MySQL' && base === 'tinyint' && length === 1) {
    base = 'boolean';
  }

  if (isArray) {
    return `${base}[]`;
  }

  return base;
}

/** A name without its quotes, a doubled quote inside it read as one; a bare name as written. */
function unquote(name: string): string {
  const quote = name[0];
  if (quote === '"' || quote === '`') return name.slice(1, -1).split(quote + quote).join(quote);
  if (quote === '[') return name.slice(1, -1);
  return name;
}

/** Each token's text in upper case, so a bare keyword compares equal whatever case it is written in. */
function words(list: Token[]): string[] {
  return list.map((token) => token.text.toUpperCase());
}

/**
 * The tokens between `from` and `to`: each word, quoted name and string, each parenthesized or
 * bracketed group as one token, and each other character. Comments are skipped. Only the top level is
 * tokenized, so `CHECK (x IS NOT NULL)`, `DEFAULT 'NOT NULL'` and `-- NOT NULL` never read as NOT NULL.
 */
function tokens(sql: string, from: number, to: number, database: DatabaseDialect): Token[] {
  const list: Token[] = [];
  let i = from;

  while (i < to) {
    if (/\s/.test(sql[i])) {
      i++;
      continue;
    }
    const comment = commentEnd(sql, i, database);
    if (comment > i) {
      i = comment;
      continue;
    }

    let end = skipQuotedOrComment(sql, i, database);
    if (end === i) {
      if (/[\w$]/.test(sql[i])) {
        while (end < to && /[\w$]/.test(sql[end])) end++;
      } else if (sql[i] === '(' || sql[i] === '[') {
        end = groupEnd(sql, i, database);
        if (end === -1) end = to;
      } else {
        end = i + 1;
      }
    }
    end = Math.min(end, to);
    list.push({ text: sql.slice(i, end), start: i, end });
    i = end;
  }
  return list;
}

/** The tokens split into the items a top-level comma separates. */
function splitAtCommas(list: Token[]): Token[][] {
  const items: Token[][] = [[]];
  for (const token of list) {
    if (token.text === ',') items.push([]);
    else items[items.length - 1].push(token);
  }
  return items;
}

/**
 * The index just past the parenthesis or bracket that closes the one at `open`, or -1 when none does.
 * Brackets nest like parentheses: `DEFAULT ARRAY[1, 2]` is one group.
 */
function groupEnd(sql: string, open: number, database: DatabaseDialect): number {
  let depth = 0;
  let i = open;
  while (i < sql.length) {
    const skipped = skipQuotedOrComment(sql, i, database);
    if (skipped > i) {
      i = skipped;
      continue;
    }
    if (sql[i] === '(' || sql[i] === '[') depth++;
    else if ((sql[i] === ')' || sql[i] === ']') && --depth === 0) return i + 1;
    i++;
  }
  return -1;
}

/** The characters that quote a name in each dialect. */
const NAME_QUOTES: Record<DatabaseDialect, string> = { PostgreSQL: '"', MySQL: '"`', SQLite: '"`[' };

/** The number of the line `i` is on. */
function lineOf(sql: string, i: number): number {
  return sql.slice(0, i).split('\n').length;
}

/** What is open at the end of the file would take every statement after it with it. */
function unterminated(sql: string, i: number, what: string): never {
  throw new Error(`Unterminated ${what} starting at line ${lineOf(sql, i)}`);
}

/**
 * The index just past the string, quoted identifier, dollar-quoted body or comment that starts at
 * `i`, or `i` itself when none does. Every scan over SQL text in this file goes through here, so a
 * `;`, `,` or parenthesis inside any of them is never mistaken for structure. The rules are the
 * dialect's: MySQL has `#` comments, backslash escapes and backquoted names; SQLite has backquoted and
 * bracketed names; only PostgreSQL has dollar quotes and nested block comments. One that is never
 * closed is an error.
 */
function skipQuotedOrComment(sql: string, i: number, database: DatabaseDialect): number {
  const comment = commentEnd(sql, i, database);
  if (comment > i) return comment;

  const ch = sql[i];

  if (ch === "'" || (ch !== '[' && NAME_QUOTES[database].includes(ch))) {
    // Every quote honours its own character doubled. MySQL strings also honour backslash escapes, and
    // so does a PostgreSQL E'…' string.
    const escapes =
      (database === 'MySQL' && ch !== '`') ||
      (ch === "'" && /[eE]/.test(sql[i - 1] ?? '') && !/[\w$]/.test(sql[i - 2] ?? ''));
    let j = i + 1;
    while (j < sql.length) {
      if (escapes && sql[j] === '\\') {
        j += 2;
      } else if (sql[j] === ch) {
        if (sql[j + 1] === ch) j += 2;
        else return j + 1;
      } else {
        j++;
      }
    }
    return unterminated(sql, i, ch === "'" ? 'string' : 'quoted identifier');
  }

  if (ch === '[' && NAME_QUOTES[database].includes(ch)) {
    const close = sql.indexOf(']', i + 1);
    return close === -1 ? unterminated(sql, i, 'quoted identifier') : close + 1;
  }

  if (ch === '$' && database === 'PostgreSQL' && !/[\w$]/.test(sql[i - 1] ?? '')) {
    // $$…$$ or $tag$…$tag$. A `$1` is a positional parameter, not a quote.
    const tag = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i))?.[0];
    if (tag) {
      const close = sql.indexOf(tag, i + tag.length);
      return close === -1 ? unterminated(sql, i, 'dollar-quoted string') : close + tag.length;
    }
  }

  return i;
}

/** The index just past the comment that starts at `i`, or `i` itself when none does. */
function commentEnd(sql: string, i: number, database: DatabaseDialect): number {
  const ch = sql[i];
  const next = sql[i + 1];

  if ((ch === '-' && next === '-') || (ch === '#' && database === 'MySQL')) {
    const newline = sql.indexOf('\n', i);
    return newline === -1 ? sql.length : newline + 1;
  }

  if (ch === '/' && next === '*' && database !== 'PostgreSQL') {
    const close = sql.indexOf('*/', i + 2);
    return close === -1 ? unterminated(sql, i, 'block comment') : close + 2;
  }

  if (ch === '/' && next === '*') {
    // PostgreSQL nests block comments.
    let depth = 1;
    let j = i + 2;
    while (j < sql.length && depth > 0) {
      if (sql[j] === '/' && sql[j + 1] === '*') {
        depth++;
        j += 2;
      } else if (sql[j] === '*' && sql[j + 1] === '/') {
        depth--;
        j += 2;
      } else {
        j++;
      }
    }
    return depth > 0 ? unterminated(sql, i, 'block comment') : j;
  }

  return i;
}

/**
 * Splits a schema into statements at each `;` that is not inside a string, a quoted identifier, a
 * dollar-quoted body or a comment — a function body is full of them, and a pg_dump comment
 * (`-- Name: users; Type: TABLE`) carries one too. Each statement starts at its first word, without
 * the comments before it. The rows that follow a `COPY … FROM stdin` are data, not SQL, and are
 * skipped.
 */
function splitStatements(sql: string, database: DatabaseDialect): string[] {
  const statements: string[] = [];
  let start = 0;
  let i = 0;

  while (i < sql.length) {
    const skipped = skipQuotedOrComment(sql, i, database);
    if (skipped > i) {
      i = skipped;
    } else if (sql[i] === ';') {
      const statement = withoutLeadingComments(sql.slice(start, i + 1), database);
      statements.push(statement);
      i++;
      if (database === 'PostgreSQL' && copiesFromStdin(statement, database)) i = copyDataEnd(sql, i);
      start = i;
    } else {
      i++;
    }
  }

  if (sql.slice(start).trim()) statements.push(withoutLeadingComments(sql.slice(start), database));
  return statements;
}

/** Whether the statement is a COPY whose rows follow it in the file, as pg_dump writes a table's data. */
function copiesFromStdin(statement: string, database: DatabaseDialect): boolean {
  if (!/^COPY\s/i.test(statement)) return false;
  return words(tokens(statement, 0, statement.length, database)).join(' ').includes(' FROM STDIN');
}

/** The index just past the `\.` line that ends the rows of the COPY whose statement ends at `from`. */
function copyDataEnd(sql: string, from: number): number {
  const end = /^\\\.\r?$/gm;
  end.lastIndex = from;
  if (!end.exec(sql)) throw new Error(`Cannot parse the COPY at line ${lineOf(sql, from)}: its data is not ended by \\.`);
  return end.lastIndex;
}

/** The statement with its leading whitespace and comments removed. */
function withoutLeadingComments(statement: string, database: DatabaseDialect): string {
  let i = 0;
  for (;;) {
    while (i < statement.length && /\s/.test(statement[i])) i++;
    const end = commentEnd(statement, i, database);
    if (end === i) return statement.slice(i);
    i = end;
  }
}
