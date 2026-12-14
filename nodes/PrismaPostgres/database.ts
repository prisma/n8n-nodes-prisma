import type {
	IDataObject,
	IExecuteFunctions,
	IHttpRequestOptions,
	ILoadOptionsFunctions,
	INodeListSearchResult,
	INodePropertyOptions,
} from 'n8n-workflow';
import { NodeApiError, NodeOperationError } from 'n8n-workflow';

import type { Condition, Operator, SortRule, TableInfo } from './rows';
import {
	buildDelete,
	buildInsert,
	buildSelect,
	buildUpdate,
	COLUMNS_QUERY,
	mapItemToColumns,
	RowInputError,
	SCHEMAS_QUERY,
	TABLES_QUERY,
	toTableInfo,
} from './rows';
import type { SqlValue, StatementKind, StatementResult } from './sql';
import {
	buildStatementRequest,
	parseStatementResponse,
	PostgresError,
	scanSql,
	serializeValue,
	STATEMENT_PATH,
	toRowObjects,
} from './sql';

const CREDENTIAL = 'prismaPostgresDatabaseApi';

type Context = IExecuteFunctions | ILoadOptionsFunctions;

function describePostgresError(error: PostgresError): string {
	const { code, detail, hint } = error.details;
	return [detail, hint, code ? `Postgres error code ${code}.` : undefined]
		.filter(Boolean)
		.join(' ');
}

export async function runStatement(
	context: Context,
	kind: StatementKind,
	sql: string,
	parameters: SqlValue[],
	itemIndex = 0,
): Promise<StatementResult> {
	const request = buildStatementRequest(kind, sql, parameters);
	const options: IHttpRequestOptions = {
		method: 'POST',
		url: STATEMENT_PATH,
		// The endpoint answers 400 to the Accept header n8n sends by default, so name the format
		headers: { 'Content-Type': request.contentType, Accept: 'application/x-ndjson' },
		body: request.body,
		json: false,
		encoding: 'text',
		// Status codes are checked below, where the response text is still available
		ignoreHttpStatusErrors: true,
		returnFullResponse: true,
	};

	const response = (await context.helpers.httpRequestWithAuthentication.call(
		context,
		CREDENTIAL,
		options,
	)) as { statusCode: number; body: unknown };
	const raw = response.body;
	if (response.statusCode < 200 || response.statusCode >= 300) {
		const text = (Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw ?? '')).trim();
		// A wrong user name or password comes back as 400 with the text "Unauthorized"
		const refused = [401, 403].includes(response.statusCode) || /unauthori[sz]ed/i.test(text);
		throw new NodeApiError(
			context.getNode(),
			{ statusCode: response.statusCode, message: text.slice(0, 500) },
			{
				itemIndex,
				httpCode: String(response.statusCode),
				message: refused
					? 'Prisma Postgres refused the connection string'
					: `Prisma Postgres answered with status ${response.statusCode}`,
				description: refused
					? 'Check the connection string in the Prisma Postgres Database credential. If the connection was deleted, create a new one for the database.'
					: text.slice(0, 500) || undefined,
			},
		);
	}

	try {
		return parseStatementResponse(raw);
	} catch (error) {
		if (error instanceof PostgresError) {
			throw new NodeOperationError(context.getNode(), error.message, {
				itemIndex,
				description: describePostgresError(error) || undefined,
			});
		}
		throw new NodeOperationError(context.getNode(), error as Error, { itemIndex });
	}
}

async function loadTable(
	context: Context,
	schema: string,
	table: string,
	itemIndex = 0,
): Promise<TableInfo> {
	const result = await runStatement(context, 'query', COLUMNS_QUERY, [schema, table], itemIndex);
	const info = toTableInfo(schema, table, toRowObjects(result));
	if (info.columns.size === 0) {
		throw new NodeOperationError(
			context.getNode(),
			`There is no table named ${schema}.${table}, or this connection cannot read it`,
			{
				itemIndex,
				description: 'Choose the table from the list to see the tables this connection can use.',
			},
		);
	}
	return info;
}

function filterResults(names: string[], filter?: string): INodeListSearchResult {
	const needle = filter?.trim().toLowerCase();
	return {
		results: names
			.filter((name) => !needle || name.toLowerCase().includes(needle))
			.map((name) => ({ name, value: name })),
	};
}

export async function searchSchemas(
	context: ILoadOptionsFunctions,
	filter?: string,
): Promise<INodeListSearchResult> {
	const result = await runStatement(context, 'query', SCHEMAS_QUERY, []);
	return filterResults(
		toRowObjects(result).map((row) => String(row.schema_name)),
		filter,
	);
}

