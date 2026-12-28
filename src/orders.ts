import {
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  NotFoundException,
  Param,
  Patch,
  Post,
  Query,
} from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { createClient } from "redis";
import { setTimeout as wait } from "node:timers/promises";
import { z } from "zod";
import {
  Actor,
  cart,
  Current,
  db,
  defined,
  event,
  Roles,
  scope,
  text,
  uuid,
  vendor,
  requireChange,
} from "./shared";
import {
  OrdersQueryDto,
  OrderStatusDto,
  PlaceOrderDto,
} from "./dto";

const checkout = z
  .object({
    request_key: uuid,
    payment_method: z
      .enum(["cod", "test_approve", "test_decline"])
      .default("cod"),
    items: cart.refine((items) => items.length > 0),
    expected_cents: z.number().int().nonnegative().optional(),
    address: z
      .object({
        street: text(250),
        city: text(100),
        country: text(100),
        postal_code: text(20),
        phone: z.string().regex(/^\+?[0-9]{7,16}$/),
      })
      .strict(),
  })
  .strict();

async function inventory(tx: Prisma.TransactionClient) {
  // System inventory changes include restoring items hidden since checkout.
  await tx.$executeRaw`SET LOCAL app.checkout = 'yes'`;
}
@Controller()
export class Orders {
  @Roles("buyer")
  @Post("orders")
  place(@Current() user: Actor, @Body() body: PlaceOrderDto) {
    const { request_key, items, address, expected_cents, payment_method } =
      checkout.parse(defined(body));
    const sandbox = payment_method !== "cod";
    if (sandbox && process.env.PAYMENT_SANDBOX !== "true")
      throw new ForbiddenException("Test payments are disabled");
    return db.$transaction(
      async (tx) => {
        await scope(tx, user);
        await inventory(tx);
        // Serialize retries for one buyer. Lock product rows in a stable order across buyers.
        await tx.$queryRaw`SELECT id FROM users WHERE id=${user.id}::uuid FOR UPDATE`;
        const previous = await tx.orders.findFirst({
          where: { user_id: user.id, request_key },
          include: { order_items: true, payments: true },
        });
        if (previous) {
          const sameLines =
            previous.order_items.length === items.length &&
            items.every((line) =>
              previous.order_items.some(
                (stored) =>
                  stored.product_id === line.product_id &&
                  stored.quantity === line.quantity,
              ),
            );
          const sameAddress = Object.entries(address).every(
            ([key, value]) =>
              (previous.shipping_address as Record<string, string>)[key] ===
              value,
          );
          if (
            !sameLines ||
            !sameAddress ||
            previous.payments[0]?.payment_method !== payment_method
          )
            throw new ConflictException(
              "This checkout key was already used for another order",
            );
          return previous;
        }
        let subtotal = new Prisma.Decimal(0);
        const lines: Prisma.order_itemsCreateManyOrdersInput[] = [];
        for (const { product_id, quantity } of items.sort((a, b) =>
          a.product_id.localeCompare(b.product_id),
        )) {
          const available = await tx.products.updateMany({
            where: {
              id: product_id,
              deleted_at: null,
              status: "active",
              stock_quantity: { gte: quantity },
              vendors: {
                status: "approved",
                deleted_at: null,
                users: { is_active: true, role: "vendor" },
              },
            },
            data: { stock_quantity: { decrement: quantity } },
          });
          if (!available.count)
            throw new ConflictException(
              "An item is unavailable in the requested quantity",
            );
          const p = await tx.products.findUniqueOrThrow({
            where: { id: product_id },
          });
          const line_total = p.price.mul(quantity);
          subtotal = subtotal.plus(line_total);
          lines.push({
            product_id,
            vendor_id: p.vendor_id,
            product_name: p.name,
            quantity,
            unit_price: p.price,
            line_total,
          });
        }
        const { shipping } = await tx.settings.findFirstOrThrow();
        const total_amount = subtotal.plus(shipping);
        if (
          expected_cents !== undefined &&
          !total_amount.mul(100).equals(expected_cents)
        )
          throw new ConflictException(
            "Prices have changed. Reopen your bag to review the total.",
          );
        if (total_amount.gte(100000000))
          throw new ConflictException("Order exceeds the checkout limit");
        if (payment_method === "test_decline")
          throw new ConflictException(
            "Test payment declined. Choose another method.",
          );
        const order = await tx.orders.create({
          data: {
            request_key,
            user_id: user.id,
            order_number:
              "NX-" +
              randomUUID().replaceAll("-", "").slice(0, 16).toUpperCase(),
            shipping_address: address,
            shipping_cost: shipping,
            subtotal,
            total_amount,
            order_items: { createMany: { data: lines } },
            payments: {
              create: {
                amount: total_amount,
                payment_method,
                ...(sandbox
                  ? {
                      gateway: "sandbox",
                      gateway_transaction_id: randomUUID(),
                      status: "completed",
                    }
                  : {}),
              },
            },
          },
          include: { order_items: true, payments: true },
        });
        await event(
          tx,
          { email: user.email, phone: address.phone },
          "order.placed",
          order.order_number,
        );
        return order;
      },
      { timeout: 15000 },
    );
  }

