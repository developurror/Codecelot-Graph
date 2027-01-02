// Pure logic for the live runner: finding a compose file, reading
// its services with a minimal indentation parser, generating a
// temporary inspector override, detecting package.json scripts,
// and building NODE_OPTIONS. No docker, fs, or vscode here, so
// tests cover it without a daemon. The extension host does the
// actual spawning; the user's compose file is never modified.

export const COMPOSE_FILENAMES = [
  "docker-compose.yml",
  "docker-compose.yaml",
  "compose.yml",
  "compose.yaml",
];

// First compose filename present in a directory listing.
export function findComposeFile(names: string[]): string | undefined {
  return COMPOSE_FILENAMES.find((name) => names.includes(name));
}

export interface ComposeBuild {
  context?: string;
  dockerfile?: string;
  target?: string;
}

export interface ComposeService {
  name: string;
  image?: string;
  command?: string;
  entrypoint?: string;
  build?: ComposeBuild;
  // Existing NODE_OPTIONS from the service environment, if any.
  nodeOptions?: string;
}

// Minimal compose reader: service names under the top-level
// `services:` key, plus each service's image, command/entrypoint
// (string or list form), build context/dockerfile/target, and
// NODE_OPTIONS environment entry (list or map form). Enough to
// decide node-ness and build an override; it is not a YAML parser
// and does not try to be one.
export function parseComposeServices(text: string): ComposeService[] {
  const services: ComposeService[] = [];
  let inServices = false;
  let current: ComposeService | undefined;
  let serviceIndent = -1;
  let inEnvironment = false;
  let inCommandList = false;
  let inEntrypointList = false;
  let inBuild = false;
  for (const rawLine of text.split(/\r\n|\r|\n/)) {
    const line = rawLine.replace(/\t/g, "  ");
    if (!line.trim() || line.trim().startsWith("#")) continue;
    const indent = line.length - line.trimStart().length;
    const content = line.trim();
    if (indent === 0) {
      inServices = content === "services:";
      current = undefined;
      serviceIndent = -1;
      continue;
    }
    if (!inServices) continue;
    if (serviceIndent === -1) serviceIndent = indent;
    if (indent === serviceIndent) {
      const name = content.match(/^['"]?([^'":]+)['"]?:\s*$/)?.[1]?.trim();
      current = name ? { name } : undefined;
      if (current) services.push(current);
      inEnvironment = false;
      inCommandList = false;
      inEntrypointList = false;
      inBuild = false;
      continue;
    }
    if (!current) continue;
    if (indent === serviceIndent + 2) {
      inEnvironment = content === "environment:";
      inCommandList = content === "command:";
      inEntrypointList = content === "entrypoint:";
      inBuild = content === "build:";
      const image = content.match(/^image:\s*(.+)$/)?.[1];
      if (image) current.image = unquote(image.trim());
      const command = content.match(/^command:\s*(.+)$/)?.[1];
      if (command) current.command = unquote(command.trim());
      const entrypoint = content.match(/^entrypoint:\s*(.+)$/)?.[1];
      if (entrypoint) current.entrypoint = unquote(entrypoint.trim());
      const build = content.match(/^build:\s*(.+)$/)?.[1];
      if (build) current.build = { context: unquote(build.trim()) };
      else if (inBuild) current.build = {};
      continue;
    }
    if (inBuild && indent > serviceIndent + 2) {
      current.build ??= {};
      const context = content.match(/^context:\s*(.+)$/)?.[1];
      if (context) current.build.context = unquote(context.trim());
      const dockerfile = content.match(/^dockerfile:\s*(.+)$/)?.[1];
      if (dockerfile) {
        current.build.dockerfile = unquote(dockerfile.trim());
      }
      const target = content.match(/^target:\s*(.+)$/)?.[1];
      if (target) current.build.target = unquote(target.trim());
      continue;
    }
    if ((inCommandList || inEntrypointList)
      && content.startsWith("- ")) {
      const part = unquote(content.slice(2).trim());
      if (inCommandList) {
        current.command = current.command
          ? `${current.command} ${part}` : part;
      } else {
        current.entrypoint = current.entrypoint
          ? `${current.entrypoint} ${part}` : part;
      }
      continue;
    }
    if (inEnvironment) {
      const listForm = content.match(/^-\s*NODE_OPTIONS=(.*)$/)?.[1];
      const mapForm = content.match(/^NODE_OPTIONS:\s*(.*)$/)?.[1];
      const value = listForm ?? mapForm;
      if (value !== undefined) current.nodeOptions = unquote(value.trim());
    }
  }
  return services;
}

