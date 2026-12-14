# Changelog

## 0.2.2

- The two credentials are now declared in a way n8n's package scanner can check, so it can confirm the node only ever uses one of them at a time. The node works the same: management resources use the Prisma API credential, and **Row** and **SQL Query** use the Prisma Postgres Database API credential.

## 0.2.1

- The hint under the **SQL Query** field is shorter, so it fits n8n's 120-character limit for verified nodes. The node works the same.

## 0.2.0

- The new **Row** resource reads, inserts, updates, upserts, and deletes rows in a table without SQL. Tables and columns can be picked from lists, and input fields are mapped to columns automatically.
- The new **SQL Query** resource runs one SQL statement with `$1`, `$2` query parameters.
- Both use the new **Prisma Postgres Database API** credential, which holds a database connection string and only sends it to hosts under `prisma.io`.
- Both are built to make SQL injection hard: values are always bound parameters, table and column names are checked against the database and quoted, expressions in the query text are refused unless you allow them, a query can hold only one statement, and **Update** and **Delete** need a condition.

## 0.1.3

- The package author is now the maintainer who submits the node to n8n for verification, so that n8n can confirm ownership of the package. The node itself is unchanged.

## 0.1.2

- The package author email is now an address that receives mail, which n8n needs to confirm ownership of the package. The node itself is unchanged.

## 0.1.1

- **Project: Create** and **Database: Create** now return only when the new database accepts direct connections. Before this fix, a query sent over a direct connection right after creating a database could fail with "Failed to connect to upstream database". Both operations now take at least 5 seconds while **Wait Until Ready** is on.

## 0.1.0

The package is published as `@prisma/n8n-nodes-prisma`.

This is the first release of the Prisma Postgres node for n8n.

- The **Prisma Postgres** node can list workspaces, and it can create, read, list, and delete projects, databases, and connections.
- The **Prisma API** credential signs in with a workspace service token.
- The repository includes a table definition for pgvector, example queries, and four example workflows that you can import into n8n.
