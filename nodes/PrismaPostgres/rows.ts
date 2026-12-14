import type { IDataObject } from 'n8n-workflow';

import type { SqlValue } from './sql';
import { quoteIdentifier, serializeValue } from './sql';

/**
 * Builders for the Row operations. Every table and column name is checked against the
 * database catalog and then double-quoted; every value is sent as a bound parameter; operators
 * and sort directions come from fixed lists. No user input is ever written into the SQL text.
 */

export interface ColumnInfo {
	name: string;
	dataType: string;
	/** The type as people write it, such as text[] for an array of text. */
	displayType: string;
	isPrimaryKey: boolean;
	hasDefault: boolean;
	nullable: boolean;
}

export interface TableInfo {
	schema: string;
	table: string;
	columns: Map<string, ColumnInfo>;
}

export interface BuiltStatement {
	sql: string;
	parameters: SqlValue[];
}

export const COLUMNS_QUERY = `SELECT c.column_name, c.data_type, c.udt_name, c.is_nullable, c.column_default IS NOT NULL AS has_default,
  EXISTS (
    SELECT 1 FROM information_schema.table_constraints tc
    JOIN information_schema.key_column_usage k
      ON k.constraint_name = tc.constraint_name AND k.constraint_schema = tc.constraint_schema
     AND k.table_name = tc.table_name
    WHERE tc.constraint_type = 'PRIMARY KEY' AND tc.table_schema = c.table_schema
      AND tc.table_name = c.table_name AND k.column_name = c.column_name
  ) AS is_primary_key
FROM information_schema.columns c
WHERE c.table_schema = $1 AND c.table_name = $2
ORDER BY c.ordinal_position`;

export const TABLES_QUERY = `SELECT table_name FROM information_schema.tables
WHERE table_schema = $1 AND table_type IN ('BASE TABLE', 'VIEW')
ORDER BY table_name`;

export const SCHEMAS_QUERY = `SELECT schema_name FROM information_schema.schemata
WHERE schema_name NOT IN ('information_schema', 'pg_catalog', 'pg_toast')
  AND schema_name NOT LIKE 'pg_temp_%' AND schema_name NOT LIKE 'pg_toast_temp_%'
ORDER BY schema_name`;

export function toTableInfo(schema: string, table: string, rows: IDataObject[]): TableInfo {
	const columns = new Map<string, ColumnInfo>();
	for (const row of rows) {
		const name = String(row.column_name);
		columns.set(name, {
			name,
			dataType: String(row.data_type),
			displayType:
				row.data_type === 'ARRAY'
					? `${String(row.udt_name).replace(/^_/, '')}[]`
					: String(row.data_type),
			nullable: row.is_nullable === 'YES',
			hasDefault: row.has_default === true,
			isPrimaryKey: row.is_primary_key === true,
		});
	}
	return { schema, table, columns };
}

export class RowInputError extends Error {
	readonly description?: string;

	constructor(message: string, description?: string) {
		super(message);
		this.name = 'RowInputError';
		this.description = description;
	}
}

function tableName(info: TableInfo): string {
	return `${quoteIdentifier(info.schema)}.${quoteIdentifier(info.table)}`;
}

function column(info: TableInfo, name: string): ColumnInfo {
	const found = info.columns.get(name);
	if (!found) {
		throw new RowInputError(
			`The table ${info.schema}.${info.table} has no column named "${name}"`,
			`Columns in this table: ${[...info.columns.keys()].join(', ')}.`,
		);
	}
	return found;
}

class Parameters {
	readonly values: SqlValue[] = [];

	add(value: unknown, asArray = false): string {
		this.values.push(serializeValue(value, asArray));
		return `$${this.values.length}`;
	}
}

export const OPERATORS = {
	equal: '=',
	notEqual: '<>',
	greater: '>',
	greaterOrEqual: '>=',
	less: '<',
	lessOrEqual: '<=',
	like: 'LIKE',
	ilike: 'ILIKE',
	in: 'IN',
	isNull: 'IS NULL',
	isNotNull: 'IS NOT NULL',
} as const;

