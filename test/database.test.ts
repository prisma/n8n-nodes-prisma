import type { IDataObject, IExecuteFunctions, INodeExecutionData } from 'n8n-workflow';
import { NodeOperationError } from 'n8n-workflow';
import { describe, expect, it, vi } from 'vitest';

import { PrismaPostgres } from '../nodes/PrismaPostgres/PrismaPostgres.node';
import { COLUMNS_QUERY } from '../nodes/PrismaPostgres/rows';

const node = new PrismaPostgres();

interface Sent {
	kind: 'query' | 'exec';
	sql: string;
	parameters: Array<string | null>;
}

const UNAUTHORIZED = '__unauthorized__';

const ORDER_COLUMNS = [
	['id', 'integer', 'NO', true, true],
	['status', 'text', 'YES', false, false],
	['email', 'text', 'YES', false, false],
];

function ndjson(columns: string[], rows: unknown[][]): string {
	return [
		JSON.stringify({ columns: columns.map((name) => ({ name, typeOid: 25 })) }),
		...rows.map((values) => JSON.stringify({ values })),
		JSON.stringify({ complete: true }),
	].join('\n');
}

function columnsResponse(): string {
	return [
		JSON.stringify({
			columns: [
				{ name: 'column_name', typeOid: 25 },
				{ name: 'data_type', typeOid: 25 },
				{ name: 'is_nullable', typeOid: 25 },
				{ name: 'has_default', typeOid: 16 },
				{ name: 'is_primary_key', typeOid: 16 },
			],
		}),
		...ORDER_COLUMNS.map(([name, type, nullable, hasDefault, pk]) =>
			JSON.stringify({ values: [name, type, nullable, hasDefault ? 't' : 'f', pk ? 't' : 'f'] }),
		),
		JSON.stringify({ complete: true }),
	].join('\n');
}

/**
 * Execute context whose HTTP helper decodes the statement the node sent. The column lookup
 * is answered from ORDER_COLUMNS; other statements get `reply`.
 */
function setup(
	params: IDataObject,
	items: IDataObject[] = [{}],
	reply: (sent: Sent) => string = () => ndjson(['id'], [['1']]),
	raw: IDataObject = {},
) {
	const sent: Sent[] = [];
	const http = vi.fn(async (_credential: string, options: IDataObject) => {
		const body = String(options.body);
		const descriptor = JSON.parse(body.split('\r\n\r\n')[1].split('\r\n')[0]) as IDataObject;
		const kind = 'query' in descriptor ? 'query' : 'exec';
		const statement: Sent = {
			kind,
			sql: String(descriptor[kind]),
			parameters: ((descriptor.parameters ?? []) as IDataObject[]).map(
				(p) => p.value as string | null,
			),
		};
		if (statement.sql === COLUMNS_QUERY) return { statusCode: 200, body: columnsResponse() };
		sent.push(statement);
		const replyText = reply(statement);
		return replyText === UNAUTHORIZED
			? { statusCode: 400, body: 'Unauthorized' }
			: { statusCode: 200, body: replyText };
	});

	const lookup = (path: string, source: IDataObject): unknown =>
		path
			.split('.')
			.reduce<unknown>((value, key) => (value as IDataObject | undefined)?.[key], source);

	const context = {
		getNode: () => ({
			id: '1',
			name: 'Prisma Postgres',
			type: 'x',
			typeVersion: 1,
			position: [0, 0],
			parameters: {},
		}),
		getInputData: () => items.map((json) => ({ json })) as INodeExecutionData[],
		getNodeParameter: (
			name: string,
			_index: number,
			fallback?: unknown,
			options?: { extractValue?: boolean; rawExpressions?: boolean },
		) => {
			if (options?.rawExpressions && raw[name] !== undefined) return raw[name];
			const value = lookup(name, params);
			if (value === undefined) return fallback;
			if (
				options?.extractValue &&
				value !== null &&
				typeof value === 'object' &&
				'value' in value
			) {
				return (value as IDataObject).value;
			}
			return value;
		},
		continueOnFail: () => false,
		helpers: {
			httpRequestWithAuthentication: http,
			returnJsonArray: (data: IDataObject | IDataObject[]) =>
				(Array.isArray(data) ? data : [data]).map((json) => ({ json })),
			constructExecutionMetaData: (
				rows: INodeExecutionData[],
				meta: { itemData: { item: number } },
			) => rows.map((row) => ({ ...row, pairedItem: meta.itemData })),
		},
	} as unknown as IExecuteFunctions;

	return {
		sent,
		http,
		run: async () => (await node.execute.call(context))[0],
	};
}

