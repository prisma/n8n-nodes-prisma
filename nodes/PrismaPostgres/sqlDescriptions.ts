import type { INodeProperties } from 'n8n-workflow';

type Show = { resource: string[]; operation?: string[] };

const ROW_OPERATIONS_WITH_VALUES = ['insert', 'upsert', 'update'];
const ROW_OPERATIONS_WITH_CONDITIONS = ['getAll', 'update', 'delete'];

export const rowOperations: INodeProperties = {
	displayName: 'Operation',
	name: 'operation',
	type: 'options',
	noDataExpression: true,
	displayOptions: { show: { resource: ['row'] } },
	options: [
		{
			name: 'Create or Update',
			value: 'upsert',
			description: 'Create a new record, or update the current one if it already exists (upsert)',
			action: 'Create or update a row',
		},
		{
			name: 'Delete',
			value: 'delete',
			description: 'Delete the rows that match the conditions',
			action: 'Delete rows',
		},
		{
			name: 'Get Many',
			value: 'getAll',
			description: 'Get the rows that match the conditions',
			action: 'Get many rows',
		},
		{
			name: 'Insert',
			value: 'insert',
			description: 'Insert a row for each input item',
			action: 'Insert a row',
		},
		{
			name: 'Update',
			value: 'update',
			description: 'Update the rows that match the conditions',
			action: 'Update rows',
		},
	],
	default: 'getAll',
};

export const queryOperations: INodeProperties = {
	displayName: 'Operation',
	name: 'operation',
	type: 'options',
	noDataExpression: true,
	displayOptions: { show: { resource: ['query'] } },
	options: [
		{
			name: 'Execute',
			value: 'execute',
			description: 'Run one SQL statement with its values passed as query parameters',
			action: 'Execute a SQL query',
		},
	],
	default: 'execute',
};

function nameLocator(
	displayName: string,
	name: string,
	searchListMethod: string,
	defaultValue: string,
	description: string,
): INodeProperties {
	return {
		displayName,
		name,
		type: 'resourceLocator',
		default: { mode: defaultValue ? 'name' : 'list', value: defaultValue },
		required: true,
		description,
		displayOptions: { show: { resource: ['row'] } },
		modes: [
			{
				displayName: 'From List',
				name: 'list',
				type: 'list',
				typeOptions: { searchListMethod, searchable: true },
			},
			{
				displayName: 'By Name',
				name: 'name',
				type: 'string',
				placeholder: `e.g. ${defaultValue || 'customers'}`,
			},
		],
	};
}

const columnField = (description: string): INodeProperties => ({
	displayName: 'Column Name or ID',
	name: 'column',
	type: 'options',
	typeOptions: {
		loadOptionsMethod: 'getColumns',
		loadOptionsDependsOn: ['schema.value', 'table.value'],
	},
	default: '',
	description: `${description}. Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.`,
});

const conditionsField = (show: Show, description: string): INodeProperties => ({
	displayName: 'Conditions',
	name: 'conditions',
	type: 'fixedCollection',
	typeOptions: { multipleValues: true, sortable: true },
	placeholder: 'Add Condition',
	default: {},
	description,
	displayOptions: { show },
	options: [
		{
			displayName: 'Condition',
			name: 'condition',
			values: [
				columnField('The column to compare'),
				{
					displayName: 'Operator',
					name: 'operator',
					type: 'options',
					default: 'equal',
					options: [
						{ name: 'Equal', value: 'equal' },
						{ name: 'Greater Than', value: 'greater' },
						{ name: 'Greater Than or Equal', value: 'greaterOrEqual' },
						{ name: 'Is In List', value: 'in' },
						{ name: 'Is Not Null', value: 'isNotNull' },
						{ name: 'Is Null', value: 'isNull' },
						{ name: 'Less Than', value: 'less' },
						{ name: 'Less Than or Equal', value: 'lessOrEqual' },
						{ name: 'Like (Case Insensitive)', value: 'ilike' },
						{ name: 'Like (Case Sensitive)', value: 'like' },
						{ name: 'Not Equal', value: 'notEqual' },
					],
				},
				{
					displayName: 'Value',
					name: 'value',
					type: 'string',
					default: '',
					description:
						'The value to compare with. It is sent as a query parameter, never as SQL. For Is In List, use a JSON array or comma-separated values; for Like, use % as the wildcard.',
					displayOptions: { hide: { operator: ['isNull', 'isNotNull'] } },
				},
			],
		},
	],
});

