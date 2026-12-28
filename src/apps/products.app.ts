import { Module } from "@nestjs/common";
import { Catalog, prepareCatalog } from "../products";
import { startService } from "../bootstrap";
import { readinessController } from "./utils";

const Readiness = readinessController("products");

@Module({ controllers: [Catalog, Readiness] })
export class ProductsAppModule {}

export async function startProducts() {
  return startService(ProductsAppModule, "products", 4102, {
    prepare: prepareCatalog,
  });
}

if (require.main === module) void startProducts();
