import { Module } from "@nestjs/common";
import { Orders, publishEvents } from "../orders";
import { startService } from "../bootstrap";
import { readinessController } from "./utils";

const Readiness = readinessController("orders");

@Module({ controllers: [Orders, Readiness] })
export class OrdersAppModule {}

export async function startOrders() {
  return startService(OrdersAppModule, "orders", 4103, {
    started: () => void publishEvents(),
  });
}

if (require.main === module) void startOrders();
