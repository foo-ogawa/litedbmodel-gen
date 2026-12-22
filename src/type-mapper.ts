import type { ColumnDef, ColumnMapping } from './types.js';

/**
 * SQL type → the `@column.*` family that DECLARES it, and the TS type that family reads back.
 *
 * The `tsType` here is the value `find()` returns, not the shape of the SQL column: litedbmodel reads
 * every INTEGER width as a JS `bigint` (behavior-contracts' one integer type, checked i64), an exact
 * decimal as its textual STRING (a JS number rounds past 2^53), and a date/timestamp as the column's
 * own textual STRING (never a TZ-shifted `Date`). Declaring `number` for an integer or `Date` for a
 * timestamp would declare a type the column never reads back.
 *
 * Every entry names a family. litedbmodel has no bare `@column()`: it inferred the type from
 * `emitDecoratorMetadata`, which esbuild (tsx / vite / vitest) never emits and standard decorators do
 * not have, so it produced untyped columns wherever that metadata was missing.
 */
const TYPE_MAP: Record<string, ColumnMapping> = {
  // Integer types — behavior-contracts has ONE integer type (`int`, a JS bigint on the TS plane,
  // checked i64), so every width reads back the same way and no value is rounded on the way in.
  'int': { decorator: '@column.bigint()', tsType: 'bigint' },
  'int2': { decorator: '@column.bigint()', tsType: 'bigint' },
  'int4': { decorator: '@column.bigint()', tsType: 'bigint' },
  'int8': { decorator: '@column.bigint()', tsType: 'bigint' },
  'integer': { decorator: '@column.bigint()', tsType: 'bigint' },
  'smallint': { decorator: '@column.bigint()', tsType: 'bigint' },
  'mediumint': { decorator: '@column.bigint()', tsType: 'bigint' },
  'tinyint': { decorator: '@column.bigint()', tsType: 'bigint' },
  'bigint': { decorator: '@column.bigint()', tsType: 'bigint' },
  'serial': { decorator: '@column.bigint()', tsType: 'bigint' },
  'bigserial': { decorator: '@column.bigint()', tsType: 'bigint' },
  'smallserial': { decorator: '@column.bigint()', tsType: 'bigint' },

  // Fixed-precision decimals read back as their EXACT decimal STRING: a JS number rounds past 2^53,
  // and `NUMERIC(38,10)` is measurably destroyed by it (spec: DECIMAL / NUMERIC / MONEY → string).
  // `@column.decimal()` declares the column numeric, so a batch write binds the string as one.
  'numeric': { decorator: '@column.decimal()', tsType: 'string' },
  'decimal': { decorator: '@column.decimal()', tsType: 'string' },

  // Floating point — inexact by definition, so a JS number loses nothing the column had
  'real': { decorator: '@column.number()', tsType: 'number' },
  'float': { decorator: '@column.number()', tsType: 'number' },
  'float4': { decorator: '@column.number()', tsType: 'number' },
  'float8': { decorator: '@column.number()', tsType: 'number' },
  'double': { decorator: '@column.number()', tsType: 'number' },
  'double precision': { decorator: '@column.number()', tsType: 'number' },
  'money': { decorator: '@column.text()', tsType: 'string' },

  // String types
  'varchar': { decorator: '@column.text()', tsType: 'string' },
  'character varying': { decorator: '@column.text()', tsType: 'string' },
  'char': { decorator: '@column.text()', tsType: 'string' },
  'character': { decorator: '@column.text()', tsType: 'string' },
  'text': { decorator: '@column.text()', tsType: 'string' },
  'tinytext': { decorator: '@column.text()', tsType: 'string' },
  'mediumtext': { decorator: '@column.text()', tsType: 'string' },
  'longtext': { decorator: '@column.text()', tsType: 'string' },
  'citext': { decorator: '@column.text()', tsType: 'string' },
  'enum': { decorator: '@column.text()', tsType: 'string' },

  // Boolean
  'boolean': { decorator: '@column.boolean()', tsType: 'boolean' },
  'bool': { decorator: '@column.boolean()', tsType: 'boolean' },

  // Date/time — read back as the column's own textual form, never a JS Date
  'timestamp': { decorator: '@column.datetime()', tsType: 'string' },
  'timestamptz': { decorator: '@column.datetime()', tsType: 'string' },
  'timestamp with time zone': { decorator: '@column.datetime()', tsType: 'string' },
  'timestamp without time zone': { decorator: '@column.datetime()', tsType: 'string' },
  'datetime': { decorator: '@column.datetime()', tsType: 'string' },
  'date': { decorator: '@column.date()', tsType: 'string' },

  // JSON — the column holds any JSON value (an array as readily as an object), so it reads back as
  // `unknown`: the caller decodes it to its own shape at the read boundary and writes any JSON value
  'json': { decorator: '@column.json<unknown>()', tsType: 'unknown' },
  'jsonb': { decorator: '@column.json<unknown>()', tsType: 'unknown' },

  // UUID
  'uuid': { decorator: '@column.uuid()', tsType: 'string' },

  // Binary — no cast exists for it; the driver's value (a Buffer) is passed through
  'bytea': { decorator: '@column.passthrough()', tsType: 'unknown' },
  'blob': { decorator: '@column.passthrough()', tsType: 'unknown' },
  'tinyblob': { decorator: '@column.passthrough()', tsType: 'unknown' },
  'mediumblob': { decorator: '@column.passthrough()', tsType: 'unknown' },
  'longblob': { decorator: '@column.passthrough()', tsType: 'unknown' },
};

