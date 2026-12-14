import type { IDataObject } from 'n8n-workflow';

/**
 * Client for the Prisma Postgres HTTP statement endpoint (`POST https://<host>/v0/statement`),
 * the same protocol `@prisma/ppg` uses. It is written here because verified community nodes
 * cannot ship runtime dependencies.
 *
 * A request carries one statement and its parameters. Parameters travel separately from the
 * SQL text and Postgres binds them, so a value can never change the statement it is used in.
 */

export const STATEMENT_PATH = '/v0/statement';

const DESCRIPTOR_URN = 'urn:prisma:query:descriptor';
const QUERY_URN = 'urn:prisma:query';

export type StatementKind = 'query' | 'exec';
export type SqlValue = string | null;

export interface StatementRequest {
	contentType: string;
	body: string;
}

export interface StatementResult {
	columns: Array<{ name: string; typeOid: number }>;
	rows: SqlValue[][];
}

export interface PostgresErrorDetails {
	code?: string;
	message: string;
	detail?: string;
	hint?: string;
	position?: string;
}

/** The response did not follow the statement protocol. */
export class StatementProtocolError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'StatementProtocolError';
	}
}

export class PostgresError extends Error {
	readonly details: PostgresErrorDetails;

	constructor(details: PostgresErrorDetails) {
		super(details.message);
		this.name = 'PostgresError';
		this.details = details;
	}
}

export function buildStatementRequest(
	kind: StatementKind,
	sql: string,
	parameters: SqlValue[],
	boundary = `----n8nPrismaBoundary${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`,
): StatementRequest {
	const descriptor: IDataObject = { [kind]: sql };
	if (parameters.length > 0) {
		descriptor.parameters = parameters.map((value) => ({ type: 'text', value }));
	}
	const body =
		`--${boundary}\r\n` +
		`Content-Disposition: form-data; name="${DESCRIPTOR_URN}"\r\n` +
		`Content-Type: application/json; profile="${DESCRIPTOR_URN}"\r\n\r\n` +
		`${JSON.stringify(descriptor)}\r\n` +
		`--${boundary}--\r\n`;
	return {
		contentType: `multipart/form-data; profile="${QUERY_URN}"; boundary=${boundary}`,
		body,
	};
}

function parseFrame(line: string): IDataObject | undefined {
	try {
		const frame: unknown = JSON.parse(line);
		return frame !== null && typeof frame === 'object' ? (frame as IDataObject) : undefined;
	} catch {
		return undefined;
	}
}

/** Parses the NDJSON response: a column description, data rows, then `complete` or `error`. */
export function parseStatementResponse(raw: unknown): StatementResult {
	const text = typeof raw === 'string' ? raw : Buffer.isBuffer(raw) ? raw.toString('utf8') : '';
	const result: StatementResult = { columns: [], rows: [] };
	let complete = false;

	for (const line of text.split('\n')) {
		const trimmed = line.trim();
		if (trimmed === '') continue;
		const frame = parseFrame(trimmed);
		if (!frame) {
			throw new StatementProtocolError(
				`Prisma Postgres sent a response that is not valid JSON: ${trimmed.slice(0, 200)}`,
			);
		}
		if (frame.error && typeof frame.error === 'object') {
			const error = frame.error as IDataObject;
			throw new PostgresError({
				code: error.code as string | undefined,
				message: String(error.message ?? 'Unknown database error'),
				detail: error.detail as string | undefined,
				hint: error.hint as string | undefined,
				position: error.position as string | undefined,
			});
		}
		if (Array.isArray(frame.columns)) {
			result.columns = (frame.columns as IDataObject[]).map((column) => ({
				name: String(column.name),
				typeOid: Number(column.typeOid),
			}));
		} else if (Array.isArray(frame.values)) {
			result.rows.push(frame.values as SqlValue[]);
		} else if (frame.complete === true) {
			complete = true;
		}
	}

	if (!complete)
		throw new StatementProtocolError(
			'Prisma Postgres ended the response before the statement completed',
		);
	return result;
}

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_SAFE = BigInt(Number.MIN_SAFE_INTEGER);

/** Element type of the one-dimensional array types this node turns into JSON arrays. */
const ARRAY_ELEMENT_OIDS: Record<number, number> = {
	1000: 16, // bool[]
	1005: 21, // int2[]
	1007: 23, // int4[]
	1016: 20, // int8[]
	1021: 700, // float4[]
	1022: 701, // float8[]
	1009: 25, // text[]
	1015: 25, // varchar[]
	199: 114, // json[]
	3807: 3802, // jsonb[]
};

/**
 * Reads a one-dimensional Postgres array literal such as {a,"b,c",NULL}. Returns undefined for
 * anything else (nested arrays, explicit bounds), which then stays as text.
 */
export function parseArrayLiteral(text: string): SqlValue[] | undefined {
	if (!text.startsWith('{') || !text.endsWith('}')) return undefined;
	const inner = text.slice(1, -1);
	if (inner === '') return [];
	const values: SqlValue[] = [];
	let i = 0;
	while (i <= inner.length) {
		if (inner[i] === '{') return undefined;
		if (inner[i] === '"') {
			let value = '';
			i++;
			while (i < inner.length && inner[i] !== '"') {
				if (inner[i] === '\\') i++;
				value += inner[i] ?? '';
				i++;
			}
			if (inner[i] !== '"') return undefined;
			i++;
			values.push(value);
		} else {
			const end = inner.indexOf(',', i);
			const raw = inner.slice(i, end === -1 ? inner.length : end).trim();
			values.push(raw === 'NULL' ? null : raw);
			i = end === -1 ? inner.length : end;
		}
		if (i >= inner.length) break;
		if (inner[i] !== ',') return undefined;
		i++;
	}
	return values;
}