function currentSchema(context: ILoadOptionsFunctions): string {
	const schema = context.getCurrentNodeParameter('schema', { extractValue: true });
	return typeof schema === 'string' && schema.trim() !== '' ? schema.trim() : 'public';
}

export async function searchTables(
	context: ILoadOptionsFunctions,
	filter?: string,
): Promise<INodeListSearchResult> {
	const result = await runStatement(context, 'query', TABLES_QUERY, [currentSchema(context)]);
	return filterResults(
		toRowObjects(result).map((row) => String(row.table_name)),
		filter,
	);
}

export async function getColumnOptions(
	context: ILoadOptionsFunctions,
): Promise<INodePropertyOptions[]> {
	const table = context.getCurrentNodeParameter('table', { extractValue: true });
	if (typeof table !== 'string' || table.trim() === '') return [];
	const info = await loadTable(context, currentSchema(context), table.trim());
	return [...info.columns.values()].map((column) => ({
		name: column.name,
		value: column.name,
		description: `${column.displayType}${column.isPrimaryKey ? ', primary key' : ''}${column.nullable ? '' : ', required'}`,
	}));
}

function requiredName(context: IExecuteFunctions, name: string, label: string, itemIndex: number) {
	const value = context.getNodeParameter(name, itemIndex, '', { extractValue: true });
	const text = typeof value === 'string' ? value.trim() : '';
	if (text === '') {
		throw new NodeOperationError(context.getNode(), `No ${label} was provided`, {
			itemIndex,
			description: `Choose a ${label} from the list, or switch to By Name and enter it.`,
		});
	}
	return text;
}

function readConditions(context: IExecuteFunctions, itemIndex: number): Condition[] {
	const raw = context.getNodeParameter('conditions.condition', itemIndex, []) as IDataObject[];
	return raw.map((entry) => ({
		column: String(entry.column ?? ''),
		operator: String(entry.operator ?? 'equal') as Operator,
		value: entry.value,
	}));
}

function readValues(
	context: IExecuteFunctions,
	info: TableInfo,
	item: IDataObject,
	operation: string,
	options: IDataObject,
	itemIndex: number,
): IDataObject {
	const mode = context.getNodeParameter('dataMode', itemIndex, 'autoMap') as string;
	if (mode === 'autoMap') {
		return mapItemToColumns(info, item, {
			strict: options.strict === true,
			skipKeys: operation === 'update',
		});
	}
	const raw = context.getNodeParameter('values.value', itemIndex, []) as IDataObject[];
	const values: IDataObject = {};
	for (const entry of raw) values[String(entry.column ?? '')] = entry.value;
	return values;
}

async function executeRow(
	context: IExecuteFunctions,
	operation: string,
	item: IDataObject,
	itemIndex: number,
	tables: Map<string, TableInfo>,
): Promise<IDataObject | IDataObject[]> {
	const schema = requiredName(context, 'schema', 'schema', itemIndex);
	const table = requiredName(context, 'table', 'table', itemIndex);
	const key = JSON.stringify([schema, table]);
	let info = tables.get(key);
	if (!info) {
		info = await loadTable(context, schema, table, itemIndex);
		tables.set(key, info);
	}

	const options = context.getNodeParameter('options', itemIndex, {}) as IDataObject;
	const returnRows = options.returnRows !== false;
	const combine = context.getNodeParameter('combine', itemIndex, 'AND') as 'AND' | 'OR';

	let statement;
	if (operation === 'getAll') {
		const sortRules = ((options.sort as IDataObject | undefined)?.rule ?? []) as IDataObject[];
		const sort: SortRule[] = sortRules.map((rule) => ({
			column: String(rule.column ?? ''),
			direction: rule.direction === 'DESC' ? 'DESC' : 'ASC',
		}));
		const returnAll = context.getNodeParameter('returnAll', itemIndex, false) as boolean;
		statement = buildSelect(info, {
			columns: (options.columns as string[] | undefined) ?? [],
			conditions: readConditions(context, itemIndex),
			combine,
			sort,
			limit: returnAll ? undefined : (context.getNodeParameter('limit', itemIndex, 50) as number),
		});
		return toRowObjects(
			await runStatement(context, 'query', statement.sql, statement.parameters, itemIndex),
		);
	}

	if (operation === 'insert' || operation === 'upsert') {
		const values = readValues(context, info, item, operation, options, itemIndex);
		let onConflict: { columns: string[]; action: 'update' } | undefined;
		if (operation === 'upsert') {
			const columns = context.getNodeParameter('keyColumns', itemIndex, []) as string[];
			const missing = columns.filter((column) => values[column] === undefined);
			if (missing.length > 0) {
				throw new RowInputError(
					`The row has no value for the key column ${missing.join(', ')}`,
					'Insert or Update finds the existing row by its key columns, so each row needs a value for them.',
				);
			}
			onConflict = { columns, action: 'update' };
		}
		statement = buildInsert(info, values, { returnRows, onConflict });
	} else if (operation === 'update') {
		const values = readValues(context, info, item, operation, options, itemIndex);
		statement = buildUpdate(info, values, readConditions(context, itemIndex), {
			combine,
			returnRows,
		});
	} else if (operation === 'delete') {
		statement = buildDelete(info, readConditions(context, itemIndex), { combine, returnRows });
	} else {
		throw new NodeOperationError(
			context.getNode(),
			`The operation "${operation}" is not supported for rows`,
			{
				itemIndex,
			},
		);
	}

	if (!returnRows) {
		const result = await runStatement(
			context,
			'exec',
			statement.sql,
			statement.parameters,
			itemIndex,
		);
		return { rowsAffected: Number(result.rows[0]?.[0] ?? 0) };
	}
	return toRowObjects(
		await runStatement(context, 'query', statement.sql, statement.parameters, itemIndex),
	);
}

