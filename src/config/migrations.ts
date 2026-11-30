import { type Sequelize, QueryTypes } from 'sequelize';

interface Migration {
  name: string;
  up: (db: Sequelize) => Promise<void>;
}

async function snapshotCustomers(db: Sequelize): Promise<void> {
  const [row] = await db.query<{ regclass: string | null }>(
    `SELECT to_regclass('public.customers')::text AS regclass`,
    { type: QueryTypes.SELECT },
  );
  if (!row?.regclass) return;

  console.log('Migrating customers → payment snapshots…');

  await db.query(`
    ALTER TABLE payments
      ADD COLUMN IF NOT EXISTS customer_nickname VARCHAR(64),
      ADD COLUMN IF NOT EXISTS customer_email VARCHAR(256);
  `);

  await db.query(`
    UPDATE payments p
       SET customer_nickname = c.nickname,
           customer_email    = c.email
      FROM customers c
     WHERE p.customer_id = c.id
       AND (p.customer_nickname IS NULL OR p.customer_nickname = '');
  `);

  await db.query(`
    UPDATE payments
       SET customer_nickname = COALESCE(customer_nickname, ''),
           customer_email    = COALESCE(customer_email, '')
     WHERE customer_nickname IS NULL OR customer_email IS NULL;
  `);

  await db.query(`ALTER TABLE payments DROP COLUMN IF EXISTS customer_id;`);
  await db.query(`DROP TABLE IF EXISTS customers;`);

  console.log('Migration finished: customers table dropped.');
}

