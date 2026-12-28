// Backwards-compatible launcher. Production Compose starts each independent
// NestJS app directly (dist/apps/users.app.js, products.app.js, orders.app.js).
import { startUsers } from "./apps/users.app";
import { startProducts } from "./apps/products.app";
import { startOrders } from "./apps/orders.app";

const service = process.env.SERVICE || "users";
if (service === "products") void startProducts();
else if (service === "orders") void startOrders();
else void startUsers();