function hasExpression(raw: unknown): boolean {
	return typeof raw === 'string' && raw.startsWith('=') && /\{\{[\s\S]*\}\}/.test(raw);
}

async function executeQuery(
	context: IExecuteFunctions,
	itemIndex: number,
): Promise<IDataObject | IDataObject[]> {
	const options = context.getNodeParameter('options', itemIndex, {}) as IDataObject;
	const raw = context.getNodeParameter('query', itemIndex, '', { rawExpressions: true });
	if (hasExpression(raw) && options.allowQueryExpressions !== true) {
		throw new NodeOperationError(context.getNode(), 'The query text contains an expression', {
			itemIndex,
			description:
				'Values written into SQL with {{ }} can change the statement (SQL injection). Write $1, $2 in the query and put the expressions under Query Parameters instead. If the expression only ever holds values you control, turn on Allow Expressions in Query under Options.',
		});
	}

	const sql = String(context.getNodeParameter('query', itemIndex, '')).trim();
	const scan = scanSql(sql);
	if (scan.statements === 0) {
		throw new NodeOperationError(context.getNode(), 'The query is empty', { itemIndex });
	}
	if (scan.statements > 1) {
		throw new NodeOperationError(context.getNode(), 'The query contains more than one statement', {
			itemIndex,
			description:
				'Each run executes exactly one statement, which stops injected SQL from adding a second one. Split the statements across several nodes.',
		});
	}

	const entries = context.getNodeParameter(
		'queryParameters.parameter',
		itemIndex,
		[],
	) as IDataObject[];
	const parameters = entries.map((entry) =>
		entry.emptyAsNull === true && (entry.value === '' || entry.value === undefined)
			? null
			: serializeValue(entry.value),
	);
	if (parameters.length !== scan.maxPlaceholder) {
		throw new NodeOperationError(
			context.getNode(),
			`The query uses ${scan.maxPlaceholder} parameter${scan.maxPlaceholder === 1 ? '' : 's'} and ${parameters.length} ${parameters.length === 1 ? 'was' : 'were'} given`,
			{
				itemIndex,
				description:
					'Add one entry under Query Parameters for each of $1, $2 and so on, in the same order.',
			},
		);
	}

	const result = await runStatement(context, 'query', sql, parameters, itemIndex);
	if (result.columns.length === 0) return { success: true };
	return toRowObjects(result);
}

/** Runs a Row or SQL Query operation for one input item. */
export async function executeDatabaseOperation(
	context: IExecuteFunctions,
	resource: string,
	operation: string,
	item: IDataObject,
	itemIndex: number,
	tables: Map<string, TableInfo>,
): Promise<IDataObject | IDataObject[]> {
	try {
		if (resource === 'query') return await executeQuery(context, itemIndex);
		return await executeRow(context, operation, item, itemIndex, tables);
	} catch (error) {
		if (error instanceof RowInputError) {
			throw new NodeOperationError(context.getNode(), error.message, {
				itemIndex,
				description: error.description,
			});
		}
		const nodeError =
			error instanceof NodeApiError || error instanceof NodeOperationError
				? error
				: new NodeOperationError(context.getNode(), error as Error, { itemIndex });
		throw nodeError;
	}
}
