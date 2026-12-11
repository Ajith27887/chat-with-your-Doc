## Database

Start the Postgres + pgvector database (exposed on host port 5433):

```bash
docker compose up -d db
```

Open a psql shell on the app database:

```bash
docker compose exec db psql -U postgres -d chatdocs
```

Use `docker compose exec` rather than a plain `psql`. Without `-h localhost -p 5433`, a local `psql` conne
cts to any Postgres installed natively on port 5432 instead of the Docker one.