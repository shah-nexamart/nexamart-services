import test from "node:test";
import assert from "node:assert/strict";

test(
  "seller mobile session, analytics and Sanctum token rotation",
  {
    skip: process.env.DEMO_DATA !== "true",
  },
  async () => {
    const root = new URL(
      "/vendor/api/",
      process.env.TEST_URL || "http://127.0.0.1:4000",
    );
    async function call(path, token, data, status = 200) {
      const result = await fetch(new URL(path, root), {
        method: data ? "POST" : "GET",
        headers: {
          accept: "application/json",
          "content-type": "application/json",
          ...(token ? { authorization: "Bearer " + token } : {}),
        },
        body: JSON.stringify(data),
      });
      assert.equal(result.status, status, path + " returned " + result.status);
      return result.json();
    }
    const { token, user } = await call("login", null, {
      email: "vendor2@nexamart.com",
      password: "Password123!",
      device_name: "CI fixture",
    });
    assert.equal(user.vendor.status, "approved");
    assert.ok(token);
    assert.equal((await call("me", token)).id, user.id);
    const report = await call("analytics", token);
    assert.ok(Array.isArray(report.daily));
    const rotated = await call("refresh", token, {});
    assert.ok(rotated.token && rotated.token !== token);
    await call("me", token, undefined, 401);
    await call("logout", rotated.token, {});
    await call("me", rotated.token, undefined, 401);
  },
);
