import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

const url = process.env.TEST_URL || "http://127.0.0.1:4000/api/";
async function request(
  path,
  token,
  body,
  method = body ? "POST" : "GET",
  status,
  cookie,
) {
  const response = await fetch(url + path, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(cookie ? { cookie } : {}),
      ...(token ? { Authorization: "Bearer " + token } : {}),
    },
    body: JSON.stringify(body),
  });
  const data = await response.json();
  if (status)
    assert.equal(
      response.status,
      status,
      path + " " + JSON.stringify(data.message),
    );
  else
    assert.ok(response.ok, path + " " + response.status + " " + data.message);
  return { data, cookie: response.headers.get("set-cookie")?.split(";")[0] };
}

test(
  "demo checkout, access control, moderation, fulfillment and rotation",
  { skip: process.env.DEMO_DATA !== "true" },
  async () => {
    const login = async (name) =>
      request("auth/login", null, {
        email: name + "@nexamart.com",
        password: "Password123!",
      });
    const first = await login("buyer1");
    const second = await login("buyer2");
    const seller = await login("vendor1");
    const other = await login("vendor2");
    const admin = await login("admin");
    const [a, b, s, v, root] = [first, second, seller, other, admin].map(
      (x) => x.data.accessToken,
    );
    await request("users", a, undefined, "GET", 403);
    await request("orders", null, undefined, "GET", 401);
    const categories = (await request("categories")).data;
    const create = async (stock = 1) =>
      (
        await request("catalog", s, {
          sku: randomUUID(),
          price: 10.01,
          stock_quantity: stock,
          name: "Test headphones",
          description: "Integration test",
          category_id: categories[0].id,
        })
      ).data;
    const item = await create();
    await request("products/" + item.slug, null, undefined, "GET", 404);
    await request("catalog/" + item.id, v, { price: 1 }, "PATCH", 409);
    await request("catalog/" + item.id, root, { status: "active" }, "PATCH");
    const read = async () =>
      (await request("products/" + item.slug)).data.stock_quantity;
    const checkout = {
      items: [{ product_id: item.id, quantity: 1 }],
      address: {
        city: "Dhaka",
        street: "Lane 1",
        postal_code: "1200",
        country: "Bangladesh",
        phone: "01700000000",
      },
      request_key: randomUUID(),
    };
    await request("orders", a, { ...checkout, total_amount: 0 }, "POST", 400);
    await request("orders", a, { ...checkout, expected_cents: 1 }, "POST", 409);
    await request(
      "orders",
      a,
      {
        ...checkout,
        items: [
          ...checkout.items,
          { product_id: "ffffffff-ffff-4fff-bfff-ffffffffffff", quantity: 1 },
        ],
      },
      "POST",
      409,
    );
    assert.equal(await read(), 1);
    const race = await Promise.all(
      [a, b].map((token) =>
        fetch(url + "orders", {
          method: "POST",
          headers: {
            authorization: "Bearer " + token,
            "content-type": "application/json",
          },
          body: JSON.stringify(checkout),
        }),
      ),
    );
    assert.deepEqual(race.map((x) => x.status).sort(), [201, 409]);
    const win = race.findIndex((r) => r.ok),
      buyer = [a, b][win];
    const order = await race[win].json();
    assert.equal((await request("orders", buyer, checkout)).data.id, order.id);
    assert.equal(await read(), 0);
    await request(
      "orders/" + order.id,
      [b, a][win],
      { status: "cancelled" },
      "PATCH",
      403,
    );
    await request(
      "orders/" + order.id,
      buyer,
      { status: "cancelled" },
      "PATCH",
    );
    assert.equal(await read(), 1);
    const fresh = (
      await request("orders", buyer, { ...checkout, request_key: randomUUID() })
    ).data;
    assert.equal(
      Number(fresh.total_amount),
      Number((await request("settings")).data.shipping) + 10.01,
    );
    await request("orders/" + fresh.id, v, { status: "shipped" }, "PATCH", 409);
    await request("orders/" + fresh.id, s, { status: "shipped" }, "PATCH");
    await request("orders/" + fresh.id, root, { status: "delivered" }, "PATCH");
    await request("reviews", buyer, {
      product_id: item.id,
      rating: 5,
      comment: "Good sound",
    });
    if (process.env.TEST_AI === "true") {
      const conversation = randomUUID();
      const reply = await request("ai/support", buyer, {
        conversation,
        message: "Track " + fresh.order_number,
      });
      assert.match(reply.data.answer, /delivered/);
      const outsider = await request("ai/support", [b, a][win], {
        conversation,
        message: "Track " + fresh.order_number,
      });
      assert.doesNotMatch(outsider.data.answer, /delivered/);
      const review = await request("ai/summary?product_id=" + item.id);
      assert.equal(review.data.count, 1);
    }
    await request("cart", a, checkout.items, "PUT");
    assert.deepEqual((await request("cart", a)).data, checkout.items);
    await request("cart", a, [], "PUT");
    await request("catalog/" + item.id, s, undefined, "DELETE");
  },
);

test(
  "refresh cookie is single use",
  { skip: process.env.DEMO_DATA !== "true" },
  async () => {
    const session = await request("auth/register", null, {
      email: randomUUID() + "@example.com",
      password: randomUUID(),
      first_name: "Demo",
      last_name: "Buyer",
    });
    const next = await request(
      "auth/refresh",
      null,
      {},
      "POST",
      201,
      session.cookie,
    );
    assert.notEqual(next.cookie, session.cookie);
    await request("auth/refresh", null, {}, "POST", 401, session.cookie);
    await request("auth/logout", null, {}, "POST", 201, next.cookie);
    await request("auth/refresh", null, {}, "POST", 401, next.cookie);
  },
);
