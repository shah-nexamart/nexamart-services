import { Module } from "@nestjs/common";
import { PassportModule } from "@nestjs/passport";
import { Accounts } from "../users";
import { GoogleStrategy } from "../google.strategy";
import { startService } from "../bootstrap";
import { readinessController } from "./utils";

const Readiness = readinessController("users");

@Module({
  imports: [PassportModule.register({ session: false })],
  controllers: [Accounts, Readiness],
  providers: [GoogleStrategy],
})
export class UsersAppModule {}

export async function startUsers() {
  return startService(UsersAppModule, "users", 4101);
}

if (require.main === module) void startUsers();