function unquote(text: string): string {
  if ((text.startsWith('"') && text.endsWith('"'))
    || (text.startsWith("'") && text.endsWith("'"))) {
    return text.slice(1, -1);
  }
  return text;
}

export type NodeServiceStatus = "node" | "unknown" | "non-node";

export interface NodeServiceClassification {
  status: NodeServiceStatus;
  reason: string;
  warning?: string;
}

const KNOWN_NON_NODE_IMAGES = new Set([
  "postgres", "postgresql", "mysql", "mariadb", "mongo", "mongodb",
  "redis", "nginx", "httpd", "apache", "rabbitmq", "elasticsearch",
  "opensearch", "memcached", "cassandra", "kafka", "zookeeper",
  "traefik", "caddy", "haproxy", "python", "ruby", "php", "golang",
  "rust", "java", "openjdk", "eclipse-temurin", "dotnet", "aspnet",
  "bun", "deno", "busybox",
]);

const KNOWN_NON_NODE_COMMANDS = new Set([
  "nginx", "httpd", "apache2", "postgres", "mysqld", "mariadbd",
  "mongod", "redis-server", "python", "python3", "ruby", "php",
  "java", "dotnet", "gunicorn", "uvicorn", "rails", "bundle",
  "cargo", "go", "bun", "deno",
]);

function imageBasename(image: string): string {
  const withoutDigest = image.trim().toLowerCase().split("@")[0];
  const last = withoutDigest.split("/").pop() ?? "";
  return last.split(":")[0];
}

function isNodeImage(image: string | undefined): boolean {
  if (!image) return false;
  const base = imageBasename(image);
  return base === "node" || base === "nodejs";
}

function isKnownNonNodeImage(image: string | undefined): boolean {
  return !!image && KNOWN_NON_NODE_IMAGES.has(imageBasename(image));
}

