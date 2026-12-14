import { describe, expect, it } from 'vitest';

import { parseDatabaseConnectionString } from '../credentials/PrismaPostgresDatabaseApi.credentials';
import type { TableInfo } from '../nodes/PrismaPostgres/rows';
import {
	buildDelete,
	buildInsert,
	buildSelect,
	buildUpdate,
	mapItemToColumns,
	RowInputError,
} from '../nodes/PrismaPostgres/rows';
import {
	buildStatementRequest,
	parseStatementResponse,
	PostgresError,
	quoteIdentifier,
	scanSql,
	serializeValue,
	toRowObjects,
} from '../nodes/PrismaPostgres/sql';

const table: TableInfo = {
	schema: 'public',
	table: 'orders',
	columns: new Map(
		[
			['id', 'integer', true],
			['status', 'text', false],
			['total', 'numeric', false],
			['tags', 'ARRAY', false],
			['weird"name', 'text', false],
		].map(([name, dataType, isPrimaryKey]) => [
			name as string,
			{
				name: name as string,
				dataType: dataType as string,
				displayType: dataType as string,
				isPrimaryKey: isPrimaryKey as boolean,
				hasDefault: false,
				nullable: true,
			},
		]),
	),
};

describe('scanSql', () => {
	it('counts one statement, with or without a trailing semicolon', () => {
		expect(scanSql('SELECT 1').statements).toBe(1);
		expect(scanSql('SELECT 1;  ').statements).toBe(1);
		expect(scanSql('  -- only a comment\n').statements).toBe(0);
	});

	it('finds a second statement', () => {
		expect(scanSql('SELECT 1; DROP TABLE users').statements).toBe(2);
		expect(scanSql('SELECT 1;/* x */DROP TABLE users').statements).toBe(2);
	});

	it('ignores semicolons inside strings, names, comments and dollar quotes', () => {
		expect(scanSql("SELECT ';DROP TABLE x' AS a").statements).toBe(1);
		expect(scanSql("SELECT 'it''s; fine'").statements).toBe(1);
		expect(scanSql("SELECT E'a\\'; DROP TABLE x; --'").statements).toBe(1);
		expect(scanSql('SELECT 1 AS "a;b"').statements).toBe(1);
		expect(scanSql('SELECT 1 -- ; DROP TABLE x').statements).toBe(1);
		expect(scanSql('SELECT 1 /* ; /* nested ; */ ; */').statements).toBe(1);
		expect(scanSql('SELECT $$a; b$$, $fn$ ; $fn$').statements).toBe(1);
	});

	it('does not let a fake string end hide a second statement', () => {
		// In a standard string a backslash is an ordinary character, so the quote ends the string
		expect(scanSql("SELECT 'a\\'; DROP TABLE x; --'").statements).toBe(2);
	});

	it('finds the highest placeholder outside strings', () => {
		expect(scanSql('UPDATE t SET a = $1 WHERE b = $2').maxPlaceholder).toBe(2);
		expect(scanSql("SELECT '$5', $1").maxPlaceholder).toBe(1);
		expect(scanSql('SELECT $$ $9 $$').maxPlaceholder).toBe(0);
	});
});

describe('values and names', () => {
	it('serializes n8n values to Postgres text', () => {
		expect(serializeValue('x')).toBe('x');
		expect(serializeValue(3.5)).toBe('3.5');
		expect(serializeValue(true)).toBe('true');
		expect(serializeValue(null)).toBeNull();
		expect(serializeValue(undefined)).toBeNull();
		expect(serializeValue({ a: 1 })).toBe('{"a":1}');
		expect(serializeValue(['a', 'b,c', 'd"e', null])).toBe('{"a","b,c","d\\"e",NULL}');
		expect(serializeValue([{ a: 1 }])).toBe('[{"a":1}]');
	});

	it('quotes names so they cannot end the quote', () => {
		expect(quoteIdentifier('orders')).toBe('"orders"');
		expect(quoteIdentifier('x"; DROP TABLE y; --')).toBe('"x""; DROP TABLE y; --"');
	});
});

