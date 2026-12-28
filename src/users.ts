import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  Param,
  Patch,
  Post,
  Query,
  Req,
  Res,
  UnauthorizedException,
  UseGuards,
} from "@nestjs/common";
import { createHash, randomUUID } from "node:crypto";
import { Request, Response } from "express";
import { OAuth2Client } from "google-auth-library";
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
  defined,
  event,
  money,
  Roles,
  scope,
  text,
  uuid,
  vendor,
  requireChange,
} from "./shared";
import {
  ChangeUserDto,
  GoogleCredentialDto,
  LoginDto,
  PayoutDecisionDto,
  PayoutRequestDto,
  RegisterDto,
  SettingsDto,
  UpdateProfileDto,
  VendorDecisionDto,
  VendorsQueryDto,
} from "./dto";
import {
  GoogleCallbackGuard,
  GoogleOAuthGuard,
  GoogleProfile,
} from "./google.strategy";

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
  // Scope the connection to this user so identity/vendor/session RLS policies
  // permit the session insert and profile read that follow.
  await tx.$queryRaw`SELECT set_config('app.current_user_id',${user.id},true)`;
  await tx.$queryRaw`SELECT set_config('app.login','',true)`;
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
    @Body() body: RegisterDto,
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
      .parse(defined(body));
    const password_hash = await hashPassword(password);
    return db.$transaction(async (tx) => {
      const id = randomUUID();
      // The INSERT ... RETURNING and the vendor row both run under the new
      // user's own RLS context.
      await tx.$queryRaw`SELECT set_config('app.current_user_id',${id},true)`;
      const user = await tx.users.create({
        data: {
          id,
          ...data,
          password_hash,
          role: store ? "vendor" : "buyer",
        },
      });
      if (store) {
        await tx.$queryRaw`SELECT set_config('app.current_user_id',${id},true)`;
        await tx.vendors.create({
          data: { user_id: id, store_name: store, store_slug: id },
        });
      }
      await event(tx, user, "welcome");
      return issue(tx, user, res);
    });
  }
  @Roles()
  @Post("auth/login")
  async login(@Body() body: LoginDto, @Res({ passthrough: true }) res: Response) {
    const email = z.email().max(255).toLowerCase().parse(body.email);
    return db.$transaction(async (tx) => {
      // Email lookup happens before the actor is known. The RLS policy only
      // permits identity.users reads with this short-lived local flag.
      await tx.$queryRaw`SELECT set_config('app.login','yes',true)`;
      const user = await tx.users.findUnique({ where: { email } });
      if (
        !user ||
        Buffer.byteLength(body.password) > 72 ||
        !(await verifyPassword(body.password, user.password_hash))
      )
        throw new UnauthorizedException("Email or password incorrect");
      return issue(tx, user, res);
    });
  }
  @Roles()
  @Get("auth/config")
  config() {
    return {
      googleClientId: process.env.GOOGLE_CLIENT_ID || null,
      googleOAuth: Boolean(
        process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET,
      ),
    };
  }

  private async googleSignIn(profileData: GoogleProfile, res: Response) {
    if (!profileData.email_verified || !profileData.email || !profileData.sub)
      throw new UnauthorizedException();
    const email = profileData.email.toLowerCase();
    // Never attach a federated login to a password account using email alone.
    return db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT set_config('app.login','yes',true)`;
      const existing = await tx.users.findUnique({ where: { email } });
      if (existing && existing.google_subject !== profileData.sub)
        throw new ConflictException(
          "Use the original sign-in method for this email",
        );
      const user =
        existing ??
        (await tx.users.create({
          data: {
            email,
            first_name: profileData.given_name || "NexaMart",
            last_name: profileData.family_name || "Buyer",
            email_verified: true,
            role: "buyer",
            google_subject: profileData.sub,
            password_hash: await hashPassword(randomUUID()),
          },
        }));
      return issue(tx, user, res);
    });
  }

  @Roles()
  @Post("auth/google")
  async google(
    @Body() body: GoogleCredentialDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    const audience = process.env.GOOGLE_CLIENT_ID;
    if (!audience) throw new BadRequestException("Google sign-in unavailable");
    const ticket = await new OAuth2Client(audience)
      .verifyIdToken({ idToken: body.credential, audience })
      .catch(() => null);
    const data = ticket?.getPayload();
    if (!data)
      throw new UnauthorizedException();
    return this.googleSignIn(
      {
        sub: data.sub,
        email: data.email || "",
        email_verified: data.email_verified === true,
        given_name: data.given_name,
        family_name: data.family_name,
      },
      res,
    );
  }

  // Passport.js OAuth2 authorization-code flow (in addition to the One Tap
  // ID-token endpoint above). Requires GOOGLE_CLIENT_SECRET.
  @Roles()
  @Get("auth/google")
  @UseGuards(GoogleOAuthGuard)
  googleRedirect() {
    return { redirecting: true };
  }

  @Roles()
  @Get("auth/google/callback")
  @UseGuards(GoogleCallbackGuard)
  async googleCallback(
    @Req() req: Request & { user?: GoogleProfile },
    @Res() res: Response,
  ) {
    if (!req.user) throw new UnauthorizedException();
    const session = await this.googleSignIn(req.user, res);
    if (req.headers.accept?.includes("application/json")) {
      res.json(session);
      return;
    }
    const origin = (process.env.WEB_ORIGIN || "http://localhost:3000").split(
      ",",
    )[0];
    res.redirect(origin + "/?auth=success");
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
      await tx.$queryRaw`SELECT set_config('app.current_user_id',${payload.sub},true)`;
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
    if (token) {
      let userId: string | null = null;
      try {
        userId = verifyRefreshToken(token).sub;
      } catch {
        userId = null;
      }
      if (userId)
        await db.$transaction(async (tx) => {
          await tx.$queryRaw`SELECT set_config('app.current_user_id',${userId},true)`;
          await tx.sessions.deleteMany({
            where: { user_id: userId as string, token_hash: digest(token) },
          });
        });
    }
    res.clearCookie("nx_refresh", cookie);
    return { ok: true };
  }
  @Roles("admin", "buyer", "vendor")
  @Get("users/me")
  me(@Current() user: Actor) {
    return db.$transaction(async (tx) => {
      await scope(tx, user);
      return tx.users.findUnique({ where: { id: user.id }, select: profile });
    });
  }
  @Roles("admin", "buyer", "vendor")
  @Patch("users/me")
  edit(@Body() body: UpdateProfileDto, @Current() user: Actor) {
    return db.$transaction(async (tx) => {
      await scope(tx, user);
      return tx.users.update({
        where: { id: user.id },
        data: details.partial().strict().parse(defined(body)),
        select: profile,
      });
    });
  }
  @Roles("admin")
  @Get("users")
  users(@Current() user: Actor) {
    return db.$transaction(async (tx) => {
      await scope(tx, user);
      return tx.users.findMany({
        where: { deleted_at: null },
        select: profile,
        orderBy: { created_at: "desc" },
      });
    });
  }
  @Roles("admin")
  @Patch("users/:id")
  async change(
    @Current() user: Actor,
    @Param("id") id: string,
    @Body() body: ChangeUserDto,
  ) {
    if (user.id === id)
      throw new ConflictException("Cannot change your own access");
    const data = z
      .object({
        is_active: z.boolean().optional(),
        role: z.enum(["admin", "buyer", "vendor"]).optional(),
      })
      .strict()
      .parse(defined(body));
    return db.$transaction(async (tx) => {
      await scope(tx, user);
      await tx.sessions.deleteMany({ where: { user_id: uuid.parse(id) } });
      return tx.users.update({ where: { id }, data, select: profile });
    });
  }
  @Roles("admin")
  @Get("vendors")
  stores(@Current() user: Actor, @Query() query: VendorsQueryDto) {
    return db.$transaction(async (tx) => {
      await scope(tx, user);
      return tx.vendors.findMany({
        where: {
          deleted_at: null,
          status: query.status,
        },
        select: {
          id: true,
          user_id: true,
          store_name: true,
          store_slug: true,
          store_description: true,
          status: true,
          commission_rate: true,
          created_at: true,
          updated_at: true,
          users: {
            select: {
              email: true,
              first_name: true,
              last_name: true,
              phone: true,
              is_active: true,
            },
          },
        },
        orderBy: [{ status: "asc" }, { created_at: "desc" }],
      });
    });
  }
  @Roles("admin")
  @Patch("vendors/:id")
  approve(
    @Current() user: Actor,
    @Param("id") id: string,
    @Body() body: VendorDecisionDto,
  ) {
    const data = z
      .object({
        status: z.enum(["approved", "suspended", "rejected"]),
        commission_rate: money.max(100).optional(),
      })
      .strict()
      .parse(defined(body));
    return db.$transaction(async (tx) => {
      await scope(tx, user);
      return tx.vendors.update({
        where: { id: uuid.parse(id) },
        data,
        select: { id: true, status: true, commission_rate: true },
      });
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
  save(@Current() user: Actor, @Body() body: SettingsDto) {
    const data = z.object({ shipping: money }).strict().parse(defined(body));
    return db.$transaction(async (tx) => {
      await scope(tx, user);
      return tx.settings.update({ where: { id: true }, data });
    });
  }
  @Roles("vendor", "admin")
  @Get("payouts")
  payouts(@Current() user: Actor) {
    return db.$transaction(async (tx) => {
      await scope(tx, user);
      return tx.payouts.findMany({
        where: user.role === "admin" ? {} : { vendor_id: vendor(user) },
        include: { vendors: { select: { store_name: true } } },
        orderBy: { created_at: "desc" },
      });
    });
  }
  @Roles("vendor")
  @Post("payouts")
  request(@Current() user: Actor, @Body() body: PayoutRequestDto) {
    const { amount } = z
      .object({ amount: money.positive() })
      .strict()
      .parse(defined(body));
    const id = vendor(user);
    return db.$transaction(async (tx) => {
      await scope(tx, user);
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
  async decide(
    @Current() user: Actor,
    @Param("id") id: string,
    @Body() body: PayoutDecisionDto,
  ) {
    const data = z
      .object({ status: z.enum(["approved", "rejected"]) })
      .strict()
      .parse(defined(body));
    return db.$transaction(async (tx) => {
      await scope(tx, user);
      requireChange(
        await tx.payouts.updateMany({
          where: { id: uuid.parse(id), status: "pending" },
          data,
        }),
      );
      return { ok: true };
    });
  }
}
