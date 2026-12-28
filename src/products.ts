import {
  Body,
  ConflictException,
  Controller,
  Delete,
  Get,
  Param,
  ParseArrayPipe,
  Patch,
  Post,
  Put,
  Query,
  ForbiddenException,
} from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  Actor,
  cart,
  Current,
  db,
  defined,
  docs,
  money,
  Roles,
  scope,
  text,
  uuid,
  vendor,
  requireChange,
} from "./shared";
import {
  BrowseProductsQueryDto,
  CartLineDto,
  CreateCategoryDto,
  ProductListingDto,
  RenameCategoryDto,
  ReviewDto,
  UpdateCatalogDto,
} from "./dto";

const visible = {
  status: "active",
  deleted_at: null,
  vendors: {
    status: "approved",
    deleted_at: null,
    users: { is_active: true, role: "vendor" },
  },
};
const include = {
  product_images: { orderBy: { display_order: "asc" as const } },
  vendors: { select: { store_name: true, store_slug: true } },
  categories: { select: { name: true, slug: true } },
};
const listing = z
  .object({
    name: text(180),
    description: text(4000),
    sku: text(50),
    price: money.positive(),
    stock_quantity: z.number().int().min(0).max(1000000),
    category_id: uuid,
    attributes: z.record(text(40), text(200)).optional(),
    image_url: z
      .string()
      .max(500)
      .regex(/^(https:\/\/[^\s]+|\/storage\/[\w./-]+)$/)
      .optional(),
  })
  .strict();
const collection = docs.collection("catalog");
const activity = docs.collection("activity");
const carts = docs.collection("carts");

// MongoDB documents deliberately vary by product type: the generic `attributes`
// bag is projected into a typed `specs` object alongside `product_type`.
const typeFields: Record<string, string[]> = {
  phones: [
    "brand",
    "model",
    "storage_gb",
    "ram_gb",
    "battery_mah",
    "camera_mp",
    "color",
  ],
  laptops: [
    "brand",
    "model",
    "cpu",
    "ram_gb",
    "storage_gb",
    "screen_inches",
    "color",
  ],
  "mens-clothing": ["brand", "size", "color", "material", "fit"],
  "womens-clothing": ["brand", "size", "color", "material", "fit"],
  furniture: ["brand", "material", "color", "dimensions", "weight_kg"],
  kitchen: ["brand", "material", "color", "capacity_ml", "dimensions"],
  decor: ["brand", "material", "color", "dimensions", "weight_kg"],
  "home-living": ["brand", "material", "color", "dimensions", "weight_kg"],
};
function coerce(value: unknown) {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (trimmed && /^-?\d+(?:\.\d+)?$/.test(trimmed)) return Number(trimmed);
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  return value;
}
export function catalogSpecs(
  attributes: unknown,
  productType: string | null | undefined,
) {
  const raw =
    attributes && typeof attributes === "object" && !Array.isArray(attributes)
      ? (attributes as Record<string, unknown>)
      : {};
  const typed = Object.fromEntries(
    Object.entries(raw).map(([key, value]) => [key, coerce(value)]),
  );
  const allowed = productType ? typeFields[productType] : undefined;
  return allowed
    ? Object.fromEntries(
        allowed.filter((key) => key in typed).map((key) => [key, typed[key]]),
      )
    : typed;
}

// A shared lock keeps an administrator from archiving the category while
// a seller attaches a product or another administrator adds a child.
async function activeCategory(
  tx: Prisma.TransactionClient,
  id: string,
  root = false,
) {
  const rows = await tx.$queryRaw<
    { parent_id: string | null }[]
  >`SELECT parent_id FROM catalog.categories
    WHERE id=${id}::uuid AND deleted_at IS NULL FOR SHARE`;
  if (!rows.length || (root && rows[0].parent_id))
    throw new ConflictException("Choose an available category");
}

