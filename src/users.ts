import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  Param,
  Patch,
  Post,
  Req,
  Res,
  UnauthorizedException,
} from "@nestjs/common";
import { createHash, randomUUID } from "node:crypto";
import { Request, Response } from "express";
import { OAuth2Client } from "google-auth-library";
import { IsEmail, IsString, Length } from "class-validator";
import {
  hashPassword,
  verifyPassword,
  issueTokenPair,
  verifyRefreshToken,
  JwtPayload,
} from "nexamart-security";
import { Prisma, users } from "@prisma/client";
import { z } from "zod";
import {
  Actor,
  Current,
  db,
  event,
  money,
  Roles,
  text,
  uuid,
  vendor,
  requireChange,
} from "./shared";

class Login {
  @IsEmail() email!: string;
  @IsString() @Length(8, 72) password!: string;
}
const profile = {
  id: true,
  email: true,
  role: true,
  first_name: true,
  last_name: true,
  phone: true,
  is_active: true,
  vendors: { select: { id: true, store_name: true, status: true } },
};
const details = z.object({
  first_name: text(100),
  last_name: text(100),
  phone: z
    .string()
    .regex(/^\+?[0-9]{7,16}$/)
    .optional(),
});
const cookie = {
  httpOnly: true,
  secure: process.env.COOKIE_SECURE !== "false",
  sameSite: "strict" as const,
  path: "/api/auth",
};
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
const refreshCookie = (req: Request) =>
  req.headers.cookie
    ?.split(/;\s*/)
    .find((x) => x.startsWith("nx_refresh="))
    ?.slice("nx_refresh=".length);
async function issue(tx: Prisma.TransactionClient, user: users, res: Response) {
  if (!user.is_active || user.deleted_at) throw new UnauthorizedException();
  const pair = issueTokenPair({
    sub: user.id,
    email: user.email,
    role: user.role as JwtPayload["role"],
  });
  const expires = new Date(verifyRefreshToken(pair.refreshToken).exp! * 1000);
  await tx.sessions.create({
    data: {
      token_hash: digest(pair.refreshToken),
      user_id: user.id,
      expires_at: expires,
    },
  });
  res.cookie("nx_refresh", pair.refreshToken, { ...cookie, expires });
  return {
    accessToken: pair.accessToken,
    user: await tx.users.findUnique({
      where: { id: user.id },
      select: profile,
    }),
  };
}
@Controller()
export class Accounts {
  @Roles()
  @Post("auth/register")
  async register(
    @Body() body: unknown,
    @Res({ passthrough: true }) res: Response,
  ) {
    const { password, store, ...data } = details
      .extend({
        email: z.email().max(255).toLowerCase(),
        password: z
          .string()
          .min(8)
          .refine((s) => Buffer.byteLength(s) <= 72),
        store: text(100).optional(),
      })
      .strict()
      .parse(body);
    const password_hash = await hashPassword(password);
    return db.$transaction(async (tx) => {
      const user = await tx.users.create({
        data: {
          ...data,
          password_hash,
          role: store ? "vendor" : "buyer",
          vendors: store
            ? { create: { store_name: store, store_slug: randomUUID() } }
            : undefined,
        },
      });
      await event(tx, user, "welcome");
      return issue(tx, user, res);
    });
  }
  @Roles()
  @Post("auth/login")
  async login(@Body() body: Login, @Res({ passthrough: true }) res: Response) {
    const user = await db.users.findUnique({
      where: { email: body.email.toLowerCase() },
    });
    if (
      !user ||
      Buffer.byteLength(body.password) > 72 ||
      !(await verifyPassword(body.password, user.password_hash))
    )
      throw new UnauthorizedException("Email or password incorrect");
    return db.$transaction((tx) => issue(tx, user, res));
  }
  @Roles()
  @Get("auth/config")
  config() {
    return { googleClientId: process.env.GOOGLE_CLIENT_ID || null };
  }

