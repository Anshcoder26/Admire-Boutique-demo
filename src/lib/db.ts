/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unused-vars */
import fs from "node:fs";
import path from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import Database from "better-sqlite3";
import { Pool } from "pg";
import bcryptjs from "bcryptjs";
import type { Product } from "@/data/products";
import { logger } from "@/lib/logger";
import { INLINE_PHOTO_PREFIX, toPublicImages } from "@/lib/product-images";
import { MAX_SAVED_ADDRESSES, cleanCheckoutAddress, isSameAddress, type AddressFields } from "@/lib/saved-address";

const databaseUrl = process.env.DATABASE_URL || "";
const usesPostgres = Boolean(databaseUrl);
const dataDir = usesPostgres ? "/tmp/admire-boutique" : process.env.VERCEL ? "/tmp/admire-boutique" : path.join(process.cwd(), "data");

try {
  if (!fs.existsSync(dataDir)) {
    fs.mkdirSync(dataDir, { recursive: true });
  }
} catch {
  // Serverless platforms like Vercel may not allow writes in the app directory.
  // In that case, SQLite fallback is skipped by the `usesPostgres` guard on production deployments.
}

const sqlitePath = path.join(dataDir, "admire_boutique.db");

/**
 * Default per-statement timeout (ms) applied inside Postgres transactions so a
 * stuck query (e.g. a lock wait during checkout) can't hold a pooled connection
 * open indefinitely. Overridable via DB_STATEMENT_TIMEOUT_MS.
 */
const PG_STATEMENT_TIMEOUT_MS = Number(process.env.DB_STATEMENT_TIMEOUT_MS) || 8000;

/** Shipping carrier config — configurable per environment. */
export const DELIVERY_PARTNER = process.env.DELIVERY_PARTNER || "BlueDart";
const DELIVERY_TRACKING_PREFIX =
  process.env.DELIVERY_TRACKING_PREFIX ||
  DELIVERY_PARTNER.replace(/[^A-Za-z]/g, "").slice(0, 2).toUpperCase() ||
  "AB";
export const DELIVERY_ESTIMATE =
  process.env.DELIVERY_ESTIMATE || "Estimated arrival in 4–7 business days";

/**
 * Whether to seed demo products and the demo customer/addresses/orders. FAQs
 * and the admin account are always seeded because the storefront and admin
 * panel depend on them. Demo data is opt-in: enabled by default in
 * development, disabled by default in production so placeholder products, a
 * demo customer account and fake orders never reach the live store (and
 * deleted demo products don't come back when the products table is empty).
 * Override with SEED_DEMO_DATA=true|false.
 */
const SEED_DEMO_DATA =
  (process.env.SEED_DEMO_DATA ??
    (process.env.NODE_ENV === "production" ? "false" : "true")) === "true";

/**
 * Generate a collision-resistant, server-authoritative order number.
 * Format: AB-YYYYMMDD-XXXXXXXX (8 random hex chars). Never derived from
 * client input or a plain timestamp, so it can't be spoofed or collide on
 * concurrent checkouts.
 */
