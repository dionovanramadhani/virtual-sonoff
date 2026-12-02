#!/usr/bin/env node
"use strict";

/**
 * virtual-sonoff
 *
 * Simulates one or more Sonoff devices running Tasmota firmware, as used by
 * qbit-laundry-api:
 *
 *   MQTT in   cmnd/<id>/Backlog   "GroupTopic none; PulseTime 159; Power On"
 *             cmnd/<id>/Power     "On" | "Off" | "Toggle" | "" (query)
 *             cmnd/<id>/PulseTime "<n>" | "" (query)
 *             cmnd/<id>/Status    (any)
 *   MQTT out  tele/<id>/LWT         "Online" | "Offline"   (retained, last will)
 *             stat/<id>/POWER       "ON" | "OFF"
 *             stat/<id>/RESULT      {"POWER":"ON"}
 *             stat/<id>/POWER_ON    {"state":"ON","time":"<ts>"}   (what the Tasmota rule sends)
 *             stat/<id>/POWER_OFF   {"state":"OFF","time":"<ts>"}
 *   HTTP      GET /cm?cmnd=Power%20Off   (used by safeTurnOffSonoff fallback)
 *
 * PulseTime semantics follow Tasmota: 0 = disabled, 1..111 = n * 0.1 s,
 * 112..64900 = (n - 100) s. The relay turns itself OFF when the pulse expires.
 */

const http = require("node:http");
const fs = require("node:fs");
const crypto = require("node:crypto");
const os = require("node:os");
const readline = require("node:readline");
const { parseArgs } = require("node:util");
const mqtt = require("mqtt");

// ---------------------------------------------------------------- config ---

const HELP = `virtual-sonoff - virtual Sonoff/Tasmota device over MQTT

Usage: node index.js [options]

Options:
  -u, --url <url>         MQTT broker URL            (env MQTT_URL,      default mqtt://localhost:1883)
  -U, --username <name>   MQTT username              (env MQTT_USERNAME)
  -P, --password <pass>   MQTT password              (env MQTT_PASSWORD)
  -i, --id <ids>          Device id(s), comma-separated. Must equal machines.machine_id
                          in the API database        (env DEVICE_IDS,    default sonoff-virtual-1)
  -n, --count <n>         Generate n devices named <prefix>-01 .. <prefix>-<n> (env DEVICE_COUNT)
      --prefix <name>     Prefix for --count         (env DEVICE_PREFIX, default sonoff)
      --id-file <path>    File with one device id per line, '#' starts a comment (env DEVICE_IDS_FILE)
                          -i, --id-file and --count are combined
  -p, --http-port <port>  HTTP port of the first device, next devices use port+1, +2, ...
                          0 disables HTTP            (env HTTP_PORT,     default 8080)
      --ip <address>      IP reported as the device IP (env DEVICE_IP, default: first LAN IPv4 of this machine)
      --time <mode>       Timestamp format in POWER_ON/POWER_OFF: "iso" (UTC, default)
                          or "local" (Tasmota style YYYY-MM-DDTHH:mm:ss, local time)
      --no-interactive    Disable the stdin command prompt
  -h, --help              Show this help

Interactive target "all" runs a command on every device, e.g. "all off".
Interactive commands (type in the terminal; prefix with "<id> " or "all" when running several devices):
  on [minutes]   press the physical button / turn on (optional pulse in minutes)
  off            press the physical button / turn off
  toggle         toggle relay
  offline        publish Offline and disconnect from broker (simulate power/wifi loss)
  online         reconnect to broker
  status         print device state
  help           list commands
  quit           exit
`;

const { values: opts } = parseArgs({
  options: {
    url: { type: "string", short: "u" },
    username: { type: "string", short: "U" },
    password: { type: "string", short: "P" },
    id: { type: "string", short: "i" },
    count: { type: "string", short: "n" },
    prefix: { type: "string" },
    "id-file": { type: "string" },
    "http-port": { type: "string", short: "p" },
    ip: { type: "string" },
    time: { type: "string" },
    "no-interactive": { type: "boolean" },
    help: { type: "boolean", short: "h" },
  },
  allowPositionals: false,
});

