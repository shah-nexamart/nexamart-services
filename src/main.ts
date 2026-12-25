import "reflect-metadata";
import {
  Module,
  ValidationPipe,
  Catch,
  ExceptionFilter,
  ArgumentsHost,
  Controller,
  Get,
} from "@nestjs/common";
import { NestFactory, APP_GUARD } from "@nestjs/core";
import { Prisma } from "@prisma/client";
import { ZodError } from "zod";
import { Permissions, Roles, db } from "./shared";
import { Accounts } from "./users";
import { Catalog, prepareCatalog } from "./products";
import { Orders, publishEvents } from "./orders";

@Catch(ZodError, Prisma.PrismaClientKnownRequestError)
class InputErrors implements ExceptionFilter {
  catch(
    error: ZodError | Prisma.PrismaClientKnownRequestError,
    host: ArgumentsHost,
  ) {
    const res = host.switchToHttp().getResponse();
    if (error instanceof ZodError)
      return res.status(400).json({
        message: error.issues[0].path.join(".") + " " + error.issues[0].message,
      });
    if (error.code === "P2025")
      return res.status(404).json({ message: "Record unavailable" });
    if (["P2002", "P2003", "P2034"].includes(error.code))
      return res.status(409).json({ message: "Conflicting record" });
    console.error("Database error", error.code);
    res.status(500).json({ message: "Database operation failed" });
  }
}
const modules = { users: Accounts, products: Catalog, orders: Orders };
const service = (process.env.SERVICE || "users") as keyof typeof modules;
@Controller()
class Readiness {
  @Roles()
  @Get("health")
  async ping() {
    await db.$queryRaw`SELECT 1`;
    return { service, status: "ok" };
  }
}
@Module({
  controllers: [modules[service], Readiness],
  providers: [{ provide: APP_GUARD, useClass: Permissions }],
})
class App {}
async function start() {
  const app = await NestFactory.create(App);
  app.setGlobalPrefix("api");
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );
  app.useGlobalFilters(new InputErrors());
  await db.$connect();
  if (service === "products") await prepareCatalog();
  if (service === "orders") void publishEvents();
  await app.listen(
    Number(
      process.env.PORT ||
        { users: 4101, products: 4102, orders: 4103 }[service],
    ),
  );
}
void start();
