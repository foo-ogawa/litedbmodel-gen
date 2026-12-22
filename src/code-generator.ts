import type { TableDef, ColumnDef } from './types.js';
import { mapColumnType } from './type-mapper.js';
import { IDENTIFIER } from './naming.js';

export function generateColumnCode(table: TableDef): string {
  const lines = table.columns.map(col => formatColumnLine(col));
  return lines.join('\n');
}

function formatColumnLine(col: ColumnDef): string {
  const mapping = mapColumnType(col);
  const decorator = buildDecorator(col, mapping.decorator);
  const nullSuffix = col.isNullable && !col.isPrimaryKey ? ' | null' : '';
  // A quoted column may be named anything; as a string literal the property keeps the column's name.
  const property = IDENTIFIER.test(col.name) ? col.name : JSON.stringify(col.name);
  return `  ${decorator} ${property}?: ${mapping.tsType}${nullSuffix};`;
}

/**
 * Carry the column's OPTIONS into the decorator the type mapping picked: every `@column.*` family
 * takes the same `ColumnOptions` the bare `@column()` does, so a primary key keeps its type conversion.
 */
function buildDecorator(col: ColumnDef, baseDecorator: string): string {
  if (!col.isPrimaryKey) return baseDecorator;
  return baseDecorator.replace(/\(\)$/, '({ primaryKey: true })');
}