const ARRAY_TYPE_MAP: Record<string, ColumnMapping> = {
  'text': { decorator: '@column.stringArray()', tsType: 'string[]' },
  'varchar': { decorator: '@column.stringArray()', tsType: 'string[]' },
  'character varying': { decorator: '@column.stringArray()', tsType: 'string[]' },
  'char': { decorator: '@column.stringArray()', tsType: 'string[]' },
  'int': { decorator: '@column.intArray()', tsType: 'number[]' },
  'int4': { decorator: '@column.intArray()', tsType: 'number[]' },
  'integer': { decorator: '@column.intArray()', tsType: 'number[]' },
  'smallint': { decorator: '@column.intArray()', tsType: 'number[]' },
  'numeric': { decorator: '@column.numericArray()', tsType: '(number | null)[]' },
  'decimal': { decorator: '@column.numericArray()', tsType: '(number | null)[]' },
  'real': { decorator: '@column.numericArray()', tsType: '(number | null)[]' },
  'float': { decorator: '@column.numericArray()', tsType: '(number | null)[]' },
  'double precision': { decorator: '@column.numericArray()', tsType: '(number | null)[]' },
  'boolean': { decorator: '@column.booleanArray()', tsType: '(boolean | null)[]' },
  'bool': { decorator: '@column.booleanArray()', tsType: '(boolean | null)[]' },
  'timestamp': { decorator: '@column.datetimeArray()', tsType: '(string | null)[]' },
  'timestamptz': { decorator: '@column.datetimeArray()', tsType: '(string | null)[]' },
};

export function mapColumnType(col: ColumnDef): ColumnMapping {
  if (col.isArray) {
    const baseType = col.sqlType.replace(/\[\]$/, '');
    const arrayMapping = ARRAY_TYPE_MAP[baseType];
    if (arrayMapping) return arrayMapping;
    return { decorator: '@column.passthrough()', tsType: 'unknown[]' };
  }

  // citext is an extension type, which pg_dump writes with its schema (`public.citext`).
  const mapping = TYPE_MAP[col.sqlType.replace(/^.+\.(?=citext$)/, '')];
  if (mapping) return mapping;

  return { decorator: '@column.passthrough()', tsType: 'unknown' };
}
