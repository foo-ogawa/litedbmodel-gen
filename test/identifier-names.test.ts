import { describe, it, expect } from 'vitest';
import ts from 'typescript';
import { generateColumnCode } from '../src/code-generator';
import { tableNameToModelClass } from '../src/naming';
import { parseSchema } from '../src/parser';

function columnsOf(sql: string) {
  return generateColumnCode(parseSchema(sql)[0]);
}

describe('a column name that is not an identifier', () => {
  it('is written as a string literal, so the model parses', () => {
    const code = columnsOf('CREATE TABLE t ("first name" text, "order-id" int NOT NULL, "1st" text NOT NULL, "a""b\\c" text NOT NULL);');

    expect(code.split('\n')).toEqual([
      '  @column() "first name"?: string | null;',
      '  @column() "order-id"?: number;',
      '  @column() "1st"?: string;',
      '  @column() "a\\"b\\\\c"?: string;',
    ]);
    const source = `class T {\n${code}\n}`;
    expect(ts.transpileModule(source, { reportDiagnostics: true, compilerOptions: { experimentalDecorators: true } }).diagnostics).toEqual([]);
  });

  it('leaves identifier names as they are', () => {
    const code = columnsOf('CREATE TABLE t (id int PRIMARY KEY, "userName" text, _a text, "$b" text, "ユーザー名" text, "class" text);');

    expect(code.split('\n')).toEqual([
      '  @column({ primaryKey: true }) id?: number;',
      '  @column() userName?: string | null;',
      '  @column() _a?: string | null;',
      '  @column() $b?: string | null;',
      '  @column() ユーザー名?: string | null;',
      '  @column() class?: string | null;',
    ]);
  });
});

describe('a table whose class name is not an identifier', () => {
  it.each(['Order Items', 'order-items', '2024_logs', 'a/b'])('fails, naming %j and model_classes', (table) => {
    expect(() => tableNameToModelClass(table)).toThrow(`"${table}"`);
    expect(() => tableNameToModelClass(table)).toThrow(/model_classes/);
  });

  it('takes the class model_classes names for it', () => {
    expect(tableNameToModelClass('Order Items', { 'Order Items': 'OrderItem' })).toBe('OrderItem');
  });

  it('keeps the class of an ordinary table name', () => {
    expect(['users', 'post_tags', 'ユーザー'].map((table) => tableNameToModelClass(table))).toEqual(['User', 'PostTag', 'ユーザー']);
  });
});
