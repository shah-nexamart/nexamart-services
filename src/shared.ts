import {
  CanActivate,
  ConflictException,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  SetMetadata,
  UnauthorizedException,
  createParamDecorator,
} from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { Prisma, PrismaClient } from "@prisma/client";
import { MongoClient } from "mongodb";
import { verifyAccessToken, JwtPayload } from "nexamart-security";
import { z } from "zod";

export const db = new PrismaClient();
export const mongo = new MongoClient(
  process.env.MONGO_URL || "mongodb://127.0.0.1:57018",
  { serverSelectionTimeoutMS: 3000 },
);
export const docs = mongo.db("nexamart");
// Existing SQL fixtures use fixed PostgreSQL UUIDs without RFC version bits.
export const uuid = z.guid().toLowerCase();
export const money = z.number().nonnegative().max(999999).multipleOf(0.01);
export const line = z
  .object({ product_id: uuid, quantity: z.number().int().min(1).max(99) })
  .strict();
export const cart = z
  .array(line)
  .max(50)
  .refine(
    (items) => new Set(items.map((x) => x.product_id)).size === items.length,
    "Duplicate product",
  );
export const text = (max: number) => z.string().trim().min(1).max(max);
export type Role = JwtPayload["role"];
export type Actor = {
  id: string;
  email: string;
  role: Role;
  phone: string | null;
  vendor?: string;
};
export const Roles = (...roles: Role[]) => SetMetadata("roles", roles);
export const Current = createParamDecorator(
  (_, ctx: ExecutionContext): Actor => ctx.switchToHttp().getRequest().actor,
);

@Injectable()
export class Permissions implements CanActivate {
  constructor(private readonly reflector: Reflector) {}
  async canActivate(ctx: ExecutionContext) {
    const roles = this.reflector.getAllAndOverride<Role[]>("roles", [
      ctx.getHandler(),
      ctx.getClass(),
    ]);
    if (!roles) throw new ForbiddenException();
    if (!roles.length) return true;
    const req = ctx.switchToHttp().getRequest();
    let token: JwtPayload;
    try {
      token = verifyAccessToken(req.headers.authorization?.split(" ")[1]);
    } catch {
      throw new UnauthorizedException();
    }
    const id = uuid.parse(token.sub);
    const user = await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT set_config('app.current_user_id',${id},true)`;
      if (token.role === "admin")
        await tx.$queryRaw`SELECT set_config('app.is_admin','yes',true)`;
      return tx.users.findFirst({
        where: { id, is_active: true, deleted_at: null },
        include: { vendors: true },
      });
    });
    if (!user || user.role !== token.role) throw new UnauthorizedException();
    if (!roles.includes(token.role)) throw new ForbiddenException();
    req.actor = {
      id: user.id,
      email: user.email,
      role: user.role,
      phone: user.phone,
      vendor:
        user.vendors?.status === "approved" && !user.vendors.deleted_at
          ? user.vendors.id
          : undefined,
    };
    return true;
  }
}
export function vendor(user: Actor) {
  if (!user.vendor) throw new ForbiddenException("Approved store required");
  return user.vendor;
}
export async function scope(tx: Prisma.TransactionClient, user: Actor) {
  await tx.$queryRaw`SELECT set_config('app.current_user_id',${user.id},true)`;
  if (user.role === "admin") {
    await tx.$queryRaw`SELECT set_config('app.is_admin','yes',true)`;
    await tx.$queryRaw`SELECT set_config('app.current_vendor_id','',true)`;
  } else if (user.role === "vendor" && user.vendor) {
    await tx.$queryRaw`SELECT set_config('app.current_vendor_id',${user.vendor},true)`;
    await tx.$queryRaw`SELECT set_config('app.is_admin','no',true)`;
  } else {
    await tx.$queryRaw`SELECT set_config('app.current_vendor_id','',true)`;
    await tx.$queryRaw`SELECT set_config('app.is_admin','no',true)`;
  }
}
export function requireChange(result: { count: number }) {
  if (!result.count)
    throw new ConflictException("Record unavailable or already updated");
}
/**
 * class-validator DTO instances expose unset optional fields as `undefined`.
 * Drop them before strict Zod checks so omitted fields are not reported as
 * unrecognized keys.
 */
export function defined<T extends object>(value: T): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(value).filter(([, item]) => item !== undefined),
  );
}
export function event(
  tx: Prisma.TransactionClient,
  user: { email: string; phone: string | null },
  type: string,
  order = "",
) {
  const payload = JSON.stringify({
    type,
    order,
    email: user.email,
    phone: user.phone,
  });
  // Plain INSERT without RETURNING keeps the outbox invisible to buyers and
  // vendors under RLS while still letting every service enqueue events.
  return tx.$executeRaw`INSERT INTO sales.outbox (event) VALUES (${payload}::jsonb)`;
}
