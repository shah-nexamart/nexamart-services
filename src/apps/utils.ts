import { Controller, Get } from "@nestjs/common";
import { Roles, db } from "../shared";

export function readinessController(service: string) {
  @Controller()
  class Readiness {
    @Roles()
    @Get("health")
    async ping() {
      await db.$queryRaw`SELECT 1`;
      return { service, status: "ok" };
    }
  }
  return Readiness;
}