/** Turns a text value into JSON-friendly output. Unknown types stay as Postgres prints them. */
export function parseValue(value: SqlValue, typeOid: number): unknown {
	if (value === null) return null;
	switch (typeOid) {
		case 16: // bool
			return value === 't';
		case 21: // int2
		case 23: // int4
		case 26: // oid
			return Number.parseInt(value, 10);
		case 20: {
			// int8: a number while it is exact, the original text once it is not
			const big = BigInt(value);
			return big <= MAX_SAFE && big >= MIN_SAFE ? Number(big) : value;
		}
		case 700: // float4
		case 701: // float8
			return Number.parseFloat(value);
		case 114: // json
		case 3802: // jsonb
			return JSON.parse(value);
		default: {
			const elementOid = ARRAY_ELEMENT_OIDS[typeOid];
			const elements = elementOid === undefined ? undefined : parseArrayLiteral(value);
			if (elements) return elements.map((element) => parseValue(element, elementOid));
			// numeric, dates, uuids and everything else keep their exact text
			return value;
		}
	}
}

export function toRowObjects(result: StatementResult): IDataObject[] {
	return result.rows.map((row) => {
		const output: IDataObject = {};
		result.columns.forEach((column, index) => {
			output[column.name] = parseValue(row[index] ?? null, column.typeOid) as IDataObject[string];
		});
		return output;
	});
}

function arrayElement(value: unknown): string {
	if (value === null || value === undefined) return 'NULL';
	if (Array.isArray(value)) return toArrayLiteral(value);
	const text = typeof value === 'object' ? JSON.stringify(value) : String(value);
	return `"${text.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/** Writes a Postgres array literal, quoting every element so commas and braces stay data. */
export function toArrayLiteral(values: unknown[]): string {
	return `{${values.map(arrayElement).join(',')}}`;
}

/**
 * Turns an n8n value into the text form Postgres reads. `asArray` writes arrays as Postgres
 * array literals; without it, arrays of plain values still do and anything else becomes JSON.
 */
export function serializeValue(value: unknown, asArray = false): SqlValue {
	if (value === null || value === undefined) return null;
	if (typeof value === 'string') return value;
	if (typeof value === 'number' || typeof value === 'bigint') return value.toString();
	if (typeof value === 'boolean') return value ? 'true' : 'false';
	if (value instanceof Date) return value.toISOString();
	if (Array.isArray(value)) {
		const plain = value.every(
			(entry) => entry === null || ['string', 'number', 'boolean'].includes(typeof entry),
		);
		if (asArray || plain) return toArrayLiteral(value);
	}
	return JSON.stringify(value);
}

/** Double-quotes an identifier, so a name can never end the quote and add SQL. */
export function quoteIdentifier(name: string): string {
	if (name.includes('\u0000'))
		throw new StatementProtocolError('Names cannot contain a null character');
	return `"${name.replace(/"/g, '""')}"`;
}

export interface SqlScan {
	/** Statements that contain something other than whitespace and comments. */
	statements: number;
	/** The highest `$n` placeholder used outside strings and comments, or 0. */
	maxPlaceholder: number;
}

/**
 * Reads SQL the way Postgres tokenizes it, skipping strings, quoted names, dollar-quoted
 * bodies and comments, so a `;` or `$1` inside any of those is not counted.
 */
export function scanSql(sql: string): SqlScan {
	let statements = 0;
	let current = false;
	let maxPlaceholder = 0;
	let i = 0;
	const n = sql.length;

	while (i < n) {
		const ch = sql[i];
		const next = sql[i + 1];

		if (ch === '-' && next === '-') {
			const end = sql.indexOf('\n', i);
			i = end === -1 ? n : end + 1;
			continue;
		}
		if (ch === '/' && next === '*') {
			let depth = 1;
			i += 2;
			while (i < n && depth > 0) {
				if (sql[i] === '/' && sql[i + 1] === '*') {
					depth++;
					i += 2;
				} else if (sql[i] === '*' && sql[i + 1] === '/') {
					depth--;
					i += 2;
				} else i++;
			}
			continue;
		}
		if (/\s/.test(ch)) {
			i++;
			continue;
		}
		if (ch === ';') {
			if (current) statements++;
			current = false;
			i++;
			continue;
		}

		current = true;

		if (ch === "'") {
			// E'...' strings allow backslash escapes; '' is an escaped quote in both forms
			const escapes = i > 0 && /[eE]/.test(sql[i - 1]) && !/[\w$]/.test(sql[i - 2] ?? '');
			i++;
			while (i < n) {
				if (escapes && sql[i] === '\\') {
					i += 2;
				} else if (sql[i] === "'") {
					if (sql[i + 1] === "'") i += 2;
					else {
						i++;
						break;
					}
				} else i++;
			}
			continue;
		}
		if (ch === '"') {
			i++;
			while (i < n) {
				if (sql[i] === '"') {
					if (sql[i + 1] === '"') i += 2;
					else {
						i++;
						break;
					}
				} else i++;
			}
			continue;
		}
		if (ch === '$') {
			const placeholder = /^\$(\d+)/.exec(sql.slice(i));
			if (placeholder && !/[\w$]/.test(sql[i - 1] ?? '')) {
				maxPlaceholder = Math.max(maxPlaceholder, Number(placeholder[1]));
				i += placeholder[0].length;
				continue;
			}
			const tag = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i));
			if (tag && !/[\w$]/.test(sql[i - 1] ?? '')) {
				const end = sql.indexOf(tag[0], i + tag[0].length);
				i = end === -1 ? n : end + tag[0].length;
				continue;
			}
		}
		i++;
	}

	if (current) statements++;
	return { statements, maxPlaceholder };
}