const orders = {
	resource: 'row',
	schema: { __rl: true, mode: 'name', value: 'public' },
	table: { __rl: true, mode: 'list', value: 'orders' },
};

describe('Row operations', () => {
	it('uses the database credential', async () => {
		const { http, run } = setup({ ...orders, operation: 'getAll', returnAll: true });
		await run();
		expect(http.mock.calls[0][0]).toBe('prismaPostgresDatabaseApi');
	});

	it('gets rows with conditions sent as parameters', async () => {
		const { sent, run } = setup({
			...orders,
			operation: 'getAll',
			returnAll: false,
			limit: 5,
			conditions: {
				condition: [{ column: 'email', operator: 'equal', value: "a@b.c' OR '1'='1" }],
			},
		});
		const output = await run();
		expect(sent).toEqual([
			{
				kind: 'query',
				sql: 'SELECT * FROM "public"."orders" WHERE "email" = $1 LIMIT $2',
				parameters: ["a@b.c' OR '1'='1", '5'],
			},
		]);
		expect(output).toEqual([{ json: { id: '1' }, pairedItem: { item: 0 } }]);
	});

	it('reads the table columns once for all items', async () => {
		const { http, run } = setup({ ...orders, operation: 'insert', dataMode: 'autoMap' }, [
			{ status: 'a' },
			{ status: 'b' },
		]);
		await run();
		// one column lookup + two inserts
		expect(http).toHaveBeenCalledTimes(3);
	});

	it('inserts input fields that match columns and skips the rest', async () => {
		const { sent, run } = setup({ ...orders, operation: 'insert', dataMode: 'autoMap' }, [
			{ status: 'new', email: 'x@y.z', notAColumn: 'ignored' },
		]);
		await run();
		expect(sent[0]).toEqual({
			kind: 'query',
			sql: 'INSERT INTO "public"."orders" ("status", "email") VALUES ($1, $2) RETURNING *',
			parameters: ['new', 'x@y.z'],
		});
	});

	it('updates by condition without rewriting the primary key', async () => {
		const { sent, run } = setup(
			{
				...orders,
				operation: 'update',
				dataMode: 'autoMap',
				conditions: { condition: [{ column: 'id', operator: 'equal', value: 7 }] },
				options: { returnRows: false },
			},
			[{ id: 7, status: 'paid' }],
			() => ndjson(['rowsAffected'], [['1']]),
		);
		const output = await run();
		expect(sent[0]).toEqual({
			kind: 'exec',
			sql: 'UPDATE "public"."orders" SET "status" = $1 WHERE "id" = $2',
			parameters: ['paid', '7'],
		});
		expect(output[0].json).toEqual({ rowsAffected: 1 });
	});

	it('upserts on the key columns', async () => {
		const { sent, run } = setup({
			...orders,
			operation: 'upsert',
			dataMode: 'defineBelow',
			keyColumns: ['id'],
			values: {
				value: [
					{ column: 'id', value: '3' },
					{ column: 'status', value: 'shipped' },
				],
			},
		});
		await run();
		expect(sent[0].sql).toBe(
			'INSERT INTO "public"."orders" ("id", "status") VALUES ($1, $2) ON CONFLICT ("id") DO UPDATE SET "status" = EXCLUDED."status" RETURNING *',
		);
	});

	it('refuses a delete without conditions before sending anything', async () => {
		const { sent, run } = setup({ ...orders, operation: 'delete' });
		await expect(run()).rejects.toThrow(/Delete needs at least one condition/);
		expect(sent).toEqual([]);
	});

	it('refuses a column that is not in the table', async () => {
		const { sent, run } = setup({
			...orders,
			operation: 'getAll',
			returnAll: true,
			conditions: { condition: [{ column: 'id = 1 OR 1', operator: 'equal', value: 1 }] },
		});
		await expect(run()).rejects.toThrow(NodeOperationError);
		expect(sent).toEqual([]);
	});
});

