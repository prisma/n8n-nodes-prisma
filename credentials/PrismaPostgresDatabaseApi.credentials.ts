import type {
	ICredentialDataDecryptedObject,
	ICredentialTestRequest,
	ICredentialType,
	IHttpRequestOptions,
	Icon,
	INodeProperties,
} from 'n8n-workflow';

export interface DatabaseEndpoint {
	baseURL: string;
	database?: string;
	authorization: string;
}

/**
 * Reads a Prisma Postgres connection string. Only hosts under prisma.io are accepted, so the
 * database password is never sent anywhere else, whatever the connection string says.
 */
export function parseDatabaseConnectionString(connectionString: unknown): DatabaseEndpoint {
	const raw = typeof connectionString === 'string' ? connectionString.trim() : '';
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		throw new Error(
			'The connection string is not a valid URL. Copy it from Prisma Console: it starts with postgres:// and ends with @db.prisma.io:5432/postgres?sslmode=require.',
		);
	}
	if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') {
		throw new Error(
			`The connection string starts with "${url.protocol}//". Use a direct connection string that starts with postgres://.`,
		);
	}
	const host = url.hostname.toLowerCase();
	if (host !== 'prisma.io' && !host.endsWith('.prisma.io')) {
		throw new Error(
			`This credential only connects to Prisma Postgres, and "${host}" is not a Prisma Postgres host. For other Postgres databases, use n8n's built-in Postgres node.`,
		);
	}
	const user = decodeURIComponent(url.username);
	const password = decodeURIComponent(url.password);
	if (!user || !password) {
		throw new Error('The connection string has no user name or password in it.');
	}
	const database = decodeURIComponent(url.pathname.replace(/^\//, '')) || undefined;
	return {
		baseURL: `https://${host}`,
		database,
		authorization: `Basic ${Buffer.from(`${user}:${password}`, 'utf8').toString('base64')}`,
	};
}

const TEST_BOUNDARY = 'n8nPrismaCredentialTest';

export class PrismaPostgresDatabaseApi implements ICredentialType {
	name = 'prismaPostgresDatabaseApi';

	displayName = 'Prisma Postgres Database API';

	icon: Icon = { light: 'file:prisma.svg', dark: 'file:prisma.dark.svg' };

	documentationUrl = 'https://github.com/prisma/n8n-nodes-prisma#credentials';

	properties: INodeProperties[] = [
		// The connection string contains the database password, so it is stored as a secret
		// eslint-disable-next-line @n8n/community-nodes/credential-unnecessary-password
		{
			displayName: 'Connection String',
			name: 'connectionString',
			type: 'string',
			typeOptions: { password: true },
			default: '',
			required: true,
			placeholder: 'postgres://USER:PASSWORD@db.prisma.io:5432/postgres?sslmode=require',
			description:
				'The direct connection string of your database, from Prisma Console under your database > Connect, or from the Create operation of the Connection resource',
		},
	];

	async authenticate(
		credentials: ICredentialDataDecryptedObject,
		requestOptions: IHttpRequestOptions,
	): Promise<IHttpRequestOptions> {
		const endpoint = parseDatabaseConnectionString(credentials.connectionString);
		return {
			...requestOptions,
			baseURL: endpoint.baseURL,
			qs: { ...(requestOptions.qs ?? {}), ...(endpoint.database ? { db: endpoint.database } : {}) },
			headers: { ...(requestOptions.headers ?? {}), Authorization: endpoint.authorization },
		};
	}

	// Runs SELECT 1, which reads nothing and changes nothing.
	test: ICredentialTestRequest = {
		request: {
			method: 'POST',
			url: '/v0/statement',
			headers: {
				'Content-Type': `multipart/form-data; profile="urn:prisma:query"; boundary=${TEST_BOUNDARY}`,
				// The endpoint answers 400 to the Accept header n8n sends by default
				Accept: 'application/x-ndjson',
			},
			body:
				`--${TEST_BOUNDARY}\r\n` +
				'Content-Disposition: form-data; name="urn:prisma:query:descriptor"\r\n' +
				'Content-Type: application/json; profile="urn:prisma:query:descriptor"\r\n\r\n' +
				'{"query":"SELECT 1"}\r\n' +
				`--${TEST_BOUNDARY}--\r\n`,
		},
		rules: [
			{
				// A wrong user name or password comes back as 400 with the text "Unauthorized"
				type: 'responseCode',
				properties: {
					value: 400,
					message:
						'Prisma Postgres refused the connection string. Copy it again from Prisma Console, or create a new connection for the database.',
				},
			},
		],
	};
}
