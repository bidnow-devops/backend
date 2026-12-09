import {
  Body,
  Controller,
  Get,
  Post,
  ServiceUnavailableException,
} from "@nestjs/common";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AppService } from "./app.service";

// Version of the HTTP API this build implements. Kept in the repo-root file
// `api-contract-version` (copied into the image); the platform smoke test checks it
// against the version pinned in the release manifest.
const apiContractVersion = (() => {
  const file =
    process.env.API_CONTRACT_VERSION_FILE ??
    join(process.cwd(), "api-contract-version");
  try {
    return readFileSync(file, "utf8").trim();
  } catch {
    return "unknown";
  }
})();

@Controller()
export class AppController {
  constructor(private readonly appService: AppService) {}

  @Get("health")
  getHealth() {
    return { status: "ok" };
  }

  // Liveness: the process is up. No dependency checks, so a slow dependency
  // never gets the pod restarted.
  @Get("healthz")
  getHealthz() {
    return { status: "ok" };
  }

  // Readiness: the app can serve traffic, i.e. it can save orders (file loaded, or
  // the database answers). 503 takes this replica out of the
  // Service and, through the load balancer's health check, its server out of rotation.
  @Get("readyz")
  async getReadyz() {
    if (!(await this.appService.isReady())) {
      throw new ServiceUnavailableException("Order storage is not available.");
    }
    return { status: "ok" };
  }

  @Get("version")
  getVersion() {
    return { api_contract_version: apiContractVersion };
  }

  @Get("menu")
  getMenu() {
    return this.appService.getMenu();
  }

  @Post("orders")
  createOrder(@Body("itemId") itemId: string) {
    return this.appService.createOrder(itemId);
  }
}