// Idempotent DDL for the multi-server tables
async function multiServerTables(db: Sequelize): Promise<void> {
  await db.query(`
    CREATE TABLE IF NOT EXISTS servers (
      id VARCHAR(64) PRIMARY KEY,
      name VARCHAR(128) NOT NULL,
      ip VARCHAR(256) NOT NULL DEFAULT '',
      created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
      deleted_at TIMESTAMP WITH TIME ZONE NULL
    );
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS product_servers (
      product_id UUID NOT NULL REFERENCES products(id) ON DELETE CASCADE,
      server_id  VARCHAR(64) NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
      PRIMARY KEY (product_id, server_id)
    );
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS payment_deliveries (
      id           UUID PRIMARY KEY,
      payment_id   UUID NOT NULL REFERENCES payments(id) ON DELETE CASCADE,
      server_id    VARCHAR(64) NOT NULL REFERENCES servers(id),
      status       VARCHAR(16) NOT NULL DEFAULT 'pending',
      delivered_at TIMESTAMP WITH TIME ZONE NULL,
      meta         JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at   TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
      updated_at   TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
    );
  `);

  await db.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS payment_deliveries_payment_server_unique
      ON payment_deliveries (payment_id, server_id);
  `);

  await db.query(`
    ALTER TABLE settings
      ADD COLUMN IF NOT EXISTS multi_server_enabled BOOLEAN NOT NULL DEFAULT FALSE;
  `);

  await db.query(`
    ALTER TABLE settings
      ADD COLUMN IF NOT EXISTS receipt_template JSONB;
  `);
  await db.query(`
    ALTER TABLE settings ALTER COLUMN receipt_template DROP DEFAULT;
  `);
  await db.query(`
    ALTER TABLE settings ALTER COLUMN receipt_template DROP NOT NULL;
  `);

  await db.query(`
    ALTER TABLE settings
      ADD COLUMN IF NOT EXISTS jwt_secret VARCHAR(128);
  `);
}

// Idempotent DDL + backfill for the optional shopping-cart feature. A cart
// order is still one `payments` row (one external charge); the individual
// products live in `payment_items`. Legacy single-product payments are
// backfilled as an order of exactly one item, so every downstream reader
// (delivery, stats, receipts) can treat `payment.items` uniformly.
async function cartTables(db: Sequelize): Promise<void> {
  await db.query(`
    CREATE TABLE IF NOT EXISTS payment_items (
      id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      payment_id          UUID NOT NULL REFERENCES payments(id) ON DELETE CASCADE,
      product_id          UUID,
      product_name        VARCHAR(128) NOT NULL DEFAULT '',
      product_price       DECIMAL(12,2) NOT NULL DEFAULT 0,
      product_currency    VARCHAR(8) NOT NULL DEFAULT '',
      quantity            INTEGER NOT NULL DEFAULT 1,
      user_selected_count INTEGER NOT NULL DEFAULT 1,
      line_total          DECIMAL(12,2) NOT NULL DEFAULT 0,
      discount_percent    DECIMAL(5,2) NOT NULL DEFAULT 0,
      upgrade_discount    DECIMAL(12,2) NOT NULL DEFAULT 0,
      meta                JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at          TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
      updated_at          TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
    );
  `);

  await db.query(`
    CREATE INDEX IF NOT EXISTS payment_items_payment_id_idx
      ON payment_items (payment_id);
  `);

  await db.query(`
    ALTER TABLE payments
      ADD COLUMN IF NOT EXISTS items_count INTEGER NOT NULL DEFAULT 1,
      ADD COLUMN IF NOT EXISTS user_selected_count INTEGER DEFAULT 1;
  `);

  await db.query(`
    ALTER TABLE shop_settings
      ADD COLUMN IF NOT EXISTS cart_enabled BOOLEAN NOT NULL DEFAULT FALSE;
  `);

  // Backfill: one item per legacy payment that has none yet. Idempotent via
  // the NOT EXISTS guard, so reruns on already-migrated rows are no-ops.
  // line_total mirrors the legacy `product_price`, which already stored the
  // order total (finalUnit * count); per-unit price is derived from count.
  await db.query(`
    INSERT INTO payment_items (
      payment_id, product_id, product_name, product_price, product_currency,
      quantity, user_selected_count, line_total, created_at, updated_at
    )
    SELECT
      p.id,
      p.product_id,
      p.product_name,
      ROUND(p.product_price / GREATEST(p.user_selected_count, 1), 2),
      COALESCE(NULLIF(p.product_currency, ''), p.currency),
      p.quantity,
      COALESCE(p.user_selected_count, 1),
      p.product_price,
      p.created_at,
      p.updated_at
    FROM payments p
    WHERE NOT EXISTS (
      SELECT 1 FROM payment_items pi WHERE pi.payment_id = p.id
    );
  `);
}

async function paymentIndexes(db: Sequelize): Promise<void> {
  await db.query(`
    CREATE INDEX IF NOT EXISTS payments_status_created_at_idx
      ON payments (status, created_at);
  `);
  await db.query(`
    CREATE INDEX IF NOT EXISTS payments_external_payment_id_idx
      ON payments (external_payment_id);
  `);
  await db.query(`
    CREATE INDEX IF NOT EXISTS payments_customer_nickname_idx
      ON payments (customer_nickname);
  `);
  await db.query(`
    CREATE INDEX IF NOT EXISTS payments_paid_at_idx
      ON payments (paid_at);
  `);
  await db.query(`
    CREATE INDEX IF NOT EXISTS payment_items_product_id_idx
      ON payment_items (product_id);
  `);
}

async function deliveryQueue(db: Sequelize): Promise<void> {
  // Older versions reach this migration before model sync adds force_delivery.
  await db.query(`
    ALTER TABLE products ADD COLUMN IF NOT EXISTS force_delivery BOOLEAN DEFAULT FALSE;
  `);

  await db.query(`
    ALTER TABLE payment_deliveries ALTER COLUMN server_id DROP NOT NULL;
  `);
  await db.query(`
    ALTER TABLE payment_deliveries
      ADD COLUMN IF NOT EXISTS attempts INTEGER NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS next_attempt_at TIMESTAMP WITH TIME ZONE NULL,
      ADD COLUMN IF NOT EXISTS require_online BOOLEAN NOT NULL DEFAULT FALSE;
  `);
  await db.query(`
    ALTER TABLE payment_deliveries ALTER COLUMN next_attempt_at SET DEFAULT NOW();
  `);
  await db.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS payment_deliveries_payment_default_unique
      ON payment_deliveries (payment_id) WHERE server_id IS NULL;
  `);
  await db.query(`
    CREATE INDEX IF NOT EXISTS payment_deliveries_due_idx
      ON payment_deliveries (next_attempt_at) WHERE status = 'pending';
  `);
  await db.query(`
    UPDATE payment_deliveries
       SET next_attempt_at = NOW()
     WHERE status = 'pending' AND next_attempt_at IS NULL;
  `);
  await db.query(`
    UPDATE payment_deliveries d
       SET require_online = TRUE
     WHERE d.status = 'pending'
       AND EXISTS (
         SELECT 1
           FROM payment_items pi
           JOIN products pr ON pr.id = pi.product_id
           JOIN product_servers ps ON ps.product_id = pr.id AND ps.server_id = d.server_id
          WHERE pi.payment_id = d.payment_id
            AND pr.force_delivery = FALSE
            AND cardinality(pr.commands) > 0
       );
  `);
}