if (opts.help) {
  process.stdout.write(HELP);
  process.exit(0);
}

const config = {
  url: opts.url ?? process.env.MQTT_URL ?? "mqtt://localhost:1883",
  username: opts.username ?? process.env.MQTT_USERNAME,
  password: opts.password ?? process.env.MQTT_PASSWORD,
  ids: resolveIds(),
  httpPort: Number.parseInt(opts["http-port"] ?? process.env.HTTP_PORT ?? "8080", 10),
  host: opts.ip ?? process.env.DEVICE_IP ?? detectLanIp(),
  timeMode: opts.time ?? "iso",
  interactive: !opts["no-interactive"],
};

if (config.ids.length === 0) fail("at least one device id is required");
if (new Set(config.ids).size !== config.ids.length) fail("duplicate device id");
if (config.ids.some((id) => /[/+#\s]/.test(id))) fail("device id must not contain '/', '+', '#' or whitespace");
if (!Number.isInteger(config.httpPort) || config.httpPort < 0 || config.httpPort > 65535) fail("invalid http port");
if (!["iso", "local"].includes(config.timeMode)) fail('--time must be "iso" or "local"');

function fail(msg) {
  process.stderr.write(`error: ${msg}\n`);
  process.exit(1);
}

/** Device ids from -i, --id-file and --count (in that order). */
function resolveIds() {
  const ids = [];

  const idArg = opts.id ?? process.env.DEVICE_IDS;
  if (idArg) ids.push(...idArg.split(","));

  const file = opts["id-file"] ?? process.env.DEVICE_IDS_FILE;
  if (file) {
    let text;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch (err) {
      fail(`cannot read id file: ${err.message}`);
    }
    for (const line of text.split(/\r?\n/)) ids.push(line.replace(/#.*/, ""));
  }

  const count = Number.parseInt(opts.count ?? process.env.DEVICE_COUNT ?? "0", 10);
  if (!Number.isInteger(count) || count < 0 || count > 1000) fail("--count must be an integer 0..1000");
  const prefix = opts.prefix ?? process.env.DEVICE_PREFIX ?? "sonoff";
  const width = Math.max(2, String(count).length);
  for (let i = 1; i <= count; i++) ids.push(`${prefix}-${String(i).padStart(width, "0")}`);

  const result = ids.map((s) => s.trim()).filter(Boolean);
  return result.length > 0 ? result : ["sonoff-virtual-1"];
}

// --------------------------------------------------------------- helpers ---

const pad = (n) => String(n).padStart(2, "0");

function timestamp() {
  const d = new Date();
  if (config.timeMode === "iso") return d.toISOString();
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` +
    `T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
  );
}

/** First non-internal IPv4 of this machine (the HTTP server listens on all interfaces). */
function detectLanIp() {
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs ?? []) {
      if ((a.family === "IPv4" || a.family === 4) && !a.internal) return a.address;
    }
  }
  return "127.0.0.1";
}

/** Stable fake MAC per device id (locally administered, unicast), Tasmota style AA:BB:CC:DD:EE:FF. */
function macFromId(id) {
  const b = crypto.createHash("sha1").update(id).digest().subarray(0, 6);
  b[0] = (b[0] & 0xfe) | 0x02;
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join(":").toUpperCase();
}

/** Tasmota PulseTime value -> milliseconds (0 = disabled). */
function pulseTimeToMs(value) {
  if (value <= 0) return 0;
  if (value <= 111) return value * 100;
  return (value - 100) * 1000;
}

function parsePowerArg(arg) {
  switch (arg.trim().toLowerCase()) {
    case "on":
    case "1":
    case "true":
      return "ON";
    case "off":
    case "0":
    case "false":
      return "OFF";
    case "toggle":
    case "2":
      return "TOGGLE";
    case "":
      return "QUERY";
    default:
      return null;
  }
}

// ---------------------------------------------------------------- device ---

class VirtualSonoff {
  constructor(id, httpPort) {
    this.id = id;
    this.httpPort = httpPort;
    this.ipAddress = config.host;
    this.address = httpPort && httpPort !== 80 ? `${config.host}:${httpPort}` : config.host;
    this.mac = macFromId(id);
    this.power = "OFF";
    this.pulseTime = 0; // raw Tasmota value
    this.pulseTimer = null;
    this.pulseEndsAt = null;
    this.bootedAt = Date.now();
    this.client = null;
    this.httpServer = null;
    this.tag = `[${id}]`;
  }

  log(msg) {
    console.log(`${new Date().toISOString()} ${this.tag} ${msg}`);
  }

  // ---- MQTT ----

  get connected() {
    return Boolean(this.client && this.client.connected);
  }

  connect() {
    if (this.client) return;

    const client = mqtt.connect(config.url, {
      username: config.username,
      password: config.password,
      clientId: `virtual-${this.id}-${Math.random().toString(16).slice(2, 10)}`,
      will: { topic: `tele/${this.id}/LWT`, payload: "Offline", qos: 1, retain: true },
      reconnectPeriod: 3000,
    });
    this.client = client;

    client.on("connect", () => {
      this.log(`connected to ${config.url}`);
      client.subscribe(`cmnd/${this.id}/#`, { qos: 1 }, (err) => {
        if (err) return this.log(`subscribe failed: ${err.message}`);
        this.publish(`tele/${this.id}/LWT`, "Online", true);
        this.publish(`stat/${this.id}/POWER`, this.power, true);
      });
    });
    client.on("reconnect", () => this.log("reconnecting..."));
    client.on("close", () => {
      if (this.client === client) this.log("connection closed");
    });
    client.on("error", (err) => this.log(`mqtt error: ${err.message}`));
    client.on("message", (topic, payload) => this.onMessage(topic, payload.toString()));
  }

  /** Graceful offline: announce Offline, then drop the connection. */
  disconnect() {
    const client = this.client;
    if (!client) return Promise.resolve();
    this.client = null;
    return new Promise((resolve) => {
      const finish = () => client.end(false, {}, () => resolve());
      if (client.connected) {
        client.publish(`tele/${this.id}/LWT`, "Offline", { qos: 1, retain: true }, finish);
      } else {
        finish();
      }
    });
  }

  publish(topic, payload, retain = false) {
    if (!this.connected) return;
    this.client.publish(topic, payload, { qos: 1, retain }, (err) => {
      if (err) this.log(`publish ${topic} failed: ${err.message}`);
    });
  }

  onMessage(topic, payload) {
    const [prefix, , ...rest] = topic.split("/");
    if (prefix !== "cmnd" || rest.length === 0) return;
    const command = rest.join("/");
    this.log(`<- ${topic} "${payload}"`);

    if (command.toLowerCase() === "backlog") {
      // Tasmota runs backlog entries in order, separated by ';' or newlines.
      for (const entry of payload.split(/[;\n]/)) {
        const trimmed = entry.trim();
        if (trimmed) this.runCommand(...splitCommand(trimmed), "mqtt");
      }
    } else {
      this.runCommand(command, payload, "mqtt");
    }
  }

  // ---- commands (shared by MQTT / HTTP / stdin) ----

  /** Returns the RESULT object for the command. */
  runCommand(name, arg, source) {
    const lower = name.toLowerCase();

    if (/^power[1-9]?$/.test(lower)) {
      const action = parsePowerArg(arg);
      if (action === null) return this.result({ Command: "Error" });
      if (action !== "QUERY") {
        this.setPower(action === "TOGGLE" ? (this.power === "ON" ? "OFF" : "ON") : action, source);
      }
      return this.result({ POWER: this.power });
    }

    if (/^pulsetime[1-9]?$/.test(lower)) {
      if (arg.trim() !== "") {
        const value = Number.parseInt(arg, 10);
        if (!Number.isInteger(value) || value < 0 || value > 64900) {
          return this.result({ Command: "Error" });
        }
        this.pulseTime = value;
        this.log(`PulseTime = ${value} (${pulseTimeToMs(value) / 1000}s)`);
      }
      return this.result({ PulseTime1: this.pulseInfo() });
    }

    if (lower === "status") {
      if (arg.trim() === "5") return this.result({ StatusNET: this.statusNet() });
      return this.result({ Status: this.statusInfo() });
    }
    if (lower === "state") return this.result(this.stateInfo());

    // Accepted and ignored: the backend sends it with every command.
    if (lower === "grouptopic") return this.result({ GroupTopic1: { Group: "none" } });

    return this.result({ Command: "Unknown" });
  }

  result(obj) {
    this.publish(`stat/${this.id}/RESULT`, JSON.stringify(obj));
    return obj;
  }

  setPower(next, source) {
    clearTimeout(this.pulseTimer);
    this.pulseTimer = null;
    this.pulseEndsAt = null;

    const changed = next !== this.power;
    this.power = next;

    if (next === "ON") {
      const ms = pulseTimeToMs(this.pulseTime);
      if (ms > 0) {
        this.pulseEndsAt = Date.now() + ms;
        this.pulseTimer = setTimeout(() => this.setPower("OFF", "pulse"), ms);
      }
    }

    this.log(
      `relay ${next}${changed ? "" : " (unchanged)"} via ${source}` +
        (next === "ON" && this.pulseEndsAt ? `, auto-off in ${Math.round((this.pulseEndsAt - Date.now()) / 1000)}s` : ""),
    );

    // Tasmota publishes stat/<id>/POWER on every Power command, even if unchanged.
    this.publish(`stat/${this.id}/POWER`, next);
    // What the Tasmota "Rule1 ON Power1#State=x DO Publish ..." sends; consumed by the API.
    this.publish(`stat/${this.id}/POWER_${next}`, JSON.stringify({ state: next, time: timestamp() }));
  }

  pulseInfo() {
    const remaining = this.pulseEndsAt ? Math.max(0, Math.ceil((this.pulseEndsAt - Date.now()) / 1000)) : 0;
    return { Set: this.pulseTime, Remaining: remaining };
  }

  stateInfo() {
    return {
      Time: timestamp(),
      Uptime: formatUptime(Date.now() - this.bootedAt),
      POWER: this.power,
      PulseTime1: this.pulseInfo(),
    };
  }

  statusInfo() {
    return {
      Module: 1,
      DeviceName: this.id,
      FriendlyName: [this.id],
      Topic: this.id,
      Power: this.power === "ON" ? 1 : 0,
    };
  }

  statusNet() {
    return { Hostname: `${this.id}-virtual`, IPAddress: this.ipAddress, Mac: this.mac };
  }

  // ---- HTTP (Tasmota /cm?cmnd=...) ----

  startHttp() {
    if (!this.httpPort) return Promise.resolve();
    return new Promise((resolve, reject) => {
      this.httpServer = http.createServer((req, res) => {
        const url = new URL(req.url, "http://localhost");
        if (url.pathname !== "/cm") {
          res.writeHead(404, { "content-type": "text/plain" }).end("Not Found");
          return;
        }
        const cmnd = url.searchParams.get("cmnd") ?? "";
        this.log(`<- HTTP ${req.method} /cm?cmnd=${cmnd}`);
        // Tasmota accepts "Backlog a; b" and "Name arg" here too.
        let last = {};
        for (const entry of cmnd.replace(/^backlog\s+/i, "").split(";")) {
          const trimmed = entry.trim();
          if (trimmed) last = this.runCommand(...splitCommand(trimmed), "http");
        }
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(last));
      });
      this.httpServer.once("error", reject);
      this.httpServer.listen(this.httpPort, () => {
        this.log(`HTTP listening on :${this.httpPort}  (curl 'http://localhost:${this.httpPort}/cm?cmnd=Power%20Off')`);
        resolve();
      });
    });
  }

  // ---- lifecycle ----

  async shutdown() {
    clearTimeout(this.pulseTimer);
    await this.disconnect();
    if (this.httpServer) await new Promise((r) => this.httpServer.close(() => r()));
  }

  describe() {
    const pulse = this.pulseInfo();
    return (
      `power=${this.power} mqtt=${this.connected ? "online" : "offline"} ip=${this.address} mac=${this.mac} ` +
      `pulseTime=${pulse.Set}` +
      (pulse.Remaining ? ` remaining=${pulse.Remaining}s` : "")
    );
  }
}

function splitCommand(text) {
  const i = text.search(/\s/);
  return i === -1 ? [text, ""] : [text.slice(0, i), text.slice(i + 1).trim()];
}

function formatUptime(ms) {
  const s = Math.floor(ms / 1000);
  const d = Math.floor(s / 86400);
  return `${d}T${pad(Math.floor((s % 86400) / 3600))}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}`;
}

// ------------------------------------------------------------------ main ---

async function main() {
  const devices = config.ids.map(
    (id, i) => new VirtualSonoff(id, config.httpPort ? config.httpPort + i : 0),
  );
  const byId = new Map(devices.map((d) => [d.id, d]));

  console.log(`virtual-sonoff on ${os.hostname()} -> ${config.url} (${devices.length} device${devices.length > 1 ? "s" : ""})`);

  for (const d of devices) {
    await d.startHttp().catch((err) => fail(`HTTP port ${d.httpPort}: ${err.message}`));
    d.connect();
  }

  console.log("\nDevice identity (use these in the API database):");
  for (const d of devices) console.log(`  machine_id=${d.id}  ip=${d.address}  mac=${d.mac}`);
  console.log("");

  let closing = false;
  const quit = async () => {
    if (closing) return;
    closing = true;
    await Promise.all(devices.map((d) => d.shutdown()));
    process.exit(0);
  };
  process.on("SIGINT", quit);
  process.on("SIGTERM", quit);

  if (config.interactive && process.stdin.isTTY) {
    const rl = readline.createInterface({ input: process.stdin, prompt: "" });
    console.log('type "help" for interactive commands');

    rl.on("line", async (line) => {
      const words = line.trim().split(/\s+/).filter(Boolean);
      if (words.length === 0) return;

      let targets = [];
      if (words[0] === "all") {
        words.shift();
        targets = devices;
      } else if (byId.has(words[0])) {
        targets = [byId.get(words.shift())];
      } else if (devices.length === 1) {
        targets = [devices[0]];
      }

      const cmd = (words.shift() ?? "").toLowerCase();
      if (cmd === "help") return process.stdout.write(HELP.slice(HELP.indexOf("Interactive commands")));
      if (cmd === "quit" || cmd === "exit") return quit();
      if (cmd === "status" && targets.length === 0) targets = devices;
      if (targets.length === 0) return console.log('specify a device id or "all": <id|all> <command>');

      let minutes = null;
      if (cmd === "on" && words[0] !== undefined) {
        minutes = Number(words[0]);
        if (!Number.isFinite(minutes) || minutes <= 0) return console.log("minutes must be > 0");
      }

      for (const target of targets) {
        switch (cmd) {
          case "on":
            if (minutes !== null) target.runCommand("PulseTime", String(100 + Math.round(minutes * 60)), "stdin");
            target.runCommand("Power", "On", "stdin");
            break;
          case "off":
            target.runCommand("Power", "Off", "stdin");
            break;
          case "toggle":
            target.runCommand("Power", "Toggle", "stdin");
            break;
          case "offline":
            await target.disconnect();
            target.log("offline");
            break;
          case "online":
            target.connect();
            break;
          case "status":
            target.log(target.describe());
            break;
          default:
            return console.log(`unknown command "${cmd}", type "help"`);
        }
      }
    });
    rl.on("close", quit);
  }
}

main().catch((err) => fail(err.stack || String(err)));