const combineField = (show: Show): INodeProperties => ({
	displayName: 'Combine Conditions',
	name: 'combine',
	type: 'options',
	default: 'AND',
	options: [
		{ name: 'All Conditions Must Match (AND)', value: 'AND' },
		{ name: 'Any Condition Can Match (OR)', value: 'OR' },
	],
	description: 'How to combine the conditions',
	displayOptions: { show },
});

export const sqlFields: INodeProperties[] = [
	// ----------------------------------------
	//                  row
	// ----------------------------------------
	nameLocator('Schema', 'schema', 'searchSchemas', 'public', 'The schema that holds the table'),
	nameLocator('Table', 'table', 'searchTables', '', 'The table to work with'),

	{
		displayName: 'Columns to Send',
		name: 'dataMode',
		type: 'options',
		default: 'autoMap',
		displayOptions: { show: { resource: ['row'], operation: ROW_OPERATIONS_WITH_VALUES } },
		options: [
			{
				name: 'Map Input Fields Automatically',
				value: 'autoMap',
				description:
					'Use each input field whose name matches a column. Fields with other names are skipped.',
			},
			{
				name: 'Define Below',
				value: 'defineBelow',
				description: 'Set each column value in this node',
			},
		],
		description: 'Where the column values come from',
	},
	{
		displayName: 'Values',
		name: 'values',
		type: 'fixedCollection',
		typeOptions: { multipleValues: true, sortable: true },
		placeholder: 'Add Column Value',
		default: {},
		displayOptions: {
			show: { resource: ['row'], operation: ROW_OPERATIONS_WITH_VALUES, dataMode: ['defineBelow'] },
		},
		options: [
			{
				displayName: 'Column Value',
				name: 'value',
				values: [
					columnField('The column to set'),
					{
						displayName: 'Value',
						name: 'value',
						type: 'string',
						default: '',
						description: 'The value to store. It is sent as a query parameter, never as SQL.',
					},
				],
			},
		],
	},
	{
		displayName: 'Key Column Names or IDs',
		name: 'keyColumns',
		type: 'multiOptions',
		typeOptions: {
			loadOptionsMethod: 'getColumns',
			loadOptionsDependsOn: ['schema.value', 'table.value'],
		},
		required: true,
		default: [],
		displayOptions: { show: { resource: ['row'], operation: ['upsert'] } },
		description:
			'The columns that identify an existing row, such as the primary key. They need a primary key or unique constraint. Choose from the list, or specify IDs using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.',
	},

	conditionsField(
		{ resource: ['row'], operation: ['getAll'] },
		'Only return rows that match these conditions. Leave empty to return every row.',
	),
	conditionsField(
		{ resource: ['row'], operation: ['update', 'delete'] },
		'The rows to change. At least one condition is required, so a missing condition can never change the whole table.',
	),
	combineField({ resource: ['row'], operation: ROW_OPERATIONS_WITH_CONDITIONS }),

	{
		displayName: 'Return All',
		name: 'returnAll',
		type: 'boolean',
		default: false,
		description: 'Whether to return all results or only up to a given limit',
		displayOptions: { show: { resource: ['row'], operation: ['getAll'] } },
	},
	{
		displayName: 'Limit',
		name: 'limit',
		type: 'number',
		typeOptions: { minValue: 1 },
		default: 50,
		description: 'Max number of results to return',
		displayOptions: { show: { resource: ['row'], operation: ['getAll'], returnAll: [false] } },
	},

	{
		displayName: 'Options',
		name: 'options',
		type: 'collection',
		placeholder: 'Add option',
		default: {},
		displayOptions: { show: { resource: ['row'], operation: ['getAll'] } },
		options: [
			{
				displayName: 'Column Names or IDs',
				name: 'columns',
				type: 'multiOptions',
				typeOptions: {
					loadOptionsMethod: 'getColumns',
					loadOptionsDependsOn: ['schema.value', 'table.value'],
				},
				default: [],
				description:
					'Only return these columns. Leave empty to return all of them. Choose from the list, or specify IDs using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.',
			},
			{
				displayName: 'Sort',
				name: 'sort',
				type: 'fixedCollection',
				typeOptions: { multipleValues: true, sortable: true },
				placeholder: 'Add Sort Rule',
				default: {},
				options: [
					{
						displayName: 'Rule',
						name: 'rule',
						values: [
							columnField('The column to sort by'),
							{
								displayName: 'Direction',
								name: 'direction',
								type: 'options',
								default: 'ASC',
								options: [
									{ name: 'Ascending', value: 'ASC' },
									{ name: 'Descending', value: 'DESC' },
								],
							},
						],
					},
				],
			},
		],
	},
	{
		displayName: 'Options',
		name: 'options',
		type: 'collection',
		placeholder: 'Add option',
		default: {},
		displayOptions: {
			show: { resource: ['row'], operation: [...ROW_OPERATIONS_WITH_VALUES, 'delete'] },
		},
		options: [
			{
				displayName: 'Reject Unknown Fields',
				name: 'strict',
				type: 'boolean',
				default: false,
				description:
					'Whether to stop with an error when an input field has no matching column, instead of skipping it. Applies when columns are mapped automatically.',
			},
			{
				displayName: 'Return Changed Rows',
				name: 'returnRows',
				type: 'boolean',
				default: true,
				description:
					'Whether to output the rows as they are after the change. When off, the node outputs the number of rows changed.',
			},
		],
	},

	// ----------------------------------------
	//                 query
	// ----------------------------------------
	{
		displayName: 'Query',
		name: 'query',
		type: 'string',
		typeOptions: { editor: 'sqlEditor', sqlDialect: 'PostgreSQL', rows: 5 },
		noDataExpression: false,
		required: true,
		default: '',
		placeholder: 'e.g. UPDATE orders SET status = $1 WHERE order_number = $2 RETURNING *',
		description:
			'One SQL statement. Write $1, $2 and so on where values go, and set the values under Query Parameters. Values in parameters can never change the statement.',
		hint: 'Put values in Query Parameters, not in the query text. Expressions in the query text are refused unless you turn on Allow Expressions in Query.',
		displayOptions: { show: { resource: ['query'], operation: ['execute'] } },
	},
	{
		displayName: 'Query Parameters',
		name: 'queryParameters',
		type: 'fixedCollection',
		typeOptions: { multipleValues: true, sortable: true },
		placeholder: 'Add Parameter',
		default: {},
		description: 'The values for $1, $2 and so on, in order',
		displayOptions: { show: { resource: ['query'], operation: ['execute'] } },
		options: [
			{
				displayName: 'Parameter',
				name: 'parameter',
				values: [
					{
						displayName: 'Value',
						name: 'value',
						type: 'string',
						default: '',
						description:
							'The value, usually an expression that reads a field of the input item. Arrays of plain values are sent as Postgres arrays, so they work with = ANY($1); objects are sent as JSON.',
					},
					{
						displayName: 'Send as Null When Empty',
						name: 'emptyAsNull',
						type: 'boolean',
						default: false,
						description:
							'Whether to send SQL NULL instead of an empty string when the value is empty',
					},
				],
			},
		],
	},
	{
		displayName: 'Options',
		name: 'options',
		type: 'collection',
		placeholder: 'Add option',
		default: {},
		displayOptions: { show: { resource: ['query'], operation: ['execute'] } },
		options: [
			{
				displayName: 'Allow Expressions in Query',
				name: 'allowQueryExpressions',
				type: 'boolean',
				default: false,
				description:
					'Whether to allow {{ }} expressions in the query text. Values written into SQL this way are not escaped and can change the statement, so only turn this on for values you control, never for data from users, forms, emails or AI models.',
			},
		],
	},
];