export type Operator = keyof typeof OPERATORS;

export interface Condition {
	column: string;
	operator: Operator;
	value?: unknown;
}

export interface SortRule {
	column: string;
	direction: 'ASC' | 'DESC';
}

function listValues(value: unknown): unknown[] {
	if (Array.isArray(value)) return value;
	if (typeof value === 'string') {
		const trimmed = value.trim();
		if (trimmed.startsWith('[')) {
			try {
				const parsed: unknown = JSON.parse(trimmed);
				if (Array.isArray(parsed)) return parsed;
			} catch {
				// not JSON: fall through to the comma-separated form
			}
		}
		return trimmed === '' ? [] : trimmed.split(',').map((entry) => entry.trim());
	}
	return [value];
}

function whereClause(
	info: TableInfo,
	conditions: Condition[],
	combine: 'AND' | 'OR',
	params: Parameters,
): string {
	if (conditions.length === 0) return '';
	const parts = conditions.map((condition) => {
		const col = column(info, condition.column);
		const name = quoteIdentifier(col.name);
		if (!Object.prototype.hasOwnProperty.call(OPERATORS, condition.operator)) {
			throw new RowInputError(`"${String(condition.operator)}" is not a supported operator`);
		}
		switch (condition.operator) {
			case 'isNull':
				return `${name} IS NULL`;
			case 'isNotNull':
				return `${name} IS NOT NULL`;
			case 'in':
				// One array parameter keeps the SQL the same size however many values there are
				return `${name} = ANY(${params.add(listValues(condition.value), true)})`;
			default:
				return `${name} ${OPERATORS[condition.operator]} ${params.add(
					condition.value,
					col.dataType === 'ARRAY',
				)}`;
		}
	});
	return ` WHERE ${parts.join(` ${combine === 'OR' ? 'OR' : 'AND'} `)}`;
}

function returning(info: TableInfo, returnRows: boolean): string {
	return returnRows ? ' RETURNING *' : '';
}

function assignments(info: TableInfo, values: IDataObject): Array<[ColumnInfo, unknown]> {
	return Object.entries(values).map(([name, value]) => [column(info, name), value]);
}

export function buildSelect(
	info: TableInfo,
	options: {
		columns?: string[];
		conditions?: Condition[];
		combine?: 'AND' | 'OR';
		sort?: SortRule[];
		limit?: number;
	},
): BuiltStatement {
	const params = new Parameters();
	const selected =
		options.columns && options.columns.length > 0
			? options.columns.map((name) => quoteIdentifier(column(info, name).name)).join(', ')
			: '*';
	let sql = `SELECT ${selected} FROM ${tableName(info)}`;
	sql += whereClause(info, options.conditions ?? [], options.combine ?? 'AND', params);
	if (options.sort && options.sort.length > 0) {
		sql += ` ORDER BY ${options.sort
			.map(
				(rule) =>
					`${quoteIdentifier(column(info, rule.column).name)} ${rule.direction === 'DESC' ? 'DESC' : 'ASC'}`,
			)
			.join(', ')}`;
	}
	if (options.limit !== undefined) {
		if (!Number.isInteger(options.limit) || options.limit < 1) {
			throw new RowInputError('The limit must be a whole number of 1 or more');
		}
		sql += ` LIMIT ${params.add(options.limit)}`;
	}
	return { sql, parameters: params.values };
}

