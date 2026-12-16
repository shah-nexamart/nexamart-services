# NexaMart

NexaMart connects a Next.js storefront and React admin dashboard to a Laravel seller portal and an Expo seller app. The Express gateway routes traffic to three NestJS processes. PostgreSQL stores accounts, catalog data and orders in separate schemas. The catalog service projects approved listings to MongoDB for search and recommendations. A Redis queue connects the PostgreSQL outbox to a Spring Boot notification worker. FastAPI serves search, recommendations, review summaries and buyer support.

## Run a local demo

Use Node.js 22 or 24, Git and Docker Compose v2. Start in an empty workspace. The setup script checks out the six related repositories at the revisions listed in modules.json and preserves existing checkout directories.

```sh
git clone https://github.com/shah-nexamart/nexamart-services.git services
cd services
node checkout.mjs
node configure.mjs --demo
docker compose up --build -d --wait
```

Configuration generates new secrets once in an ignored .env file. Existing checkouts with .env can go directly to the Compose command. On first boot, leave time for database initialization and app startup. The stack binds the storefront and gateway to loopback. The default Compose project is nexamart-stack. Use `docker compose ps` to inspect it and `docker compose stop` to pause it. The earlier workspace-level Compose file is a separate database-only environment.

- Open [the shop](http://localhost:3000) and sign in as buyer1@nexamart.com. Add an item and place a cash-on-delivery order.
- Open [the seller center](http://localhost:3000/vendor) as vendor1@nexamart.com. The featured headphones belong to this store. Mark the order shipped, submit a product for review or request a payout against delivered sales.
- Open [administration](http://localhost:3000/admin) in a separate browser profile as admin@nexamart.com. Approve stores and products, manage accounts and shipping fees, inspect payouts, and complete shipped orders.
- The demo password for these seeded accounts is `Password123!`. Use demo data only locally. The generated fixtures contain 1,000 products and 500 historical orders. The first twelve listings have representative names and photographs.
- [Mobile setup](https://github.com/shah-nexamart/nexamart-vendor-portal) covers iOS and Android. The mobile app runs separately from the web stack.

## Design decisions

The identity, catalog and sales services run independently from one TypeScript codebase. They use a shared Prisma client schema to let checkout lock inventory and write order lines, the payment record and an outbox event in the same PostgreSQL transaction. The request key makes retries safe. Vendor shipping updates only that vendor's lines. The whole order becomes shipped when every seller has shipped. A buyer can cancel until the first shipment. Only an admin can mark delivery and record collection of the COD amount. Payout approval records the decision for manual settlement.

PostgreSQL remains authoritative for prices and quantities. MongoDB holds per-product attributes, cached vectors, buyer carts and 30-day activity data. The catalog refreshes on moderation and periodically. API responses recheck product visibility. The single notification worker retries failures with exponential delays, recovers in-flight work and moves exhausted deliveries to nexamart:events:failed.

## Integrations

The demo runs offline from external identity, language model, and messaging providers. To enable them, configure the relevant environment values and recreate the affected containers.

- GOOGLE_CLIENT_ID enables the browser Google Identity button and the server's ID token verification. Register the storefront origin in the provider console.
- SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASSWORD and MAIL_FROM enable transactional mail. TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN and TWILIO_FROM enable SMS for international-format numbers. Local mode records events in Redis. The internal POST /notify endpoint requires the secret X-Internal-Key header.
- OPENAI_API_KEY and OPENAI_MODEL enable generated review summaries. OPENAI_EMBEDDING_MODEL opts into external vector generation. See the [discovery service](https://github.com/shah-nexamart/nexamart-ai) for offline behavior.
- For Atlas, set CATALOG_MONGO_URL and ATLAS_SEARCH_INDEX. Create the search index on nexamart.catalog with string mappings for name and description. Local search supports spelling corrections without Atlas.

## Checks

Use an isolated demo environment. The integration suite uses the sample accounts, exercises checkout contention and rollback, then creates and removes a demo product. The browser tests also write demo data. Authentication limits apply during repeated runs.

```sh
node --env-file=.env --test test/marketplace.test.mjs
docker compose exec -T ai python -m unittest
```

Set TEST_AI=true to include buyer-scoped support and review retrieval. The Java build runs JUnit tests. The storefront repository includes the browser suite. The GitHub workflow runs the stack from the pinned revisions.

## Deployment configuration

For a new private installation remove the --demo argument on initial configuration. Seeds and migrations run only when the PostgreSQL volume is first created. Use a separate environment and fresh volumes for production. Keep secrets outside Git, set WEB_ORIGIN to the HTTPS origin, set COOKIE_SECURE=true, and forward the public origin to the storefront using a TLS reverse proxy. Retain the private database network. Configure a production PHP server and trusted proxy rate limits before a public rollout. Back up PostgreSQL, MongoDB and product uploads. Apply new migrations in order to existing databases after taking a backup.

Create the first administrator by registering a buyer account and using the database owner's psql console to promote the verified account. For an empty catalog, create categories before accepting listings. Deployment, provider credentials, message delivery and live traffic capacity are environment-specific.
