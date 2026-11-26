import { SERVICE_LAUNCHER_CONTEXT_ENV } from "../cloud/serviceProtocol.ts";

// Agents inside a managed Patchy service inherit its home and launcher context; CI has neither.
for (const name of [
  "PATCHY_DESKTOP_HOME",
  "PATCHY_DESKTOP_BOOT_SERVICE_UNIT",
  SERVICE_LAUNCHER_CONTEXT_ENV,
]) {
  delete process.env[name];
}