describe('statement protocol', () => {
	it('puts parameters in the descriptor, apart from the SQL', () => {
		const request = buildStatementRequest('query', 'SELECT $1', ["' OR 1=1 --"], 'B');
		expect(request.contentType).toBe('multipart/form-data; profile="urn:prisma:query"; boundary=B');
		const json = request.body.split('\r\n\r\n')[1].split('\r\n')[0];
		expect(JSON.parse(json)).toEqual({
			query: 'SELECT $1',
			parameters: [{ type: 'text', value: "' OR 1=1 --" }],
		});
	});

	it('parses rows and converts common types', () => {
		const result = parseStatementResponse(
			[
				'{"columns":[{"name":"n","typeOid":23},{"name":"b","typeOid":16},{"name":"j","typeOid":3802},{"name":"big","typeOid":20},{"name":"huge","typeOid":20},{"name":"num","typeOid":1700}]}',
				'{"values":["42","t","{\\"a\\": 1}","7","12345678901234567","1.50"]}',
				'{"complete":true}',
			].join('\n'),
		);
		expect(toRowObjects(result)).toEqual([
			{ n: 42, b: true, j: { a: 1 }, big: 7, huge: '12345678901234567', num: '1.50' },
		]);
	});

	it('turns one-dimensional arrays into JSON arrays', () => {
		const result = parseStatementResponse(
			[
				'{"columns":[{"name":"tags","typeOid":1009},{"name":"ids","typeOid":1007},{"name":"grid","typeOid":1007},{"name":"none","typeOid":1009}]}',
				JSON.stringify({
					values: ['{vip,"b,c","say \\"hi\\"",NULL}', '{1,2}', '{{1,2},{3,4}}', '{}'],
				}),
				'{"complete":true}',
			].join('\n'),
		);
		expect(toRowObjects(result)).toEqual([
			{ tags: ['vip', 'b,c', 'say "hi"', null], ids: [1, 2], grid: '{{1,2},{3,4}}', none: [] },
		]);
	});

	it('raises database errors with their details', () => {
		expect(() =>
			parseStatementResponse(
				'{"error":{"code":"42P01","message":"relation \\"nope\\" does not exist"}}',
			),
		).toThrow(PostgresError);
	});

	it('rejects a response that never completes', () => {
		expect(() => parseStatementResponse('{"columns":[]}')).toThrow(
			/before the statement completed/,
		);
	});
});