  @Roles("admin", "buyer", "vendor")
  @Get("orders")
  async list(@Current() user: Actor, @Query() query: OrdersQueryDto) {
    const status = query.status;
    const vendor_id = user.role === "vendor" ? vendor(user) : undefined;
    return db.$transaction(async (tx) => {
      await scope(tx, user);
      return tx.orders.findMany({
        where: {
          deleted_at: null,
          status: status ? text(20).parse(status) : undefined,
          user_id: user.role === "buyer" ? user.id : undefined,
          order_items: vendor_id ? { some: { vendor_id } } : undefined,
        },
        select: {
          id: true,
          order_number: true,
          status: true,
          created_at: true,
          shipping_address: true,
          total_amount: !vendor_id,
          payments: vendor_id
            ? false
            : { select: { payment_method: true, status: true } },
          order_items: { where: { vendor_id } },
        },
        orderBy: { created_at: "desc" },
      });
    });
  }

  @Roles("admin", "vendor", "buyer")
  @Patch("orders/:id")
  transition(
    @Current() user: Actor,
    @Param("id") id: string,
    @Body() body: OrderStatusDto,
  ) {
    const { status } = z
      .object({
        status: z.enum(["cancelled", "confirmed", "shipped", "delivered"]),
      })
      .strict()
      .parse(defined(body));
    uuid.parse(id);
    return db.$transaction(async (tx) => {
      await scope(tx, user);
      await tx.$queryRaw`SELECT id FROM orders WHERE id=${id}::uuid FOR UPDATE`;
      const order = await tx.orders.findUnique({
        where: { id },
        include: { order_items: true },
      });
      if (!order) {
        // RLS hides orders the caller is not part of; keep the role-specific
        // authorization response without revealing whether the order exists.
        if (user.role === "buyer") throw new ForbiddenException();
        if (user.role === "vendor")
          throw new ConflictException("Record unavailable or already updated");
        throw new NotFoundException("Record unavailable");
      }
      const [contact] = await tx.$queryRaw<
        { email: string; phone: string | null }[]
      >`SELECT email, phone FROM identity.user_contact_for_order(${id}::uuid)`;
      if (!contact) throw new ConflictException("Record unavailable");
      if (
        user.role === "vendor" &&
        !order.order_items.some((item) => item.vendor_id === vendor(user))
      )
        throw new ConflictException("Record unavailable or already updated");
      if (
        user.role === "buyer" &&
        (order.user_id !== user.id || status !== "cancelled")
      )
        throw new ForbiddenException();
      if (user.role === "vendor" && status !== "shipped")
        throw new ForbiddenException();
      const allowed: Record<string, string[]> = {
        pending: ["confirmed", "cancelled", "shipped"],
        confirmed: ["cancelled", "shipped"],
        shipped: ["delivered"],
      };
      if (!allowed[order.status]?.includes(status))
        throw new ConflictException("Order status has changed");
      if (status === "cancelled") {
        if (order.order_items.some((x) => x.shipped_at))
          throw new ConflictException("Shipment already started");
        await inventory(tx);
        for (const item of order.order_items.sort((a, b) =>
          a.product_id.localeCompare(b.product_id),
        )) {
          await tx.products.update({
            where: { id: item.product_id },
            data: { stock_quantity: { increment: item.quantity } },
          });
        }
        await tx.payments.updateMany({
          where: { order_id: id, status: "pending" },
          data: { status: "failed" },
        });
        await tx.payments.updateMany({
          where: { order_id: id, gateway: "sandbox", status: "completed" },
          data: { status: "refunded" },
        });
      }
      if (status === "shipped") {
        requireChange(
          await tx.order_items.updateMany({
            where: {
              order_id: id,
              shipped_at: null,
              vendor_id: user.role === "vendor" ? vendor(user) : undefined,
            },
            data: { shipped_at: new Date() },
          }),
        );
        const [pending] = await tx.$queryRaw<{ count: number }[]>`
          SELECT sales.unshipped_items_count(${id}::uuid)::int AS count`;
        if (!pending || pending.count > 0)
          return { status: order.status, partial: true };
      }
      if (status === "delivered")
        await tx.payments.updateMany({
          where: { order_id: id, payment_method: "cod", status: "pending" },
          data: { status: "completed" },
        });
      const address = order.shipping_address as Record<string, string>;
      await event(
        tx,
        { email: contact.email, phone: address.phone || contact.phone },
        "order." + status,
        order.order_number,
      );
      return tx.orders.update({
        where: { id },
        data: { status },
        select: { status: true },
      });
    });
  }
  @Roles("admin", "vendor")
  @Get("analytics")
  async report(@Current() user: Actor) {
    const filter =
      user.role === "vendor"
        ? Prisma.sql`AND i.vendor_id=${vendor(user)}::uuid`
        : Prisma.empty;
    return db.$transaction(async (tx) => {
      await scope(tx, user);
      const daily =
        await tx.$queryRaw`SELECT to_char(o.created_at,'YYYY-MM-DD') AS day,sum(i.line_total) AS revenue,
        count(distinct o.id)::int AS orders FROM order_items i JOIN orders o ON o.id=i.order_id
        WHERE o.status='delivered' ${filter} GROUP BY 1 ORDER BY 1 DESC LIMIT 30`;
      const top =
        await tx.$queryRaw`SELECT i.product_name, sum(i.quantity)::int AS units, sum(i.line_total) AS revenue
        FROM order_items i JOIN orders o ON o.id=i.order_id WHERE o.status='delivered' ${filter}
        GROUP BY i.product_id,i.product_name ORDER BY units DESC LIMIT 10`;
      const recent =
        user.role === "admin"
          ? await tx.outbox.findMany({
              select: { event: true, created_at: true },
              orderBy: { created_at: "desc" },
              take: 6,
            })
          : [];
      const notifications = recent.map((row) => {
        const { type, order } = row.event as Record<string, string>;
        return { type, order, at: row.created_at };
      });
      return { daily, top, notifications };
    });
  }
}

// A database outbox keeps checkout independent of the notification provider.
// Consumers de-duplicate by event ID in case of a crash between push and commit.
export async function publishEvents() {
  const queue = createClient({
    url: process.env.REDIS_URL || "redis://127.0.0.1:56380",
  });
  queue.on("error", () => console.error("Notification queue offline"));
  await queue.connect();
  while (true) {
    try {
      const sent = await db.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT set_config('app.outbox_worker','yes',true)`;
        const rows = await tx.$queryRaw<
          { id: string; event: object }[]
        >`SELECT id,event FROM outbox WHERE sent_at IS NULL ORDER BY created_at LIMIT 25 FOR UPDATE SKIP LOCKED`;
        for (const row of rows) {
          await queue.lPush(
            "nexamart:events",
            JSON.stringify({ id: row.id, ...row.event }),
          );
          await tx.outbox.update({
            where: { id: row.id },
            data: { sent_at: new Date() },
          });
        }
        return rows.length;
      });
      if (!sent) await wait(2000);
    } catch {
      console.error("Unable to dispatch events");
      await wait(5000);
    }
  }
}
