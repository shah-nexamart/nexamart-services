import {
  ExecutionContext,
  Injectable,
  ServiceUnavailableException,
  UnauthorizedException,
} from "@nestjs/common";
import { randomBytes } from "node:crypto";
import type { Request, Response } from "express";
import { AuthGuard, PassportStrategy } from "@nestjs/passport";
import { Profile, Strategy, VerifyCallback } from "passport-google-oauth20";

export type GoogleProfile = {
  sub: string;
  email: string;
  email_verified: boolean;
  given_name?: string;
  family_name?: string;
};

function callbackUrl() {
  if (process.env.GOOGLE_CALLBACK_URL) return process.env.GOOGLE_CALLBACK_URL;
  const origin = (process.env.WEB_ORIGIN || "http://localhost:3000").split(
    ",",
  )[0];
  return origin + "/api/auth/google/callback";
}

@Injectable()
export class GoogleStrategy extends PassportStrategy(Strategy, "google") {
  constructor() {
    super({
      clientID: process.env.GOOGLE_CLIENT_ID || "not-configured",
      clientSecret: process.env.GOOGLE_CLIENT_SECRET || "not-configured",
      callbackURL: callbackUrl(),
      scope: ["email", "profile"],
    });
  }

  validate(
    _accessToken: string,
    _refreshToken: string,
    profile: Profile,
    done: VerifyCallback,
  ) {
    const email = profile.emails?.[0];
    if (!email?.value || !profile.id) return done(null, false);
    const payload: GoogleProfile = {
      sub: profile.id,
      email: email.value,
      email_verified: email.verified === true,
      given_name: profile.name?.givenName,
      family_name: profile.name?.familyName,
    };
    done(null, payload);
  }
}

function configured() {
  return Boolean(
    process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET,
  );
}

const stateCookie = {
  httpOnly: true,
  secure: process.env.COOKIE_SECURE !== "false",
  sameSite: "lax" as const,
  path: "/api/auth/google/callback",
};

@Injectable()
export class GoogleOAuthGuard extends AuthGuard("google") {
  canActivate(context: ExecutionContext) {
    if (!configured())
      throw new ServiceUnavailableException("Google OAuth is not configured");
    return super.canActivate(context);
  }

  getAuthenticateOptions(context: ExecutionContext) {
    const state = randomBytes(32).toString("hex");
    context
      .switchToHttp()
      .getResponse<Response>()
      .cookie("nx_google_state", state, {
        ...stateCookie,
        maxAge: 600000,
      });
    return { scope: ["email", "profile"], session: false, state };
  }
}

@Injectable()
export class GoogleCallbackGuard extends AuthGuard("google") {
  canActivate(context: ExecutionContext) {
    if (!configured())
      throw new ServiceUnavailableException("Google OAuth is not configured");
    const http = context.switchToHttp();
    const req = http.getRequest<Request>();
    const expected = req.headers.cookie
      ?.split(/;\s*/)
      .find((c) => c.startsWith("nx_google_state="))
      ?.slice("nx_google_state=".length);
    http.getResponse<Response>().clearCookie("nx_google_state", stateCookie);
    if (!expected || expected !== req.query.state)
      throw new UnauthorizedException("Google sign-in expired. Try again.");
    return super.canActivate(context);
  }

  getAuthenticateOptions(): any {
    const origin = (process.env.WEB_ORIGIN || "http://localhost:3000").split(
      ",",
    )[0];
    return {
      session: false,
      failureRedirect: origin + "/?auth=failed",
    };
  }
}