describe('row statements', () => {
	it('builds a select with bound values, quoted names and a bound limit', () => {
		expect(
			buildSelect(table, {
				columns: ['id', 'status'],
				conditions: [
					{ column: 'status', operator: 'equal', value: "x' OR '1'='1" },
					{ column: 'id', operator: 'in', value: '1, 2,3' },
					{ column: 'total', operator: 'isNull' },
				],
				combine: 'AND',
				sort: [{ column: 'id', direction: 'DESC' }],
				limit: 10,
			}),
		).toEqual({
			sql: 'SELECT "id", "status" FROM "public"."orders" WHERE "status" = $1 AND "id" = ANY($2) AND "total" IS NULL ORDER BY "id" DESC LIMIT $3',
			parameters: ["x' OR '1'='1", '{"1","2","3"}', '10'],
		});
	});

	it('rejects names that are not columns of the table', () => {
		expect(() =>
			buildSelect(table, {
				conditions: [{ column: 'id; DROP TABLE x', operator: 'equal', value: 1 }],
			}),
		).toThrow(RowInputError);
		expect(() => buildSelect(table, { columns: ['nope'] })).toThrow(/has no column named "nope"/);
		expect(() => buildSelect(table, { sort: [{ column: '1', direction: 'ASC' }] })).toThrow(
			RowInputError,
		);
	});

	it('rejects operators that are not on the list', () => {
		expect(() =>
			buildSelect(table, {
				conditions: [{ column: 'id', operator: '= 1 OR 1' as never, value: 1 }],
			}),
		).toThrow(/not a supported operator/);
		expect(() =>
			buildSelect(table, {
				conditions: [{ column: 'id', operator: 'constructor' as never, value: 1 }],
			}),
		).toThrow(/not a supported operator/);
	});

	it('only ever writes ASC or DESC', () => {
		const built = buildSelect(table, {
			sort: [{ column: 'id', direction: 'ASC; DROP TABLE x' as never }],
		});
		expect(built.sql).toBe('SELECT * FROM "public"."orders" ORDER BY "id" ASC');
	});

	it('quotes a column whose name contains a double quote', () => {
		expect(buildInsert(table, { 'weird"name': 'v' }, { returnRows: false }).sql).toBe(
			'INSERT INTO "public"."orders" ("weird""name") VALUES ($1)',
		);
	});

	it('builds insert, upsert, update and delete', () => {
		expect(buildInsert(table, { id: 1, tags: ['a', 'b'] }, { returnRows: true })).toEqual({
			sql: 'INSERT INTO "public"."orders" ("id", "tags") VALUES ($1, $2) RETURNING *',
			parameters: ['1', '{"a","b"}'],
		});
		expect(
			buildInsert(
				table,
				{ id: 1, status: 'paid' },
				{ returnRows: true, onConflict: { columns: ['id'], action: 'update' } },
			).sql,
		).toBe(
			'INSERT INTO "public"."orders" ("id", "status") VALUES ($1, $2) ON CONFLICT ("id") DO UPDATE SET "status" = EXCLUDED."status" RETURNING *',
		);
		expect(
			buildUpdate(table, { status: 'paid' }, [{ column: 'id', operator: 'equal', value: 7 }], {
				returnRows: false,
			}),
		).toEqual({
			sql: 'UPDATE "public"."orders" SET "status" = $1 WHERE "id" = $2',
			parameters: ['paid', '7'],
		});
		expect(
			buildDelete(table, [{ column: 'status', operator: 'like', value: 'test%' }], {
				returnRows: true,
			}),
		).toEqual({
			sql: 'DELETE FROM "public"."orders" WHERE "status" LIKE $1 RETURNING *',
			parameters: ['test%'],
		});
	});

	it('refuses update and delete without conditions', () => {
		expect(() => buildUpdate(table, { status: 'x' }, [], { returnRows: true })).toThrow(
			/at least one condition/,
		);
		expect(() => buildDelete(table, [], { returnRows: true })).toThrow(/at least one condition/);
	});

	it('maps input fields to columns', () => {
		const item = { id: 1, status: 'paid', extra: 'x' };
		expect(mapItemToColumns(table, item, { strict: false, skipKeys: false })).toEqual({
			id: 1,
			status: 'paid',
		});
		expect(mapItemToColumns(table, item, { strict: false, skipKeys: true })).toEqual({
			status: 'paid',
		});
		expect(() => mapItemToColumns(table, item, { strict: true, skipKeys: false })).toThrow(/extra/);
	});
});

describe('database connection string', () => {
	it('builds the endpoint and basic auth', () => {
		expect(
			parseDatabaseConnectionString(
				'postgres://user_a:p%40ss@db.prisma.io:5432/postgres?sslmode=require',
			),
		).toEqual({
			baseURL: 'https://db.prisma.io',
			database: 'postgres',
			authorization: `Basic ${Buffer.from('user_a:p@ss').toString('base64')}`,
		});
	});

	it('only sends the password to Prisma hosts', () => {
		expect(() => parseDatabaseConnectionString('postgres://u:p@evil.example.com/postgres')).toThrow(
			/not a Prisma Postgres host/,
		);
		expect(() => parseDatabaseConnectionString('postgres://u:p@db.prisma.io.evil.com/x')).toThrow(
			/not a Prisma Postgres host/,
		);
		expect(() =>
			parseDatabaseConnectionString('prisma+postgres://accelerate.prisma-data.net/'),
		).toThrow(/postgres:\/\//);
		expect(() => parseDatabaseConnectionString('not a url')).toThrow(/not a valid URL/);
	});
});
