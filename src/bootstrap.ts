import "reflect-metadata";
import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  INestApplication,
  Type,
  ValidationPipe,
} from "@nestjs/common";
import { NestFactory, Reflector } from "@nestjs/core";
import { Prisma } from "@prisma/client";
import { ZodError } from "zod";
import { Permissions, db } from "./shared";

@Catch(ZodError, Prisma.PrismaClientKnownRequestError)
export class InputErrors implements ExceptionFilter {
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

export async function startService(
  AppModule: Type,
  service: string,
  port: number,
  hooks: { prepare?: () => Promise<void> | void; started?: () => void } = {},
): Promise<INestApplication> {
  const app = await NestFactory.create(AppModule);
  app.getHttpAdapter().getInstance().disable("x-powered-by");
  app.setGlobalPrefix("api");
  app.useGlobalGuards(new Permissions(app.get(Reflector)));
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );
  app.useGlobalFilters(new InputErrors());
  await db.$connect();
  await hooks.prepare?.();
  hooks.started?.();
  await app.listen(Number(process.env.PORT || port));
  return app;
}
