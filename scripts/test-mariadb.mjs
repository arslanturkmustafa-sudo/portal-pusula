import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { mkdtemp, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";

const customerAccessOnly = process.argv.length === 3 && process.argv[2] === "--customer-access";
const receivableRegenerationOnly = process.argv.length === 3 && process.argv[2] === "--receivable-regeneration";
const multipleDailyVisitsOnly = process.argv.length === 3 && process.argv[2] === "--multiple-daily-visits";
const salesOnly = process.argv.length === 3 && process.argv[2] === "--sales";
const pushOnly = process.argv.length === 3 && process.argv[2] === "--push";
const taskAssignmentOnly = process.argv.length === 3 && process.argv[2] === "--task-assignment";
const workspacesOnly = process.argv.length === 3 && process.argv[2] === "--workspaces";
const bypusulaAuto = process.argv.length === 3 && process.argv[2] === "--bypusula-auto";
const bypusulaOnly = bypusulaAuto || (process.argv.length === 3 && process.argv[2] === "--bypusula");
const projectAccessOnly = process.argv.length === 3 && process.argv[2] === "--project-access";
if (process.argv.length > 2 && !bypusulaOnly && !projectAccessOnly && !workspacesOnly && !taskAssignmentOnly && !customerAccessOnly && !receivableRegenerationOnly && !multipleDailyVisitsOnly && !salesOnly && !pushOnly) {
  throw new Error("Supported arguments: --bypusula, --bypusula-auto, --project-access, --workspaces, --task-assignment, --customer-access, --receivable-regeneration, --multiple-daily-visits, --sales, --push");
}
// Disposable checks never read Docker login credentials or user contexts.
const dockerConfigDirectory = await mkdtemp(path.join(tmpdir(), "portal-mariadb-docker-"));

const repositoryRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const composeFile = path.join(repositoryRoot, "compose.mariadb-test.yml");
const serviceName = "mariadb-test";
const projectName = `portal-pusula-it-${process.pid}-${randomBytes(4).toString("hex")}`;

const testDatabase = Object.freeze({
  DB_HOST: "127.0.0.1",
  DB_NAME: "portal_pusula_migration_test",
  DB_USER: "portal_pusula_test",
  DB_PASSWORD: "portal-pusula-local-test-only",
  PORTAL_PUSULA_DISPOSABLE_MARIADB: "1",
});

const safeEnvironmentKeys = [
  "APPDATA",
  "CI",
  "CommonProgramFiles",
  "FORCE_COLOR",
  "HOME",
  "LOCALAPPDATA",
  "NO_COLOR",
  "PATH",
  "Path",
  "PATHEXT",
  "ProgramData",
  "ProgramFiles",
  "ProgramW6432",
  "SYSTEMROOT",
  "SystemRoot",
  "TEMP",
  "TMP",
  "TMPDIR",
  "USERPROFILE",
  "WINDIR",
];

function runtimeEnvironment(additions = {}) {
  const environment = {};

  for (const key of safeEnvironmentKeys) {
    if (process.env[key] !== undefined) {
      environment[key] = process.env[key];
    }
  }

  return { ...environment, ...additions };
}

function run(command, args, options = {}) {
  const { capture = false, environment = runtimeEnvironment() } = options;

  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: repositoryRoot,
      env: environment,
      stdio: capture ? ["ignore", "pipe", "pipe"] : "inherit",
      windowsHide: true,
    });

    let stdout = "";
    if (capture) {
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk) => {
        stdout += chunk;
      });
      // Do not retain or echo stderr: lifecycle failures must not accidentally
      // surface details from a developer's machine or Docker configuration.
      child.stderr.resume();
    }

    child.once("error", () => {
      reject(new Error(`Could not start ${command}.`));
    });
    child.once("exit", (code, signal) => {
      if (code === 0) {
        resolve(stdout.trim());
        return;
      }

      const outcome = signal ? `signal ${signal}` : `exit code ${code}`;
      reject(new Error(`${command} failed with ${outcome}.`));
    });
  });
}

const dockerEnvironment = runtimeEnvironment({
  // The compose file is fully static. Do not auto-read a developer `.env`.
  COMPOSE_DISABLE_ENV_FILE: "true",
});

function dockerCompose(...args) {
  return [
    ...(dockerConfigDirectory ? ["--config", dockerConfigDirectory] : []),
    "--context",
    "default",
    "compose",
    "--file",
    composeFile,
    "--project-name",
    projectName,
    ...args,
  ];
}

function runIntegrationFile(fileName, publishedPort) {
  return run(
    process.execPath,
    [
      path.join("node_modules", "vitest", "vitest.mjs"),
      "run",
      "--config",
      "vitest.integration.config.mts",
      path.join("tests", "integration", fileName),
    ],
    {
      environment: runtimeEnvironment({
        ...testDatabase,
        DB_PORT: publishedPort,
      }),
    },
  );
}

async function stopEnvironment() {
  try {
    await run(
      "docker",
      dockerCompose("down", "--volumes", "--remove-orphans", "--timeout", "10"),
      { capture: true, environment: dockerEnvironment },
    );
  } catch {
    console.error(
      `Disposable MariaDB cleanup failed. Retry: docker --context default compose --file compose.mariadb-test.yml --project-name ${projectName} down --volumes --remove-orphans`,
    );
    process.exitCode = 1;
  }
}

