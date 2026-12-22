import { defineDatasource } from 'embedoc';
import { readFileSync } from 'fs';
import { tableNameToModelClass } from './naming.js';
import { parseSchema } from './parser.js';
import type { DatabaseDialect } from './types.js';

export const sqlSchema = defineDatasource({
  async create(config) {
    const filePath = config['path'] as string;
    const database = (config['database'] as DatabaseDialect) || 'PostgreSQL';
    const modelClasses = (config['model_classes'] as Record<string, string> | undefined) ?? {};

    const sql = readFileSync(filePath, 'utf-8');
    const tables = parseSchema(sql, { database });

    // A class names one model file and a table name one marker, so two tables cannot share either.
    const classTables = new Map<string, string>();
    const records = tables.map(t => {
      const modelClass = tableNameToModelClass(t.name, modelClasses);
      const other = classTables.get(modelClass);
      if (other === t.name) {
        throw new Error(
          `The table "${t.name}" is defined more than once (in two schemas?). Read a schema.sql that has only one of them.`,
        );
      }
      if (other !== undefined) {
        throw new Error(
          `The tables "${other}" and "${t.name}" both become the model class ${modelClass}. ` +
            'Name the class of one of them in the datasource\'s model_classes.',
        );
      }
      classTables.set(modelClass, t.name);
      return { table_name: t.name, model_class: modelClass, columns: t.columns };
    });

    return {
      type: 'sql_schema' as const,
      async query(_sql: string, params?: unknown[]) {
        if (params?.[0]) {
          return records.filter(r => r.table_name === params[0]);
        }
        return records;
      },
      async getAll() {
        return records;
      },
      async close() {},
    };
  },
});