  @Roles()
  @Post("auth/google")
  async google(
    @Body() body: unknown,
    @Res({ passthrough: true }) res: Response,
  ) {
    const audience = process.env.GOOGLE_CLIENT_ID;
    if (!audience) throw new BadRequestException("Google sign-in unavailable");
    const { credential } = z.object({ credential: text(8192) }).parse(body);
    const ticket = await new OAuth2Client(audience)
      .verifyIdToken({ idToken: credential, audience })
      .catch(() => null);
    const data = ticket?.getPayload();
    if (!data?.email_verified || !data.email || !data.sub)
      throw new UnauthorizedException();
    const email = data.email.toLowerCase();
    // Never attach a federated login to a password account using email alone.
    const existing = await db.users.findUnique({ where: { email } });
    if (existing && existing.google_subject !== data.sub)
      throw new ConflictException(
        "Use the original sign-in method for this email",
      );
    const user =
      existing ??
      (await db.users.create({
        data: {
          email,
          first_name: data.given_name || "NexaMart",
          last_name: data.family_name || "Buyer",
          email_verified: true,
          role: "buyer",
          google_subject: data.sub,
          password_hash: await hashPassword(randomUUID()),
        },
      }));
    return db.$transaction((tx) => issue(tx, user, res));
  }
  @Roles()
  @Post("auth/refresh")
  refresh(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const token = refreshCookie(req);
    if (!token) throw new UnauthorizedException();
    let payload: JwtPayload;
    try {
      payload = verifyRefreshToken(token);
    } catch {
      throw new UnauthorizedException();
    }
    return db.$transaction(async (tx) => {
      const consumed = await tx.sessions.deleteMany({
        where: {
          token_hash: digest(token),
          user_id: payload.sub,
          expires_at: { gt: new Date() },
        },
      });
      if (!consumed.count) throw new UnauthorizedException();
      const user = await tx.users.findUniqueOrThrow({
        where: { id: payload.sub },
      });
      return issue(tx, user, res);
    });
  }
  @Roles()
  @Post("auth/logout")
  async logout(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const token = refreshCookie(req);
    if (token)
      await db.sessions.deleteMany({ where: { token_hash: digest(token) } });
    res.clearCookie("nx_refresh", cookie);
    return { ok: true };
  }
  @Roles("admin", "buyer", "vendor")
  @Get("users/me")
  me(@Current() user: Actor) {
    return db.users.findUnique({ where: { id: user.id }, select: profile });
  }
  @Roles("admin", "buyer", "vendor")
  @Patch("users/me")
  edit(@Body() body: unknown, @Current() user: Actor) {
    return db.users.update({
      where: { id: user.id },
      data: details.partial().strict().parse(body),
      select: profile,
    });
  }
  @Roles("admin")
  @Get("users")
  users() {
    return db.users.findMany({
      where: { deleted_at: null },
      select: profile,
      orderBy: { created_at: "desc" },
    });
  }
  @Roles("admin")
  @Patch("users/:id")
  async change(
    @Current() user: Actor,
    @Param("id") id: string,
    @Body() body: unknown,
  ) {
    if (user.id === id)
      throw new ConflictException("Cannot change your own access");
    const data = z
      .object({
        is_active: z.boolean().optional(),
        role: z.enum(["admin", "buyer", "vendor"]).optional(),
      })
      .strict()
      .parse(body);
    return db.$transaction(async (tx) => {
      await tx.sessions.deleteMany({ where: { user_id: uuid.parse(id) } });
      return tx.users.update({ where: { id }, data, select: profile });
    });
  }
  @Roles("admin")
  @Get("vendors")
  stores() {
    return db.vendors.findMany({
      select: {
        id: true,
        store_name: true,
        status: true,
        commission_rate: true,
      },
      orderBy: { created_at: "desc" },
    });
  }
  @Roles("admin")
  @Patch("vendors/:id")
  approve(@Param("id") id: string, @Body() body: unknown) {
    const data = z
      .object({
        status: z.enum(["approved", "suspended"]),
        commission_rate: money.max(100).optional(),
      })
      .strict()
      .parse(body);
    return db.vendors.update({
      where: { id: uuid.parse(id) },
      data,
      select: { id: true, status: true },
    });
  }
  @Roles()
  @Get("settings")
  async settings() {
    return {
      ...(await db.settings.findFirstOrThrow()),
      sandbox: process.env.PAYMENT_SANDBOX === "true",
    };
  }
  @Roles("admin")
  @Patch("settings")
  save(@Body() body: unknown) {
    return db.settings.update({
      where: { id: true },
      data: z.object({ shipping: money }).strict().parse(body),
    });
  }
  @Roles("vendor", "admin")
  @Get("payouts")
  payouts(@Current() user: Actor) {
    return db.payouts.findMany({
      where: user.role === "admin" ? {} : { vendor_id: vendor(user) },
      include: { vendors: { select: { store_name: true } } },
      orderBy: { created_at: "desc" },
    });
  }
  @Roles("vendor")
  @Post("payouts")
  request(@Current() user: Actor, @Body() body: unknown) {
    const { amount } = z
      .object({ amount: money.positive() })
      .strict()
      .parse(body);
    const id = vendor(user);
    return db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM vendors WHERE id=${id}::uuid FOR UPDATE`;
      const [balance] = await tx.$queryRaw<{ available: Prisma.Decimal }[]>`
      SELECT COALESCE((SELECT round(sum(i.line_total)*(1-v.commission_rate/100),2)
       FROM order_items i JOIN orders o ON o.id=i.order_id WHERE i.vendor_id=v.id AND o.status='delivered'),0)
       - COALESCE((SELECT sum(amount) FROM payouts WHERE vendor_id=v.id AND status<>'rejected'),0) AS available
       FROM vendors v WHERE id=${id}::uuid`;
      if (balance.available.lt(amount))
        throw new ConflictException("Insufficient delivered sales");
      return tx.payouts.create({ data: { vendor_id: id, amount } });
    });
  }
  @Roles("admin")
  @Patch("payouts/:id")
  async decide(@Param("id") id: string, @Body() body: unknown) {
    const data = z
      .object({ status: z.enum(["approved", "rejected"]) })
      .strict()
      .parse(body);
    requireChange(
      await db.payouts.updateMany({
        where: { id: uuid.parse(id), status: "pending" },
        data,
      }),
    );
    return { ok: true };
  }
}