export function generateOrderNumber(): string {
  const now = new Date();
  const ymd = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}${String(now.getDate()).padStart(2, "0")}`;
  const rand = randomBytes(4).toString("hex").toUpperCase();
  return `AB-${ymd}-${rand}`;
}

/** Generate a tracking id for the configured delivery partner. */
export function generateTrackingId(): string {
  return `${DELIVERY_TRACKING_PREFIX}-${randomBytes(5).toString("hex").toUpperCase()}`;
}

/**
 * SSL for Postgres. A database on the same machine (typical VPS setup) usually
 * has no SSL, so it's disabled for localhost, `sslmode=disable` or
 * DATABASE_SSL=false. Remote/managed databases keep SSL on in production.
 */
function resolvePostgresSsl(): false | { rejectUnauthorized: boolean } {
  const flag = (process.env.DATABASE_SSL || "").trim().toLowerCase();
  if (flag === "false" || flag === "disable") return false;
  if (flag === "true" || flag === "require") return { rejectUnauthorized: false };
  try {
    const url = new URL(databaseUrl);
    if (url.searchParams.get("sslmode") === "disable") return false;
    if (["localhost", "127.0.0.1", "[::1]", "::1"].includes(url.hostname)) return false;
  } catch {
    // Unparseable URL: fall through to the environment default.
  }
  return process.env.NODE_ENV === "production" ? { rejectUnauthorized: false } : false;
}

const sqliteDb = usesPostgres ? (null as unknown as Database.Database) : new Database(sqlitePath);

// One live review per customer per product, plus one of the boutique (product_id NULL),
// enforced by the database so concurrent posts or a restore can't create a second one.
// The same SQL works in SQLite and PostgreSQL.
const ONE_LIVE_REVIEW_INDEX_SQL =
  "CREATE UNIQUE INDEX IF NOT EXISTS idx_reviews_one_live ON reviews (customer_id, COALESCE(product_id, '')) WHERE status <> 'removed'";
// Before that index existed, duplicates were possible; keep the newest live one of each.
const DEDUPE_LIVE_REVIEWS_SQL = `UPDATE reviews SET status = 'removed', removed_reason = 'Duplicate review (removed automatically)'
  WHERE status <> 'removed' AND EXISTS (
    SELECT 1 FROM reviews newer
    WHERE newer.customer_id = reviews.customer_id
      AND COALESCE(newer.product_id, '') = COALESCE(reviews.product_id, '')
      AND newer.status <> 'removed'
      AND (newer.created_at > reviews.created_at OR (newer.created_at = reviews.created_at AND newer.id > reviews.id))
  )`;

/** True for a unique-constraint violation in either database. */
function isUniqueViolation(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === "23505" || (typeof code === "string" && code.startsWith("SQLITE_CONSTRAINT"));
}
const postgresPool = usesPostgres ? new Pool({
  connectionString: databaseUrl,
  ssl: resolvePostgresSsl(),
  max: 20,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 5000,
}) : null;

const ADMIN_BOOTSTRAP_EMAIL = (process.env.ADMIN_BOOTSTRAP_EMAIL || "owner@admireboutique.in")
  .trim()
  .toLowerCase();

/**
 * Resolve the password used to seed the initial admin account.
 * - Prefer ADMIN_BOOTSTRAP_PASSWORD from the environment.
 * - In production, refuse to fall back to a hardcoded default (throws) so we
 *   never ship a publicly-known admin password.
 * - In development, generate a random password and log it once so local setup
 *   still works without extra configuration.
 */
function resolveAdminBootstrapPassword(): string {
  const fromEnv = process.env.ADMIN_BOOTSTRAP_PASSWORD;
  if (fromEnv && fromEnv.length >= 8) {
    return fromEnv;
  }

  if (process.env.NODE_ENV === "production") {
    throw new Error(
      "ADMIN_BOOTSTRAP_PASSWORD must be set (min 8 chars) to seed the admin account in production. " +
        "Set it in your environment (e.g. Vercel → Settings → Environment Variables)."
    );
  }

  const generated = randomBytes(12).toString("base64url");
  console.warn(
    `[DB] ADMIN_BOOTSTRAP_PASSWORD not set — seeding admin (${ADMIN_BOOTSTRAP_EMAIL}) with a generated dev password: ${generated}`
  );
  return generated;
}

/**
 * Resolve the password for the seeded demo customer.
 * - Prefer SEED_CUSTOMER_PASSWORD from the environment.
 * - In development, fall back to a printed random password so local login works.
 * - In production, never ship a publicly-known password: generate a random,
 *   unknown one (the demo account effectively can't be logged into unless the
 *   env var is set).
 */
function resolveSeedCustomerPassword(): string {
  const fromEnv = process.env.SEED_CUSTOMER_PASSWORD;
  if (fromEnv && fromEnv.length >= 8) {
    return fromEnv;
  }

  const generated = randomBytes(12).toString("base64url");
  if (process.env.NODE_ENV !== "production") {
    console.warn(
      `[DB] SEED_CUSTOMER_PASSWORD not set — seeding demo customer (${seedCustomer.email}) with a generated dev password: ${generated}`
    );
  }
  return generated;
}

let postgresReady = false;

// Graceful pool shutdown handler
if (postgresPool) {
  const gracefulShutdown = async () => {
    try {
      await postgresPool.end();
    } catch (err) {
      console.error("Error closing PostgreSQL pool:", err);
    }
  };
  
  process.on("exit", () => gracefulShutdown());
  process.on("SIGINT", () => gracefulShutdown());
  process.on("SIGTERM", () => gracefulShutdown());
}

export async function hashPassword(password: string): Promise<string> {
  return bcryptjs.hash(password, 12);
}

export async function verifyPassword(password: string, hash: string): Promise<boolean> {
  return bcryptjs.compare(password, hash);
}

// A pre-computed bcrypt hash of a random string. Used to run a real hash
// comparison even when the account does not exist, so login response timing
// doesn't reveal whether an email is registered (user-enumeration defence).
const DUMMY_PASSWORD_HASH = bcryptjs.hashSync("admire-dummy-timing-guard", 12);

async function equalizeTiming(): Promise<void> {
  try {
    await bcryptjs.compare("admire-dummy-timing-guard-x", DUMMY_PASSWORD_HASH);
  } catch {
    // ignore
  }
}

export type AdminUserRecord = {
  id: string;
  name: string;
  email: string;
};

export type CustomerRecord = {
  id: string;
  name: string;
  email: string;
  phone: string;
};

function parseJsonArray(value: unknown): any[] {
  if (Array.isArray(value)) return value;
  if (typeof value !== "string" || !value.trim()) return [];

  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function parseJsonObject(value: unknown): Record<string, any> {
  if (value && typeof value === "object") return value as Record<string, any>;
  if (typeof value !== "string" || !value.trim()) return {};

  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

/** Addresses come from the browser; anything but plain text would crash the owner's order screens. */
function textFieldsOnly(value: Record<string, any>): Record<string, string> {
  return Object.fromEntries(Object.entries(value).filter(([, field]) => typeof field === "string"));
}

export function normalizeProductRow(row: Record<string, any>): Product {
  const soldOutValue = row.is_sold_out ?? row.isSoldOut ?? false;
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    category: row.category,
    price: Number(row.price),
    originalPrice: Number(row.originalPrice),
    discount: Number(row.discount),
    rating: Number(row.rating),
    reviews: Number(row.reviews),
    stock: Number(row.stock),
    isSoldOut: soldOutValue === true || soldOutValue === 1 || soldOutValue === "1",
    badge: row.badge ?? undefined,
    fabric: row.fabric,
    description: row.description,
    images: parseJsonArray(row.images),
    colors: parseJsonArray(row.colors),
    sizes: parseJsonArray(row.sizes),
    stitchType: (row.stitch_type ?? row.stitchType) || undefined,
  };
}

const seedProducts = [
  {
    id: "prod-1",
    slug: "saffron-silk-kurti",
    name: "Saffron Silk Kurti",
    category: "Festive Kurtis",
    price: 1899,
    originalPrice: 2599,
    discount: 27,
    rating: 4.8,
    reviews: 214,
    stock: 18,
    badge: "Bestseller",
    fabric: "Pure silk blend",
    description:
      "A softly draped festive kurti with a refined sheen and elegant neckline, made for celebrations and evening transitions.",
    images: [
      "https://images.unsplash.com/photo-1759840278862-ef629e9b0f64?auto=format&fit=crop&w=900&q=80",
      "https://images.unsplash.com/photo-1740992556357-f7fe9afff763?auto=format&fit=crop&w=900&q=80",
      "https://images.unsplash.com/photo-1759840278471-462cf3fcebd3?auto=format&fit=crop&w=900&q=80",
    ],
    colors: [
      { name: "Saffron", hex: "#c96b2d" },
      { name: "Ivory", hex: "#f3eadb" },
      { name: "Deep Maroon", hex: "#5e1a1b" },
    ],
    sizes: ["XS", "S", "M", "L", "XL"],
  },
  {
    id: "prod-2",
    slug: "ivory-cotton-straight-kurti",
    name: "Ivory Cotton Straight Kurti",
    category: "Cotton Kurtis",
    price: 1299,
    originalPrice: 1699,
    discount: 24,
    rating: 4.7,
    reviews: 182,
    stock: 26,
    badge: "New",
    fabric: "Premium cotton",
    description:
      "Minimal, breathable and tailored for all-day comfort. A classic straight silhouette that keeps your wardrobe refined and versatile.",
    images: [
      "https://images.unsplash.com/photo-1769063382706-8156b3b33eac?auto=format&fit=crop&w=900&q=80",
      "https://images.unsplash.com/photo-1740992556357-f7fe9afff763?auto=format&fit=crop&w=900&q=80",
      "https://images.unsplash.com/photo-1759840278471-462cf3fcebd3?auto=format&fit=crop&w=900&q=80",
    ],
    colors: [
      { name: "Ivory", hex: "#f7efe5" },
      { name: "Peach", hex: "#d78d6d" },
      { name: "Brown", hex: "#5d4037" },
    ],
    sizes: ["S", "M", "L", "XL"],
  },
  {
    id: "prod-3",
    slug: "terracotta-printed-a-line-kurti",
    name: "Terracotta Printed A-line Kurti",
    category: "Printed Kurtis",
    price: 1499,
    originalPrice: 2099,
    discount: 29,
    rating: 4.9,
    reviews: 286,
    stock: 15,
    badge: "Bestseller",
    fabric: "Cotton rayon",
    description:
      "Flattering A-line cut with a modern print story and airy fit, ideal for both day errands and relaxed festive evenings.",
    images: [
      "https://images.unsplash.com/photo-1617627143750-d86bc21e42bb?auto=format&fit=crop&w=900&q=80",
      "https://images.unsplash.com/photo-1759840278862-ef629e9b0f64?auto=format&fit=crop&w=900&q=80",
      "https://images.unsplash.com/photo-1769063382706-8156b3b33eac?auto=format&fit=crop&w=900&q=80",
    ],
    colors: [
      { name: "Terracotta", hex: "#b75b42" },
      { name: "Rust", hex: "#8d4a3a" },
      { name: "Blush", hex: "#d8a88d" },
    ],
    sizes: ["XS", "S", "M", "L", "XL"],
  },
  {
    id: "prod-4",
    slug: "deep-maroon-floral-anarkali",
    name: "Deep Maroon Floral Anarkali",
    category: "Anarkali Kurtis",
    price: 2199,
    originalPrice: 2999,
    discount: 27,
    rating: 4.8,
    reviews: 141,
    stock: 12,
    badge: "Featured",
    fabric: "Georgette with satin lining",
    description:
      "An elegant flared silhouette with a contemporary floral palette, designed to feel festive without being ostentatious.",
    images: [
      "https://images.unsplash.com/photo-1759840278471-462cf3fcebd3?auto=format&fit=crop&w=900&q=80",
      "https://images.unsplash.com/photo-1740992556357-f7fe9afff763?auto=format&fit=crop&w=900&q=80",
      "https://images.unsplash.com/photo-1617627143750-d86bc21e42bb?auto=format&fit=crop&w=900&q=80",
    ],
    colors: [
      { name: "Maroon", hex: "#4d1d21" },
      { name: "Rose", hex: "#c47473" },
      { name: "Gold", hex: "#b68a3f" },
    ],
    sizes: ["S", "M", "L", "XL"],
  },
  {
    id: "prod-5",
    slug: "charcoal-office-cotton-kurti",
    name: "Charcoal Office Cotton Kurti",
    category: "Office Wear",
    price: 1599,
    originalPrice: 2299,
    discount: 30,
    rating: 4.6,
    reviews: 95,
    stock: 20,
    badge: "Office edit",
    fabric: "Cotton twill",
    description:
      "Built for polished mornings and effortless transitions, this sharp kurti balances comfort and professionalism.",
    images: [
      "https://images.unsplash.com/photo-1759840278471-462cf3fcebd3?auto=format&fit=crop&w=900&q=80",
      "https://images.unsplash.com/photo-1769063382706-8156b3b33eac?auto=format&fit=crop&w=900&q=80",
      "https://images.unsplash.com/photo-1759840278862-ef629e9b0f64?auto=format&fit=crop&w=900&q=80",
    ],
    colors: [
      { name: "Charcoal", hex: "#2a2c2f" },
      { name: "Taupe", hex: "#b29a86" },
      { name: "Mushroom", hex: "#d6c8be" },
    ],
    sizes: ["XS", "S", "M", "L", "XL"],
  },
];

// faq-2's answer before the no-cancellation / exchange-on-issue policy. Databases
// that still have this exact text are updated at startup; edited answers are left alone.
const LEGACY_FAQ_RETURNS_ANSWER =
  "Yes. We offer easy returns and exchanges on eligible items within 7 days of delivery, provided the product is unused and in original packaging.";
const FAQ_RETURNS_ANSWER =
  "Orders cannot be cancelled, and we don't accept returns for a change of mind or fit. If your item arrives damaged, defective or wrong, record an unboxing video and message us on WhatsApp within 24 hours of delivery. We will exchange it, or refund you in full if a replacement isn't available. See our Cancellation & Refund Policy for details.";
// faq-3's earlier answers (size chart / true to size). Databases that still have one
// of these are updated at startup; edited answers are left alone.
const LEGACY_FAQ_SIZING_ANSWERS = [
  "Our kurtis are designed to fit true to size. For best results, please check the size chart on each product page and compare against your usual measurements.",
  "Our kurtis are designed to fit true to size. If you're unsure which size to pick, message us on WhatsApp with your measurements and we'll help you choose.",
];
const FAQ_SIZING_QUESTION = "What is your sizing guide?";
const FAQ_SIZING_ANSWER =
  "Our suits are unstitched, so there is no particular size to them. You can get them stitched to your own measurements.";

// faq-4's answer from when Cash on Delivery was offered. Databases that still have
// this exact text are updated at startup; edited answers are left alone.
const LEGACY_FAQ_PAYMENT_ANSWER =
  "Cash on Delivery is available on eligible orders in select locations. The COD option appears automatically during checkout when your address qualifies.";
const FAQ_PAYMENT_QUESTION = "What payment methods do you accept?";
// faq-4's answer from when only online payment was accepted.
const ONLINE_ONLY_FAQ_PAYMENT_ANSWER =
  "We accept online payments only: UPI, debit/credit cards, net banking and wallets, processed securely by Razorpay.";
const FAQ_PAYMENT_ANSWER =
  "We accept online payments (UPI, debit/credit cards, net banking and wallets, processed securely by Razorpay) and Cash on Delivery. Cash on Delivery orders need a ₹500 advance by UPI to confirm the order. The advance is adjusted against your total, and you pay the balance on delivery.";

const seedFaqs = [
  {
    id: "faq-1",
    question: "How long does delivery take?",
    answer: "Most orders within India are delivered in 4–7 business days. Metro cities may receive faster delivery depending on courier performance and order value.",
    category: "Shipping",
  },
  {
    id: "faq-2",
    question: "Do you offer returns or exchanges?",
    answer: FAQ_RETURNS_ANSWER,
    category: "Returns",
  },
  {
    id: "faq-3",
    question: FAQ_SIZING_QUESTION,
    answer: FAQ_SIZING_ANSWER,
    category: "Sizing",
  },
  {
    id: "faq-4",
    question: FAQ_PAYMENT_QUESTION,
    answer: FAQ_PAYMENT_ANSWER,
    category: "Payment",
  },
  {
    id: "faq-5",
    question: "How do I track my order?",
    answer: "Once your order is shipped, we share the tracking ID and courier partner details in your account under Order History and via email/SMS.",
    category: "Tracking",
  },
];

const seedCustomer = {
  id: "cust-1",
  name: "Ansh Agarwal",
  email: "customer@admireboutique.in",
  phone: "+91 98765 43210",
};

const seedAddresses = [
  {
    id: "addr-1",
    customer_id: "cust-1",
    label: "Home",
    full_name: "Ansh Agarwal",
    phone: "+91 98765 43210",
    line1: "12, Saffron Residency",
    line2: "Near MG Road",
    city: "Bengaluru",
    state: "Karnataka",
    pincode: "560001",
    country: "India",
    is_default: 1,
  },
  {
    id: "addr-2",
    customer_id: "cust-1",
    label: "Office",
    full_name: "Ansh Agarwal",
    phone: "+91 98765 43210",
    line1: "8th Floor, Worklab Avenue",
    line2: "Koramangala",
    city: "Bengaluru",
    state: "Karnataka",
    pincode: "560095",
    country: "India",
    is_default: 0,
  },
];

const seedOrders = [
  {
    id: "ord-1001",
    customer_id: "cust-1",
    order_number: "AB-1001",
    status: "Delivered",
    sub_total: 1899,
    shipping: 0,
    discount: 500,
    total: 1399,
    payment_status: "Paid",
    payment_method: "Razorpay",
    delivery_partner: "BlueDart",
    tracking_id: "BD123456789",
    estimated_delivery: "Delivered on 12 Aug 2026",
    items_json: JSON.stringify([{ name: "Saffron Silk Kurti", size: "M", qty: 1, price: 1899 }]),
  },
  {
    id: "ord-1002",
    customer_id: "cust-1",
    order_number: "AB-1002",
    status: "In Transit",
    sub_total: 2199,
    shipping: 0,
    discount: 300,
    total: 1899,
    payment_status: "Paid",
    payment_method: "UPI",
    delivery_partner: "Delhivery",
    tracking_id: "DL789012345",
    estimated_delivery: "Arrives by 20 Aug 2026",
    items_json: JSON.stringify([{ name: "Deep Maroon Floral Anarkali", size: "L", qty: 1, price: 2199 }]),
  },
];

if (!usesPostgres) {
  sqliteDb.exec(`
    CREATE TABLE IF NOT EXISTS products (
      id TEXT PRIMARY KEY,
      slug TEXT UNIQUE NOT NULL,
      name TEXT NOT NULL,
      category TEXT NOT NULL,
      price REAL NOT NULL,
      originalPrice REAL NOT NULL,
      discount INTEGER NOT NULL,
      rating REAL NOT NULL,
      reviews INTEGER NOT NULL,
      stock INTEGER NOT NULL,
      is_sold_out INTEGER NOT NULL DEFAULT 0,
      badge TEXT,
      fabric TEXT NOT NULL,
      description TEXT NOT NULL,
      images TEXT NOT NULL,
      colors TEXT NOT NULL,
      sizes TEXT NOT NULL,
      stitch_type TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS admin_users (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      email TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS customers (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      email TEXT UNIQUE NOT NULL,
      phone TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS addresses (
      id TEXT PRIMARY KEY,
      customer_id TEXT NOT NULL,
      label TEXT NOT NULL,
      full_name TEXT NOT NULL,
      phone TEXT NOT NULL,
      line1 TEXT NOT NULL,
      line2 TEXT,
      city TEXT NOT NULL,
      state TEXT NOT NULL,
      pincode TEXT NOT NULL,
      country TEXT NOT NULL DEFAULT 'India',
      is_default INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (customer_id) REFERENCES customers(id)
    );

    CREATE TABLE IF NOT EXISTS orders (
      id TEXT PRIMARY KEY,
      customer_id TEXT NOT NULL,
      order_number TEXT UNIQUE NOT NULL,
      status TEXT NOT NULL,
      sub_total REAL NOT NULL,
      shipping REAL NOT NULL,
      discount REAL NOT NULL,
      total REAL NOT NULL,
      payment_status TEXT NOT NULL,
      payment_method TEXT NOT NULL,
      delivery_partner TEXT,
      tracking_id TEXT,
      estimated_delivery TEXT,
      items_json TEXT NOT NULL,
      address_json TEXT DEFAULT '{}',
      razorpay_order_id TEXT,
      razorpay_payment_id TEXT,
      payment_verified_at TEXT,
      payment_expires_at TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (customer_id) REFERENCES customers(id)
    );

    CREATE TABLE IF NOT EXISTS faq_items (
      id TEXT PRIMARY KEY,
      question TEXT NOT NULL,
      answer TEXT NOT NULL,
      category TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS subscribers (
      id TEXT PRIMARY KEY,
      email TEXT UNIQUE NOT NULL,
      name TEXT,
      subscribed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      unsubscribed_at TEXT,
      status TEXT DEFAULT 'active'
    );

    CREATE TABLE IF NOT EXISTS password_resets (
      token TEXT PRIMARY KEY,
      customer_id TEXT NOT NULL,
      email TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      used INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS sessions (
      token TEXT PRIMARY KEY,
      email TEXT NOT NULL,
      user_type TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS rate_limits (
      key TEXT PRIMARY KEY,
      count INTEGER NOT NULL,
      reset_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS reviews (
      id TEXT PRIMARY KEY,
      customer_id TEXT NOT NULL,
      customer_name TEXT NOT NULL,
      product_id TEXT,
      product_name TEXT,
      rating INTEGER NOT NULL,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      photos_json TEXT NOT NULL DEFAULT '[]',
      photo_count INTEGER NOT NULL DEFAULT 0,
      verified_buyer INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'approved',
      removed_reason TEXT,
      reply TEXT,
      reply_at TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE INDEX IF NOT EXISTS idx_reviews_status ON reviews(status, created_at);
    CREATE INDEX IF NOT EXISTS idx_reviews_product ON reviews(product_id, status);
    CREATE INDEX IF NOT EXISTS idx_orders_customer_id ON orders(customer_id);
    CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions(expires_at);
    CREATE INDEX IF NOT EXISTS idx_password_resets_expires_at ON password_resets(expires_at);
    CREATE INDEX IF NOT EXISTS idx_rate_limits_reset_at ON rate_limits(reset_at);
    CREATE INDEX IF NOT EXISTS idx_products_category ON products(category);
    CREATE INDEX IF NOT EXISTS idx_customers_email ON customers(email);
  `);

  // Reviews used to wait for approval; they are now published straight away.
  const sqliteReviewColumns = sqliteDb.prepare("PRAGMA table_info(reviews)").all() as Array<{ name: string }>;
  for (const column of ["removed_reason", "reply", "reply_at"]) {
    if (!sqliteReviewColumns.some((existing) => existing.name === column)) {
      sqliteDb.exec(`ALTER TABLE reviews ADD COLUMN ${column} TEXT;`);
    }
  }
  sqliteDb.exec("UPDATE reviews SET status = 'approved' WHERE status = 'pending';");
  sqliteDb.exec(`${DEDUPE_LIVE_REVIEWS_SQL};`);
  sqliteDb.exec(`${ONE_LIVE_REVIEW_INDEX_SQL};`);

  const sqliteProductColumns = sqliteDb.prepare("PRAGMA table_info(products)").all() as Array<{ name: string }>;
  if (!sqliteProductColumns.some((column) => column.name === "is_sold_out")) {
    sqliteDb.exec("ALTER TABLE products ADD COLUMN is_sold_out INTEGER NOT NULL DEFAULT 0;");
  }
  if (!sqliteProductColumns.some((column) => column.name === "stitch_type")) {
    sqliteDb.exec("ALTER TABLE products ADD COLUMN stitch_type TEXT;");
  }

  const sqliteOrderColumns = sqliteDb.prepare("PRAGMA table_info(orders)").all() as Array<{ name: string }>;
  if (!sqliteOrderColumns.some((column) => column.name === "address_json")) {
    sqliteDb.exec("ALTER TABLE orders ADD COLUMN address_json TEXT DEFAULT '{}';");
  }
  if (!sqliteOrderColumns.some((column) => column.name === "razorpay_order_id")) {
    sqliteDb.exec("ALTER TABLE orders ADD COLUMN razorpay_order_id TEXT;");
  }
  if (!sqliteOrderColumns.some((column) => column.name === "razorpay_payment_id")) {
    sqliteDb.exec("ALTER TABLE orders ADD COLUMN razorpay_payment_id TEXT;");
  }
  if (!sqliteOrderColumns.some((column) => column.name === "payment_verified_at")) {
    sqliteDb.exec("ALTER TABLE orders ADD COLUMN payment_verified_at TEXT;");
  }
  if (!sqliteOrderColumns.some((column) => column.name === "payment_expires_at")) {
    sqliteDb.exec("ALTER TABLE orders ADD COLUMN payment_expires_at TEXT;");
  }
  const refreshedSqliteOrderColumns = sqliteDb.prepare("PRAGMA table_info(orders)").all() as Array<{ name: string }>;
  if (!refreshedSqliteOrderColumns.some((column) => column.name === "cod_advance_amount")) {
    sqliteDb.exec("ALTER TABLE orders ADD COLUMN cod_advance_amount REAL NOT NULL DEFAULT 0;");
  }
  if (!refreshedSqliteOrderColumns.some((column) => column.name === "cod_advance_status")) {
    sqliteDb.exec("ALTER TABLE orders ADD COLUMN cod_advance_status TEXT NOT NULL DEFAULT 'Not Required';");
  }
  if (!refreshedSqliteOrderColumns.some((column) => column.name === "cod_advance_utr")) {
    sqliteDb.exec("ALTER TABLE orders ADD COLUMN cod_advance_utr TEXT;");
  }
  if (!refreshedSqliteOrderColumns.some((column) => column.name === "cod_advance_verified_at")) {
    sqliteDb.exec("ALTER TABLE orders ADD COLUMN cod_advance_verified_at TEXT;");
  }

  // Keep existing catalog records in sync with the renamed storefront category.
  sqliteDb.prepare("UPDATE products SET category = ? WHERE category = ?").run("Silk", "Gajji Silk");

  const productsCount = sqliteDb.prepare("SELECT COUNT(*) as count FROM products").get() as { count: number };
  if (SEED_DEMO_DATA && productsCount.count === 0) {
    const insertProduct = sqliteDb.prepare(`
      INSERT INTO products (
        id, slug, name, category, price, originalPrice, discount, rating, reviews, stock, is_sold_out, badge, fabric, description, images, colors, sizes
      ) VALUES (
        @id, @slug, @name, @category, @price, @originalPrice, @discount, @rating, @reviews, @stock, @is_sold_out, @badge, @fabric, @description, @images, @colors, @sizes
      )
    `);

    const transaction = sqliteDb.transaction(() => {
      for (const product of seedProducts) {
        insertProduct.run({
          ...product,
          is_sold_out: 0,
          images: JSON.stringify(product.images),
          colors: JSON.stringify(product.colors),
          sizes: JSON.stringify(product.sizes),
        });
      }
    });

    transaction();
  }

  const adminCount = sqliteDb.prepare("SELECT COUNT(*) as count FROM admin_users").get() as { count: number };
  if (adminCount.count === 0) {
    sqliteDb.prepare(`
      INSERT INTO admin_users (id, name, email, password_hash) VALUES (?, ?, ?, ?)
    `).run("admin-owner-1", "Boutique Owner", ADMIN_BOOTSTRAP_EMAIL, bcryptjs.hashSync(resolveAdminBootstrapPassword(), 12));
  }

  const customerCount = sqliteDb.prepare("SELECT COUNT(*) as count FROM customers").get() as { count: number };
  if (SEED_DEMO_DATA && customerCount.count === 0) {
    sqliteDb.prepare(`
      INSERT INTO customers (id, name, email, phone, password_hash) VALUES (?, ?, ?, ?, ?)
    `).run(seedCustomer.id, seedCustomer.name, seedCustomer.email, seedCustomer.phone, bcryptjs.hashSync(resolveSeedCustomerPassword(), 12));
  }

  const addressCount = sqliteDb.prepare("SELECT COUNT(*) as count FROM addresses").get() as { count: number };
  if (SEED_DEMO_DATA && addressCount.count === 0) {
    const insertAddress = sqliteDb.prepare(`
      INSERT INTO addresses (id, customer_id, label, full_name, phone, line1, line2, city, state, pincode, country, is_default)
      VALUES (@id, @customer_id, @label, @full_name, @phone, @line1, @line2, @city, @state, @pincode, @country, @is_default)
    `);

    for (const address of seedAddresses) {
      insertAddress.run(address);
    }
  }

  const orderCount = sqliteDb.prepare("SELECT COUNT(*) as count FROM orders").get() as { count: number };
  if (SEED_DEMO_DATA && orderCount.count === 0) {
    const insertOrder = sqliteDb.prepare(`
      INSERT INTO orders (
        id, customer_id, order_number, status, sub_total, shipping, discount, total, payment_status, payment_method, delivery_partner,
        tracking_id, estimated_delivery, items_json
      ) VALUES (
        @id, @customer_id, @order_number, @status, @sub_total, @shipping, @discount, @total, @payment_status, @payment_method,
        @delivery_partner, @tracking_id, @estimated_delivery, @items_json
      )
    `);

    for (const order of seedOrders) {
      insertOrder.run(order);
    }
  }

  const faqCount = sqliteDb.prepare("SELECT COUNT(*) as count FROM faq_items").get() as { count: number };
  if (faqCount.count === 0) {
    const insertFaq = sqliteDb.prepare(`
      INSERT INTO faq_items (id, question, answer, category) VALUES (@id, @question, @answer, @category)
    `);

    for (const faq of seedFaqs) {
      insertFaq.run(faq);
    }
  }
  sqliteDb
    .prepare("UPDATE faq_items SET answer = ? WHERE id = 'faq-2' AND answer = ?")
    .run(FAQ_RETURNS_ANSWER, LEGACY_FAQ_RETURNS_ANSWER);
  sqliteDb
    .prepare("UPDATE faq_items SET question = ?, answer = ? WHERE id = 'faq-3' AND answer IN (?, ?)")
    .run(FAQ_SIZING_QUESTION, FAQ_SIZING_ANSWER, ...LEGACY_FAQ_SIZING_ANSWERS);
  sqliteDb
    .prepare("UPDATE faq_items SET question = ?, answer = ? WHERE id = 'faq-4' AND answer = ?")
    .run(FAQ_PAYMENT_QUESTION, FAQ_PAYMENT_ANSWER, LEGACY_FAQ_PAYMENT_ANSWER);
  sqliteDb
    .prepare("UPDATE faq_items SET answer = ? WHERE id = 'faq-4' AND answer = ?")
    .run(FAQ_PAYMENT_ANSWER, ONLINE_ONLY_FAQ_PAYMENT_ANSWER);
}

async function ensurePostgresReady() {
  if (!postgresPool || postgresReady) return;

  logger.debug("[DB] Starting PostgreSQL initialization...");

  try {
    // Create each table separately - PostgreSQL doesn't support multiple statements in one query
    await postgresPool.query(`
      CREATE TABLE IF NOT EXISTS products (
        id TEXT PRIMARY KEY,
        slug TEXT UNIQUE NOT NULL,
        name TEXT NOT NULL,
        category TEXT NOT NULL,
        price DOUBLE PRECISION NOT NULL,
        "originalPrice" DOUBLE PRECISION NOT NULL,
        discount INTEGER NOT NULL,
        rating DOUBLE PRECISION NOT NULL,
        reviews INTEGER NOT NULL,
        stock INTEGER NOT NULL,
        is_sold_out BOOLEAN NOT NULL DEFAULT FALSE,
        badge TEXT,
        fabric TEXT NOT NULL,
        description TEXT NOT NULL,
        images TEXT NOT NULL,
        colors TEXT NOT NULL,
        sizes TEXT NOT NULL,
        stitch_type TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    await postgresPool.query(`
      CREATE TABLE IF NOT EXISTS admin_users (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        email TEXT UNIQUE NOT NULL,
        password_hash TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    logger.debug("[DB] ✓ Created admin_users table");

    await postgresPool.query(`
      CREATE TABLE IF NOT EXISTS customers (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        email TEXT UNIQUE NOT NULL,
        phone TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    await postgresPool.query(`
      CREATE TABLE IF NOT EXISTS addresses (
        id TEXT PRIMARY KEY,
        customer_id TEXT NOT NULL,
        label TEXT NOT NULL,
        full_name TEXT NOT NULL,
        phone TEXT NOT NULL,
        line1 TEXT NOT NULL,
        line2 TEXT,
        city TEXT NOT NULL,
        state TEXT NOT NULL,
        pincode TEXT NOT NULL,
        country TEXT NOT NULL DEFAULT 'India',
        is_default INTEGER NOT NULL DEFAULT 0,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    await postgresPool.query(`
      CREATE TABLE IF NOT EXISTS orders (
        id TEXT PRIMARY KEY,
        customer_id TEXT NOT NULL,
        order_number TEXT UNIQUE NOT NULL,
        status TEXT NOT NULL,
        sub_total DOUBLE PRECISION NOT NULL,
        shipping DOUBLE PRECISION NOT NULL,
        discount DOUBLE PRECISION NOT NULL,
        total DOUBLE PRECISION NOT NULL,
        payment_status TEXT NOT NULL,
        payment_method TEXT NOT NULL,
        delivery_partner TEXT,
        tracking_id TEXT,
        estimated_delivery TEXT,
        items_json TEXT NOT NULL,
        address_json TEXT DEFAULT '{}',
        razorpay_order_id TEXT,
        razorpay_payment_id TEXT,
        payment_verified_at TIMESTAMPTZ,
        payment_expires_at TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    await postgresPool.query(`
      CREATE TABLE IF NOT EXISTS faq_items (
        id TEXT PRIMARY KEY,
        question TEXT NOT NULL,
        answer TEXT NOT NULL,
        category TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    await postgresPool.query(`
      CREATE TABLE IF NOT EXISTS subscribers (
        id TEXT PRIMARY KEY,
        email TEXT UNIQUE NOT NULL,
        name TEXT,
        subscribed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        unsubscribed_at TIMESTAMPTZ,
        status TEXT DEFAULT 'active'
      )
    `);

    await postgresPool.query(`
      CREATE TABLE IF NOT EXISTS password_resets (
        token TEXT PRIMARY KEY,
        customer_id TEXT NOT NULL,
        email TEXT NOT NULL,
        expires_at TIMESTAMPTZ NOT NULL,
        used INTEGER NOT NULL DEFAULT 0,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    await postgresPool.query(`
      CREATE TABLE IF NOT EXISTS sessions (
        token TEXT PRIMARY KEY,
        email TEXT NOT NULL,
        user_type TEXT NOT NULL,
        expires_at TIMESTAMPTZ NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    await postgresPool.query(`
      CREATE TABLE IF NOT EXISTS rate_limits (
        key TEXT PRIMARY KEY,
        count INTEGER NOT NULL,
        reset_at TIMESTAMPTZ NOT NULL
      )
    `);

    await postgresPool.query(`
      CREATE TABLE IF NOT EXISTS reviews (
        id TEXT PRIMARY KEY,
        customer_id TEXT NOT NULL,
        customer_name TEXT NOT NULL,
        product_id TEXT,
        product_name TEXT,
        rating INTEGER NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        photos_json TEXT NOT NULL DEFAULT '[]',
        photo_count INTEGER NOT NULL DEFAULT 0,
        verified_buyer BOOLEAN NOT NULL DEFAULT FALSE,
        status TEXT NOT NULL DEFAULT 'approved',
        removed_reason TEXT,
        reply TEXT,
        reply_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    // Reviews used to wait for approval; they are now published straight away.
    await postgresPool.query("ALTER TABLE reviews ADD COLUMN IF NOT EXISTS removed_reason TEXT");
    await postgresPool.query("ALTER TABLE reviews ADD COLUMN IF NOT EXISTS reply TEXT");
    await postgresPool.query("ALTER TABLE reviews ADD COLUMN IF NOT EXISTS reply_at TIMESTAMPTZ");
    await postgresPool.query("ALTER TABLE reviews ALTER COLUMN status SET DEFAULT 'approved'");
    await postgresPool.query("UPDATE reviews SET status = 'approved' WHERE status = 'pending'");
    await postgresPool.query(DEDUPE_LIVE_REVIEWS_SQL);
    await postgresPool.query(ONE_LIVE_REVIEW_INDEX_SQL);
    await postgresPool.query("CREATE INDEX IF NOT EXISTS idx_reviews_status ON reviews(status, created_at)");
    await postgresPool.query("CREATE INDEX IF NOT EXISTS idx_reviews_product ON reviews(product_id, status)");

    // Indexes for frequent lookups and expired-row cleanup (each as a separate
    // statement — pg does not allow multiple statements in one query() call).
    await postgresPool.query("CREATE INDEX IF NOT EXISTS idx_orders_customer_id ON orders(customer_id)");
    await postgresPool.query("CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions(expires_at)");
    await postgresPool.query("CREATE INDEX IF NOT EXISTS idx_password_resets_expires_at ON password_resets(expires_at)");
    await postgresPool.query("CREATE INDEX IF NOT EXISTS idx_rate_limits_reset_at ON rate_limits(reset_at)");
    await postgresPool.query("CREATE INDEX IF NOT EXISTS idx_products_category ON products(category)");
    await postgresPool.query("CREATE INDEX IF NOT EXISTS idx_customers_email ON customers(email)");

  } catch (err) {
    console.error("[DB] PostgreSQL initialization error:", err);
    throw err;
  }

  try {
    await postgresPool.query(`
      ALTER TABLE products
      ADD COLUMN IF NOT EXISTS stitch_type TEXT
    `);

    await postgresPool.query(`
      ALTER TABLE orders
      ADD COLUMN IF NOT EXISTS address_json TEXT DEFAULT '{}'
    `);

    await postgresPool.query(`
      ALTER TABLE orders
      ADD COLUMN IF NOT EXISTS razorpay_order_id TEXT
    `);

    await postgresPool.query(`
      ALTER TABLE orders
      ADD COLUMN IF NOT EXISTS razorpay_payment_id TEXT
    `);

    await postgresPool.query(`
      ALTER TABLE orders
      ADD COLUMN IF NOT EXISTS payment_verified_at TIMESTAMPTZ
    `);

    await postgresPool.query(`
      ALTER TABLE orders
      ADD COLUMN IF NOT EXISTS payment_expires_at TEXT
    `);
    await postgresPool.query("ALTER TABLE orders ADD COLUMN IF NOT EXISTS cod_advance_amount DOUBLE PRECISION NOT NULL DEFAULT 0");
    await postgresPool.query("ALTER TABLE orders ADD COLUMN IF NOT EXISTS cod_advance_status TEXT NOT NULL DEFAULT 'Not Required'");
    await postgresPool.query("ALTER TABLE orders ADD COLUMN IF NOT EXISTS cod_advance_utr TEXT");
    await postgresPool.query("ALTER TABLE orders ADD COLUMN IF NOT EXISTS cod_advance_verified_at TIMESTAMPTZ");

  // Keep existing catalog records in sync with the renamed storefront category.
  await postgresPool.query("UPDATE products SET category = $1 WHERE category = $2", ["Silk", "Gajji Silk"]);

  const productCount = await postgresPool.query("SELECT COUNT(*) as count FROM products");
  if (SEED_DEMO_DATA && Number(productCount.rows[0]?.count ?? 0) === 0) {
    for (const product of seedProducts) {
      await postgresPool.query(
        `INSERT INTO products (id, slug, name, category, price, "originalPrice", discount, rating, reviews, stock, is_sold_out, badge, fabric, description, images, colors, sizes)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)`,
        [
          product.id,
          product.slug,
          product.name,
          product.category,
          product.price,
          product.originalPrice,
          product.discount,
          product.rating,
          product.reviews,
          product.stock,
          false,
          product.badge ?? null,
          product.fabric,
          product.description,
          JSON.stringify(product.images),
          JSON.stringify(product.colors),
          JSON.stringify(product.sizes),
        ]
      );
    }
  }

  const adminCount = await postgresPool.query("SELECT COUNT(*) as count FROM admin_users");
  logger.debug("[DB] Admin users count:", adminCount.rows[0]?.count ?? 0);
  if (Number(adminCount.rows[0]?.count ?? 0) === 0) {
    logger.debug("[DB] Inserting seed admin user...");
    try {
      const hashedPassword = await hashPassword(resolveAdminBootstrapPassword());
      logger.debug("[DB] Password hashed, inserting user...");
      await postgresPool.query(
        "INSERT INTO admin_users (id, name, email, password_hash) VALUES ($1, $2, $3, $4)",
        ["admin-owner-1", "Boutique Owner", ADMIN_BOOTSTRAP_EMAIL, hashedPassword]
      );
      logger.debug("[DB] ✓ Admin user seeded successfully");
    } catch (insertErr) {
      console.error("[DB] INSERT admin user error:", insertErr);
      // Check if user exists anyway (constraint violation)
      const existing = await postgresPool.query(
        "SELECT * FROM admin_users WHERE email = $1",
        [ADMIN_BOOTSTRAP_EMAIL]
      );
      if (existing.rows.length > 0) {
        logger.debug("[DB] Admin user already exists in database:", existing.rows[0].email);
      } else {
        throw insertErr;
      }
    }
  } else {
    logger.debug("[DB] Admin users already exist, skipping seed");
  }

  const customerCount = await postgresPool.query("SELECT COUNT(*) as count FROM customers");
  if (SEED_DEMO_DATA && Number(customerCount.rows[0]?.count ?? 0) === 0) {
    await postgresPool.query(
      "INSERT INTO customers (id, name, email, phone, password_hash) VALUES ($1, $2, $3, $4, $5)",
      [seedCustomer.id, seedCustomer.name, seedCustomer.email, seedCustomer.phone, await hashPassword(resolveSeedCustomerPassword())]
    );
  }

  const addressCount = await postgresPool.query("SELECT COUNT(*) as count FROM addresses");
  if (SEED_DEMO_DATA && Number(addressCount.rows[0]?.count ?? 0) === 0) {
    for (const address of seedAddresses) {
      await postgresPool.query(
        `INSERT INTO addresses (id, customer_id, label, full_name, phone, line1, line2, city, state, pincode, country, is_default)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
        [
          address.id,
          address.customer_id,
          address.label,
          address.full_name,
          address.phone,
          address.line1,
          address.line2,
          address.city,
          address.state,
          address.pincode,
          address.country,
          address.is_default,
        ]
      );
    }
  }

  const orderCount = await postgresPool.query("SELECT COUNT(*) as count FROM orders");
  if (SEED_DEMO_DATA && Number(orderCount.rows[0]?.count ?? 0) === 0) {
    for (const order of seedOrders) {
      await postgresPool.query(
        `INSERT INTO orders (id, customer_id, order_number, status, sub_total, shipping, discount, total, payment_status, payment_method, delivery_partner, tracking_id, estimated_delivery, items_json)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
        [
          order.id,
          order.customer_id,
          order.order_number,
          order.status,
          order.sub_total,
          order.shipping,
          order.discount,
          order.total,
          order.payment_status,
          order.payment_method,
          order.delivery_partner,
          order.tracking_id,
          order.estimated_delivery,
          order.items_json,
        ]
      );
    }
  }

  const faqCount = await postgresPool.query("SELECT COUNT(*) as count FROM faq_items");
  if (Number(faqCount.rows[0]?.count ?? 0) === 0) {
    for (const faq of seedFaqs) {
      await postgresPool.query(
        "INSERT INTO faq_items (id, question, answer, category) VALUES ($1, $2, $3, $4)",
        [faq.id, faq.question, faq.answer, faq.category]
      );
    }
  }
  await postgresPool.query(
    "UPDATE faq_items SET answer = $1 WHERE id = 'faq-2' AND answer = $2",
    [FAQ_RETURNS_ANSWER, LEGACY_FAQ_RETURNS_ANSWER]
  );
  await postgresPool.query(
    "UPDATE faq_items SET question = $1, answer = $2 WHERE id = 'faq-3' AND answer IN ($3, $4)",
    [FAQ_SIZING_QUESTION, FAQ_SIZING_ANSWER, ...LEGACY_FAQ_SIZING_ANSWERS]
  );
  await postgresPool.query(
    "UPDATE faq_items SET question = $1, answer = $2 WHERE id = 'faq-4' AND answer = $3",
    [FAQ_PAYMENT_QUESTION, FAQ_PAYMENT_ANSWER, LEGACY_FAQ_PAYMENT_ANSWER]
  );
  await postgresPool.query(
    "UPDATE faq_items SET answer = $1 WHERE id = 'faq-4' AND answer = $2",
    [FAQ_PAYMENT_ANSWER, ONLINE_ONLY_FAQ_PAYMENT_ANSWER]
  );

  postgresReady = true;
  logger.debug("[DB] PostgreSQL initialization completed successfully");
  } catch (err) {
    console.error("[DB] PostgreSQL seed data error:", err);
    throw err;
  }
}

export function getDb() {
  if (sqliteDb) return sqliteDb;
  return {
    prepare: () => ({
      all: () => [],
      get: () => undefined,
      run: () => ({ changes: 0 }),
    }),
  };
}

/**
 * Lightweight connectivity check for health probes. Returns the active backend
 * and whether a trivial query succeeded. Never throws.
 */
export async function pingDatabase(): Promise<{ backend: "postgres" | "sqlite"; ok: boolean; error?: string }> {
  try {
    if (usesPostgres) {
      await ensurePostgresReady();
      await postgresPool!.query("SELECT 1");
      return { backend: "postgres", ok: true };
    }
    sqliteDb.prepare("SELECT 1").get();
    return { backend: "sqlite", ok: true };
  } catch (err) {
    return {
      backend: usesPostgres ? "postgres" : "sqlite",
      ok: false,
      error: err instanceof Error ? err.message : "unknown error",
    };
  }
}

/**
 * Deletes expired/used rows from housekeeping tables. Safe to call opportunistically
 * (e.g. at server cold-start); never throws.
 */
export async function cleanupExpiredRows(): Promise<void> {
  try {
    if (usesPostgres) {
      await ensurePostgresReady();
      await postgresPool!.query("DELETE FROM sessions WHERE expires_at < NOW()");
      await postgresPool!.query("DELETE FROM password_resets WHERE expires_at < NOW() OR used = 1");
      await postgresPool!.query("DELETE FROM rate_limits WHERE reset_at < NOW()");
      return;
    }
    const nowIso = new Date().toISOString();
    sqliteDb.prepare("DELETE FROM sessions WHERE expires_at < ?").run(nowIso);
    sqliteDb.prepare("DELETE FROM password_resets WHERE expires_at < ? OR used = 1").run(nowIso);
    sqliteDb.prepare("DELETE FROM rate_limits WHERE reset_at < ?").run(nowIso);
  } catch (err) {
    logger.warn("[DB] Expired-row cleanup failed:", err instanceof Error ? err.message : err);
  }
}

export async function listProducts(): Promise<Product[]> {
  if (usesPostgres) {
    await ensurePostgresReady();
    const result = await postgresPool!.query("SELECT * FROM products ORDER BY created_at DESC");
    return result.rows.map(normalizeProductRow);
  }

  const rows = sqliteDb.prepare(`SELECT * FROM products ORDER BY created_at DESC`).all() as Record<string, any>[];
  return rows.map(normalizeProductRow);
}

/**
 * Products for shop pages: stored photos are swapped for short photo links so
 * pages stay small. On Postgres the photo data never leaves the database —
 * only an md5 fingerprint per photo is returned.
 */
export async function listStorefrontProducts(): Promise<Product[]> {
  if (usesPostgres) {
    await ensurePostgresReady();
    const result = await postgresPool!.query(`
      SELECT to_jsonb(p) - 'images' AS product,
        COALESCE((
          SELECT json_agg(CASE WHEN t.image LIKE 'data:%' THEN '${INLINE_PHOTO_PREFIX}' || md5(t.image) ELSE t.image END ORDER BY t.n)
          FROM json_array_elements_text(p.images::json) WITH ORDINALITY AS t(image, n)
        ), '[]'::json) AS images
      FROM products p
      ORDER BY p.created_at DESC
    `);
    return result.rows.map((row) => {
      const product = normalizeProductRow({ ...row.product, images: row.images });
      return { ...product, images: toPublicImages(product.id, product.images) };
    });
  }

  return (await listProducts()).map((product) => ({ ...product, images: toPublicImages(product.id, product.images) }));
}

export async function getProductBySlug(slug: string): Promise<Product | undefined> {
  if (usesPostgres) {
    await ensurePostgresReady();
    const result = await postgresPool!.query("SELECT * FROM products WHERE slug = $1", [slug]);
    return result.rows[0] ? normalizeProductRow(result.rows[0]) : undefined;
  }

  const row = sqliteDb.prepare(`SELECT * FROM products WHERE slug = ?`).get(slug) as Record<string, any> | undefined;
  return row ? normalizeProductRow(row) : undefined;
}

export async function getProductById(id: string): Promise<Product | undefined> {
  if (usesPostgres) {
    await ensurePostgresReady();
    const result = await postgresPool!.query("SELECT * FROM products WHERE id = $1", [id]);
    return result.rows[0] ? normalizeProductRow(result.rows[0]) : undefined;
  }

  const row = sqliteDb.prepare(`SELECT * FROM products WHERE id = ?`).get(id) as Record<string, any> | undefined;
  return row ? normalizeProductRow(row) : undefined;
}

/** Read a single stored photo of a product without loading the others. */
export async function getProductPhoto(id: string, index: number): Promise<string | null> {
  if (usesPostgres) {
    await ensurePostgresReady();
    const result = await postgresPool!.query(
      "SELECT (images::json) ->> ($2::int) AS image FROM products WHERE id = $1",
      [id, index]
    );
    return result.rows[0]?.image ?? null;
  }

  const row = sqliteDb
    .prepare(`SELECT json_extract(images, ?) AS image FROM products WHERE id = ?`)
    .get(`$[${Math.trunc(index)}]`, id) as { image: unknown } | undefined;
  return typeof row?.image === "string" ? row.image : null;
}

export async function getProductByName(name: string): Promise<Product | undefined> {
  if (usesPostgres) {
    await ensurePostgresReady();
    const result = await postgresPool!.query("SELECT * FROM products WHERE name = $1", [name]);
    return result.rows[0] ? normalizeProductRow(result.rows[0]) : undefined;
  }

  const row = sqliteDb.prepare(`SELECT * FROM products WHERE name = ?`).get(name) as Record<string, any> | undefined;
  return row ? normalizeProductRow(row) : undefined;
}

export async function createProduct(input: {
  name: string;
  category: string;
  price: number;
  stock: number;
  fabric: string;
  description?: string;
  badge?: string;
  images?: string[];
  colors?: Array<{ name: string; hex: string }>;
  sizes?: string[];
  isSoldOut?: boolean;
  stitchType?: "Stitched" | "Unstitched";
}) {
  const slug = input.name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/(^-|-$)/g, "") || `product-${Date.now()}`;

  const originalPrice = Math.max(input.price * 1.35, input.price + 300);
  const discount = Math.min(40, Math.max(10, Math.round(((originalPrice - input.price) / originalPrice) * 100)));
  const id = `prod-${Date.now()}`;

  const product = {
    id,
    slug,
    name: input.name,
    category: input.category,
    price: input.price,
    originalPrice,
    discount,
    rating: 4.8,
    reviews: 0,
    stock: input.stock,
    isSoldOut: Boolean(input.isSoldOut),
    badge: input.badge || "New",
    fabric: input.fabric,
    description: input.description || "Curated for the Admire Boutique collection.",
    images: input.images || [
      "https://images.unsplash.com/photo-1759840278471-462cf3fcebd3?auto=format&fit=crop&w=900&q=80",
      "https://images.unsplash.com/photo-1740992556357-f7fe9afff763?auto=format&fit=crop&w=900&q=80",
      "https://images.unsplash.com/photo-1759840278862-ef629e9b0f64?auto=format&fit=crop&w=900&q=80",
    ],
    colors: input.colors || [{ name: "Terracotta", hex: "#c06a4f" }],
    sizes: input.sizes || ["XS", "S", "M", "L", "XL"],
    stitchType: input.stitchType,
  };

  if (usesPostgres) {
    await ensurePostgresReady();
    await postgresPool!.query(
      `INSERT INTO products (id, slug, name, category, price, "originalPrice", discount, rating, reviews, stock, is_sold_out, badge, fabric, description, images, colors, sizes, stitch_type)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)`,
      [
        product.id,
        product.slug,
        product.name,
        product.category,
        product.price,
        product.originalPrice,
        product.discount,
        product.rating,
        product.reviews,
        product.stock,
        product.isSoldOut,
        product.badge,
        product.fabric,
        product.description,
        JSON.stringify(product.images),
        JSON.stringify(product.colors),
        JSON.stringify(product.sizes),
        product.stitchType ?? null,
      ]
    );
    return normalizeProductRow({ ...product, stitch_type: product.stitchType ?? null, images: JSON.stringify(product.images), colors: JSON.stringify(product.colors), sizes: JSON.stringify(product.sizes) });
  }

  sqliteDb.prepare(
    `INSERT INTO products (
      id, slug, name, category, price, originalPrice, discount, rating, reviews, stock, is_sold_out, badge, fabric, description, images, colors, sizes, stitch_type
    ) VALUES (
      @id, @slug, @name, @category, @price, @originalPrice, @discount, @rating, @reviews, @stock, @is_sold_out, @badge, @fabric, @description, @images, @colors, @sizes, @stitch_type
    )`
  ).run({
    ...product,
    is_sold_out: product.isSoldOut ? 1 : 0,
    stitch_type: product.stitchType ?? null,
    images: JSON.stringify(product.images),
    colors: JSON.stringify(product.colors),
    sizes: JSON.stringify(product.sizes),
  });

  return normalizeProductRow({ ...product, stitch_type: product.stitchType ?? null, images: JSON.stringify(product.images), colors: JSON.stringify(product.colors), sizes: JSON.stringify(product.sizes) });
}

export async function replaceAllProducts(products: Product[]) {
  if (usesPostgres) {
    await ensurePostgresReady();
    const client = await postgresPool!.connect();
    try {
      await client.query("BEGIN");
      await client.query("DELETE FROM products");

      for (const product of products) {
        await client.query(
          `INSERT INTO products (id, slug, name, category, price, "originalPrice", discount, rating, reviews, stock, is_sold_out, badge, fabric, description, images, colors, sizes, stitch_type)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)`,
          [
            product.id,
            product.slug,
            product.name,
            product.category,
            product.price,
            product.originalPrice,
            product.discount,
            product.rating,
            product.reviews,
            product.stock,
            Boolean(product.isSoldOut),
            product.badge ?? null,
            product.fabric,
            product.description,
            JSON.stringify(product.images || []),
            JSON.stringify(product.colors || []),
            JSON.stringify(product.sizes || []),
            product.stitchType ?? null,
          ]
        );
      }

      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }

    return listProducts();
  }

  const transaction = sqliteDb.transaction(() => {
    sqliteDb.prepare("DELETE FROM products").run();
    const insert = sqliteDb.prepare(`
      INSERT INTO products (
        id, slug, name, category, price, originalPrice, discount, rating, reviews, stock, is_sold_out, badge, fabric, description, images, colors, sizes, stitch_type
      ) VALUES (
        @id, @slug, @name, @category, @price, @originalPrice, @discount, @rating, @reviews, @stock, @is_sold_out, @badge, @fabric, @description, @images, @colors, @sizes, @stitch_type
      )
    `);

    for (const product of products) {
      insert.run({
        ...product,
        is_sold_out: product.isSoldOut ? 1 : 0,
        stitch_type: product.stitchType ?? null,
        images: JSON.stringify(product.images || []),
        colors: JSON.stringify(product.colors || []),
        sizes: JSON.stringify(product.sizes || []),
      });
    }
  });

  transaction();
  return listProducts();
}

export async function deleteProductById(id: string) {
  if (usesPostgres) {
    await ensurePostgresReady();
    const result = await postgresPool!.query("DELETE FROM products WHERE id = $1 OR slug = $2", [id, id]);
    return Number(result.rowCount ?? 0) > 0;
  }

  const result = sqliteDb.prepare("DELETE FROM products WHERE id = ? OR slug = ?").run(id, id);
  return result.changes > 0;
}

export async function setProductSoldOutStatus(id: string, isSoldOut: boolean): Promise<Product | null> {
  if (usesPostgres) {
    await ensurePostgresReady();
    const result = await postgresPool!.query(
      `UPDATE products
       SET is_sold_out = $1, updated_at = NOW()
       WHERE id = $2 OR slug = $2
       RETURNING *`,
      [isSoldOut, id]
    );
    const row = result.rows[0];
    return row ? normalizeProductRow(row) : null;
  }

  const updateResult = sqliteDb.prepare(
    `UPDATE products
     SET is_sold_out = ?, updated_at = CURRENT_TIMESTAMP
     WHERE id = ? OR slug = ?`
  ).run(isSoldOut ? 1 : 0, id, id);

  if (updateResult.changes === 0) {
    return null;
  }

  const row = sqliteDb.prepare("SELECT * FROM products WHERE id = ? OR slug = ? LIMIT 1").get(id, id) as Record<string, any> | undefined;
  return row ? normalizeProductRow(row) : null;
}

export async function verifyAdminCredentials(email: string, password: string): Promise<AdminUserRecord | null> {
  if (usesPostgres) {
    logger.debug("[DB] Verifying admin credentials using PostgreSQL");
    await ensurePostgresReady();
    const result = await postgresPool!.query("SELECT * FROM admin_users WHERE email = $1", [email]);
    const user = result.rows[0];
    if (!user) {
      logger.debug("[DB] No admin user found for supplied email");
      await equalizeTiming();
      return null;
    }
    if (!(await verifyPassword(password, user.password_hash))) {
      logger.debug("[DB] Password mismatch for admin login");
      return null;
    }
    logger.debug("[DB] ✓ Admin credentials verified");
    return { id: user.id, name: user.name, email: user.email };
  }

  const user = sqliteDb.prepare("SELECT * FROM admin_users WHERE email = ?").get(email) as Record<string, any> | undefined;
  if (!user) {
    await equalizeTiming();
    return null;
  }

  const isValid = await verifyPassword(password, user.password_hash);
  if (!isValid) return null;

  return {
    id: user.id,
    name: user.name,
    email: user.email,
  } satisfies AdminUserRecord;
}

export async function getAdminByEmail(email: string): Promise<AdminUserRecord | null> {
  if (usesPostgres) {
    await ensurePostgresReady();
    const result = await postgresPool!.query("SELECT * FROM admin_users WHERE email = $1", [email]);
    const user = result.rows[0];
    if (!user) return null;
    return { id: user.id, name: user.name, email: user.email };
  }

  const user = sqliteDb.prepare("SELECT * FROM admin_users WHERE email = ?").get(email) as Record<string, any> | undefined;
  if (!user) return null;

  return {
    id: user.id,
    name: user.name,
    email: user.email,
  } satisfies AdminUserRecord;
}

const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

async function persistSession(token: string, email: string, userType: "admin" | "customer") {
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS).toISOString();
  if (usesPostgres) {
    await ensurePostgresReady();
    await postgresPool!.query(
      `INSERT INTO sessions (token, email, user_type, expires_at)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (token) DO UPDATE SET email = EXCLUDED.email, user_type = EXCLUDED.user_type, expires_at = EXCLUDED.expires_at`,
      [token, email, userType, expiresAt]
    );
    return;
  }
  sqliteDb
    .prepare(
      `INSERT INTO sessions (token, email, user_type, expires_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(token) DO UPDATE SET email = excluded.email, user_type = excluded.user_type, expires_at = excluded.expires_at`
    )
    .run(token, email, userType, expiresAt);
}

async function readSession(token: string, userType: "admin" | "customer"): Promise<string | null> {
  if (!token) return null;
  if (usesPostgres) {
    await ensurePostgresReady();
    const result = await postgresPool!.query(
      "SELECT email, expires_at FROM sessions WHERE token = $1 AND user_type = $2",
      [token, userType]
    );
    const row = result.rows[0];
    if (!row) return null;
    if (new Date(row.expires_at).getTime() < Date.now()) {
      await postgresPool!.query("DELETE FROM sessions WHERE token = $1", [token]);
      return null;
    }
    return row.email;
  }
  const row = sqliteDb
    .prepare("SELECT email, expires_at FROM sessions WHERE token = ? AND user_type = ?")
    .get(token, userType) as { email: string; expires_at: string } | undefined;
  if (!row) return null;
  if (new Date(row.expires_at).getTime() < Date.now()) {
    sqliteDb.prepare("DELETE FROM sessions WHERE token = ?").run(token);
    return null;
  }
  return row.email;
}

export async function destroySession(token: string) {
  if (!token) return;
  if (usesPostgres) {
    await ensurePostgresReady();
    await postgresPool!.query("DELETE FROM sessions WHERE token = $1", [token]);
    return;
  }
  sqliteDb.prepare("DELETE FROM sessions WHERE token = ?").run(token);
}

/**
 * Revoke every customer session for an email. Used after a password reset so
 * that any previously-issued (possibly stolen) session tokens stop working.
 */
export async function destroyCustomerSessions(email: string) {
  const normalized = String(email || "").trim().toLowerCase();
  if (!normalized) return;
  if (usesPostgres) {
    await ensurePostgresReady();
    await postgresPool!.query(
      "DELETE FROM sessions WHERE email = $1 AND user_type = 'customer'",
      [normalized]
    );
    return;
  }
  sqliteDb
    .prepare("DELETE FROM sessions WHERE email = ? AND user_type = 'customer'")
    .run(normalized);
}

export type RateLimitResult = { allowed: boolean; remaining: number; retryAfter: number };

/**
 * Atomically record one hit against `key` and report whether it is within the
 * allowed budget. DB-backed so limits survive serverless cold starts and are
 * shared across all server instances (unlike an in-memory Map).
 */
export async function consumeRateLimit(
  key: string,
  maxAttempts: number,
  windowMs: number
): Promise<RateLimitResult> {
  const now = Date.now();

  if (usesPostgres) {
    await ensurePostgresReady();
    const resetAt = new Date(now + windowMs).toISOString();
    const result = await postgresPool!.query(
      `INSERT INTO rate_limits (key, count, reset_at)
       VALUES ($1, 1, $2)
       ON CONFLICT (key) DO UPDATE SET
         count = CASE WHEN rate_limits.reset_at < NOW() THEN 1 ELSE rate_limits.count + 1 END,
         reset_at = CASE WHEN rate_limits.reset_at < NOW() THEN $2 ELSE rate_limits.reset_at END
       RETURNING count, reset_at`,
      [key, resetAt]
    );
    const row = result.rows[0];
    const count = Number(row.count);
    const resetMs = new Date(row.reset_at).getTime();
    const allowed = count <= maxAttempts;
    return {
      allowed,
      remaining: Math.max(0, maxAttempts - count),
      retryAfter: allowed ? 0 : Math.max(1, Math.ceil((resetMs - now) / 1000)),
    };
  }

  const row = sqliteDb
    .prepare("SELECT count, reset_at FROM rate_limits WHERE key = ?")
    .get(key) as { count: number; reset_at: string } | undefined;

  let count: number;
  let resetMs: number;
  if (!row || new Date(row.reset_at).getTime() < now) {
    count = 1;
    resetMs = now + windowMs;
    sqliteDb
      .prepare(
        `INSERT INTO rate_limits (key, count, reset_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET count = excluded.count, reset_at = excluded.reset_at`
      )
      .run(key, count, new Date(resetMs).toISOString());
  } else {
    count = row.count + 1;
    resetMs = new Date(row.reset_at).getTime();
    sqliteDb.prepare("UPDATE rate_limits SET count = ? WHERE key = ?").run(count, key);
  }

  const allowed = count <= maxAttempts;
  return {
    allowed,
    remaining: Math.max(0, maxAttempts - count),
    retryAfter: allowed ? 0 : Math.max(1, Math.ceil((resetMs - now) / 1000)),
  };
}

export async function resetRateLimitKey(key: string): Promise<void> {
  if (usesPostgres) {
    await ensurePostgresReady();
    await postgresPool!.query("DELETE FROM rate_limits WHERE key = $1", [key]);
    return;
  }
  sqliteDb.prepare("DELETE FROM rate_limits WHERE key = ?").run(key);
}

export async function storeSessionToken(token: string, email: string) {
  await persistSession(token, email, "admin");
}

export async function validateSessionToken(token: string): Promise<AdminUserRecord | null> {
  const email = await readSession(token, "admin");
  if (!email) return null;
  return getAdminByEmail(email);
}

export async function verifyCustomerCredentials(email: string, password: string): Promise<CustomerRecord | null> {
  if (usesPostgres) {
    await ensurePostgresReady();
    const result = await postgresPool!.query("SELECT * FROM customers WHERE email = $1", [email]);
    const user = result.rows[0];
    if (!user) {
      await equalizeTiming();
      return null;
    }
    if (!(await verifyPassword(password, user.password_hash))) return null;
    return { id: user.id, name: user.name, email: user.email, phone: user.phone };
  }

  const user = sqliteDb.prepare("SELECT * FROM customers WHERE email = ?").get(email) as Record<string, any> | undefined;
  if (!user) {
    await equalizeTiming();
    return null;
  }

  const isValid = await verifyPassword(password, user.password_hash);
  if (!isValid) return null;

  return {
    id: user.id,
    name: user.name,
    email: user.email,
    phone: user.phone,
  } satisfies CustomerRecord;
}

export async function getCustomerByEmail(email: string): Promise<CustomerRecord | null> {
  if (usesPostgres) {
    await ensurePostgresReady();
    const result = await postgresPool!.query("SELECT * FROM customers WHERE email = $1", [email]);
    const user = result.rows[0];
    if (!user) return null;
    return { id: user.id, name: user.name, email: user.email, phone: user.phone };
  }

  const user = sqliteDb.prepare("SELECT * FROM customers WHERE email = ?").get(email) as Record<string, any> | undefined;
  if (!user) return null;

  return {
    id: user.id,
    name: user.name,
    email: user.email,
    phone: user.phone,
  } satisfies CustomerRecord;
}

export async function getCustomerById(id: string): Promise<CustomerRecord | null> {
  if (usesPostgres) {
    await ensurePostgresReady();
    const result = await postgresPool!.query("SELECT * FROM customers WHERE id = $1", [id]);
    const user = result.rows[0];
    if (!user) return null;
    return { id: user.id, name: user.name, email: user.email, phone: user.phone };
  }

  const user = sqliteDb.prepare("SELECT * FROM customers WHERE id = ?").get(id) as Record<string, any> | undefined;
  if (!user) return null;

  return {
    id: user.id,
    name: user.name,
    email: user.email,
    phone: user.phone,
  } satisfies CustomerRecord;
}

export async function createPasswordResetToken(email: string): Promise<string | null> {
  const normalized = email.trim().toLowerCase();
  const customer = await getCustomerByEmail(normalized);
  if (!customer) return null;

  const token = randomBytes(32).toString("hex");
  const expiresAt = new Date(Date.now() + 30 * 60 * 1000).toISOString(); // 30 minutes

  if (usesPostgres) {
    await ensurePostgresReady();
    await postgresPool!.query(
      "INSERT INTO password_resets (token, customer_id, email, expires_at, used) VALUES ($1, $2, $3, $4, 0)",
      [token, customer.id, customer.email, expiresAt]
    );
    return token;
  }

  sqliteDb.prepare(
    "INSERT INTO password_resets (token, customer_id, email, expires_at, used) VALUES (?, ?, ?, ?, 0)"
  ).run(token, customer.id, customer.email, expiresAt);
  return token;
}

export async function consumePasswordResetToken(
  token: string
): Promise<{ customerId: string; email: string } | null> {
  if (!token) return null;

  if (usesPostgres) {
    await ensurePostgresReady();
    const result = await postgresPool!.query(
      "SELECT * FROM password_resets WHERE token = $1",
      [token]
    );
    const row = result.rows[0];
    if (!row || row.used) return null;
    if (new Date(row.expires_at).getTime() < Date.now()) return null;
    await postgresPool!.query("UPDATE password_resets SET used = 1 WHERE token = $1", [token]);
    return { customerId: row.customer_id, email: row.email };
  }

  const row = sqliteDb.prepare("SELECT * FROM password_resets WHERE token = ?").get(token) as
    | Record<string, any>
    | undefined;
  if (!row || row.used) return null;
  if (new Date(row.expires_at).getTime() < Date.now()) return null;
  sqliteDb.prepare("UPDATE password_resets SET used = 1 WHERE token = ?").run(token);
  return { customerId: row.customer_id, email: row.email };
}

export async function updateCustomerPassword(customerId: string, newPassword: string): Promise<boolean> {
  const passwordHash = await hashPassword(newPassword);

  if (usesPostgres) {
    await ensurePostgresReady();
    const result = await postgresPool!.query(
      "UPDATE customers SET password_hash = $1 WHERE id = $2",
      [passwordHash, customerId]
    );
    return (result.rowCount ?? 0) > 0;
  }

  const result = sqliteDb
    .prepare("UPDATE customers SET password_hash = ? WHERE id = ?")
    .run(passwordHash, customerId);
  return result.changes > 0;
}

/**
 * Set an owner/admin password, creating the admin account if the email doesn't
 * exist yet. Ends that admin's existing sessions. Used by
 * scripts/set-admin-password.ts.
 */
export async function setAdminPassword(
  email: string,
  newPassword: string,
  name = "Boutique Owner"
): Promise<"updated" | "created"> {
  const normalizedEmail = email.trim().toLowerCase();
  const passwordHash = await hashPassword(newPassword);
  const id = `admin-${randomBytes(6).toString("hex")}`;

  if (usesPostgres) {
    await ensurePostgresReady();
    const existing = await postgresPool!.query("SELECT id, email FROM admin_users WHERE LOWER(email) = $1", [normalizedEmail]);
    if (existing.rows.length > 0) {
      const adminId = existing.rows[0].id;
      await postgresPool!.query("UPDATE admin_users SET password_hash = $1 WHERE id = $2", [passwordHash, adminId]);
      await postgresPool!.query("DELETE FROM sessions WHERE email = $1 AND user_type = 'admin'", [existing.rows[0].email]);
      return "updated";
    }
    await postgresPool!.query(
      "INSERT INTO admin_users (id, name, email, password_hash) VALUES ($1, $2, $3, $4)",
      [id, name, normalizedEmail, passwordHash]
    );
    return "created";
  }

  const existing = sqliteDb.prepare("SELECT id, email FROM admin_users WHERE LOWER(email) = ?").get(normalizedEmail) as { id: string; email: string } | undefined;
  if (existing) {
    sqliteDb.prepare("UPDATE admin_users SET password_hash = ? WHERE id = ?").run(passwordHash, existing.id);
    sqliteDb.prepare("DELETE FROM sessions WHERE email = ? AND user_type = 'admin'").run(existing.email);
    return "updated";
  }
  sqliteDb
    .prepare("INSERT INTO admin_users (id, name, email, password_hash) VALUES (?, ?, ?, ?)")
    .run(id, name, normalizedEmail, passwordHash);
  return "created";
}

export async function createCustomer(input: { name: string; email: string; phone: string; password: string }): Promise<CustomerRecord | null> {
  const name = input.name.trim();
  const email = input.email.trim().toLowerCase();
  const phone = input.phone.trim();
  const password = input.password;

  if (!name || !email || !phone || !password) {
    return null;
  }

  const passwordHash = await hashPassword(password);

  if (usesPostgres) {
    await ensurePostgresReady();
    const existing = await postgresPool!.query("SELECT id FROM customers WHERE email = $1", [email]);
    if (existing.rows[0]) return null;

    const id = `cust-${randomBytes(8).toString("hex")}`;
    await postgresPool!.query(
      "INSERT INTO customers (id, name, email, phone, password_hash) VALUES ($1, $2, $3, $4, $5)",
      [id, name, email, phone, passwordHash]
    );

    return { id, name, email, phone };
  }

  const existing = sqliteDb.prepare("SELECT id FROM customers WHERE email = ?").get(email) as { id?: string } | undefined;
  if (existing) return null;

  const id = `cust-${randomBytes(8).toString("hex")}`;
  sqliteDb.prepare(`
    INSERT INTO customers (id, name, email, phone, password_hash)
    VALUES (?, ?, ?, ?, ?)
  `).run(id, name, email, phone, passwordHash);

  return { id, name, email, phone } satisfies CustomerRecord;
}

export async function listCustomerAddresses(customerId: string) {
  if (usesPostgres) {
    await ensurePostgresReady();
    const result = await postgresPool!.query(
      "SELECT * FROM addresses WHERE customer_id = $1 ORDER BY is_default DESC, created_at DESC",
      [customerId]
    );
    return result.rows;
  }

  return sqliteDb.prepare(`
    SELECT * FROM addresses WHERE customer_id = ? ORDER BY is_default DESC, created_at DESC
  `).all(customerId) as Record<string, any>[];
}

export async function createAddress(customerId: string, input: {
  label: string;
  full_name: string;
  phone: string;
  line1: string;
  line2?: string;
  city: string;
  state: string;
  pincode: string;
  country?: string;
  is_default?: boolean;
}) {
  const id = `addr-${randomUUID()}`;
  const address = {
    id,
    customer_id: customerId,
    label: input.label,
    full_name: input.full_name,
    phone: input.phone,
    line1: input.line1,
    line2: input.line2 ?? "",
    city: input.city,
    state: input.state,
    pincode: input.pincode,
    country: input.country ?? "India",
    is_default: input.is_default ? 1 : 0,
  };

  if (usesPostgres) {
    await ensurePostgresReady();
    await postgresPool!.query(
      `INSERT INTO addresses (id, customer_id, label, full_name, phone, line1, line2, city, state, pincode, country, is_default)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
      [
        address.id,
        address.customer_id,
        address.label,
        address.full_name,
        address.phone,
        address.line1,
        address.line2,
        address.city,
        address.state,
        address.pincode,
        address.country,
        address.is_default,
      ]
    );
    return address;
  }

  sqliteDb.prepare(`
    INSERT INTO addresses (id, customer_id, label, full_name, phone, line1, line2, city, state, pincode, country, is_default)
    VALUES (@id, @customer_id, @label, @full_name, @phone, @line1, @line2, @city, @state, @pincode, @country, @is_default)
  `).run(address);

  return address;
}

/**
 * Remembers the address a customer just ordered to, so checkout fills it in
 * next time. An address already in their book is reused rather than
 * duplicated. Either way it becomes their default (the most recently used).
 * At MAX_SAVED_ADDRESSES no new ones are added.
 */
export async function rememberCheckoutAddress(customerId: string, input: unknown): Promise<void> {
  const address = cleanCheckoutAddress(input);
  if (!address) return;

  const existing = (await listCustomerAddresses(customerId)) as Array<Partial<AddressFields> & { id: string; is_default: number }>;
  let defaultId = existing.find((saved) => isSameAddress(saved, address))?.id;
  if (!defaultId) {
    if (existing.length >= MAX_SAVED_ADDRESSES) return;
    const created = await createAddress(customerId, {
      ...address,
      label: existing.length === 0 ? "Home" : "Other",
      is_default: existing.length === 0,
    });
    defaultId = created.id;
  }
  if (existing.length === 0) return;

  const sql = "UPDATE addresses SET is_default = CASE WHEN id = $1 THEN 1 ELSE 0 END WHERE customer_id = $2";
  if (usesPostgres) {
    await ensurePostgresReady();
    await postgresPool!.query(sql, [defaultId, customerId]);
  } else {
    sqliteDb.prepare(sql.replace(/\$\d+/g, "?")).run(defaultId, customerId);
  }
}

export async function listCustomerOrders(customerId: string) {
  if (usesPostgres) {
    await ensurePostgresReady();
    const result = await postgresPool!.query(
      "SELECT * FROM orders WHERE customer_id = $1 ORDER BY created_at DESC",
      [customerId]
    );
    return result.rows.map((row) => ({
      ...row,
      items: parseJsonArray(row.items_json),
    }));
  }

  const rows = sqliteDb.prepare(`
    SELECT * FROM orders WHERE customer_id = ? ORDER BY created_at DESC
  `).all(customerId) as Record<string, any>[];

  return rows.map((row) => ({
    ...row,
    items: parseJsonArray(row.items_json),
  }));
}

export async function getCustomerOrderById(customerId: string, orderId: string) {
  if (usesPostgres) {
    await ensurePostgresReady();
    const result = await postgresPool!.query(
      "SELECT * FROM orders WHERE id = $1 AND customer_id = $2",
      [orderId, customerId]
    );
    if (!result.rows[0]) return null;
    const row = result.rows[0];
    return { ...row, items: parseJsonArray(row.items_json) };
  }

  const row = sqliteDb.prepare(`
    SELECT * FROM orders WHERE id = ? AND customer_id = ?
  `).get(orderId, customerId) as Record<string, any> | undefined;

  if (!row) return null;
  return { ...row, items: parseJsonArray(row.items_json) };
}

export async function getOrderByNumber(orderNumber: string) {
  if (usesPostgres) {
    await ensurePostgresReady();
    const result = await postgresPool!.query(
      "SELECT * FROM orders WHERE order_number = $1",
      [orderNumber]
    );
    if (!result.rows[0]) return null;
    const row = result.rows[0];
    return {
      ...row,
      items: parseJsonArray(row.items_json),
    };
  }

  const row = sqliteDb.prepare(`
    SELECT * FROM orders WHERE order_number = ?
  `).get(orderNumber) as Record<string, any> | undefined;

  if (!row) return null;
  return {
    ...row,
    items: parseJsonArray(row.items_json),
  };
}

export async function createOrder(customerId: string, input: {
  order_number: string;
  status: string;
  subtotal: number;
  shipping: number;
  discount: number;
  total: number;
  payment_status: string;
  payment_method: string;
  delivery_partner: string;
  tracking_id: string;
  estimated_delivery: string;
  items: Array<{ name: string; size: string; qty: number; price: number; productId?: string }>;
  address?: { id?: string; label?: string; full_name?: string; phone?: string; line1?: string; line2?: string; city?: string; state?: string; pincode?: string; country?: string };
  /** ISO time after which an unpaid online order is auto-cancelled. */
  payment_expires_at?: string | null;
  /** COD confirmation advance; zero for all existing online orders. */
  cod_advance_amount?: number;
  cod_advance_status?: string;
}) {
  const id = `ord-${randomBytes(8).toString("hex")}`;
  const order = {
    id,
    customer_id: customerId,
    order_number: input.order_number,
    status: input.status,
    sub_total: input.subtotal,
    shipping: input.shipping,
    discount: input.discount,
    total: input.total,
    payment_status: input.payment_status,
    payment_method: input.payment_method,
    delivery_partner: input.delivery_partner,
    tracking_id: input.tracking_id,
    estimated_delivery: input.estimated_delivery,
    items_json: JSON.stringify(input.items),
    address_json: input.address ? JSON.stringify(input.address) : JSON.stringify({}),
    payment_expires_at: input.payment_expires_at ?? null,
    cod_advance_amount: input.cod_advance_amount ?? 0,
    cod_advance_status: input.cod_advance_status ?? "Not Required",
  };

  if (usesPostgres) {
    await ensurePostgresReady();
    const client = await postgresPool!.connect();
    try {
      // Start transaction for atomicity (prevents race conditions)
      await client.query('BEGIN');
      // Bound how long any single statement in this checkout transaction may
      // run so a lock wait can't pin a pooled connection open indefinitely.
      await client.query(`SET LOCAL statement_timeout = ${PG_STATEMENT_TIMEOUT_MS}`);
      
      // Insert order
      await client.query(
        `INSERT INTO orders (id, customer_id, order_number, status, sub_total, shipping, discount, total, payment_status, payment_method, delivery_partner, tracking_id, estimated_delivery, items_json, address_json, payment_expires_at, cod_advance_amount, cod_advance_status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)`,
        [
          order.id,
          order.customer_id,
          order.order_number,
          order.status,
          order.sub_total,
          order.shipping,
          order.discount,
          order.total,
          order.payment_status,
          order.payment_method,
          order.delivery_partner,
          order.tracking_id,
          order.estimated_delivery,
          order.items_json,
          order.address_json,
          order.payment_expires_at,
          order.cod_advance_amount,
          order.cod_advance_status,
        ]
      );
      
      // Reduce stock for each item
      for (const item of input.items) {
        if (item.productId) {
          const checkResult = await client.query(
            `SELECT stock FROM products WHERE id = $1 FOR UPDATE`,
            [item.productId]
          );
          
          if (!checkResult.rows.length) {
            throw new Error(`Product ${item.productId} not found`);
          }
          
          const currentStock = checkResult.rows[0].stock;
          if (currentStock < item.qty) {
            throw new Error(`Insufficient stock for product ${item.productId}. Available: ${currentStock}, Requested: ${item.qty}`);
          }
          
          await client.query(
            `UPDATE products SET stock = stock - $1 WHERE id = $2`,
            [item.qty, item.productId]
          );
        }
      }
      
      await client.query('COMMIT');
      return { ...order, items: input.items };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  // SQLite transaction for stock reduction with locking
  const transaction = sqliteDb.transaction(() => {
    // Insert order
    sqliteDb.prepare(`
      INSERT INTO orders (
        id, customer_id, order_number, status, sub_total, shipping, discount, total, payment_status, payment_method,
        delivery_partner, tracking_id, estimated_delivery, items_json, address_json, payment_expires_at, cod_advance_amount, cod_advance_status
      ) VALUES (
        @id, @customer_id, @order_number, @status, @sub_total, @shipping, @discount, @total, @payment_status,
        @payment_method, @delivery_partner, @tracking_id, @estimated_delivery, @items_json, @address_json, @payment_expires_at, @cod_advance_amount, @cod_advance_status
      )
    `).run(order);
    
    // Reduce stock for each item
    for (const item of input.items) {
      if (item.productId) {
        const product = sqliteDb.prepare(`SELECT stock FROM products WHERE id = ?`).get(item.productId) as any;
        
        if (!product) {
          throw new Error(`Product ${item.productId} not found`);
        }
        
        if (product.stock < item.qty) {
          throw new Error(`Insufficient stock for product ${item.productId}. Available: ${product.stock}, Requested: ${item.qty}`);
        }
        
        sqliteDb.prepare(`UPDATE products SET stock = stock - ? WHERE id = ?`).run(item.qty, item.productId);
      }
    }
  });
  
  transaction();
  return { ...order, items: input.items };
}

/** Order status for online orders until the payment is confirmed. */
export const AWAITING_PAYMENT_STATUS = "Awaiting Payment";
const ONLINE_PAYMENT_METHOD = "Razorpay";

function stockItemsFromJson(itemsJson: unknown): Array<{ productId: string; qty: number }> {
  return parseJsonArray(itemsJson as string)
    .map((item: any) => ({ productId: String(item?.productId ?? ""), qty: Number(item?.qty) }))
    .filter((item) => item.productId && Number.isInteger(item.qty) && item.qty > 0);
}

/**
 * Cancel an unpaid online order and put its items back in stock. Only acts on
 * orders that are still unpaid, so it is safe to call concurrently with a
 * payment confirmation. Returns true if this call cancelled the order.
 */
export async function cancelUnpaidOrder(orderId: string): Promise<boolean> {
  const where = `id = ${usesPostgres ? "$1" : "?"} AND payment_method = '${ONLINE_PAYMENT_METHOD}'
    AND payment_status = 'Pending' AND status IN ('${AWAITING_PAYMENT_STATUS}', 'Confirmed')`;

  if (usesPostgres) {
    await ensurePostgresReady();
    const client = await postgresPool!.connect();
    try {
      await client.query("BEGIN");
      await client.query(`SET LOCAL statement_timeout = ${PG_STATEMENT_TIMEOUT_MS}`);
      const result = await client.query(
        `UPDATE orders SET status = 'Cancelled', payment_status = 'Failed' WHERE ${where} RETURNING items_json`,
        [orderId]
      );
      if (!result.rowCount) {
        await client.query("ROLLBACK");
        return false;
      }
      for (const item of stockItemsFromJson(result.rows[0].items_json)) {
        await client.query("UPDATE products SET stock = stock + $1 WHERE id = $2", [item.qty, item.productId]);
      }
      await client.query("COMMIT");
      return true;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  return sqliteDb.transaction(() => {
    const row = sqliteDb.prepare(`SELECT items_json FROM orders WHERE ${where}`).get(orderId) as { items_json: string } | undefined;
    if (!row) return false;
    sqliteDb.prepare(`UPDATE orders SET status = 'Cancelled', payment_status = 'Failed' WHERE ${where}`).run(orderId);
    for (const item of stockItemsFromJson(row.items_json)) {
      sqliteDb.prepare("UPDATE products SET stock = stock + ? WHERE id = ?").run(item.qty, item.productId);
    }
    return true;
  })();
}

/**
 * Unpaid online orders whose payment window has passed. Orders created before
 * payment_expires_at existed ("Confirmed" + Razorpay + Pending) expire
 * `windowMinutes` after creation.
 */
export async function listExpiredUnpaidOrderIds(now: Date, windowMinutes: number): Promise<string[]> {
  const nowIso = now.toISOString();
  const legacyCutoff = new Date(now.getTime() - windowMinutes * 60_000).toISOString();

  if (usesPostgres) {
    await ensurePostgresReady();
    const result = await postgresPool!.query(
      `SELECT id FROM orders
       WHERE payment_method = '${ONLINE_PAYMENT_METHOD}' AND payment_status = 'Pending'
         AND ((status = '${AWAITING_PAYMENT_STATUS}' AND payment_expires_at IS NOT NULL AND payment_expires_at < $1)
           OR (status IN ('${AWAITING_PAYMENT_STATUS}', 'Confirmed') AND payment_expires_at IS NULL AND created_at < $2::timestamptz))
       LIMIT 200`,
      [nowIso, legacyCutoff]
    );
    return result.rows.map((row) => row.id as string);
  }

  const rows = sqliteDb.prepare(
    `SELECT id FROM orders
     WHERE payment_method = '${ONLINE_PAYMENT_METHOD}' AND payment_status = 'Pending'
       AND ((status = '${AWAITING_PAYMENT_STATUS}' AND payment_expires_at IS NOT NULL AND payment_expires_at < ?)
         OR (status IN ('${AWAITING_PAYMENT_STATUS}', 'Confirmed') AND payment_expires_at IS NULL AND datetime(created_at) < datetime(?)))
     LIMIT 200`
  ).all(nowIso, legacyCutoff) as Array<{ id: string }>;
  return rows.map((row) => row.id);
}

/** A customer's online orders that are still waiting for payment. */
export async function listAwaitingPaymentOrderIds(customerId: string): Promise<string[]> {
  if (usesPostgres) {
    await ensurePostgresReady();
    const result = await postgresPool!.query(
      `SELECT id FROM orders WHERE customer_id = $1 AND status = '${AWAITING_PAYMENT_STATUS}' AND payment_status = 'Pending'`,
      [customerId]
    );
    return result.rows.map((row) => row.id as string);
  }
  const rows = sqliteDb.prepare(
    `SELECT id FROM orders WHERE customer_id = ? AND status = '${AWAITING_PAYMENT_STATUS}' AND payment_status = 'Pending'`
  ).all(customerId) as Array<{ id: string }>;
  return rows.map((row) => row.id);
}

/**
 * Result of recording a successful online payment:
 * - paid: order confirmed now
 * - late_paid: order had been auto-cancelled, stock was re-reserved and it's confirmed
 * - refund_due: order had been auto-cancelled and the items are gone; money must be refunded
 * - already_processed: this payment was recorded before (idempotent no-op)
 * - not_found: no such order
 */
export type PaymentRecordOutcome = "paid" | "late_paid" | "refund_due" | "already_processed" | "not_found";

/**
 * A payment can only count once. Without this, re-sending a valid receipt
 * after the owner refunds an order would mark it paid again.
 */
function isPaymentAlreadyHandled(
  order: { payment_status: string; razorpay_payment_id?: string | null },
  razorpayPaymentId: string
): boolean {
  return ["Paid", "Refund Due", "Refunded"].includes(order.payment_status) || order.razorpay_payment_id === razorpayPaymentId;
}

/**
 * Atomically record a verified payment. Exactly one concurrent caller gets a
 * "paid"/"late_paid"/"refund_due" outcome, so notifications are sent once.
 */
export async function recordOrderPayment(
  orderId: string,
  payment: { razorpayOrderId: string; razorpayPaymentId: string }
): Promise<PaymentRecordOutcome> {
  const verifiedAt = new Date().toISOString();

  if (usesPostgres) {
    await ensurePostgresReady();
    const client = await postgresPool!.connect();
    try {
      await client.query("BEGIN");
      await client.query(`SET LOCAL statement_timeout = ${PG_STATEMENT_TIMEOUT_MS}`);
      const found = await client.query(
        "SELECT status, payment_status, items_json, razorpay_payment_id FROM orders WHERE id = $1 FOR UPDATE",
        [orderId]
      );
      const order = found.rows[0];
      if (!order) {
        await client.query("ROLLBACK");
        return "not_found";
      }
      if (isPaymentAlreadyHandled(order, payment.razorpayPaymentId)) {
        await client.query("ROLLBACK");
        return "already_processed";
      }

      let outcome: PaymentRecordOutcome = "paid";
      let newStatus = order.status === AWAITING_PAYMENT_STATUS ? "Confirmed" : order.status;
      let newPaymentStatus = "Paid";

      if (order.status === "Cancelled") {
        const items = stockItemsFromJson(order.items_json);
        let available = true;
        for (const item of items) {
          const stock = await client.query("SELECT stock FROM products WHERE id = $1 FOR UPDATE", [item.productId]);
          if (!stock.rows[0] || Number(stock.rows[0].stock) < item.qty) available = false;
        }
        if (available) {
          for (const item of items) {
            await client.query("UPDATE products SET stock = stock - $1 WHERE id = $2", [item.qty, item.productId]);
          }
          outcome = "late_paid";
          newStatus = "Confirmed";
        } else {
          outcome = "refund_due";
          newStatus = "Cancelled";
          newPaymentStatus = "Refund Due";
        }
      }

      await client.query(
        `UPDATE orders SET status = $1, payment_status = $2, razorpay_order_id = $3, razorpay_payment_id = $4,
           payment_verified_at = $5 WHERE id = $6`,
        [newStatus, newPaymentStatus, payment.razorpayOrderId, payment.razorpayPaymentId, verifiedAt, orderId]
      );
      await client.query("COMMIT");
      return outcome;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  return sqliteDb.transaction((): PaymentRecordOutcome => {
    const order = sqliteDb
      .prepare("SELECT status, payment_status, items_json, razorpay_payment_id FROM orders WHERE id = ?")
      .get(orderId) as { status: string; payment_status: string; items_json: string; razorpay_payment_id: string | null } | undefined;
    if (!order) return "not_found";
    if (isPaymentAlreadyHandled(order, payment.razorpayPaymentId)) return "already_processed";

    let outcome: PaymentRecordOutcome = "paid";
    let newStatus = order.status === AWAITING_PAYMENT_STATUS ? "Confirmed" : order.status;
    let newPaymentStatus = "Paid";

    if (order.status === "Cancelled") {
      const items = stockItemsFromJson(order.items_json);
      const available = items.every((item) => {
        const product = sqliteDb.prepare("SELECT stock FROM products WHERE id = ?").get(item.productId) as { stock: number } | undefined;
        return Boolean(product) && Number(product!.stock) >= item.qty;
      });
      if (available) {
        for (const item of items) {
          sqliteDb.prepare("UPDATE products SET stock = stock - ? WHERE id = ?").run(item.qty, item.productId);
        }
        outcome = "late_paid";
        newStatus = "Confirmed";
      } else {
        outcome = "refund_due";
        newStatus = "Cancelled";
        newPaymentStatus = "Refund Due";
      }
    }

    sqliteDb.prepare(
      `UPDATE orders SET status = ?, payment_status = ?, razorpay_order_id = ?, razorpay_payment_id = ?,
         payment_verified_at = ? WHERE id = ?`
    ).run(newStatus, newPaymentStatus, payment.razorpayOrderId, payment.razorpayPaymentId, verifiedAt, orderId);
    return outcome;
  })();
}

/** Find an order by the Razorpay order id stored when payment was started. */
export async function getOrderByRazorpayOrderId(razorpayOrderId: string) {
  if (usesPostgres) {
    await ensurePostgresReady();
    const result = await postgresPool!.query("SELECT * FROM orders WHERE razorpay_order_id = $1", [razorpayOrderId]);
    return result.rows[0] ?? null;
  }
  return (sqliteDb.prepare("SELECT * FROM orders WHERE razorpay_order_id = ?").get(razorpayOrderId) as Record<string, any> | undefined) ?? null;
}

export async function listFaqs() {
  if (usesPostgres) {
    await ensurePostgresReady();
    const result = await postgresPool!.query("SELECT * FROM faq_items ORDER BY created_at DESC");
    return result.rows;
  }

  return sqliteDb.prepare(`SELECT * FROM faq_items ORDER BY created_at DESC`).all() as Record<string, any>[];
}

export async function getCustomerSessionToken(token: string) {
  return readSession(token, "customer");
}

export async function storeUserSessionToken(token: string, email: string) {
  await persistSession(token, email, "customer");
}

export async function validateUserSessionToken(token: string): Promise<CustomerRecord | null> {
  const email = await readSession(token, "customer");
  if (!email) return null;
  return getCustomerByEmail(email);
}

export async function getAdminStats(): Promise<{ revenue: number; orders: number; customers: number }> {
  // Only real orders count: online orders still awaiting payment, and ones
  // auto-cancelled because payment never arrived, are excluded. Revenue also
  // excludes cancelled, refunded and refund-due orders, and COD orders until
  // their advance is verified and they are confirmed.
  const ordersSql = `SELECT
      COUNT(*) AS orders,
      COALESCE(SUM(CASE WHEN status IN ('Cancelled', 'Awaiting COD Advance') OR payment_status IN ('Refunded', 'Refund Due') THEN 0 ELSE total END), 0) AS revenue
    FROM orders
    WHERE status <> '${AWAITING_PAYMENT_STATUS}' AND payment_status <> 'Failed'`;
  const customersSql = "SELECT COUNT(*) AS customers FROM customers";

  if (usesPostgres) {
    await ensurePostgresReady();
    const [orderResult, customerResult] = await Promise.all([
      postgresPool!.query(ordersSql),
      postgresPool!.query(customersSql),
    ]);
    return {
      revenue: Number(orderResult.rows[0]?.revenue ?? 0),
      orders: Number(orderResult.rows[0]?.orders ?? 0),
      customers: Number(customerResult.rows[0]?.customers ?? 0),
    };
  }

  const orderRow = sqliteDb.prepare(ordersSql).get() as { orders: number; revenue: number };
  const customerRow = sqliteDb.prepare(customersSql).get() as { customers: number };
  return {
    revenue: Number(orderRow.revenue),
    orders: Number(orderRow.orders),
    customers: Number(customerRow.customers),
  };
}

export async function listRecentAdminOrders() {
  if (usesPostgres) {
    await ensurePostgresReady();
    const result = await postgresPool!.query(
      `SELECT o.id, o.order_number, o.status, o.total, o.payment_status, o.payment_method, o.cod_advance_amount, o.cod_advance_status, o.cod_advance_utr, o.cod_advance_verified_at, o.created_at, c.name AS customer_name
       FROM orders o
       JOIN customers c ON c.id = o.customer_id
       ORDER BY o.created_at DESC
       LIMIT 5`
    );
    return result.rows.map((row) => ({ ...row, total: Number(row.total) }));
  }

  const rows = sqliteDb.prepare(`
    SELECT o.id, o.order_number, o.status, o.total, o.payment_status, o.payment_method, o.cod_advance_amount, o.cod_advance_status, o.cod_advance_utr, o.cod_advance_verified_at, o.created_at, c.name AS customer_name
    FROM orders o
    JOIN customers c ON c.id = o.customer_id
    ORDER BY o.created_at DESC
    LIMIT 5
  `).all() as Array<{ id: string; order_number: string; status: string; total: number; payment_status: string; payment_method: string; created_at: string; customer_name: string }>;

  return rows.map((row) => ({ ...row, total: Number(row.total) }));
}

/** Mark the COD advance as received only after the owner has checked the actual UPI credit. */
export async function markCodAdvanceReceived(orderId: string, utr: string): Promise<boolean> {
  const verifiedAt = new Date().toISOString();
  const cleanUtr = utr.trim().slice(0, 80);
  if (!cleanUtr) return false;

  if (usesPostgres) {
    await ensurePostgresReady();
    const result = await postgresPool!.query(
      `UPDATE orders
       SET cod_advance_status = 'Received', cod_advance_utr = $1, cod_advance_verified_at = $2,
           payment_status = 'Partially Paid', status = 'Confirmed'
       WHERE id = $3 AND payment_method = 'Cash on Delivery'
         AND cod_advance_status = 'Pending' AND status = 'Awaiting COD Advance'`,
      [cleanUtr, verifiedAt, orderId]
    );
    return Boolean(result.rowCount);
  }

  const result = sqliteDb.prepare(
    `UPDATE orders
     SET cod_advance_status = 'Received', cod_advance_utr = ?, cod_advance_verified_at = ?,
         payment_status = 'Partially Paid', status = 'Confirmed'
     WHERE id = ? AND payment_method = 'Cash on Delivery'
       AND cod_advance_status = 'Pending' AND status = 'Awaiting COD Advance'`
  ).run(cleanUtr, verifiedAt, orderId);
  return result.changes > 0;
}

const PENDING_COD_WHERE = "payment_method = 'Cash on Delivery' AND status = 'Awaiting COD Advance'";

export async function countPendingCodOrders(customerId: string): Promise<number> {
  if (usesPostgres) {
    await ensurePostgresReady();
    const result = await postgresPool!.query(`SELECT COUNT(*) AS count FROM orders WHERE customer_id = $1 AND ${PENDING_COD_WHERE}`, [customerId]);
    return Number(result.rows[0]?.count ?? 0);
  }
  const row = sqliteDb.prepare(`SELECT COUNT(*) AS count FROM orders WHERE customer_id = ? AND ${PENDING_COD_WHERE}`).get(customerId) as { count: number };
  return Number(row.count);
}

/** True if this UPI reference already confirmed an order, so one payment can't confirm two. */
export async function isCodReferenceUsed(reference: string): Promise<boolean> {
  const clean = reference.trim().slice(0, 80).toUpperCase();
  if (usesPostgres) {
    await ensurePostgresReady();
    const result = await postgresPool!.query("SELECT 1 FROM orders WHERE UPPER(cod_advance_utr) = $1 LIMIT 1", [clean]);
    return result.rows.length > 0;
  }
  return Boolean(sqliteDb.prepare("SELECT 1 FROM orders WHERE UPPER(cod_advance_utr) = ? LIMIT 1").get(clean));
}

/** COD orders still waiting for their advance, oldest first, with what to ship and where. */
export async function listPendingCodOrders(): Promise<Array<Record<string, any>>> {
  const sql = `SELECT o.*, c.name AS customer_name, c.email AS customer_email, c.phone AS customer_phone
    FROM orders o
    JOIN customers c ON c.id = o.customer_id
    WHERE o.payment_method = 'Cash on Delivery' AND o.status = 'Awaiting COD Advance'
    ORDER BY o.created_at ASC
    LIMIT 200`;

  let rows: Record<string, any>[];
  if (usesPostgres) {
    await ensurePostgresReady();
    rows = (await postgresPool!.query(sql)).rows;
  } else {
    rows = sqliteDb.prepare(sql).all() as Record<string, any>[];
  }

  return rows.map((row) => ({
    ...row,
    items: parseJsonArray(row.items_json),
    address: textFieldsOnly(parseJsonObject(row.address_json)),
  }));
}

/**
 * The owner cancels a COD order whose advance never arrived, returning its
 * stock. Only acts on orders still waiting for the advance.
 */
export async function cancelPendingCodOrder(orderId: string): Promise<boolean> {
  const cancelled = "status = 'Cancelled', payment_status = 'Failed', cod_advance_status = 'Not Received'";

  if (usesPostgres) {
    await ensurePostgresReady();
    const client = await postgresPool!.connect();
    try {
      await client.query("BEGIN");
      await client.query(`SET LOCAL statement_timeout = ${PG_STATEMENT_TIMEOUT_MS}`);
      const result = await client.query(
        `UPDATE orders SET ${cancelled} WHERE id = $1 AND ${PENDING_COD_WHERE} RETURNING items_json`,
        [orderId]
      );
      if (!result.rowCount) {
        await client.query("ROLLBACK");
        return false;
      }
      for (const item of stockItemsFromJson(result.rows[0].items_json)) {
        await client.query("UPDATE products SET stock = stock + $1 WHERE id = $2", [item.qty, item.productId]);
      }
      await client.query("COMMIT");
      return true;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  return sqliteDb.transaction(() => {
    const row = sqliteDb.prepare(`SELECT items_json FROM orders WHERE id = ? AND ${PENDING_COD_WHERE}`).get(orderId) as { items_json: string } | undefined;
    if (!row) return false;
    sqliteDb.prepare(`UPDATE orders SET ${cancelled} WHERE id = ? AND ${PENDING_COD_WHERE}`).run(orderId);
    for (const item of stockItemsFromJson(row.items_json)) {
      sqliteDb.prepare("UPDATE products SET stock = stock + ? WHERE id = ?").run(item.qty, item.productId);
    }
    return true;
  })();
}

export const ADMIN_ORDER_LIST_LIMIT = 500;

/** Orders for the owner's Orders tab, newest first, with the customer, items and shipping address. */
export async function listAllAdminOrders(): Promise<Array<Record<string, any>>> {
  const sql = `SELECT o.id, o.order_number, o.customer_id, o.status, o.total, o.payment_status, o.payment_method,
      o.cod_advance_utr, o.items_json, o.address_json, o.created_at,
      c.name AS customer_name, c.email AS customer_email, c.phone AS customer_phone
    FROM orders o
    JOIN customers c ON c.id = o.customer_id
    ORDER BY o.created_at DESC
    LIMIT ${ADMIN_ORDER_LIST_LIMIT}`;

  let rows: Record<string, any>[];
  if (usesPostgres) {
    await ensurePostgresReady();
    rows = (await postgresPool!.query(sql)).rows;
  } else {
    rows = sqliteDb.prepare(sql).all() as Record<string, any>[];
  }

  return rows.map(({ items_json, address_json, ...row }) => ({
    ...row,
    total: Number(row.total),
    items: parseJsonArray(items_json),
    address: textFieldsOnly(parseJsonObject(address_json)),
  }));
}

export async function listAdminCustomers() {
  if (usesPostgres) {
    await ensurePostgresReady();
    const customersResult = await postgresPool!.query(
      `SELECT c.id, c.email, c.name, c.phone, c.created_at,
              (SELECT COUNT(*) FROM orders o WHERE o.customer_id = c.id) AS "totalOrders"
       FROM customers c
       ORDER BY c.created_at DESC
       LIMIT 500`
    );
    const subscribersResult = await postgresPool!.query(
      `SELECT email, subscribed_at FROM subscribers WHERE status = 'active' ORDER BY subscribed_at DESC LIMIT 500`
    );
    return {
      customers: customersResult.rows.map((c) => ({ ...c, totalOrders: Number(c.totalOrders) })),
      subscribers: subscribersResult.rows,
    };
  }

  const customers = sqliteDb.prepare(`
    SELECT c.id, c.email, c.name, c.phone, c.created_at,
           COUNT(o.id) AS totalOrders
    FROM customers c
    LEFT JOIN orders o ON o.customer_id = c.id
    GROUP BY c.id, c.email, c.name, c.phone, c.created_at
    ORDER BY c.created_at DESC
    LIMIT 500
  `).all() as Array<Record<string, any>>;
  const subscribers = sqliteDb.prepare(`
    SELECT email, subscribed_at FROM subscribers WHERE status = 'active' ORDER BY subscribed_at DESC LIMIT 500
  `).all() as Array<Record<string, any>>;

  return {
    customers: customers.map((c) => ({ ...c, totalOrders: Number(c.totalOrders) })),
    subscribers,
  };
}

export async function updateAdminOrder(
  orderId: string,
  updates: { status?: string; paymentStatus?: string }
): Promise<boolean> {
  const sets: string[] = [];
  const values: any[] = [];

  if (usesPostgres) {
    await ensurePostgresReady();
    const exists = await postgresPool!.query("SELECT id FROM orders WHERE id = $1", [orderId]);
    if (!exists.rows[0]) return false;
    let i = 1;
    if (updates.status) { sets.push(`status = $${i++}`); values.push(updates.status); }
    if (updates.paymentStatus) { sets.push(`payment_status = $${i++}`); values.push(updates.paymentStatus); }
    if (sets.length === 0) return false;
    values.push(orderId);
    await postgresPool!.query(`UPDATE orders SET ${sets.join(", ")} WHERE id = $${i}`, values);
    return true;
  }

  const exists = sqliteDb.prepare("SELECT id FROM orders WHERE id = ?").get(orderId);
  if (!exists) return false;
  if (updates.status) { sets.push("status = ?"); values.push(updates.status); }
  if (updates.paymentStatus) { sets.push("payment_status = ?"); values.push(updates.paymentStatus); }
  if (sets.length === 0) return false;
  values.push(orderId);
  sqliteDb.prepare(`UPDATE orders SET ${sets.join(", ")} WHERE id = ?`).run(...values);
  return true;
}

export async function getAdminProductById(id: string) {
  const parse = (v: any) => {
    if (Array.isArray(v)) return v;
    if (typeof v === "string") { try { return JSON.parse(v || "[]"); } catch { return []; } }
    return [];
  };
  if (usesPostgres) {
    await ensurePostgresReady();
    const result = await postgresPool!.query("SELECT * FROM products WHERE id = $1", [id]);
    const row = result.rows[0];
    if (!row) return null;
    return { ...row, images: parse(row.images), colors: parse(row.colors) };
  }
  const row = sqliteDb.prepare("SELECT * FROM products WHERE id = ?").get(id) as Record<string, any> | undefined;
  if (!row) return null;
  return { ...row, images: parse(row.images), colors: parse(row.colors) };
}

export async function updateProductById(
  id: string,
  input: {
    name: string;
    category?: string;
    price: number;
    stock?: number;
    fabric?: string;
    description?: string;
    images?: string[];
    colors?: Array<{ name: string; hex: string }>;
    stitchType?: string;
  }
): Promise<boolean> {
  if (usesPostgres) {
    await ensurePostgresReady();
    const exists = await postgresPool!.query("SELECT id FROM products WHERE id = $1", [id]);
    if (!exists.rows[0]) return false;
    await postgresPool!.query(
      `UPDATE products SET name = $1, category = $2, price = $3, stock = $4, fabric = $5,
        description = $6, images = $7, colors = $8, stitch_type = $9, updated_at = NOW()
       WHERE id = $10`,
      [
        input.name,
        input.category || "Other",
        Number(input.price),
        Number(input.stock) || 0,
        input.fabric || "Cotton",
        input.description || "",
        JSON.stringify(input.images || []),
        JSON.stringify(input.colors || []),
        input.stitchType || "",
        id,
      ]
    );
    return true;
  }

  const exists = sqliteDb.prepare("SELECT id FROM products WHERE id = ?").get(id);
  if (!exists) return false;
  sqliteDb.prepare(`
    UPDATE products SET name = ?, category = ?, price = ?, stock = ?, fabric = ?,
      description = ?, images = ?, colors = ?, stitch_type = ?, updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `).run(
    input.name,
    input.category || "Other",
    Number(input.price),
    Number(input.stock) || 0,
    input.fabric || "Cotton",
    input.description || "",
    JSON.stringify(input.images || []),
    JSON.stringify(input.colors || []),
    input.stitchType || "",
    id
  );
  return true;
}

export async function getNotificationRecipients(): Promise<Array<{ email: string; name?: string }>> {
  let customers: Array<{ email: string; name?: string }> = [];
  let subscribers: Array<{ email: string; name?: string }> = [];

  if (usesPostgres) {
    await ensurePostgresReady();
    customers = (await postgresPool!.query("SELECT email, name FROM customers")).rows;
    subscribers = (await postgresPool!.query("SELECT email, name FROM subscribers WHERE status = 'active'")).rows;
  } else {
    customers = sqliteDb.prepare("SELECT email, name FROM customers").all() as Array<{ email: string; name?: string }>;
    subscribers = sqliteDb.prepare("SELECT email, name FROM subscribers WHERE status = 'active'").all() as Array<{ email: string; name?: string }>;
  }

  const emailMap = new Map<string, { email: string; name?: string }>();
  customers.forEach((c) => emailMap.set(c.email.toLowerCase(), c));
  subscribers.forEach((s) => emailMap.set(s.email.toLowerCase(), s));
  return Array.from(emailMap.values());
}

/**
 * Subscribe an email to the newsletter. Works on both SQLite and Postgres and
 * is idempotent: re-subscribing an existing active email reports "already".
 */
export async function addSubscriber(
  email: string,
  name?: string | null
): Promise<"subscribed" | "already"> {
  const normalized = email.trim().toLowerCase();
  const id = randomBytes(12).toString("hex");

  if (usesPostgres) {
    await ensurePostgresReady();
    const result = await postgresPool!.query(
      `INSERT INTO subscribers (id, email, name, status)
       VALUES ($1, $2, $3, 'active')
       ON CONFLICT (email) DO UPDATE
         SET status = 'active',
             name = COALESCE(EXCLUDED.name, subscribers.name)
       RETURNING (xmax = 0) AS inserted`,
      [id, normalized, name || null]
    );
    return result.rows[0]?.inserted ? "subscribed" : "already";
  }

  const existing = sqliteDb
    .prepare("SELECT status FROM subscribers WHERE email = ?")
    .get(normalized) as { status: string } | undefined;
  if (existing) {
    if (existing.status !== "active") {
      sqliteDb.prepare("UPDATE subscribers SET status = 'active' WHERE email = ?").run(normalized);
      return "subscribed";
    }
    return "already";
  }
  sqliteDb
    .prepare("INSERT INTO subscribers (id, email, name, status) VALUES (?, ?, ?, 'active')")
    .run(id, normalized, name || null);
  return "subscribed";
}


export async function getOrderById(orderId: string) {
  if (usesPostgres) {
    await ensurePostgresReady();
    const result = await postgresPool!.query(
      `SELECT * FROM orders WHERE id = $1`,
      [orderId]
    );
    if (!result.rows.length) return null;
    const row = result.rows[0];
    return {
      ...row,
      subtotal: Number(row.sub_total),
      shipping: Number(row.shipping),
      discount: Number(row.discount),
      total: Number(row.total),
      items: row.items_json ? JSON.parse(row.items_json) : [],
      shipping_address: row.address_json ? JSON.parse(row.address_json) : {},
    };
  }

  const row = sqliteDb
    .prepare(`SELECT * FROM orders WHERE id = ?`)
    .get(orderId) as Record<string, any> | undefined;

  if (!row) return null;

  return {
    ...row,
    subtotal: row.sub_total,
    shipping: row.shipping,
    discount: row.discount,
    total: row.total,
    items: row.items_json ? JSON.parse(row.items_json) : [],
    shipping_address: row.address_json ? JSON.parse(row.address_json) : {},
  };
}

export async function updateOrder(
  orderId: string,
  updates: {
    payment_status?: string;
    razorpay_order_id?: string;
    razorpay_payment_id?: string;
    payment_verified_at?: string;
    status?: string;
  }
) {
  if (usesPostgres) {
    await ensurePostgresReady();

    const setClauses: string[] = [];
    const values: any[] = [];
    let paramCount = 1;

    if (updates.payment_status !== undefined) {
      setClauses.push(`payment_status = $${paramCount++}`);
      values.push(updates.payment_status);
    }
    if (updates.status !== undefined) {
      setClauses.push(`status = $${paramCount++}`);
      values.push(updates.status);
    }
    if (updates.razorpay_order_id !== undefined) {
      setClauses.push(`razorpay_order_id = $${paramCount++}`);
      values.push(updates.razorpay_order_id);
    }
    if (updates.razorpay_payment_id !== undefined) {
      setClauses.push(`razorpay_payment_id = $${paramCount++}`);
      values.push(updates.razorpay_payment_id);
    }
    if (updates.payment_verified_at !== undefined) {
      setClauses.push(`payment_verified_at = $${paramCount++}`);
      values.push(updates.payment_verified_at);
    }

    if (setClauses.length === 0) return;

    values.push(orderId);
    const query = `UPDATE orders SET ${setClauses.join(", ")} WHERE id = $${paramCount}`;

    await postgresPool!.query(query, values);
  } else {
    const updateObj: Record<string, any> = {};

    if (updates.payment_status !== undefined) updateObj.payment_status = updates.payment_status;
    if (updates.status !== undefined) updateObj.status = updates.status;
    if (updates.razorpay_order_id !== undefined) updateObj.razorpay_order_id = updates.razorpay_order_id;
    if (updates.razorpay_payment_id !== undefined) updateObj.razorpay_payment_id = updates.razorpay_payment_id;
    if (updates.payment_verified_at !== undefined) updateObj.payment_verified_at = updates.payment_verified_at;

    const setClauses = Object.keys(updateObj).map((key) => `${key} = ?`);
    const values = Object.values(updateObj);

    if (setClauses.length === 0) return;

    sqliteDb.prepare(`UPDATE orders SET ${setClauses.join(", ")} WHERE id = ?`).run(...values, orderId);
  }
}

// ---------------------------------------------------------------------------
// Customer reviews. Reviews from buyers go live at once ("approved"); the owner
// can only remove one for a stated reason ("removed", restorable) and reply in
// public. Photos are base64 data URLs served by /api/reviews/[id]/photos/[index].
// ---------------------------------------------------------------------------

export type ReviewStatus = "approved" | "removed";

export type ReviewRecord = {
  id: string;
  customerName: string;
  productId: string | null;
  productName: string | null;
  rating: number;
  title: string;
  body: string;
  photoCount: number;
  verifiedBuyer: boolean;
  status: ReviewStatus;
  removedReason: string | null;
  reply: string | null;
  replyAt: string | null;
  createdAt: string;
};

const REVIEW_LIST_COLUMNS =
  "id, customer_name, product_id, product_name, rating, title, body, photo_count, verified_buyer, status, removed_reason, reply, reply_at, created_at";

const toIsoString = (value: unknown) => (value instanceof Date ? value.toISOString() : String(value));

function toReviewRecord(row: Record<string, any>): ReviewRecord {
  return {
    id: String(row.id),
    customerName: String(row.customer_name),
    productId: row.product_id ? String(row.product_id) : null,
    productName: row.product_name ? String(row.product_name) : null,
    rating: Number(row.rating),
    title: String(row.title),
    body: String(row.body),
    photoCount: Number(row.photo_count) || 0,
    verifiedBuyer: Boolean(row.verified_buyer),
    status: row.status === "removed" ? "removed" : "approved",
    removedReason: row.removed_reason ? String(row.removed_reason) : null,
    reply: row.reply ? String(row.reply) : null,
    replyAt: row.reply_at ? toIsoString(row.reply_at) : null,
    createdAt: toIsoString(row.created_at),
  };
}

/** Orders that don't count as a real purchase for reviews: unpaid, unconfirmed COD, cancelled. */
const NON_PURCHASE_STATUSES = [AWAITING_PAYMENT_STATUS, "Awaiting COD Advance", "Cancelled"];

/** Whether the customer has a real order, and which products they bought. */
export async function getCustomerPurchases(customerId: string): Promise<{ hasOrder: boolean; productIds: string[] }> {
  let rows: Array<Record<string, any>>;
  if (usesPostgres) {
    await ensurePostgresReady();
    const result = await postgresPool!.query(
      "SELECT items_json FROM orders WHERE customer_id = $1 AND status <> ALL($2::text[]) AND payment_status <> 'Failed'",
      [customerId, NON_PURCHASE_STATUSES]
    );
    rows = result.rows;
  } else {
    rows = sqliteDb
      .prepare(
        `SELECT items_json FROM orders WHERE customer_id = ? AND status NOT IN (${NON_PURCHASE_STATUSES.map(() => "?").join(", ")}) AND payment_status <> 'Failed'`
      )
      .all(customerId, ...NON_PURCHASE_STATUSES) as Array<Record<string, any>>;
  }
  const productIds = new Set<string>();
  for (const row of rows) {
    for (const item of parseJsonArray(row.items_json)) {
      if (item && typeof item.productId === "string") productIds.add(item.productId);
    }
  }
  return { hasOrder: rows.length > 0, productIds: [...productIds] };
}

/** True if this customer already has a live review of this product (or, with no product, of the boutique). */
export async function hasExistingReview(customerId: string, productId: string | null): Promise<boolean> {
  const sql = productId
    ? "SELECT 1 FROM reviews WHERE customer_id = $1 AND product_id = $2 AND status <> 'removed' LIMIT 1"
    : "SELECT 1 FROM reviews WHERE customer_id = $1 AND product_id IS NULL AND status <> 'removed' LIMIT 1";
  const params = productId ? [customerId, productId] : [customerId];
  if (usesPostgres) {
    await ensurePostgresReady();
    return (await postgresPool!.query(sql, params)).rows.length > 0;
  }
  return Boolean(sqliteDb.prepare(sql.replace(/\$\d+/g, "?")).get(...params));
}

export async function createReview(input: {
  customerId: string;
  customerName: string;
  productId: string | null;
  productName: string | null;
  rating: number;
  title: string;
  body: string;
  photos: string[];
  verifiedBuyer: boolean;
}): Promise<string | null> {
  const id = `rev-${randomBytes(8).toString("hex")}`;
  const values = [
    id,
    input.customerId,
    input.customerName,
    input.productId,
    input.productName,
    input.rating,
    input.title,
    input.body,
    JSON.stringify(input.photos),
    input.photos.length,
  ];
  try {
    if (usesPostgres) {
      await ensurePostgresReady();
      await postgresPool!.query(
        `INSERT INTO reviews (id, customer_id, customer_name, product_id, product_name, rating, title, body, photos_json, photo_count, verified_buyer, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'approved')`,
        [...values, input.verifiedBuyer]
      );
    } else {
      sqliteDb
        .prepare(
          `INSERT INTO reviews (id, customer_id, customer_name, product_id, product_name, rating, title, body, photos_json, photo_count, verified_buyer, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'approved')`
        )
        .run(...values, input.verifiedBuyer ? 1 : 0);
    }
  } catch (error) {
    // Lost a race with another post of the same review (idx_reviews_one_live).
    if (isUniqueViolation(error)) return null;
    throw error;
  }
  return id;
}

/** Reviews newest first. `productId` filters to one product; `status` defaults to approved only. */
export async function listReviews(options: { status?: ReviewStatus; productId?: string; limit?: number } = {}): Promise<ReviewRecord[]> {
  const status = options.status ?? "approved";
  const limit = Math.min(Math.max(Math.trunc(options.limit ?? 50), 1), 200);
  const where = ["status = $1"];
  const params: unknown[] = [status];
  if (options.productId) {
    params.push(options.productId);
    where.push(`product_id = $${params.length}`);
  }
  params.push(limit);
  const sql = `SELECT ${REVIEW_LIST_COLUMNS} FROM reviews WHERE ${where.join(" AND ")} ORDER BY created_at DESC LIMIT $${params.length}`;
  if (usesPostgres) {
    await ensurePostgresReady();
    return (await postgresPool!.query(sql, params)).rows.map(toReviewRecord);
  }
  return (sqliteDb.prepare(sql.replace(/\$\d+/g, "?")).all(...params) as Array<Record<string, any>>).map(toReviewRecord);
}

/** Count and average rating of approved reviews, optionally for one product. */
export async function getReviewSummary(productId?: string): Promise<{ count: number; average: number }> {
  const sql = productId
    ? "SELECT COUNT(*) AS count, AVG(rating) AS average FROM reviews WHERE status = 'approved' AND product_id = $1"
    : "SELECT COUNT(*) AS count, AVG(rating) AS average FROM reviews WHERE status = 'approved'";
  const params = productId ? [productId] : [];
  let row: Record<string, any> | undefined;
  if (usesPostgres) {
    await ensurePostgresReady();
    row = (await postgresPool!.query(sql, params)).rows[0];
  } else {
    row = sqliteDb.prepare(sql.replace(/\$\d+/g, "?")).get(...params) as Record<string, any> | undefined;
  }
  const count = Number(row?.count ?? 0);
  return { count, average: count ? Math.round(Number(row?.average) * 10) / 10 : 0 };
}

/**
 * One stored photo of a review, with the review's status (photos of removed reviews are owner-only).
 * Only that one array element is read, not every photo of the review.
 */
export async function getReviewPhoto(id: string, index: number): Promise<{ photo: string; status: ReviewStatus } | null> {
  let row: Record<string, any> | undefined;
  if (usesPostgres) {
    await ensurePostgresReady();
    row = (await postgresPool!.query("SELECT (photos_json::jsonb) ->> $2::int AS photo, status FROM reviews WHERE id = $1", [id, index])).rows[0];
  } else {
    // Build the path in JS: better-sqlite3 binds numbers as REAL, which would make "$[0.0]".
    if (!Number.isInteger(index) || index < 0) return null;
    row = sqliteDb
      .prepare("SELECT json_extract(photos_json, ?) AS photo, status FROM reviews WHERE id = ?")
      .get(`$[${index}]`, id) as Record<string, any> | undefined;
  }
  if (!row || typeof row.photo !== "string") return null;
  return { photo: row.photo, status: row.status === "removed" ? "removed" : "approved" };
}

/** Average rating and count of live reviews for every product that has any. */
export async function getProductReviewSummaries(): Promise<Record<string, { count: number; average: number }>> {
  const sql =
    "SELECT product_id, COUNT(*) AS count, AVG(rating) AS average FROM reviews WHERE status = 'approved' AND product_id IS NOT NULL GROUP BY product_id";
  let rows: Array<Record<string, any>>;
  if (usesPostgres) {
    await ensurePostgresReady();
    rows = (await postgresPool!.query(sql)).rows;
  } else {
    rows = sqliteDb.prepare(sql).all() as Array<Record<string, any>>;
  }
  const summaries: Record<string, { count: number; average: number }> = {};
  for (const row of rows) {
    summaries[String(row.product_id)] = { count: Number(row.count), average: Math.round(Number(row.average) * 10) / 10 };
  }
  return summaries;
}

/**
 * Take a review off the site for a stated reason, or put it back (`reason` null). Kept for the record either way.
 * Restoring fails with "conflict" if the customer has since posted another live review of the same thing.
 */
export async function setReviewRemoved(id: string, reason: string | null): Promise<"ok" | "not_found" | "conflict"> {
  const status = reason ? "removed" : "approved";
  try {
    if (usesPostgres) {
      await ensurePostgresReady();
      const result = await postgresPool!.query("UPDATE reviews SET status = $1, removed_reason = $2 WHERE id = $3", [status, reason, id]);
      return (result.rowCount ?? 0) > 0 ? "ok" : "not_found";
    }
    return sqliteDb.prepare("UPDATE reviews SET status = ?, removed_reason = ? WHERE id = ?").run(status, reason, id).changes > 0
      ? "ok"
      : "not_found";
  } catch (error) {
    if (isUniqueViolation(error)) return "conflict";
    throw error;
  }
}

/** Set the boutique's public reply to a review; `reply` null removes it. */
export async function setReviewReply(id: string, reply: string | null): Promise<boolean> {
  const replyAt = reply ? new Date().toISOString() : null;
  if (usesPostgres) {
    await ensurePostgresReady();
    const result = await postgresPool!.query("UPDATE reviews SET reply = $1, reply_at = $2 WHERE id = $3", [reply, replyAt, id]);
    return (result.rowCount ?? 0) > 0;
  }
  return sqliteDb.prepare("UPDATE reviews SET reply = ?, reply_at = ? WHERE id = ?").run(reply, replyAt, id).changes > 0;
}