async function syncCatalog() {
  const rows = await db.products.findMany({ where: visible, include });
  if (rows.length)
    await collection.bulkWrite(
      rows.map((p) => {
        const productType = p.categories?.slug ?? "general";
        return {
          updateOne: {
            filter: { product_id: p.id },
            update: {
              $set: {
                product_id: p.id,
                name: p.name,
                description: p.description,
                category: p.categories?.name,
                product_type: productType,
                specs: catalogSpecs(p.attributes, productType),
                attributes: p.attributes,
                slug: p.slug,
                vendor_id: p.vendor_id,
              },
            },
            upsert: true,
          },
        };
      }),
    );
  await collection.deleteMany({ product_id: { $nin: rows.map((p) => p.id) } });
}
let syncing = false;
async function refresh() {
  if (syncing) return;
  syncing = true;
  try {
    await syncCatalog();
  } catch {
    console.error("Catalog sync failed. Retrying on next cycle.");
  } finally {
    syncing = false;
  }
}
export async function prepareCatalog() {
  await activity.createIndex({ at: 1 }, { expireAfterSeconds: 2592000 });
  await activity.createIndex({ vendor_id: 1, at: -1 });
  await carts.createIndex({ user_id: 1 }, { unique: true });
  await collection.createIndex({ product_id: 1 }, { unique: true });
  await collection.createIndex({ vendor_id: 1 });
  await collection.createIndex({ product_type: 1 });
  await collection.createIndex(
    { name: "text", description: "text", category: "text" },
    { name: "catalog_text" },
  );
  await refresh();
  setInterval(refresh, 60000).unref();
}
@Controller()
export class Catalog {
  @Roles()
  @Get("categories")
  categories() {
    return db.categories.findMany({
      where: { deleted_at: null },
      orderBy: { name: "asc" },
    });
  }
  @Roles("admin")
  @Post("categories")
  createCategory(
    @Current() user: Actor,
    @Body() body: CreateCategoryDto,
  ) {
    const data = z
      .object({
        name: text(100),
        slug: text(100).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
        parent_id: uuid.optional(),
      })
      .strict()
      .parse(defined(body));
    return db.$transaction(async (tx) => {
      await scope(tx, user);
      if (data.parent_id) await activeCategory(tx, data.parent_id, true);
      return tx.categories.create({ data });
    });
  }
  @Roles("admin")
  @Patch("categories/:id")
  rename(
    @Current() user: Actor,
    @Param("id") id: string,
    @Body() body: RenameCategoryDto,
  ) {
    const data = z
      .object({ name: text(100) })
      .strict()
      .parse(defined(body));
    return db.$transaction(async (tx) => {
      await scope(tx, user);
      return tx.categories.update({
        where: { id: uuid.parse(id), deleted_at: null },
        data,
      });
    });
  }
  @Roles("admin")
  @Delete("categories/:id")
  archive(@Current() user: Actor, @Param("id") value: string) {
    const id = uuid.parse(value);
    return db.$transaction(async (tx) => {
      await scope(tx, user);
      await tx.$queryRaw`SELECT id FROM catalog.categories WHERE id=${id}::uuid FOR UPDATE`;
      if (
        (await tx.categories.count({
          where: { parent_id: id, deleted_at: null },
        })) ||
        (await tx.products.count({
          where: { category_id: id, deleted_at: null },
        }))
      )
        throw new ConflictException("Move listings and subcategories first");
      return tx.categories.update({
        where: { id, deleted_at: null },
        data: { deleted_at: new Date() },
      });
    });
  }
  @Roles()
  @Get("products")
  async browse(@Query() params: BrowseProductsQueryDto) {
    const { page, category, q, sort, ids } = z
      .object({
        page: z.coerce.number().int().min(1).max(100000).default(1),
        category: text(100).optional(),
        q: text(120).optional(),
        sort: z.enum(["price", "recent", "highest"]).default("recent"),
        ids: z
          .string()
          .transform((s) => s.split(","))
          .pipe(z.array(uuid).max(50))
          .optional(),
      })
      .strict()
      .parse(params);
    const where: Prisma.productsWhereInput = {
      ...visible,
      id: ids ? { in: ids } : undefined,
      categories: category
        ? { OR: [{ slug: category }, { categories: { slug: category } }] }
        : undefined,
      OR: q
        ? [
            { name: { contains: q, mode: "insensitive" } },
            { description: { contains: q, mode: "insensitive" } },
          ]
        : undefined,
    };
    const take = ids ? ids.length : 24;
    const [items, total] = await db.$transaction([
      db.products.findMany({
        where,
        include,
        take,
        skip: (page - 1) * take,
        orderBy: [
          sort === "recent"
            ? { created_at: "desc" }
            : { price: sort === "price" ? "asc" : "desc" },
          { slug: "asc" },
        ],
      }),
      db.products.count({ where }),
    ]);
    if (ids && sort === "recent")
      items.sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id));
    return { items, total, page };
  }
  @Roles()
  @Get("products/sitemap")
  async sitemap() {
    const items = await db.products.findMany({
      where: visible,
      select: { slug: true, updated_at: true },
      orderBy: { slug: "asc" },
    });
    return { items, total: items.length };
  }
  @Roles()
  @Get("products/:slug")
  async detail(@Param("slug") slug: string) {
    const row = await db.products.findFirstOrThrow({
      where: { ...visible, slug: text(255).parse(slug) },
      include: {
        ...include,
        reviews: {
          where: { deleted_at: null },
          select: { rating: true, comment: true, verified_purchase: true },
          take: 100,
          orderBy: { created_at: "desc" },
        },
      },
    });
    void activity
      .insertOne({
        action: "view",
        vendor_id: row.vendor_id,
        product_id: row.id,
        at: new Date(),
      })
      .catch(() => {});
    return row;
  }
  @Roles("vendor", "admin")
  @Get("catalog")
  manage(@Current() user: Actor) {
    return db.$transaction(async (tx) => {
      await scope(tx, user);
      return tx.products.findMany({
        where: {
          deleted_at: null,
          vendor_id: user.role === "vendor" ? vendor(user) : undefined,
        },
        include,
        orderBy: { updated_at: "desc" },
      });
    });
  }
  @Roles("vendor")
  @Post("catalog")
  async create(
    @Current() user: Actor,
    @Body() body: ProductListingDto,
  ) {
    const { image_url, ...data } = listing.parse(defined(body));
    const result = await db.$transaction(async (tx) => {
      await scope(tx, user);
      await activeCategory(tx, data.category_id);
      return tx.products.create({
        data: {
          ...data,
          vendor_id: vendor(user),
          slug: randomUUID(),
          product_images: image_url ? { create: { image_url } } : undefined,
        },
      });
    });
    return result;
  }
  @Roles("vendor", "admin")
  @Patch("catalog/:id")
  async edit(
    @Current() user: Actor,
    @Param("id") id: string,
    @Body() body: UpdateCatalogDto,
  ) {
    uuid.parse(id);
    await db.$transaction(async (tx) => {
      await scope(tx, user);
      if (user.role === "admin") {
        const data = z
          .object({ status: z.enum(["active", "inactive"]) })
          .strict()
          .parse(defined(body));
        requireChange(
          await tx.products.updateMany({
            where: { id, deleted_at: null },
            data,
          }),
        );
      } else {
        const { image_url, ...data } = listing.partial().parse(defined(body));
        if (data.category_id) await activeCategory(tx, data.category_id);
        requireChange(
          await tx.products.updateMany({
            where: { id, vendor_id: vendor(user), deleted_at: null },
            data: { ...data, status: "draft" },
          }),
        );
        if (image_url) {
          await tx.product_images.deleteMany({ where: { product_id: id } });
          await tx.product_images.create({
            data: { image_url, product_id: id },
          });
        }
      }
    });
    void refresh();
    return { ok: true };
  }
  @Roles("vendor")
  @Delete("catalog/:id")
  async remove(@Current() user: Actor, @Param("id") id: string) {
    await db.$transaction(async (tx) => {
      await scope(tx, user);
      requireChange(
        await tx.products.updateMany({
          where: {
            id: uuid.parse(id),
            vendor_id: vendor(user),
            deleted_at: null,
          },
          data: { deleted_at: new Date(), status: "inactive" },
        }),
      );
    });
    void refresh();
    return { ok: true };
  }
  @Roles("buyer")
  @Post("reviews")
  async review(@Current() user: Actor, @Body() body: ReviewDto) {
    const data = z
      .object({
        product_id: uuid,
        rating: z.number().int().min(1).max(5),
        comment: text(2000),
      })
      .strict()
      .parse(defined(body));
    return db.$transaction(async (tx) => {
      await scope(tx, user);
      if (
        !(await tx.order_items.count({
          where: {
            product_id: data.product_id,
            orders: { user_id: user.id, status: "delivered" },
          },
        }))
      )
        throw new ForbiddenException("Delivered purchase required");
      return tx.reviews.upsert({
        where: {
          product_id_user_id: { product_id: data.product_id, user_id: user.id },
        },
        create: { ...data, user_id: user.id, verified_purchase: true },
        update: { ...data, deleted_at: null, verified_purchase: true },
      });
    });
  }
  @Roles("buyer")
  @Get("cart")
  async load(@Current() user: Actor) {
    return (await carts.findOne({ user_id: user.id }))?.items ?? [];
  }
  @Roles("buyer")
  @Put("cart")
  async save(
    @Current() user: Actor,
    @Body(
      new ParseArrayPipe({
        items: CartLineDto,
        whitelist: true,
        forbidNonWhitelisted: true,
      }),
    )
    body: CartLineDto[],
  ) {
    const items = cart.parse(
      body.map((item) => ({
        product_id: item.product_id,
        quantity: item.quantity,
      })),
    );
    await carts.updateOne(
      { user_id: user.id },
      { $set: { items } },
      { upsert: true },
    );
    return items;
  }
  @Roles("vendor")
  @Get("catalog/views")
  views(@Current() user: Actor) {
    return activity
      .aggregate([
        { $match: { vendor_id: vendor(user) } },
        { $group: { _id: "$product_id", views: { $sum: 1 } } },
        { $sort: { views: -1 } },
        { $limit: 10 },
      ])
      .toArray();
  }
  @Roles("vendor")
  @Get("catalog/performance")
  performance(@Current() user: Actor) {
    const vendorId = vendor(user);
    return activity
      .aggregate([
        { $match: { vendor_id: vendorId } },
        {
          $group: {
            _id: "$product_id",
            views: {
              $sum: { $cond: [{ $eq: ["$action", "view"] }, 1, 0] },
            },
            events: { $sum: 1 },
            last_seen: { $max: "$at" },
          },
        },
        {
          $lookup: {
            from: "catalog",
            localField: "_id",
            foreignField: "product_id",
            as: "product",
          },
        },
        { $unwind: { path: "$product", preserveNullAndEmptyArrays: true } },
        {
          $lookup: {
            from: "carts",
            let: { pid: "$_id" },
            pipeline: [
              {
                $match: {
                  $expr: {
                    $in: ["$$pid", { $ifNull: ["$items.product_id", []] }],
                  },
                },
              },
              {
                $project: {
                  items: {
                    $filter: {
                      input: "$items",
                      as: "item",
                      cond: { $eq: ["$$item.product_id", "$$pid"] },
                    },
                  },
                },
              },
            ],
            as: "cart_matches",
          },
        },
        {
          $addFields: {
            cart_adds: { $size: "$cart_matches" },
            // Each matching cart carries only the items for this product, so
            // sum quantities across every cart's nested items array.
            cart_units: {
              $sum: {
                $map: {
                  input: "$cart_matches",
                  as: "cart",
                  in: {
                    $sum: {
                      $map: {
                        input: "$$cart.items",
                        as: "item",
                        in: "$$item.quantity",
                      },
                    },
                  },
                },
              },
            },
          },
        },
        {
          $project: {
            product_id: "$_id",
            name: "$product.name",
            category: "$product.category",
            product_type: "$product.product_type",
            specs: "$product.specs",
            views: 1,
            events: 1,
            cart_adds: 1,
            cart_units: 1,
            conversion_rate: {
              $cond: [
                { $gt: ["$views", 0] },
                { $round: [{ $divide: ["$cart_adds", "$views"] }, 4] },
                0,
              ],
            },
            last_seen: 1,
          },
        },
        { $sort: { views: -1, cart_units: -1 } },
        { $limit: 50 },
      ])
      .toArray();
  }
}