// First meaningful command token, skipping env assignments and
// simple shell wrappers. Exec-form JSON arrives here already
// flattened by the compose/Dockerfile readers.
function commandHead(command: string | undefined): string {
  let text = (command ?? "").trim().toLowerCase();
  text = text.replace(/^\[\s*/, "").replace(/\s*\]$/, "");
  text = text.replace(/["']/g, " ");
  for (;;) {
    const next = text
      .replace(/^[a-z_][a-z0-9_]*=\S+\s+/, "")
      .replace(/^(exec|command)\s+/, "")
      .replace(/^(sh|bash|ash)\s+-c\s+/, "")
      .trimStart();
    if (next === text) break;
    text = next;
  }
  const first = text.split(/\s+/)[0] ?? "";
  return first.split("/").pop() ?? first;
}

function isNodeCommand(command: string | undefined): boolean {
  if (!command?.trim()) return false;
  const head = commandHead(command);
  if (["node", "nodemon", "tsx", "ts-node", "npm", "yarn", "pnpm",
    "npx"].includes(head)) return true;
  return /\bnode(?:\.exe)?\s+\S+\.(mjs|cjs|js|ts)\b/i.test(command);
}

function isKnownNonNodeCommand(command: string | undefined): boolean {
  return KNOWN_NON_NODE_COMMANDS.has(commandHead(command));
}

interface DockerfileStage {
  alias?: string;
  from: string;
  commands: string[];
}

function expandDockerArg(
  value: string, args: Map<string, string>,
): string {
  return value
    .replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g,
      (_match, name: string, fallback: string | undefined) =>
        args.get(name) ?? fallback ?? "")
    .replace(/\$([A-Za-z_][A-Za-z0-9_]*)/g,
      (_match, name: string) => args.get(name) ?? "");
}

function parseDockerfile(text: string): DockerfileStage[] {
  const args = new Map<string, string>();
  const stages: DockerfileStage[] = [];
  let current: DockerfileStage | undefined;
  const logicalLines: string[] = [];
  let pending = "";
  for (const rawLine of text.split(/\r\n|\r|\n/)) {
    const line = rawLine.trim();
    if (!pending && (!line || line.startsWith("#"))) continue;
    const continued = line.endsWith("\\");
    pending += (pending ? " " : "") + (continued
      ? line.slice(0, -1).trim() : line);
    if (!continued) {
      logicalLines.push(pending);
      pending = "";
    }
  }
  if (pending) logicalLines.push(pending);

  for (const line of logicalLines) {
    const arg = line.match(/^ARG\s+([A-Za-z_][A-Za-z0-9_]*)(?:=(.*))?$/i);
    if (arg && arg[2] !== undefined) {
      args.set(arg[1], unquote(arg[2].trim()));
      continue;
    }
    const from = line.match(/^FROM\s+(.+)$/i)?.[1];
    if (from) {
      const tokens = from.split(/\s+/).filter((token) =>
        token && !token.startsWith("--"));
      const image = expandDockerArg(tokens[0] ?? "", args);
      const asAt = tokens.findIndex((token) =>
        token.toLowerCase() === "as");
      current = {
        from: image,
        alias: asAt >= 0 ? tokens[asAt + 1] : undefined,
        commands: [],
      };
      stages.push(current);
      continue;
    }
    const command = line.match(/^(?:CMD|ENTRYPOINT)\s+(.+)$/i)?.[1];
    if (command && current) {
      let value = command.trim();
      if (value.startsWith("[")) {
        try {
          const parsed = JSON.parse(value) as unknown;
          if (Array.isArray(parsed)) {
            value = parsed.map(String).join(" ");
          }
        } catch {
          // Keep the raw text; commandHead can still read it.
        }
      }
      current.commands.push(expandDockerArg(value, args));
    }
  }
  return stages;
}

function classifyDockerfile(
  text: string, target: string | undefined,
): NodeServiceClassification {
  const stages = parseDockerfile(text);
  if (stages.length === 0) {
    return { status: "unknown", reason: "Dockerfile has no FROM stage" };
  }
  const selected = (target
    ? stages.find((stage) =>
      stage.alias?.toLowerCase() === target.toLowerCase())
    : undefined) ?? stages[stages.length - 1];

  const inspectStage = (
    stage: DockerfileStage, seen: Set<DockerfileStage>,
  ): NodeServiceClassification => {
    if (seen.has(stage)) {
      return { status: "unknown", reason: "Dockerfile stage cycle" };
    }
    seen.add(stage);
    if (stage.commands.some(isNodeCommand)) {
      return {
        status: "node",
        reason: "Dockerfile CMD/ENTRYPOINT runs Node",
      };
    }
    if (isNodeImage(stage.from)) {
      return {
        status: "node",
        reason: `Dockerfile final stage is based on ${stage.from}`,
      };
    }
    const baseStage = stages.find((candidate) =>
      candidate.alias?.toLowerCase() === stage.from.toLowerCase());
    if (baseStage && baseStage !== stage) {
      const inherited = inspectStage(baseStage, seen);
      if (inherited.status === "node") return inherited;
      if (stage.commands.length === 0) return inherited;
      if (stage.commands.some(isKnownNonNodeCommand)) {
        return {
          status: "non-node",
          reason: "Dockerfile CMD/ENTRYPOINT is a known non-Node command",
        };
      }
      return {
        status: "unknown",
        reason: "Dockerfile base stage and command do not confirm Node",
      };
    }
    if (stage.commands.some(isKnownNonNodeCommand)) {
      return {
        status: "non-node",
        reason: "Dockerfile CMD/ENTRYPOINT is a known non-Node command",
      };
    }
    if (isKnownNonNodeImage(stage.from)
      && stage.commands.length === 0) {
      return {
        status: "non-node",
        reason: `Dockerfile final stage is based on ${stage.from}`,
      };
    }
    return {
      status: "unknown",
      reason: stage.from
        ? `Dockerfile final stage (${stage.from}) does not confirm Node`
        : "Dockerfile final stage does not confirm Node",
    };
  };
  return inspectStage(selected, new Set());
}

function unknownClassification(
  service: ComposeService, reason: string,
): NodeServiceClassification {
  return {
    status: "unknown",
    reason,
    warning:
      `Could not confirm service "${service.name}" runs Node ` +
      `(${reason}). Trying anyway: NODE_OPTIONS is harmless if ` +
      "it does not, but no inspector will answer.",
  };
}

// Classify a compose service for the inspector override. Build
// services are judged by their Dockerfile when its text is given:
// a service like `build: .` has neither image nor command in the
// compose file, and rejecting it was the bug. Unknown services
// are allowed with a warning; only positively non-Node services
// (postgres/nginx image, known non-Node command, non-Node final
// Dockerfile stage) are hard rejects.
export function classifyComposeService(
  service: ComposeService, dockerfileText?: string,
): NodeServiceClassification {
  if (isNodeCommand(service.command)
    || isNodeCommand(service.entrypoint)) {
    return { status: "node", reason: "compose command runs Node" };
  }
  if (isNodeImage(service.image)) {
    return {
      status: "node",
      reason: `compose image is ${service.image}`,
    };
  }
  if (service.build) {
    if (dockerfileText === undefined) {
      return unknownClassification(
        service, "its Dockerfile could not be read");
    }
    const fromDockerfile = classifyDockerfile(
      dockerfileText, service.build.target);
    return fromDockerfile.status === "unknown"
      ? unknownClassification(service, fromDockerfile.reason)
      : fromDockerfile;
  }
  if (isKnownNonNodeCommand(service.command)
    || isKnownNonNodeCommand(service.entrypoint)) {
    return {
      status: "non-node",
      reason: "compose command is a known non-Node command",
    };
  }
  if (isKnownNonNodeImage(service.image)) {
    return {
      status: "non-node",
      reason: `compose image is ${service.image}`,
    };
  }
  return unknownClassification(service,
    service.image
      ? `image ${service.image} does not confirm Node`
      : "no node image, command, or build was found");
}

// True only when Node is positively confirmed. Unknown services
// return false here but are still allowed by the host, with the
// warning from classifyComposeService.
export function isNodeService(
  service: ComposeService, dockerfileText?: string,
): boolean {
  return classifyComposeService(service, dockerfileText).status === "node";
}

// Append an inspector flag to NODE_OPTIONS, preserving whatever
// the user already set and never duplicating --inspect.
export function appendNodeOptions(
  existing: string | undefined, inspectFlag: string,
): string {
  const base = (existing ?? "").trim();
  if (base.includes("--inspect")) return base;
  return base ? `${base} ${inspectFlag}` : inspectFlag;
}

// Temporary override compose content: publish the inspector on
// localhost and inject it through NODE_OPTIONS, so the service
// command (watch mode included) runs exactly as written.
export function composeOverrideYaml(
  service: ComposeService, port = 9229,
): string {
  const name = /^[A-Za-z0-9_-]+$/.test(service.name)
    ? service.name : JSON.stringify(service.name);
  const nodeOptions = appendNodeOptions(
    service.nodeOptions, `--inspect=0.0.0.0:${port}`);
  return [
    "# Generated by Codecelot Graph for live lighting.",
    "# Temporary override; your compose file is not modified.",
    "services:",
    `  ${name}:`,
    "    ports:",
    `      - "127.0.0.1:${port}:${port}"`,
    "    environment:",
    `      NODE_OPTIONS: ${JSON.stringify(nodeOptions)}`,
    "",
  ].join("\n");
}

export interface PackageScript {
  name: string;
  command: string;
}

const PREFERRED_SCRIPTS = ["dev", "start", "server", "serve", "watch"];

// Scripts from package.json text, preferred live candidates first
// (dev/start/server/serve/watch), then the rest in file order.
export function detectPackageScripts(
  packageJsonText: string,
): PackageScript[] {
  let parsed: { scripts?: Record<string, unknown> };
  try {
    parsed = JSON.parse(packageJsonText) as typeof parsed;
  } catch {
    return [];
  }
  const scripts = Object.entries(parsed.scripts ?? {})
    .filter((entry): entry is [string, string] =>
      typeof entry[1] === "string")
    .map(([name, command]) => ({ name, command }));
  return scripts.sort((a, b) => {
    const rank = (script: PackageScript) => {
      const at = PREFERRED_SCRIPTS.indexOf(script.name);
      return at === -1 ? PREFERRED_SCRIPTS.length : at;
    };
    return rank(a) - rank(b);
  });
}

export type LiveRunSource = "auto" | "package" | "compose" | "command";

// Order the picker offers starting points in. Auto-detect puts a
// compose file first, then package scripts, then the plain
// command; an explicit source setting puts that source first and
// the host uses it directly when it can.
export function liveRunSourceOrder(options: {
  configured: string;
  hasCompose: boolean;
  hasPackageScripts: boolean;
}): Array<"compose" | "package" | "command"> {
  const available: Array<"compose" | "package" | "command"> = [];
  if (options.hasCompose) available.push("compose");
  if (options.hasPackageScripts) available.push("package");
  available.push("command");
  const configured = options.configured as LiveRunSource;
  if (configured !== "auto" && available.includes(configured)) {
    return [configured, ...available.filter((s) => s !== configured)];
  }
  return available;
}

// A script/service name that a CLI would read as a flag.
// Package script names reach npm as one argv entry and compose
// service names reach docker compose as a positional argument;
// a leading dash turns either into flag injection from a
// workspace file, so those names are refused plainly.
export function isFlagLikeLiveName(name: string): boolean {
  return name.startsWith("-");
}

// Exact configured-name lookup: a configured package script or
// compose service that does not exist is an error naming it
// and listing what does exist, never a silent substitute.
export function findConfiguredLiveEntry<T extends { name: string }>(
  entries: T[],
  configuredName: string,
): { entry: T } | { error: string } {
  const entry = entries.find((candidate) =>
    candidate.name === configuredName);
  if (entry) return { entry };
  return {
    error: entries.length
      ? `"${configuredName}" was not found (available: ` +
        `${entries.map((candidate) => candidate.name).join(", ")})`
      : `"${configuredName}" was not found (none available)`,
  };
}