async function shopFields(db: Sequelize): Promise<void> {
  await db.query(`
    ALTER TABLE shop_settings
      ADD COLUMN IF NOT EXISTS fields JSONB NOT NULL DEFAULT '{}'::jsonb,
      ADD COLUMN IF NOT EXISTS fields_schema JSONB,
      ADD COLUMN IF NOT EXISTS name VARCHAR(64) DEFAULT 'FreshDonate Shop',
      ADD COLUMN IF NOT EXISTS description VARCHAR(500) DEFAULT '',
      ADD COLUMN IF NOT EXISTS color VARCHAR(32) DEFAULT 'sky',
      ADD COLUMN IF NOT EXISTS ip VARCHAR(64) DEFAULT 'play.example.com',
      ADD COLUMN IF NOT EXISTS owner_name VARCHAR(256) DEFAULT '',
      ADD COLUMN IF NOT EXISTS owner_type VARCHAR(32) DEFAULT '',
      ADD COLUMN IF NOT EXISTS owner_inn VARCHAR(32) DEFAULT '',
      ADD COLUMN IF NOT EXISTS contact_email VARCHAR(256) DEFAULT '',
      ADD COLUMN IF NOT EXISTS cart_enabled BOOLEAN NOT NULL DEFAULT FALSE;
  `);

  await db.query(`
    UPDATE shop_settings
       SET fields = jsonb_build_object(
         'name',         COALESCE(name, 'FreshDonate Shop'),
         'description',  COALESCE(description, ''),
         'color',        COALESCE(color, 'sky'),
         'ip',           COALESCE(ip, ''),
         'ownerName',    COALESCE(owner_name, ''),
         'ownerType',    COALESCE(owner_type, ''),
         'ownerInn',     COALESCE(owner_inn, ''),
         'contactEmail', COALESCE(contact_email, ''),
         'cartEnabled',  COALESCE(cart_enabled, FALSE)
       )
     WHERE fields = '{}'::jsonb;
  `);
}

async function catalogOrder(db: Sequelize): Promise<void> {
  await db.query(`
    ALTER TABLE IF EXISTS products ADD COLUMN IF NOT EXISTS sort_order INTEGER;
    ALTER TABLE IF EXISTS groups ADD COLUMN IF NOT EXISTS sort_order INTEGER;
  `);
}

const migrations: Migration[] = [
  { name: '001-customers-snapshot', up: snapshotCustomers },
  { name: '002-multi-server', up: multiServerTables },
  { name: '003-cart', up: cartTables },
  { name: '004-payment-indexes', up: paymentIndexes },
  { name: '005-delivery-queue', up: deliveryQueue },
  { name: '006-shop-fields', up: shopFields },
  { name: '007-catalog-order', up: catalogOrder },
];

export async function runMigrations(db: Sequelize): Promise<void> {
  await db.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      name       VARCHAR(128) PRIMARY KEY,
      applied_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
    );
  `);

  const rows = await db.query<{ name: string }>(
    'SELECT name FROM schema_migrations',
    { type: QueryTypes.SELECT },
  );
  const applied = new Set(rows.map((r) => r.name));

  for (const migration of migrations) {
    if (applied.has(migration.name)) continue;
    await migration.up(db);
    await db.query('INSERT INTO schema_migrations (name) VALUES (:name)', {
      replacements: { name: migration.name },
    });
    console.log(`Migration applied: ${migration.name}`);
  }
}