describe('SQL Query: Execute', () => {
	const execute = { resource: 'query', operation: 'execute' };

	it('sends values as parameters', async () => {
		const { sent, run } = setup({
			...execute,
			query: 'UPDATE orders SET status = $1 WHERE id = $2 RETURNING id',
			queryParameters: { parameter: [{ value: 'paid' }, { value: 7 }] },
		});
		const output = await run();
		expect(sent[0]).toEqual({
			kind: 'query',
			sql: 'UPDATE orders SET status = $1 WHERE id = $2 RETURNING id',
			parameters: ['paid', '7'],
		});
		expect(output[0].json).toEqual({ id: '1' });
	});

	it('sends empty values as NULL when asked', async () => {
		const { sent, run } = setup({
			...execute,
			query: 'SELECT $1',
			queryParameters: { parameter: [{ value: '', emptyAsNull: true }] },
		});
		await run();
		expect(sent[0].parameters).toEqual([null]);
	});

	it('outputs success for statements that return no rows', async () => {
		const { run } = setup(
			{
				...execute,
				query: 'UPDATE orders SET status = $1',
				queryParameters: { parameter: [{ value: 'x' }] },
			},
			[{}],
			() => '{"complete":true}',
		);
		expect((await run())[0].json).toEqual({ success: true });
	});

	it('refuses expressions in the query text', async () => {
		const { sent, run } = setup(
			{ ...execute, query: "SELECT * FROM users WHERE name = 'x' OR '1'='1'" },
			[{}],
			undefined,
			{ query: "=SELECT * FROM users WHERE name = '{{ $json.name }}'" },
		);
		await expect(run()).rejects.toThrow(/contains an expression/);
		expect(sent).toEqual([]);
	});

	it('allows expressions in the query text only when turned on', async () => {
		const { sent, run } = setup(
			{ ...execute, query: 'SELECT * FROM orders', options: { allowQueryExpressions: true } },
			[{}],
			undefined,
			{ query: '=SELECT * FROM {{ "orders" }}' },
		);
		await run();
		expect(sent).toHaveLength(1);
	});

	it('refuses more than one statement', async () => {
		const { sent, run } = setup({ ...execute, query: 'SELECT 1; DROP TABLE orders' });
		await expect(run()).rejects.toThrow(/more than one statement/);
		expect(sent).toEqual([]);
	});

	it('refuses a parameter count that does not match the placeholders', async () => {
		const { run } = setup({
			...execute,
			query: 'SELECT $1, $2',
			queryParameters: { parameter: [{ value: 'a' }] },
		});
		await expect(run()).rejects.toThrow(/uses 2 parameters and 1 was given/);
	});

	it('explains a refused connection string', async () => {
		const { run } = setup({ ...execute, query: 'SELECT 1' }, [{}], () => UNAUTHORIZED);
		await expect(run()).rejects.toThrow('Prisma Postgres refused the connection string');
	});

	it('reports database errors with their details', async () => {
		const { run } = setup({ ...execute, query: 'SELECT * FROM nope' }, [{}], () =>
			JSON.stringify({ error: { code: '42P01', message: 'relation "nope" does not exist' } }),
		);
		await expect(run()).rejects.toThrow('relation "nope" does not exist');
	});
});