export function buildInsert(
	info: TableInfo,
	values: IDataObject,
	options: {
		returnRows: boolean;
		onConflict?: { columns: string[]; action: 'nothing' | 'update' };
	},
): BuiltStatement {
	const params = new Parameters();
	const pairs = assignments(info, values);
	let sql: string;
	if (pairs.length === 0) {
		sql = `INSERT INTO ${tableName(info)} DEFAULT VALUES`;
	} else {
		const names = pairs.map(([col]) => quoteIdentifier(col.name)).join(', ');
		const placeholders = pairs
			.map(([col, value]) => params.add(value, col.dataType === 'ARRAY'))
			.join(', ');
		sql = `INSERT INTO ${tableName(info)} (${names}) VALUES (${placeholders})`;
	}
	if (options.onConflict) {
		const target = options.onConflict.columns.map((name) =>
			quoteIdentifier(column(info, name).name),
		);
		if (target.length === 0) {
			throw new RowInputError('Choose the column or columns that identify an existing row');
		}
		const keys = new Set(options.onConflict.columns);
		const updates = pairs.filter(([col]) => !keys.has(col.name));
		if (options.onConflict.action === 'update' && updates.length > 0) {
			sql += ` ON CONFLICT (${target.join(', ')}) DO UPDATE SET ${updates
				.map(([col]) => `${quoteIdentifier(col.name)} = EXCLUDED.${quoteIdentifier(col.name)}`)
				.join(', ')}`;
		} else {
			sql += ` ON CONFLICT (${target.join(', ')}) DO NOTHING`;
		}
	}
	sql += returning(info, options.returnRows);
	return { sql, parameters: params.values };
}

export function buildUpdate(
	info: TableInfo,
	values: IDataObject,
	conditions: Condition[],
	options: { combine?: 'AND' | 'OR'; returnRows: boolean },
): BuiltStatement {
	const params = new Parameters();
	const pairs = assignments(info, values);
	if (pairs.length === 0) {
		throw new RowInputError(
			'There are no column values to update',
			'Add at least one column under Values to Update, or check that the input item has fields named like the table columns.',
		);
	}
	if (conditions.length === 0) {
		throw new RowInputError(
			'Update needs at least one condition',
			'Add a condition, for example id equals {{ $json.id }}, so that only the rows you mean are changed.',
		);
	}
	const set = pairs
		.map(
			([col, value]) =>
				`${quoteIdentifier(col.name)} = ${params.add(value, col.dataType === 'ARRAY')}`,
		)
		.join(', ');
	let sql = `UPDATE ${tableName(info)} SET ${set}`;
	sql += whereClause(info, conditions, options.combine ?? 'AND', params);
	sql += returning(info, options.returnRows);
	return { sql, parameters: params.values };
}

export function buildDelete(
	info: TableInfo,
	conditions: Condition[],
	options: { combine?: 'AND' | 'OR'; returnRows: boolean },
): BuiltStatement {
	if (conditions.length === 0) {
		throw new RowInputError(
			'Delete needs at least one condition',
			'Add a condition, for example id equals {{ $json.id }}, so that only the rows you mean are deleted.',
		);
	}
	const params = new Parameters();
	let sql = `DELETE FROM ${tableName(info)}`;
	sql += whereClause(info, conditions, options.combine ?? 'AND', params);
	sql += returning(info, options.returnRows);
	return { sql, parameters: params.values };
}

/**
 * Picks the fields of an input item that match table columns. Fields with other names are
 * skipped, or rejected when `strict` is set; primary key columns are skipped when `skipKeys`
 * is set, so an update never rewrites the key it matched on.
 */
export function mapItemToColumns(
	info: TableInfo,
	item: IDataObject,
	options: { strict: boolean; skipKeys: boolean },
): IDataObject {
	const values: IDataObject = {};
	const unknown: string[] = [];
	for (const [key, value] of Object.entries(item)) {
		const col = info.columns.get(key);
		if (!col) {
			unknown.push(key);
			continue;
		}
		if (options.skipKeys && col.isPrimaryKey) continue;
		values[key] = value;
	}
	if (options.strict && unknown.length > 0) {
		throw new RowInputError(
			`The input item has fields that are not columns of ${info.schema}.${info.table}: ${unknown.join(', ')}`,
			'Remove those fields with an Edit Fields node first, or turn off Reject Unknown Fields to skip them.',
		);
	}
	return values;
}
