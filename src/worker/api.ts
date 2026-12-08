// The owner API: the routes the admin screens and a host app use. One list, so everything that serves them (the
// host-app API, the admin sessions, and the MCP owner tools in-process) mounts the same routes.
import type { Hono } from "hono";
import { appointments } from "./routes/appointments";
import { availability } from "./routes/availability";
import { calendar } from "./routes/calendar";
import { customers } from "./routes/customers";
import { dashboard } from "./routes/dashboard";
import { google } from "./routes/google";
import { images } from "./routes/images";
import { reminders } from "./routes/reminders";
import { services } from "./routes/services";
import { slots } from "./routes/slots";
import { team } from "./routes/team";
import type { AppEnv } from "./types";

export function mountApi(r: Hono<AppEnv>) {
  r.route("/calendar", calendar);
  r.route("/services", services);
  r.route("/availability", availability);
  r.route("/slots", slots);
  r.route("/customers", customers);
  r.route("/appointments", appointments);
  r.route("/reminders", reminders);
  r.route("/dashboard", dashboard);
  r.route("/images", images);
  r.route("/google", google);
  r.route("/team", team);
}