function parseLoopbackPort(value) {
  const lines = value.split(/\r?\n/u).filter(Boolean);
  if (lines.length !== 1) {
    throw new Error("Expected exactly one disposable MariaDB port mapping.");
  }

  const match = /^127\.0\.0\.1:(\d{1,5})$/u.exec(lines[0]);
  const port = match ? Number.parseInt(match[1], 10) : Number.NaN;
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error("Disposable MariaDB was not bound to an IPv4 loopback port.");
  }

  return String(port);
}

let exitCode = 0;

try {
  console.log("Starting isolated MariaDB 11.4.8 test environment...");
  await run(
    "docker",
    dockerCompose("up", "--detach", "--wait", "--wait-timeout", "120"),
    { environment: dockerEnvironment },
  );

  const publishedPort = parseLoopbackPort(
    await run("docker", dockerCompose("port", serviceName, "3306"), {
      capture: true,
      environment: dockerEnvironment,
    }),
  );

  if (pushOnly) {
    await runIntegrationFile("mariadb-push.test.ts", publishedPort);
  } else if (salesOnly) {
    await runIntegrationFile("mariadb-sales.test.ts", publishedPort);
  } else if (multipleDailyVisitsOnly) {
    await runIntegrationFile("mariadb-multiple-daily-visits.test.ts", publishedPort);
  } else if (receivableRegenerationOnly) {
    await runIntegrationFile("mariadb-receivable-regeneration.test.ts", publishedPort);
  } else if (customerAccessOnly) {
    await runIntegrationFile("mariadb-customer-access.test.ts", publishedPort);
  } else if (taskAssignmentOnly) {
    await runIntegrationFile("mariadb-task-assignment.test.ts", publishedPort);
  } else if (workspacesOnly) {
    console.log("Running independent workspace database and request isolation tests...");
    await runIntegrationFile("mariadb-workspaces.test.ts", publishedPort);
  } else if (projectAccessOnly) {
    console.log("Running only project access persistence and isolation tests...");
    await runIntegrationFile("mariadb-project-access.test.ts", publishedPort);
  console.log("Running independent workspace database and request isolation tests...");
  await runIntegrationFile("mariadb-workspaces.test.ts", publishedPort);
  } else if (bypusulaOnly) {
    console.log("Running only ByPusula transfer persistence tests...");
    await runIntegrationFile(bypusulaAuto ? "mariadb-bypusula-auto-sync.test.ts" : "mariadb-bypusula-transfer.test.ts", publishedPort);
  } else {
  // This scenario validates the guarded 0034 -> 0035 upgrade from an empty
  // disposable database. The clean-bundle suite resets its known tables next.
  console.log("Running sales pipeline persistence and isolation tests...");
  await runIntegrationFile("mariadb-sales.test.ts", publishedPort);
  console.log("Running migration correctness tests against disposable MariaDB...");
  await runIntegrationFile(
    "mariadb-phpmyadmin-bundle.test.ts",
    publishedPort,
  );

  console.log("Running 0010 to 0011 incremental migration and backfill tests...");
  await runIntegrationFile(
    "mariadb-phpmyadmin-incremental.test.ts",
    publishedPort,
  );

  console.log("Running 0011 to 0012 user-permission migration tests...");
  await runIntegrationFile(
    "mariadb-phpmyadmin-user-permissions-incremental.test.ts",
    publishedPort,
  );

  console.log("Running 0012 to 0013 login-throttle migration tests...");
  await runIntegrationFile(
    "mariadb-phpmyadmin-login-throttle-incremental.test.ts",
    publishedPort,
  );

  console.log("Running 0013 through 0018 lifecycle, finance-account, task-visit, and planning/category incremental migrations...");
  await runIntegrationFile(
    "mariadb-phpmyadmin-current-incremental.test.ts",
    publishedPort,
  );

  console.log("Running migration runner correctness tests against disposable MariaDB...");
  await runIntegrationFile(
    "mariadb-migrations.test.ts",
    publishedPort,
  );

  console.log("Running durable login-throttle behavior tests...");
  await runIntegrationFile("mariadb-login-throttle.test.ts", publishedPort);

  console.log("Running finance-account ledger reconciliation tests...");
  await runIntegrationFile("mariadb-finance-accounts.test.ts", publishedPort);

  // These suites intentionally share the same disposable database and mutate
  // the same platform tables, so they must remain separate, serial processes.
  console.log("Running job, outbox, and audit tests against disposable MariaDB...");
  await runIntegrationFile("mariadb-job-engine.test.ts", publishedPort);

  console.log("Running durable cron dispatch gate tests against disposable MariaDB...");
  await runIntegrationFile("mariadb-cron-gate.test.ts", publishedPort);

  console.log("Running project access persistence and isolation tests...");
  await runIntegrationFile("mariadb-project-access.test.ts", publishedPort);
  }
} catch (error) {
  exitCode = 1;
  console.error(
    error instanceof Error
      ? error.message
      : "Disposable MariaDB integration run failed.",
  );
} finally {
  console.log("Stopping disposable MariaDB and removing its volume...");
  await stopEnvironment();
  // Non-recursive: never delete unexpected files created outside this runner.
  if (dockerConfigDirectory) await rmdir(dockerConfigDirectory).catch(() => undefined);
}

if (process.exitCode && process.exitCode !== 0) {
  exitCode = process.exitCode;
}

process.exitCode = exitCode;
