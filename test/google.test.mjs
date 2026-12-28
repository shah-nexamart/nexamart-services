import assert from "node:assert/strict";
import test from "node:test";
import { randomBytes, randomUUID } from "node:crypto";
import { OAuth2Client } from "google-auth-library";

test("Passport callback requires the browser state issued at sign-in", async () => {
  const { GoogleOAuthGuard, GoogleCallbackGuard } =
    await import("../dist/google.strategy.js");
  process.env.GOOGLE_CLIENT_ID = "fixture.local";
  process.env.GOOGLE_CLIENT_SECRET = randomBytes(32).toString("hex");
  let state,
    cleared = false;
  const ctx = {
    switchToHttp: () => ({
      getResponse: () => ({
        cookie(name, value, opts) {
          assert.equal(name, "nx_google_state");
          assert.ok(opts.httpOnly);
          state = value;
        },
        clearCookie() {
          cleared = true;
        },
      }),
      getRequest: () => ({
        headers: { cookie: "nx_google_state=" + state },
        query: { state: "stale" },
      }),
    }),
  };
  const options = new GoogleOAuthGuard().getAuthenticateOptions(ctx);
  assert.ok(state && options.state === state);
  assert.throws(() => new GoogleCallbackGuard().canActivate(ctx), {
    status: 401,
  });
  assert.ok(cleared);
});

test("verified Google subject owns its account and cannot claim a password account", async (t) => {
  process.env.JWT_ACCESS_SECRET = randomBytes(32).toString("hex");
  process.env.JWT_REFRESH_SECRET = randomBytes(32).toString("hex");
  process.env.GOOGLE_CLIENT_ID = "fixture.local";
  const { Accounts } = await import("../dist/users.js");
  const { db } = await import("../dist/shared.js");
  let claims = {
    sub: "google:test",
    email: "buyer@example.invalid",
    email_verified: false,
  };
  t.mock.method(OAuth2Client.prototype, "verifyIdToken", async (options) => {
    assert.equal(options.audience, "fixture.local");
    return { getPayload: () => claims };
  });
  let row = null,
    sessions = 0;
  const users = {
    findUnique: async () => row,
    create: async ({ data }) =>
      (row = { ...data, id: randomUUID(), is_active: true }),
  };
  Object.defineProperty(db, "users", { value: users, configurable: true });
  db.$transaction = async (fn) =>
    fn({
      $queryRaw: async () => [],
      users,
      sessions: {
        create: async () => {
          sessions++;
        },
      },
    });
  const auth = new Accounts();
  const signIn = () =>
    auth.google(
      { credential: "stub" },
      {
        cookie(name, value, config) {
          assert.equal(name, "nx_refresh");
          assert.ok(config.httpOnly);
        },
      },
    );
  await assert.rejects(signIn(), { status: 401 });
  claims.email_verified = true;
  row = { google_subject: null };
  await assert.rejects(signIn(), { status: 409 });
  row = null;
  const first = await signIn();
  assert.equal(first.user.role, "buyer");
  assert.equal(first.user.google_subject, claims.sub);
  assert.equal((await signIn()).user.id, first.user.id);
  claims.sub = "different";
  await assert.rejects(signIn(), { status: 409 });
  assert.equal(sessions, 2);
});
